// P0 data-loss fixes that are not covered by the bigger suites:
//  - enrich-symbols truncates a long docstring first line instead of discarding it
//  - memory search clamps a non-numeric limit (NaN used to reach `LIMIT ?`)
const { extractIntent } = require('../src/agent-intel/symbol-enrichment'),
  { SYMBOL_ENRICHMENT } = require('../constants'),
  memorySearch = require('../src/memory-domain/search');

describe('enrich-symbols docstring intent', () => {
  test('a long first line is truncated to MAX_INTENT_LENGTH, not dropped', () => {
    const longLine = 'A'.repeat(SYMBOL_ENRICHMENT.MAX_INTENT_LENGTH + 120),
      intent = extractIntent({ name: 'fooBarBaz', kind: 'function', docstring: `${longLine}\nsecond line` });
    expect(intent).toHaveLength(SYMBOL_ENRICHMENT.MAX_INTENT_LENGTH);
    expect(intent).toBe('A'.repeat(SYMBOL_ENRICHMENT.MAX_INTENT_LENGTH));
    // Not the name heuristic fallback.
    expect(intent).not.toContain('foo');
  });

  test('a short first line is used verbatim', () => {
    expect(extractIntent({ name: 'x', kind: 'function', docstring: 'Computes the budget.' })).toBe(
      'Computes the budget.',
    );
  });

  test('no docstring still falls back to the name heuristic', () => {
    expect(extractIntent({ name: 'getUserById', kind: 'function' })).toBe('Retrieve user by id');
  });
});

describe('memory search limit validation', () => {
  const run = (limit) => {
    const seen = [],
      deps = {
        sqlJson: (sql, params) => {
          seen.push(params);
          return [];
        },
        sqlRun: () => {},
        jsonErrNoExit: (msg) => ({ error: msg }),
      };
    const res = memorySearch.search(deps, { query: 'authentication', limit });
    return { res, seen };
  };

  test('a non-numeric limit falls back to 10 instead of NaN', () => {
    for (const bad of ['abc', 'NaN', '-4', '0']) {
      const { seen } = run(bad);
      expect(seen.length).toBeGreaterThan(0);
      for (const params of seen) {
        for (const p of params) {
          expect(Number.isNaN(p)).toBe(false);
        }
      }
      // LIMIT param is limit * SEARCH_MULTIPLIER capped at SEARCH_MAX_ROWS.
      const limitParam = seen[0][seen[0].length - 1];
      expect(Number.isFinite(limitParam)).toBe(true);
      expect(limitParam).toBe(30);
    }
  });

  test('a valid limit is honored', () => {
    const { seen } = run('4');
    expect(seen[0][seen[0].length - 1]).toBe(12);
  });
});
