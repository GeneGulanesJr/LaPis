const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os'),
  realStateStore = require('../../src/claude-code/state-store'),
  { handleSessionStart } = require('../../src/claude-code/handlers/session-start'),
  { handleUserPromptSubmit } = require('../../src/claude-code/handlers/user-prompt-submit'),
  { handleStop, runStopCapture } = require('../../src/claude-code/handlers/stop'),
  { handleSessionEnd } = require('../../src/claude-code/handlers/session-end'),
  { runHook } = require('../../src/claude-code/hooks'),
  EMPTY_CONTEXT = { observations: [], personal: [], stats: { total_memories: 0, total_personal: 0 } };

// Guardrails are opt-in (off by default); these tests exercise them.
beforeEach(() => {
  vi.stubEnv('LAPIS_GUARDRAILS', '1');
  require('../../config').resetConfigCache();
});
afterEach(() => vi.unstubAllEnvs());

// ---- fakes ----

function makeFakeDispatch(overrides = {}) {
  const calls = [],
    dispatch = async (cmd, args) => {
      calls.push({ cmd, args });
      if (overrides[cmd]) {
        return overrides[cmd](args, calls);
      }
      return { ok: true };
    };
  return { dispatch, calls };
}

function makeStateStore() {
  const map = new Map();
  return {
    defaultState: realStateStore.defaultState,
    loadState: (id) => map.get(id) || realStateStore.defaultState(),
    saveState: (id, s) => {
      map.set(id, s);
    },
    mutateState: async (id, mutator) => {
      const s = map.get(id) || realStateStore.defaultState(),
        r = await mutator(s);
      map.set(id, s);
      return r;
    },
    clearState: (id) => {
      map.delete(id);
    },
    sweepStaleSessions: () => ({ swept: 0 }),
    // Test-only inspection
    _peek: (id) => map.get(id),
  };
}

function hasCall(calls, cmd, predicate) {
  return calls.some((c) => c.cmd === cmd && (!predicate || predicate(c.args)));
}

// Polls `fn` until it returns truthy, up to `timeoutMs`. Resolves with the last
// Result. Used for fire-and-forget capture work whose async I/O (transcript
// Stream read) settles across event-loop ticks rather than a single microtask.
function waitFor(fn, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs,
      tick = () => {
        const result = fn();
        if (result || Date.now() >= deadline) {
          resolve(result);
          return;
        }
        setImmediate(tick);
      };
    setImmediate(tick);
  });
}

// =====================================================================
// SessionStart
// =====================================================================

describe('claude-code handlers: SessionStart', () => {
  test('startup calls session-start, stores the numeric sessionId, injects context', async () => {
    const { dispatch, calls } = makeFakeDispatch({
        'session-start': () => ({ sessionId: 99, sessionCount: 4 }),
        context: () => EMPTY_CONTEXT,
      }),
      stateStore = makeStateStore(),
      out = await handleSessionStart({
        payload: { session_id: 'claude-1', source: 'startup', cwd: '/proj/myapp' },
        dispatch,
        getKnownRepos: () => [],
        stateStore,
      });

    expect(hasCall(calls, 'session-start')).toBe(true);
    expect(stateStore._peek('claude-1').sessionId).toBe(99);
    expect(stateStore._peek('claude-1').projectSessionCount).toBe(4);
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(out.hookSpecificOutput.additionalContext).toContain('Memory Context');
  });

  test('startup does not store a null sessionId (stays symmetric with SessionEnd guard)', async () => {
    // If the server returns { sessionId: null } (or omits it), the stored value
    // Must remain the default null so SessionEnd's "no session ever started"
    // Guard doesn't skip a summary for a session that DID start.
    const { dispatch } = makeFakeDispatch({
        'session-start': () => ({ sessionId: null, sessionCount: 0 }),
        context: () => EMPTY_CONTEXT,
      }),
      stateStore = makeStateStore();

    await handleSessionStart({
      payload: { session_id: 'claude-null', source: 'startup', cwd: '/proj/myapp' },
      dispatch,
      getKnownRepos: () => [],
      stateStore,
    });

    {
      const stored = stateStore._peek('claude-null');
      expect(stored.sessionId).toBeNull();
      expect(stored.projectSessionCount).toBe(0);
    }
  });

  test('resume and clear also call session-start', async () => {
    for (const source of ['resume', 'clear']) {
      const { dispatch, calls } = makeFakeDispatch({
        'session-start': () => ({ sessionId: 1, sessionCount: 0 }),
        context: () => EMPTY_CONTEXT,
      });
      await handleSessionStart({
        payload: { session_id: `c-${source}`, source, cwd: '/p' },
        dispatch,
        getKnownRepos: () => [],
        stateStore: makeStateStore(),
      });
      expect(hasCall(calls, 'session-start')).toBe(true);
    }
  });

  test('compact does NOT call session-start (asserts dispatch call list)', async () => {
    // Pre-seed a stored numeric sessionId from a prior startup.
    const stateStore = makeStateStore();
    stateStore.saveState('claude-2', { ...realStateStore.defaultState(), sessionId: 77 });

    const { dispatch, calls } = makeFakeDispatch({ context: () => EMPTY_CONTEXT }),
      out = await handleSessionStart({
        payload: { session_id: 'claude-2', source: 'compact', cwd: '/p' },
        dispatch,
        getKnownRepos: () => [],
        stateStore,
      });

    expect(hasCall(calls, 'session-start')).toBe(false); // The key assertion
    // Re-uses the stored sessionId for context
    expect(hasCall(calls, 'context', (a) => a['session-id'] === '77')).toBe(true);
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart');
  });

  test('compact refreshes currentProject when cwd resolves to a different indexed repo', async () => {
    const stateStore = makeStateStore();
    stateStore.saveState('claude-compact', {
      ...realStateStore.defaultState(),
      sessionId: 77,
      currentProject: 'foo',
    });
    const monorepoRepos = () => [{ name: 'my-monorepo', path: '/repos/my-monorepo' }],
      { dispatch } = makeFakeDispatch({ context: () => EMPTY_CONTEXT });

    await handleSessionStart({
      payload: { session_id: 'claude-compact', source: 'compact', cwd: '/repos/my-monorepo/packages/foo' },
      dispatch,
      getKnownRepos: monorepoRepos,
      stateStore,
    });

    expect(stateStore._peek('claude-compact').currentProject).toBe('my-monorepo');
  });

  test('startup passes the stored numeric sessionId as session-id to context', async () => {
    const { dispatch, calls } = makeFakeDispatch({
      'session-start': () => ({ sessionId: 55, sessionCount: 0 }),
      context: () => EMPTY_CONTEXT,
    });
    await handleSessionStart({
      payload: { session_id: 'claude-3', source: 'startup', cwd: '/p' },
      dispatch,
      getKnownRepos: () => [],
      stateStore: makeStateStore(),
    });
    expect(hasCall(calls, 'context', (a) => a['session-id'] === '55')).toBe(true);
  });
});

