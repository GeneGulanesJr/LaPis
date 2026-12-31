const path = require('path'),
  fs = require('fs'),
  os = require('os'),
  HOME = process.env.LAPIS_HOME || process.env.HOME || process.env.USERPROFILE || os.homedir(),
  MEMORY_DIR = path.join(HOME, '.pi', 'memory'),
  CONFIG_PATH = path.join(MEMORY_DIR, 'config.jsonc'),
  DEFAULTS = {
    db_path: path.join(HOME, '.pi', 'memory', 'memory.db'),
    wal_autocheckpoint: 1000,
    busy_timeout_ms: 30000,
    busy_retry_max: 5,
    ranking: {
      fts_relevance: 0.4,
      recency: 0.3,
      trust: 0.15,
      recall: 0.15,
    },
    dedup: {
      warning_threshold: 0.6,
    },
    compact_every_n_sessions: 5,
    // Index-quality knobs (P3). Changing symbol_body_lines changes the indexed
    // body_preview, so an existing index keeps its old values until the repo is
    // reindexed (`memory-code reindex-repo --repo <name> --mode full`).
    // The pre-P3 value was 5 lines: the small-window profile is
    // `{ symbol_body_lines: 5 }` in config.jsonc.
    symbol_body_lines: 50, // body_preview lines kept per symbol (was 5)
    symbol_body_bytes: 8192, // hard cap on a body_preview's size
    context_limit: 5, // Used by memory-store.js context command — do not remove
    // Context budget for the model's window. These are the large-context
    // defaults; a transport that knows the model window scales them down with
    // clamp(window/20, floor, configured) (see getContextBudget() in
    // src/hooks-engine/context-builder.js). The legacy small-window profile is
    // documented in docs/CONFIGURATION.md.
    context: {
      max_injected_chars: 12000, // auto-injected block ceiling (was 1800)
      token_budget: 8000, // tokens the context command may spend (was 2000)
      prompt_inject_limit: 5, // memories rendered per prompt (was 1)
      // "Where is X" navigation prompts get more hits than a policy prompt
      // (the old 2-vs-1 ratio, scaled by the budget).
      navigation_inject_limit: 8,
      snippet_chars: 600, // per-memory snippet length (was 180)
      preflight: { code: 10, memory: 5, docs: 3 }, // was 3/2/1
      search_max_rows: 200, // candidate rows fetched per search (was 50)
      // Project brief at session start and after compaction: 'off', 'index'
      // (last session + one line per memory) or 'full' (decisions in full too).
      brief: 'off',
      // Model context window in tokens for hosts that cannot report it
      // (Claude Code, Hermes, MCP hooks). Unset → flat defaults. Prefer the
      // host-reported window where one exists (Pi ctx.model.contextWindow).
      window: 0,
    },
    // memory-search payload: one-shot retrieval returns the content, not just a
    // snippet, so acting on a hit no longer needs a memory-get round trip.
    search: {
      content_chars: 1200, // returned content length per hit (was 0 = omitted)
      fts_terms: 8, // FTS terms kept from the query (was 5)
      candidate_multiplier: 6, // code-search candidate pool = top * this (was 4)
      body_match_lines: 50, // matching lines kept per symbol body hit (was 20)
      body_match_chars: 400, // chars kept per matching line (was 200)
      body_scan_files: 300, // code_files scanned for body matches per search
      outline_files: 100, // directory outline entries listed (was 25)
    },
    tier_config_path: path.join(HOME, '.pi', 'memory', 'tier.jsonc'),
    // Auto-switch `index-repo` to async when file count exceeds this threshold.
    // Override with the LAPIS_ASYNC_INDEX_THRESHOLD env var or via config.jsonc.
    async_index_file_threshold: 500,
    http_api_key: null,
    output_compression: {
      enabled: true, // Master toggle — set false to disable auto-compression
      // 'off' disables, 'auto' skips large-window outputs under 1% of the
      // window, 'aggressive' always compresses. Raw output is always spilled
      // to ~/.pi/memory/spill/<hash>.txt before compression.
      mode: 'auto',
      min_chars: 2000, // Don't compress output shorter than this
      min_savings_percent: 30, // Don't replace if savings < this %
    },
    // Opt-in: blocking native Read/Grep/Glob/grep costs agents a turn per block
    // (models are trained on those tools). Enable with LAPIS_GUARDRAILS=1.
    tool_guardrails: {
      enabled: false, // Master toggle — set true to block raw grep/find + unread-file reads in indexed repos
    },
    // Claude Code bridge: start a detached background `index-repo` when a hook
    // sees a git repo that is not indexed yet. Override with LAPIS_AUTO_INDEX=0.
    auto_index: {
      enabled: true,
    },
    // Dream Cycle cadence: first run at dream.first_turn, then every
    // dream.every_n_turns so a long session keeps getting cleaned.
    dream: {
      first_turn: 50,
      every_n_turns: 50,
      session_end_min_turns: 10, // session-end fallback when it never dreamed
    },
    // Progress checkpoint cadence (one shared interval for Pi + Claude Code).
    // edit_trigger: also checkpoint after this many new edited files.
    checkpoint: {
      interval: 25,
      edit_trigger: 5,
    },
    // History retention. Larger than the old 1/10/10 so a week of work is not
    // pruned away; soft-deleted rows are still purged after
    // TIME_WINDOWS.PURGE_SOFT_DELETED_DAYS.
    retention: {
      session_summaries: 10, // per project (was 1)
      prompts: 50, // per project (was 10)
      sessions: 25, // per project session_log rows (was 10)
    },
    // Check results (src/verification): capture tsc/ESLint/Vitest/Jest/pytest
    // output the agent runs, show the latest results in context, and (gate)
    // refuse "done" while the session left new failures or unchecked edits.
    // Override with LAPIS_VERIFICATION=0 (everything) or LAPIS_VERIFY_GATE=0.
    verification: {
      enabled: true,
      gate: true,
      gate_max_blocks: 3, // per session, so an agent is never trapped
      // Gate message + check-state rendering sizes (were hard-coded 5/3/220).
      gate_max_listed: 25,
      gate_max_checks_shown: 10,
      gate_max_line: 400,
      // Input cap (chars) on the check output the parsers see. The whole output
      // is parsed up to this cap; only output beyond it is tail-sliced.
      max_output_chars: 4 * 1024 * 1024,
    },
    // Provider-agnostic semantic judgments (docs/JUDGMENT.md, spec 2026-09-26).
    // DEFAULT OFF — LaPis is zero-cloud/zero-keys by identity (spec §4);
    // opting in requires LAPIS_JUDGE_PROVIDER=decision AND a machine-scoped
    // LIQUID_API_KEY. Off = every call site keeps its heuristic fallback.
    judgment: {
      provider: 'heuristic', // 'heuristic' | 'decision' | 'off'
      timeout_ms: 5000,
      max_retries: 2,
      local_only: false, // kill switch: force heuristic path everywhere
      confident_threshold: 0.6,
      breaker_threshold: 3, // consecutive failures before the breaker opens
      breaker_cooldown_ms: 60000,
      disables: {}, // per-surface opt-outs, e.g. { dream: true }
      // Claude Code UserPromptSubmit relevance filter (surface 'context'): a
      // candidate is injected when the judged probability that it is relevant
      // to the prompt is at least this; the whole request is capped at
      // prompt_filter_timeout_ms (fail open = today's output).
      // Lowered from 0.5: with a large window, keeping a marginally-relevant
      // memory costs less than dropping it. Still only active when judgment is
      // explicitly opted in (provider=decision + key).
      prompt_filter_threshold: 0.25,
      // Only ask the judge when the candidate block would not fit the context
      // budget anyway; under the budget the request is skipped (unfiltered).
      prompt_filter_only_over_budget: true,
      prompt_filter_timeout_ms: 2000,
      // Cap on each judged request of the other surfaces (recall, dedupe, trust,
      // guard, autosave, dream): contract race + wire abort, no wire retries.
      // A timeout or error falls back to the surface's non-judgment path.
      surface_timeout_ms: 2000,
    },
  };

