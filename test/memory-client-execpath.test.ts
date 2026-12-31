/**
 * Regression for #276: child-process fallback must launch LaPis with
 * `process.execPath` (the parent Node binary), not the PATH-resolved `node`.
 *
 * When Pi runs under one Node major but inherited PATH `node` is another,
 * child-only ops that load better-sqlite3 fail with ERR_DLOPEN_FAILED /
 * NODE_MODULE_VERSION mismatch. MAIN_THREAD_BLOCKING_COMMANDS (reindex-repo,
 * save, …) always take this path.
 *
 * The three call sites in extensions/memory-layer/host/memory-client.ts:
 *   mem()          → execFile (memViaChildProcess)
 *   memCmd()       → execFile
 *   memStreaming() → spawn
 */
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mem, memStreaming } from '../extensions/memory-layer/host/memory-client.ts';

const execFileMock = vi.fn(),
  spawnMock = vi.fn(),
  MEMORY_CLIENT_SOURCE = resolve(import.meta.dirname, '../extensions/memory-layer/host/memory-client.ts');

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

function mockExecFileSuccess(stdout = '{}') {
  execFileMock.mockImplementation((_file: string, _args: string[], options: unknown, cb?: Function) => {
    const callback = typeof options === 'function' ? options : cb;
    if (typeof callback === 'function') {
      queueMicrotask(() => callback(null, stdout));
    }
    return new EventEmitter();
  });
}

/** Every spawned child, still running: write to its streams, then emit 'close'. */
function mockSpawn(run: (child: any) => void) {
  spawnMock.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    queueMicrotask(() => run(child));
    return child;
  });
}

function mockSpawnSuccess() {
  mockSpawn((child) => {
    child.stdout.emit('data', Buffer.from('{}'));
    child.emit('close', 0);
  });
}

function assertRuntimeBinary(file: unknown) {
  expect(file).toBe(process.execPath);
  expect(file).not.toBe('node');
  expect(isAbsolute(String(file))).toBe(true);
}

describe('memory-client child-process Node binary (#276)', () => {
  beforeEach(() => {
    execFileMock.mockReset();
    spawnMock.mockReset();
    mockExecFileSuccess();
    mockSpawnSuccess();
  });

  it('mem() via child process launches with process.execPath, not PATH node', async () => {
    // `save` is in MAIN_THREAD_BLOCKING_COMMANDS, so mem() always uses execFile.
    await mem('save', { text: 'x' });
    expect(execFileMock).toHaveBeenCalled();
    assertRuntimeBinary(execFileMock.mock.calls[0][0]);
  });

  it('memStreaming() via child process launches with process.execPath, not PATH node', async () => {
    // `reindex-repo` is in MAIN_THREAD_BLOCKING_COMMANDS, so spawn() is used.
    await memStreaming('reindex-repo', { repo: 'demo' });
    expect(spawnMock).toHaveBeenCalled();
    assertRuntimeBinary(spawnMock.mock.calls[0][0]);
  });

  it('all three child-launch sites use process.execPath, not PATH node', () => {
    const source = readFileSync(MEMORY_CLIENT_SOURCE, 'utf8'),
      memCmdSlice = source.slice(source.indexOf('export async function memCmd')),
      execFileSites = source.match(/execFile\(\s*process\.execPath/g) || [],
      spawnSites = source.match(/spawn\(\s*process\.execPath/g) || [];

    expect(source).not.toMatch(/execFile\(\s*['"]node['"]/);
    expect(source).not.toMatch(/spawn\(\s*['"]node['"]/);
    expect(execFileSites.length).toBe(2);
    expect(spawnSites.length).toBe(1);

    // MemCmd() is the second execFile site; it only runs when in-process
    // Dispatch fails, so assert it in source rather than depending on sqlite.
    expect(memCmdSlice).toMatch(/execFile\(\s*process\.execPath/);
    expect(memCmdSlice).not.toMatch(/execFile\(\s*['"]node['"]/);
  });
});

describe('memory-client command lines', () => {
  beforeEach(() => {
    execFileMock.mockReset();
    spawnMock.mockReset();
    mockExecFileSuccess();
    mockSpawnSuccess();
  });

  it('hands every value over whole, also text that starts with --', async () => {
    const { parseArgs } = require('../db'),
      args = {
        title: '--force is gone',
        content: '---\nname: a=b\n---\n\nBody with "quotes"\n',
        type: '-',
        limit: 5,
        force: true,
        ids: [1, 2] as any,
        empty: '',
      };
    await mem('save', args);
    await memStreaming('reindex-repo', args);

    for (const [, argv] of [execFileMock.mock.calls[0], spawnMock.mock.calls[0]]) {
      const received = { ...parseArgs([process.execPath, ...argv]), progress: undefined };
      expect(received).toEqual({ ...args, limit: '5', force: 'true', ids: '1,2', empty: undefined, _: [] });
    }
  });
});

describe('memStreaming()', () => {
  beforeEach(() => {
    execFileMock.mockReset();
    spawnMock.mockReset();
    mockExecFileSuccess();
  });

  it('waits as long as progress comes in, also when nobody shows it', async () => {
    vi.useFakeTimers();
    try {
      let child: any;
      mockSpawn((c) => (child = c));
      const result = memStreaming('index-repo', { path: '/repo' });
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 5; i++) {
        child.stderr.write('{"progress":true,"phase":"parsing"}\n');
        await vi.advanceTimersByTimeAsync(100_000);
        expect(child.kill).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(30_000);
      expect(child.kill).toHaveBeenCalled();
      expect(await result).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns the reason a command failed for, and does not run it again', async () => {
    mockSpawn((child) => {
      child.stderr.end('{"error":"repo guard: no .git at /repo"}\n');
      child.stderr.on('close', () => child.emit('close', 1));
    });
    expect(await memStreaming('index-repo', { path: '/repo' })).toEqual({ error: 'repo guard: no .git at /repo' });
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
