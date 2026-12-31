import { type DocRepoInfo, REPO_CACHE_TTL, type RepoInfo, state } from '../state';
import { mem, memCmd } from './memory-client';
import { memoryProject } from '../../../src/platform/repo-names.js';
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
  // Aelvyril D7: per-conversation namespace override (same contract as the
  // hooks-engine side). The Pi extension never calls projectFromCwd, so
  // the override MUST live here too — see ADR 0002 in Aelvyril.
  const envKey = process.env.LAPIS_PROJECT_KEY;
  if (envKey && envKey.trim()) return envKey.trim().toLowerCase();

  const resolved = path.resolve(cwd);

  let knownProjects: string[] = [],
    dir = resolved;
  try {
    const result = await mem('list-projects', {});
    if (result && (result as any).projects) {
      knownProjects = ((result as any).projects as any[]).map((p: any) => p.project);
    }
  } catch {
    /* DB may not exist yet */
  }

  try {
    const codeRepos = await getKnownRepos();
    if (codeRepos.length > 0) {
      let bestRepo: { repo: RepoInfo; depth: number } | null = null,
        candidateDir = resolved;
      const root = path.parse(candidateDir).root;
      while (candidateDir !== root && candidateDir !== path.dirname(candidateDir)) {
        for (const repo of codeRepos) {
          if (candidateDir.toLowerCase() === repo.path.toLowerCase()) {
            const depth = candidateDir.split(path.sep).length;
            if (!bestRepo || depth > bestRepo.depth) {
              bestRepo = { repo, depth };
            }
          }
        }
        candidateDir = path.dirname(candidateDir);
      }
      if (bestRepo) {
        return memoryProject(bestRepo.repo, knownProjects);
      }
    }
  } catch {
    /* Code repos may not be available */
  }

  const root = path.parse(dir).root;
  while (dir !== root && dir !== path.dirname(dir)) {
    const name = path.basename(dir),
      match = knownProjects.find((p) => p && p.toLowerCase() === name.toLowerCase());
    if (match) {
      return match;
    }
    dir = path.dirname(dir);
  }

  return path.basename(resolved) || 'unknown';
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
