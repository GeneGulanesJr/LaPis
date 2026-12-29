import { MemResult, state } from '../state';
import { getKnownRepos, isRepoStale } from '../host/project-detector';
import { CONTEXT } from '../../../constants';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import path from 'node:path';
import { mem } from '../host/memory-client';

// Engine delegation (pure transport-agnostic core).
import {
  appendExtensionHint,
  buildContextBlock,
  buildSourceLookupGuidance,
  capInjectedContext,
  getContextBudget,
} from '../../../src/hooks-engine/context-builder.js';
import { isAutoCaptured } from '../../../src/hooks-engine/passive-capture.js';
import {
  appendCodingContextBlock,
  appendPreflightBlock,
  chooseCodingContextTarget,
  unwrapAnalysisData,
} from '../../../src/hooks-engine/preflight-assembly.js';
import {
  extractUserPrompt,
  isHistoricalMemoryPrompt,
  isPreflightWorthyPrompt,
  isSourceAuthoritativePrompt,
} from '../../../src/hooks-engine/prompt-classifiers.js';
import { resolveIndexedRepo } from '../../../src/hooks-engine/project.js';
import { fetchCheckState } from './checks';

// Re-exported for existing tests that import from this file.
export { extractFilePaths } from '../../../src/hooks-engine/context-builder.js';
export {
  extractUserPrompt,
  isSourceAuthoritativePrompt,
  isHistoricalMemoryPrompt,
  isNavigationPrompt,
  isPreflightWorthyPrompt,
} from '../../../src/hooks-engine/prompt-classifiers.js';
// AppendPreflightBlock/appendCodingContextBlock/chooseCodingContextTarget/
// UnwrapAnalysisData are used internally only; not re-exported today.

interface ContextDeps {
  state: typeof state;
  mem: typeof mem;
  getKnownRepos: typeof getKnownRepos;
  isRepoStale: typeof isRepoStale;
  getSettings?: () => { contextLimit?: number };
  getConfig?: () => any;
}

