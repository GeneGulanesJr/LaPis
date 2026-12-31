'use strict';

/**
 * Claude Code bridge: `lapis claude-code install` — config writer.
 *
 * Claude Code has TWO separate config systems and this module never mixes them:
 *   - MCP servers → `.mcp.json` (project scope, committable) or `~/.claude.json`
 *     (user scope at the top-level `mcpServers` key; local scope under
 *     `projects[<cwd>].mcpServers`).
 *   - Hooks → `.claude/settings.json` (project, committable),
 *     `~/.claude/settings.json` (user), or `.claude/settings.local.json`
 *     (project, gitignored, machine-specific).
 *
 * Command-resolution strategies (portability ladder):
 *   - npx (default): `npx -y @genegulanesjr/lapis …` — portable, committable.
 *   - global bin (`--bin lapis` or any bare name on PATH): fastest direct-mode
 *     spawn, still committable because it is PATH-relative.
 *   - `--daemon`: after install, start a detached `lapis serve` and write the
 *     daemon lockfile so hook handlers POST to `/dispatch` instead of cold-starting.
 *   - local clone (`--bin <path>`): machine-specific absolute path → hooks go
 *     to `settings.local.json`, MCP goes to `~/.claude.json` local scope. The
 *     committable files are NEVER touched with a machine-specific path.
 *
 * Idempotency: re-install replaces the existing LaPis entries in place. Hook
 * handlers are identified by a sentinel (the `claude-code hook` argument
 * grammar only LaPis writes); MCP servers are deduped by server name AND by
 * resolved command string, so a rename via `--mcp-name` never leaves a stale
 * duplicate spawning a second server. An install of another kind replaces the
 * earlier one in the other files of this project (replaceEarlierInstall).
 */

const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os'),
  { EDIT_TOOLS } = require('./tool-map'),
  { git } = require('../verification/git'),
  PACKAGE_NAME = '@genegulanesjr/lapis',
  DEFAULT_MCP_NAME = 'lapis',
  CLAUDE_MD_START = '<!-- lapis:start -->',
  CLAUDE_MD_END = '<!-- lapis:end -->';

// --- flag parsing ---------------------------------------------------------

/**
 * Parse `install`/`uninstall` flags. Unknown flags throw so a typo never
 * silently installs the wrong config.
 */
function parseFlags(argv) {
  const flags = {
      global: false,
      mcpName: DEFAULT_MCP_NAME,
      claudeMd: true,
      bin: null,
      autoAllow: false,
      daemon: false,
      daemonPort: 9100,
    },
    args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--global') {
      flags.global = true;
    } else if (a === '--mcp-name') {
      const v = args[++i];
      if (!v || !/^[A-Za-z0-9_-]+$/.test(v)) {
        throw new Error('--mcp-name requires a value matching [A-Za-z0-9_-]+');
      }
      flags.mcpName = v;
    } else if (a === '--no-claude-md') {
      flags.claudeMd = false;
    } else if (a === '--bin') {
      const v = args[++i];
      if (!v) {
        throw new Error('--bin requires a path or command name');
      }
      flags.bin = v;
    } else if (a === '--auto-allow') {
      flags.autoAllow = true;
    } else if (a === '--daemon') {
      flags.daemon = true;
    } else if (a === '--daemon-port') {
      const v = Number(args[++i]);
      if (!Number.isInteger(v) || v <= 0 || v > 65535) {
        throw new Error('--daemon-port requires an integer between 1 and 65535');
      }
      flags.daemonPort = v;
    } else {
      throw new Error(`Unknown flag: ${a}`);
    }
  }
  return flags;
}

// --- command resolution ----------------------------------------------------

/**
 * Resolve how Claude Code should spawn LaPis.
 *
 * @returns {{ mode: string, command: string, baseArgs: string[], machineSpecific: boolean }}
 */
function resolveInvocation(flags, io) {
  const bin = flags.bin,
    hasSeparator = bin ? bin.includes('/') || bin.includes('\\') : undefined,
    abs = bin && hasSeparator ? path.resolve(io.cwd, bin) : undefined;
  if (!bin) {
    return { mode: 'npx', command: 'npx', baseArgs: ['-y', PACKAGE_NAME], machineSpecific: false };
  }
  if (!hasSeparator) {
    // Bare name on PATH (e.g. `--bin lapis` after a global npm install):
    // PATH-relative, so still committable.
    return { mode: 'global-bin', command: bin, baseArgs: [], machineSpecific: false };
  }
  if (abs.endsWith('.js') || abs.endsWith('.cjs') || abs.endsWith('.mjs')) {
    // `node <script>` works on every platform (Windows cannot exec-spawn a
    // Shebang script or a .cmd shim).
    return { mode: 'local-clone', command: 'node', baseArgs: [abs], machineSpecific: true };
  }
  return { mode: 'local-clone', command: abs, baseArgs: [], machineSpecific: true };
}

