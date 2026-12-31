// Src/code-analysis/import-graph-impl.js
// Import extraction, import graph building, and related queries:
// Blast radius, dependency cycles, hotspots, winnow.

const fs = require('fs'),
  { path, _requireNativeDb, RESULT_LIMITS, HOTSPOT_THRESHOLDS } = require('./shared-deps'),
  // TS ESM imports name the emitted file (`./x.js`); the indexed source is x.ts.
  TS_FOR_JS = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

// We need buildPageRank from coupling-impl for winnow
// Circular dep resolved via lazy require below
let _couplingImpl = null;
function _getCoupling() {
  if (!_couplingImpl) {
    _couplingImpl = require('./coupling-impl');
  }
  return _couplingImpl;
}

// Escape SQL LIKE wildcard characters (%, _) in user input.
function _likeEscape(str) {
  return str.replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_');
}

// Stored paths are platform-native; match separator-insensitively, either the whole
// Path or a suffix starting at a separator (lib/a.js finds /repo/lib/a.js; x.js never finds index.js).
function findFile(db, repoId, fileQuery) {
  const normalized = String(fileQuery).replace(/\\/g, '/').replace(/^\.\//, '');
  return db
    .prepare(
      `SELECT id, path FROM code_files WHERE repo_id = ? AND (REPLACE(path, '\\', '/') = ? OR REPLACE(path, '\\', '/') LIKE ? ESCAPE '!')
       ORDER BY length(path) LIMIT 1`,
    )
    .get(repoId, normalized, `%/${_likeEscape(normalized)}`);
}

// Same-named symbol rows narrowed to those in `file` (whole path or a suffix from a separator).
function narrowToFile(rows, file) {
  if (!file) {
    return rows;
  }
  const want = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  return rows.filter((r) => {
    const p = String(r.file_path).replace(/\\/g, '/');
    return p === want || p.endsWith(`/${want}`);
  });
}

// ══════════════════════════════════════════════════════════
// IMPORT GRAPH
// ══════════════════════════════════════════════════════════

function extractImportsFromSource(content) {
  const imports = [],
    seen = new Set(),
    esRe = /import\s+(?:type\s+)?(?:(?:\{[^}]*\}|\*\s+as\s+\w+|\w+(?:\s*,\s*\{[^}]*\})?)\s+from\s+)?['"]([^'"]+)['"]/g,
    reExportRe = /export\s+(?:type\s+)?(?:(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?)\s+from\s+)['"]([^'"]+)['"]/g,
    requireRe = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    dynamicRe = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

  let match;
  while ((match = esRe.exec(content)) !== null) {
    const line = content.substring(0, match.index).split('\n').length,
      isReExport = /^export\s/.test(match[0]);
    add(match[1], isReExport ? 're-export' : 'static', line);
  }
  while ((match = reExportRe.exec(content)) !== null) {
    const line = content.substring(0, match.index).split('\n').length;
    add(match[1], 're-export', line);
  }
  while ((match = requireRe.exec(content)) !== null) {
    const line = content.substring(0, match.index).split('\n').length;
    add(match[1], 'static', line);
  }
  while ((match = dynamicRe.exec(content)) !== null) {
    const line = content.substring(0, match.index).split('\n').length;
    add(match[1], 'dynamic', line);
  }

  return imports;
  function add(mod, type, line) {
    const key = `${mod}:${line}`;
    if (!seen.has(key)) {
      seen.add(key);
      imports.push({ target_module: mod, import_type: type, line_number: line });
    }
  }
}

