// P2: one-shot retrieval — a single call carries enough to act on.
//  - memory-search returns `content` (capped to search.content_chars) beside `snippet`
//  - FTS term cap is config-driven (8, was 5) and the candidate pool is reported
//  - doc search returns a `snippet`, honors `top`, has a section-content read path
//    and no longer penalizes sections over 3000 chars
//  - the code-search formatter honors `top` and prints "… (+N more)"
import { formatCodeResult } from '../extensions/memory-layer/tools/format-code-result.ts';
import { formatDocResult } from '../extensions/memory-layer/tools/format-doc-result.ts';

const db = require('../db'),
  memorySearch = require('../src/memory-domain/search'),
  docAnalytics = require('../src/doc-index/analytics.js'),
  { DEFAULTS } = require('../config');

describe('memory-search returns content', () => {
  beforeEach(() => {
    db.ensureDb();
  });

  const save = (title, content) => {
    db.sqlRun('INSERT INTO observations (session_id, title, content, type, project, scope) VALUES (1, ?, ?, ?, ?, ?)', [
      title,
      content,
      'decision',
      'p2proj',
      'project',
    ]);
    return db.sqlJson('SELECT MAX(id) AS id FROM observations')[0].id;
  };

  test('a hit carries its content (truncated to search.content_chars) and its snippet', () => {
    const body = '**What**: ' + 'detail '.repeat(400),
      id = save('unique-retrieval-marker', body),
      res = memorySearch.search(db, { query: 'unique-retrieval-marker', project: 'p2proj', limit: '5' }),
      hit = res.results.find((r) => r.id === id);

    expect(hit).toBeTruthy();
    expect(hit.content).toBeTruthy();
    expect(hit.content.length).toBe(DEFAULTS.search.content_chars);
    expect(hit.content.endsWith('…')).toBe(true);
    expect(hit.snippet).toBeDefined();
    // pool telemetry
    expect(res.search_max_rows).toBe(DEFAULTS.context.search_max_rows);
    expect(res.capped).toBe(false);
    expect(typeof res.candidates).toBe('number');
  });

  test('short content is returned whole', () => {
    const id = save('short-retrieval-marker', '**What**: small body'),
      res = memorySearch.search(db, { query: 'short-retrieval-marker', project: 'p2proj', limit: '5' }),
      hit = res.results.find((r) => r.id === id);
    expect(hit.content).toBe('**What**: small body');
  });

  test('the FTS term cap comes from config (8, not 5)', () => {
    // 8 terms survive; the 9th onward is dropped.
    const query = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet',
      terms = memorySearch._extractFtsTerms(query).split(' ');
    expect(terms).toHaveLength(DEFAULTS.search.fts_terms);
    expect(terms).toEqual(['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel']);
  });
});

describe('doc search snippet + top + answerability', () => {
  const DDL = `
    CREATE TABLE IF NOT EXISTS doc_repos (id INTEGER PRIMARY KEY, name TEXT UNIQUE, path TEXT);
    CREATE TABLE IF NOT EXISTS doc_files (id INTEGER PRIMARY KEY, repo_id INTEGER, path TEXT);
    CREATE TABLE IF NOT EXISTS doc_sections (
      id INTEGER PRIMARY KEY, file_id INTEGER, repo_id INTEGER, title TEXT, level INTEGER,
      role TEXT, tags TEXT, content TEXT, content_hash TEXT, byte_start INTEGER, parent_id INTEGER
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS doc_sections_fts USING fts5(content, content=doc_sections, content_rowid=id);
  `;

  function makeDb(sectionCount) {
    const Database = require('better-sqlite3'),
      mem = new Database(':memory:');
    mem.exec(DDL);
    mem.prepare('INSERT INTO doc_repos (id, name, path) VALUES (1, ?, ?)').run('docs', '/repo/docs');
    mem.prepare('INSERT INTO doc_files (id, repo_id, path) VALUES (1, 1, ?)').run('docs/guide.md');
    for (let i = 1; i <= sectionCount; i++) {
      mem
        .prepare(
          `INSERT INTO doc_sections (id, file_id, repo_id, title, level, role, tags, content, content_hash, byte_start)
           VALUES (?, 1, 1, ?, 2, 'how_to', '', ?, ?, ?)`,
        )
        .run(i, `Section ${i} uniquedocmarker`, `uniquedocmarker content ${i} `.repeat(400), `h${i}`, i * 10);
    }
    mem.exec("INSERT INTO doc_sections_fts(doc_sections_fts) VALUES('rebuild')");
    return mem;
  }

  test('results keep a snippet and honor top; long sections are not penalized', () => {
    const mem = makeDb(25),
      res = docAnalytics.searchDocs(mem, 1, 'uniquedocmarker', { top: 3 });
    expect(res.results).toHaveLength(3);
    for (const r of res.results) {
      expect(r.snippet).toBeTruthy();
      expect(r.snippet.length).toBeLessThanOrEqual(240);
      expect(r.content).toBeUndefined();
    }
    // >3000-char sections used to score 0.1 instead of 0.2 on length; the best
    // answerability a long how_to section can reach is unchanged by its length.
    expect(res.results[0].answerability).toBeGreaterThan(0.5);
  });

  test('opts.content returns the body (capped to search.content_chars)', () => {
    const mem = makeDb(2),
      res = docAnalytics.searchDocs(mem, 1, 'uniquedocmarker', { content: true, limit: 1 });
    expect(res.results[0].content).toBeTruthy();
    expect(res.results[0].content.length).toBe(DEFAULTS.search.content_chars);
  });

  test('getSectionContent reads one section body', () => {
    const mem = makeDb(2),
      one = docAnalytics.getSectionContent(mem, 1, 1, { limit: 50 });
    expect(one).toMatchObject({ id: 1, file_path: 'docs/guide.md' });
    expect(one.content.length).toBe(50);
    expect(one.truncated).toBe(true);
    expect(docAnalytics.getSectionContent(mem, 1, 999).error).toBeTruthy();
  });

  test('the doc formatter renders snippets and section content', () => {
    const search = formatDocResult('search', {
        query: 'x',
        results: [{ role: 'how_to', level: 2, title: 'Setup', file_path: 'docs/a.md', snippet: 'run the thing' }],
      }),
      section = formatDocResult('section', {
        id: 4,
        title: 'Setup',
        level: 2,
        file_path: 'docs/a.md',
        content: 'full body here',
        truncated: true,
      });
    expect(search).toContain('run the thing');
    expect(section).toContain('full body here');
    expect(section).toContain('truncated');
  });
});

