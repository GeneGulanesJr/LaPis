#!/usr/bin/env node
'use strict';

const { execSync } = require('child_process'),
  fs = require('fs'),
  path = require('path');

// must_touch / must_not_touch entries are paths, but a task that asks for "a new
// test" cannot pin one filename. Support globs (`test/*context*.test.js`) and
// alternatives (`test/a.test.js|test/b.test.js`).
function toRegex(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}
function matchesPattern(pattern, file) {
  return pattern
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean)
    .some((p) => toRegex(p).test(file));
}

// The harness records the setup commit (.git/bench-baseline) so an agent that
// commits its work still shows up in the diff. Fall back to HEAD.
function diffBase(repoPath) {
  const baselineFile = path.join(repoPath, '.git', 'bench-baseline');
  if (fs.existsSync(baselineFile)) {
    const sha = fs.readFileSync(baselineFile, 'utf-8').trim();
    if (sha) {
      return sha;
    }
  }
  return 'HEAD';
}

/**
 * Check that the diff in a task repo respects must_touch / must_not_touch constraints.
 * @param {object} task - Task definition with success.must_touch and success.must_not_touch
 * @param {string} worktreePath - Absolute path to the task repo
 * @returns {{ passed: boolean, touched: string[], violations: string[], missed: string[], error?: string }}
 */
function checkDiff(task, worktreePath) {
  const mustTouch = task.success?.must_touch || [],
    mustNotTouch = task.success?.must_not_touch || [],
    base = diffBase(worktreePath);

  let rawDiff,
    untracked,
    linesChanged = 0,
    error;
  try {
    rawDiff = execSync(`git diff --name-only ${base}`, {
      cwd: worktreePath,
      encoding: 'utf-8',
      timeout: 10_000,
    }).trim();
    // `git diff` never lists new files, but "add a test" usually means creating one.
    untracked = execSync('git ls-files --others --exclude-standard', {
      cwd: worktreePath,
      encoding: 'utf-8',
      timeout: 10_000,
    }).trim();
  } catch (err) {
    // Never swallow this: a broken repo silently grades as "nothing touched".
    rawDiff = '';
    untracked = '';
    error = `git diff --name-only failed: ${err.stderr?.toString().trim() || err.message}`;
  }

  {
    const touched = `${rawDiff}\n${untracked}`.split(/\r?\n/).filter(Boolean),
      normalize = (p) => p.replace(/\\/g, '/'),
      touchedNorm = [...new Set(touched.map(normalize))],
      violations = mustNotTouch.filter((f) => touchedNorm.some((t) => matchesPattern(f, t))),
      missed = mustTouch.filter((f) => !touchedNorm.some((t) => matchesPattern(f, t)));

    if (!error) {
      try {
        const statDiff = execSync(`git diff --stat ${base}`, {
            cwd: worktreePath,
            encoding: 'utf-8',
            timeout: 10_000,
          }).trim(),
          lastLine = statDiff.split(/\r?\n/).pop() || '',
          insMatch = lastLine.match(/(\d+) insertion/),
          delMatch = lastLine.match(/(\d+) deletion/);
        if (insMatch || delMatch) {
          const insertions = insMatch ? parseInt(insMatch[1], 10) : 0,
            deletions = delMatch ? parseInt(delMatch[1], 10) : 0;
          linesChanged = insertions + deletions;
        }
      } catch (err) {
        error = `git diff --stat failed: ${err.stderr?.toString().trim() || err.message}`;
      }
    }

    return {
      passed: !error && violations.length === 0 && missed.length === 0,
      touched,
      violations,
      missed,
      linesChanged,
      ...(error ? { error } : {}),
    };
  }
}

if (require.main === module) {
  const taskPath = process.argv[2],
    worktreePath = process.argv[3];
  if (!taskPath || !worktreePath) {
    console.error('Usage: node check-diff.js <task.json> <worktree-path>');
    process.exit(1);
  }
  {
    const task = JSON.parse(require('fs').readFileSync(taskPath, 'utf-8')),
      result = checkDiff(task, worktreePath);
    console.log(JSON.stringify(result, null, 2));
  }
}

module.exports = { checkDiff, diffBase };
