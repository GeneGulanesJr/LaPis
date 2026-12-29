import { AUTO_DECISION_COOLDOWN, state } from '../state';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { mem, memCmd } from '../host/memory-client';
import type { findRepoForAnyFile, getKnownRepos } from '../host/project-detector';
import { shouldAutoCapture, shouldAutoCaptureWithJudge } from './pattern-matcher';
import { AUDIT_DIFF } from '../../../constants';
import path from 'node:path';

// `audit-diff` audits at most AUDIT_DIFF.MAX_FILES files per call, so a session
// that edited more than that sends the first batch instead of skipping the
// audit entirely (the result reports files_skipped).
const AUDIT_DIFF_MAX_FILES = AUDIT_DIFF.MAX_FILES;

// Engine delegation (pure transport-agnostic core).
import { extractMessageText } from '../../../src/hooks-engine/prompt-classifiers.js';
import {
  buildAutoDecisionPayload,
  checkpointInterval,
  isAutoDecisionCoolingDown,
  shouldCheckpoint,
  shouldDream,
} from '../../../src/hooks-engine/passive-capture.js';

// Slice 2: judgment-backed auto-save (default provider = heuristic → inert
// unless LAPIS_JUDGE_PROVIDER=decision). Failures degrade to regex-only behavior
// inside shouldAutoCaptureWithJudge. buildAutosaveJudge() returns the judge
// FUNCTION (null when the 'autosave' surface is off); this hook used to pass the
// createJudge() object, so every judged message fell back to regex-only.
import { buildAutosaveJudge } from '../../../src/hooks-engine/autosave-judge.js';

// Built once per Pi process so the judge's breaker persists across messages.
let _judgeBuilt = false;
let _judge: ReturnType<typeof buildAutosaveJudge> = null;
function getJudge() {
  if (!_judgeBuilt) {
    _judge = buildAutosaveJudge();
    _judgeBuilt = true;
  }
  return _judge ?? undefined;
}

interface PassiveCaptureDeps {
  state: typeof state;
  mem: typeof mem;
  memCmd: typeof memCmd;
  getKnownRepos: typeof getKnownRepos;
  findRepoForAnyFile: typeof findRepoForAnyFile;
}

