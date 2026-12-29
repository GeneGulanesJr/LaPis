// P0: the post-edit audit ran only when a session had edited <= 20 files and
// dispatched audit-diff with the memory project label as the repo. Now it
// batches up to AUDIT_DIFF.MAX_FILES and resolves the repo that contains the
// edited files (findRepoForAnyFile), like the Pi hook.
const path = require('node:path'),
  realStateStore = require('../src/claude-code/state-store'),
  { runStopCapture } = require('../src/claude-code/handlers/stop'),
  { AUDIT_DIFF } = require('../constants');

function makeStateStore() {
  const map = new Map();
  return {
    loadState: (id) => (map.get(id) ? JSON.parse(JSON.stringify(map.get(id))) : realStateStore.defaultState()),
    saveState: (id, s) => map.set(id, JSON.parse(JSON.stringify(s))),
    mutateState: (id, fn) => {
      const s = map.get(id) ? JSON.parse(JSON.stringify(map.get(id))) : realStateStore.defaultState(),
        out = fn(s);
      map.set(id, JSON.parse(JSON.stringify(s)));
      return out;
    },
    sweepStaleSessions: () => ({ swept: 0 }),
    _peek: (id) => map.get(id),
  };
}

function makeDispatch() {
  const calls = [],
    dispatch = async (cmd, args) => {
      calls.push({ cmd, args });
      return { ok: true };
    };
  return { dispatch, calls };
}

describe('claude-code stop audit batching + repo resolution', () => {
  test('audits more than 20 edited files and resolves the indexed repo by file path', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = makeDispatch(),
      repoPath = path.resolve('/work/proj'),
      edited = Array.from({ length: 25 }, (_, i) => path.join(repoPath, 'src', `f${i}.js`));

    stateStore.saveState('s1', {
      ...realStateStore.defaultState(),
      sessionId: 1,
      turnCount: 24,
      currentProject: 'p',
      editedFiles: edited,
    });

    await runStopCapture({
      dispatch,
      stateStore,
      claudeSessionId: 's1',
      turnCount: 25,
      project: 'p',
      repos: [{ name: 'Proj', path: repoPath }],
      now: Date.now(),
      lastText: '',
    });

    const call = calls.find((c) => c.cmd === 'audit-diff');
    expect(call).toBeDefined();
    expect(call.args.repo).toBe('Proj');
    expect(call.args.files.split(',')).toHaveLength(25);
  });

  test('caps the batch at AUDIT_DIFF.MAX_FILES', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = makeDispatch(),
      repoPath = path.resolve('/work/proj'),
      edited = Array.from({ length: AUDIT_DIFF.MAX_FILES + 12 }, (_, i) => path.join(repoPath, `f${i}.js`));

    stateStore.saveState('s2', {
      ...realStateStore.defaultState(),
      sessionId: 1,
      turnCount: 24,
      currentProject: 'p',
      editedFiles: edited,
    });

    await runStopCapture({
      dispatch,
      stateStore,
      claudeSessionId: 's2',
      turnCount: 25,
      project: 'p',
      repos: [{ name: 'Proj', path: repoPath }],
      now: Date.now(),
      lastText: '',
    });

    const call = calls.find((c) => c.cmd === 'audit-diff');
    expect(call.args.files.split(',')).toHaveLength(AUDIT_DIFF.MAX_FILES);
  });

  test('falls back to the project label when no repo contains the edited files', async () => {
    const stateStore = makeStateStore(),
      { dispatch, calls } = makeDispatch();

    stateStore.saveState('s3', {
      ...realStateStore.defaultState(),
      sessionId: 1,
      turnCount: 24,
      currentProject: 'p',
      editedFiles: [path.resolve('/elsewhere/x.js')],
    });

    await runStopCapture({
      dispatch,
      stateStore,
      claudeSessionId: 's3',
      turnCount: 25,
      project: 'p',
      repos: [{ name: 'Proj', path: path.resolve('/work/proj') }],
      now: Date.now(),
      lastText: '',
    });

    expect(calls.find((c) => c.cmd === 'audit-diff').args.repo).toBe('p');
  });
});
