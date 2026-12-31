export default {
  resolve: {
    extensions: ['.ts', '.js', '.mjs', '.cjs', '.json'],
  },
  test: {
    exclude: [
      '**/node_modules/**',
      '**/.git/**',
      '**/.worktrees/**',
      '**/bench/results/**',
      '**/bench/realworld/results/**',
      // Stryker creates per-mutant sandbox copies at .stryker-tmp/sandbox-*/test/.
      // Without this exclude, vitest re-discovers the sandboxed tests and runs
      // Them twice, causing pollution + confusing results. See stryker.config.mjs.
      '**/.stryker-tmp/**',
    ],
    globals: true,
    // Per-file LAPlS_HOME isolation (test/setup-lapis-home.js): every test
    // file gets a throwaway temp DB instead of writing to the PRODUCTION
    // ~/.pi/memory/memory.db — root-cause fix for ~10k test-* junk rows.
    setupFiles: ['test/setup-lapis-home.js'],
    // Hook-handler tests run against this very checkout; without this a
    // SessionStart/PreToolUse test could spawn a real background indexer.
    // Auto-index tests inject their own config, so they are unaffected.
    env: { LAPIS_AUTO_INDEX: '0', LAPIS_INDEX_ALLOW_NON_GIT: '1' },
    testTimeout: 30000,
    hookTimeout: 30000,
    retry: 2,
    reporters: ['verbose'],
    // Per-file LAPlS_HOME isolation (test/setup-lapis-home.js) gives every
    // test file its own SQLite DB + config home, so cross-file races on the
    // shared production DB are structurally gone. Parallelism ON.
    fileParallelism: true,
  },
};
