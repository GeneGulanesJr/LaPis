// Tests for cochange-builder
const path = require('path'),
  os = require('os'),
  fs = require('fs'),
  { execFileSync } = require('child_process'),
  Database = require('better-sqlite3'),
  TMP_DB = path.join(os.tmpdir(), 'cochange-test.db');

let db, repoId;

function setupTestDb() {
  if (fs.existsSync(TMP_DB)) {
    fs.unlinkSync(TMP_DB);
  }
  db = new Database(TMP_DB);

  db.exec(`CREATE TABLE code_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, path TEXT)`);
  db.exec(
    `CREATE TABLE code_files (id INTEGER PRIMARY KEY AUTOINCREMENT, repo_id INTEGER, path TEXT, language TEXT, content TEXT, content_hash TEXT)`,
  );
  db.exec(`CREATE TABLE file_cochange (
    id INTEGER PRIMARY KEY AUTOINCREMENT, repo_id INTEGER, file_a_id INTEGER, file_b_id INTEGER,
    co_commit_count INTEGER NOT NULL DEFAULT 0, strength REAL NOT NULL DEFAULT 0,
    window_days INTEGER NOT NULL DEFAULT 90,
    UNIQUE(repo_id, file_a_id, file_b_id)
  )`);

  const insertRepo = db.prepare('INSERT INTO code_repos (name, path) VALUES (?, ?)'),
    result = insertRepo.run('test-repo', '/tmp/test');
  repoId = Number(result.lastInsertRowid);
  return { db, repoId };
}

afterEach(() => {
  if (db) {
    db.close();
  }
  if (fs.existsSync(TMP_DB)) {
    fs.unlinkSync(TMP_DB);
  }
});

describe('parseGitLogForCochange', () => {
  it('should count file pairs from commit groups', () => {
    const { parseGitLogForCochange } = require('../src/code-analysis/cochange-builder'),
      log = `COMMIT:abc123\nsrc/a.js\nsrc/b.js\nsrc/c.js\nCOMMIT:def456\nsrc/a.js\nsrc/b.js\nCOMMIT:ghi789\nsrc/b.js\nsrc/c.js`,
      pairs = parseGitLogForCochange(log);
    expect(pairs['src/a.js::src/b.js']).toBe(2);
    expect(pairs['src/a.js::src/c.js']).toBe(1);
    expect(pairs['src/b.js::src/c.js']).toBe(2);
  });

  it('should skip commits with only 1 file', () => {
    const { parseGitLogForCochange } = require('../src/code-analysis/cochange-builder'),
      log = `COMMIT:abc123\nsrc/a.js\nCOMMIT:def456\nsrc/a.js\nsrc/b.js`,
      pairs = parseGitLogForCochange(log);
    expect(Object.keys(pairs)).toHaveLength(1);
    expect(pairs['src/a.js::src/b.js']).toBe(1);
  });
});

describe('storeCochangePairs', () => {
  it('should store co-change pairs in both directions', () => {
    const { db: testDb, repoId: rid } = setupTestDb(),
      insertFile = testDb.prepare(
        'INSERT INTO code_files (repo_id, path, language, content, content_hash) VALUES (?, ?, ?, ?, ?)',
      ),
      fA = insertFile.run(rid, 'src/a.js', 'javascript', '', ''),
      fB = insertFile.run(rid, 'src/b.js', 'javascript', '', ''),
      { storeCochangePairs } = require('../src/code-analysis/cochange-builder'),
      pairs = { 'src/a.js::src/b.js': 5 },
      pathToId = new Map([
        ['src/a.js', Number(fA.lastInsertRowid)],
        ['src/b.js', Number(fB.lastInsertRowid)],
      ]),
      rows = (() => {
        storeCochangePairs(testDb, rid, pairs, pathToId, 90);

        return testDb.prepare('SELECT * FROM file_cochange').all();
      })();

    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.co_commit_count === 5)).toBe(true);
    expect(rows.every((r) => r.strength === 1.0)).toBe(true);
  });
});

describe('buildCochangeEdges', () => {
  it('links indexed files of a package inside a monorepo, and blast-radius lists them as a hint', () => {
    const { buildCochangeEdges } = require('../src/code-analysis/cochange-builder'),
      { getAffectedGraph } = require('../src/code-analysis/propagation-impl'),
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-cochange-')),
      pkg = path.join(root, 'packages', 'web app'),
      git = (...args) =>
        execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'pipe' }),
      commit = (n, ...files) => {
        for (const file of files) {
          fs.mkdirSync(path.dirname(path.join(pkg, file)), { recursive: true });
          fs.writeFileSync(path.join(pkg, file), `${n}\n`);
        }
        git('add', '-A');
        git('commit', '-q', '-m', `commit ${n}`);
      };
    db = new Database(':memory:');
    db.exec(fs.readFileSync(path.resolve(__dirname, '..', 'schema.sql'), 'utf8'));
    try {
      git('init', '-q');
      commit(0, 'src/größe.js', 'src/a b.js', 'src/once.js', 'src/importer.js', '../other/x.js');
      commit(1, 'src/größe.js', 'src/a b.js', '../other/x.js');
      commit(2, 'src/größe.js', 'src/a b.js', '../other/x.js');
      for (let n = 3; n < 8; n++) {
        commit(n, 'README.md', 'CHANGELOG.md');
      }

      const rid = db.prepare('INSERT INTO code_repos (name, path) VALUES (?, ?)').run('mono', pkg).lastInsertRowid,
        ids = Object.fromEntries(
          ['größe', 'a b', 'once', 'importer'].map((name) => [
            name,
            db
              .prepare(
                "INSERT INTO code_files (repo_id, path, language, content, content_hash) VALUES (?, ?, 'javascript', '', '')",
              )
              .run(rid, path.join(pkg, 'src', `${name}.js`)).lastInsertRowid,
          ]),
        );
      db.prepare(
        "INSERT INTO code_imports (repo_id, source_file_id, target_module, target_file_id) VALUES (?, ?, './a b', ?)",
      ).run(rid, ids.importer, ids['a b']);

      expect(buildCochangeEdges(db, rid)).toEqual({ success: true, count: 1 });
      // Full strength, although the docs changed together more often; one shared commit is no link.
      expect(db.prepare('SELECT file_a_id, file_b_id, co_commit_count, strength FROM file_cochange').all()).toEqual([
        { file_a_id: ids['a b'], file_b_id: ids['größe'], co_commit_count: 3, strength: 1 },
        { file_a_id: ids['größe'], file_b_id: ids['a b'], co_commit_count: 3, strength: 1 },
      ]);
      // The importer of `a b.js` does not depend on größe.js.
      expect(getAffectedGraph(db, rid, { file: path.join(pkg, 'src', 'größe.js') }).affected_files).toEqual([
        { path: path.join(pkg, 'src', 'a b.js'), reachability: expect.any(Number), signals: ['cochange'], depth: 1 },
      ]);

      // A later run replaces the rows, also when nothing changed together anymore.
      git('checkout', '-q', '--orphan', 'fresh');
      git('rm', '-rq', '--cached', '.');
      git('commit', '-q', '--allow-empty', '-m', 'empty');
      expect(buildCochangeEdges(db, rid)).toEqual({ success: true, count: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM file_cochange').get().n).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
