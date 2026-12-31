// Realworld bench: memory-on isolation must not leak into the ambient DB and
// must index the task worktree so seeded memories + code context resolve.
// Task repos must carry no upstream history, and both arms must differ only by
// the memory package.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';

const {
  seedMemory,
  indexWorktree,
  prepareMemoryOnHome,
  prepareNoMemoryHome,
  createTaskRepo,
  gradeRun,
  memoryUse,
  modelError,
  summarizeBrief,
} = require('../bench/realworld/bench-pi-realworld.js');
const { checkDiff } = require('../bench/realworld/graders/check-diff.js');
const { runTests } = require('../bench/realworld/graders/run-tests.js');
const { projectMemory } = require('../bench/realworld/project-memory.js');
const { fromRaw, judge, rawSession, signFlipP } = require('../bench/realworld/compare-briefs.js');

const FIXTURE_CHECKOUT = 'cf6b83bb2046a2d1cc32f9a0e1b8e7202d74cef3';
const REPO_ROOT = path.resolve(__dirname, '..');

// The arms copy Pi's login from the home they find. Give them a made-up one, and
// keep everything these tests create in one folder that is deleted afterwards.
const FAKE_LOGIN = '{"provider":{"type":"api_key","key":"made-up"}}',
  realEnv = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
let testRoot;
beforeAll(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-test-')));
  const agentDir = path.join(testRoot, 'home', '.pi', 'agent');
  fs.mkdirSync(path.join(agentDir, 'git'), { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'settings.json'), '{"defaultModel":"m","packages":["git:example.com/x"]}');
  for (const file of ['auth.json', 'models.json', 'models-store.json']) {
    fs.writeFileSync(path.join(agentDir, file), FAKE_LOGIN);
  }
  process.env.HOME = path.join(testRoot, 'home');
  process.env.TMPDIR = testRoot;
});
afterAll(() => {
  for (const [name, value] of Object.entries(realEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(testRoot, { recursive: true, force: true });
});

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
    expect(fs.lstatSync(gitLink).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(gitLink)).toBe(fs.realpathSync(ambientGit));
  });

  it.each([
    ['finishes', '', 0],
    ['crashes', 'throw new Error("boom")', 1],
    ['is interrupted', 'process.kill(process.pid, "SIGINT"); setTimeout(() => {}, 5000)', 130],
  ])('leaves no copy of the login behind when the benchmark %s', (_how, ending, status) => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-out-')),
      script = `const { prepareMemoryOnHome, prepareNoMemoryHome } = require('./bench/realworld/bench-pi-realworld.js');
        const fs = require('fs');
        for (const home of [prepareNoMemoryHome(${JSON.stringify(outDir)}), prepareMemoryOnHome(${JSON.stringify(outDir)}, 't')]) {
          console.log(home, fs.existsSync(home + '/.pi/agent/auth.json'));
        }
        ${ending}`,
      r = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf-8' }),
      homes = r.stdout
        .trim()
        .split('\n')
        .map((line) => line.split(' '));
    expect(r.status).toBe(status);
    expect(homes.map(([, hadLogin]) => hadLogin)).toEqual(['true', 'true']);
    for (const [home] of homes) {
      const agentDir = path.join(home, '.pi', 'agent');
      expect(fs.existsSync(path.join(agentDir, 'settings.json'))).toBe(true);
      expect(fs.existsSync(path.join(agentDir, 'auth.json'))).toBe(false);
      expect(fs.existsSync(path.join(agentDir, 'models.json'))).toBe(false);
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
      expect(read(off, file)).toBe(FAKE_LOGIN);
      expect(read(on, file)).toBe(FAKE_LOGIN);
    }
  });
});

