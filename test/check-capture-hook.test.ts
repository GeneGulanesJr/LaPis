import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerCheckCapture, registerCheckGate } from '../extensions/memory-layer/hooks/checks.ts';

// #434: Pi shows a silent exit-0 run as "(no output)"; a failed run throws (isError).
function setup() {
  let handler: Function = () => {};
  const pi: any = { on: (_e: string, h: Function) => (handler = h) },
    mem = vi.fn(async () => ({}));
  registerCheckCapture(pi, { state: {} as any, mem: mem as any, getConfig: () => ({}) });
  return { fire: (event: any) => handler(event, { cwd: '/repo' }), mem };
}

describe('Pi check capture (#434)', () => {
  it('captures a silent exit-0 tsc run as empty output', async () => {
    const { fire, mem } = setup();
    await fire({
      toolName: 'bash',
      input: { command: 'npx tsc --noEmit' },
      content: [{ type: 'text', text: '(no output)' }],
      isError: false,
    });
    expect(mem).toHaveBeenCalledWith('capture-checks', {
      command: 'npx tsc --noEmit',
      output: '',
      path: '/repo',
      ok: 'true',
    });
  });

  it('dispatches nothing for an empty failed run', async () => {
    const { fire, mem } = setup();
    await fire({ toolName: 'bash', input: { command: 'npx eslint src' }, content: [], isError: true });
    expect(mem).not.toHaveBeenCalled();
  });

  it('keeps real output that only contains "(no output)"', async () => {
    const { fire, mem } = setup();
    await fire({
      toolName: 'bash',
      input: { command: 'npx eslint src' },
      content: [{ type: 'text', text: '(no output)\nsrc/a.js\n  1:1  error  x  no-undef' }],
      isError: true,
    });
    expect((mem.mock.calls[0] as any[])[1]).toMatchObject({ output: expect.stringMatching(/no-undef/), ok: 'false' });
  });
});

describe('Pi check gate', () => {
  it('asks about the repository that was edited, and stays silent once its checks pass', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-pi-gate-')),
      handlers: Record<string, Function> = {},
      sent: string[] = [],
      state: any = { editedFiles: new Set<string>(), gateBlocks: 0, checkBaseline: null };
    let unproved = 0;
    fs.mkdirSync(path.join(repo, '.git'));
    const mem = vi.fn(async (_cmd: string, args: any) => ({
      repo_root: args.path,
      runs: [{ verifier: 'tsc', units: [], totals: { unproved }, changed_since: [], partial: null }],
    }));
    registerCheckGate(
      { on: (e: string, h: Function) => (handlers[e] = h), sendUserMessage: (m: string) => sent.push(m) } as any,
      { state, mem: mem as any, getConfig: () => ({}) },
    );
    await handlers.session_start({}, { cwd: repo });
    state.editedFiles.add('src/a.ts');
    unproved = 1;
    await handlers.agent_end({}, { cwd: repo });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('New failures since the session started');
    unproved = 0;
    await handlers.agent_end({}, { cwd: repo });
    expect(sent).toHaveLength(1);
    expect(new Set(mem.mock.calls.map(([, args]) => args.path))).toEqual(new Set([repo]));
    fs.rmSync(repo, { recursive: true });
  });
});
