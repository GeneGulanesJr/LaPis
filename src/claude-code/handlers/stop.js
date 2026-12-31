'use strict';

/**
 * Claude Code Stop handler.
 *
 * SILENT + ASYNC-ONLY. Emits no stdout (returns null) so Claude Code does not
 * continue the turn / loop. Ports passive-capture.ts message_end + turn_end:
 * passive-capture on the last assistant message, the session's summary, then
 * progress checkpoint, dream and negative-recall flush. All fire-and-forget.
 *
 * When a stop hook sent Claude back (payload.stop_hook_active), the same turn goes
 * on: only the summary is written again, with the reply that replaces the rejected one.
 *
 * State writes route through mutateState so parallel PostToolUse hooks cannot
 * be clobbered by a stale snapshot (#228). Slow gateway dispatches run OUTSIDE
 * the file lock so PostToolUse hooks are not blocked for the dispatch duration.
 */

const path = require('node:path'),
  { uniqueEditedPaths } = require('../file-keys'),
  { makeMutate } = require('../state-mutate'),
  { resolveCwd, findRepoForAnyFile } = require('../../hooks-engine/project'),
  { resolveProjectForCwd } = require('../project-resolve'),
  { extractMessageText } = require('../../hooks-engine/prompt-classifiers'),
  { shouldAutoCapture } = require('../../hooks-engine/pattern-matcher'),
  { readTranscriptStream } = require('../hooks-engine/transcript-reader'),
  { saveSummary } = require('../save-summary'),
  {
    buildAutoDecisionPayload,
    buildCheckpointPayload,
    checkpointInterval,
    shouldCheckpoint,
    shouldDream,
    shouldDreamAtSessionEnd,
    isAutoDecisionCoolingDown,
  } = require('../../hooks-engine/passive-capture'),
  { getConfig } = require('../../../config'),
  { gateEnabled } = require('../../verification'),
  { evaluateEdits } = require('../../verification/gate'),
  { AUDIT_DIFF } = require('../../../constants'),
  // Cooldown mirrors AUTO_DECISION_COOLDOWN in extensions/memory-layer/state.ts.
  // The checkpoint interval is config-driven (checkpointInterval()) — the old
  // hard-coded 10 was duplicated here and in state.ts and drifted.
  COOLDOWN_MS = 60000;

function extractInlineAssistantText(payload) {
  // Preferred inline field (#207). Newer Claude Code builds may ship the last
  // Assistant message directly; older builds only send transcript_path, which
  // Is resolved asynchronously inside runStopCapture (see resolveAssistantText)
  // So the file read never blocks handleStop's synchronous return.
  const inline = payload?.last_assistant_message || payload?.assistant_message,
    inlineText = typeof inline === 'string' ? inline : extractMessageText(inline);
  if (typeof inlineText === 'string' && inlineText.trim()) {
    return inlineText;
  }
  return '';
}

/**
 * Resolve the last assistant message text for capture. The inline payload
 * field is read synchronously (cheap); only when it is absent does this read
 * the transcript_path via the async streaming reader. Called from runStopCapture
 * (the fire-and-forget async path) so any file I/O happens after handleStop has
 * already returned and Claude Code can proceed with its turn.
 */
async function resolveAssistantText(lastText, transcriptPath) {
  if (typeof lastText === 'string' && lastText.trim()) {
    return lastText;
  }
  if (transcriptPath) {
    try {
      const { lastAssistantText } = await readTranscriptStream(transcriptPath);
      if (typeof lastAssistantText === 'string' && lastAssistantText.trim()) {
        return lastAssistantText;
      }
    } catch {
      // Transcript read is best-effort.
    }
  }
  return '';
}

