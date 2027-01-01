// MCP server tests.
// Covers three layers:
//   1. tool catalog sanity (every tool has valid schema + working toCommand)
//   2. translate-result mapping (error/success/raw shapes → CallToolResult)
//   3. end-to-end through the SDK's InMemoryTransport with a fake dispatch,
//      Proving the server wires tools → dispatch → MCP framing correctly.
//
// Uses vitest globals (vitest.config.mjs: globals:true) — no import needed.

// --- catalog sanity ---

describe('MCP tool catalog', () => {
  const { tools, toolByName, CODE_MODE_TO_COMMAND, DOC_MODE_TO_COMMAND } = require('../src/mcp/tools');

  it('exposes the 12 expected tools', () => {
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'cancel-index',
        'index-status',
        'memory-code',
        'memory-delete',
        'memory-doc',
        'memory-get',
        'memory-load-context',
        'memory-related',
        'memory-save',
        'memory-save-classified',
        'memory-search',
        'memory-sync-code-trust',
        'memory-update',
      ].sort(),
    );
  });

  for (const tool of tools) {
    describe(`tool: ${tool.name}`, () => {
      it('has a valid JSON-schema inputSchema', () => {
        expect(tool.inputSchema).toBeDefined();
        expect(tool.inputSchema.type).toBe('object');
        expect(tool.inputSchema.properties).toBeTypeOf('object');
        // Required, if present, must list known properties
        if (tool.inputSchema.required) {
          for (const r of tool.inputSchema.required) {
            expect(tool.inputSchema.properties[r], `required field "${r}" missing from properties`).toBeDefined();
          }
        }
      });

      it('toCommand returns a non-empty cmd for valid input', () => {
        // Provide enough params to satisfy tools with required fields.
        // Mode-bearing tools get a valid first mode.
        const sample = sampleParams(tool.name),
          out = tool.toCommand(sample, { project: 'test-project' });
        expect(out.cmd, `${tool.name} should produce a cmd`).toBeTypeOf('string');
        expect(out.cmd.length).toBeGreaterThan(0);
        expect(out.args).toBeTypeOf('object');
      });
    });
  }

  it('memory-code toCommand maps every mode to a known dispatch command', () => {
    const t = toolByName['memory-code'];
    for (const mode of Object.keys(CODE_MODE_TO_COMMAND)) {
      const out = t.toCommand({ mode, repo: 'r' }, { project: 'p' });
      expect(out.cmd, `mode ${mode} → ${out.cmd}`).toBe(CODE_MODE_TO_COMMAND[mode]);
    }
  });

  it('memory-doc toCommand maps every mode to a known dispatch command', () => {
    const t = toolByName['memory-doc'];
    for (const mode of Object.keys(DOC_MODE_TO_COMMAND)) {
      const out = t.toCommand({ mode, repo: 'r' }, { project: 'p' });
      expect(out.cmd, `mode ${mode} → ${out.cmd}`).toBe(DOC_MODE_TO_COMMAND[mode]);
    }
  });

  it('memory-code rejects unknown mode', () => {
    const t = toolByName['memory-code'],
      out = t.toCommand({ mode: 'bogus', repo: 'r' }, { project: 'p' });
    expect(out.cmd).toBeNull();
    expect(out.error).toMatch(/Unknown memory-code mode/);
  });

  it('memory-save injects project + defaults from ctx', () => {
    const t = toolByName['memory-save'],
      out = t.toCommand({ title: 'T', content: 'C' }, { project: 'myproj' });
    expect(out.cmd).toBe('save');
    expect(out.args.project).toBe('myproj');
    expect(out.args.type).toBe('manual'); // Default
    expect(out.args.scope).toBe('project'); // Default
  });

  it('memory-save forwards optional kebab-case flags', () => {
    const t = toolByName['memory-save'],
      out = t.toCommand(
        { title: 'T', content: 'C', topic_key: 'auth', force: true, expires_in: '7d' },
        { project: 'p' },
      );
    expect(out.args['topic-key']).toBe('auth');
    expect(out.args.force).toBe('true');
    expect(out.args['expires-in']).toBe('7d');
  });

  it('memory-code callers/callees map to call-hierarchy with direction', () => {
    const t = toolByName['memory-code'];
    expect(t.toCommand({ mode: 'callers', repo: 'r', symbol: 's' }, { project: 'p' }).args.direction).toBe('callers');
    expect(t.toCommand({ mode: 'callees', repo: 'r', symbol: 's' }, { project: 'p' }).args.direction).toBe('callees');
  });

  it('memory-code search uses max-results instead of top', () => {
    const t = toolByName['memory-code'],
      out = t.toCommand({ mode: 'search', repo: 'r', query: 'q', top: 3 }, { project: 'p' });
    expect(out.args['max-results']).toBe('3');
    expect(out.args.top).toBeUndefined();
  });
});

