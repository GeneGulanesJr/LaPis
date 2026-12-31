const fs = require('fs');
const path = require('path');
const { ensureDb, sqlJson, sqlRaw } = require('../../db');
const { CHARS_PER_TOKEN, estimateTokens } = require('../../utils');
const { getConfig } = require('../../config');
const { getContextBudget } = require('../hooks-engine/context-builder');
const { createCodeIndexRepository } = require('./repos');

/** Code-search tuning (config `search.*`), with the old constants as fallbacks. */
function searchTuning() {
  const cfg = getConfig().search || {},
    positive = (v, fallback) => {
      const n = typeof v === 'number' ? v : parseInt(v, 10);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
    };
  return {
    candidate_multiplier: positive(cfg.candidate_multiplier, 6),
    body_match_lines: positive(cfg.body_match_lines, 50),
    body_match_chars: positive(cfg.body_match_chars, 400),
    body_scan_files: positive(cfg.body_scan_files, 300),
  };
}

// start_byte/end_byte come from web-tree-sitter's startIndex/endIndex, which are
// UTF-16 string indices, not UTF-8 byte offsets (#387).
function sourceSliceFromRow(row) {
  return row.content.slice(row.start_byte, row.end_byte);
}

function getCodeSource(repoName, filePath, symbolName, repository = null) {
  ensureDb();
  const repo = repository || createCodeIndexRepository(require('../../db'));

  // The symbol index stores absolute file paths; resolve repo-relative inputs
  // (e.g. lib/helper.js, ./x, ../y) against the indexed repo root.
  let resolvedPath = filePath;
  if (!path.isAbsolute(filePath)) {
    const repoRow = repo.findRepoByName(repoName);
    if (!repoRow || !repoRow.path) {
      return { success: false, error: `Repo "${repoName}" not found; cannot resolve relative path "${filePath}"` };
    }
    resolvedPath = path.resolve(repoRow.path, filePath);
  }

  const row = repo.findSymbolSource({ repoName, filePath: resolvedPath, symbolName });
  if (!row) {
    return {
      success: false,
      error: `Symbol "${symbolName}" not found in ${resolvedPath} (repo-relative paths like lib/helper.js are resolved against the repo root)`,
    };
  }

  return {
    success: true,
    repo: repoName,
    file: filePath,
    symbol: row.name,
    kind: row.kind,
    start_line: row.start_line,
    end_line: row.end_line,
    source: sourceSliceFromRow(row),
  };
}

/** Where the indexed source is in the file as it is now; `stale` when that code changed or is gone. */
function currentPlace(symbol, content, source) {
  const indexed = { start_line: symbol.start_line, end_line: symbol.end_line };
  let now;
  try {
    now = fs.readFileSync(symbol.file_path, 'utf8');
  } catch {
    return { ...indexed, stale: true };
  }
  if (now === content) {
    return indexed;
  }
  const at = now.indexOf(source);
  if (at < 0) {
    return { ...indexed, stale: true };
  }
  const start_line = now.slice(0, at).split('\n').length;
  return { start_line, end_line: start_line + source.split('\n').length - 1 };
}

/**
 * Source of several symbols in one call, by name or `Class.method`. What does not
 * fit the token budget is listed with its place instead of cut without a word.
 */
function getCodeSources(repoName, names, { filePath = null, tokenBudget = 0 } = {}, repository = null) {
  ensureDb();
  const repo = repository || createCodeIndexRepository(require('../../db')),
    repoRow = repo.findRepoByName(repoName);
  if (!repoRow) {
    return { error: `Repo "${repoName}" not found` };
  }
  const budget = tokenBudget > 0 ? tokenBudget : getContextBudget().token_budget,
    result = { repo: repoName, sources: [], omitted: [], not_found: [] };
  let used = 0;
  for (const name of names) {
    const [symbol, ...others] = repo.findSymbolsByName({
      repoId: repoRow.id,
      symbolName: name,
      filePath: filePath && path.resolve(repoRow.path, filePath),
    });
    if (!symbol) {
      result.not_found.push(name);
      // oxlint-disable-next-line no-continue
      continue;
    }
    const content = repo.getFileContent(symbol.file_id),
      source = sourceSliceFromRow({ ...symbol, content }),
      sameName = others.filter((o) => o.kind === symbol.kind).map((o) => `${o.file_path}:${o.start_line}`),
      place = {
        symbol: symbol.qualified_name || symbol.name,
        kind: symbol.kind,
        file: symbol.file_path,
        ...currentPlace(symbol, content, source),
      },
      room = Math.floor((budget - used) * CHARS_PER_TOKEN);
    if (source.length > room && result.sources.length > 0) {
      result.omitted.push({ ...place, tokens: estimateTokens(source) });
      // oxlint-disable-next-line no-continue
      continue;
    }
    // Only the first can be too long on its own: give its start, up to a whole line.
    const shown = source.length > room ? source.slice(0, Math.max(source.lastIndexOf('\n', room), 0)) : source;
    result.sources.push({
      ...place,
      source: shown,
      ...(shown.length < source.length ? { omitted_lines: source.slice(shown.length + 1).split('\n').length } : {}),
      ...(sameName.length > 0 ? { same_name: sameName.slice(0, 10), same_name_total: sameName.length } : {}),
    });
    used += estimateTokens(shown);
  }
  return result;
}

