'use strict';

/**
 * Claude Code SessionEnd handler.
 *
 * Awaited (Claude Code awaits SessionEnd before exit, but only for a short
 * time). Writes the final summary first, then runs the dream fallback and
 * `session-end`. The memory count passed to session-end is DB-derived
 * (SELECT COUNT(*) FROM observations WHERE session_id = ?), NOT the fragile
 * in-process counter, per #207. Resets the state file on the way out.
 *
 * Mirrors extensions/.../hooks/session-lifecycle.ts registerSessionShutdown.
 */

const { resolveCwd } = require('../../hooks-engine/project'),
  { resolveProjectForCwd } = require('../project-resolve'),
  { shouldDreamAtSessionEnd } = require('../../hooks-engine/passive-capture'),
  { saveSummary } = require('../save-summary');

/**
 * Reset the state but keep the record of injected text: `--resume` replays that
 * text, and it arrives after this hook. The TTL sweep removes the file. Goes
 * through the locked mutateState so an in-flight hook cannot undo it (#296).
 */
function forgetSession(stateStore, claudeSessionId) {
  return stateStore.mutateState(claudeSessionId, (state) => {
    Object.assign(state, stateStore.defaultState(), { injected: state.injected || {} });
  });
}

async function handleSessionEnd({ payload, dispatch, dispatchClient, stateStore, getKnownRepos, getKnownProjects }) {
  const cwd = resolveCwd(payload.cwd),
    { project } = resolveProjectForCwd(cwd, getKnownRepos, getKnownProjects),
    claudeSessionId = payload.session_id,
    state = stateStore.loadState(claudeSessionId);

  // No session ever started (e.g. SessionStart failed) — nothing to close.
  if (state.sessionId === null || state.sessionId === undefined) {
    await forgetSession(stateStore, claudeSessionId);
    return null;
  }

  {
    // DB-derived count is authoritative for both summary text and session-end.
    const memories = dispatchClient.countSessionMemories(state.sessionId);

    try {
      await saveSummary({
        dispatch,
        state,
        project,
        cwd,
        transcriptPath: payload.transcript_path,
        memoriesSaved: memories,
      });
      // Session-end fallback: never dreamed, but the session was long enough.
      if (shouldDreamAtSessionEnd(state.turnCount || 0, Boolean(state.dreamTriggeredThisSession))) {
        await dispatch('dream', {}).catch(() => {});
      }
      await dispatch('session-end', {
        id: String(state.sessionId),
        memories: String(memories),
        auto: 'true',
      });
    } catch (e) {
      // Best-effort on shutdown; never throw out of the handler. Still clear state.
      process.stderr.write(`claude-code session-end failed: ${e instanceof Error ? e.message : String(e)}\n`);
    }

    await forgetSession(stateStore, claudeSessionId);
    return null; // Silent — no stdout for SessionEnd
  }
}

module.exports = { handleSessionEnd };
