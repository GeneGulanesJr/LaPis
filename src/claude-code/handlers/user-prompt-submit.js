'use strict';

/**
 * Claude Code UserPromptSubmit handler.
 *
 * Builds prompt-matched context + (when preflight-worthy) preflight/coding
 * context (best-effort, timeout-safe), then appends the cadence-gated memory
 * reminder (parity with Pi's context-event reminder, moved here per #207).
 * Passes the stored numeric sessionId as `session-id` to context.
 *
 * When the judgment layer is on for surface 'context' (provider 'decision' +
 * LIQUID_API_KEY), the candidates of the three sections are filtered for
 * relevance to the prompt before rendering (src/claude-code/prompt-filter.js);
 * any failure renders exactly the unfiltered output.
 *
 * 30s overall budget: the whole dispatch sequence is raced against a timeout
 * that resolves with whatever context was gathered so far rather than
 * rejecting — best-effort, never blocks the prompt.
 */

const { findMatchingRepo } = require('../../hooks-engine/project'),
  { resolveProjectForCwd } = require('../project-resolve'),
  { isPreflightWorthyPrompt, stripNotifications } = require('../../hooks-engine/prompt-classifiers'),
  {
    preflightSections,
    chooseCodingContextTarget,
    codingContextSections,
    unwrapAnalysisData,
  } = require('../../hooks-engine/preflight-assembly'),
  { renderInjection } = require('../../hooks-engine/injection'),
  { collectContext, contextSections, getClaudeCodeBudget } = require('../context-inject'),
  { contextDecisionEnabled } = require('../../memory-domain/context-decision'),
  { makeMutate } = require('../state-mutate'),
  BUDGET_MS = 30000;

/** Preflight dispatch for a preflight-worthy prompt (best-effort; null when skipped/failed). */
async function fetchPreflight({ dispatch, cwdRepo, project, prompt }) {
  if (!cwdRepo || !isPreflightWorthyPrompt(prompt)) {
    return { ran: false, result: null };
  }
  try {
    const budget = getClaudeCodeBudget(),
      result = await dispatch('preflight', {
        repo: cwdRepo.name,
        project,
        task: prompt,
        'code-limit': String(budget.preflight.code),
        'memory-limit': String(budget.preflight.memory),
        'doc-limit': String(budget.preflight.docs),
      });
    return { ran: true, result };
  } catch {
    // Preflight is best-effort; never block context injection.
    return { ran: false, result: null };
  }
}

/**
 * Preflight + coding-context sections (best-effort).
 * `mapCodingContext` post-processes the coding-context result (the prompt
 * filter drops paths that are not on disk).
 */
async function codeSections({ dispatch, cwdRepo, prompt, preflight, mapCodingContext }) {
  const sections = [];
  if (!preflight.ran) {
    return sections;
  }

  try {
    const preflightResult = preflight.result,
      target = (() => {
        if (preflightResult && !preflightResult.error) {
          sections.push(...preflightSections(preflightResult));
        }

        return chooseCodingContextTarget(prompt, preflightResult);
      })();
    if (target) {
      const codingContextResult = await dispatch('coding-context', {
        repo: cwdRepo.name,
        ...target,
        depth: '2',
        // Scales with the budget: 5 at the small-window floor, 25 at the
        // large-context default (the engine's DEFAULT_TOP).
        top: String(Math.max(1, getClaudeCodeBudget().prompt_inject_limit) * 5),
      });
      if (codingContextResult && !codingContextResult.error) {
        const data = unwrapAnalysisData(codingContextResult);
        sections.push(
          ...codingContextSections(
            mapCodingContext ? mapCodingContext(data) : data,
            getClaudeCodeBudget().snippet_chars,
          ),
        );
      }
    }
  } catch {
    // Preflight/coding-context is best-effort; never block context injection.
  }
  return sections;
}