describe('session-start brief comparison', () => {
  const FIXTURES = path.join(REPO_ROOT, 'bench', 'realworld', 'fixtures'),
    TASKS = path.join(REPO_ROOT, 'bench', 'realworld', 'tasks', 'brief'),
    tasks = fs.readdirSync(TASKS).map((f) => JSON.parse(fs.readFileSync(path.join(TASKS, f), 'utf-8')));

  it('gives the arms the same home except for context.brief', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-arms-')),
      configs = ['off', 'index', 'full'].map((brief) => {
        const home = prepareMemoryOnHome(outDir, brief, {
            packages: ['/lapis'],
            context: { brief },
            ownLapisHome: true,
          }),
          agent = path.join(home, '.pi', 'agent');
        expect(JSON.parse(fs.readFileSync(path.join(agent, 'settings.json'), 'utf-8')).packages).toEqual(['/lapis']);
        // The installed packages hold a clone of this repo; the task repo's own code must not find the seeds.
        expect(fs.existsSync(path.join(agent, 'git'))).toBe(false);
        expect(fs.existsSync(path.join(home, '.pi', 'memory'))).toBe(false);
        return JSON.parse(fs.readFileSync(path.join(home, 'lapis-home', '.pi', 'memory', 'config.jsonc'), 'utf-8'));
      });
    expect(configs.map((c) => c.context)).toEqual([{ brief: 'off' }, { brief: 'index' }, { brief: 'full' }]);
  });

  it('hides the needed decisions among the memories of a grown project', () => {
    for (const task of tasks) {
      const rows = projectMemory(REPO_ROOT, task.setup.checkout, path.join(FIXTURES, task.setup.seed_project)),
        named = rows.filter((row) => row.id).map((row) => row.id);
      expect(rows.length).toBeGreaterThan(150);
      expect(rows.map((row) => row.created_at)).toEqual(rows.map((row) => row.created_at).toSorted());
      expect(JSON.stringify(rows)).not.toMatch(/co-authored-by/i);
      expect(named).toEqual(expect.arrayContaining(task.success.decisions));
      expect(fs.existsSync(path.join(FIXTURES, task.success.checks))).toBe(true);
    }
  });

  it('tells apart what the brief listed, what the model opened, and what it read', () => {
    const seeds = [
        { id: 'errors', memory_id: 12, content: '**What**: Error messages start with a code\n**Why**: x' },
        { id: 'limit', memory_id: 30, content: '**What**: A limit above 500 is an error\n**Why**: x' },
        { id: 'order', memory_id: 31, content: '**What**: Lists are ordered by id\n**Why**: x' },
      ],
      event = (e) => JSON.stringify(e),
      raw = [
        event({
          type: 'message_start',
          message: {
            role: 'custom',
            content:
              '## Memory Context\n\n### Project Brief\n- [#12] [decision] Error text (#99)\n- [#30] [decision] Limits\n\n' +
              '### Prompt-Matched Memory\n- [decision] Order\n  What: Lists are ordered by id Why: x',
          },
        }),
        event({ type: 'tool_execution_start', toolName: 'memory-get', args: { id: 12 } }),
        event({
          type: 'tool_execution_end',
          result: { content: [{ type: 'text', text: '**What**: Error messages start with a code' }] },
        }),
        event({ type: 'tool_execution_start', toolName: 'memory-get', args: { id: 77 } }),
        event({ type: 'tool_execution_start', toolName: 'memory-search', args: { query: 'x' } }),
        'not json',
      ].join('\n');
    expect(memoryUse(raw, seeds)).toEqual({
      searches: 1,
      loads: 0,
      listed: 2,
      opened: 2,
      opened_from_brief: 1,
      decisions_listed: ['errors', 'limit'],
      seen: ['errors', 'order'],
    });
  });

  it('reports a session that the provider cut off, but not one that recovered', () => {
    const end = (message) => JSON.stringify({ type: 'message_end', message: { role: 'assistant', ...message } }),
      limit = end({ stopReason: 'error', errorMessage: '429 Token Plan usage limit reached' }),
      stop = end({ stopReason: 'stop' });
    expect(modelError([stop, limit].join('\n'))).toBe('model error: 429 Token Plan usage limit reached');
    expect(modelError([limit, stop].join('\n'))).toBeNull();
  });

  it('sums up each arm and leaves out sessions that crashed', () => {
    const session = (side, oks, extra = {}) => ({
        side,
        error: null,
        elapsed_ms: 1000,
        usage: { active_tokens: 10, effective_tokens: 20 },
        behavior: { assistant_turns: 3, tool_calls: 4 },
        memory_use: { opened: 1, opened_from_brief: 1, searches: 0, loads: 0, seen: ['a'] },
        grade: {
          overall: oks.every(Boolean),
          tests: { passed: 1, total: 1 },
          checks: { functional: [{ id: 'f', ok: true }], decisions: oks.map((ok, i) => ({ id: 'ab'[i], ok })) },
        },
        ...extra,
      }),
      { arms, rows } = summarizeBrief([
        session('brief-off', [true, false]),
        session('brief-off', [false, false], { error: 'Timed out' }),
        session('brief-index', [true, true]),
      ]),
      table = Object.fromEntries(rows.map(([label, ...cells]) => [label, cells]));
    expect(arms).toEqual(['brief-off', 'brief-index']);
    expect(table.Sessions).toEqual([1, 1]);
    expect(table.Solved).toEqual(['0/1', '1/1']);
    expect(table['Decisions kept']).toEqual(['1/2', '2/2']);
    expect(table['Decisions violated']).toEqual([1, 0]);
    expect(table['Needed decisions seen in full']).toEqual(['1/2', '1/2']);
  });
});

