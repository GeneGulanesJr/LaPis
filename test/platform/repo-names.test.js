const fs = require('node:fs'),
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
  };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-names-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test("a folder gets its own name, or its parent's in front when another folder uses that", () => {
    const work = folder('work', 'api'),
      home = folder('home', 'api'),
      repos = [{ name: 'API', path: work }];
    expect(freeRepoName(home, [])).toBe('api');
    expect(freeRepoName(home, repos)).toBe('home-api');
    expect(freeRepoName(`${home}${path.sep}`, repos)).toBe('home-api');
    repos.push({ name: 'home-api', path: folder('elsewhere') });
    expect(freeRepoName(home, repos)).toBe('home-api-2');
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

  test('a name is free again when the folder that used it is gone: the repo has moved', () => {
    const moved = folder('new', 'api'),
      repos = [{ name: 'api', path: path.join(tmp, 'old', 'api') }];
    expect(freeRepoName(moved, repos)).toBe('api');
    expect(nameConflict('api', moved, repos)).toBeNull();
    expect(repoForFolder(moved, repos)).toBeUndefined();
  });

  test('a conflict names the owner and a name that works', () => {
    const work = folder('work', 'api'),
      home = folder('home', 'api'),
      message = nameConflict('api', home, [{ name: 'api', path: work }]);
    expect(message).toContain(work);
    expect(message).toContain('"home-api"');
  });

  test('the hint for an agent is a command that works', () => {
    const work = folder('work', 'api'),
      home = folder('home', 'api');
    expect(notIndexedHint('api', home, [])).toMatch(/index-repo --path .+ --name api`$/);
    expect(notIndexedHint('api', home, [{ name: 'api', path: work }])).toMatch(
      /index-repo --path .+ --name home-api`$/,
    );
  });

  test('folders with the same name share their memories, whatever LaPis called the index of the second one', () => {
    const project = (name, known) => memoryProject({ name, path: path.join(tmp, 'home', 'api') }, known);
    expect(project('api')).toBe('api');
    expect(project('home-api')).toBe('api');
    expect(project('home-api-2')).toBe('api');
    // The other folder can be spelled `API`, and memories are found by the exact name.
    expect(project('home-api', ['API'])).toBe('API');
    // A name chosen by hand is the project's, and so is one that memories are filed under already.
    expect(project('backend', ['api'])).toBe('backend');
    expect(project('home-api-server', ['api'])).toBe('home-api-server');
    expect(project('home-api', ['api', 'home-api'])).toBe('home-api');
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
    // Indexed on request, it still cannot take the name.
    expect(freeRepoName(tree, [mainRepo])).toBe('fix-api');
  });
});
