// Module boundary:
// Owns the MCP tool catalog — the single source of truth for what the MCP
// Transport exposes. Mirrors the Pi extension tools
// (extensions/memory-layer/tools/*.ts) but emits plain JSON schemas and
// {cmd, args} pairs ready for gateway.dispatch. No business logic lives here;
// Every tool delegates to the transport-agnostic dispatch core.

// Mode lists + help come from ONE map (src/platform/tool-catalog.js), shared
// with the Pi extension — a mode cannot exist in one adapter only, and the
// help output can no longer miss a mode (proof-state used to be missing).
const { CODE_MODE_TO_COMMAND, DOC_MODE_TO_COMMAND, CODE_MODES, DOC_MODES } = require('../platform/tool-catalog');

// One context-budget accessor shared with the Pi/Claude Code/Hermes transports.
const { getContextBudget } = require('../hooks-engine/context-builder');

// --- small JSON-schema helpers (plain objects — no Zod, per SDK low-level Server) ---

/**
 * Build a JSON schema object. `required` is derived from the optional flag.
 * @param {Record<string, {schema: object, optional?: boolean}>} fields
 */

// --- arg normalization helpers ---
// These mirror the param→dispatch-arg logic in code-tools.ts:139-213 and
// Doc-tools.ts:94-136. Centralizing here keeps the catalog self-contained.

/**
 * Convert a snake_case param name to the kebab-case arg key used by dispatch.
 * e.g. "topic_key" → "topic-key", "min_confidence" → "min-confidence".
 */

module.exports.CODE_MODE_TO_COMMAND = CODE_MODE_TO_COMMAND;
module.exports.DOC_MODE_TO_COMMAND = DOC_MODE_TO_COMMAND;

// --- the catalog ---
// Each entry: { name, description, inputSchema, toCommand(params, ctx) }
// ToCommand returns { cmd, args } ready for gateway.dispatch.
// `ctx` carries project (derived from cwd by the server) and is injected
// Into memory tools that need it, matching the Pi extension's use of
// State.currentProject.

