import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  normalizeToolResult,
  toolProgressResult,
  toolTextResult,
} from '../extensions/memory-layer/tools/tool-result.ts';
import { formatCodeResult } from '../extensions/memory-layer/tools/format-code-result.ts';
import { registerCodeTools } from '../extensions/memory-layer/tools/code-tools.ts';
import { registerDocTools } from '../extensions/memory-layer/tools/doc-tools.ts';
import { registerMemoryTools } from '../extensions/memory-layer/tools/memory-tools.ts';
import { registerToolGuardrails } from '../extensions/memory-layer/hooks/tool-guardrails.ts';
import { registerTrustSync } from '../extensions/memory-layer/hooks/trust-sync.ts';
import { renderCompactToolResult } from '../extensions/memory-layer/tools/render.ts';

function captureTool(register, deps) {
  let registered;
  register(
    {
      registerTool(tool) {
        registered = tool;
      },
      registerCommand() {},
    },
    deps,
  );
  if (!registered) {
    throw new Error('tool was not registered');
  }
  return registered;
}

function captureNamedTool(register, deps, toolName) {
  let registered;
  register(
    {
      registerTool(tool) {
        if (tool.name === toolName) {
          registered = tool;
        }
      },
      registerCommand() {},
    },
    deps,
  );
  if (!registered) {
    throw new Error(`${toolName} tool was not registered`);
  }
  return registered;
}

function expectRenderable(result) {
  expect(result).toBeTruthy();
  expect(Array.isArray(result.content)).toBe(true);
  expect(result.content.length).toBeGreaterThan(0);
  expect(result.content.every((item) => item && typeof item === 'object')).toBe(true);
  expect(result.content.filter((item) => item.type === 'text').every((item) => typeof item.text === 'string')).toBe(
    true,
  );
  expect(result.details).toBeTruthy();
  expect(typeof result.details).toBe('object');
}

function captureHook(register, deps, eventName) {
  let registered;
  register(
    {
      on(name, handler) {
        if (name === eventName) {
          registered = handler;
        }
      },
    },
    deps,
  );
  if (!registered) {
    throw new Error(`${eventName} hook was not registered`);
  }
  return registered;
}