/**
 * Rewrite a machine-specific invocation for HOOK entries: a bin path inside
 * the project becomes `${CLAUDE_PROJECT_DIR}/<rel>` — Claude Code substitutes
 * that placeholder in exec-form hooks (both the `command` field and each
 * `args` element, per the hooks reference) and also exports it as an env var
 * on the spawned process. Hook config placeholders are NOT expanded for MCP
 * server entries, so the MCP entry keeps the absolute path; this only applies
 * to the hooks config system.
 */
function hookInvocationFor(invocation, { cwd, global: isGlobal }) {
  if (isGlobal || !invocation.machineSpecific) {
    return invocation;
  }
  const rewrite = (p) => {
    if (typeof p !== 'string' || !path.isAbsolute(p)) {
      return p;
    }
    const rel = path.relative(cwd, p);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return p;
    }
    return `\${CLAUDE_PROJECT_DIR}/${rel.split(path.sep).join('/')}`;
  };
  return {
    ...invocation,
    command: invocation.command === 'node' ? invocation.command : rewrite(invocation.command),
    baseArgs: invocation.baseArgs.map(rewrite),
  };
}

/** The single-string identity of an invocation, used for MCP dedupe. */
function commandString(entry) {
  const args = Array.isArray(entry?.args) ? entry.args : [];
  return [entry?.command, ...args].filter(Boolean).join(' ');
}

// --- sentinel identity -----------------------------------------------------

/**
 * True when a hook handler was written by LaPis. The sentinel is the exact
 * argument grammar the installer emits — an args array containing the adjacent
 * tokens `claude-code`, `hook`, `<Event>` — which holds for every resolution
 * strategy (npx, global bin, `node <script>`, arbitrary `--bin` paths). A
 * loose substring match would false-positive on user scripts with names like
 * `claude-code-hook.sh` and get them deleted on install/uninstall.
 */
function isLapisHookHandler(handler) {
  if (!handler || typeof handler !== 'object' || !Array.isArray(handler.args)) {
    return false;
  }
  const i = handler.args.indexOf('claude-code');
  return i !== -1 && handler.args[i + 1] === 'hook' && typeof handler.args[i + 2] === 'string';
}

// Exact package.json "bin" names plus their npm shim variants — a prefix match
// would claim unrelated servers like `lapis-dashboard` on uninstall.
const LAPIS_BIN_NAMES = new Set([
  'memory-store.js',
  ...['lapis', 'lapis-cc', 'lapis-mcp', 'memory-store'].flatMap((n) => [n, `${n}.cmd`, `${n}.ps1`]),
]);

/** Is this path/name a LaPis executable or entry script? */
function isLapisBinName(value) {
  const p = String(value || ''),
    base = path.basename(p).toLowerCase();
  if (base === 'cli.js') {
    // `cli.js` is a generic name: only LaPis's own (install always writes it
    // absolute) sits next to memory-store.js.
    return path.isAbsolute(p) && fs.existsSync(path.join(path.dirname(p), 'memory-store.js'));
  }
  return LAPIS_BIN_NAMES.has(base);
}

/**
 * True when an MCP server entry is a LaPis server (sentinel identity). This
 * must be precise enough for name-independent removal on uninstall, so a
 * generic `npx -y <other-package> mcp` or `node <other-server>.js mcp` must
 * NOT match: the entry has to spawn `mcp` via the published package name or a
 * LaPis-named bin/script.
 */
function isLapisMcpEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return false;
  }
  if (commandString(entry).includes(PACKAGE_NAME)) {
    return true;
  }
  const args = Array.isArray(entry.args) ? entry.args : [],
    base = !(args[args.length - 1] !== 'mcp') ? path.basename(String(entry.command || '')).toLowerCase() : undefined;
  if (args[args.length - 1] !== 'mcp') {
    return false;
  }
  if (base === 'node' || base === 'node.exe') {
    return isLapisBinName(args[0]);
  }
  return isLapisBinName(entry.command);
}

// --- hook config builder ---------------------------------------------------

