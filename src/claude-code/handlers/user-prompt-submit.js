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
  { isPreflightWorthyPrompt } = require('../../hooks-engine/prompt-classifiers'),
  {
    appendPreflightBlock,
    chooseCodingContextTarget,
    appendCodingContextBlock,
    unwrapAnalysisData,
  } = require('../../hooks-engine/preflight-assembly'),
  { capInjectedContext, getContextBudget } = require('../../hooks-engine/context-builder'),
  { collectContext, renderContextLines } = require('../context-inject'),
  { contextDecisionEnabled } = require('../../memory-domain/context-decision'),
  { makeMutate } = require('../state-mutate'),
  BUDGET_MS = 30000,
  // Claude Code delivers background-task results through UserPromptSubmit; they are not user prompts (#370).
  TASK_NOTIFICATION_RE = /<task-notification>[\s\S]*?<\/task-notification>/g;

/** Preflight dispatch for a preflight-worthy prompt (best-effort; null when skipped/failed). */
async function fetchPreflight({ dispatch, cwdRepo, prompt }) {
  if (!cwdRepo || !isPreflightWorthyPrompt(prompt)) {
    return { ran: false, result: null };
  }
  try {
    const budget = getContextBudget(),
      result = await dispatch('preflight', {
        repo: cwdRepo.name,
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
 * Append preflight + coding-context blocks (best-effort). Mutates lines.
 * `mapCodingContext` post-processes the coding-context result (the prompt
 * filter drops paths that are not on disk).
 */
async function appendPreflight({ lines, dispatch, cwdRepo, prompt, preflight, mapCodingContext }) {
  if (!preflight.ran) {
    return;
  }

  try {
    const preflightResult = preflight.result,
      target = (() => {
        if (preflightResult && !preflightResult.error) {
          appendPreflightBlock(lines, preflightResult);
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
        top: String(Math.max(1, getContextBudget().prompt_inject_limit) * 5),
      });
      if (codingContextResult && !codingContextResult.error) {
        const data = unwrapAnalysisData(codingContextResult);
        appendCodingContextBlock(lines, mapCodingContext ? mapCodingContext(data) : data);
      }
    }
  } catch {
    // Preflight/coding-context is best-effort; never block context injection.
  }
}

async function run({ payload, dispatch, getKnownRepos, getKnownProjects, stateStore, isCancelled }) {
  const rawPrompt = payload.prompt || '',
    prompt = rawPrompt.replace(TASK_NOTIFICATION_RE, '').trim();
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
      preflight = await fetchPreflight({ dispatch, cwdRepo, prompt });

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
        preflight.result = filtered.preflight;
        mapCodingContext = (data) => prefilterCodingContext(data, baseDirs);
      }
    }

    const lines = bag ? renderContextLines(bag) : [];

    // Preflight / coding context (best-effort, timeout-safe).
    await appendPreflight({ lines, dispatch, cwdRepo, prompt, preflight, mapCodingContext });

    if (isCancelled?.()) {
      return null;
    }

    // Routed through mutateState so parallel memory-tool hooks cannot be
    // Clobbered by an unlocked load/save (#228).
    const mutate = makeMutate(stateStore, claudeSessionId);
    await mutate((s) => {
      if (isCancelled?.()) {
        return;
      }
      s.hasInjectedContext = true;
    });

    if (isCancelled?.()) {
      return null;
    }

    const budget = bag?.budget || getContextBudget(),
      additionalContext = capInjectedContext(lines.join('\n'), budget);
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
