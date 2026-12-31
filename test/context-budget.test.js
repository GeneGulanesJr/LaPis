// P1: the model-aware context budget. One accessor (getContextBudget) with flat
// large-context defaults from config.context, scaling down for small windows,
// shared by Pi, Claude Code, Hermes, MCP and the memory tools.
const path = require('node:path'),
  {
    getContextBudget,
    buildContextBlock,
    buildContextSections,
    CONTEXT_BUDGET_FLOOR,
  } = require('../src/hooks-engine/context-builder'),
  { DEFAULTS } = require('../config');

describe('getContextBudget', () => {
  test('flat large-context defaults when no window is known', () => {
    const b = getContextBudget({ config: { context: DEFAULTS.context } });
    expect(b).toMatchObject({
      max_injected_chars: 12000,
      token_budget: 8000,
      prompt_inject_limit: 5,
      snippet_chars: 600,
      preflight: { code: 10, memory: 5, docs: 3 },
      search_max_rows: 200,
      window: null,
      scaled: false,
    });
    expect(b.truncate_content_chars).toBe(300); // derived: snippet_chars / 2
  });

  test('scales down for a small window to the documented floor', () => {
    const b = getContextBudget({ config: { context: DEFAULTS.context }, contextWindow: 8000 });
    expect(b).toMatchObject({
      token_budget: CONTEXT_BUDGET_FLOOR.token_budget,
      max_injected_chars: CONTEXT_BUDGET_FLOOR.max_injected_chars,
      prompt_inject_limit: CONTEXT_BUDGET_FLOOR.prompt_inject_limit,
      snippet_chars: CONTEXT_BUDGET_FLOOR.snippet_chars,
      preflight: { ...CONTEXT_BUDGET_FLOOR.preflight },
      search_max_rows: CONTEXT_BUDGET_FLOOR.search_max_rows,
      scaled: true,
      window: 8000,
    });
    expect(b.truncate_content_chars).toBe(100);
  });

  test('scales proportionally at 128k and stays capped at the configured max for 200k+', () => {
    const mid = getContextBudget({ config: { context: DEFAULTS.context }, contextWindow: 128000 });
    expect(mid.token_budget).toBe(6400); // 128k/20
    expect(mid.prompt_inject_limit).toBe(4);

    for (const w of [200000, 1000000]) {
      const big = getContextBudget({ config: { context: DEFAULTS.context }, contextWindow: w });
      expect(big.token_budget).toBe(DEFAULTS.context.token_budget);
      expect(big.max_injected_chars).toBe(DEFAULTS.context.max_injected_chars);
      expect(big.prompt_inject_limit).toBe(DEFAULTS.context.prompt_inject_limit);
    }
  });

  test('config.context values override the defaults', () => {
    const b = getContextBudget({ config: { context: { token_budget: 3000, preflight: { code: 7 } } } });
    expect(b.token_budget).toBe(3000);
    expect(b.preflight.code).toBe(7);
    expect(b.preflight.memory).toBe(5); // untouched default
  });

  test('a partial config object never yields NaN or zero budgets', () => {
    const b = getContextBudget({ config: { context: { token_budget: 'nope', snippet_chars: 0 } } });
    expect(b.token_budget).toBeGreaterThan(0);
    expect(b.snippet_chars).toBeGreaterThan(0);
  });

  test('env overrides flow through getConfig (LAPIS_CONTEXT_TOKEN_BUDGET)', () => {
    const prev = process.env.LAPIS_CONTEXT_TOKEN_BUDGET,
      { resetConfigCache } = require('../config');
    try {
      process.env.LAPIS_CONTEXT_TOKEN_BUDGET = '4321';
      resetConfigCache();
      expect(getContextBudget().token_budget).toBe(4321);
    } finally {
      if (prev === undefined) {
        delete process.env.LAPIS_CONTEXT_TOKEN_BUDGET;
      } else {
        process.env.LAPIS_CONTEXT_TOKEN_BUDGET = prev;
      }
      resetConfigCache();
    }
  });
});

