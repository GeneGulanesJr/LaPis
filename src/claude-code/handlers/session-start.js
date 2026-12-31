'use strict';

/**
 * Claude Code SessionStart handler.
 *
 * Branches on the payload `source` field (startup|resume|clear|fork vs compact):
 *  - startup|resume|clear|fork → sweep stale state files, call `session-start`,
 *    store the returned numeric sessionId, then inject context.
 *  - compact → do NOT call `session-start` (would INSERT a spurious row);
 *    reuse the stored sessionId, bring the session's summary up to date and
 *    inject context again, with that summary as the handoff.
 *
 * Mirrors extensions/.../hooks/session-lifecycle.ts registerSessionStart +
 * registerSessionCompact.
 */

const { resolveCwd } = require('../../hooks-engine/project'),
  { resolveProjectForCwd } = require('../project-resolve'),
  { collectContext, contextSections, fetchBrief, fetchCheckState, getClaudeCodeBudget } = require('../context-inject'),
  { renderInjection } = require('../../hooks-engine/injection'),
  { gateBaseline } = require('../../verification/gate'),
  { saveSummary } = require('../save-summary'),
  { maybeStartAutoIndex, maybeRefreshCodeIndex, maybeRefreshDocIndex, describeAutoIndex } = require('../auto-index');

/**
 * Run SessionStart.
 *
 * @param {object} ctx
 * @param {object} ctx.payload           stdin JSON: { session_id, source, cwd, ... }
 * @param {Function} ctx.dispatch        injected dispatch (direct mode)
 * @param {Function} ctx.getKnownRepos   known code repos (direct mode read)
 * @param {Function} ctx.getKnownProjects known code+doc projects (direct mode read)
 * @param {object} ctx.stateStore        { mutateState, sweepStaleSessions }
 * @param {Function} [ctx.autoIndex]     injectable auto-index starter (defaults to maybeStartAutoIndex)
 * @param {Function} [ctx.codeRefresh]   injectable code-index refresher (defaults to maybeRefreshCodeIndex)
 * @param {Function} [ctx.docIndex]      injectable doc-index starter (defaults to maybeRefreshDocIndex)
 * @returns {Promise<object|null>}       Claude Code JSON or null
 */
