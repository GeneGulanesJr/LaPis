const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  {
    buildContextBlock,
    buildSourceLookupGuidance,
    summarizeMemoryContent,
    shareRoom,
    extractFilePaths,
  } = require('../../src/hooks-engine/context-builder'),
  {
    appendPreflightBlock,
    appendCodingContextBlock,
    chooseCodingContextTarget,
    unwrapAnalysisData,
  } = require('../../src/hooks-engine/preflight-assembly'),
  baseBag = {
    promptQuery: null,
    currentProject: 'TestProject',
    projectDir: process.cwd(),
    cwdRepo: null,
    isStale: false,
    isNewProject: false,
    observations: [],
    effectiveObservations: [],
    personal: [],
    stats: { total_memories: 42, total_personal: 1 },
    effectiveStats: { total_memories: 42, total_personal: 1 },
    topic: null,
    crossProjectSuggestions: [],
    cwd: process.cwd(),
  };

describe('hooks-engine context-builder: summarizeMemoryContent', () => {
  test('normalizes What/Why/Where priority lines', () => {
    const out = summarizeMemoryContent('**What**: Use SQLite\n**Why**: No deps\n**Where**: src/db.js');
    expect(out).toContain('What: Use SQLite');
    expect(out).toContain('Why: No deps');
    expect(out).toContain('Where: src/db.js');
  });

  test('keeps Learned, even behind a long What', () => {
    const out = summarizeMemoryContent(
      `**What**: ${'w'.repeat(900)}\n**Why**: short\n**Where**: src/db.js\n**Learned**: VACUUM needs a lock`,
      600,
    );
    expect(out).toContain('Learned: VACUUM needs a lock');
    expect(out).toContain('Where: src/db.js');
    expect(out.length).toBeLessThanOrEqual(600);
  });

  test('leaves out a label that has no text on its line', () => {
    expect(summarizeMemoryContent('**What**: Use SQLite\n**Where**:\n- src/db.js')).toBe('What: Use SQLite');
  });

  test('a small snippet spends its room on What and Why', () => {
    const long = 'word '.repeat(60),
      out = summarizeMemoryContent(
        `**What**: ${long}\n**Why**: ${long}\n**Where**: ${long}\n**Learned**: ${long}`,
        180,
      );
    expect(out).toMatch(/^What: .*Why: /);
    expect(out).not.toContain('Learned:');
    expect(out.length).toBeLessThanOrEqual(180);
  });

  test('returns null for non-string', () => {
    expect(summarizeMemoryContent(undefined)).toBeNull();
    expect(summarizeMemoryContent(123)).toBeNull();
  });
});

describe('hooks-engine context-builder: shareRoom', () => {
  test('short parts keep their text and long ones share the rest', () => {
    const [short, long] = shareRoom(['brief', 'x'.repeat(100)], 45);
    expect(short).toBe('brief');
    expect(long).toHaveLength(40);
    expect(shareRoom(['a', 'b'], 2)).toEqual(['a', 'b']);
  });

  test('no room means no text, not all of it', () => {
    expect(shareRoom(['a'.repeat(50), 'b'.repeat(50)], 0)).toEqual(['…', '…']);
  });
});

describe('hooks-engine context-builder: extractFilePaths', () => {
  test('extracts, dedupes, caps at 3', () => {
    const out = extractFilePaths('see src/a.js and src/a.js and lib/b.ts and test/c.py and docs/d.md and e.go');
    expect(out).toContain('src/a.js');
    expect(new Set(out).size).toBe(out.length);
    expect(out.length).toBeLessThanOrEqual(3);
  });

  test('ignores short strings without slashes', () => {
    expect(extractFilePaths('see foo.js here')).toEqual([]);
  });
});