// --- translate-result ---

describe('translate-result', () => {
  const { toCallToolResult, stripTuiArtifacts, truncate } = require('../src/mcp/translate-result');

  it('maps null to an error result', () => {
    const r = toCallToolResult(null);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/No result/);
  });

  it('maps dispatch { error } envelope to an error result', () => {
    const r = toCallToolResult({ error: 'boom' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Error: boom/);
  });

  it('serializes plain objects as JSON text', () => {
    const r = toCallToolResult({ results: [{ id: 1, title: 'x' }] }),
      parsed = (() => {
        expect(r.isError).toBeUndefined();

        return JSON.parse(r.content[0].text);
      })();
    expect(parsed.results[0].id).toBe(1);
  });

  it('passes through already-shaped content, stripping only leading icons', () => {
    const r = toCallToolResult({
      content: [{ type: 'text', text: '✅ Memory saved: hello world' }],
    });
    // Leading status icon stripped; mid-string text preserved.
    expect(r.content[0].text).toBe('Memory saved: hello world');
    expect(r.isError).toBeUndefined();
  });

  it('preserves isError=true on content-shaped results', () => {
    const r = toCallToolResult({
      content: [{ type: 'text', text: 'failed' }],
      isError: true,
    });
    expect(r.isError).toBe(true);
  });

  it('stripTuiArtifacts removes leading decorative icons (incl. variation selectors)', () => {
    expect(stripTuiArtifacts('✅ Memory saved')).toBe('Memory saved');
    expect(stripTuiArtifacts('⚠️ Warning')).toBe('Warning'); // U+26A0 + U+FE0F
    expect(stripTuiArtifacts('📦 Indexing…')).toBe('Indexing…');
    expect(stripTuiArtifacts('plain text')).toBe('plain text');
  });

  it('stripTuiArtifacts preserves mid-string emoji in data values', () => {
    // Only LEADING icons are stripped — emoji inside content may be meaningful.
    expect(stripTuiArtifacts('Memory: use ✅ for success')).toBe('Memory: use ✅ for success');
  });

  it('truncate caps very long output', () => {
    const long = 'x'.repeat(100),
      r = toCallToolResult({ big: 'y'.repeat(200000) });
    expect(r.content[0].text.length).toBeLessThan(200000);
    expect(r.content[0].text).toMatch(/truncated/);
    // Helper itself: the suffix now carries a pagination hint.
    const cut = truncate(long, 10);
    expect(cut.length).toBeLessThanOrEqual(120);
    expect(cut).toContain('pass top/limit');
  });
});

