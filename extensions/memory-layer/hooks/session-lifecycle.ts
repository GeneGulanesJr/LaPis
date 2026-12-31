// oxlint-disable sort-imports
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { MemResult, newSessionState, state } from '../state';
import { mem, memCmd } from '../host/memory-client';
import { ensureNativeModules } from '../host/native-health';
import { detectProject } from '../host/project-detector';

// Engine delegation (pure transport-agnostic core).
import {
  briefAfterCompaction,
  buildContextSections,
  getContextBudget,
} from '../../../src/hooks-engine/context-builder.js';
import { flattenSections, renderInjection } from '../../../src/hooks-engine/injection.js';
import { summarizeSession } from '../../../src/hooks-engine/session-summary.js';
import { isAutoCaptured, shouldDreamAtSessionEnd } from '../../../src/hooks-engine/passive-capture.js';
import { extractMessageText } from '../../../src/hooks-engine/prompt-classifiers.js';
import { runDecisionPostCompact } from './decision-post-compact.ts';
import { loadPinnedPolicies } from '../host/pinned-policies.ts';
import { diffLostTopics } from '../host/decision-lost-topics.ts';

interface SessionDeps {
  state: typeof state;
  ensureNativeModules: typeof ensureNativeModules;
  mem: typeof mem;
  memCmd: typeof memCmd;
  detectProject: typeof detectProject;
  getConfig?: () => any;
}

/**
 * Keep this session's summary up to date: after every run, at checkpoints, after
 * a compaction and at the end, so a killed session leaves one too. Nothing is
 * written again while the conversation has not moved on.
 */
export function saveSummary(deps: Pick<SessionDeps, 'state' | 'mem'>, ctx: any): Promise<void> {
  const { sessionId, currentProject } = deps.state,
    entries: any[] = ctx?.sessionManager?.getEntries() ?? [];
  if (!sessionId || !currentProject) {
    return Promise.resolve();
  }
  if (deps.state.summary?.entries !== entries.length) {
    const byRole = (role: string) => entries.filter((e) => e.type === 'message' && e.message?.role === role),
      replies = byRole('assistant'),
      write = async () => {
        const content = await summarizeSession({
          startedAt: deps.state.startedAt,
          userMessages: byRole('user'),
          assistantCount: replies.length,
          lastReply:
            replies
              .map((e) => extractMessageText(e.message))
              .filter((text) => text.trim())
              .pop() || '',
          turnCount: deps.state.turnCount,
          memoriesSaved: deps.state.memoriesSavedThisSession,
          editedFiles: deps.state.editedFiles,
          savedMemories: deps.state.savedMemoryNotes || [],
          cwd: ctx.cwd || process.cwd(),
        });
        if (
          content &&
          !(await deps.mem('session-summary', { content, project: currentProject, 'session-id': String(sessionId) }))
        ) {
          deps.state.summary = null; // Not saved: the next call tries again.
        }
      };
    deps.state.summary = {
      entries: entries.length,
      done: write().catch((e) => {
        console.error('[memory-layer] session summary failed:', e instanceof Error ? e.message : String(e));
      }),
    };
  }
  return deps.state.summary!.done;
}

export function registerSessionStart(pi: ExtensionAPI, deps: SessionDeps) {
  pi.on('session_start', async (event, ctx) => {
    Object.assign(deps.state, newSessionState());
    await deps.ensureNativeModules();
    deps.state.currentProject = await deps.detectProject(ctx.cwd);

    const result = await deps.mem('session-start', { project: deps.state.currentProject });
    if (!result) {
      ctx.ui.notify('Memory: failed to start session', 'error');
      return;
    }

    // The gateway reports backend failures as { error } — without this check
    // The failure silently became sessionId = undefined ("session undefined",
    // Shutdown sending --id undefined) (#291).
    if ((result as any).error) {
      ctx.ui.notify(`Memory: failed to start session: ${(result as any).error}`, 'error');
      return;
    }

    deps.state.sessionId = result.sessionId as number;

    if (result.recoveredSession) {
      ctx.ui.notify(`Memory: recovered orphaned session for ${deps.state.currentProject}`, 'info');
    }

    ctx.ui.setStatus('memory', `🧠 session ${deps.state.sessionId}`);

    deps.state.projectSessionCount = (result as any).sessionCount || 0;
  });
}

