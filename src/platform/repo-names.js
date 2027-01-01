'use strict';

const fs = require('node:fs'),
  path = require('node:path'),
  { git } = require('../verification/git'),
  same = (a, b) => a.toLowerCase() === b.toLowerCase();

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

/** `host/owner/repo` of a git folder's origin, however it is written. Null without one; a local path says nothing. */
function originOf(folder) {
  let url;
  try {
    url = git(folder, ['config', '--get', 'remote.origin.url']).trim();
  } catch {
    return null;
  }
  // `https://user@host/me/api`, `ssh://git@host:22/me/api.git`, `git@host:me/api.git`
  const [, host, repo] =
    /^(?:(?!file:)[\w+.-]+:\/\/(?:[^@/]*@)?|[^@/\\]+@)([^/:]+)(?::\d+(?=\/))?[:/](.+)$/i.exec(url) || [];
  return host ? `${host}/${repo}`.toLowerCase().replace(/(?:\.git)?\/?$/, '') : null;
}

/** The commits that the history of a git folder starts with, none for a new repository. Null without git. */
function firstCommits(folder) {
  try {
    return git(folder, ['rev-list', '--max-parents=0', '--all']).split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Whether a folder holds the same project as an indexed repo; null when git can't tell. Copies have the same origin. If
 * one has none, they start with the same commit: projects that came from one starter repo do so too, but their origins differ.
 */
function isSameProject(folder, repo) {
  if (folderId(repo.path) === null) {
    // It has moved, or was deleted and cloned again, if this git knows the commit that was indexed last.
    try {
      return repo.head_commit ? Boolean(git(folder, ['rev-parse', '--verify', `${repo.head_commit}^{commit}`])) : null;
    } catch {
      return false;
    }
  }
  const gitDirs = [folder, repo.path].map(gitDirId);
  if (gitDirs[0] && gitDirs[0] === gitDirs[1]) {
    return true;
  }
  const origins = [folder, repo.path].map(originOf);
  if (origins[0] && origins[1]) {
    return origins[0] === origins[1];
  }
  const [own, other] = [folder, repo.path].map(firstCommits);
  return own && other && own.length + other.length > 0 ? own.some((commit) => other.includes(commit)) : null;
}

/**
 * The name to index `folder` under: the one its index has, also from before the repo moved, else the folder's own. If
 * another folder has that one: `<project>@<parent>` for a copy of the same project, `<parent>-<folder>` for another one.
 */
function freeRepoName(folder, repos) {
  const root = path.resolve(folder),
    own = path.basename(root),
    parent = path.basename(path.dirname(root)) || 'root',
    indexed = repoAt(root, repos);
  if (indexed) {
    return indexed.name;
  }
  const namesakes = repos
      .filter((repo) => same(repo.name, own) || same(path.basename(repo.path), own))
      .map((repo) => ({ repo, isSame: isSameProject(root, repo) })),
    // Where git can't tell, the name decides.
    { repo: copy } =
      namesakes.find((n) => n.isSame && folderId(n.repo.path) === null) ||
      namesakes.find((n) => n.isSame) ||
      namesakes.find((n) => n.isSame === null && same(n.repo.name, own)) ||
      {};
  if (copy && folderId(copy.path) === null) {
    return copy.name;
  }
  const isTaken = (name) => repos.some((repo) => same(repo.name, name)),
    base = copy ? `${memoryProject(copy)}@${parent}` : isTaken(own) ? `${parent}-${own}` : own;
  let name = base;
  for (let n = 2; isTaken(name); n++) {
    name = `${base}-${n}`;
  }
  return name;
}

/**
 * The project that the memories of an indexed repo belong to: the name of its index. A copy, `<project>@<parent>`, shares
 * those of its project. Not if the folder is called so itself, or has memories under that name: then someone chose it.
 */
function memoryProject(repo, knownProjects = []) {
  const [, project] = /^(.+)@[^@]+$/.exec(repo.name) || [];
  return project && !same(repo.name, path.basename(repo.path)) && !knownProjects.includes(repo.name)
    ? project
    : repo.name;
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