function deepMerge(target, source) {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    const val = source[key];
    if (
      val !== null &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      typeof target[key] === 'object' &&
      target[key] !== null &&
      !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(target[key], val);
    } else {
      result[key] = val;
    }
  }
  return result;
}

// Known tool tiers (gateway.js maps them to command sets). An unknown tier
// Must fail closed, not silently degrade to unrestricted (#302).
const KNOWN_TIERS = new Set(['core', 'standard', 'full']);

/**
 * Read the tier config (JSONC). ENOENT keeps the out-of-box unrestricted
 * default; ANY other problem — invalid JSON (including the old bug of `//`
 * inside URL strings truncating the document), a non-object, a missing
 * tier, or an unknown tier name — warns and fails CLOSED to the strictest
 * tier instead of the old silent fail-open to 'full' (#302).
 */
function readTierConfig() {
  try {
    const configPath = getConfig().tier_config_path,
      raw = fs.readFileSync(configPath, 'utf-8'),
      parsed = JSON.parse(stripJsoncComments(raw));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.tier !== 'string' ||
      !KNOWN_TIERS.has(parsed.tier.trim())
    ) {
      throw new Error('tier_config must be an object with a known "tier" (core|standard|full)');
    }
    return { tier: parsed.tier.trim() };
  } catch (e) {
    if (e.code === 'ENOENT') {
      return { tier: 'full' };
    }
    console.warn(`[config] tier config unavailable (${e.message}); failing closed to 'core'`);
    return { tier: 'core' };
  }
}

