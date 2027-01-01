'use strict';

/**
 * Hooks-engine: project
 *
 * Shared, pure project-detection helpers. Promotes the basename heuristic from
 * src/mcp/server.js:35-38 and the up-tree walks in
 * extensions/memory-layer/host/project-detector.ts and tool-guardrails.ts.
 *
 * IMPORTANT: prefers process.env.CLAUDE_PROJECT_DIR over cwd/basename so the
 * Claude Code bridge and MCP agree on the project key.
 */

const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  { freeRepoName, memoryProject } = require('../platform/repo-names');

/**
 * Resolve the effective working directory. Claude Code sets
 * CLAUDE_PROJECT_DIR; Pi/MCP default to process.cwd().
 */
function resolveCwd(hint) {
  if (process.env.CLAUDE_PROJECT_DIR) {
    return process.env.CLAUDE_PROJECT_DIR;
  }
  if (hint) {
    return hint;
  }
  return process.cwd();
}

/**
 * Derive a project name from a directory (basename, case-preserved).
 * Matches the write path's basename fallback so read scoping finds what
 * saves stored (case-sensitive `project = ?` SQL filters).
 * Port of src/mcp/server.js projectFromCwd.
 */
function projectFromCwd(cwd) {
  const base = path.basename(path.resolve(cwd || process.cwd()));
  return base || 'unknown';
}

/**
 * Normalize a path for cross-platform repo matching: resolve to absolute,
 * lowercase, and convert backslashes to forward slashes.
 * @param {string} p
 * @returns {string}
 */
function normalizeRepoPath(p) {
  return path.resolve(p).toLowerCase().replace(/\\/g, '/');
}

/** Directories that are never the root of a repo to index. */
function excludedRoots(env = process.env) {
  const dirs = [os.homedir(), env.HOME, env.USERPROFILE, env.LAPIS_HOME, os.tmpdir()];
  return new Set(dirs.filter(Boolean).map(normalizeRepoPath));
}

/**
 * Walk up from `start` to the nearest directory containing `.git` (dir or
 * worktree/submodule file). Returns null outside a git work tree, or when the
 * walk reaches an excluded directory first ($HOME, tmp, fs root).
 */