/** Build one exec-form command hook handler. */
function hookHandler(invocation, event, { timeout, async: isAsync, ifRule, extraArgs = [] } = {}) {
  const handler = {
    type: 'command',
    command: invocation.command,
    args: [...invocation.baseArgs, 'claude-code', 'hook', event, ...extraArgs],
  };
  if (ifRule) {
    handler.if = ifRule;
  }
  if (typeof timeout === 'number') {
    handler.timeout = timeout;
  }
  if (isAsync) {
    handler.async = true;
  }
  return handler;
}

/**
 * The full LaPis hook configuration (issue #209 spec):
 *   - SessionStart `startup|resume|clear|fork` and `compact` as SEPARATE matcher
 *     groups (compact re-injects only; the handler branches on `source`).
 *   - PreToolUse `Read|Grep|Glob` (timeout 15), `Bash` gated per raw-search
 *     command via `if` rules, and `mcp__<name>__.*` for the memory-tool cadence.
 *   - UserPromptSubmit / PostToolUse / Stop / SessionEnd have NO matcher.
 *   - Heavy handlers run `async: true`: git-trust (PostToolUse `--only`
 *     split so tracking/mirroring stays synchronous) and Stop
 *     (passive-capture + checkpoint + dream).
 *
 * Bash command-prefix `if` rules are intentionally NOT used: Claude Code
 * evaluates `if` as a literal command-prefix match, so `cd repo && git pull`
 * or `ls | grep foo` would bypass the guardrail entirely. The Bash matcher is
 * a single bare `Bash` group and the handlers themselves do the real
 * classification (GIT_TRUST_OP_RE / RAW_CODE_DISCOVERY_RE), returning null
 * fast for non-matching commands (#225, #226).
 */
function buildHookGroups(invocation, mcpName) {
  const h = (event, opts) => hookHandler(invocation, event, opts);
  return {
    SessionStart: [
      { matcher: 'startup|resume|clear|fork', hooks: [h('SessionStart', { timeout: 30 })] },
      { matcher: 'compact', hooks: [h('SessionStart', { timeout: 30 })] },
    ],
    UserPromptSubmit: [{ hooks: [h('UserPromptSubmit', { timeout: 30 })] }],
    PreToolUse: [
      { matcher: 'Read|Grep|Glob', hooks: [h('PreToolUse', { timeout: 15 })] },
      { matcher: 'Bash', hooks: [h('PreToolUse', { timeout: 15 })] },
      { matcher: `mcp__${mcpName}__.*`, hooks: [h('PreToolUse', { timeout: 15 })] },
    ],
    // Matchers mirror postToolRole: other tools (Read, Grep, Glob, …) have no
    // PostToolUse role, so they must not spawn a hook process (#395).
    PostToolUse: [
      {
        matcher: `${[...EDIT_TOOLS].join('|')}|mcp__${mcpName}__.*`,
        // Tracking + tool-state mirroring stays synchronous so the next
        // PreToolUse sees fresh state (edit-track, exploredFiles, recall).
        hooks: [h('PostToolUse', { timeout: 15, extraArgs: ['--skip', 'git-trust'] })],
      },
      {
        matcher: 'Bash',
        // Git-trust is heavy (sync-code-trust over the repo) → background.
        // No `if` prefix rule: the handler's GIT_TRUST_OP_RE does the real
        // Check, so compound commands like `cd repo && git pull` are covered.
        // Also records check results (tsc, ESLint, Vitest, Jest, pytest).
        hooks: [h('PostToolUse', { timeout: 60, async: true, extraArgs: ['--only', 'git-trust'] })],
      },
    ],
    // A Bash command that exits non-zero skips PostToolUse; failing checks arrive here.
    PostToolUseFailure: [{ matcher: 'Bash', hooks: [h('PostToolUseFailure', { timeout: 60, async: true })] }],
    Stop: [
      // Synchronous so it can block: the check gate (new failures / unchecked edits).
      { hooks: [h('Stop', { timeout: 30, extraArgs: ['--only', 'verify-gate'] })] },
      { hooks: [h('Stop', { timeout: 60, async: true, extraArgs: ['--skip', 'verify-gate'] })] },
    ],
    SessionEnd: [{ hooks: [h('SessionEnd', { timeout: 30 })] }],
  };
}

/** The LaPis hooks in a settings object, as Claude Code compares them: the same command and arguments run once. */
function lapisHookIds(settings) {
  return Object.values(settings?.hooks || {})
    .flat()
    .flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []))
    .filter(isLapisHookHandler)
    .map((handler) => JSON.stringify([handler.command, handler.args]));
}