/** JSONC to JSON. What it drops becomes a space, so a syntax error keeps its position in the file. */
function stripJsoncComments(raw) {
  let result = '',
    i = 0;
  while (i < raw.length) {
    if (raw[i] === '"') {
      let j = i + 1;
      while (j < raw.length && raw[j] !== '"') {
        if (raw[j] === '\\') {
          j++;
        }
        j++;
      }
      result += raw.slice(i, j + 1);
      i = j + 1;
    } else if (raw[i] === '/' && raw[i + 1] === '/') {
      while (i < raw.length && raw[i] !== '\n') {
        result += ' ';
        i++;
      }
    } else if (raw[i] === '/' && raw[i + 1] === '*') {
      const close = raw.indexOf('*/', i + 2),
        end = close === -1 ? raw.length : close + 2;
      result += raw.slice(i, end).replace(/[^\n]/g, ' ');
      i = end;
    } else {
      if (raw[i] === '}' || raw[i] === ']') {
        result = result.replace(/,(\s*)$/, ' $1');
      }
      // Windows editors start a file with a byte order mark.
      result += raw[i] === '\uFEFF' ? ' ' : raw[i];
      i++;
    }
  }
  return result;
}

function expandTilde(p) {
  if (typeof p === 'string' && (p === '~' || p.startsWith('~/'))) {
    return path.join(HOME, p.slice(1));
  }
  return p;
}

