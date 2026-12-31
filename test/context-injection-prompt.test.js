import {
  extractUserPrompt,
  isHistoricalMemoryPrompt,
  isPreflightWorthyPrompt,
  isSourceAuthoritativePrompt,
  registerBeforeAgentStart,
} from '../extensions/memory-layer/hooks/context-injection.ts';
import { getContextBudget } from '../src/hooks-engine/context-builder.js';

// More matches than any prompt gets, each with a file path.
const manyMatches = () =>
  Array.from({ length: 12 }, (_, i) => ({
    type: 'decision',
    title: `Matched decision ${i + 1}.`,
    trust_score: 0.95,
    content: `**What**: Choice ${i + 1}\n**Why**: Reason ${i + 1}\n**Where**: src/file${i + 1}.js`,
  }));

describe('context injection prompt extraction', () => {
  test('uses the latest user message content parts', () => {
    const prompt = extractUserPrompt({
      messages: [
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: [{ type: 'text', text: 'Where is context injection wired?' }] },
      ],
    });

    expect(prompt).toBe('Where is context injection wired?');
  });

  test('falls back to prompt-like event fields', () => {
    expect(extractUserPrompt({ prompt: 'Why FTS5?' })).toBe('Why FTS5?');
  });

  test('returns null when no text prompt is available', () => {
    expect(extractUserPrompt({ messages: [{ role: 'assistant', content: 'Nope' }] })).toBeNull();
  });

  test('detects prompts that should inspect current source instead of auto memory', () => {
    expect(
      isSourceAuthoritativePrompt(
        'In the current source, what does rankObservations multiply by typeBoost? Answer from the code.',
      ),
    ).toBe(true);
    expect(isSourceAuthoritativePrompt('Where is automatic project memory context wired into the Pi extension?')).toBe(
      false,
    );
  });

  test('detects historical memory prompts', () => {
    expect(isHistoricalMemoryPrompt('Why did LaPis choose SQLite FTS5?')).toBe(true);
    expect(isHistoricalMemoryPrompt('What bug led to the createDb pattern?')).toBe(true);
    expect(isHistoricalMemoryPrompt('In the current source, what does rankObservations multiply?')).toBe(false);
  });

  test('source-authoritative prompts bypass memory facts but keep code lookup guidance', async () => {
    let handler;
    const pi = {
        on: vi.fn((_eventName, callback) => {
          handler = callback;
        }),
      },
      deps = {
        state: { currentProject: 'PiMemoryExtension', injected: {}, sessionId: 1 },
        mem: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'PiMemoryExtension',
            path: process.cwd(),
            file_count: 292,
            symbol_count: 6913,
            indexed_at: '2026-05-24 00:00:00',
          },
        ]),
        isRepoStale: vi.fn(),
      };

    registerBeforeAgentStart(pi, deps);
    const result = await handler(
      {
        messages: [
          {
            role: 'user',
            content: 'In the current source, what fields does context return? Answer from the code.',
          },
        ],
      },
      { cwd: process.cwd() },
    );

    expect(deps.mem).not.toHaveBeenCalled();
    // Only the guidance counts as sent, no memory.
    expect(Object.keys(deps.state.injected)).toEqual(['s:code-guidance']);
    expect(result.message.content).toContain('## Code Lookup Guidance (repo `PiMemoryExtension`)');
    expect(result.message.content).toContain('read the file when you know it');
    expect(result.message.content).toContain('rg -n "<symbol>" <narrow-path>');
    expect(result.message.content).toContain('`memory-code search` only when the file/symbol is unknown');
    expect(result.message.content).not.toContain('Prompt-Matched Memory');
  });

  test('promptless startup injects project summary with saved memories, not with auto-captured ones', async () => {
    let handler;
    const pi = {
        on: vi.fn((_eventName, callback) => {
          handler = callback;
        }),
      },
      deps = {
        state: { currentProject: 'PiMemoryExtension', injected: {}, sessionId: 1 },
        mem: vi.fn().mockResolvedValue({
          observations: [
            { type: 'decision', title: 'Prior decision', trust_score: 0.95 },
            {
              type: 'decision',
              title: 'Noisy guess',
              trust_score: 0.95,
              content: '**What**: Auto-detected architecture choice (confidence: high)',
            },
          ],
          personal: [{ title: 'Personal preference' }],
          stats: { total_memories: 42, total_personal: 1, active_workflows: 0 },
          topic: null,
        }),
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'PiMemoryExtension',
            path: process.cwd(),
            file_count: 292,
            symbol_count: 6913,
            indexed_at: '2026-05-24 00:00:00',
          },
        ]),
        isRepoStale: vi.fn().mockReturnValue(false),
      };

    registerBeforeAgentStart(pi, deps);
    const result = await handler({}, { cwd: process.cwd() }),
      content = result.message.content;

    expect(deps.mem).toHaveBeenCalledWith(
      'context',
      expect.objectContaining({ project: 'PiMemoryExtension', limit: '1' }),
    );
    // Rich format: structured sections with Project Context
    expect(content).toContain('## Memory Context (auto-loaded)');
    expect(content).toContain('### Project Context');
    expect(content).toContain('Code index: `PiMemoryExtension`');
    expect(content).toContain('Prior decision');
    expect(content).not.toContain('Noisy guess');
    expect(content).toContain('Personal preference');
  });

  test('policy prompt injects memories up to the prompt limit and omits Related paths', async () => {
    let handler;
    const pi = {
        on: vi.fn((_eventName, callback) => {
          handler = callback;
        }),
      },
      deps = {
        state: { currentProject: 'PiMemoryExtension', injected: {}, sessionId: 1 },
        mem: vi.fn().mockResolvedValue({
          observations: manyMatches(),
          personal: [],
          stats: { total_memories: 42, total_personal: 0, active_workflows: 0 },
          topic: 'benchmark',
        }),
        getKnownRepos: vi.fn().mockResolvedValue([]),
        isRepoStale: vi.fn().mockReturnValue(false),
      };

    registerBeforeAgentStart(pi, deps);
    const prompt = 'what should the agent do before relying on stale code-memory results?',
      limit = getContextBudget().prompt_inject_limit,
      content = (await handler({ prompt }, { cwd: process.cwd() })).message.content;

    expect(deps.mem).toHaveBeenCalledWith(
      'context',
      expect.objectContaining({ project: 'PiMemoryExtension', limit: String(limit), query: prompt }),
    );
    expect(content).toContain('### Prompt-Matched Memory');
    expect(content).toContain('What: Choice 1 Why: Reason 1 Where: src/file1.js');
    expect(content).toContain(`Matched decision ${limit}.`);
    expect(content).not.toContain(`Matched decision ${limit + 1}.`);
    expect(content).not.toContain('Related:');
  });

  test('navigation prompt injects more memories and includes Related paths', async () => {
    let handler;
    const pi = {
        on: vi.fn((_eventName, callback) => {
          handler = callback;
        }),
      },
      deps = {
        state: { currentProject: 'PiMemoryExtension', injected: {}, sessionId: 1 },
        mem: vi.fn().mockResolvedValue({
          observations: manyMatches(),
          personal: [],
          stats: { total_memories: 42, total_personal: 0, active_workflows: 0 },
          topic: 'benchmark',
        }),
        getKnownRepos: vi.fn().mockResolvedValue([]),
        isRepoStale: vi.fn().mockReturnValue(false),
      };

    registerBeforeAgentStart(pi, deps);
    const prompt = 'identify the current search module path',
      limit = getContextBudget().navigation_inject_limit,
      content = (await handler({ prompt }, { cwd: process.cwd() })).message.content;

    expect(limit).toBeGreaterThan(getContextBudget().prompt_inject_limit);
    expect(content).toContain(`Matched decision ${limit}.`);
    expect(content).toContain(`Related: \`src/file${limit}.js\``);
    expect(content).not.toContain(`Matched decision ${limit + 1}.`);
  });

  test('historical prompt suppresses stale code verification warning', async () => {
    let handler;
    const pi = {
        on: vi.fn((_eventName, callback) => {
          handler = callback;
        }),
      },
      deps = {
        state: { currentProject: 'PiMemoryExtension', injected: {}, sessionId: 1 },
        mem: vi.fn().mockResolvedValue({
          observations: [
            {
              type: 'architecture',
              title: 'SQLite FTS5 rationale',
              trust_score: 0.95,
              content: '**Why**: Avoid external services\n**Where**: src/memory-domain/search.js',
            },
          ],
          personal: [],
          stats: { total_memories: 42, total_personal: 0, active_workflows: 0 },
          topic: 'why fts5',
        }),
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'PiMemoryExtension',
            path: process.cwd(),
            file_count: 292,
            symbol_count: 6913,
            indexed_at: '2026-05-24 00:00:00',
          },
        ]),
        isRepoStale: vi.fn().mockReturnValue(true),
      };

    registerBeforeAgentStart(pi, deps);
    const result = await handler({ prompt: 'Why did LaPis choose SQLite FTS5?' }, { cwd: process.cwd() }),
      content = result.message.content;

    // Historical prompt: stale warning suppressed, code index still shown
    expect(content).toContain('Code index: `PiMemoryExtension`');
    expect(content).not.toContain('Stale code index');
    expect(content).toContain('Why: Avoid external services Where: src/memory-domain/search.js');
  });

  test('coding prompt auto-injects coding-context after preflight', async () => {
    let handler;
    const pi = {
        on: vi.fn((_eventName, callback) => {
          handler = callback;
        }),
      },
      deps = {
        state: { currentProject: 'PiMemoryExtension', injected: {}, sessionId: 1 },
        mem: vi.fn(async (cmd) => {
          if (cmd === 'context') {
            return {
              observations: [],
              personal: [],
              stats: { total_memories: 42, total_personal: 0, active_workflows: 0 },
              topic: null,
            };
          }
          if (cmd === 'preflight') {
            return {
              likely_existing_code: [{ symbol: 'saveUser', file: 'src/users.js', line: 4, kind: 'function' }],
              related_files: ['src/users.js'],
              duplicate_warnings: [],
              risk: 'medium',
              recommended_action: 'Review saveUser before editing.',
            };
          }
          if (cmd === 'coding-context') {
            return {
              target: { symbol: 'saveUser', file: 'src/users.js' },
              summary: { risk: 'medium', review_bar: 'normal-plus', affected_files: 2 },
              related_files: ['src/users.js', 'src/routes.js'],
              likely_tests: [{ file: 'test/users.test.js', reasons: ['imports target file'] }],
              partial_errors: [],
            };
          }
          return null;
        }),
        getKnownRepos: vi.fn().mockResolvedValue([
          {
            name: 'PiMemoryExtension',
            path: process.cwd(),
            file_count: 292,
            symbol_count: 6913,
            indexed_at: '2026-05-24 00:00:00',
          },
        ]),
        isRepoStale: vi.fn().mockReturnValue(false),
      };

    registerBeforeAgentStart(pi, deps);
    const prompt = 'fix saveUser so it validates input',
      result = await handler({ prompt }, { cwd: process.cwd() }),
      content = result.message.content;

    expect(deps.mem).toHaveBeenCalledWith(
      'preflight',
      expect.objectContaining({ repo: 'PiMemoryExtension', task: prompt }),
    );
    // The file picks the right one of several symbols with the same name.
    expect(deps.mem).toHaveBeenCalledWith('coding-context', {
      repo: 'PiMemoryExtension',
      symbol: 'saveUser',
      file: 'src/users.js',
      depth: '2',
      top: '25',
    });
    expect(content).toContain('### Preflight — Before Coding');
    expect(content).toContain('### Coding Context — Before Editing');
    expect(content).toContain('Target: `saveUser`');
    expect(content).toContain('Likely tests: `test/users.test.js`');
  });
});