export function registerSessionCompact(pi: ExtensionAPI, deps: SessionDeps) {
  // Pi ignores session_compact's return value, so messages must be sent (#393); returned too for tests.
  // `triggerTurn: false` puts them into the conversation without starting a turn. 'nextTurn' would hold
  // them until the next prompt, and a run that compacts halfway would finish without them.
  const deliver = (messages: any[]) => {
    for (const m of messages) {
      pi.sendMessage(m, { triggerTurn: false });
    }
    return { messages };
  };

  pi.on('session_compact', async (_event, ctx) => {
    // Compaction dropped the injected text from the conversation: send it again.
    deps.state.injected = {};
    if (!deps.state.currentProject) {
      return deliver([]);
    }

    // The summary is what this message hands back: bring it up to date first.
    await saveSummary(deps, ctx);
    const budget = getContextBudget({ contextWindow: ctx?.model?.contextWindow, config: deps.getConfig?.() }),
      contextResult = await deps.mem('context', {
        project: deps.state.currentProject,
        limit: String(budget.prompt_inject_limit),
        'token-budget': String(budget.token_budget),
        ...(deps.state.sessionId ? { 'session-id': String(deps.state.sessionId) } : {}),
      }),
      contextObservations = (contextResult?.observations as any[]) || [],
      hasProjectContext = Boolean(contextResult) && contextObservations.length > 0;

    let crossProjectResult: MemResult | null = null;
    if (!hasProjectContext) {
      crossProjectResult = await deps.mem('context', {
        'all-projects': 'true',
        limit: String(budget.prompt_inject_limit),
        'token-budget': String(budget.token_budget),
        ...(deps.state.sessionId ? { 'session-id': String(deps.state.sessionId) } : {}),
      });
    }

    if (!contextResult && !crossProjectResult) {
      return deliver([
        {
          customType: 'memory-context',
          content:
            '⚠️ **Memory context failed to re-load after compaction.** Memory state may be stale.\n' +
            'Use `memory-search` and `memory-save` manually if needed.',
          display: true,
        },
      ]);
    }

    const effectiveContext = contextResult || crossProjectResult,
      isNewProject = !hasProjectContext && crossProjectResult !== null,
      // Auto-captures are unreviewed claims: searchable, never injected as facts.
      effectiveObservations = (
        isNewProject ? (crossProjectResult!.observations as any[]) || [] : contextObservations
      ).filter((o) => o && !isAutoCaptured(o)),
      { style, tokens } = briefAfterCompaction(budget),
      briefResult = await deps.mem('brief', {
        project: deps.state.currentProject,
        style,
        'token-budget': String(tokens),
        ...(deps.state.sessionId ? { 'session-id': String(deps.state.sessionId) } : {}),
      }),
      brief = (briefResult?.section as any) || null,
      // The same block a session opens with, without the project facts: the next prompt brings those.
      sections = buildContextSections({
        promptQuery: null,
        currentProject: deps.state.currentProject,
        projectDir: ctx?.cwd || process.cwd(),
        cwdRepo: null,
        isStale: false,
        isNewProject,
        effectiveObservations,
        personal: (effectiveContext.personal as any[]) || [],
        effectiveStats: (isNewProject ? crossProjectResult! : effectiveContext).stats,
        topic: null,
        crossProjectSuggestions: [],
        checkState: null,
        repos: [],
        brief,
        budget,
      }).filter((section: any) => section.key !== 'project'),
      // Recorded in `injected`, so the next prompt does not send any of it again.
      content = renderInjection({
        sections,
        limit: budget.max_injected_chars + (brief ? flattenSections([brief]).join('\n').length + 2 : 0),
        record: deps.state.injected,
      }),
      messages: any[] = content ? [{ customType: 'memory-context', content, display: false }] : [];

    // Run Decision post-compact (C + A) if enabled. Never throws — degrades to
    // empty output on failure. Pinned policies come from <ctx.cwd>/AGENTS.md;
    // lost topics are diffed against state.preCompactTitles (the titles sent
    // after the previous compaction).
    const pinnedPolicies = loadPinnedPolicies(ctx?.cwd ?? '').map((p) => `${p.title}: ${p.text}`);
    const newTitles = effectiveObservations.map((o: any) => o.title).filter(Boolean);
    const lostTopics = diffLostTopics(deps.state.preCompactTitles, newTitles);
    deps.state.preCompactTitles = newTitles; // refresh baseline for next compact
    const decisionOutput = await runDecisionPostCompact({
      currentProject: deps.state.currentProject,
      sessionId: deps.state.sessionId,
      pinnedPolicies,
      reInjectedTitles: newTitles,
      lostTopics,
    });

    if (decisionOutput.messages.length > 0) {
      const summary = decisionOutput.messages
        .map((m) => {
          if (m.kind === 'reclassify') {
            return `policies: **${m.choice}** (conf ${m.confidence.toFixed(2)})`;
          }
          return `coverage: **${m.label}** (score ${m.score}/3)`;
        })
        .join(' · ');

      messages.push({
        customType: 'decision-post-compact',
        content: `🧠 Decision post-compact: ${summary}`,
        display: true,
        details: decisionOutput.messages,
      });
    }

    return deliver(messages);
  });
}

