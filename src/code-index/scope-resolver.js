// Multi-pass scope resolution — populates scope_resolution table from file_scope_bindings.
// Pass 1: Parse all files, build scope tables (done in parsePhase)
// Pass 2: Direct resolution (import targets, local symbols)
// Pass 3: Re-export chain resolution (fixed-point iteration)

// Lazy load for import-graph-impl to avoid circular dependency issues
let _importGraph = null;

const _path = require('path'),
  MAX_RESOLUTION_PASSES = 10,
  WILDCARD_EXPANSION_CAP = 50;

function resolveTargetFileId(db, binding, importsIndex = null) {
  if (binding.source_file_id) {
    return binding.source_file_id;
  }
  // Optional in-memory fast path: code_imports is immutable during resolution,
  // So a snapshot index built once per pass returns the same rows as the
  // Per-binding SQL (first rowid-order match wins, exactly like LIMIT 1).
  if (importsIndex) {
    const entry = importsIndex.get(binding.file_id);
    if (!entry) {
      return null;
    }
    if (binding.source_module) {
      const moduleTarget = entry.byModule.get(binding.source_module);
      if (moduleTarget) {
        return moduleTarget;
      }
    }
    return entry.first || null;
  }
  if (binding.source_module) {
    const moduleMatch = db
      .prepare(
        `SELECT target_file_id FROM code_imports WHERE source_file_id = ? AND target_module = ? AND target_file_id IS NOT NULL LIMIT 1`,
      )
      .get(binding.file_id, binding.source_module);
    if (moduleMatch?.target_file_id) {
      return moduleMatch.target_file_id;
    }
  }
  const fallback = db
    .prepare(`SELECT target_file_id FROM code_imports WHERE source_file_id = ? AND target_file_id IS NOT NULL LIMIT 1`)
    .get(binding.file_id);
  return fallback?.target_file_id || null;
}

/**
 * Run multi-pass scope resolution for a repo.
 * @param {object} db - native database handle
 * @param {number} repoId - repo ID
 * @param {object} opts - options { onProgress }
 * @returns {{ resolved: number, unresolved: number, passes: number, warnings: string[] }}
 */
function resolveScopeBindings(db, repoId, opts = {}) {
  const { onProgress } = opts,
    warnings = [];
  let totalResolved = 0,
    totalUnresolved = 0,
    passNum = 3,
    newResolved = 0;

  // ── Pass 2: Direct resolution ──────────────────────────

  {
    const pass2Result = runDirectResolution(db, repoId);
    totalResolved += pass2Result.resolved;
    totalUnresolved += pass2Result.unresolved;

    if (onProgress) {
      onProgress({ pass: 2, resolved: pass2Result.resolved, unresolved: pass2Result.unresolved });
    }

    // ── Pass 3: Re-export chain resolution (fixed-point) ───

    do {
      const passResult = runReexportResolution(db, repoId, passNum);
      newResolved = passResult.resolved;
      totalResolved += newResolved;
      warnings.push(...passResult.warnings);

      if (onProgress) {
        onProgress({ pass: passNum, resolved: newResolved, totalResolved });
      }

      passNum++;
    } while (newResolved > 0 && passNum <= MAX_RESOLUTION_PASSES);

    if (passNum > MAX_RESOLUTION_PASSES) {
      warnings.push(`Resolution hit ${MAX_RESOLUTION_PASSES} pass limit — some re-export chains may be unresolved`);
    }

    // Count final unresolved
    {
      const unresolvedRow = db
        .prepare(
          `SELECT COUNT(*) as cnt FROM scope_resolution WHERE status = 'unresolved' AND binding_id IN (SELECT id FROM file_scope_bindings WHERE repo_id = ?)`,
        )
        .get(repoId);
      totalUnresolved = unresolvedRow ? unresolvedRow.cnt : 0;

      return {
        resolved: totalResolved,
        unresolved: totalUnresolved,
        passes: passNum - 1,
        warnings,
      };
    }
  }
}

/**
 * Run direct resolution (Pass 2):
 * - external_file: resolve source_file_id using import target resolution
 * - external_package: mark resolved_external
 * - local: match against code_symbols in the same file
 * - unresolved: mark as-is
 */
