// oxlint-disable sort-imports
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isCodeFile, state } from '../state';
import {
  guardrailsEnabled,
  isPipedOutputFilter,
  isTargetedSymbolLookup,
  isTargetedTextFileLookup,
  isRawCodeDiscoveryCommand,
  CONFIG_FILENAMES,
  CODE_PATH_HINT_RE,
} from './guardrail-utils';
import { findRepoForFile, getKnownRepos, invalidateRepoCache } from '../host/project-detector';
import { memStreaming } from '../host/memory-client';
import { findRepoRoot } from '../../../src/hooks-engine/project.js';
import { nameOwner } from '../../../src/platform/repo-names.js';
import path from 'node:path';

interface GuardrailsDeps {
  state: typeof state;
  getKnownRepos: typeof getKnownRepos;
  isCodeFile: typeof isCodeFile;
  memStreaming: typeof memStreaming;
  invalidateRepoCache: typeof invalidateRepoCache;
  getConfig: () => { tool_guardrails?: { enabled?: boolean } };
}

interface IndexResult {
  ok: boolean;
  summary: string;
}

const activeIndexing = new Map<string, Promise<IndexResult | null>>();

function ensureIndexed(deps: GuardrailsDeps, resolvedCwd: string, projectName: string): Promise<IndexResult | null> {
  const key = resolvedCwd,
    pending = activeIndexing.get(key);
  if (pending) {
    return pending;
  }
  {
    const promise = (async (): Promise<IndexResult | null> => {
      try {
        const result = await deps.memStreaming('index-repo', { path: resolvedCwd, name: projectName });
        if (!result) {
          return null;
        }
        if (result.error) {
          return { ok: false, summary: `Indexing error: ${result.error}` };
        }
        deps.invalidateRepoCache();
        const summary = (result as any).summary || '';
        return { ok: true, summary };
      } catch (e) {
        return { ok: false, summary: `Indexing failed: ${e instanceof Error ? e.message : String(e)}` };
      } finally {
        activeIndexing.delete(key);
      }
    })();
    activeIndexing.set(key, promise);
    return promise;
  }
}

/** The unindexed repo around `cwd` and its name. Null when another folder has the name: then the user has to choose one. */
function repoToIndex(cwd: string, repos: Array<{ name: string; path: string }>) {
  const root = findRepoRoot(cwd) || cwd,
    name = path.basename(root);
  return nameOwner(name, root, repos) ? null : { root, name };
}

