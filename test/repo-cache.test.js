import {
  detectProject,
  getKnownRepos,
  invalidateRepoCache,
  isRepoStale,
} from '../extensions/memory-layer/host/project-detector.ts';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mem } from '../extensions/memory-layer/host/memory-client.ts';
import { state } from '../extensions/memory-layer/state.ts';

vi.mock('../extensions/memory-layer/host/memory-client.ts', async (original) => {
  const client = await original();
  return { ...client, mem: vi.fn(client.mem) };
});

describe('repo-cache', () => {
  describe('isRepoStale', () => {
    let dir;
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim(),
      commit = (message) => git('-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', message),
      repo = (head_commit, repoPath = dir) => ({
        name: 'test',
        path: repoPath,
        // Older than every file: the age of the index is no reason.
        indexed_at: '2020-01-01 00:00:00',
        file_count: 60,
        symbol_count: 60,
        head_commit,
      });

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-stale-'));
      for (let i = 0; i < 60; i++) {
        fs.writeFileSync(path.join(dir, `f${i}.js`), `export const x${i} = ${i};\n`);
      }
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('compares HEAD with the indexed commit, whatever the number of files', () => {
      git('init', '-q');
      git('add', '-A');
      commit('first');
      const indexed = git('rev-parse', 'HEAD');
      expect(isRepoStale(repo(indexed))).toBe(false);

      fs.writeFileSync(path.join(dir, 'f0.js'), '// edited, not committed\n');
      expect(isRepoStale(repo(indexed))).toBe(false);

      git('add', '-A');
      commit('second');
      expect(isRepoStale(repo(indexed))).toBe(true);
      expect(isRepoStale(repo(git('rev-parse', 'HEAD')))).toBe(false);

      // A worktree is a checkout of its own.
      const worktree = path.join(dir, 'wt');
      git('worktree', 'add', '-q', '--detach', worktree, indexed);
      expect(isRepoStale(repo(indexed, worktree))).toBe(false);
    });

    it('knows the indexed commit from the repo list: stale after a commit, fresh again after a reindex', async () => {
      const { dispatch } = require('../src/cli/gateway'),
        stale = async () => {
          invalidateRepoCache();
          return isRepoStale((await getKnownRepos()).find((r) => r.name === 'stale-chain'));
        };
      git('init', '-q');
      git('add', '-A');
      commit('first');
      await dispatch('index-repo', { path: dir, name: 'stale-chain' });
      expect(await stale()).toBe(false);
      fs.writeFileSync(path.join(dir, 'README.md'), 'docs only\n');
      git('add', '-A');
      commit('second');
      expect(await stale()).toBe(true);
      await dispatch('reindex-repo', { repo: 'stale-chain' });
      expect(await stale()).toBe(false);
    });

    it('calls an index without a commit stale as soon as there is one', () => {
      git('init', '-q');
      expect(isRepoStale(repo(null))).toBe(false);
      git('add', '-A');
      commit('first');
      expect(isRepoStale(repo(null))).toBe(true);
    });

    it('makes no claim without git, for a missing folder, or when the indexed commit is unknown', () => {
      expect(isRepoStale(repo(null))).toBe(false);
      expect(isRepoStale(repo('abc', path.join(dir, 'gone')))).toBe(false);
      git('init', '-q');
      git('add', '-A');
      commit('first');
      expect(isRepoStale(repo(undefined))).toBe(false);
    });
  });

  describe('detectProject', () => {
    it('gives a copy the project that both share, and another project its own', async () => {
      state.cachedRepos = [
        { name: 'api', path: '/work/api' },
        { name: 'api@copy', path: '/copy/api' },
        { name: 'home-api', path: '/home/api' },
      ];
      state.repoCacheTime = Date.now();
      try {
        expect(await detectProject('/copy/api/src')).toBe('api');
        expect(await detectProject('/home/api/src')).toBe('home-api');
        // The list of projects can fail on its own, for example while the database is busy.
        mem.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
        expect(await detectProject('/copy/api/src')).toBe('api');
      } finally {
        invalidateRepoCache();
      }
    });
  });

  describe('invalidateRepoCache', () => {
    it('should clear cached repos and reset cache time', () => {
      state.cachedRepos = [{ name: 'test', path: '/test', indexed_at: '2025-01-01', file_count: 1, symbol_count: 1 }];
      state.repoCacheTime = Date.now();

      invalidateRepoCache();

      expect(state.cachedRepos).toBeNull();
      expect(state.repoCacheTime).toBe(0);
    });
  });
});
