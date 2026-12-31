// Long sessions hand off their latest work: one summary per session, rewritten while it runs,
// so that a killed session leaves one too. Real database, both hosts.
import { registerPassiveCapture } from '../extensions/memory-layer/hooks/passive-capture.ts';
import {
  registerSessionCompact,
  registerSessionShutdown,
  registerSessionStart,
} from '../extensions/memory-layer/hooks/session-lifecycle.ts';
import { newSessionState } from '../extensions/memory-layer/state.ts';

const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  { execFileSync } = require('node:child_process'),
  db = require('../db'),
  { dispatch } = require('../src/cli/gateway'),
  { defaultState } = require('../src/claude-code/state-store'),
  { runStopCapture } = require('../src/claude-code/handlers/stop'),
  { filesChangedSince } = require('../src/verification/git');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-handoff-')),
  tmpDir = () => fs.mkdtempSync(path.join(root, 't-')),
  summaries = (project) =>
    db.sqlJson(
      `SELECT id, session_id, title, content, created_at FROM observations
       WHERE project = ? AND type = 'session_summary' AND deleted_at IS NULL ORDER BY id`,
      [project],
    ),
  startSession = async (project) => (await dispatch('session-start', { project })).sessionId,
  brief = (args) => dispatch('brief', { 'token-budget': '2000', ...args });

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** Section of a summary: its lines after the heading that starts with `title`. */
function section(content, title) {
  const part = content.split(/^## /m).find((p) => p.startsWith(title));
  return part ? part.trim().split('\n').slice(1) : null;
}

describe('a killed Claude Code session', () => {
  test('of 400 turns leaves one summary that starts with its latest work', async () => {
    const project = 'long-claude',
      sessionId = await startSession(project),
      cwd = tmpDir(),
      transcriptPath = path.join(cwd, 'transcript.jsonl'),
      state = { ...defaultState(), sessionId, currentProject: project },
      stateStore = { loadState: () => state, mutateState: async (_id, mutator) => mutator(state) },
      say = (role, content) => `${JSON.stringify({ message: { role, content } })}\n`;
    for (let turn = 1; turn <= 400; turn++) {
      fs.appendFileSync(transcriptPath, say('user', `Do step ${turn} in part${turn}.js`));
      fs.appendFileSync(transcriptPath, say('assistant', `Step ${turn} is done.`));
      state.turnCount = turn;
      state.editedFiles.push(path.join(cwd, `part${turn}.js`));
      if (turn % 4 === 0) {
        await runStopCapture({
          dispatch,
          stateStore,
          claudeSessionId: 'c',
          turnCount: turn,
          project,
          cwd,
          now: Date.now(),
          lastText: '',
          transcriptPath,
        });
      }
    }
    // Killed here: no SessionEnd.

    const rows = summaries(project);
    expect(rows).toHaveLength(1);
    const { content } = rows[0];
    expect(section(content, 'Goal')).toEqual(['Do step 1 in part1.js']);
    expect(section(content, 'Last Reply')).toEqual(['Step 400 is done.']);
    expect(section(content, 'Topics Discussed')[0]).toBe('- Do step 400 in part400.js');
    expect(section(content, 'Files Modified').slice(0, 2)).toEqual(['- part400.js', '- part399.js']);
    expect(section(content, 'Files Modified').at(-1)).toMatch(/\(\+\d+ more files\)$/);

    // The next session finds it dead: it keeps that summary and gets no second one made of memory titles.
    await dispatch('save', { title: 'A finding', content: '**What**: x', type: 'discovery', project });
    db.sqlRun("UPDATE session_log SET started_at = datetime('now', '-9 hours') WHERE id = ?", [sessionId]);
    db.sqlRun("UPDATE observations SET created_at = datetime('now', '-8 hours') WHERE project = ?", [project]);
    await startSession(project);
    expect(summaries(project)).toEqual([{ ...rows[0], created_at: expect.any(String) }]);
    expect(db.sqlJson('SELECT ended_at FROM session_log WHERE id = ?', [sessionId])[0].ended_at).toBeTruthy();
    expect((await brief({ project })).content[0].text).toContain('> - part400.js');
  });
});

describe('one summary row per session', () => {
  test('two sessions of a project at once keep their own; a caller without a session id always adds one', async () => {
    const project = 'two-at-once',
      [a, b] = [await startSession(project), await startSession(project)],
      save = (content, id) =>
        dispatch('session-summary', { project, content, ...(id ? { 'session-id': String(id) } : {}) });
    await save('## Goal\nA, first', a);
    await save('## Goal\nB', b);
    await save('## Goal\nA, later', a);
    expect(summaries(project).map((r) => [r.session_id, r.content])).toEqual([
      [String(a), '## Goal\nA, later'],
      [String(b), '## Goal\nB'],
    ]);
    await save('## Goal\nno id');
    await save('## Goal\nno id');
    expect(summaries(project)).toHaveLength(4);
  });

  test('an update is found by search and moves the summary to the time of the latest work', async () => {
    const project = 'rolling',
      id = await startSession(project),
      save = (content) => dispatch('session-summary', { project, content, 'session-id': String(id) });
    await save('## Goal\nfirst wording');
    db.sqlRun("UPDATE observations SET created_at = datetime('now', '-3 days') WHERE project = ?", [project]);
    const before = summaries(project)[0].created_at;
    await save('## Goal\nzebra wording');
    expect(summaries(project)[0].created_at > before).toBe(true);
    const found = await dispatch('search', { query: 'zebra', project });
    expect(found.results.map((r) => r.id)).toEqual([summaries(project)[0].id]);
  });

  test('an agent that asks for the brief gets the previous session, not its own running one', async () => {
    const project = 'asking',
      killed = await startSession(project),
      save = (content, id) => dispatch('session-summary', { project, content, 'session-id': String(id) }),
      lastSession = async () => (await brief({ project })).content[0].text;
    await save('## Goal\nkilled work', killed);
    const running = await startSession(project);
    expect(await lastSession()).toContain('> killed work');
    await save('## Goal\nrunning work', running);
    expect(await lastSession()).toContain('> killed work');
    await dispatch('session-end', { id: String(running), memories: '0' });
    expect(await lastSession()).toContain('> running work');
  });

  test('a session recovered from its memories is dated when it last did something', async () => {
    const project = 'recovered',
      old = await startSession(project);
    await dispatch('save', {
      title: 'Old finding',
      content: 'x',
      type: 'discovery',
      project,
      'session-id': String(old),
    });
    db.sqlRun("UPDATE observations SET session_id = ?, created_at = datetime('now', '-2 days') WHERE project = ?", [
      String(old),
      project,
    ]);
    db.sqlRun("UPDATE session_log SET started_at = datetime('now', '-3 days') WHERE id = ?", [old]);
    const later = await dispatch('session-summary', { project, content: '## Goal\nyesterday', 'session-id': '999999' });
    db.sqlRun("UPDATE observations SET created_at = datetime('now', '-1 day') WHERE id = ?", [later.id]);
    await startSession(project);
    expect(summaries(project).map((r) => r.title)).toContain('Auto-Recovered Session Summary');
    expect((await brief({ project })).content[0].text).toContain('> yesterday');
  });
});

describe('Pi', () => {
  /** The lifecycle and passive-capture hooks of one Pi process, on the real database. */
  function pi(project) {
    const handlers = {},
      calls = [],
      sent = [],
      cwd = tmpDir(),
      entries = [],
      api = {
        on: (name, handler) => (handlers[name] = [...(handlers[name] || []), handler]),
        sendMessage: (message, options) => sent.push({ message, options }),
      },
      ctx = {
        cwd,
        ui: { notify: () => {}, setStatus: () => {} },
        sessionManager: { getEntries: () => [...entries] },
      },
      deps = {
        state: newSessionState(),
        ensureNativeModules: async () => {},
        detectProject: async () => project,
        mem: async (cmd, args) => {
          calls.push(cmd);
          return cmd === hooks.fail ? null : dispatch(cmd, args);
        },
        memCmd: async (cmd) => {
          calls.push(cmd);
          return {};
        },
        getKnownRepos: async () => [],
        findRepoForAnyFile: () => null,
      };
    registerSessionStart(api, deps);
    registerSessionCompact(api, deps);
    registerPassiveCapture(api, deps);
    registerSessionShutdown(api, deps);
    const hooks = {
      fail: null, // a command that fails, as when the database stays locked
      calls,
      sent,
      cwd,
      state: deps.state,
      say: (role, text) => entries.push({ type: 'message', message: { role, content: [{ type: 'text', text }] } }),
      emit: async (name, event = {}) => {
        for (const handler of handlers[name]) {
          await handler(event, ctx);
        }
      },
      edit: (file) => hooks.emit('tool_result', { toolName: 'write', input: { path: file } }),
    };
    return hooks;
  }

  test('a run of 400 turns that is killed leaves a summary with its latest files', async () => {
    const s = pi('long-pi');
    await s.emit('session_start');
    s.say('user', 'Write the parts');
    for (let turn = 1; turn <= 400; turn++) {
      s.say('assistant', `Part ${turn} is written.`);
      await s.edit(`part${turn}.js`);
      await s.emit('turn_end');
    }
    await s.state.summary.done;

    const rows = summaries('long-pi');
    expect(rows).toHaveLength(1);
    expect(section(rows[0].content, 'Files Modified')[0]).toBe('- part400.js');
    expect(section(rows[0].content, 'Last Reply')).toEqual(['Part 400 is written.']);
    const [checkpoint] = db.sqlJson(
      "SELECT content FROM observations WHERE project = 'long-pi' AND type = 'progress' ORDER BY id DESC LIMIT 1",
    );
    expect(checkpoint.content).toContain('Files touched (newest first):\n- part400.js\n- part399.js');
  });

  test('quitting writes the summary before the dream, and not again when the last run already did', async () => {
    const s = pi('quit-pi');
    await s.emit('session_start');
    s.say('user', 'Fix the gate');
    s.say('assistant', 'Fixed.');
    await s.edit('gate.js');
    s.state.turnCount = 12;
    await s.emit('session_shutdown', { reason: 'quit' });
    expect(s.calls.slice(-3)).toEqual(['session-summary', 'dream', 'session-end']);

    const t = pi('quit-pi');
    await t.emit('session_start');
    t.say('user', 'Fix the gate');
    t.say('assistant', 'Fixed.');
    await t.edit('gate.js');
    await t.emit('agent_end');
    await t.emit('session_shutdown', { reason: 'quit' });
    expect(t.calls.filter((cmd) => cmd === 'session-summary')).toHaveLength(1);
  });

  test('a summary that could not be written is written when quitting', async () => {
    const s = pi('retry-pi');
    await s.emit('session_start');
    s.say('user', 'Fix the gate');
    s.say('assistant', 'Fixed.');
    await s.edit('gate.js');
    s.fail = 'session-summary';
    await s.emit('agent_end');
    await s.state.summary.done;
    s.fail = null;
    await s.emit('session_shutdown', { reason: 'quit' });
    expect(summaries('retry-pi')).toHaveLength(1);
  });

  test('a short question leaves no summary behind', async () => {
    const s = pi('trivial-pi');
    await s.emit('session_start');
    s.say('user', 'What is 2+2?');
    s.say('assistant', '4');
    await s.emit('agent_end');
    await s.emit('session_shutdown', { reason: 'quit' });
    expect(summaries('trivial-pi')).toEqual([]);
  });

  test('after compaction the session gets its own handoff back, within the running turn', async () => {
    const s = pi('compact-pi');
    await s.emit('session_start');
    s.say('user', 'Fix the gate');
    s.say('assistant', 'The gate opens; the test is still missing.');
    await s.edit('gate.js');
    // Another session of the project finishes later.
    await dispatch('session-summary', { project: 'compact-pi', content: '## Goal\nsomething else' });
    await s.emit('session_compact');

    const [{ message, options }] = s.sent;
    expect(options).toEqual({ triggerTurn: false });
    expect(message.content).toContain('**This session before compaction** (history, not a request):');
    expect(message.content).toContain('> The gate opens; the test is still missing.');
    expect(message.content).toContain('> - gate.js');
    expect(message.content).not.toContain('something else');
  });

  test('a new session in the same process starts from nothing', async () => {
    const s = pi('fresh-pi');
    Object.assign(s.state, {
      savedMemoryNotes: [{ title: 'old', content: 'old' }],
      memoriesSavedThisSession: 3,
      lastDreamTurn: 50,
      editedAtLastCheckpoint: 9,
      gateBlocks: 2,
      preCompactTitles: ['old'],
      nativeChecked: true,
    });
    s.state.pendingRecallFeedback.set(1, { sessionId: 1, query: 'q' });
    s.state.compressionStats.totalRuns = 4;
    await s.emit('session_start');
    expect(s.state).toEqual({
      ...newSessionState(),
      startedAt: expect.any(Number),
      currentProject: 'fresh-pi',
      sessionId: expect.any(Number),
      projectSessionCount: 1,
      // Belongs to the process, not to the session.
      nativeChecked: true,
    });
  });
});

describe('files changed by scripts', () => {
  test('come from git: uncommitted since the start and committed here, not what a pull brought', async () => {
    const base = tmpDir(),
      git = (dir, ...args) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
          cwd: path.join(base, dir),
          stdio: 'pipe',
        }),
      write = (file, text = 'x') => {
        fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
        fs.writeFileSync(path.join(base, file), text);
      },
      lastWeek = Date.now() / 1000 - 7 * 86_400;
    write('origin/a.js');
    write('origin/sub/b.js');
    write('origin/.gitignore', 'dist/\n');
    git('origin', 'init', '-q', '-b', 'main');
    git('origin', 'add', '-A');
    git('origin', 'commit', '-qm', 'base');
    git('.', 'clone', '-q', 'origin', 'work');
    write('work/left-over.js');
    fs.utimesSync(path.join(base, 'work/left-over.js'), lastWeek, lastWeek);
    const since = Math.floor(Date.now() / 1000) * 1000 - 1000;

    write('work/a.js', 'committed here');
    git('work', 'commit', '-qam', 'here');
    write('origin/theirs.js');
    git('origin', 'add', '-A');
    git('origin', 'commit', '-qm', 'theirs');
    git('work', 'pull', '-q', '--no-rebase', '--no-edit');
    write('work/dist/out.js');
    write('work/sub/ü b.js');

    const names = async (cwd) =>
      (await filesChangedSince(cwd, since)).map((f) =>
        path.relative(path.join(base, 'work'), f).split(path.sep).join('/'),
      );
    expect(await names(path.join(base, 'work'))).toEqual(['sub/ü b.js', 'a.js']);
    expect(await names(path.join(base, 'work', 'sub'))).toEqual(['sub/ü b.js', 'a.js']);
    expect(await filesChangedSince(base, since)).toEqual([]);
  });
});