/** Remove every LaPis hook handler from a settings object (sentinel identity). */
function stripLapisHooks(settings) {
  if (!settings || typeof settings !== 'object' || !settings.hooks || typeof settings.hooks !== 'object') {
    return settings;
  }
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) {
      continue;
    }
    const kept = [];
    for (const group of groups) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const remaining = group.hooks.filter((handler) => !isLapisHookHandler(handler));
      if (remaining.length > 0) {
        kept.push({ ...group, hooks: remaining });
      }
    }
    if (kept.length > 0) {
      settings.hooks[event] = kept;
    } else {
      delete settings.hooks[event];
    }
  }
  // The (possibly now-empty) `hooks` key is kept in place so a re-install
  // Preserves key order (byte-identical idempotency); uninstall drops it.
  return settings;
}

/** Merge the LaPis hook groups into a settings object (strip-then-append). */
function mergeHookGroups(settings, groups) {
  stripLapisHooks(settings);
  if (!settings.hooks || typeof settings.hooks !== 'object') {
    settings.hooks = {};
  }
  for (const [event, lapisGroups] of Object.entries(groups)) {
    const existing = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
    settings.hooks[event] = [...existing, ...lapisGroups];
  }
  return settings;
}

// --- permissions (--auto-allow) --------------------------------------------

function autoAllowRule(mcpName) {
  return `mcp__${mcpName}__*`;
}

function addAutoAllow(settings, mcpName) {
  if (!settings.permissions || typeof settings.permissions !== 'object') {
    settings.permissions = {};
  }
  if (!Array.isArray(settings.permissions.allow)) {
    settings.permissions.allow = [];
  }
  const rule = autoAllowRule(mcpName);
  if (!settings.permissions.allow.includes(rule)) {
    settings.permissions.allow.push(rule);
  }
  return settings;
}

function removeAutoAllow(settings, mcpName) {
  const allow = settings?.permissions?.allow;
  if (!Array.isArray(allow)) {
    return settings;
  }
  const rule = autoAllowRule(mcpName);
  settings.permissions.allow = allow.filter((r) => r !== rule);
  if (settings.permissions.allow.length === 0) {
    delete settings.permissions.allow;
  }
  if (Object.keys(settings.permissions).length === 0) {
    delete settings.permissions;
  }
  return settings;
}

// --- MCP entry --------------------------------------------------------------

function buildMcpEntry(invocation) {
  return { command: invocation.command, args: [...invocation.baseArgs, 'mcp'] };
}

/**
 * Upsert the LaPis server into an `mcpServers` map. Dedupes by name (overwrite)
 * AND by resolved command string (a `--mcp-name` rename must not leave the old
 * entry spawning a second server).
 */
function upsertMcpServer(servers, mcpName, entry) {
  const target = commandString(entry);
  for (const [name, existing] of Object.entries(servers)) {
    if (name !== mcpName && isLapisMcpEntry(existing) && commandString(existing) === target) {
      delete servers[name];
    }
  }
  servers[mcpName] = entry;
  return servers;
}

// --- JSON + CLAUDE.md file I/O ----------------------------------------------

/** Read a JSON config file. Missing → {}. Corrupt → throw (never clobber). */
function readJson(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      return {};
    }
    throw e;
  }
  if (!raw.trim()) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`Refusing to overwrite corrupt JSON at ${filePath}: ${e.message}`, { cause: e });
  }
}

/**
 * Atomic write (temp file + rename, same pattern as state-store.js): a crash
 * or ENOSPC mid-write must never leave a truncated config — `~/.claude.json`
 * also holds the user's OAuth state. Preserves the existing file mode
 * (`~/.claude.json` is typically 0600).
 *
 * Returns false and writes nothing when the path is a symlink: the rename
 * would replace a dotfiles-managed link with a regular file, and writing
 * through it would let a repo-committed link redirect the write.
 */
function writeJson(filePath, value) {
  if (isSymlink(filePath)) {
    return false;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let mode;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch {
    // New file → default mode.
  }
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmpPath,
    `${JSON.stringify(value, null, 2)}\n`,
    mode === undefined ? { encoding: 'utf8' } : { encoding: 'utf8', mode },
  );
  if (mode !== undefined) {
    // WriteFileSync's mode only applies at creation; enforce it explicitly.
    fs.chmodSync(tmpPath, mode);
  }
  fs.renameSync(tmpPath, filePath);
  return true;
}