export function registerSessionShutdown(pi: ExtensionAPI, deps: SessionDeps) {
  pi.on('session_shutdown', async (event, ctx) => {
    if (!deps.state.sessionId || !deps.state.currentProject) {
      return;
    }

    // `quit` = Ctrl+C / Ctrl+D / SIGHUP / SIGTERM. Pi awaits session_shutdown
    // Handlers before exiting, so awaiting DB bookkeeping here blocks the exit
    // For seconds on large DBs (VACUUM, FTS optimize). On quit we run the work
    // Fire-and-forget so the process can exit immediately.
    // `reload` / `new` / `resume` / `fork` keep the awaited path so the summary
    // And trust sync land before the next session starts.
    const reason = (event as any)?.reason as string | undefined,
      isQuit = reason === 'quit' || !reason,
      runShutdownWork = async () => {
        try {
          // First, because a quit waits two seconds at most. Usually already written when the last run ended.
          await saveSummary(deps, ctx);
          // Session-end fallback: a session that never hit a dream cadence point
          // still gets one Dream Cycle before it closes.
          if (shouldDreamAtSessionEnd(deps.state.turnCount, deps.state.dreamTriggeredThisSession)) {
            await deps.memCmd('dream').catch(() => {});
          }
          await deps.mem('session-end', {
            id: String(deps.state.sessionId),
            memories: String(deps.state.memoriesSavedThisSession),
            auto: 'true',
          });
        } catch (e) {
          // Best-effort on shutdown; never throw out of the handler.
          console.error('[memory-layer] shutdown work failed:', e instanceof Error ? e.message : String(e));
        }
      };

    if (isQuit) {
      // Unref'd: when the work is done sooner, the timer must not keep `pi --print` alive.
      await Promise.race([runShutdownWork(), new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
    } else {
      // Reload / new / resume / fork: the next session needs this data in place.
      await runShutdownWork();
    }

    if (ctx.hasUI && !isQuit) {
      ctx.ui.notify(
        `Memory: session saved (${deps.state.memoriesSavedThisSession} memories, ${deps.state.turnCount} turns)`,
        'info',
      );
    }
  });
}
