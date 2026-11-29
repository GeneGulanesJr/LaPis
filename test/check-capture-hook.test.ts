import { describe, it, expect, vi } from 'vitest';
import { registerCheckCapture } from '../extensions/memory-layer/hooks/checks.ts';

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
    expect(mem).toHaveBeenCalledWith('capture-checks', { command: 'npx tsc --noEmit', output: '', path: '/repo' });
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
    expect((mem.mock.calls[0] as any[])[1].output).toMatch(/no-undef/);
  });
});
