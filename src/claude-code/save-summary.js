'use strict';

/**
 * Claude Code bridge: keep this session's `session_summary` row up to date.
 *
 * Runs at the end of every turn, after a compaction and at the end of the
 * session, so a session that is killed leaves the summary of its last turn.
 */

const { summarizeSession } = require('../hooks-engine/session-summary'),
  { readTranscript } = require('./hooks-engine/transcript-reader');

/**
 * @param {object} ctx
 * @param {object} ctx.state             the session's state (state-store.js)
 * @param {string} [ctx.transcriptPath]
 * @param {string} [ctx.lastReply]       newer than the transcript's when the host passes it inline
 * @param {number} [ctx.memoriesSaved]   counted in the DB; defaults to the state's counter
 */
async function saveSummary({ dispatch, state, project, cwd, transcriptPath, lastReply, memoriesSaved }) {
  if (!state.sessionId || !project) {
    return;
  }
  const transcript = readTranscript(transcriptPath),
    content = await summarizeSession({
      startedAt: state.startedAt,
      userMessages: transcript.userMessages,
      assistantCount: transcript.assistantMessageCount,
      lastReply: lastReply || transcript.lastAssistantText || '',
      turnCount: state.turnCount || 0,
      memoriesSaved: memoriesSaved ?? (state.memoriesSavedThisSession || 0),
      editedFiles: state.editedFiles || [],
      savedMemories: state.savedMemoryNotes || [],
      cwd,
    });
  if (content) {
    await dispatch('session-summary', { content, project, 'session-id': String(state.sessionId) });
  }
}

module.exports = { saveSummary };
