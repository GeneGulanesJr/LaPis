// Realworld bench: memory-on isolation must not leak into the ambient DB and
// must index the task worktree so seeded memories + code context resolve.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';

const { seedMemory, indexWorktree, prepareMemoryOnHome } = require('../bench/realworld/bench-pi-realworld.js');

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