// Apply documented environment-variable overrides. Precedence:
//   Env var > config.jsonc value > DEFAULTS.
// Add future env overrides here so they all flow through getConfig()'s cache.
function applyEnvOverrides(config) {
  const raw = process.env.LAPIS_ASYNC_INDEX_THRESHOLD;
  if (raw !== undefined && raw !== '') {
    // Accept only clean positive integers (e.g. "500"), not "3.7" or "1e3".
    if (/^\d+$/.test(raw.trim())) {
      const parsed = parseInt(raw, 10);
      if (parsed > 0) {
        config.async_index_file_threshold = parsed;
      }
    }
  }
  for (const [envName, section, key] of [
    ['LAPIS_AUTO_INDEX', 'auto_index', 'enabled'],
    ['LAPIS_GUARDRAILS', 'tool_guardrails', 'enabled'],
    ['LAPIS_VERIFICATION', 'verification', 'enabled'],
    ['LAPIS_VERIFY_GATE', 'verification', 'gate'],
  ]) {
    const flag = process.env[envName];
    if (flag !== undefined && flag.trim() !== '') {
      (config[section] || (config[section] = {}))[key] = !['0', 'false', 'off', 'no'].includes(
        flag.trim().toLowerCase(),
      );
    }
  }
  for (const [envName, key] of [
    ['LAPIS_SYMBOL_BODY_LINES', 'symbol_body_lines'],
    ['LAPIS_SYMBOL_BODY_BYTES', 'symbol_body_bytes'],
  ]) {
    const n = parseInt(process.env[envName], 10);
    if (Number.isFinite(n) && n > 0) {
      config[key] = n;
    }
  }
  const oc = config.output_compression || (config.output_compression = {});
  if (process.env.LAPIS_VERIFY_MAX_OUTPUT_CHARS) {
    const n = parseInt(process.env.LAPIS_VERIFY_MAX_OUTPUT_CHARS, 10);
    if (Number.isFinite(n) && n > 0) {
      (config.verification || (config.verification = {})).max_output_chars = n;
    }
  }
  if (process.env.LAPIS_OUTPUT_COMPRESSION_MODE) {
    const m = process.env.LAPIS_OUTPUT_COMPRESSION_MODE.trim().toLowerCase();
    if (['off', 'auto', 'aggressive'].includes(m)) {
      oc.mode = m;
    }
  }
  // context.* integer overrides (LAPIS_CONTEXT_TOKEN_BUDGET, …); invalid values
  // are ignored so a typo never silently zeroes a budget.
  {
    const ctx = config.context || (config.context = {}),
      positive = (value) => {
        if (value === undefined || String(value).trim() === '') {
          return null;
        }
        const n = parseInt(value, 10);
        return Number.isFinite(n) && n > 0 ? n : null;
      };
    for (const [envName, key] of [
      ['LAPIS_CONTEXT_MAX_INJECTED_CHARS', 'max_injected_chars'],
      ['LAPIS_CONTEXT_TOKEN_BUDGET', 'token_budget'],
      ['LAPIS_CONTEXT_PROMPT_INJECT_LIMIT', 'prompt_inject_limit'],
      ['LAPIS_CONTEXT_NAVIGATION_INJECT_LIMIT', 'navigation_inject_limit'],
      ['LAPIS_CONTEXT_WINDOW', 'window'],
      ['LAPIS_CONTEXT_SNIPPET_CHARS', 'snippet_chars'],
      ['LAPIS_CONTEXT_SEARCH_MAX_ROWS', 'search_max_rows'],
    ]) {
      const v = positive(process.env[envName]);
      if (v !== null) {
        ctx[key] = v;
      }
    }
    const brief = (process.env.LAPIS_CONTEXT_BRIEF || '').trim().toLowerCase();
    if (['off', 'index', 'full'].includes(brief)) {
      ctx.brief = brief;
    }
    for (const [envName, section, key] of [
      ['LAPIS_DREAM_FIRST_TURN', 'dream', 'first_turn'],
      ['LAPIS_DREAM_EVERY_N_TURNS', 'dream', 'every_n_turns'],
      ['LAPIS_DREAM_SESSION_END_MIN_TURNS', 'dream', 'session_end_min_turns'],
      ['LAPIS_CHECKPOINT_INTERVAL', 'checkpoint', 'interval'],
      ['LAPIS_CHECKPOINT_EDIT_TRIGGER', 'checkpoint', 'edit_trigger'],
      ['LAPIS_RETENTION_SESSION_SUMMARIES', 'retention', 'session_summaries'],
      ['LAPIS_RETENTION_PROMPTS', 'retention', 'prompts'],
      ['LAPIS_RETENTION_SESSIONS', 'retention', 'sessions'],
    ]) {
      const v = positive(process.env[envName]);
      if (v !== null) {
        (config[section] || (config[section] = {}))[key] = v;
      }
    }
    for (const [envName, key] of [
      ['LAPIS_CONTEXT_PREFLIGHT_CODE', 'code'],
      ['LAPIS_CONTEXT_PREFLIGHT_MEMORY', 'memory'],
      ['LAPIS_CONTEXT_PREFLIGHT_DOCS', 'docs'],
    ]) {
      const v = positive(process.env[envName]);
      if (v !== null) {
        (ctx.preflight || (ctx.preflight = {}))[key] = v;
      }
    }
    const search = config.search || (config.search = {});
    for (const [envName, key] of [
      ['LAPIS_SEARCH_CONTENT_CHARS', 'content_chars'],
      ['LAPIS_SEARCH_FTS_TERMS', 'fts_terms'],
      ['LAPIS_SEARCH_CANDIDATE_MULTIPLIER', 'candidate_multiplier'],
      ['LAPIS_SEARCH_BODY_MATCH_LINES', 'body_match_lines'],
      ['LAPIS_SEARCH_BODY_MATCH_CHARS', 'body_match_chars'],
      ['LAPIS_SEARCH_OUTLINE_FILES', 'outline_files'],
    ]) {
      const v = positive(process.env[envName]);
      if (v !== null) {
        search[key] = v;
      }
    }
  }
  const j = config.judgment || (config.judgment = {});
  if (process.env.LAPIS_JUDGE_PROVIDER) j.provider = process.env.LAPIS_JUDGE_PROVIDER;
  // Deprecated alias (kept for one release): provider 'jev' was renamed
  // 'decision' when the backend moved to Liquid AI's Decisions API. A saved
  // config.jsonc or LAPIS_JUDGE_PROVIDER=jev keeps working; remove next release.
  // Silent on purpose: CLI/hook callers parse stderr, so no warning is printed.
  if (j.provider === 'jev') j.provider = 'decision';
  if (process.env.LAPIS_JUDGE_TIMEOUT_MS) {
    const n = parseInt(process.env.LAPIS_JUDGE_TIMEOUT_MS, 10);
    if (Number.isFinite(n)) j.timeout_ms = n;
  }
  if (process.env.LAPIS_JUDGE_SURFACE_TIMEOUT_MS) {
    const n = parseInt(process.env.LAPIS_JUDGE_SURFACE_TIMEOUT_MS, 10);
    if (Number.isFinite(n) && n > 0) j.surface_timeout_ms = n;
  }
  if (process.env.LAPIS_JUDGE_LOCAL_ONLY === '1' || process.env.LAPIS_JUDGE_LOCAL_ONLY === 'true') {
    j.local_only = true;
  }
  for (const [k, v] of Object.entries(process.env)) {
    const m = /^LAPIS_JUDGE_DISABLE_([A-Z0-9_]+)$/.exec(k);
    if (m && (v === '1' || v === 'true')) {
      j.disables = j.disables || {};
      j.disables[m[1].toLowerCase()] = true;
    }
  }
}

