// Repairing rows a delete made with foreign keys off left behind, by each key's own ON DELETE rule.
const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  { execFileSync } = require('child_process'),
  dbModule = require('../db'),
  { indexRepository } = require('../src/code-index/incremental-indexer'),
  maintenance = require('../src/cli/commands/maintenance'),
  { buildDeps } = require('../src/cli/gateway'),
  ORPHANS = 'SELECT count(*) AS n FROM pragma_foreign_key_check';

let tmpRoot;

beforeAll(() => {
  dbModule.ensureDb();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-prune-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function indexFixture(name) {
  const dir = path.join(tmpRoot, name),
    git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir });
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'lib.js'), 'export function helper() { return 1; }\n');
  fs.writeFileSync(
    path.join(dir, 'use.js'),
    "import { helper } from './lib.js';\nexport function run() { return helper(); }\n",
  );
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  await indexRepository({ db: dbModule.getDb(), args: { noWorkers: true } }, dir, name);
  return dbModule.sqlJson('SELECT id FROM code_repos WHERE name = ?', [name])[0].id;
}

describe('prune-orphan-rows', () => {
  it('deletes CASCADE orphans, nulls SET NULL orphans, and keeps rows whose parent exists', async () => {
    const keepId = await indexFixture('keep'),
      goneId = await indexFixture('gone'),
      db = dbModule.getDb(),
      // A binding in 'keep' that resolves to helper(): its symbol is deleted below, the binding stays.
      kept = db
        .prepare(
          `SELECT r.binding_id, r.resolved_symbol_id FROM scope_resolution r
           JOIN file_scope_bindings b ON b.id = r.binding_id
           WHERE b.repo_id = ? AND r.resolved_symbol_id IS NOT NULL LIMIT 1`,
        )
        .get(keepId),
      commands = {};
    expect(kept).toBeTruthy();
    maintenance.register(commands, buildDeps());

    db.pragma('foreign_keys = OFF');
    try {
      db.prepare('DELETE FROM code_repos WHERE id = ?').run(goneId);
      db.prepare('DELETE FROM code_symbols WHERE id = ?').run(kept.resolved_symbol_id);
    } finally {
      db.pragma('foreign_keys = ON');
    }
    expect(db.prepare(ORPHANS).get().n).toBeGreaterThan(0);

    expect(commands['prune-orphan-rows']({})).toMatchObject({
      dry_run: true,
      orphans: expect.objectContaining({
        'file_scope_bindings.repo_id (CASCADE)': expect.any(Number),
        'scope_resolution.resolved_symbol_id (SET NULL)': expect.any(Number),
      }),
    });
    expect(db.prepare(ORPHANS).get().n).toBeGreaterThan(0);

    expect(commands['prune-orphan-rows']({ yes: true }).remaining).toEqual({});
    expect(db.prepare(ORPHANS).get().n).toBe(0);
    for (const table of ['code_files', 'file_scope_bindings']) {
      expect(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE repo_id = ?`).get(goneId).n).toBe(0);
    }
    expect(db.prepare('SELECT count(*) AS n FROM code_files WHERE repo_id = ?').get(keepId).n).toBe(2);
    expect(
      db.prepare('SELECT resolved_symbol_id FROM scope_resolution WHERE binding_id = ?').get(kept.binding_id),
    ).toEqual({ resolved_symbol_id: null });
  });
});
