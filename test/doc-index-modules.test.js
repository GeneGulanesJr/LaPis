const markdownParser = require('../src/doc-index/markdown-parser'),
  htmlParser = require('../src/doc-index/html-parser'),
  links = require('../src/doc-index/links'),
  glossary = require('../src/doc-index/glossary'),
  examples = require('../src/doc-index/examples'),
  analytics = require('../src/doc-index/analytics'),
  repos = require('../src/doc-index/repos');

describe('doc-index focused modules', () => {
  it('parses markdown sections through the parser module', () => {
    const sections = markdownParser.parseMarkdownSections('# API Reference\n\nUse #docs here.', '/tmp/api.md');
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({ title: 'API Reference', level: 1, role: 'api' });
    expect(sections[0].tags).toBe('docs');
  });

  it('extracts internal links and ignores images/code links', () => {
    const found = links.extractLinks(
      '[Intro](./intro.md) ![Logo](./logo.png) `see [x](bad.md)`\n```md\n[Nope](hidden.md)\n```\n[Site](https://example.com)',
    );
    expect(found).toEqual([
      { target_path: './intro.md', link_text: 'Intro', is_internal: true },
      { target_path: 'https://example.com', link_text: 'Site', is_internal: false },
    ]);
  });

  it("resolves links from the linking file's folder, keeps bare links, and breaks only missing targets", async () => {
    const fs = require('fs'),
      os = require('os'),
      path = require('path'),
      dbModule = require('../db'),
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-doclinks-')),
      write = (rel, body) => {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), body);
      };
    write('CONTEXT.md', '# Root context\n\nTop.\n');
    write(
      'stages/a/CONTEXT.md',
      '# A context\n\n[cards](cards/one.md) [up](../../CONTEXT.md) [b](../b/CONTEXT.md#b-context) [license](../../LICENSE) [gone](missing.md) [site](https://example.com)\n',
    );
    write('stages/a/cards/one.md', '# One\n\nBack to [stage](../CONTEXT.md).\n');
    write('stages/b/CONTEXT.md', '# B context\n\nB.\n');
    write(
      'stages/b/page.html',
      '<h1>Page</h1><p><a href="https://example.com">site</a> <a href="CONTEXT.md">ctx</a></p>',
    );
    write('LICENSE', 'MIT\n');
    try {
      dbModule.ensureDb();
      await repos.indexDocs(dbModule.getDb(), root, 'doclinks');
      const db = dbModule.getDb(),
        repoId = db.prepare("SELECT id FROM doc_repos WHERE name = 'doclinks'").get().id,
        rows = db
          .prepare(
            `SELECT dl.target_path, dl.is_broken, tf.path AS target_file
             FROM doc_links dl JOIN doc_sections ds ON ds.id = dl.source_section_id
             LEFT JOIN doc_sections ts ON ts.id = dl.target_section_id LEFT JOIN doc_files tf ON tf.id = ts.file_id
             WHERE ds.repo_id = ?`,
          )
          .all(repoId);
      expect(
        Object.fromEntries(
          rows.map((r) => [r.target_path, [r.is_broken, r.target_file && r.target_file.replace(/\\/g, '/')]]),
        ),
      ).toEqual({
        'cards/one.md': [0, 'stages/a/cards/one.md'],
        '../../CONTEXT.md': [0, 'CONTEXT.md'],
        '../b/CONTEXT.md#b-context': [0, 'stages/b/CONTEXT.md'],
        '../../LICENSE': [0, null],
        'missing.md': [1, null],
        '../CONTEXT.md': [0, 'stages/a/CONTEXT.md'],
        'CONTEXT.md': [0, 'stages/b/CONTEXT.md'],
      });
      expect(links.getBrokenLinks(db, repoId).map((l) => l.target_path)).toEqual(['missing.md']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  describe('indexing a git repo', () => {
    const fs = require('fs'),
      os = require('os'),
      path = require('path'),
      { execFileSync } = require('child_process'),
      dbModule = require('../db');
    let root, db;

    const write = (rel, body) => {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), body);
      },
      files = (name) =>
        db
          .prepare(
            'SELECT f.path FROM doc_files f JOIN doc_repos r ON r.id = f.repo_id WHERE r.name = ? ORDER BY f.path',
          )
          .all(name)
          .map((f) => f.path.replace(/\\/g, '/'));

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-docgit-'));
      dbModule.ensureDb();
      db = dbModule.getDb();
      execFileSync('git', ['init', '-q'], { cwd: root });
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('leaves out what git ignores, unless that folder is the one asked for', async () => {
      write('.gitignore', 'exports/\n*.draft.md\n');
      write('data/.gitignore', '*\n');
      for (const file of ['README.md', 'docs/a.md', 'docs/b.draft.md', 'exports/deep/calls.md', 'data/raw.md']) {
        write(file, '# T\n\nx\n');
      }
      await repos.indexDocs(db, root, 'docgit');
      expect(files('docgit')).toEqual(['README.md', 'docs/a.md']);
      await repos.indexDocs(db, path.join(root, 'exports'), 'docgit-exports');
      expect(files('docgit-exports')).toEqual(['deep/calls.md']);
    });

    it('incremental does nothing until a doc file is added, changed or removed', async () => {
      const run = () => repos.indexDocs(db, root, 'docinc', null, 'incremental'),
        later = new Date(Date.now() + 60000);
      expect(await run()).toMatchObject({ files: 0, unchanged: true });
      expect(db.prepare("SELECT 1 FROM doc_repos WHERE name = 'docinc'").get()).toBeUndefined();

      write('a.md', '# A\n\nx\n');
      expect(await run()).toMatchObject({ files: 1, sections: 1 });
      const id = db.prepare("SELECT id FROM doc_repos WHERE name = 'docinc'").get().id;
      expect(await run()).toMatchObject({ files: 1, unchanged: true });
      expect(await repos.reindexDocs(db, id, 'incremental')).toMatchObject({ unchanged: true });
      expect(await repos.reindexDocs(db, id, 'full')).toMatchObject({ sections: 1 });

      write('b.md', '# B\n\nx\n');
      expect(await run()).toMatchObject({ files: 2, sections: 2 });
      write('a.md', '# A\n\nx\n\n## More\n\ny\n');
      fs.utimesSync(path.join(root, 'a.md'), later, later);
      expect(await run()).toMatchObject({ files: 2, sections: 3 });
      fs.rmSync(path.join(root, 'b.md'));
      expect(await run()).toMatchObject({ files: 1, sections: 2 });
      expect(files('docinc')).toEqual(['a.md']);
    });

    it('finds a page by the description, entity or status in its header', async () => {
      write(
        'card.md',
        '---\nstatus: stub\nentity: src/kiosk.ts\ndescription: Turnstile ledger\n---\n\n# Card\n\nBody.\n',
      );
      await repos.indexDocs(db, root, 'docheader');
      const id = db.prepare("SELECT id FROM doc_repos WHERE name = 'docheader'").get().id;
      for (const query of ['turnstile', 'kiosk', 'stub', 'body']) {
        const { results } = analytics.searchDocs(db, id, query);
        expect(results.map((r) => r.title)).toEqual(['Card']);
        expect(results[0].snippet).toBe('description: Turnstile ledger entity: src/kiosk.ts status: stub Body.');
      }
    });

    it('doc-orphans counts links in the same file with --include-same-doc, bare or as "true"', async () => {
      write('a.md', '# A\n\nSee [B](#b).\n\n## B\n\nx\n');
      await repos.indexDocs(db, root, 'docorphans');
      const { dispatch } = require('../src/cli/gateway'),
        orphans = async (args) => (await dispatch('doc-orphans', { repo: 'docorphans', ...args })).orphans;
      expect((await orphans({})).map((o) => o.title)).toEqual(['B']);
      expect((await orphans({ 'include-same-doc': 'true' })).map((o) => o.title)).toEqual(['A']);
      expect((await orphans({ 'include-same-doc': true })).map((o) => o.title)).toEqual(['A']);
      expect((await orphans({ 'include-same-doc': 'false' })).map((o) => o.title)).toEqual(['B']);
    });

    it('follows a tutorial by its Next link and its numbered files', async () => {
      const page = (title, next = '') => `# ${title}\n\nText.\n${next}\n## Details\n\nMore.\n`;
      write('setup/1-install.md', page('Install', '\nNext: [Configure](./2-configure.md#configure)\n'));
      write('setup/2-configure.md', page('Configure'));
      write('setup/3-links.md', page('Links', '\nNext: [`FAQ`](../faq.md)\n'));
      write('setup/10-deploy.md', page('Deploy'));
      write('other/2-elsewhere.md', page('Elsewhere'));
      write('faq.md', page('FAQ'));
      await repos.indexDocs(db, root, 'doctutorial');
      await repos.indexDocs(db, path.join(root, 'other'), 'doctutorial-other');
      const id = (name) => db.prepare('SELECT id FROM doc_repos WHERE name = ?').get(name).id,
        section = (file, title) =>
          db
            .prepare(
              'SELECT s.id FROM doc_sections s JOIN doc_files f ON f.id = s.file_id WHERE f.repo_id = ? AND f.path = ? AND s.title = ?',
            )
            .get(id('doctutorial'), path.join(...file.split('/')), title).id,
        chain = (file, title) =>
          analytics.getTutorialPath(db, id('doctutorial'), section(file, title)).chain.map((c) => c.title);

      expect(chain('setup/1-install.md', 'Install')).toEqual(['Install', 'Configure', 'Links', 'Deploy']);
      expect(chain('setup/3-links.md', 'Links')).toEqual(['Links', 'FAQ', 'Deploy']);
      expect(chain('setup/3-links.md', 'Details')).toEqual(['Details', 'Details']);
      expect(chain('faq.md', 'FAQ')).toEqual(['FAQ']);
      expect(
        analytics.getTutorialPath(db, id('doctutorial-other'), section('setup/1-install.md', 'Install')).error,
      ).toContain('not found');
    });

    it('finds words with letters outside a to z', async () => {
      write('de.md', '# Änderung der Größe\n\nDie Straße prüfen.\n');
      write('ru.md', '# Поиск\n\nИсправить буквы.\n');
      write('trap.md', '# Sum\n\nder gr e\n');
      await repos.indexDocs(db, root, 'docletters');
      const id = db.prepare("SELECT id FROM doc_repos WHERE name = 'docletters'").get().id,
        titles = (query) => analytics.searchDocs(db, id, query).results.map((r) => r.title);
      expect(titles('Größe der Änderung')).toEqual(['Änderung der Größe']);
      expect(titles('STRAßE')).toEqual(['Änderung der Größe']);
      expect(titles('поиск: буквы')).toEqual(['Поиск']);
    });
  });

  it('extracts glossary terms from definition-style bold text', () => {
    expect(glossary.extractGlossaryTerms('**Index** — A searchable documentation corpus.')).toEqual([
      { term: 'index', definition: 'A searchable documentation corpus.' },
    ]);
  });

  it('extracts fenced code examples with byte offsets that include language identifiers', () => {
    const blocks = examples.extractCodeBlocks('Before\n```js\nconsole.log("ok");\n```', 10);
    expect(blocks).toEqual([{ lang: 'js', content: 'console.log("ok");', byte_start: 17, byte_end: 45 }]);
  });

  it('extracts fenced code examples with byte offsets when the fence has no language', () => {
    const blocks = examples.extractCodeBlocks('Before\n```\nok\n```', 10);
    expect(blocks).toEqual([{ lang: '', content: 'ok', byte_start: 17, byte_end: 27 }]);
  });

  it('computes search answerability without a per-result content lookup', () => {
    const preparedSql = [],
      db = {
        prepare(sql) {
          preparedSql.push(sql);
          if (sql.includes('SELECT content FROM doc_sections')) {
            throw new Error('N+1 content lookup should not be used');
          }
          return {
            all() {
              return [
                {
                  id: 1,
                  title: 'Quickstart',
                  level: 2,
                  role: 'tutorial',
                  tags: '',
                  content: 'Install and run.```js\nstart();\n```',
                  content_hash: 'abc',
                  file_path: 'README.md',
                  content_length: 32,
                },
              ];
            },
          };
        },
      },
      result = analytics.searchDocs(db, 1, 'start');

    expect(preparedSql).toHaveLength(1);
    expect(preparedSql[0]).toContain('ds.content');
    expect(result.results[0].answerability).toBeGreaterThan(0);
    expect(result.results[0].content).toBeUndefined();
  });

  it('warns and returns structured diagnostics when a doc file cannot be read during a batch', async () => {
    const originalWarn = console.warn,
      warnings = [];
    console.warn = (message) => warnings.push(message);
    try {
      const result = await repos.readDocBatch(['/tmp/lapis-missing-doc-file.md']);
      expect(result).toHaveLength(1);
      expect(result[0].filePath).toBe('/tmp/lapis-missing-doc-file.md');
      expect(result[0].error).toContain('ENOENT');
      expect(warnings[0]).toContain('Skipping unreadable doc file /tmp/lapis-missing-doc-file.md');
    } finally {
      console.warn = originalWarn;
    }
  });

  it('computes doc coverage from a narrow symbol lookup result', () => {
    const report = analytics.getDocCoverageReport(
      [
        { id: 1, name: 'indexDocs', kind: 'function', file_path: 'doc-index.js' },
        { id: 2, name: 'missing_symbol', kind: 'function', file_path: 'x.js' },
      ],
      [{ id: 10, title: 'indexDocs', content: 'Call indexDocs(path).', role: 'api' }],
    );
    expect(report.coverage_pct).toBe(50);
    expect(report.documented_list).toHaveLength(1);
    expect(report.undocumented_list).toHaveLength(1);
  });
});

