'use strict';

const fs = require('node:fs'),
  path = require('node:path');

// Every repo has one name, and its agents file their memories under it. A name is taken as long as the folder of the
// repo that uses it exists; when that folder is gone, the repo has moved and its name is free for the new folder.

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
 * git repository that has the root's folder name. That one is shared, or the work tree would lose the repo's memories.
 */
function repoForFolder(folder, repos) {
  const owner = nameOwner(path.basename(path.resolve(folder)), folder, repos),
    gitDir = owner && gitDirId(folder);
  return repoAt(folder, repos) || (gitDir && gitDir === gitDirId(owner.path) ? owner : undefined);
}

/** The name to index `folder` under: the one its index has, else its own, else `<parent>-<folder>`, then with a number. */
function freeRepoName(folder, repos) {
  const root = path.resolve(folder),
    long = [path.basename(path.dirname(root)), path.basename(root)].filter(Boolean).join('-');
  let name = repoAt(root, repos)?.name || path.basename(root);
  for (let n = 1; nameOwner(name, root, repos); n++) {
    name = n === 1 ? long : `${long}-${n}`;
  }
  return name;
}

/** Why `folder` cannot be indexed as `name`, with a name that works; null when it can. */
function nameConflict(name, folder, repos) {
  const owner = nameOwner(name, folder, repos);
  return owner
    ? `The name "${name}" belongs to ${owner.path}. For ${path.resolve(folder)} use another one, such as "${freeRepoName(folder, repos)}".`
    : null;
}

/** An index under another name than the folder's own also moves the memories of that folder: not without its user. */
function memoryNote(folder, repos) {
  const own = path.basename(path.resolve(folder)),
    name = freeRepoName(folder, repos);
  return `New memories of that folder are then filed under "${name}", and the older ones stay under "${own}", so ask the user first.`;
}

/** The command that an agent indexes `folder` with, and what to settle before. */
function howToIndex(folder, repos) {
  const conflict = repoAt(folder, repos) ? null : nameConflict(path.basename(path.resolve(folder)), folder, repos);
  return (
    `\`memory-code index-repo --path ${folder} --name ${freeRepoName(folder, repos)}\`` +
    (conflict ? `. ${conflict} ${memoryNote(folder, repos)}` : '')
  );
}

/** The line that tells an agent to index `folder`. */
function notIndexedHint(project, folder, repos) {
  return `⚠️ **Code not indexed:** Project "${project}" has no code index yet. Index it first: ${howToIndex(folder, repos)}`;
}

module.exports = {
  freeRepoName,
  howToIndex,
  memoryNote,
  nameConflict,
  nameOwner,
  notIndexedHint,
  repoAt,
  repoForFolder,
};