function tokenize(text) {
  return (
    (text || '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .match(/[a-z_][a-z0-9_]{1,}/g) || []
  );
}

function ensureCodeFts() {
  const ftsCheck = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='code_symbols_fts'");
  if (!ftsCheck.length) {
    sqlRaw(`CREATE VIRTUAL TABLE IF NOT EXISTS code_symbols_fts USING fts5(
      name, kind, signature, docstring, file_path, body_preview, content=code_symbols, content_rowid=id)`);
  }
}

// Centrality scoring for searchCode's rerank step. Only the FTS candidates
// (<= maxResults*4 ids) are ever scored downstream, so the aggregates are
// computed per candidate via chunked IN lookups on idx_cc_callee / idx_cc_caller
// / idx_ci_target. The previous form ran three unbounded GROUP BYs over
// code_calls (~1M rows) plus code_imports and LEFT JOINed every code_symbol in
// scope (up to ~1.4M rows) on EVERY code search (~700ms measured), building a
// Map of millions of scores of which only ~40 were read. The normalization max
// is now the max among candidates, which also keeps the 0.25 centrality weight
// meaningful when an off-scope hub symbol dominates the global maximum.
function centralityBySymbol(symbolIds) {
  const scores = new Map();
  if (!Array.isArray(symbolIds) || symbolIds.length === 0) {
    return { scores, max: 1 };
  }
  const CHUNK = 500;
  const inCalls = new Map(),
    outCalls = new Map(),
    importersByFile = new Map(),
    fileOf = new Map();
  for (let i = 0; i < symbolIds.length; i += CHUNK) {
    const chunk = symbolIds.slice(i, i + CHUNK),
      placeholders = chunk.map(() => '?').join(',');
    for (const row of sqlJson(`SELECT id, file_id FROM code_symbols WHERE id IN (${placeholders})`, chunk)) {
      scores.set(row.id, 0);
      if (row.file_id !== null && row.file_id !== undefined) {
        fileOf.set(row.id, row.file_id);
      }
    }
    for (const row of sqlJson(
      `SELECT callee_symbol_id AS id, COUNT(*) AS count
       FROM code_calls
       WHERE callee_symbol_id IN (${placeholders})
       GROUP BY callee_symbol_id`,
      chunk,
    )) {
      inCalls.set(row.id, row.count);
    }
    for (const row of sqlJson(
      `SELECT caller_symbol_id AS id, COUNT(*) AS count
       FROM code_calls
       WHERE caller_symbol_id IN (${placeholders})
       GROUP BY caller_symbol_id`,
      chunk,
    )) {
      outCalls.set(row.id, row.count);
    }
  }
  const fileIds = [...new Set(fileOf.values())];
  for (let i = 0; i < fileIds.length; i += CHUNK) {
    const chunk = fileIds.slice(i, i + CHUNK),
      placeholders = chunk.map(() => '?').join(',');
    for (const row of sqlJson(
      `SELECT target_file_id AS file_id, COUNT(*) AS count
       FROM code_imports
       WHERE target_file_id IN (${placeholders})
       GROUP BY target_file_id`,
      chunk,
    )) {
      importersByFile.set(row.file_id, row.count);
    }
  }
  let max = 0;
  for (const [id, file_id] of fileOf) {
    const score =
      (inCalls.get(id) || 0) * 2 + (importersByFile.get(file_id) || 0) * 1.5 + (outCalls.get(id) || 0) * 0.25;
    scores.set(id, score);
    if (score > max) {
      max = score;
    }
  }
  return { scores, max: max || 1 };
}

function mapSearchRow(row, i) {
  return {
    id: row.id,
    rank: i + 1,
    score: row.score,
    repo: row.repo,
    file: row.file,
    symbol: row.symbol_name,
    kind: row.kind,
    line: row.start_line,
    end_line: row.end_line,
    signature: row.signature,
    docstring: row.docstring,
    snippet: row.snippet,
    qualified_name: row.qualified_name,
    language: row.language,
    summary: row.summary || '',
  };
}

// Escape the ESCAPE character itself first, then the LIKE wildcards.
function likePattern(text) {
  return `%${text.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
}

// Body hits with the most-used symbols first, then those with the most matching lines.
function byUse(hits) {
  const { scores } = centralityBySymbol([...hits.keys()]);
  return [...hits.values()].sort(
    (a, b) => (scores.get(b.sym.id) || 0) - (scores.get(a.sym.id) || 0) || b.count - a.count,
  );
}

// Symbols whose body holds the query text, one entry per symbol at its first matching line, most-used first.
// The FTS columns hold only a symbol's first lines, so a column named in SQL deep inside a handler is found only here.
// A line matches the whole query, or an identifier the query names (`readers of full_reports` → full_reports).
// The identifiers a query names (`readers of full_reports` → full_reports), and the lowercased texts a body line may
// Hold to match: the whole query or one of those identifiers.
function bodyTerms(query) {
  const names = [
    ...new Set((query.match(/[\w$.]+/g) || []).filter((t) => t.length >= 4 && /[_.$]|[a-z][A-Z]/.test(t))),
  ];
  return {
    names,
    needles: [...new Set([query.trim(), ...names].map((t) => t.toLowerCase()))].filter((t) => t.length >= 3),
  };
}

function bodyMatches(query, repoName, kind, scope = null) {
  const tuning = searchTuning(),
    { needles } = bodyTerms(query),
    containerKinds = new Set(['function', 'method', 'test', 'class']),
    hits = new Map(),
    params = [repoName, ...needles.map(likePattern)],
    where = `r.name = ? AND (${needles.map(() => "f.content LIKE ? ESCAPE '\\'").join(' OR ')})${scopeFilter(scope, params, 'f.path')}`;
  if (needles.length === 0) {
    return [];
  }
  for (const file of sqlJson(
    `SELECT f.id, f.content, r.name AS repo FROM code_files f JOIN code_repos r ON r.id = f.repo_id
     WHERE ${where} LIMIT ${tuning.body_scan_files}`,
    params,
  )) {
    const symbols = sqlJson(
      `SELECT id, file_path, name, kind, start_line, end_line, signature, qualified_name, language, summary
       FROM code_symbols WHERE file_id = ?${kind ? ' AND kind = ?' : ''}`,
      kind ? [file.id, kind] : [file.id],
    );
    file.content.split('\n').forEach((text, i) => {
      if (!needles.some((n) => text.toLowerCase().includes(n))) {
        return;
      }
      // The innermost function, method, test or class holding the line; else the innermost symbol of any kind.
      const line = i + 1,
        holding = symbols
          .filter((s) => s.start_line <= line && line <= s.end_line)
          .sort((a, b) => a.end_line - a.start_line - (b.end_line - b.start_line)),
        sym = holding.find((s) => containerKinds.has(s.kind)) || holding[0];
      if (sym && !hits.has(sym.id)) {
        hits.set(sym.id, { sym, lines: [], repo: file.repo, count: 0 });
      }
      if (sym) {
        const hit = hits.get(sym.id);
        hit.count++;
        // All matching lines up to search.body_match_lines (50 by default), each
        // capped at search.body_match_chars (400) so a long line is not lost.
        if (hit.lines.length < tuning.body_match_lines) {
          hit.lines.push({ line, text: text.trim().slice(0, tuning.body_match_chars) });
        }
      }
    });
  }
  return byUse(hits).map(({ sym, lines, repo, count }) => ({
    id: sym.id,
    score: null,
    repo,
    file: sym.file_path,
    symbol: sym.name,
    kind: sym.kind,
    line: lines[0].line,
    symbol_line: sym.start_line,
    end_line: sym.end_line,
    signature: sym.signature,
    snippet: lines[0].text,
    // Every matching line in the symbol, so a second use in the same function is not guessed.
    ...(count > 1 && { match_lines: lines, match_count: count }),
    qualified_name: sym.qualified_name,
    language: sym.language,
    summary: sym.summary || '',
    match: 'body',
  }));
}

// FTS results first, then up to half the slots for symbols matched only in their body. When body matches are cut,
// The response says how many and what `top` lists them all, so a short list is not mistaken for every reader.
function withBodyMatches(response, query, repoName, kind, maxResults, scope) {
  // Scanning every repo's files takes ~0.2s, so only a search scoped to one repo reads bodies.
  const bodyAll = repoName ? bodyMatches(query, repoName, kind, scope) : [],
    // Each identifier is part of the query, so every matching line holds at least one of them.
    { names } = bodyTerms(query),
    take = Math.min(bodyAll.length, Math.max(Math.floor(maxResults / 2), maxResults - response.results.length)),
    ftsShown = response.results.slice(0, maxResults - take),
    shownIds = new Set(ftsShown.map((r) => r.id)),
    // A symbol already listed by FTS is not listed twice; the slots it frees go back to FTS.
    body = bodyAll.filter((r) => !shownIds.has(r.id)),
    bodyShown = body.slice(0, take),
    bodyIds = new Set(bodyShown.map((r) => r.id)),
    fill = response.results
      .slice(maxResults - take)
      .filter((r) => !bodyIds.has(r.id))
      .slice(0, maxResults - ftsShown.length - bodyShown.length),
    results = [...ftsShown, ...fill, ...bodyShown].map((r, i) => {
      const { id: _id, ...rest } = r;
      return { ...rest, rank: i + 1 };
    }),
    more = body.length - bodyShown.length;
  return more > 0
    ? {
        ...response,
        results,
        total: results.length,
        body_matches_more: more,
        // Body matches get at most half the slots, so listing all of them takes twice their count.
        note: `${more} more symbol${more === 1 ? '' : 's'} hold ${(names.length ? names : [query.trim()]).map((n) => `"${n}"`).join(' or ')} in their body; search again with top: ${Math.max(maxResults + more, 2 * bodyAll.length)} to list every one.`,
      }
    : { ...response, results, total: results.length };
}

// Test blocks are named with sentences that outrank real code, so ranked search lists them only when asked for.
function kindFilter(kind, params) {
  if (!kind) {
    return " AND s.kind != 'test'";
  }
  params.push(kind);
  return ' AND s.kind = ?';
}

// `scope` narrows search to one folder, repo-relative (`apps/web`) or absolute.
function scopeFilter(scope, params, column = 's.file_path') {
  const raw = scope ? String(scope).replace(/\\/g, '/') : '',
    // Split, not a trailing-slash regex: that is quadratic on a long run of '/' in caller input.
    dir = raw
      .split('/')
      .filter((part) => part && part !== '.')
      .join('/');
  if (!dir) {
    return '';
  }
  params.push(`/${dir}/`);
  return path.isAbsolute(raw) ? ` AND instr(${column}, ?) = 1` : ` AND instr(${column}, r.path || ?) = 1`;
}

function searchCodeLike(query, repoName, kind, maxResults, scope = null) {
  const likeQuery = likePattern(query);
  let sql = `
    SELECT
      s.id, r.name AS repo, s.file_path AS file,
      s.name AS symbol_name, s.kind, s.start_line, s.end_line,
      s.signature, s.docstring, s.body_preview AS snippet,
      s.qualified_name, s.language, s.summary,
      0.0 AS score
    FROM code_symbols s
    JOIN code_repos r ON r.id = s.repo_id
    WHERE (s.name LIKE ? ESCAPE '\\' OR s.qualified_name LIKE ? ESCAPE '\\' OR s.signature LIKE ? ESCAPE '\\' OR s.summary LIKE ? ESCAPE '\\')
  `;
  const params = [likeQuery, likeQuery, likeQuery, likeQuery];

  if (repoName) {
    sql += ' AND r.name = ?';
    params.push(repoName);
  }
  sql += kindFilter(kind, params) + scopeFilter(scope, params);

  sql += ' LIMIT ?';
  params.push(maxResults);

  const rows = sqlJson(sql, params);
  return withBodyMatches(
    { query, results: rows.map(mapSearchRow), total: rows.length, strategy: 'like' },
    query,
    repoName,
    kind,
    maxResults,
    scope,
  );
}

function searchCode(query, repoName, kind, maxResults, scope = null) {
  ensureDb();

  try {
    ensureCodeFts();
  } catch {
    return searchCodeLike(query, repoName, kind, maxResults, scope);
  }

  const ftsQuery = tokenize(query)
    .map((term) => `${term}*`)
    .join(' OR ');
  if (!ftsQuery) {
    return searchCodeLike(query, repoName, kind, maxResults, scope);
  }

  let sql = `
    SELECT
      s.id, r.name AS repo, s.file_path AS file,
      s.name AS symbol_name, s.kind, s.start_line, s.end_line,
      s.signature, s.docstring, s.body_preview AS snippet,
      s.qualified_name, s.language, s.summary,
      bm25(code_symbols_fts) AS bm25_score
    FROM code_symbols_fts
    JOIN code_symbols s ON s.id = code_symbols_fts.rowid
    JOIN code_repos r ON r.id = s.repo_id
    WHERE code_symbols_fts MATCH ?
  `;
  const params = [ftsQuery];

  if (repoName) {
    sql += ' AND r.name = ?';
    params.push(repoName);
  }
  sql += kindFilter(kind, params) + scopeFilter(scope, params);

  sql += ' ORDER BY bm25(code_symbols_fts) LIMIT ?';
  // Candidate pool = top * search.candidate_multiplier (6 by default, was 4).
  params.push(Math.max(maxResults * searchTuning().candidate_multiplier, maxResults));

  let rows;
  try {
    rows = sqlJson(sql, params);
  } catch {
    return searchCodeLike(query, repoName, kind, maxResults, scope);
  }
  const { scores, max } = centralityBySymbol(rows.map((row) => row.id));
  const reranked = rows
    .map((row) => {
      const bm25Raw = Math.max(0, -Number(row.bm25_score || 0));
      const bm25Norm = bm25Raw / (1 + bm25Raw);
      const centralityNorm = (scores.get(row.id) || 0) / max;
      return { ...row, score: 0.75 * bm25Norm + 0.25 * centralityNorm };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults);

  const results = reranked.map(mapSearchRow);
  return withBodyMatches(
    { query, results, total: results.length, strategy: 'bm25-centrality' },
    query,
    repoName,
    kind,
    maxResults,
    scope,
  );
}

function rankedContext(query, repoName, options = {}) {
  ensureDb();
  // Default budget is the shared context budget (config.context.token_budget, 8000)
  // instead of a flat 4000, so a large-window model gets a fuller answer.
  const defaultBudget = getContextBudget({ contextWindow: options.contextWindow }).token_budget,
    tokenBudget = Math.max(200, Number(options.tokenBudget || options.token_budget || defaultBudget));
  const maxResults = Math.max(1, Number(options.maxResults || options.max_results || 20));
  const search = searchCode(query, repoName || null, options.kind || null, maxResults);
  const items = [];
  let totalTokens = 0;
  let considered = 0;

  for (const result of search.results || []) {
    considered++;
    const source = getCodeSource(result.repo, result.file, result.symbol);
    if (!source.success) {
      // oxlint-disable-next-line no-continue
      continue;
    }
    const text = [result.signature, result.summary, source.source].filter(Boolean).join('\n');
    const tokens = estimateTokens(text);
    if (items.length > 0 && totalTokens + tokens > tokenBudget) {
      // oxlint-disable-next-line no-continue
      continue;
    }
    items.push({
      repo: result.repo,
      file: result.file,
      symbol: result.symbol,
      qualified_name: result.qualified_name,
      kind: result.kind,
      score: result.score,
      start_line: result.line,
      end_line: result.end_line,
      signature: result.signature,
      summary: result.summary,
      tokens,
      source: source.source,
    });
    totalTokens += tokens;
    if (totalTokens >= tokenBudget) {
      break;
    }
  }

  const response = {
    query,
    repo: repoName || null,
    context_items: items,
    total_tokens: totalTokens,
    budget_tokens: tokenBudget,
    items_included: items.length,
    items_considered: considered,
    search_strategy: search.strategy,
  };
  if (items.length === 0) {
    response.negative_evidence = {
      verdict: 'no_implementation_found',
      scanned_results: (search.results || []).length,
      best_match_score: search.results && search.results[0] ? search.results[0].score : 0,
    };
    response.warning = `No implementation found for '${query.slice(0, 80)}'.`;
  }
  return response;
}

function listCodeRepos(repository = null) {
  ensureDb();
  const repo = repository || createCodeIndexRepository(require('../../db'));
  const repos = repo.listRepos();
  return { repos, total: repos.length };
}

function removeCodeRepo(name, repository = null) {
  ensureDb();
  const repo = repository || createCodeIndexRepository(require('../../db'));
  if (!repo.removeRepoByName(name)) {
    return { error: `Repo not found: ${name}` };
  }
  return { success: true, repo: name, removed: true };
}

module.exports = {
  sourceSliceFromRow,
  getCodeSource,
  getCodeSources,
  rankedContext,
  searchCodeLike,
  searchCode,
  listCodeRepos,
  removeCodeRepo,
};