/** True when the path itself is a symlink (lstat — never follows it). */
function isSymlink(filePath) {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

/** True when a config object carries no meaningful keys anymore. */
function isEmptyConfig(value) {
  if (!value || typeof value !== 'object') {
    return true;
  }
  return Object.entries(value).every(([, v]) => {
    if (v === null || v === undefined) {
      return true;
    }
    if (Array.isArray(v)) {
      return v.length === 0;
    }
    if (typeof v === 'object') {
      return isEmptyConfig(v);
    }
    return false;
  });
}

/**
 * Write back a mutated config, deleting the file when nothing remains.
 * Returns false (file untouched) for a symlink, true otherwise.
 */
function writeJsonOrRemove(filePath, value) {
  if (isSymlink(filePath)) {
    return false;
  }
  if (isEmptyConfig(value)) {
    try {
      fs.unlinkSync(filePath);
    } catch (e) {
      if (e.code !== 'ENOENT') {
        throw e;
      }
    }
    return true;
  }
  return writeJson(filePath, value);
}

/**
 * The CLAUDE.md memory-usage protocol block — the Claude Code equivalent of
 * the repo's AGENTS.md "Protocols" section, delimited so re-install replaces
 * it in place and uninstall removes exactly this block.
 */
function claudeMdBlock(mcpName) {
  return [
    CLAUDE_MD_START,
    '## LaPis Memory Protocol',
    '',
    `LaPis is the persistent memory stack for this workspace (MCP tools prefixed \`mcp__${mcpName}__\`).`,
    '',
    '### Code & doc retrieval',
    '',
    '- Use native Read/Grep/Glob freely for reading files and exact-name searches.',
    '- Reach for `memory-code` when it answers what grep cannot: callers, callees,',
    '  blast-radius, deps, cycles, hotspots, or a `search` by words from names, comments',
    '  and code (it knows no synonyms: try other words before you give up).',
    '- `memory-doc` does the same for docs (search, outline, backlinks, glossary).',
    '',
    '### Persistent memory',
    '',
    '- `memory-save` — decisions, bugfixes, architecture constraints, patterns, discoveries.',
    '  It checks for duplicates itself.',
    '- `memory-search` — before making decisions, to avoid repeating past mistakes or',
    '  re-deciding settled questions.',
    '- `memory-get` / `memory-related` — read one or several memories in full / find',
    '  memories linked to the same code symbol.',
    '- A saved decision stands until the user changes it. Being asked about it, or its',
    '  age, does not make it stale: follow it and cite it. If the code now contradicts',
    '  it, say so and ask before going against it.',
    '- `memory-update` / `memory-delete` — fix or remove a memory in place (not a new',
    '  correction entry), only when the user says it is wrong or the code shows it no',
    '  longer holds.',
    '',
    '### Content format for saves',
    '',
    'Use **What/Why/Where/Learned** in the content field:',
    '',
    '```',
    '**What**: …',
    '**Why**: …',
    '**Where**: …',
    '**Learned**: …',
    '```',
    CLAUDE_MD_END,
  ].join('\n');
}

/**
 * Read a CLAUDE.md file WITHOUT following a symlink. A symlinked CLAUDE.md is
 * unexpected for a project memory-protocol file and is a known arbitrary-file-
 * write vector for a malicious repo (commit `.claude/CLAUDE.md` → `~/.bashrc`,
 * then `install` writes through the link). Treat a symlink as absent so we
 * neither leak the target's contents into the block nor write back through it.
 * Returns { existed: bool, content: string }.
 */
function readClaudeMdSafe(filePath) {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      return { existed: false, content: '' };
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      throw e;
    }
    return { existed: false, content: '' };
  }
  try {
    return { existed: true, content: fs.readFileSync(filePath, 'utf8') };
  } catch (e) {
    if (e.code === 'ENOENT') {
      return { existed: false, content: '' };
    }
    throw e;
  }
}

/**
 * Atomic text write (temp + rename), matching writeJson's discipline so a crash
 * mid-write never leaves a truncated file and a symlink at the path is REPLACED
 * by a regular file rather than written through. The previous direct
 * writeFileSync followed symlinks (see readClaudeMdSafe).
 */
function writeTextAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Insert or replace the delimited LaPis block in a CLAUDE.md file. A symlink
 * (e.g. `CLAUDE.md -> AGENTS.md`) is left alone — neither written through nor
 * replaced — and false is returned so the caller can warn.
 */
