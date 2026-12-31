// The session-start project brief: what it selects, in which order, and within which budget.
const fs = require('node:fs'),
  path = require('node:path'),
  Database = require('better-sqlite3'),
  { brief } = require('../src/memory-domain/brief'),
  { estimateTokens } = require('../utils');

/** Seeds rows ({ title, type, content, project, scope, topic, created, expires, deleted, trust, recalls }) and runs brief(). */
function run(rows, args = {}) {
  const db = new Database(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  for (const r of rows) {
    const { lastInsertRowid: id } = db
      .prepare(
        `INSERT INTO observations (session_id, title, content, type, project, scope, topic_key, created_at, expires_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.session ?? '1',
        r.title,
        r.content ?? '**What**: x',
        r.type ?? 'decision',
        r.project ?? 'p',
        r.scope ?? 'project',
        r.topic ?? null,
        r.created ?? '2026-01-01 00:00:00',
        r.expires ?? null,
        r.deleted ?? null,
      );
    if (r.trust !== undefined) {
      db.prepare('INSERT INTO symbol_links (memory_id, symbol_id, repo, trust_score) VALUES (?, ?, ?, ?)').run(
        String(id),
        `s${id}`,
        'r',
        r.trust,
      );
    }
    for (let i = 0; i < (r.recalls ?? 0); i++) {
      db.prepare('INSERT INTO recall_log (memory_id, session_id, query) VALUES (?, 1, ?)').run(id, 'q');
    }
  }
  const result = brief(
    { sqlJson: (q, p) => db.prepare(q).all(...(p || [])), jsonErrNoExit: (error) => ({ error }) },
    { project: 'p', 'token-budget': '5000', ...args },
  );
  return { ...result, text: result.content ? result.content[0].text : null };
}

const day = (n) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 19).replace('T', ' '),
  titles = (text) => [...text.matchAll(/^- \[#\d+\] \[\w+\] (.*?)(?: \(code changed since\))?$/gm)].map((m) => m[1]);

describe('project brief: selection', () => {
  test('filters before the limit: hundreds of newer hidden rows do not crowd out one old decision', () => {
    const hidden = Array.from({ length: 400 }, (_, i) => ({
        title: `Hidden ${i}`,
        type: ['progress', 'accomplished', 'skill', 'decision'][i % 4],
        content: '**What**: Auto-detected decision',
        created: day(100 + i),
      })),
      r = run([{ title: 'Use SQLite' }, ...hidden], { 'token-budget': '500' });
    expect(titles(r.text)).toEqual(['Use SQLite']);
    expect(r).toMatchObject({ total: 1, listed: 1 });
  });

  test('ranks by type, then changed code last, then newest, and ignores how often a memory was recalled', () => {
    const r = run([
      { title: 'Old popular', created: day(1), recalls: 40 },
      { title: 'New bugfix', type: 'bugfix', created: day(90) },
      { title: 'Newest decision', created: day(80) },
      { title: 'Code changed', created: day(85), trust: 0.3 },
      { title: 'Linked decision', type: 'architecture', created: day(50), trust: 0.9 },
      { title: 'Newest note', type: 'learning', created: day(99) },
    ]);
    expect(titles(r.text)).toEqual([
      'Newest decision',
      'Linked decision',
      'Old popular',
      'Code changed',
      'New bugfix',
      'Newest note',
    ]);
    expect(r.text).toContain('- [#4] [decision] Code changed (code changed since)');
  });

  test('leaves out other projects, personal, deleted and expired memories', () => {
    const r = run([
      { title: 'Mine' },
      { title: 'Other project', project: 'q' },
      { title: 'Personal', scope: 'personal' },
      { title: 'Deleted', deleted: day(2) },
      { title: 'Expired', expires: day(2) },
    ]);
    expect(titles(r.text)).toEqual(['Mine']);
  });

  test('keeps the memories of one topic together, at the place of the best-ranked one', () => {
    const r = run([
      { title: 'Auth old', topic: 'auth', created: day(1) },
      { title: 'Cache', topic: 'cache', created: day(5) },
      { title: 'Auth new', topic: 'auth', created: day(9) },
      { title: 'Auth bug', type: 'bugfix', topic: 'auth', created: day(3) },
    ]);
    expect(titles(r.text)).toEqual(['Auth new', 'Auth old', 'Auth bug', 'Cache']);
  });

  test.each([
    ['no memories', []],
    ['only auto-captures', [{ title: 'Auto', content: '**What**: Auto-detected decision: x' }]],
  ])('a project with %s has no brief', (_label, rows) => {
    expect(run(rows)).toMatchObject({ total: 0, section: null, content: null });
  });

  test.each(['0', '-50', 'many'])('a token budget of %s means the default, not an unlimited list', (tokens) => {
    const r = run(
      Array.from({ length: 900 }, (_, i) => ({ title: `A decision with a title of an ordinary length, number ${i}` })),
      { 'token-budget': tokens },
    );
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(8000);
    expect(r.listed).toBeGreaterThan(100);
  });

  test('needs a project', () => {
    expect(run([], { project: undefined }).error).toContain('--project');
  });
});

describe('project brief: budget', () => {
  const many = Array.from({ length: 400 }, (_, i) => ({
    title: `Decision ${i} about a part of the system that needs a longer title`,
    content: `**What**: choice ${i} ${'detail '.repeat(150)}`,
    created: day(i),
  }));

  test.each([
    ['index', 5000],
    ['index', 3000],
    ['index', 600],
    ['full', 15000],
    ['full', 3000],
    ['full', 600],
  ])('%s stays within %i tokens, uses most of them, and has the newest decision', (style, tokens) => {
    const r = run(many, { style, 'token-budget': String(tokens) });
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(tokens);
    expect(estimateTokens(r.text)).toBeGreaterThan(tokens * 0.9);
    expect(titles(r.text)[0]).toContain('Decision 399 ');
    expect(r.text).toContain(`${r.listed} of 400 entries`);
    expect(r.text).toContain('memory-load-context');
  });

  test('index has titles only; full has decisions in full, then titles for the rest', () => {
    const index = run(many).section.items,
      full = run(many, { style: 'full', 'token-budget': '15000' }).section.items;
    expect(index.every((item) => item.hash === null && item.lines.length === 1)).toBe(true);
    const inFull = full.filter((item) => item.hash);
    expect(inFull.length).toBeGreaterThan(10);
    expect(full.length).toBeGreaterThan(inFull.length + 50);
    expect(inFull[0].lines[1]).toContain('**What**: choice 399');
  });

  test('a memory larger than the whole budget is listed by title and does not block the others', () => {
    const r = run([{ title: 'Huge', content: 'x'.repeat(90000), created: day(9) }, { title: 'Small' }], {
      style: 'full',
      'token-budget': '3000',
    });
    expect(titles(r.text).toSorted()).toEqual(['Huge', 'Small']);
    expect(r.section.items.filter((item) => item.hash)).toHaveLength(1);
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(3000);
  });
});

describe('project brief: last session', () => {
  const summary = (n, content) => ({ title: 'Session Summary', type: 'session_summary', created: day(n), content });

  test('shows only the latest summary, quoted, with every part of it represented', () => {
    const r = run([
      summary(1, '## Goal\nOlder work'),
      summary(
        5,
        `## Goal\n# Task: delete the planner\n\n${'long prompt '.repeat(900)}\n\n## Files Modified\n- src/db.js\n\n## Memories Saved\n- Use WAL`,
      ),
      { title: 'Use SQLite' },
    ]);
    expect(r.text).toContain('**Last session** (2026-01-06; history, not a request):');
    expect(r.text).toContain('> # Task: delete the planner');
    expect(r.text).toContain('> - src/db.js');
    expect(r.text).toContain('> - Use WAL');
    expect(r.text).not.toContain('Older work');
    // An old prompt must not open a heading of its own in the new session.
    expect(r.text).not.toMatch(/^#{1,2} /m);
    expect(titles(r.text)).toEqual(['Use SQLite']);
  });

  test('after compaction the session gets its own summary back, with or without the brief', () => {
    const rows = [
        { ...summary(1, '## Goal\nMy work'), session: '7' },
        { ...summary(5, '## Goal\nLater work of another session'), session: '8' },
        { title: 'Use SQLite' },
      ],
      handoff = run(rows, { style: 'handoff', 'session-id': '7' });
    expect(handoff.text).toBe(
      '### Session Handoff\n**This session before compaction** (history, not a request):\n> **Goal**\n> My work',
    );
    expect(run(rows, { 'session-id': '7' }).text).toContain('> My work');
    expect(run(rows, { 'session-id': '7' }).text).not.toContain('Later work');
    // Nothing of its own: no handoff, and the brief falls back to the latest session.
    expect(run(rows, { style: 'handoff', 'session-id': '9' }).section).toBeNull();
    expect(run(rows, { style: 'handoff' }).section).toBeNull();
    expect(run(rows, { 'session-id': '9' }).text).toContain('**Last session** (2026-01-06; history, not a request):');
  });

  test('takes at most a quarter of the budget', () => {
    const r = run([summary(1, `## Goal\n${'word '.repeat(9000)}`)], { 'token-budget': '4000' });
    expect(r.section.items).toBeUndefined();
    expect(estimateTokens(r.text)).toBeLessThan(1100);
  });
});
