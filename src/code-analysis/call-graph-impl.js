// Call graph extraction, callee resolution, and call hierarchy queries.

const { builtinModules } = require('module'),
  { codeParser, _requireNativeDb, CALL_GRAPH, _SKIP_CALLEE_NAMES } = require('./shared-deps'),
  { extractImportBindings, narrowToFile } = require('./import-graph-impl'),
  { extractExtendsName } = require('./relation-builder'),
  // Receivers whose calls never land in repo code, unless the file imports or declares the name itself.
  // Other receivers get a type from their syntax or declaration (receiverType); one with no readable type
  // (a parameter, a property) still resolves by name.
  GLOBAL_RECEIVERS = new Set([
    'Object',
    'Array',
    'JSON',
    'Math',
    'Promise',
    'console',
    'Reflect',
    'Number',
    'String',
    'Boolean',
    'Symbol',
    'BigInt',
    'Date',
    'RegExp',
    'Error',
    'Map',
    'Set',
    'WeakMap',
    'WeakSet',
    'Intl',
    'Atomics',
    'globalThis',
    'process',
    'Buffer',
  ]),
  NODE_BUILTINS = new Set(builtinModules),
  RECEIVER_CHAIN = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/,
  JS_FILE = /\.[cm]?[jt]sx?$/,
  TS_FILE = /\.[cm]?tsx?$/,
  // Languages where a method reaches itself only through this/self/Self or its class name.
  EXPLICIT_SELF_FILE = /\.(?:[cm]?[jt]sx?|py|rs)$/,
  SELF_RECEIVERS = new Set(['this', 'self', 'Self', 'cls']),
  // Methods whose result is a builtin value (array, string, number) whatever they are called on.
  BUILTIN_RESULT_METHODS = new Set([
    'filter',
    'map',
    'flatMap',
    'flat',
    'slice',
    'concat',
    'split',
    'sort',
    'reverse',
    'join',
    'trim',
    'trimStart',
    'trimEnd',
    'toLowerCase',
    'toUpperCase',
    'replace',
    'replaceAll',
    'padStart',
    'padEnd',
    'repeat',
    'substring',
    'toString',
    'toFixed',
    'toISOString',
    'match',
    'matchAll',
    'keys',
    'values',
    'entries',
  ]),
  BUILTIN_STATIC_CALL =
    /^(?:Object\.(?:keys|values|entries)|Array\.(?:from|of)|JSON\.(?:stringify|parse)|Promise\.(?:all|allSettled)|Math\.\w+|Number|String|parseInt|parseFloat)$/,
  BROWSER_CTORS = new Set([
    'MutationObserver',
    'IntersectionObserver',
    'ResizeObserver',
    'Image',
    'Audio',
    'FileReader',
    'XMLHttpRequest',
    'DOMParser',
    'Worker',
  ]),
  BUILTIN_TS_TYPE =
    /^(?:string|number|boolean|bigint)\b|\[\]$|^(?:Array|ReadonlyArray|Map|Set|WeakMap|WeakSet|Record|Promise|Date|RegExp)\b/,
  DECLARATOR =
    /(?:\b(?:const|let|var)\s+|[,(]\s*)(?<name>[A-Za-z_$][\w$]*)\s*(?::\s*(?<type>[^=,;()]+?))?\s*=(?![=>])/g,
  // A declarator that starts its own line after a trailing comma: `const a = x,\n  b = require('./b')`.
  CONTINUED_DECLARATOR = /^\s*(?<name>[A-Za-z_$][\w$]*)\s*(?::\s*(?<type>[^=,;()]+?))?\s*=(?![=>])/,
  FOR_OF_DECL = /\bfor\s*\(\s*(?:const|let|var)\s+(?<name>[A-Za-z_$][\w$]*)\s+(?:of|in)\b/g,
  TS_PARAM = /[(,]\s*(?<name>[A-Za-z_$][\w$]*)\s*\??\s*:\s*(?<type>[A-Za-z_$][\w$.]*(?:<[^>()]*>)?(?:\[\])?)/g,
  EXTERNAL = 'external';

// Index of the bracket matching t[i], scanning forward or back (step +1/-1); quoted text is skipped. -1 if unbalanced.
function matchingBracket(t, i, step) {
  const open = step > 0 ? '(' : ')',
    close = step > 0 ? ')' : '(';
  let depth = 0;
  for (let j = i; j >= 0 && j < t.length; j += step) {
    const ch = t[j];
    if (ch === "'" || ch === '"' || ch === '`') {
      do {
        j += step;
      } while (j >= 0 && j < t.length && t[j] !== ch);
    } else if (ch === open) {
      depth++;
    } else if (ch === close && --depth === 0) {
      return j;
    }
  }
  return -1;
}

// Text of an initializer up to its first top-level comma or semicolon.
function initializerText(line, from) {
  let depth = 0;
  for (let j = from; j < line.length; j++) {
    const ch = line[j];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = line.indexOf(ch, j + 1);
      j = end < 0 ? line.length : end;
    } else if ('([{'.includes(ch)) {
      depth++;
    } else if (')]}'.includes(ch)) {
      depth--;
    } else if ((ch === ',' || ch === ';') && depth === 0) {
      return line.slice(from, j);
    }
  }
  return line.slice(from);
}

// What an expression evaluates to, from its syntax alone: 'builtin' (a literal, or the result of a builtin-returning
// Call), { ctor }, { module } (import()/require()), { alias } (another name), or null when the syntax does not say.
function exprType(text) {
  let t = text.trim().replace(/^await\s+/, ''),
    m = null;
  while (t.startsWith('(') && matchingBracket(t, 0, 1) === t.length - 1) {
    t = t.slice(1, -1).trim();
  }
  // `null` and `undefined` say nothing: the variable is assigned its value later.
  if (/^[[\'"`\d]|^-\d|^\/[^/*]/.test(t) || /^(?:true|false)$/.test(t)) {
    return 'builtin';
  }
  if (/(?:\|\||\?\?)\s*(?:\[\]|''|""|``|\d+)$/.test(t)) {
    return 'builtin';
  }
  m = t.match(/^(?:import|require)\(\s*(?<quote>['"`])(?<spec>[^'"`]+)\k<quote>\s*\)$/);
  if (m) {
    return { module: m.groups.spec };
  }
  m = t.match(/^new\s+(?<ctor>[A-Za-z_$][\w$]*)/);
  if (m) {
    // `new X(...).y()` is y's result, not an X.
    return /\)\s*\??\.\s*[A-Za-z_$]/.test(t) ? null : { ctor: m.groups.ctor };
  }
  if (/^[A-Za-z_$][\w$]*$/.test(t)) {
    return { alias: t };
  }
  if (t.endsWith(')') && matchingBracket(t, t.length - 1, -1) > 0) {
    const head = t.slice(0, matchingBracket(t, t.length - 1, -1)).trim();
    m = head.match(/\??\.\s*(?<method>[A-Za-z_$][\w$]*)$/);
    if (BUILTIN_STATIC_CALL.test(head) || (m && BUILTIN_RESULT_METHODS.has(m.groups.method))) {
      return 'builtin';
    }
  }
  return null;
}

// A TypeScript annotation as a receiver type: 'builtin', { ctor } for a bare class name, else null.
function annotationType(annotation) {
  const a = annotation.trim(),
    m = a.match(/^(?<ctor>[A-Z][\w$]*)(?:<.*>)?$/);
  if (BUILTIN_TS_TYPE.test(a)) {
    return 'builtin';
  }
  return m ? { ctor: m.groups.ctor } : null;
}

// A module specifier that names a package rather than a file of this repo (relative, absolute or an alias).
function isPackageSpecifier(spec) {
  return !/^[./~#]|^@\//.test(spec);
}

// One-pass in-memory index of resolved scope bindings, keyed
// File_id -> name -> candidates sorted by scope_depth DESC, confidence DESC.
// Replaces the per-callee file_scope_bindings/scope_resolution JOIN+ORDER BY
// Query (a ~50µs SQL round-trip per callee attempt; ~10K attempts per full
// Index). Missing scope tables (pre-migration) yield an empty index, matching
// The previous per-call try/catch fallback to heuristics.
// JS/TS class members are properties, not lexical bindings: a bare call never names one.
function buildScopeResolutionIndex(db, repoId) {
  const index = new Map();
  try {
    const rows = db
      .prepare(
        `SELECT fsb.file_id, fsb.name, fsb.line_start, fsb.line_end, fsb.scope_depth,
       sr.resolved_symbol_id, sr.confidence
FROM file_scope_bindings fsb
JOIN scope_resolution sr ON sr.binding_id = fsb.id
WHERE fsb.repo_id = ? AND sr.status = 'resolved_internal' AND fsb.kind <> 'class_member'`,
      )
      .all(repoId);
    for (const row of rows) {
      let byName = index.get(row.file_id);
      if (!byName) {
        byName = new Map();
        index.set(row.file_id, byName);
      }
      let candidates = byName.get(row.name);
      if (!candidates) {
        candidates = [];
        byName.set(row.name, candidates);
      }
      candidates.push(row);
    }
    for (const byName of index.values()) {
      for (const candidates of byName.values()) {
        candidates.sort((a, b) => b.scope_depth - a.scope_depth || b.confidence - a.confidence);
      }
    }
  } catch {
    // Scope_resolution/file_scope_bindings may not exist yet (pre-migration)
  }
  return index;
}

function buildCallGraph(db, repoId, opts = {}) {
  const guard = _requireNativeDb(db),
    { onProgress, fileIds } = !guard ? opts : undefined;
  if (guard) {
    return guard;
  }

  // A fileIds Set rebuilds only those files' caller edges (incremental); the caller deletes their old rows.
  if (!fileIds) {
    db.prepare('DELETE FROM code_calls WHERE repo_id = ?').run(repoId);
  }

  {
    const insertStmt = db.prepare(
        `INSERT OR IGNORE INTO code_calls (repo_id, caller_symbol_id, callee_name, callee_symbol_id, confidence, line_number) VALUES (?, ?, ?, ?, ?, ?)`,
      ),
      // PERF(issue #131): file_path intentionally excluded — never dereferenced from allSymbols.
      // File paths are read from fileById.get(fileId).path. Including it wastes ~8 bytes per row
      // On V8 heap pointer slots that the hot loop never touches.
      allSymbols = db
        .prepare(
          'SELECT id, name, file_id, parent_name, kind, qualified_name, start_byte, end_byte, start_line, end_line FROM code_symbols WHERE repo_id = ?',
        )
        .all(repoId),
      // PERF(issue #137): Single-pass symbol index construction — all 7 Map indices are built
      // In one iteration over allSymbols instead of 5 separate passes. For 50K symbols (~10MB),
      // This keeps the array hot in L1/L2 cache instead of re-scanning cold memory 4 extra times.
      // Derived maps (symbolsByFileAndName, methodsByParentAndName) are populated inline.
      // Do NOT split this back into separate loops — the cache behavior matters at scale.
      symbolsByName = new Map(),
      symbolsByQualified = new Map(),
      symbolsByFile = new Map(),
      symbolsByFileAndName = new Map(),
      methodsByParent = new Map(),
      methodsByParentAndName = new Map();

    for (const sym of allSymbols) {
      if (!symbolsByName.has(sym.name)) {
        symbolsByName.set(sym.name, []);
      }
      symbolsByName.get(sym.name).push(sym);

      if (sym.qualified_name && sym.qualified_name !== sym.name) {
        if (!symbolsByQualified.has(sym.qualified_name)) {
          symbolsByQualified.set(sym.qualified_name, []);
        }
        symbolsByQualified.get(sym.qualified_name).push(sym);
      }

      if (!symbolsByFile.has(sym.file_id)) {
        symbolsByFile.set(sym.file_id, []);
      }
      symbolsByFile.get(sym.file_id).push(sym);

      if (!symbolsByFileAndName.has(sym.file_id)) {
        symbolsByFileAndName.set(sym.file_id, new Map());
      }
      const fileByName = symbolsByFileAndName.get(sym.file_id);
      if (!fileByName.has(sym.name)) {
        fileByName.set(sym.name, []);
      }
      fileByName.get(sym.name).push(sym);

      if (sym.parent_name) {
        if (!methodsByParent.has(sym.parent_name)) {
          methodsByParent.set(sym.parent_name, []);
          methodsByParentAndName.set(sym.parent_name, new Map());
        }
        methodsByParent.get(sym.parent_name).push(sym);
        const parentByName = methodsByParentAndName.get(sym.parent_name);
        if (!parentByName.has(sym.name)) {
          parentByName.set(sym.name, []);
        }
        parentByName.get(sym.name).push(sym);
      }
    }

    {
      const fileRows = db.prepare('SELECT id, path, size_bytes FROM code_files WHERE repo_id = ?').all(repoId),
        fileById = new Map(),
        contentStmt = (() => {
          for (const f of fileRows) {
            fileById.set(f.id, f);
          }

          return db.prepare('SELECT content FROM code_files WHERE id = ?');
        })(),
        fileImportsCache = {},
        fileBindingsCache = {},
        fileDeclsCache = {},
        superclassCache = new Map();
      let signatureStmt = null,
        totalCalls = 0,
        processedFiles = 0;

      // PERF(issue #134): Pre-allocated result for resolveCallee — avoids creating a new object
      // Per call in the hot path. resolveCallee writes directly into _rr; callers read from it
      // After the call. Do NOT change resolveCallee to return a new object; the per-call
      // Allocation overhead is significant at hundreds of thousands of invocations.
      {
        const _rr = { calleeSymbolId: null, confidence: 0 },
          // ── Scope-aware resolution index (v10) ────────────────────
          scopeIndex = buildScopeResolutionIndex(db, repoId),
          pendingEdges = [],
          totalFiles = fileIds ? fileIds.size : symbolsByFile.size;

        // Keep original resolveCallee as heuristic fallback
        function resolveCalleeHeuristic(calleeName, callerSym, receiver, fileContent, callLine) {
          _rr.calleeSymbolId = null;
          _rr.confidence = 0.5;

          const bindings = getFileBindings(callerSym.file_id, fileContent),
            bindingMatch = bindings.find((b) => b.localName === calleeName && !b.isReExport);
          // `Object.keys()`, `path.join()`: no repo symbol is the callee, whatever shares its name.
          if (receiver && RECEIVER_CHAIN.test(receiver)) {
            const root = receiver.split('.')[0],
              rootBinding = bindings.find((b) => b.localName === root && !b.isReExport);
            if (
              rootBinding
                ? rootBinding.modulePath.startsWith('node:') || NODE_BUILTINS.has(rootBinding.modulePath)
                : GLOBAL_RECEIVERS.has(root) && !getFileSymbol(callerSym.file_id, root)
            ) {
              return;
            }
          }
          // `super.x()` is a superclass method or unresolved, never a same-named import or same-file symbol.
          if (receiver === 'super') {
            const classSym =
                callerSym.kind === 'class'
                  ? callerSym
                  : (symbolsByFileAndName.get(callerSym.file_id)?.get(callerSym.parent_name) || []).find(
                      (s) => s.kind === 'class',
                    ),
              base = classSym && superclassOf(classSym);
            if (base) {
              resolveMethod(base, calleeName);
            }
            return;
          }
          if (receiver && receiver !== 'this') {
            const type = receiverType(receiver, callerSym, callLine, fileContent, bindings);
            if (type === EXTERNAL) {
              return;
            }
            if (type?.classSym) {
              resolveMethod(type.classSym, calleeName);
              return;
            }
            if (type?.fileId) {
              const matchSym = (symbolsByFileAndName.get(type.fileId)?.get(calleeName) || []).find(
                (s) => !s.parent_name,
              );
              if (matchSym) {
                _rr.calleeSymbolId = matchSym.id;
                _rr.confidence = 0.95;
                return;
              }
            }
          }
          if (bindingMatch) {
            const originalName = bindingMatch.originalName;
            if (bindingMatch.target_file_id) {
              if (originalName === '*' || originalName === 'default') {
                const matchSym = getFileSymbol(bindingMatch.target_file_id, calleeName);
                if (matchSym) {
                  _rr.calleeSymbolId = matchSym.id;
                  _rr.confidence = 1.0;
                  return;
                }
              } else {
                const matchSym = getFileSymbol(bindingMatch.target_file_id, originalName);
                if (matchSym) {
                  _rr.calleeSymbolId = matchSym.id;
                  _rr.confidence = 1.0;
                  return;
                }
              }
            }
          }

          if (receiver === 'this' && callerSym.parent_name) {
            const qualifiedName = `${callerSym.parent_name}.${calleeName}`,
              qualifiedMatches = symbolsByQualified.get(qualifiedName);
            if (qualifiedMatches && qualifiedMatches.length === 1) {
              _rr.calleeSymbolId = qualifiedMatches[0].id;
              _rr.confidence = 0.95;
              return;
            }
            if (qualifiedMatches && qualifiedMatches.length > 1) {
              const sameFile = qualifiedMatches.find((m) => m.file_id === callerSym.file_id);
              if (sameFile) {
                _rr.calleeSymbolId = sameFile.id;
                _rr.confidence = 0.9;
                return;
              }
            }
          }

          if (receiver && receiver !== 'this' && receiver !== 'super') {
            const binding = bindings.find((b) => b.localName === receiver && !b.isReExport),
              qualifiedName = `${receiver}.${calleeName}`,
              qualifiedMatches = symbolsByQualified.get(qualifiedName);
            if (binding && binding.target_file_id) {
              if (binding.originalName === '*') {
                const matchSym = getFileSymbol(binding.target_file_id, calleeName, 'function');
                if (matchSym) {
                  _rr.calleeSymbolId = matchSym.id;
                  _rr.confidence = 0.95;
                  return;
                }
              }
              const resolvedName = binding.originalName === 'default' ? receiver : binding.originalName,
                classSym = getFileSymbol(binding.target_file_id, resolvedName, 'class');
              if (classSym) {
                const parentMethods = methodsByParentAndName.get(resolvedName),
                  methodSym = parentMethods ? parentMethods.get(calleeName)?.[0] || null : null;
                if (methodSym) {
                  _rr.calleeSymbolId = methodSym.id;
                  _rr.confidence = 0.9;
                  return;
                }
              }
            }

            if (qualifiedMatches && qualifiedMatches.length === 1) {
              _rr.calleeSymbolId = qualifiedMatches[0].id;
              _rr.confidence = 0.85;
              return;
            }
          }

          {
            const fileImports = getFileImports(callerSym.file_id);
            for (const imp of fileImports) {
              const matchSym = getFileSymbol(imp.target_file_id, calleeName);
              if (matchSym) {
                _rr.calleeSymbolId = matchSym.id;
                _rr.confidence = 0.8;
                break;
              }
            }

            if (!_rr.calleeSymbolId) {
              const sameFile = getFileSymbol(callerSym.file_id, calleeName);
              if (sameFile) {
                _rr.calleeSymbolId = sameFile.id;
                _rr.confidence = 0.9;
              }
            }

            if (!_rr.calleeSymbolId) {
              const matches = symbolsByName.get(calleeName);
              if (matches && matches.length === 1) {
                _rr.calleeSymbolId = matches[0].id;
                _rr.confidence = 0.7;
              }
            }
          }
        }

        /**
         * Scope-aware callee resolution (v10):
         * Primary: look up in scope_resolution tables, prefer innermost scope.
         * Fallback: existing heuristic cascade for cases not covered by scope tables.
         */
        // `push() { this.items.push(x) }`, `const push = (d) => queue.push(d)` and `open() { Connection::open() }`
        // Call some other push or open. Only a function reaches itself by a bare call: methods and object
        // Properties are not lexical bindings. shortcut: drops `module.exports.f()` inside f, rare in practice.
        function resolveCallee(calleeName, callerSym, receiver, fileContent, callLine) {
          lookupCallee(calleeName, callerSym, receiver, fileContent, callLine);
          if (
            _rr.calleeSymbolId === callerSym.id &&
            !SELF_RECEIVERS.has(receiver) &&
            (receiver ? receiver !== callerSym.parent_name : callerSym.parent_name || callerSym.kind === 'method') &&
            EXPLICIT_SELF_FILE.test(fileById.get(callerSym.file_id)?.path || '')
          ) {
            // `popupHTML: (code) => popupHTML(code)` calls the file's function popupHTML.
            const other =
              !receiver &&
              (symbolsByFileAndName.get(callerSym.file_id)?.get(calleeName) || []).find(
                (s) => s.id !== callerSym.id && !s.parent_name && s.kind !== 'method',
              );
            _rr.calleeSymbolId = other ? other.id : null;
            _rr.confidence = other ? 0.9 : 0.5;
          }
        }

        function lookupCallee(calleeName, callerSym, receiver, fileContent, callLine) {
          _rr.calleeSymbolId = null;
          _rr.confidence = 0.5;

          // Primary: scope-aware lookup (in-memory index; same precedence as
          // The former per-callee SQL: scope_depth DESC, then confidence DESC,
          // First candidate whose [line_start, line_end] contains the caller line)
          // Only a bare call names a binding: `obj.get()` is not a call to a `get` declared or imported in the file.
          const byName = receiver ? null : scopeIndex.get(callerSym.file_id);
          if (byName) {
            const candidates = byName.get(calleeName);
            if (candidates) {
              const line = callerSym.start_line;
              for (const candidate of candidates) {
                // A module-level binding (an import, a top-level declaration) is stored with its own line range,
                // But it is visible on every line of the file. Inner bindings come first, so they still win.
                if (candidate.scope_depth === 0 || (candidate.line_start <= line && candidate.line_end >= line)) {
                  _rr.calleeSymbolId = candidate.resolved_symbol_id;
                  _rr.confidence = candidate.confidence;
                  return;
                }
              }
            }
          }

          // Fallback: heuristic cascade
          resolveCalleeHeuristic(calleeName, callerSym, receiver, fileContent, callLine);
        }

        // oxlint-disable-next-line no-unused-vars
        function findEnclosingSymbol(line, fileSymbols) {
          for (const sym of fileSymbols) {
            if (line >= sym.start_line && line <= sym.end_line) {
              return sym;
            }
          }
          return null;
        }

        function processRegexFallback(sym, fileContent) {
          if (sym.end_byte <= sym.start_byte) {
            return;
          }
          // Positions are UTF-16 string indices, not bytes (#387).
          const body = fileContent.slice(sym.start_byte, sym.end_byte),
            seen = !(!body || body.length < 2) ? new Set() : undefined,
            callPatterns = !(!body || body.length < 2)
              ? [
                  /\b([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g,
                  /\.([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g,
                  /\bnew\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g,
                ]
              : undefined;
          if (!body || body.length < 2) {
            return;
          }

          for (const pattern of callPatterns) {
            let match;
            pattern.lastIndex = 0;
            while ((match = pattern.exec(body)) !== null) {
              const calleeName = match[1];
              if (_SKIP_CALLEE_NAMES.has(calleeName)) {
                // oxlint-disable-next-line no-continue
                continue;
              }
              if (seen.has(calleeName)) {
                // oxlint-disable-next-line no-continue
                continue;
              }
              seen.add(calleeName);

              resolveCallee(calleeName, sym, null, fileContent);
              {
                const lineNum = sym.start_line + body.substring(0, match.index).split('\n').length - 1;
                pendingEdges.push([repoId, sym.id, calleeName, _rr.calleeSymbolId, _rr.confidence, lineNum]);
                totalCalls++;
              }
            }
          }
        }

        for (const [fileId, fileSymbols] of symbolsByFile) {
          if (fileIds && !fileIds.has(fileId)) {
            // oxlint-disable-next-line no-continue
            continue;
          }
          const meta = fileById.get(fileId);
          if (!meta) {
            processedFiles++;
            // oxlint-disable-next-line no-continue
            continue;
          }

          {
            const contentRow = contentStmt.get(fileId);
            if (!contentRow || !contentRow.content) {
              processedFiles++;
              // oxlint-disable-next-line no-continue
              continue;
            }

            {
              const fileContent = contentRow.content,
                filePath = meta.path,
                fileSize = fileContent.length;

              // An empty result from a ready parser means "no calls"; the regex fallback would
              // Only match the function's own declaration and record a fake self-call. That also
              // Holds for languages without a callee grammar (bash, css, json, yaml, sql).
              let fileCallees = [],
                parsed = false;
              if (fileSize <= CALL_GRAPH.MAX_FILE_CONTENT_BYTES) {
                try {
                  const extractFn = codeParser.extractCalleesFromContent || codeParser.extractCallees;
                  fileCallees = extractFn(filePath, fileContent);
                  parsed = codeParser.isReady();
                } catch {
                  fileCallees = [];
                }
              }

              if (fileCallees.length > 0) {
                const calleeByLine = new Map(),
                  _seen = (() => {
                    for (const c of fileCallees) {
                      if (!calleeByLine.has(c.line)) {
                        calleeByLine.set(c.line, []);
                      }
                      calleeByLine.get(c.line).push(c);
                    }

                    return new Set();
                  })();
                for (const sym of fileSymbols) {
                  _seen.clear();
                  for (let line = sym.start_line; line <= sym.end_line; line++) {
                    const lineCallees = calleeByLine.get(line);
                    if (!lineCallees) {
                      // oxlint-disable-next-line no-continue
                      continue;
                    }
                    for (const c of lineCallees) {
                      if (_SKIP_CALLEE_NAMES.has(c.callee)) {
                        // oxlint-disable-next-line no-continue
                        continue;
                      }
                      const key = `${c.callee}:${c.line}`;
                      if (_seen.has(key)) {
                        // oxlint-disable-next-line no-continue
                        continue;
                      }
                      _seen.add(key);

                      resolveCallee(c.callee, sym, c.receiver || null, fileContent, c.line);
                      pendingEdges.push([repoId, sym.id, c.callee, _rr.calleeSymbolId, _rr.confidence, c.line]);
                      totalCalls++;
                    }
                  }
                }
              } else if (!parsed) {
                for (const sym of fileSymbols) {
                  processRegexFallback(sym, fileContent);
                }
              }

              processedFiles++;
              if (onProgress && processedFiles % CALL_GRAPH.PROGRESS_INTERVAL_FILES === 0) {
                onProgress({ filesProcessed: processedFiles, totalFiles, callsFound: totalCalls });
              }
            }
          }
        }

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
            for (const edge of pendingEdges) {
              insertStmt.run(edge[0], edge[1], edge[2], edge[3], edge[4], edge[5]);
            }
          });

          return { success: true, calls: totalCalls };
        }
        // The repo class a class extends, read from its signature as the extends relation reads it: same file, else unique.
        function superclassOf(classSym) {
          if (!superclassCache.has(classSym.id)) {
            signatureStmt ||= db.prepare('SELECT signature, language FROM code_symbols WHERE id = ?');
            const row = signatureStmt.get(classSym.id),
              base = row && extractExtendsName(row.signature, row.language),
              candidates = base ? (symbolsByName.get(base) || []).filter((s) => s.kind === 'class') : [];
            superclassCache.set(
              classSym.id,
              candidates.find((s) => s.file_id === classSym.file_id) ||
                (candidates.length === 1 ? candidates[0] : null),
            );
          }
          return superclassCache.get(classSym.id);
        }

        // A method of a repo class instance: the class's own (0.9) or an ancestor's (0.85), never another same-named symbol.
        function resolveMethod(classSym, calleeName) {
          let cls = classSym;
          for (let hops = 0; cls && hops < 5; hops++) {
            const methods = methodsByParentAndName.get(cls.name)?.get(calleeName),
              methodSym =
                methods &&
                (methods.find((m) => m.file_id === cls.file_id) || (methods.length === 1 ? methods[0] : null));
            if (methodSym) {
              _rr.calleeSymbolId = methodSym.id;
              _rr.confidence = hops ? 0.85 : 0.9;
              return;
            }
            cls = superclassOf(cls);
          }
        }

        // Name -> declarations in line order ({ line, type, moduleLevel }) for a JS/TS file: `const|let|var x = ...`,
        // Defaulted parameters, for-of variables (type unknown), and annotated TS parameters with a usable type.
        function getFileDecls(fileId, fileContent, isTs) {
          if (fileDeclsCache[fileId]) {
            return fileDeclsCache[fileId];
          }
          const decls = new Map(),
            fileSymbols = symbolsByFile.get(fileId) || [],
            lines = fileContent.split('\n'),
            add = (name, lineNo, type) => {
              const moduleLevel = !fileSymbols.some(
                (s) => s.start_line <= lineNo && s.end_line >= lineNo && !(s.start_line === lineNo && s.name === name),
              );
              if (!decls.has(name)) {
                decls.set(name, []);
              }
              decls.get(name).push({ line: lineNo, type, moduleLevel });
            };
          for (let i = 0; i < lines.length; i++) {
            const text = lines[i],
              continued = i > 0 && lines[i - 1].trimEnd().endsWith(',') ? text.match(CONTINUED_DECLARATOR) : null;
            if (!text.includes('=') && !text.includes('for') && !(isTs && text.includes(':'))) {
              // oxlint-disable-next-line no-continue
              continue;
            }
            for (const m of continued ? [continued, ...text.matchAll(DECLARATOR)] : text.matchAll(DECLARATOR)) {
              const next = (lines[i + 1] || '').trim(),
                init = initializerText(text, m.index + m[0].length).trim() || next,
                // `const xs = items` with `.filter(...)` on the next line is not `items`.
                chained = /^\??\./.test(next) && !/[;,]$/.test(text.trimEnd());
              add(
                m.groups.name,
                i + 1,
                (isTs && m.groups.type && annotationType(m.groups.type)) || (chained ? null : exprType(init)),
              );
            }
            for (const m of text.matchAll(FOR_OF_DECL)) {
              add(m.groups.name, i + 1, null);
            }
            if (isTs) {
              for (const m of text.matchAll(TS_PARAM)) {
                const type = annotationType(m.groups.type);
                if (type) {
                  add(m.groups.name, i + 1, type);
                }
              }
            }
          }
          fileDeclsCache[fileId] = decls;
          return decls;
        }

        // The syntactic type of the nearest declaration of `name` before `line`: in the caller, else at module level.
        function declaredType(name, callerSym, line, fileContent, isTs, depth = 0) {
          const list = getFileDecls(callerSym.file_id, fileContent, isTs).get(name);
          let found = null;
          for (const d of list || []) {
            if (d.line > line) {
              break;
            }
            if (d.line >= callerSym.start_line || d.moduleLevel) {
              found = d;
            }
          }
          if (found?.type?.alias && depth < 2) {
            return found.type.alias === name
              ? null
              : declaredType(found.type.alias, callerSym, found.line, fileContent, isTs, depth + 1);
          }
          return found ? found.type : null;
        }

        // What a syntactic type means here: EXTERNAL (a builtin value, or an instance of a global or package
        // Class), { classSym } (an instance of a repo class), { fileId } (a repo module object), or null.
        function resolveType(type, callerSym, bindings) {
          const name = type?.ctor,
            imp = type?.module && getFileImports(callerSym.file_id).find((i) => i.target_module === type.module),
            binding = name && bindings.find((b) => b.localName === name && !b.isReExport),
            original =
              binding &&
              (binding.originalName === 'default' || binding.originalName === '*' ? name : binding.originalName),
            imported = binding?.target_file_id && getFileSymbol(binding.target_file_id, original, 'class'),
            local = name && !binding && getFileSymbol(callerSym.file_id, name, 'class'),
            // Browser scripts share classes through globals, not imports.
            repoClasses =
              name && !binding && !local ? (symbolsByName.get(name) || []).filter((s) => s.kind === 'class') : [];
          if (type === 'builtin') {
            return EXTERNAL;
          }
          if (type?.module) {
            if (imp) {
              return { fileId: imp.target_file_id };
            }
            return isPackageSpecifier(type.module) ? EXTERNAL : null;
          }
          if (!name) {
            return null;
          }
          if (binding) {
            if (imported) {
              return { classSym: imported };
            }
            return !binding.target_file_id && isPackageSpecifier(binding.modulePath) ? EXTERNAL : null;
          }
          if (local) {
            return { classSym: local };
          }
          if (/^[A-Z]/.test(name) && (BROWSER_CTORS.has(name) || typeof globalThis[name] === 'function')) {
            return EXTERNAL;
          }
          return repoClasses.length === 1 ? { classSym: repoClasses[0] } : null;
        }

        // The type of a receiver in a JS/TS file, from its own syntax or the declaration of its root name.
        // A member chain (`client.call`) keeps only an EXTERNAL root: nothing reached from a builtin or package
        // Value is repo code, but a property of a repo object can hold anything.
        function receiverType(receiver, callerSym, line, fileContent, bindings) {
          const filePath = fileById.get(callerSym.file_id)?.path || '',
            parts = receiver.split('.'),
            binding = bindings.find((b) => b.localName === parts[0] && !b.isReExport),
            rootType = () =>
              resolveType(
                declaredType(parts[0], callerSym, line, fileContent, TS_FILE.test(filePath)),
                callerSym,
                bindings,
              );
          if (!line || !JS_FILE.test(filePath)) {
            return null;
          }
          if (!RECEIVER_CHAIN.test(receiver)) {
            return resolveType(exprType(receiver), callerSym, bindings);
          }
          if (parts.length > 1 && parts[parts.length - 1] === 'length') {
            return EXTERNAL;
          }
          if (binding) {
            return !binding.target_file_id && isPackageSpecifier(binding.modulePath) ? EXTERNAL : null;
          }
          if (parts.length === 1) {
            return rootType();
          }
          return rootType() === EXTERNAL ? EXTERNAL : null;
        }

        function getFileSymbol(fileId, name, kind) {
          const byName = symbolsByFileAndName.get(fileId),
            matches = byName ? byName.get(name) : undefined;
          if (!byName) {
            return null;
          }
          if (!matches) {
            return null;
          }
          if (kind) {
            return matches.find((s) => s.kind === kind) || null;
          }
          return matches[0] || null;
        }
        function getFileImports(fileId) {
          if (fileImportsCache[fileId]) {
            return fileImportsCache[fileId];
          }
          const imports = db
            .prepare(
              'SELECT target_file_id, target_module FROM code_imports WHERE source_file_id = ? AND target_file_id IS NOT NULL',
            )
            .all(fileId);
          fileImportsCache[fileId] = imports;
          return imports;
        }
        function getFileBindings(fileId, fileContent) {
          if (fileBindingsCache[fileId]) {
            return fileBindingsCache[fileId];
          }
          const bindings = extractImportBindings(fileContent || ''),
            imports = getFileImports(fileId),
            importMap = new Map(),
            resolved = (() => {
              for (const imp of imports) {
                importMap.set(imp.target_module, imp.target_file_id);
              }

              return bindings.map((b) => ({
                ...b,
                target_file_id: importMap.get(b.modulePath) || null,
              }));
            })();
          fileBindingsCache[fileId] = resolved;
          return resolved;
        }
      }
    }
  }
}

function getCallHierarchy(db, repoId, opts) {
  const guard = _requireNativeDb(db),
    {
      symbol,
      symbolId: wantedId,
      file,
      direction = 'callers',
      depth = 3,
      minConfidence = 0.0,
    } = !guard ? opts : undefined;
  if (guard) {
    return guard;
  }
  if (!symbol) {
    return { error: 'Missing --symbol' };
  }

  {
    // An explicit symbolId (e.g. coding-context --file) pins one of several same-named symbols.
    const symRow = narrowToFile(
        wantedId
          ? db
              .prepare('SELECT id, name, file_path FROM code_symbols WHERE repo_id = ? AND id = ?')
              .all(repoId, wantedId)
          : db
              .prepare('SELECT id, name, file_path FROM code_symbols WHERE repo_id = ? AND name = ? ORDER BY file_path')
              .all(repoId, symbol),
        file,
      ),
      symbolId = !(symRow.length === 0) ? symRow[0].id : undefined,
      ambiguous = !(symRow.length === 0) ? symRow.length > 1 : undefined;
    if (symRow.length === 0) {
      return { error: `Symbol "${symbol}" not found${file ? ` in ${file}` : ''}` };
    }

    // If multiple matches, prefer the first one (already ordered by file_path)
    // Rather than hard-failing — callers can use --file to disambiguate

    if (direction === 'callers') {
      const rows = db
          .prepare(`
      WITH RECURSIVE upstream AS (
        SELECT cc.caller_symbol_id, cs.name, cs.file_path, 1 as depth
        FROM code_calls cc JOIN code_symbols cs ON cs.id = cc.caller_symbol_id
        WHERE cc.callee_symbol_id = ? AND cc.confidence >= ?
        UNION
        SELECT cc.caller_symbol_id, cs.name, cs.file_path, u.depth + 1
        FROM code_calls cc JOIN upstream u ON cc.callee_symbol_id = u.caller_symbol_id JOIN code_symbols cs ON cs.id = cc.caller_symbol_id
        WHERE u.depth < ? AND cc.confidence >= ?
      ) SELECT caller_symbol_id, name, file_path, MIN(depth) AS depth FROM upstream GROUP BY caller_symbol_id ORDER BY depth, name
    `)
          .all(symbolId, minConfidence, depth, minConfidence),
        result = { symbol: symRow[0].name, direction: 'callers', depth, callers: rows };
      if (ambiguous) {
        result.disambiguated = true;
        result.alternative_count = symRow.length - 1;
        result.resolved_file = symRow[0].file_path;
      }
      return result;
    }

    const rows = db
        .prepare(`
    WITH RECURSIVE downstream AS (
      SELECT cc.callee_name, cc.callee_symbol_id, cs.file_path, cc.confidence, 1 as depth
      FROM code_calls cc LEFT JOIN code_symbols cs ON cs.id = cc.callee_symbol_id
      WHERE cc.caller_symbol_id = ? AND cc.confidence >= ?
      UNION
      SELECT cc.callee_name, cc.callee_symbol_id, cs.file_path, cc.confidence, d.depth + 1
      FROM code_calls cc JOIN downstream d ON cc.caller_symbol_id = d.callee_symbol_id LEFT JOIN code_symbols cs ON cs.id = cc.callee_symbol_id
      WHERE d.depth < ? AND cc.confidence >= ?
    ) SELECT callee_name, callee_symbol_id, file_path, confidence, MIN(depth) AS depth FROM downstream
      GROUP BY callee_symbol_id, callee_name ORDER BY depth, callee_name
  `)
        .all(symbolId, minConfidence, depth, minConfidence),
      result = { symbol: symRow[0].name, direction: 'callees', depth, callees: rows };
    if (ambiguous) {
      result.disambiguated = true;
      result.alternative_count = symRow.length - 1;
      result.resolved_file = symRow[0].file_path;
    }
    return result;
  }
}

module.exports = {
  buildCallGraph,
  getCallHierarchy,
};
