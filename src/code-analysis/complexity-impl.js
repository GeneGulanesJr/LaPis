// Cyclomatic complexity computation and file outline extraction.
const path = require('path');

// oxlint-disable-next-line no-unused-vars
{
  const { _requireNativeDb, COMPLEXITY } = require('./shared-deps'),
    DECISION_PATTERNS = [
      // (?<!else\s+) excludes the `if` token in `else if` (with any whitespace —
      // Space, tab, newline, or multiple) so it's counted once by the dedicated
      // /else\s+if/ pattern below, not double-counted.
      /(?<!else\s+)if\b/g,
      /else\s+if\b/g,
      /\bfor\b/g,
      /\bwhile\b/g,
      /\bdo\b/g,
      /\bcase\b/g,
      /\bcatch\b/g,
      /\&\&/g,
      /\|\|/g,
      /\?\?/g,
    ],
    // PERF(issue #133): Ternary pattern hoisted alongside DECISION_PATTERNS for the
    // Same reason (was re-created per symbol). lastIndex is reset before its
    // .exec() loop below.
    // Excludes both `?.` (optional chaining) and `??` (nullish coalescing) from
    // counting as a ternary — without the `?` exclusion, `??` was matched here
    // (its second `?` isn't `.` or `:`) on top of the `\?\?` DECISION_PATTERNS
    // entry, double-counting every nullish-coalescing operator.
    TERNARY_RE = /\?(?:\s*[^.:?])/g;

  // Escape SQL LIKE wildcard characters.
  function _likeEscape(str) {
    return str.replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_');
  }

  // PERF(issue #133): Decision-point patterns hoisted to module scope. Previously
  // This 10-element RegExp array was re-allocated once per symbol inside
  // BuildComplexity, i.e. 10N regex allocations for N functions in the repo. The
  // Patterns carry the /g flag and lastIndex is reset before each use below, so
  // Reuse across iterations is safe (single-threaded synchronous scan).
  // Do NOT move this array back into the per-symbol loop body.

  function normalizeRepoPath(filePath, repoRoot = null) {
    const normalized = String(filePath || '')
      .replace(/\\/g, '/')
      .replace(/\/$/, '')
      .replace(/^\.\//, '');
    if (!repoRoot || !path.isAbsolute(normalized)) {
      return normalized;
    }
    {
      const relative = path.relative(repoRoot, normalized).replace(/\\/g, '/');
      return relative && !relative.startsWith('..') && relative !== '.' ? relative : normalized;
    }
  }

  function getRepoRoot(db, repoId) {
    const row = db.prepare('SELECT path FROM code_repos WHERE id = ?').get(repoId);
    return row?.path ? path.resolve(row.path) : null;
  }

  // Shared by buildComplexity (full) and buildComplexityForFiles (incremental) so both
  // Paths score a symbol identically.
  function computeComplexity(body, signature) {
    let cyclomatic = 1,
      maxDepth = 0,
      currentDepth = 0,
      inString = false,
      stringCharCode = 0,
      templateDepth = 0,
      assessment = 'high';
    // Note: optional chaining (?.) is NOT a decision point per spec
    for (const pattern of DECISION_PATTERNS) {
      pattern.lastIndex = 0;
      const m = body.match(pattern);
      if (m) {
        cyclomatic += m.length;
      }
    }
    // Ternary (?:) — count only if not followed by . (to exclude ?.)
    TERNARY_RE.lastIndex = 0;
    while (TERNARY_RE.exec(body) !== null) {
      cyclomatic++;
    }

    // PERF(issue #133): CharCode fast-path — reduces branch evaluations from 6+ per byte to
    // 1 for the common case (plain code, not in string/template). Uses integer charCodeAt
    // Instead of string boxing. body.substring() replaced with charCodeAt to avoid allocation.
    // Do NOT replace charCode checks with string comparisons; the integer path is the
    // Performance-critical fast path. Template depth tracking logic is preserved as-is.

    for (let i = 0; i < body.length; i++) {
      const code = body.charCodeAt(i);

      if (inString) {
        if (code === stringCharCode && (i === 0 || body.charCodeAt(i - 1) !== 92)) {
          inString = false;
        }
        // oxlint-disable-next-line no-continue
        continue;
      }

      if (templateDepth === 0) {
        if (code !== 34 && code !== 39 && code !== 96 && code !== 123 && code !== 125) {
          // oxlint-disable-next-line no-continue
          continue;
        }
        if (code === 34 || code === 39) {
          inString = true;
          stringCharCode = code;
          // oxlint-disable-next-line no-continue
          continue;
        }
        if (code === 96) {
          templateDepth++;
          // oxlint-disable-next-line no-continue
          continue;
        }
        if (code === 123) {
          currentDepth++;
          if (currentDepth > maxDepth) {
            maxDepth = currentDepth;
          }
          // oxlint-disable-next-line no-continue
          continue;
        }
        if (currentDepth > 0) {
          currentDepth--;
        }
        // oxlint-disable-next-line no-continue
        continue;
      }

      if (code === 96) {
        templateDepth++;
        // oxlint-disable-next-line no-continue
        continue;
      }
      if (code === 123) {
        currentDepth++;
        if (currentDepth > maxDepth) {
          maxDepth = currentDepth;
        }
      } else if (code === 125) {
        if (currentDepth > 0) {
          currentDepth--;
        }
      }
    }

    {
      const sigMatch = signature ? signature.match(/\(([^)]*)\)/) : null,
        paramCount = sigMatch ? sigMatch[1].split(',').filter((p) => p.trim()).length : 0,
        lines = body.split('\n'),
        codeLines = lines.filter((l) => l.trim() && !l.trim().startsWith('//')).length;

      if (cyclomatic <= COMPLEXITY.LOW_THRESHOLD) {
        assessment = 'low';
      } else if (cyclomatic <= COMPLEXITY.MEDIUM_THRESHOLD) {
        assessment = 'medium';
      }

      return {
        cyclomatic,
        nesting_depth: maxDepth,
        param_count: paramCount,
        lines_of_code: codeLines,
        assessment,
      };
    }
  }

  function buildComplexity(db, repoId) {
    const guard = _requireNativeDb(db);
    if (guard) {
      return guard;
    }
    db.prepare('DELETE FROM symbol_complexity WHERE symbol_id IN (SELECT id FROM code_symbols WHERE repo_id = ?)').run(
      repoId,
    );

    const insertStmt = db.prepare(
        `INSERT OR REPLACE INTO symbol_complexity (symbol_id, cyclomatic, nesting_depth, param_count, lines_of_code, assessment) VALUES (?, ?, ?, ?, ?, ?)`,
      ),
      // PERF: load file contents once per file and join in memory. The previous
      // JOIN re-delivered cf.content for every function/method row (~15MB of
      // Duplicated string material for ~1.2K symbols here) and forced a full
      // UTF-8 re-encode of the whole file per symbol. Symbols whose file row is
      // Missing are skipped exactly like the old INNER JOIN did.
      fileContents = new Map(
        db
          .prepare('SELECT id, content FROM code_files WHERE repo_id = ?')
          .all(repoId)
          .map((row) => [row.id, row.content]),
      ),
      fileBuffers = new Map(),
      symbols = db
        .prepare(`
    SELECT cs.id, cs.name, cs.file_id, cs.start_byte, cs.end_byte, cs.start_line, cs.end_line, cs.signature
    FROM code_symbols cs WHERE cs.repo_id = ? AND cs.kind IN ('function', 'method')
  `)
        .all(repoId);

    let count = 0;
    for (const sym of symbols) {
      const fileContent = fileContents.get(sym.file_id);
      if (!fileContent || sym.end_byte <= sym.start_byte) {
        // oxlint-disable-next-line no-continue
        continue;
      }
      let fileBuf = fileBuffers.get(sym.file_id);
      if (!fileBuf) {
        fileBuf = Buffer.from(fileContent, 'utf-8');
        fileBuffers.set(sym.file_id, fileBuf);
      }
      const body = fileBuf.toString('utf-8', sym.start_byte, sym.end_byte);
      if (!body) {
        // oxlint-disable-next-line no-continue
        continue;
      }

      const c = computeComplexity(body, sym.signature);
      insertStmt.run(sym.id, c.cyclomatic, c.nesting_depth, c.param_count, c.lines_of_code, c.assessment);
      count++;
    }

    return { success: true, symbols: count };
  }

  function getComplexity(db, repoId, symbolId) {
    const guard = _requireNativeDb(db);
    if (guard) {
      return guard;
    }
    if (symbolId) {
      const row = db
        .prepare(
          'SELECT sc.*, cs.name, cs.file_path FROM symbol_complexity sc JOIN code_symbols cs ON cs.id = sc.symbol_id WHERE sc.symbol_id = ?',
        )
        .get(symbolId);
      if (!row) {
        return { error: 'Complexity not computed' };
      }
      return row;
    }
    return db
      .prepare(
        'SELECT sc.*, cs.name, cs.file_path FROM symbol_complexity sc JOIN code_symbols cs ON cs.id = sc.symbol_id WHERE cs.repo_id = ? ORDER BY sc.cyclomatic DESC',
      )
      .all(repoId);
  }

  // ══════════════════════════════════════════════════════════
  // FILE OUTLINE
  // ══════════════════════════════════════════════════════════

  // Directory outline listing size: config.search.outline_files (100 by
  // default, was a hard-coded 25); `truncated` still marks a cut listing.
  function _outlineFiles() {
    const n = (require('../../config').getConfig().search || {}).outline_files;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 100;
  }

  function getFileOutline(db, repoId, filePath) {
    const guard = _requireNativeDb(db);
    if (guard) {
      return guard;
    }
    const repoRoot = getRepoRoot(db, repoId),
      normalizedPath = normalizeRepoPath(filePath, repoRoot),
      allFiles = db.prepare('SELECT id, path FROM code_files WHERE repo_id = ? ORDER BY path').all(repoId),
      filesWithRelativePath = allFiles.map((row) => ({
        ...row,
        relative_path: normalizeRepoPath(row.path, repoRoot),
      })),
      directoryMatches = filesWithRelativePath
        .filter((row) => row.relative_path.startsWith(`${normalizedPath}/`))
        .sort((a, b) => a.relative_path.localeCompare(b.relative_path));
    if (directoryMatches.length > 1) {
      const visibleMatches = directoryMatches.slice(0, _outlineFiles());
      return {
        file: filePath,
        directory: true,
        files: visibleMatches.map((row) => row.relative_path),
        total_files: directoryMatches.length,
        truncated: directoryMatches.length > visibleMatches.length,
        message: `Path "${filePath}" matches ${directoryMatches.length} files. Refine --file to a specific file for symbols.`,
      };
    }

    const exactFile =
        filesWithRelativePath.find((row) => row.path === filePath || row.relative_path === normalizedPath) || null,
      suffixFile = exactFile
        ? null
        : filesWithRelativePath.find((row) => row.relative_path.endsWith(`/${normalizedPath}`)),
      fileRow = exactFile || suffixFile;
    if (!fileRow) {
      // Suggest available files that partially match
      const basename = normalizedPath.split('/').pop(),
        suggestions = filesWithRelativePath
          .filter((row) => row.relative_path.includes(basename))
          .sort((a, b) => a.relative_path.localeCompare(b.relative_path))
          .slice(0, 20),
        totalFiles = allFiles.length;
      if (suggestions.length) {
        return {
          file: filePath,
          classes: [],
          standalone: [],
          not_found: true,
          message: `File not found: "${filePath}". Did you mean one of these?`,
          suggestions: suggestions.map((s) => s.relative_path),
          total_files_in_repo: totalFiles,
          hint: `Files are resolved relative to the repo root. List all files with: memory-store.js outline --repo <repo> (no --file)`,
        };
      }
      return {
        file: filePath,
        classes: [],
        standalone: [],
        not_found: true,
        message: `File not found: "${filePath}" in repo. ${totalFiles} files indexed.`,
        total_files_in_repo: totalFiles,
        hint: `Use --file with a path relative to the repo root.`,
      };
    }

    const symbols = db
        .prepare(`
    SELECT cs.id, cs.name, cs.kind, cs.start_line, cs.end_line, cs.signature, cs.qualified_name, cs.parent_name,
           sc.cyclomatic, sc.assessment
    FROM code_symbols cs LEFT JOIN symbol_complexity sc ON sc.symbol_id = cs.id
    WHERE cs.repo_id = ? AND (cs.file_id = ? OR cs.file_path = ? OR cs.file_path LIKE ? ESCAPE '!')
    ORDER BY cs.start_line
  `)
        .all(repoId, fileRow.id, fileRow.path, `%/${_likeEscape(fileRow.path)}`),
      classes = [],
      standalone = [];
    for (const sym of symbols) {
      if (sym.parent_name) {
        let cls = classes.find((c) => c.name === sym.parent_name);
        if (!cls) {
          cls = { name: sym.parent_name, methods: [] };
          classes.push(cls);
        }
        cls.methods.push(sym);
      } else {
        standalone.push(sym);
      }
    }

    return { file: fileRow.relative_path || fileRow.path, classes, standalone };
  }

  module.exports = { buildComplexity, computeComplexity, getComplexity, getFileOutline, DECISION_PATTERNS };
}
