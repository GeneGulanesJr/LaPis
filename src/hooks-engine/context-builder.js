'use strict';

/**
 * Hooks-engine: context-builder
 *
 * Pure rendering core extracted from
 * extensions/memory-layer/hooks/context-injection.ts. Builds the memory-context
 * `lines` array (UNCAPPED — the adapter caps the final joined string after
 * appending preflight/coding-context/extension-hint blocks).
 *
 * Owns `extractFilePaths`, shared with preflight-assembly.
 */

const path = require('node:path'),
  { resolveIndexedRepo } = require('./project'),
  fs = require('node:fs'),
  { CONTEXT, RESULT_LIMITS } = require('../../constants'),
  { getConfig, DEFAULTS } = require('../../config'),
  { isNavigationPrompt } = require('./prompt-classifiers'),
  { renderCheckState } = require('../verification/render');

// Small-window profile: the floors every budget field falls back to when a
// host reports a small model window. These are the pre-modernization constants.
const CONTEXT_BUDGET_FLOOR = Object.freeze({
  max_injected_chars: 1800,
  token_budget: 500,
  prompt_inject_limit: 1,
  navigation_inject_limit: 2, // the old navigation limit
  snippet_chars: 180,
  preflight: Object.freeze({ code: 3, memory: 2, docs: 1 }),
  search_max_rows: 50,
});