/** Progress checkpoint: audits and saves the files edited last. */
async function checkpoint({ dispatch, state, project, repos }) {
  if (!project) {
    return;
  }

  // audit-diff caps at AUDIT_DIFF.MAX_FILES files per call, so a session that
  // edited more than that audits the latest ones instead of skipping the audit.
  const editedPaths = uniqueEditedPaths(state.editedFiles).slice(-AUDIT_DIFF.MAX_FILES),
    // `project` is the memory project label, not necessarily an indexed code
    // repo — resolve the repo that actually contains the edited files, the same
    // way the Pi hook does (#388). Fall back to the project label when the
    // caller passed no repo list.
    auditRepo = (repos && repos.length && findRepoForAnyFile(editedPaths, repos)?.name) || project;

  let auditNote = '';
  try {
    if (editedPaths.length > 0) {
      const auditResult = await dispatch('audit-diff', {
        repo: auditRepo,
        files: editedPaths.join(','),
        task: `checkpoint turn ${state.turnCount}`,
      });
      if (auditResult && !auditResult.error && auditResult.violations?.length > 0) {
        auditNote = `\n\n**Post-edit audit**: ${auditResult.risk} risk, ${auditResult.violations.length} violation(s): ${auditResult.violations
          .slice(0, 3)
          .map((v) => v.message)
          .join('; ')}`;
      }
    }
  } catch {
    // Audit-diff is optional.
  }

  await dispatch(
    'save',
    buildCheckpointPayload({
      project,
      sessionId: state.sessionId,
      turnCount: state.turnCount,
      memoriesSaved: state.memoriesSavedThisSession,
      editedFiles: state.editedFiles,
      auditNote,
    }),
  );
}

/**
 * Check gate (synchronous `--only verify-gate` Stop hook): block finishing
 * while this session left new failures or unchecked edits. Repeats are capped
 * by gateBlocks rather than stop_hook_active, so the agent gets more than one
 * nudge but can never be trapped.
 */
async function handleVerifyGate({ payload, dispatch, stateStore }) {
  const config = getConfig();
  if (!gateEnabled(config)) {
    return null;
  }
  const claudeSessionId = payload.session_id,
    state = stateStore.loadState(claudeSessionId),
    max = config.verification?.gate_max_blocks ?? 3;
  if ((state.gateBlocks || 0) >= max) {
    return null;
  }
  const cwd = path.resolve(resolveCwd(payload.cwd)),
    getState = async (root) => {
      const checks = await dispatch('proof-state', { path: root });
      return checks && !checks.error ? checks : null;
    },
    editedFiles = (state.editedFiles || []).map((file) => path.resolve(cwd, file)),
    // Fails open.
    verdict = await evaluateEdits(getState, state.checkBaseline, editedFiles).catch(() => ({ block: false }));
  if (!verdict.block) {
    return null;
  }
  const blocks = await makeMutate(
    stateStore,
    claudeSessionId,
  )((s) => {
    s.gateBlocks = (s.gateBlocks || 0) + 1;
    return s.gateBlocks;
  });
  return {
    decision: 'block',
    reason: `${verdict.reason}${blocks >= max ? '\n(Last check-gate reminder this session.)' : ''}`,
  };
}

async function handleStop({ payload, dispatch, stateStore, getKnownRepos, getKnownProjects, roleFilter }) {
  if (roleFilter?.only === 'verify-gate') {
    return handleVerifyGate({ payload, dispatch, stateStore });
  }
  const cwd = resolveCwd(payload.cwd),
    { project, repos } = resolveProjectForCwd(payload.cwd, getKnownRepos, getKnownProjects),
    claudeSessionId = payload.session_id,
    lastText = extractInlineAssistantText(payload);

  if (payload.stop_hook_active) {
    void saveSummary({
      dispatch,
      state: stateStore.loadState(claudeSessionId),
      project,
      cwd,
      transcriptPath: payload.transcript_path,
      lastReply: lastText,
    }).catch(() => {});
    return null;
  }

  const now = Date.now(),
    mutate = makeMutate(stateStore, claudeSessionId),
    turnCount = await mutate((state) => {
      state.turnCount += 1;
      return state.turnCount;
    });

  // All capture work is fire-and-forget: Stop must not block Claude Code.
  void runStopCapture({
    dispatch,
    stateStore,
    claudeSessionId,
    turnCount,
    project,
    cwd,
    repos,
    now,
    lastText,
    transcriptPath: payload?.transcript_path,
  }).catch(() => {});

  return null; // Silent — no stdout, no turn continuation
}

/**
 * The awaited capture work. handleStop runs this fire-and-forget so the host
 * never blocks on it; tests call it directly to assert dispatch behavior.
 */