// =====================================================================
// UserPromptSubmit
// =====================================================================

describe('claude-code handlers: UserPromptSubmit', () => {
  test('passes stored numeric sessionId as session-id to context', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = (() => {
        stateStore.saveState('claude-4', { ...realStateStore.defaultState(), sessionId: 123 });

        return makeFakeDispatch({ context: () => EMPTY_CONTEXT });
      })();
    await handleUserPromptSubmit({
      payload: { session_id: 'claude-4', prompt: 'refactor the dispatch module', cwd: '/p' },
      dispatch,
      getKnownRepos: () => [],
      stateStore,
    });

    expect(hasCall(calls, 'context', (a) => a['session-id'] === '123' && a.query)).toBe(true);
  });

  test('preflight fires for a preflight-worthy prompt when an indexed repo exists', async () => {
    const stateStore = makeStateStore();
    stateStore.saveState('claude-5', { ...realStateStore.defaultState(), sessionId: 1 });
    const { dispatch, calls } = makeFakeDispatch({
        context: () => EMPTY_CONTEXT,
        preflight: () => ({ likely_existing_code: [{ symbol: 'foo', file: 'a.js', line: 3 }], risk: 'low' }),
        'coding-context': () => ({ data: { target: { symbol: 'foo' } } }),
      }),
      repo = { name: 'myapp', path: '/p', indexed_at: new Date().toISOString() };

    await handleUserPromptSubmit({
      payload: { session_id: 'claude-5', prompt: 'implement the login feature', cwd: '/p' },
      dispatch,
      getKnownRepos: () => [repo],
      stateStore,
    });

    expect(hasCall(calls, 'preflight')).toBe(true);
    expect(hasCall(calls, 'coding-context')).toBe(true);
  });

  test('preflight is skipped when no indexed repo matches cwd', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = (() => {
        stateStore.saveState('claude-6', { ...realStateStore.defaultState(), sessionId: 1 });

        return makeFakeDispatch({ context: () => EMPTY_CONTEXT });
      })();
    await handleUserPromptSubmit({
      payload: { session_id: 'claude-6', prompt: 'implement the login feature', cwd: '/elsewhere' },
      dispatch,
      getKnownRepos: () => [],
      stateStore,
    });

    expect(hasCall(calls, 'preflight')).toBe(false);
  });

  test('records what it injected in the session state', async () => {
    const stateStore = makeStateStore(),
      { dispatch } = (() => {
        stateStore.saveState('claude-7', { ...realStateStore.defaultState(), sessionId: 1 });

        return makeFakeDispatch({ context: () => EMPTY_CONTEXT });
      })();
    await handleUserPromptSubmit({
      payload: { session_id: 'claude-7', prompt: 'hello', cwd: '/p' },
      dispatch,
      getKnownRepos: () => [],
      stateStore,
    });

    expect(stateStore._peek('claude-7').injected).toHaveProperty('s:project');
  });

  test('skips a prompt that is only a background task notification (#370)', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = makeFakeDispatch({ context: () => EMPTY_CONTEXT }),
      before = { ...realStateStore.defaultState(), sessionId: 1 },
      out = await (async () => {
        stateStore.saveState('claude-tn', before);
        return handleUserPromptSubmit({
          payload: {
            session_id: 'claude-tn',
            prompt:
              '<task-notification>\n<task-id>k74jnbcg6</task-id>\n<status>completed</status>\n</task-notification>\n',
            cwd: '/p',
          },
          dispatch,
          getKnownRepos: () => [{ name: 'myapp', path: '/p', indexed_at: new Date().toISOString() }],
          stateStore,
        });
      })();

    expect(out).toBeNull();
    expect(calls).toHaveLength(0);
    expect(stateStore._peek('claude-tn')).toEqual(before);
  });

  test('uses the user text that follows a task notification as the query', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = makeFakeDispatch({ context: () => EMPTY_CONTEXT });
    await handleUserPromptSubmit({
      payload: {
        session_id: 'claude-tn2',
        prompt: '<task-notification><task-id>x</task-id></task-notification>\nfix the login bug',
        cwd: '/p',
      },
      dispatch,
      getKnownRepos: () => [],
      stateStore,
    });

    expect(hasCall(calls, 'context', (a) => a.query === 'fix the login bug')).toBe(true);
  });
});

