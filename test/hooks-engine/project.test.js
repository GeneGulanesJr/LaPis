const { execFileSync } = require('node:child_process'),
  fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  {
    resolveCwd,
    projectFromCwd,
    findMatchingRepo,
    findMatchingProject,
    resolveIndexedRepo,
    resolveProjectKey,
  } = require('../../src/hooks-engine/project');

describe('hooks-engine project: resolveCwd', () => {
  afterEach(() => {
    delete process.env.CLAUDE_PROJECT_DIR;
  });

  test('prefers CLAUDE_PROJECT_DIR over an explicit hint when set', () => {
    process.env.CLAUDE_PROJECT_DIR = '/from/env';
    expect(resolveCwd('/hint')).toBe('/from/env');
  });

  test('uses explicit hint when CLAUDE_PROJECT_DIR is unset', () => {
    delete process.env.CLAUDE_PROJECT_DIR;
    expect(resolveCwd('/hint')).toBe('/hint');
  });

  test('falls back to CLAUDE_PROJECT_DIR', () => {
    process.env.CLAUDE_PROJECT_DIR = '/from/env';
    expect(resolveCwd()).toBe('/from/env');
  });

  test('falls back to process.cwd() when no env', () => {
    delete process.env.CLAUDE_PROJECT_DIR;
    expect(resolveCwd()).toBe(process.cwd());
  });
});

describe('hooks-engine project: projectFromCwd', () => {
  test('basename case-preserved (matches write path — reads must find what saves stored)', () => {
    expect(projectFromCwd('/foo/MyRepo')).toBe('MyRepo');
  });

  test('default to cwd', () => {
    expect(projectFromCwd()).toBe(require('node:path').basename(process.cwd()));
  });
});

describe('hooks-engine project: findMatchingRepo', () => {
  const repos = [
    { name: 'alpha', path: '/repos/alpha' },
    { name: 'beta', path: '/repos/beta/sub' },
  ];

  test('prefix match (case-insensitive)', () => {
    expect(findMatchingRepo('/repos/alpha/src', repos)?.name).toBe('alpha');
  });

  test('exact match', () => {
    expect(findMatchingRepo('/repos/beta/sub', repos)?.name).toBe('beta');
  });

  test('returns null when nothing matches', () => {
    expect(findMatchingRepo('/elsewhere', repos)).toBeNull();
  });

  test('does not false-match a sibling that merely shares a path prefix', () => {
    // Regression guard for #227: matching must require the platform separator
    // After the repo path. The fix switched from a hardcoded "/" to path.sep;
    // A sibling repo whose name is a textual extension of another's path
    // (/repos/alphabeta vs /repos/alpha) must NOT match. This boundary is the
    // Same one that was broken on Windows, where a hardcoded "/" could not
    // Separate a backslash-styled cwd from its repo.
    expect(findMatchingRepo('/repos/alphabeta', repos)).toBeNull();
  });

  test('matches when repo path uses forward slashes and cwd uses backslashes', () => {
    const mixed = [{ name: 'win', path: 'C:/repos/win' }];
    expect(findMatchingRepo('C:\\repos\\win\\src', mixed)?.name).toBe('win');
  });

  test('prefers the deepest path when several repos match (nested indexes)', () => {
    const nested = [
      { name: 'monorepo', path: '/repos/monorepo' },
      { name: 'monorepo-pkg', path: '/repos/monorepo/packages/pkg' },
    ];
    expect(findMatchingRepo('/repos/monorepo/packages/pkg/src', nested)?.name).toBe('monorepo-pkg');
  });
});

describe('hooks-engine project: findMatchingProject', () => {
  test('matches a directory basename in the up-tree', () => {
    expect(findMatchingProject('/home/me/lapis/src', ['lapis', 'other'])).toBe('lapis');
  });

  test('matches at a deeper level', () => {
    expect(findMatchingProject('/home/OtherApp/lib/deep', ['otherapp'])).toBe('otherapp');
  });

  test('returns null when no ancestor matches', () => {
    expect(findMatchingProject('/home/unknown', ['lapis'])).toBeNull();
  });
});