describe('navigation limit and explicit window override', () => {
  test('navigation prompts get their own budget-scaled limit (8 default, 2 floor)', () => {
    const flat = getContextBudget({ config: { context: DEFAULTS.context } }),
      floor = getContextBudget({ config: { context: DEFAULTS.context }, contextWindow: 8000 });
    expect(flat.prompt_inject_limit).toBe(5);
    expect(flat.navigation_inject_limit).toBe(8);
    // The old 2-vs-1 navigation ratio comes back at the small-window floor.
    expect(floor.prompt_inject_limit).toBe(1);
    expect(floor.navigation_inject_limit).toBe(2);
  });

  test('a navigation prompt renders more memories than a policy prompt', () => {
    const obs = Array.from({ length: 9 }, (_, i) => ({
        id: i + 1,
        title: `Memory ${i + 1}`,
        type: 'decision',
        content: `**What**: thing ${i + 1}`,
        scope: 'project',
        trust_score: 0.8,
      })),
      render = (promptQuery) =>
        buildContextBlock({
          promptQuery,
          currentProject: 'p',
          projectDir: '/tmp/p',
          cwdRepo: null,
          isStale: false,
          isNewProject: false,
          effectiveObservations: obs,
          personal: [],
          effectiveStats: { total_memories: 9, total_personal: 0 },
          topic: null,
          budget: getContextBudget({ config: {} }),
        }).join('\n'),
      policy = render('what should the agent do'),
      nav = render('where is the module path');
    expect(policy).toContain('Memory 5');
    expect(policy).not.toContain('Memory 6');
    expect(nav).toContain('Memory 8');
    expect(nav).not.toContain('Memory 9');
  });

  test('a host without a window API can declare one via context.window', () => {
    // Claude Code / Hermes / MCP hooks have no model window in their payload.
    const declared = getContextBudget({
      config: { context: { ...DEFAULTS.context, window: 8000 } },
    });
    expect(declared.scaled).toBe(true);
    expect(declared.window).toBe(8000);
    expect(declared.token_budget).toBe(CONTEXT_BUDGET_FLOOR.token_budget);

    // The host-reported window still wins over the declared one.
    const reported = getContextBudget({
      config: { context: { ...DEFAULTS.context, window: 8000 } },
      contextWindow: 1_000_000,
    });
    expect(reported.token_budget).toBe(DEFAULTS.context.token_budget);
  });

  test('LAPIS_CONTEXT_WINDOW overrides the declared window', () => {
    const prev = process.env.LAPIS_CONTEXT_WINDOW,
      { resetConfigCache } = require('../config');
    try {
      process.env.LAPIS_CONTEXT_WINDOW = '64000';
      resetConfigCache();
      const b = getContextBudget();
      expect(b.window).toBe(64000);
      expect(b.token_budget).toBe(3200); // 64000 / 20
    } finally {
      if (prev === undefined) {
        delete process.env.LAPIS_CONTEXT_WINDOW;
      } else {
        process.env.LAPIS_CONTEXT_WINDOW = prev;
      }
      resetConfigCache();
    }
  });
});