function runDirectResolution(db, repoId) {
  let resolved = 0,
    unresolved = 0;

  // Get all bindings that don't have a scope_resolution row yet
  const bindings = db
      .prepare(`
    SELECT fsb.id, fsb.file_id, fsb.name, fsb.kind, fsb.origin, fsb.source_file_id,
           fsb.source_name, fsb.source_module, fsb.line_start, fsb.line_end, fsb.scope_depth
    FROM file_scope_bindings fsb
    WHERE fsb.repo_id = ? AND fsb.id NOT IN (SELECT binding_id FROM scope_resolution)
  `)
      .all(repoId),
    insertResolution = db.prepare(
      `INSERT INTO scope_resolution (binding_id, resolved_symbol_id, resolved_file_id, status, resolved_at_pass, confidence) VALUES (?, ?, ?, ?, ?, ?)`,
    ),
    // PERF: in-memory indexes for the per-binding lookups below. The original
    // Loop prepared + ran 1-3 SQL queries per binding (~8K bindings per full
    // Index, ~290ms of serial time). code_symbols/code_imports are immutable
    // For the duration of resolution, so one snapshot pass each is equivalent.
    // Symbols are kept in rowid order per (file_id, name), matching the
    // Index-scan order the original LIMIT 1 queries relied on.
    symbolsByFileAndName = (() => {
      const index = new Map();
      for (const row of db
        .prepare('SELECT id, file_id, name, start_line, end_line FROM code_symbols WHERE repo_id = ?')
        .all(repoId)) {
        let byName = index.get(row.file_id);
        if (!byName) {
          byName = new Map();
          index.set(row.file_id, byName);
        }
        let rows = byName.get(row.name);
        if (!rows) {
          rows = [];
          byName.set(row.name, rows);
        }
        rows.push(row);
      }
      return index;
    })(),
    importsBySourceFile = (() => {
      const index = new Map();
      for (const row of db
        .prepare(
          'SELECT source_file_id, target_module, target_file_id FROM code_imports WHERE target_file_id IS NOT NULL ORDER BY rowid',
        )
        .all()) {
        let entry = index.get(row.source_file_id);
        if (!entry) {
          entry = { byModule: new Map(), first: row.target_file_id };
          index.set(row.source_file_id, entry);
        }
        if (!entry.byModule.has(row.target_module)) {
          entry.byModule.set(row.target_module, row.target_file_id);
        }
      }
      return index;
    })(),
    findSymbolInFile = (fileId, name) => {
      const rows = symbolsByFileAndName.get(fileId)?.get(name);
      return rows ? rows[0] : null;
    },
    // Same semantics as ORDER BY (end_line - start_line) ASC LIMIT 1 over the
    // Containment filter; first-min wins ties.
    findLocalSymbol = (fileId, name, bindingLineStart, bindingLineEnd) => {
      const rows = symbolsByFileAndName.get(fileId)?.get(name);
      if (!rows) {
        return null;
      }
      let best = null,
        bestSpan = 0;
      for (const row of rows) {
        if (row.start_line <= bindingLineEnd && row.end_line >= bindingLineStart) {
          const span = row.end_line - row.start_line;
          if (!best || span < bestSpan) {
            best = row;
            bestSpan = span;
          }
        }
      }
      return best;
    },
    runInTx =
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
    for (const binding of bindings) {
      // A bare import the import graph linked to a repo file (workspace package, path alias) is internal.
      const internalTarget =
        binding.origin === 'external_package' && binding.source_module
          ? importsBySourceFile.get(binding.file_id)?.byModule.get(binding.source_module)
          : null;
      if (binding.origin === 'external_package' && !internalTarget) {
        insertResolution.run(binding.id, null, null, 'resolved_external', 2, 1.0);
        resolved++;
        // oxlint-disable-next-line no-continue
        continue;
      }

      if (binding.origin === 'unresolved') {
        insertResolution.run(binding.id, null, null, 'unresolved', 2, 0.0);
        unresolved++;
        // oxlint-disable-next-line no-continue
        continue;
      }

      if (binding.origin === 'external_file' || internalTarget) {
        // Resolve the source_file_id from the import module path
        let targetFileId = binding.source_file_id;

        // If no source_file_id yet, try to resolve from import edges
        if (!targetFileId) {
          targetFileId = resolveTargetFileId(db, binding, importsBySourceFile);
        }

        if (targetFileId) {
          // Try to find the symbol in the target file
          const sourceName = binding.source_name || binding.name,
            symbolRow = findSymbolInFile(targetFileId, sourceName);

          if (symbolRow) {
            insertResolution.run(binding.id, symbolRow.id, targetFileId, 'resolved_internal', 2, 1.0);
            resolved++;
          } else {
            // Import resolved to file but symbol not found
            insertResolution.run(binding.id, null, targetFileId, 'unresolved', 2, 0.5);
            unresolved++;
          }
        } else {
          insertResolution.run(binding.id, null, null, 'unresolved', 2, 0.3);
          unresolved++;
        }
        // oxlint-disable-next-line no-continue
        continue;
      }

      if (binding.origin === 'local') {
        // Find matching code_symbols row in the same file
        const symbolRow = findLocalSymbol(binding.file_id, binding.name, binding.line_start, binding.line_end);

        if (symbolRow) {
          insertResolution.run(binding.id, symbolRow.id, null, 'resolved_internal', 2, 1.0);
          resolved++;
        } else {
          // Local binding without a matching symbol — might be a variable, param, etc.
          insertResolution.run(binding.id, null, null, 'unresolved', 2, 0.2);
          unresolved++;
        }
        // oxlint-disable-next-line no-continue
        continue;
      }

      if (binding.origin === 'internal_package' || binding.origin === 'internal_module') {
        // Go/Rust internal packages/modules — resolved at file level
        insertResolution.run(binding.id, null, null, 'resolved_external', 2, 0.8);
        resolved++;
        // oxlint-disable-next-line no-continue
        continue;
      }

      if (binding.origin === 'external') {
        // SQL table refs, etc.
        insertResolution.run(binding.id, null, null, 'resolved_external', 2, 0.7);
        resolved++;
        // oxlint-disable-next-line no-continue
        continue;
      }

      // Unknown origin
      insertResolution.run(binding.id, null, null, 'unresolved', 2, 0.0);
      unresolved++;
    }
  });

  return { resolved, unresolved };
}