// =====================================================================
// Injection size and dedupe across hooks
// =====================================================================

describe('claude-code handlers: what reaches the model', () => {
  const memory = (id, extra = {}) => ({
      id,
      type: 'decision',
      title: `Decision ${id}`,
      content: `**What**: choice ${id} ${'detail '.repeat(150)}\n**Learned**: lesson ${id}`,
      ...extra,
    }),
    repo = { name: 'myapp', path: '/p', file_count: 1, symbol_count: 2, indexed_at: new Date().toISOString() },
    setup = (observations, extra = {}) => {
      const box = { observations },
        overrides = {
          'session-start': () => ({ sessionId: 1, sessionCount: 0 }),
          context: (args) => ({
            observations: args.query ? box.observations : [],
            personal: [{ id: 900, title: 'Prefers tabs' }],
            stats: { total_memories: 5, total_personal: 1 },
            topic: args.query || null,
          }),
          preflight: () => ({
            likely_existing_code: Array.from({ length: 10 }, (_, i) => ({
              symbol: `fn${i}`,
              file: `/p/src/${'deep/'.repeat(30)}f${i}.js`,
              line: 1,
            })),
            similar_past_tasks: [
              { id: 1, type: 'decision', title: 'Decision 1' },
              { id: 77, type: 'bugfix', title: 'Older fix' },
              { id: 78, type: 'session_summary', title: 'Session Summary' },
              { id: 79, type: 'decision', title: 'Unreviewed capture', auto_captured: true },
            ],
            risk: 'high',
          }),
          ...extra,
        },
        { dispatch, calls } = makeFakeDispatch(overrides),
        common = { dispatch, getKnownRepos: () => [repo], stateStore: makeStateStore() },
        text = (out) => (out ? out.hookSpecificOutput.additionalContext : null);
      return {
        box,
        calls,
        overrides,
        stateStore: common.stateStore,
        prompt: async (prompt) =>
          text(await handleUserPromptSubmit({ ...common, payload: { session_id: 's', prompt, cwd: '/p' } })),
        start: async (source, autoIndex = () => null) =>
          text(await handleSessionStart({ ...common, autoIndex, payload: { session_id: 's', source, cwd: '/p' } })),
        end: () =>
          handleSessionEnd({
            ...common,
            dispatchClient: { countSessionMemories: () => 0 },
            payload: { session_id: 's', cwd: '/p', transcript_path: '' },
          }),
      };
    };

  test('a 50,000-character prompt stays under the host cap and keeps every memory', async () => {
    const s = setup([1, 2, 3, 4, 5].map((id) => memory(id))),
      out = await s.prompt(`fix the login bug ${'pasted log '.repeat(4600)}`);
    expect(out.length).toBeLessThanOrEqual(9500);
    for (const id of [1, 2, 3, 4, 5]) {
      expect(out).toContain(`Decision ${id}`);
      expect(out).toContain(`Learned: lesson ${id}`);
    }
  });

  test('the auto-index note counts towards the session-start cap', async () => {
    const out = await setup([]).start('startup', () => ({
      status: 'started',
      repoRoot: '/p',
      name: 'n'.repeat(20000),
      logFile: '/l',
    }));
    expect(out.length).toBeLessThanOrEqual(9500);
  });

  test('the same prompt twice injects nothing the second time', async () => {
    const s = setup([memory(1), memory(2)]);
    expect(await s.prompt('fix the login bug')).toContain('Decision 1');
    expect(await s.prompt('fix the login bug')).toBeNull();
  });

  test('a later prompt sends only the new memory, without the static sections', async () => {
    const s = setup([memory(1)]);
    await s.prompt('fix the login bug');
    s.box.observations = [memory(1), memory(2)];
    const out = await s.prompt('fix the logout bug');
    expect(out).toContain('Decision 2');
    expect(out).not.toContain('Decision 1');
    expect(out).not.toContain('### Project Context');
    expect(out).not.toContain('Prefers tabs');
  });

  test("the map's cards for the edited file are sent once, each on its own", async () => {
    const card = (name, hits) => ({ path: `map/objects/${name}.md`, summary: `What ${name} is.`, hits, notes: [] }),
      guide = { folder_guide: 'src/CONTEXT.md', cards: [card('user', 'h'.repeat(3000)), card('order', 'the cart')] },
      s = setup([], { 'coding-context': () => ({ data: { target: { file: 'src/schema.ts' }, guide } }) }),
      first = await s.prompt('fix the login bug in src/schema.ts');
    expect(first).toContain('Folder guide: `src/CONTEXT.md`');
    expect(first).toContain('- `map/objects/user.md`: What user is.');
    expect(first).toContain('Hits: the cart');
    // Cut to the same length as a memory's snippet, and marked.
    expect(first).toContain(`${'h'.repeat(599)}…`);
    expect(await s.prompt('fix the login bug in src/schema.ts')).toBeNull();

    guide.cards[1] = card('order', 'the cart and the invoice');
    const later = await s.prompt('fix the login bug in src/schema.ts');
    expect(later).toContain('the cart and the invoice');
    expect(later).not.toContain('map/objects/user.md');
  });

  test('an edited memory is sent again; a token-budget cut of the same memory is not', async () => {
    const { memoryHash } = require('../../src/hooks-engine/injection'),
      s = setup([memory(1)]);
    await s.prompt('fix the login bug');
    s.box.observations = [memory(1, { content: '**What**: cut…', _hash: memoryHash(memory(1)) })];
    expect(await s.prompt('fix the login bug')).toBeNull();
    s.box.observations = [memory(1, { content: '**What**: changed my mind' })];
    expect(await s.prompt('fix the login bug')).toContain('changed my mind');
  });

  test('exit and resume keeps the record; compact, clear and startup reset it', async () => {
    const s = setup([memory(1)]);
    await s.start('startup');
    await s.prompt('fix the login bug');
    await s.end();
    expect(await s.start('resume')).toBeNull();
    expect(await s.prompt('fix the login bug')).toBeNull();
    for (const source of ['compact', 'clear', 'startup']) {
      expect(await s.start(source)).toContain('### Project Context');
      expect(await s.prompt('fix the login bug')).toContain('Decision 1');
    }
  });

  test('two prompt hooks at once do not both send the same memory', async () => {
    const store = realStateStore,
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-injected-')),
      stateStore = { ...store, mutateState: (id, fn) => store.mutateState(id, fn, { dir }), loadState: () => ({}) },
      { dispatch } = makeFakeDispatch({ context: () => ({ ...EMPTY_CONTEXT, observations: [memory(1)] }) }),
      run = () =>
        handleUserPromptSubmit({
          dispatch,
          stateStore,
          getKnownRepos: () => [],
          payload: { session_id: 'race', prompt: 'hello', cwd: '/p' },
        }),
      outs = await Promise.all([run(), run()]);
    expect(outs.filter(Boolean)).toHaveLength(1);
  });

  test.each(['agent-message', 'cross-session-message', 'task-notification', 'system-reminder'])(
    'a prompt that is only <%s> injects nothing and searches nothing',
    async (tag) => {
      const s = setup([memory(1)]);
      expect(await s.prompt(`<${tag} from="x">\nfix the login bug\n</${tag}>`)).toBeNull();
      expect(s.calls).toHaveLength(0);
    },
  );

  test('a prompt that only mentions a notification tag keeps all of its text', async () => {
    const s = setup([]),
      prompt = 'handle `<agent-message>` and </agent-message> in the login code';
    await s.prompt(prompt);
    expect(hasCall(s.calls, 'context', (a) => a.query === prompt)).toBe(true);
  });

  describe('with the project brief on', () => {
    // As many entries as asked for: about 14 tokens each, like the real command.
    const withBrief = (style) => {
      vi.stubEnv('LAPIS_CONTEXT_BRIEF', style);
      require('../../config').resetConfigCache();
      const asked = [],
        s = setup([memory(1)], {
          brief: (args) => {
            asked.push(args);
            return {
              section: {
                key: 'brief',
                keep: 5,
                lines: ['### Project Brief'],
                items: Array.from({ length: Math.floor(Number(args['token-budget']) / 14) }, (_, i) => ({
                  key: `m:${i + 1}`,
                  hash: null,
                  lines: [`- [#${i + 1}] [decision] Title ${i + 1} of the index here`],
                })),
              },
            };
          },
        });
      return { ...s, asked };
    };

    test('a session start gets the brief, sized to the room left under the host cap', async () => {
      const s = withBrief('index'),
        out = await s.start('startup', () => ({ status: 'started', repoRoot: '/p', name: 'n', logFile: '/l' }));
      expect(out).toContain('### Project Brief');
      expect(out).toContain('### Project Context');
      expect(out).toContain('Auto-indexing started');
      expect(out.length).toBeLessThanOrEqual(9500);
      expect(s.asked).toHaveLength(1);
      expect(s.asked[0]).toMatchObject({ project: 'myapp', style: 'index' });
      expect(Number(s.asked[0]['token-budget'])).toBeGreaterThan(1500);
    });

    test('with no room left under the cap there is no brief, and nothing breaks', async () => {
      const s = withBrief('index'),
        out = await s.start('startup', () => ({
          status: 'started',
          repoRoot: '/p',
          name: 'n'.repeat(20000),
          logFile: '/l',
        }));
      expect(s.asked).toEqual([]);
      expect(out.length).toBeLessThanOrEqual(9500);
    });

    test('it comes back after compaction, not on resume or with a prompt', async () => {
      const s = withBrief('full');
      await s.start('startup');
      // The index named memory 1; the prompt still gets its text.
      expect(await s.prompt('fix the login bug')).toContain('Learned: lesson 1');
      await s.end();
      expect(await s.start('resume')).toBeNull();
      expect(s.asked).toHaveLength(1);
      expect(await s.start('compact')).toContain('### Project Brief');
      expect(s.asked).toHaveLength(2);
    });

    test('a failing brief leaves the rest of the block intact', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {}),
        s = withBrief('index');
      s.overrides.brief = () => {
        throw new Error('db locked');
      };
      expect(await s.start('startup')).toContain('### Project Context');
      expect(errors.mock.calls.flat().join(' ')).toContain('db locked');
      errors.mockRestore();
    });
  });

  test('compaction hands the session its own summary back, brought up to date first, also with the brief off', async () => {
    const s = setup([], {
      context: () => ({ observations: [memory(1)], personal: [], stats: { total_memories: 1 } }),
      brief: (args) => ({ section: { key: 'handoff', keep: 85, lines: [`### Session Handoff ${args.style}`] } }),
    });
    await s.start('startup');
    await s.stateStore.mutateState('s', (state) => {
      state.sessionId = 42;
      state.editedFiles = ['/p/gate.js'];
    });
    s.calls.length = 0;
    const out = await s.start('compact');
    expect(out).toContain('### Session Handoff handoff');
    // The handoff comes on top of the memories, and leaves them their room.
    expect(out).toContain('### Prompt-Matched Memory');
    const order = s.calls.map((c) => c.cmd).filter((cmd) => ['session-summary', 'brief'].includes(cmd));
    expect(order).toEqual(['session-summary', 'brief']);
    expect(s.calls.find((c) => c.cmd === 'session-summary').args).toMatchObject({ 'session-id': '42' });
    expect(s.calls.find((c) => c.cmd === 'brief').args).toMatchObject({ style: 'handoff', 'session-id': '42' });
  });

  test('the brief is off by default and not even asked for', async () => {
    const s = setup([memory(1)]);
    await s.start('startup');
    expect(hasCall(s.calls, 'brief')).toBe(false);
  });

  test('preflight memories come as openable titles, without the ones already shown in full', async () => {
    const out = await setup([memory(1)]).prompt('fix the login bug');
    expect(out).toContain('- [#77] [bugfix] Older fix');
    expect(out).not.toContain('[#1]');
    // Session logs and auto-captures are searchable, never injected.
    expect(out).not.toContain('Session Summary');
    expect(out).not.toContain('Unreviewed capture');
    expect(out).toContain('`fn9`');
  });
});