async function run({ payload, dispatch, getKnownRepos, getKnownProjects, stateStore, isCancelled }) {
  const rawPrompt = payload.prompt || '',
    prompt = stripNotifications(rawPrompt);
  if (rawPrompt && !prompt) {
    return null;
  }

  const { resolvedCwd, repos, project } = resolveProjectForCwd(payload.cwd, getKnownRepos, getKnownProjects),
    claudeSessionId = payload.session_id,
    state = stateStore.loadState(claudeSessionId),
    sessionId = state.sessionId,
    // Off path = today's path: no extra dispatch arg, no filter module loaded.
    filterOn = Boolean(prompt) && contextDecisionEnabled(),
    collected = await collectContext({
      dispatch,
      getKnownRepos,
      project,
      cwd: payload.cwd,
      query: prompt,
      sessionId,
      // The prompt filter judges every section in one request; skip the
      // Gateway's own per-memory selection so a prompt makes one call.
      contextArgs: filterOn ? { 'decision-select': 'off' } : undefined,
    }).catch((err) => {
      // Log but do not throw — prompt must still go through with whatever
      // Non-memory context we can compute locally. Without logging, dispatch
      // Failures (engine unreachable, schema mismatch) are invisible to the
      // User and indistinguishable from "no relevant memories found".
      console.error(
        `[claude-code] collectContext failed for session ${claudeSessionId || 'unknown'}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    });

  if (isCancelled?.()) {
    return null;
  }

  {
    const cwdRepo = collected ? collected.cwdRepo : findMatchingRepo(resolvedCwd, repos),
      preflight = await fetchPreflight({ dispatch, cwdRepo, project, prompt });

    if (isCancelled?.()) {
      return null;
    }

    let bag = collected,
      mapCodingContext;
    if (filterOn) {
      const { filterPromptContext, prefilterCodingContext } = require('../prompt-filter'),
        baseDirs = [cwdRepo?.path, resolvedCwd],
        filtered = await filterPromptContext({ prompt, bag, preflight: preflight.result, baseDirs });
      if (filtered) {
        bag = filtered.bag;
        // The filter judges code and memories only: leave out what it did not judge.
        preflight.result = filtered.preflight && {
          ...filtered.preflight,
          similar_past_tasks: [],
          relevant_docs: [],
        };
        mapCodingContext = (data) => prefilterCodingContext(data, baseDirs);
      }
    }

    // Preflight / coding context (best-effort, timeout-safe).
    const sections = [
      ...(bag ? contextSections(bag) : []),
      ...(await codeSections({ dispatch, cwdRepo, prompt, preflight, mapCodingContext })),
    ];

    if (isCancelled?.()) {
      return null;
    }

    // Rendered under the state lock: two hooks at once must not both send the
    // same memory, nor clobber each other's record (#228).
    let additionalContext = null;
    await makeMutate(
      stateStore,
      claudeSessionId,
    )((s) => {
      if (isCancelled?.()) {
        return;
      }
      s.injected ||= {};
      additionalContext = renderInjection({
        sections,
        limit: getClaudeCodeBudget().max_injected_chars,
        record: s.injected,
      });
    });

    if (isCancelled?.()) {
      return null;
    }

    if (!additionalContext) {
      return null;
    }

    return {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext,
      },
    };
  }
}

async function handleUserPromptSubmit(ctx) {
  // Race against the 30s budget; on timeout return whatever was produced so
  // The prompt is never blocked. The timer is cleared when run() settles so the
  // Hook process exits immediately on the fast path — otherwise the dangling
  // Timer keeps Node's event loop (and thus Claude Code) alive for the full budget.
  // A cancelled flag prevents run() from persisting state after the budget fires.
  let timer,
    cancelled = false;
  try {
    return await Promise.race([
      run({ ...ctx, isCancelled: () => cancelled }).catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          cancelled = true;
          resolve(null);
        }, BUDGET_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { handleUserPromptSubmit, BUDGET_MS };
