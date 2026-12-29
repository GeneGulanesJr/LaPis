// Automatic capture: hosts call this after the agent's shell tool runs a check
// command (tsc, ESLint, Vitest, Jest, pytest). Each recognised result is
// stored as a run tied to HEAD plus the worktree snapshot. Never throws.

const fs = require('fs'),
  path = require('path'),
  crypto = require('crypto'),
  { getConfig } = require('../../config'),
  { git, repoRoot } = require('./git'),
  { parseCheckOutput, isCheckCommand } = require('./checkers'),
  { storeReport } = require('./results');

// Safety cap on the input handed to the check-output parsers. Parsing the whole
// output matters (a failure printed before the last 256 KB of a long run was
// missed, which made the verification baseline diff wrong), so the cap sits at
// 4 MB — far above any real run — and is configurable via
// verification.max_output_chars. Only output beyond the cap is tail-sliced.
const DEFAULT_MAX_OUTPUT_CHARS = 4 * 1024 * 1024,
  MAX_OUTPUT = DEFAULT_MAX_OUTPUT_CHARS;

/** Configured input cap, in characters. */
function maxOutputChars(config = getConfig()) {
  const n = config?.verification?.max_output_chars;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_OUTPUT_CHARS;
}

/** Slice only what exceeds the configured cap; never cut a normal run. */
function capOutput(output, config = getConfig()) {
  const cap = maxOutputChars(config);
  return output.length > cap ? output.slice(-cap) : output;
}

// Printed path (absolute, or relative to the command's cwd) → repo-relative, or null outside the repo.
// Backslashes count as separators everywhere: Windows tools print them (ESLint, pytest progress lines).
// A path with symlinks resolved; for a path that no longer exists, its nearest existing ancestor is resolved.
function realPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    const dir = path.dirname(p);
    return dir === p ? p : path.join(realPath(dir), path.basename(p));
  }
}

function toRepoPath(root, cwd, printed) {
  const p = printed.replace(/\\/g, '/'),
    abs = path.isAbsolute(p) ? p : path.resolve(cwd, p),
    inside = (r, a) => {
      const rel = path.relative(r, a).replace(/\\/g, '/');
      return rel && !rel.startsWith('../') && rel !== '..' && !path.isAbsolute(rel) ? rel : null;
    };
  // Git prints the root with symlinks resolved (macOS /var → /private/var); tools print the path they were given.
  return inside(root, abs) ?? inside(realPath(root), realPath(abs));
}

function captureCheckOutput(deps, { cwd, command, output }) {
  try {
    if (!isCheckCommand(command) || typeof output !== 'string' || !cwd) {
      return { captured: [] };
    }
    const text = capOutput(output),
      truncated = text.length < output.length,
      reports = parseCheckOutput(command, text);
    if (!reports.length) {
      return { captured: [] };
    }
    let root, commit;
    try {
      root = repoRoot(cwd);
      commit = git(root, ['rev-parse', '--verify', 'HEAD']).trim();
    } catch {
      return { captured: [], skipped: 'not a git repository with commits' };
    }
    const captured = [];
    for (const r of reports) {
      for (const u of r.units) {
        u.file = toRepoPath(root, cwd, u.file);
        u.unit = u.file;
        for (const c of u.open_checks) {
          c.file = u.file;
        }
      }
      r.units = r.units.filter((u) => u.file);
      const sha = crypto.createHash('sha256').update(`${r.verifier}\0${text}`).digest('hex'),
        res = storeReport(deps, { root, commit, parsed: r, sha, lenient: true });
      captured.push(
        res.error
          ? { verifier: r.verifier, error: res.error }
          : { verifier: r.verifier, run_id: res.run_id, totals: res.totals },
      );
    }
    return truncated ? { captured, truncated: true, max_output_chars: maxOutputChars() } : { captured };
  } catch (e) {
    return { captured: [], error: e instanceof Error ? e.message : String(e) };
  }
}

module.exports = { captureCheckOutput, toRepoPath, MAX_OUTPUT, maxOutputChars, capOutput, DEFAULT_MAX_OUTPUT_CHARS };
