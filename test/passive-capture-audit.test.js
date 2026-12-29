// Audit #18: the turn-10 checkpoint's post-edit audit needs deps.getKnownRepos +
// deps.findRepoForAnyFile. index.ts never passed findRepoForAnyFile, so the call
// threw inside a catch {} and audit-diff never ran.
import path from 'node:path';
import { vi } from 'vitest';

// Dashboard-tui imports a pi-only TUI package; stub it before memory-layer loads.
vi.mock('@earendil-works/pi-tui', () => ({ Key: {}, matchesKey: () => false, truncateToWidth: (s) => s }));
vi.mock('../extensions/memory-layer/hooks/passive-capture', async (importOriginal) => ({
  ...(await importOriginal()),
  registerPassiveCapture: vi.fn(),
}));

import memoryLayer from '../extensions/memory-layer/index.ts';
import { registerPassiveCapture } from '../extensions/memory-layer/hooks/passive-capture';
import { findRepoForAnyFile } from '../extensions/memory-layer/host/project-detector';

// Register the real passive-capture hook with a fake pi and run turn_end.
async function registered(handlers, deps) {
  const { registerPassiveCapture: realRegister } = await vi.importActual(
    '../extensions/memory-layer/hooks/passive-capture',
  );
  realRegister({ on: (name, cb) => handlers.set(name, cb) }, deps);
}

describe('passive-capture checkpoint audit', () => {
  test('index.ts wires the deps the checkpoint audit uses, and audit-diff runs', async () => {
    const noop = () => {},
      fakePi = {
        on: noop,
        registerTool: noop,
        registerCommand: noop,
        appendEntry: noop,
        sendMessage: noop,
        sendUserMessage: noop,
        setTools: noop,
        ui: { notify: noop },
      };
    memoryLayer(fakePi);
    const wired = registerPassiveCapture.mock.calls[0][1];

    const { registerPassiveCapture: realRegister } = await vi.importActual(
        '../extensions/memory-layer/hooks/passive-capture',
      ),
      handlers = new Map(),
      repoPath = path.resolve('/work/proj'),
      mem = vi.fn(async () => ({})),
      state = {
        turnCount: 24,
        dreamTriggeredThisSession: true,
        currentProject: 'proj',
        sessionId: 1,
        memoriesSavedThisSession: 0,
        editedFiles: new Set([path.join(repoPath, 'src', 'a.js')]),
        pendingRecallFeedback: new Map(),
      };
    realRegister(
      { on: (name, cb) => handlers.set(name, cb) },
      {
        state,
        mem,
        memCmd: vi.fn(),
        getKnownRepos: async () => [{ name: 'Proj', path: repoPath }],
        findRepoForAnyFile: wired.findRepoForAnyFile,
      },
    );

    await handlers.get('turn_end')({}, {});
    expect(mem).toHaveBeenCalledWith(
      'audit-diff',
      expect.objectContaining({ repo: 'Proj', task: 'checkpoint turn 25' }),
    );
    expect(typeof wired.getKnownRepos).toBe('function');
  });

  test('does not skip the audit when a session edited more than 20 files', async () => {
    const repoPath = path.resolve('/work/proj'),
      handlers = new Map(),
      mem = vi.fn(async () => ({})),
      state = {
        turnCount: 24,
        dreamTriggeredThisSession: true,
        currentProject: 'proj',
        sessionId: 1,
        memoriesSavedThisSession: 0,
        editedFiles: new Set(Array.from({ length: 25 }, (_, i) => path.join(repoPath, 'src', `f${i}.js`))),
        pendingRecallFeedback: new Map(),
      };
    await registered(handlers, {
      state,
      mem,
      memCmd: vi.fn(),
      findRepoForAnyFile,
      getKnownRepos: async () => [{ name: 'Proj', path: repoPath }],
    });

    await handlers.get('turn_end')({}, {});
    const call = mem.mock.calls.find(([cmd]) => cmd === 'audit-diff');
    expect(call).toBeTruthy();
    expect(call[1].repo).toBe('Proj');
    expect(call[1].files.split(',')).toHaveLength(25);
  });
});