describe('code search formatter honors top', () => {
  const results = Array.from({ length: 20 }, (_, i) => ({
    symbol: `fn${i}`,
    file: 'src/a.js',
    line: i + 1,
    signature: `function fn${i}(${'x'.repeat(300)})`,
    snippet: 'y'.repeat(400),
  }));

  test('renders exactly `top` entries and marks the rest', () => {
    const out = formatCodeResult('search', { query: 'fn', top: 5, results });
    expect(out).toContain('1. fn0 (src/a.js:1)');
    expect(out).toContain('5. fn4 (src/a.js:5)');
    expect(out).not.toContain('6. fn5');
    expect(out).toContain('… (+15 more)');
  });

  test('renders every result when top covers them (no silent slice at 10)', () => {
    const out = formatCodeResult('search', { query: 'fn', top: 20, results });
    expect(out).toContain('20. fn19');
    expect(out).not.toContain('… (+');
  });

  test('signature and snippet clamps are raised', () => {
    const out = formatCodeResult('search', { query: 'fn', top: 1, results });
    // Signatures are no longer cut at 90 chars, snippets no longer at 140.
    expect(out).toContain(`function fn0(${'x'.repeat(180)}`);
    expect(out).toContain('y'.repeat(290));
  });

  test('without a top, all results render (no hard-coded 10 slice)', () => {
    const out = formatCodeResult('search', { query: 'fn', results });
    expect(out).toContain('20. fn19');
  });
});

describe('preflight / coding-context defaults', () => {
  test('preflight DEFAULT_LIMITS are 12/8/5 with a 200 ceiling', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'agent-intel', 'preflight.js'),
      'utf8',
    );
    expect(src).toMatch(/code:\s*12/);
    expect(src).toMatch(/memory:\s*8/);
    expect(src).toMatch(/docs:\s*5/);
    expect(src).toMatch(/LIMIT_CEILING\s*=\s*200/);
    expect(src).not.toMatch(/1,\s*\n?\s*25,?\s*\n?\s*\)/);
  });

  test('coding-context DEFAULT_TOP is 25 with a 200 ceiling', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'code-analysis', 'coding-context.js'),
      'utf8',
    );
    expect(src).toMatch(/DEFAULT_TOP\s*=\s*25/);
    expect(src).toMatch(/clampInt\(opts\.top, DEFAULT_TOP, 1, 200\)/);
    expect(src).not.toMatch(/result\.files\.slice\(0, 10\)/);
  });

  test('agentPack no longer re-slices compact_context', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'agent-intel', 'preflight.js'),
      'utf8',
    );
    expect(src).not.toMatch(/related_files: result\.related_files\.slice\(0, 8\)/);
    expect(src).not.toMatch(/relevant_docs: result\.relevant_docs\.slice\(0, 5\)/);
  });
});