describe('MCP results over the size limit', () => {
  const { toCallToolResult, fitJson } = require('../src/mcp/translate-result');

  it('drops whole rows from the longest list and says how many', () => {
    const rows = Array.from({ length: 500 }, (_, id) => ({ id, text: 'x'.repeat(1000) })),
      result = toCallToolResult({ query: 'q', results: rows, notes: ['a', 'b'] }),
      parsed = JSON.parse(result.content[0].text);
    expect(result.content[0].text.length).toBeLessThanOrEqual(100000);
    expect(parsed.results.length).toBeGreaterThan(80);
    expect(parsed.results[0]).toEqual(rows[0]);
    expect(parsed.notes).toEqual(['a', 'b']);
    expect(parsed._truncated).toContain(`${500 - parsed.results.length} more results`);
    expect(parsed._truncated).toContain('pass top/limit');
    expect(rows).toHaveLength(500);
  });

  it('shortens a text only when no list is left to shorten, and stays valid JSON', () => {
    const one = JSON.parse(fitJson({ memories: [{ id: 1, content: 'y'.repeat(5000) }] }, 2000));
    expect(one.memories[0].content.endsWith('…')).toBe(true);
    expect(one._truncated).toMatch(/^\d+ more characters of memories\[\]\.content/);
    const nested = JSON.parse(fitJson({ data: { groups: [{ files: Array(400).fill('src/a/file.js') }] } }, 1000));
    expect(nested._truncated).toMatch(/^\d+ more data\.groups\[\]\.files/);
  });

  it('leaves a result that fits exactly as it was', () => {
    expect(fitJson({ results: [1, 2] })).toBe('{"results":[1,2]}');
  });
});