describe('hooks-engine context-builder: buildContextBlock', () => {
  test('the topic echo is one short line, whatever the prompt', () => {
    const line = buildContextBlock({ ...baseBag, topic: `first\nsecond ${'x'.repeat(50000)}` }).find((l) =>
      l.includes('topic:'),
    );
    expect(line).toContain('topic: first second');
    expect(line.length).toBeLessThan(250);
  });

  test('produces Memory Context heading + project line (uncapped lines array)', () => {
    const lines = buildContextBlock(baseBag),
      content = (() => {
        expect(Array.isArray(lines)).toBe(true);

        return lines.join('\n');
      })();
    expect(content).toContain('## Memory Context (auto-loaded)');
    expect(content).toContain('Project: **TestProject**');
    expect(content).toContain('### Project Context');
    expect(content).toContain('not indexed for this project');
  });

  test("points to the repo's system map in one line, and only when there is one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-map-line-')),
      mapLines = () => buildContextBlock({ ...baseBag, projectDir: dir }).filter((l) => l.includes('System map'));
    try {
      expect(mapLines()).toEqual([]);
      fs.mkdirSync(path.join(dir, 'map', 'objects'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'map', 'effects'));
      fs.writeFileSync(path.join(dir, 'map', 'effects', 'CONTEXT.md'), 'Contents stay out.');
      fs.writeFileSync(path.join(dir, 'map', 'AGENTS.md'), 'Contents stay out.');
      expect(mapLines()).toEqual([
        '- System map: start at `map/AGENTS.md`; before a change, `map/effects/CONTEXT.md` says which cards to open',
      ]);
      expect(buildContextBlock({ ...baseBag, projectDir: dir }).join('\n')).not.toContain('Contents stay out');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('includes code index details when cwdRepo provided', () => {
    const lines = buildContextBlock({
        ...baseBag,
        cwdRepo: { name: 'TestRepo', path: process.cwd(), file_count: 10, symbol_count: 200, indexed_at: 'x' },
      }),
      content = lines.join('\n');
    expect(content).toContain('Code index: `TestRepo`');
    expect(content).toContain('10 files');
  });

  test('shows stale label when not suppressed', () => {
    const lines = buildContextBlock({
      ...baseBag,
      cwdRepo: { name: 'TestRepo', path: process.cwd(), file_count: 10, symbol_count: 200, indexed_at: 'x' },
      isStale: true,
    });
    expect(lines.join('\n')).toContain('(stale)');
  });

  test('suppresses stale label when effectiveObservations present', () => {
    const lines = buildContextBlock({
      ...baseBag,
      promptQuery: 'where is x',
      cwdRepo: { name: 'TestRepo', path: process.cwd(), file_count: 10, symbol_count: 200, indexed_at: 'x' },
      isStale: true,
      effectiveObservations: [{ type: 'decision', title: 'm', trust_score: 0.9 }],
    });
    expect(lines.join('\n')).not.toContain('(stale)');
  });

  test('renders the budget limits per prompt kind (policy vs navigation)', () => {
    // Budget-driven since P1: the old hard-coded 1/2 slice hid fetched memories.
    const obs = [
      { type: 'decision', title: 'MatchedDecAlpha', trust_score: 0.95, content: '**What**: x\n**Where**: src/a.js' },
      { type: 'bugfix', title: 'MatchedFixBeta', trust_score: 0.95, content: '**What**: y\n**Where**: src/b.js' },
      { type: 'bugfix', title: 'MatchedFixGamma', trust_score: 0.95, content: '**What**: z\n**Where**: src/c.js' },
    ];
    const more = Array.from({ length: 4 }, (_, i) => ({
        type: 'decision',
        title: `Matched${i}`,
        trust_score: 0.9,
        content: '**What**: x',
      })),
      // 7 observations; the budget renders the first 5.
      sameTrust = [obs[0], obs[1], obs[2], ...more],
      policy = buildContextBlock({
        ...baseBag,
        promptQuery: 'what should the agent do',
        effectiveObservations: sameTrust,
      }).join('\n'),
      nav = buildContextBlock({
        ...baseBag,
        promptQuery: 'where is the module path',
        effectiveObservations: sameTrust,
      }).join('\n');
    // A policy prompt renders prompt_inject_limit (5): the first five of seven.
    expect(policy).toContain('MatchedDecAlpha');
    expect(policy).toContain('Matched1');
    expect(policy).not.toContain('Matched3');
    // A navigation prompt renders navigation_inject_limit (8): all seven here.
    expect(nav).toContain('MatchedDecAlpha');
    expect(nav).toContain('Matched3');
  });

  test('flags a memory only when its linked code changed', () => {
    const render = (o) =>
      buildContextBlock({
        ...baseBag,
        promptQuery: 'what did we decide',
        effectiveObservations: [{ type: 'decision', title: 'D', ...o }],
      }).join('\n');
    // Unlinked: default trust 0.7 is not a signal.
    expect(render({ trust_score: 0.7, linked_trust: null })).not.toMatch(/⚠️|🔎/);
    expect(render({ trust_score: 1, linked_trust: 1 })).not.toMatch(/⚠️|🔎/);
    expect(render({ trust_score: 0.7, linked_trust: 0.7 })).toContain(
      '- [decision] D (⚠️ linked code changed since saved)',
    );
  });

  test('lists the other indexed repos, not the current one', () => {
    const cwdRepo = { name: 'sc-web', path: process.cwd(), file_count: 1, symbol_count: 1 },
      content = buildContextBlock({
        ...baseBag,
        cwdRepo,
        repos: [cwdRepo, { name: 'sv-db', path: process.cwd() }, { name: 'gone', path: '/no/such/lapis-dir' }],
      }).join('\n');
    expect(content).toContain('- Other code indexes (`memory-code --repo <name>`): `sv-db`\n');
    expect(content).not.toContain('`sc-web`,');
    expect(buildContextBlock({ ...baseBag, cwdRepo, repos: [cwdRepo] }).join('\n')).not.toContain('Other code indexes');
  });
});

describe('hooks-engine context-builder: buildSourceLookupGuidance', () => {
  test('returns guidance when repo matches', () => {
    const out = buildSourceLookupGuidance(
      [{ name: 'Repo', path: process.cwd(), file_count: 1, symbol_count: 1, indexed_at: 'x' }],
      process.cwd(),
      'repo',
    );
    expect(out).toContain('## Code Lookup Guidance');
    expect(out).toContain('rg -n "<symbol>" <narrow-path>');
    // Two lines, not a lecture.
    expect(out.split('\n')).toHaveLength(2);
  });

  test('returns null when no repo matches', () => {
    expect(buildSourceLookupGuidance([], process.cwd(), 'x')).toBeNull();
  });
});

describe('hooks-engine preflight-assembly', () => {
  test('appendPreflightBlock renders warnings + related files + action', () => {
    const lines = [],
      content = (() => {
        appendPreflightBlock(lines, {
          likely_existing_code: [{ symbol: 'saveUser', file: 'src/users.js', line: 4, kind: 'function' }],
          duplicate_warnings: [{ symbol: 'dup', file: 'src/d.js' }],
          related_files: ['src/users.js', 'src/routes.js'],
          risk: 'high',
          recommended_action: 'Review first.',
        });

        return lines.join('\n');
      })();
    expect(content).toContain('### Preflight — Before Coding');
    expect(content).toContain('Duplicate risk: high');
    expect(content).toContain('`dup` in `src/d.js`');
    expect(content).toContain('Related files: `src/routes.js`');
    expect(content).toContain('→ Review first.');
  });

  test('appendPreflightBlock renders related code when no warnings', () => {
    const lines = [];
    appendPreflightBlock(lines, {
      likely_existing_code: [{ symbol: 'saveUser', file: 'src/users.js', line: 4, kind: 'function' }],
      duplicate_warnings: [],
      risk: 'medium',
    });
    expect(lines.join('\n')).toContain('Risk: **medium**');
    expect(lines.join('\n')).toContain('`saveUser` (function)');
  });

  test('appendPreflightBlock renders every fetched code item, related file and doc once', () => {
    const lines = [],
      code = Array.from({ length: 10 }, (_, i) => ({ symbol: `fn${i}`, file: `src/f${i}.js`, line: i + 1 }));
    appendPreflightBlock(lines, {
      likely_existing_code: code,
      duplicate_warnings: [{ symbol: 'fn0', file: 'src/f0.js' }],
      related_files: ['src/f0.js', 'src/other.js'],
      relevant_docs: [{ title: 'Setup', file: 'docs/setup.md' }],
      risk: 'high',
    });
    const content = lines.join('\n');
    for (const c of code) {
      expect(content.split(`\`${c.symbol}\``)).toHaveLength(2);
    }
    expect(content).toContain('Related files: `src/other.js`');
    expect(content).toContain('Related docs: Setup (`docs/setup.md`)');
  });

  test('appendPreflightBlock skips when nothing notable', () => {
    const lines = [];
    appendPreflightBlock(lines, { likely_existing_code: [], duplicate_warnings: [], risk: 'low' });
    expect(lines).toEqual([]);
  });

  test('appendCodingContextBlock renders target + tests', () => {
    const lines = [],
      content = (() => {
        appendCodingContextBlock(lines, {
          target: { symbol: 'saveUser', file: 'src/users.js' },
          summary: { risk: 'medium', review_bar: 'normal-plus', affected_files: 2 },
          related_files: ['src/users.js'],
          likely_tests: [{ file: 'test/users.test.js' }],
        });

        return lines.join('\n');
      })();
    expect(content).toContain('### Coding Context — Before Editing');
    expect(content).toContain('Target: `saveUser`');
    expect(content).toContain('Likely tests: `test/users.test.js`');
  });

  test('chooseCodingContextTarget prefers prompt file paths', () => {
    expect(chooseCodingContextTarget('edit src/deep/module.js', {})).toEqual({ file: 'src/deep/module.js' });
  });

  test('chooseCodingContextTarget falls back to explicit symbol', () => {
    expect(chooseCodingContextTarget('fix `saveUser` validation', {})).toEqual({ symbol: 'saveUser' });
  });

  test('chooseCodingContextTarget falls back to preflight code', () => {
    expect(
      chooseCodingContextTarget('fix the function', { likely_existing_code: [{ symbol: 'saveUser', file: 'a.js' }] }),
    ).toEqual({ symbol: 'saveUser', file: 'a.js' });
  });

  test('chooseCodingContextTarget returns null when nothing found', () => {
    expect(chooseCodingContextTarget('hello', {})).toBeNull();
  });

  test('unwrapAnalysisData unwraps .data envelope', () => {
    expect(unwrapAnalysisData({ data: { x: 1 } })).toEqual({ x: 1 });
    expect(unwrapAnalysisData({ x: 1 })).toEqual({ x: 1 });
  });
});