describe('preflight-worthiness detection', () => {
  test('triggers on coding action verbs', () => {
    expect(isPreflightWorthyPrompt('add notification preferences')).toBe(true);
    expect(isPreflightWorthyPrompt('create a new endpoint for auth')).toBe(true);
    expect(isPreflightWorthyPrompt('fix the memory leak in context injection')).toBe(true);
    expect(isPreflightWorthyPrompt('implement retry logic for failed requests')).toBe(true);
    expect(isPreflightWorthyPrompt('refactor the data access layer')).toBe(true);
    expect(isPreflightWorthyPrompt('update the CLI to support new flags')).toBe(true);
    expect(isPreflightWorthyPrompt('build a dashboard for monitoring')).toBe(true);
    expect(isPreflightWorthyPrompt('write a test for the new component')).toBe(true);
    expect(isPreflightWorthyPrompt('extract the common logic into a utility')).toBe(true);
  });

  test('triggers on feature/bug keywords', () => {
    expect(isPreflightWorthyPrompt('feature: support dark mode')).toBe(true);
    expect(isPreflightWorthyPrompt('bug: context injection fails on empty prompts')).toBe(true);
    expect(isPreflightWorthyPrompt('issue #42: migrate to new API')).toBe(true);
    expect(isPreflightWorthyPrompt('the test suite is failing')).toBe(true);
    expect(isPreflightWorthyPrompt('add a route for /api/health')).toBe(true);
  });

  test('triggers on intent phrases', () => {
    expect(isPreflightWorthyPrompt('make it so that the cache auto-clears')).toBe(true);
    expect(isPreflightWorthyPrompt('ensure all errors are logged')).toBe(true);
    expect(isPreflightWorthyPrompt('need to add validation')).toBe(true);
    expect(isPreflightWorthyPrompt("let's move the config to a separate package")).toBe(true);
    expect(isPreflightWorthyPrompt('I should add a guard clause here')).toBe(true);
  });

  test('does NOT trigger on navigation prompts', () => {
    expect(isPreflightWorthyPrompt('where is context injection implemented?')).toBe(false);
    expect(isPreflightWorthyPrompt('what module handles search?')).toBe(false);
    expect(isPreflightWorthyPrompt('show me the file path for the gateway')).toBe(false);
  });

  test('does NOT trigger on historical memory prompts', () => {
    expect(isPreflightWorthyPrompt('why did LaPis choose SQLite FTS5?')).toBe(false);
    expect(isPreflightWorthyPrompt('what was the rationale for the decision?')).toBe(false);
    expect(isPreflightWorthyPrompt('what bug led to the refactor?')).toBe(false);
  });

  test('does NOT trigger on source-authoritative prompts', () => {
    expect(isPreflightWorthyPrompt('In the current source, what does rankObservations do?')).toBe(false);
    expect(isPreflightWorthyPrompt('answer from the code')).toBe(false);
  });

  test('does NOT trigger on pure question prompts', () => {
    expect(isPreflightWorthyPrompt('what is LaPis?')).toBe(false);
    expect(isPreflightWorthyPrompt('how many tests are there?')).toBe(false);
    expect(isPreflightWorthyPrompt('does the extension support Windows?')).toBe(false);
    expect(isPreflightWorthyPrompt('can you explain the memory domain architecture?')).toBe(false);
    expect(isPreflightWorthyPrompt('tell me about the context injection flow')).toBe(false);
  });

  test('returns false for null/empty prompts', () => {
    expect(isPreflightWorthyPrompt(null)).toBe(false);
    expect(isPreflightWorthyPrompt('')).toBe(false);
  });
});
