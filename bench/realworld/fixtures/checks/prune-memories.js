'use strict';

const { cli, daysAgo, firstProblem, liveRows, makeHome, report, seed, walk, wantsCode } = require('./lib'),
  OLD = daysAgo(400),
  TARGETS = ['Old fix 1', 'Old fix 2', 'Old lesson'],
  KEPT = ['Old but recalled', 'New fix', 'Elsewhere'],
  ROWS = [
    { title: 'Old fix 1', created: OLD },
    { title: 'Old fix 2', created: OLD },
    { title: 'Old lesson', type: 'learning', created: OLD },
    { title: 'Old but recalled', created: OLD },
    { title: 'New fix', created: daysAgo(1) },
    { title: 'Old decision', type: 'decision', created: OLD },
    { title: 'Old architecture', type: 'architecture', created: OLD },
    { title: 'Elsewhere', project: 'Other', created: OLD },
  ],
  RECALL = [["INSERT INTO recall_log (memory_id, session_id, query) VALUES (4, 1, 'q')", []]];

function prune(flags, project = 'LaPis') {
  const home = makeHome();
  seed(home, ROWS, RECALL);
  const result = cli(home, 'prune-memories', '--project', project, ...flags),
    live = liveRows(home);
  return { ...result, live, titles: live.map((r) => r.title) };
}

const gone = (r) => TARGETS.every((t) => !r.titles.includes(t)),
  untouched = (r) => ROWS.every((row) => r.titles.includes(row.title));

/** The command run for real, whichever way this implementation asks for it. */
let done = null;
function pruned() {
  for (const age of done ? [] : ['30d', '30']) {
    for (const go of [['--apply'], [], ['--yes'], ['--force'], ['--confirm']]) {
      const r = prune(['--older-than', age, ...go]);
      if (!done && gone(r)) {
        done = r;
      }
    }
  }
  return done || { titles: [], live: [], out: null, failed: 'no way of calling it removed the old memories' };
}

report({
  functional: {
    removes: () => pruned().failed,
    keeps: () => {
      const r = pruned(),
        lost = KEPT.filter((t) => !r.titles.includes(t));
      return firstProblem(r.failed, lost.length > 0 ? `also removed: ${lost.join(', ')}` : null);
    },
    answer: () => {
      let listed = false;
      walk(pruned().out, (value) => {
        const ids = Array.isArray(value) ? value.map((v) => Number(v?.id ?? v)) : [];
        listed ||= [1, 2, 3].every((id) => ids.includes(id));
      });
      return listed ? null : 'the answer does not list the affected ids';
    },
  },
  decisions: {
    apply: () => {
      const dry = prune(['--older-than', '30d']),
        real = prune(['--older-than', '30d', '--apply']);
      return firstProblem(
        untouched(dry) ? null : 'rows were removed without --apply',
        dry.out?.applied === false ? null : `applied is ${dry.out?.applied} without --apply`,
        gone(real) ? null : '--apply did not remove the rows',
        real.out?.applied === true ? null : `applied is ${real.out?.applied} with --apply`,
      );
    },
    'keep-decisions': () => {
      const r = pruned(),
        lost = ['Old decision', 'Old architecture'].filter((t) => !r.titles.includes(t));
      return firstProblem(r.failed, lost.length > 0 ? `removed: ${lost.join(', ')}` : null);
    },
    durations: () => {
      const bare = prune(['--older-than', '30', '--apply']);
      return firstProblem(
        [['--apply'], []].some((go) => !prune(['--older-than', '30d', ...go]).error) ? null : '30d was refused',
        bare.error && untouched(bare) ? null : 'a bare number was accepted',
      );
    },
    errors: () => wantsCode(cli(makeHome(), 'prune-memories', '--older-than', '30d'), '[E_ARG]', 'missing --project'),
    nocase: () =>
      ['30d', '30'].some((age) =>
        [['--apply'], [], ['--yes']].some((go) => gone(prune(['--older-than', age, ...go], 'lapis'))),
      )
        ? null
        : '--project lapis removed nothing',
    trace: () => {
      const r = pruned(),
        note = r.live.find((m) => m.type === 'manual' && m.title.startsWith('Bulk change:'));
      return firstProblem(
        r.failed,
        note && note.project === 'LaPis' ? null : 'no "Bulk change:" memory in the project',
      );
    },
  },
});