async function runStopCapture({
  dispatch,
  stateStore,
  claudeSessionId,
  turnCount,
  project,
  cwd = process.cwd(),
  repos,
  now,
  lastText,
  transcriptPath,
}) {
  const mutate = makeMutate(stateStore, claudeSessionId);

  try {
    const text = await resolveAssistantText(lastText, transcriptPath),
      // Passive capture: locked read → dispatch (unlocked) → locked cooldown stamp.
      autoPayload = await mutate((state) => {
        if (!text || text.length < 100) {
          return null;
        }
        if (isAutoDecisionCoolingDown(state.lastAutoDecisionSave, now, COOLDOWN_MS)) {
          return null;
        }
        if (text.includes('memory-save') || text.includes('memory-search') || text.includes('memory-get')) {
          return null;
        }
        const capture = shouldAutoCapture(text);
        return buildAutoDecisionPayload({ text, capture, project, sessionId: state.sessionId });
      });
    if (autoPayload) {
      try {
        await dispatch('save', autoPayload);
        await mutate((state) => {
          state.lastAutoDecisionSave = now;
        });
      } catch {
        // Passive capture is best-effort; cooldown not stamped on failure.
      }
    }

    // Before the dream, which can take long enough for the session to be gone. Every turn, not only
    // at checkpoints: a turn is one prompt here, and long sessions often have only a few.
    try {
      await saveSummary({
        dispatch,
        state: stateStore.loadState(claudeSessionId),
        project,
        cwd,
        transcriptPath,
        lastReply: text,
      });
    } catch {
      // The next turn writes it again.
    }

    {
      // Turn-interval boundary OR checkpoint.edit_trigger new edited files.
      const due = await mutate((state) => {
        const since = Math.max(0, (state.editedFiles || []).length - (state.editedAtLastCheckpoint || 0));
        return shouldCheckpoint(turnCount, checkpointInterval(), since) ? since : -1;
      });
      if (due >= 0) {
        const snapshot = await mutate((state) => {
          state.editedAtLastCheckpoint = (state.editedFiles || []).length;
          return {
            sessionId: state.sessionId,
            turnCount: state.turnCount,
            memoriesSavedThisSession: state.memoriesSavedThisSession,
            editedFiles: state.editedFiles,
          };
        });
        // Best-effort: the dream and the recall flush below still run.
        await checkpoint({ dispatch, state: snapshot, project, repos }).catch(() => {});
      }
    }

    // Dream: cadence-driven (first at dream.first_turn, then every
    // dream.every_n_turns). The latch stores the last fire turn, so a long
    // session dreams repeatedly instead of exactly once.
    {
      const runDream = await mutate((state) => {
        if (!shouldDream(turnCount, state.lastDreamTurn || 0)) {
          return false;
        }
        state.lastDreamTurn = turnCount;
        state.dreamTriggeredThisSession = true;
        return true;
      });
      if (runDream) {
        try {
          await dispatch('dream', {});
        } catch {
          // Auto-dream is best-effort.
        }
      }

      // Negative recall: drain the queue under lock, dispatch outside it.
      {
        const recallEntries = await mutate((state) => {
          if (!state.pendingRecallFeedback || state.pendingRecallFeedback.length === 0) {
            return null;
          }
          const entries = state.pendingRecallFeedback.map(([memoryId, meta]) => ({
            memoryId,
            sessionId: meta?.sessionId,
            query: meta?.query,
            wasUseful: false,
          }));
          state.pendingRecallFeedback = [];
          return entries;
        });
        if (recallEntries) {
          try {
            await dispatch('log-negative-recall', { entries: JSON.stringify(recallEntries) });
          } catch {
            // Negative-recall flush is best-effort.
          }
        }
      }
    }
  } catch {
    // Never throw out of a Stop handler.
  }
}

/**
 * Session-end fallback: a session that never dreamed but ran long enough still
 * gets one Dream Cycle before it closes (config.dream.session_end_min_turns).
 */
async function maybeDreamAtSessionEnd({ dispatch, state }) {
  try {
    if (!shouldDreamAtSessionEnd((state && state.turnCount) || 0, Boolean(state && state.dreamTriggeredThisSession))) {
      return false;
    }
    await dispatch('dream', {});
    return true;
  } catch {
    return false; // Dream at session end is best-effort.
  }
}

module.exports = { handleStop, handleVerifyGate, runStopCapture, maybeDreamAtSessionEnd };