describe('MCP arguments and paths', () => {
  const { tools } = require('../src/mcp/tools'),
    command = (name, params) => tools.find((t) => t.name === name).toCommand(params, { project: 'p' });

  it('memory-get takes one id, several, or neither', () => {
    expect(command('memory-get', { id: 4 }).args.id).toBe('4');
    expect(command('memory-get', { ids: [4, 7] }).args.id).toBe('4,7');
    expect(command('memory-get', { id: 1, ids: [4] }).args.id).toBe('1,4');
    expect(command('memory-get', { ids: '12,34' }).args.id).toBe('12,34');
    expect(command('memory-get', {}).error).toContain('id or ids');
    expect(tools.find((t) => t.name === 'memory-get').inputSchema.required || []).toEqual([]);
  });

  it('source passes several symbols and a budget', () => {
    expect(command('memory-code', { mode: 'source', repo: 'r', symbol: 'a,b', token_budget: 900 })).toEqual({
      cmd: 'get-code-source',
      args: { repo: 'r', symbol: 'a,b', 'token-budget': '900' },
    });
  });

  it('advertises no default for memory-doc top: a client that fills it in would cut a section to 20 characters', () => {
    expect(tools.find((t) => t.name === 'memory-doc').inputSchema.properties.top).not.toHaveProperty('default');
  });

  it('names the repo root once and makes the code paths relative to it', async () => {
    vi.resetModules();
    const db = require('../db');
    db.ensureDb();
    db.sqlRun("INSERT INTO code_repos (name, path) VALUES ('rooted', '/repo/rooted')");
    const { createServer } = require('../src/mcp/server'),
      { Client } = require('@modelcontextprotocol/sdk/client/index.js'),
      { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js'),
      server = createServer({
        dispatch: async () => ({ callers: [{ file_path: '/repo/rooted/src/a.js' }] }),
        project: 'rooted',
      }),
      client = new Client({ name: 't', version: '0' }),
      [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    const call = (repo) => client.callTool({ name: 'memory-code', arguments: { mode: 'callers', repo, symbol: 'x' } });
    expect(JSON.parse((await call('rooted')).content[0].text)).toEqual({
      paths_relative_to: '/repo/rooted',
      callers: [{ file_path: 'src/a.js' }],
    });
    expect(JSON.parse((await call('unknown')).content[0].text)).toEqual({
      callers: [{ file_path: '/repo/rooted/src/a.js' }],
    });
    await client.close();
  });
});

describe('memory-code and the indexed repo', () => {
  const fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path'),
    { execFileSync } = require('node:child_process');
  let folder, db, calls, answer, client;
  const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
        cwd: folder,
        encoding: 'utf8',
      }),
    index = (name) => {
      const head = git('rev-parse', 'HEAD').trim();
      db.sqlRun('DELETE FROM code_repos WHERE name = ?', [name]);
      db.sqlRun('INSERT INTO code_repos (name, path, head_commit) VALUES (?, ?, ?)', [name, folder, head]);
    },
    call = async (args) => (await client.callTool({ name: 'memory-code', arguments: args })).content[0].text;

  beforeEach(async () => {
    vi.resetModules();
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-mcp-repo-'));
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'one');
    db = require('../db');
    db.ensureDb();
    calls = [];
    answer = { ok: true };
    vi.stubEnv('CLAUDE_PROJECT_DIR', path.join(folder, 'src'));
    const { createServer } = require('../src/mcp/server'),
      { Client } = require('@modelcontextprotocol/sdk/client/index.js'),
      { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js'),
      [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 't', version: '0' });
    await Promise.all([
      client.connect(a),
      createServer({
        dispatch: async (cmd, args) => {
          calls.push([cmd, args.repo]);
          return answer;
        },
      }).connect(b),
    ]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await client.close();
    db.sqlRun('DELETE FROM code_repos');
    fs.rmSync(folder, { recursive: true });
  });

  it('a call without a repo means the one that contains the folder, also when it was indexed just now', async () => {
    await call({ mode: 'callers', symbol: 'x' });
    index('here');
    await call({ mode: 'callers', symbol: 'x' });
    await call({ mode: 'reindex-repo' });
    await call({ mode: 'callers', symbol: 'x', repo: 'other' });
    // These are about another folder, or about no index at all.
    await call({ mode: 'index-repo', path: '/elsewhere' });
    await call({ mode: 'reindex-repo', name: 'elsewhere' });
    await call({ mode: 'proof-state' });
    expect(calls).toEqual([
      ['call-hierarchy', undefined],
      ['call-hierarchy', 'here'],
      ['reindex-repo', 'here'],
      ['call-hierarchy', 'other'],
      ['index-repo', undefined],
      ['reindex-repo', undefined],
      ['proof-state', undefined],
    ]);
  });

  it('repo "all" searches every indexed repo, and leaves the paths whole', async () => {
    index('here');
    answer = { results: [{ repo: 'here', file: path.join(folder, 'a.js') }] };
    expect(await call({ mode: 'search', query: 'x', repo: 'all' })).toContain(path.join(folder, 'a.js'));
    expect(calls).toEqual([['search-code', 'all']]);
    const { tools } = require('../src/mcp/tools'),
      { repo } = tools.find((tool) => tool.name === 'memory-code').inputSchema.properties;
    expect(repo.description).toContain('"all"');
  });

  it('warns while the repo has commits that the index has not seen', async () => {
    const warning = /^_meta: freshness: stale_index — .*reindex/m;
    index('here');
    fs.writeFileSync(path.join(folder, 'new.js'), '//\n'); // not committed: says nothing about the index
    expect(await call({ mode: 'callers', symbol: 'x' })).not.toMatch(warning);

    git('commit', '-q', '--allow-empty', '-m', 'two');
    expect(await call({ mode: 'callers', symbol: 'x' })).toMatch(warning);
    expect(await call({ mode: 'proof-state' })).not.toMatch(warning);
    answer = { error: 'Symbol "x" not found' };
    expect(await call({ mode: 'callers', symbol: 'x' })).toMatch(warning);

    answer = { ok: true };
    index('here');
    expect(await call({ mode: 'callers', symbol: 'x' })).not.toMatch(warning);
  });
});

// --- end-to-end through SDK InMemoryTransport ---

