'use strict';

const fs = require('node:fs'),
  path = require('node:path');

// Every index has one name. It is taken as long as the folder of the repo that uses it exists; when that folder is gone,
// the repo has moved and its name is free for the new folder. Memories belong to a project: see memoryProject().

/** The same for every spelling of a path (symlink, upper and lower case); null when nothing is there. */
function folderId(folder) {
  try {
    const stat = fs.statSync(folder, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}` : null;
  } catch {
    return path.resolve(folder); // It exists, but this user may not look at it.
  }
}

/** The main `.git` folder of a repository: the same for all its work trees. */
function gitDirId(folder) {
  let gitDir = path.join(folder, '.git');
  try {
    // In a linked work tree it is a file: `gitdir: <main>/.git/worktrees/<name>`.
    const [, main] = /^gitdir: (.+)[\\/]worktrees[\\/][^\\/]+$/.exec(fs.readFileSync(gitDir, 'utf8'));
    gitDir = path.resolve(folder, main);
  } catch {
    // The main work tree, or no repository.
  }
  return folderId(gitDir);
}

/** The repo that keeps `name` from `folder`, if there is one. */
function nameOwner(name, folder, repos) {
  const id = folderId(folder);
  return repos.find((repo) => {
    const ownerId = repo.name.toLowerCase() === name.toLowerCase() ? folderId(repo.path) : null;
    return ownerId !== null && ownerId !== id;
  });
}

/** The repo indexed at `folder`, if there is one. */
function repoAt(folder, repos) {
  const id = folderId(folder);
  return id === null ? undefined : repos.find((repo) => folderId(repo.path) === id);
}

/**
 * The indexed repo that a repo root already belongs to: its own index, or the one of another work tree of the same
 * git repository that has the root's folder name. Both hold the same code, so they share one index.
 */
function repoForFolder(folder, repos) {
  const owner = nameOwner(path.basename(path.resolve(folder)), folder, repos),
    gitDir = owner && gitDirId(folder);
  return repoAt(folder, repos) || (gitDir && gitDir === gitDirId(owner.path) ? owner : undefined);
}

/** What an index is called when another folder has the folder's own name: `<parent>-<folder>`, then with a number. */
function longName(root) {
  return [path.basename(path.dirname(root)), path.basename(root)].filter(Boolean).join('-');
}

/** The name to index `folder` under: the one its index has, else its own, else a long one that is free. */
function freeRepoName(folder, repos) {
  const root = path.resolve(folder);
  let name = repoAt(root, repos)?.name || path.basename(root);
  for (let n = 1; nameOwner(name, root, repos); n++) {
    name = n === 1 ? longName(root) : `${longName(root)}-${n}`;
  }
  return name;
}

/**
 * The project that the memories of an indexed repo belong to: the name of its index. But folders with the same name
 * share their memories, so a long name (see longName) doesn't count, unless memories are filed under it already.
 */
function memoryProject(repo, knownProjects = []) {
  const root = path.resolve(repo.path),
    long = longName(root),
    known = (name) => knownProjects.find((project) => project?.toLowerCase() === name.toLowerCase());
  if (!repo.name.startsWith(long) || !/^(?:-\d+)?$/.test(repo.name.slice(long.length))) {
    return repo.name;
  }
  return known(repo.name) || known(path.basename(root)) || path.basename(root);
}

/** Why `folder` cannot be indexed as `name`, with a name that works; null when it can. */
function nameConflict(name, folder, repos) {
  const owner = nameOwner(name, folder, repos);
  return owner
    ? `The name "${name}" belongs to ${owner.path}. For ${path.resolve(folder)} use another one, such as "${freeRepoName(folder, repos)}".`
    : null;
}

/** The command that an agent indexes `folder` with. */
function howToIndex(folder, repos) {
  return `\`memory-code index-repo --path ${folder} --name ${freeRepoName(folder, repos)}\``;
}

/** The line that tells an agent to index `folder`. */
function notIndexedHint(project, folder, repos) {
  return `⚠️ **Code not indexed:** Project "${project}" has no code index yet. Index it first: ${howToIndex(folder, repos)}`;
}

module.exports = { freeRepoName, howToIndex, memoryProject, nameConflict, nameOwner, notIndexedHint, repoForFolder };
