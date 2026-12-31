// Git helpers shared by verify-scan, proof-state and the session summary.

const { execFile, execFileSync } = require('child_process'),
  fs = require('fs'),
  path = require('path'),
  { promisify } = require('util');

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function repoRoot(cwd) {
  return git(cwd, ['rev-parse', '--show-toplevel']).trim();
}

// Changed paths between `rev` and the working tree, plus untracked files.
// Returns [{ file, oldPath, status }] with repo-relative forward-slash paths.
function changedFiles(root, rev) {
  const tokens = git(root, ['diff', '--name-status', '-z', '-M', rev, '--']).split('\0').filter(Boolean),
    out = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (status[0] === 'R' || status[0] === 'C') {
      const oldPath = tokens[i++],
        file = tokens[i++];
      out.push({ file, oldPath: status[0] === 'R' ? oldPath : null, status: status[0] });
    } else {
      const file = tokens[i++];
      out.push({ file, oldPath: status[0] === 'A' ? null : file, status: status[0] });
    }
  }
  for (const file of git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)) {
    out.push({ file, oldPath: null, status: '?' });
  }
  return out;
}

/**
 * Files changed in the work tree of `cwd` since `sinceMs`, whatever changed them, newest first:
 * uncommitted ones by modification time, then those in commits made here. The reflog tells these
 * apart from commits a pull or a branch switch brought in. [] outside git or when git is too slow.
 */
async function filesChangedSince(cwd, sinceMs) {
  const run = (...args) =>
      promisify(execFile)('git', ['--no-optional-locks', ...args], {
        cwd,
        timeout: 1000,
        maxBuffer: GIT_MAX_BUFFER,
      }).then(
        ({ stdout }) => stdout,
        () => '',
      ),
    [up, status, commits] = await Promise.all([
      run('rev-parse', '--show-cdup'),
      run('status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'),
      run(
        ...['log', '-g', `--since=${new Date(sinceMs).toISOString()}`, '--grep-reflog=^commit'],
        ...['--format=', '--name-only', '-z', 'HEAD'],
      ),
    ]),
    // Not `--show-toplevel`: that resolves symlinks, and the paths would no longer match `cwd`.
    absolute = (file) => path.resolve(cwd, up.trim(), file),
    uncommitted = status
      .split('\0')
      .filter(Boolean)
      .map((line) => ({ file: absolute(line.slice(3)) }))
      .map(({ file }) => ({ file, at: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
      .filter(({ at }) => at >= sinceMs)
      .toSorted((a, b) => b.at - a.at)
      .map(({ file }) => file);
  return [
    ...new Set([
      ...uncommitted,
      ...commits
        .split(/[\0\n]/)
        .filter(Boolean)
        .map(absolute),
    ]),
  ];
}

// Tracked and untracked (not ignored) files.
function repoFiles(root) {
  return git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
}

module.exports = { git, repoRoot, changedFiles, filesChangedSince, repoFiles };
