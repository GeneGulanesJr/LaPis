// Signal chain tracing, layer violation detection, class hierarchy.

const { path, codeParser, _requireNativeDb } = require('./shared-deps'),
  JS_FILE = /\.[cm]?[jt]sx?$/,
  ROUTE_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'all', 'use']),
  // A file without such a text has no route, so it is not parsed.
  ROUTE_TEXT = /\.(?:get|post|put|delete|patch|head|options|all|use|route)\s*\(\s*['"`][/*$]/,
  // What the app or router was made with: `express()`, `require('express').Router()`, `new Hono<Env>()`
  ROUTER_FACTORY =
    /^(?:new\s+)?(?:(?:[\w$]+|require\([^)]*\))\.)?(?:express|Router|[fF]astify|Hono|Koa|polka)\s*(?:<[^()]*>)?\(/,
  // One that comes in as a parameter, an import or a field goes by its name; `axios` and `cache` have a `get` too.
  ROUTER_NAME = /^(?:app|router|server|fastify)$|(?:App|Router|Server)$/,
  FUNCTION_NODES = new Set(['arrow_function', 'function_expression', 'generator_function']),
  VALUE_NODES = new Set(['object', 'string', 'template_string', 'number', 'true', 'false', 'null', 'undefined']),
  _CLI_PATTERNS = [/@click\.command\s*\(/g, /@app\.route\s*\(\s*['"\`]([^'"\`]+)['"\`]/g];

// The routes a JavaScript or TypeScript file registers: `app.get('/x', h)`, `router.post('/x', auth, h)`,
// `router.route('/x').get(h)`. A handler is the names it may go by (`h`, `users.list`); one that is written inline also
// Has the names it calls.
function findRoutes(filePath, content) {
  const { tree } = codeParser.parseTree(filePath, content) || {},
    madeWith = new Map(), // Variable → the source of its value
    routes = [];
  for (const node of tree?.rootNode.descendantsOfType(['variable_declarator', 'call_expression']) || []) {
    if (node.type === 'variable_declarator') {
      madeWith.set(node.childForFieldName('name').text, node.childForFieldName('value')?.text || '');
    } else {
      addRoute(node);
    }
  }
  tree?.delete();
  // A chain (`route('/x').get(a).post(b)`) is nested the other way round.
  return routes.sort((a, b) => a.position - b.position);

  function argumentsOf(call) {
    return (call.childForFieldName('arguments')?.namedChildren || []).filter((n) => n.type !== 'comment');
  }

  function memberOf(call) {
    const callee = call.type === 'call_expression' ? call.childForFieldName('function') : null;
    return callee?.type === 'member_expression'
      ? { object: callee.childForFieldName('object'), property: callee.childForFieldName('property') }
      : null;
  }

  function addRoute(call) {
    const own = memberOf(call),
      args = argumentsOf(call);
    if (!own || !ROUTE_METHODS.has(own.property.text)) {
      return;
    }
    let router = own.object;
    for (let left = memberOf(router); left; left = memberOf(router)) {
      if (left.property.text === 'route') {
        args.unshift(argumentsOf(router)[0]);
      } else if (!ROUTE_METHODS.has(left.property.text)) {
        break;
      }
      router = left.object;
    }
    const [pathNode, ...handlers] = args,
      routePath = ['string', 'template_string'].includes(pathNode?.type) ? pathNode.text.slice(1, -1) : '',
      last = handlers[handlers.length - 1];
    if (
      /^(?:[/*]|\$\{)/.test(routePath) &&
      last &&
      !VALUE_NODES.has(last.type) &&
      (ROUTER_FACTORY.test(router.text) ||
        ROUTER_FACTORY.test(madeWith.get(router.text) || '') ||
        ROUTER_NAME.test(router.text.split('.').pop()))
    ) {
      routes.push({
        method: own.property.text.toUpperCase(),
        path: routePath,
        line: own.property.startPosition.row + 1,
        position: own.property.startIndex,
        handlers: handlers.map(readHandler),
      });
    }
  }

  function readHandler(node) {
    if (FUNCTION_NODES.has(node.type)) {
      return {
        names: [node.childForFieldName('name')?.text],
        callees: node
          .descendantsOfType(['call_expression', 'new_expression'])
          .map((c) => (c.childForFieldName('function') || c.childForFieldName('constructor')).text),
      };
    }
    if (node.type === 'call_expression') {
      const member = memberOf(node),
        inner = argumentsOf(node).filter((n) => !VALUE_NODES.has(n.type)),
        wrapped = inner.length > 0 ? readHandler(inner[inner.length - 1]) : null;
      if (member?.property.text === 'bind') {
        return readHandler(member.object);
      }
      // `asyncHandler(list)` runs `list`, but `createHandler(options)` makes the handler: the one that is a function.
      return wrapped?.callees
        ? wrapped
        : { names: [...(wrapped?.names || []), node.childForFieldName('function').text] };
    }
    return { names: [node.text] };
  }
}

// Which symbol a name stands for in a file (`list`, `users.list`, `this.list`), by the scope bindings of the index.
function symbolFinder(db, repoId) {
  const bindingStmt = db.prepare(
      // Through the join, a symbol that an incremental run replaced reads as unknown.
      `SELECT s.id AS symbolId, sr.resolved_file_id AS fileId
       FROM file_scope_bindings b JOIN scope_resolution sr ON sr.binding_id = b.id
       LEFT JOIN code_symbols s ON s.id = sr.resolved_symbol_id
       WHERE b.file_id = ? AND b.name = ? AND b.scope_depth = 0 LIMIT 1`,
    ),
    inFileStmt = db.prepare('SELECT id FROM code_symbols WHERE file_id = ? AND name = ? LIMIT 1'),
    inRepoStmt = db.prepare(
      "SELECT id FROM code_symbols WHERE repo_id = ? AND name = ? AND kind IN ('function', 'method') LIMIT 2",
    );
  // `anywhere` also takes a function whose name is unique in the repo, for a handler on an object of unknown type.
  return (fileId, text, anywhere) => {
    const parts = text.split(/\??\./),
      name = parts[parts.length - 1],
      binding = parts.every((part) => /^[\p{L}\p{N}_$]+$/u.test(part)) ? bindingStmt.get(fileId, parts[0]) : null;
    let id = parts.length === 1 ? binding?.symbolId : null;
    // `users.list` with `users = require('./users')`: the binding knows the file, the symbol is in there.
    if (!id && (parts.length === 1 || binding || (parts[0] === 'this' && parts.length === 2))) {
      id = inFileStmt.get(binding?.fileId || fileId, name)?.id;
    }
    const sameName = !id && anywhere ? inRepoStmt.all(repoId, name) : [];
    return id || (sameName.length === 1 ? sameName[0].id : null);
  };
}

function getClassHierarchy(db, repoId, opts = {}) {
  const guard = _requireNativeDb(db),
    className = !guard ? opts.class || opts.symbol : undefined,
    direction = !guard ? opts.direction || 'both' : undefined;
  if (guard) {
    return guard;
  }
  // 'ancestors', 'descendants', 'both'

  if (!className) {
    return { error: 'Class name required. Pass --class or --symbol.' };
  }

  // Find the symbol
  const sym = db
      .prepare('SELECT id, name, kind, file_path, parent_name FROM code_symbols WHERE repo_id = ? AND name = ?')
      .get(repoId, className),
    result = sym
      ? { name: sym.name, kind: sym.kind, file_path: sym.file_path, parent_name: sym.parent_name }
      : undefined;
  if (!sym) {
    return { error: `Symbol "${className}" not found in repo.` };
  }

  // Ancestors: walk parent_name chain upward
  if (direction === 'ancestors' || direction === 'both') {
    const ancestors = [],
      visited = new Set();
    let current = sym;

    while (current.parent_name && !visited.has(current.parent_name)) {
      visited.add(current.parent_name);
      const parent = db
        .prepare('SELECT id, name, kind, file_path, parent_name FROM code_symbols WHERE repo_id = ? AND name = ?')
        .get(repoId, current.parent_name);
      if (!parent) {
        break;
      }
      ancestors.push({ name: parent.name, kind: parent.kind, file_path: parent.file_path });
      current = parent;
    }
    result.ancestors = ancestors;
  }

  // Descendants: find symbols whose parent_name matches this class
  if (direction === 'descendants' || direction === 'both') {
    const descendants = db
      .prepare(`
      SELECT name, kind, file_path, parent_name FROM code_symbols
      WHERE repo_id = ? AND parent_name = ?
      ORDER BY kind, name
    `)
      .all(repoId, className);
    result.descendants = descendants;
  }

  return result;
}

function getSignalChains(db, repoId, opts = {}) {
  const guard = _requireNativeDb(db);
  if (guard) {
    return guard;
  }
  {
    const kind = opts.kind || null, // 'http', 'cli', or null for all
      symbol = opts.symbol || null,
      maxDepth = opts.maxDepth || 5,
      // Get all symbols with their signatures
      symbols = db
        .prepare('SELECT id, name, kind, file_path, signature, start_line FROM code_symbols WHERE repo_id = ?')
        .all(repoId),
      // Build call graph for tracing
      calls = db
        .prepare('SELECT caller_symbol_id, callee_name, callee_symbol_id FROM code_calls WHERE repo_id = ?')
        .all(repoId),
      callGraph = new Map(); // Caller_id → [{callee_id, callee_name}]
    for (const c of calls) {
      if (!callGraph.has(c.caller_symbol_id)) {
        callGraph.set(c.caller_symbol_id, []);
      }
      callGraph.get(c.caller_symbol_id).push({ callee_id: c.callee_symbol_id, callee_name: c.callee_name });
    }

    {
      const symbolMap = new Map(symbols.map((s) => [s.id, s])),
        gateways = [];

      // HTTP detection: route registrations are statements, not symbols, so they are read from the indexed files
      if (!kind || kind === 'http') {
        if (!codeParser.isReady()) {
          return { error: 'signal-chains reads routes with the tree-sitter parser, which is not loaded' };
        }
        const findSymbol = symbolFinder(db, repoId),
          routes = [];
        for (const file of db.prepare('SELECT id, path, content FROM code_files WHERE repo_id = ?').iterate(repoId)) {
          if (JS_FILE.test(file.path) && ROUTE_TEXT.test(file.content)) {
            routes.push(
              ...findRoutes(file.path, file.content).map((r) => ({ ...r, fileId: file.id, file: file.path })),
            );
          }
        }
        for (const { method, path: routePath, line, handlers, fileId, file } of routes) {
          const runs = handlers.map(({ names, callees }) => {
              const found = (callees || names).map((n) => findSymbol(fileId, n, !callees)).filter(Boolean),
                isFunction = (id) => ['function', 'method'].includes(symbolMap.get(id).kind);
              return callees ? found : [found.find(isFunction) || found[0]].filter(Boolean);
            }),
            last = handlers[handlers.length - 1],
            symbolId = last.callees ? null : runs[runs.length - 1][0] || null,
            gateway = {
              symbol_id: symbolId,
              name: symbolMap.get(symbolId)?.name || last.names[0] || `${method} ${routePath}`,
              kind: 'http',
              method,
              path: routePath,
              file_path: file,
              line,
            };
          gateways.push(gateway);
          // The gateway is a node of the graph itself: it runs its middlewares and what an inline handler calls.
          callGraph.set(
            gateway,
            [...runs.pop(), ...runs.flat()].map((id) => ({ callee_id: id, callee_name: symbolMap.get(id).name })),
          );
        }
      }

      for (const sym of symbols) {
        if (!sym.signature) {
          // oxlint-disable-next-line no-continue
          continue;
        }
        const sig = sym.signature;

        // CLI detection
        if (!kind || kind === 'cli') {
          for (const pat of _CLI_PATTERNS) {
            pat.lastIndex = 0;
            const match = pat.exec(sig);
            if (match) {
              const routePath = match[1] || sym.name;
              gateways.push({
                symbol_id: sym.id,
                name: sym.name,
                kind: 'cli',
                method: 'CLI',
                path: routePath,
                file_path: sym.file_path,
                line: sym.start_line,
              });
              break;
            }
          }
        }
      }

      // If a specific symbol is requested, filter to chains containing it
      if (symbol) {
        const symRow = db
            .prepare('SELECT id, name FROM code_symbols WHERE repo_id = ? AND name = ?')
            .get(repoId, symbol),
          visited = symRow ? new Set() : undefined,
          queue = symRow ? [symRow.id] : undefined,
          parentMap = symRow ? new Map() : undefined;
        if (!symRow) {
          return { chains: [], note: `Symbol "${symbol}" not found` };
        }

        // Trace upstream to find which gateway leads to this symbol

        while (queue.length) {
          const current = queue.shift();
          if (visited.has(current)) {
            // oxlint-disable-next-line no-continue
            continue;
          }
          visited.add(current);
          {
            const callers = db
              .prepare('SELECT caller_symbol_id FROM code_calls WHERE callee_symbol_id = ? AND repo_id = ?')
              .all(current, repoId);
            for (const c of callers) {
              if (!visited.has(c.caller_symbol_id)) {
                parentMap.set(c.caller_symbol_id, current);
                queue.push(c.caller_symbol_id);
              }
            }
          }
        }

        // Find which gateways are in the visited set, by their handler or by something else they run
        const entryOf = (gw) =>
            [gw.symbol_id, ...(callGraph.get(gw) || []).map((c) => c.callee_id)].find((id) => visited.has(id)),
          relevantGateways = gateways.filter(entryOf);
        if (relevantGateways.length === 0) {
          return { chains: [], note: `No signal chain found for "${symbol}"` };
        }

        // Reconstruct chains from each gateway to the target symbol
        const chains = relevantGateways.map((gw) => {
          const chain = [{ symbol_id: gw.symbol_id, name: gw.name, kind: gw.kind, method: gw.method, path: gw.path }];
          let current = entryOf(gw);
          if (current !== gw.symbol_id) {
            chain.push({ symbol_id: current, name: symbolMap.get(current).name, kind: 'callee' });
          }
          while (parentMap.has(current) && current !== symRow.id) {
            const next = parentMap.get(current),
              nextSym = symbolMap.get(next);
            chain.push({ symbol_id: next, name: nextSym ? nextSym.name : `id:${next}`, kind: 'callee' });
            current = next;
          }
          return { gateway: gw, chain };
        });

        return { symbol: symRow.name, chains };
      }

      // Discovery mode: return all gateways with their callees traced N levels deep
      const chains = gateways.map((gw) => {
        const chain = [{ symbol_id: gw.symbol_id, name: gw.name, kind: gw.kind, method: gw.method, path: gw.path }];
        let current = gw.symbol_id || gw;
        const visited = new Set([current]);

        for (let depth = 0; depth < maxDepth; depth++) {
          const callees = callGraph.get(current) || [];
          if (callees.length === 0) {
            break;
          }
          // Follow the first resolved callee (most common path)
          {
            const resolved = callees.find((c) => c.callee_id) || callees[0];
            if (!resolved || visited.has(resolved.callee_id || 0)) {
              break;
            }
            {
              const calleeSym = resolved.callee_id ? symbolMap.get(resolved.callee_id) : null;
              chain.push({
                symbol_id: resolved.callee_id,
                name: resolved.callee_name,
                kind: calleeSym ? calleeSym.kind : 'unknown',
              });
              if (resolved.callee_id) {
                visited.add(resolved.callee_id);
              }
              current = resolved.callee_id;
            }
          }
        }

        return { gateway: gw, chain };
      });

      return { chains, gateway_count: gateways.length };
    }
  }
}

function getLayerViolations(db, repoId, opts = {}) {
  const guard = _requireNativeDb(db);
  if (guard) {
    return guard;
  }
  let rules = opts.rules || null;

  // If no rules provided, look for .pimemory-layers.jsonc in repo root
  if (!rules) {
    const repo = db.prepare('SELECT path FROM code_repos WHERE id = ?').get(repoId);
    if (!repo) {
      return { error: 'Repo not found' };
    }

    {
      const fs = require('fs'),
        configPath = path.join(repo.path, '.pimemory-layers.jsonc');
      if (!fs.existsSync(configPath)) {
        return {
          violations: [],
          note: 'No .pimemory-layers.jsonc config found. Create one to enable layer violation detection.',
        };
      }

      try {
        let content = fs.readFileSync(configPath, 'utf-8');
        // Strip JSONC comments
        content = content.replace(/\/\/.*$/gm, '');
        rules = JSON.parse(content);
      } catch (e) {
        return { error: `Failed to parse .pimemory-layers.jsonc: ${e.message}` };
      }
    }
  }

  if (!rules || !rules.layers) {
    return { error: 'Invalid layer rules: missing "layers" array.' };
  }

  // Get all imports for this repo
  {
    const imports = db
      .prepare(`
    SELECT cf_source.path as source_path, cf_target.path as target_path, ci.import_type
    FROM code_imports ci
    JOIN code_files cf_source ON cf_source.id = ci.source_file_id
    LEFT JOIN code_files cf_target ON cf_target.id = ci.target_file_id
    WHERE ci.repo_id = ? AND ci.target_file_id IS NOT NULL
  `)
      .all(repoId);

    // Determine which layer a file belongs to

    {
      const violations = [],
        layerMap = new Map();
      for (const layer of rules.layers) {
        layerMap.set(layer.name, new Set(layer.may_not_import || []));
      }

      for (const imp of imports) {
        const sourceLayer = fileLayer(imp.source_path, rules.layers),
          targetLayer = fileLayer(imp.target_path, rules.layers);

        if (!sourceLayer || !targetLayer) {
          // oxlint-disable-next-line no-continue
          continue;
        } // Skip unaffiliated files
        if (sourceLayer === targetLayer) {
          // oxlint-disable-next-line no-continue
          continue;
        } // Same layer, ok

        {
          const forbidden = layerMap.get(sourceLayer);
          if (forbidden && forbidden.has(targetLayer)) {
            violations.push({
              source: imp.source_path,
              source_layer: sourceLayer,
              target: imp.target_path,
              target_layer: targetLayer,
              rule: `${sourceLayer} may not import ${targetLayer}`,
            });
          }
        }
      }

      return { violations, total: violations.length };
      function fileLayer(filePath, layers) {
        for (const layer of layers) {
          for (const prefix of layer.paths) {
            if (filePath.includes(prefix)) {
              return layer.name;
            }
          }
        }
        return null; // Unaffiliated file
      }
    }
  }
}

module.exports = { getClassHierarchy, getSignalChains, getLayerViolations };
