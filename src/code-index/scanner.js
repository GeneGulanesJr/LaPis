const path = require('path');
const fs = require('fs');
const { CODE_EXTENSIONS, IGNORE_DIRS_CODE } = require('../../utils');

const DEFAULT_MAX_FILE_SIZE = 1024 * 1024;
const DEFAULT_MAX_FILES = 20000;
// Linear-time replacement for the former polynomial-ReDoS secret-path regex
// /(^|[/\\])(\.env($|\.)|id_rsa$|id_dsa$|id_ecdsa$|id_ed25519$|.*\.(pem|key|p12|pfx)$)/i.
// That regex matched when, at the path start or right after any `/` or `\`,
// the remainder began with `.env` followed by end-of-path or `.`, began with
// an exact key name followed by end-of-path, or ended with a key extension.
const SECRET_KEY_NAMES = new Set(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']);
const SECRET_KEY_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx'];
// Data files named after what they hold: credentials.json, serviceAccountKey.json, client_secret_1.json, sa-key.json.
const DATA_FILE_RE = /\.(jsonc?|ya?ml)$/;
const SECRET_DATA_NAME_RE = /credential|secret|service[-_.]?account|adminsdk|^token\.|(^|[-_.])key\./;

function isSecretFilePath(filePath) {
  const s = filePath.toLowerCase();
  const n = s.length;
  let segStart = 0;
  for (let i = 0; i <= n; i++) {
    if (i === n || s[i] === '/' || s[i] === '\\') {
      if (s.startsWith('.env', segStart) && (i - segStart === 4 ? i === n : s.charCodeAt(segStart + 4) === 46)) {
        return true;
      }
      if (i === n && SECRET_KEY_NAMES.has(s.slice(segStart, i))) {
        return true;
      }
      segStart = i + 1;
    }
  }
  const name = s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1);
  return (
    SECRET_KEY_EXTENSIONS.some((ext) => s.endsWith(ext)) || (DATA_FILE_RE.test(name) && SECRET_DATA_NAME_RE.test(name))
  );
}
const SKIP_FILE_RE =
  /(^|[/\\])(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Gemfile\.lock|poetry\.lock|Cargo\.lock|composer\.lock|pipfile\.lock|bun\.lockb|bun\.lock|conan\.lock|mix\.lock|podfile\.lock|go\.sum|requirements\.txt\.lock|\.yarn\/integrity|package\.json|bower\.json|composer\.json|tsconfig\.json|tsconfig\.[^/\\]+\.json|jsconfig\.json|\.babelrc|babel\.config\.[^/\\]+|\.eslintrc|eslint\.config\.[^/\\]+|\.prettierrc|prettier\.config\.[^/\\]+|\.stylelintrc|manifest\.json|manifest\.webmanifest|\.node-version|\.nvmrc|\.tool-versions)$|\.lock$|\.lock\.json$/i;
const PRIORITY_DIRS = ['src/', 'lib/', 'pkg/', 'cmd/', 'internal/', 'app/', 'packages/'];

function shouldSkipDir(dirName, extraIgnoreDirs = []) {
  return dirName.startsWith('.') || IGNORE_DIRS_CODE.has(dirName) || extraIgnoreDirs.includes(dirName);
}

