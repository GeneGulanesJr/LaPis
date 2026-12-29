// Parity guard: the MCP catalog must mirror the Pi extension's tool surface.
// Parses the TS source statically (no TS compiler needed) so a drift between
// Extensions/memory-layer/tools/*.ts and src/mcp/tools.js fails loudly here
// Before it ships.
//
// This test exists because the two adapters are intentionally separate code
// Paths (Pi uses registerTool+renderResult; MCP uses raw JSON schemas). If
// Someone adds a tool/mode to one adapter and forgets the other, this catches
// It. Pattern follows test/memory-client-dispatch.test.ts (static source-text
// Regression test). Uses vitest globals — no import needed.

const fs = require('node:fs'),
  path = require('node:path'),
  repoRoot = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
}

describe('MCP ↔ Pi extension tool parity', () => {
  const { tools, CODE_MODE_TO_COMMAND, DOC_MODE_TO_COMMAND } = require('../src/mcp/tools'),
    mcpNames = new Set(tools.map((t) => t.name));

  // Tool names registered in extensions/memory-layer/tools/*.ts via pi.registerTool.
  // Extracted statically from the TS source (no TS compiler) so the parity guard
  // Breaks loudly if either adapter adds/removes a tool. Names must match exactly:
  // The Pi extension uses kebab-case, so the MCP catalog mirrors it (src/mcp/tools.js).
  function piRegisteredToolNames() {
    const files = [
        'extensions/memory-layer/tools/memory-tools.ts',
        'extensions/memory-layer/tools/code-tools.ts',
        'extensions/memory-layer/tools/doc-tools.ts',
      ],
      names = [];
    for (const rel of files) {
      const src = read(rel),
        re = /registerTool\(\s*\{\s*name:\s*['"]([^'"]+)['"]/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        names.push(m[1]);
      }
    }
    return names;
  }

  it('MCP exposes every tool the Pi extension registers (names match exactly)', () => {
    const piToolNames = piRegisteredToolNames();
    expect(piToolNames.length, 'found no registerTool names in Pi extension source').toBeGreaterThan(0);
    for (const name of piToolNames) {
      expect(mcpNames.has(name), `MCP missing tool "${name}" registered in Pi extension`).toBe(true);
    }
  });

  it('both adapters derive the memory-code mode list from the one MODE_META map', () => {
    const codeToolsSrc = read('extensions/memory-layer/tools/code-tools.ts'),
      { CODE_MODES } = require('../src/platform/tool-catalog');
    // Pi builds its enum + cmdMap from the shared catalog, not a private literal.
    expect(codeToolsSrc).toMatch(/enum:\s*CODE_MODES/);
    expect(codeToolsSrc).toMatch(/CODE_MODE_TO_COMMAND/);
    expect([...CODE_MODES].sort()).toEqual([...Object.keys(CODE_MODE_TO_COMMAND)].sort());
    expect(CODE_MODES).toContain('proof-state');
  });

  it('both adapters derive the memory-doc mode list from the one MODE_META map', () => {
    const docToolsSrc = read('extensions/memory-layer/tools/doc-tools.ts'),
      { DOC_MODES } = require('../src/platform/tool-catalog');
    expect(docToolsSrc).toMatch(/enum:\s*DOC_MODES/);
    expect(docToolsSrc).toMatch(/DOC_MODE_TO_COMMAND/);
    expect([...DOC_MODES].sort()).toEqual([...Object.keys(DOC_MODE_TO_COMMAND)].sort());
    expect(DOC_MODES).toContain('section');
  });

  it('every mode in the shared catalog has a command and a when-to-use line', () => {
    const { CODE_MODE_META, DOC_MODE_META, codeHelpBody, docHelpBody } = require('../src/platform/tool-catalog');
    for (const [name, meta] of [...Object.entries(CODE_MODE_META), ...Object.entries(DOC_MODE_META)]) {
      expect(meta.command, `${name} has no command`).toBeTruthy();
      expect(meta.summary, `${name} has no summary`).toBeTruthy();
    }
    // Help text is derived from the map, so it lists every mode (proof-state used to be missing).
    expect(codeHelpBody()).toContain('proof-state');
    expect(codeHelpBody()).toContain('ranked-context');
    expect(docHelpBody()).toContain('section');
  });
});
