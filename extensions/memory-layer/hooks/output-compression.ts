// Extensions/memory-layer/hooks/output-compression.ts
// oxlint-disable sort-imports
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { type ExtensionAPI, isBashToolResult } from '@earendil-works/pi-coding-agent';
import { MEMORY_DIR, makePrivate } from '../../../config';
import { state } from '../state';
import { classifyCommand } from '../../../src/token-saver/classify-command';
import { compressOutput } from '../../../src/token-saver/compress-output';
import { resolveCompressionType } from '../../../src/token-saver/lossy-types';
import { estimateTokens } from '../../../src/token-saver/estimate-tokens';
import { recordRun } from '../../../src/token-saver/savings-store';

// IsBashToolResult is undefined outside Pi runtime — null-guard + fallback
function safeIsBashToolResult(event: any): boolean {
  if (typeof isBashToolResult === 'function') {
    return isBashToolResult(event);
  }
  return event?.toolName === 'bash';
}

type CompressionMode = 'off' | 'auto' | 'aggressive';

interface CompressionConfig {
  db_path?: string;
  output_compression?: {
    enabled?: boolean;
    mode?: CompressionMode;
    min_chars?: number;
    min_savings_percent?: number;
  };
}

interface CompressionDeps {
  state: typeof state;
  getConfig: () => CompressionConfig;
}

const DEFAULT_MIN_CHARS = 2000,
  DEFAULT_MIN_SAVINGS_PERCENT = 30,
  // At or above this context window, an output that is under AUTO_SKIP_RATIO of
  // the window is cheaper to keep verbatim than to compress + spill (P0).
  LARGE_WINDOW_MIN = 200_000,
  AUTO_SKIP_RATIO = 0.01,
  // A resumed session can still point to a raw output from last week.
  SPILL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function contextWindowOf(ctx: any): number {
  const w = ctx?.model?.contextWindow;
  return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : 0;
}

/** Spill directory: next to the configured DB (`~/.pi/memory/spill` by default). */
export function spillDirFor(config: CompressionConfig): string {
  const dbPath = config?.db_path;
  return path.join(dbPath ? path.dirname(dbPath) : MEMORY_DIR, 'spill');
}

/**
 * Preserve a raw output on disk so compression is never destruction.
 * Returns the file path and line count, or null when the write failed.
 */
export function spillRawOutput(raw: string, config: CompressionConfig): { path: string; lines: number } | null {
  try {
    const dir = spillDirFor(config);
    fs.mkdirSync(dir, { recursive: true });
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16),
      file = path.join(dir, `${hash}.txt`);
    fs.writeFileSync(file, raw, { mode: 0o600 });
    makePrivate(dir, file);
    return { path: file, lines: raw.split('\n').length };
  } catch {
    return null;
  }
}

/** Delete raw outputs nobody wrote again for a week. */
export function pruneSpill(config: CompressionConfig, now = Date.now()): void {
  try {
    const dir = spillDirFor(config);
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (/^[0-9a-f]{16}\.txt$/.test(name) && now - fs.statSync(file).mtimeMs > SPILL_MAX_AGE_MS) {
        fs.unlinkSync(file);
      }
    }
  } catch {
    // No spill directory yet, or another session pruned the same file: the next session goes on.
  }
}

export function registerOutputCompression(pi: ExtensionAPI, deps: CompressionDeps) {
  pi.on('session_start', async () => pruneSpill(deps.getConfig()));

  pi.on('tool_result', async (event, ctx) => {
    // Only process bash tool results
    if (!safeIsBashToolResult(event)) {
      return;
    }

    // Check config toggle: `enabled: false` and `mode: 'off'` both disable.
    const config = deps.getConfig(),
      ocConfig = config.output_compression || {},
      mode: CompressionMode = ocConfig.mode ?? 'auto';
    if (ocConfig.enabled === false || mode === 'off') {
      return;
    }

    const minChars = ocConfig.min_chars ?? DEFAULT_MIN_CHARS,
      minSavingsPercent = ocConfig.min_savings_percent ?? DEFAULT_MIN_SAVINGS_PERCENT,
      // Extract command and output text
      command = event.input.command as string,
      textContent = event.content.find((c): c is { type: 'text'; text: string } => c.type === 'text'),
      output = textContent ? textContent.text : undefined;
    if (!textContent) {
      return;
    }

    // Skip short output — no point compressing
    if (output.length < minChars) {
      return;
    }

    // `auto` keeps large-window outputs that are a rounding error verbatim;
    // `aggressive` compresses regardless of the host window.
    const window = contextWindowOf(ctx),
      originalTokens = estimateTokens(output);
    if (mode === 'auto' && window >= LARGE_WINDOW_MIN && originalTokens < window * AUTO_SKIP_RATIO) {
      return;
    }

    // Parse command into args for the classifier
    const commandArgs = command.trim().split(/\s+/),
      // Classify and compress
      commandType = classifyCommand(commandArgs),
      exitCode = event.isError ? 1 : 0,
      // Pi's bash tool uses child_process.exec which merges stdout/stderr into
      // A single stream. We pass the combined output as stdout with empty stderr.
      // If Pi ever separates streams, this would need updating.
      compressed = compressOutput({
        commandType: resolveCompressionType(commandType),
        commandArgs,
        stdout: output,
        stderr: '',
        exitCode,
      }),
      // Calculate savings
      compressedTokens = estimateTokens(compressed.importantOutput),
      savedTokens = Math.max(0, originalTokens - compressedTokens),
      savingsPercent = originalTokens > 0 ? Math.round((savedTokens / originalTokens) * 1000) / 10 : 0;

    // Only replace if savings are meaningful
    if (savingsPercent < minSavingsPercent) {
      return;
    }

    // Spill the raw output first. If the spill fails we keep the original
    // output untouched — compression must never be the only copy.
    const spilled = spillRawOutput(output, config);
    if (!spilled) {
      return;
    }

    // Update in-memory stats
    deps.state.compressionStats.totalRuns += 1;
    deps.state.compressionStats.totalOriginalTokens += originalTokens;
    deps.state.compressionStats.totalCompressedTokens += compressedTokens;
    deps.state.compressionStats.totalSavedTokens += savedTokens;

    // Record to SQLite (best-effort)
    try {
      recordRun({
        command,
        commandType,
        exitCode,
        originalChars: output.length,
        compressedChars: compressed.importantOutput.length,
        estimatedOriginalTokens: originalTokens,
        estimatedCompressedTokens: compressedTokens,
        estimatedSavedTokens: savedTokens,
        savingsPercent,
        summary: compressed.summary,
      });
    } catch {
      // Swallow — telemetry writes must not break tool results
    }

    // Prepend a savings note so the LLM knows output was compressed and where
    // the full output lives.
    const prefix = `[Output compressed: ${savingsPercent}% token savings (${savedTokens} tokens saved). Summary: ${compressed.summary} | full output: ${spilled.path} (${spilled.lines} lines)]\n\n`,
      newContent = prefix + compressed.importantOutput;

    // Return modified content
    return {
      content: [{ type: 'text' as const, text: newContent }],
    };
  });
}
