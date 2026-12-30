// Realworld bench: memory-on isolation must not leak into the ambient DB and
// must index the task worktree so seeded memories + code context resolve.
// Task repos must carry no upstream history, and both arms must differ only by
// the memory package.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';

const {
  seedMemory,
  indexWorktree,
  prepareMemoryOnHome,
  prepareNoMemoryHome,
  createTaskRepo,
  gradeRun,
} = require('../bench/realworld/bench-pi-realworld.js');
const { checkDiff } = require('../bench/realworld/graders/check-diff.js');

const FIXTURE_CHECKOUT = 'cf6b83bb2046a2d1cc32f9a0e1b8e7202d74cef3';
const REPO_ROOT = path.resolve(__dirname, '..');

function makeHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-home-'));
  const memoryDir = path.join(root, '.pi', 'memory');
  fs.mkdirSync(memoryDir, { recursive: true });
  const dbPath = path.join(memoryDir, 'memory.db');
  fs.writeFileSync(path.join(memoryDir, 'config.jsonc'), JSON.stringify({ db_path: dbPath }));
  return { root, dbPath };
}

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-repo-'));
  fs.writeFileSync(path.join(repo, 'a.js'), 'function hello(x) {\n  return x + 1;\n}\nmodule.exports = { hello };\n');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['add', 'a.js'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo });
  return repo;
}

describe('realworld bench memory-on isolation', () => {
  it('seeds into the memory-on home even when an ambient LAPIS_HOME is set', () => {
    const home = makeHome(),
      ambient = makeHome(),
      seedFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-seed-')), 'seed.json'),
      prev = process.env.LAPIS_HOME;
    fs.writeFileSync(
      seedFile,
      JSON.stringify([
        { type: 'architecture', title: 'Seed title', content: 'What: seed body', project: 'PiMemoryExtension' },
      ]),
    );
    process.env.LAPIS_HOME = ambient.root;
    try {
      seedMemory(seedFile, home.root);
    } finally {
      if (prev === undefined) {
        delete process.env.LAPIS_HOME;
      } else {
        process.env.LAPIS_HOME = prev;
      }
    }
    const homeDb = new Database(home.dbPath, { readonly: true });
    expect(homeDb.prepare('SELECT count(*) AS c FROM observations').get().c).toBe(1);
    homeDb.close();
    expect(fs.existsSync(ambient.dbPath)).toBe(false);
  });

  it('indexes the worktree under the task repo name into the memory-on home', () => {
    const home = makeHome(),
      repo = makeRepo(),
      prev = process.env.LAPIS_HOME;
    process.env.LAPIS_HOME = makeHome().root;
    try {
      const result = indexWorktree(home.root, repo, 'PiMemoryExtension');
      expect(result.success).toBe(true);
      expect(result.files_indexed).toBe(1);
      expect(result.symbols_extracted).toBeGreaterThan(0);
    } finally {
      if (prev === undefined) {
        delete process.env.LAPIS_HOME;
      } else {
        process.env.LAPIS_HOME = prev;
      }
    }
    const db = new Database(home.dbPath, { readonly: true });
    const row = db.prepare('SELECT name, path, file_count, symbol_count FROM code_repos').get();
    db.close();
    expect(row.name).toBe('PiMemoryExtension');
    expect(path.resolve(row.path)).toBe(path.resolve(fs.realpathSync(repo)));
    expect(row.file_count).toBe(1);
    expect(row.symbol_count).toBeGreaterThan(0);
  });

  it('reuses the ambient package install instead of cloning it per home', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-out-')),
      home = prepareMemoryOnHome(outDir, 'task-a'),
      gitLink = path.join(home, '.pi', 'agent', 'git'),
      ambientGit = path.join(os.homedir(), '.pi', 'agent', 'git');
    expect(fs.existsSync(path.join(home, '.pi', 'memory', 'config.jsonc'))).toBe(true);
    if (fs.existsSync(ambientGit)) {
      expect(fs.lstatSync(gitLink).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(gitLink)).toBe(fs.realpathSync(ambientGit));
    }
  });
});