describe('brief verdict', () => {
  const session = (side, run_index, kept, { error = null, works = true } = {}) => ({
      side,
      run_index,
      task_id: 't',
      error,
      grade: {
        tests: { passed: 1, total: 1 },
        checks: {
          functional: [{ id: 'f', ok: works }],
          decisions: [0, 1, 2, 3].map((i) => ({ id: `d${i}`, ok: i < kept })),
        },
      },
    }),
    runs = (n, off, brief, extra) =>
      Array.from({ length: n }, (_, i) => [
        session('brief-off', i, off),
        session('brief-index', i, brief, extra),
      ]).flat();

  it('computes the exact sign-flip p-value', () => {
    expect(signFlipP([1, 1, 1, 1, 1])).toBe(2 / 32);
    expect(signFlipP([0.5, 0, 0])).toBe(1);
    expect(signFlipP([1, -1])).toBe(1);
  });

  it('needs enough pairs, a real gain and working features', () => {
    expect(judge(runs(6, 1, 4), 'brief-index')).toMatchObject({ pairs: 6, gain: 0.75, beats_off: true });
    // Five perfect pairs cannot reach p < 0.05.
    expect(judge(runs(5, 1, 4), 'brief-index').beats_off).toBe(false);
    expect(judge(runs(6, 4, 4), 'brief-index').beats_off).toBe(false);
    expect(judge(runs(6, 1, 4, { works: false }), 'brief-index').beats_off).toBe(false);
  });

  it('reads a committed raw file back in, so that later runs can be added to it', () => {
    const raw = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'docs', 'benchmarks', '2026-12-31-session-brief.json'), 'utf-8'),
      ),
      results = raw.sessions.map(fromRaw);
    expect(judge(results, 'brief-index')).toEqual(raw.verdicts['brief-index']);
    expect(judge(results, 'brief-full')).toEqual(raw.verdicts['brief-full']);
    expect(results.map(rawSession)).toEqual(raw.sessions);
  });

  it('leaves out pairs with a session that was cut off', () => {
    const results = [...runs(2, 1, 4), session('brief-off', 2, 1), session('brief-index', 2, 0, { error: '429' })];
    expect(judge(results, 'brief-index').pairs).toBe(2);
    expect(judge(results, 'brief-full')).toBeNull();
  });
});

describe('realworld bench graders', () => {
  it('runs the task repo tests in a throwaway home, never the real one', () => {
    const check = `node -e "process.exit(/lapis-rw-tests-/.test(process.env.HOME) && process.env.HOME === process.env.LAPIS_HOME ? 0 : 1)"`;
    expect(runTests({ success: { tests: [check] } }, os.tmpdir())).toMatchObject({ passed: 1, total: 1 });
  });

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
