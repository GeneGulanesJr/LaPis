'use strict';

/**
 * Hooks-engine: session-summary
 *
 * Pure session-summary builder extracted from
 * extensions/memory-layer/hooks/session-lifecycle.ts:176-208. Uses
 * extractMessageText from prompt-classifiers (de-duplicated).
 */

const path = require('node:path'),
  { uniqueEditedPaths } = require('../claude-code/file-keys'),
  { extractMessageText } = require('./prompt-classifiers');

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
    memoryChars: Math.max(240, snippet),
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
        const re = new RegExp(`\\*\\*${key}\\*\\*:\\s*(.+)`, 'i'),
          m = re.exec(content);
        return m ? `${key}: ${m[1].trim()}` : null;
      })
      .filter(Boolean),
    body = pick.length ? pick.join(' | ') : content.replace(/\s+/g, ' ').trim(),
    line = `${note?.title || 'Memory'}${body ? ` — ${body}` : ''}`;
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

/**
 * Build the markdown session-summary body.
 *
 * @param {object} input
 * @param {Array} input.userMessages      raw user message entries (with .message)
 * @param {number} input.assistantCount
 * @param {number} input.turnCount
 * @param {number} input.memoriesSaved
 * @param {Set<string>|string[]} input.editedFiles
 * @param {Array<{title:string,content:string}>} [input.savedMemories] What/Why/Where of memories saved this session
 * @param {string} input.cwd              for path.relative
 * @param {object} [input.config]         config override (defaults to getConfig())
 * @returns {string}
 */
function buildSessionSummary({
  userMessages = [],
  assistantCount = 0,
  turnCount = 0,
  memoriesSaved = 0,
  editedFiles = [],
  savedMemories = [],
  cwd = process.cwd(),
  config,
}) {
  const limits = summaryLimits(config),
    topics = [];
  for (const m of userMessages) {
    const text = extractMessageText(m?.message);
    if (text) {
      const firstSentence = text.split(/[.!?\n]/)[0].slice(0, limits.topicChars);
      if (firstSentence && !topics.includes(firstSentence)) {
        topics.push(firstSentence);
      }
    }
  }

  // Goal: the first user message's text, regardless of whether `content` is a
  // Plain string (Claude Code transcripts) or an array of parts (Pi extension).
  // The previous `.content?.[0]?.text` chain only worked for the array shape and
  // Fell back to "Session work" for string content — losing the goal for every
  // Claude Code session. extractMessageText handles both shapes.
  {
    const goalText =
        userMessages.length > 0
          ? // Long enough to get past a shared preamble to the actual ask.
            extractMessageText(userMessages[0]?.message)?.slice(0, limits.goalChars) || 'Session work'
          : 'Session work',
      summaryParts = [
        '## Goal',
        goalText,
        '',
        '## Topics Discussed',
        ...topics.slice(0, limits.topics).map((t) => `- ${t}`),
      ],
      files = uniqueEditedPaths(editedFiles);
    if (topics.length > limits.topics) {
      summaryParts.push(`- … (+${topics.length - limits.topics} more topics)`);
    }
    if (files.length > 0) {
      summaryParts.push('', '## Files Modified');
      for (const f of files.slice(0, limits.files)) {
        // Forward slashes on every OS, so saved summaries read and search the same everywhere.
        summaryParts.push(`- ${path.relative(cwd, f).split(path.sep).join('/') || f}`);
      }
      if (files.length > limits.files) {
        summaryParts.push(`- … (+${files.length - limits.files} more files)`);
      }
    }

    // The handoff that matters: what was actually decided, with its What/Why/Where.
    const notes = Array.isArray(savedMemories) ? savedMemories : [];
    if (notes.length > 0) {
      summaryParts.push('', '## Memories Saved');
      for (const note of notes.slice(0, limits.memories)) {
        summaryParts.push(`- ${memoryHandoffLines(note, limits.memoryChars)}`);
      }
      if (notes.length > limits.memories) {
        summaryParts.push(`- … (+${notes.length - limits.memories} more memories)`);
      }
    }

    summaryParts.push(
      '',
      '## Accomplished',
      `${memoriesSaved} memories saved, ${assistantCount} assistant turns, ${turnCount} total turns`,
    );

    return summaryParts.join('\n');
  }
}

module.exports = { buildSessionSummary };
