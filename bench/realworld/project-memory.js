'use strict';

// The memory of a grown project, for the brief comparison: the hand-written
// decisions of a seed file among memories made from this repo's public commit
// history. A handful of seeds would not do: every brief would hold all of them
// in full, and nothing would have to be picked.

const { execFileSync } = require('node:child_process'),
  fs = require('node:fs'),
  // LaPis keeps the type of the commit as its nearest memory type.
  TYPE_BY_PREFIX = {
    feat: 'decision',
    perf: 'decision',
    refactor: 'architecture',
    fix: 'bugfix',
    docs: 'discovery',
    test: 'learning',
    chore: 'config',
    ci: 'config',
  },
  MAX_WHY = 900,
  MAX_FILES = 20;

/** Memories from the commits that explain themselves (have a body), oldest first. */
function historyMemories(repoRoot, checkout) {
  const log = execFileSync(
    'git',
    [
      'log',
      checkout,
      '--no-merges',
      '--reverse',
      '--name-only',
      '--date=format:%Y-%m-%d %H:%M:%S',
      '--format=%x01%ad%x02%s%x02%b%x02',
    ],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return log
    .split('\x01')
    .slice(1)
    .map((entry) => entry.split('\x02').map((part) => part.replace(/^(co-authored|signed-off)-by:.*$/gim, '').trim()))
    .filter(([, , body]) => body)
    .map(([created_at, subject, body, files]) => {
      const [, prefix, scope, text] = /^(\w+)(?:\(([^)]*)\))?!?:\s*(.*)$/.exec(subject) || [null, null, null, subject],
        where = files.split('\n').filter(Boolean);
      return {
        type: TYPE_BY_PREFIX[prefix] || 'discovery',
        title: scope ? `${scope}: ${text}` : text,
        topic_key: scope || null,
        created_at,
        content: [
          `**What**: ${text}`,
          `**Why**: ${body.slice(0, MAX_WHY)}`,
          `**Where**: ${where.slice(0, MAX_FILES).join(', ')}`,
        ].join('\n'),
      };
    });
}

/** All memories of the project, in the order they were saved. */
function projectMemory(repoRoot, checkout, seedPath) {
  return [...historyMemories(repoRoot, checkout), ...JSON.parse(fs.readFileSync(seedPath, 'utf8'))].toSorted((a, b) =>
    a.created_at.localeCompare(b.created_at),
  );
}

const INSERT_ROWS = `
const db = require(process.argv[1] + '/db.js');
db.ensureDb();
const { project, rows } = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const ids = {};
for (const r of rows) {
  const [row] = db.sqlJson(
    \`INSERT INTO observations (session_id, type, title, content, project, scope, topic_key, created_at, updated_at)
     VALUES ('0', ?, ?, ?, ?, 'project', ?, ?, ?) RETURNING id\`,
    [r.type, r.title, r.content, project, r.topic_key, r.created_at, r.created_at]);
  if (r.id) ids[r.id] = row.id;
}
console.log(JSON.stringify(ids));`;

/**
 * Writes the rows into the isolated DB of `env`, keeping their dates (the
 * \`save\` command would stamp them all with today). Returns the memory id of
 * every seed that has a name.
 */
function insertProjectMemory({ lapisRoot, env, project, rows }) {
  const out = execFileSync(process.execPath, ['-e', INSERT_ROWS, lapisRoot], {
    env,
    input: JSON.stringify({ project, rows }),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return JSON.parse(out.trim().split('\n').pop());
}

module.exports = { historyMemories, projectMemory, insertProjectMemory };
