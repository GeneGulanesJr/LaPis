const { rankObservations, search: _search, related, symbolCluster } = require('../src/memory-domain/search');

describe('services/search: rankObservations', () => {
  it('should rank decisions higher than session summaries', () => {
    const rows = [
        {
          id: 1,
          title: 'Session summary',
          type: 'session_summary',
          created_at: new Date().toISOString().replace('Z', ''),
          trust_score: 0.5,
          recall_count: 0,
          rank: 0,
        },
        {
          id: 2,
          title: 'Important decision',
          type: 'decision',
          created_at: new Date().toISOString().replace('Z', ''),
          trust_score: 0.5,
          recall_count: 0,
          rank: 0,
        },
      ],
      ranked = rankObservations(rows, 'decision'),
      decisionEntry = ranked.find((r) => r.type === 'decision'),
      summaryEntry = ranked.find((r) => r.type === 'session_summary');
    expect(decisionEntry._score).toBeGreaterThan(summaryEntry._score);
  });

  it('should produce valid numeric scores (no NaN)', () => {
    const rows = [
        {
          id: 1,
          title: 'Test observation',
          type: 'decision',
          created_at: new Date().toISOString().replace('Z', ''),
          trust_score: 0.8,
          recall_count: 5,
          rank: 0,
        },
      ],
      ranked = rankObservations(rows, 'test');
    for (const r of ranked) {
      expect(typeof r._score).toBe('number');
      expect(isNaN(r._score)).toBe(false);
    }
  });

  it('should handle empty results', () => {
    const ranked = rankObservations([], 'test');
    expect(ranked).toEqual([]);
  });

  it('should produce sorted results (descending by score)', () => {
    const now = new Date().toISOString().replace('Z', ''),
      rows = [
        {
          id: 1,
          title: 'Old bugfix',
          type: 'bugfix',
          created_at: '2024-01-01T00:00:00',
          trust_score: 0.2,
          recall_count: 0,
          rank: 0,
        },
        {
          id: 2,
          title: 'New decision',
          type: 'decision',
          created_at: now,
          trust_score: 0.9,
          recall_count: 10,
          rank: 0,
        },
        {
          id: 3,
          title: 'Mid discovery',
          type: 'discovery',
          created_at: '2024-06-01T00:00:00',
          trust_score: 0.5,
          recall_count: 2,
          rank: 0,
        },
      ],
      ranked = rankObservations(rows, 'decision');
    for (let i = 1; i < ranked.length; i++) {
      expect(ranked[i - 1]._score).toBeGreaterThanOrEqual(ranked[i]._score);
    }
  });

  it('should compute fts-like score from query words when rank is 0', () => {
    const rows = [
        {
          id: 1,
          title: 'Use SQLite for storage',
          type: 'decision',
          created_at: new Date().toISOString().replace('Z', ''),
          trust_score: 0.5,
          recall_count: 0,
          rank: 0,
        },
      ],
      ranked = rankObservations(rows, 'sqlite storage');
    expect(ranked[0]._score).toBeGreaterThan(0);
  });
});

describe('services/search: related', () => {
  it('should return empty related for observation with no symbol links', () => {
    const deps = {
        sqlJson: vi.fn(() => []),
        jsonErrNoExit: vi.fn((msg) => ({ error: msg })),
      },
      result = related(deps, { id: '42' });
    expect(result.related).toEqual([]);
    expect(result.memory_id).toBe(42);
  });

  it('should return grouped results for observations with symbol links', () => {
    const mockSymbols = [
        { symbol_id: 'sym1', repo: 'repo1' },
        { symbol_id: 'sym2', repo: 'repo2' },
      ],
      mockClusters = [
        {
          symbol_id: 'sym1',
          id: 100,
          title: 'Related memory 1',
          type: 'decision',
          project: 'proj1',
          created_at: '2025-01-01T00:00:00',
        },
        {
          symbol_id: 'sym2',
          id: 101,
          title: 'Related memory 2',
          type: 'bugfix',
          project: 'proj2',
          created_at: '2025-01-01T00:00:00',
        },
      ];
    let callCount = 0;
    const deps = {
        sqlJson: vi.fn(() => {
          callCount++;
          if (callCount === 1) {
            return mockSymbols;
          }
          return mockClusters;
        }),
        jsonErrNoExit: vi.fn((msg) => ({ error: msg })),
      },
      result = related(deps, { id: '1' });
    expect(result.related.length).toBeGreaterThan(0);
    expect(result.related[0].symbol).toBeDefined();
    expect(result.related[0].memories.length).toBeGreaterThan(0);
  });

  it('should require id parameter', () => {
    const deps = {
        sqlJson: vi.fn(),
        jsonErrNoExit: vi.fn((msg) => ({ error: msg })),
      },
      result = related(deps, {});
    expect(result.error).toBeDefined();
  });
});

