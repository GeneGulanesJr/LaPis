'use strict';

/**
 * Hooks-engine: session-summary
 *
 * The handoff of a session: one `session_summary` row, rewritten while the
 * session runs, so that a killed session leaves one too. Its lists start with the
 * newest entry: whatever has to cut them later loses the oldest.
 */

const path = require('node:path'),
  { normalizePathForCompare, uniqueEditedPaths } = require('../claude-code/file-keys'),
  { filesChangedSince } = require('../verification/git'),
  { extractMessageText } = require('./prompt-classifiers'),
  // One prompt with fewer replies than this, and nothing changed or saved: nothing to pick up later.
  MIN_REPLIES = 10;

// Config-driven summary size (config.context.snippet_chars scaled): a large
// window gets a fuller handoff, a small one keeps the old compact shape.
function summaryLimits(config) {
  const cfg = config || safeConfig(),
    snippet = Number(cfg?.context?.snippet_chars);
  const base = Number.isFinite(snippet) && snippet > 0 ? snippet : 600,
    // 180 chars at the small-window floor → 8 topics, 20 files; 600 → 25 / 60.
    scale = Math.max(1, Math.round(base / 180));
  return {
    topics: 8 * scale,
    topicChars: Math.max(100, Math.round(snippet / 3)),
    goalChars: Math.max(1000, snippet * 3),
    files: 20 * scale,
    memories: 10 * scale,
    // Short, so that a handoff cut to its token budget still names several memories.
    memoryChars: Math.max(240, Math.round(snippet / 2)),
  };
}

function safeConfig() {
  try {
    return require('../../config').getConfig();
  } catch {
    return {};
  }
}

/** What/Why/Where lines from a saved memory's content, trimmed for the handoff. */
function memoryHandoffLines(note, maxChars) {
  const content = typeof note?.content === 'string' ? note.content : '',
    pick = ['What', 'Why', 'Where']
      .map((key) => {
        // Up to the next label, which may follow on the same line.
        const re = new RegExp(`\\*\\*${key}\\*\\*:\\s*(.+?)(?=\\s*\\*\\*\\w+\\*\\*:|\\n|$)`, 'i'),
          m = re.exec(content);
        return m ? `${key}: ${m[1].trim()}` : null;
      })
      .filter(Boolean),
    body = pick.length ? pick.join(' | ') : content.replace(/\s+/g, ' ').trim(),
    line = `${note?.title || 'Memory'}${body ? ` — ${body}` : ''}`;
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

/** Prose for the summary: the only headings in it are its own. */
function plainText(text, maxChars) {
  const plain = text.replace(/^#{1,6}\s+/gm, '').trim();
  return plain.length > maxChars ? `${plain.slice(0, maxChars - 1).trimEnd()}…` : plain;
}

/** A heading with the first `max` of `entries` (newest first), and how many more there are. */
function newestFirst(title, entries, max, noun) {
  if (entries.length === 0) {
    return [];
  }
  return [
    '',
    `## ${title} (newest first)`,
    ...entries.slice(0, max).map((entry) => `- ${entry}`),
    ...(entries.length > max ? [`- … (+${entries.length - max} more ${noun})`] : []),
  ];
}

/**
 * Build the markdown session-summary body.
 *
 * @param {object} input
 * @param {Array} input.userMessages      raw user message entries (with .message), oldest first
 * @param {number} input.assistantCount
 * @param {string} [input.lastReply]      the assistant's latest text
 * @param {number} input.turnCount
 * @param {number} input.memoriesSaved
 * @param {Set<string>|string[]} input.editedFiles  written with the edit tools, latest edit last
 * @param {string[]} [input.otherFiles]   filesChangedSince() the session started, newest first
 * @param {Array<{title:string,content:string}>} [input.savedMemories] What/Why/Where of memories saved this session
 * @param {string} input.cwd              for path.relative
 * @param {object} [input.config]         config override (defaults to getConfig())
 * @returns {string}
 */
function buildSessionSummary({
  userMessages = [],
  assistantCount = 0,
  lastReply = '',
  turnCount = 0,
  memoriesSaved = 0,
  editedFiles = [],
  otherFiles = [],
  savedMemories = [],
  cwd = process.cwd(),
  config,
}) {
  const limits = summaryLimits(config),
    prompts = userMessages.map((m) => extractMessageText(m?.message).trim()).filter(Boolean),
    // A dot inside a file name does not end the sentence.
    topics = prompts.toReversed().map((text) =>
      plainText(text, limits.goalChars)
        .split(/[.!?](?=\s|$)|\n/)[0]
        .slice(0, limits.topicChars),
    ),
    files = uniqueEditedPaths(editedFiles)
      .map((file) => path.resolve(cwd, file))
      .toReversed(),
    known = new Set(files.map(normalizePathForCompare)),
    // Forward slashes on every OS, so saved summaries read and search the same everywhere.
    show = (file) => {
      const relative = path.relative(cwd, file).split(path.sep).join('/');
      return !relative || relative.startsWith('../') ? file : relative;
    };

  return [
    '## Goal',
    // Long enough to get past a shared preamble to the actual ask.
    plainText(prompts[0] || 'Session work', limits.goalChars),
    ...newestFirst('Topics Discussed', [...new Set(topics)].filter(Boolean), limits.topics, 'topics'),
    // Prompts late in a session are mostly "yes" and "merge it": the reply says where the work stands.
    ...(lastReply.trim() ? ['', '## Last Reply', plainText(lastReply, limits.goalChars)] : []),
    ...newestFirst('Files Modified', files.map(show), limits.files, 'files'),
    ...newestFirst(
      'Other Files Changed Since The Start, by Scripts or Another Session',
      otherFiles.filter((file) => !known.has(normalizePathForCompare(file))).map(show),
      limits.files,
      'files',
    ),
    // The handoff that matters: what was actually decided, with its What/Why/Where.
    ...newestFirst(
      'Memories Saved',
      savedMemories.map((note) => memoryHandoffLines(note, limits.memoryChars)).toReversed(),
      limits.memories,
      'memories',
    ),
    '',
    '## Accomplished',
    `${memoriesSaved} memories saved, ${assistantCount} assistant turns, ${turnCount} total turns`,
  ].join('\n');
}

/**
 * The summary of a session so far, or null when there is nothing to hand off.
 * `startedAt` (ms) adds the files that scripts and shell commands changed.
 */
async function summarizeSession({ startedAt, ...session }) {
  const otherFiles = startedAt ? await filesChangedSince(session.cwd, startedAt) : [],
    hasHandoff =
      session.userMessages.length > 1 ||
      session.assistantCount >= MIN_REPLIES ||
      session.memoriesSaved > 0 ||
      [...session.editedFiles, ...otherFiles].length > 0;
  return hasHandoff ? buildSessionSummary({ ...session, otherFiles }) : null;
}

module.exports = { buildSessionSummary, summarizeSession };
