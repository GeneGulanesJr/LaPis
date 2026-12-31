'use strict';

/**
 * Claude Code bridge: transcript reader.
 *
 * Claude Code has no sessionManager.getEntries(); SessionEnd hands us a
 * `transcript_path` pointing at a .jsonl file of entries. This module parses
 * it into the shape session-summary.js consumes: { userMessages,
 * assistantMessageCount, lastAssistantText }.
 *
 * Streaming + tolerant: unknown/partial line shapes and malformed JSON lines
 * are skipped, never thrown.
 */

const fs = require('node:fs'),
  readline = require('node:readline'),
  { extractMessageText, stripNotifications } = require('../../hooks-engine/prompt-classifiers');

/**
 * Parse a single transcript line into an entry object, or null if it isn't a
 * usable record. Tolerant of malformed JSON and non-object shapes.
 */
function parseTranscriptLine(line) {
  if (!line || typeof line !== 'string') {
    return null;
  }
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') {
    return null;
  }
  return obj;
}

// User-role text that no person typed: shell output, slash-command tags, notes from Claude Code itself.
const NON_PROMPT_PREFIX =
    /^(?:<(?:bash-|command-|local-command-|task-notification|system-reminder)|This session is being continued from a previous conversation|Tool loaded\.$)/,
  // A message typed while the agent was working arrives inside this wrapper.
  MID_TURN_RE = /^The user sent a new message while you were working:\n([\s\S]*?)\n\nThis is how Claude Code surfaces /;

/** What the person typed: '' when the entry holds only text from Claude Code. */
function typedText(message) {
  const text = stripNotifications(extractMessageText(message) || ''),
    typed = (MID_TURN_RE.exec(text)?.[1] ?? text)
      .replace(/<\/?pasted_content\b[^>]*>|\[Request interrupted by user[^\]]*\]/g, '')
      .trim();
  return NON_PROMPT_PREFIX.test(typed) ? '' : typed;
}

/**
 * Reduce a parsed entry into the transcript summary accumulator. Mutates acc.
 */
function classifyEntry(entry, acc) {
  // Claude Code transcript entries are typically { type: 'user'|'assistant',
  // Message: { role, content } } but may also carry role at the top level.
  const message = entry.message || null,
    role = message?.role || entry.role;
  if (!role) {
    return;
  }

  if (role === 'user') {
    // Meta entries, slash-command tags, `! cmd` shell output and injected
    // notifications are user-role but not prompts; they can carry secrets.
    if (entry.isMeta || entry.isCompactSummary) {
      return;
    }
    const content = typedText(message);
    if (content) {
      acc.userMessages.push({ message: { role, content } });
    }
    return;
  }

  if (role === 'assistant') {
    acc.assistantMessageCount++;
    const text = extractMessageText(message);
    if (text && text.trim()) {
      acc.lastAssistantText = text;
    }
  }
}

/**
 * Read a Claude Code transcript_path (.jsonl) into a summary shape.
 *
 * @param {string} transcriptPath
 * @returns {{ userMessages: Array, assistantMessageCount: number, lastAssistantText: string|null }}
 */
function readTranscript(transcriptPath) {
  const acc = { userMessages: [], assistantMessageCount: 0, lastAssistantText: null };
  if (!transcriptPath) {
    return acc;
  }

  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return acc;
  }

  for (const line of raw.split(/\r?\n/)) {
    const entry = parseTranscriptLine(line);
    if (entry) {
      classifyEntry(entry, acc);
    }
  }

  return acc;
}

/**
 * Streaming variant for large transcripts. Reads line-by-line via readline.
 * Resolves with the same summary shape as readTranscript.
 */
async function readTranscriptStream(transcriptPath) {
  const acc = { userMessages: [], assistantMessageCount: 0, lastAssistantText: null };
  if (!transcriptPath) {
    return acc;
  }

  let stream;
  try {
    stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' });
  } catch {
    return acc;
  }

  {
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      const entry = parseTranscriptLine(line);
      if (entry) {
        classifyEntry(entry, acc);
      }
    }
    return acc;
  }
}

module.exports = { readTranscript, readTranscriptStream, parseTranscriptLine, classifyEntry };
