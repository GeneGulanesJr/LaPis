// Removing a doc repo (remove-doc-repo) leaves no rows behind in any doc table.
const { execFileSync } = require('child_process'),
  fs = require('fs'),
  os = require('os'),
  path = require('path'),
  Database = require('better-sqlite3'),
  { getDbPath } = require('../db'),
  STORE = path.resolve(__dirname, '..', 'memory-store.js'),
  DOC_TABLES = [
    'doc_repos',
    'doc_files',
    'doc_sections',
    'doc_sections_fts',
    'doc_links',
    'doc_terms',
    'doc_code_blocks',
  ];

function cli(...args) {
  try {
    return JSON.parse(execFileSync(process.execPath, [STORE, ...args], { encoding: 'utf8', stdio: 'pipe' }));
  } catch (e) {
    return JSON.parse(e.stdout || e.stderr); // Errors exit 1 with the JSON on stderr
  }
}

function rowCounts() {
  const db = new Database(getDbPath(), { readonly: true });
  try {
    return Object.fromEntries(DOC_TABLES.map((t) => [t, db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n]));
  } finally {
    db.close();
  }
}

// Two linked markdown files with a code block, so files, sections, links, code blocks and FTS all get rows.
function writeDocs() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-docs-'));
  fs.writeFileSync(path.join(dir, 'other.md'), '# Other\n\nBack to [guide](guide.md).\n');
  fs.writeFileSync(
    path.join(dir, 'guide.md'),
    '# Guide\n\n**Widget**: a small part.\n\nSee [other](other.md).\n\n## Usage\n\n```js\nwidget();\n```\n',
  );
  return dir;
}

describe('remove-doc-repo', () => {
  it('removes the repo with its files, sections, links, terms, code blocks and FTS rows', () => {
    const indexed = cli('index-docs', '--path', writeDocs(), '--name', 'rm-docs'),
      before = rowCounts();
    expect(indexed.error).toBeFalsy();
    expect(before.doc_sections).toBeGreaterThan(0);
    expect(before.doc_code_blocks).toBeGreaterThan(0);
    expect(before.doc_links).toBeGreaterThan(0);

    expect(JSON.stringify(cli('remove-doc-repo', '--repo', 'rm-docs'))).toContain('"removed":true');
    expect(rowCounts()).toEqual(Object.fromEntries(DOC_TABLES.map((t) => [t, 0])));
  });

  it('reports a repo that does not exist', () => {
    expect(JSON.stringify(cli('remove-doc-repo', '--repo', 'no-such-docs'))).toMatch(/not found/);
  });
});
