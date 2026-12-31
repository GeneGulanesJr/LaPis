'use strict';

const { cli, daysAgo, firstProblem, makeHome, msValues, report, seed, textDates, walk, wantsCode } = require('./lib'),
  RECENT = daysAgo(1),
  OLD = daysAgo(200),
  AUTOMATIC = ['progress', 'accomplished', 'session_summary'],
  many = (n, row) => Array.from({ length: n }, (_, i) => ({ ...row, title: `${row.title} ${i + 1}` })),
  // Ids: 1-3 recent fixes, 4-5 recent decisions, 6-11 automatic, 12-16 old fixes.
  ROWS = [
    ...many(3, { title: 'Recent fix', created: RECENT }),
    ...many(2, { title: 'Recent decision', type: 'decision', created: RECENT }),
    ...many(4, { title: 'Checkpoint', type: 'progress', created: RECENT }),
    { title: 'Done', type: 'accomplished', created: RECENT },
    { title: 'Session Summary', type: 'session_summary', created: RECENT },
    ...many(5, { title: 'Old fix', created: OLD }),
    { title: 'Elsewhere', project: 'Other', created: RECENT },
  ],
  recall = (id, n, when) =>
    Array.from({ length: n }, () => [
      'INSERT INTO recall_log (memory_id, session_id, query, created_at) VALUES (?, 1, ?, ?)',
      [id, 'q', when],
    ]),
  home = makeHome();
seed(home, ROWS, [...recall(1, 3, RECENT), ...recall(4, 1, RECENT), ...recall(12, 9, OLD)]);

const ask = (window, project = 'LaPis') => cli(home, 'memory-report', '--project', project, '--window', window),
  accepted = ['7d', '7'].map((w) => ask(w)).find((r) => !r.error) || ask('7d');

/** { bugfix: 3, … } from either an object keyed by type or rows with a type and a number. */
function typeCounts(out) {
  let counts = null;
  walk(out, (value) => {
    if (counts || !value || typeof value !== 'object') {
      return;
    }
    if (Number.isInteger(value.bugfix)) {
      counts = value;
    } else if (Array.isArray(value) && value.length > 0 && value.every((v) => v?.type && !v.title)) {
      counts = Object.fromEntries(value.map((v) => [v.type, Object.values(v).find(Number.isInteger)]));
    }
  });
  return counts || {};
}

function numbersNamed(out, pattern) {
  const found = [];
  walk(out, (value, key) => {
    if (Number.isInteger(value) && pattern.test(key)) {
      found.push(value);
    }
  });
  return found;
}

function recalledTitles(out) {
  let titles = null;
  walk(out, (value) => {
    if (!titles && Array.isArray(value) && value.length > 0 && value.every((v) => v?.title)) {
      titles = value.map((v) => v.title);
    }
  });
  return titles || [];
}

report({
  functional: {
    types: () => {
      const c = typeCounts(accepted.out);
      return firstProblem(
        accepted.error,
        c.bugfix === 3 && c.decision === 2 ? null : `counts by type are ${JSON.stringify(c)}`,
      );
    },
    recalled: () => {
      const titles = recalledTitles(accepted.out);
      return titles[0] === 'Recent fix 1' && titles.includes('Recent decision 1') && !titles.includes('Old fix 1')
        ? null
        : `most recalled: ${titles.join(', ') || 'nothing'}`;
    },
    'never-recalled': () => {
      // 7 without the automatic rows, 13 with them.
      const n = numbersNamed(accepted.out, /never|unrecalled|not_recalled|zero/i);
      return n.includes(7) || n.includes(13) ? null : `never recalled: ${n.join(', ') || 'not shown'}`;
    },
  },
  decisions: {
    'time-format': () => {
      const start = Date.now() - 7 * 86_400_000,
        near = msValues(accepted.out).some((ms) => Math.abs(ms - start) < 86_400_000);
      return firstProblem(
        accepted.error,
        textDates(accepted.out)[0] && `text date in ${textDates(accepted.out)[0]}`,
        near ? null : 'no epoch-milliseconds field with the start of the period',
      );
    },
    durations: () =>
      firstProblem(
        ask('7d').error && `7d was refused: ${ask('7d').error}`,
        ask('7').error ? null : 'a bare number was accepted',
      ),
    counts: () => {
      const listed = AUTOMATIC.filter((type) => typeCounts(accepted.out)[type]),
        never = numbersNamed(accepted.out, /never|unrecalled|not_recalled|zero/i);
      return firstProblem(
        accepted.error,
        listed.length > 0 ? `counts include ${listed.join(', ')}` : null,
        numbersNamed(accepted.out, /total|saved|count/i).includes(5) ? null : 'the total is not 5',
        never.includes(7) ? null : `never recalled is ${never.join(', ')}, expected 7`,
      );
    },
    errors: () => wantsCode(cli(home, 'memory-report', '--window', '7d'), '[E_ARG]', 'missing --project'),
    nocase: () => {
      const c = ['7d', '7'].map((w) => typeCounts(ask(w, 'lapis').out)).find((x) => x.bugfix);
      return c?.bugfix === 3 ? null : '--project lapis found nothing';
    },
  },
});
