const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  { execFileSync } = require('node:child_process'),
  { findMap, mapEntry, getGuide, cardLines } = require('../src/icm-map');

let root;

const write = (file, text) => {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  },
  git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: root, encoding: 'utf8' },
    ).trim(),
  commitAll = () => {
    git('add', '-A');
    git('commit', '-qm', 'x');
    return git('rev-parse', '--short=8', 'HEAD');
  },
  writeCard = (name, header, body = `# ${name}\n\nWhat ${name} is. A second sentence.\n`) => {
    const fields = Object.entries({ type: 'object', status: 'verified', ...header });
    write(`map/objects/${name}.md`, `---\n${fields.map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n\n${body}`);
  },
  cards = (file) => getGuide(root, file)?.cards || [],
  names = (file) => cards(file).map((c) => path.basename(c.path, '.md'));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-icm-')));
  write('map/effects/CONTEXT.md', '# Effects\n');
  write('map/objects/CONTEXT.md', '# Objects\n');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('icm-map: which cards belong to a file', () => {
  it('an exact file beats a folder, and the closest folder beats a wider one', () => {
    writeCard('engine', { entity: 'src/' });
    writeCard('auth', { entity: './src/auth' });
    writeCard('login', { entity: '`src/auth/login.js`' });
    expect(names('src/auth/login.js')).toEqual(['login']);
    expect(names('src/auth/token.js')).toEqual(['auth']);
    expect(names('src/index.js')).toEqual(['engine']);
    expect(names('src-other/index.js')).toEqual([]);
    expect(names(path.join(root, 'src', 'auth', 'login.js'))).toEqual(['login']);
  });

  it('shows every card that names the same file', () => {
    writeCard('tables/user', { entity: 'src/schema.ts' });
    writeCard('tables/order', { entity: 'src/schema.ts' });
    expect(names('src/schema.ts')).toEqual(['order', 'user']);
  });

  it('never takes a template, a generated index or a folder guide for a card', () => {
    const text = '---\nentity: src/a.js\n---\n\n# Not a card\n';
    write('map/_templates/object.md', text);
    write('map/objects/core/_index.md', text);
    write('map/objects/core/CONTEXT.md', text);
    expect(getGuide(root, 'src/a.js')).toBeNull();
  });

  it('a broken header or a card for a deleted file gets in the way of nothing', () => {
    write('map/objects/broken.md', '---\nentity: src/a.js\n# The header never closes\n');
    write('map/objects/empty.md', '');
    writeCard('gone', { entity: 'src/deleted.js' });
    writeCard('good', { entity: 'src/a.js' });
    expect(names('src/a.js')).toEqual(['good']);
  });
});

describe('icm-map: what a card says', () => {
  it('gives the first sentence, Hits and Does not hit as plain text', () => {
    writeCard(
      'camera',
      { entity: 'src/camera.ts', verified: '2026-12-19' },
      [
        '# Camera (`camera`)',
        '',
        'The public feeds, e.g. the ones on [the map](../ui/map.md). More about them.',
        '',
        '## Why this shape',
        '',
        'Not this one. **Hits:** nor this.',
        '',
        '## If you change this',
        '',
        '- **Hits:** the snapshot proxy, [live map](../ui/map.md)',
        '  and `src/api.ts:10`.',
        '- **Does not hit:** routing.',
        '',
        '## See',
        '- Source: `src/camera.ts`',
      ].join('\n'),
    );
    const [card] = cards('src/camera.ts');
    expect(card).toMatchObject({
      path: 'map/objects/camera.md',
      title: 'Camera (`camera`)',
      summary: 'The public feeds, e.g. the ones on the map.',
      hits: 'the snapshot proxy, live map and `src/api.ts:10`.',
      does_not_hit: 'routing.',
      verified: '2026-12-19',
      notes: [],
    });
    expect(cardLines(card)).toEqual([
      '- `map/objects/camera.md` (verified 2026-12-19): The public feeds, e.g. the ones on the map.',
      '  Hits: the snapshot proxy, live map and `src/api.ts:10`.',
      '  Does not hit: routing.',
    ]);
    expect(cardLines(card, 20)[1]).toBe('  Hits: the snapshot proxy,…');
  });

  it('falls back to the description, and takes a section without labels as Hits', () => {
    writeCard('empty', { entity: 'src/empty.js', description: 'What it is' }, '# Empty\n\n## Shape\n\n- x\n');
    writeCard('outside', { entity: 'src/crm.js' }, '# CRM\n\nA CRM.\n\n## If you change this\n- Not in the repo.\n');
    expect(cards('src/empty.js')[0]).toMatchObject({ summary: 'What it is', hits: null, does_not_hit: null });
    expect(cards('src/crm.js')[0]).toMatchObject({ hits: 'Not in the repo.', does_not_hit: null });
  });

  it.each([
    [{ status: 'stub' }, 'stub:'],
    [{ status: 'stale' }, 'stale:'],
    [{ universe: 'leftover' }, 'leftover:'],
    [{ universe: 'ghost' }, 'ghost:'],
  ])('labels a card with %o', (header, label) => {
    writeCard('x', { entity: 'src/x.js', ...header });
    expect(cardLines(cards('src/x.js')[0])[0]).toContain(`(${label}`);
  });
});

