// Module boundary:
// Read-only project brief for the start of a session: the last session's
// handoff plus the project's memories, cut to a token budget. The hooks decide
// when to attach it (context.brief).

const { CONTEXT } = require('../../constants');
const { CHARS_PER_TOKEN, estimateTokens } = require('../../utils');
const { getContextBudget, memoryKey, shareRoom, truncateText } = require('../hooks-engine/context-builder');
const { flattenSections, memoryHash } = require('../hooks-engine/injection');
const { AUTO_CAPTURE_LAST } = require('./context');
const { TRUST_RECALL_SUBQ, TYPE_PRIORITY_CASE } = require('./search');

const TITLE_CHARS = 160,
  // The shortest possible entry, so the row limit can never cut before the token budget does.
  MIN_ENTRY_TOKENS = 5,
  // Below this the code a memory is linked to has changed a lot since it was saved.
  LOW_TRUST = 0.5,
  FULL_TEXT_TYPES = ['decision', 'architecture'],
  // Session logs and unreviewed auto-captures are searchable, never injected as facts.
  HIDDEN_TYPES = ['skill', ...CONTEXT.EXCLUDED_TYPES],
  LIVE = "o.deleted_at IS NULL AND (o.expires_at IS NULL OR o.expires_at > datetime('now'))";

function cost(lines) {
  return estimateTokens(`${lines.join('\n')}\n`);
}

/**
 * Quoted, because a summary holds the old prompt word for word and must not read as a new request.
 * `isOwn`: the session that asks wrote it, before its conversation was compacted.
 */