async function handleSessionStart({
  payload,
  dispatch,
  getKnownRepos,
  getKnownProjects,
  stateStore,
  autoIndex = maybeStartAutoIndex,
  codeRefresh = maybeRefreshCodeIndex,
  docIndex = maybeRefreshDocIndex,
}) {
  const source = payload.source || 'startup',
    { project, repos, resolvedCwd } = resolveProjectForCwd(payload.cwd, getKnownRepos, getKnownProjects),
    cwd = resolveCwd(payload.cwd),
    claudeSessionId = payload.session_id,
    isCompact = source === 'compact';

  let state;

  // Compact re-uses the existing sessionId and skips session-start entirely.
  // Both branches run through the locked mutateState: an unlocked full-file
  // Write here could revert a concurrent PostToolUse/Stop hook's just-saved
  // State (Claude Code reuses session ids on resume/clear) (#296).

  if (!isCompact) {
    // GC orphaned state files from force-killed sessions before starting fresh.
    // The TTL honors LAPIS_SESSION_TTL_HOURS (default 24h); surface a sweep so
    // The user can correlate a missing state file (#233).
    try {
      const sweep = stateStore.sweepStaleSessions();
      if (sweep && sweep.swept > 0) {
        const ttl = typeof stateStore.defaultTtlHours === 'function' ? stateStore.defaultTtlHours() : 24;
        process.stderr.write(
          `claude-code: swept ${sweep.swept} stale session state file(s) older than ${ttl}h` +
            ` (set LAPIS_SESSION_TTL_HOURS to adjust).\n`,
        );
      }
    } catch {
      // GC is best-effort.
    }

    const result = await dispatch('session-start', { project });
    // A nullish server value must NOT overwrite the default null — SessionEnd's
    // Guard treats sessionId === null as "no session ever started" and skips the
    // Summary. Only accept a concrete value so the two checks stay symmetric.
    state = await stateStore.mutateState(claudeSessionId, (current) => {
      // Reset session-derived counters for a genuine start. NOTE: mutateState
      // Persists the state object it passed us — mutate it in place, never
      // Return a fresh replacement.
      const next = {
        ...stateStore.defaultState(),
        startedAt: Date.now(),
        nativeChecked: current.nativeChecked,
        // A resumed session replays the text it already received; every other source starts without it.
        injected: source === 'resume' ? current.injected || {} : {},
      };
      for (const key of Object.keys(current)) {
        delete current[key];
      }
      Object.assign(current, next);
      current.currentProject = project;
      if (result && result.sessionId !== undefined && result.sessionId !== null) {
        current.sessionId = result.sessionId;
        current.projectSessionCount = result.sessionCount || 0;
      }
      // Orphan recovery is automatic server-side; surface only if returned.
      return current;
    });
    // What was already failing when the session began: the stop gate only blocks on new failures.
    try {
      const checks = await fetchCheckState(dispatch, cwd);
      if (checks) {
        state = await stateStore.mutateState(claudeSessionId, (current) => {
          current.checkBaseline = gateBaseline(checks);
          return current;
        });
      }
    } catch {
      // Best-effort: without a baseline the gate only checks unchecked edits.
    }
  } else {
    // Compact re-inject: refresh project when cwd moved (e.g. monorepo subdir).
    state = await stateStore.mutateState(claudeSessionId, (current) => {
      if (current.currentProject !== project) {
        current.currentProject = project;
      }
      // Compaction dropped the injected text from the conversation: send it again.
      current.injected = {};
      return current;
    });
    await saveSummary({ dispatch, state, project, cwd, transcriptPath: payload.transcript_path }).catch((err) => {
      console.error(`[claude-code] session summary failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // Unindexed git repo → kick off a detached background index (returns at once)
  // And tell the agent, so it stops silently skipping memory-code. Best-effort.
  let indexNote = null;
  try {
    indexNote = describeAutoIndex(autoIndex({ cwd: resolvedCwd, repos, currentProject: project }));
    codeRefresh({ cwd: resolvedCwd, repos });
    const listed = await dispatch('list-doc-repos', {});
    if (Array.isArray(listed?.repos)) {
      docIndex({ cwd: resolvedCwd, repos, docRepos: listed.repos });
    }
  } catch {
    // Auto-index must never break SessionStart.
  }

  // Inject (or re-inject after compact) context. sessionId may be null on a
  // Failed session-start; context still loads without a session binding.
  {
    const bag = await collectContext({
        dispatch,
        getKnownRepos,
        project,
        cwd,
        query: null,
        sessionId: state.sessionId,
      }).catch((err) => {
        // A null result is indistinguishable from "no relevant memories" without a log line.
        console.error(`[claude-code] collectContext failed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }),
      // A resumed session replays the brief it started with.
      brief =
        bag && source !== 'resume'
          ? await fetchBrief({
              dispatch,
              project,
              bag,
              reservedChars: indexNote ? indexNote.length + 2 : 0,
              compactedSessionId: isCompact ? state.sessionId : null,
            }).catch((err) => {
              console.error(`[claude-code] brief failed: ${err instanceof Error ? err.message : String(err)}`);
              return null;
            })
          : null,
      sections = [
        ...(bag ? contextSections({ ...bag, brief }) : []),
        ...(indexNote ? [{ key: 'auto-index', keep: 55, lines: [indexNote] }] : []),
      ];
    let additionalContext = null;
    await stateStore.mutateState(claudeSessionId, (current) => {
      current.injected ||= {};
      additionalContext = renderInjection({
        sections,
        limit: getClaudeCodeBudget().max_injected_chars,
        record: current.injected,
      });
      return current;
    });

    if (!additionalContext) {
      return null;
    }

    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext,
      },
    };
  }
}

module.exports = { handleSessionStart };
