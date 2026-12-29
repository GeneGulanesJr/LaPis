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
          // Past the body_preview budget (symbol_body_lines, 50): the INSERT is
          // only findable by the body-match scan, not by the FTS columns.
          ...Array.from({ length: 55 }, (_, i) => `  const pad${i} = ${i}`),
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
      line: 66,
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

  it('resolves an import whose name clashes, lists every body line, filters by scope, and keeps blast radius to real importers', async () => {
    const files = {
        'src/shared/report.ts': 'export function confirmReport(r) {\n  return r\n}\n',
        'src/shared/time.ts': 'export function slotOfWeek(d) {\n  return d\n}\n',
        'src/shared/index.ts': "export * from './report'\nexport * from './time'\n",
        // Same names elsewhere: an object-literal method and another file's function.
        'src/client.ts': "export const api = {\n  confirmReport: (id) => fetch('/r/' + id),\n}\n",
        'src/insights.ts': 'export function slotOfWeek(x) {\n  return x + 1\n}\n',
        'src/app.ts': [
          "import { confirmReport, slotOfWeek } from './shared'",
          "import { api } from './client'",
          'export function createServer() {',
          '  const confirm = (r) => {',
          '    const decided = confirmReport(r)',
          '    return slotOfWeek(decided)',
          '  }',
          '  return { confirm }',
          '}',
          'export function remote(id) {',
          '  return api.confirmReport(id)',
          '}',
          '',
        ].join('\n'),
        'src/db/lots.ts': [
          'export async function lots(db) {',
          '  const a = 1',
          '  const b = 2',
          '  const c = 3',
          '  const d = 4',
          '  const e = 5',
          // Past the body_preview budget: the queries below are body matches only.
          ...Array.from({ length: 55 }, (_, i) => `  const pad${i} = ${i}`),
          '  await db.query(`select capacity from lot`)',
          '  return db.query(`update lot set capacity = $1`, [a + b + c + d + e])',
          '}',
          '',
        ].join('\n'),
      },
      users = 6;
    for (let n = 0; n < users; n++) {
      // Files that import the barrel for slotOfWeek only, not confirmReport.
      files[`src/users/u${n}.ts`] =
        `import { slotOfWeek } from '../shared'\nexport const u${n} = () => slotOfWeek(${n})\n`;
    }
    const repo = makeRepo('clash', files),
      id = (await indexRepository(deps(), repo.dir, 'clash'), repoId('clash')),
      db = dbModule.getDb(),
      { searchCode } = require('../src/code-index/source-retrieval'),
      { getAffectedGraph } = require('../src/code-analysis/propagation-impl'),
      { getSymbolImportance } = require('../src/code-analysis/coupling-impl'),
      calleeFile = (name, caller = 'confirm') =>
        dbModule.sqlJson(
          `SELECT t.file_path, cc.confidence FROM code_calls cc
           JOIN code_symbols c ON c.id = cc.caller_symbol_id JOIN code_symbols t ON t.id = cc.callee_symbol_id
           WHERE cc.repo_id = ? AND cc.callee_name = ? AND c.name = ?`,
          [id, name, caller],
        ),
      rel = (p) => path.relative(repo.dir, p).replace(/\\/g, '/'),
      important = getSymbolImportance(db, id, { scope: 'src/shared', top: 50 }).nodes,
      reach = getAffectedGraph(db, id, { symbol: 'confirmReport', file: 'src/shared/report.ts' }),
      capped = getAffectedGraph(db, id, { symbol: 'slotOfWeek', file: 'src/shared/time.ts', top: 2 });

    // The import names the symbol, so a same-named method or function elsewhere does not win.
    expect(calleeFile('confirmReport').map((r) => [rel(r.file_path), r.confidence >= 0.9])).toEqual([
      ['src/shared/report.ts', true],
    ]);
    expect(calleeFile('slotOfWeek').map((r) => rel(r.file_path))).toEqual(['src/shared/time.ts']);
    // A call through a receiver is not a call to the imported name: `api.confirmReport` is the client's method.
    expect(calleeFile('confirmReport', 'remote').map((r) => rel(r.file_path))).toEqual(['src/client.ts']);

    // Every matching line of a function, not only the first.
    expect(searchCode('capacity', 'clash', null, 5).results.find((r) => r.match === 'body')).toMatchObject({
      symbol: 'lots',
      line: 62,
      match_count: 2,
      match_lines: [expect.objectContaining({ line: 62 }), expect.objectContaining({ line: 63 })],
    });

    // `scope` narrows search, repo-relative or absolute; importance takes a relative scope too.
    expect(searchCode('slotOfWeek', 'clash', null, 20, 'src/users').results.map((r) => rel(r.file))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^src\/users\//)]),
    );
    for (const scope of ['src/users', './src/users/', path.join(repo.dir, 'src', 'users')]) {
      expect(
        searchCode('slotOfWeek', 'clash', null, 20, scope).results.every((r) => rel(r.file).startsWith('src/users/')),
      ).toBe(true);
    }
    expect(important.length).toBeGreaterThan(0);
    expect(important.every((n) => rel(n.file_path).startsWith('src/shared/'))).toBe(true);

    // A symbol behind a barrel reaches the files that import it, not every importer of the barrel.
    expect(reach.affected_files.map((f) => rel(f.path))).toContain('src/app.ts');
    expect(reach.affected_files.filter((f) => rel(f.path).startsWith('src/users/')).map((f) => rel(f.path))).toEqual(
      [],
    );
    // The list is capped by reachability, with totals and a note.
    expect(capped.affected_files).toHaveLength(2);
    expect(capped.affected_files_total).toBeGreaterThan(2);
    expect(capped.note).toMatch(/^Showing the 2 strongest of \d+ affected files/);
  });

  it('blast radius of a symbol keeps importers that reach it through a namespace or module object', async () => {
    const repo = makeRepo('nsimport', {
        'src/lib.js': 'export function seed(x) {\n  return x\n}\nexport function other() {\n  return 1\n}\n',
        'src/named.js': "import { seed } from './lib'\nexport const a = () => seed(1)\n",
        'src/ns-call.js': "import * as lib from './lib'\nexport const b = () => lib.seed(2)\n",
        'src/ns-value.js': "import * as lib from './lib'\nexport const handlers = [lib.seed]\n",
        'src/req-call.js':
          "const lib = require('./lib')\nfunction c() {\n  return lib.seed(3)\n}\nmodule.exports = { c }\n",
        'src/req-value.js': "const lib = require('./lib')\nmodule.exports = { run: lib.seed }\n",
        'src/req-destructure.js': "const { seed } = require('./lib')\nmodule.exports = { run: seed }\n",
        'src/unrelated.js': "import { other } from './lib'\nexport const d = () => other()\n",
        'src/unrelated-require.js': "const { other } = require('./lib')\nmodule.exports = { o: other }\n",
      }),
      id = (await indexRepository(deps(), repo.dir, 'nsimport'), repoId('nsimport')),
      { getAffectedGraph } = require('../src/code-analysis/propagation-impl'),
      affected = getAffectedGraph(dbModule.getDb(), id, { symbol: 'seed', file: 'src/lib.js' })
        .affected_files.map((f) => path.relative(repo.dir, f.path).replace(/\\/g, '/'))
        .sort();

    expect(affected).toEqual([
      'src/named.js',
      'src/ns-call.js',
      'src/ns-value.js',
      'src/req-call.js',
      'src/req-destructure.js',
      'src/req-value.js',
    ]);
  });

  it('a call on a runtime global or a Node core module does not resolve by name to a repo symbol', async () => {
    const repo = makeRepo('builtins', {
        'src/staging.js': [
          'export function keys(o) {\n  return o\n}',
          'export function join(a) {\n  return a\n}',
          'export class Client {\n  send(m) {\n    return m\n  }\n}\n',
        ].join('\n'),
        'src/use.js': [
          "import { keys, Client } from './staging'",
          "import path from 'node:path'",
          'export function listKeys(x) {\n  return Object.keys(x)\n}',
          "export function joined(a) {\n  return path.join(a, 'b')\n}",
          'export function direct(x) {\n  return keys(x)\n}',
          "export function local() {\n  const c = new Client()\n  return c.send('m')\n}\n",
        ].join('\n'),
        // A global's name taken by an import or a declaration in the file is not the global.
        'src/obj.js': 'export default class Object {\n  static keys(x) {\n    return x\n  }\n}\n',
        'src/shadow.js': "import Object from './obj'\nexport function shadowed(x) {\n  return Object.keys(x)\n}\n",
        'src/own.js':
          'export const JSON = {\n  parse: (s) => s,\n}\nexport function own(s) {\n  return JSON.parse(s)\n}\n',
      }),
      id = (await indexRepository(deps(), repo.dir, 'builtins'), repoId('builtins')),
      callee = (name, caller) =>
        dbModule
          .sqlJson(
            `SELECT t.file_path FROM code_calls cc
             JOIN code_symbols c ON c.id = cc.caller_symbol_id LEFT JOIN code_symbols t ON t.id = cc.callee_symbol_id
             WHERE cc.repo_id = ? AND cc.callee_name = ? AND c.name = ?`,
            [id, name, caller],
          )
          .map((r) => r.file_path && path.relative(repo.dir, r.file_path).replace(/\\/g, '/'));

    expect(callee('keys', 'listKeys')).toEqual([null]); // `keys` is imported by name, but this is Object.keys
    expect(callee('join', 'joined')).toEqual([null]);
    expect(callee('keys', 'direct')).toEqual(['src/staging.js']);
    expect(callee('send', 'local')).toEqual(['src/staging.js']); // An unbound local receiver still resolves
    expect(callee('keys', 'shadowed')).toEqual(['src/obj.js']);
    expect(callee('parse', 'own')).toEqual(['src/own.js']);
  });

  it("a method call resolves by its receiver's local type, not by name", async () => {
    const repo = makeRepo('receivers', {
        'src/lib.js': [
          'export class Other {\n  send(m) {\n    return m\n  }\n}',
          'export class Client {\n  send(m) {\n    return m\n  }\n}',
          'export class Base {\n  close() {\n    return 1\n  }\n}',
          'export class Sub extends Base {\n  open() {\n    return 2\n  }\n}',
          'export function map(xs) {\n  return xs\n}',
          'export function some(xs) {\n  return xs\n}',
          'export function list() {\n  return []\n}',
          'export function readLive(id) {\n  return id\n}\n',
        ].join('\n'),
        'src/use.js': [
          "import { map, some, list, Client, Sub } from './lib'",
          "import Retell from 'retell-sdk'",
          'export function arrays(xs) {\n  const items = xs.filter(Boolean)\n  const names = []\n  items.map(String)\n  return names.map(String)\n}',
          'export function fallback(n) {\n  return (n.edges || []).some(Boolean)\n}',
          "export function inst() {\n  const c = new Client()\n  return c.send('m')\n}",
          'export function inherited() {\n  const s = new Sub()\n  return s.close()\n}',
          "export function external() {\n  const client = new Retell({ apiKey: 'k' })\n  return client.call.list()\n}",
          "export async function dynamic() {\n  const G = await import('./lib')\n  return G.readLive(1)\n}",
          'export function direct(xs) {\n  return map(xs) && some(xs) && list()\n}\n',
        ].join('\n'),
        'src/typed.ts':
          "import { Client } from './lib'\nexport function typed(c: Client, tags: string[]) {\n  tags.some(Boolean)\n  return c.send('m')\n}\n",
        'src/cjs.js':
          "const path = require('path'),\n  lib = require('./lib')\nfunction run(id) {\n  return lib.readLive(path.basename(id))\n}\nmodule.exports = { run }\n",
      }),
      id = (await indexRepository(deps(), repo.dir, 'receivers'), repoId('receivers')),
      // `file:Parent.name@confidence` for each call of `name` made by `caller`; null when unresolved.
      callee = (name, caller) =>
        dbModule
          .sqlJson(
            `SELECT t.file_path, t.parent_name, t.name, cc.confidence FROM code_calls cc
             JOIN code_symbols c ON c.id = cc.caller_symbol_id LEFT JOIN code_symbols t ON t.id = cc.callee_symbol_id
             WHERE cc.repo_id = ? AND cc.callee_name = ? AND c.name = ? ORDER BY cc.line_number`,
            [id, name, caller],
          )
          .map((r) =>
            r.file_path
              ? `${path.basename(r.file_path)}:${r.parent_name ? `${r.parent_name}.` : ''}${r.name}@${r.confidence}`
              : null,
          );

    expect([...new Set(callee('map', 'arrays'))]).toEqual([null]); // A builtin-returning call's result, an array literal
    expect(callee('some', 'fallback')).toEqual([null]); // `(x || [])`
    expect(callee('send', 'inst')).toEqual(['lib.js:Client.send@0.9']); // Not Other.send, found first by name
    expect(callee('close', 'inherited')).toEqual(['lib.js:Base.close@0.85']);
    expect(callee('list', 'external')).toEqual([null]); // Anything reached from a package instance
    expect(callee('readLive', 'dynamic')).toEqual(['lib.js:readLive@0.95']);
    expect(callee('readLive', 'run')).toEqual(['lib.js:readLive@0.95']); // A later declarator's require()
    expect(callee('some', 'typed')).toEqual([null]);
    expect(callee('send', 'typed')).toEqual(['lib.js:Client.send@0.9']);
    expect(callee('map', 'direct')).toEqual(['lib.js:map@1']); // Bare calls are unchanged
  });

  it('super.x() resolves to the superclass method, not a same-named import or same-file symbol', async () => {
    const repo = makeRepo('supers', {
        'src/util.js': 'export function close() {\n  return 0\n}\n',
        'src/lib.js': [
          "import { close } from './util'",
          "import { EventEmitter } from 'events'",
          'export class Base {\n  close() {\n    return close()\n  }\n}',
          'export class Mid extends Base {}',
          'export class Direct extends Base {\n  close() {\n    return super.close()\n  }\n}',
          'export class Deep extends Mid {\n  close() {\n    return super.close()\n  }\n}',
          'export class Emitter extends EventEmitter {\n  emit(e) {\n    return super.emit(e)\n  }\n}',
          'export function emit() {\n  return 1\n}\n',
        ].join('\n'),
      }),
      id = (await indexRepository(deps(), repo.dir, 'supers'), repoId('supers')),
      // `Class -> Parent.name@confidence` for each super call of `name` in the three subclasses' methods.
      superCalls = (name) =>
        dbModule
          .sqlJson(
            `SELECT c.parent_name AS cls, t.file_path, t.parent_name, t.name, cc.confidence FROM code_calls cc
             JOIN code_symbols c ON c.id = cc.caller_symbol_id LEFT JOIN code_symbols t ON t.id = cc.callee_symbol_id
             WHERE cc.repo_id = ? AND cc.callee_name = ? AND c.parent_name IN ('Direct', 'Deep', 'Emitter')
             ORDER BY cc.line_number`,
            [id, name],
          )
          .map(
            (r) =>
              `${r.cls} -> ${r.name ? `${r.parent_name || path.basename(r.file_path)}.${r.name}@${r.confidence}` : null}`,
          );

    expect(superCalls('close')).toEqual(['Direct -> Base.close@0.9', 'Deep -> Base.close@0.85']); // Not util.js's close
    expect(superCalls('emit')).toEqual(['Emitter -> null']); // Superclass outside the repo, not lib.js's emit()
  });

  it('a symbol resolves to itself only through this, self, its class or a bare call in a function', async () => {
    const repo = makeRepo('selfcalls', {
        'src/util.js': 'export function close() {\n  return 0\n}\n',
        'src/store.js': [
          "import { close } from './util'",
          'export class Store {',
          '  close() {\n    const later = () => close()\n    return close() + later()\n  }',
          '  push(x) {\n    return this.items.push(x)\n  }',
          '  walk(n) {\n    return n ? this.walk(n - 1) : 0\n  }',
          '}\n',
        ].join('\n'),
        'src/s3.py':
          'class S3:\n    def download_file(self, key):\n        return self._client.download_file(key)\n\n    def again(self, n):\n        return self.again(n - 1)\n',
        'src/plain.js': [
          'export const send = (d) => queue.send(d)',
          'export function now(clock) {\n  return clock.now()\n}',
          'export function visit(n) {\n  return n ? visit(n - 1) : 0\n}',
          'export const api = {',
          '  popupHTML: (code) => popupHTML(code),',
          '  retry(n) {\n    return n ? this.retry(n - 1) : 0\n  },',
          '}',
          'function popupHTML(code) {\n  return code\n}\n',
        ].join('\n'),
        'src/args.py': 'def parse_args(p):\n    return p.parse_args()\n',
      }),
      id = (await indexRepository(deps(), repo.dir, 'selfcalls'), repoId('selfcalls')),
      // `file:Parent.name@confidence` for each call of `name` made by `caller`; null when unresolved.
      callee = (name, caller) =>
        dbModule
          .sqlJson(
            `SELECT t.file_path, t.parent_name, t.name, cc.confidence FROM code_calls cc
             JOIN code_symbols c ON c.id = cc.caller_symbol_id LEFT JOIN code_symbols t ON t.id = cc.callee_symbol_id
             WHERE cc.repo_id = ? AND cc.callee_name = ? AND c.name = ? ORDER BY cc.line_number`,
            [id, name, caller],
          )
          .map((r) =>
            r.file_path
              ? `${path.basename(r.file_path)}:${r.parent_name ? `${r.parent_name}.` : ''}${r.name}@${r.confidence}`
              : null,
          );

    expect(callee('close', 'close')).toEqual(['util.js:close@1']); // Inside method close
    expect(callee('close', 'later')).toEqual(['util.js:close@1']); // A function nested in method close
    expect(callee('push', 'push')).toEqual([null]); // An array's push, not Store.push
    expect(callee('walk', 'walk')).toEqual(['store.js:Store.walk@0.95']); // Real recursion through `this`
    expect(callee('download_file', 'download_file')).toEqual([null]);
    expect(callee('again', 'again')).toEqual(['s3.py:S3.again@0.9']);
    expect(callee('send', 'send')).toEqual([null]); // Some other object's send
    expect(callee('now', 'now')).toEqual([null]);
    expect(callee('parse_args', 'parse_args')).toEqual([null]);
    expect(callee('visit', 'visit')).toEqual(['plain.js:visit@1']); // Real recursion
    expect(callee('retry', 'retry')).toEqual(['plain.js:api.retry@0.95']); // Real recursion through `this`
    // The property's bare call reaches the function popupHTML, not the property itself.
    expect(
      dbModule.sqlJson(
        `SELECT t.kind FROM code_calls cc JOIN code_symbols c ON c.id = cc.caller_symbol_id
         JOIN code_symbols t ON t.id = cc.callee_symbol_id WHERE cc.repo_id = ? AND c.name = 'popupHTML'`,
        [id],
      ),
    ).toEqual([{ kind: 'function' }]);
  });
});
