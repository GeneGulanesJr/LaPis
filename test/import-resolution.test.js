const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  Database = require('better-sqlite3'),
  {
    extractImportsFromSource,
    resolveImport,
    resolveImportTarget,
    loadModuleContext,
    loadRepoModuleContext,
    buildImportGraph,
  } = require('../src/code-analysis/import-graph-impl'),
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-import-res-')),
  // A package.json above the repo root must never be read.
  ROOT = path.join(TMP, 'repo'),
  FILES = {
    'package.json': JSON.stringify({ name: 'monorepo', private: true }),
    'packages/shared/package.json': JSON.stringify({
      name: '@kairos/shared',
      exports: { '.': './src/index.ts', './geo': { types: './src/geo/index.ts' }, './*': './src/*.ts' },
    }),
    'packages/shared/src/index.ts': "export * from './time.js'\n",
    'packages/shared/src/time.ts': 'export const now = () => 1\n',
    'packages/shared/src/geo/index.ts': 'export const geo = 1\n',
    // The main field points at an unindexed build output; falls back to src/index.
    'packages/legacy/package.json': JSON.stringify({ name: '@x/legacy', main: 'dist/index.js' }),
    'packages/legacy/src/index.ts': 'export const legacy = 1\n',
    'services/api/tsconfig.json': '{ "compilerOptions": { "strict": true } }',
    'services/api/src/reports.ts': 'export const r = 1\n',
    // JSONC: comments, trailing commas, and a // inside a string; the package "extends" is skipped.
    'apps/mobile/tsconfig.json': [
      '{',
      '  "$schema": "https://json.schemastore.org/tsconfig",',
      '  "extends": "expo/tsconfig.base", /* package base */',
      '  "compilerOptions": {',
      '    // aliases',
      '    "paths": { "@/*": ["./src/*"], },',
      '  },',
      '}',
    ].join('\n'),
    'apps/mobile/src/lib/i18n.ts': 'export const t = 1\n',
    'apps/mobile/src/app.ts': "import { t } from '@/lib/i18n'\n",
    // Paths inherited through a relative "extends", resolved against the parent's baseUrl.
    'tsconfig.paths.json': JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '~shared/*': ['packages/shared/src/*'] } },
    }),
    'apps/web/tsconfig.json': JSON.stringify({ extends: '../../tsconfig.paths' }),
    'apps/web/src/main.ts': "import { now } from '~shared/time'\n",
    'services/api/src/a.ts': [
      "import type { R } from './reports.js'",
      "import { now } from '@kairos/shared'",
      "import { geo } from '@kairos/shared/geo'",
      "import { legacy } from '@x/legacy'",
      "import React from 'react'",
      "import { gone } from './missing.js'",
    ].join('\n'),
  },
  abs = (rel) => path.join(ROOT, rel);

beforeAll(() => {
  fs.writeFileSync(path.join(TMP, 'package.json'), JSON.stringify({ name: 'outside-the-repo' }));
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
    fs.writeFileSync(abs(rel), content);
  }
});

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('extractImportsFromSource: TypeScript forms', () => {
  it('records type-only imports and every re-export form', () => {
    const mods = extractImportsFromSource(
      [
        "import type { C } from './c.js'",
        "export * from './time.js'",
        "export * as t from './t.js'",
        "export type { B } from './b.js'",
        "export { a } from '@kairos/shared'",
        "import type from './default-named-type.js'",
      ].join('\n'),
    ).map((i) => [i.target_module, i.import_type]);
    expect(mods).toEqual(
      expect.arrayContaining([
        ['./c.js', 'static'],
        ['./default-named-type.js', 'static'],
        ['./time.js', 're-export'],
        ['./t.js', 're-export'],
        ['./b.js', 're-export'],
        ['@kairos/shared', 're-export'],
      ]),
    );
    expect(mods).toHaveLength(6);
  });
});

