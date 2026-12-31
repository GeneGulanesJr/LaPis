/**
 * Utils.js — Shared utilities for the LaPis Memory Layer
 *
 * Native-DB guards, directory walking, content hashing, and token estimation
 * shared across the CLI runtime (memory-store/cli, git-analysis, parse-code)
 * and the src/ feature modules.
 *
 * Issue #32: Duplicated utility functions across multiple files
 */

const crypto = require('crypto'),
  fs = require('fs'),
  path = require('path');

/* ── native DB guard ───────────────────────────────────────── */

/**
 * Guard that requires a native better-sqlite3 handle.
 * @param {object|null} db
 * @param {string} featureName label used in the error message
 * @returns {null|{ error: string }} `null` when usable, otherwise an `{ error }` object.
 */
function requireNativeDb(db, featureName) {
  if (!db || typeof db.prepare !== 'function') {
    return {
      error: `This operation requires a native SQLite backend (better-sqlite3). The CLI fallback does not support ${featureName}.`,
    };
  }
  return null;
}

/**
 * Wrap a feature function so its first arg is checked for a native DB handle.
 * Returns a function that yields `{ error }` when the handle is missing and
 * otherwise calls `fn(db, ...args)`.
 * @param {Function} fn feature implementation `(db, ...args) => *`
 * @param {string} featureName label used in the error message
 * @returns {Function} guarded `(db, ...args) => *`
 */
function withDb(fn, featureName) {
  return function _guarded(db, ...args) {
    if (!db || typeof db.prepare !== 'function') {
      return {
        error: `This operation requires a native SQLite backend (better-sqlite3). The CLI fallback does not support ${featureName}.`,
      };
    }
    return fn(db, ...args);
  };
}

/* ── ignore directories ────────────────────────────────────── */

{
  const IGNORE_DIRS_COMMON = new Set(['node_modules', '.git', '.next', '.nuxt', 'dist', 'build']),
    IGNORE_DIRS_CODE = new Set([...IGNORE_DIRS_COMMON, '.venv', 'coverage']),
    IGNORE_DIRS_DOCS = new Set([...IGNORE_DIRS_COMMON, '.svn', '.hg', '__pycache__', '.cache', '.pi', 'vendor']),
    /* ── file extension sets ────────────────────────────────────── */

    CODE_EXTENSIONS = new Set([
      '.js',
      '.jsx',
      '.mjs',
      '.cjs',
      '.ts',
      '.mts',
      '.cts',
      '.tsx',
      '.go',
      '.rs',
      '.py',
      '.pyw',
      '.sh',
      '.bash',
      '.json',
      '.jsonc',
      '.yaml',
      '.yml',
      '.html',
      '.css',
      '.scss',
      '.sql',
    ]),
    MD_EXTENSIONS = new Set(['.md', '.mdx']),
    DOC_EXTENSIONS = new Set(['.md', '.mdx', '.html', '.htm']);

  /* ── directory walking ──────────────────────────────────────── */

  function walkDirForCode(dirPath) {
    const results = [];
    function walk(dir) {
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith('.')) {
            // oxlint-disable-next-line no-continue
            continue;
          }
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!IGNORE_DIRS_CODE.has(entry.name)) {
              walk(fullPath);
            }
          } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
            results.push(fullPath);
          }
        }
      } catch {}
    }
    walk(dirPath);
    return results;
  }

  /** `skip` holds absolute paths of files and folders to leave out, in NFC. */
  function walkDirForDocs(dirPath, ignoreGlob, skip = new Set()) {
    const results = [],
      ignoreRe = ignoreGlob ? new RegExp(ignoreGlob.replace(/\*/g, '.*').replace(/\?/g, '.')) : null,
      // Globs are written with '/', so test them against '/'-separated paths on every OS.
      ignored = (p) => skip.has(p.normalize()) || (ignoreRe && ignoreRe.test(p.split(path.sep).join('/')));

    function walk(dir) {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) {
          // oxlint-disable-next-line no-continue
          continue;
        }
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (IGNORE_DIRS_DOCS.has(entry.name)) {
            // oxlint-disable-next-line no-continue
            continue;
          }
          if (ignored(fullPath)) {
            // oxlint-disable-next-line no-continue
            continue;
          }
          walk(fullPath);
        } else if (entry.isFile() && DOC_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          if (ignored(fullPath)) {
            // oxlint-disable-next-line no-continue
            continue;
          }
          results.push(fullPath);
        }
      }
    }

    walk(dirPath);
    return results;
  }

  /* ── content hashing ───────────────────────────────────────── */

  /**
   * Content hash: 16-char hex prefix of a SHA-256 digest (truncated, not full).
   * @param {string} content
   * @returns {string} 16-character hex string
   */
  function hashContent(content) {
    return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
  }

  /* ── skip callee names (shared between code-analysis and parse-code) ── */

  {
    const SKIP_CALLEE_NAMES = new Set([
      'if',
      'else',
      'for',
      'while',
      'do',
      'switch',
      'case',
      'try',
      'catch',
      'finally',
      'class',
      'function',
      'return',
      'throw',
      'new',
      'typeof',
      'instanceof',
      'void',
      'delete',
      'in',
      'of',
      'yield',
      'await',
      'async',
      'export',
      'const',
      'let',
      'var',
      'true',
      'false',
      'null',
      'undefined',
      'this',
      'super',
      'constructor',
      'extends',
      'static',
      'get',
      'set',
    ]);

    /* ── token estimation ──────────────────────────────────────── */

    const CHARS_PER_TOKEN = 3.5;

    /**
     * Rough token estimate: ceil(characterLength / 3.5). Objects are JSON-stringified first.
     * @param {string|object} bytesOrObj
     * @returns {number}
     */
    function estimateTokens(bytesOrObj) {
      const str = typeof bytesOrObj === 'string' ? bytesOrObj : JSON.stringify(bytesOrObj);
      return Math.ceil(str.length / CHARS_PER_TOKEN);
    }

    module.exports = {
      requireNativeDb,
      withDb,
      IGNORE_DIRS_COMMON,
      IGNORE_DIRS_CODE,
      IGNORE_DIRS_DOCS,
      CODE_EXTENSIONS,
      MD_EXTENSIONS,
      walkDirForCode,
      walkDirForDocs,
      hashContent,
      SKIP_CALLEE_NAMES,
      CHARS_PER_TOKEN,
      estimateTokens,
    };
  }
}
