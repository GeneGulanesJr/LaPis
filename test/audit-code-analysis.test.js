// Audit fixes for code-analysis: dead-code direction, incremental call-graph scope,
// Per-file churn for hotspots, shared complexity scoring, blast-radius --depth.
// LAPIS_HOME is a per-file temp dir (test/setup-lapis-home.js); spawned CLIs inherit it.
const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  { execFileSync } = require('child_process'),
  Database = require('better-sqlite3'),
  STORE = path.resolve(__dirname, '..', 'memory-store.js');

function git(cwd, ...args) {
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' });
}

function cli(...args) {
  const out = execFileSync(process.execPath, [STORE, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(out.trim());
}

function openDb() {
  return new Database(path.join(process.env.LAPIS_HOME, '.pi', 'memory', 'memory.db'));
}

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-audit-ca-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'one');
  return dir;
}

describe('code-analysis audit fixes', () => {
  const name = `audit-ca-${Date.now()}`;
  let dir;

  beforeAll(() => {
    dir = makeRepo({
      'index.js': "const { runA } = require('./lib/a');\nrunA();\n",
      'lib/a.js':
        "const { runB } = require('./b');\nfunction runA() {\n  return runB();\n}\nmodule.exports = { runA };\n",
      'lib/b.js':
        'function runB() {\n  if (globalThis.x) {\n    return externalLib(1);\n  }\n  return 2;\n}\n' +
        'function f1() { return f2(); }\nfunction f2() { return f3(); }\nfunction f3() { return f4(); }\nfunction f4() { return 4; }\n' +
        'module.exports = { runB, f1 };\n',
      'lib/c.js': 'function useLater() {\n  return later();\n}\nmodule.exports = { useLater };\n',
      'lib/hidden.js': 'function _hidden() {\n  return 1;\n}\nmodule.exports = { _hidden };\n',
      'test/a.test.js': 'function checkA() {\n  return 1;\n}\nmodule.exports = { checkA };\n',
      'lib/d.js': 'function unrelated() {\n  return externalLib(2);\n}\nmodule.exports = { unrelated };\n',
      'package.json': JSON.stringify({ name: 'fx', bin: { fx: './tools/run.js' } }),
      'tools/run.js': 'function runTool() {\n  return 1;\n}\nrunTool();\n',
      'lib/café.js':
        'function cafeFn() {\n  if (globalThis.y) {\n    return 1;\n  }\n  return 2;\n}\nmodule.exports = { cafeFn };\n',
    });
    cli('index-repo', '--path', dir, '--name', name);
  }, 120000);

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('dead-code walks imports forward from entry files (#3)', () => {
    const r = cli('dead-code', '--repo', name),
      data = r.data || r,
      deadPaths = data.dead_files.map((f) => f.path.replace(/\\/g, '/'));
    expect(deadPaths.some((p) => p.endsWith('lib/a.js'))).toBe(false);
    expect(deadPaths.some((p) => p.endsWith('lib/b.js'))).toBe(false);
    expect(data.dead_symbols.find((s) => s.name === 'runA')?.signals || []).not.toContain('unreachable_file');
  });

  it('dead-code treats package.json bin targets as entry files', () => {
    const r = cli('dead-code', '--repo', name),
      deadPaths = (r.data || r).dead_files.map((f) => f.path.replace(/\\/g, '/'));
    expect(deadPaths.some((p) => p.endsWith('tools/run.js'))).toBe(false);
  });

  it('hotspots and winnow ask for repo-wide churn when coding-context stored only one file', () => {
    cli('coding-context', '--repo', name, '--file', 'lib/b.js');
    cli('coding-context', '--repo', name, '--file', 'lib/b.js', '--days', '30');
    const ask = (days) => expect.stringContaining(`churn --repo X --days ${days}`);
    expect(cli('hotspots', '--repo', name).data).toEqual({ hotspots: [], note: ask(90) });
    expect(cli('winnow', '--repo', name, '--min-churn', '1').data).toMatchObject({ results: [], note: ask(90) });
    expect(cli('winnow', '--repo', name, '--sort-by', 'churn').data).toMatchObject({ results: [], note: ask(90) });

    // The run that the note names is enough, for its own window.
    cli('churn', '--repo', name, '--days', '30');
    expect(cli('hotspots', '--repo', name, '--days', '30').data.hotspots.map((h) => h.name)).toContain('runA');
    expect(cli('hotspots', '--repo', name).data.note).toEqual(ask(90));
  });

  it('churn writes per-file rows so hotspots is not empty (#13)', () => {
    cli('churn', '--repo', name, '--refresh');
    const r = cli('hotspots', '--repo', name),
      data = r.data || r;
    expect(data.hotspots.length).toBeGreaterThan(0);
    expect(data.hotspots.some((h) => h.name === 'runB')).toBe(true);
    // Non-ASCII file names must not come back git-quoted ("lib/caf\303\251.js").
    expect(data.hotspots.some((h) => h.name === 'cafeFn')).toBe(true);
  });

  it.each([
    ['on their own', []],
    ['with the word true', ['true']],
  ])('--include-tests, --include-private and --refresh work %s', (_form, value) => {
    const run = (...args) => cli(args[0], '--repo', name, ...args.slice(1)).data,
      dead = (...args) => run('dead-code', '--min-confidence', '0.1', ...args).dead_symbols.map((s) => s.name),
      untested = (...args) => run('untested', ...args).untested.map((s) => s.name);
    expect(dead()).not.toContain('checkA');
    expect(dead('--include-tests', ...value)).toContain('checkA');
    expect(untested()).not.toContain('_hidden');
    expect(untested('--include-private', ...value)).toContain('_hidden');

    // The count of a file is reused until a refresh.
    const commits = (...args) => run('churn', '--file', 'lib/a.js', ...args).commits,
      before = commits('--refresh', ...value);
    fs.appendFileSync(path.join(dir, 'lib/a.js'), '// touched\n');
    git(dir, 'commit', '-q', '-am', 'touch');
    expect(commits()).toBe(before);
    expect(commits('--refresh', 'false')).toBe(before);
    expect(commits('--refresh', ...value)).toBe(before + 1);
  });

  it('blast-radius honours --depth (bonus)', () => {
    const count = (depth) => {
      const r = cli('blast-radius', '--repo', name, '--symbol', 'f4', '--depth', String(depth));
      return JSON.stringify(r.data || r).match(/"f[123]"/g)?.length || 0;
    };
    expect(count(1)).toBeLessThan(count(5));
  });

  it('incremental call graph resolves old callers of a new function, and skips unrelated files (#10)', async () => {
    // Add the missing callee to an existing file and reindex incrementally.
    fs.appendFileSync(path.join(dir, 'lib/d.js'), 'function later() {\n  return 1;\n}\n');
    cli('reindex-repo', '--repo', name, '--mode', 'incremental');
    let db = openDb();
    try {
      const edge = db
        .prepare(
          `SELECT cc.callee_symbol_id, callee.name AS callee FROM code_calls cc
           JOIN code_symbols caller ON caller.id = cc.caller_symbol_id
           LEFT JOIN code_symbols callee ON callee.id = cc.callee_symbol_id
           WHERE caller.name = 'useLater' AND cc.callee_name = 'later'`,
        )
        .get();
      expect(edge?.callee).toBe('later');
    } finally {
      db.close();
    }

    // An edit that defines no new names must only reprocess the edited file,
    // Even though other files hold unresolved (builtin/library) calls.
    const { createParserRegistry } = require('../src/code-index/parser-registry'),
      { buildCallGraphForFiles } = require('../src/code-analysis/incremental-builders');
    await createParserRegistry().ensureReady();
    db = openDb();
    try {
      const repoId = db.prepare('SELECT id FROM code_repos WHERE name = ?').get(name).id,
        aId = db.prepare("SELECT id FROM code_files WHERE repo_id = ? AND path LIKE '%a.js'").get(repoId).id,
        unresolvedFiles = db
          .prepare(
            `SELECT COUNT(DISTINCT s.file_id) AS n FROM code_calls cc JOIN code_symbols s ON s.id = cc.caller_symbol_id
             WHERE cc.repo_id = ? AND cc.callee_symbol_id IS NULL`,
          )
          .get(repoId).n,
        r = buildCallGraphForFiles(db, repoId, [aId], []);
      expect(unresolvedFiles).toBeGreaterThan(1);
      expect(r.filesAffected).toBe(1);
    } finally {
      db.close();
    }
  }, 120000);
});

