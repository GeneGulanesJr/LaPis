import { MemResult, state } from '../state';
import { getKnownRepos, isRepoStale } from '../host/project-detector';
import { CONTEXT } from '../../../constants';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import path from 'node:path';
import { mem } from '../host/memory-client';

// Engine delegation (pure transport-agnostic core).
import {
  appendExtensionHint,
  buildContextSections,
  buildSourceLookupGuidance,
  getContextBudget,
} from '../../../src/hooks-engine/context-builder.js';
import { flattenSections, renderInjection, sectionOf } from '../../../src/hooks-engine/injection.js';
import { isAutoCaptured } from '../../../src/hooks-engine/passive-capture.js';
import {
  chooseCodingContextTarget,
  codingContextSections,
  preflightSections,
  unwrapAnalysisData,
} from '../../../src/hooks-engine/preflight-assembly.js';
import {
  extractUserPrompt,
  isHistoricalMemoryPrompt,
  isPreflightWorthyPrompt,
  isSourceAuthoritativePrompt,
} from '../../../src/hooks-engine/prompt-classifiers.js';
import { findMatchingRepo, findRepoRoot } from '../../../src/hooks-engine/project.js';
import { memoryProject, notIndexedHint, repoForFolder } from '../../../src/platform/repo-names.js';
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
      }),
      injected = (deps.state.injected ||= {}),
      // Pi keeps every injected message in the session, so nothing is sent twice.
      inject = (customType: string, sections: any[], limit = budget.max_injected_chars) => {
        const content = renderInjection({ sections, limit, record: injected });
        return content ? { message: { customType, content, display: false } } : undefined;
      };
    // A request to change the current code needs the matching code and memories, not only advice where to look.
    if (isSourceAuthoritativePrompt(promptQuery) && !isPreflightWorthyPrompt(promptQuery)) {
      const repos = await deps.getKnownRepos(),
        guidance = buildSourceLookupGuidance(repos, ctx.cwd, deps.state.currentProject);
      return guidance
        ? inject('memory-code-guidance', [{ key: 'code-guidance', keep: 100, lines: [guidance] }])
        : undefined;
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
      repoRoot = findRepoRoot(resolvedCwd) || resolvedCwd,
      // By folder, not by name: another repo with the project's name is not this one.
      cwdRepo = findMatchingRepo(resolvedCwd, repos) || repoForFolder(repoRoot, repos) || null,
      isStale = cwdRepo ? deps.isRepoStale(cwdRepo) : false,
      project = cwdRepo ? memoryProject(cwdRepo, [deps.state.currentProject]) : null,
      isNewProject = (() => {
        // Self-heal stale session-start project key when path-resolved repo name differs.
        // Context for this turn was fetched with the stale key; counts catch up next turn.
        // A key set by hand is never stale: it keeps people apart who share a repo.
        if (
          project &&
          !process.env.LAPIS_PROJECT_KEY?.trim() &&
          project.toLowerCase() !== (deps.state.currentProject || '').toLowerCase()
        ) {
          deps.state.currentProject = project;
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

      {
        const topic = effectiveContext.topic as string | null,
          projectDir = cwdRepo?.path || ctx.cwd,
          checkState = deps.getConfig
            ? await fetchCheckState({ mem: deps.mem, getConfig: deps.getConfig }, resolvedCwd)
            : null,
          // Once per session, and again after compaction clears the record.
          briefResult =
            budget.brief.style !== 'off' && !('s:brief' in injected)
              ? await deps.mem('brief', {
                  project: deps.state.currentProject,
                  style: budget.brief.style,
                  'token-budget': String(budget.brief.tokens),
                })
              : null,
          brief = (briefResult?.section as any) || null,
          sections: any[] = buildContextSections({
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
            brief,
          });

        if (!cwdRepo) {
          sections.push({
            key: 'not-indexed',
            keep: 45,
            lines: [notIndexedHint(deps.state.currentProject, repoRoot, repos)],
          });
        } else if (isStale && !isHistoricalMemoryPrompt(promptQuery) && effectiveObservations.length === 0) {
          sections.push({
            key: 'stale-index',
            keep: 45,
            lines: [CONTEXT.STALE_GUIDANCE.replace('{repo}', cwdRepo.name)],
          });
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
              sections.push(...preflightSections(preflightResult));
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
                sections.push(...codingContextSections(unwrapAnalysisData(codingContextResult), budget.snippet_chars));
              }
            }
          } catch {
            // Coding context is best-effort; never block context injection on failure
          }
        }

        sections.push(sectionOf('extension-hint', 10, appendExtensionHint, ctx.cwd));
        // The brief has its own budget, on top of the per-prompt limit.
        return inject(
          'memory-context',
          sections,
          budget.max_injected_chars + (brief ? flattenSections([brief]).join('\n').length + 2 : 0),
        );
      }
    }
  });
}
