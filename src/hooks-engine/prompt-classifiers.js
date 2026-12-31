'use strict';

/**
 * Hooks-engine: prompt-classifiers
 *
 * Pure prompt/message classifiers extracted from
 * extensions/memory-layer/hooks/context-injection.ts (extractUserPrompt,
 * contentToText, is*Prompt classifiers) plus the extractMessageText helper that
 * was duplicated in passive-capture.ts and session-lifecycle.ts.
 */

function contentToText(content) {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed || null;
  }

  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (typeof part === 'string') {
          return part;
        }
        if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
          return part.text;
        }
        return '';
      })
      .join('\n')
      .trim();
    return text || null;
  }

  return null;
}

function extractUserPrompt(event) {
  const eventAny = event;
  const candidates = [eventAny?.prompt, eventAny?.input, eventAny?.query];
  const messages = Array.isArray(eventAny?.messages) ? eventAny.messages : [];

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === 'user') {
      candidates.push(message.content);
      break;
    }
  }

  for (const candidate of candidates) {
    const text = contentToText(candidate);
    if (text) {
      return text.length > 500 ? `${text.slice(0, 500)}...` : text;
    }
  }

  return null;
}

// Claude Code runs UserPromptSubmit for these too, but no person typed them (#370).
// Anchored to a line start: a prompt that only mentions such a tag keeps its text.
const NOTIFICATION_RE =
  /^[ \t]*<(task-notification|agent-message|cross-session-message|teammate-message|system-reminder)\b[^>]{0,500}>[\s\S]*?<\/\1>/gm;

/** The user's own words: '' when the prompt holds only agent or system notifications. */
function stripNotifications(prompt) {
  return prompt.replace(NOTIFICATION_RE, '').trim();
}

function isSourceAuthoritativePrompt(prompt) {
  if (!prompt) {
    return false;
  }

  const normalized = prompt.toLowerCase();
  return (
    /\bcurrent source\b/.test(normalized) ||
    /\bcurrent code\b/.test(normalized) ||
    /\bfrom the code\b/.test(normalized) ||
    /\banswer from (?:the )?code\b/.test(normalized)
  );
}

function isHistoricalMemoryPrompt(prompt) {
  if (!prompt) {
    return false;
  }

  const normalized = prompt.toLowerCase();
  return (
    /\bwhy did\b/.test(normalized) ||
    /\bwhat bug led to\b/.test(normalized) ||
    /\brationale\b/.test(normalized) ||
    /\bdecision\b/.test(normalized) ||
    /\bchoose\b/.test(normalized) ||
    /\bchose\b/.test(normalized)
  );
}

const WORD_CHAR = /\w/;
const WS_CHAR = /\s/;

// Linear-time equivalent of the former polynomial-ReDoS regex
// /\bcurrent\s+\w*\s*module\b/ (`\s+\w*\s*` let whitespace split
// ambiguously). Matches when "current" starts at a word boundary, followed
// by whitespace, an optional word run and optional whitespace, then the
// literal "module" at a word boundary.
function hasCurrentModulePrompt(normalized) {
  const n = normalized.length;
  let from = 0;
  let idx;
  while ((idx = normalized.indexOf('current', from)) !== -1) {
    from = idx + 7;
    if (idx > 0 && WORD_CHAR.test(normalized[idx - 1])) {
      continue; // \b before "current" fails
    }
    let j = idx + 7;
    while (j < n && WS_CHAR.test(normalized[j])) {
      j++; // \s+
    }
    if (j === idx + 7) {
      continue; // \s+ requires at least one whitespace char
    }
    let wordEnd = j;
    while (wordEnd < n && WORD_CHAR.test(normalized[wordEnd])) {
      wordEnd++; // \w*
    }
    let wsEnd = wordEnd;
    while (wsEnd < n && WS_CHAR.test(normalized[wsEnd])) {
      wsEnd++; // \s*
    }
    for (let c = j; c <= wsEnd; c++) {
      if (normalized.startsWith('module', c)) {
        const after = c + 6;
        if (after === n || !WORD_CHAR.test(normalized[after])) {
          return true;
        }
      }
    }
  }
  return false;
}

