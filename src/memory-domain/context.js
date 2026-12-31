const { getConfig } = require('../../config');
const { RESULT_LIMITS, RANKING, CONTEXT } = require('../../constants');
const { getContextBudget, summarizeMemoryContent } = require('../hooks-engine/context-builder');
const { memoryHash } = require('../hooks-engine/injection');
const { estimateTokens } = require('../../utils');
const { TRUST_RECALL_SUBQ, TYPE_PRIORITY_CASE, _extractFtsTerms } = require('./search');

// Trust/recall signals come from correlated scalar subqueries (TRUST_RECALL_SUBQ
// in ./search): per-row index seeks instead of materializing full-table GROUP
// BYs of recall_log/symbol_links on every context query. Same values, same
// NULL/0 semantics as the previous LEFT JOIN form.
const TRUST_RECALL_COLUMNS = `
             COALESCE(${TRUST_RECALL_SUBQ.trustScore}, ${RANKING.DEFAULT_TRUST_SCORE}) as trust_score,
             ${TRUST_RECALL_SUBQ.trustScore} as linked_trust,
             ${TRUST_RECALL_SUBQ.recallCount} as recall_count,`;

// Passive captures rank below every hand-saved memory that matches the prompt (#371).
const AUTO_CAPTURE_LAST = "(o.content LIKE '**What**: Auto-detected%')";

const TOPIC_QUERY_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'what',
  'where',
  'when',
  'why',
  'how',
  'did',
  'does',
  'into',
  'instead',
  'keep',
  'answer',
  'concise',
  'you',
  'your',
  'are',
  'was',
  'were',
  'can',
  'could',
  'should',
  'would',
  'will',
  'have',
  'has',
  'had',
  'not',
  'but',
  'all',
  'any',
  'our',
  'its',
  'they',
  'them',
  'then',
  'than',
  'there',
  'here',
  'which',
  'who',
  'about',
  'also',
  'just',
  'please',
  'need',
  'want',
  'some',
  'more',
  'very',
  'been',
  'these',
  'those',
  'only',
  'each',
  'other',
]);

// Enough distinct words for a preamble plus the actual ask; the first 16 alone often missed the ask.
// shortcut: keeps the first 64 by position, so a prompt with more meaningful words loses its tail; weight by rarity if that bites.
const TOPIC_QUERY_MAX_TERMS = 64;

// Strips leading/trailing . / - with index scans: a trailing-anchor regex is polynomial on long '-' runs (CodeQL).
function trimTermPunctuation(term) {
  let start = 0,
    end = term.length;
  while (start < end && './-'.includes(term[start])) {
    start++;
  }
  while (end > start && './-'.includes(term[end - 1])) {
    end--;
  }
  return term.slice(start, end);
}

function topicQueryNeedles(query) {
  const normalized = String(query || '')
    .toLowerCase()
    .trim();
  if (!normalized) {
    return [];
  }

  const phrase = normalized.length <= 120 ? [normalized] : [];
  const terms = (normalized.match(/[\p{L}\p{N}\p{M}_.\/-]+/gu) || [])
    // Sentence punctuation is not part of the word: "list." must match "list".
    .map(trimTermPunctuation)
    .filter((term) => term.length >= 3 && !TOPIC_QUERY_STOP_WORDS.has(term));

  const needles = [
    ...new Set(
      [...phrase, ...[...new Set(terms)].slice(0, TOPIC_QUERY_MAX_TERMS)]
        // SQLite lowers only a to z: "änderung" needs its capital form too, or it misses "Änderung".
        .flatMap((needle) => [needle, needle.replace(/^\P{ASCII}/u, (letter) => letter.toUpperCase())]),
    ),
  ];
  return needles.length > 0 ? needles : [normalized.slice(0, 120)];
}

