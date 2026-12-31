// Vitest globals (describe, test, expect, vi) are auto-injected
import fs from 'node:fs';
import path from 'node:path';
import memoryLayer from '../extensions/memory-layer/index.ts';

vi.mock('@earendil-works/pi-tui', () => ({ Key: {}, matchesKey: () => false, truncateToWidth: (s: string) => s }));

test('with a broken config the extension registers nothing but a notice: a throwing tool_call hook blocks every tool', () => {
  const dir = path.join(process.env.LAPIS_HOME!, '.pi', 'memory'),
    config = path.join(dir, 'config.jsonc'),
    load = () => {
      const handlers: Record<string, any> = {},
        tools: string[] = [];
      memoryLayer({
        on: (event: string, handler: any) => (handlers[event] = handler),
        registerTool: (tool: any) => tools.push(tool.name),
        registerCommand: () => {},
      } as any);
      return { handlers, tools };
    },
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(config, '{"db_path": ');
  const { handlers, tools } = load(),
    notify = vi.fn();
  expect(tools).toEqual([]);
  expect(Object.keys(handlers)).toEqual(['session_start']);
  handlers.session_start({}, { ui: { notify } });
  expect(notify).toHaveBeenCalledWith(expect.stringContaining(`${config}: line 1`), 'error');
  expect(errors).toHaveBeenCalledTimes(1);
  errors.mockRestore();

  fs.writeFileSync(config, '{}');
  expect(load().tools).toContain('memory-save');
});
