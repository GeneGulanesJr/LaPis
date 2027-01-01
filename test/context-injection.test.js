import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractFilePaths, registerBeforeAgentStart } from '../extensions/memory-layer/hooks/context-injection.ts';

/**
 * Extract the handler registered by registerBeforeAgentStart
 */
function extractHandler(deps) {
  let handler;
  const pi = {
    on: vi.fn((_eventName, callback) => {
      handler = callback;
    }),
  };
  registerBeforeAgentStart(pi, deps);
  return handler;
}

function buildDeps(overrides = {}) {
  return {
    state: { currentProject: 'TestProject', injected: {}, sessionId: 1 },
    mem: vi.fn().mockResolvedValue({
      observations: [],
      personal: [],
      stats: { total_memories: 42, total_personal: 1, active_workflows: 0 },
      topic: null,
    }),
    getKnownRepos: vi.fn().mockResolvedValue([]),
    isRepoStale: vi.fn().mockReturnValue(false),
    ...overrides,
  };
}

describe('rich context injection', () => {
  test('produces structured format with Memory Context heading', async () => {
    const deps = buildDeps(),
      handler = extractHandler(deps),
      result = await handler({}, { cwd: process.cwd() }),
      content = result.message.content;

    expect(content).toContain('## Memory Context (auto-loaded)');
    expect(content).toContain('### Project Context');
    expect(content).toContain('Project: **TestProject**');
  });

  test('includes project summary from package.json', async () => {
    const deps = buildDeps(),
      handler = extractHandler(deps),
      result = await handler({}, { cwd: process.cwd() }),
      content = result.message.content;

    // LaPis package.json has a description
    expect(content).toContain('LaPis');
  });

  test('includes code index details when repo is known', async () => {
    const deps = buildDeps({
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'TestRepo',
            path: process.cwd(),
            file_count: 100,
            symbol_count: 500,
            indexed_at: '2026-05-29T00:00:00Z',
          },
        ]),
        isRepoStale: vi.fn().mockReturnValue(false),
      }),
      handler = extractHandler(deps),
      result = await handler({}, { cwd: process.cwd() }),
      content = result.message.content;

    expect(content).toContain('Code index: `TestRepo`');
    expect(content).toContain('100 files');
    expect(content).toContain('500 symbols');
  });

  test('shows stale label when index is stale', async () => {
    const deps = buildDeps({
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'TestRepo',
            path: process.cwd(),
            file_count: 100,
            symbol_count: 500,
            indexed_at: '2026-05-01T00:00:00Z',
          },
        ]),
        isRepoStale: vi.fn().mockReturnValue(true),
      }),
      handler = extractHandler(deps),
      result = await handler({}, { cwd: process.cwd() }),
      content = result.message.content;

    expect(content).toContain('(stale)');
  });

  test('injects prompt-matched memory with inline content', async () => {
    const deps = buildDeps({
        mem: vi.fn().mockResolvedValue({
          observations: [
            {
              type: 'decision',
              title: 'Use SQLite FTS5',
              trust_score: 0.95,
              content: '**What**: Use FTS5\n**Why**: No external deps\n**Where**: search.js',
            },
          ],
          personal: [],
          stats: { total_memories: 10, total_personal: 0, active_workflows: 0 },
          topic: 'fts5',
        }),
      }),
      handler = extractHandler(deps),
      result = await handler({ prompt: 'why fts5' }, { cwd: process.cwd() }),
      content = result.message.content;

    expect(content).toContain('### Prompt-Matched Memory');
    expect(content).toContain('[decision] Use SQLite FTS5');
    expect(content).toContain('What: Use FTS5 Why: No external deps Where: search.js');
  });

  test('runs preflight for a request to change the current code, and only gives advice for a question', async () => {
    const repo = { name: 'TestRepo', path: process.cwd(), file_count: 100, symbol_count: 500 },
      commands = async (prompt) => {
        const deps = buildDeps({ getKnownRepos: vi.fn().mockResolvedValue([repo]) });
        await extractHandler(deps)({ prompt }, { cwd: process.cwd() });
        return deps.mem.mock.calls.map(([cmd]) => cmd);
      };

    expect(await commands('Refactor the current code of the parser to use async file reads')).toContain('preflight');
    expect(await commands('What does the current code of the parser return?')).toEqual([]);
  });

  test('suppresses stale warning for historical prompts', async () => {
    const deps = buildDeps({
        mem: vi.fn().mockResolvedValue({
          observations: [
            {
              type: 'architecture',
              title: 'FTS5 rationale',
              trust_score: 0.95,
              content: '**Why**: Performance',
            },
          ],
          personal: [],
          stats: { total_memories: 10, total_personal: 0, active_workflows: 0 },
          topic: 'fts5',
        }),
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'TestRepo',
            path: process.cwd(),
            file_count: 100,
            symbol_count: 500,
            indexed_at: '2026-05-01T00:00:00Z',
          },
        ]),
        isRepoStale: vi.fn().mockReturnValue(true),
      }),
      handler = extractHandler(deps),
      result = await handler({ prompt: 'Why did we choose SQLite?' }, { cwd: process.cwd() }),
      content = result.message.content;

    // (stale) label is suppressed because agent has prompt-matched observation
    // STALE_GUIDANCE block is also suppressed (historical prompt + has observations)
    expect(content).not.toContain('(stale)');
    expect(content).not.toContain('Stale code index');
    expect(content).not.toContain('reindex');
  });

  test('shows stale guidance block for non-historical prompts', async () => {
    const deps = buildDeps({
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'TestRepo',
            path: process.cwd(),
            file_count: 100,
            symbol_count: 500,
            indexed_at: '2026-05-01T00:00:00Z',
          },
        ]),
        isRepoStale: vi.fn().mockReturnValue(true),
      }),
      handler = extractHandler(deps),
      result = await handler({ prompt: 'refactor the context module' }, { cwd: process.cwd() }),
      content = result.message.content;

    expect(content).toContain('Stale code index');
    expect(content).toContain('reindex');
  });

  test('sends a memory once per session, and again after compaction', async () => {
    const { registerSessionCompact } = await import('../extensions/memory-layer/hooks/session-lifecycle.ts'),
      deps = buildDeps({
        mem: vi.fn().mockResolvedValue({
          observations: [{ id: 7, type: 'decision', title: 'Use FTS5', content: '**What**: Use FTS5' }],
          personal: [],
          stats: { total_memories: 1, total_personal: 0 },
          topic: null,
        }),
      }),
      handler = extractHandler(deps),
      ask = () => handler({ prompt: 'why fts5' }, { cwd: process.cwd() });
    expect((await ask()).message.content).toContain('Use FTS5');
    expect(await ask()).toBeUndefined();

    let compact;
    registerSessionCompact({ on: (_e, cb) => (compact = cb), sendMessage: vi.fn() }, deps);
    const { messages } = await compact({}, { cwd: process.cwd() });
    expect(messages[0].content).toContain('Use FTS5');
    // The next prompt brings the project facts back, not what the compaction message already said.
    const next = (await ask()).message.content;
    expect(next).toContain('### Project Context');
    expect(next).not.toContain('Use FTS5');
  });

  describe('project brief', () => {
    const brief = {
        section: {
          key: 'brief',
          keep: 5,
          lines: ['### Project Brief'],
          items: Array.from({ length: 900 }, (_, i) => ({
            key: `m:${i + 1}`,
            hash: null,
            lines: [`- [#${i + 1}] [decision] Title ${i + 1}`],
          })),
        },
      },
      setup = (style) => {
        const mem = vi.fn(async (cmd) =>
            cmd === 'brief'
              ? brief
              : {
                  observations: [{ id: 7, type: 'decision', title: 'Use FTS5', content: '**What**: Use FTS5' }],
                  personal: [],
                  stats: { total_memories: 1, total_personal: 0 },
                  topic: null,
                },
          ),
          deps = buildDeps({ mem, getConfig: () => ({ context: { brief: style }, verification: { enabled: false } }) }),
          handler = extractHandler(deps);
        return {
          deps,
          ask: async (prompt, contextWindow = 1_000_000) =>
            (await handler({ prompt }, { cwd: process.cwd(), model: { contextWindow } }))?.message.content,
          briefCalls: () => mem.mock.calls.filter(([cmd]) => cmd === 'brief').map(([, args]) => args),
        };
      };

    test('comes with the first prompt only, in full, on top of the per-prompt limit', async () => {
      const s = setup('full'),
        first = await s.ask('why fts5');
      expect(first).toContain('- [#900] [decision] Title 900');
      expect(first.length).toBeGreaterThan(12000);
      // Named in the brief, and still shown with its text because it matches the prompt.
      expect(first).toContain('What: Use FTS5');
      expect(await s.ask('and what about ranking')).toBeUndefined();
      expect(s.briefCalls()).toEqual([{ project: 'TestProject', style: 'full', 'token-budget': '15000' }]);
    });

    test('comes back after compaction, sized for the model in use by then', async () => {
      const { registerSessionCompact } = await import('../extensions/memory-layer/hooks/session-lifecycle.ts'),
        s = setup('full');
      let compact;
      registerSessionCompact({ on: (_e, cb) => (compact = cb), sendMessage: vi.fn() }, s.deps);
      await s.ask('why fts5');
      const { messages } = await compact({}, { cwd: process.cwd(), model: { contextWindow: 200_000 } });
      expect(messages[0].content).toContain('### Project Brief');
      expect(await s.ask('why fts5', 200_000)).not.toContain('### Project Brief');
      expect(s.briefCalls().map((args) => args['token-budget'])).toEqual(['15000', '3000']);
    });

    test('is not asked for when it is off', async () => {
      const s = setup('off');
      expect(await s.ask('why fts5')).not.toContain('### Project Brief');
      expect(s.briefCalls()).toEqual([]);
    });
  });

  test('new project format shows cross-project context', async () => {
    const callCount = { n: 0 },
      deps = buildDeps({
        mem: vi.fn().mockImplementation(() => {
          callCount.n++;
          // First call (project-specific) returns null → triggers cross-project
          if (callCount.n === 1) {
            return null;
          }
          return {
            observations: [],
            personal: [],
            stats: { total_memories: 5, total_personal: 0, active_workflows: 0 },
            topic: null,
          };
        }),
      }),
      handler = extractHandler(deps),
      result = await handler({}, { cwd: process.cwd() }),
      content = result.message.content;

    expect(content).toContain('new project');
  });

  test.each([
    ['with a prompt', { prompt: 'format code' }],
    ['without a prompt', {}],
  ])('personal preferences are injected %s (#373)', async (_label, event) => {
    const personal = [1, 2, 3, 4].map((id) => ({ id, title: `Preference ${id}`, type: 'preference' })),
      deps = buildDeps({
        mem: vi.fn().mockResolvedValue({
          observations: [],
          personal,
          stats: { total_memories: 10, total_personal: 4, active_workflows: 0 },
          topic: null,
        }),
      }),
      handler = extractHandler(deps),
      result = await handler(event, { cwd: process.cwd() }),
      content = result.message.content;

    expect(content).toContain('### Personal Preferences');
    expect(content).toContain('- Preference 1');
    expect(content).toContain('- Preference 3');
    // Capped at PERSONAL_INJECT_LIMIT (3).
    expect(content).not.toContain('Preference 4');
  });

  test('caps injected context size while preserving essential memory details', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-context-cap-'));
    fs.writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ description: `LaPis ${'very long project summary '.repeat(200)}` }),
    );
    const deps = buildDeps({
        mem: vi.fn().mockResolvedValue({
          observations: [
            {
              type: 'decision',
              title: 'Use SQLite FTS5',
              trust_score: 0.95,
              content: `**What**: Use FTS5 ${'extra detail '.repeat(100)}\n**Why**: No external deps ${'extra detail '.repeat(100)}\n**Where**: src/memory-domain/search.js`,
            },
          ],
          personal: [],
          stats: { total_memories: 10, total_personal: 0, active_workflows: 0 },
          topic: 'fts5',
        }),
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'TestRepo',
            path: tempDir,
            file_count: 100,
            symbol_count: 500,
            indexed_at: '2026-05-29T00:00:00Z',
          },
        ]),
      }),
      handler = extractHandler(deps),
      result = await handler({ prompt: 'why fts5' }, { cwd: tempDir }),
      content = result.message.content;

    expect(content.length).toBeLessThanOrEqual(1800);
    expect(content).toContain('Project: **TestRepo**');
    expect(content).toContain('[decision] Use SQLite FTS5');
    expect(content).toContain('What: Use FTS5');
  });

  test('a second repo with the same folder name: says how to index it, and keeps the shared project afterwards', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-same-name-')),
      first = path.join(tmp, 'work', 'api'),
      second = path.join(tmp, 'home', 'api');
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(path.join(second, '.git'), { recursive: true });
    fs.mkdirSync(path.join(second, 'src'));
    try {
      const repos = [{ name: 'api', path: first, file_count: 1, symbol_count: 1 }],
        deps = buildDeps({
          state: { currentProject: 'api', injected: {}, sessionId: 1 },
          getKnownRepos: vi.fn().mockResolvedValue(repos),
        }),
        handler = extractHandler(deps),
        { content } = (await handler({}, { cwd: path.join(second, 'src') })).message;
      expect(content).toContain('Code index: not indexed for this project');
      expect(content).toContain(`index-repo --path ${second} --name api@home\``);

      repos.push({ name: 'api@home', path: second, file_count: 1, symbol_count: 1 });
      await handler({}, { cwd: second });
      expect(deps.state.currentProject).toBe('api');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('self-heals stale currentProject when path-resolved repo name differs', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-self-heal-rename-')),
      deps = buildDeps({
        state: { currentProject: 'work', injected: {}, sessionId: 1 },
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'netcrawl',
            path: tempDir,
            file_count: 10,
            symbol_count: 50,
            indexed_at: '2026-05-29T00:00:00Z',
          },
        ]),
      }),
      handler = extractHandler(deps);

    await handler({}, { cwd: tempDir });

    expect(deps.state.currentProject).toBe('netcrawl');
  });

  test('keeps the project that LAPIS_PROJECT_KEY names, also inside an indexed repo', async () => {
    process.env.LAPIS_PROJECT_KEY = 'User:Alice';
    try {
      const deps = buildDeps({
          state: { currentProject: 'user:alice', injected: {}, sessionId: 1 },
          getKnownRepos: vi.fn().mockResolvedValue([{ name: 'TestRepo', path: process.cwd() }]),
        }),
        handler = extractHandler(deps),
        projects = () => deps.mem.mock.calls.filter(([, args]) => 'project' in args).map(([, args]) => args.project);
      await handler({ prompt: 'why fts5' }, { cwd: process.cwd() });
      await handler({ prompt: 'and ranking?' }, { cwd: process.cwd() });

      expect(deps.state.currentProject).toBe('user:alice');
      expect(new Set(projects())).toEqual(new Set(['user:alice']));
    } finally {
      delete process.env.LAPIS_PROJECT_KEY;
    }
  });

  test('does not self-heal to a parent repo when cwd is inside a nested child repo', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-self-heal-nested-')),
      parentDir = path.join(root, 'work'),
      childDir = path.join(parentDir, 'netcrawl');
    fs.mkdirSync(childDir, { recursive: true });
    const deps = buildDeps({
        state: { currentProject: 'netcrawl', injected: {}, sessionId: 1 },
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'work',
            path: parentDir,
            file_count: 100,
            symbol_count: 500,
            indexed_at: '2026-05-29T00:00:00Z',
          },
          {
            name: 'netcrawl',
            path: childDir,
            file_count: 20,
            symbol_count: 80,
            indexed_at: '2026-05-29T00:00:00Z',
          },
        ]),
      }),
      handler = extractHandler(deps);

    await handler({}, { cwd: childDir });

    expect(deps.state.currentProject).toBe('netcrawl');
  });

  test('navigation prompts render up to the context budget prompt_inject_limit', async () => {
    // Budget-driven since P1: the old hard-coded 1/2 slice ignored both the
    // fetched count and the configured budget. The default budget is 5.
    const observations = Array.from({ length: 7 }, (_, i) => ({
      type: 'architecture',
      title: `Memory ${i + 1}`,
      trust_score: 0.95,
      content: `**Where**: extensions/memory-layer/hooks/context-injection.ts wires startup context ${i + 1}`,
    }));
    const deps = buildDeps({
        mem: vi.fn().mockResolvedValue({
          observations: [
            {
              type: 'architecture',
              title: 'Context hook module',
              trust_score: 0.95,
              content: '**Where**: extensions/memory-layer/hooks/context-injection.ts wires startup context',
            },
            {
              type: 'architecture',
              title: 'Extension composition module',
              trust_score: 0.95,
              content: '**Where**: extensions/memory-layer/index.ts registers the hooks',
            },
            ...observations,
          ],
          personal: [],
          stats: { total_memories: 10, total_personal: 0, active_workflows: 0 },
          topic: 'context hook',
        }),
      }),
      handler = extractHandler(deps),
      result = await handler({ prompt: 'Where is automatic project memory context wired?' }, { cwd: process.cwd() }),
      content = result.message.content;

    expect(content).toContain('[architecture] Context hook module');
    expect(content).toContain('[architecture] Extension composition module');
    expect(content).toContain('[architecture] Memory 3');
    // Navigation prompts render navigation_inject_limit (8) of the nine.
    expect(content).toContain('[architecture] Memory 6');
    expect(content).not.toContain('[architecture] Memory 7');
  });
});