function makeTaskRepo(patch) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-task-')), 'repo');
  createTaskRepo(REPO_ROOT, FIXTURE_CHECKOUT, dir, patch ? path.join(REPO_ROOT, patch) : null);
  return dir;
}
function gitOut(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

describe('realworld bench task repos', () => {
  it('has at most two commits and none of the upstream future', () => {
    const dir = makeTaskRepo(null),
      commits = gitOut(dir, ['log', '--oneline', '--all']).split('\n'),
      sourceHead = gitOut(REPO_ROOT, ['rev-parse', 'HEAD']);
    expect(commits.length).toBe(1);
    // The reference solution lives in a later commit of the source repo; the task
    // repo must not contain it (or any other upstream object).
    expect(() =>
      execFileSync('git', ['cat-file', '-e', `${sourceHead}^{commit}`], { cwd: dir, stdio: 'ignore' }),
    ).toThrow();
    expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
  });

  it('commits the injected patch into the baseline so git diff shows only the agent change', () => {
    const dir = makeTaskRepo('bench/realworld/fixtures/patches/break-search-ranking.patch'),
      patched = 'src/memory-domain/search.js';
    // One commit only: a separate "task patch" commit would reveal the reference
    // fix through `git diff HEAD~1`.
    expect(gitOut(dir, ['rev-list', '--count', 'HEAD'])).toBe('1');
    // The injected bug is the baseline, not a pending change.
    expect(gitOut(dir, ['diff', '--name-only'])).toBe('');
    fs.appendFileSync(path.join(dir, patched), '\n// agent edit\n');
    expect(gitOut(dir, ['diff', '--name-only'])).toBe(patched);
  });
});

describe('realworld bench both arms', () => {
  it('gives memory-off and memory-on the same config except the package list', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-out-')),
      off = prepareNoMemoryHome(outDir),
      on = prepareMemoryOnHome(outDir, 'task-a'),
      agentFile = (home, file) => path.join(home, '.pi', 'agent', file),
      read = (home, file) => fs.readFileSync(agentFile(home, file), 'utf-8'),
      offSettings = JSON.parse(read(off, 'settings.json')),
      onSettings = JSON.parse(read(on, 'settings.json')),
      withoutPackages = (s) => ({ ...s, packages: [] });

    expect(offSettings.packages).toEqual([]);
    expect(onSettings.packages).toEqual(['git:github.com/GeneGulanesJr/LaPis']);
    expect(withoutPackages(onSettings)).toEqual(withoutPackages(offSettings));
    expect(read(off, 'AGENTS.md')).toBe(read(on, 'AGENTS.md'));
    expect(fs.readdirSync(agentFile(off, 'skills'))).toEqual([]);
    expect(fs.readdirSync(agentFile(on, 'skills'))).toEqual([]);
    // memory-off must not have any package install reachable at all
    expect(fs.existsSync(agentFile(off, 'git'))).toBe(false);
    for (const file of ['models.json', 'auth.json', 'models-store.json']) {
      if (fs.existsSync(agentFile(off, file))) {
        expect(read(on, file)).toBe(read(off, file));
      }
    }
  });
});

describe('realworld bench graders', () => {
  it('accepts a new test file that matches a must_touch glob', () => {
    const dir = makeTaskRepo(null);
    fs.writeFileSync(path.join(dir, 'test/context-limit-override.test.js'), 'export {};\n');
    const task = { success: { must_touch: ['test/context-limit-override.test.js|test/*context*.test.js'] } };
    expect(checkDiff(task, dir).passed).toBe(true);
    expect(checkDiff({ success: { must_touch: ['test/*session*.test.js'] } }, dir).missed).toEqual([
      'test/*session*.test.js',
    ]);
  });

  it('surfaces git diff failures instead of grading as untouched', () => {
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-norepo-'));
    const result = checkDiff({ success: { must_touch: [] } }, notARepo);
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/git diff/);
  });

  it('grades answer-only tasks on their answer', () => {
    const dir = makeTaskRepo(null),
      task = {
        success: {
          tests: [],
          expected_facts: [{ id: 'f', description: 'fact', aliases: ['alpha', 'beta'] }],
        },
      },
      parsed = (answer) => ({ answer, tool_counts: {}, behavior: {} });
    expect(gradeRun(task, dir, parsed('it was beta')).overall).toBe(true);
    expect(gradeRun(task, dir, parsed('no match here')).overall).toBe(false);
  });
});
