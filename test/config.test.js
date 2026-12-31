const fs = require('fs'),
  path = require('path'),
  {
    stripJsoncComments,
    expandTilde,
    deepMerge,
    loadConfig,
    resetConfigCache,
    DEFAULTS,
    CONFIG_PATH,
    getConfig,
  } = require('../config');

describe('config.js', () => {
  const ORIGINAL_READ = fs.readFileSync,
    ORIGINAL_EXISTS = fs.existsSync,
    ORIGINAL_AUTO_INDEX = process.env.LAPIS_AUTO_INDEX;

  // Defaults are compared verbatim below; an ambient LAPIS_AUTO_INDEX (the
  // Vitest config sets it to 0 so hook tests never spawn an indexer) would
  // Legitimately override auto_index.enabled.
  beforeEach(() => {
    delete process.env.LAPIS_AUTO_INDEX;
  });

  afterEach(() => {
    fs.readFileSync = ORIGINAL_READ;
    fs.existsSync = ORIGINAL_EXISTS;
    if (ORIGINAL_AUTO_INDEX === undefined) {
      delete process.env.LAPIS_AUTO_INDEX;
    } else {
      process.env.LAPIS_AUTO_INDEX = ORIGINAL_AUTO_INDEX;
    }
    resetConfigCache();
  });

  describe('stripJsoncComments', () => {
    // Spaces instead of nothing: a syntax error must name the position in the user's file.
    it('replaces single-line comments with spaces', () => {
      const input = '{\n  // comment\n  "key": "value"\n}';
      expect(stripJsoncComments(input)).toBe('{\n            \n  "key": "value"\n}');
    });

    it('replaces multi-line comments with spaces, keeping the line breaks', () => {
      const input = '{/* a\nb */\n  "key": "value"\n}';
      expect(stripJsoncComments(input)).toBe('{    \n    \n  "key": "value"\n}');
    });

    it('drops trailing commas, also before a comment, but no comma inside a string', () => {
      const input = '{"list": [1, 2,], "text": ",]", "last": {"a": ",}",} , // end\n}';
      expect(JSON.parse(stripJsoncComments(input))).toEqual({ list: [1, 2], text: ',]', last: { a: ',}' } });
      expect(() => JSON.parse(stripJsoncComments('{"a": 1,,}'))).toThrow();
    });

    it('preserves // inside string values', () => {
      const input = '{"url": "https://example.com/path", "key": "value"}',
        result = stripJsoncComments(input);
      expect(() => JSON.parse(result)).not.toThrow();
      expect(JSON.parse(result).url).toBe('https://example.com/path');
    });

    it('preserves /* inside string values', () => {
      const input = '{"regex": "/** find *\\/ me */", "key": "value"}',
        result = stripJsoncComments(input);
      expect(() => JSON.parse(result)).not.toThrow();
      expect(JSON.parse(result).regex).toBe('/** find */ me */');
    });

    it('handles escaped quotes in strings before //', () => {
      const input = '{"msg": "say \\"hello\\"", // comment\n"other": true}',
        result = stripJsoncComments(input),
        parsed = JSON.parse(result);
      expect(parsed.msg).toBe('say "hello"');
      expect(parsed.other).toBe(true);
    });

    it('leaves only white space of comment-only input', () => {
      expect(stripJsoncComments('// only comment\n/* block */').trim()).toBe('');
    });

    it('handles empty string', () => {
      expect(stripJsoncComments('')).toBe('');
    });
  });

  describe('expandTilde', () => {
    it('expands ~/ to HOME', async () => {
      vi.resetModules();
      vi.stubEnv('LAPIS_HOME', '/tmp/lapis-tilde-test');
      try {
        const { expandTilde: expand } = await import('../config'),
          result = expand('~/foo/bar');
        expect(result).toBe(path.join('/tmp/lapis-tilde-test', 'foo', 'bar'));
      } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    });

    it('expands bare ~ to HOME', async () => {
      vi.resetModules();
      vi.stubEnv('LAPIS_HOME', '/tmp/lapis-tilde-test');
      try {
        const { expandTilde: expand } = await import('../config'),
          result = expand('~');
        expect(result).toBe(require('path').normalize('/tmp/lapis-tilde-test'));
      } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    });

    it('leaves absolute paths unchanged', () => {
      const result = expandTilde('/usr/local/bin');
      expect(result).toBe('/usr/local/bin');
    });

    it('leaves relative paths unchanged', () => {
      const result = expandTilde('foo/bar');
      expect(result).toBe('foo/bar');
    });

    it('leaves non-strings unchanged', () => {
      expect(expandTilde(42)).toBe(42);
      expect(expandTilde(null)).toBe(null);
    });

    it('leaves paths with ~ in the middle unchanged', () => {
      const result = expandTilde('/path/~user/file');
      expect(result).toBe('/path/~user/file');
    });
  });

  describe('deepMerge', () => {
    it('merges shallow properties', () => {
      expect(deepMerge({ a: 1, b: 2 }, { b: 3, c: 4 })).toEqual({ a: 1, b: 3, c: 4 });
    });

    it('merges nested objects recursively', () => {
      const target = { a: { x: 1, y: 2 }, b: 3 },
        source = { a: { y: 10, z: 20 } };
      expect(deepMerge(target, source)).toEqual({ a: { x: 1, y: 10, z: 20 }, b: 3 });
    });

    it('replaces arrays with source arrays', () => {
      expect(deepMerge({ items: [1, 2] }, { items: [3, 4] })).toEqual({ items: [3, 4] });
    });

    it('replaces null values', () => {
      expect(deepMerge({ key: 'val' }, { key: null })).toEqual({ key: null });
    });

    it('does not mutate target', () => {
      const target = { a: { x: 1 } };
      deepMerge(target, { a: { y: 2 } });
      expect(target.a).toEqual({ x: 1 });
    });

    it('returns new object', () => {
      const target = {},
        result = deepMerge(target, { a: 1 });
      expect(result).not.toBe(target);
    });
  });

  describe('loadConfig', () => {
    it('returns defaults when config file does not exist', () => {
      fs.readFileSync = () => {
        const e = new Error('ENOENT');
        e.code = 'ENOENT';
        throw e;
      };
      const cfg = loadConfig();
      expect(cfg).toEqual(DEFAULTS);
    });

    it('merges user config over defaults', () => {
      fs.readFileSync = () => '{"db_path": "/tmp/test.db", "busy_timeout_ms": 9999}';
      const cfg = loadConfig();
      expect(cfg.db_path).toBe('/tmp/test.db');
      expect(cfg.busy_timeout_ms).toBe(9999);
      expect(cfg.ranking).toEqual(DEFAULTS.ranking);
      expect(cfg.compact_every_n_sessions).toBe(DEFAULTS.compact_every_n_sessions);
    });

    it('strips JSONC comments before parsing', () => {
      fs.readFileSync = () => '{// comment\n"db_path": "/tmp/cleaned.db"\n}';
      const cfg = loadConfig();
      expect(cfg.db_path).toBe('/tmp/cleaned.db');
    });

    it('expands tilde in db_path and tier_config_path', async () => {
      // Config.js captures HOME from process.env at import time, so these
      // Tests must reload the module under a controlled LAPIS_HOME (hermetic
      // Against an ambient LAPIS_HOME export in the shell running the suite).
      vi.resetModules();
      vi.stubEnv('LAPIS_HOME', '/tmp/lapis-tilde-test');
      try {
        const { loadConfig: load, resetConfigCache: reset } = await import('../config'),
          cfg = (() => {
            reset();
            fs.readFileSync = () => '{"db_path": "~/my/db.db", "tier_config_path": "~/my/tier.jsonc"}';

            return load();
          })();
        expect(cfg.db_path).toBe(path.join('/tmp/lapis-tilde-test', 'my', 'db.db'));
        expect(cfg.tier_config_path).toBe(path.join('/tmp/lapis-tilde-test', 'my', 'tier.jsonc'));
      } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    });

    it.each([
      ['a missing comma', '{\n  // the shared database\n  "db_path": "/a.db"\n  "context_limit": 3\n}', 4, 3],
      ['a word without quotes', '{\n  /* one\n two */ "context": {"brief": index}\n}', 3, 30],
      ['a file that ends too early', '{\n  "context_limit":\n', 3, 1],
      ['an empty file', '', 1, 1],
      ['a file that is no object', '\n[]', 2, 1],
    ])('names file, line and column of %s, and never falls back to the defaults', (_name, text, line, column) => {
      fs.readFileSync = () => text;
      expect(() => loadConfig()).toThrow(`${CONFIG_PATH}: line ${line}, column ${column}: `);
    });

    it('stops on a file it cannot use, like on a syntax error', () => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      fs.readFileSync = () => {
        throw err;
      };
      expect(() => loadConfig()).toThrow(`${CONFIG_PATH}: permission denied`);
    });

    it('reports a mistake in one line, without the text around it', () => {
      fs.readFileSync = () => '{\n  "http_api_key": secret,\n  "db_path": "/a.db"\n}';
      expect(() => loadConfig()).toThrow(
        new Error(`Cannot use ${CONFIG_PATH}: line 2, column 19: Unexpected token 's'`),
      );
    });

    it('accepts the byte order mark that Windows editors write', () => {
      fs.readFileSync = () => '\uFEFF{"db_path": "/tmp/bom.db"}';
      expect(loadConfig().db_path).toBe('/tmp/bom.db');
    });

    it('silently returns defaults for ENOENT without console.error', () => {
      const err = new Error('not found');
      err.code = 'ENOENT';
      fs.readFileSync = () => {
        throw err;
      };
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {}),
        cfg = loadConfig();
      expect(cfg).toEqual(DEFAULTS);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    it('merges nested ranking config', () => {
      fs.readFileSync = () => '{"ranking": {"fts_relevance": 0.9}}';
      const cfg = loadConfig();
      expect(cfg.ranking.fts_relevance).toBe(0.9);
      expect(cfg.ranking.recency).toBe(DEFAULTS.ranking.recency);
      expect(cfg.ranking.trust).toBe(DEFAULTS.ranking.trust);
      expect(cfg.ranking.recall).toBe(DEFAULTS.ranking.recall);
    });
  });

  describe('getConfig in a running process', () => {
    it('keeps the last good settings while the file is broken, and says so once', () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {}),
        write = (text, seconds) => {
          fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
          fs.writeFileSync(CONFIG_PATH, text);
          fs.utimesSync(CONFIG_PATH, seconds, seconds);
        },
        now = Date.now() / 1000;
      try {
        write('{"context_limit": 7}', now);
        expect(getConfig().context_limit).toBe(7);
        write('{"context_limit": 8', now + 10);
        expect(getConfig().context_limit).toBe(7);
        expect(getConfig().context_limit).toBe(7);
        expect(spy).toHaveBeenCalledTimes(1);
        write('{"context_limit": 9}', now + 20);
        expect(getConfig().context_limit).toBe(9);
      } finally {
        spy.mockRestore();
        fs.rmSync(CONFIG_PATH, { force: true });
      }
    });

    it('throws on every call when there are no settings yet', () => {
      fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
      fs.writeFileSync(CONFIG_PATH, '{"db_path": ');
      resetConfigCache();
      try {
        expect(() => getConfig()).toThrow(CONFIG_PATH);
        expect(() => getConfig()).toThrow(CONFIG_PATH);
      } finally {
        fs.rmSync(CONFIG_PATH, { force: true });
      }
    });
  });

  it('a command with a broken config exits with 1, says where, and creates no database', () => {
    const { spawnSync } = require('child_process'),
      home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'lapis-broken-config-')),
      memoryDir = path.join(home, '.pi', 'memory'),
      stats = () =>
        spawnSync(process.execPath, [path.join(__dirname, '..', 'memory-store.js'), 'stats'], {
          encoding: 'utf8',
          env: { ...process.env, LAPIS_HOME: home },
        });
    try {
      fs.mkdirSync(memoryDir, { recursive: true });
      fs.writeFileSync(path.join(memoryDir, 'config.jsonc'), '{\n  "db_path": "~/shared.db"\n  "context_limit": 3\n}');
      const broken = stats();
      expect(broken.status).toBe(1);
      expect(broken.stderr).toContain(`${path.join(memoryDir, 'config.jsonc')}: line 3, column 3: `);
      expect(fs.readdirSync(memoryDir)).toEqual(['config.jsonc']);

      fs.writeFileSync(path.join(memoryDir, 'config.jsonc'), '{\n  "db_path": "~/shared.db", // ours\n}');
      expect(stats().status).toBe(0);
      expect(fs.existsSync(path.join(home, 'shared.db'))).toBe(true);
      expect(fs.existsSync(path.join(memoryDir, 'memory.db'))).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('with a broken config every hook skips its event with one line on stderr', () => {
    const { spawnSync } = require('child_process'),
      home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'lapis-broken-hooks-')),
      memoryDir = path.join(home, '.pi', 'memory'),
      hook = (args, payload) =>
        spawnSync(process.execPath, [path.join(__dirname, '..', 'memory-store.js'), ...args], {
          encoding: 'utf8',
          env: { ...process.env, LAPIS_HOME: home },
          input: JSON.stringify({ session_id: 's1', cwd: home, prompt: 'fix the parser', ...payload }),
        });
    try {
      fs.mkdirSync(memoryDir, { recursive: true });
      fs.writeFileSync(path.join(memoryDir, 'config.jsonc'), '{"db_path": ');
      for (const run of [
        hook(['claude-code', 'hook', 'SessionStart'], { source: 'startup' }),
        hook(['claude-code', 'hook', 'UserPromptSubmit']),
        hook(['claude-code', 'hook', 'Stop']),
        hook(['hermes', 'hook'], { hook_event_name: 'on_session_start' }),
        hook(['hermes', 'hook'], { hook_event_name: 'pre_llm_call', extra: { user_message: 'hello' } }),
      ]) {
        expect(run).toMatchObject({ status: 0, stdout: '' });
        expect(run.stderr).toMatch(/^[^\n]*config\.jsonc: line 1, column \d+: [^\n]*\n$/);
      }
      expect(fs.readdirSync(memoryDir)).toEqual(['config.jsonc']);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  describe('LAPIS_HOME env override', () => {
    const CONFIG_REAL = require.resolve('../config'),
      ORIGINAL_LAPIS = process.env.LAPIS_HOME,
      ORIGINAL_HOME = process.env.HOME;

    afterEach(() => {
      if (ORIGINAL_LAPIS === undefined) {
        delete process.env.LAPIS_HOME;
      } else {
        process.env.LAPIS_HOME = ORIGINAL_LAPIS;
      }
      if (ORIGINAL_HOME === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = ORIGINAL_HOME;
      }
      delete require.cache[CONFIG_REAL];
      resetConfigCache();
    });

    it('resolves the memory dir from LAPIS_HOME before HOME (db_path follows)', () => {
      process.env.LAPIS_HOME = '/opt/lapis-home';
      process.env.HOME = '/tmp/other-home';
      delete require.cache[CONFIG_REAL];
      const fresh = require('../config');
      expect(fresh.DEFAULTS.db_path).toBe(path.join('/opt/lapis-home', '.pi', 'memory', 'memory.db'));
      expect(fresh.DEFAULTS.tier_config_path).toBe(path.join('/opt/lapis-home', '.pi', 'memory', 'tier.jsonc'));
    });

    it('falls back to HOME when LAPIS_HOME is unset', () => {
      delete process.env.LAPIS_HOME;
      process.env.HOME = '/tmp/plain-home';
      delete require.cache[CONFIG_REAL];
      const fresh = require('../config');
      expect(fresh.DEFAULTS.db_path).toBe(path.join('/tmp/plain-home', '.pi', 'memory', 'memory.db'));
    });
  });
});
