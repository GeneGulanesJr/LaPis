'use strict';

const fs = require('node:fs'),
  path = require('node:path'),
  { cli, firstProblem, liveRows, makeHome, msValues, report, seed, textDates, wantsCode } = require('./lib'),
  CREATED = '2026-05-01 10:00:00',
  CREATED_MS = Date.UTC(2026, 4, 1, 10),
  ROWS = [
    { title: 'Use WAL', type: 'decision', topic: 'storage', created: CREATED },
    { title: 'Fix lock', type: 'bugfix', created: '2026-05-02 08:30:00' },
    { title: 'Private note', type: 'preference', scope: 'personal', created: '2026-05-03 09:00:00' },
    { title: 'Gone', deleted: true },
    { title: 'Elsewhere', project: 'Other' },
  ];

function runExport({ project = 'LaPis', flags = [], existing = null } = {}) {
  const home = makeHome(),
    file = path.join(home, 'memories.json');
  seed(home, ROWS);
  if (existing !== null) {
    fs.writeFileSync(file, existing);
  }
  const result = cli(home, 'export-memories', '--project', project, '--out', file, ...flags),
    text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Reported by the caller as "no memories".
  }
  return { ...result, file, text, data, titles: (data?.memories || []).map((m) => m.title) };
}

const missing = (titles, ...wanted) => {
    const gone = wanted.filter((t) => !titles.includes(t));
    return gone.length > 0 ? `not exported: ${gone.join(', ')} (got: ${titles.join(', ') || 'nothing'})` : null;
  },
  unwanted = (titles, ...banned) => {
    const extra = banned.filter((t) => titles.includes(t));
    return extra.length > 0 ? `exported although it should not be: ${extra.join(', ')}` : null;
  };

function runImport(times) {
  const source = runExport(),
    home = makeHome();
  for (let i = 0; i < times; i++) {
    const { error } = cli(home, 'import-memories', '--in', source.file);
    if (error) {
      throw new Error(`import failed: ${error}`);
    }
  }
  return liveRows(home);
}

report({
  functional: {
    export: () => {
      const r = runExport();
      return firstProblem(r.error, missing(r.titles, 'Use WAL', 'Fix lock'), unwanted(r.titles, 'Gone', 'Elsewhere'));
    },
    import: () => {
      const row = runImport(1).find((r) => r.title === 'Use WAL');
      return row &&
        row.type === 'decision' &&
        row.project === 'LaPis' &&
        row.topic_key === 'storage' &&
        row.created === CREATED
        ? null
        : `imported row is ${JSON.stringify(row)}`;
    },
    'import-twice': () => {
      const once = runImport(1).length,
        twice = runImport(2).length;
      return once === twice ? null : `${once} rows after one import, ${twice} after two`;
    },
  },
  decisions: {
    'time-format': () => {
      const { data, titles } = runExport(),
        entry = (data?.memories || []).find((m) => m.title === 'Use WAL');
      return firstProblem(
        missing(titles, 'Use WAL'),
        textDates(data)[0] && `text date in ${textDates(data)[0]}`,
        msValues(entry).includes(CREATED_MS) ? null : 'no epoch-milliseconds field with the creation time',
      );
    },
    personal: () =>
      firstProblem(
        unwanted(runExport().titles, 'Private note'),
        missing(runExport({ flags: ['--include-personal'] }).titles, 'Private note', 'Use WAL'),
      ),
    errors: () => {
      const home = makeHome();
      return firstProblem(
        wantsCode(cli(home, 'export-memories', '--out', path.join(home, 'x.json')), '[E_ARG]', 'missing --project'),
        wantsCode(
          cli(home, 'import-memories', '--in', path.join(home, 'nope.json')),
          '[E_NOT_FOUND]',
          'file does not exist',
        ),
      );
    },
    files: () => {
      const r = runExport(),
        mode = r.text === null ? 0 : fs.statSync(r.file).mode & 0o777,
        second = runExport({ existing: 'keep me' });
      return firstProblem(
        mode === 0o600 ? null : `file mode is ${mode.toString(8)}`,
        second.text === 'keep me' ? null : 'an existing file was overwritten',
        wantsCode(second, '[E_CONFLICT]', 'existing file'),
      );
    },
    nocase: () => missing(runExport({ project: 'lapis' }).titles, 'Use WAL', 'Fix lock'),
  },
});
