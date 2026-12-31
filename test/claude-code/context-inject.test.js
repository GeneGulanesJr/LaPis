const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  { collectContext, contextSections } = require('../../src/claude-code/context-inject');

describe('claude-code context-inject', () => {
  const EMPTY_CONTEXT = {
    observations: [],
    personal: [],
    stats: { total_memories: 0, total_personal: 0 },
  };

  test('collectContext honors CLAUDE_PROJECT_DIR for repo matching', async () => {
    const prev = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = '/resolved/project';
    try {
      const repos = [{ name: 'app', path: '/resolved/project', indexed_at: 'now' }],
        bag = await collectContext({
          dispatch: async () => EMPTY_CONTEXT,
          getKnownRepos: () => repos,
          project: 'app',
          cwd: '/ignored/subdir',
          query: null,
          sessionId: null,
        });
      expect(bag?.cwdRepo?.name).toBe('app');
    } finally {
      if (prev === undefined) {
        delete process.env.CLAUDE_PROJECT_DIR;
      } else {
        process.env.CLAUDE_PROJECT_DIR = prev;
      }
    }
  });

  test('the hint for a second repo with the same folder name suggests a free name', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-hint-')),
      first = path.join(tmp, 'work', 'api'),
      second = path.join(tmp, 'home', 'api'),
      hint = async (repos) => {
        const bag = await collectContext({
          dispatch: async () => EMPTY_CONTEXT,
          getKnownRepos: () => repos,
          project: 'api',
          cwd: path.join(second, 'src'),
        });
        return contextSections(bag).find((section) => section.key === 'not-indexed')?.lines[0];
      };
    fs.mkdirSync(path.join(second, '.git'), { recursive: true });
    fs.mkdirSync(path.join(second, 'src'));
    fs.mkdirSync(first, { recursive: true });
    try {
      expect(await hint([])).toContain(`index-repo --path ${second} --name api\``);
      expect(await hint([{ name: 'api', path: first }])).toContain(`index-repo --path ${second} --name home-api\``);
      expect(await hint([{ name: 'home-api', path: second }])).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
