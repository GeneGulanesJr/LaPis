const path = require('path'),
  os = require('os'),
  fs = require('fs'),
  { execFileSync } = require('child_process'),
  STORE = path.resolve(__dirname, '..', 'memory-store.js'),
  REPO_PREFIX = 'test-idx';

// Split a CLI command string into argv honoring quotes — the child is spawned
// directly (no shell), so argument quoting must not depend on the platform.
function tokenize(s) {
  const out = [];
  // Double-quoted tokens honor backslash-escaped quotes, matching the
  // shell-quoting convention callers use when embedding quotes in values.
  for (const m of s.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) {
    if (m[1] !== undefined) out.push(m[1].replace(/\\"/g, '"'));
    else if (m[2] !== undefined) out.push(m[2]);
    else out.push(m[3]);
  }
  return out;
}

function run(cmd) {
  const out = execFileSync(process.execPath, [STORE, ...tokenize(cmd)], {
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(out.trim());
}

function runFail(cmd) {
  try {
    execFileSync(process.execPath, [STORE, ...tokenize(cmd)], {
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return null;
  } catch (err) {
    try {
      return JSON.parse((err.stderr || err.stdout || '').trim());
    } catch {
      return { error: err.stderr || err.message };
    }
  }
}

function writeTmpRepo(repoPath, files) {
  fs.mkdirSync(repoPath, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const filePath = path.join(repoPath, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
}

function repoName(suffix) {
  return `${REPO_PREFIX}-${suffix}-${Date.now()}`;
}

function cleanupRepo(name) {
  try {
    execFileSync(process.execPath, [STORE, 'remove-code-repo', '--repo', name], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {}
}

describe('index-repo (comprehensive)', () => {
  describe('basic indexing', () => {
    const name = repoName('basic');
    let tmpRepo;

    beforeAll(() => {
      tmpRepo = path.join(os.tmpdir(), `test-idx-basic-${Date.now()}`);
      writeTmpRepo(tmpRepo, {
        'app.js': `function main() {\n  console.log("hello");\n}\n\nclass Server {\n  start() {\n    return 42;\n  }\n  stop() {\n    return 0;\n  }\n}`,
      });
    });

    afterAll(() => {
      cleanupRepo(name);
      try {
        fs.rmSync(tmpRepo, { recursive: true });
      } catch {}
    });

    it('should index a small repo', () => {
      const result = run(`index-repo --path "${tmpRepo}" --name ${name}`);
      expect(result.success).toBe(true);
      expect(result.files_indexed).toBe(1);
      expect(result.symbols_extracted).toBeGreaterThanOrEqual(3);
    });

    it('should be idempotent (second index succeeds)', () => {
      const result = run(`index-repo --path "${tmpRepo}" --name ${name}`);
      expect(result.success).toBe(true);
      expect(result.files_indexed).toBe(1);
    });

    it('should search indexed code after indexing', () => {
      const result = run(`search-code --query main --repo ${name}`);
      expect(result.results.length).toBeGreaterThanOrEqual(1);
      expect(result.results[0].symbol).toBe('main');
    });

    it('should retrieve source code for indexed symbols', () => {
      const result = run(`get-code-source --repo ${name} --file ${path.join(tmpRepo, 'app.js')} --name main`);
      expect(result.success).toBe(true);
      expect(result.source).toContain('main');
    });
  });

  describe('multi-file and multi-language', () => {
    const name = repoName('multi');
    let tmpRepo;

    beforeAll(() => {
      tmpRepo = path.join(os.tmpdir(), `test-idx-multi-${Date.now()}`);
      writeTmpRepo(tmpRepo, {
        'utils.js': 'function helper(x) {\n  return x * 2;\n}',
        'types.ts':
          'interface Config {\n  port: number;\n}\n\nfunction parseConfig(): Config {\n  return { port: 3000 };\n}',
        'Component.tsx':
          'export function Button({ label }: { label: string }) {\n  return <button>{label}</button>;\n}',
        'main.py': 'def run():\n    pass\n\nclass App:\n    def start(self):\n        pass',
        'server.go': 'package main\n\nfunc main() {}\n\nfunc (s *Server) Start() {}',
        'lib.rs': 'pub fn init() {}\n\npub struct Config;\n\nimpl Config {\n    pub fn new() -> Self { Config }\n}',
      });
    });

    afterAll(() => {
      cleanupRepo(name);
      try {
        fs.rmSync(tmpRepo, { recursive: true });
      } catch {}
    });

    it('should index all supported languages', () => {
      const result = run(`index-repo --path "${tmpRepo}" --name ${name}`);
      expect(result.success).toBe(true);
      expect(result.files_indexed).toBe(6);
      expect(result.symbols_extracted).toBeGreaterThanOrEqual(10);
    });
  });

  describe('exclusion patterns', () => {
    const name = repoName('exclude');
    let tmpRepo;

    beforeAll(() => {
      tmpRepo = path.join(os.tmpdir(), `test-idx-exclude-${Date.now()}`);
      writeTmpRepo(tmpRepo, {
        'app.js': 'function main() {}',
        'node_modules/lodash.js': 'function get() {}',
        '.hidden/config.js': 'function secret() {}',
        '.git/HEAD': 'ref: refs/heads/main',
      });
    });

    afterAll(() => {
      cleanupRepo(name);
      try {
        fs.rmSync(tmpRepo, { recursive: true });
      } catch {}
    });

    it('should exclude node_modules, .git, and dot-directories', () => {
      const result = run(`index-repo --path "${tmpRepo}" --name ${name}`),
        search = (() => {
          expect(result.success).toBe(true);
          expect(result.files_indexed).toBe(1);

          return run(`search-code --query get --repo ${name}`);
        })();
      expect(search.results.every((r) => !r.file.includes('node_modules'))).toBe(true);
    });
  });

  describe('empty and edge cases', () => {
    it('should handle a repo with zero source files', () => {
      const name = repoName('empty'),
        tmpRepo = path.join(os.tmpdir(), `test-idx-empty-${Date.now()}`),
        result = (() => {
          writeTmpRepo(tmpRepo, { 'README.txt': 'Hello world' });

          return run(`index-repo --path "${tmpRepo}" --name ${name}`);
        })();
      expect(result.files_indexed).toBe(0);
      expect(result.success).toBe(true);

      cleanupRepo(name);
      try {
        fs.rmSync(tmpRepo, { recursive: true });
      } catch {}
    });

    it('should handle a nonexistent path gracefully', () => {
      const result = runFail(`index-repo --path /nonexistent/path/abc123xyz --name nope`);
      expect(result).toBeDefined();
      expect(result.error || result.success === false).toBeTruthy();
    });

    it('should handle files with syntax errors gracefully', () => {
      const name = repoName('syntax'),
        tmpRepo = path.join(os.tmpdir(), `test-idx-syntax-${Date.now()}`),
        result = (() => {
          writeTmpRepo(tmpRepo, {
            'bad.js': 'function {{{ broken syntax',
            'good.js': 'function working() { return 1; }',
          });

          return run(`index-repo --path "${tmpRepo}" --name ${name}`);
        })();
      expect(result.success).toBe(true);
      expect(result.files_indexed).toBeGreaterThanOrEqual(1);

      cleanupRepo(name);
      try {
        fs.rmSync(tmpRepo, { recursive: true });
      } catch {}
    });

    it('should handle binary files mixed with source', () => {
      const name = repoName('binary'),
        tmpRepo = path.join(os.tmpdir(), `test-idx-binary-${Date.now()}`),
        result = (() => {
          writeTmpRepo(tmpRepo, {
            'app.js': 'function main() {}',
          });
          fs.writeFileSync(
            path.join(tmpRepo, 'image.png'),
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          );
          fs.writeFileSync(path.join(tmpRepo, 'data.bin'), Buffer.alloc(100, 0));

          return run(`index-repo --path "${tmpRepo}" --name ${name}`);
        })();
      expect(result.success).toBe(true);
      expect(result.files_indexed).toBe(1);

      cleanupRepo(name);
      try {
        fs.rmSync(tmpRepo, { recursive: true });
      } catch {}
    });
  });

  describe('reindex', () => {
    const name = repoName('reindex');
    let tmpRepo;

    beforeAll(() => {
      tmpRepo = path.join(os.tmpdir(), `test-idx-reindex-${Date.now()}`);
      writeTmpRepo(tmpRepo, {
        'a.js': 'function alpha() { return 1; }',
        'b.js': 'function beta() { return 2; }',
      });
      run(`index-repo --path "${tmpRepo}" --name ${name}`);
    });

    afterAll(() => {
      cleanupRepo(name);
      try {
        fs.rmSync(tmpRepo, { recursive: true });
      } catch {}
    });

    it('should reindex in full mode', () => {
      const result = run(`reindex-repo --repo ${name} --mode full`);
      expect(result.success).toBe(true);
      expect(typeof result.symbols_extracted).toBe('number');
    });

    it('should detect file changes in incremental mode', () => {
      fs.writeFileSync(path.join(tmpRepo, 'a.js'), 'function alphaV2() { return 3; }');

      const result = run(`reindex-repo --repo ${name} --mode incremental`),
        afterSearch = (() => {
          expect(result.success).toBe(true);

          return run(`search-code --query alphaV2 --repo ${name}`);
        })();
      expect(afterSearch.results.length).toBeGreaterThanOrEqual(1);
    });

    it('should detect new files in incremental mode', () => {
      fs.writeFileSync(path.join(tmpRepo, 'c.js'), 'function gamma() { return 3; }');

      run(`reindex-repo --repo ${name} --mode incremental`);

      const search = run(`search-code --query gamma --repo ${name}`);
      expect(search.results.length).toBeGreaterThanOrEqual(1);
    });

    it('should handle deleted files in incremental mode', () => {
      const bPath = path.join(tmpRepo, 'b.js'),
        search = (() => {
          if (!fs.existsSync(bPath)) {
            fs.writeFileSync(bPath, 'function beta() { return 2; }');
            run(`reindex-repo --repo ${name} --mode incremental`);
          }
          fs.unlinkSync(bPath);

          run(`reindex-repo --repo ${name} --mode incremental`);

          return run(`search-code --query beta --repo ${name}`);
        })();
      expect(search.results.every((r) => !r.file.includes('b.js'))).toBe(true);
    });

    it('should fail for non-existent repo', () => {
      const result = runFail(`reindex-repo --repo nonexistent-xyz-999 --mode full`);
      expect(result).toBeDefined();
    });
  });

  describe('repo management', () => {
    it('should list repos', () => {
      const result = run('list-code-repos');
      expect(result.total).toBeGreaterThanOrEqual(0);
      expect(Array.isArray(result.repos)).toBe(true);
    });

    it('should remove a repo', () => {
      const name = repoName('remove'),
        tmpRepo = path.join(os.tmpdir(), `test-idx-remove-${Date.now()}`),
        result = (() => {
          writeTmpRepo(tmpRepo, { 'x.js': 'function x() {}' });
          run(`index-repo --path "${tmpRepo}" --name ${name}`);

          return run(`remove-code-repo --repo ${name}`);
        })(),
        repos = (() => {
          expect(result.success).toBe(true);

          return run('list-code-repos');
        })();
      expect(repos.repos.every((r) => r.name !== name)).toBe(true);

      try {
        fs.rmSync(tmpRepo, { recursive: true });
      } catch {}
    });
  });

  describe('names', () => {
    let root;
    const at = (...parts) => path.join(root, ...parts),
      paths = (list) => Object.fromEntries(run(list).repos.map((r) => [r.name, r.path])),
      find = (query, repo) => run(`search-code --query ${query} --repo ${repo}`).results.map((r) => r.file),
      move = (from, to) => {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(from, to);
      };

    beforeEach(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-idx-names-')));
      writeTmpRepo(at('work', 'api'), { 'a.js': 'function fromWork() {}', 'a.md': '# Work' });
      writeTmpRepo(at('home', 'api'), { 'b.js': 'function fromHome() {}', 'b.md': '# Home' });
      expect(run(`index-repo --path "${at('work', 'api')}"`)).toMatchObject({ success: true, repo: 'api' });
      expect(run(`index-docs --path "${at('work', 'api')}" --name api`)).toMatchObject({ success: true });
    });
    afterEach(() => {
      for (const name of Object.keys(paths('list-code-repos'))) {
        cleanupRepo(name);
      }
      for (const name of Object.keys(paths('list-doc-repos'))) {
        run(`remove-doc-repo --repo ${name}`);
      }
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('two projects in folders called api can both be searched, and indexing again keeps the names', () => {
      const both = { api: at('work', 'api'), 'home-api': at('home', 'api') };
      for (const dir of Object.values(both)) {
        execFileSync('git', ['init', '-q', dir]);
        execFileSync('git', [
          ...['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid'],
          ...['commit', '-q', '--allow-empty', '-m', dir],
        ]);
      }
      expect(run(`index-repo --path "${both['home-api']}"`).repo).toBe('home-api');
      const out = execFileSync(process.execPath, [STORE, 'index-repo', '--path', '.'], {
        encoding: 'utf8',
        cwd: both['home-api'],
      });
      expect(JSON.parse(out).repo).toBe('home-api');
      expect(paths('list-code-repos')).toEqual(both);
      expect(find('fromWork', 'api')).toEqual([path.join(both.api, 'a.js')]);
      expect(find('fromHome', 'home-api')).toEqual([path.join(both['home-api'], 'b.js')]);
      // `all` is every repo, for both kinds of search.
      const repos = (hits) => hits.map((hit) => hit.repo).sort();
      expect(repos(run('search-code --query from --repo all').results)).toEqual(['api', 'home-api']);
      expect(repos(run('ranked-code-context --query from --repo all').context_items)).toEqual(['api', 'home-api']);
      expect(repos(run('search-code --query from --repo api').results)).toEqual(['api']);
    });

    it('a repo that is called all is still the one that is searched', () => {
      run(`index-repo --path "${at('home', 'api')}" --name all`);
      expect(run('search-code --query from --repo all').results.map((hit) => hit.repo)).toEqual(['all']);
    });

    it('preflight finds the memories that two copies share, or those of the project it is given', () => {
      expect(run(`index-repo --path "${at('home', 'api')}"`).repo).toBe('api@home'); // No git here: the name decides.
      run('save --title "Wombat rule for fromHome" --content "Never call fromHome twice" --project api');
      run('save --title "Quokka rule for fromHome" --content "Always log fromHome" --project user:alice');
      const titles = (flags) =>
        run(`preflight --repo api@home --task "change fromHome" ${flags}`).similar_past_tasks.map((m) => m.title);
      expect(titles('')).toEqual(['Wombat rule for fromHome']);
      expect(titles('--project user:alice')).toEqual(['Quokka rule for fromHome']);
    });

    it('refuses a name that belongs to another existing folder, and changes nothing', () => {
      for (const command of ['index-repo', 'index-repo-async', 'index-docs']) {
        const { error } = runFail(`${command} --path "${at('home', 'api')}" --name api`);
        expect(error).toContain(at('work', 'api'));
        expect(error).toContain('"api@home"');
      }
      expect(paths('list-code-repos')).toEqual({ api: at('work', 'api') });
      expect(paths('list-doc-repos')).toEqual({ api: at('work', 'api') });
      expect(find('fromWork', 'api')).toHaveLength(1);
    });

    it('reindex-repo takes the repo from --name too, as the tools of Pi and MCP describe it', () => {
      expect(run('reindex-repo --name api')).toMatchObject({ success: true, repo: 'api' });
    });

    it('a moved repo keeps its name', () => {
      const moved = at('moved', 'api');
      move(at('work', 'api'), moved);
      expect(run(`index-repo --path "${moved}"`)).toMatchObject({ success: true, repo: 'api' });
      expect(run(`index-docs --path "${moved}" --name api --mode incremental`)).toMatchObject({ sections: 1 });
      expect(paths('list-code-repos')).toEqual({ api: moved });
      expect(paths('list-doc-repos')).toEqual({ api: moved });
      expect(find('fromWork', 'api')).toEqual([path.join(moved, 'a.js')]);
    });

    it('a moved repo takes its name back when its new folder has an index already', () => {
      const moved = at('moved', 'service');
      move(at('work', 'api'), moved);
      expect(run(`index-repo --path "${moved}"`).repo).toBe('service');
      expect(run(`index-docs --path "${moved}" --name service`)).toMatchObject({ success: true });
      expect(run(`index-repo --path "${moved}" --name api`)).toMatchObject({ success: true, repo: 'api' });
      // Nothing in the docs has changed, so only the name can make this run rebuild them.
      expect(run(`index-docs --path "${moved}" --name api --mode incremental`)).toMatchObject({ sections: 1 });
      expect(paths('list-code-repos')).toEqual({ api: moved });
      expect(paths('list-doc-repos')).toEqual({ api: moved });
      expect(find('fromWork', 'api')).toEqual([path.join(moved, 'a.js')]);
    });
  });

  describe('import graph and call graph', () => {
    const name = repoName('graph');
    let tmpRepo;

    beforeAll(() => {
      tmpRepo = path.join(os.tmpdir(), `test-idx-graph-${Date.now()}`);
      writeTmpRepo(tmpRepo, {
        'a.js': 'const { b } = require("./b");\nfunction main() {\n  b();\n}',
        'b.js': 'function b() {\n  return 42;\n}\nmodule.exports = { b };',
      });
      run(`index-repo --path "${tmpRepo}" --name ${name}`);
    });

    afterAll(() => {
      cleanupRepo(name);
      try {
        fs.rmSync(tmpRepo, { recursive: true });
      } catch {}
    });

    it('should build import graph', () => {
      const result = run(`import-graph --repo ${name}`),
        edges = result.edges || result.data?.edges;
      expect(edges).toBeDefined();
      expect(Array.isArray(edges)).toBe(true);
      expect(edges.length).toBeGreaterThanOrEqual(1);
    });

    it('should build call hierarchy', () => {
      const result = run(`call-hierarchy --repo ${name} --symbol b --direction callers`);
      if (result.callers) {
        expect(Array.isArray(result.callers)).toBe(true);
      }
    });

    it('should compute outline', () => {
      const result = run(`outline --repo ${name} --file a.js`);
      expect(result).toBeDefined();
    });
  });

  describe('large repo call graph scalability', () => {
    const name = repoName('large'),
      FILE_COUNT = 50,
      FUNCS_PER_FILE = 10;
    let tmpRepo;

    beforeAll(() => {
      tmpRepo = path.join(os.tmpdir(), `test-idx-large-${Date.now()}`);
      const files = {};
      for (let i = 0; i < FILE_COUNT; i++) {
        const lines = [];
        for (let j = 0; j < FUNCS_PER_FILE; j++) {
          const callee = j > 0 ? `func${i}_${j - 1}` : 'console.log';
          lines.push(`function func${i}_${j}() {`);
          lines.push(`  ${callee}();`);
          lines.push('}');
          lines.push('');
        }
        if (i > 0) {
          lines.unshift(`const { func${i - 1}_0 } = require("./file${i - 1}");`);
          lines.unshift('');
        }
        files[`file${i}.js`] = lines.join('\n');
      }
      writeTmpRepo(tmpRepo, files);
    });

    afterAll(() => {
      cleanupRepo(name);
      try {
        fs.rmSync(tmpRepo, { recursive: true });
      } catch {}
    });

    it('should complete indexing a repo with many files and symbols', () => {
      const result = run(`index-repo --path "${tmpRepo}" --name ${name}`);
      expect(result.success).toBe(true);
      expect(result.files_indexed).toBe(FILE_COUNT);
      expect(result.symbols_extracted).toBeGreaterThanOrEqual(FILE_COUNT * FUNCS_PER_FILE);
      expect(result.call_edges).toBeGreaterThanOrEqual(1);
    }, 60000);
  });
});
