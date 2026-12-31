// Stop gate: decide whether an agent may finish. It blocks only on what this
// session caused or left unchecked, so a project that was already failing
// does not trap the agent:
//   - new failures: failing checks not in the session-start baseline, for
//     checkers that had a run when the session started;
//   - unchecked edits: files the agent edited after the checker's last run.
// Nothing blocks when the agent edited no files. Hosts cap repeated blocks.
// A git work tree has results of its own, also when it lies inside another one:
// what fails there does not hold up a session that works somewhere else.

const fs = require('fs'),
  path = require('path'),
  { toRepoPath } = require('./capture');

// Which edited files each checker covers.
const COVERS = {
  tsc: /\.(?:[cm]?tsx?)$/i,
  eslint: /\.(?:[cm]?[jt]sx?|vue|svelte)$/i,
  vitest: /\.(?:[cm]?[jt]sx?|vue|svelte)$/i,
  jest: /\.(?:[cm]?[jt]sx?|vue|svelte)$/i,
  pytest: /\.py$/i,
  gnatprove: /\.(?:ads|adb|adc|gpr)$/i,
};
const { getConfig } = require('../../config');

// Gate message sizes are config-driven (config.verification.gate_max_listed,
// 25 by default — the old hard-coded 5 hid almost every offending file).
const DEFAULT_MAX_LISTED = 25;
function maxListed(config) {
  const n = (config || getConfig()).verification?.gate_max_listed;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_LISTED;
}

// Each latest run, plus the last full run behind a partial one: running one
// passing test file must not hide what the full suite last reported.
function runsWithFull(state) {
  return ((state && state.runs) || []).flatMap((run) => {
    const full = run.partial && run.partial.full_run;
    return full ? [run, { verifier: run.verifier, units: full.failures, totals: full.totals, fromFull: true }] : [run];
  });
}

function fullRunKeys(state) {
  return new Set(failureKeys({ runs: runsWithFull(state).filter((r) => r.fromFull) }));
}

function failureKeys(state) {
  const keys = [];
  for (const run of runsWithFull(state)) {
    let unitKeys = 0;
    for (const u of run.units) {
      for (const c of u.open_checks) {
        if (c.status === 'unproved' || c.status === 'flow-error') {
          // No line number: an unrelated edit above a failure must not make it "new".
          keys.push(`${run.verifier}|${c.file || u.file}|${c.rule || ''}|${c.message || ''}`);
          unitKeys++;
        }
      }
    }
    if (!unitKeys && run.totals && run.totals.unproved) {
      keys.push(`${run.verifier}|*|failing`);
    }
  }
  return [...new Set(keys)];
}

/** The git work tree a folder is in, or null. */
function workTreeOf(folder) {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      return dir;
    }
    if (dir === path.dirname(dir)) {
      return null;
    }
  }
}

/** The same for every work tree of a repository: its main `.git` folder. */
function repositoryOf(root) {
  let gitDir = path.join(root, '.git');
  try {
    // A linked work tree has a file here: `gitdir: <main>/.git/worktrees/<name>`.
    const [, target] = /^gitdir: (.+)$/m.exec(fs.readFileSync(gitDir, 'utf8'));
    gitDir = path.resolve(root, target.trim()).replace(/[\\/]worktrees[\\/][^\\/]+$/, '');
  } catch {
    // The main work tree: `.git` is the folder itself.
  }
  try {
    return fs.realpathSync(gitDir);
  } catch {
    return gitDir;
  }
}

/** The baseline a host stores at session start. */
function gateBaseline(state) {
  return {
    keys: failureKeys(state),
    verifiers: ((state && state.runs) || []).map((r) => r.verifier),
    repository: state && state.repo_root ? repositoryOf(state.repo_root) : null,
  };
}

function relEdited(root, editedFiles) {
  return [...new Set((editedFiles || []).map((f) => toRepoPath(root, root, f)).filter(Boolean))];
}

/**
 * @param state proof-state result for one repo
 * @param baseline gateBaseline() at session start; it says nothing about another repository
 * @param editedFiles files the agent edited this session (absolute or repo-relative)
 * @returns { block: false } | { block: true, reason, fresh, unchecked }
 */
function evaluateGate(state, baseline, editedFiles, options = {}) {
  const MAX_LISTED = maxListed(options.config);
  if (!state || !state.repo_root || !Array.isArray(state.runs) || !state.runs.length) {
    return { block: false };
  }
  const edited = relEdited(state.repo_root, editedFiles);
  if (!edited.length) {
    return { block: false };
  }
  const own =
      baseline && (!baseline.repository || baseline.repository === repositoryOf(state.repo_root)) ? baseline : {},
    base = new Set(own.keys || []),
    known = new Set(own.verifiers || []),
    fresh = failureKeys(state).filter((k) => !base.has(k) && known.has(k.split('|')[0])),
    unchecked = [];
  for (const run of state.runs) {
    const covers = COVERS[run.verifier];
    if (!covers) {
      continue;
    }
    const since = run.changed_since === null ? null : new Set(run.changed_since),
      files = edited.filter((f) => covers.test(f) && (since === null || since.has(f)));
    if (files.length) {
      unchecked.push({ verifier: run.verifier, files });
    }
  }
  if (!fresh.length && !unchecked.length) {
    return { block: false };
  }
  const lines = ['LaPis check gate: not done yet.'];
  for (const u of unchecked) {
    const shown = u.files.slice(0, MAX_LISTED).join(', ') + (u.files.length > MAX_LISTED ? ', …' : '');
    lines.push(`- Re-run ${u.verifier}: you edited ${shown} after its last run.`);
  }
  if (fresh.length) {
    lines.push('- New failures since the session started:');
    for (const k of fresh.slice(0, MAX_LISTED)) {
      const [verifier, file, rule, message] = k.split('|');
      lines.push(
        `  - ${verifier} ${file === '*' ? '' : `${file} `}${[rule, message].filter(Boolean).join(' ')}`.trimEnd(),
      );
    }
    if (fresh.length > MAX_LISTED) {
      lines.push(`  - … and ${fresh.length - MAX_LISTED} more`);
    }
    const fromFull = fullRunKeys(state);
    if (fresh.some((k) => fromFull.has(k))) {
      lines.push('  (Some come from the last full run: a partial run cannot clear them; run the full suite.)');
    }
  }
  lines.push(
    'Fix them and re-run the checks, in the foreground and not through a pipe: LaPis has to see that a clean run succeeded.',
    'If a failure is unrelated to your change or cannot be fixed, say so to the user explicitly.',
  );
  return { block: true, reason: lines.join('\n'), fresh, unchecked };
}

/**
 * evaluateGate() for every work tree the agent edited files in; returns the first verdict that blocks.
 * @param getState async (root) => proof-state result for that work tree, or null
 * @param editedFiles absolute paths
 */
async function evaluateEdits(getState, baseline, editedFiles) {
  const byWorkTree = new Map();
  for (const file of editedFiles || []) {
    const root = workTreeOf(path.dirname(file));
    if (root) {
      byWorkTree.set(root, [...(byWorkTree.get(root) || []), file]);
    }
  }
  for (const [root, files] of byWorkTree) {
    const verdict = evaluateGate(await getState(root), baseline, files);
    if (verdict.block) {
      return verdict;
    }
  }
  return { block: false };
}

module.exports = { failureKeys, gateBaseline, evaluateGate, evaluateEdits, COVERS, maxListed, DEFAULT_MAX_LISTED };