export function registerPassiveCapture(pi: ExtensionAPI, deps: PassiveCaptureDeps) {
  pi.on('tool_result', async (event, _ctx) => {
    if (event.toolName === 'edit' || event.toolName === 'write') {
      const input = event.input as { path?: string };
      if (!input?.path || !deps.state.currentProject) {
        return;
      }

      if (input.path.includes('memory-store.js') || input.path.includes('memory-layer')) {
        return;
      }

      deps.state.editedFiles.add(input.path);
    }
  });

  pi.on('message_end', async (event, _ctx) => {
    if (event.message?.role !== 'assistant') {
      return;
    }
    const text = extractMessageText(event.message);
    if (!text || text.length < 50) {
      return;
    }

    if (text.length < 100) {
      return;
    }

    if (isAutoDecisionCoolingDown(deps.state.lastAutoDecisionSave, Date.now(), AUTO_DECISION_COOLDOWN)) {
      return;
    }

    if (text.includes('memory-save') || text.includes('memory-search') || text.includes('memory-get')) {
      return;
    }

    {
      const capture = await shouldAutoCaptureWithJudge(text, { judge: getJudge() });
      const payload = buildAutoDecisionPayload({
        text,
        capture,
        project: deps.state.currentProject,
        sessionId: deps.state.sessionId,
      });
      if (payload) {
        deps.state.lastAutoDecisionSave = Date.now();
        await deps.mem('save', payload);
      }
    }
  });

  // turn_end fires after every assistant message; only at agent_end has the agent had its chance to memory-get (#394).
  pi.on('agent_end', async (_event, _ctx) => {
    if (deps.state.pendingRecallFeedback.size === 0) {
      return;
    }
    const entries = [...deps.state.pendingRecallFeedback.entries()].map(([memoryId, meta]) => ({
      memoryId,
      sessionId: meta.sessionId,
      query: meta.query,
      wasUseful: false,
    }));
    await deps.mem('log-negative-recall', {
      entries: JSON.stringify(entries),
    });
    deps.state.pendingRecallFeedback.clear();
  });

  pi.on('turn_end', async (_event, _ctx) => {
    deps.state.turnCount++;

    // Dream Cycle: first at config.dream.first_turn, then every
    // config.dream.every_n_turns so a long session keeps getting cleaned.
    if (shouldDream(deps.state.turnCount, deps.state.lastDreamTurn)) {
      // Reset the latch per fire: the cadence (not a one-shot boolean) decides.
      deps.state.lastDreamTurn = deps.state.turnCount;
      deps.state.dreamTriggeredThisSession = true;
      try {
        const dreamResult = await deps.memCmd('dream');
        if (dreamResult && (dreamResult as any).totalCleaned > 0) {
          console.log(
            `[memory-layer] 💤 Dream Cycle at turn ${deps.state.turnCount}: ${(dreamResult as any).totalCleaned} memories cleaned`,
          );
        }
      } catch (e) {
        console.error(`[memory-layer] auto-dream at turn ${deps.state.turnCount} failed:`, e);
      }
    }

    // One shared cadence: turn interval OR the edit-count trigger.
    const editedSince = Math.max(0, deps.state.editedFiles.size - (deps.state.editedAtLastCheckpoint || 0));
    if (!shouldCheckpoint(deps.state.turnCount, checkpointInterval(), editedSince)) {
      return;
    }
    deps.state.editedAtLastCheckpoint = deps.state.editedFiles.size;
    if (!deps.state.currentProject) {
      return;
    }

    const summaryFiles = [...deps.state.editedFiles]
      .slice(0, 10)
      .map((f) => `- ${path.basename(f)}`)
      .join('\n');

    // Run post-edit audit on edited files
    let auditNote = '';
    try {
      const editedPaths = [...deps.state.editedFiles].slice(0, AUDIT_DIFF_MAX_FILES);
      if (editedPaths.length > 0) {
        // Resolve the edited files to the indexed code repo that actually
        // Contains them. `currentProject` is the *memory project label*
        // (a free-form scope string), which is NOT a code repo name;
        // Substituting it directly causes `audit-diff` to fail with
        // `{"error":"Repo \"<name>\" not found."}` every 10th turn when
        // The two diverge (common on Windows when the cwd basename is
        // `Desktop`, or when the user has multiple indexed repos).
        // If no edited file lives inside any indexed repo we skip the
        // Audit silently - that's the expected case for edits to memory,
        // Pi config, or other extensions.
        const codeRepos = await deps.getKnownRepos(),
          repoInfo = deps.findRepoForAnyFile(editedPaths, codeRepos);
        if (repoInfo) {
          const auditResult = await deps.mem('audit-diff', {
            repo: repoInfo.name,
            files: editedPaths.join(','),
            task: `checkpoint turn ${deps.state.turnCount}`,
          });
          if (auditResult && !auditResult.error && auditResult.violations && auditResult.violations.length > 0) {
            auditNote = `\n\n**Post-edit audit**: ${auditResult.risk} risk, ${auditResult.violations.length} violation(s): ${auditResult.violations
              .slice(0, 3)
              .map((v: any) => v.message)
              .join('; ')}`;
          }
        }
      }
    } catch {
      // Audit-diff is optional — do not block passive capture
    }

    await deps.mem('save', {
      title: `Progress checkpoint (turn ${deps.state.turnCount})`,
      type: 'progress',
      project: deps.state.currentProject,
      scope: 'project',
      force: 'true',
      content: [
        `**What**: Auto-checkpoint at turn ${deps.state.turnCount}`,
        `**Where**: Session ${deps.state.sessionId}`,
        `**Learned**: ${deps.state.memoriesSavedThisSession} explicit memories saved, ${deps.state.editedFiles.size} files edited`,
        summaryFiles ? `Files touched:\n${summaryFiles}` : '',
        auditNote,
      ].join('\n'),
    });
  });
}
