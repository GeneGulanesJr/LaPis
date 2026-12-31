#!/usr/bin/env node
'use strict';

// Judges the session-start brief from the reports of `bench-pi-realworld.js --brief`.
//
//   node bench/realworld/compare-briefs.js <report.json>... [--raw <out.json>]
//
// A file written by --raw can be given again next to new reports, to add runs
// to an earlier comparison.
//
// Sessions are paired by task and run. The rule was fixed before the first
// result (2026-12-31): a brief beats "off" when, over the pairs,
//   1. it keeps at least 10 percentage points more of the needed decisions,
//   2. an exact sign-flip test on those differences gives p < 0.05, and
//   3. the features work at least as often.
// If both briefs do, the smaller one (index) becomes the default.

const fs = require('node:fs'),
  { summarizeBrief } = require('./bench-pi-realworld'),
  ARMS = ['brief-off', 'brief-index', 'brief-full'],
  MIN_GAIN = 0.1,
  MAX_P = 0.05;

const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length,
  keptShare = ({ grade }) => mean(grade.checks.decisions.map((d) => Number(d.ok))),
  works = ({ grade }) => grade.checks.functional.every((c) => c.ok) && grade.tests.passed === grade.tests.total;

/** Two-sided p-value: how often random signs on the differences give a mean at least this large. */
function signFlipP(differences) {
  const n = differences.length,
    observed = Math.abs(mean(differences));
  let extreme = 0;
  for (let signs = 0; signs < 2 ** n; signs++) {
    const flipped = differences.map((d, i) => (Math.floor(signs / 2 ** i) % 2 ? -d : d));
    if (Math.abs(mean(flipped)) >= observed - 1e-12) {
      extreme++;
    }
  }
  return extreme / 2 ** n;
}

function judge(results, arm) {
  const sessions = results.filter((r) => !r.error),
    pairs = sessions
      .filter((r) => r.side === arm)
      .map((brief) => ({
        brief,
        off: sessions.find(
          (r) => r.side === 'brief-off' && r.task_id === brief.task_id && r.run_index === brief.run_index,
        ),
      }))
      .filter((pair) => pair.off);
  if (pairs.length === 0) {
    return null;
  }
  const differences = pairs.map(({ brief, off }) => keptShare(brief) - keptShare(off)),
    gain = mean(differences),
    p = signFlipP(differences),
    worksBrief = pairs.filter(({ brief }) => works(brief)).length,
    worksOff = pairs.filter(({ off }) => works(off)).length;
  return {
    pairs: pairs.length,
    gain,
    p,
    lowest_possible_p: 2 / 2 ** pairs.length,
    works: [worksBrief, worksOff],
    beats_off: gain >= MIN_GAIN && p < MAX_P && worksBrief >= worksOff,
  };
}

/** What each session did, without transcripts or grader output. */
function rawSession(r) {
  const use = r.memory_use;
  return {
    arm: r.side,
    task: r.task_id,
    run: r.run_index,
    error: r.error,
    solved: r.grade.overall,
    works: r.error ? null : works(r),
    decisions: Object.fromEntries(
      (r.grade.checks?.decisions || []).map((d) => [
        d.id,
        { kept: d.ok, read: use.seen.includes(d.id), listed: use.decisions_listed.includes(d.id) },
      ]),
    ),
    usage: r.usage,
    turns: r.behavior.assistant_turns,
    tool_calls: r.behavior.tool_calls,
    elapsed_ms: r.elapsed_ms,
    memory: {
      listed: use.listed,
      opened: use.opened,
      opened_from_brief: use.opened_from_brief,
      searches: use.searches,
      loads: use.loads,
    },
  };
}

/** The reverse of rawSession(), as far as the comparison needs it. */
function fromRaw(s) {
  const decisions = Object.entries(s.decisions),
    named = (flag) => decisions.filter(([, d]) => d[flag]).map(([id]) => id);
  return {
    side: s.arm,
    task_id: s.task,
    run_index: s.run,
    error: s.error,
    elapsed_ms: s.elapsed_ms,
    usage: s.usage,
    behavior: { assistant_turns: s.turns, tool_calls: s.tool_calls },
    memory_use: { ...s.memory, seen: named('read'), decisions_listed: named('listed') },
    grade: {
      overall: s.solved,
      tests: { passed: 1, total: 1 },
      checks: s.error
        ? null
        : {
            functional: [{ id: 'works', ok: s.works }],
            decisions: decisions.map(([id, d]) => ({ id, ok: d.kept })),
          },
    },
  };
}

function main(argv) {
  const rawAt = argv.indexOf('--raw'),
    rawFile = rawAt === -1 ? null : argv[rawAt + 1],
    files = argv.filter((_, i) => rawAt === -1 || (i !== rawAt && i !== rawAt + 1)),
    reports = files.map((file) => JSON.parse(fs.readFileSync(file, 'utf-8'))),
    commits = [...new Set(reports.map((r) => r.commit))],
    models = [...new Set(reports.map((r) => r.model))],
    results = reports
      .flatMap((r) => r.results || r.sessions.map(fromRaw))
      .toSorted(
        (a, b) =>
          a.run_index - b.run_index ||
          a.task_id.localeCompare(b.task_id) ||
          ARMS.indexOf(a.side) - ARMS.indexOf(b.side),
      );
  if (commits.length !== 1 || models.length !== 1) {
    throw new Error(`Not comparable: commits ${commits.join(', ')}; models ${models.join(', ')}`);
  }

  const summary = summarizeBrief(ARMS.flatMap((arm) => results.filter((r) => r.side === arm)));
  for (const [label, ...cells] of [['', ...summary.arms], ...summary.rows]) {
    console.log(String(label).padEnd(32) + cells.map((c) => String(c).padStart(14)).join(''));
  }
  const verdicts = Object.fromEntries(ARMS.slice(1).map((arm) => [arm, judge(results, arm)]));
  for (const [arm, v] of Object.entries(verdicts)) {
    if (v) {
      console.log(
        `\n${arm}: ${v.beats_off ? 'beats off' : 'not shown to beat off'}. ` +
          `${(100 * v.gain).toFixed(1)} points more decisions kept, p = ${v.p.toFixed(3)} ` +
          `(${v.pairs} pairs; the lowest possible is ${v.lowest_possible_p.toFixed(3)}); ` +
          `features work in ${v.works[0]} sessions, ${v.works[1]} with the brief off.`,
      );
    }
  }
  if (rawFile) {
    const raw = { commit: commits[0], model: models[0], verdicts, sessions: results.map(rawSession) };
    fs.writeFileSync(rawFile, `${JSON.stringify(raw, null, 2)}\n`);
    console.log(`\nRaw numbers: ${rawFile}`);
  }
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = { fromRaw, judge, rawSession, signFlipP };