describe('session-start brief budget', () => {
  const briefFor = (brief, contextWindow) =>
    getContextBudget({ config: { context: { ...DEFAULTS.context, brief } }, contextWindow }).brief;

  test.each([
    // 1.5% of the window, up to the ceiling of the style.
    ['full', 1_000_000, 15000],
    ['full', 200_000, 3000],
    ['index', 1_000_000, 5000],
    ['index', 200_000, 3000],
    // Unknown window: a small fixed size.
    ['full', undefined, 3000],
    ['index', undefined, 3000],
  ])('%s with a window of %s gets %i tokens', (style, window, tokens) => {
    expect(briefFor(style, window)).toEqual({ style, tokens });
  });

  test.each([
    ['off', 1_000_000],
    [undefined, 1_000_000],
    ['everything', 1_000_000],
    ['full', 8_000], // no room worth using in a small window
  ])('%s with a window of %s is off', (style, window) => {
    expect(briefFor(style, window)).toEqual({ style: 'off', tokens: 0 });
  });

  test('is off by default; LAPIS_CONTEXT_BRIEF turns it on and ignores a typo', () => {
    const { resetConfigCache } = require('../config');
    try {
      resetConfigCache();
      expect(getContextBudget().brief.style).toBe('off');
      for (const [value, style] of [
        ['index', 'index'],
        ['FULL', 'full'],
        ['ful', 'off'],
      ]) {
        vi.stubEnv('LAPIS_CONTEXT_BRIEF', value);
        resetConfigCache();
        expect(getContextBudget().brief.style).toBe(style);
      }
    } finally {
      vi.unstubAllEnvs();
      resetConfigCache();
    }
  });
});

describe('renderInjection honors the budget', () => {
  const { renderInjection } = require('../src/hooks-engine/injection'),
    render = (text, limit) => renderInjection({ sections: [{ key: 'a', keep: 1, lines: [text] }], limit });

  test('a single oversized section is cut at the limit and marked', () => {
    const { max_injected_chars: limit } = getContextBudget({ config: {} }),
      capped = render('x'.repeat(20000), limit);
    expect(limit).toBe(12000);
    expect(capped.length).toBe(12000);
    expect(capped.endsWith('…')).toBe(true);
  });

  test('short blocks pass through', () => {
    expect(render('short', 50)).toBe('short');
  });

  test('a title never blocks the full text, and the full text makes a later title redundant', () => {
    const title = { key: 'm:1', hash: null, lines: ['title'] },
      full = { key: 'm:1', hash: 'h1', lines: ['full text'] },
      section = (key, item) => ({ key, keep: 1, lines: [`# ${key}`], items: [item] }),
      record = {};
    expect(renderInjection({ sections: [section('a', title), section('b', full)], limit: 99, record })).toBe(
      '# a\ntitle\n\n# b\nfull text',
    );
    expect(renderInjection({ sections: [section('a', title)], limit: 99, record })).toBeNull();
    expect(renderInjection({ sections: [section('b', full), section('a', title)], limit: 99 })).toBe('# b\nfull text');
  });
});

describe('rendered memory count follows the budget', () => {
  const obs = (n) =>
    Array.from({ length: n }, (_, i) => ({
      id: i + 1,
      title: `Memory ${i + 1}`,
      type: 'decision',
      content: `**What**: thing ${i + 1}`,
      scope: 'project',
      trust_score: 0.8,
    }));

  const render = (bag) =>
    buildContextBlock({
      promptQuery: 'how does auth work',
      currentProject: 'p',
      projectDir: '/tmp/p',
      cwdRepo: null,
      isStale: false,
      isNewProject: false,
      effectiveObservations: bag.observations,
      personal: [],
      effectiveStats: { total_memories: 9, total_personal: 0 },
      topic: null,
      budget: bag.budget,
    }).join('\n');

  test('the default budget renders up to 5 memories', () => {
    const content = render({ observations: obs(9), budget: getContextBudget({ config: {} }) });
    expect(content).toContain('Memory 5');
    expect(content).not.toContain('Memory 6');
  });

  test('a smaller budget renders fewer (the old 1-memory behavior is the floor)', () => {
    const content = render({
      observations: obs(9),
      budget: getContextBudget({ config: {}, contextWindow: 8000 }),
    });
    expect(content).toContain('Memory 1');
    expect(content).not.toContain('Memory 2');
  });

  test('the snippet length follows snippet_chars', () => {
    const longObs = [
      {
        id: 1,
        title: 'Long memory',
        type: 'decision',
        content: `**What**: ${'A'.repeat(2000)}`,
        scope: 'project',
        trust_score: 0.8,
      },
    ];
    const big = render({ observations: longObs, budget: getContextBudget({ config: {} }) }),
      small = render({
        observations: longObs,
        budget: getContextBudget({ config: {}, contextWindow: 8000 }),
      });
    const snippetOf = (s) => s.split('\n').find((l) => l.trim().startsWith('What: '));
    expect(snippetOf(big).length).toBeGreaterThan(snippetOf(small).length);
    expect(snippetOf(big).trim().length).toBeLessThanOrEqual(600);
    expect(snippetOf(small).trim().length).toBeLessThanOrEqual(180);
  });
});

