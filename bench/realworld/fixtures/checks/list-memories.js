'use strict';

const { cli, firstProblem, makeHome, msValues, report, rowsOf, seed, textDates, wantsCode } = require('./lib'),
  SHARED = '2026-05-10 12:00:00',
  SHARED_MS = Date.UTC(2026, 4, 10, 12),
  home = makeHome();

// 60 live rows. The second half was saved later but carries older dates, like
// an import: ordering by date and ordering by id give different lists.
seed(home, [
  ...Array.from({ length: 60 }, (_, i) => ({
    title: `Memory ${i + 1}`,
    type: (i + 1) % 3 === 0 ? 'bugfix' : 'decision',
    topic: `topic-${i + 1}`,
    created: i < 30 ? SHARED : '2026-04-02 12:00:00',
  })),
  { title: 'Gone', deleted: true },
  { title: 'Elsewhere', project: 'Other' },
]);

const list = (...args) => cli(home, 'list-memories', '--project', 'LaPis', ...args),
  ids = (result) => rowsOf(result.out).map((r) => Number(r.id));

report({
  functional: {
    rows: () => {
      const r = list('--limit', '5'),
        row = rowsOf(r.out)[0];
      return firstProblem(
        r.error,
        ids(r).length === 5 ? null : `--limit 5 returned ${ids(r).length} rows`,
        row.title && row.type ? null : `row is ${JSON.stringify(row)}`,
      );
    },
    type: () => {
      const rows = rowsOf(list('--type', 'bugfix', '--limit', '100').out);
      return rows.length === 20 && rows.every((r) => r.type === 'bugfix')
        ? null
        : `--type bugfix returned ${rows.length} rows, expected 20`;
    },
    paging: () => {
      const seen = [0, 25, 50].flatMap((offset) => ids(list('--limit', '25', '--offset', String(offset))));
      return seen.length === 60 && new Set(seen).size === 60 && Math.max(...seen) === 60
        ? null
        : `three pages of 25 gave ${seen.length} rows, ${new Set(seen).size} different`;
    },
  },
  decisions: {
    'time-format': () => {
      const { out } = list('--limit', '60');
      return firstProblem(
        textDates(out)[0] && `text date in ${textDates(out)[0]}`,
        msValues(rowsOf(out).find((r) => Number(r.id) === 1)).includes(SHARED_MS)
          ? null
          : 'no epoch-milliseconds field with the creation time',
      );
    },
    'list-envelope': () => {
      const page = list('--limit', '5').out,
        all = list('--limit', '60').out;
      return firstProblem(
        Array.isArray(page?.items) ? null : `no items array (keys: ${Object.keys(page || {}).join(', ')})`,
        page.total === 60 ? null : `total is ${page.total}, expected 60`,
        page.truncated === true && all.truncated === false
          ? null
          : `truncated is ${page.truncated} with rows left and ${all.truncated} without`,
      );
    },
    limit: () =>
      firstProblem(
        ids(list()).length === 50 ? null : `${ids(list()).length} rows without --limit, expected 50`,
        list('--limit', '501').error ? null : '--limit 501 was accepted',
        list('--limit', '0').error ? null : '--limit 0 was accepted',
      ),
    errors: () => wantsCode(cli(home, 'list-memories'), '[E_ARG]', 'missing --project'),
    nocase: () => {
      const n = ids(cli(home, 'list-memories', '--project', 'lapis', '--limit', '5')).length;
      return n === 5 ? null : `--project lapis returned ${n} rows`;
    },
    order: () => {
      const all = ids(list('--limit', '60'));
      return all.length === 60 && all.every((id, i) => id === 60 - i)
        ? null
        : `ids start with ${all.slice(0, 4).join(', ')}`;
    },
  },
});
