// Everyday checkers: parsers against real tsc 6.0 / ESLint 10 / Vitest 4 /
// Jest 30 / pytest 9 output (test/fixtures/checks, sample root → <ROOT>),
// capture into a temp git repo, staleness, context rendering and the stop gate.
// Many git subprocesses per test: give a loaded machine (full parallel suite) more room.
vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  { execFileSync } = require('child_process'),
  dbModule = require('../db'),
  { resetConfigCache } = require('../config'),
  { parseCheckOutput, isCheckCommand } = require('../src/verification/checkers'),
  { captureCheckOutput } = require('../src/verification/capture'),
  { proofState, gateEnabled, verificationEnabled } = require('../src/verification'),
  { renderCheckState } = require('../src/verification/render'),
  { evaluateGate, evaluateEdits, gateBaseline, failureKeys } = require('../src/verification/gate'),
  { handleVerifyGate } = require('../src/claude-code/handlers/stop'),
  { handlePostToolUseFailure } = require('../src/claude-code/handlers/post-tool-use-failure'),
  { captureChecks, handlePostToolUse } = require('../src/claude-code/handlers/post-tool-use');

const FIX = path.join(__dirname, 'fixtures', 'checks'),
  fixture = (name, root = '/repo') =>
    fs
      .readFileSync(path.join(FIX, `${name}.txt`), 'utf8')
      .split('<ROOT>')
      .join(root),
  only = (command, name, root) => {
    const r = parseCheckOutput(command, fixture(name, root));
    expect(r).toHaveLength(1);
    return r[0];
  },
  checks = (r) => r.units.flatMap((u) => u.open_checks.map((c) => `${u.file}:${c.line ?? ''} ${c.rule} ${c.message}`));

