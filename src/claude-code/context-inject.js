'use strict';

/**
 * Claude Code bridge: shared context-injection routine.
 *
 * Renders the memory-context block, mirroring the pure core of
 * extensions/memory-layer/hooks/context-injection.ts:48-219 but adapted to the
 * Claude Code transport (injected dispatch + getKnownRepos, no Pi ExtensionAPI).
 *
 * Used by session-start (no prompt) and user-prompt-submit (prompt-qualified):
 * collectContext fetches, contextSections renders, and the handler passes the
 * sections to renderInjection() together with the session's `injected` record.
 */

const path = require('node:path'),
  { CONTEXT } = require('../../constants'),
  {
    buildContextSections,
    appendExtensionHint,
    briefAfterCompaction,
    getContextBudget,
  } = require('../hooks-engine/context-builder'),
  { flattenSections, sectionOf } = require('../hooks-engine/injection'),
  { CHARS_PER_TOKEN } = require('../../utils'),
  { findMatchingRepo, resolveCwd } = require('../hooks-engine/project'),
  { notIndexedHint, repoForFolder } = require('../platform/repo-names'),
  { findRepoRoot } = require('./auto-index'),
  { isAutoCaptured } = require('../hooks-engine/passive-capture'),
  { getConfig } = require('../../config'),
  { verificationEnabled } = require('../verification'),
  // Above 10,000 characters Claude Code saves additionalContext to a file and shows
  // the model a 2,000-character preview instead (code.claude.com/docs/en/hooks).
  CLAUDE_CODE_MAX_CHARS = 9500;

/** The shared context budget, held under the host's own limit. */
function getClaudeCodeBudget() {
  const budget = getContextBudget();
  return { ...budget, max_injected_chars: Math.min(budget.max_injected_chars, CLAUDE_CODE_MAX_CHARS) };
}

/**
 * Fetch project context, falling back to cross-project if empty.
 * Returns { contextResult, crossProjectResult } (each may be null on failure).
 */
async function fetchContext({ dispatch, project, limit, query, sessionId, extraArgs }) {
  const budget = getClaudeCodeBudget(),
    baseArgs = {
      ...extraArgs,
      project,
      limit: String(limit),
      'token-budget': String(budget.token_budget),
      ...(sessionId ? { 'session-id': String(sessionId) } : {}),
      ...(query ? { query } : {}),
    },
    contextResult = await dispatch('context', baseArgs);
  if (contextResult && !contextResult.error) {
    return { contextResult, crossProjectResult: null };
  }

  const crossProjectResult = await dispatch('context', {
    'all-projects': 'true',
    limit: String(CONTEXT.PROJECT_SUMMARY_LIMIT),
    'token-budget': String(budget.token_budget),
    ...(sessionId ? { 'session-id': String(sessionId) } : {}),
  });
  return { contextResult: null, crossProjectResult };
}

/**
 * The project brief for a session-start block, sized to what the rest of the
 * block leaves under the host's limit. Null when it is off, empty or failed.
 * `compactedSessionId`: the block follows a compaction, so the session's own handoff goes in too.
 */
async function fetchBrief({ dispatch, project, bag, reservedChars = 0, compactedSessionId = null }) {
  const { style, tokens } = compactedSessionId ? briefAfterCompaction(bag.budget) : bag.budget.brief;
  if (style === 'off') {
    return null;
  }
  // The brief replaces the memories a block without a prompt would list; a bare handoff does not.
  const others = style === 'handoff' ? bag : { ...bag, effectiveObservations: [] },
    rest = flattenSections(contextSections(others)).join('\n').length,
    room = Math.floor((bag.budget.max_injected_chars - rest - reservedChars) / CHARS_PER_TOKEN);
  if (room <= 0) {
    return null;
  }
  const result = await dispatch('brief', {
    project,
    style,
    'token-budget': String(Math.min(tokens, room)),
    ...(compactedSessionId ? { 'session-id': String(compactedSessionId) } : {}),
  });
  if (!result || result.error) {
    console.error(`[claude-code] brief failed: ${result ? result.error : 'no result'}`);
    return null;
  }
  return result.section;
}

/** Latest check/prover runs for the repo at `cwd` (null when off, not a repo, or on error). */
async function fetchCheckState(dispatch, cwd) {
  if (!verificationEnabled(getConfig())) {
    return null;
  }
  try {
    const state = await dispatch('proof-state', { path: cwd });
    return state && !state.error ? state : null;
  } catch {
    return null;
  }
}

/**
 * Fetch + resolve the data bag contextSections renders, without rendering.
 * Returns null when both context fetches failed. `contextArgs` are extra
 * dispatch args for the project-scoped fetch (e.g. 'decision-select').
 * @returns {Promise<object|null>}
 */
async function collectContext({ dispatch, getKnownRepos, project, cwd, query = null, sessionId = null, contextArgs }) {
  const budget = getClaudeCodeBudget(),
    limit = query ? budget.prompt_inject_limit : CONTEXT.PROJECT_SUMMARY_LIMIT,
    [{ contextResult, crossProjectResult }, checkState] = await Promise.all([
      fetchContext({
        dispatch,
        project,
        limit,
        query,
        sessionId,
        extraArgs: contextArgs,
      }),
      // Where the agent works now, which can be a git worktree of the project.
      fetchCheckState(dispatch, path.resolve(cwd || resolveCwd())),
    ]);

  if (!contextResult && !crossProjectResult) {
    return null;
  }

  const effectiveContext = contextResult || crossProjectResult,
    isNewProject = crossProjectResult !== null && !contextResult,
    observations = (effectiveContext.observations || []).filter(Boolean),
    personal = (effectiveContext.personal || []).filter(Boolean),
    stats = effectiveContext.stats || {},
    topic = effectiveContext.topic || null,
    repos = getKnownRepos(),
    resolvedCwd = path.resolve(resolveCwd(cwd)),
    cwdRepo = findMatchingRepo(resolvedCwd, repos);

  const matched = isNewProject ? crossProjectResult.observations || [] : observations,
    // Regex auto-captures are unreviewed claims: searchable, never injected as facts.
    // Applied for BOTH paths — gating on `query` made session-start and
    // post-compact inject zero memories (the project summary fetches
    // observations with no query).
    effectiveObservations = matched.filter((o) => o && !isAutoCaptured(o));
  return {
    promptQuery: query,
    currentProject: project,
    projectDir: cwdRepo?.path || resolvedCwd,
    resolvedCwd,
    cwdRepo,
    isStale: false,
    isNewProject,
    observations,
    effectiveObservations,
    personal,
    stats,
    effectiveStats: isNewProject ? crossProjectResult.stats || {} : stats,
    topic,
    crossProjectSuggestions: effectiveContext.cross_project_suggestions || [],
    checkState,
    repos,
    budget,
  };
}

/** Render a collectContext() bag into sections for renderInjection(). */
function contextSections(bag) {
  const root = findRepoRoot(bag.resolvedCwd) || bag.resolvedCwd;
  return [
    ...buildContextSections(bag),
    bag.cwdRepo || repoForFolder(root, bag.repos)
      ? null
      : {
          key: 'not-indexed',
          keep: 45,
          lines: [notIndexedHint(bag.currentProject, root, bag.repos)],
        },
    sectionOf('extension-hint', 10, appendExtensionHint, bag.resolvedCwd),
  ].filter(Boolean);
}

module.exports = {
  CLAUDE_CODE_MAX_CHARS,
  getClaudeCodeBudget,
  fetchContext,
  fetchBrief,
  collectContext,
  fetchCheckState,
  contextSections,
};