export function registerToolGuardrails(pi: ExtensionAPI, deps: GuardrailsDeps) {
  pi.on('tool_call', async (event, _ctx) => {
    // Off by default (`tool_guardrails.enabled`, ~/.pi/memory/config.jsonc;
    // LAPIS_GUARDRAILS=1 opts in). When off, raw grep/find and whole-file
    // Reads work without the memory-code redirect.
    // Tests and other callers that don't inject getConfig default to enabled.
    if (deps.getConfig?.().tool_guardrails?.enabled === false) {
      return;
    }

    const toolName = event.toolName,
      input = event.input as Record<string, unknown>;

    if (toolName === 'memory-code') {
      const file = String(input?.file || '');
      if (file) {
        deps.state.exploredFiles.add(file.toLowerCase());
        deps.state.exploredFiles.add(path.basename(file).toLowerCase());
      }
      return;
    }

    if (toolName === 'bash' && typeof input?.command === 'string') {
      const cmd = input.command as string;
      if (isRawCodeDiscoveryCommand(cmd)) {
        const repos = await deps.getKnownRepos(),
          resolvedCwd = path.resolve(process.cwd()),
          // Anchor on a path separator: `~/work/api-v2` must not match the
          // Repo at `~/work/api` (#292).
          matchedRepo = repos.find((r) => {
            const repoPath = path.resolve(r.path);
            return resolvedCwd === repoPath || resolvedCwd.startsWith(repoPath + path.sep);
          });
        if (matchedRepo) {
          // An index with zero parsed files gives memory-code nothing to offer.
          if (!guardrailsEnabled(deps.getConfig?.(), matchedRepo)) {
            return;
          }
          // Allow grep/rg/etc. When they are only filtering another command's stdout,
          // Such as `npx oxlint 2>&1 | grep -i unused`.
          if (isPipedOutputFilter(cmd)) {
            return;
          }

          // Documentation/config lookups scoped to one concrete text file are
          // Targeted reads, not broad source discovery (e.g. AGENTS.md).
          if (isTargetedTextFileLookup(cmd)) {
            return;
          }

          // Allow targeted single-symbol lookups through (e.g., grep -rn "rankObservations" src/)
          if (isTargetedSymbolLookup(cmd)) {
            return;
          }

          const searchHint = CODE_PATH_HINT_RE.test(cmd) ? 'Code search' : 'Raw repository search';
          return {
            block: true,
            reason:
              `${searchHint} detected in indexed repo "${matchedRepo.name}". Use \`memory-code\` instead:\n` +
              `• \`memory-code search --repo ${matchedRepo.name} --query <query>\` — find code symbols\n` +
              `• \`memory-code outline --repo ${matchedRepo.name} --file <path>\` — file structure\n` +
              `• \`memory-code callers --repo ${matchedRepo.name} --symbol <name>\` — call hierarchy\n` +
              `• \`memory-code deps --repo ${matchedRepo.name}\` — dependency graph\n` +
              `• \`memory-code importance --repo ${matchedRepo.name}\` — hotspots & churn`,
          };
        }
        const target = repoToIndex(resolvedCwd, repos);
        if (!target) {
          return;
        }
        const { root, name: projectName } = target,
          searchHint = CODE_PATH_HINT_RE.test(cmd) ? 'Code search' : 'Raw repository search',
          indexResult = await ensureIndexed(deps, root, projectName);
        if (indexResult?.ok) {
          return {
            block: true,
            reason:
              `${searchHint} in an unindexed project. The repo has been auto-indexed (${indexResult.summary}).\n` +
              `Use \`memory-code\` instead of raw grep/find:\n` +
              `• \`memory-code search --repo ${projectName} --query <query>\`\n` +
              `• \`memory-code outline --repo ${projectName} --file <path>\`\n` +
              `• \`memory-code callers --repo ${projectName} --symbol <name>\`\n` +
              `• \`memory-code deps --repo ${projectName}\``,
          };
        }
        return {
          block: true,
          reason:
            `${searchHint} in an unindexed project. Auto-indexing failed: ${indexResult?.summary || 'unknown error'}.\n` +
            `Try indexing manually: \`memory-code index-repo --path ${root} --name ${projectName}\``,
        };
      }
    }

    if (toolName === 'read' && typeof input?.path === 'string') {
      const filePath = input.path as string;

      if (!deps.isCodeFile(filePath)) {
        return;
      }

      if (typeof input.offset === 'number' || typeof input.limit === 'number') {
        return;
      }

      const basename = path.basename(filePath);
      if (CONFIG_FILENAMES.has(basename)) {
        return;
      }

      if (filePath.includes('node_modules')) {
        return;
      }

      const absPath = path.resolve(filePath),
        // Ponytail: cross-project reads (files outside cwd) bypass the outline guard
        cwd = process.cwd();
      if (absPath !== cwd && !absPath.startsWith(cwd + path.sep)) {
        return;
      }

      // findRepoForFile normalizes separators, so Windows backslash paths match (#383).
      const repos = await deps.getKnownRepos(),
        matchedRepo = findRepoForFile(absPath, repos);

      if (!matchedRepo) {
        // Prefer cwd (project root) to match the bash guardrail behavior.
        // Fall back to the file's directory only when the file lives outside cwd.
        const target = repoToIndex(absPath.startsWith(cwd) ? cwd : path.dirname(absPath), repos);
        if (!target) {
          return;
        }
        const { root: projectDir, name: projectName } = target,
          indexResult = await ensureIndexed(deps, projectDir, projectName);
        if (indexResult?.ok) {
          return {
            block: true,
            reason:
              `Cannot read "${path.basename(filePath)}" — project was not indexed. It has been auto-indexed (${indexResult.summary}).\n` +
              `Use \`memory-code\` to understand the file first:\n` +
              `• \`memory-code outline --repo ${projectName} --file ${path.relative(projectDir, absPath)}\`\n` +
              `After reviewing the outline, use \`read\` with \`offset\`/\`limit\` for targeted editing.`,
          };
        }
        return {
          block: true,
          reason:
            `Cannot read "${path.basename(filePath)}" — project auto-indexing failed: ${indexResult?.summary || 'unknown error'}.\n` +
            `Try indexing manually: \`memory-code index-repo --path ${projectDir} --name ${projectName}\``,
        };
      }

      if (!guardrailsEnabled(deps.getConfig?.(), matchedRepo)) {
        return;
      }

      {
        const fileBase = path.basename(filePath).toLowerCase(),
          relPath = path.relative(matchedRepo.path, absPath).toLowerCase();
        if (
          deps.state.exploredFiles.has(fileBase) ||
          deps.state.exploredFiles.has(relPath) ||
          deps.state.exploredFiles.has(absPath.toLowerCase())
        ) {
          return;
        }

        return {
          block: true,
          reason:
            `Use \`memory-code\` first to understand "${path.basename(filePath)}" before reading it:\n` +
            `• \`memory-code outline --repo ${matchedRepo.name} --file ${relPath || path.basename(filePath)}\` — file structure & symbols\n` +
            `• \`memory-code callers --repo ${matchedRepo.name} --symbol <name>\` — who calls what\n` +
            `• \`memory-code deps --repo ${matchedRepo.name}\` — dependency graph\n` +
            `After reviewing the outline, use \`read\` with \`offset\`/\`limit\` for targeted editing.`,
        };
      }
    }
  });

  // Track explored files from memory-code results (callers, deps, importance, etc.)
  pi.on('tool_result', async (event, _ctx) => {
    if (event.toolName !== 'memory-code') {
      return;
    }
    if (!event.result) {
      return;
    }

    const resultText = typeof event.result === 'string' ? event.result : JSON.stringify(event.result),
      // Match relative file paths like "src/foo.ts" or "extensions/memory-layer/hooks/tool-guardrails.ts"
      // Longest-first alternation + boundary: short-first matched '.tsx' as
      // '.ts', so harvested names pointed at files that do not exist (#304).
      filePaths = resultText.match(/[\w/.-]+\.(tsx|jsx|mts|cts|mjs|cjs|ts|js|py|go|rs)\b/g) || [];
    for (const fp of filePaths) {
      deps.state.exploredFiles.add(fp.toLowerCase());
      const basename = fp.split('/').pop();
      if (basename) {
        deps.state.exploredFiles.add(basename.toLowerCase());
      }
    }
  });
}