// =====================================================================
// Stop — silent + async capture
// =====================================================================

describe('claude-code handlers: Stop', () => {
  test('handleStop returns null (no stdout, no continuation)', async () => {
    const { dispatch } = makeFakeDispatch(),
      out = await handleStop({
        payload: { session_id: 'claude-8', cwd: '/p' },
        dispatch,
        stateStore: makeStateStore(),
      });
    expect(out).toBeNull();
  });

  test('bails out when stop_hook_active is set', async () => {
    const { dispatch, calls } = makeFakeDispatch(),
      stateStore = makeStateStore(),
      before = (() => {
        stateStore.saveState('claude-9', { ...realStateStore.defaultState(), sessionId: 1, turnCount: 4 });

        return stateStore._peek('claude-9').turnCount;
      })();
    await handleStop({ payload: { session_id: 'claude-9', stop_hook_active: true, cwd: '/p' }, dispatch, stateStore });
    expect(stateStore._peek('claude-9').turnCount).toBe(before);
    expect(calls).toHaveLength(0);
  });

  test('when a stop hook sent Claude back, the new reply replaces the rejected one in the summary, and nothing else runs', async () => {
    const { dispatch, calls } = makeFakeDispatch(),
      stateStore = makeStateStore(),
      stop = (reply, active) =>
        handleStop({
          payload: { session_id: 'claude-9b', stop_hook_active: active, last_assistant_message: reply, cwd: '/p' },
          dispatch,
          stateStore,
        }),
      replies = () =>
        calls.filter((c) => c.cmd === 'session-summary').map((c) => /## Last Reply\n(.*)/.exec(c.args.content)[1]);
    stateStore.saveState('claude-9b', {
      ...realStateStore.defaultState(),
      sessionId: 1,
      turnCount: 23,
      editedFiles: ['/p/a.js'],
    });
    await stop('Done.', false);
    await waitFor(() => replies().length === 1, 1000);
    calls.length = 0;
    // The next turn would be the 25th: a checkpoint, and there are recalls to report.
    await stateStore.mutateState('claude-9b', (s) => {
      s.pendingRecallFeedback = [[5, { sessionId: 1, query: 'q' }]];
    });

    expect(await stop('Fixed the type error as well.', true)).toBeNull();
    await waitFor(() => replies().length === 1, 1000);
    expect(replies()).toEqual(['Fixed the type error as well.']);
    expect(calls.map((c) => c.cmd)).toEqual(['session-summary']);
    expect(stateStore._peek('claude-9b').turnCount).toBe(24);
  });

  test('increments turn and persists; checkpoint fires on the shared interval (25)', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = (() => {
        stateStore.saveState('claude-10', {
          ...realStateStore.defaultState(),
          sessionId: 1,
          turnCount: 9,
          currentProject: 'p',
        });

        return makeFakeDispatch();
      })();
    await runStopCapture({
      dispatch,
      stateStore,
      claudeSessionId: 'claude-10',
      turnCount: 25,
      project: 'p',
      now: Date.now(),
      lastText: '',
    });

    expect(hasCall(calls, 'save', (a) => a.type === 'progress')).toBe(true);
    expect(stateStore._peek('claude-10').turnCount).toBe(9);
  });

  test('dream triggers at turn 50 once', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = makeFakeDispatch();
    await runStopCapture({
      dispatch,
      stateStore,
      claudeSessionId: 'x',
      turnCount: 50,
      project: 'p',
      now: Date.now(),
      lastText: '',
    });
    expect(hasCall(calls, 'dream')).toBe(true);
    expect(stateStore._peek('x').dreamTriggeredThisSession).toBe(true);
  });

  test('passive capture saves an auto-decision on a qualifying assistant message', async () => {
    const { dispatch, calls } = makeFakeDispatch(),
      stateStore = makeStateStore(),
      reasoning = 'Analyzing the requirements and constraints of this subsystem in detail before proceeding. '.repeat(
        4,
      ),
      longText = `${reasoning} Based on the tradeoffs, going with a queue-based design because it avoids head-of-line blocking.`;
    stateStore.saveState('y', {
      ...realStateStore.defaultState(),
      sessionId: 1,
      turnCount: 3,
      lastAutoDecisionSave: 0,
    });

    await runStopCapture({
      dispatch,
      stateStore,
      claudeSessionId: 'y',
      turnCount: 3,
      project: 'p',
      now: Date.now(),
      lastText: longText,
    });
    expect(hasCall(calls, 'save', (a) => a.type === 'decision' || a.type === 'bugfix')).toBe(true);
  });

  test('passive capture falls back to transcript_path when no inline message', async () => {
    // Claude Code's Stop payload ships transcript_path rather than
    // Last_assistant_message; handleStop must read the transcript so capture
    // Actually fires in practice.
    const reasoning =
        'Analyzing the requirements and constraints of this subsystem in detail before proceeding. '.repeat(4),
      assistantText = `${reasoning} Based on the tradeoffs, going with a queue-based design because it avoids head-of-line blocking.`,
      txDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-stop-tx-')),
      txPath = path.join(txDir, 't.jsonl'),
      stateStore = (() => {
        fs.writeFileSync(
          txPath,
          [
            JSON.stringify({ message: { role: 'user', content: 'do work' } }),
            JSON.stringify({ message: { role: 'assistant', content: assistantText } }),
          ].join('\n'),
          'utf8',
        );

        return makeStateStore();
      })();
    stateStore.saveState('claude-tx', {
      ...realStateStore.defaultState(),
      sessionId: 1,
      turnCount: 3,
      lastAutoDecisionSave: 0,
    });
    const { dispatch, calls } = makeFakeDispatch(),
      // handleStop returns null immediately (fire-and-forget); the capture work
      // — including the async transcript stream read — completes after we return.
      // Poll the dispatch record until the transcript fallback fires, since the
      // streaming read resolves across event-loop ticks, not just microtasks.
      out = await handleStop({
        payload: { session_id: 'claude-tx', cwd: '/p', transcript_path: txPath },
        dispatch,
        stateStore,
      });
    expect(out).toBeNull();

    {
      const captured = await waitFor(
        () => hasCall(calls, 'save', (a) => a.type === 'decision' || a.type === 'bugfix'),
        1000,
      );
      expect(captured).toBe(true);

      fs.rmSync(txDir, { recursive: true, force: true });
    }
  });

  test('negative-recall feedback is flushed', async () => {
    const { dispatch, calls } = makeFakeDispatch(),
      stateStore = makeStateStore();
    stateStore.saveState('z', {
      ...realStateStore.defaultState(),
      sessionId: 1,
      turnCount: 3,
      pendingRecallFeedback: [[5, { sessionId: 1, query: 'q' }]],
    });
    await runStopCapture({
      dispatch,
      stateStore,
      claudeSessionId: 'z',
      turnCount: 3,
      project: 'p',
      now: Date.now(),
      lastText: '',
    });
    expect(hasCall(calls, 'log-negative-recall')).toBe(true);
    expect(stateStore._peek('z').pendingRecallFeedback).toEqual([]);
  });

  test('runStopCapture dispatches outside the mutateState lock', async () => {
    let mutateDepth = 0;
    const stateStore = makeStateStore(),
      origMutate = (() => {
        stateStore.saveState('lock', {
          ...realStateStore.defaultState(),
          sessionId: 1,
          turnCount: 3,
          pendingRecallFeedback: [[9, { sessionId: 1, query: 'q' }]],
        });

        return stateStore.mutateState.bind(stateStore);
      })();
    stateStore.mutateState = async (id, mutator) => {
      mutateDepth += 1;
      try {
        return await origMutate(id, mutator);
      } finally {
        mutateDepth -= 1;
      }
    };
    const dispatch = async (cmd) => {
      if (cmd === 'log-negative-recall' || cmd === 'save' || cmd === 'dream') {
        expect(mutateDepth).toBe(0);
      }
      return { ok: true };
    };

    await runStopCapture({
      dispatch,
      stateStore,
      claudeSessionId: 'lock',
      turnCount: 3,
      project: 'p',
      now: Date.now(),
      lastText: '',
    });
  });

  test('runStopCapture does not clobber concurrent PostToolUse state', async () => {
    const stateStore = makeStateStore();
    stateStore.saveState('race', {
      ...realStateStore.defaultState(),
      sessionId: 1,
      turnCount: 3,
      editedFiles: [],
    });
    const { dispatch } = makeFakeDispatch(),
      capture = runStopCapture({
        dispatch,
        stateStore,
        claudeSessionId: 'race',
        turnCount: 4,
        project: 'p',
        now: Date.now(),
        lastText: '',
      });

    // Simulate a concurrent PostToolUse edit-track while capture is in flight.
    await stateStore.mutateState('race', (s) => {
      s.editedFiles.push('src/concurrent.js');
    });

    await capture;
    expect(stateStore._peek('race').editedFiles).toContain('src/concurrent.js');
  });
});

