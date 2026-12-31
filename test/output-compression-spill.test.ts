// Vitest globals (describe, test, expect, vi, beforeEach) are auto-injected
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  pruneSpill,
  registerOutputCompression,
  spillRawOutput,
} from '../extensions/memory-layer/hooks/output-compression.ts';

vi.mock('../src/token-saver/compress-output', () => ({
  compressOutput: vi.fn(({ stdout }: { stdout: string }) => ({
    summary: 'Mock compressed summary',
    importantOutput: `MOCK_OUTPUT:${stdout.slice(0, 80)}`,
  })),
}));

vi.mock('../src/token-saver/estimate-tokens', () => ({
  estimateTokens: vi.fn((text: string) => Math.ceil(String(text || '').length / 4)),
}));

vi.mock('../src/token-saver/savings-store', () => ({
  recordRun: vi.fn(),
}));

vi.mock('@earendil-works/pi-coding-agent', () => ({
  isBashToolResult: vi.fn((event: any) => event.toolName === 'bash'),
}));

function makePi() {
  const handlers: Record<string, Function> = {};
  return {
    on: vi.fn((event: string, handler: Function) => {
      handlers[event] = handler;
    }),
    getHandler: (event: string) => handlers[event],
  };
}

function makeState() {
  return {
    compressionStats: {
      totalRuns: 0,
      totalOriginalTokens: 0,
      totalCompressedTokens: 0,
      totalSavedTokens: 0,
    },
  };
}

function bashEvent(command: string, output: string, isError = false) {
  return {
    type: 'tool_result',
    toolName: 'bash',
    toolCallId: 'call-1',
    input: { command },
    content: [{ type: 'text', text: output } as any],
    details: undefined,
    isError,
  };
}

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-spill-')), 'memory.db');
}

function makeConfig(dbPath: string, overrides?: { enabled?: boolean; mode?: string }) {
  return () => ({
    db_path: dbPath,
    output_compression: { enabled: true, min_chars: 2000, min_savings_percent: 30, ...overrides },
  });
}

