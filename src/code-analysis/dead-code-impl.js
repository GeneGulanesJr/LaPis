// Dead code detection via call graph reachability analysis.

const fs = require('fs'),
  path = require('path'),
  { _requireNativeDb, DEAD_CODE } = require('./shared-deps'),
  ENTRY_FILE_NAMES = new Set([
    'main.js',
    'index.js',
    'index.ts',
    'mod.ts',
    'cli.js',
    'app.js',
    'app.ts',
    'server.js',
    'server.ts',
  ]),
  TEST_DIRS = new Set(['test', 'tests', 'spec', '__tests__']);

// Test files: a test directory segment, or a name like a.test.js, a_spec.rb, test_a.py.
function isTestPath(segments) {
  return segments.slice(0, -1).some((s) => TEST_DIRS.has(s)) || /[._](?:test|spec)\.|^test_/.test(segments.at(-1));
}

// Same rule for an indexed (absolute, platform-native) path, judged relative to the repo root.
function isTestFile(filePath, repoRoot) {
  return isTestPath((repoRoot ? path.relative(repoRoot, filePath) : filePath).split(/[\\/]/));
}

function getDeadCode(db, repoId, opts) {
  const guard = _requireNativeDb(db),
    minConfidence = !guard ? opts.minConfidence || DEAD_CODE.DEFAULT_MIN_CONFIDENCE : undefined,
    includeTests = !guard ? opts.includeTests || false : undefined,
    entryFiles = !guard ? new Set() : undefined,
    repoRoot = !guard ? db.prepare('SELECT path FROM code_repos WHERE id = ?').get(repoId)?.path : undefined,
    // Path rules look at repo-relative segments, so a checkout under ".../latest/" or a
    // File named domain.js is not mistaken for a test or an entry file.
    segmentsOf = (p) => (repoRoot ? path.relative(repoRoot, p) : p).split(/[\\/]/),
    allFiles = !guard ? db.prepare('SELECT id, path FROM code_files WHERE repo_id = ?').all(repoId) : undefined;
  if (guard) {
    return guard;
  }
  for (const f of allFiles) {
    if (ENTRY_FILE_NAMES.has(segmentsOf(f.path).pop())) {
      entryFiles.add(f.id);
    }
  }

  // 2. Shebang files
  {
    const shebangFiles = db
        .prepare("SELECT id FROM code_files WHERE repo_id = ? AND content LIKE '#!/usr/bin/env%'")
        .all(repoId),
      exportDefaultFiles = (() => {
        for (const r of shebangFiles) {
          entryFiles.add(r.id);
        }

        // 3. export default

        return db
          .prepare("SELECT id FROM code_files WHERE repo_id = ? AND content LIKE '%export default%'")
          .all(repoId);
      })();
    for (const r of exportDefaultFiles) {
      entryFiles.add(r.id);
    }

    // 4. package.json bin/main fields. The scanner never indexes package.json,
    // So read the repo root's copy from disk.
    // shortcut: root package.json only; nested workspace packages are not read. Upgrade if monorepos need it.
    {
      const barrelFiles = (() => {
        try {
          const pkgData = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')),
            bins = typeof pkgData.bin === 'string' ? [pkgData.bin] : Object.values(pkgData.bin || {}),
            byPath = db.prepare('SELECT id FROM code_files WHERE repo_id = ? AND path = ?');
          for (const rel of [pkgData.main, ...bins].filter((p) => typeof p === 'string')) {
            const row = byPath.get(repoId, path.resolve(repoRoot, rel));
            if (row) {
              entryFiles.add(row.id);
            }
          }
        } catch {}

        // 5. Barrel files (index.js/ts that re-export other modules)

        return db
          .prepare(
            "SELECT source_file_id as file_id FROM code_imports WHERE import_type = 're-export' AND repo_id = ? GROUP BY source_file_id",
          )
          .all(repoId);
      })();
      for (const b of barrelFiles) {
        entryFiles.add(b.file_id);
      }

      // ── BFS from entry points through import graph ──
      {
        const reachable = new Set(entryFiles),
          queue = [...entryFiles],
          importedStmt = db.prepare(
            'SELECT DISTINCT target_file_id FROM code_imports WHERE source_file_id = ? AND target_file_id IS NOT NULL',
          );
        while (queue.length > 0) {
          // Walk forward: a file is reachable when a reachable file imports it.
          const current = queue.shift();
          for (const imp of importedStmt.all(current)) {
            if (!reachable.has(imp.target_file_id)) {
              reachable.add(imp.target_file_id);
              queue.push(imp.target_file_id);
            }
          }
        }

        {
          const deadFiles = allFiles.filter((f) => !reachable.has(f.id)),
            deadFileSet = new Set(deadFiles.map((f) => f.id)),
            // ── Symbols with zero callers ──
            uncalledSymbols = db
              .prepare(`
    SELECT cs.id, cs.name, cs.file_path, cs.kind, cs.file_id FROM code_symbols cs
    WHERE cs.repo_id = ? AND cs.id NOT IN (SELECT callee_symbol_id FROM code_calls WHERE callee_symbol_id IS NOT NULL AND repo_id = ? AND caller_symbol_id != callee_symbol_id)
  `)
              .all(repoId, repoId),
            // ── Symbols that are re-exported (barrel exports) ──
            // Populate the name set from `file_scope_bindings` where kind='re_export'.
            // `code_imports` only stores the target module path (e.g. './utils') — it
            // Does NOT record the exported identifier name — so we cannot derive the
            // exported symbol name set from that table alone. Scope bindings, however,
            // Capture the binding name (`export { foo } from './bar'` → name='foo').
            // Falling back to scope bindings is the correct fix; the previous
            // Implementation compared module paths against symbol names and matched
            // Essentially never, so the RE_EXPORTED_PENALTY was dead and the
            // NO_CALLERS_WEIGHT was always added even for barrel-re-exported symbols.
            reExportedNames = new Set(
              db
                .prepare(
                  "SELECT name FROM file_scope_bindings WHERE repo_id = ? AND kind = 're_export' AND name IS NOT NULL AND name != ''",
                )
                .all(repoId)
                .map((row) => row.name),
            ),
            // PERF: Batch-retrieved re-export target file IDs (replaces per-symbol SQL query).
            // Do NOT replace with per-element queries — see issue #138.
            // This Set must remain a pre-computed lookup; moving the query back inside the
            // Loop below reintroduces N+1 SQLite round-trips that dominate runtime for
            // Large repos (thousands of uncalled symbols → thousands of sequential queries).
            reExportedFileIds = new Set(
              db
                .prepare(
                  "SELECT DISTINCT target_file_id FROM code_imports WHERE import_type = 're-export' AND target_file_id IS NOT NULL",
                )
                .all()
                .map((r) => r.target_file_id),
            ),
            results = [];
          for (const sym of uncalledSymbols) {
            const isFileDead = deadFileSet.has(sym.file_id),
              isReExported = reExportedFileIds.has(sym.file_id),
              isNameReExported = reExportedNames.has(sym.name),
              signals = [];

            let confidence = 0;

            if (!isReExported && !isNameReExported) {
              confidence += DEAD_CODE.NO_CALLERS_WEIGHT;
              signals.push('no_callers');
            }
            if (isFileDead) {
              confidence += DEAD_CODE.UNREACHABLE_FILE_WEIGHT;
              signals.push('unreachable_file');
            }
            if (isNameReExported) {
              confidence -= DEAD_CODE.RE_EXPORTED_PENALTY;
              signals.push('re_exported');
            }

            // A test block is run by the test runner, never called.
            if (sym.kind === 'test' || (!includeTests && isTestFile(sym.file_path, repoRoot))) {
              // oxlint-disable-next-line no-continue
              continue;
            }
            if (confidence >= minConfidence) {
              results.push({
                symbol_id: sym.id,
                name: sym.name,
                kind: sym.kind,
                file: sym.file_path,
                confidence: Math.round(confidence * 100) / 100,
                signals,
              });
            }
          }

          return {
            dead_files: deadFiles.map((f) => ({ id: f.id, path: f.path })),
            dead_symbols: results,
            total_symbols: db.prepare('SELECT COUNT(*) AS n FROM code_symbols WHERE repo_id = ?').get(repoId).n,
          };
        }
      }
    }
  }
}

module.exports = { getDeadCode, isTestFile };