function upsertClaudeMdBlock(filePath, block) {
  if (isSymlink(filePath)) {
    return false;
  }
  const { content: existing } = readClaudeMdSafe(filePath),
    start = existing.indexOf(CLAUDE_MD_START),
    end = existing.indexOf(CLAUDE_MD_END);

  let next;
  if (start !== -1 && end !== -1 && end > start) {
    next = existing.slice(0, start) + block + existing.slice(end + CLAUDE_MD_END.length);
  } else if (existing.trim()) {
    next = `${existing.replace(/\n*$/, '\n\n')}${block}\n`;
  } else {
    next = `${block}\n`;
  }
  writeTextAtomic(filePath, next);
  return true;
}

/** Remove the delimited LaPis block; delete the file when nothing else remains. */
function removeClaudeMdBlock(filePath) {
  const { existed, content: existing } = readClaudeMdSafe(filePath),
    start = existing.indexOf(CLAUDE_MD_START),
    end = existing.indexOf(CLAUDE_MD_END),
    next = !(start === -1 || end === -1 || end <= start)
      ? (existing.slice(0, start) + existing.slice(end + CLAUDE_MD_END.length)).replace(/\n{3,}/g, '\n\n')
      : undefined;
  // Missing, or a symlink (readClaudeMdSafe treats it as absent): leave it be.
  if (!existed) {
    return false;
  }

  if (start === -1 || end === -1 || end <= start) {
    return false;
  }
  if (!next.trim()) {
    fs.unlinkSync(filePath);
  } else {
    writeTextAtomic(filePath, next);
  }
  return true;
}

// --- path routing ------------------------------------------------------------

function resolveIo(io = {}) {
  const home = io.home || process.env.HOME || process.env.USERPROFILE || os.homedir(),
    cwd = path.resolve(io.cwd || process.cwd()),
    log = io.log || ((line) => process.stdout.write(`${line}\n`));
  return { home, cwd, log };
}

function configPaths({ home, cwd }) {
  return {
    projectMcp: path.join(cwd, '.mcp.json'),
    projectSettings: path.join(cwd, '.claude', 'settings.json'),
    localSettings: path.join(cwd, '.claude', 'settings.local.json'),
    projectClaudeMd: path.join(cwd, '.claude', 'CLAUDE.md'),
    userSettings: path.join(home, '.claude', 'settings.json'),
    userClaudeMd: path.join(home, '.claude', 'CLAUDE.md'),
    claudeJson: path.join(home, '.claude.json'),
  };
}

/**
 * Route the two config systems for this install shape.
 *
 * | shape                     | MCP target                              | hooks target          |
 * | project (default)         | .mcp.json                               | .claude/settings.json |
 * | project + machine `--bin` | ~/.claude.json projects[cwd].mcpServers | settings.local.json   |
 * | --global                  | ~/.claude.json mcpServers (user scope)  | ~/.claude/settings.json |
 */
/** Key Claude Code uses for a project in ~/.claude.json: forward slashes on Windows (#385). */
function claudeProjectKey(cwd, platform = process.platform) {
  return platform === 'win32' ? cwd.replace(/\\/g, '/') : cwd;
}

function routeTargets(flags, invocation, paths, cwd) {
  if (flags.global) {
    return {
      hooksFile: paths.userSettings,
      claudeMdFile: paths.userClaudeMd,
      mcp: { kind: 'user', file: paths.claudeJson },
    };
  }
  if (invocation.machineSpecific) {
    return {
      hooksFile: paths.localSettings,
      claudeMdFile: paths.projectClaudeMd,
      mcp: { kind: 'local', file: paths.claudeJson, projectKey: claudeProjectKey(cwd) },
    };
  }
  return {
    hooksFile: paths.projectSettings,
    claudeMdFile: paths.projectClaudeMd,
    mcp: { kind: 'project', file: paths.projectMcp },
  };
}

/** Get (creating as needed) the mcpServers map for a routed MCP target. */
function mcpServersFor(config, target) {
  if (target.kind === 'project' || target.kind === 'user') {
    if (!config.mcpServers || typeof config.mcpServers !== 'object') {
      config.mcpServers = {};
    }
    return config.mcpServers;
  }
  // Local scope: ~/.claude.json → projects[<cwd>].mcpServers
  if (!config.projects || typeof config.projects !== 'object') {
    config.projects = {};
  }
  if (!config.projects[target.projectKey] || typeof config.projects[target.projectKey] !== 'object') {
    config.projects[target.projectKey] = {};
  }
  const project = config.projects[target.projectKey];
  if (!project.mcpServers || typeof project.mcpServers !== 'object') {
    project.mcpServers = {};
  }
  return project.mcpServers;
}

