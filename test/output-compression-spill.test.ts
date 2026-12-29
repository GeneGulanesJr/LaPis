// Vitest globals (describe, test, expect, vi, beforeEach) are auto-injected
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerOutputCompression, spillRawOutput } from '../extensions/memory-layer/hooks/output-compression.ts';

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
      // 200k window → 1% = 2000 chars; 10k chars is 5% → still compresses...
      // so use a 1M window: 1% = 10k, output 6000 < 10k → skipped.
      ctx = { model: { contextWindow: 1_000_000 } };
    registerOutputCompression(pi as any, {
      state: makeState() as any,
      getConfig: makeConfig(tmpDb(), { mode: 'auto' }),
    });
    const small = 'x'.repeat(6000),
      skipped = await pi.getHandler('tool_result')(bashEvent('npm test', small), ctx);
    expect(skipped).toBeUndefined();

    // Same window, output above 1% → compresses.
    const big = 'x'.repeat(20_000),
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
