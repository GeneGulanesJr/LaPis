'use strict';

/**
 * Claude Code PostToolUse handler.
 *
 * Runs AFTER a tool succeeds. SILENT (returns null) — it never blocks or
 * annotates; its whole job is to reconstruct the in-process `state` mutations
 * Pi's tools perform synchronously but which are invisible across Claude Code's
 * process boundary (see issue #208 "Why the tool-state mirroring is critical").
 *
 * Roles (see tool-map.js):
 *   edit-track           Write|MultiEdit|Edit → record file_path in editedFiles
 *   git-trust            Bash git pull/checkout/merge/rebase/reset/stash-pop → sync-code-trust
 *   memory-save-mirror   memory-save (success) → memoriesSavedThisSession++
 *   memory-search-mirror memory-search → populate pendingRecallFeedback
 *   memory-get-mirror    memory-get|memory-delete → drop consumed ids (marked useful)
 *   memory-code-harvest  memory-code → harvest file paths into exploredFiles
 *
 * State writes that mutate counters or sets route through mutateState (locked
 * read-modify-write, #228) so parallel PostToolUse hooks cannot lose increments
 * or clobber each other. git-trust is read-only and never writes back.
 */

const fs = require('node:fs'),
  path = require('node:path'),
  {
    parseSearchResultIds,
    parseMemoryIds,
    wasSaveSuccessful,
    extractToolResponseText,
  } = require('../../hooks-engine/tool-response-parse'),
  { resolveIndexedRepo } = require('../../hooks-engine/project'),
  { resolveProjectForCwd } = require('../project-resolve'),
  { CODE_EXTENSIONS } = require('../../hooks-engine/guardrail-utils'),
  { addNormalized, uniqueEditedPaths } = require('../file-keys'),
  { postToolRole } = require('../tool-map'),
  { matchesGitTrustOperation, GIT_TRUST_OP_RE } = require('../../hooks-engine/git-trust'),
  { isCheckCommand } = require('../../verification/checkers'),
  { capOutput, maxOutputChars } = require('../../verification/capture'),
  { verificationEnabled } = require('../../verification'),
  { getConfig } = require('../../../config'),
  // Harvest relative code paths from a memory-code response (parity with the Pi
  // Tool_result handler in tool-guardrails.ts). The extension alternation is the
  // Same list SPECIFIC_CODE_FILE_RE uses so the harvest never lags the
  // Classifier (#230).
  CODE_PATH_RE = new RegExp(`[\\w/.-]+\\.(${CODE_EXTENSIONS.join('|')})`, 'g');

function addEditedFile(state, filePath) {
  if (!filePath) {
    return;
  }
  if (!Array.isArray(state.editedFiles)) {
    state.editedFiles = [];
  }
  state.editedFiles = uniqueEditedPaths([...state.editedFiles, filePath]);
}

function addExploredPath(state, p) {
  if (!p) {
    return;
  }
  if (!Array.isArray(state.exploredFiles)) {
    state.exploredFiles = [];
  }
  addNormalized(state.exploredFiles, p);
}

/** Harvest file paths mentioned in a memory-code response into exploredFiles. */
function harvestExploredFiles(state, toolResponse) {
  const text = extractToolResponseText(toolResponse),
    matches = text ? text.match(CODE_PATH_RE) || [] : undefined;
  if (!text) {
    return;
  }
  for (const fp of matches) {
    addExploredPath(state, fp);
  }
}

/** Append search-result ids to pendingRecallFeedback (array of [id, meta] pairs). */
function recordSearchRecall(state, ids, query) {
  if (!Array.isArray(state.pendingRecallFeedback)) {
    state.pendingRecallFeedback = [];
  }
  const known = new Set(state.pendingRecallFeedback.map(([id]) => id)),
    sessionId = state.sessionId || 0;
  for (const id of ids) {
    if (!known.has(id)) {
      known.add(id);
      state.pendingRecallFeedback.push([id, { sessionId, query: query || '' }]);
    }
  }
}

/** Drop ids from pendingRecallFeedback — a get/delete means the memory was useful. */
function consumeRecall(state, ids) {
  if (!Array.isArray(state.pendingRecallFeedback) || state.pendingRecallFeedback.length === 0) {
    return;
  }
  const drop = new Set(ids);
  state.pendingRecallFeedback = state.pendingRecallFeedback.filter(([id]) => !drop.has(id));
}

/**
 * Git-trust sync. Best-effort and awaited (a per-event hook process would exit
 * before a fire-and-forget dispatch ran). Never throws.
 */
async function gitTrustSync({ input, dispatch, repos, state, cwd }) {
  const cmd = typeof input.command === 'string' ? input.command : '';
  if (!cmd || !matchesGitTrustOperation(cmd)) {
    return;
  }
  {
    const repo = resolveIndexedRepo(path.resolve(cwd), repos, state.currentProject);
    if (!repo) {
      return;
    }
    try {
      await dispatch('sync-code-trust', { repo: repo.name });
    } catch {
      // Trust sync is best-effort; a failure must not surface to Claude Code.
    }
  }
}

/** The end of a file, as much as the check parsers take; '' when it can't be read. */
function readEnd(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd),
      buffer = Buffer.alloc(Math.min(size, maxOutputChars()));
    fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/**
 * Record a check command's results (tsc, ESLint, Vitest, Jest, pytest) from
 * the Bash tool's output. Shared by PostToolUse (success) and
 * PostToolUseFailure (non-zero exit: `ok` is false). `outputFile` holds all of an
 * output that Claude Code cut after 30,000 characters: the totals are at its end.
 * `cwd` is the shell's folder, not the project's: in a git worktree the result
 * belongs to that work tree. Best-effort, never throws.
 */