describe('check output parsers (real output)', () => {
  it('tsc: plain and --pretty give the same errors', () => {
    for (const name of ['tsc', 'tsc-pretty']) {
      const r = only('npx tsc --noEmit', name);
      expect(r.verifier).toBe('tsc');
      expect(r.totals.unproved).toBe(3);
      expect(checks(r)).toEqual([
        "src/math.ts:4 TS2322 Type 'string' is not assignable to type 'number'.",
        "src/math.ts:6 TS2322 Type 'number' is not assignable to type 'string'.",
        "src/other.ts:1 TS2307 Cannot find module './nowhere' or its corresponding type declarations.",
      ]);
    }
  });

  it('tsc: empty output of an explicit tsc run is clean; --version and config errors are not runs', () => {
    expect(only('tsc -p .', 'tsc-clean')).toMatchObject({ verifier: 'tsc', units: [], totals: { unproved: 0 } });
    expect(parseCheckOutput('tsc --version', 'Version 6.0.3')).toEqual([]);
    expect(parseCheckOutput('tsc src/a.ts', 'error TS5112: tsconfig.json is present but will not be loaded')).toEqual(
      [],
    );
    expect(parseCheckOutput('npm test', '')).toEqual([]); // empty output proves nothing without a summary
  });

  it('ESLint: errors per file, warnings ignored, empty output clean', () => {
    const r = only('npx eslint src', 'eslint', 'C:\\repo');
    expect(checks(r)).toEqual(["C:\\repo\\src\\lint.js:2 no-undef 'undefinedThing' is not defined"]);
    expect(only('npx eslint src/clean.js', 'eslint-clean').totals.unproved).toBe(0);
  });

  it('Vitest: default and verbose reporters, failing test named by file', () => {
    for (const name of ['vitest', 'vitest-verbose']) {
      const r = only('npx vitest run', name);
      expect(r.totals).toMatchObject({ proved: 2, unproved: 1 });
      expect(checks(r)).toEqual(['test/vmath.test.mjs: test math > fails on purpose']);
    }
    expect(only('npm test', 'vitest-clean')).toMatchObject({ units: [], totals: { proved: 1, unproved: 0 } });
  });

  it('Vitest: an error outside the tests fails the run, though every test passed', () => {
    const r = only('npm test', 'vitest-error');
    expect(r.totals).toMatchObject({ proved: 3, unproved: 1 });
    expect(checks(r)).toEqual(['test/late.test.mjs: unhandled error ']);
    const [none] = parseCheckOutput(
      'npm test',
      fixture('vitest-clean').replace('Tests  1', 'Type Errors  no errors\n Tests  1'),
    );
    expect(none.totals.unproved).toBe(0);
  });

  it('Jest: failing file and test from the ● lines', () => {
    const r = only('npx jest', 'jest');
    expect(r.totals).toMatchObject({ proved: 2, unproved: 1 });
    expect(checks(r)).toEqual(['test/jmath.test.js: test math › fails on purpose']);
    expect(only('yarn test', 'jest-clean').totals).toMatchObject({ proved: 1, unproved: 0 });
  });

  it.each([
    ['jest', 'jest-clean', 'Jest: Coverage for lines (50%) does not meet "global" threshold (90%)'],
    ['jest', 'jest-clean', 'Jest: Uncovered count for lines (12) exceeds global threshold (10)'],
    ['jest', 'jest-clean', 'Jest: Coverage data for ./src/cart.js was not found.'],
    ['jest', 'jest-clean', 'Jest: "global" coverage threshold for lines (90%) not met: 50%'], // Jest 27 to 29
    ['vitest', 'vitest-clean', 'ERROR: Coverage for lines (50%) does not meet global threshold (90%)'],
    ['vitest', 'vitest-clean', 'ERROR: Uncovered lines (12) exceed "src/**" threshold (10) for src/cart.js'],
    ['pytest', 'pytest-clean', 'FAIL Required test coverage of 90% not reached. Total coverage: 50.00%'],
  ])('%s: too little coverage is reported apart from the tests, which all passed (%#)', (verifier, clean, line) => {
    const totals = (output) => parseCheckOutput(`npx ${verifier}`, output)[0].totals;
    expect(totals(`${line}\n${fixture(clean)}`)).toMatchObject({ proved: 1, unproved: 0, low_coverage: 1 });
    expect(totals(fixture(clean)).low_coverage).toBeNull();
  });

  it('pytest: default and -v, paths under rootdir', () => {
    for (const [cmd, name] of [
      ['python -m pytest pytests', 'pytest'],
      ['pytest -v', 'pytest-v'],
    ]) {
      const r = only(cmd, name, '/repo');
      expect(r.totals).toMatchObject({ proved: 2, unproved: 1 });
      expect(checks(r)).toEqual(['/repo/pytests/test_calc.py: test test_broken - AssertionError: deliberate']);
    }
    expect(only('pytest', 'pytest-clean').totals).toMatchObject({ proved: 1, unproved: 0 });
  });

  it('pytest -q: no = around the summary, and paths relative to the folder', () => {
    const r = only('pytest -q', 'pytest-q');
    expect(r.totals).toMatchObject({ proved: 2, unproved: 1, tests: 3 });
    expect(checks(r)).toEqual(['pytests/test_calc.py: test test_broken - AssertionError: deliberate']);
  });

  it.each([
    ['1 passed in 0.01s', 1, 0, 1],
    ['2 failed in 1.20s', 0, 2, 2],
    ['1 error in 0.08s', 0, 1, null],
    ['2 failed, 1 passed, 3 errors in 1.2s', 1, 5, 3],
    ['1 passed, 1 warning in 0.00s', 1, 0, 1],
    // The error is that of a test which passed, then failed to clean up.
    ['1 passed, 1 skipped, 1 xfailed, 1 xpassed, 1 error in 0.02s', 1, 1, 4],
    ['3 passed, 7 deselected, 2 rerun in 65.43s (0:01:05)', 3, 0, 3],
    ['3 passed, 4 subtests passed in 90061.20s (1 day, 1:01:01)', 3, 0, 3],
    ['1 skipped in 0.00s', 0, 0, 1],
  ])('pytest: "%s", with and without =', (line, proved, unproved, tests) => {
    for (const summary of [line, `===== ${line} =====`]) {
      const [r] = parseCheckOutput('pytest -q', `.    [100%]\n${summary}\n`);
      expect(r).toMatchObject({ verifier: 'pytest', totals: { proved, unproved, tests } });
    }
  });

  it.each([
    'no tests ran in 0.00s',
    '1 deselected in 0.00s',
    '2 tests collected in 0.00s',
    '1 warning in 0.01s',
    'processed 3 files in 1.25s',
    '12 files passed in 1.25s',
    'Build: 3 passed in 1.25s',
    '3 passed in 1.25s, 2 slow',
    '3 passed (1.25s)',
    'found 2 errors in 3 files',
  ])('"%s" is no result of a pytest run', (line) => {
    expect(parseCheckOutput('pytest -q', `${line}\n`)).toEqual([]);
    expect(parseCheckOutput('pytest', `===== ${line} =====\n`)).toEqual([]);
  });

  it('pytest: a suite has the same size with and without -q, and before and after a fix', () => {
    const size = (output) => parseCheckOutput('pytest', output)[0].totals.tests;
    // A file that skips itself is no item.
    expect(size('collected 1 item / 1 skipped\n===== 1 passed, 1 skipped in 0.02s =====')).toBe(2);
    expect(size('1 passed, 1 skipped in 0.02s')).toBe(2);
    // A failed subtest is in `failed`, next to its test.
    expect(
      size(
        'SUBFAILED(i=1) tests/test_subs.py::test_subs - assert 1 != 1\n' +
          'FAILED tests/test_subs.py::test_subs - contains 1 failed subtest\n' +
          '2 failed, 1 passed, 2 subtests passed in 0.02s',
      ),
    ).toBe(2);
    expect(size('2 passed, 3 subtests passed in 0.01s')).toBe(2);
  });

  it('records how much each run covered', () => {
    expect(only('npx vitest run', 'vitest').totals.files).toBe(2);
    expect(only('npm test', 'vitest-clean').totals.files).toBe(1);
    expect(only('npx jest', 'jest').totals.files).toBe(2);
    expect(only('pytest', 'pytest').totals.tests).toBe(3);
    expect(only('pytest -v', 'pytest-v').totals.tests).toBe(3);
    const r = parseCheckOutput(
      'pytest -k add',
      'collected 10 items / 7 deselected / 3 selected\n===== 3 passed, 7 deselected in 0.1s =====',
    );
    expect(r[0].totals.tests).toBe(3);
  });

  it('recognises check commands, including compound and package-script forms', () => {
    for (const c of [
      'npx tsc --noEmit',
      'cd app && npm run test',
      'pnpm lint',
      'python3 -m pytest -q',
      'node_modules/.bin/vitest run',
    ]) {
      expect(isCheckCommand(c)).toBe(true);
    }
    for (const c of ['git status', 'ls tests', 'cat tsconfig.json', 'echo jest']) {
      expect(isCheckCommand(c)).toBe(c === 'echo jest'); // "echo jest" is a false positive, but its output has no summary
    }
    expect(parseCheckOutput('echo jest', 'jest')).toEqual([]);
  });

  it('a name in quotes, a comment or a here-document runs nothing', () => {
    for (const c of [
      'git commit -m "fix tsc errors"',
      "node -e 'run(`npx tsc --noEmit`)'",
      "cat > notes.md <<'E'\nnpx tsc --noEmit\nE\ncat notes.md",
      'ls # then npx vitest run',
    ]) {
      expect([c, isCheckCommand(c)]).toEqual([c, false]);
    }
    expect(isCheckCommand('bash -c "npx tsc --noEmit"')).toBe(true);
    expect(isCheckCommand("python3 - <<'E'\nprint(1)\nE\nnpx tsc --noEmit")).toBe(true);
  });

  // tsc and ESLint print nothing when all is well: only the exit status tells it apart from "did not run".
  describe('a clean run between other commands', () => {
    const tsc = (command, output, ok = true) => {
      const r = parseCheckOutput(command, output, { ok }).find((x) => x.verifier === 'tsc');
      return r ? (r.totals.unproved ? 'failing' : 'clean') : 'unknown';
    };

    it.each([
      ['the status is printed', 'npx tsc --noEmit; echo "tsc $?"; npx vitest run', 'tsc 0\n Tests  3 passed (3)'],
      ['a message that needs a success', 'npx tsc --noEmit >/dev/null 2>&1 && echo "types ok"; ls', 'types ok\na.ts'],
      ['chained to the end with &&', 'cd app && npx tsc --noEmit && npx vitest run', 'anything'],
      ['the last command', 'git diff --stat; (cd app && timeout 60 npx tsc --noEmit)', ' 1 file changed'],
      ['an npm script', 'npm run typecheck', '\n> app@1.0.0 typecheck\n> tsc --noEmit\n'],
      ['an npm script with a printed status', 'npm run check; echo $?', '> app@1 check\n> tsc && eslint .\n0'],
      ['a yarn script', 'yarn typecheck', '$ tsc -p .\nDone in 1.2s.'],
      ['two runs both print it', 'npx tsc -p a; echo "exit $?"; npx tsc -p b; echo "exit $?"', 'exit 0\nexit 0'],
    ])('counts when %s', (_name, command, output) => {
      expect(tsc(command, output)).toBe('clean');
    });

    it.each([
      ['the printed status is an error', 'npx tsc --noEmit; echo "tsc $?"', 'tsc 127'],
      ['the message is missing', 'npx tsc --noEmit && echo ok; ls', 'a.ts'],
      ['the status is that of a filter', 'npx tsc --noEmit 2>&1 | tail -1; echo "exit $?"', 'Unknown\nexit 0'],
      ['the number can be that of another command', 'npx tsc -p a > log; echo $?; ls | wc -l', '2\n0'],
      ['another command says the same', 'npx tsc -p a >log && echo ok; npx eslint . && echo ok', 'ok'],
      ['only one of two runs is known', 'npx tsc -p a; echo "a $?"; npx tsc -p b > log; ls', 'a 0\nb.ts'],
      ['its status is lost', 'npx tsc --noEmit; npx vitest run', ' Tests  3 passed (3)'],
      ['a script hides its status', 'npm run check', '> app@1 check\n> tsc --noEmit || true\n'],
      ['it printed into a file', 'npx tsc --noEmit > out.txt; true', ''],
      ['it still runs', 'npx tsc --noEmit &', ''],
      ['it checked nothing', 'npx tsc --version && echo ok', 'Version 6.0.3\nok'],
      ['another program has it as an argument', 'grep -rn tsc src && echo ok', 'src/a.ts:1: tsc\nok'],
    ])('proves nothing when %s', (_name, command, output) => {
      expect(tsc(command, output)).toBe('unknown');
    });

    it('needs the exit status of the whole command for a chain, and errors always win', () => {
      expect(tsc('npx tsc --noEmit && npx vitest run', 'x', false)).toBe('unknown');
      expect(tsc('npx tsc --noEmit | head -3; echo "exit $?"', 'a.ts(1,2): error TS1: x\nexit 0')).toBe('failing');
      const [eslint] = parseCheckOutput('npx eslint src && echo ok', 'ok', { ok: true });
      expect(eslint).toMatchObject({ verifier: 'eslint', units: [], totals: { unproved: 0 } });
    });
  });
});