{
  const tools = [
    // ============ memory-save ============
    {
      name: 'memory-save',
      description:
        'Save persistent memory; checks duplicates. Use What/Why/Where/Learned content. ' +
        'Types: decision, bugfix, architecture, pattern, discovery, config, preference, learning, manual.',
      inputSchema: obj({
        title: { schema: str('Short searchable title') },
        content: { schema: str('What/Why/Where/Learned content') },
        type: {
          schema: opt(
            strEnum('Memory type', [
              'decision',
              'bugfix',
              'architecture',
              'pattern',
              'discovery',
              'config',
              'preference',
              'learning',
              'manual',
            ]),
          ),
          optional: true,
        },
        scope: { schema: opt(strEnum('project|personal', ['project', 'personal'])), optional: true },
        topic_key: { schema: opt(str('Optional topic key')), optional: true },
        force: { schema: opt(bool('Bypass duplicate warning')), optional: true },
        expires_in: {
          schema: opt(
            str('Optional TTL duration (e.g., "7d", "2w", "1m", "12h"). Memory auto-expires after this period.'),
          ),
          optional: true,
        },
      }),
      toCommand(p, ctx) {
        const args = {
          title: p.title,
          content: p.content,
          type: p.type || 'manual',
          project: ctx.project || 'unknown',
          scope: p.scope || 'project',
        };
        if (p.topic_key) {
          args[kebab('topic_key')] = p.topic_key;
        }
        if (p.force) {
          args.force = 'true';
        }
        if (p.expires_in) {
          args[kebab('expires_in')] = p.expires_in;
        }
        return { cmd: 'save', args };
      },
    },

    // ============ memory-save-classified ============
    {
      name: 'memory-save-classified',
      description:
        'Atomic LaPis memory-save + DecisionMCP classification. Refuses prompt injections by default. ' +
        'classification: guard|moderate|triage|email|auto (default auto). ' +
        'on_injection: refuse (default) | save_as_security_block.',
      inputSchema: obj({
        title: { schema: str('Short searchable title') },
        content: { schema: str('What/Why/Where/Learned content') },
        type: {
          schema: opt(
            strEnum('Memory type', [
              'decision',
              'bugfix',
              'architecture',
              'pattern',
              'discovery',
              'config',
              'preference',
              'learning',
              'manual',
            ]),
          ),
          optional: true,
        },
        classification: {
          schema: opt(strEnum('Decision classifier to run first', ['guard', 'moderate', 'triage', 'email', 'auto'])),
          optional: true,
        },
        on_injection: {
          schema: opt(
            strEnum('Behavior when the decision guard flags a prompt injection', ['refuse', 'save_as_security_block']),
          ),
          optional: true,
        },
        scope: { schema: opt(strEnum('project|personal', ['project', 'personal'])), optional: true },
        topic_key: { schema: opt(str('Optional topic key')), optional: true },
        force: { schema: opt(bool('Bypass duplicate warning')), optional: true },
        expires_in: {
          schema: opt(
            str('Optional TTL duration (e.g., "7d", "2w", "1m", "12h"). Memory auto-expires after this period.'),
          ),
          optional: true,
        },
      }),
      toCommand(p, ctx) {
        const args = {
          title: p.title,
          content: p.content,
          type: p.type || 'manual',
          project: ctx.project || 'unknown',
          scope: p.scope || 'project',
        };
        if (p.classification) {
          args[kebab('classification')] = p.classification;
        }
        if (p.on_injection) {
          args[kebab('on_injection')] = p.on_injection;
        }
        if (p.topic_key) {
          args[kebab('topic_key')] = p.topic_key;
        }
        if (p.force) {
          args.force = 'true';
        }
        if (p.expires_in) {
          args[kebab('expires_in')] = p.expires_in;
        }
        return { cmd: 'save-classified', args };
      },
    },

    // ============ memory-search ============
    {
      name: 'memory-search',
      description:
        'Search persistent memory for decisions, bugfixes, patterns, and discoveries. A hit with partial: true ' +
        'matches only most of the words and carries just a snippet: open the relevant ones with memory-get (ids).',
      inputSchema: obj({
        query: { schema: str('Search query') },
        type: { schema: opt(str('Optional type filter')), optional: true },
        scope: { schema: opt(strEnum('project|personal', ['project', 'personal'])), optional: true },
        limit: { schema: opt(num('Max results', 10)), optional: true },
      }),
      toCommand(p, ctx) {
        const args = { query: p.query, project: ctx.project || 'unknown' };
        setIfPresent(args, 'type', p.type);
        setIfPresent(args, 'scope', p.scope);
        setIfPresent(args, 'limit', p.limit);
        return { cmd: 'search', args };
      },
    },

    // ============ memory-get ============
    {
      name: 'memory-get',
      description: 'Get full memory details by ID: one with id, or several at once with ids.',
      inputSchema: obj({
        id: { schema: opt(num('Memory ID')), optional: true },
        ids: {
          schema: opt({ type: 'array', items: { type: 'number' }, description: 'Several memory IDs in one call' }),
          optional: true,
        },
        allow_cross_project: {
          schema: opt(bool('Return full content even when the memory belongs to a different project.')),
          optional: true,
        },
      }),
      toCommand(p, ctx) {
        // A model may also send ids as "12,34".
        const args = {
          id: [p.id, p.ids]
            .flat()
            .filter((id) => id !== undefined && id !== null)
            .join(','),
        };
        if (!args.id) {
          return { cmd: null, error: 'memory-get requires id or ids.' };
        }
        setIfPresent(args, 'current-project', ctx?.project);
        if (p.allow_cross_project) {
          args[kebab('allow_cross_project')] = 'true';
        }
        return { cmd: 'get', args };
      },
    },

    // ============ memory-update ============
    {
      name: 'memory-update',
      description: 'Update an existing memory in place by ID.',
      inputSchema: obj({
        id: { schema: num('Memory ID') },
        title: { schema: opt(str('New title')), optional: true },
        content: { schema: opt(str('New content')), optional: true },
        type: { schema: opt(str('New type')), optional: true },
        scope: { schema: opt(str('New scope')), optional: true },
        topic_key: { schema: opt(str('New topic key')), optional: true },
        expires_in: {
          schema: opt(str('Set or change TTL duration (e.g., "7d", "2w", "1m", "12h"). Replaces any existing expiry.')),
          optional: true,
        },
        clear_expiry: { schema: opt(bool('Remove any existing expiry (make memory permanent).')), optional: true },
        allow_cross_project: {
          schema: opt(bool('Allow updating a memory that belongs to a different project.')),
          optional: true,
        },
      }),
      toCommand(p, ctx) {
        const args = { id: String(p.id) };
        setIfPresent(args, 'current-project', ctx?.project);
        if (p.allow_cross_project) {
          args[kebab('allow_cross_project')] = 'true';
        }
        setIfPresent(args, 'title', p.title);
        setIfPresent(args, 'content', p.content);
        setIfPresent(args, 'type', p.type);
        setIfPresent(args, 'scope', p.scope);
        if (p.topic_key) {
          args[kebab('topic_key')] = p.topic_key;
        }
        if (p.expires_in) {
          args[kebab('expires_in')] = p.expires_in;
        }
        if (p.clear_expiry) {
          args[kebab('clear_expiry')] = 'true';
        }
        return { cmd: 'update', args };
      },
    },

    // ============ memory-delete ============
    {
      name: 'memory-delete',
      description: 'Soft-delete a stale, incorrect, or duplicate memory.',
      inputSchema: obj({
        id: { schema: num('Memory ID') },
        allow_cross_project: {
          schema: opt(bool('Allow deleting a memory that belongs to a different project.')),
          optional: true,
        },
      }),
      toCommand(p, ctx) {
        const args = { id: String(p.id) };
        setIfPresent(args, 'current-project', ctx?.project);
        if (p.allow_cross_project) {
          args[kebab('allow_cross_project')] = 'true';
        }
        return { cmd: 'delete', args };
      },
    },

    // ============ memory-related ============
    {
      name: 'memory-related',
      description: 'Find memories linked to the same code symbols.',
      inputSchema: obj({
        id: { schema: num('Memory ID') },
      }),
      toCommand(p) {
        return { cmd: 'related', args: { id: String(p.id) } };
      },
    },

    // ============ memory-load-context ============
    {
      name: 'memory-load-context',
      description:
        'Load deeper memory context for a topic. Without a topic: the project brief (last session, decisions, ' +
        'and an index of every memory to open with memory-get).',
      inputSchema: obj({
        query: { schema: opt(str('Topic or keyword')), optional: true },
        deep: { schema: opt(bool('Look at twice as many memories')), optional: true },
        token_budget: {
          schema: opt(num('Max tokens to use (default: the context budget, config.context.token_budget)', 8000)),
          optional: true,
        },
      }),
      toCommand(p, ctx) {
        // Same budget accessor every transport reads; ctx.contextWindow lets a
        // host that knows the model window scale it.
        const budget = getContextBudget({ contextWindow: ctx?.contextWindow }),
          tokenBudget = p.token_budget || budget.token_budget,
          project = ctx.project || 'unknown';
        if (!p.query) {
          return {
            cmd: 'brief',
            args: { project, style: budget.brief.style, [kebab('token_budget')]: String(tokenBudget) },
          };
        }
        const args = {
          project,
          query: p.query,
          limit: String(budget.search_max_rows),
          [kebab('token_budget')]: String(tokenBudget),
          deep: p.deep ? 'true' : 'false',
        };
        return { cmd: 'context', args };
      },
    },

    // ============ memory-code ============
    {
      name: 'memory-code',
      description:
        'Structural questions about indexed code (callers, callees, blast-radius, deps, cycles, hotspots, ' +
        'search, source, coding-context, preflight, agent-pack, outline, health, index-repo, reindex-repo, proof-state). ' +
        'Use when grep cannot answer: who calls what, what breaks, what has changed. ' +
        'source returns the code of one or more symbols (symbol: "a,b,c") in one call. ' +
        'top defaults to 20 for search; ranked-context and source take token_budget (default: the context budget, 8000). ' +
        'proof-state returns the latest tsc/ESLint/test/prover runs with stale flags. ' +
        'Include repo when known; if omitted, LaPis infers the current indexed repo when possible.',
      inputSchema: obj({
        mode: { schema: opt(strEnum('Analysis mode', CODE_MODES)), optional: true },
        repo: {
          schema: opt(str('Indexed repo name. "all" searches every indexed repo (search, ranked-context)')),
          optional: true,
        },
        symbol: { schema: opt(str('Symbol name; several separated by commas for source')), optional: true },
        query: { schema: opt(str('Search query')), optional: true },
        task: { schema: opt(str('Agent task for preflight or agent-pack')), optional: true },
        file: { schema: opt(str('File path; also picks one of several same-named symbols')), optional: true },
        depth: { schema: opt(num('Depth 1-5', 3)), optional: true },
        direction: { schema: opt(str('imports|importers|both', 'both')), optional: true },
        min_confidence: { schema: opt(num('Min confidence (0-1)', 0.5)), optional: true },
        days: { schema: opt(num('Lookback days', 90)), optional: true },
        refresh: { schema: opt(bool('Refresh cache', false)), optional: true },
        top: { schema: opt(num('Max results (default 20 for search)', 20)), optional: true },
        token_budget: {
          schema: opt(num('Token budget for ranked-context and source (default: the context budget)', 8000)),
          optional: true,
        },
        scope: { schema: opt(str('Subdirectory scope')), optional: true },
        sort_by: { schema: opt(str('instability|afferent|efferent', 'instability')), optional: true },
        min_complexity: { schema: opt(num('Min complexity', 5)), optional: true },
        min_callers: { schema: opt(num('Min caller files', 2)), optional: true },
        direction_hier: { schema: opt(str('both|ancestors|descendants')), optional: true },
        kind: { schema: opt(str('Gateway kind')), optional: true },
        symbol_chain: { schema: opt(str('Signal-chain symbol')), optional: true },
        path: { schema: opt(str('Local repo path (index-repo/reindex-repo)')), optional: true },
        name: { schema: opt(str('Repo name (index-repo/reindex-repo)')), optional: true },
        rules: { schema: opt(str('Layer rules JSON')), optional: true },
        files: { schema: opt(str('Comma-separated list of files (audit-diff)')), optional: true },
      }),
      toCommand(p, ctx) {
        const mode = p.mode,
          cmd = !(!mode || !CODE_MODE_TO_COMMAND[mode]) ? CODE_MODE_TO_COMMAND[mode] : undefined,
          args = !(!mode || !CODE_MODE_TO_COMMAND[mode]) ? {} : undefined,
          top = p.top || (cmd === 'search-code' || cmd === 'ranked-code-context' ? 20 : null);
        if (!mode || !CODE_MODE_TO_COMMAND[mode]) {
          return { cmd: null, error: !mode ? 'memory-code requires a mode.' : `Unknown memory-code mode: ${mode}` };
        }
        setIfPresent(args, 'repo', p.repo);
        setIfPresent(args, 'symbol', p.symbol);
        if (p.query || (mode === 'search' && p.symbol)) {
          args.query = String(p.query || p.symbol);
        }
        if (p.task || ((mode === 'preflight' || mode === 'agent-pack') && p.query)) {
          args.task = String(p.task || p.query);
        }
        setIfPresent(args, 'file', p.file);
        if (p.depth) {
          args.depth = String(p.depth);
        }
        // Callers/callees map to call-hierarchy with explicit direction
        if (cmd === 'call-hierarchy') {
          args.direction = mode === 'callers' ? 'callers' : 'callees';
        } else if (p.direction) {
          args.direction = p.direction;
        }
        if (p.min_confidence) {
          args[kebab('min_confidence')] = String(p.min_confidence);
        }
        setIfPresent(args, 'days', p.days);
        if (p.refresh) {
          args.refresh = 'true';
        }

        if (top) {
          if (cmd === 'search-code' || cmd === 'ranked-code-context') {
            args[kebab('max_results')] = String(top);
          } else {
            args.top = String(top);
          }
        }
        if (cmd === 'search-code' || cmd === 'ranked-code-context' || cmd === 'get-code-source') {
          // --token-budget is exposed on the tool; the default comes from the
          // shared context budget (scaled by ctx.contextWindow when known).
          const budget = getContextBudget({ contextWindow: ctx?.contextWindow });
          args[kebab('token_budget')] = String(p.token_budget || budget.token_budget);
        }
        setIfPresent(args, 'scope', p.scope);
        if (p.sort_by) {
          args[kebab('sort_by')] = p.sort_by;
        }
        if (p.min_complexity) {
          args[kebab('min_complexity')] = String(p.min_complexity);
        }
        if (p.min_callers) {
          args[kebab('min_callers')] = String(p.min_callers);
        }
        if (p.direction_hier) {
          args.direction = p.direction_hier;
        }
        setIfPresent(args, 'kind', p.kind);
        if (p.symbol_chain) {
          args.symbol = String(p.symbol_chain);
        }
        setIfPresent(args, 'path', p.path);
        setIfPresent(args, 'name', p.name);
        if (p.rules) {
          args.rules = typeof p.rules === 'string' ? p.rules : JSON.stringify(p.rules);
        }
        setIfPresent(args, 'files', p.files);
        return { cmd, args };
      },
    },

    // ============ memory-doc ============
    {
      name: 'memory-doc',
      description:
        'Search and read indexed documentation (search, section, outline, backlinks, glossary, tutorial-path, ' +
        'code-examples, orphans, coverage, stale-pages, duplicates, index-docs, reindex-docs). ' +
        'search takes a plain question and returns section snippets (top defaults to 20); section reads one whole section by id.',
      inputSchema: obj({
        mode: { schema: opt(strEnum('Query mode', DOC_MODES)), optional: true },
        repo: { schema: opt(str('Indexed doc repo name')), optional: true },
        query: { schema: opt(str('Search query')), optional: true },
        file: { schema: opt(str('Doc file path')), optional: true },
        doc_path: { schema: opt(str('Doc path for backlinks')), optional: true },
        term: { schema: opt(str('Glossary term')), optional: true },
        section: { schema: opt(num('Section ID')), optional: true },
        level: { schema: opt(num('Heading level')), optional: true },
        role: { schema: opt(str('Doc role')), optional: true },
        lang: { schema: opt(str('Code language')), optional: true },
        include_same_doc: { schema: opt(bool('Include intra-doc links', false)), optional: true },
        doc_repo: { schema: opt(str('Code repo for coverage')), optional: true },
        path: { schema: opt(str('Local docs path (index-docs/reindex-docs)')), optional: true },
        name: { schema: opt(str('Doc repo name (index-docs/reindex-docs)')), optional: true },
        ignore: { schema: opt(str('Ignore glob')), optional: true },
        top: {
          schema: opt(num('search: max results (default 20). section: max characters (default: the whole section)')),
          optional: true,
        },
        content: {
          schema: opt(bool('Include the section body (capped to search.content_chars) in doc search hits')),
          optional: true,
        },
      }),
      toCommand(p) {
        const mode = p.mode,
          cmd = !(!mode || !DOC_MODE_TO_COMMAND[mode]) ? DOC_MODE_TO_COMMAND[mode] : undefined,
          args = !(!mode || !DOC_MODE_TO_COMMAND[mode]) ? {} : undefined;
        if (!mode || !DOC_MODE_TO_COMMAND[mode]) {
          return { cmd: null, error: !mode ? 'memory-doc requires a mode.' : `Unknown memory-doc mode: ${mode}` };
        }
        setIfPresent(args, 'repo', p.repo);
        setIfPresent(args, 'query', p.query);
        setIfPresent(args, 'file', p.file);
        if (p.doc_path) {
          args.path = p.doc_path;
        }
        setIfPresent(args, 'term', p.term);
        if (p.section) {
          args.section = String(p.section);
        }
        if (p.level) {
          args.level = String(p.level);
        }
        setIfPresent(args, 'role', p.role);
        setIfPresent(args, 'lang', p.lang);
        if (p.include_same_doc) {
          args[kebab('include_same_doc')] = 'true';
        }
        if (p.doc_repo) {
          args[kebab('doc_repo')] = p.doc_repo;
        }
        setIfPresent(args, 'path', p.path);
        setIfPresent(args, 'name', p.name);
        setIfPresent(args, 'ignore', p.ignore);
        if (p.top) {
          args.top = String(p.top);
        }
        if (p.content) {
          args.content = 'true';
        }
        return { cmd, args };
      },
    },

    // ============ memory-sync-code-trust ============
    {
      name: 'memory-sync-code-trust',
      description: 'Sync memory trust scores with changed code after pull, checkout, merge, or rebase.',
      inputSchema: obj({
        repo: { schema: str('Indexed repo name') },
      }),
      toCommand(p) {
        return { cmd: 'sync-code-trust', args: { repo: p.repo } };
      },
    },

    // ============ index-status ============
    {
      name: 'index-status',
      description:
        'Check the progress of an async code-indexing job. Returns job state, file progress, ' +
        'current file, and language breakdown.',
      inputSchema: obj({
        job: { schema: str('Job ID returned by index-repo-async') },
      }),
      toCommand(p) {
        return { cmd: 'index-status', args: { job: String(p.job) } };
      },
    },

    // ============ cancel-index ============
    {
      name: 'cancel-index',
      description: 'Cancel a running async code-indexing job by ID.',
      inputSchema: obj({
        job: { schema: str('Job ID returned by index-repo-async') },
      }),
      toCommand(p) {
        return { cmd: 'cancel-index', args: { job: String(p.job) } };
      },
    },
  ];

  module.exports.tools = tools;
  module.exports.toolByName = Object.fromEntries(tools.map((t) => [t.name, t]));
  function opt(schema) {
    // Shallow-clone + mark optional by removing from any required list.
    // Required/optional is encoded at the Object() level, not the field level.
    return { ...schema };
  }
  // Each helper takes an optional `def` so the MCP schema advertises the same
  // default the handler uses (the Pi tools already list defaults).
  function withDefault(schema, def) {
    return def === undefined ? schema : { ...schema, default: def };
  }
  function str(desc, def) {
    return withDefault({ type: 'string', description: desc }, def);
  }
  function strEnum(desc, values, def) {
    return withDefault({ type: 'string', description: desc, enum: values }, def);
  }
  function num(desc, def) {
    return withDefault({ type: 'number', description: desc }, def);
  }
  function bool(desc, def) {
    return withDefault({ type: 'boolean', description: desc }, def);
  }
  function obj(fields) {
    const properties = {},
      required = [],
      schema = (() => {
        for (const [name, def] of Object.entries(fields)) {
          properties[name] = def.schema;
          if (!def.optional) {
            required.push(name);
          }
        }

        return { type: 'object', properties };
      })();
    if (required.length > 0) {
      schema.required = required;
    }
    return schema;
  }
  function setIfPresent(args, key, value) {
    if (value === undefined || value === null || value === '') {
      return;
    }
    args[key] = String(value);
  }
  function kebab(key) {
    return key.replace(/_/g, '-');
  }
}