function extractImportBindings(content) {
  const bindings = [],
    lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;

    m = line.match(/^import\s+(\w+)\s+from\s+['"]([^'"]+)['"]/);
    if (m) {
      bindings.push({ localName: m[1], originalName: 'default', modulePath: m[2], line: i + 1 });
      // eslint-disable-next-line no-continue
      continue;
    }

    m = line.match(/^import\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"]/);
    if (m) {
      bindings.push({ localName: m[1], originalName: '*', modulePath: m[2], line: i + 1 });
      // eslint-disable-next-line no-continue
      continue;
    }

    {
      const namedMatch = line.match(/^import\s+(?:([\w]+)\s*,\s*)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/);
      if (namedMatch) {
        if (namedMatch[1]) {
          bindings.push({ localName: namedMatch[1], originalName: 'default', modulePath: namedMatch[3], line: i + 1 });
        }
        const names = namedMatch[2]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        for (const nameStr of names) {
          const asMatch = nameStr.match(/^(\w+)\s+as\s+(\w+)$/);
          if (asMatch) {
            bindings.push({ localName: asMatch[2], originalName: asMatch[1], modulePath: namedMatch[3], line: i + 1 });
          } else {
            bindings.push({ localName: nameStr, originalName: nameStr, modulePath: namedMatch[3], line: i + 1 });
          }
        }
        // eslint-disable-next-line no-continue
        continue;
      }

      {
        const reExportNamed = line.match(/^export\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/);
        if (reExportNamed) {
          const names = reExportNamed[1]
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          for (const nameStr of names) {
            const asMatch = nameStr.match(/^(\w+)\s+as\s+(\w+)$/);
            if (asMatch) {
              bindings.push({
                localName: asMatch[2],
                originalName: asMatch[1],
                modulePath: reExportNamed[2],
                line: i + 1,
                isReExport: true,
              });
            } else {
              bindings.push({
                localName: nameStr,
                originalName: nameStr,
                modulePath: reExportNamed[2],
                line: i + 1,
                isReExport: true,
              });
            }
          }
          // eslint-disable-next-line no-continue
          continue;
        }

        m = line.match(/^(?:const|let|var)\s+(\w+)\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/);
        if (m) {
          bindings.push({ localName: m[1], originalName: '*', modulePath: m[2], line: i + 1 });
          // eslint-disable-next-line no-continue
          continue;
        }

        {
          const destructureRequire = line.match(
            /^(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/,
          );
          if (destructureRequire) {
            const names = destructureRequire[1]
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            for (const nameStr of names) {
              const asMatch = nameStr.match(/^(\w+)\s*:\s*(\w+)$/);
              if (asMatch) {
                bindings.push({
                  localName: asMatch[2],
                  originalName: asMatch[1],
                  modulePath: destructureRequire[2],
                  line: i + 1,
                });
              } else {
                bindings.push({
                  localName: nameStr,
                  originalName: nameStr,
                  modulePath: destructureRequire[2],
                  line: i + 1,
                });
              }
            }
            // eslint-disable-next-line no-continue
            continue;
          }
        }
      }
    }
  }

  return bindings;
}

function fileCandidates(resolved) {
  const ext = path.extname(resolved),
    stem = resolved.slice(0, resolved.length - ext.length);
  return [
    resolved,
    ...(TS_FOR_JS[ext] || []).map((tsExt) => stem + tsExt),
    ...['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx'].map((e) => resolved + e),
    ...['index.js', 'index.ts', 'index.tsx'].map((f) => path.join(resolved, f)),
  ];
}

// Every target a package.json "exports" value (or a tsconfig "paths" entry) can point at, in order.
function exportTargets(value) {
  if (typeof value === 'string') {
    return [value];
  }
  if (!value || typeof value !== 'object') {
    return [];
  }
  return Object.values(value).flatMap(exportTargets);
}

// What `*` stands for when `spec` matches `pattern` ('' for an exact match), or null.
function matchPattern(pattern, spec) {
  const star = pattern.indexOf('*'),
    pre = pattern.slice(0, star),
    post = pattern.slice(star + 1);
  if (star === -1) {
    return pattern === spec ? '' : null;
  }
  return spec.length >= pre.length + post.length && spec.startsWith(pre) && spec.endsWith(post)
    ? spec.slice(pre.length, spec.length - post.length)
    : null;
}

// Targets of the most specific pattern in `map` (exact, then longest prefix) matching `spec`.
function mapPattern(map, spec) {
  let best = null;
  for (const [pattern, value] of Object.entries(map)) {
    const star = matchPattern(pattern, spec),
      rank = pattern.includes('*') ? pattern.indexOf('*') : Infinity;
    if (star !== null && (!best || rank > best.rank)) {
      best = { star, value, rank };
    }
  }
  return best ? exportTargets(best.value).map((t) => t.replaceAll('*', best.star)) : [];
}

// JSON that may hold comments and trailing commas, as tsconfig.json does.
function readJsonc(file) {
  const strip = (text, re) => text.replace(re, (m, str) => str || '');
  return JSON.parse(
    strip(
      strip(fs.readFileSync(file, 'utf8'), /(?<str>"(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g),
      /(?<str>"(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g,
    ),
  );
}

// A tsconfig's compilerOptions.paths as { pattern: [absolute targets] }, following relative "extends".
function tsconfigPaths(file, depth = 0) {
  let config;
  try {
    config = readJsonc(file);
  } catch {
    return null;
  }
  const dir = path.dirname(file),
    opts = config.compilerOptions || {},
    // Shortcut: only relative "extends" are followed; a package base (expo/tsconfig.base) is skipped.
    parents = [config.extends]
      .flat()
      .filter((e) => typeof e === 'string' && e.startsWith('.'))
      .reverse();
  if (opts.paths && typeof opts.paths === 'object') {
    const base = path.resolve(dir, opts.baseUrl || '.');
    return Object.fromEntries(
      Object.entries(opts.paths).map(([pattern, targets]) => [
        pattern,
        exportTargets(targets).map((t) => path.resolve(base, t)),
      ]),
    );
  }
  for (const parent of depth < 5 ? parents : []) {
    const found = tsconfigPaths(path.resolve(dir, parent.endsWith('.json') ? parent : `${parent}.json`), depth + 1);
    if (found) {
      return found;
    }
  }
  return null;
}

// What bare imports can mean in a repo: workspace packages (name -> { dir, exports, entries }) and
// Path aliases (folder of a tsconfig/jsconfig -> its paths, or null). Read from disk in the folders
// That hold indexed files, never above the repo root; package.json and tsconfig.json are not indexed.
function loadModuleContext(repoRoot, filePaths) {
  const packages = new Map(),
    aliasesByDir = new Map(),
    root = path.resolve(repoRoot || '.'),
    inside = (dir) => dir === root || dir.startsWith(root + path.sep),
    seen = new Set();
  for (const filePath of repoRoot ? filePaths : []) {
    for (let dir = path.dirname(filePath); inside(dir) && !seen.has(dir); dir = path.dirname(dir)) {
      seen.add(dir);
      const manifest = path.join(dir, 'package.json'),
        tsconfig = ['tsconfig.json', 'jsconfig.json'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
      if (tsconfig) {
        aliasesByDir.set(dir, tsconfigPaths(tsconfig));
      }
      if (fs.existsSync(manifest)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')),
            ex = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports : null,
            subpathMap = ex && Object.keys(ex).some((k) => k.startsWith('.'));
          if (typeof pkg.name === 'string' && !packages.has(pkg.name)) {
            packages.set(pkg.name, {
              dir,
              exports: subpathMap ? ex : {},
              entries: [
                ...exportTargets(subpathMap ? ex['.'] : pkg.exports),
                ...[pkg.module, pkg.main].filter((e) => typeof e === 'string'),
                'src/index',
                'index',
              ],
            });
          }
        } catch {}
      }
    }
  }
  return { root, packages, aliasesByDir, nearest: new Map() };
}

// Paths of the tsconfig nearest to `dir` (the project a file belongs to), or null.
function nearestAliases(ctx, dir) {
  if (!ctx.nearest.has(dir)) {
    let found = null;
    if (ctx.aliasesByDir.has(dir)) {
      found = ctx.aliasesByDir.get(dir);
    } else if (dir !== ctx.root && dir.startsWith(ctx.root + path.sep)) {
      found = nearestAliases(ctx, path.dirname(dir));
    }
    ctx.nearest.set(dir, found);
  }
  return ctx.nearest.get(dir);
}

// Base paths a bare specifier can mean: a path alias first (as TypeScript checks), then a package.
function bareBases(ctx, sourceFilePath, targetModule) {
  const aliases = nearestAliases(ctx, path.dirname(sourceFilePath)),
    bases = aliases ? mapPattern(aliases, targetModule) : [];
  for (const [name, pkg] of ctx.packages) {
    if (targetModule === name) {
      return [...bases, ...pkg.entries.map((e) => path.resolve(pkg.dir, e))];
    }
    if (targetModule.startsWith(`${name}/`)) {
      const sub = targetModule.slice(name.length + 1);
      return [...bases, ...[...mapPattern(pkg.exports, `./${sub}`), sub].map((e) => path.resolve(pkg.dir, e))];
    }
  }
  return bases;
}

// Resolve an import to an indexed file id. `lookup(path)` returns the id or undefined/null.
function resolveImport(lookup, sourceFilePath, targetModule, ctx) {
  let bases = [];
  if (targetModule.startsWith('.') || targetModule.startsWith('/')) {
    bases = [path.resolve(path.dirname(sourceFilePath), targetModule)];
  } else if (ctx) {
    bases = bareBases(ctx, sourceFilePath, targetModule);
  }
  for (const base of bases) {
    for (const candidate of fileCandidates(base)) {
      const id = lookup(candidate);
      if (id !== undefined && id !== null) {
        return id;
      }
    }
  }
  return null;
}

function loadRepoModuleContext(db, repoId) {
  const repo = db.prepare('SELECT path FROM code_repos WHERE id = ?').get(repoId);
  return repo?.path
    ? loadModuleContext(
        repo.path,
        db
          .prepare('SELECT path FROM code_files WHERE repo_id = ?')
          .all(repoId)
          .map((f) => f.path),
      )
    : null;
}

function resolveImportTarget(db, repoId, sourceFilePath, targetModule, ctx = null) {
  const stmt = db.prepare('SELECT id FROM code_files WHERE repo_id = ? AND path = ?');
  return resolveImport((p) => stmt.get(repoId, p)?.id, sourceFilePath, targetModule, ctx);
}

function buildImportGraph(db, repoId) {
  const guard = _requireNativeDb(db);
  if (guard) {
    return guard;
  }
  db.prepare('DELETE FROM code_imports WHERE repo_id = ?').run(repoId);

  {
    const insertStmt = db.prepare(
        `INSERT OR IGNORE INTO code_imports (repo_id, source_file_id, target_module, target_file_id, import_type, line_number) VALUES (?, ?, ?, ?, ?, ?)`,
      ),
      files = db.prepare('SELECT id, path FROM code_files WHERE repo_id = ?').all(repoId),
      contentStmt = db.prepare('SELECT content FROM code_files WHERE id = ?'),
      filePathMap = new Map(),
      ctx = loadRepoModuleContext(db, repoId),
      lookup = (p) => filePathMap.get(p);
    for (const file of files) {
      filePathMap.set(file.path, file.id);
    }

    let totalEdges = 0;

    {
      const runInTx =
        typeof db.transaction === 'function'
          ? (fn) => db.transaction(fn)()
          : (fn) => {
              db.exec('BEGIN');
              try {
                const r = fn();
                db.exec('COMMIT');
                return r;
              } catch (e) {
                db.exec('ROLLBACK');
                throw e;
              }
            };

      runInTx(() => {
        for (const file of files) {
          const contentRow = contentStmt.get(file.id);
          if (contentRow && contentRow.content) {
            const imports = extractImportsFromSource(contentRow.content);
            for (const imp of imports) {
              const targetFileId = resolveImport(lookup, file.path, imp.target_module, ctx);
              insertStmt.run(repoId, file.id, imp.target_module, targetFileId, imp.import_type, imp.line_number);
              totalEdges++;
            }
          }
        }
      });

      return { success: true, edges: totalEdges };
    }
  }
}

function getImportGraph(db, repoId, opts) {
  const guard = _requireNativeDb(db),
    { file, direction = 'both', depth = 1 } = !guard ? opts : undefined;
  if (guard) {
    return guard;
  }

  if (depth <= 1 && file) {
    const fileRow = findFile(db, repoId, file);
    if (!fileRow) {
      return { error: `File not found: ${file}` };
    }

    const edges = db
      .prepare(`
      SELECT ci.import_type, ci.line_number, ci.target_module, sf.path as source_file, tf.path as target_file
      FROM code_imports ci JOIN code_files sf ON sf.id = ci.source_file_id LEFT JOIN code_files tf ON tf.id = ci.target_file_id
      WHERE ci.repo_id = ? AND (ci.source_file_id = ? OR ci.target_file_id = ?)
    `)
      .all(repoId, fileRow.id, fileRow.id);

    return {
      edges: edges.map((r) => ({
        source: r.source_file,
        target: r.target_file || r.target_module,
        type: r.import_type,
        line: r.line_number,
      })),
    };
  }

  if (depth > 1 && file) {
    const fileRow = findFile(db, repoId, file),
      result = fileRow ? {} : undefined;
    if (!fileRow) {
      return { error: `File not found: ${file}` };
    }

    if (direction === 'imports' || direction === 'both') {
      result.downstream = db
        .prepare(`
        WITH RECURSIVE deps AS (
          SELECT target_file_id as file_id, 1 as depth FROM code_imports WHERE source_file_id = ? AND target_file_id IS NOT NULL
          UNION SELECT ci.target_file_id, d.depth + 1 FROM code_imports ci JOIN deps d ON ci.source_file_id = d.file_id WHERE d.depth < ? AND ci.target_file_id IS NOT NULL
        ) SELECT cf.path, MIN(d.depth) AS depth FROM deps d JOIN code_files cf ON cf.id = d.file_id GROUP BY d.file_id ORDER BY depth, cf.path
      `)
        .all(fileRow.id, depth);
    }
    if (direction === 'importers' || direction === 'both') {
      result.upstream = db
        .prepare(`
        WITH RECURSIVE imp AS (
          SELECT source_file_id as file_id, 1 as depth FROM code_imports WHERE target_file_id = ? AND source_file_id IS NOT NULL
          UNION SELECT ci.source_file_id, u.depth + 1 FROM code_imports ci JOIN imp u ON ci.target_file_id = u.file_id WHERE u.depth < ? AND ci.source_file_id IS NOT NULL
        ) SELECT cf.path, MIN(u.depth) AS depth FROM imp u JOIN code_files cf ON cf.id = u.file_id GROUP BY u.file_id ORDER BY depth, cf.path
      `)
        .all(fileRow.id, depth);
    }
    return result;
  }

  // Repo-wide: just return all edges
  const edges = db
    .prepare(`
    SELECT ci.import_type, ci.target_module, sf.path as source_file, tf.path as target_file
    FROM code_imports ci JOIN code_files sf ON sf.id = ci.source_file_id LEFT JOIN code_files tf ON tf.id = ci.target_file_id
    WHERE ci.repo_id = ? LIMIT ${RESULT_LIMITS.IMPORT_GRAPH_MAX}
  `)
    .all(repoId);

  return {
    edges: edges.map((r) => ({ source: r.source_file, target: r.target_file || r.target_module, type: r.import_type })),
  };
}

// ══════════════════════════════════════════════════════════
// BLAST RADIUS
// ══════════════════════════════════════════════════════════

function getBlastRadius(db, repoId, opts) {
  const guard = _requireNativeDb(db),
    { symbol, symbolId: wantedId, file, depth = 3, minConfidence = 0.7 } = !guard ? opts : undefined;
  if (guard) {
    return guard;
  }
  if (!symbol) {
    return { error: 'Missing --symbol' };
  }

  {
    const symRow = narrowToFile(
      db
        .prepare(
          `SELECT id, name, file_id, file_path FROM code_symbols WHERE repo_id = ? AND ${wantedId ? 'id' : 'name'} = ?`,
        )
        .all(repoId, wantedId || symbol),
      file,
    );
    if (symRow.length === 0) {
      return { error: `Symbol "${symbol}" not found${file ? ` in ${file}` : ''}` };
    }
    if (symRow.length > 1) {
      return { error: `Multiple symbols named "${symbol}"; pass file to pick one`, candidates: symRow };
    }

    {
      const symbolId = symRow[0].id,
        fileId = symRow[0].file_id,
        callers = db
          .prepare(`
    WITH RECURSIVE upstream AS (
      SELECT cc.caller_symbol_id, cs.name, cs.file_path, cc.confidence, 1 as depth
      FROM code_calls cc JOIN code_symbols cs ON cs.id = cc.caller_symbol_id
      WHERE cc.callee_symbol_id = ? AND cc.confidence >= ?
      UNION
      SELECT cc.caller_symbol_id, cs.name, cs.file_path, cc.confidence, u.depth + 1
      FROM code_calls cc JOIN upstream u ON cc.callee_symbol_id = u.caller_symbol_id JOIN code_symbols cs ON cs.id = cc.caller_symbol_id
      WHERE u.depth < ? AND cc.confidence >= ?
    ) SELECT caller_symbol_id, name, file_path, confidence, MIN(depth) AS depth FROM upstream
      GROUP BY caller_symbol_id ORDER BY depth, name
  `)
          .all(symbolId, minConfidence, depth, minConfidence),
        fileImporters = db
          .prepare(`
    WITH RECURSIVE imp AS (
      SELECT ci.source_file_id, cf.path, 1 as depth FROM code_imports ci JOIN code_files cf ON cf.id = ci.source_file_id WHERE ci.target_file_id = ? AND ci.target_file_id IS NOT NULL
      UNION SELECT ci.source_file_id, cf.path, u.depth + 1 FROM code_imports ci JOIN imp u ON ci.target_file_id = u.source_file_id JOIN code_files cf ON cf.id = ci.source_file_id WHERE u.depth < ? AND ci.target_file_id IS NOT NULL
    ) SELECT path, MIN(depth) AS depth FROM imp GROUP BY source_file_id ORDER BY depth, path
  `)
          .all(fileId, depth);

      return {
        symbol: symRow[0].name,
        file: symRow[0].file_path,
        callers,
        file_importers: fileImporters,
        affected_files: [...new Set([...callers.map((c) => c.file_path), ...fileImporters.map((f) => f.path)])],
        min_confidence: minConfidence,
      };
    }
  }
}

// ══════════════════════════════════════════════════════════
// HOTSPOTS (complexity × churn)
// ══════════════════════════════════════════════════════════

// Only a repo-wide `churn` run, which also stores the `__all__` row, says how often each file changed: `coding-context`
// And `churn --file` store one file. Returns null when there was such a run, else what to tell the user.
function missingChurnNote(db, repoId, days) {
  return db
    .prepare("SELECT 1 FROM churn_metrics WHERE repo_id = ? AND window_days = ? AND file_path = '__all__'")
    .get(repoId, days)
    ? null
    : `No churn data for the whole repo. Run \`churn --repo X --days ${days}\` first to read it from git.`;
}

function getHotspots(db, repoId, opts = {}) {
  const guard = _requireNativeDb(db);
  if (guard) {
    return guard;
  }
  const topN = opts.top || RESULT_LIMITS.HOTSPOTS_DEFAULT_TOP,
    days = opts.days || 90,
    note = missingChurnNote(db, repoId, days);
  if (note) {
    return { hotspots: [], note };
  }

  const rows = db
    .prepare(`
    SELECT
      cs.name,
      cs.kind,
      cs.file_path,
      sc.cyclomatic,
      sc.nesting_depth,
      cm.commits,
      cm.churn_per_week,
      cm.unique_authors,
      ROUND(sc.cyclomatic * LOG(1 + cm.commits), 2) as hotspot_score,
      CASE
        WHEN sc.cyclomatic * LOG(1 + cm.commits) >= ${HOTSPOT_THRESHOLDS.CRITICAL} THEN 'critical'
        WHEN sc.cyclomatic * LOG(1 + cm.commits) >= ${HOTSPOT_THRESHOLDS.HIGH} THEN 'high'
        WHEN sc.cyclomatic * LOG(1 + cm.commits) >= ${HOTSPOT_THRESHOLDS.MEDIUM} THEN 'medium'
        ELSE 'low'
      END as risk
    FROM symbol_complexity sc
    JOIN code_symbols cs ON cs.id = sc.symbol_id
    JOIN churn_metrics cm ON cm.repo_id = cs.repo_id AND cm.file_path = cs.file_path
    WHERE cs.repo_id = ? AND cm.window_days = ?
    ORDER BY hotspot_score DESC
    LIMIT ?
  `)
    .all(repoId, days, topN);

  return { hotspots: rows };
}

// ══════════════════════════════════════════════════════════
// DEPENDENCY CYCLES (Tarjan's SCC on import graph)
// ══════════════════════════════════════════════════════════

function getDependencyCycles(db, repoId) {
  const guard = _requireNativeDb(db);
  if (guard) {
    return guard;
  }
  // Build adjacency list from import edges (source → target)
  const edges = db
      .prepare(`
    SELECT DISTINCT cf_source.path as source, cf_target.path as target
    FROM code_imports ci
    JOIN code_files cf_source ON cf_source.id = ci.source_file_id
    JOIN code_files cf_target ON cf_target.id = ci.target_file_id
    WHERE ci.repo_id = ? AND ci.target_file_id IS NOT NULL
  `)
      .all(repoId),
    adj = new Map(),
    allNodes = new Set();
  for (const e of edges) {
    if (!adj.has(e.source)) {
      adj.set(e.source, []);
    }
    adj.get(e.source).push(e.target);
    allNodes.add(e.source);
    allNodes.add(e.target);
  }

  // Tarjan's SCC
  let index = 0;
  {
    const stack = [],
      onStack = new Set(),
      indices = new Map(),
      lowlink = new Map(),
      sccs = [];

    for (const v of allNodes) {
      if (!indices.has(v)) {
        strongconnect(v);
      }
    }

    // Find actual cycles (paths that close the loop)
    const cycles = sccs.map((scc) => {
      const sccSet = new Set(scc),
        cycleEdges = [];
      for (const node of scc) {
        for (const neighbor of adj.get(node) || []) {
          if (sccSet.has(neighbor)) {
            cycleEdges.push({ from: node, to: neighbor });
          }
        }
      }
      return { files: scc, edges: cycleEdges, size: scc.length };
    });

    return {
      cycles: cycles.sort((a, b) => b.size - a.size),
      total_circular_files: cycles.reduce((sum, c) => sum + c.size, 0),
    };
    // Iterative Tarjan: an explicit frame stack instead of recursion, so a
    // Long import chain (thousands of files) can't overflow the JS call stack.
    function strongconnect(root) {
      const frames = [],
        visit = (v) => {
          indices.set(v, index);
          lowlink.set(v, index);
          index++;
          stack.push(v);
          onStack.add(v);
          frames.push({ v, next: 0 });
        };
      visit(root);
      while (frames.length > 0) {
        const frame = frames[frames.length - 1],
          { v } = frame,
          neighbors = adj.get(v) || [];
        if (frame.next < neighbors.length) {
          const w = neighbors[frame.next++];
          if (!indices.has(w)) {
            visit(w);
          } else if (onStack.has(w)) {
            lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
          }
        } else {
          frames.pop();
          if (frames.length > 0) {
            const parent = frames[frames.length - 1].v;
            lowlink.set(parent, Math.min(lowlink.get(parent), lowlink.get(v)));
          }
          if (lowlink.get(v) === indices.get(v)) {
            const scc = [];
            let w;
            do {
              w = stack.pop();
              onStack.delete(w);
              scc.push(w);
            } while (w !== v);
            if (scc.length > 1) {
              sccs.push(scc);
            }
          }
        }
      }
    }
  }
}

// ══════════════════════════════════════════════════════════
// WINNOW — Multi-axis symbol query (AND-intersected filters)
// ══════════════════════════════════════════════════════════

function winnow(db, repoId, opts = {}) {
  const guard = _requireNativeDb(db),
    {
      kind = null,
      minComplexity = null,
      minChurn = null,
      minPageRank = null,
      minCallers = null,
      fileGlob = null,
      nameRegex = null,
      sortBy = 'pagerank',
      top = 20,
    } = !guard ? opts : undefined,
    pr = !guard ? _getCoupling().buildPageRank(db, repoId) : undefined,
    { symbolMap, n: totalSymbols } = pr,
    // Build query dynamically based on active axes
    conditions = ['s.repo_id = ?'],
    params = [repoId],
    joins = [],
    activeAxes = [],
    selectCols = ['s.id', 's.name', 's.kind', 's.file_path', 's.signature', 's.start_line', 's.end_line'];
  if (guard) {
    return guard;
  }

  if (pr.error) {
    return pr;
  }

  // Kind filter
  if (kind) {
    conditions.push('s.kind = ?');
    params.push(kind);
    activeAxes.push('kind');
  }

  // File glob filter
  if (fileGlob) {
    conditions.push('s.file_path GLOB ?');
    params.push(fileGlob);
    activeAxes.push('file_glob');
  }

  // Name regex filter (applied in JS after query)
  let nameRegexObj = null;
  if (nameRegex) {
    try {
      nameRegexObj = new RegExp(nameRegex);
      activeAxes.push('name_regex');
    } catch {
      return { error: `Invalid regex: ${nameRegex}` };
    }
  }

  // Complexity filter
  if (minComplexity != null) {
    joins.push('LEFT JOIN symbol_complexity sc ON sc.symbol_id = s.id');
    conditions.push('sc.cyclomatic >= ?');
    params.push(Number(minComplexity));
    activeAxes.push('min_complexity');
  }

  // Churn filter
  if (minChurn != null) {
    joins.push(
      'LEFT JOIN churn_metrics cm ON cm.file_path = s.file_path AND cm.repo_id = s.repo_id AND cm.window_days = 90',
    );
    conditions.push('cm.commits >= ?');
    params.push(Number(minChurn));
    activeAxes.push('min_churn');
  }

  // Caller count filter
  if (minCallers != null) {
    joins.push(`LEFT JOIN (
      SELECT callee_symbol_id, COUNT(DISTINCT caller_symbol_id) as caller_count
      FROM code_calls WHERE repo_id = ? AND callee_symbol_id IS NOT NULL
      GROUP BY callee_symbol_id
    ) cc_cnt ON cc_cnt.callee_symbol_id = s.id`);
    params.unshift(repoId); // Insert at front for the subquery param
    conditions.push('cc_cnt.caller_count >= ?');
    params.push(Number(minCallers));
    activeAxes.push('min_callers');
  }

  // Ensure the JOIN needed for the chosen sort axis exists (even without a min*
  // Filter) and expose the column the comparator sorts on. Without these columns
  // In the SELECT, the sort comparators read `undefined` and become no-ops.

  if (sortBy === 'complexity') {
    if (!joins.some((j) => j.includes('symbol_complexity'))) {
      joins.push('LEFT JOIN symbol_complexity sc ON sc.symbol_id = s.id');
    }
    selectCols.push('sc.cyclomatic');
  } else if (sortBy === 'churn') {
    if (!joins.some((j) => j.includes('churn_metrics'))) {
      joins.push(
        'LEFT JOIN churn_metrics cm ON cm.file_path = s.file_path AND cm.repo_id = s.repo_id AND cm.window_days = 90',
      );
    }
    selectCols.push('cm.commits');
  } else if (sortBy === 'callers') {
    if (!joins.some((j) => j.includes('cc_cnt'))) {
      joins.push(`LEFT JOIN (
        SELECT callee_symbol_id, COUNT(DISTINCT caller_symbol_id) as caller_count
        FROM code_calls WHERE repo_id = ? AND callee_symbol_id IS NOT NULL
        GROUP BY callee_symbol_id
      ) cc_cnt ON cc_cnt.callee_symbol_id = s.id`);
      params.unshift(repoId);
    }
    selectCols.push('cc_cnt.caller_count');
  }

  const note = minChurn != null || sortBy === 'churn' ? missingChurnNote(db, repoId, 90) : null;
  if (note) {
    return { results: [], total_matched: 0, total_symbols: totalSymbols, axes: activeAxes, note };
  }

  // Build the SQL
  const sql = `
    SELECT ${selectCols.join(', ')}
    FROM code_symbols s
    ${joins.join('\n    ')}
    WHERE ${conditions.join(' AND ')}
  `,
    // Apply name regex filter in SQL if possible, otherwise filter in JS
    rows = db.prepare(sql).all(...params);

  // Filter by name regex if needed
  {
    let filteredRows = rows;
    if (nameRegexObj) {
      filteredRows = rows.filter((r) => nameRegexObj.test(r.name));
    }

    // Annotate with PageRank
    const enriched = filteredRows
        .map((row) => {
          const prData = symbolMap.get(row.id),
            rank = prData ? pr.ranks.get(row.id) || 0 : 0;
          return {
            ...row,
            pagerank: Math.round(rank * 1000000) / 1000000,
          };
        })
        .filter((row) => minPageRank == null || row.pagerank >= Number(minPageRank)),
      // Sort
      sortFn =
        {
          pagerank: (a, b) => b.pagerank - a.pagerank,
          complexity: (a, b) => (b.cyclomatic || 0) - (a.cyclomatic || 0),
          churn: (a, b) => (b.commits || 0) - (a.commits || 0),
          callers: (a, b) => (b.caller_count || 0) - (a.caller_count || 0),
        }[sortBy] || ((a, b) => b.pagerank - a.pagerank),
      topResults = (() => {
        enriched.sort(sortFn);

        return enriched.slice(0, top);
      })();
    return {
      results: topResults,
      total_matched: filteredRows.length,
      total_symbols: totalSymbols,
      axes: activeAxes,
    };
  }
}

module.exports = {
  extractImportsFromSource,
  findFile,
  narrowToFile,
  extractImportBindings,
  resolveImport,
  resolveImportTarget,
  loadModuleContext,
  loadRepoModuleContext,
  buildImportGraph,
  getImportGraph,
  getBlastRadius,
  missingChurnNote,
  getHotspots,
  getDependencyCycles,
  winnow,
};