/** Where JSON.parse gave up. Its message has no position for an unexpected word or an early end. */
function syntaxErrorOffset(text, message) {
  const named = /at position (\d+)/.exec(message);
  if (named) {
    return Number(named[1]);
  }
  for (let end = 1; end <= text.length; end++) {
    try {
      JSON.parse(text.slice(0, end));
    } catch (e) {
      // The shortest start that fails with an unexpected character ends with it.
      if (e.message.startsWith('Unexpected token')) {
        return end - 1;
      }
    }
  }
  return text.length;
}

function parseConfig(text) {
  let offset = text.search(/\S|$/),
    reason = 'expected an object, { … }';
  if (text[offset] === '{') {
    try {
      return JSON.parse(text);
    } catch (e) {
      offset = syntaxErrorOffset(text, e.message);
      // Cut V8's own position, or the piece of the file it shows, which can hold the API key.
      reason = e.message.replace(/(?:, (?:\.\.\.)?"| in JSON at position | at position ).*$/s, '');
    }
  }
  const before = text.slice(0, offset).split('\n');
  throw new SyntaxError(`line ${before.length}, column ${before.at(-1).length + 1}: ${reason}`);
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8'),
      cleaned = stripJsoncComments(raw),
      userConfig = parseConfig(cleaned),
      merged = deepMerge(DEFAULTS, userConfig);
    // deepMerge passes keys ABSENT from userConfig through by reference, so
    // merged.judgment may alias DEFAULTS.judgment. applyEnvOverrides mutates
    // nested judgment fields (provider/disables) — re-clone the section first
    // or every load would pollute the shared DEFAULTS object.
    merged.judgment = deepMerge(DEFAULTS.judgment, merged.judgment || {});
    for (const section of [
      'auto_index',
      'tool_guardrails',
      'verification',
      'output_compression',
      'context',
      'search',
      'dream',
      'checkpoint',
      'retention',
    ]) {
      merged[section] = deepMerge(DEFAULTS[section], merged[section] || {});
    }
    merged.db_path = expandTilde(merged.db_path);
    merged.tier_config_path = expandTilde(merged.tier_config_path);
    applyEnvOverrides(merged);
    return merged;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      // Defaults would open the default database instead of the user's.
      throw new Error(`Cannot use ${CONFIG_PATH}: ${e.message}`, { cause: e });
    }
    // structuredClone (not deepMerge(DEFAULTS, {})): deepMerge shallow-copies
    // target-only keys, so the fallback would still alias DEFAULTS.judgment and
    // applyEnvOverrides would pollute the shared DEFAULTS on every load.
    const fallback = structuredClone(DEFAULTS);
    applyEnvOverrides(fallback);
    return fallback;
  }
}

let _configMtime = 0;

function getConfig() {
  try {
    const stat = fs.statSync(CONFIG_PATH);
    if (getConfig._cached && stat.mtimeMs <= _configMtime) {
      return getConfig._cached;
    }
    _configMtime = stat.mtimeMs;
  } catch {}
  if (getConfig._cached && !_configMtime) {
    return getConfig._cached;
  }
  try {
    getConfig._cached = loadConfig();
  } catch (e) {
    if (!getConfig._cached) {
      throw e;
    }
    // A server or index run that already works keeps its settings, and so its database.
    console.error(`[config] ${e.message}. The previous settings stay in use.`);
  }
  return getConfig._cached;
}

function resetConfigCache() {
  getConfig._cached = null;
}

/** Take away everyone else's access. Only for LaPis' own files and folders: `db_path` can point into a shared one. */
function makePrivate(...paths) {
  if (process.platform === 'win32') {
    return;
  }
  for (const p of paths) {
    try {
      const { mode } = fs.statSync(p);
      if (mode & 0o077) {
        fs.chmodSync(p, mode & 0o700);
      }
    } catch {
      // Not there, or another user's.
    }
  }
}

module.exports = {
  HOME,
  MEMORY_DIR,
  makePrivate,
  getConfig,
  loadConfig,
  resetConfigCache,
  stripJsoncComments,
  expandTilde,
  deepMerge,
  applyEnvOverrides,
  DEFAULTS,
  CONFIG_PATH,
  readTierConfig,
};