function positiveInt(value, fallback) {
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function clampNum(n, min, max) {
  return Math.min(Math.max(n, min), max);
}

/**
 * The ONE context-budget accessor every transport reads (Pi, Claude Code,
 * Hermes, MCP, memory tools).
 *
 * Flat defaults come from config.context (large-context profile). When the
 * host reports the model's context window, the token budget is scaled to
 * clamp(window/20, floor, configured) — ~5% of the window — and the other
 * fields scale with it, so a small-window model gets the compact profile and a
 * 200k-1M model gets the full one. Never fails: an unknown window returns the
 * configured defaults.
 *
 * @param {{ config?: object, contextWindow?: number }} [opts]
 * @returns {{ max_injected_chars: number, token_budget: number, prompt_inject_limit: number,
 *   snippet_chars: number, preflight: {code: number, memory: number, docs: number},
 *   search_max_rows: number, truncate_content_chars: number, window: number|null, scaled: boolean }}
 */
function getContextBudget(opts = {}) {
  const config = opts.config || getConfig(),
    defaults = (DEFAULTS && DEFAULTS.context) || {},
    c = config.context || {},
    cp = c.preflight || {},
    dp = defaults.preflight || {},
    base = {
      max_injected_chars: positiveInt(
        c.max_injected_chars,
        positiveInt(defaults.max_injected_chars, CONTEXT.MAX_INJECTED_CONTEXT_CHARS || 1800),
      ),
      token_budget: positiveInt(
        c.token_budget,
        positiveInt(defaults.token_budget, CONTEXT.TOKEN_BUDGET_DEFAULT || 2000),
      ),
      prompt_inject_limit: positiveInt(
        c.prompt_inject_limit,
        positiveInt(defaults.prompt_inject_limit, CONTEXT.PROMPT_INJECT_LIMIT || 1),
      ),
      navigation_inject_limit: positiveInt(
        c.navigation_inject_limit,
        positiveInt(defaults.navigation_inject_limit, CONTEXT.NAVIGATION_PROMPT_INJECT_LIMIT || 2),
      ),
      snippet_chars: positiveInt(
        c.snippet_chars,
        positiveInt(defaults.snippet_chars, CONTEXT.PROMPT_MEMORY_SNIPPET_LENGTH || 180),
      ),
      preflight: {
        code: positiveInt(cp.code, positiveInt(dp.code, CONTEXT.PREFLIGHT_CODE_LIMIT || 3)),
        memory: positiveInt(cp.memory, positiveInt(dp.memory, CONTEXT.PREFLIGHT_MEMORY_LIMIT || 2)),
        docs: positiveInt(cp.docs, positiveInt(dp.docs, CONTEXT.PREFLIGHT_DOC_LIMIT || 1)),
      },
      search_max_rows: positiveInt(
        c.search_max_rows,
        positiveInt(defaults.search_max_rows, RESULT_LIMITS.SEARCH_MAX_ROWS || 50),
      ),
    },
    // Host-reported window wins; `context.window` (or LAPIS_CONTEXT_WINDOW) lets
    // a host that cannot report one (Claude Code, Hermes, MCP hooks) declare it.
    window = positiveInt(opts.contextWindow, 0) || positiveInt(c.window, 0),
    floor = CONTEXT_BUDGET_FLOOR,
    // A truncated content body is half a snippet, never below the old 100 chars.
    deriveTruncate = (snippetChars) => Math.max(CONTEXT.TRUNCATE_CONTENT_CHARS || 100, Math.round(snippetChars / 2));

  if (!window) {
    return {
      ...base,
      truncate_content_chars: deriveTruncate(base.snippet_chars),
      window: null,
      scaled: false,
    };
  }

  // ~5% of the window is LaPis' share of it.
  const tokenBudget = clampNum(Math.floor(window / 20), floor.token_budget, base.token_budget),
    ratio = tokenBudget / base.token_budget,
    scaleInt = (value, min) => clampNum(Math.max(1, Math.round(value * ratio)), min, value),
    snippetChars = scaleInt(base.snippet_chars, floor.snippet_chars);
  return {
    max_injected_chars: scaleInt(base.max_injected_chars, floor.max_injected_chars),
    token_budget: tokenBudget,
    prompt_inject_limit: scaleInt(base.prompt_inject_limit, floor.prompt_inject_limit),
    navigation_inject_limit: scaleInt(base.navigation_inject_limit, floor.navigation_inject_limit),
    snippet_chars: snippetChars,
    preflight: {
      code: scaleInt(base.preflight.code, floor.preflight.code),
      memory: scaleInt(base.preflight.memory, floor.preflight.memory),
      docs: scaleInt(base.preflight.docs, floor.preflight.docs),
    },
    search_max_rows: scaleInt(base.search_max_rows, floor.search_max_rows),
    truncate_content_chars: deriveTruncate(snippetChars),
    window,
    scaled: true,
  };
}

function truncateText(text, limit) {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

function capInjectedContext(content, budget) {
  const limit =
    (budget && budget.max_injected_chars) ||
    getContextBudget().max_injected_chars ||
    CONTEXT.MAX_INJECTED_CONTEXT_CHARS ||
    1800;
  if (content.length <= limit) {
    return content;
  }

  return `${content.slice(0, limit - 1).trimEnd()}…`;
}

function summarizeMemoryContent(content, snippetChars) {
  if (typeof content !== 'string') {
    return null;
  }

  const lines = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
    priority = lines.filter((line) => /^\*\*(What|Why|Where)\*\*:/i.test(line)),
    selected = (priority.length > 0 ? priority : lines).slice(0, 3),
    normalized = !(selected.length === 0)
      ? selected
          .join(' ')
          .replace(/\*\*(What|Why|Where)\*\*:\s*/gi, '$1: ')
          .replace(/\s+/g, ' ')
          .trim()
      : undefined,
    limit =
      !(selected.length === 0) && normalized ? positiveInt(snippetChars, getContextBudget().snippet_chars) : undefined;
  if (selected.length === 0) {
    return null;
  }

  if (!normalized) {
    return null;
  }

  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}

function extractFilePaths(content) {
  if (!content || typeof content !== 'string') {
    return [];
  }

  const pathRe = /(?:^|\s|`)([\w/.-]+\.(?:js|ts|tsx|jsx|mjs|cjs|py|go|rs|sql))(?:`|\s|,|\.|$)/gm,
    matches = [];
  let match;
  while ((match = pathRe.exec(content)) !== null) {
    const p = match[1];
    if (p.includes('/') && p.length > 5) {
      matches.push(p);
    }
  }
  return [...new Set(matches)].slice(0, 3);
}

function getProjectSummary(cwd) {
  const packagePath = path.join(cwd, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    if (typeof pkg.description === 'string' && pkg.description.trim()) {
      return pkg.description.trim();
    }
    if (typeof pkg.name === 'string' && pkg.name.trim()) {
      return `Local project ${pkg.name.trim()}.`;
    }
  } catch {
    // Non-Node projects or unreadable package files fall back to directory name.
  }
  return `Local project directory ${path.basename(cwd) || cwd}.`;
}

function appendExtensionHint(lines, cwd) {
  const extensionDir = path.join(cwd, 'extensions', 'memory-layer');
  try {
    const extStat = fs.statSync(extensionDir);
    if (extStat.isDirectory()) {
      lines.push('');
      lines.push('📂 Extension source: `extensions/memory-layer/` in this project repo.');
    }
  } catch {
    // No local extension dir — skip hint
  }
}

function buildSourceLookupGuidance(repos, cwd, currentProject) {
  const resolvedCwd = path.resolve(cwd),
    cwdRepo = resolveIndexedRepo(resolvedCwd, repos, currentProject);

  if (!cwdRepo) {
    return null;
  }

  // Two lines: the per-turn guidance used to be a 6-line lecture that repeated
  // the shipped protocol prompt. Answers must come from current source.
  return [
    `## Code Lookup Guidance (repo \`${cwdRepo.name}\`)`,
    'Verify against current source: read the file when you know it, or `rg -n "<symbol>" <narrow-path>` for an exact symbol; use `memory-code search` only when the file/symbol is unknown, and skip memory facts for code questions.',
  ].join('\n');
}

/**
 * Build the memory-context lines array from a fully resolved data bag.
 * Returns string[] (UNCAPPED). The adapter appends preflight/coding-context/
 * extension-hint and then applies capInjectedContext() to the joined string.
 *
 * @param {object} bag
 * @param {string|null} bag.promptQuery
 * @param {string|null} bag.currentProject
 * @param {string} bag.projectDir
 * @param {object|null} bag.cwdRepo         matched repo ({name,path,file_count,symbol_count,indexed_at}) or null
 * @param {boolean} bag.isStale
 * @param {boolean} bag.isNewProject
 * @param {Array}    bag.effectiveObservations prompt-matched observations to render
 * @param {Array}    bag.personal           personal preferences
 * @param {object}   bag.effectiveStats
 * @param {string|null} bag.topic
 * @param {Array}    bag.crossProjectSuggestions
 * @param {object|null} bag.checkState      proof-state result (latest check/prover runs) or null
 * @param {Array}    bag.repos              every indexed repo ({name}); the ones besides cwdRepo are listed
 * @param {object}   [bag.budget]           getContextBudget() result; defaults to the configured budget
 */
function buildContextBlock(bag) {
  const {
      promptQuery,
      currentProject,
      projectDir,
      cwdRepo,
      isStale,
      isNewProject,
      effectiveObservations,
      personal,
      effectiveStats,
      topic,
      crossProjectSuggestions = [],
      checkState = null,
      repos = [],
    } = bag,
    topicNote = topic ? ` | topic: ${topic}` : '',
    budget = bag.budget || getContextBudget(),
    lines = ['## Memory Context (auto-loaded)', ''],
    projectSummary = truncateText(getProjectSummary(projectDir), CONTEXT.PROJECT_SUMMARY_LENGTH || 180);

  if (isNewProject) {
    lines.push(
      `Project: **${currentProject}** | new project | ${effectiveStats?.total_memories || 0} total memories across all projects`,
    );
    lines.push('');
  } else {
    lines.push(
      `Project: **${currentProject}** | ${effectiveStats?.total_memories || 0} memories | ${effectiveStats?.total_personal || 0} personal preferences${topicNote}`,
    );
    lines.push('');
  }

  lines.push('### Project Context');
  lines.push(`- Directory: \`${projectDir}\``);
  lines.push(`- Summary: ${projectSummary}`);
  if (cwdRepo) {
    const suppressStale = isStale && effectiveObservations.length > 0,
      staleLabel = isStale && !suppressStale ? ' (stale)' : '';
    lines.push(
      `- Code index: \`${cwdRepo.name}\` with ${cwdRepo.file_count} files / ${cwdRepo.symbol_count} symbols${staleLabel}`,
    );
  } else {
    lines.push(`- Code index: not indexed for this project`);
  }
  // Name the other indexes too: an agent never queries a repo it was not told exists.
  // Skip indexes whose folder is gone (deleted temp and test repos).
  const otherRepos = repos.filter((r) => r?.name && r.name !== cwdRepo?.name && r.path && fs.existsSync(r.path)),
    shownRepos = otherRepos.slice(0, 8).map((r) => `\`${r.name}\``);
  if (shownRepos.length > 0) {
    const more = otherRepos.length > shownRepos.length ? ` (+${otherRepos.length - shownRepos.length} more)` : '';
    lines.push(`- Other code indexes (\`memory-code --repo <name>\`): ${shownRepos.join(', ')}${more}`);
  }
  lines.push('');
  // Check results go before memories: the cap cuts from the end, and a check is the judge, memory only a hint.
  lines.push(...renderCheckState(checkState));

  if (effectiveObservations.length > 0) {
    const navigationPrompt = isNavigationPrompt(promptQuery),
      // Budget-driven: the old 1/2 slice hid almost every fetched memory, so a
      // larger contextLimit never changed what got rendered.
      injectLimit = positiveInt(
        navigationPrompt ? budget.navigation_inject_limit : budget.prompt_inject_limit,
        CONTEXT.PROMPT_INJECT_LIMIT || 1,
      );
    lines.push('### Prompt-Matched Memory');
    for (const o of effectiveObservations.slice(0, injectLimit)) {
      // Only a code link gives trust a meaning; unlinked memories carry the default score, not a signal.
      const trust = o.linked_trust != null && o.linked_trust < 0.8 ? ' (⚠️ linked code changed since saved)' : '';
      lines.push(`- [${o.type}] ${o.title}${trust}`);
      const snippet = summarizeMemoryContent(o.content, budget.snippet_chars);
      if (snippet) {
        lines.push(`  ${snippet}`);
      }
      if (navigationPrompt) {
        const filePaths = extractFilePaths(o.content);
        if (filePaths.length > 0) {
          lines.push(`  Related: ${filePaths.map((p) => `\`${p}\``).join(', ')}`);
        }
      }
    }
    lines.push('');
  }

  // Personal preferences apply in every project, so list them in every block (#373).
  if (personal.length > 0 && CONTEXT.PERSONAL_INJECT_LIMIT > 0) {
    lines.push('### Personal Preferences');
    for (const p of personal.slice(0, CONTEXT.PERSONAL_INJECT_LIMIT)) {
      lines.push(`- ${p.title}`);
    }
    lines.push('');
  }

  if (crossProjectSuggestions.length > 0) {
    lines.push('### Cross-Project Suggestions');
    for (const s of crossProjectSuggestions) {
      lines.push(`- [${s.type ?? '?'}] ${s.title ?? '?'} (${s.project ?? '?'})`);
    }
    lines.push('');
  }

  lines.push('Use `memory-search` for deeper recall and `memory-save` for durable decisions.');

  return lines;
}

module.exports = {
  buildContextBlock,
  buildSourceLookupGuidance,
  summarizeMemoryContent,
  extractFilePaths,
  capInjectedContext,
  getContextBudget,
  CONTEXT_BUDGET_FLOOR,
  truncateText,
  getProjectSummary,
  appendExtensionHint,
};