function buildTopicQueryMatch(needles) {
  const fields = ["lower(coalesce(o.topic_key, ''))", "lower(coalesce(o.title, ''))", "lower(coalesce(o.content, ''))"];
  const whereParts = [];
  const whereParams = [];
  const scoreParts = [];
  const scoreParams = [];

  for (const needle of needles) {
    // Escape the ESCAPE character itself first, then the LIKE wildcards.
    const like = `%${needle.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
    whereParts.push(`(${fields.map((field) => `${field} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    whereParams.push(...fields.map(() => like));
    for (const field of fields) {
      scoreParts.push(`CASE WHEN ${field} LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END`);
      scoreParams.push(like);
    }
  }

  return {
    whereSql: whereParts.join(' OR '),
    scoreSql: scoreParts.length > 0 ? scoreParts.join(' + ') : '0',
    whereParams,
    scoreParams,
  };
}

// FTS candidate prefilter for the LIKE topic scan, so it no longer reads every row (#396).
// _extractFtsTerms keeps only lowercase words of letters and digits without and/or/not, so no FTS operator reaches MATCH.
// Shortcut: mid-word substring hits (e.g. "index" in "reindex") are lost once FTS matches any row; add a trigram index if that matters.
function topicFtsMatch(needles) {
  const terms = [...new Set(needles.flatMap((needle) => _extractFtsTerms(needle).split(' ')).filter(Boolean))];
  return terms.length > 0 ? `{title content topic_key} : (${terms.map((term) => `${term}*`).join(' OR ')})` : null;
}

// Runs build(prefilterSql, prefilterParams) with the FTS prefilter; full scan when FTS errors or finds nothing.
// An empty result with FTS hits elsewhere (e.g. only in the current project) is final: no full scan.
function prefilteredTopicScan(sqlJson, ftsMatch, build) {
  if (ftsMatch) {
    try {
      const rows = sqlJson(
        ...build('AND o.id IN (SELECT rowid FROM observations_fts WHERE observations_fts MATCH ?)', [ftsMatch]),
      );
      if (
        rows.length > 0 ||
        sqlJson('SELECT 1 FROM observations_fts WHERE observations_fts MATCH ? LIMIT 1', [ftsMatch]).length > 0
      ) {
        return rows;
      }
    } catch {
      // Fall through to the full scan.
    }
  }
  return sqlJson(...build('', []));
}

function context(deps, args) {
  const { sqlJson, jsonErrNoExit } = deps;
  const countObservationsByProjectAndType = deps.countObservationsByProjectAndType || (() => 0);

  const project = args.project || null;
  const limit = parseInt(args.limit || String(getConfig().context_limit), 10);
  const rawBudget = parseInt(args['token-budget'], 10);
  const tokenBudget = Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : 0;
  const truncateChars =
    typeof args['truncate-chars'] === 'string' || typeof args['truncate-chars'] === 'number'
      ? parseInt(args['truncate-chars'], 10) || undefined
      : getContextBudget({ contextWindow: parseInt(args['context-window'], 10) || undefined }).truncate_content_chars;
  const fetchCeiling = tokenBudget > 0 ? Math.max(limit, limit * 3) : limit;
  const topicKey = args['topic-key'] || null;
  const topicQuery = args.query || null;
  const deep = args.deep === 'true' || args.deep === true;
  const crossProject = !project || args['all-projects'] === 'true' || args['all-projects'] === true;
  if (!project && !crossProject) {
    return jsonErrNoExit('Missing --project');
  }

  const sessions = project
    ? sqlJson(
        `
    SELECT id, project, started_at, ended_at, memories_saved
    FROM session_log
    WHERE project = ?
    ORDER BY started_at DESC
    LIMIT ${RESULT_LIMITS.RECENT_SESSIONS}
  `,
        [project],
      )
    : [];

  const personal = sqlJson(`
    SELECT id, title, type, scope, topic_key, expires_at, created_at
    FROM observations
    WHERE scope = 'personal' AND deleted_at IS NULL
      AND (expires_at IS NULL OR expires_at > datetime('now'))
    ORDER BY created_at DESC
    LIMIT ${RESULT_LIMITS.PERSONAL_OBSERVATIONS}
  `);

  let obsQuery, obsParams, topicScan, topicFts;
  if (crossProject) {
    const crossLimit = deep
      ? Math.min(fetchCeiling * CONTEXT.CROSS_PROJECT_DEEP_MULTIPLIER, CONTEXT.CROSS_PROJECT_DEEP_MAX)
      : fetchCeiling;
    obsQuery = `
      SELECT o.id, o.title, o.content, o.type, o.scope, o.topic_key, o.project, o.created_at,
${TRUST_RECALL_COLUMNS}
             ${TYPE_PRIORITY_CASE} as type_priority
      FROM observations o
      WHERE o.deleted_at IS NULL AND o.type != 'skill' AND o.scope = 'project'
        AND (o.expires_at IS NULL OR o.expires_at > datetime('now'))
      ORDER BY recall_count DESC, trust_score DESC, type_priority DESC, o.created_at DESC
      LIMIT ?
    `;
    obsParams = [crossLimit];
  } else if (topicKey || topicQuery) {
    const topicLimit = deep
      ? Math.min(fetchCeiling * CONTEXT.CROSS_PROJECT_DEEP_MULTIPLIER, CONTEXT.CROSS_PROJECT_DEEP_MAX)
      : fetchCeiling;
    if (topicQuery) {
      const needles = topicQueryNeedles(topicQuery),
        match = buildTopicQueryMatch(needles);
      topicScan = (prefilterSql, prefilterParams) => [
        `
        WITH topic_matches AS (
          SELECT id, ${match.scoreSql} as match_score
          FROM observations o
          WHERE project = ? AND deleted_at IS NULL AND type != 'skill'
            AND (expires_at IS NULL OR expires_at > datetime('now'))
            AND (${match.whereSql})
            ${prefilterSql}
          ORDER BY ${AUTO_CAPTURE_LAST}, match_score DESC, created_at DESC
          LIMIT ?
        )
        SELECT o.id, o.title, o.content, o.type, o.scope, o.topic_key, o.created_at,
${TRUST_RECALL_COLUMNS}
               ${TYPE_PRIORITY_CASE} as type_priority
        FROM observations o
        JOIN topic_matches tm ON o.id = tm.id
        ORDER BY ${AUTO_CAPTURE_LAST}, tm.match_score DESC, recall_count DESC, trust_score DESC, type_priority DESC, o.created_at DESC
      `,
        [...match.scoreParams, project, ...match.whereParams, ...prefilterParams, topicLimit],
      ];
      topicFts = topicFtsMatch(needles);
    } else {
      obsQuery = `
        SELECT o.id, o.title, o.content, o.type, o.scope, o.topic_key, o.created_at,
${TRUST_RECALL_COLUMNS}
                 CASE
                   WHEN o.topic_key = ? THEN ${CONTEXT.TOPIC_MATCH_BOOST}
                   WHEN o.type = 'decision' THEN ${RANKING.TYPE_PRIORITY.decision} WHEN o.type = 'architecture' THEN ${RANKING.TYPE_PRIORITY.architecture}
                   WHEN o.type = 'bugfix' THEN ${RANKING.TYPE_PRIORITY.bugfix} WHEN o.type = 'pattern' THEN ${RANKING.TYPE_PRIORITY.pattern}
                   WHEN o.type = 'preference' THEN ${RANKING.TYPE_PRIORITY.preference} WHEN o.type = 'config' THEN ${RANKING.TYPE_PRIORITY.config}
                   WHEN o.type = 'discovery' THEN ${RANKING.TYPE_PRIORITY.discovery} WHEN o.type = 'learning' THEN ${RANKING.TYPE_PRIORITY.learning}
                   ELSE 0
                 END as type_priority
        FROM observations o
        WHERE o.project = ? AND o.deleted_at IS NULL AND o.type != 'skill'
          AND (o.expires_at IS NULL OR o.expires_at > datetime('now'))
        ORDER BY recall_count DESC, CASE WHEN o.topic_key = ? THEN ${CONTEXT.TOPIC_MATCH_BOOST} ELSE type_priority END DESC, trust_score DESC, o.created_at DESC
        LIMIT ?
      `;
      obsParams = [topicKey, project, topicKey, topicLimit];
    }
  } else {
    obsQuery = `
      SELECT o.id, o.title, o.content, o.type, o.scope, o.topic_key, o.created_at,
${TRUST_RECALL_COLUMNS}
             ${TYPE_PRIORITY_CASE} as type_priority
      FROM observations o
      WHERE o.project = ? AND o.deleted_at IS NULL AND o.type != 'skill'
        AND (o.expires_at IS NULL OR o.expires_at > datetime('now'))
      ORDER BY recall_count DESC, type_priority DESC, trust_score DESC, o.created_at DESC
      LIMIT ?
    `;
    obsParams = [project, fetchCeiling];
  }
  const observations = topicScan ? prefilteredTopicScan(sqlJson, topicFts, topicScan) : sqlJson(obsQuery, obsParams);

  const excludedSet = new Set(CONTEXT.EXCLUDED_TYPES);
  const filtered = observations.filter((o) => !excludedSet.has(o.type));

  const budgeted = tokenBudget > 0 ? applyTokenBudget(filtered, tokenBudget, truncateChars) : filtered;
  const truncatedCount = budgeted.filter((o) => o._truncated).length;

  // Passive context injection does not write to recall_log — it is not a search
  // Recall and logging here (even as was_useful=0) poisons ranking useful_ratio.

  // Supplemental cross-project suggestions: when project-scoped, also find
  // Relevant memories from other projects so insights transfer across projects.
  let crossProjectSuggestions = [];
  if (!crossProject && project && filtered.length > 0 && topicQuery) {
    const supplementLimit = CONTEXT.CROSS_PROJECT_SUPPLEMENT_LIMIT || 3,
      needles = topicQueryNeedles(topicQuery),
      match = buildTopicQueryMatch(needles);
    crossProjectSuggestions = prefilteredTopicScan(sqlJson, topicFtsMatch(needles), (prefilterSql, prefilterParams) => [
      `
        SELECT o.id, o.title, o.type, o.project, o.created_at,
               COALESCE(sl.trust_score, ${RANKING.DEFAULT_TRUST_SCORE}) as trust_score,
               ${match.scoreSql} as match_score
        FROM observations o
        LEFT JOIN symbol_links sl ON sl.memory_id = CAST(o.id AS TEXT)
        WHERE o.deleted_at IS NULL AND o.type != 'skill'
          AND o.scope = 'project' AND o.project != ?
          AND NOT ${AUTO_CAPTURE_LAST}
          AND (o.expires_at IS NULL OR o.expires_at > datetime('now'))
          AND (${match.whereSql})
          ${prefilterSql}
        GROUP BY o.id
        ORDER BY ${AUTO_CAPTURE_LAST}, match_score DESC, trust_score DESC, o.created_at DESC
        LIMIT ?`,
      [...match.scoreParams, project, ...match.whereParams, ...prefilterParams, supplementLimit],
    ]);
  }

  const totalAll = countObservationsByProjectAndType(crossProject ? null : project);

  return {
    sessions,
    personal,
    observations: budgeted,
    cross_project_suggestions: crossProjectSuggestions,
    project: project || null,
    cross_project: crossProject,
    topic: topicKey || topicQuery || null,
    stats: {
      total_memories: totalAll,
      total_personal: personal.length,
      cross_project_suggestions: crossProjectSuggestions.length,
      ...(tokenBudget > 0
        ? {
            budget_used: budgeted.reduce((sum, o) => sum + (o._tokens || 0), 0),
            budget_tokens: tokenBudget,
            truncated_count: truncatedCount,
            total_count: filtered.length,
          }
        : {}),
    },
  };
}

function applyTokenBudget(observations, budget, truncateChars) {
  const result = [];
  let used = 0;

  if (budget < (CONTEXT.TOKEN_BUDGET_MIN || 500)) {
    const limit = CONTEXT.HEADERS_ONLY_LIMIT || 3;
    for (const obs of observations.slice(0, limit)) {
      const header = `[#${obs.id}] [${obs.type}] ${obs.title} trust=${obs.trust_score}`;
      const tokens = estimateTokens(header);
      if (used + tokens > budget) {
        break;
      }
      result.push({ ...obs, content: '', _truncated: true, _tokens: tokens, _hash: memoryHash(obs) });
      used += tokens;
    }
    return result;
  }

  for (const obs of observations) {
    const fullText = `${obs.title}\n${obs.content || ''}`;
    const fullTokens = estimateTokens(fullText);

    if (used + fullTokens <= budget) {
      result.push({ ...obs, _tokens: fullTokens });
      used += fullTokens;
      // oxlint-disable-next-line no-continue
      continue;
    }

    // Derived from the context budget (snippet_chars / 2, never below 100) so
    // truncation grows with the model window instead of being pinned to 100.
    const truncChars =
      truncateChars || getContextBudget().truncate_content_chars || CONTEXT.TRUNCATE_CONTENT_CHARS || 100;
    // What/Why/Learned in short says more than the first characters of the text.
    const truncContent = summarizeMemoryContent(obs.content, truncChars) || '';
    const truncTokens = estimateTokens(`${obs.title}\n${truncContent}`);

    if (used + truncTokens <= budget) {
      result.push({
        ...obs,
        content: truncContent,
        _truncated: true,
        _tokens: truncTokens,
        _hash: memoryHash(obs),
      });
      used += truncTokens;
      // oxlint-disable-next-line no-continue
      continue;
    }

    const header = `[#${obs.id}] [${obs.type}] ${obs.title} trust=${obs.trust_score}`;
    const headerTokens = estimateTokens(header);
    if (used + headerTokens <= budget) {
      result.push({ ...obs, content: '', _truncated: true, _tokens: headerTokens, _hash: memoryHash(obs) });
      used += headerTokens;
      // oxlint-disable-next-line no-continue
      continue;
    }

    break;
  }

  return result;
}

module.exports = { AUTO_CAPTURE_LAST, context, topicQueryNeedles, buildTopicQueryMatch, applyTokenBudget };