describe('hooks-engine project: resolveIndexedRepo', () => {
  const repos = [
    { name: 'my-monorepo', path: '/repos/my-monorepo' },
    { name: 'other', path: '/repos/other' },
  ];

  test('prefers path prefix over mismatched currentProject basename', () => {
    expect(resolveIndexedRepo('/repos/my-monorepo/packages/foo', repos, 'foo')?.name).toBe('my-monorepo');
  });

  test('falls back to currentProject name when cwd is outside indexed paths', () => {
    expect(resolveIndexedRepo('/elsewhere', repos, 'other')?.name).toBe('other');
  });
});

describe('hooks-engine project: resolveProjectKey', () => {
  const repos = [{ name: 'my-monorepo', path: '/repos/my-monorepo' }];

  afterEach(() => {
    delete process.env.LAPIS_PROJECT_KEY;
  });

  test('returns indexed repo name for monorepo subdirectories', () => {
    expect(resolveProjectKey('/repos/my-monorepo/packages/foo', repos)).toBe('my-monorepo');
  });

  describe('folders with the same name', () => {
    let tmp, first, other, copy, indexed;
    beforeAll(() => {
      tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-projects-')));
      [first, other, copy] = ['work', 'home', 'copy'].map((parent) => path.join(tmp, parent, 'api'));
      const git = (...args) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
      for (const dir of [first, other]) {
        git('init', '-q', dir);
        git('-C', dir, 'commit', '-q', '--allow-empty', '-m', dir);
      }
      git('clone', '-q', first, copy);
      fs.mkdirSync(path.join(other, 'src'));
      indexed = [{ name: 'api', path: first }];
    });
    afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

    test('another project keeps its memories apart, also before it has an index', () => {
      expect(resolveProjectKey(path.join(other, 'src'), indexed, ['api'])).toBe('home-api');
      expect(resolveProjectKey(other, [...indexed, { name: 'home-api', path: other }], ['api'])).toBe('home-api');
    });

    test('a copy of the same project shares them, also after the first one is gone', () => {
      expect(resolveProjectKey(copy, indexed)).toBe('api');
      expect(resolveProjectKey(copy, [{ name: 'api@copy', path: copy }])).toBe('api');
    });
  });

  test('falls back to basename when no repo matches', () => {
    expect(resolveProjectKey('/tmp/standalone', repos)).toBe('standalone');
  });

  test('uses knownProjects up-tree walk before basename', () => {
    expect(resolveProjectKey('/home/me/lapis/src', [], ['lapis'])).toBe('lapis');
  });

  // Aelvyril D7: per-conversation namespace override. When the gateway
  // spawns a pi child for a Clerk user, it injects LAPIS_PROJECT_KEY=user:<id>
  // so multi-user access to the same repo doesn't collide on basename(cwd).
  test('LAPIS_PROJECT_KEY preempts indexed-repo and basename resolution', () => {
    process.env.LAPIS_PROJECT_KEY = 'user:user_alice';
    // Even when cwd looks like a monorepo subdir, the env wins.
    expect(resolveProjectKey('/repos/my-monorepo/packages/foo', repos)).toBe('user:user_alice');
    // And when cwd has no matching repo, the env still wins (no basename fallback).
    expect(resolveProjectKey('/tmp/standalone', repos)).toBe('user:user_alice');
  });

  test('LAPIS_PROJECT_KEY is lowercased (matches upstream projectFromCwd semantics)', () => {
    process.env.LAPIS_PROJECT_KEY = 'USER:User_Alice';
    expect(resolveProjectKey('/tmp/standalone', repos)).toBe('user:user_alice');
  });

  test('empty LAPIS_PROJECT_KEY falls through to existing resolution', () => {
    process.env.LAPIS_PROJECT_KEY = '   ';
    expect(resolveProjectKey('/repos/my-monorepo/packages/foo', repos)).toBe('my-monorepo');
  });

  test('unset LAPIS_PROJECT_KEY falls through (backward compatible)', () => {
    delete process.env.LAPIS_PROJECT_KEY;
    expect(resolveProjectKey('/repos/my-monorepo/packages/foo', repos)).toBe('my-monorepo');
  });
});