describe('icm-map: is the card still current', () => {
  const outdated = (file) => cards(file).map((c) => c.notes.some((n) => n.includes('may be out of date')));

  beforeEach(() => git('init', '-q'));

  it('marks a card whose source was committed again after it was verified', () => {
    write('src/a.js', '1');
    write('src/deep/b.js', '1');
    const sha = commitAll();
    writeCard('field', { entity: 'src/a.js', verified: '2026-12-19', commit: sha });
    writeCard('inline', { entity: 'src/a.js', verified: `2026-12-19 main@${sha} + working tree` });
    writeCard('folder', { entity: 'src/deep', verified: `2026-12-19 @ ${sha}` });
    commitAll();
    expect(outdated('src/a.js')).toEqual([false, false]);

    write('src/deep/b.js', '2');
    commitAll();
    // Something else in src/ changed: that says nothing about src/a.js.
    expect(outdated('src/a.js')).toEqual([false, false]);
    expect(outdated('src/deep/b.js')).toEqual([true]);

    write('src/a.js', '2');
    commitAll();
    expect(outdated('src/a.js')).toEqual([true, true]);
  });

  it('shows only the date when git does not know the commit, or the card names none', () => {
    write('src/a.js', '1');
    commitAll();
    writeCard('unknown', { entity: 'src/a.js', verified: '2026-12-19 @ deadbeef' });
    writeCard('no-commit', { entity: 'src/a.js', verified: '2026-12-19' });
    expect(cards('src/a.js').map((c) => [c.verified, c.notes])).toEqual([
      ['2026-12-19', []],
      ['2026-12-19', []],
    ]);
  });

  it('takes brackets in a path literally', () => {
    write('app/[id]/page.tsx', '1');
    write('app/i/page.tsx', '1');
    const sha = commitAll();
    write('app/i/page.tsx', '2');
    commitAll();
    writeCard('page', { entity: 'app/[id]/page.tsx', commit: sha });
    expect(outdated('app/[id]/page.tsx')).toEqual([false]);
  });

  it("never touches the repo's git index", () => {
    write('src/a.js', '1');
    const sha = commitAll(),
      index = path.join(root, '.git', 'index'),
      before = fs.readFileSync(index);
    writeCard('a', { entity: 'src/a.js', commit: sha });
    // Same content, new mtime: a plain `git diff` would refresh the index here.
    fs.utimesSync(path.join(root, 'src/a.js'), new Date(), new Date(Date.now() + 5000));
    expect(outdated('src/a.js')).toEqual([false]);
    expect(fs.readFileSync(index).equals(before)).toBe(true);
  });
});

describe('icm-map: finding the map and its entry file', () => {
  it.each(['docs/map', 'developer-docs/map', 'system-map'])('finds a map in %s', (dir) => {
    fs.mkdirSync(path.dirname(path.join(root, dir)), { recursive: true });
    fs.renameSync(path.join(root, 'map'), path.join(root, dir));
    expect(findMap(root)).toBe(dir);
  });

  it('ignores a half-built map, a repo without one, and a folder that does not exist', () => {
    fs.rmSync(path.join(root, 'map', 'effects', 'CONTEXT.md'));
    expect(findMap(root)).toBeNull();
    expect(mapEntry(root)).toBeNull();
    expect(getGuide(root, 'src/a.js')).toBeNull();
    expect(findMap(path.join(root, 'nope'))).toBeNull();
  });

  it('names the entry file, following one that only includes another', () => {
    const effects = 'map/effects/CONTEXT.md';
    expect(mapEntry(root)).toEqual({ entry: null, effects });
    write('map/README.md', '# Map\n');
    write('map/CLAUDE.md', '@README.md\n');
    expect(mapEntry(root)).toEqual({ entry: 'map/README.md', effects });
    write('map/AGENTS.md', '# Map\n');
    expect(mapEntry(root)).toEqual({ entry: 'map/AGENTS.md', effects });
  });

  it('names the nearest CONTEXT.md above a file, with or without a map', () => {
    fs.rmSync(path.join(root, 'map'), { recursive: true });
    write('CONTEXT.md', '');
    write('src/api/CONTEXT.md', '');
    expect(getGuide(root, 'src/api/deep/a.js')).toEqual({ cards: [], folder_guide: 'src/api/CONTEXT.md' });
    expect(getGuide(root, 'src/b.js').folder_guide).toBe('CONTEXT.md');
    expect(getGuide(root, 'src/api/CONTEXT.md').folder_guide).toBe('CONTEXT.md');
    expect(getGuide(root, path.join(os.tmpdir(), 'elsewhere.js'))).toBeNull();
  });
});