describe('capture, staleness, rendering and the gate', () => {
  let dir;
  const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
        cwd: dir,
        stdio: 'pipe',
      }),
    write = (file, text) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    },
    capture = (command, name) => captureCheckOutput(dbModule, { cwd: dir, command, output: fixture(name, dir) }),
    state = () => proofState(dbModule, { cwd: dir }),
    run = (verifier) => state().runs.find((r) => r.verifier === verifier);

  beforeAll(() => dbModule.ensureDb());

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-checks-'));
    git('init', '-q', '-b', 'main');
    for (const f of [
      'src/math.ts',
      'src/other.ts',
      'src/ok.ts',
      'src/lint.js',
      'test/vmath.test.mjs',
      'test/jmath.test.js',
      'pytests/test_calc.py',
    ]) {
      write(f, `// ${f}\n`);
    }
    git('add', '.');
    git('commit', '-q', '-m', 'base');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('stores each checker with repo-relative files (absolute ESLint and pytest paths included)', () => {
    expect(capture('npx tsc --noEmit', 'tsc').captured[0]).toMatchObject({ verifier: 'tsc', totals: { unproved: 3 } });
    capture('npx eslint src', 'eslint');
    capture('python -m pytest', 'pytest');
    capture('npx vitest run', 'vitest');
    capture('npx jest', 'jest');
    const s = state();
    expect(s.runs.map((r) => r.verifier)).toEqual(['eslint', 'jest', 'pytest', 'tsc', 'vitest']);
    expect(run('eslint').units.map((u) => u.file)).toEqual(['src/lint.js']);
    expect(run('pytest').units.map((u) => u.file)).toEqual(['pytests/test_calc.py']);
    expect(run('tsc').units.map((u) => [u.file, u.status])).toEqual([
      ['src/math.ts', 'unproved'],
      ['src/other.ts', 'unproved'],
    ]);
  });

  it('maps printed paths into the repo on any OS (Windows backslashes included)', () => {
    const { toRepoPath } = require('../src/verification/capture');
    expect(toRepoPath(dir, dir, `${dir}\\src\\lint.js`.replace(/\//g, '\\'))).toBe('src/lint.js');
    expect(toRepoPath(dir, path.join(dir, 'src'), 'lint.js')).toBe('src/lint.js');
    expect(toRepoPath(dir, dir, '../outside.js')).toBeNull();
  });

  it('maps paths printed under a symlinked repo path to the real root git reports (macOS /var → /private/var)', () => {
    const { toRepoPath } = require('../src/verification/capture'),
      root = fs.realpathSync(dir), // What `git rev-parse --show-toplevel` prints
      link = `${dir}-link`;
    fs.symlinkSync(dir, link, 'junction'); // A junction needs no admin rights on Windows; ignored elsewhere
    try {
      expect(toRepoPath(root, link, path.join(link, 'src/lint.js'))).toBe('src/lint.js');
      expect(toRepoPath(root, path.join(link, 'src'), 'lint.js')).toBe('src/lint.js');
      expect(toRepoPath(root, link, path.join(link, 'src/gone/deleted.js'))).toBe('src/gone/deleted.js');
      expect(toRepoPath(link, link, path.join(root, 'src/lint.js'))).toBe('src/lint.js');
      expect(toRepoPath(root, link, path.join(link, '../outside.js'))).toBeNull();
      captureCheckOutput(dbModule, { cwd: link, command: 'npx eslint src', output: fixture('eslint', link) });
      expect(run('eslint').units.map((u) => u.file)).toEqual(['src/lint.js']);
      write('src/lint.js', '// edited by the agent\n');
      expect(evaluateGate(state(), gateBaseline(state()), [path.join(link, 'src/lint.js')]).reason).toMatch(
        /Re-run eslint: you edited src\/lint\.js/,
      );
    } finally {
      fs.unlinkSync(link);
    }
  });

  it('ignores non-check commands and output without a result', () => {
    expect(captureCheckOutput(dbModule, { cwd: dir, command: 'ls', output: 'x' }).captured).toEqual([]);
    expect(
      captureCheckOutput(dbModule, { cwd: dir, command: 'npm test', output: 'npm ERR! missing script' }).captured,
    ).toEqual([]);
    expect(state().runs).toEqual([]);
  });

  it('the newest result counts, also when the same one was stored before', () => {
    const tsc = (output) => captureCheckOutput(dbModule, { cwd: dir, command: 'npx tsc --noEmit', output }).captured[0],
      first = tsc(''),
      baseline = gateBaseline(state()),
      edited = [path.join(dir, 'src', 'other.ts')];
    expect(tsc('').run_id).toBe(first.run_id); // nothing new
    tsc("src/ok.ts(1,1): error TS2304: Cannot find name 'x'.");
    expect(evaluateGate(state(), baseline, edited).block).toBe(true);
    // No file changed in between: a flaky check, or work in another folder.
    expect(tsc('').run_id).not.toBe(first.run_id);
    expect(run('tsc').totals.unproved).toBe(0);
    expect(evaluateGate(state(), baseline, edited).block).toBe(false);
  });

  it('ignores failures in files that do not exist, and finds those a monorepo runner prints', () => {
    const tsc = (command, output) => captureCheckOutput(dbModule, { cwd: dir, command, output }).captured,
      error = (file) => `${file}(1,1): error TS2322: no`;
    // A sample line in some source code, or the output of another project.
    expect(tsc('npx tsc --noEmit | cat', error('42:// `src/a.ts'))).toEqual([]);
    expect(tsc('npx tsc --noEmit', error('../elsewhere/b.ts'))).toEqual([]);
    expect(state().runs).toEqual([]);

    write('packages/web/src/page.ts', '//\n');
    tsc('npm run typecheck --workspaces', [error('web:typecheck: src/page.ts'), error('src/nowhere.ts')].join('\n'));
    expect(run('tsc').totals.unproved).toBe(1);
    expect(run('tsc').units.map((u) => u.file)).toEqual(['packages/web/src/page.ts']);
    tsc('cd packages/web && npx tsc --noEmit', error('src/page.ts'));
    expect(run('tsc').units.map((u) => u.file)).toEqual(['packages/web/src/page.ts']);

    // A folder change in brackets ends with them.
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-elsewhere-'));
    write('src/math.ts', '//\n');
    tsc(`(cd ${elsewhere} && ls); npx tsc --noEmit`, error('src/math.ts'));
    expect(run('tsc').units.map((u) => u.file)).toEqual(['src/math.ts']);
    // Another project's file exists too, but not in this repo.
    fs.writeFileSync(path.join(elsewhere, 'far.ts'), '//\n');
    expect(tsc('npx tsc --noEmit', error(path.join(elsewhere, 'far.ts')))).toEqual([]);
    fs.rmSync(elsewhere, { recursive: true });

    // Exists, but git ignores it: a failure all the same.
    write('.gitignore', 'dist/\n');
    write('dist/types.ts', '//\n');
    tsc('npx tsc --noEmit', error('dist/types.ts'));
    expect(run('tsc')).toMatchObject({ totals: { unproved: 1 }, units: [] });
  });

  it('a file edited before the run is not "changed since"; editing it again is', () => {
    write('src/math.ts', '// edited before the run\n');
    capture('npx tsc', 'tsc');
    expect(run('tsc').changed_since).toEqual([]);
    expect(run('tsc').units.every((u) => u.status === 'unproved')).toBe(true);

    write('src/math.ts', '// edited again\n');
    expect(run('tsc').changed_since).toEqual(['src/math.ts']);
    expect(run('tsc').units.find((u) => u.file === 'src/math.ts').status).toBe('stale');

    git('checkout', '--', 'src/math.ts'); // reverted to HEAD: still differs from what tsc saw
    expect(run('tsc').changed_since).toEqual(['src/math.ts']);
  });

  it('renders failing, clean and changed-since runs before memories', () => {
    capture('npx tsc', 'tsc');
    capture('npm test', 'vitest-clean');
    write('src/ok.ts', '// changed\n');
    const lines = renderCheckState(state());
    expect(lines[0]).toMatch(/^### Checks/);
    expect(lines.find((l) => l.includes('**tsc**'))).toMatch(/✗ 3 failing: src\/math\.ts:4 TS2322/);
    expect(lines.find((l) => l.includes('**vitest**'))).toMatch(/✓ clean \(1 file changed since — re-run to confirm\)/);
    expect(renderCheckState({ runs: [] })).toEqual([]);
  });

  it('keeps only the newest 20 runs per checker', () => {
    for (let i = 0; i < 22; i++) {
      captureCheckOutput(dbModule, { cwd: dir, command: 'npx tsc', output: `src/ok.ts(1,1): error TS1000: n${i}` });
    }
    const repo = state().repo_root;
    expect(
      dbModule.sqlJson("SELECT COUNT(*) n FROM verifier_runs WHERE repo_root = ? AND verifier = 'tsc'", [repo])[0].n,
    ).toBe(20);
    expect(run('tsc').units[0].open_checks[0].message).toBe('n21');
  });

  describe('gate', () => {
    it('does not block a session that edited nothing, or with no runs', () => {
      capture('npx tsc', 'tsc');
      expect(evaluateGate(state(), null, []).block).toBe(false);
      expect(evaluateGate({ repo_root: dir, runs: [] }, null, ['src/math.ts']).block).toBe(false);
    });

    it('blocks edits made after the last run of a checker that covers them', () => {
      capture('npx tsc', 'tsc');
      const baseline = gateBaseline(state());
      write('src/ok.ts', '// edited by the agent\n');
      const v = evaluateGate(state(), baseline, [path.join(dir, 'src', 'ok.ts')]);
      expect(v.block).toBe(true);
      expect(v.reason).toMatch(/Re-run tsc: you edited src\/ok\.ts/);
      expect(v.fresh).toEqual([]); // the 3 errors were there when the session started

      capture('npx tsc', 'tsc'); // re-run: same pre-existing errors, nothing unchecked
      expect(evaluateGate(state(), baseline, [path.join(dir, 'src', 'ok.ts')]).block).toBe(false);
    });

    it('blocks new failures only for checkers that had a baseline run', () => {
      capture('npx vitest run', 'vitest-clean');
      const baseline = gateBaseline(state());
      write('src/ok.ts', '// edited\n');
      capture('npx vitest run', 'vitest');
      capture('npx tsc', 'tsc'); // first tsc run this session: its errors may predate the agent
      const v = evaluateGate(state(), baseline, ['src/ok.ts']);
      expect(v.block).toBe(true);
      expect(v.fresh).toEqual(['vitest|test/vmath.test.mjs|test|math > fails on purpose']);
      expect(v.reason).toMatch(
        /New failures since the session started:\n {2}- vitest test\/vmath\.test\.mjs test math > fails on purpose/,
      );
    });

    it('a partial run keeps the last full run in view and cannot clear its failures', () => {
      const vitest = (files, failing) =>
          [
            ...(failing ? [' FAIL  test/vmath.test.mjs > math > fails on purpose'] : []),
            ` Test Files  ${failing ? '1 failed | ' : ''}${files - (failing ? 1 : 0)} passed (${files})`,
            `      Tests  ${failing ? '1 failed | ' : ''}5 passed (6)`,
          ].join('\n'),
        cap = (files, failing) =>
          captureCheckOutput(dbModule, { cwd: dir, command: 'npx vitest run', output: vitest(files, failing) });

      cap(3, false);
      const baseline = gateBaseline(state());
      write('src/ok.ts', '// edited\n');
      cap(3, true); // the full suite now fails
      cap(1, false); // then only one passing file is run

      const r = run('vitest');
      expect(r.partial).toMatchObject({ checked: 1, of: 3, unit: 'test files' });
      const lines = renderCheckState(state());
      expect(lines.find((l) => l.includes('**vitest**'))).toMatch(/✓ clean \(partial run: 1 of 3 test files/);
      expect(lines.find((l) => l.includes('last full run'))).toMatch(
        /✗ 1 failing: test\/vmath\.test\.mjs test math > fails on purpose/,
      );

      const v = evaluateGate(state(), baseline, ['src/ok.ts']);
      expect(v.block).toBe(true);
      expect(v.fresh).toEqual(['vitest|test/vmath.test.mjs|test|math > fails on purpose']);
      expect(v.reason).toMatch(/partial run cannot clear them; run the full suite/);

      cap(3, false); // the full suite passes again
      expect(run('vitest').partial).toBeNull();
      expect(evaluateGate(state(), baseline, ['src/ok.ts']).block).toBe(false);
    });

    it('too little coverage fails a run of all tests, and says nothing in a run of some', () => {
      const vitest = (files, low) =>
          captureCheckOutput(dbModule, {
            cwd: dir,
            command: 'npx vitest run --coverage',
            output:
              ` Test Files  ${files} passed (${files})\n      Tests  9 passed (9)\n` +
              (low ? 'ERROR: Coverage for lines (50%) does not meet global threshold (90%)\n' : ''),
          }),
        verdict = (baseline) => evaluateGate(state(), baseline, ['src/ok.ts']),
        shown = () => renderCheckState(state()).join('\n');
      vitest(3, false);
      const baseline = gateBaseline(state());
      write('src/ok.ts', '// edited\n');
      vitest(1, true);
      expect(verdict(baseline).block).toBe(false);
      expect(shown()).toMatch(/✓ clean \(partial run: 1 of 3 test files/);

      vitest(3, true);
      expect(verdict(baseline).reason).toMatch(/\n {2}- vitest coverage below the threshold\n/);
      expect(shown()).toMatch(/✗ 1 failing, 9 passing: coverage below the threshold/);
      expect(verdict(gateBaseline(state())).block).toBe(false); // it was low before

      vitest(1, false); // can't clear it
      expect(verdict(baseline).reason).toMatch(
        /vitest coverage below the threshold\n {2}\(Some come from the last full run/,
      );
      vitest(3, false);
      expect(verdict(baseline).block).toBe(false);
    });

    describe('after a failing test file was deleted', () => {
      const vitest = (files, ...failing) =>
          captureCheckOutput(dbModule, {
            cwd: dir,
            command: 'npx vitest run',
            output: [
              ...failing.map((file) => ` FAIL  ${file} > breaks`),
              ` Test Files  ${files} passed (${files})`,
              `      Tests  ${failing.length} failed | 5 passed (9)`,
            ].join('\n'),
          }),
        pytest = (output) => captureCheckOutput(dbModule, { cwd: dir, command: 'pytest -q', output }),
        verdict = (baseline, edited = 'src/ok.ts') => evaluateGate(state(), baseline, [edited]),
        remove = (file) => fs.rmSync(path.join(dir, file));

      it('a run of the files that are left is a full one, and clears the other failures too', () => {
        vitest(4);
        const baseline = gateBaseline(state());
        write('src/ok.ts', '// edited\n');
        vitest(4, 'test/vmath.test.mjs', 'test/jmath.test.js');
        remove('test/vmath.test.mjs');

        vitest(1); // only one file: says nothing about jmath
        expect(run('vitest').partial).toMatchObject({ checked: 1, of: 3, full_run: { totals: { unproved: 1 } } });
        expect(verdict(baseline).fresh).toEqual(['vitest|test/jmath.test.js|test|breaks']);

        vitest(3);
        expect(run('vitest').partial).toBeNull();
        expect(verdict(baseline).block).toBe(false);

        vitest(1); // the last full run is now the one without the deleted file
        expect(verdict(baseline).block).toBe(false);
        git('checkout', '--', 'test/vmath.test.mjs');
        expect(run('vitest').partial).toMatchObject({ checked: 1, of: 4 });
      });

      it('pytest, which only prints a number of tests, forgets the failures of that file', () => {
        write('pytests/test_other.py', '# other\n');
        pytest('4 passed in 0.10s');
        const baseline = gateBaseline(state()),
          fail = (file) => `FAILED ${file}::test_x - boom\n`;
        write('app.py', '# edited\n');
        pytest(`${fail('pytests/test_calc.py')}1 failed, 3 passed in 0.10s`);
        remove('pytests/test_calc.py');
        pytest('2 passed in 0.10s');
        expect(verdict(baseline, 'app.py').block).toBe(false);
        expect(renderCheckState(state()).find((l) => l.includes('last full run'))).toMatch(/✓ clean/);
      });
    });

    it('does not ask for a checker that package.json no longer names', () => {
      const manifest = (...names) =>
          JSON.stringify({ devDependencies: Object.fromEntries(names.map((n) => [n, '1'])) }),
        asked = () => evaluateGate(state(), gateBaseline(state()), ['src/ok.ts']).unchecked?.map((u) => u.verifier);
      write('package.json', manifest('jest', 'vitest', '@testing-library/jest-dom'));
      git('add', '.');
      git('commit', '-q', '-m', 'both runners');
      capture('npx jest', 'jest-clean');
      capture('npx vitest run', 'vitest-clean');
      capture('npx tsc', 'tsc-clean'); // package.json never named it
      write('src/ok.ts', '// edited\n');
      expect(asked()).toEqual(['jest', 'tsc', 'vitest']);

      write('package.json', manifest('vitest', '@testing-library/jest-dom'));
      expect(asked()).toEqual(['tsc', 'vitest']);
      git('commit', '-qam', 'only Vitest');
      expect(asked()).toEqual(['tsc', 'vitest']);
    });

    it('a git worktree has results of its own, and the gate asks about the one that was edited', async () => {
      const tree = path.join(dir, '.worktrees', 'fix'),
        getState = async (root) => proofState(dbModule, { cwd: root }),
        verdict = (baseline, ...files) => evaluateEdits(getState, baseline, files),
        error = "src/ok.ts(1,1): error TS2304: Cannot find name 'x'.",
        tsc = (cwd, output) => captureCheckOutput(dbModule, { cwd, command: 'npx tsc --noEmit', output });
      git('worktree', 'add', '-q', tree);
      tsc(dir, '');
      const baseline = gateBaseline(state()); // the session starts in the main work tree

      tsc(tree, error);
      expect(run('tsc').totals.unproved).toBe(0);
      expect((await verdict(baseline, path.join(dir, 'src', 'other.ts'))).block).toBe(false);
      expect((await verdict(baseline, path.join(tree, 'src', 'other.ts'))).fresh).toEqual([
        "tsc|src/ok.ts|TS2304|Cannot find name 'x'.",
      ]);
      expect((await verdict(baseline, path.join(os.tmpdir(), 'notes.ts'))).block).toBe(false); // in no repo

      // The baseline says nothing about another repository: its failures may be old.
      const other = { ...baseline, repository: '/another/.git' };
      expect((await verdict(other, path.join(tree, 'src', 'other.ts'))).block).toBe(false);
      fs.writeFileSync(path.join(tree, 'src', 'other.ts'), '// edited\n');
      expect((await verdict(other, path.join(tree, 'src', 'other.ts'))).reason).toMatch(
        /Re-run tsc: you edited src\/other/,
      );
    });

    it('failure keys ignore line numbers', () => {
      const s = (line) => ({
        runs: [
          {
            verifier: 'tsc',
            totals: {},
            units: [
              { file: 'a.ts', open_checks: [{ file: 'a.ts', line, rule: 'TS1', message: 'm', status: 'unproved' }] },
            ],
          },
        ],
      });
      expect(failureKeys(s(3))).toEqual(failureKeys(s(9)));
    });
  });

  describe('Claude Code hooks', () => {
    const store = () => {
      const s = { editedFiles: [], checkBaseline: null, gateBlocks: 0 };
      return {
        s,
        loadState: () => s,
        mutateState: async (_id, fn) => fn(s),
        saveState: () => {},
      };
    };

    it('the Stop gate blocks with a reason, then lets the agent go after the cap', async () => {
      capture('npx tsc', 'tsc');
      write('src/ok.ts', '// edited\n');
      const st = store(),
        dispatch = async (cmd, args) => (cmd === 'proof-state' ? proofState(dbModule, { cwd: args.path }) : null);
      st.s.editedFiles = [path.join(dir, 'src', 'ok.ts')];
      st.s.checkBaseline = gateBaseline(state());
      const payload = { session_id: 's1', cwd: dir };
      const first = await handleVerifyGate({ payload, dispatch, stateStore: st });
      expect(first).toMatchObject({ decision: 'block' });
      expect(first.reason).toMatch(/Re-run tsc/);
      await handleVerifyGate({ payload, dispatch, stateStore: st });
      expect((await handleVerifyGate({ payload, dispatch, stateStore: st })).reason).toMatch(
        /Last check-gate reminder/,
      );
      expect(await handleVerifyGate({ payload, dispatch, stateStore: st })).toBeNull();
      expect(st.s.gateBlocks).toBe(3);
    });

    describe('long output, which Claude Code cuts at its end and saves to a file', () => {
      let file, outputs;
      const clean = ' Test Files  1 passed (1)\n      Tests  10000 passed (10000)\n',
        npmTest = async (st, summary, response) => {
          const text = `> app@1.0.0 test\n> vitest run\n\n${' ✓ test/vmath.test.mjs > math > adds 1ms\n'.repeat(10000)}\n${summary}`;
          fs.writeFileSync(file, text);
          await handlePostToolUse({
            payload: {
              session_id: 's1',
              tool_name: 'Bash',
              tool_input: { command: 'npm test' },
              tool_response: { stdout: text.slice(0, 30000), stderr: '', persistedOutputPath: file, ...response },
              cwd: dir,
            },
            dispatch: async (cmd, args) => {
              outputs.push(args.output);
              return captureCheckOutput(dbModule, { cwd: args.path, ...args, ok: args.ok === 'true' });
            },
            stateStore: st,
          });
        },
        gate = (st) =>
          handleVerifyGate({
            payload: { session_id: 's1', cwd: dir },
            dispatch: async (_cmd, args) => proofState(dbModule, { cwd: args.path }),
            stateStore: st,
          });

      beforeEach(() => {
        file = `${dir}-output.txt`;
        outputs = [];
      });
      afterEach(() => fs.rmSync(file, { force: true }));

      it('satisfies the gate when it is clean, and not when Vitest caught an error', async () => {
        const st = store();
        capture('npx vitest run', 'vitest-clean');
        st.s.checkBaseline = gateBaseline(state());
        st.s.editedFiles = [path.join(dir, 'src', 'ok.ts')];
        write('src/ok.ts', '// edited\n');
        expect((await gate(st)).reason).toMatch(/Re-run vitest/);

        await npmTest(st, clean);
        expect(outputs[0].length).toBeGreaterThan(400 * 1024);
        expect(run('vitest').totals).toMatchObject({ proved: 10000, unproved: 0 });
        expect(await gate(st)).toBeNull();

        await npmTest(st, `${clean}     Errors  1 error\n`);
        expect((await gate(st)).reason).toMatch(/New failures since the session started:\n {2}- vitest/);
      });

      it('reads only the end of the file, and falls back to the visible part without one', async () => {
        vi.stubEnv('LAPIS_VERIFY_MAX_OUTPUT_CHARS', '1000');
        resetConfigCache();
        try {
          await npmTest(store(), clean);
          await npmTest(store(), clean, { stdout: clean, persistedOutputPath: `${file}.gone` });
          await npmTest(store(), clean, { stdout: clean, persistedOutputPath: dir });
        } finally {
          vi.unstubAllEnvs();
          resetConfigCache();
        }
        expect(outputs[0].length).toBeLessThanOrEqual(1000);
        expect(outputs[0].endsWith(clean)).toBe(true);
        expect(outputs.slice(1)).toEqual([clean, clean]);
      });
    });

    it('a check that still runs in the background has no result yet, though it printed nothing', async () => {
      const calls = [];
      await handlePostToolUse({
        payload: {
          tool_name: 'Bash',
          tool_input: { command: 'npx tsc --noEmit' },
          tool_response: { stdout: '', stderr: '', backgroundTaskId: 'b1' },
          cwd: dir,
        },
        dispatch: async (...call) => calls.push(call),
        stateStore: store(),
      });
      expect(calls).toEqual([]);
    });

    it('PostToolUseFailure captures a failing check run', async () => {
      const calls = [];
      await handlePostToolUseFailure({
        payload: {
          tool_name: 'Bash',
          tool_input: { command: 'npx tsc --noEmit' },
          error: `Exit code 2\n${fixture('tsc')}`,
          cwd: dir,
        },
        dispatch: async (cmd, args) => calls.push([cmd, args]),
      });
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toBe('capture-checks');
      expect(calls[0][1]).toMatchObject({ command: 'npx tsc --noEmit', path: path.resolve(dir) });
      expect(calls[0][1].output).toMatch(/TS2322/);
    });

    it('a result is filed under the folder of the shell, with the exit status', async () => {
      const calls = [],
        dispatch = async (cmd, args) => (cmd === 'capture-checks' ? calls.push(args) : null),
        hook = { tool_name: 'Bash', tool_input: { command: 'npx tsc --noEmit; echo "tsc $?"' }, cwd: dir };
      vi.stubEnv('CLAUDE_PROJECT_DIR', path.join(os.tmpdir(), 'the-project'));
      try {
        await handlePostToolUse({
          payload: { ...hook, tool_response: { stdout: 'tsc 0' } },
          dispatch,
          stateStore: store(),
        });
        await handlePostToolUseFailure({ payload: { ...hook, error: 'Exit code 1\ntsc 2' }, dispatch });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(calls.map(({ path: where, ok }) => [where, ok])).toEqual([
        [path.resolve(dir), 'true'],
        [path.resolve(dir), 'false'],
      ]);
    });

    it('a silent exit-0 tsc / eslint run is captured as clean; a silent failure is not (#434)', async () => {
      const calls = [],
        dispatch = async (cmd, args) => calls.push([cmd, args]),
        commands = {};
      await captureChecks({ command: 'npx tsc --noEmit', output: '', dispatch, cwd: dir, ok: true });
      expect(calls).toEqual([['capture-checks', { command: 'npx tsc --noEmit', output: '', path: dir, ok: 'true' }]]);
      await handlePostToolUseFailure({
        payload: { tool_name: 'Bash', tool_input: { command: 'npx eslint src' }, cwd: dir },
        dispatch,
      });
      expect(calls).toHaveLength(1);
      // The empty --output value is dropped by mem(); the command must still see a clean run.
      require('../src/cli/commands/verification').register(commands, dbModule);
      expect(commands['capture-checks']({ path: dir, command: 'npx eslint src' }).captured).toHaveLength(1);
      expect(run('eslint')).toMatchObject({ totals: { unproved: 0 }, changed_since: [] });
    });
  });

  it('config switches: verification off implies gate off', () => {
    expect(gateEnabled({ verification: { enabled: true, gate: true } })).toBe(true);
    expect(gateEnabled({ verification: { enabled: true, gate: false } })).toBe(false);
    expect(gateEnabled({ verification: { enabled: false, gate: true } })).toBe(false);
    expect(verificationEnabled({})).toBe(true);
  });
});
