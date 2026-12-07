// End-to-end checks for the code-index pipeline: scope resolution pass 3,
// Interrupted derived phases, repos reached through a link, and delta ghosts.
const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  { execFileSync } = require('child_process'),
  dbModule = require('../db'),
  { indexRepository, reindexRepository, CANCELLED } = require('../src/code-index/incremental-indexer'),
  deps = (args = {}) => ({ db: dbModule.getDb(), args: { noWorkers: true, ...args } }),
  repoId = (name) => dbModule.sqlJson('SELECT id FROM code_repos WHERE name = ?', [name])[0].id,
  filePaths = (name) =>
    dbModule.sqlJson('SELECT path FROM code_files WHERE repo_id = ? ORDER BY path', [repoId(name)]).map((r) => r.path);

let tmpRoot;

beforeAll(() => {
  dbModule.ensureDb();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-pipeline-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeRepo(name, files, repoDir = path.join(tmpRoot, name)) {
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (...a) =>
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repoDir, encoding: 'utf-8' }),
    write = (rel, body) => {
      fs.mkdirSync(path.dirname(path.join(repoDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(repoDir, rel), body);
    };
  git('init', '-q');
  for (const [rel, body] of Object.entries(files)) {
    write(rel, body);
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { dir: repoDir, git, write };
}

// Each case runs several real index passes over a temp git repo.
describe('code-index pipeline', { timeout: 90000 }, () => {
  it('pass 3 resolves barrel re-exports and namespace imports without duplicating synthetic bindings', async () => {
    const repo = makeRepo('scope', {
        'src/config.js': 'export const CONFIG = { a: 1 };\nexport function helper() { return 1; }\n',
        'src/index.js': "export { CONFIG, helper } from './config.js';\n",
        'src/use.js':
          "import * as cfg from './config.js';\nimport { helper } from './index.js';\nexport function run() { return helper() + cfg.helper(); }\n",
      }),
      indexed = await indexRepository(deps(), repo.dir, 'scope'),
      id = repoId('scope'),
      status = (name) =>
        dbModule.sqlJson(
          `SELECT sr.status FROM file_scope_bindings b JOIN code_files f ON f.id = b.file_id
           JOIN scope_resolution sr ON sr.binding_id = b.id WHERE b.repo_id = ? AND f.path LIKE ? AND b.name = ?`,
          [id, '%use.js', name],
        ),
      bindingCount = () => dbModule.sqlJson('SELECT count(*) c FROM file_scope_bindings WHERE repo_id = ?', [id])[0].c,
      before = bindingCount();
    expect(indexed.success).toBe(true);
    expect(status('helper')).toEqual([{ status: 'resolved_internal' }]);
    expect(status('cfg.helper')).toEqual([{ status: 'resolved_internal' }]);

    for (const n of [2, 3]) {
      repo.write('src/config.js', `export const CONFIG = { a: ${n} };\nexport function helper() { return 1; }\n`);
      // oxlint-disable-next-line no-await-in-loop
      expect((await reindexRepository(deps(), 'scope', 'incremental')).files_reindexed).toBe(1);
      expect(bindingCount()).toBe(before);
    }
    expect(status('cfg.helper')).toEqual([{ status: 'resolved_internal' }]);
  });

  it('resolves workspace-package imports through an export * barrel, and tsconfig path aliases', async () => {
    const repo = makeRepo('workspace', {
        'package.json': JSON.stringify({ name: 'monorepo', private: true }),
        'packages/shared/package.json': JSON.stringify({ name: '@acme/shared', exports: { '.': './src/index.ts' } }),
        'packages/shared/src/index.ts': "export * from './time.js'\n",
        'packages/shared/src/time.ts': 'export function now() {\n  return 1\n}\n',
        'apps/web/tsconfig.json':
          '{\n  // JSONC, as tsconfig allows\n  "compilerOptions": { "paths": { "@/*": ["./src/*"], } },\n}\n',
        'apps/web/src/lib/t.ts': 'export function t() {\n  return 2\n}\n',
        'apps/web/src/main.ts':
          "import { now } from '@acme/shared'\nimport { t } from '@/lib/t'\nexport function run() {\n  return now() + t()\n}\n",
      }),
      id = (await indexRepository(deps(), repo.dir, 'workspace'), repoId('workspace')),
      status = (name) =>
        dbModule.sqlJson(
          `SELECT sr.status FROM file_scope_bindings b JOIN code_files f ON f.id = b.file_id
           JOIN scope_resolution sr ON sr.binding_id = b.id WHERE b.repo_id = ? AND f.path LIKE ? AND b.name = ?`,
          [id, '%main.ts', name],
        ),
      calleeFile = (name) =>
        dbModule.sqlJson(
          `SELECT f.path FROM code_calls c JOIN code_symbols s ON s.id = c.callee_symbol_id JOIN code_files f ON f.id = s.file_id
           WHERE c.repo_id = ? AND c.callee_name = ?`,
          [id, name],
        )[0]?.path;
    expect(status('now')).toEqual([{ status: 'resolved_internal' }]);
    expect(status('t')).toEqual([{ status: 'resolved_internal' }]);
    expect(calleeFile('now')).toMatch(/packages[\\/]shared[\\/]src[\\/]time\.ts$/);
    expect(calleeFile('t')).toMatch(/apps[\\/]web[\\/]src[\\/]lib[\\/]t\.ts$/);

    repo.write('packages/shared/src/time.ts', 'export function now() {\n  return 2\n}\n');
    expect((await reindexRepository(deps(), 'workspace', 'incremental')).files_reindexed).toBe(1);
    expect(status('now')).toEqual([{ status: 'resolved_internal' }]);
  });

  it('a cancelled derived phase is rebuilt by the next reindex even when no file changed', async () => {
    const repo = makeRepo('cancel', {
        'a.js': "const { b } = require('./b');\nfunction a() { return b(); }\nmodule.exports = { a };\n",
        'b.js': 'function b() { return 1; }\nmodule.exports = { b };\n',
      }),
      calls = () => dbModule.sqlJson('SELECT count(*) c FROM code_calls WHERE repo_id = ?', [repoId('cancel')])[0].c,
      cancelAtCallGraph = (p) => {
        if (p.step === 'build-call-graph') {
          throw CANCELLED;
        }
      },
      fullCalls = await indexRepository(deps(), repo.dir, 'cancel').then(calls);
    expect(fullCalls).toBeGreaterThan(0);

    repo.write(
      'a.js',
      "const { b } = require('./b');\n// edited\nfunction a() { return b(); }\nmodule.exports = { a };\n",
    );
    await expect(reindexRepository(deps({ onProgress: cancelAtCallGraph }), 'cancel', 'incremental')).rejects.toBe(
      CANCELLED,
    );
    expect(calls()).toBeLessThan(fullCalls);

    expect((await reindexRepository(deps(), 'cancel', 'incremental')).derived_scope).toBe('repo');
    expect(calls()).toBe(fullCalls);
    expect((await reindexRepository(deps(), 'cancel', 'incremental')).derived_scope).toBe('none');
  });

  it('a repo reached through a junction/symlink keeps one row per file on delta reindex', async () => {
    const real = path.join(tmpRoot, 'link-real'),
      link = path.join(tmpRoot, 'link-via'),
      repo = (() => {
        fs.mkdirSync(real);
        fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
        return makeRepo(
          'linked',
          { 'src/a.js': 'function a() { return 1; }\n', 'src/b.js': 'function b() { return 2; }\n' },
          link,
        );
      })(),
      before = await indexRepository(deps(), link, 'linked').then(() => filePaths('linked'));
    repo.write('src/a.js', 'function a2() { return 1; }\n');
    repo.git('commit', '-qam', 'edit');

    await expect(reindexRepository(deps(), 'linked', 'incremental')).resolves.toMatchObject({
      strategy: 'git-diff',
      files_reindexed: 1,
    });
    expect(filePaths('linked')).toEqual(before);
  });

  it('delta reindex drops deleted untracked files and files newly ignored', async () => {
    const repo = makeRepo('ghosts', { 'src/a.js': 'function a() { return 1; }\n', 'src/b.js': 'function b() {}\n' }),
      names = () => filePaths('ghosts').map((p) => path.basename(p));
    await indexRepository(deps(), repo.dir, 'ghosts');
    repo.write('src/scratch.js', 'function scratchHelper() { return 1; }\n');
    await reindexRepository(deps(), 'ghosts', 'incremental');
    expect(names()).toEqual(['a.js', 'b.js', 'scratch.js']);

    fs.rmSync(path.join(repo.dir, 'src/scratch.js'));
    repo.write('src/b.js', 'function b() { return 2; }\n');
    repo.git('commit', '-qam', 'edit');
    expect((await reindexRepository(deps(), 'ghosts', 'incremental')).strategy).toBe('git-diff');
    expect(names()).toEqual(['a.js', 'b.js']);

    repo.write('.memorycodeignore', 'src/a.js\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'ignore a');
    await reindexRepository(deps(), 'ghosts', 'incremental');
    expect(names()).toEqual(['b.js']);
  });

  it('a file edited down to no scope bindings drops its old ones on delta reindex', async () => {
    const repo = makeRepo('emptied', {
        'a.js': "const { b } = require('./b');\nfunction a() { return b(); }\nmodule.exports = { a };\n",
        'b.js': 'function b() { return 1; }\nmodule.exports = { b };\n',
      }),
      bindingsOf = (name) =>
        dbModule.sqlJson(
          `SELECT count(*) c FROM file_scope_bindings b JOIN code_files f ON f.id = b.file_id
           WHERE b.repo_id = ? AND f.path LIKE ?`,
          [repoId('emptied'), `%${name}`],
        )[0].c;
    await indexRepository(deps(), repo.dir, 'emptied');
    expect(bindingsOf('a.js')).toBeGreaterThan(0);

    repo.write('a.js', '// Nothing left here.\n');
    repo.git('commit', '-qam', 'empty a');
    expect((await reindexRepository(deps(), 'emptied', 'incremental')).files_reindexed).toBe(1);
    expect(bindingsOf('a.js')).toBe(0);
    expect(bindingsOf('b.js')).toBeGreaterThan(0);
  });

  it('untested-symbol detection finds test folders on any OS and ignores the folder the repo sits in', async () => {
    const { getUntestedSymbols } = require('../src/code-analysis/risk-impl'),
      repo = makeRepo(
        'risky',
        {
          'src/a.js': 'function a() { return 1; }\nmodule.exports = { a };\n',
          'test/check.js': "const { a } = require('../src/a');\nfunction check() { return a(); }\n",
        },
        path.join(tmpRoot, 'test', 'risky'),
      );
    await indexRepository(deps(), repo.dir, 'risky');
    expect(getUntestedSymbols(dbModule.getDb(), repoId('risky')).test_files_found).toBe(1);
  });

  it('a full index keeps the per-file diagnostics it finds', async () => {
    const repo = makeRepo('diags', {
        'a.js': 'function a() { return 1; }\n',
        'notes.js': '// Only a comment, so no symbols.\n',
      }),
      diags = () =>
        dbModule.sqlJson('SELECT file_path, status FROM code_file_diagnostics WHERE repo_id = ? ORDER BY file_path', [
          repoId('diags'),
        ]);
    // Twice: the second full index must not leave the clear's empty table behind.
    for (let n = 0; n < 2; n++) {
      // oxlint-disable-next-line no-await-in-loop
      expect((await indexRepository(deps(), repo.dir, 'diags')).success).toBe(true);
      expect(diags().map((d) => [path.basename(d.file_path), d.status])).toEqual([
        ['a.js', 'ok'],
        ['notes.js', 'zero_symbols'],
      ]);
    }
  });

  it('indexes object-literal methods and test blocks, searches bodies, and picks same-named symbols by file', async () => {
    const repo = makeRepo('gaps', {
        'src/api.ts':
          "export function createApi(call) {\n  return {\n    publishAdvisory: (id) => call('POST', id),\n  }\n}\n",
        'src/parking.ts': [
          'export function reportStatusAt(lot) {',
          '  return lot',
          '}',
          'export async function upsertLot(db, lot) {',
          '  const id = lot.id',
          '  const name = lot.name',
          '  const a = 1',
          '  const b = 2',
          '  const c = 3',
          '  await db.query(`',
          '    INSERT INTO parking_lots (id, full_reports)',
          '    VALUES ($1, $2)`, [id, name, a, b, c])',
          '}',
          'export function prune(db) {',
          '  return db.query(`delete from parking_lots where full_reports > 9`)',
          '}',
          '',
        ].join('\n'),
        'src/parking.test.ts':
          "import { reportStatusAt } from './parking'\ndescribe('parking', () => {\n  it('reports status', () => {\n    reportStatusAt(1)\n  })\n})\n",
        'src/roles.ts': 'export const NEEDS = { planner: 1 }\n',
        'src/demo.ts': 'export const NEEDS = { planner: 2 }\n',
      }),
      id = (await indexRepository(deps(), repo.dir, 'gaps'), repoId('gaps')),
      db = dbModule.getDb(),
      { getBlastRadius } = require('../src/code-analysis/import-graph-impl'),
      { getCallHierarchy } = require('../src/code-analysis/call-graph-impl'),
      { getAffectedGraph } = require('../src/code-analysis/propagation-impl'),
      { getDeadCode } = require('../src/code-analysis/dead-code-impl'),
      { searchCode } = require('../src/code-index/source-retrieval'),
      kindOf = (name) => dbModule.sqlJson('SELECT kind FROM code_symbols WHERE repo_id = ? AND name = ?', [id, name]);

    expect(kindOf('publishAdvisory')).toEqual([{ kind: 'method' }]);
    expect(kindOf('it reports status')).toEqual([{ kind: 'test' }]);

    // A call inside an it() callback has the test block as its caller; a test block is never dead code.
    expect(getCallHierarchy(db, id, { symbol: 'reportStatusAt' }).callers.map((c) => c.name)).toContain(
      'it reports status',
    );
    expect(getDeadCode(db, id, { includeTests: true, minConfidence: 0 }).dead_symbols.map((d) => d.kind)).not.toContain(
      'test',
    );

    // A column named deep inside a function body, past what the FTS columns hold.
    expect(searchCode('full_reports', 'gaps', null, 5).results.find((r) => r.match === 'body')).toMatchObject({
      symbol: 'upsertLot',
      line: 11,
      snippet: expect.stringContaining('INSERT INTO parking_lots'),
    });
    expect(searchCode('readers of the full_reports column', 'gaps', null, 5).results).toContainEqual(
      expect.objectContaining({ match: 'body', symbol: 'upsertLot' }),
    );
    expect(searchCode('full_reports', null, null, 5).results.some((r) => r.match === 'body')).toBe(false);
    // Body matches that do not fit are counted, with the top that lists them all.
    expect(searchCode('full_reports', 'gaps', null, 1)).toMatchObject({
      body_matches_more: expect.any(Number),
      note: expect.stringMatching(/hold "full_reports" in their body; search again with top: \d+/),
    });
    expect(searchCode('full_reports', 'gaps', null, 5).note).toBeUndefined();
    // A sentence query's note quotes the identifier it matched, not the whole sentence.
    expect(searchCode('readers of the full_reports column', 'gaps', null, 1).note).toMatch(
      /hold "full_reports" in their body/,
    );
    // Ranked results leave test blocks out; a literal body hit may still point into one.
    expect(
      searchCode('reports status', 'gaps', null, 5)
        .results.filter((r) => r.match !== 'body')
        .map((r) => r.kind),
    ).not.toContain('test');
    expect(searchCode('reports status', 'gaps', 'test', 5).results.map((r) => r.symbol)).toContain('it reports status');

    // `file` picks one of two same-named symbols; without it the strict analyses list both.
    expect(getBlastRadius(db, id, { symbol: 'NEEDS' }).candidates).toHaveLength(2);
    expect(getBlastRadius(db, id, { symbol: 'NEEDS', file: 'src/demo.ts' }).error).toBeUndefined();
    expect(getAffectedGraph(db, id, { symbol: 'NEEDS' }).candidates).toHaveLength(2);
    expect(getAffectedGraph(db, id, { symbol: 'NEEDS', file: 'demo.ts' }).error).toBeUndefined();
    expect(getCallHierarchy(db, id, { symbol: 'NEEDS' }).disambiguated).toBe(true);
    expect(getCallHierarchy(db, id, { symbol: 'NEEDS', file: 'src/demo.ts' }).disambiguated).toBeUndefined();
    expect(getAffectedGraph(db, id, { symbol: 'NEEDS', file: 'nope.ts' }).error).toBe(
      'Symbol "NEEDS" not found in nope.ts',
    );
  });
});
