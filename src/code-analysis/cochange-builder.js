/**
 * Co-change builder — extracts git co-occurrence frequency for behavioral coupling signal.
 * Full reindex only (expensive), cached in file_cochange table.
 */
const { execFileSync } = require('child_process'),
  path = require('path');

// Commits touching more files than this (deps-lock bumps, mass renames) are
// Skipped for pairing: N files would generate N(N-1)/2 meaningless pairs.
const MAX_FILES_PER_COMMIT = 50,
  // One shared commit proves nothing: the first commit of a repo would link every file with every other.
  MIN_SHARED_COMMITS = 2;

/**
 * Parse git log output grouped by COMMIT: markers.
 * Returns a map of "fileA::fileB" → co_commit_count.
 */
function parseGitLogForCochange(logOutput) {
  const pairs = {},
    lines = logOutput.split('\n');
  let currentFiles = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('COMMIT:')) {
      processCommitFiles(currentFiles, pairs);
      currentFiles = [];
    } else if (trimmed) {
      currentFiles.push(trimmed);
    }
  }
  processCommitFiles(currentFiles, pairs);

  return pairs;
}

function processCommitFiles(files, pairs) {
  if (files.length < 2 || files.length > MAX_FILES_PER_COMMIT) {
    return;
  }
  const sorted = [...files].sort();
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const key = `${sorted[i]}::${sorted[j]}`;
      pairs[key] = (pairs[key] || 0) + 1;
    }
  }
}

/**
 * Store the co-change pairs of indexed files into file_cochange table in both directions.
 * `pathToId` has the paths as git prints them. Returns the number of pairs stored.
 */
function storeCochangePairs(db, repoId, pairs, pathToId, windowDays) {
  const insertStmt = db.prepare(
      `INSERT INTO file_cochange (repo_id, file_a_id, file_b_id, co_commit_count, strength, window_days)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo_id, file_a_id, file_b_id) DO UPDATE SET
       co_commit_count = excluded.co_commit_count,
       strength = excluded.strength`,
    ),
    indexed = Object.entries(pairs)
      .map(([key, count]) => [...key.split('::').map((file) => pathToId.get(file)), count])
      .filter(([idA, idB, count]) => idA && idB && count >= MIN_SHARED_COMMITS),
    // Of the stored pairs only: a changelog and a lock file that share every commit must not set the scale.
    maxCount = indexed.reduce((max, [, , count]) => Math.max(max, count), 1);

  for (const [idA, idB, count] of indexed) {
    const strength = Math.round((count / maxCount) * 100) / 100;

    insertStmt.run(repoId, idA, idB, count, strength, windowDays);
    insertStmt.run(repoId, idB, idA, count, strength, windowDays);
  }
  return indexed.length;
}

/**
 * Build co-change edges from git history.
 * Full reindex only — expensive operation, cached in file_cochange table.
 */
function buildCochangeEdges(db, repoId, opts = {}) {
  const { windowDays = 90 } = opts,
    repo = db.prepare('SELECT path FROM code_repos WHERE id = ?').get(repoId);
  if (!repo || !repo.path) {
    return { success: false, count: 0, reason: 'repo not found' };
  }

  let logOutput;
  try {
    const since = new Date(Date.now() - windowDays * 86400000).toISOString().split('T')[0];
    // `--relative` prints paths from the indexed folder, which can be a package inside a monorepo. quotePath=false
    // Keeps non-ASCII names readable.
    logOutput = execFileSync(
      'git',
      [
        ...['-C', repo.path, '-c', 'core.quotePath=false'],
        ...['log', '--relative', `--since=${since}`, '--format=COMMIT:%H', '--name-only'],
      ],
      { encoding: 'utf8', timeout: 30000, maxBuffer: 10 * 1024 * 1024 },
    );
  } catch (e) {
    console.warn(`[cochange] git log failed for repo ${repoId}: ${e.message}`);
    return { success: false, count: 0, reason: `git error: ${e.message}` };
  }

  const pairs = parseGitLogForCochange(logOutput),
    files = db.prepare('SELECT id, path FROM code_files WHERE repo_id = ?').all(repoId),
    // The index holds absolute paths, git prints them relative to the repo, always with `/`.
    pathToId = new Map(files.map((f) => [path.relative(repo.path, f.path).split(path.sep).join('/'), f.id])),
    // One transaction for the whole rewrite: previously millions of
    // Autocommit statements stalled the index for minutes on active
    // Repos. better-sqlite3 nests this as a savepoint if the caller is
    // Already inside a transaction.
    write = db.transaction(() => {
      db.prepare('DELETE FROM file_cochange WHERE repo_id = ? AND window_days = ?').run(repoId, windowDays);
      return storeCochangePairs(db, repoId, pairs, pathToId, windowDays);
    });
  return { success: true, count: write() };
}

module.exports = {
  buildCochangeEdges,
  parseGitLogForCochange,
  processCommitFiles,
  storeCochangePairs,
  MAX_FILES_PER_COMMIT,
};
