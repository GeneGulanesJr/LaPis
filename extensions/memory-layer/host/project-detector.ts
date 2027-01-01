import { type DocRepoInfo, REPO_CACHE_TTL, type RepoInfo, state } from '../state';
import { mem, memCmd } from './memory-client';
import { resolveProjectKey } from '../../../src/hooks-engine/project.js';
import { git } from '../../../src/verification/git.js';
import path from 'node:path';

export { type RepoInfo, type DocRepoInfo };

export async function getKnownRepos(): Promise<RepoInfo[]> {
  const now = Date.now();
  if (state.cachedRepos && now - state.repoCacheTime < REPO_CACHE_TTL) {
    return state.cachedRepos;
  }
  const result = await memCmd('list-code-repos');
  if (!result || !(result as any).repos) {
    return state.cachedRepos || [];
  }
  state.cachedRepos = (result as any).repos as RepoInfo[];
  state.repoCacheTime = now;
  return state.cachedRepos;
}

export async function getKnownDocRepos(): Promise<DocRepoInfo[]> {
  const now = Date.now();
  if (state.cachedDocRepos && now - state.docRepoCacheTime < REPO_CACHE_TTL) {
    return state.cachedDocRepos;
  }
  const result = await memCmd('list-doc-repos');
  if (!result || !(result as any).repos) {
    return state.cachedDocRepos || [];
  }
  state.cachedDocRepos = (result as any).repos as DocRepoInfo[];
  state.docRepoCacheTime = now;
  return state.cachedDocRepos;
}

export function invalidateRepoCache(): void {
  state.cachedRepos = null;
  state.repoCacheTime = 0;
  state.cachedDocRepos = null;
  state.docRepoCacheTime = 0;
}

/** Another commit is checked out than the one indexed. Uncommitted edits don't count. */
export function isRepoStale(repo: RepoInfo): boolean {
  if (repo.head_commit === undefined) {
    return false; // The repo list doesn't say which commit is indexed.
  }
  try {
    return git(repo.path, ['rev-parse', 'HEAD']).trim() !== repo.head_commit;
  } catch {
    return false; // No git, no commit yet, or the folder is gone.
  }
}

export async function detectProject(cwd: string): Promise<string> {
  // Each can fail on its own, for example while the database does not exist yet.
  const [known, repos] = await Promise.all([
    mem('list-projects', {}).catch(() => null),
    getKnownRepos().catch(() => []),
  ]);
  return resolveProjectKey(
    path.resolve(cwd),
    repos,
    ((known as any)?.projects || []).map((p: any) => p.project),
  );
}

// Normalize a path for case-insensitive, separator-tolerant comparison.
// Works on both POSIX (where case matters) and Windows (where the FS is
// Case-insensitive and uses `\`) without hard-coding either convention.
const normalizePath = (p: string): string =>
  p
    .replace(/[\\/]+/g, '/')
    .replace(/\/$/, '')
    .toLowerCase();

function pathStartsWith(child: string, parent: string): boolean {
  const c = normalizePath(child),
    p = normalizePath(parent);
  return c === p || c.startsWith(`${p}/`);
}

/**
 * Return the indexed repo whose path is the longest prefix of `filePath`.
 * Returns `null` when the file is not inside any indexed repo. Used by the
 * turn_end checkpoint to pick a code repo for audit-diff that actually
 * contains the edited files (rather than the memory project label, which
 * is a different concept).
 */
export function findRepoForFile(filePath: string, repos: Array<RepoInfo>): RepoInfo | null {
  if (!filePath) {
    return null;
  }
  const abs = path.resolve(filePath),
    candidates = repos.filter((r) => r.path && pathStartsWith(abs, r.path));
  if (candidates.length === 0) {
    return null;
  }
  return candidates.reduce<RepoInfo | null>(
    (acc, r) => (acc === null || r.path!.length > acc.path!.length ? r : acc),
    null,
  );
}

/**
 * Return the indexed repo whose path is the longest prefix of *any* of the
 * given file paths. Returns `null` when no file maps to an indexed repo.
 */
export function findRepoForAnyFile(filePaths: Iterable<string>, repos: Array<RepoInfo>): RepoInfo | null {
  let best: RepoInfo | null = null;
  for (const f of filePaths) {
    const candidate = findRepoForFile(f, repos);
    if (candidate && (!best || candidate.path!.length > best.path!.length)) {
      best = candidate;
    }
  }
  return best;
}