function isNavigationPrompt(prompt) {
  if (!prompt) {
    return false;
  }

  const normalized = prompt.toLowerCase();
  return (
    /\b(where|module|file|hook|wired|location|path|lives|implemented|implementation|identify)\b/.test(normalized) ||
    hasCurrentModulePrompt(normalized)
  );
}

// Verbs that ask for a change of the code.
const CHANGE_VERB =
    '(?:add|create|build|implement|fix|refactor|modify|update|change|remove|delete|write|rewrite|replace|extend|extract|move|rename|migrate|wire up|integrate)\\b',
  // {0,3}: without a limit, long pasted text could make the patterns below slow.
  FILLERS = '(?:(?:please|also|now|just|then|first|and|but|so|ok|okay|hey|hi)[, ]+){0,3}',
  LEAD = `[^a-z]*${FILLERS}`,
  QUESTION =
    '(?:(?:what|where|why|how|who)s?|which|when (?:is|are|do|does|did|will|should|can)|is|are|was|were|does|did|has|(?:do|have) (?:i|we|you|they)|should)\\b',
  CHANGE_RE = new RegExp(`\\b${CHANGE_VERB}`),
  SENTENCE_END_RE = /(?<=[.?!])\s+|[\r\n]+/,
  ASKS_RE = new RegExp(`^${LEAD}(?:${QUESTION}|(?:can|could|would|will|explain|describe|tell me|show me)\\b)|\\?$`),
  // "Fix it", "…, can you fix it?" and "Can you check the path and fix it?", but not "How do I add and remove it?".
  ORDER_RE = new RegExp(
    [
      `^${LEAD}${CHANGE_VERB}`,
      `(?:^[^a-z]*|, |\\band )${FILLERS}(?:can|could|would|will) (?:you|we) ${FILLERS}${CHANGE_VERB}`,
      `^(?!${LEAD}${QUESTION}).*(?:, |\\b(?:and|then) )${FILLERS}${CHANGE_VERB}`,
    ].join('|'),
  );

function isPreflightWorthyPrompt(prompt) {
  if (!prompt) {
    return false;
  }
  const normalized = prompt.toLowerCase();
  // A verb such as "add" wins over topic words such as "file" or "decision". A prompt that asks something needs an order too.
  if (CHANGE_RE.test(normalized)) {
    const sentences = normalized.split(SENTENCE_END_RE);
    return !sentences.some((s) => ASKS_RE.test(s)) || sentences.some((s) => ORDER_RE.test(s));
  }
  // Skip prompts that are purely questions/navigation/history
  if (isSourceAuthoritativePrompt(prompt) || isHistoricalMemoryPrompt(prompt) || isNavigationPrompt(prompt)) {
    return false;
  }
  // Heavily question-shaped prompts (starts with question words)
  if (/^(what|where|when|who|how many|does|is there|can you explain|tell me about)\b/.test(normalized)) {
    return false;
  }
  // Must contain at least one other coding signal
  const codingSignals = [
    /\b(feature|bug|issue|test|function|module|component|endpoint|route)\b/,
    /\b(make it|ensure|so that|need to|should|let's|let me)\b/,
  ];
  return codingSignals.some((re) => re.test(normalized));
}

/**
 * Extract plain text from a Pi message object (string content or text content-parts).
 * De-duplicated from passive-capture.ts and session-lifecycle.ts.
 */
function extractMessageText(msg) {
  if (!msg) {
    return '';
  }
  if (typeof msg.content === 'string') {
    return msg.content;
  }
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text || '')
      .join(' ');
  }
  return '';
}

module.exports = {
  contentToText,
  extractUserPrompt,
  stripNotifications,
  isSourceAuthoritativePrompt,
  isHistoricalMemoryPrompt,
  isNavigationPrompt,
  isPreflightWorthyPrompt,
  extractMessageText,
};
