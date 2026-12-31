// #386: trust-sync and the indexer shared code_repos.head_commit, so whichever
// Ran second after a pull saw "HEAD unchanged" (or a falsely fresh index).
const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  { execFileSync } = require('child_process'),
  dbModule = require('../db'),
  codeCmd = require('../commands/code-impl'),
  { syncCodeTrust } = require('../src/trust-sync/symbol-links'),
  { detectChangedSymbols } = require('../src/trust-sync/change-detector'),
  { createTrustSyncRepository } = require('../src/platform/storage/repositories/trust-sync');

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
}

function trustSync(repo) {
  const deps = { jsonErrNoExit: (msg) => ({ error: msg }), sqlJson: dbModule.sqlJson, sqlRun: dbModule.sqlRun };
  return syncCodeTrust({ ...deps, trustSyncRepository: createTrustSyncRepository(deps) }, { repo });
}

function indexedHead(repo) {
  return dbModule.sqlJson('SELECT head_commit FROM code_repos WHERE name = ?', [repo])[0].head_commit;
}

describe('trust-sync and reindex keep separate baselines (#386)', () => {
  let repoDir;

  beforeEach(() => {
    dbModule.resetDb();
    dbModule.createDb({ memoryPath: ':memory:' });
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-386-'));
    git(repoDir, 'init', '-q');
    fs.writeFileSync(path.join(repoDir, 'a.js'), 'function alpha() {\n  return 1;\n}\n');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-q', '-m', 'one');
  });

  afterEach(() => {
    dbModule.resetDb();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  async function setupAndCommit(repo) {
    await codeCmd.indexRepo({ path: repoDir, name: repo });
    trustSync(repo);
    const before = git(repoDir, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repoDir, 'a.js'), 'function alpha() {\n  return 2;\n}\n');
    git(repoDir, 'commit', '-q', '-am', 'two');
    return { before, after: git(repoDir, 'rev-parse', 'HEAD') };
  }

  it('reindex then trust-sync: trust-sync still sees the new commit', async () => {
    const { before, after } = await setupAndCommit('r386a');
    await codeCmd.reindexRepo({ repo: 'r386a' });
    expect(indexedHead('r386a')).toBe(after);

    const r = trustSync('r386a');
    expect(r.message).not.toBe('HEAD unchanged, nothing to sync');
    expect(r.old_head).toBe(before);
    expect(r.new_head).toBe(after);
  });

  it('trust-sync then reindex: the index stays stale until reindexed', async () => {
    const { before, after } = await setupAndCommit('r386b'),
      r = trustSync('r386b');
    expect(r.old_head).toBe(before);
    expect(r.new_head).toBe(after);
    expect(indexedHead('r386b')).toBe(before);

    await codeCmd.reindexRepo({ repo: 'r386b' });
    expect(indexedHead('r386b')).toBe(after);
    expect(trustSync('r386b').message).toBe('HEAD unchanged, nothing to sync');
  });

  it('starts over when the last synced commit is gone, without touching trust', async () => {
    const trust = () => dbModule.sqlJson('SELECT trust_score FROM symbol_links')[0].trust_score;
    await codeCmd.indexRepo({ path: repoDir, name: 'gone' });
    trustSync('gone');
    dbModule.sqlRun(
      "INSERT INTO symbol_links (memory_id, symbol_id, symbol_path, trust_score, repo) VALUES ('1', 'alpha', 'a.js', 0.8, 'gone')",
    );
    const lost = git(repoDir, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repoDir, 'a.js'), 'function alpha() {\n  return 2;\n}\n');
    git(repoDir, 'commit', '-q', '-a', '--amend', '-m', 'one, amended');
    git(repoDir, 'reflog', 'expire', '--expire=now', '--all');
    git(repoDir, 'gc', '-q', '--prune=now');

    const head = git(repoDir, 'rev-parse', 'HEAD'),
      r = trustSync('gone');
    expect(r).toMatchObject({ ok: true, baseline_lost: true, old_head: lost, new_head: head });
    expect(r.message).toContain('not checked');
    expect(trust()).toBe(0.8);
    expect(trustSync('gone').message).toBe('HEAD unchanged, nothing to sync');

    // From here on it works as before.
    fs.writeFileSync(path.join(repoDir, 'a.js'), 'function alpha() {\n  return 3;\n}\n');
    git(repoDir, 'commit', '-q', '-am', 'two');
    expect(trustSync('gone')).toMatchObject({ changed_files: 1, old_head: head });
    expect(trust()).toBeCloseTo(0.5);
  });

  it('keeps the baseline when git diff fails for another reason', async () => {
    const { before } = await setupAndCommit('r386c'),
      deps = { jsonErrNoExit: (msg) => ({ error: msg }), sqlJson: dbModule.sqlJson, sqlRun: dbModule.sqlRun };
    // An unreadable object store: HEAD resolves and the commit exists, but its tree does not.
    const tree = git(repoDir, 'rev-parse', 'HEAD^{tree}');
    fs.rmSync(path.join(repoDir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
    expect(detectChangedSymbols(deps, 'r386c').error).toEqual({
      error: 'Failed to run git diff to determine changed files',
    });
    expect(dbModule.sqlJson("SELECT trust_head FROM code_repos WHERE name = 'r386c'")[0].trust_head).toBe(before);
  });
});

describe('V29 migration seeds trust_head from head_commit', () => {
  let tmpDb;

  afterEach(() => {
    dbModule.resetDb();
    if (tmpDb && fs.existsSync(tmpDb)) {
      fs.unlinkSync(tmpDb);
    }
  });

  it('copies the old shared baseline into trust_head', () => {
    tmpDb = path.join(os.tmpdir(), `lapis-v29-${Date.now()}.db`);
    dbModule.resetDb();
    dbModule.createDb({ db_path: tmpDb });
    const db = dbModule.getDb();
    db.prepare('INSERT INTO code_repos (name, path, head_commit) VALUES (?, ?, ?)').run('v29', '/tmp/v29', 'abc123');
    db.exec('ALTER TABLE code_repos DROP COLUMN trust_head');
    db.exec('PRAGMA user_version = 28');

    dbModule.resetDb();
    dbModule.createDb({ db_path: tmpDb });
    expect(dbModule.getDb().prepare('SELECT trust_head FROM code_repos WHERE name = ?').get('v29').trust_head).toBe(
      'abc123',
    );
  });
});