// =====================================================================
// SessionEnd — awaited, DB-derived count, clears state
// =====================================================================

describe('claude-code handlers: SessionEnd', () => {
  function writeTranscript(lines) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-end-')), 't.jsonl');
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    return file;
  }

  test('runs session-summary + session-end awaited, with DB-derived count, resets state', async () => {
    const stateStore = makeStateStore();
    stateStore.saveState('claude-11', { ...realStateStore.defaultState(), sessionId: 88, currentProject: 'p' });
    const transcript = writeTranscript([JSON.stringify({ message: { role: 'user', content: 'do work' } })]),
      { dispatch, calls } = makeFakeDispatch();
    let countedWith;
    const dispatchClient = {
        countSessionMemories: (sid) => {
          countedWith = sid;
          return 13;
        },
      },
      out = await handleSessionEnd({
        payload: { session_id: 'claude-11', cwd: '/p', transcript_path: transcript },
        dispatch,
        dispatchClient,
        stateStore,
      });

    expect(out).toBeNull(); // Silent
    expect(hasCall(calls, 'session-summary')).toBe(true);
    expect(hasCall(calls, 'session-end')).toBe(true);
    expect(countedWith).toBe(88);
    expect(hasCall(calls, 'session-end', (a) => a.memories === '13' && a.id === '88')).toBe(true);
    // Back to defaults: a later SessionEnd must not close the same session again.
    expect(stateStore._peek('claude-11')).toEqual(realStateStore.defaultState());
  });

  test('writes the summary before the dream, so that a hook cut short still leaves it', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = makeFakeDispatch();
    stateStore.saveState('claude-order', { ...realStateStore.defaultState(), sessionId: 3, turnCount: 30 });
    await handleSessionEnd({
      payload: {
        session_id: 'claude-order',
        cwd: '/p',
        transcript_path: writeTranscript([
          JSON.stringify({ message: { role: 'user', content: 'do work' } }),
          JSON.stringify({ message: { role: 'user', content: 'and more' } }),
        ]),
      },
      dispatch,
      dispatchClient: { countSessionMemories: () => 0 },
      stateStore,
    });
    expect(calls.map((c) => c.cmd)).toEqual(['session-summary', 'dream', 'session-end']);
    expect(calls[0].args).toMatchObject({ 'session-id': '3' });
  });

  test('a session with nothing to pick up later is closed without a summary', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = makeFakeDispatch();
    stateStore.saveState('claude-trivial', { ...realStateStore.defaultState(), sessionId: 4, turnCount: 1 });
    await handleSessionEnd({
      payload: {
        session_id: 'claude-trivial',
        cwd: '/p',
        transcript_path: writeTranscript([
          JSON.stringify({ message: { role: 'user', content: 'what is 2+2?' } }),
          JSON.stringify({ message: { role: 'assistant', content: '4' } }),
        ]),
      },
      dispatch,
      dispatchClient: { countSessionMemories: () => 0 },
      stateStore,
    });
    expect(calls.map((c) => c.cmd)).toEqual(['session-end']);
  });

  test('uses the DB count, not the in-process counter', async () => {
    const stateStore = makeStateStore();
    // In-process counter says 9999, but DB count is 2
    stateStore.saveState('claude-12', {
      ...realStateStore.defaultState(),
      sessionId: 5,
      currentProject: 'p',
      memoriesSavedThisSession: 9999,
    });
    const { dispatch, calls } = makeFakeDispatch(),
      dispatchClient = { countSessionMemories: () => 2 };

    await handleSessionEnd({
      payload: { session_id: 'claude-12', cwd: '/p', transcript_path: '' },
      dispatch,
      dispatchClient,
      stateStore,
    });

    expect(hasCall(calls, 'session-end', (a) => a.memories === '2')).toBe(true);
    const summaryCall = calls.find((c) => c.cmd === 'session-summary');
    expect(summaryCall?.args?.content).toMatch(/2 memories saved/);
  });

  test('summary relative paths use resolveCwd (CLAUDE_PROJECT_DIR)', async () => {
    const prev = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = '/resolved/project';
    try {
      const stateStore = makeStateStore();
      stateStore.saveState('claude-cwd', {
        ...realStateStore.defaultState(),
        sessionId: 1,
        editedFiles: ['/resolved/project/src/a.js'],
      });
      const { dispatch, calls } = makeFakeDispatch(),
        dispatchClient = { countSessionMemories: () => 0 };

      await handleSessionEnd({
        payload: { session_id: 'claude-cwd', cwd: '/ignored', transcript_path: '' },
        dispatch,
        dispatchClient,
        stateStore,
      });

      const summaryCall = calls.find((c) => c.cmd === 'session-summary');
      expect(summaryCall?.args?.content).toContain('- src/a.js');
      expect(summaryCall?.args?.content).not.toMatch(/ignored/);
    } finally {
      if (prev === undefined) {
        delete process.env.CLAUDE_PROJECT_DIR;
      } else {
        process.env.CLAUDE_PROJECT_DIR = prev;
      }
    }
  });

  test('no-op when no session was started', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = makeFakeDispatch(),
      dispatchClient = { countSessionMemories: () => 0 },
      out = await handleSessionEnd({
        payload: { session_id: 'claude-13', cwd: '/p' },
        dispatch,
        dispatchClient,
        stateStore,
      });

    expect(out).toBeNull();
    expect(hasCall(calls, 'session-end')).toBe(false);
  });
});