describe('html-parser module', () => {
  it('extracts sections from HTML headings', () => {
    const html = `<html><body><h1>Title</h1><p>Intro</p><h2>Section A</h2><p>Content A</p><h3>Sub</h3><p>Detail</p></body></html>`,
      sections = htmlParser.extractHtmlSections(html, 'test.html');
    expect(sections.length).toBeGreaterThanOrEqual(3);
    expect(sections.some((s) => s.title === 'Title' && s.level === 1)).toBe(true);
    expect(sections.some((s) => s.title === 'Section A' && s.level === 2)).toBe(true);
    expect(sections.some((s) => s.title === 'Sub' && s.level === 3)).toBe(true);
  });

  it('creates a single section for HTML without headings', () => {
    const html = `<html><body><p>Just a paragraph.</p></body></html>`,
      sections = htmlParser.extractHtmlSections(html, 'test.html');
    expect(sections).toHaveLength(1);
    expect(sections[0].level).toBe(0);
    expect(sections[0].content).toContain('Just a paragraph');
  });

  it('uses <title> as the file title', () => {
    const html = `<html><head><title>My Page</title></head><body><p>Content</p></body></html>`,
      sections = htmlParser.extractHtmlSections(html, 'test.html');
    expect(sections[0].title).toBe('My Page');
  });

  it('strips HTML tags from section content', () => {
    const html = `<h1>Heading</h1><p>Hello <strong>world</strong> and <em>more</em></p>`,
      sections = htmlParser.extractHtmlSections(html, 'test.html'),
      content = sections.find((s) => s.level > 0);
    expect(content.content).toContain('Hello world and more');
    expect(content.content).not.toContain('<strong>');
    expect(content.content).not.toContain('<em>');
  });

  it('computes byte offsets for sections', () => {
    const html = `<h1>Title</h1><p>Intro</p><h2>Next</h2><p>More</p>`,
      sections = htmlParser.extractHtmlSections(html, 'test.html');
    for (const sec of sections) {
      expect(sec.byte_start).toBeGreaterThanOrEqual(0);
      expect(sec.byte_end).toBeGreaterThanOrEqual(sec.byte_start);
      expect(sec.content_hash).toBeTruthy();
    }
  });

  it('classifies HTML-specific roles', () => {
    const navHtml = `<h1>Navigation Menu</h1><nav><a href="/">Home</a></nav>`,
      sections = htmlParser.extractHtmlSections(navHtml, 'test.html');
    expect(sections.some((s) => s.role === 'navigation')).toBe(true);
  });

  it('extracts links from HTML content', () => {
    const html = `<a href="/about">About Us</a><a href="/contact">Contact</a><a href="/about">About Us</a>`,
      htmlLinks = htmlParser.extractHtmlLinks(html);
    expect(htmlLinks).toHaveLength(2);
    expect(htmlLinks[0]).toEqual({ href: '/about', text: 'About Us' });
    expect(htmlLinks[1]).toEqual({ href: '/contact', text: 'Contact' });
  });

  it('extracts title from <title> tag', () => {
    expect(htmlParser.extractTitle('<head><title>Test Page</title></head>')).toBe('Test Page');
    expect(htmlParser.extractTitle('<h1>Fallback</h1>')).toBe('Fallback');
    expect(htmlParser.extractTitle('<p>Nothing</p>')).toBeNull();
  });

  it('strips HTML entities from text', () => {
    expect(htmlParser.stripHtmlTags('<p>Hello &amp; world &lt;test&gt;</p>')).toBe('Hello & world <test>');
  });

  it('never lets encoded, nested, or unterminated script/style markup survive stripping', () => {
    const crafted = [
      '<<scr<script>ipt>alert(1)</script>',
      '&lt;script&gt;alert(1)&lt;/script&gt;',
      '&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;',
      '&lt;script src="evil.js"&gt;',
      'a &lt;script payload',
      '<style>x</style>&lt;style&gt;y',
    ];
    for (const html of crafted) {
      const text = htmlParser.stripHtmlTags(html);
      expect(text.toLowerCase()).not.toContain('<script');
      expect(text.toLowerCase()).not.toContain('<style');
    }
    // Decoded non-script angle-bracket text still survives as literal text.
    expect(htmlParser.stripHtmlTags('&lt;test&gt;')).toBe('<test>');
  });
});