describe('output compression spill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('spills raw output to disk and the prefix names the file and line count', async () => {
    const dbPath = tmpDb(),
      pi = makePi(),
      raw = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
    registerOutputCompression(pi as any, { state: makeState() as any, getConfig: makeConfig(dbPath) });

    const result = await pi.getHandler('tool_result')(bashEvent('npm test', raw), {}),
      text = result.content[0].text,
      match = /full output: (.+?) \((\d+) lines\)\]/.exec(text);

    expect(match).toBeTruthy();
    const spillPath = match[1];
    expect(path.dirname(spillPath)).toBe(path.join(path.dirname(dbPath), 'spill'));
    expect(fs.existsSync(match[1])).toBe(true);
    // Round-trip: the spilled file is byte-identical to the raw output.
    expect(fs.readFileSync(match[1], 'utf-8')).toBe(raw);
    expect(parseInt(match[2], 10)).toBe(raw.split('\n').length);
  });

  test('spillRawOutput writes the exact raw string', () => {
    const dbPath = tmpDb(),
      raw = 'a\nb\nc\n',
      spilled = spillRawOutput(raw, { db_path: dbPath });
    expect(spilled).toBeTruthy();
    expect(fs.readFileSync(spilled!.path, 'utf-8')).toBe(raw);
    expect(spilled!.lines).toBe(4);
  });

  test.skipIf(process.platform === 'win32')(
    'raw outputs are private, the folder of the database keeps its mode',
    () => {
      const dbPath = tmpDb(),
        config = { db_path: dbPath },
        dir = path.dirname(dbPath),
        modeOf = (file: string) => fs.statSync(file).mode & 0o777;
      fs.chmodSync(dir, 0o755);
      const spilled = spillRawOutput('token=abc', config)!.path;
      expect([dir, path.dirname(spilled), spilled].map(modeOf)).toEqual([0o755, 0o700, 0o600]);
      // Written by an older version.
      fs.chmodSync(path.dirname(spilled), 0o755);
      fs.chmodSync(spilled, 0o644);
      spillRawOutput('token=abc', config);
      expect([path.dirname(spilled), spilled].map(modeOf)).toEqual([0o700, 0o600]);
    },
  );

  test('prunes raw outputs that are a week old, and only those', async () => {
    const dbPath = tmpDb(),
      config = { db_path: dbPath },
      dir = path.join(path.dirname(dbPath), 'spill'),
      now = Date.now(),
      age = (file: string, days: number) => fs.utimesSync(file, now / 1000, now / 1000 - days * 86_400);
    pruneSpill(config, now); // no directory yet
    const old = spillRawOutput('old output', config)!.path,
      recent = spillRawOutput('recent output', config)!.path,
      foreign = path.join(dir, 'notes.txt');
    fs.writeFileSync(foreign, 'not a spill file');
    age(old, 8);
    age(recent, 6);
    age(foreign, 100);

    const pi = makePi();
    registerOutputCompression(pi as any, { state: makeState() as any, getConfig: makeConfig(dbPath) });
    await pi.getHandler('session_start')({}, {});
    expect(fs.readdirSync(dir).toSorted()).toEqual([path.basename(recent), 'notes.txt'].toSorted());
  });

  test('does not compress when the spill cannot be written (never destroy)', async () => {
    // db_path under a regular file → mkdir fails → spill fails → keep original
    const blocker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-spill-')), 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    const pi = makePi(),
      raw = 'x'.repeat(5000);
    registerOutputCompression(pi as any, {
      state: makeState() as any,
      getConfig: makeConfig(path.join(blocker, 'memory.db')),
    });
    const result = await pi.getHandler('tool_result')(bashEvent('npm test', raw), {});
    expect(result).toBeUndefined();
  });

  test("mode: 'off' disables compression entirely", async () => {
    const pi = makePi();
    registerOutputCompression(pi as any, {
      state: makeState() as any,
      getConfig: makeConfig(tmpDb(), { mode: 'off' }),
    });
    const result = await pi.getHandler('tool_result')(bashEvent('npm test', 'x'.repeat(5000)), {});
    expect(result).toBeUndefined();
  });

  test("mode: 'auto' skips outputs under 1% of a >=200k window", async () => {
    const pi = makePi(),
      // 1% of a 1M window is 10,000 tokens, about 40,000 characters.
      ctx = { model: { contextWindow: 1_000_000 } };
    registerOutputCompression(pi as any, {
      state: makeState() as any,
      getConfig: makeConfig(tmpDb(), { mode: 'auto' }),
    });
    const small = 'x'.repeat(39_000),
      skipped = await pi.getHandler('tool_result')(bashEvent('npm test', small), ctx);
    expect(skipped).toBeUndefined();

    // Same window, output above 1% → compresses.
    const big = 'x'.repeat(41_000),
      compressed = await pi.getHandler('tool_result')(bashEvent('npm test', big), ctx);
    expect(compressed).toBeDefined();
  });

  test("mode: 'auto' still compresses on a small window", async () => {
    const pi = makePi();
    registerOutputCompression(pi as any, {
      state: makeState() as any,
      getConfig: makeConfig(tmpDb(), { mode: 'auto' }),
    });
    const result = await pi.getHandler('tool_result')(bashEvent('npm test', 'x'.repeat(5000)), {
      model: { contextWindow: 8000 },
    });
    expect(result).toBeDefined();
  });

  test("mode: 'aggressive' compresses even under 1% of a 1M window", async () => {
    const pi = makePi();
    registerOutputCompression(pi as any, {
      state: makeState() as any,
      getConfig: makeConfig(tmpDb(), { mode: 'aggressive' }),
    });
    const result = await pi.getHandler('tool_result')(bashEvent('npm test', 'x'.repeat(6000)), {
      model: { contextWindow: 1_000_000 },
    });
    expect(result).toBeDefined();
    expect(result.content[0].text).toContain('[Output compressed:');
  });

  test('missing context window falls back to the flat default behavior (compress)', async () => {
    const pi = makePi();
    registerOutputCompression(pi as any, {
      state: makeState() as any,
      getConfig: makeConfig(tmpDb(), { mode: 'auto' }),
    });
    const result = await pi.getHandler('tool_result')(bashEvent('npm test', 'x'.repeat(5000)), {});
    expect(result).toBeDefined();
  });
});