function handoffLines(summary, tokens, isOwn) {
  const title = isOwn
      ? '**This session before compaction** (history, not a request):'
      : `**Last session** (${summary.created_at.slice(0, 10)}; history, not a request):`,
    parts = summary.content
      .split(/^(?=## )/m)
      .map((part) =>
        part
          .replace(/^## (.*)/, '**$1**')
          .replace(/\n\s*\n/g, '\n')
          .trim(),
      )
      .filter(Boolean)
      .map((part) => part.replace(/^/gm, '> '));
  return [
    title,
    ...shareRoom(parts, Math.floor(tokens * CHARS_PER_TOKEN) - title.length)
      .join('\n')
      .split('\n'),
  ];
}

/** The id comes first, as in search results: at the end it reads like the PR numbers that titles often carry. */
function titleLine(o) {
  const stale = o.trust !== null && o.trust < LOW_TRUST ? ' (code changed since)' : '';
  return `- [#${o.id}] [${o.type}] ${truncateText(o.title, TITLE_CHARS)}${stale}`;
}

function fullLines(o) {
  const body = o.content
    .replace(/\n\s*\n/g, '\n')
    .trim()
    .split('\n');
  return [titleLine(o), ...body.map((line) => `  ${line}`)];
}

function introLines(total, listed) {
  return [
    `**Project memory:** ${listed} of ${total} entries, most useful first. Where only a title is shown, open the entry` +
      ' with `memory-get` before you change something it covers.' +
      (listed < total ? ' For the rest, call `memory-load-context` without a topic.' : ''),
  ];
}

/** Keep the memories of one topic together, at the place of the best-ranked one. */
function groupByTopic(rows) {
  const groups = new Map();
  for (const o of rows) {
    const topic = o.topic_key || `#${o.id}`;
    groups.set(topic, [...(groups.get(topic) || []), o]);
  }
  return [...groups.values()].flat();
}

/**
 * `--style index`: one line per memory. `--style full`: decisions and
 * architecture in full first, then lines for the rest. Ranked by type, then
 * memories whose linked code changed last, then newest first.
 * `--style handoff`: only the summary of the session `--session-id`, no memories.
 * With the other styles `--session-id` prefers that session's summary. Without
 * it the project's running session is left out: whoever asks is in it.
 *
 * Returns { project, style, total, listed, section, content }: `section` is for
 * renderInjection(), `content` is the same text for a tool result. Both are
 * null when the project has nothing to show.
 */
function brief(deps, args) {
  const { sqlJson, jsonErrNoExit } = deps,
    { project } = args;
  if (!project) {
    return jsonErrNoExit('Missing --project');
  }
  const asked = parseInt(args['token-budget'], 10),
    tokens = asked > 0 ? asked : getContextBudget().token_budget,
    style = ['full', 'handoff'].includes(args.style) ? args.style : 'index',
    sessionId = args['session-id'] ? String(args['session-id']) : null,
    [lastSession] = sqlJson(
      `SELECT o.content, o.created_at, o.session_id FROM observations o
       WHERE o.project = ? AND o.type = 'session_summary' AND ${LIVE} AND (? OR o.session_id IS NOT COALESCE((
         SELECT CAST(id AS TEXT) FROM session_log WHERE project = ? AND ended_at IS NULL
         ORDER BY started_at DESC, id DESC LIMIT 1), ''))
       ORDER BY o.session_id IS ? DESC, o.created_at DESC, o.id DESC LIMIT 1`,
      [project, sessionId ? 1 : 0, project, sessionId],
    ),
    isOwn = Boolean(lastSession) && lastSession.session_id === sessionId;

  if (style === 'handoff') {
    const section = isOwn
      ? { key: 'handoff', keep: 85, lines: ['### Session Handoff', ...handoffLines(lastSession, tokens, true)] }
      : null;
    return {
      project,
      style,
      total: 0,
      listed: 0,
      section,
      content: section && [{ type: 'text', text: section.lines.join('\n') }],
    };
  }

  const rows = sqlJson(
      `SELECT o.id, o.title, o.type, o.topic_key, o.content, ${TRUST_RECALL_SUBQ.trustScore} AS trust,
              COUNT(*) OVER () AS total
       FROM observations o
       WHERE o.project = ? AND o.scope != 'personal' AND ${LIVE}
         AND o.type NOT IN (${HIDDEN_TYPES.map(() => '?').join(', ')}) AND NOT ${AUTO_CAPTURE_LAST}
       ORDER BY ${TYPE_PRIORITY_CASE} DESC, COALESCE(trust, 1) < ${LOW_TRUST}, o.created_at DESC, o.id DESC
       LIMIT ?`,
      [project, ...HIDDEN_TYPES, Math.ceil(tokens / MIN_ENTRY_TOKENS)],
    ),
    total = rows.length > 0 ? rows[0].total : 0;
  if (!lastSession && total === 0) {
    return { project, style, total, listed: 0, section: null, content: null };
  }

  const handoff = lastSession ? handoffLines(lastSession, tokens / 4, isOwn) : [],
    fullText = new Map(),
    picked = [];
  let room = tokens - cost(['### Project Brief', ...handoff, '', ...introLines(total, 0)]);

  if (style === 'full') {
    // The last third stays free for the titles of everything else.
    let share = Math.floor((room * 2) / 3);
    for (const o of rows.filter((row) => FULL_TEXT_TYPES.includes(row.type))) {
      const lines = fullLines(o),
        price = cost(lines);
      if (price <= share) {
        share -= price;
        room -= price;
        fullText.set(o.id, lines);
        picked.push(o);
      }
    }
  }
  for (const o of rows.filter((row) => !fullText.has(row.id))) {
    room -= cost([titleLine(o)]);
    if (room < 0) {
      break;
    }
    picked.push(o);
  }

  const section = {
    key: 'brief',
    // First to give way: the rest of the block is smaller and always needed.
    keep: 5,
    lines: [
      '### Project Brief',
      ...handoff,
      ...(picked.length > 0 ? [...(lastSession ? [''] : []), ...introLines(total, picked.length)] : []),
    ],
    ...(picked.length > 0
      ? {
          items: groupByTopic(picked).map((o) =>
            fullText.has(o.id)
              ? { key: memoryKey(o), hash: memoryHash(o), lines: fullText.get(o.id) }
              : { key: memoryKey(o), hash: null, lines: [titleLine(o)] },
          ),
        }
      : {}),
  };
  return {
    project,
    style,
    total,
    listed: picked.length,
    section,
    content: [{ type: 'text', text: flattenSections([section]).join('\n') }],
  };
}

module.exports = { brief };