function findRepoRoot(start, env = process.env) {
  const excluded = excludedRoots(env);
  let dir = path.resolve(start);
  for (;;) {
    if (excluded.has(normalizeRepoPath(dir)) || dir === path.parse(dir).root) {
      return null;
    }
    if (fs.existsSync(path.join(dir, '.git'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

/**
 * Find the repo whose path matches resolvedCwd (prefix or exact, case-insensitive).
 * Mirrors the matching in tool-guardrails.ts:204-208.
 *
 * @param {string} resolvedCwd
 * @param {Array<{path:string}>} repos
 * @returns {object|null}
 */
function findMatchingRepo(resolvedCwd, repos) {
  // Normalize separators so a Windows cwd matches a DB path stored with `/`
  // (or vice versa). Prefix match always uses `/` after normalization (#227).
  // When several indexed repos match (nested paths), prefer the deepest/longest
  // Path — mirrors detectProject()'s depth tie-break in project-detector.ts.
  const abs = normalizeRepoPath(resolvedCwd);
  let best = null,
    bestLen = -1;
  for (const r of repos) {
    if (!r?.path) {
      continue;
    }
    const rp = normalizeRepoPath(r.path);
    if (abs !== rp && !abs.startsWith(`${rp}/`)) {
      continue;
    }
    if (rp.length > bestLen) {
      best = r;
      bestLen = rp.length;
    }
  }
  return best;
}

/**
 * Find the indexed repo that contains any of the given file paths (longest
 * repo-path prefix wins). Mirrors findRepoForAnyFile in
 * extensions/memory-layer/host/project-detector.ts for the CJS bridge.
 *
 * @param {Iterable<string>} filePaths
 * @param {Array<{name:string,path:string}>} repos
 * @returns {object|null}
 */
function findRepoForAnyFile(filePaths, repos) {
  let best = null,
    bestLen = -1;
  for (const f of filePaths || []) {
    if (!f) {
      continue;
    }
    const candidate = findMatchingRepo(f, repos);
    if (candidate && String(candidate.path).length > bestLen) {
      best = candidate;
      bestLen = String(candidate.path).length;
    }
  }
  return best;
}

/**
 * Find a known project whose basename matches a directory in the resolvedCwd's
 * up-tree. Mirrors the up-tree walk in project-detector.ts:133-142.
 *
 * @param {string} resolvedCwd
 * @param {string[]} knownProjects
 * @returns {string|null}
 */
function findMatchingProject(resolvedCwd, knownProjects) {
  let dir = path.resolve(resolvedCwd);
  const root = path.parse(dir).root;
  while (dir !== root && dir !== path.dirname(dir)) {
    const name = path.basename(dir),
      match = knownProjects.find((p) => p && p.toLowerCase() === name.toLowerCase());
    if (match) {
      return match;
    }
    dir = path.dirname(dir);
  }
  return null;
}

/**
 * Resolve the indexed code repo for a cwd. Path-prefix match wins (monorepo
 * subdirs whose basename differs from the repo name); then name match on the
 * stored project hint.
 *
 * @param {string} resolvedCwd
 * @param {Array<{name:string,path:string}>} repos
 * @param {string|null|undefined} [currentProject]
 * @returns {object|null}
 */
function resolveIndexedRepo(resolvedCwd, repos, currentProject) {
  const byPath = findMatchingRepo(resolvedCwd, repos);
  if (byPath) {
    return byPath;
  }
  if (currentProject) {
    const key = String(currentProject).toLowerCase();
    return repos.find((r) => r.name && r.name.toLowerCase() === key) || null;
  }
  return null;
}

/**
 * Best-effort memory project key: the project of the indexed repo when cwd is inside one,
 * else a known project basename from the up-tree walk, else cwd basename.
 *
 * @param {string} resolvedCwd
 * @param {Array<{name:string,path:string}>} repos
 * @param {string[]} [knownProjects]
 * @returns {string}
 */
function resolveProjectKey(resolvedCwd, repos, knownProjects) {
  // Aelvyril D7: per-conversation namespace override. When the gateway
  // Spawns a pi child for a Clerk user, it injects LAPIS_PROJECT_KEY=user:<id>
  // So multi-user access to the same repo doesn't collide on basename(cwd).
  // Backward compatible — unset env falls through to existing resolution.
  const envKey = process.env.LAPIS_PROJECT_KEY;
  if (envKey && envKey.trim()) return envKey.trim().toLowerCase();
  // Canonical case PRESERVED for repo/known-project/basename matches: the DB
  // Write path (extensions/memory-layer/host/project-detector.ts detectProject)
  // Stores project keys case-intact ('LaPis', 'aelvyril'), so reads scoped
  // Through this resolver must return the same byte-for-byte key or the
  // Case-sensitive `project = ?` SQL filter finds nothing. Only the explicit
  // LAPIS_PROJECT_KEY namespace override is lowercased (documented contract,
  // Mirrored by detectProject).
  const repo = findMatchingRepo(resolvedCwd, repos);
  if (repo?.name) {
    return memoryProject(repo, knownProjects);
  }
  // No index yet, but another folder with this name has one: the project that the index of this one will belong to.
  const root = findRepoRoot(resolvedCwd),
    name = root && freeRepoName(root, repos);
  if (name && name !== path.basename(root)) {
    return memoryProject({ name, path: root }, knownProjects);
  }
  if (Array.isArray(knownProjects) && knownProjects.length > 0) {
    const fromTree = findMatchingProject(resolvedCwd, knownProjects);
    if (fromTree) {
      return fromTree;
    }
  }
  return projectFromCwd(resolvedCwd);
}

module.exports = {
  resolveCwd,
  projectFromCwd,
  findMatchingRepo,
  findRepoForAnyFile,
  findRepoRoot,
  findMatchingProject,
  normalizeRepoPath,
  resolveIndexedRepo,
  resolveProjectKey,
};
