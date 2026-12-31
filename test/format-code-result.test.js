import { formatCodeResult } from '../extensions/memory-layer/tools/format-code-result.ts';

describe('tools/format-code-result', () => {
  describe('search', () => {
    it('should format code search results', () => {
      const result = formatCodeResult('search', {
        query: 'context command',
        results: [
          {
            symbol: 'context',
            file: 'src/memory-domain/context.js',
            line: 4,
            signature: 'function context(deps, args) {',
            snippet: 'return { sessions, personal, observations }',
          },
        ],
      });

      expect(result).toContain('Code search');
      expect(result).toContain('src/memory-domain/context.js:4');
      expect(result).toContain('return');
    });
  });

  describe('coding-context', () => {
    it("shows the map's cards and the folder guide in full", () => {
      const hits = 'x'.repeat(2000),
        result = formatCodeResult('coding-context', {
          target: { file: 'src/a.js' },
          summary: { risk: 'low' },
          guide: {
            folder_guide: 'src/CONTEXT.md',
            cards: [
              { path: 'map/objects/a.md', summary: 'What it is.', hits, does_not_hit: 'billing', notes: ['stub: x'] },
            ],
          },
        });
      expect(result).toContain('Folder guide: src/CONTEXT.md');
      expect(result).toContain('- `map/objects/a.md` (stub: x): What it is.');
      expect(result).toContain(`Hits: ${hits}`);
      expect(result).toContain('Does not hit: billing');
    });
  });

  describe('source', () => {
    it('prints each source with its place, and names everything that is missing', () => {
      const result = formatCodeResult('source', {
        sources: [
          { symbol: 'a', kind: 'function', file: 'src/a.js', start_line: 3, end_line: 5, source: 'function a() {}' },
          {
            symbol: 'b',
            kind: 'function',
            file: 'src/b.js',
            start_line: 1,
            end_line: 90,
            source: '// ```\nfunction b() {',
            stale: true,
            omitted_lines: 88,
            same_name: ['src/c.js:7'],
            same_name_total: 12,
          },
        ],
        omitted: [{ symbol: 'big', file: 'src/big.js', start_line: 1, end_line: 900, tokens: 9000 }],
        not_found: ['nope'],
      });
      expect(result).toContain('**a** (function) — src/a.js:3-5\n```\nfunction a() {}\n```');
      expect(result).toContain(
        'src/b.js:1-90 (changed since it was indexed: read the file before you edit it)\n````\n',
      );
      expect(result).toContain('… (+88 more lines');
      expect(result).toContain('Same name: src/c.js:7 (+11 more)');
      expect(result).toContain('Did not fit the token budget: big — src/big.js:1-900 (9000 tokens)');
      expect(result).toContain('Not in the index: nope');
    });
  });

  describe('coding-context cuts', () => {
    it('marks what the engine left out, and does not list a file twice', () => {
      const result = formatCodeResult('coding-context', {
        target: { file: 'src/a.js' },
        summary: { direct_callers: 30, affected_files: 2 },
        callers: { callers: [{ name: 'x', file_path: 'src/x.js', depth: 1 }] },
        blast_radius: { affected_files: [{ path: 'src/x.js', reachability: 0.5, signals: ['call'] }] },
        related_files: ['src/a.js', 'src/x.js', 'src/new.js'],
      });
      expect(result).toContain('Callers:\n  src/x.js: x\n  … (+29 more; raise top)');
      expect(result).toContain('— via call\n  … (+1 more; raise top)');
      expect(result).toContain('Related files:\n  src/new.js');
      expect(result).not.toContain('  src/a.js\n');
    });
  });

  describe('callers', () => {
    it('should format callers result', () => {
      const result = formatCodeResult('callers', {
        symbol: 'myFunc',
        callers: [
          { depth: 1, name: 'callerA', file_path: 'src/a.ts' },
          { depth: 2, name: 'callerB', file_path: 'src/b.ts' },
        ],
      });
      expect(result).toContain('Callers of myFunc');
      expect(result).toContain('callerA (src/a.ts)');
      expect(result).toContain('[depth 1]');
    });

    it('should show none found when empty', () => {
      const result = formatCodeResult('callers', { symbol: 'myFunc', callers: [] });
      expect(result).toContain('(none found)');
    });
  });

  describe('callees', () => {
    it('should format callees result', () => {
      const result = formatCodeResult('callees', {
        symbol: 'myFunc',
        callees: [{ depth: 1, name: 'calleeA', file_path: 'src/c.ts' }],
      });
      expect(result).toContain('Callees from myFunc');
    });
  });

  describe('blast-radius', () => {
    it('should format blast radius result', () => {
      const result = formatCodeResult('blast-radius', {
        symbol: 'myFunc',
        file: 'src/main.ts',
        affected_files: ['a.ts', 'b.ts'],
        callers: [{ depth: 1, name: 'c1', file_path: 'c.ts' }],
        file_importers: [{ depth: 1, path: 'd.ts' }],
      });
      expect(result).toContain('Blast radius of myFunc');
      expect(result).toContain('Affected files: 2');
      expect(result).toContain('Callers:');
      expect(result).toContain('File importers:');
    });

    it('should format richer blast radius with reachability scores', () => {
      const result = formatCodeResult('blast-radius', {
        symbol: 'myFunc',
        seed_file: 'src/main.ts',
        affected_files: [
          { path: 'src/a.ts', reachability: 0.85, signals: ['call', 'import'] },
          { path: 'src/b.ts', reachability: 0.42, signals: ['cochange'] },
        ],
        affected_symbols: [{ name: 'caller1', file: 'src/a.ts', reachability: 0.7, via: 'call' }],
      });
      expect(result).toContain('Blast radius of myFunc');
      expect(result).toContain('Affected files: 2');
      expect(result).toContain('[0.85] src/a.ts');
      expect(result).toContain('[0.42] src/b.ts');
      expect(result).toContain('via call, import');
      expect(result).toContain('Affected symbols:');
      expect(result).toContain('[0.70] caller1');
    });

    it('should format new engine output with empty affected files', () => {
      const result = formatCodeResult('blast-radius', {
        symbol: 'myFunc',
        seed_file: 'src/main.ts',
        affected_files: [],
        affected_symbols: [],
      });
      expect(result).toContain('Blast radius of myFunc');
      expect(result).toContain('Affected files: 0');
      expect(result).toContain('by reachability');
    });
  });

  describe('dead-code', () => {
    it('should format dead code result', () => {
      const result = formatCodeResult('dead-code', {
        dead_files: [{ path: 'unused.ts' }],
        dead_symbols: [{ confidence: 'high', name: 'oldFn', file: 'old.ts', signals: ['no callers'] }],
      });
      expect(result).toContain('Dead code analysis');
      expect(result).toContain('1 dead files');
      expect(result).toContain('unused.ts');
    });
  });

  describe('complexity', () => {
    it('should format array complexity result', () => {
      const result = formatCodeResult('complexity', [
        { name: 'complexFn', file_path: 'src/x.ts', assessment: 'high', cyclomatic: 15, nesting_depth: 4 },
        { name: 'medFn', file_path: 'src/y.ts', assessment: 'medium', cyclomatic: 8, nesting_depth: 2 },
        { name: 'lowFn', file_path: 'src/z.ts', assessment: 'low', cyclomatic: 2, nesting_depth: 1 },
      ]);
      expect(result).toContain('3 functions');
      expect(result).toContain('1 high');
      expect(result).toContain('complexFn');
    });

    it('should format single function complexity', () => {
      const result = formatCodeResult('complexity', {
        name: 'myFn',
        file_path: 'src/fn.ts',
        cyclomatic: 5,
        nesting_depth: 2,
        param_count: 3,
        lines_of_code: 20,
        assessment: 'medium',
      });
      expect(result).toContain('myFn');
      expect(result).toContain('cyclomatic=5');
    });
  });

  describe('deps', () => {
    it('should format downstream/upstream deps', () => {
      const result = formatCodeResult('deps', {
        downstream: [{ depth: 1, path: 'a.ts' }],
        upstream: [{ depth: 1, path: 'b.ts' }],
      });
      expect(result).toContain('Downstream:');
      expect(result).toContain('Upstream:');
    });

    it('should format edge list when no downstream/upstream', () => {
      const result = formatCodeResult('deps', {
        edges: [{ source: 'a.ts', target: 'b.ts', type: 'import' }],
      });
      expect(result).toContain('**Import graph:** 1 edges');
      expect(result).toContain('a.ts → b.ts');
    });
  });

  describe('outline', () => {
    it('should format classes outline', () => {
      const result = formatCodeResult('outline', {
        classes: [
          {
            name: 'MyClass',
            methods: [{ kind: 'method', name: 'doIt', signature: '(): void' }],
          },
        ],
        standalone: [{ kind: 'function', name: 'helper' }],
      });
      expect(result).toContain('File outline');
      expect(result).toContain('MyClass');
      expect(result).toContain('helper');
    });

    it('should format directory outlines as compact file summaries', () => {
      const result = formatCodeResult('outline', {
        file: 'src',
        directory: true,
        total_files: 30,
        truncated: true,
        files: ['src/a.js', 'src/b.js'],
      });

      expect(result).toContain('Directory outline');
      expect(result).toContain('src/a.js');
      expect(result).toContain('… (+28 more)');
      expect(result).toContain('Refine --file');
    });

    it('should format missing-file suggestions instead of an empty outline', () => {
      const result = formatCodeResult('outline', {
        file: 'src/context-injection.ts',
        classes: [],
        standalone: [],
        not_found: true,
        message: 'File not found: "src/context-injection.ts". Did you mean one of these?',
        suggestions: ['extensions/memory-layer/hooks/context-injection.ts'],
        hint: 'Use --file with a path relative to the repo root.',
      });

      expect(result).toContain('File not found');
      expect(result).toContain('extensions/memory-layer/hooks/context-injection.ts');
      expect(result).not.toBe('**File outline**\n');
    });
  });

  describe('cycles', () => {
    it('should report no cycles', () => {
      const result = formatCodeResult('cycles', { cycles: [] });
      expect(result).toContain('No dependency cycles found');
    });

    it('should format cycles', () => {
      const result = formatCodeResult('cycles', {
        cycles: [{ size: 3, files: ['a.ts', 'b.ts', 'c.ts'], edges: [{ from: 'a.ts', to: 'b.ts' }] }],
      });
      expect(result).toContain('Cycle 1');
      expect(result).toContain('3 files');
    });
  });

  describe('hotspots', () => {
    it('should report no hotspots', () => {
      const result = formatCodeResult('hotspots', { hotspots: [], note: 'repo empty' });
      expect(result).toContain('No hotspots found');
    });
  });

  describe('index-repo', () => {
    it('should format successful indexing', () => {
      const result = formatCodeResult('index-repo', { name: 'myrepo', file_count: 10, symbol_count: 50 });
      expect(result).toContain('indexed');
      expect(result).toContain('10 files');
    });

    it('should format indexing error', () => {
      const result = formatCodeResult('index-repo', { error: 'no path' });
      expect(result).toContain('Error: no path');
    });

    it('names a job that has only been started', () => {
      const result = formatCodeResult('index-repo', { jobId: 7, filesTotal: 600, status: 'running' });
      expect(result).toContain('job 7');
      expect(result).toContain('600 files');
      expect(result).not.toMatch(/✅|undefined/);
    });
  });

  describe('reindex-repo', () => {
    const answer = (fields) =>
      formatCodeResult('reindex-repo', { name: 'app', mode: 'incremental', symbol_count: 50, ...fields });

    it('says that nothing changed only when nothing did', () => {
      expect(answer({ file_count: 10, files_unchanged: 10, files_removed: 0 })).toContain(
        'already up-to-date: 10 files',
      );
      // A commit without code changes: the index still holds its files.
      expect(answer({ file_count: 0, files_unchanged: 0, files_removed: 0, strategy: 'git-diff' })).toContain(
        'already up-to-date: 50 symbols',
      );
      const removed = answer({ file_count: 0, files_unchanged: 0, files_removed: 2, symbols_extracted: 0 });
      expect(removed).not.toContain('no changes');
      expect(removed).toContain('2 removed');
    });
  });

  describe('ranked-context', () => {
    it('prints whole sources with their ranges and what did not fit', () => {
      const source = 'x\n'.repeat(4000),
        out = formatCodeResult('ranked-context', {
          query: 'q',
          repo: 'r',
          context_items: [{ file: 'a.js', symbol: 'f', kind: 'function', start_line: 3, end_line: 9, source }],
          total_tokens: 900,
          budget_tokens: 1000,
          items_considered: 4,
        });
      expect(out).toContain('a.js:3-9');
      expect(out).toContain('```\n' + source);
      expect(out).toContain('1 items, 900 of 1000 tokens; 3 considered did not fit.');
      expect(formatCodeResult('ranked-context', { context_items: [], warning: 'Nothing.' })).toBe('Nothing.');
    });
  });

  describe('coding-context in full', () => {
    const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));

    it('prints every section whole', () => {
      const out = formatCodeResult('coding-context', {
        target: { symbol: 's', file: 'a.js', start_line: 1, end_line: 5, signature: 'function s()' },
        summary: { risk: 'high', reasons: many(7, (i) => `reason${i}`) },
        outline: { classes: [{ name: 'C', methods: [{ kind: 'method', name: 'm1' }] }], standalone: [] },
        callers: { callers: many(12, (i) => ({ name: `caller${i}`, file_path: 'b.js', depth: 1 })) },
        callees: { callees: [{ callee_name: 'calleeX', file_path: 'c.js', depth: 2 }] },
        blast_radius: { affected_files: [{ path: 'd.js', reachability: 0.5, signals: ['call'] }] },
        deps: { upstream: [{ path: 'up.js' }], downstream: [{ path: 'down.js' }] },
        complexity: { assessment: 'high', cyclomatic: 9 },
        churn: { commits: 4 },
        likely_tests: many(11, (i) => ({ file: `t${i}.test.js` })),
        related_files: many(14, (i) => `rel${i}.js`),
        recommended_next: many(7, (i) => `step${i}`),
        partial_errors: many(7, (i) => ({ analyzer: `an${i}`, error: 'boom' })),
      });
      for (const text of [
        'Lines 1-5: function s()',
        'method m1',
        'b.js: caller0, ',
        'caller11',
        'calleeX [depth 2]',
        '[0.50] d.js — via call',
        'Imported by:\n  up.js',
        'Imports:\n  down.js',
        'cyclomatic=9',
        'Churn: 4 commits',
        't10.test.js',
        'rel13.js',
        'reason6',
        'step6',
        'an6: boom',
      ]) {
        expect(out).toContain(text);
      }
    });

    it('says nothing about absent fields', () => {
      const out = formatCodeResult('coding-context', {
        target: { file: 'a.js' },
        guide: { cards: [] },
        partial_errors: [{ analyzer: 'code-index', error: 'not found' }],
      });
      expect(out).not.toMatch(/Risk|unknown|Callers|Outline/);
    });
  });

  describe('preflight and agent-pack', () => {
    const memories = Array.from({ length: 9 }, (_, i) => ({
      id: i,
      type: 'decision',
      title: `mem${i}`,
      snippet: `snip${i}`,
      auto_captured: i === 0,
    }));

    it('prints everything preflight returned', () => {
      const out = formatCodeResult('preflight', {
        likely_existing_code: Array.from({ length: 12 }, (_, i) => ({ symbol: `sym${i}`, signature: `sig${i}()` })),
        similar_past_tasks: memories,
        relevant_docs: [{ title: 'Guide', file: 'docs/g.md' }],
        tests_likely_affected: ['test/a.test.js'],
        structural_duplicates: [{ intent: 'dupe', instances: ['a.js:f', 'b.js:f'] }],
      });
      expect(out).toContain('sig11()');
      expect(out).toContain('[#8] [decision] mem8');
      expect(out).toContain('mem0 (auto-captured, unreviewed)\n    snip0');
      expect(out).toContain('Guide — docs/g.md');
      expect(out).toContain('test/a.test.js');
      expect(out).toContain('a.js:f, b.js:f');
    });

    it('prints everything agent-pack returned', () => {
      const out = formatCodeResult('agent-pack', {
        must_read: Array.from({ length: 11 }, (_, i) => `must${i}.js`),
        relevant_symbols: [{ symbol: 'rs', file: 'a.js', line: 2 }],
        past_decisions: memories,
        compact_context: { relevant_docs: [{ title: 'Guide', file: 'docs/g.md' }] },
      });
      for (const text of ['must10.js', 'rs (a.js:2)', '[#8] [decision] mem8', 'snip8', 'Guide — docs/g.md']) {
        expect(out).toContain(text);
      }
    });
  });

  describe('cuts', () => {
    const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));

    it('marks a capped list with the number left out', () => {
      expect(formatCodeResult('dead-code', { dead_symbols: many(27, (i) => ({ name: `d${i}` })) })).toContain(
        '… (+7 more)',
      );
      const complexity = formatCodeResult(
        'complexity',
        many(13, (i) => ({ name: `c${i}`, assessment: 'high' })),
      );
      expect(complexity).toContain('… (+3 more)');
      expect(formatCodeResult('audit-diff', { violations: many(22, () => ({ message: 'v' })) })).toContain(
        '… (+2 more)',
      );
      expect(formatCodeResult('churn', { repo: 'r', total_files_changed: 9, top_files: [{ file: 'a.js' }] })).toContain(
        '… (+8 more)',
      );
    });

    it('prints engine-limited lists whole and marks a cut inside a line', () => {
      const edges = formatCodeResult('deps', { edges: many(30, (i) => ({ source: `s${i}`, target: 't' })) });
      expect(edges).toContain('s29');
      const outline = formatCodeResult('outline', {
        classes: [],
        standalone: [{ name: 'f', signature: 'y'.repeat(90) }],
      });
      expect(outline).toContain(`${'y'.repeat(60)}…`);
    });

    it('names callees', () => {
      expect(formatCodeResult('callees', { callees: [{ callee_name: 'z' }] })).toContain('] z (');
    });
  });

  describe('default', () => {
    it('should JSON-stringify unknown modes', () => {
      const result = formatCodeResult('unknown-mode', { foo: 'bar' });
      expect(result).toContain('"foo"');
    });
  });
});
