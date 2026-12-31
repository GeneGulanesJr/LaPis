// P5: docs, prompts and deprecations.
//  - the shipped prompt no longer contradicts AGENTS.md
//  - session-start stops emitting the dead available_commands list
//  - MCP results are compact JSON with a one-line _meta warning when stale/low-confidence
//  - tool descriptions + help come from one MODE_META map (proof-state included)
//  - docs/CONFIGURATION.md documents the shipped config schema
const fs = require('node:fs'),
  path = require('node:path'),
  root = path.resolve(__dirname, '..'),
  read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('shipped prompts agree with AGENTS.md', () => {
  const prompt = read('prompts/memory-layer-protocols.md'),
    agents = read('AGENTS.md');

  test('both say native read/grep is the default', () => {
    expect(prompt).toMatch(/native read \/ grep \/ find/i);
    expect(agents).toMatch(/native read \/ grep \/ find/i);
  });

  test('the old "avoid raw source reads" contradiction is gone', () => {
    expect(prompt).not.toMatch(/should be treated as a fallback to be avoided/);
    expect(prompt).not.toMatch(/code\/doc retrieval should use LaPis tools first/);
  });

  test('the prompt lists every mode the catalog ships', () => {
    const { CODE_MODES, DOC_MODES } = require('../src/platform/tool-catalog');
    for (const mode of [...CODE_MODES, ...DOC_MODES]) {
      expect(prompt, `prompt is missing mode "${mode}"`).toContain(mode);
    }
  });

  test('the prompt does not promise the removed once-per-session dream at turn 50 only', () => {
    expect(prompt).not.toMatch(/once per session, at turn 50/);
    expect(prompt).toMatch(/every_n_turns/);
  });
});

describe('session-start stops emitting dead tier output', () => {
  const { sessionStart } = require('../src/memory-domain/sessions');

  test('no available_commands / available_commands_count / dead candidates', () => {
    const sqlJson = (q) => {
        if (q.includes('INSERT INTO session_log')) {
          return [{ id: 3, started_at: 'now' }];
        }
        if (q.includes('COUNT(*)')) {
          return [{ cnt: 1 }];
        }
        return [];
      },
      result = sessionStart(
        {
          sqlJson,
          sqlRun: vi.fn(),
          jsonErrNoExit: (m) => ({ error: m }),
          withTransaction: (fn) => fn(),
          _readTierConfig: () => ({ tier: 'core' }),
          autoRecoverInternal: () => null,
        },
        { project: 'p' },
      );
    expect(result.available_commands).toBeUndefined();
    expect(result.available_commands_count).toBeUndefined();
    expect(result.consolidateDue).toBeUndefined();
    expect(result.archiveCandidates).toBeUndefined();
    // The deprecated tier is still reported for logging.
    expect(result.tool_tier).toBe('core');
    expect(result.sessionId).toBe(3);
  });
});

describe('MCP results: compact JSON + one-line _meta warning', () => {
  const { toCallToolResult, metaWarning } = require('../src/mcp/translate-result');

  test('serializes compactly (no pretty-print)', () => {
    const out = toCallToolResult({ data: { a: [1, 2] }, _meta: { freshness: 'fresh', confidence: 0.9 } }),
      text = out.content[0].text;
    expect(text).toBe('{"data":{"a":[1,2]},"_meta":{"freshness":"fresh","confidence":0.9}}');
    expect(text).not.toContain('\n  ');
  });

  test('prepends one line when freshness is stale or confidence is low', () => {
    const stale = toCallToolResult({ data: {}, _meta: { freshness: 'stale_index', confidence: 0.9 } }).content[0].text,
      low = toCallToolResult({ data: {}, _meta: { freshness: 'fresh', confidence: 0.4 } }).content[0].text;
    expect(stale.split('\n')[0]).toContain('_meta: freshness: stale_index');
    expect(low.split('\n')[0]).toContain('_meta: confidence: 0.4');
    // One line only, then the payload.
    expect(stale.split('\n')).toHaveLength(2);
    expect(metaWarning({ _meta: { freshness: 'fresh', confidence: 0.8 } })).toBeNull();
  });

  test('the absolute cap carries a pagination hint', () => {
    const out = toCallToolResult({ big: 'x'.repeat(200000) }).content[0].text;
    expect(JSON.parse(out)._truncated).toMatch(/^\d+ more characters of big — narrow the query or pass top\/limit$/);
  });
});