describe('services/search: symbolCluster', () => {
  it('should require symbol parameter', () => {
    const deps = {
        sqlJson: vi.fn(),
        jsonErrNoExit: vi.fn((msg) => ({ error: msg })),
      },
      result = symbolCluster(deps, {});
    expect(result.error).toBeDefined();
  });

  it('should query with symbol_id filter', () => {
    const mockMemories = [
        {
          id: 1,
          title: 'Memory about symbol',
          type: 'decision',
          project: 'proj',
          scope: null,
          topic_key: null,
          created_at: '2025-01-01T00:00:00',
          trust_score: 0.8,
        },
      ],
      deps = {
        sqlJson: vi.fn(() => mockMemories),
        jsonErrNoExit: vi.fn((msg) => ({ error: msg })),
      },
      result = symbolCluster(deps, { symbol: 'mySymbolId' });
    expect(result.symbol).toBe('mySymbolId');
    expect(result.memories).toEqual(mockMemories);
    expect(deps.sqlJson).toHaveBeenCalledWith(
      expect.stringContaining('symbol_id = ?'),
      expect.arrayContaining(['mySymbolId']),
    );
  });

  it('should filter by repo when provided', () => {
    const deps = {
        sqlJson: vi.fn(() => []),
        jsonErrNoExit: vi.fn((msg) => ({ error: msg })),
      },
      call = (() => {
        symbolCluster(deps, { symbol: 'sym1', repo: 'my-repo' });

        return deps.sqlJson.mock.calls[0];
      })();
    expect(call[0]).toContain('AND sl.repo = ?');
    expect(call[1]).toContain('my-repo');
  });
});

describe('services/search: sanitization regressions', () => {
  it('escapes backslash before LIKE wildcards in fallback search', () => {
    const deps = {
        sqlJson: vi.fn(() => []),
        jsonErrNoExit: vi.fn((msg) => ({ error: msg })),
      },
      result = _search(deps, { query: '50%_off\\' });
    expect(result.error).toBeUndefined();
    const likeCall = deps.sqlJson.mock.calls.find((c) => c[0].includes("LIKE ? ESCAPE '\\'"));
    expect(likeCall).toBeDefined();
    // Backslash escaped first ("\" -> "\\"), then % and _ -> "\%", "\_":
    // a trailing "\" can no longer escape the wildcard markers.
    expect(likeCall[1][0]).toBe('%50\\%\\_off\\\\%');
  });

  it('ranks adversarial path-like text without pathological backtracking', () => {
    // Long single token with no match: quadratic backtracking under the old
    // whole-text pathPattern.test(); bounded token matching keeps it linear.
    const evil = `a/${'b'.repeat(50000)}!`,
      rows = [
        { id: 1, title: evil, type: 'decision', created_at: '2025-01-01T00:00:00', rank: 0 },
        {
          id: 2,
          title: 'see src/utils/readme.md for details',
          type: 'decision',
          created_at: '2025-01-01T00:00:00',
          rank: 0,
        },
      ],
      ranked = rankObservations(rows, 'where file');
    expect(ranked[0].id).toBe(2); // real path still gets the navigation boost
  });
});