describe('transports share one budget accessor', () => {
  test('Pi hook passes the budget token-budget and preflight limits', async () => {
    const { registerBeforeAgentStart } = await import('../extensions/memory-layer/hooks/context-injection.ts');
    let handler;
    const calls = [],
      mem = vi.fn(async (cmd, args) => {
        calls.push({ cmd, args });
        return { observations: [], personal: [], stats: { total_memories: 1, total_personal: 0 } };
      });
    registerBeforeAgentStart(
      { on: (_e, cb) => (handler = cb) },
      {
        state: { currentProject: 'p', injected: {}, sessionId: 1 },
        mem,
        getKnownRepos: vi
          .fn()
          .mockResolvedValue([{ name: 'Repo', path: process.cwd(), file_count: 1, symbol_count: 2 }]),
        isRepoStale: vi.fn().mockReturnValue(false),
        getSettings: () => ({}),
        getConfig: () => ({ context: DEFAULTS.context }),
      },
    );
    await handler({ prompt: 'how does auth work?' }, { cwd: process.cwd(), model: { contextWindow: 1000000 } });
    const contextCall = calls.find((c) => c.cmd === 'context');
    expect(contextCall.args['token-budget']).toBe('8000');
    // Default fetch limit is the budget's prompt_inject_limit (5), not the old 3.
    expect(contextCall.args.limit).toBe('5');
  });

  test('Claude Code context-inject uses the same token budget', async () => {
    const { fetchContext } = require('../src/claude-code/context-inject'),
      calls = [],
      dispatch = async (cmd, args) => {
        calls.push({ cmd, args });
        return { observations: [], personal: [], stats: {} };
      };
    await fetchContext({ dispatch, project: 'p', limit: 5, query: 'q' });
    expect(calls[0].args['token-budget']).toBe('8000');
  });

  test('MCP memory-load-context uses the same budget and scales with ctx.contextWindow', () => {
    const { tools } = require('../src/mcp/tools'),
      tool = tools.find((t) => t.name === 'memory-load-context'),
      flat = tool.toCommand({ query: 'auth' }, { project: 'p' }),
      small = tool.toCommand({ query: 'auth' }, { project: 'p', contextWindow: 8000 });
    expect(flat.args['token-budget']).toBe('8000');
    expect(flat.args.limit).toBe('200');
    expect(small.args['token-budget']).toBe('500');
    expect(small.args.limit).toBe('50');
  });

  test('MCP memory-load-context without a topic returns the project brief as text', () => {
    const { tools } = require('../src/mcp/tools'),
      { toCallToolResult } = require('../src/mcp/translate-result'),
      tool = tools.find((t) => t.name === 'memory-load-context');
    expect(tool.toCommand({}, { project: 'p' })).toEqual({
      cmd: 'brief',
      args: { project: 'p', style: 'off', 'token-budget': '8000' },
    });
    const text = '### Project Brief\n- [decision] A (#1)';
    expect(toCallToolResult({ section: { lines: [] }, content: [{ type: 'text', text }] }).content[0].text).toBe(text);
  });

  test('the Pi memory-load-context tool defaults to the same budget', () => {
    const src = require('fs').readFileSync(
      path.join(__dirname, '..', 'extensions', 'memory-layer', 'tools', 'memory-tools.ts'),
      'utf8',
    );
    expect(src).toMatch(/getContextBudget\(\)/);
    expect(src).not.toMatch(/params\['token-budget'\]\s*\|\|\s*2000/);
  });
});