async function captureChecks({ command, output, outputFile, dispatch, cwd, ok }) {
  if (!isCheckCommand(command) || typeof output !== 'string' || !verificationEnabled(getConfig())) {
    return;
  }
  try {
    await dispatch('capture-checks', {
      command,
      output: (outputFile && readEnd(outputFile)) || capOutput(output),
      path: cwd,
      ok: String(ok),
    });
  } catch {
    // Capture is best-effort.
  }
}

function bashOutputText(toolResponse) {
  if (typeof toolResponse === 'string') {
    return toolResponse;
  }
  if (toolResponse && typeof toolResponse === 'object') {
    return [toolResponse.stdout, toolResponse.stderr].filter((s) => typeof s === 'string' && s).join('\n');
  }
  return '';
}

async function handlePostToolUse({ payload, dispatch, getKnownRepos, getKnownProjects, stateStore, roleFilter }) {
  const toolName = payload.tool_name,
    role = postToolRole(toolName);
  if (!role) {
    return null;
  }
  // Role filter (`--only`/`--skip` from the install config): lets one Claude
  // Code event be split across two handlers — synchronous tracking/mirroring
  // Vs an async `--only git-trust` handler — without double-firing a role.
  if (roleFilter && ((roleFilter.only && role !== roleFilter.only) || roleFilter.skip === role)) {
    return null;
  }

  {
    const input = (payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {}) || {},
      toolResponse = payload.tool_response,
      claudeSessionId = payload.session_id,
      { resolvedCwd, repos, project } = resolveProjectForCwd(payload.cwd, getKnownRepos, getKnownProjects);

    // Git-trust only READS state (for currentProject), runs the heavy dispatch,
    // And never writes back — writing a pre-dispatch snapshot after a slow
    // Sync-code-trust would clobber whatever the synchronous handler saved.
    // Falls back to loadState when the injected store lacks mutateState.
    if (role === 'git-trust') {
      const state = stateStore.loadState(claudeSessionId);
      await gitTrustSync({ input, dispatch, repos, state, cwd: resolvedCwd });
      // A command in the background has only started: no output means nothing yet.
      if (!toolResponse?.backgroundTaskId) {
        await captureChecks({
          command: input.command,
          output: bashOutputText(toolResponse),
          outputFile: toolResponse?.persistedOutputPath,
          dispatch,
          cwd: path.resolve(payload.cwd || resolvedCwd),
          ok: true,
        });
      }
      return null;
    }

    // All other roles are read-modify-write: route through mutateState so two
    // Parallel PostToolUse hooks can't both read N and both write N+1 (lost
    // Increment / clobbered set) (#228).
    {
      const mutate = stateStore.mutateState
        ? (mutator) => stateStore.mutateState(claudeSessionId, mutator)
        : (mutator) => {
            const state = stateStore.loadState(claudeSessionId),
              r = mutator(state);
            stateStore.saveState(claudeSessionId, state);
            return r;
          };

      let usefulRecall = null;
      await mutate((state) => {
        if (!state.currentProject) {
          state.currentProject = project;
        }
        switch (role) {
          case 'edit-track':
            addEditedFile(state, input.file_path || input.path);
            if (Array.isArray(input.edits)) {
              for (const edit of input.edits) {
                if (edit && typeof edit.file_path === 'string') {
                  addEditedFile(state, edit.file_path);
                }
              }
            }
            return;
          case 'memory-save-mirror':
            if (wasSaveSuccessful(toolResponse)) {
              state.memoriesSavedThisSession = (state.memoriesSavedThisSession || 0) + 1;
              // Keep the What/Why/Where for the shutdown handoff summary.
              const notes = state.savedMemoryNotes || (state.savedMemoryNotes = []);
              notes.push({
                title: String(input?.title ?? ''),
                content: String(input?.content ?? ''),
              });
            }
            return;
          case 'memory-search-mirror':
            recordSearchRecall(state, parseSearchResultIds(toolResponse), input.query);
            return;
          case 'memory-get-mirror': {
            // Memory-get / memory-delete take an `id` (memory-get also `ids`); prefer
            // Those, fall back to parsing the response for robustness.
            const asked = [input.id, input.ids]
              .flat()
              .flatMap((id) => String(id ?? '').split(','))
              .filter((id) => id.trim() !== '')
              .map(Number)
              .filter(Number.isFinite);
            consumeRecall(state, asked.length > 0 ? asked : parseMemoryIds(toolResponse));
            if (state.sessionId && asked.length > 0 && /memory-get$/.test(toolName)) {
              usefulRecall = { id: asked.join(','), 'session-id': String(state.sessionId) };
            }
            return;
          }
          case 'memory-code-harvest':
            harvestExploredFiles(state, toolResponse);
            return;
          default:
            return;
        }
      });
      // Record the fetch as a useful recall (Pi gets one from its session-scoped
      // Search); without it Dream deletes auto-detected memories after 7 days.
      if (usefulRecall) {
        try {
          await dispatch('get', usefulRecall);
        } catch {
          // Best-effort; a recall-log failure must not surface to Claude Code.
        }
      }
      return null; // Silent — PostToolUse injects nothing
    }
  }
}

module.exports = {
  handlePostToolUse,
  addEditedFile,
  addExploredPath,
  harvestExploredFiles,
  recordSearchRecall,
  consumeRecall,
  gitTrustSync,
  captureChecks,
  GIT_TRUST_OP_RE,
};