describe('tool descriptions and help come from MODE_META', () => {
  const { tools } = require('../src/mcp/tools'),
    catalog = require('../src/platform/tool-catalog');

  test('the memory-code description names defaults, units and when-to-use', () => {
    const desc = tools.find((t) => t.name === 'memory-code').description;
    expect(desc).toContain('top defaults to 20');
    expect(desc).toContain('token_budget');
    expect(desc).toContain('proof-state');
    expect(desc).toMatch(/Use when grep cannot answer/);
  });

  test('the memory-doc description names the one-shot path', () => {
    const desc = tools.find((t) => t.name === 'memory-doc').description;
    expect(desc).toContain('section');
    expect(desc).toContain('snippet');
  });

  test('help text includes proof-state and every mode', () => {
    const help = catalog.codeHelpBody();
    for (const mode of catalog.CODE_MODES) {
      expect(help).toContain(`- ${mode} — `);
    }
  });

  test('MCP schemas advertise defaults', () => {
    const code = tools.find((t) => t.name === 'memory-code'),
      doc = tools.find((t) => t.name === 'memory-doc'),
      search = tools.find((t) => t.name === 'memory-search');
    expect(code.inputSchema.properties.top.default).toBe(20);
    expect(code.inputSchema.properties.depth.default).toBe(3);
    expect(code.inputSchema.properties.refresh.default).toBe(false);
    // `top` counts results for search and characters for section: a default would cut a section to 20 characters.
    expect(doc.inputSchema.properties.top.description).toContain('search: max results (default 20)');
    expect(search.inputSchema.properties.limit.default).toBe(10);
  });
});

describe('docs/CONFIGURATION.md matches the shipped config schema', () => {
  const docs = read('docs/CONFIGURATION.md'),
    { DEFAULTS } = require('../config');

  test('documents the context block and its defaults', () => {
    expect(docs).toContain('context.max_injected_chars');
    expect(docs).toContain(String(DEFAULTS.context.max_injected_chars));
    expect(docs).toContain(String(DEFAULTS.context.token_budget));
    expect(docs).toContain(String(DEFAULTS.context.prompt_inject_limit));
    expect(docs).toContain(String(DEFAULTS.context.snippet_chars));
    expect(docs).toContain(String(DEFAULTS.context.search_max_rows));
    expect(docs).toMatch(/Small-window profile/);
  });

  test('documents output_compression.mode, retention, dream cadence and symbol_body_lines', () => {
    expect(docs).toContain('output_compression.mode');
    expect(docs).toContain('"auto"');
    expect(docs).toContain('retention.session_summaries');
    expect(docs).toContain('dream.first_turn');
    expect(docs).toContain('dream.every_n_turns');
    expect(docs).toContain('symbol_body_lines');
    expect(docs).toMatch(/reindex-repo/);
  });

  test('marks the tier concept deprecated', () => {
    expect(docs).toMatch(/Tier Configuration \(deprecated\)/);
    expect(docs).toContain('available_commands');
  });

  test('every env override documented exists in config.js', () => {
    const configSrc = read('config.js'),
      documented = [...docs.matchAll(/`(LAPIS_[A-Z0-9_]+)`/g)].map((m) => m[1]),
      expected = [
        'LAPIS_CONTEXT_TOKEN_BUDGET',
        'LAPIS_SEARCH_CONTENT_CHARS',
        'LAPIS_DREAM_EVERY_N_TURNS',
        'LAPIS_CHECKPOINT_INTERVAL',
        'LAPIS_RETENTION_SESSION_SUMMARIES',
        'LAPIS_SYMBOL_BODY_LINES',
        'LAPIS_OUTPUT_COMPRESSION_MODE',
        'LAPIS_VERIFY_MAX_OUTPUT_CHARS',
      ];
    for (const name of expected) {
      expect(documented, `docs do not mention ${name}`).toContain(name);
      expect(configSrc, `config.js does not read ${name}`).toContain(name);
    }
  });
});