function isCodeFile(filePath) {
  return CODE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function loadIgnoreRules(repoPath, filename) {
  let ig;
  try {
    ig = require('ignore')();
  } catch {
    return null;
  }

  let added = false;

  function tryLoad(dir) {
    const ignorePath = path.join(dir, filename);
    try {
      const content = fs.readFileSync(ignorePath, 'utf-8');
      ig.add(content);
      added = true;
    } catch {}
  }

  let current = path.resolve(repoPath);
  const rootsToTry = [];

  // Walk up from repoPath, but stop at the Git repo boundary (directory containing .git/).
  // Git itself never loads .gitignore from parent directories outside the repo root.
  // Without this guard, a parent .gitignore with '*' (e.g. ~/.pi/agent/git/.gitignore)
  // Would cause the scanner to ignore every file in the repo.
  let limit = 20;
  while (limit-- > 0) {
    rootsToTry.push(current);
    // Stop walking up if this directory is a Git repo root.
    // This prevents parent .gitignore rules from leaking into the scan.
    try {
      if (fs.statSync(path.join(current, '.git')).isDirectory()) {
        break;
      }
    } catch {
      // .git doesn't exist here — keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  for (let i = rootsToTry.length - 1; i >= 0; i--) {
    tryLoad(rootsToTry[i]);
  }

  return added ? ig : null;
}

function loadGitignoreRules(repoPath) {
  return loadIgnoreRules(repoPath, '.gitignore');
}

function loadMemorycodeignoreRules(repoPath) {
  return loadIgnoreRules(repoPath, '.memorycodeignore');
}

function tryCreateIgnore(patterns) {
  if (!patterns || patterns.length === 0) {
    return null;
  }
  try {
    return require('ignore')().add(patterns);
  } catch {
    return null;
  }
}

function isBinaryFile(filePath, sampleSize = 8000) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(sampleSize);
      const bytesRead = fs.readSync(fd, buf, 0, sampleSize, 0);
      if (bytesRead === 0) {
        return false;
      }
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 0) {
          return true;
        }
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function pathIsInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function prioritySort(root) {
  return (a, b) => {
    const ar = path.relative(root, a).replace(/\\/g, '/');
    const br = path.relative(root, b).replace(/\\/g, '/');
    const ap = PRIORITY_DIRS.findIndex((prefix) => ar.startsWith(prefix));
    const bp = PRIORITY_DIRS.findIndex((prefix) => br.startsWith(prefix));
    const ai = ap === -1 ? PRIORITY_DIRS.length : ap;
    const bi = bp === -1 ? PRIORITY_DIRS.length : bp;
    if (ai !== bi) {
      return ai - bi;
    }
    return ar.localeCompare(br);
  };
}

// The ignore/size/binary rules shared by scanRepository's walk and createFileFilter.
function createScanRules(absRoot, options = {}) {
  const gitignoreIg = loadGitignoreRules(absRoot);
  const nestedGitignoreRules = [];
  const memorycodeignoreIg = loadMemorycodeignoreRules(absRoot);
  const extraIgnoreIg = tryCreateIgnore(options.extraIgnorePatterns || []);
  const maxFileSize = Number(options.maxFileSize || DEFAULT_MAX_FILE_SIZE);

  function addNestedGitignore(dir) {
    try {
      const ig = require('ignore')().add(fs.readFileSync(path.join(dir, '.gitignore'), 'utf-8'));
      const dirRel = path.relative(absRoot, dir);
      nestedGitignoreRules.push({ prefix: dirRel ? `${dirRel}${path.sep}` : '', ig });
    } catch {}
  }

  function ignoredBy(relativePath, isDir = false) {
    const rel = relativePath.replace(/\\/g, '/') + (isDir && !relativePath.endsWith(path.sep) ? '/' : '');
    if (gitignoreIg && (gitignoreIg.ignores(relativePath) || gitignoreIg.ignores(rel))) {
      return 'gitignore';
    }
    for (const rule of nestedGitignoreRules) {
      if (!relativePath.startsWith(rule.prefix)) {
        // oxlint-disable-next-line no-continue
        continue;
      }
      const local = relativePath.slice(rule.prefix.length).replace(/\\/g, '/');
      const localDir = local + (isDir && !local.endsWith('/') ? '/' : '');
      if (local && (rule.ig.ignores(local) || rule.ig.ignores(localDir))) {
        return 'gitignore';
      }
    }
    if (memorycodeignoreIg && (memorycodeignoreIg.ignores(relativePath) || memorycodeignoreIg.ignores(rel))) {
      return 'memorycodeignore';
    }
    if (extraIgnoreIg && (extraIgnoreIg.ignores(relativePath) || extraIgnoreIg.ignores(rel))) {
      return 'extraIgnore';
    }
    return null;
  }

  // Skip reason for a regular file (directories are checked separately), or null to index it.
  function fileSkipReason(fullPath, relativePath) {
    if (!isCodeFile(fullPath)) {
      return 'unsupportedExt';
    }
    const ignored = ignoredBy(relativePath, false);
    if (ignored) {
      return ignored;
    }
    if (isSecretFilePath(relativePath)) {
      return 'secret';
    }
    if (SKIP_FILE_RE.test(relativePath.replace(/\\/g, '/'))) {
      return 'lock';
    }
    let stats;
    try {
      stats = fs.statSync(fullPath);
    } catch {
      return 'unreadable';
    }
    if (maxFileSize > 0 && stats.size > maxFileSize) {
      return 'tooLarge';
    }
    if (isBinaryFile(fullPath)) {
      return 'binary';
    }
    return null;
  }

  return { addNestedGitignore, ignoredBy, fileSkipReason };
}

/**
 * Per-file predicate applying the same rules as scanRepository (built-in skip
 * dirs, .gitignore incl. nested, .memorycodeignore, size cap, binary, secret,
 * lock files) to paths that did not come from a directory walk, e.g. a git
 * delta. Returns the skip reason, or null when the file would be indexed.
 * Symlink handling is left to the caller; like scanRepository, paths are taken
 * relative to the lexical root (delta paths are mapped back onto it).
 */
function createFileFilter(repoPath, options = {}) {
  const root = path.resolve(repoPath),
    rules = createScanRules(root, options);
  const extraIgnoreDirs = options.ignoreDirs || [];
  const loadedDirs = new Set();
  const loadDir = (dir) => {
    if (!loadedDirs.has(dir)) {
      loadedDirs.add(dir);
      rules.addNestedGitignore(dir);
    }
  };
  return (filePath) => {
    const fullPath = path.resolve(root, filePath);
    const relativePath = path.relative(root, fullPath);
    if (!relativePath || !pathIsInside(root, fullPath)) {
      return 'pathTraversal';
    }
    let dir = root;
    loadDir(dir);
    for (const name of relativePath.split(path.sep).slice(0, -1)) {
      dir = path.join(dir, name);
      if (shouldSkipDir(name, extraIgnoreDirs)) {
        return 'builtIn';
      }
      const ignored = rules.ignoredBy(path.relative(root, dir), true);
      if (ignored) {
        return ignored;
      }
      loadDir(dir);
    }
    return rules.fileSkipReason(fullPath, relativePath);
  };
}

function scanRepository(repoPath, options = {}) {
  const results = [];
  const absRoot = path.resolve(repoPath);
  // Used only for the containment check below (pathIsInside), never for building
  // result paths. On macOS both /tmp and /var are themselves symlinks (to
  // /private/tmp and /private/var), so a repo root under either resolves to a
  // different string than the same root reached through realpathSync(fullPath)
  // on each descendant. Comparing unresolved absRoot against a resolved
  // descendant made every single entry look like it escaped the root, so the
  // whole tree was silently dropped as "path traversal". Resolving absRoot the
  // same way keeps the real security check (a symlink that actually escapes
  // the scanned tree) intact while fixing this false positive.
  let absRootReal = absRoot;
  try {
    absRootReal = fs.realpathSync(absRoot);
  } catch {
    // repoPath doesn't exist yet or isn't readable — fall back to unresolved.
  }
  const extraIgnoreDirs = options.ignoreDirs || [];
  const { addNestedGitignore, ignoredBy, fileSkipReason } = createScanRules(absRoot, options);
  const maxFiles = Number(options.maxFiles || DEFAULT_MAX_FILES);
  const followSymlinks = options.followSymlinks === true;
  const skipReport = {
    builtIn: {},
    gitignore: {},
    memorycodeignore: {},
    extraIgnore: {},
    unsupportedExt: 0,
    tooLarge: 0,
    binary: 0,
    secret: 0,
    lock: 0,
    symlink: 0,
    pathTraversal: 0,
    unreadable: 0,
    fileLimit: 0,
  };
  const ignoreFiles = options.onProgress || null;
  const reportScanProgress = options.onScanProgress || null;
  const scanStats = { dirsVisited: 0, entriesSeen: 0, codeFiles: 0, currentPath: '.', currentKind: 'directory' };

  function mark(reason, key, relativePath) {
    if (typeof skipReport[reason] === 'number') {
      skipReport[reason]++;
    } else {
      skipReport[reason][key] = (skipReport[reason][key] || 0) + 1;
    }
    if (ignoreFiles) {
      ignoreFiles(relativePath, reason);
    }
  }

  function maybeReportScanProgress(force = false) {
    if (!reportScanProgress) {
      return;
    }
    if (
      force ||
      scanStats.entriesSeen <= 10 ||
      scanStats.entriesSeen % 500 === 0 ||
      (scanStats.codeFiles > 0 && scanStats.codeFiles % 100 === 0)
    ) {
      reportScanProgress({ ...scanStats });
    }
  }

  function walk(dir) {
    scanStats.dirsVisited++;
    scanStats.currentPath = path.relative(absRoot, dir) || '.';
    scanStats.currentKind = 'directory';
    if (scanStats.dirsVisited <= 5 || scanStats.dirsVisited % 50 === 0) {
      maybeReportScanProgress(true);
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skipReport.unreadable++;
      return;
    }

    if (entries.some((entry) => entry.isFile() && entry.name === '.gitignore')) {
      addNestedGitignore(dir);
    }

    for (const entry of entries) {
      scanStats.entriesSeen++;
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.relative(absRoot, fullPath);
      scanStats.currentPath = relativePath;
      scanStats.currentKind = entry.isDirectory() ? 'directory' : 'file';
      if (entry.isSymbolicLink() && !followSymlinks) {
        mark('symlink', entry.name, relativePath);
        // oxlint-disable-next-line no-continue
        continue;
      }
      let resolved = fullPath;
      try {
        resolved = fs.realpathSync(fullPath);
      } catch {}
      if (!pathIsInside(absRootReal, resolved)) {
        mark('pathTraversal', entry.name, relativePath);
        // oxlint-disable-next-line no-continue
        continue;
      }
      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name, extraIgnoreDirs)) {
          mark('builtIn', entry.name, relativePath);
        } else {
          const ignored = ignoredBy(relativePath, true);
          if (ignored) {
            mark(ignored, entry.name, relativePath);
          } else {
            walk(fullPath);
          }
        }
      } else if (entry.isFile()) {
        const reason = fileSkipReason(fullPath, relativePath);
        if (reason === 'unsupportedExt') {
          skipReport.unsupportedExt++;
          maybeReportScanProgress();
          // oxlint-disable-next-line no-continue
          continue;
        }
        if (reason === 'unreadable') {
          skipReport.unreadable++;
          // oxlint-disable-next-line no-continue
          continue;
        }
        if (reason) {
          const key = reason === 'secret' || reason === 'lock' ? entry.name : path.extname(entry.name) || entry.name;
          mark(reason, key, relativePath);
          // oxlint-disable-next-line no-continue
          continue;
        }
        results.push(fullPath);
        scanStats.codeFiles++;
        maybeReportScanProgress();
      }
    }
  }

  walk(absRoot);
  if (results.length > maxFiles) {
    skipReport.fileLimit = results.length - maxFiles;
    results.sort(prioritySort(absRoot));
    results.length = maxFiles;
  }
  if (reportScanProgress) {
    reportScanProgress({ ...scanStats, done: true });
  }
  return { files: results, skipReport };
}

module.exports = {
  createFileFilter,
  isBinaryFile,
  isCodeFile,
  scanRepository,
  shouldSkipDir,
  loadGitignoreRules,
  pathIsInside,
  isSecretFilePath,
  SKIP_FILE_RE,
};