/**
 * Run re-export chain resolution (Pass 3+):
 * - re_export: follow the chain through source_file_id
 * - wildcard_import: enumerate source file's exported symbols
 * - namespace_import: create synthetic bindings for exported symbols
 */
function runReexportResolution(db, repoId, passNum) {
  let resolved = 0;
  const warnings = [],
    runInTx =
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
    // ── Re-export chains ─────────────────────────────────
    const reexportBindings = db
        .prepare(`
      SELECT fsb.id, fsb.file_id, fsb.name, fsb.kind, COALESCE(fsb.source_file_id, sr.resolved_file_id) AS source_file_id, fsb.source_name
      FROM file_scope_bindings fsb
      JOIN scope_resolution sr ON sr.binding_id = fsb.id
      WHERE fsb.repo_id = ? AND fsb.kind IN ('re_export', 'named_import') AND sr.status = 'unresolved'
        AND COALESCE(fsb.source_file_id, sr.resolved_file_id) IS NOT NULL
    `)
        .all(repoId),
      sourceBindingStmt = db.prepare(`
        SELECT fsb.id, sr.resolved_symbol_id, sr.status
        FROM file_scope_bindings fsb
        JOIN scope_resolution sr ON sr.binding_id = fsb.id
        WHERE fsb.file_id = ? AND fsb.name = ? AND sr.status = 'resolved_internal'
        LIMIT 1
      `),
      updateResolutionStmt = db.prepare(
        `UPDATE scope_resolution SET resolved_symbol_id = ?, status = 'resolved_internal', resolved_at_pass = ?, confidence = 0.9 WHERE binding_id = ?`,
      ),
      reexportEdgesStmt = db.prepare(
        `SELECT target_module, target_file_id FROM code_imports WHERE source_file_id = ? AND import_type = 're-export' AND target_file_id IS NOT NULL`,
      ),
      contentStmt = db.prepare('SELECT content FROM code_files WHERE id = ?'),
      symbolStmt = db.prepare('SELECT id FROM code_symbols WHERE file_id = ? AND name = ? LIMIT 1'),
      starCache = new Map(),
      // Files a barrel re-exports wholesale (`export * from`, not `export * as ns from`).
      starTargets = (fileId) => {
        if (!starCache.has(fileId)) {
          const content = contentStmt.get(fileId)?.content || '',
            modules = new Set(
              [...content.matchAll(/export\s+(?:type\s+)?\*\s+from\s+['"](?<mod>[^'"]+)['"]/g)].map(
                (m) => m.groups.mod,
              ),
            );
          starCache.set(
            fileId,
            reexportEdgesStmt
              .all(fileId)
              .filter((e) => modules.has(e.target_module))
              .map((e) => e.target_file_id),
          );
        }
        return starCache.get(fileId);
      },
      // The symbol `name` reaches `fileId` from, through `export *` chains (cycle-safe).
      findViaStarExports = (fileId, name, seen = new Set()) => {
        seen.add(fileId);
        for (const targetId of starTargets(fileId)) {
          const hit = seen.has(targetId)
            ? null
            : symbolStmt.get(targetId, name)?.id ||
              sourceBindingStmt.get(targetId, name)?.resolved_symbol_id ||
              findViaStarExports(targetId, name, seen);
          if (hit) {
            return hit;
          }
        }
        return null;
      };

    for (const binding of reexportBindings) {
      // Follow the chain: find the original binding in the source file, else through its `export *`
      const name = binding.source_name || binding.name,
        symbolId =
          sourceBindingStmt.get(binding.source_file_id, name)?.resolved_symbol_id ||
          findViaStarExports(binding.source_file_id, name);

      if (symbolId) {
        updateResolutionStmt.run(symbolId, passNum, binding.id);
        resolved++;
      }
    }

    // ── Wildcard imports (Python) ────────────────────────
    const wildcardBindings = db
        .prepare(`
      SELECT fsb.id, fsb.file_id, fsb.name, COALESCE(fsb.source_file_id, sr.resolved_file_id) AS source_file_id, fsb.source_module
      FROM file_scope_bindings fsb
      JOIN scope_resolution sr ON sr.binding_id = fsb.id
      WHERE fsb.repo_id = ? AND fsb.kind = 'wildcard_import'
        AND sr.status = 'unresolved' AND COALESCE(fsb.source_file_id, sr.resolved_file_id) IS NOT NULL
    `)
        .all(repoId),
      insertBinding = db.prepare(
        `INSERT INTO file_scope_bindings (repo_id, file_id, name, kind, origin, source_file_id, source_name, source_module, line_start, line_end, scope_depth, first_seen_pass)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertResolution = db.prepare(
        `INSERT INTO scope_resolution (binding_id, resolved_symbol_id, resolved_file_id, status, resolved_at_pass, confidence) VALUES (?, ?, ?, ?, ?, ?)`,
      ),
      exportedSymbolsStmt = db.prepare(
        `SELECT id, name, start_line, end_line FROM code_symbols WHERE file_id = ? AND name IS NOT NULL LIMIT ?`,
      ),
      markResolvedExternalStmt = db.prepare(
        `UPDATE scope_resolution SET status = 'resolved_external', resolved_at_pass = ? WHERE binding_id = ?`,
      ),
      namespaceBindings = (() => {
        for (const binding of wildcardBindings) {
          // Enumerate exported symbols from the source file
          const exportedSymbols = exportedSymbolsStmt.all(binding.source_file_id, WILDCARD_EXPANSION_CAP + 1);

          if (exportedSymbols.length > WILDCARD_EXPANSION_CAP) {
            warnings.push(
              `Wildcard import from ${binding.source_module} exceeded ${WILDCARD_EXPANSION_CAP} symbol cap`,
            );
          }

          for (const sym of exportedSymbols.slice(0, WILDCARD_EXPANSION_CAP)) {
            // Create synthetic binding
            const synthBindingId = insertBinding.run(
              repoId,
              binding.file_id,
              sym.name,
              'named_import',
              'external_file',
              binding.source_file_id,
              sym.name,
              binding.source_module || null,
              // Use the wildcard import's line range
              ...getBindingLineRange(db, binding.id),
              0,
              passNum,
            ).lastInsertRowid;

            insertResolution.run(synthBindingId, sym.id, binding.source_file_id, 'resolved_internal', passNum, 0.8);
            resolved++;
          }

          // Mark the wildcard binding itself as resolved
          markResolvedExternalStmt.run(passNum, binding.id);
          resolved++;
        }

        // ── Namespace imports (JS) ───────────────────────────

        return db
          .prepare(`
      SELECT fsb.id, fsb.file_id, fsb.name, COALESCE(fsb.source_file_id, sr.resolved_file_id) AS source_file_id, fsb.source_module
      FROM file_scope_bindings fsb
      JOIN scope_resolution sr ON sr.binding_id = fsb.id
      WHERE fsb.repo_id = ? AND fsb.kind = 'namespace_import'
        AND sr.status = 'unresolved' AND COALESCE(fsb.source_file_id, sr.resolved_file_id) IS NOT NULL
    `)
          .all(repoId);
      })();
    for (const binding of namespaceBindings) {
      const exportedSymbols = exportedSymbolsStmt.all(binding.source_file_id, WILDCARD_EXPANSION_CAP + 1);

      if (exportedSymbols.length > WILDCARD_EXPANSION_CAP) {
        warnings.push(
          `Namespace import ${binding.name} from ${binding.source_module} exceeded ${WILDCARD_EXPANSION_CAP} symbol cap`,
        );
      }

      for (const sym of exportedSymbols.slice(0, WILDCARD_EXPANSION_CAP)) {
        const qualifiedName = `${binding.name}.${sym.name}`,
          synthBindingId = insertBinding.run(
            repoId,
            binding.file_id,
            qualifiedName,
            'named_import',
            'external_file',
            binding.source_file_id,
            sym.name,
            binding.source_module || null,
            ...getBindingLineRange(db, binding.id),
            0,
            passNum,
          ).lastInsertRowid;

        insertResolution.run(synthBindingId, sym.id, binding.source_file_id, 'resolved_internal', passNum, 0.85);
        resolved++;
      }

      // Mark the namespace binding itself as resolved
      markResolvedExternalStmt.run(passNum, binding.id);
      resolved++;
    }
  });

  return { resolved, warnings };
}

// Prepared-statement cache: getBindingLineRange is called once per synthetic
// (wildcard/namespace) binding; re-preparing the same SELECT each call is waste.
const _bindingLineRangeStmts = new WeakMap();

function getBindingLineRange(db, bindingId) {
  let stmt = _bindingLineRangeStmts.get(db);
  if (!stmt) {
    stmt = db.prepare('SELECT line_start, line_end FROM file_scope_bindings WHERE id = ?');
    _bindingLineRangeStmts.set(db, stmt);
  }
  const row = stmt.get(bindingId);
  return row ? [row.line_start, row.line_end] : [0, 0];
}

/**
 * Resolve scope bindings for specific changed files (incremental reindex).
 * @param {object} db - native database handle
 * @param {number} repoId - repo ID
 * @param {number[]} changedFileIds - IDs of changed files
 * @param {number[]} deletedFileIds - IDs of deleted files
 * @returns {{ resolved: number, unresolved: number, passes: number, warnings: string[] }}
 */
function resolveScopeBindingsForFiles(db, repoId, changedFileIds, deletedFileIds) {
  const warnings = [];
  let resolved = 0,
    unresolved = 0;

  // For incremental: clean and re-resolve for changed files + their direct importers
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
    // Delete scope_resolution for changed and deleted files
    for (const fileId of [...changedFileIds, ...deletedFileIds]) {
      db.prepare(
        `DELETE FROM scope_resolution WHERE binding_id IN (SELECT id FROM file_scope_bindings WHERE file_id = ?)`,
      ).run(fileId);
    }

    // Also clean for direct importers of changed files
    const importerFileIds = new Set(),
      allFileIds = (() => {
        for (const fileId of changedFileIds) {
          const importers = db
            .prepare(`SELECT DISTINCT source_file_id FROM code_imports WHERE target_file_id = ?`)
            .all(fileId);
          for (const imp of importers) {
            importerFileIds.add(imp.source_file_id);
          }
        }

        for (const fileId of importerFileIds) {
          db.prepare(
            `DELETE FROM scope_resolution WHERE binding_id IN (SELECT id FROM file_scope_bindings WHERE file_id = ?)`,
          ).run(fileId);
        }

        // Drop pass-3 synthetic bindings (namespace/wildcard expansions); pass 3 below recreates them
        for (const fileId of [...changedFileIds, ...importerFileIds]) {
          db.prepare('DELETE FROM file_scope_bindings WHERE file_id = ? AND first_seen_pass > 0').run(fileId);
        }

        // Re-resolve for all affected files

        return [...new Set([...changedFileIds, ...importerFileIds])];
      })(),
      reexportResult = (() => {
        for (const fileId of allFileIds) {
          // Only resolve bindings for this specific file
          const bindings = db
            .prepare(`
          SELECT fsb.id, fsb.file_id, fsb.name, fsb.kind, fsb.origin, fsb.source_file_id,
                 fsb.source_name, fsb.source_module, fsb.line_start, fsb.line_end, fsb.scope_depth
          FROM file_scope_bindings fsb
          WHERE fsb.repo_id = ? AND fsb.file_id = ? AND fsb.id NOT IN (SELECT binding_id FROM scope_resolution)
        `)
            .all(repoId, fileId);

          for (const binding of bindings) {
            const status = resolveBindingDirect(db, binding, 2);
            if (status && status.startsWith('resolved')) {
              resolved++;
            } else {
              unresolved++;
            }
          }
        }

        // Run re-export resolution for all affected files

        return runReexportResolution(db, repoId, 3);
      })();
    resolved += reexportResult.resolved || 0;
    warnings.push(...reexportResult.warnings);
  });

  return {
    resolved,
    unresolved,
    passes: 3,
    warnings,
  };
}

/**
 * Resolve a single binding directly (used by incremental resolution).
 * @returns {string} the status inserted for this binding ('resolved_*' | 'unresolved')
 */
function resolveBindingDirect(db, binding, passNum) {
  const insertResolution = db.prepare(
      `INSERT INTO scope_resolution (binding_id, resolved_symbol_id, resolved_file_id, status, resolved_at_pass, confidence) VALUES (?, ?, ?, ?, ?, ?)`,
    ),
    internalTarget =
      binding.origin === 'external_package' && binding.source_module
        ? db
            .prepare(
              'SELECT target_file_id FROM code_imports WHERE source_file_id = ? AND target_module = ? AND target_file_id IS NOT NULL LIMIT 1',
            )
            .get(binding.file_id, binding.source_module)?.target_file_id
        : null;
  if (binding.origin === 'external_package' && !internalTarget) {
    insertResolution.run(binding.id, null, null, 'resolved_external', passNum, 1.0);
    return 'resolved_external';
  } else if (binding.origin === 'unresolved') {
    insertResolution.run(binding.id, null, null, 'unresolved', passNum, 0.0);
    return 'unresolved';
  } else if (binding.origin === 'external_file' || internalTarget) {
    let targetFileId = binding.source_file_id;
    if (!targetFileId) {
      targetFileId = resolveTargetFileId(db, binding);
    }
    if (targetFileId) {
      const sourceName = binding.source_name || binding.name,
        symbolRow = db
          .prepare(`SELECT id FROM code_symbols WHERE file_id = ? AND name = ? LIMIT 1`)
          .get(targetFileId, sourceName);
      if (symbolRow) {
        insertResolution.run(binding.id, symbolRow.id, targetFileId, 'resolved_internal', passNum, 1.0);
        return 'resolved_internal';
      } else {
        insertResolution.run(binding.id, null, targetFileId, 'unresolved', passNum, 0.5);
        return 'unresolved';
      }
    } else {
      insertResolution.run(binding.id, null, null, 'unresolved', passNum, 0.3);
      return 'unresolved';
    }
  } else if (binding.origin === 'local') {
    const symbolRow = db
      .prepare(`
      SELECT id FROM code_symbols
      WHERE file_id = ? AND name = ? AND start_line <= ? AND end_line >= ?
      ORDER BY (end_line - start_line) ASC
      LIMIT 1
    `)
      .get(binding.file_id, binding.name, binding.line_end, binding.line_start);
    if (symbolRow) {
      insertResolution.run(binding.id, symbolRow.id, null, 'resolved_internal', passNum, 1.0);
      return 'resolved_internal';
    } else {
      insertResolution.run(binding.id, null, null, 'unresolved', passNum, 0.2);
      return 'unresolved';
    }
  } else if (binding.origin === 'internal_package' || binding.origin === 'internal_module') {
    insertResolution.run(binding.id, null, null, 'resolved_external', passNum, 0.8);
    return 'resolved_external';
  } else if (binding.origin === 'external') {
    insertResolution.run(binding.id, null, null, 'resolved_external', passNum, 0.7);
    return 'resolved_external';
  } else {
    insertResolution.run(binding.id, null, null, 'unresolved', passNum, 0.0);
    return 'unresolved';
  }
}

module.exports = {
  resolveScopeBindings,
  resolveScopeBindingsForFiles,
};
function _getImportGraph() {
  if (!_importGraph) {
    try {
      _importGraph = require('../analysis/import-graph-impl');
    } catch {
      _importGraph = {};
    }
  }
  return _importGraph;
}