export function registerBeforeAgentStart(pi: ExtensionAPI, deps: ContextDeps) {
  pi.on('before_agent_start', async (event, ctx) => {
    if (!deps.state.currentProject) {
      return;
    }

    const promptQuery = extractUserPrompt(event),
      // The Pi host exposes the active model's window: the budget scales with it
      // (clamp(window/20, floor, configured)); unknown → the flat defaults.
      budget = getContextBudget({
        contextWindow: (ctx as any)?.model?.contextWindow,
        config: deps.getConfig ? deps.getConfig() : undefined,
      });
    if (isSourceAuthoritativePrompt(promptQuery)) {
      const repos = await deps.getKnownRepos(),
        guidance = buildSourceLookupGuidance(repos, ctx.cwd, deps.state.currentProject);
      if (guidance) {
        return {
          message: {
            customType: 'memory-code-guidance',
            content: guidance,
            display: false,
          },
        };
      }
      return;
    }

    const defaultContextLimit = promptQuery ? budget.prompt_inject_limit : CONTEXT.PROJECT_SUMMARY_LIMIT,
      configuredContextLimit = Number(deps.getSettings?.()?.contextLimit),
      contextLimit =
        Number.isFinite(configuredContextLimit) && configuredContextLimit > 0
          ? Math.floor(configuredContextLimit)
          : defaultContextLimit,
      contextResult = await deps.mem('context', {
        project: deps.state.currentProject,
        limit: String(contextLimit),
        'token-budget': String(budget.token_budget),
        ...(promptQuery ? { query: promptQuery } : {}),
        ...(deps.state.sessionId ? { 'session-id': String(deps.state.sessionId) } : {}),
      }),
      projectContext = contextResult;

    let crossProjectResult: MemResult | null = null;

    if (!projectContext) {
      crossProjectResult = await deps.mem('context', {
        'all-projects': 'true',
        limit: String(CONTEXT.PROJECT_SUMMARY_LIMIT),
        'token-budget': String(budget.token_budget),
        ...(deps.state.sessionId ? { 'session-id': String(deps.state.sessionId) } : {}),
      });
    }

    if (!projectContext && !crossProjectResult) {
      return {
        message: {
          customType: 'memory-context',
          content: '⚠️ Memory context failed to load. Use `memory-search` and `memory-save` manually.',
          display: true,
        },
      };
    }

    const effectiveContext = projectContext || crossProjectResult,
      observations =
        (effectiveContext.observations as Array<{
          id: number;
          title: string;
          type: string;
          scope: string;
          topic_key: string;
          trust_score: number;
          type_priority: number;
          content?: string;
        }>) || [],
      personal =
        (effectiveContext.personal as Array<{
          id: number;
          title: string;
          type: string;
        }>) || [],
      stats = effectiveContext.stats as { total_memories: number; total_personal: number },
      // Resolve repo staleness (anchored, deepest path match — mirrors detectProject)
      repos = await deps.getKnownRepos(),
      resolvedCwd = path.resolve(ctx.cwd),
      cwdRepo = resolveIndexedRepo(resolvedCwd, repos, deps.state.currentProject),
      isStale = cwdRepo ? deps.isRepoStale(cwdRepo) : false,
      isNewProject = (() => {
        // Self-heal stale session-start project key when path-resolved repo name differs.
        // Context for this turn was fetched with the stale key; counts catch up next turn.
        if (cwdRepo && cwdRepo.name.toLowerCase() !== (deps.state.currentProject || '').toLowerCase()) {
          deps.state.currentProject = cwdRepo.name;
        }

        return crossProjectResult !== null && !projectContext;
      })();
    {
      // Auto-captures are unreviewed claims: searchable, never injected as facts.
      // Applies to the plain project summary too (no prompt) — dropping them
      // unconditionally injected zero memories at session start.
      const matched = isNewProject ? (crossProjectResult!.observations as any[]) || [] : observations,
        effectiveObservations = matched.filter((o) => o && !isAutoCaptured(o));
      const effectiveStats = isNewProject ? (crossProjectResult!.stats as any) : stats;

      deps.state.hasInjectedContext = true;

      {
        const topic = effectiveContext.topic as string | null,
          projectDir = cwdRepo?.path || ctx.cwd,
          checkState = deps.getConfig
            ? await fetchCheckState({ mem: deps.mem, getConfig: deps.getConfig }, resolvedCwd)
            : null,
          lines = buildContextBlock({
            promptQuery,
            currentProject: deps.state.currentProject,
            projectDir,
            cwdRepo,
            isStale,
            isNewProject,
            effectiveObservations,
            personal,
            effectiveStats,
            topic,
            crossProjectSuggestions: effectiveContext.cross_project_suggestions || [],
            checkState,
            repos,
            budget,
          });

        if (!cwdRepo) {
          lines.push('');
          lines.push(
            `⚠️ **Code not indexed:** Project "${deps.state.currentProject}" has no code index yet. Index it first: \`memory-code index-repo --path ${ctx.cwd} --name ${deps.state.currentProject}\``,
          );
        } else if (isStale && !isHistoricalMemoryPrompt(promptQuery) && effectiveObservations.length === 0) {
          lines.push('');
          lines.push(CONTEXT.STALE_GUIDANCE.replace('{repo}', cwdRepo.name));
        }

        // Auto-inject preflight intelligence for coding tasks when an indexed repo exists
        if (cwdRepo && isPreflightWorthyPrompt(promptQuery)) {
          let preflightResult: any = null;
          try {
            preflightResult = await deps.mem('preflight', {
              repo: cwdRepo.name,
              task: promptQuery,
              'code-limit': String(budget.preflight.code),
              'memory-limit': String(budget.preflight.memory),
              'doc-limit': String(budget.preflight.docs),
            });
            if (preflightResult && !preflightResult.error) {
              appendPreflightBlock(lines, preflightResult);
            }
          } catch {
            // Preflight is best-effort; never block context injection on failure
          }

          try {
            const target = chooseCodingContextTarget(promptQuery, preflightResult);
            if (target) {
              const codingContextResult = await deps.mem('coding-context', {
                repo: cwdRepo.name,
                ...target,
                depth: '2',
                // Scales with the budget: 5 at the small-window floor, 25 at the
                // large-context default (the engine's DEFAULT_TOP).
                top: String(Math.max(1, budget.prompt_inject_limit) * 5),
              });
              if (codingContextResult && !codingContextResult.error) {
                appendCodingContextBlock(lines, unwrapAnalysisData(codingContextResult));
              }
            }
          } catch {
            // Coding context is best-effort; never block context injection on failure
          }
        }

        appendExtensionHint(lines, ctx.cwd);

        return {
          message: {
            customType: 'memory-context',
            content: capInjectedContext(lines.join('\n'), budget),
            display: false,
          },
        };
      }
    }
  });
}