describe('memory tool renderer safety', () => {
  it('keeps full tool content while limiting terminal result previews', () => {
    const text = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n'),
      result = normalizeToolResult({ content: [{ type: 'text', text }], details: { full: true } }),
      theme = { fg: (_name, value) => value },
      collapsed = renderCompactToolResult(result, { expanded: false }, theme).render(120).join('\n'),
      expanded = renderCompactToolResult(result, { expanded: true }, theme).render(120).join('\n');

    expect(result.content[0].text).toBe(text);
    expect(collapsed).toContain('line 1');
    expect(collapsed).toContain('line 2');
    expect(collapsed).not.toContain('line 3');
    expect(collapsed).toContain('18 more terminal lines hidden');
    expect(expanded).toContain('line 20');
  });

  it('blocks accidental memory-get content from another project unless explicitly allowed', async () => {
    const tool = captureNamedTool(
        registerMemoryTools,
        {
          state: { currentProject: 'PiMemoryExtension' },
          mem: vi.fn().mockResolvedValue({
            id: 2,
            title: 'Other project memory',
            type: 'decision',
            scope: 'project',
            project: 'Aelvyril',
            content: 'large unrelated content',
          }),
          memCmd: vi.fn(),
          trustIcon: vi.fn(),
        },
        'memory-get',
      ),
      blocked = await tool.execute('id', { id: 2 }, undefined, vi.fn(), {}),
      allowed = await tool.execute('id', { id: 2, allow_cross_project: true }, undefined, vi.fn(), {});

    expectRenderable(blocked);
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0].text).toContain('belongs to project "Aelvyril"');
    expect(blocked.content[0].text).not.toContain('large unrelated content');
    expectRenderable(allowed);
    expect(allowed.isError).not.toBe(true);
    expect(allowed.content[0].text).toContain('large unrelated content');
  });

  it('memory-get reads several memories in one call and reports the ones it cannot give', async () => {
    const memory = (id, project = 'app') => ({
        id,
        title: `T${id}`,
        type: 'decision',
        scope: 'project',
        project,
        content: `body ${id}`,
      }),
      mem = vi.fn().mockResolvedValue({
        memories: [memory(1), memory(2, 'other')],
        errors: [{ id: 9, error: 'Observation not found' }],
      }),
      state = {
        currentProject: 'app',
        pendingRecallFeedback: new Map([
          [1, {}],
          [2, {}],
          [5, {}],
        ]),
      },
      tool = captureNamedTool(registerMemoryTools, { state, mem, memCmd: vi.fn(), trustIcon: vi.fn() }, 'memory-get'),
      { content, isError } = await tool.execute('id', { ids: [1, 2, 9] }, undefined, vi.fn(), {});
    expect(mem).toHaveBeenCalledWith('get', { id: '1,2,9' });
    expect(isError).not.toBe(true);
    expect(content[0].text).toContain('body 1');
    expect(content[0].text).not.toContain('body 2');
    expect(content[0].text).toContain('Memory #2 belongs to project "other"');
    expect(content[0].text).toContain('Memory #9: Observation not found');
    expect([...state.pendingRecallFeedback.keys()]).toEqual([5]);
    expect((await tool.execute('id', {}, undefined, vi.fn(), {})).isError).toBe(true);
  });

  it.each(['memory-save', 'memory-save-classified'])('%s counts and lists only what was saved', async (name) => {
    const state = { currentProject: 'app', memoriesSavedThisSession: 0, savedMemoryNotes: [] },
      mem = vi.fn(),
      tool = captureNamedTool(registerMemoryTools, { state, mem, memCmd: vi.fn(), trustIcon: vi.fn() }, name),
      save = (answer, title) => {
        mem.mockResolvedValueOnce(answer);
        return tool.execute('id', { title, content: '**What**: x' }, undefined, vi.fn(), {});
      };
    await save({ status: 'potential_duplicate', matches: [{ id: 1, title: 'Use WAL', similarity: 90 }] }, 'Use WAL');
    await save(null, 'No answer');
    if (name === 'memory-save-classified') {
      await save({ error: 'Refusing to save: prompt injection detected' }, 'Injection');
      await save({ refused: true, message: 'no' }, 'Refused');
    }
    expect(state).toMatchObject({ memoriesSavedThisSession: 0, savedMemoryNotes: [] });

    await save({ id: 7, title: 'Use FTS5' }, 'Use FTS5');
    expect(state.memoriesSavedThisSession).toBe(1);
    // A classified text can be a stored attack: the session summary counts it, but never repeats it.
    expect(state.savedMemoryNotes).toEqual(
      name === 'memory-save' ? [{ title: 'Use FTS5', content: '**What**: x' }] : [],
    );
  });

  it('memory-load-context prints the memories, not only their titles', async () => {
    const mem = vi.fn().mockResolvedValue({
        observations: [
          {
            id: 1,
            type: 'decision',
            title: 'Use WAL',
            content: '**What**: WAL mode\n**Why**: readers',
            trust_score: 1,
          },
          { id: 2, type: 'bugfix', title: 'Long one', content: 'What: in short', _truncated: true, trust_score: 1 },
          { id: 3, type: 'bugfix', title: 'Title only', content: '', _truncated: true, trust_score: 1 },
        ],
        stats: { total_memories: 3 },
      }),
      deps = { state: { currentProject: 'app' }, mem, memCmd: vi.fn(), trustIcon: () => '' },
      tool = captureNamedTool(registerMemoryTools, deps, 'memory-load-context'),
      [{ text }] = (await tool.execute('id', { query: 'db', 'token-budget': 900 }, undefined, vi.fn(), {})).content;
    expect(mem.mock.calls[0][1]['token-budget']).toBe('900');
    expect(text).toContain('- [#1] [decision] Use WAL\n  **What**: WAL mode\n  **Why**: readers\n');
    expect(text).toContain('- [#2] [bugfix] Long one (shortened: memory-get for all of it)\n  What: in short\n');
    expect(text).toMatch(/- \[#3\] \[bugfix\] Title only \(shortened[^\n]*\)$/m);
  });

  it('memory-search marks a partial match, which carries only a snippet', async () => {
    const mem = vi.fn().mockResolvedValue({
        results: [
          { id: 1, type: 'decision', title: 'Full', content: 'all of it' },
          { id: 2, type: 'decision', title: 'Close', snippet: '»most« of it', partial: true },
        ],
      }),
      deps = { state: { currentProject: 'app' }, mem, memCmd: vi.fn(), trustIcon: () => '' },
      tool = captureNamedTool(registerMemoryTools, deps, 'memory-search'),
      [{ text }] = (await tool.execute('id', { query: 'most of it' }, undefined, vi.fn(), {})).content;
    expect(text).toContain('- [#1] [decision] Full\n  all of it');
    expect(text).toContain('- [#2] [decision] Close (partial match: memory-get for the text)\n  »most« of it');
  });

  it('memory-code prints paths relative to the repo root and names the root once', async () => {
    const tool = captureTool(registerCodeTools, {
        mem: vi
          .fn()
          .mockResolvedValue({ symbol: 'x', callers: [{ depth: 1, name: 'y', file_path: '/repo/app/src/y.js' }] }),
        memStreaming: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: '/repo/app' }]),
        formatCodeResult,
        invalidateRepoCache: vi.fn(),
      }),
      [{ text }] = (await tool.execute('id', { mode: 'callers', repo: 'app', symbol: 'x' }, undefined, vi.fn(), {}))
        .content;
    expect(text).toContain('y (src/y.js)');
    expect(text.match(/\/repo\/app/g)).toHaveLength(1);
    expect(text).toContain('Paths are relative to /repo/app');
  });

  it('normalizes malformed results into Pi-renderable text results', () => {
    expectRenderable(normalizeToolResult(undefined));
    expectRenderable(normalizeToolResult({}));
    expectRenderable(normalizeToolResult({ content: undefined, details: undefined }));
    expectRenderable(toolTextResult(null));
    expectRenderable(toolProgressResult('Indexing src/app.ts'));
  });

  it('keeps memory-code streaming updates renderable during indexing', async () => {
    const onUpdate = vi.fn(),
      tool = captureTool(registerCodeTools, {
        mem: vi.fn(),
        memStreaming: vi.fn(async (_cmd, _args, emit) => {
          emit('Indexing src/app.ts');
          return { name: 'app', file_count: 1, symbol_count: 2 };
        }),
        getKnownRepos: vi.fn(),
        formatCodeResult: vi.fn(() => 'Indexed app.'),
        invalidateRepoCache: vi.fn(),
      }),
      result = await tool.execute('id', { mode: 'reindex-repo', path: '.', name: 'app' }, undefined, onUpdate, {});

    expectRenderable(result);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expectRenderable(onUpdate.mock.calls[0][0]);
  });

  it.each([
    ['bare command', {}],
    ['unknown mode', { mode: 'wat' }],
    ['missing repo', { mode: 'outline' }],
    ['missing symbol', { mode: 'callers', repo: 'app' }],
    ['missing file', { mode: 'outline', repo: 'app' }],
    ['missing index path', { mode: 'index-repo' }],
  ])('keeps memory-code renderable for %s', async (_name, params) => {
    const tool = captureTool(registerCodeTools, {
        mem: vi.fn(),
        memStreaming: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([]),
        formatCodeResult: vi.fn(),
      }),
      result = await tool.execute('id', params, undefined, vi.fn(), {});
    expectRenderable(result);
  });

  it('keeps memory-code renderable for unindexed repos, empty backend output, backend errors, formatter failures, and thrown exceptions', async () => {
    const cases = [
        {
          name: 'unindexed repo',
          deps: {
            mem: vi.fn(),
            memStreaming: vi.fn(),
            getKnownRepos: vi.fn().mockResolvedValue([]),
            formatCodeResult: vi.fn(),
          },
          params: { mode: 'deps', repo: 'app' },
        },
        {
          name: 'empty backend output',
          deps: {
            mem: vi.fn().mockResolvedValue(undefined),
            memStreaming: vi.fn(),
            getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: '/repo/app' }]),
            formatCodeResult: vi.fn(),
          },
          params: { mode: 'deps', repo: 'app' },
        },
        {
          name: 'backend error',
          deps: {
            mem: vi.fn().mockResolvedValue({ error: 'boom' }),
            memStreaming: vi.fn(),
            getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: '/repo/app' }]),
            formatCodeResult: vi.fn(),
          },
          params: { mode: 'deps', repo: 'app' },
        },
        {
          name: 'formatter failure',
          deps: {
            mem: vi.fn().mockResolvedValue({ edges: [] }),
            memStreaming: vi.fn(),
            getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: '/repo/app' }]),
            formatCodeResult: vi.fn(() => {
              throw new Error('format failed');
            }),
          },
          params: { mode: 'deps', repo: 'app' },
        },
        {
          name: 'backend throw',
          deps: {
            mem: vi.fn(() => {
              throw new Error('db locked');
            }),
            memStreaming: vi.fn(),
            getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: '/repo/app' }]),
            formatCodeResult: vi.fn(),
          },
          params: { mode: 'deps', repo: 'app' },
        },
        {
          name: 'indexing empty output',
          deps: {
            mem: vi.fn(),
            memStreaming: vi.fn().mockResolvedValue(undefined),
            getKnownRepos: vi.fn(),
            formatCodeResult: vi.fn(),
          },
          params: { mode: 'reindex-repo', path: '.', name: 'app' },
        },
      ],
      results = await Promise.all(
        cases.map((testCase) => {
          const tool = captureTool(registerCodeTools, testCase.deps);
          return tool.execute('id', testCase.params, undefined, vi.fn(), {});
        }),
      );

    results.forEach(expectRenderable);
  });

  it('passes memory-code outline details through without transport-side caps (truncated flag kept)', async () => {
    // The transport used to re-slice to 20 classes / 25 methods / 80 standalone,
    // hiding half the outline. The engine's own `truncated` flag is the only cap.
    const classes = Array.from({ length: 30 }, (_classItem, classIndex) => ({
        name: `Class${classIndex}`,
        methods: Array.from({ length: 40 }, (_methodItem, methodIndex) => ({
          name: `method${methodIndex}`,
          kind: 'method',
        })),
      })),
      standalone = Array.from({ length: 120 }, (_, index) => ({ name: `fn${index}`, kind: 'function' })),
      tool = captureTool(registerCodeTools, {
        mem: vi.fn().mockResolvedValue({ file: 'src', classes, standalone, truncated: true }),
        memStreaming: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: '/repo/app' }]),
        formatCodeResult: vi.fn(() => 'File outline'),
        invalidateRepoCache: vi.fn(),
      }),
      result = await tool.execute('id', { mode: 'outline', repo: 'app', file: 'src' }, undefined, vi.fn(), {});

    expectRenderable(result);
    expect(result.details.classes.length).toBe(30);
    expect(result.details.classes[0].methods.length).toBe(40);
    expect(result.details.standalone.length).toBe(120);
    expect(result.details.truncated).toBe(true);
  });

  it('unwraps enveloped memory-code outline results without re-slicing them', async () => {
    const standalone = Array.from({ length: 120 }, (_item, index) => ({
        name: `fn${index}`,
        kind: 'function',
        signature: `function fn${index}() {}`,
      })),
      tool = captureTool(registerCodeTools, {
        mem: vi.fn().mockResolvedValue({
          _meta: { result_count: 120, freshness: 'stale_index' },
          data: { file: 'src/large.js', classes: [], standalone },
        }),
        memStreaming: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: '/repo/app' }]),
        formatCodeResult,
        invalidateRepoCache: vi.fn(),
      }),
      result = await tool.execute('id', { mode: 'outline', repo: 'app', file: 'src/large.js' }, undefined, vi.fn(), {}),
      text = result.content.find((item) => item.type === 'text').text;

    expectRenderable(result);
    expect(text).toContain('File outline');
    expect(text).toContain('fn119');
    expect(result.details._meta.result_count).toBe(120);
    expect(result.details.data.standalone.length).toBe(120);
  });

  it('supports memory-code search mode using query or symbol text', async () => {
    const mem = vi.fn().mockResolvedValue({
        query: 'context command',
        results: [{ symbol: 'context', file: 'src/memory-domain/context.js', line: 4 }],
      }),
      tool = captureTool(registerCodeTools, {
        mem,
        memStreaming: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: '/repo/app' }]),
        formatCodeResult,
        invalidateRepoCache: vi.fn(),
      }),
      result = await tool.execute(
        'id',
        { mode: 'search', repo: 'app', symbol: 'context command' },
        undefined,
        vi.fn(),
        {},
      ),
      text = result.content.find((item) => item.type === 'text').text;

    expectRenderable(result);
    expect(mem).toHaveBeenCalledWith('search-code', {
      repo: 'app',
      symbol: 'context command',
      query: 'context command',
      'max-results': '20',
      'token-budget': '8000',
      top: '20',
    });
    expect(text).toContain('Code search');
    expect(text).toContain('src/memory-domain/context.js');
  });

  it('infers memory-code repo from current working directory', async () => {
    const mem = vi.fn().mockResolvedValue({
        query: 'context command',
        results: [{ symbol: 'context', file: 'src/memory-domain/context.js', line: 4 }],
      }),
      tool = captureTool(registerCodeTools, {
        mem,
        memStreaming: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: process.cwd() }]),
        formatCodeResult,
        invalidateRepoCache: vi.fn(),
      }),
      result = await tool.execute('id', { mode: 'search', query: 'context command' }, undefined, vi.fn(), {}),
      text = result.content.find((item) => item.type === 'text').text;

    expectRenderable(result);
    expect(mem).toHaveBeenCalledWith('search-code', {
      repo: 'app',
      query: 'context command',
      'max-results': '20',
      'token-budget': '8000',
      top: '20',
    });
    expect(text).toContain('Code search');
  });

  it('supports memory-code preflight mode with task text', async () => {
    const mem = vi.fn().mockResolvedValue({
        task_summary: 'add notification preferences',
        risk: 'medium',
        duplicate_risk: 'medium',
        recommended_action: 'Review existing getNotificationPreferences before creating new code.',
        likely_existing_code: [{ symbol: 'getNotificationPreferences', file: 'src/preferences.js', line: 1 }],
        similar_past_tasks: [],
        related_files: ['src/preferences.js'],
        duplicate_warnings: [{ symbol: 'getNotificationPreferences', file: 'src/preferences.js' }],
      }),
      tool = captureTool(registerCodeTools, {
        mem,
        memStreaming: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: '/repo/app' }]),
        formatCodeResult,
        invalidateRepoCache: vi.fn(),
      }),
      result = await tool.execute(
        'id',
        { mode: 'preflight', repo: 'app', task: 'add notification preferences' },
        undefined,
        vi.fn(),
        {},
      ),
      text = result.content.find((item) => item.type === 'text').text;

    expectRenderable(result);
    expect(mem).toHaveBeenCalledWith('preflight', {
      repo: 'app',
      task: 'add notification preferences',
    });
    expect(text).toContain('Preflight');
    expect(text).toContain('getNotificationPreferences');
  });

  it('supports memory-code coding-context mode for a symbol', async () => {
    const mem = vi.fn().mockResolvedValue({
        repo: 'app',
        target: { symbol: 'saveUser', file: 'src/users.js' },
        summary: { risk: 'medium', review_bar: 'normal-plus', affected_files: 2, reasons: ['multiple callers'] },
        related_files: ['src/users.js', 'test/users.test.js'],
        likely_tests: [{ file: 'test/users.test.js', reasons: ['imports target file'] }],
        recommended_next: ['Read targeted lines in src/users.js.'],
        partial_errors: [],
      }),
      tool = captureTool(registerCodeTools, {
        mem,
        memStreaming: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: '/repo/app' }]),
        formatCodeResult,
        invalidateRepoCache: vi.fn(),
      }),
      result = await tool.execute(
        'id',
        { mode: 'coding-context', repo: 'app', symbol: 'saveUser', depth: 2, top: 5 },
        undefined,
        vi.fn(),
        {},
      ),
      text = result.content.find((item) => item.type === 'text').text;

    expectRenderable(result);
    expect(mem).toHaveBeenCalledWith('coding-context', {
      repo: 'app',
      symbol: 'saveUser',
      depth: '2',
      top: '5',
    });
    expect(text).toContain('Coding context');
    expect(text).toContain('saveUser');
    expect(text).toContain('test/users.test.js');
  });

  it('infers memory-code repo when only one indexed repo is available', async () => {
    const mem = vi.fn().mockResolvedValue({
        query: 'rankObservations',
        results: [{ symbol: 'rankObservations', file: 'src/memory-domain/search.js', line: 23 }],
      }),
      tool = captureTool(registerCodeTools, {
        mem,
        memStreaming: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([{ name: 'solo', path: '/tmp/other' }]),
        formatCodeResult,
        invalidateRepoCache: vi.fn(),
      }),
      result = await tool.execute('id', { mode: 'search', query: 'rankObservations' }, undefined, vi.fn(), {});

    expectRenderable(result);
    expect(mem).toHaveBeenCalledWith('search-code', {
      repo: 'solo',
      query: 'rankObservations',
      'max-results': '20',
      'token-budget': '8000',
      top: '20',
    });
  });

  it('blocks raw repository discovery commands in indexed repos', async () => {
    const toolCall = captureHook(
        registerToolGuardrails,
        {
          state: {
            currentProject: 'app',
            exploredFiles: new Set(),
          },
          getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: process.cwd() }]),
          isCodeFile: vi.fn(),
          memStreaming: vi.fn(),
          invalidateRepoCache: vi.fn(),
        },
        'tool_call',
      ),
      result = await toolCall(
        {
          toolName: 'bash',
          input: { command: "find . -maxdepth 3 -type f | grep -E 'memory|context|domain' | head -200" },
        },
        { ui: { notify: vi.fn() } },
      );

    expect(result.block).toBe(true);
    expect(result.reason).toContain('Raw repository search detected');
    expect(result.reason).toContain('memory-code search');
  });

  it('stands down for an index with zero parsed files (bash and read)', async () => {
    const memStreaming = vi.fn(),
      toolCall = captureHook(
        registerToolGuardrails,
        {
          state: { currentProject: 'app', exploredFiles: new Set() },
          getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: process.cwd(), file_count: 0 }]),
          isCodeFile: vi.fn(() => true),
          memStreaming,
          invalidateRepoCache: vi.fn(),
        },
        'tool_call',
      ),
      ui = { ui: { notify: vi.fn() } };

    expect(await toolCall({ toolName: 'bash', input: { command: "grep -rn 'Pre =>' src/" } }, ui)).toBeUndefined();
    expect(await toolCall({ toolName: 'read', input: { path: 'parse-code.js' } }, ui)).toBeUndefined();
    expect(memStreaming).not.toHaveBeenCalled();
  });

  it('matches indexed repos stored with backslash paths on read (#383)', async () => {
    const memStreaming = vi.fn(),
      toolCall = captureHook(
        registerToolGuardrails,
        {
          state: {
            currentProject: 'app',
            exploredFiles: new Set(['parse-code.js']),
          },
          // Windows stores repo paths with backslashes
          getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: process.cwd().replace(/\//g, '\\') }]),
          isCodeFile: vi.fn(() => true),
          memStreaming,
          invalidateRepoCache: vi.fn(),
        },
        'tool_call',
      ),
      result = await toolCall({ toolName: 'read', input: { path: 'parse-code.js' } }, { ui: { notify: vi.fn() } });

    // Matched the indexed repo and the file was already outlined: allowed, no re-index.
    expect(result).toBeUndefined();
    expect(memStreaming).not.toHaveBeenCalled();
  });

  it('indexes an unindexed repo under its folder name, or another one when that is taken', async () => {
    const root = process.cwd(),
      name = path.basename(root),
      calls = [
        { toolName: 'bash', input: { command: "grep -rn 'Pre =>' src/" } },
        { toolName: 'read', input: { path: 'parse-code.js' } },
      ];
    for (const [repos, free] of [
      [[], name],
      [[{ name, path: os.tmpdir() }], `${name}@${path.basename(path.dirname(root))}`],
    ]) {
      for (const call of calls) {
        const memStreaming = vi.fn().mockResolvedValue({ summary: 'done' }),
          toolCall = captureHook(
            registerToolGuardrails,
            {
              // LAPIS_PROJECT_KEY names a person, not the repo.
              state: { currentProject: 'user:alice', exploredFiles: new Set() },
              getKnownRepos: vi.fn().mockResolvedValue(repos),
              isCodeFile: vi.fn(() => true),
              memStreaming,
              invalidateRepoCache: vi.fn(),
            },
            'tool_call',
          ),
          result = await toolCall(call, { ui: { notify: vi.fn() } });
        expect(memStreaming.mock.calls).toEqual([['index-repo', { path: root, name: free }]]);
        expect(result).toMatchObject({ block: true, reason: expect.stringContaining(`--repo ${free} `) });
      }
    }
  });

  it('repo "all" searches every indexed repo, and is no repo for the other modes', async () => {
    const mem = vi.fn().mockResolvedValue({
        results: [
          { repo: 'app', symbol: 'retry', kind: 'function', file: '/repo/app/a.js', line: 1 },
          { repo: 'shop', symbol: 'retry', kind: 'function', file: '/repo/shop/b.js', line: 2 },
        ],
      }),
      tool = captureTool(registerCodeTools, {
        mem,
        getKnownRepos: vi.fn().mockResolvedValue([
          { name: 'app', path: '/repo/app' },
          { name: 'shop', path: '/repo/shop' },
        ]),
        formatCodeResult,
      }),
      ask = async (args) =>
        (await tool.execute('id', { repo: 'all', ...args }, undefined, vi.fn(), {})).content[0].text,
      found = await ask({ mode: 'search', query: 'retry' });
    expect(mem).toHaveBeenCalledWith('search-code', expect.objectContaining({ repo: 'all' }));
    expect(found).toContain('/repo/app/a.js');
    expect(found).toContain('/repo/shop/b.js');
    expect(found).not.toContain('Paths are relative');
    expect(await ask({ mode: 'callers', symbol: 'retry' })).toContain('Repo "all" is not indexed');
  });

  it('a wrong repo name is not suggested as the name of a new index', async () => {
    const tool = captureTool(registerCodeTools, {
        mem: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([{ name: 'other', path: os.tmpdir() }]),
      }),
      result = await tool.execute('id', { mode: 'search', repo: 'tpyo', query: 'x' }, undefined, vi.fn(), {});
    expect(result.content[0].text).toContain('Repo "tpyo" is not indexed');
    expect(result.content[0].text).toContain(`--path ${process.cwd()} --name ${path.basename(process.cwd())}\``);
  });

  it('syncs trust for the repo of the folder, whatever the project is called', async () => {
    const mem = vi.fn().mockResolvedValue({ ok: true }),
      hook = captureHook(
        registerTrustSync,
        // LAPIS_PROJECT_KEY names the project, not the index.
        {
          state: { currentProject: 'user:alice' },
          mem,
          getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: process.cwd() }]),
        },
        'tool_result',
      );
    await hook({ toolName: 'bash', input: { command: 'git pull' } }, { cwd: process.cwd(), ui: { notify: vi.fn() } });
    expect(mem).toHaveBeenCalledWith('sync-code-trust', expect.objectContaining({ repo: 'app' }));
  });

  it('allows grep when it only filters another command output', async () => {
    const toolCall = captureHook(
        registerToolGuardrails,
        {
          state: {
            currentProject: 'app',
            exploredFiles: new Set(),
          },
          getKnownRepos: vi.fn().mockResolvedValue([{ name: 'app', path: process.cwd() }]),
          isCodeFile: vi.fn(),
          memStreaming: vi.fn(),
          invalidateRepoCache: vi.fn(),
        },
        'tool_call',
      ),
      result = await toolCall(
        {
          toolName: 'bash',
          input: { command: 'npx oxlint 2>&1 | grep -iE "(lowercase|Unused)" || true' },
        },
        { ui: { notify: vi.fn() } },
      );

    expect(result).toBeUndefined();
  });

  it.each([
    ['bare command', {}],
    ['unknown mode', { mode: 'wat' }],
    ['missing repo', { mode: 'search' }],
    ['missing query', { mode: 'search', repo: 'docs' }],
    ['missing backlinks path', { mode: 'backlinks', repo: 'docs' }],
    ['missing index path', { mode: 'index-docs' }],
  ])('keeps memory-doc renderable for %s', async (_name, params) => {
    const tool = captureTool(registerDocTools, {
        mem: vi.fn(),
        getKnownRepos: vi.fn().mockResolvedValue([]),
        formatDocResult: vi.fn(),
      }),
      result = await tool.execute('id', params, undefined, vi.fn(), {});
    expectRenderable(result);
  });

  it('keeps memory-doc renderable for unindexed repos, empty backend output, backend errors, formatter failures, and thrown exceptions', async () => {
    const cases = [
        {
          deps: {
            mem: vi.fn(),
            getKnownRepos: vi.fn().mockResolvedValue([]),
            formatDocResult: vi.fn(),
          },
          params: { mode: 'outline', repo: 'docs' },
        },
        {
          deps: {
            mem: vi.fn().mockResolvedValue(undefined),
            getKnownRepos: vi.fn().mockResolvedValue([{ name: 'docs' }]),
            formatDocResult: vi.fn(),
          },
          params: { mode: 'outline', repo: 'docs' },
        },
        {
          deps: {
            mem: vi.fn().mockResolvedValue({ error: 'boom' }),
            getKnownRepos: vi.fn().mockResolvedValue([{ name: 'docs' }]),
            formatDocResult: vi.fn(),
          },
          params: { mode: 'outline', repo: 'docs' },
        },
        {
          deps: {
            mem: vi.fn().mockResolvedValue({ headings: [] }),
            getKnownRepos: vi.fn().mockResolvedValue([{ name: 'docs' }]),
            formatDocResult: vi.fn(() => {
              throw new Error('format failed');
            }),
          },
          params: { mode: 'outline', repo: 'docs' },
        },
        {
          deps: {
            mem: vi.fn(() => {
              throw new Error('db locked');
            }),
            getKnownRepos: vi.fn().mockResolvedValue([{ name: 'docs' }]),
            formatDocResult: vi.fn(),
          },
          params: { mode: 'outline', repo: 'docs' },
        },
        {
          deps: {
            mem: vi.fn().mockResolvedValue(undefined),
            getKnownRepos: vi.fn(),
            formatDocResult: vi.fn(),
          },
          params: { mode: 'reindex-docs', path: 'docs', name: 'docs' },
        },
      ],
      results = await Promise.all(
        cases.map((testCase) => {
          const tool = captureTool(registerDocTools, testCase.deps);
          return tool.execute('id', testCase.params, undefined, vi.fn(), {});
        }),
      );

    results.forEach(expectRenderable);
  });
});