describe('services/search: snippet and partial fill (real database)', () => {
  const fs = require('fs'),
    os = require('os'),
    path = require('path'),
    db = require('../db'),
    { insertObservation } = require('../data-access/observations');
  let deps, tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-search-partial-'));
    db.resetDb();
    db.createDb({ db_path: path.join(tempDir, 'memory.db') });
    deps = { sqlJson: db.sqlJson, sqlRun: db.sqlRun, jsonErrNoExit: (msg) => ({ error: msg }) };
  });

  afterEach(() => {
    db.resetDb();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const save = (title, content, type = 'discovery') =>
      insertObservation(deps, {
        sessionId: '1',
        type,
        title,
        content,
        project: 'test',
        scope: 'project',
        topicKey: null,
      })[0].id,
    run = (query, limit) => _search(deps, { query, project: 'test', limit }),
    ids = (result) => result.results.map((r) => r.id);

  it('takes the snippet from the content, not the title', () => {
    save('Zebra title', 'The body explains the zebra migration');
    expect(run('zebra').results[0].snippet).toBe('The body explains the »zebra« migration');
  });

  it('adds close partial matches behind a full one, as pointers without the text', () => {
    const full = save('Note', `alpha beta gamma ${'filler '.repeat(200)}`, 'session_summary'),
      close = save('alpha alpha beta', 'alpha beta beta', 'decision'),
      far = save('gamma', 'gamma gamma gamma', 'decision'),
      log = save('Session', 'alpha beta', 'progress'),
      result = run('alpha beta gamma', '10'),
      [first, second] = result.results;

    expect(ids(result)).toEqual([full, close]);
    expect(second._score).toBeGreaterThan(first._score);
    expect(first.partial).toBeUndefined();
    expect(first.content).toContain('alpha beta gamma');
    expect(second).toMatchObject({ partial: true, snippet: '»alpha« »beta« »beta«' });
    expect(second.content).toBeUndefined();
    expect(result).toMatchObject({ degraded: null, candidates: 2 });
    expect(ids(result)).not.toContain(far);
    expect(ids(result)).not.toContain(log);
    // Asked for by type, a session log counts like any other memory.
    save('Session 2', 'alpha beta gamma', 'progress');
    expect(ids(_search(deps, { query: 'alpha beta gamma', project: 'test', type: 'progress' }))).toContain(log);
    expect(ids(run('alpha beta gamma', '1'))).toHaveLength(1);
  });

  it('does not count a partial match as a recall', () => {
    save('Full', 'alpha beta gamma');
    save('Close', 'alpha beta');
    const session = db.sqlJson("INSERT INTO session_log (project) VALUES ('test') RETURNING id")[0].id;
    expect(_search(deps, { query: 'alpha beta gamma', project: 'test', 'session-id': session }).results).toHaveLength(
      2,
    );
    expect(db.sqlJson('SELECT COUNT(*) AS n FROM recall_log')[0].n).toBe(1);
  });

  it('adds nothing when the AND already has limit hits', () => {
    const one = save('one', 'alpha beta'),
      two = save('two', 'alpha beta'),
      partial = save('three', 'alpha only', 'decision'),
      result = run('alpha beta', '2');

    expect(ids(result).sort()).toEqual([one, two].sort());
    expect(ids(result)).not.toContain(partial);
    expect(result.candidates).toBe(2);
    expect(result.degraded).toBeNull();
  });

  it("reports degraded 'or' only when the AND found nothing and the OR found something", () => {
    save('one', 'alpha only');
    expect(run('alpha beta')).toMatchObject({ degraded: 'or', results: [{ content: 'alpha only' }] });
    expect(run('gamma delta')).toMatchObject({ results: [], degraded: null });
  });

  describe('words outside a to z', () => {
    let latin, greek, russian, vietnamese, digits;

    beforeEach(() => {
      save('sum parsing', 'sum total'); // what "résumé parsing" used to look for
      latin = save('Résumé parsing', 'Größe für die Straße prüfen');
      greek = save('Αναζήτηση', 'Αγνοεί κεφαλαία γράμματα');
      russian = save('Исправить поиск', 'Поиск терял буквы');
      vietnamese = save('Tìm kiếm', 'mất một từ');
      digits = save('Retry', 'HTTP 429 on port 8765');
    });

    it.each([
      ['résumé parsing für Größe', () => latin],
      ['RÉSUMÉ GRÖßE', () => latin],
      ['resume', () => latin],
      ['résumé'.normalize('NFD'), () => latin],
      ['straße', () => latin],
      ['ΑΝΑΖΉΤΗΣΗ', () => greek],
      ['поиск буквы', () => russian],
      ['một', () => vietnamese],
      ['429 8765', () => digits],
      ['"größe" (straße', () => latin],
      ['-größe* NEAR ^straße:', () => latin],
      ['größe AND straße OR NOT +prüfen', () => latin],
    ])('finds %s', (query, expected) => {
      expect(run(query).results[0].id).toBe(expected());
      expect(ids(run(query))).toHaveLength(1);
    });

    it('counts words without their accents for a partial match', () => {
      const partial = save('Resume', 'Große Datei');
      expect(ids(run('résumé größe straße'))).toEqual([latin, partial]);
    });

    // FTS5 sees a whole run of Chinese or Japanese text as one word.
    it('finds a Chinese or Japanese word inside a longer run', () => {
      const alone = save('数据库', 'timeout'),
        inside = save('我的数据库配置', 'timeout'),
        mixed = save('ログイン', 'authの設定を修正');
      expect(ids(run('数据库')).sort()).toEqual([alone, inside].sort());
      expect(ids(run('数据库 timeout'))).toEqual([alone, inside]);
      expect(ids(run('authの設定'))).toEqual([mixed]);
    });
  });
});