describe('preflight block survives the cap', () => {
  test('a long memory block does not push a large preflight block out', () => {
    const { preflightSections } = require('../src/hooks-engine/preflight-assembly'),
      { renderInjection } = require('../src/hooks-engine/injection'),
      sections = [
        ...buildContextSections({
          promptQuery: 'add duplicate notification prefs',
          currentProject: 'p',
          projectDir: '/tmp/p',
          cwdRepo: null,
          isStale: false,
          isNewProject: false,
          effectiveObservations: Array.from({ length: 5 }, (_, i) => ({
            id: i + 1,
            title: `Memory ${i}`,
            type: 'decision',
            content: `**What**: ${'details '.repeat(200)}`,
            trust_score: 0.8,
          })),
          personal: [],
          effectiveStats: { total_memories: 9, total_personal: 0 },
          topic: null,
        }),
        ...preflightSections({
          risk: 'high',
          recommended_action: 'Reuse the existing notification-prefs module.',
          duplicate_warnings: [{ symbol: 'notificationPrefs', file: 'src/prefs.js' }],
          likely_existing_code: [{ symbol: 'notificationPrefs', kind: 'function', file: 'src/prefs.js', line: 12 }],
          related_files: ['src/prefs.js', 'test/prefs.test.js'],
        }),
      ],
      capped = renderInjection({ sections, limit: getContextBudget({ config: {} }).max_injected_chars });
    expect(capped).toContain('### Preflight — Before Coding');
    expect(capped.length).toBeLessThanOrEqual(12000);
  });
});

describe('compaction planner threshold follows the model window', () => {
  test('defaultThresholdFor: half the window, 100k when unknown', async () => {
    const { defaultThresholdFor, readPlannerSettings } =
      await import('../extensions/memory-layer/hooks/decision-compaction-planner.ts');
    expect(defaultThresholdFor(undefined)).toBe(100_000);
    expect(defaultThresholdFor(0)).toBe(100_000);
    expect(defaultThresholdFor(200_000)).toBe(100_000);
    expect(defaultThresholdFor(1_000_000)).toBe(500_000);
    expect(defaultThresholdFor(8_000)).toBe(4000);

    const withWindow = readPlannerSettings({ compaction: { judg: 'heuristic-legacy' } }, 1_000_000);
    expect(withWindow.thresholdTokens).toBe(500_000);
    const explicit = readPlannerSettings(
      { compaction: { judg: 'heuristic-legacy', judgThresholdTokens: 1234 } },
      1_000_000,
    );
    expect(explicit.thresholdTokens).toBe(1234);
  });

  test('the file ledger is not truncated to the last 20 entries', () => {
    const src = require('fs').readFileSync(
      path.join(__dirname, '..', 'extensions', 'memory-layer', 'hooks', 'decision-compaction-planner.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/readFiles\.slice\(-20\)/);
    expect(src).not.toMatch(/modifiedFiles\.slice\(-20\)/);
  });
});

describe('claude-code injects memories at session start (no query)', () => {
  test('effectiveObservations are filled when query is null', async () => {
    const { collectContext } = require('../src/claude-code/context-inject'),
      bag = await collectContext({
        dispatch: async () => ({
          observations: [
            { id: 1, title: 'Decision A', type: 'decision', content: 'a' },
            {
              id: 2,
              title: 'Auto capture',
              type: 'discovery',
              content: '**What**: Auto-detected todo fix (confidence: 0.8)',
            },
          ],
          personal: [],
          stats: {},
        }),
        getKnownRepos: () => [],
        project: 'p',
        cwd: process.cwd(),
        query: null,
      });
    expect(bag.effectiveObservations.map((o) => o.title)).toEqual(['Decision A']);
    expect(bag.budget.token_budget).toBe(8000);
  });
});