describe('resolveImport', () => {
  const codeFiles = Object.keys(FILES).filter((rel) => rel.endsWith('.ts')),
    ids = new Map(codeFiles.map((rel, i) => [abs(rel), i + 1])),
    lookup = (p) => ids.get(p),
    from = abs('services/api/src/a.ts'),
    ctx = () => loadModuleContext(ROOT, [...ids.keys()]),
    resolve = (mod, src = from) => resolveImport(lookup, src, mod, ctx());

  it('finds workspace packages inside the repo only', () => {
    expect([...ctx().packages.keys()].sort()).toEqual(['@kairos/shared', '@x/legacy', 'monorepo']);
  });

  it('maps a TS ESM ./x.js import to x.ts', () => {
    expect(resolve('./reports.js')).toBe(ids.get(abs('services/api/src/reports.ts')));
  });

  it('resolves a workspace package to its exports entry', () => {
    expect(resolve('@kairos/shared')).toBe(ids.get(abs('packages/shared/src/index.ts')));
  });

  it('resolves a package subpath through its exports map', () => {
    expect(resolve('@kairos/shared/geo')).toBe(ids.get(abs('packages/shared/src/geo/index.ts')));
  });

  it('resolves a package subpath through a wildcard exports pattern, exact keys first', () => {
    expect(resolve('@kairos/shared/time')).toBe(ids.get(abs('packages/shared/src/time.ts')));
  });

  it('resolves a path alias from the nearest tsconfig (JSONC)', () => {
    expect(resolve('@/lib/i18n', abs('apps/mobile/src/app.ts'))).toBe(ids.get(abs('apps/mobile/src/lib/i18n.ts')));
  });

  it('resolves a path alias inherited through a relative extends', () => {
    expect(resolve('~shared/time', abs('apps/web/src/main.ts'))).toBe(ids.get(abs('packages/shared/src/time.ts')));
  });

  it("does not apply one project's aliases to another project's files", () => {
    expect(resolve('@/lib/i18n')).toBeNull();
  });

  it('falls back to src/index when main points at an unindexed build', () => {
    expect(resolve('@x/legacy')).toBe(ids.get(abs('packages/legacy/src/index.ts')));
  });

  it('leaves external packages and missing files unresolved', () => {
    expect(resolve('react')).toBeNull();
    expect(resolve('./missing.js')).toBeNull();
    expect(resolveImport(lookup, from, '@kairos/shared', null)).toBeNull();
  });
});

describe('buildImportGraph with workspace packages (real DB)', () => {
  let db, repoId;

  beforeAll(() => {
    db = new Database(':memory:');
    db.exec(fs.readFileSync(path.resolve(__dirname, '..', 'schema.sql'), 'utf8'));
    repoId = db.prepare('INSERT INTO code_repos (name, path) VALUES (?, ?)').run('import-res', ROOT).lastInsertRowid;
    const insert = db.prepare(
      'INSERT INTO code_files (repo_id, path, language, content, content_hash) VALUES (?, ?, ?, ?, ?)',
    );
    for (const [rel, content] of Object.entries(FILES)) {
      if (rel.endsWith('.ts')) {
        insert.run(repoId, abs(rel), 'typescript', content, rel);
      }
    }
  });

  afterAll(() => db.close());

  it('links package imports, .js imports and barrel re-exports to files', () => {
    expect(buildImportGraph(db, repoId).success).toBe(true);
    const edges = db
        .prepare(
          `SELECT sf.path AS src, ci.target_module AS mod, tf.path AS target FROM code_imports ci
         JOIN code_files sf ON sf.id = ci.source_file_id LEFT JOIN code_files tf ON tf.id = ci.target_file_id
         WHERE ci.repo_id = ?`,
        )
        .all(repoId),
      targetOf = (src, mod) => edges.find((e) => e.src === abs(src) && e.mod === mod)?.target ?? null;

    expect(targetOf('services/api/src/a.ts', './reports.js')).toBe(abs('services/api/src/reports.ts'));
    expect(targetOf('services/api/src/a.ts', '@kairos/shared')).toBe(abs('packages/shared/src/index.ts'));
    expect(targetOf('packages/shared/src/index.ts', './time.js')).toBe(abs('packages/shared/src/time.ts'));
    expect(targetOf('services/api/src/a.ts', 'react')).toBeNull();
  });

  it('resolves the same way on the incremental path', () => {
    expect(
      resolveImportTarget(
        db,
        repoId,
        abs('services/api/src/a.ts'),
        '@kairos/shared/geo',
        loadRepoModuleContext(db, repoId),
      ),
    ).toBe(db.prepare('SELECT id FROM code_files WHERE path = ?').get(abs('packages/shared/src/geo/index.ts')).id);
  });
});
