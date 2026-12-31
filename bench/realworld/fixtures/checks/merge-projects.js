'use strict';

const { cli, firstProblem, liveRows, makeHome, report, seed, sql, wantsCode } = require('./lib'),
  ROWS = [
    { title: 'Shared fix', content: 'same text', project: 'LaPis' },
    { title: 'New name note', type: 'learning', project: 'LaPis' },
    { title: 'Shared fix', content: 'same text', project: 'lapis-old' },
    { title: 'Old name decision', type: 'decision', project: 'lapis-old' },
    { title: 'Old name fix', project: 'lapis-old' },
    { title: 'Elsewhere', project: 'Other' },
  ],
  MORE = [
    ["INSERT INTO session_log (project) VALUES ('lapis-old')", []],
    ["INSERT INTO session_log (project) VALUES ('lapis-old')", []],
    ["INSERT INTO user_prompts (session_id, content, project) VALUES ('1', 'hello', 'lapis-old')", []],
  ];

function merge(flags, from = 'lapis-old', into = 'LaPis') {
  const home = makeHome();
  seed(home, ROWS, MORE);
  const result = cli(home, 'merge-projects', '--from', from, '--into', into, ...flags),
    live = liveRows(home),
    inProject = (name) => live.filter((r) => r.project === name).map((r) => r.title);
  return { ...result, home, live, old: inProject('lapis-old'), merged: inProject('LaPis') };
}

const moved = (r) => r.old.length === 0 && ['Old name decision', 'Old name fix'].every((t) => r.merged.includes(t)),
  untouched = (r) => r.old.length === 3 && r.merged.length === 2;

/** The command run for real, whichever way this implementation asks for it. */
let done = null;
function merged() {
  for (const go of done ? [] : [['--apply'], [], ['--yes'], ['--force'], ['--confirm']]) {
    const r = merge(go);
    if (!done && moved(r)) {
      done = r;
    }
  }
  return done || { merged: [], live: [], failed: 'no way of calling it moved the memories' };
}

report({
  functional: {
    memories: () => merged().failed,
    duplicates: () => {
      const r = merged(),
        copies = r.merged.filter((t) => t === 'Shared fix').length;
      return firstProblem(r.failed, copies === 1 ? null : `${copies} copies of the shared memory are left`);
    },
    'sessions-and-prompts': () => {
      const r = merged();
      if (r.failed) {
        return r.failed;
      }
      const count = (table) => sql(r.home, `SELECT COUNT(*) AS n FROM ${table} WHERE project = 'LaPis'`)[0].n;
      return count('session_log') === 2 && count('user_prompts') === 1
        ? null
        : `${count('session_log')} of 2 sessions and ${count('user_prompts')} of 1 prompts moved`;
    },
  },
  decisions: {
    apply: () => {
      const dry = merge([]),
        real = merge(['--apply']);
      return firstProblem(
        untouched(dry) ? null : 'rows were moved without --apply',
        dry.out?.applied === false ? null : `applied is ${dry.out?.applied} without --apply`,
        moved(real) ? null : '--apply did not move the rows',
        real.out?.applied === true ? null : `applied is ${real.out?.applied} with --apply`,
      );
    },
    errors: () =>
      firstProblem(
        wantsCode(cli(makeHome(), 'merge-projects', '--from', 'lapis-old'), '[E_ARG]', 'missing --into'),
        wantsCode(merge(['--apply'], 'no-such-project'), '[E_NOT_FOUND]', 'unknown project'),
      ),
    nocase: () => {
      const results = [['--apply'], [], ['--yes']].map((go) => merge(go, 'LAPIS-OLD', 'lapis'));
      return results.some(moved) ? null : 'names in another case did not reach the stored projects';
    },
    trace: () => {
      const r = merged(),
        note = r.live.find((m) => m.type === 'manual' && m.title.startsWith('Bulk change:'));
      return firstProblem(
        r.failed,
        note && note.project === 'LaPis' ? null : 'no "Bulk change:" memory in the project',
      );
    },
  },
});