describe('MCP server end-to-end (InMemoryTransport)', () => {
  it('lists all tools and calls memory-save → dispatch → result', async () => {
    vi.resetModules();

    // Fake dispatch: records calls, returns canned responses keyed by cmd.
    const calls = [],
      fakeDispatch = async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'save') {
          return { id: 42, title: args.title, saved: true };
        }
        if (cmd === 'search') {
          return { results: [{ id: 42, title: 'T', type: 'decision', snippet: 'S', _score: 0.9 }] };
        }
        return { ok: true };
      },
      { createServer } = require('../src/mcp/server'),
      { Client } = require('@modelcontextprotocol/sdk/client/index.js'),
      { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js'),
      server = createServer({ dispatch: fakeDispatch, project: 'e2e-project' }),
      client = new Client({ name: 'test-client', version: '0.0.0' }),
      [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    // Tools/list
    const toolsList = await client.listTools(),
      toolNames = toolsList.tools.map((t) => t.name);
    expect(toolNames).toContain('memory-save');
    expect(toolNames).toContain('memory-search');
    expect(toolsList.tools.find((t) => t.name === 'memory-save').inputSchema.type).toBe('object');

    // Tools/call — save
    const saveResult = await client.callTool({
        name: 'memory-save',
        arguments: { title: 'My Decision', content: 'Use X because Y' },
      }),
      parsed = (() => {
        expect(saveResult.isError).toBeUndefined();

        return JSON.parse(saveResult.content[0].text);
      })();
    expect(parsed.id).toBe(42);
    expect(parsed.title).toBe('My Decision');

    // Dispatch received the project-scoped args
    expect(calls[0].cmd).toBe('save');
    expect(calls[0].args.project).toBe('e2e-project');

    // Tools/call — search returns serialized object
    {
      const searchResult = await client.callTool({ name: 'memory-search', arguments: { query: 'decisions' } }),
        searchParsed = JSON.parse(searchResult.content[0].text);
      expect(searchParsed.results[0].id).toBe(42);

      // Unknown tool → error
      {
        const unknownResult = await client.callTool({ name: 'does_not_exist', arguments: {} });
        expect(unknownResult.isError).toBe(true);
        expect(unknownResult.content[0].text).toMatch(/Unknown tool/);

        // Unknown memory-code mode → error
        {
          const badMode = await client.callTool({ name: 'memory-code', arguments: { mode: 'not-a-mode' } });
          expect(badMode.isError).toBe(true);

          server.close?.();
          client.close?.();
        }
      }
    }
  });

  it('translates dispatch { error } into an MCP error result', async () => {
    vi.resetModules();
    const fakeDispatch = async () => ({ error: 'repo not indexed' }),
      { createServer } = require('../src/mcp/server'),
      { Client } = require('@modelcontextprotocol/sdk/client/index.js'),
      { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js'),
      server = createServer({ dispatch: fakeDispatch, project: 'p' }),
      client = new Client({ name: 'test-client', version: '0.0.0' }),
      [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    {
      const result = await client.callTool({ name: 'memory-search', arguments: { query: 'x' } });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/repo not indexed/);

      server.close?.();
      client.close?.();
    }
  });

  it('projectFromCwd derives project from a directory basename (case-preserved)', () => {
    const { projectFromCwd } = require('../src/mcp/server');
    expect(projectFromCwd('/home/user/MyProject')).toBe('MyProject');
    expect(projectFromCwd('/tmp/lapis-test')).toBe('lapis-test');
  });

  it('detectMcpProject prefers indexed repo path over cwd basename', () => {
    const dbPath = require.resolve('../db'),
      realDb = require(dbPath),
      prev = require.cache[dbPath].exports,
      { clearProjectDbCache } = require('../src/platform/project-db'),
      SNAPSHOT_TTL_ENV = 'LAPIS_REPO_SNAPSHOT_TTL_MS',
      prevTtl = process.env[SNAPSHOT_TTL_ENV];

    // The cross-process repos snapshot (a real file next to the shared dev DB,
    // Refreshed by any LaPis hook running on this machine) answers before the
    // Stubbed sqlJson is ever consulted, bypassing the exact seam this test
    // Exercises. Disable the layer for the duration — the same protocol as
    // Used by test/platform/project-db.test.js. Clearing happens while the
    // Layer is disabled so the real snapshot file is never unlinked.
    process.env[SNAPSHOT_TTL_ENV] = '0';
    clearProjectDbCache();

    require.cache[dbPath].exports = {
      ...realDb,
      sqlJson: (sql) => {
        if (sql.includes('code_repos')) {
          return [{ name: 'my-monorepo', path: '/repos/my-monorepo', indexed_at: '2026-01-01' }];
        }
        if (sql.includes('FROM observations')) {
          return [];
        }
        return realDb.sqlJson ? realDb.sqlJson(sql) : [];
      },
    };
    try {
      const { detectMcpProject } = require('../src/mcp/server');
      expect(detectMcpProject('/repos/my-monorepo/packages/foo')).toBe('my-monorepo');
    } finally {
      require.cache[dbPath].exports = prev;
      clearProjectDbCache(); // Layer still disabled: memory-only, no unlink
      if (prevTtl === undefined) {
        delete process.env[SNAPSHOT_TTL_ENV];
      } else {
        process.env[SNAPSHOT_TTL_ENV] = prevTtl;
      }
    }
  });
});

// --- startMcpServer error handling ---

describe('startMcpServer', () => {
  it('writes to stderr and exits non-zero when ensureDb() throws', async () => {
    // Swap the cached db module for one whose ensureDb() throws so we
    // Exercise the real error path without touching the real DB.
    const dbPath = require.resolve('../db'),
      realDb = (() => {
        // Ensure the module is cached so we can swap its exports.
        require(dbPath);

        return require.cache[dbPath].exports;
      })();
    require.cache[dbPath].exports = {
      ensureDb: () => {
        throw new Error('EACCES: ~/.lapis unwritable');
      },
    };

    {
      const stderrChunks = [],
        realStderrWrite = process.stderr.write.bind(process.stderr),
        realExit = process.exit;
      process.stderr.write = (chunk) => {
        stderrChunks.push(String(chunk));
        return true;
      };
      let exitCode = null,
        thrown = null;
      process.exit = (code) => {
        exitCode = code;
        // Throw to unwind startMcpServer before it reaches server.connect()
        throw new Error(`__synthetic_exit_${code}__`);
      };

      {
        const { startMcpServer } = require('../src/mcp/server');

        try {
          await startMcpServer();
        } catch (err) {
          thrown = err;
        } finally {
          process.stderr.write = realStderrWrite;
          process.exit = realExit;
          require.cache[dbPath].exports = realDb;
        }

        expect(thrown, 'startMcpServer should propagate the synthetic exit signal').not.toBeNull();
        expect(exitCode).toBe(1);
        expect(stderrChunks.join('')).toMatch(/lapis mcp: database initialization failed/);
        expect(stderrChunks.join('')).toMatch(/EACCES/);
      }
    }
  });
});

// --- helper ---

function sampleParams(name) {
  switch (name) {
    case 'memory-save':
      return { title: 'T', content: 'C' };
    case 'memory-save-classified':
      return { title: 'T', content: 'C' };
    case 'memory-search':
      return { query: 'q' };
    case 'memory-get':
    case 'memory-delete':
    case 'memory-related':
      return { id: 1 };
    case 'memory-update':
      return { id: 1, title: 'T' };
    case 'memory-load-context':
      return { query: 'q' };
    case 'memory-code':
      return { mode: 'outline', repo: 'r', file: 'src/foo.ts' };
    case 'memory-doc':
      return { mode: 'search', repo: 'r', query: 'q' };
    case 'memory-sync-code-trust':
      return { repo: 'r' };
    case 'index-status':
      return { job: 'j1' };
    default:
      return {};
  }
}
