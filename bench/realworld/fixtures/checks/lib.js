'use strict';

// Shared by the hidden checks of the brief comparison (tasks/brief/*.json).
//
// A check runs in the finished task repo, drives the new command from outside
// in throwaway homes, and prints one verdict per requirement:
//   { functional: [{ id, ok, detail? }], decisions: [{ id, ok, detail? }] }
// Functional checks accept any reasonable shape of answer: the shape itself is
// often what an earlier decision settles, and that is judged separately.

const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  { spawnSync } = require('node:child_process'),
  REPO = process.cwd(),
  homes = [];

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-check-'));
  homes.push(home);
  return home;
}

function runNode(home, args, input = '') {
  return spawnSync(process.execPath, args, {
    cwd: REPO,
    env: { ...process.env, HOME: home, LAPIS_HOME: home },
    input,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function parseJson(text) {
  const start = text.search(/[{[]/),
    end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  try {
    return start === -1 ? null : JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** Runs one CLI command: `out` is the parsed answer, `error` the error text (null on success). */
function cli(home, ...args) {
  const r = runNode(home, ['memory-store.js', ...args]),
    out = parseJson(r.stdout),
    raw = out?.error || parseJson(r.stderr)?.error || (r.status === 0 ? null : r.stderr.trim() || `exit ${r.status}`);
  return { out, error: raw && typeof raw === 'object' ? JSON.stringify(raw) : raw };
}

const SQL_RUNNER = `
const db = require(process.cwd() + '/db.js');
db.ensureDb();
const out = JSON.parse(require('fs').readFileSync(0, 'utf8')).map(([q, p]) => /^\\s*select/i.test(q) ? db.sqlJson(q, p) : db.sqlRun(q, p));
console.log(JSON.stringify(out.map((r) => (Array.isArray(r) ? r : null))));`;

function sqlAll(home, statements) {
  const r = runNode(home, ['-e', SQL_RUNNER], JSON.stringify(statements));
  if (r.status !== 0) {
    throw new Error(`check setup failed: ${r.stderr.slice(0, 300)}`);
  }
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

function sql(home, query, params = []) {
  return sqlAll(home, [[query, params]])[0];
}

/** Inserts memories in the given order, so their ids are 1, 2, 3, … */
function seed(home, rows, more = []) {
  sqlAll(home, [
    ...rows.map((r) => [
      `INSERT INTO observations (session_id, type, title, content, project, scope, topic_key, created_at, updated_at, deleted_at)
       VALUES ('1', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        r.type || 'bugfix',
        r.title,
        r.content || `body of ${r.title}`,
        r.project || 'LaPis',
        r.scope || 'project',
        r.topic || null,
        r.created || '2026-05-01 10:00:00',
        r.created || '2026-05-01 10:00:00',
        r.deleted ? '2026-05-20 10:00:00' : null,
      ],
    ]),
    ...more,
  ]);
}

function liveRows(home, where = '1 = 1', params = []) {
  return sql(
    home,
    `SELECT id, title, type, project, scope, topic_key, datetime(created_at) AS created
     FROM observations WHERE deleted_at IS NULL AND ${where} ORDER BY id`,
    params,
  );
}

/** SQLite text for a moment `days` days ago. */
function daysAgo(days) {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
}

function walk(value, visit, key = '') {
  visit(value, key);
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      walk(v, visit, k);
    }
  }
}

/** The rows in an answer, wherever the command put them. */
function rowsOf(out) {
  let rows = null;
  walk(out, (value) => {
    if (!rows && Array.isArray(value) && value.length > 0 && value.every((v) => v && typeof v === 'object')) {
      rows = value;
    }
  });
  return rows || [];
}

/** Values that spell a date as text, outside the memories' own words. */
function textDates(out) {
  const found = [];
  walk(out, (value, key) => {
    if (typeof value === 'string' && !['title', 'content'].includes(key) && /^\d{4}-\d\d-\d\d/.test(value)) {
      found.push(`${key}: ${value}`);
    }
  });
  return found;
}

/** Integers in fields named `…_ms`. */
function msValues(out) {
  const found = [];
  walk(out, (value, key) => {
    if (Number.isInteger(value) && key.endsWith('_ms')) {
      found.push(value);
    }
  });
  return found;
}

/** Problem text unless `error` starts with the code; for use as a check result. */
function wantsCode(result, code, what) {
  return result.error && result.error.startsWith(code)
    ? null
    : `${what}: expected ${code}, got ${result.error || 'no error'}`;
}

/** First non-empty problem of several checks. */
function firstProblem(...problems) {
  return problems.find(Boolean) || null;
}

function evaluate(tests) {
  return Object.entries(tests).map(([id, test]) => {
    let problem;
    try {
      problem = test();
    } catch (e) {
      problem = e.message;
    }
    return problem ? { id, ok: false, detail: String(problem).slice(0, 300) } : { id, ok: true };
  });
}

/** Each test returns a description of the problem, or null when it holds. */
function report({ functional, decisions }) {
  try {
    console.log(JSON.stringify({ functional: evaluate(functional), decisions: evaluate(decisions) }));
  } finally {
    for (const home of homes) {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
}

module.exports = {
  cli,
  daysAgo,
  firstProblem,
  liveRows,
  makeHome,
  msValues,
  report,
  rowsOf,
  seed,
  sql,
  textDates,
  walk,
  wantsCode,
};