describe('importance and winnow in a process that keeps running', () => {
  it('rank the new index after another process reindexed, and reuse the ranking until then', () => {
    const { buildPageRank, getSymbolImportance, winnow } = require('../src/code-analysis'),
      name = `rank-${Date.now()}`,
      // Four functions call `fn`, so it ranks first.
      source = (fn) =>
        `function one() {}\nfunction two() {}\n${[1, 2, 3, 4].map((n) => `function use${n}() { ${fn}(); }\n`).join('')}`,
      dir = makeRepo({ 'a.js': source('one') });
    cli('index-repo', '--path', dir, '--name', name);
    const db = openDb();
    try {
      const { id } = db.prepare('SELECT id FROM code_repos WHERE name = ?').get(name),
        first = () => [
          getSymbolImportance(db, id, { top: 1 }).nodes[0].name,
          winnow(db, id, { top: 1 }).results[0].name,
        ];
      expect(first()).toEqual(['one', 'one']);
      expect(buildPageRank(db, id)).toBe(buildPageRank(db, id));

      fs.writeFileSync(path.join(dir, 'a.js'), source('two'));
      cli('reindex-repo', '--repo', name);
      expect(first()).toEqual(['two', 'two']);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('complexity scoring is shared by full and incremental builds (#19)', () => {
  it('produces identical rows for the same file', () => {
    const { buildComplexity } = require('../src/code-analysis/complexity-impl'),
      { buildComplexityForFiles } = require('../src/code-analysis/incremental-builders'),
      db = new Database(':memory:');
    db.exec(fs.readFileSync(path.resolve(__dirname, '..', 'schema.sql'), 'utf8'));
    const content =
        "function pick(a, b) {\n  const s = 'pickelse if';\n  if (a) {\n    return a ?? b;\n  } else if (b) {\n    return b ? 1 : 2;\n  }\n  return s;\n}\n",
      repoId = db.prepare('INSERT INTO code_repos (name, path) VALUES (?, ?)').run('cx', '/cx').lastInsertRowid,
      fileId = db
        .prepare(
          "INSERT INTO code_files (repo_id, path, language, content, content_hash) VALUES (?, '/cx/a.js', 'javascript', ?, 'h')",
        )
        .run(repoId, content).lastInsertRowid;
    db.prepare(
      `INSERT INTO code_symbols (repo_id, file_id, name, kind, file_path, start_line, end_line, start_byte, end_byte, language, qualified_name, signature)
       VALUES (?, ?, 'pick', 'function', '/cx/a.js', 1, 9, 0, ?, 'javascript', 'pick', 'function pick(a, b)')`,
    ).run(repoId, fileId, Buffer.byteLength(content));
    const rows = () =>
      db
        .prepare(
          'SELECT cyclomatic, nesting_depth, param_count, lines_of_code, assessment FROM symbol_complexity ORDER BY symbol_id',
        )
        .all();

    buildComplexity(db, repoId);
    const full = rows();
    buildComplexityForFiles(db, repoId, [fileId], []);
    expect(full).toHaveLength(1);
    expect(rows()).toEqual(full);
    db.close();
  });
});

describe('symbol positions count UTF-16 units, not bytes', () => {
  it('scores and traces a function below umlauts, Chinese and emoji by its own text', async () => {
    const codeParser = require('../parse-code'),
      { buildComplexity, computeComplexity } = require('../src/code-analysis/complexity-impl'),
      { buildComplexityForFiles } = require('../src/code-analysis/incremental-builders'),
      { buildCallGraph } = require('../src/code-analysis/call-graph-impl'),
      fn = 'function pick(a) {\n  if (a) {\n    return first(a);\n  }\n  return a && last(a);\n}',
      content = `// Größe und Maß 与形状有关 📏📐\nconst label = '日本語のラベル 🎉🎉🎉';\n${fn}\n`,
      db = new Database(':memory:');
    await codeParser.init();
    db.exec(fs.readFileSync(path.resolve(__dirname, '..', 'schema.sql'), 'utf8'));
    const repoId = db.prepare("INSERT INTO code_repos (name, path) VALUES ('u', '/u')").run().lastInsertRowid,
      fileId = db
        .prepare(
          "INSERT INTO code_files (repo_id, path, language, content, content_hash) VALUES (?, '/u/a.js', 'javascript', ?, 'h')",
        )
        .run(repoId, content).lastInsertRowid;
    for (const s of codeParser.parseContent('/u/a.js', content)) {
      db.prepare(
        `INSERT INTO code_symbols (repo_id, file_id, name, kind, file_path, start_line, end_line, start_byte, end_byte, language, qualified_name, signature)
         VALUES (?, ?, ?, ?, '/u/a.js', ?, ?, ?, ?, 'javascript', ?, ?)`,
      ).run(repoId, fileId, s.name, s.kind, s.start_line, s.end_line, s.start_byte, s.end_byte, s.name, s.signature);
    }
    const scores = () =>
        db
          .prepare('SELECT cyclomatic, nesting_depth, param_count, lines_of_code, assessment FROM symbol_complexity')
          .all(),
      expected = [computeComplexity(fn, 'function pick(a) {')];
    buildComplexity(db, repoId);
    expect(scores()).toEqual(expected);
    buildComplexityForFiles(db, repoId, [fileId], []);
    expect(scores()).toEqual(expected);

    // Without a parser the call graph reads the symbol's text with patterns.
    const noParser = vi.spyOn(codeParser, 'extractCalleesFromContent').mockImplementation(() => {
      throw new Error('no parser');
    });
    buildCallGraph(db, repoId);
    noParser.mockRestore();
    const callees = db
      .prepare(
        `SELECT cc.callee_name FROM code_calls cc JOIN code_symbols s ON s.id = cc.caller_symbol_id
         WHERE s.name = 'pick' ORDER BY cc.line_number`,
      )
      .all()
      .map((r) => r.callee_name);
    expect(callees).toEqual(['pick', 'first', 'last']);
    db.close();
  });
});

describe('signal-chains on routes', () => {
  const name = `routes-${Date.now()}`;
  let dir;

  // `GET /users list > findAll` for each chain
  const chains = (...args) =>
    cli('signal-chains', '--repo', name, ...args).data.chains.map((c) =>
      c.chain.map((s) => (s.kind === 'http' ? `${s.method} ${s.path} ${s.name}` : s.name)).join(' > '),
    );

  beforeAll(() => {
    dir = makeRepo({
      'app.js': `const express = require('express');
const users = require('./controllers/users'),
  { check } = require('./auth');
const { createOrder, cancelOrder: cancel } = require('./controllers/orders');
const ordersRouter = require('./routes/orders');
const web = express();
const cache = new Map();
// web.get('/commented', users.list);
web.use('/orders', ordersRouter);
web.get('/users', users.list);
web.get('/users/:id', check, users.show);
web.post('/orders', createOrder);
web.delete(\`/orders/:id\`, wrap(cancel));
web.patch('/cache', clearing(cache));
web.get('/health', async (req, res) => {
  res.json({ at: stamp(cache.get('/now', express)) });
});
web.get('*', function notFound(req, res) {});
web.get('/title');
web.get('title', wrap);
cache.get('/key', wrap);
function stamp(value) { return value; }
function wrap(fn) { return (req, res, next) => fn(req, res).catch(next); }
function clearing(store) { return () => store.clear(); }
`,
      'auth.js': `exports.check = (req, res, next) => { verify(req.token); next(); };
function verify(token) { return token; }
`,
      'controllers/users.js': `const db = require('./db');
exports.list = async (req, res) => { res.json(await db.findAll()); };
exports.show = async (req, res) => { res.json(await db.findOne(req.id)); };
`,
      'controllers/orders.js': `async function createOrder(req, res) { res.end(); }
const cancelOrder = async (req, res) => { res.end(); };
module.exports = { createOrder, cancelOrder };
`,
      'controllers/db.js': `function findAll() { return []; }
function findOne(id) { return id; }
module.exports = { findAll, findOne };
`,
      'routes/orders.js': `const { createOrder } = require('../controllers/orders');
module.exports = (router) => {
  router
    .route('/:id')
    .get((req, res) => { res.json(render(req.order)); })
    .post(createOrder);
};
function render(order) { return order; }
`,
      'server.ts': `import { UsersController } from './users.controller';
export class Server {
  constructor(private router: Router, private users: UsersController) {
    this.router.get('/me', this.me.bind(this));
    this.router.get('/everyone', this.users.findEveryone);
  }
  me(req: Request) { return req; }
}
`,
      'users.controller.ts': 'export class UsersController { findEveryone() { return 1; } }\n',
      'client.js': `import axios from 'axios';
export function load(params, done) {
  new URLSearchParams(location.search).get('status');
  axios.get('/users', params);
  $.get('/users', function (data) { done(data); });
}
`,
      'app.test.js': "it('lists', async () => { await request(web).get('/users', done); });\n",
    });
    cli('index-repo', '--path', dir, '--name', name);
  }, 120000);

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finds the routes of an app or a router, but no other get()', () => {
    expect(chains().sort()).toEqual(
      [
        'USE /orders ordersRouter',
        'GET /users list > findAll',
        'GET /users/:id show > findOne',
        'POST /orders createOrder > end',
        'DELETE /orders/:id cancelOrder > end',
        'PATCH /cache clearing > clear',
        'GET /health GET /health > stamp',
        'GET * notFound',
        'GET /:id GET /:id > render',
        'POST /:id createOrder > end',
        'GET /me me',
        'GET /everyone findEveryone',
      ].sort(),
    );
    const { gateway } = cli('signal-chains', '--repo', name).data.chains[1];
    expect(gateway).toEqual({
      symbol_id: expect.any(Number),
      name: 'list',
      kind: 'http',
      method: 'GET',
      path: '/users',
      file_path: path.join(dir, 'app.js'),
      line: 10,
    });
  });

  it('--symbol keeps the routes that reach it, through a handler, a middleware or an inline handler', () => {
    expect(chains('--symbol', 'findOne')).toEqual(['GET /users/:id show > findOne']);
    expect(chains('--symbol', 'verify')).toEqual(['GET /users/:id show > check > verify']);
    expect(chains('--symbol', 'stamp')).toEqual(['GET /health GET /health > stamp']);
    expect(chains('--symbol', 'createOrder').sort()).toEqual(['POST /:id createOrder', 'POST /orders createOrder']);
  });
});

describe('dependency cycles', () => {
  const { getDependencyCycles } = require('../src/code-analysis/import-graph-impl');

  function graphDb(edges) {
    const db = new Database(':memory:');
    db.exec(fs.readFileSync(path.resolve(__dirname, '..', 'schema.sql'), 'utf8'));
    const repoId = db.prepare("INSERT INTO code_repos (name, path) VALUES ('cy', '/cy')").run().lastInsertRowid,
      ids = new Map(),
      fileId = (p) => {
        if (!ids.has(p)) {
          ids.set(
            p,
            db
              .prepare(
                "INSERT INTO code_files (repo_id, path, language, content, content_hash) VALUES (?, ?, 'javascript', '', 'h')",
              )
              .run(repoId, p).lastInsertRowid,
          );
        }
        return ids.get(p);
      },
      ins = db.prepare(
        'INSERT INTO code_imports (repo_id, source_file_id, target_module, target_file_id) VALUES (?, ?, ?, ?)',
      );
    db.transaction(() => {
      for (const [a, b] of edges) {
        ins.run(repoId, fileId(a), b, fileId(b));
      }
    })();
    return { db, repoId };
  }

  it('finds separate cycles and ignores acyclic files', () => {
    const { db, repoId } = graphDb([
        ['a', 'b'],
        ['b', 'a'],
        ['c', 'd'],
        ['d', 'e'],
        ['e', 'c'],
        ['f', 'a'],
      ]),
      r = getDependencyCycles(db, repoId);
    expect(r.cycles.map((c) => c.files.slice().sort())).toEqual([
      ['c', 'd', 'e'],
      ['a', 'b'],
    ]);
    expect(r.total_circular_files).toBe(5);
    db.close();
  });

  it('handles a 20k-file import cycle without overflowing the stack', () => {
    const N = 20000,
      edges = Array.from({ length: N }, (_, i) => [`f${i}`, `f${(i + 1) % N}`]),
      { db, repoId } = graphDb(edges),
      r = getDependencyCycles(db, repoId);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].size).toBe(N);
    db.close();
  }, 60000);
});

describe('pr-risk blast radius', () => {
  const { getPrRiskProfile } = require('../src/code-analysis/risk-impl');

  // A.js changes between HEAD~1 and HEAD and holds `nChanged` symbols s0..sN; b.js holds callers.
  function riskFor(nChanged, build) {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-risk-'));
    fs.writeFileSync(path.join(repoDir, 'a.js'), '1\n');
    git(repoDir, 'init', '-q');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-q', '-m', 'one');
    fs.writeFileSync(path.join(repoDir, 'a.js'), '2\n');
    git(repoDir, 'commit', '-q', '-am', 'two');

    const db = new Database(':memory:');
    db.exec(fs.readFileSync(path.resolve(__dirname, '..', 'schema.sql'), 'utf8'));
    const repoId = db.prepare("INSERT INTO code_repos (name, path) VALUES ('risk', ?)").run(repoDir).lastInsertRowid,
      file = (p) =>
        db
          .prepare(
            "INSERT INTO code_files (repo_id, path, language, content, content_hash) VALUES (?, ?, 'javascript', '', 'h')",
          )
          .run(repoId, p).lastInsertRowid,
      aPath = path.join(repoDir, 'a.js'),
      bPath = path.join(repoDir, 'b.js'),
      aId = file(aPath),
      bId = file(bPath),
      sym = (fileId, filePath, name) =>
        db
          .prepare(
            `INSERT INTO code_symbols (repo_id, file_id, name, kind, file_path, start_line, end_line, start_byte, end_byte, language, qualified_name)
             VALUES (?, ?, ?, 'function', ?, 1, 1, 0, 1, 'javascript', ?)`,
          )
          .run(repoId, fileId, name, filePath, name).lastInsertRowid,
      changed = Array.from({ length: nChanged }, (_, i) => sym(aId, aPath, `s${i}`));
    build({
      changed,
      caller: (name) => sym(bId, bPath, name),
      call: (caller, callee, confidence = 1) =>
        db
          .prepare(
            'INSERT INTO code_calls (repo_id, caller_symbol_id, callee_name, callee_symbol_id, confidence) VALUES (?, ?, ?, ?, ?)',
          )
          .run(repoId, caller, `fn${callee}`, callee, confidence),
    });
    const r = getPrRiskProfile(db, repoId, { base: 'HEAD~1', branch: 'HEAD' });
    db.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
    expect(r.changed_symbols).toBe(nChanged);
    return r.signals.blast_radius;
  }

  const chainOf3 = ({ changed, caller, call }) => {
    const c1 = caller('c1'),
      c2 = caller('c2'),
      c3 = caller('c3');
    call(c1, changed[0]);
    call(c2, c1);
    call(c3, c2);
    return c1;
  };

  it('counts a 3-deep caller chain, not just the direct caller (>20 changed symbols)', () => {
    expect(riskFor(21, chainOf3)).toBe(0.06); // 3 callers / BLAST_RADIUS_NORMALIZER 50
  });

  it('scores small PRs the same way, by symbol id, ignoring low-confidence calls', () => {
    const score = riskFor(1, (fx) => {
      chainOf3(fx);
      fx.caller('s0'); // Same name as the changed symbol in another file
      fx.call(fx.caller('fuzzy'), fx.changed[0], 0.3);
    });
    expect(score).toBe(0.06);
  });

  it('scores 0 when no changed symbol has callers', () => {
    expect(riskFor(21, () => {})).toBe(0);
  });
});
