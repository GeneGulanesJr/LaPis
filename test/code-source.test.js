// `memory-code source`: the code of several symbols in one call, checked against the file as it is now.
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  { getCodeSources, indexRepository } = require('../src/code-index'),
  { relativePaths } = require('../src/platform/relative-paths'),
  dbModule = require('../db');

describe('getCodeSources', () => {
  let root;

  const file = (rel) => path.join(root, rel),
    write = (rel, text) => {
      fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
      fs.writeFileSync(file(rel), text);
    },
    big = `export function big() {\n${Array.from({ length: 300 }, (_, i) => `  use('line ${i}');`).join('\n')}\n}\n`;

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-source-')));
    write('src/gate.js', 'export function openGate(id) {\n  return { id };\n}\n\nexport function closeGate() {}\n');
    write('src/kiosk.js', 'export class Kiosk {\n  openGate() {\n    return 1;\n  }\n}\n');
    write('src/deep/other.js', 'export function openGate() {\n  return 2;\n}\n');
    write('src/big.js', big);
    dbModule.ensureDb();
    await indexRepository({}, root, 'sources');
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('returns several symbols at once, and says which are not indexed', () => {
    const { sources, not_found } = getCodeSources('sources', ['closeGate', 'openGate', 'nope']);
    expect(sources.map((s) => [s.symbol, s.file, s.start_line, s.end_line])).toEqual([
      ['closeGate', file('src/gate.js'), 5, 5],
      ['openGate', file('src/gate.js'), 1, 3],
    ]);
    expect(sources[1].source).toContain('return { id };');
    expect(not_found).toEqual(['nope']);
    expect(getCodeSources('missing', ['a']).error).toContain('not found');
  });

  it('names same-named symbols elsewhere, and takes a file or Class.method to pick one', () => {
    const [first] = getCodeSources('sources', ['openGate']).sources;
    expect(first).toMatchObject({ same_name: [`${file('src/deep/other.js')}:1`], same_name_total: 1 });
    const [picked] = getCodeSources('sources', ['openGate'], { filePath: 'src/deep/other.js' }).sources;
    expect(picked.source).toContain('return 2;');
    expect(picked.same_name).toBeUndefined();
    expect(getCodeSources('sources', ['Kiosk.openGate']).sources[0].source).toContain('return 1;');
  });

  it('keeps to the token budget: cuts only the first at a whole line, and lists what did not fit', () => {
    const alone = getCodeSources('sources', ['big', 'closeGate'], { tokenBudget: 200 }),
      [cut] = alone.sources;
    expect(cut.source.length).toBeLessThanOrEqual(700);
    expect(cut.source.endsWith("');")).toBe(true);
    expect(cut.source.split('\n').length + cut.omitted_lines).toBe(302);
    const second = getCodeSources('sources', ['closeGate', 'big'], { tokenBudget: 200 });
    expect(second.sources.map((s) => s.symbol)).toEqual(['closeGate']);
    expect(second.omitted).toMatchObject([{ symbol: 'big', file: file('src/big.js'), start_line: 1 }]);
    expect(second.omitted[0].tokens).toBeGreaterThan(200);
  });

  it('corrects the lines of code that moved, and marks code that changed since it was indexed', () => {
    write(
      'src/gate.js',
      '// new first line\n\nexport function openGate(id) {\n  return { id };\n}\n\nfunction closeGate(x) {}\n',
    );
    const [moved, changed] = getCodeSources('sources', ['openGate', 'closeGate'], { filePath: 'src/gate.js' }).sources;
    expect(moved).toMatchObject({ start_line: 3, end_line: 5 });
    expect(moved.stale).toBeUndefined();
    expect(changed.stale).toBe(true);
    fs.rmSync(file('src/gate.js'));
    expect(getCodeSources('sources', ['openGate'], { filePath: 'src/gate.js' }).sources[0].stale).toBe(true);
  });
});

describe('relativePaths', () => {
  it('shortens paths below the root and leaves everything else alone', () => {
    const result = {
      file: '/r/app/src/a.js',
      rows: [{ path: '/r/app/b.js', line: 3 }, '/r/app/c.js:12'],
      source: "read('/r/app/src/a.js')",
      other: ['/r/application/a.js', '/r/app', null, true],
    };
    expect(relativePaths(result, '/r/app')).toEqual({
      file: 'src/a.js',
      rows: [{ path: 'b.js', line: 3 }, 'c.js:12'],
      source: "read('/r/app/src/a.js')",
      other: ['/r/application/a.js', '/r/app', null, true],
    });
    expect(result.file).toBe('/r/app/src/a.js');
  });
});