// =====================================================================
// Router — stdout purity + fail-open
// =====================================================================

describe('claude-code router (hooks.js)', () => {
  test('Stop writes nothing to stdout (silent)', async () => {
    const writes = [],
      origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      const { dispatch } = makeFakeDispatch();
      await runHook(['hook', 'Stop'], {
        ensureDb: false,
        stdin: JSON.stringify({ session_id: 'r-1', cwd: '/p' }),
        dispatch,
        stateStore: makeStateStore(),
      });
    } finally {
      process.stdout.write = origWrite;
    }
    expect(writes.join('')).toBe('');
  });

  test('unknown event is a no-op (never crashes the host)', async () => {
    const { dispatch, calls } = makeFakeDispatch();
    await runHook(['hook', 'Notification'], {
      ensureDb: false,
      stdin: JSON.stringify({ session_id: 'r-2' }),
      dispatch,
      stateStore: makeStateStore(),
    });
    expect(calls).toHaveLength(0);
  });

  test('PreToolUse Read deny is written to stdout as a permission decision', async () => {
    const writes = [],
      origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      const { dispatch } = makeFakeDispatch();
      await runHook(['hook', 'PreToolUse'], {
        ensureDb: false,
        stdin: JSON.stringify({
          session_id: 'r-pre',
          tool_name: 'Read',
          tool_input: { file_path: 'src/db.js' },
          cwd: '/proj/app',
        }),
        dispatch,
        getKnownRepos: () => [{ name: 'app', path: '/proj/app', indexed_at: 'now' }],
        stateStore: makeStateStore(),
      });
    } finally {
      process.stdout.write = origWrite;
    }
    const out = JSON.parse(writes.join('').trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  test('PostToolUse writes nothing to stdout (silent)', async () => {
    const writes = [],
      origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      const { dispatch } = makeFakeDispatch();
      await runHook(['hook', 'PostToolUse'], {
        ensureDb: false,
        stdin: JSON.stringify({
          session_id: 'r-post',
          tool_name: 'Write',
          tool_input: { file_path: '/proj/app/src/x.js' },
          cwd: '/proj/app',
        }),
        dispatch,
        getKnownRepos: () => [],
        stateStore: makeStateStore(),
      });
    } finally {
      process.stdout.write = origWrite;
    }
    expect(writes.join('')).toBe('');
  });

  test('UserPromptSubmit clears its budget timer on the fast path', async () => {
    // Regression: a dangling setTimeout(30000) from the budget race used to
    // Keep Node's event loop alive after the hook resolved, stalling the
    // Process for the full budget on every prompt. Now the timer is cleared
    // When run() settles, so the handler returns with no pending handles.
    const { dispatch } = makeFakeDispatch({ context: () => EMPTY_CONTEXT }),
      t0 = Date.now();
    await runHook(['hook', 'UserPromptSubmit'], {
      ensureDb: false,
      stdin: JSON.stringify({ session_id: 'r-3', prompt: 'hello', cwd: '/p' }),
      dispatch,
      getKnownRepos: () => [],
      stateStore: makeStateStore(),
    });
    {
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(2000);
    }
  });
});