describe('map cards', () => {
  it("adds the cards of the prompt's file once per session", async () => {
    const guide = {
        folder_guide: null,
        cards: [{ path: 'map/objects/camera.md', summary: 'Public feeds.', hits: 'the live map', notes: [] }],
      },
      deps = buildDeps({
        getKnownRepos: vi.fn().mockResolvedValue([{ name: 'TestRepo', path: process.cwd() }]),
        mem: vi.fn(async (command) => {
          if (command === 'coding-context') {
            return { data: { target: { file: 'src/camera.ts' }, guide } };
          }
          return { observations: [], personal: [], stats: { total_memories: 1, total_personal: 0 }, topic: null };
        }),
      }),
      handler = extractHandler(deps),
      ask = () => handler({ prompt: 'fix the bug in src/camera.ts' }, { cwd: process.cwd() });
    expect((await ask()).message.content).toContain('- `map/objects/camera.md`: Public feeds.\n  Hits: the live map');
    expect(await ask()).toBeUndefined();
  });
});

describe('extractFilePaths', () => {
  it('should extract file paths from memory content', () => {
    const content =
        '**What**: Search module\n**Why**: FTS5\n**Where**: src/memory-domain/search.js handles FTS5 queries',
      paths = extractFilePaths(content);
    expect(paths).toContain('src/memory-domain/search.js');
  });

  it('should extract multiple paths and deduplicate', () => {
    const content =
        '**Where**: src/memory-domain/search.js and src/memory-domain/context.js also uses src/memory-domain/search.js',
      paths = extractFilePaths(content);
    expect(paths).toEqual(['src/memory-domain/search.js', 'src/memory-domain/context.js']);
  });

  it('should limit to 3 paths', () => {
    const content = 'src/a.js src/b.js src/c.js src/d.js src/e.js',
      paths = extractFilePaths(content);
    expect(paths.length).toBe(3);
  });

  it('should return empty array for content without paths', () => {
    const paths = extractFilePaths('No file paths here, just a decision about architecture.');
    expect(paths).toEqual([]);
  });

  it('should ignore short strings without slashes', () => {
    const paths = extractFilePaths('Used test.js in the project');
    expect(paths).toEqual([]);
  });

  it('should extract paths from backtick-wrapped content', () => {
    const content = 'Module is `src/code-index/scanner.js` and also `src/code-index/parser-registry.js`',
      paths = extractFilePaths(content);
    expect(paths).toContain('src/code-index/scanner.js');
    expect(paths).toContain('src/code-index/parser-registry.js');
  });
});