// --- install ------------------------------------------------------------------

/** Whether a file is in git, so that it belongs to everyone who works on the project. */
function inGit(file) {
  try {
    git(path.dirname(file), ['ls-files', '--error-unmatch', '--', path.basename(file)]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Take an install of another kind out of this project's other files: Claude Code
 * reads them all, so its hooks would run next to the new ones, and its server could
 * win over the new one. Left alone: a file in git, and the install for all projects.
 *
 * @returns {{ removed: string[], twice: string[] }} cleaned files, and those whose hooks run next to the new ones
 */
function replaceEarlierInstall({ paths, targets, groups, mcpName, mcpEntry, projectKey }) {
  const installed = new Set(lapisHookIds({ hooks: groups })),
    removed = [],
    twice = [];
  for (const file of new Set([paths.localSettings, paths.projectSettings, paths.userSettings])) {
    const settings = readJson(file);
    if (file === targets.hooksFile || lapisHookIds(settings).every((id) => installed.has(id))) {
      continue;
    }
    // In the home folder the project's settings are the user's.
    const mine = file !== paths.userSettings && (file === paths.localSettings || !inGit(file));
    (mine && writeJsonOrRemove(file, stripLapisHooks(settings)) ? removed : twice).push(file);
  }
  for (const [kind, file] of [
    ['local', paths.claudeJson],
    ['project', paths.projectMcp],
  ]) {
    const config = readJson(file),
      servers = mcpServersFor(config, { kind, projectKey }),
      others = Object.keys(servers).filter(
        (name) =>
          isLapisMcpEntry(servers[name]) &&
          (name !== mcpName || commandString(servers[name]) !== commandString(mcpEntry)),
      );
    if (kind === targets.mcp.kind || others.length === 0 || (kind === 'project' && inGit(file))) {
      continue;
    }
    for (const name of others) {
      delete servers[name];
    }
    // ~/.claude.json holds more than servers: never delete it.
    if (kind === 'project' ? writeJsonOrRemove(file, config) : writeJson(file, config)) {
      removed.push(file);
    }
  }
  return { removed, twice };
}

/**
 * Run `lapis claude-code install`.
 *
 * @param {string[]} argv  flags after `install`
 * @param {{ cwd?: string, home?: string, log?: Function }} [io]  injectable for tests
 * @returns {{ written: string[], mcpScope: string, mcpName: string, invocation: object, daemon: object|null }}
 */
async function runInstall(argv, io) {
  const flags = parseFlags(argv),
    { home, cwd, log } = resolveIo(io),
    invocation = resolveInvocation(flags, { cwd }),
    paths = configPaths({ home, cwd }),
    targets = routeTargets(flags, invocation, paths, cwd),
    written = [],
    skipped = [],
    // READ PHASE — parse every target file before writing any of them, so a
    // Corrupt file aborts the whole install instead of leaving a half-installed
    // State (readJson throws on corrupt JSON rather than clobbering it). Also
    // the files that replaceEarlierInstall reads.
    [mcpConfig, settings] = [
      targets.mcp.file,
      targets.hooksFile,
      ...[paths.localSettings, paths.projectSettings, paths.userSettings, paths.projectMcp, paths.claudeJson],
    ].map(readJson),
    groups = (() => {
      // WRITE PHASE.
      // 1. MCP server config (one of the two config systems).
      upsertMcpServer(mcpServersFor(mcpConfig, targets.mcp), flags.mcpName, buildMcpEntry(invocation));
      (writeJson(targets.mcp.file, mcpConfig) ? written : skipped).push(targets.mcp.file);

      // 2. Hooks config (the other config system) — plus optional auto-allow.

      return buildHookGroups(hookInvocationFor(invocation, { cwd, global: flags.global }), flags.mcpName);
    })(),
    dispatchMode = (() => {
      mergeHookGroups(settings, groups);
      if (flags.autoAllow) {
        addAutoAllow(settings, flags.mcpName);
      }
      (writeJson(targets.hooksFile, settings) ? written : skipped).push(targets.hooksFile);

      // 3. CLAUDE.md memory protocol block (optional, default on).
      if (flags.claudeMd) {
        (upsertClaudeMdBlock(targets.claudeMdFile, claudeMdBlock(flags.mcpName)) ? written : skipped).push(
          targets.claudeMdFile,
        );
      }

      return flags.daemon ? 'daemon' : invocation.mode;
    })(),
    // Not when a symlink kept the new entries out: the earlier install is all there is.
    { removed, twice } = [targets.hooksFile, targets.mcp.file].some((file) => skipped.includes(file))
      ? { removed: [], twice: [] }
      : replaceEarlierInstall({
          paths,
          targets,
          groups,
          mcpName: flags.mcpName,
          mcpEntry: buildMcpEntry(invocation),
          projectKey: claudeProjectKey(cwd),
        });
  log(`Installed LaPis for Claude Code (${dispatchMode} dispatch).`);
  log(`  MCP server "${flags.mcpName}" (${targets.mcp.kind} scope) → ${targets.mcp.file}`);
  log(`  Hooks → ${targets.hooksFile}`);
  if (flags.claudeMd) {
    log(`  Memory protocol → ${targets.claudeMdFile}`);
  }
  for (const file of removed) {
    log(`  Removed the earlier install from ${file}`);
  }
  for (const file of twice) {
    log('');
    log(`Warning: ${file} has LaPis hooks too, so every hook runs twice in this project.`);
    if (file === paths.userSettings) {
      log('  They are for all your projects, so install left them alone. Keep one of the two:');
      log('  `lapis claude-code uninstall` takes LaPis out of this project, with --global out of all others.');
    } else {
      const why = isSymlink(file) ? 'a symlink' : 'in git, so your team may use them';
      log(`  The file is ${why}: install left it alone. Keep one of the two:`);
      log(
        `  ${flags.global ? 'run `uninstall --global`' : "repeat the team's `install`"} to go back to theirs, or remove theirs from that file.`,
      );
    }
  }
  if (targets.mcp.kind === 'project') {
    log('');
    log('Note: project .mcp.json servers require first-use approval — the server shows');
    log('"⏸ Pending approval" until you approve it via /mcp inside an interactive `claude` session.');
  }
  if (targets.hooksFile === paths.localSettings) {
    log('');
    log('Note: .claude/settings.local.json holds a machine-specific path; keep it gitignored.');
  }
  for (const file of skipped) {
    log(`Warning: ${file} is a symlink — left untouched (LaPis never writes through or replaces a link).`);
    log('  Add the LaPis config to the link target by hand, or replace the link with a regular file and re-run.');
  }
  if (!flags.autoAllow) {
    log(`Tip: pass --auto-allow to pre-approve mcp__${flags.mcpName}__* tool permissions.`);
  }

  let daemon = null;
  if (flags.daemon) {
    const { runStart } = require('./daemon');
    daemon = await runStart(['--detached', '--port', String(flags.daemonPort)], io);
    log('');
    if (daemon?.alreadyRunning && daemon?.mismatch) {
      // RunStart already warned; report the port hooks will actually POST to.
      log(
        `Daemon mode requested port ${flags.daemonPort}, but the running daemon is on port ${daemon.port}` +
          ` — hooks will POST to port ${daemon.port}. Run \`lapis claude-code stop\` to relocate it.`,
      );
    } else {
      log(`Daemon mode enabled (port ${flags.daemonPort}) — hooks will POST to /dispatch.`);
    }
    log('Stop with: lapis claude-code stop');
  }

  return { written, mcpScope: targets.mcp.kind, mcpName: flags.mcpName, invocation, daemon };
}

module.exports = {
  PACKAGE_NAME,
  DEFAULT_MCP_NAME,
  CLAUDE_MD_START,
  CLAUDE_MD_END,
  parseFlags,
  resolveInvocation,
  hookInvocationFor,
  commandString,
  isLapisHookHandler,
  isLapisMcpEntry,
  lapisHookIds,
  hookHandler,
  buildHookGroups,
  stripLapisHooks,
  mergeHookGroups,
  addAutoAllow,
  removeAutoAllow,
  autoAllowRule,
  buildMcpEntry,
  upsertMcpServer,
  readJson,
  writeJson,
  writeJsonOrRemove,
  isSymlink,
  isEmptyConfig,
  claudeMdBlock,
  upsertClaudeMdBlock,
  removeClaudeMdBlock,
  readClaudeMdSafe,
  writeTextAtomic,
  resolveIo,
  configPaths,
  claudeProjectKey,
  routeTargets,
  mcpServersFor,
  runInstall,
};
