const { execFileSync } = require('node:child_process'),
  fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  {
    freeRepoName,
    memoryProject,
    nameConflict,
    notIndexedHint,
    repoForFolder,
  } = require('../../src/platform/repo-names');

describe('repo names', () => {
  let tmp;
  const folder = (...parts) => {
      const dir = path.join(tmp, ...parts);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    git = (dir, ...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: dir,
        encoding: 'utf8',
      }).trim(),
    // A git repository with a first commit of its own.
    project = (...parts) => {
      const dir = folder(...parts);
      git(dir, 'init', '-q');
      git(dir, 'commit', '-q', '--allow-empty', '-m', parts.join('/'));
      return dir;
    },
    clone = (from, ...parts) => {
      const dir = folder(...parts);
      git(dir, 'clone', '-q', from, '.');
      return dir;
    },
    origin = (dir, url) => git(dir, 'config', 'remote.origin.url', url),
    row = (name, dir) => ({ name, path: dir, head_commit: git(dir, 'rev-parse', 'HEAD') });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-names-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  describe('of a second folder that is called the same', () => {
    test('another project gets a name of its own, and so do its memories', () => {
      const work = project('work', 'api'),
        home = project('home', 'api'),
        repos = [row('API', work)];
      expect(freeRepoName(home, [])).toBe('api');
      expect(freeRepoName(home, repos)).toBe('home-api');
      expect(freeRepoName(`${home}${path.sep}`, repos)).toBe('home-api');
      expect(memoryProject({ name: 'home-api', path: home })).toBe('home-api');
      repos.push({ name: 'home-api', path: folder('elsewhere') });
      expect(freeRepoName(home, repos)).toBe('home-api-2');
    });

    test('a copy of the same project is named after it, and shares its memories', () => {
      const work = project('work', 'api'),
        home = clone(work, 'home', 'api'),
        repos = [row('API', work)];
      expect(freeRepoName(home, repos)).toBe('API@home');
      expect(memoryProject({ name: 'API@home', path: home })).toBe('API');
      repos.push({ name: 'API@home', path: folder('elsewhere') });
      expect(freeRepoName(home, repos)).toBe('API@home-2');
      expect(memoryProject({ name: 'API@home-2', path: home })).toBe('API');
    });

    test('a copy finds its project, whichever was there first', () => {
      const work = project('work', 'api'),
        play = project('play', 'api'),
        copy = clone(play, 'spare', 'api');
      expect(freeRepoName(copy, [row('api', work), row('play-api', play)])).toBe('play-api@spare');
      expect(memoryProject({ name: 'play-api@spare', path: copy })).toBe('play-api');
    });

    test('the address of the origin decides, in every spelling; without one, the first commit', () => {
      const work = project('work', 'api'),
        home = project('home', 'api'),
        fromStarter = clone(work, 'client', 'api'),
        name = (dir) => freeRepoName(dir, [row('api', work)]);
      origin(work, 'git@github.com:Me/api.git');
      for (const url of ['https://user:token@github.com/me/API', 'ssh://git@github.com:22/me/api.git']) {
        origin(home, url);
        expect(name(home)).toBe('api@home');
      }
      origin(home, 'https://gitlab.com/me/api.git');
      expect(name(home)).toBe('home-api');
      // Two projects that began as copies of one starter repo.
      origin(fromStarter, 'https://github.com/client/api.git');
      expect(name(fromStarter)).toBe('client-api');
      // A local path says nothing about the project.
      origin(fromStarter, work);
      expect(name(fromStarter)).toBe('api@client');
    });

    test('without git the name decides, and a repository without a commit is a new project', () => {
      const repos = [row('api', project('work', 'api'))],
        fresh = folder('fresh', 'api');
      expect(freeRepoName(folder('plain', 'api'), repos)).toBe('api@plain');
      git(fresh, 'init', '-q');
      expect(freeRepoName(fresh, repos)).toBe('fresh-api');
    });
  });

  test('a folder that is indexed keeps its name, however its path is spelled', () => {
    const home = folder('home', 'api'),
      link = path.join(tmp, 'link'),
      repos = [
        { name: 'api', path: folder('work', 'api') },
        { name: 'backend', path: home },
      ];
    expect(freeRepoName(home, repos)).toBe('backend');
    expect(nameConflict('backend', home, repos)).toBeNull();
    try {
      fs.symlinkSync(home, link);
    } catch {
      return; // Windows without the right to create links
    }
    expect(freeRepoName(link, repos)).toBe('backend');
    expect(nameConflict('backend', link, repos)).toBeNull();
    expect(repoForFolder(link, repos)).toBe(repos[1]);
  });

  test('a repo that moved keeps its name, whatever that is', () => {
    const old = project('old', 'api'),
      repos = ['api', 'home-api', 'api@home', 'backend'].map((name) => row(name, old)),
      moved = path.join(folder('new'), 'api');
    fs.renameSync(old, moved);
    for (const repo of repos) {
      expect(freeRepoName(moved, [repo])).toBe(repo.name);
    }
    expect(nameConflict('api', moved, repos)).toBeNull();
    expect(repoForFolder(moved, repos)).toBeUndefined();
    // Indexed without git: only the name can tell.
    expect(freeRepoName(moved, [{ name: 'api', path: path.join(tmp, 'gone', 'api') }])).toBe('api');
  });

  test('another project does not inherit the name of a deleted one, but can be given it', () => {
    const old = project('old', 'api'),
      repos = [row('api', old)],
      next = project('new', 'api');
    fs.rmSync(old, { recursive: true });
    expect(freeRepoName(next, repos)).toBe('new-api');
    expect(nameConflict('api', next, repos)).toBeNull();
  });

  test('a name that someone chose is the project, also with an @', () => {
    const named = (name, known, dir = 'api') => memoryProject({ name, path: path.join(tmp, dir) }, known);
    expect(named('backend')).toBe('backend');
    expect(named('@acme/api')).toBe('@acme/api');
    expect(named('me@work', [], 'me@work')).toBe('me@work');
    expect(named('shop@v2', ['shop@v2'])).toBe('shop@v2'); // Memories are filed under it already.
  });

  test('a conflict names the owner and a name that works, and the hint for an agent uses that name', () => {
    const work = folder('work', 'api'),
      home = folder('home', 'api'),
      repos = [{ name: 'api', path: work }],
      message = nameConflict('api', home, repos);
    expect(message).toContain(work);
    expect(message).toContain('"api@home"');
    expect(notIndexedHint('api', home, repos)).toMatch(/index-repo --path .+ --name api@home`$/);
    expect(notIndexedHint('api', home, [])).toMatch(/index-repo --path .+ --name api`$/);
  });

  test('a git work tree shares the index of the checkout with the same folder name, in both directions', () => {
    const main = folder('work', 'api'),
      tree = folder('trees', 'fix', 'api'),
      other = folder('trees', 'fix', 'other'),
      submodule = folder('app', 'api'),
      gitDir = folder('work', 'api', '.git', 'worktrees', 'api');
    fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(other, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(submodule, '.git'), 'gitdir: ../.git/modules/api\n');
    const mainRepo = { name: 'api', path: main },
      treeRepo = { name: 'api', path: tree };
    expect(repoForFolder(tree, [mainRepo])).toBe(mainRepo);
    expect(repoForFolder(main, [treeRepo])).toBe(treeRepo);
    expect(repoForFolder(other, [mainRepo])).toBeUndefined();
    expect(repoForFolder(submodule, [mainRepo])).toBeUndefined();
    // Indexed on request, it is a copy.
    expect(freeRepoName(tree, [mainRepo])).toBe('api@fix');
  });
});
