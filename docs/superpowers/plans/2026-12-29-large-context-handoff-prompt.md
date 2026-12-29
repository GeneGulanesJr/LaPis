# Handoff Prompt — LaPis Large-Context Modernization

Implement the plan at `docs/superpowers/plans/2026-12-29-large-context-modernization.md` in the repo `/Users/genejrgulanes/Documents/GulanesKorp/LaPis`.

## Mission

LaPis was tuned for 2k–8k token context models. Remove those assumptions so 200k–1M+ models get more signal per call and fewer round trips. Follow the plan's 6 phases (P0–P5) in order: **P0 → P1 → P2 → P4 → P3 → P5**. P0 ships alone. P1+P2 are the core unlock.

## Ground rules

- Work in the existing repo; do not rewrite architecture, do not add dependencies, do not change the zero-cloud/zero-key identity.
- One commit per phase using the repo's conventional commit style (e.g. `fix(output-compression): spill raw output instead of discarding`).
- Config-first: longer defaults live in `config.js` `DEFAULTS` and are env-overridable; hard-coded constants become fallbacks, not the only source of truth.
- Never destroy data: spill to disk or emit a truncation marker (`… (+N more)`, `truncated: true`). No mid-token JSON cuts.
- Do not touch these safety mechanisms, only their payload sizes: `capInjectedContext` (keep it), `tool_guardrails.enabled: false` default, `LOSSY_TYPES` behaviour, `gate_max_blocks: 3`, hook timeout races (`prompt_filter_timeout_ms`, 30s `BUDGET_MS`), WAL/VACUUM gates, buffer caps, worker pools, `CALL_GRAPH.MAX_FILE_CONTENT_BYTES`, `MAX_SNAPSHOT_FILES`, `KEEP_RUNS`, judgment `heuristic` default / `local_only`.
- Add a small test for every non-trivial change (branch, parser, cap, formatter). Integration tests use a temp SQLite DB, never the live DB.
- Do not use `read` on the live `~/.pi/memory/memory.db` in tests.

## Decisions already made (do not ask)

1. **Budget defaults:** flat larger defaults in `config.context` (`max_injected_chars: 12000`, `token_budget: 8000`, `prompt_inject_limit: 5`, `snippet_chars: 600`, `preflight: {code: 10, memory: 5, docs: 3}`, `search_max_rows: 200`). When a transport exposes `contextWindow` (Pi `tool_result` ctx via `ctx.model?.contextWindow`, MCP `clientInfo` if available), scale with `clamp(window/20, min, max)`; when unknown, use the flat defaults. Keep the ceiling as a safety net.
2. **MUNCH/compact wire format:** keep it opt-in legacy only. Do not make it default; do not delete it.
3. **Tiers:** keep the fail-closed `readTierConfig` parse (`#302`), stop emitting the dead `available_commands` output from `session-start`, mark the tier concept deprecated in docs. Do not wire new consumers.
4. **Output compression:** keep `enabled: true` default, add `mode: 'off' | 'auto' | 'aggressive'` (default `auto`), always spill raw output to `~/.pi/memory/spill/<hash>.txt` and reference the path + line count in the prefix. Skip auto-compression when the host window is ≥200k and output is under ~1% of the window.

## Phase checklist

### P0 — Stop losing data (ship alone)
- [ ] `extensions/memory-layer/hooks/output-compression.ts`: spill raw output to `~/.pi/memory/spill/<hash>.txt`; prefix includes `full output: <path> (N lines)`; add `mode` config.
- [ ] Share `LOSSY_TYPES` with `src/token-saver/{index,compress-output}.js` so `lapis run git diff`/`rg` stop erasing payloads.
- [ ] `src/platform/protocol/llm-format.ts`: add `case 'proof-state'`; remove/replace `JSON.stringify(result, null, 2).slice(0, 2000)` fallback (no invalid JSON in model-visible text).
- [ ] `src/agent-intel/audit-diff.js`: `files_checked = min(len, cap)`, add `files_skipped`; never skip audit at >20 edited files — batch up to `AUDIT_DIFF.MAX_FILES` (`extensions/memory-layer/hooks/passive-capture.ts`, `src/claude-code/handlers/stop.js`).
- [ ] `src/verification/capture.js`: parse whole output, not the last 256 KB tail (config input cap only).
- [ ] `src/claude-code/handlers/stop.js`: resolve repo with `findRepoForAnyFile(editedPaths, repos)` like the Pi hook.
- [ ] `src/agent-intel/symbol-enrichment.js`: truncate long first-line docstrings to `MAX_INTENT_LENGTH`, don't discard them.
- [ ] `src/memory-domain/search.js`: clamp/validate `limit` (NaN-safe).
- [ ] Note module shadowing: `src/platform/protocol/{llm-format,envelope,compact-format}.{js,ts}` coexist — `require('./llm-format')` gets the JS wrapper, imports need explicit `.ts`. Don't break that.

### P1 — Model-aware budget layer
- [ ] Add `config.context` block + env overrides; add `getContextBudget()` accessor in `src/hooks-engine/context-builder.js`; thread through `extensions/memory-layer/hooks/context-injection.ts`, `src/claude-code/context-inject.js`, `src/claude-code/handlers/user-prompt-submit.js`, `src/hermes/hook.js`, `src/mcp/tools.js`, `extensions/memory-layer/tools/memory-tools.ts`.
- [ ] Remove duplicated `|| literal` fallbacks (180 vs 280 drift; 1800 inline).
- [ ] Derive `TRUNCATE_CONTENT_CHARS` from the budget; keep `NEVER_TRUNCATE_TYPES`.
- [ ] Fix `src/claude-code/context-inject.js:98-102`: fill `effectiveObservations` when `query` is null (session start + post-compact) using the existing `isAutoCaptured` filter and the new budget.
- [ ] Make `PROMPT_INJECT_LIMIT`/`NAVIGATION_PROMPT_INJECT_LIMIT` config-driven so `contextLimit` actually controls rendered count.
- [ ] `extensions/memory-layer/hooks/decision-compaction-planner.ts`: derive `judgThresholdTokens` from model window when available (fallback 100k); remove `readFiles/modifiedFiles.slice(-20)`.

### P2 — One-shot retrieval
- [ ] `src/memory-domain/search.js`: select `o.content` (truncate to config `search.content_chars`, default 1200), keep `snippet`; raise FTS term cap 5→8–10 (config); `SEARCH_MAX_ROWS` config (default 200) with `capped`/total info.
- [ ] `src/doc-index/analytics.js`: keep a section `snippet` (fixes always-empty `preflight.relevant_docs[].snippet`), accept `opts.limit`, wire `top` in `memory-doc`; drop the `>3000`-char answerability penalty.
- [ ] Code search: default `top` 5→20 (`extensions/memory-layer/tools/code-tools.ts`, `src/mcp/tools.js`); candidate multiplier 4×→6× (config); return all body matches up to a cap; raise per-symbol line/char caps (config); honor `top` in `formatCodeResult`; add `… (+N more)` when any cap fires; raise `signature`/`snippet` clamps.
- [ ] Delete transport-side `compactOutlinePayload` caps (keep `truncated`).
- [ ] `src/agent-intel/preflight.js`: `DEFAULT_LIMITS` 12/8/5, clamp ceilings 200; delete duplicate `compact_context` re-slice in `agentPack`.
- [ ] `src/code-analysis/coding-context.js`: `DEFAULT_TOP` 25; replace hardcoded `slice(0, 10)` coupling with `top`.
- [ ] Expose `--token-budget` on `memory-code` tool (currently CLI-only), default scaled to window.

### P4 — Lifecycle cadence
- [ ] `src/hooks-engine/passive-capture.js`: dream repeat cadence (`turn >= firstAt && (turn - firstAt) % every === 0`), reset latch per fire, config `dream.every_n_turns`, session-end fallback.
- [ ] Single shared config-driven checkpoint interval (default 25–50) + edit-count trigger; dedupe constants in `extensions/memory-layer/state.ts` and `src/claude-code/handlers/stop.js`.
- [ ] `src/verification/gate.js` + `render.js`: config-driven `max_listed` 25, `max_checks_shown` 10, `max_line` 400.
- [ ] Retention config block (larger defaults, small-window profile documented); soft-delete session summaries in `runCompactCheap` instead of hard DELETE.
- [ ] Judgment prompt filter only when candidate block exceeds budget, else default threshold 0.25.
- [ ] `src/hooks-engine/session-summary.js`: config-driven size; include saved memories' What/Why/Where.

### P3 — Index quality (requires reindex)
- [ ] `parse-code.js:1694`: `symbol_body_lines` config (default ~50 lines / 8 KB cap) for `body_preview`; document the reindex/migration step; keep a small-window profile value.
- [ ] Dupes fingerprint fuller body when available; label `detection_type`.
- [ ] `src/agent-intel/stale-flags.js`: read indexed `code_files.content` instead of `fs.readFileSync` per file.

### P5 — Docs/prompts/deprecations
- [ ] Align `prompts/memory-layer-protocols.md` with AGENTS.md (native Read/Grep freely; `memory-code` for structural questions); shrink `buildSourceLookupGuidance` to two lines.
- [ ] Stop emitting dead `available_commands` from `session-start`; mark tier deprecated in `docs/CONFIGURATION.md`; keep fail-closed parse.
- [ ] `src/mcp/translate-result.js`: drop pretty-print; keep an absolute cap with a pagination hint.
- [ ] Surface `_meta` freshness/confidence as one text line when stale or confidence < 0.6.
- [ ] Tool/param descriptions: defaults, units, when-to-use; derive mode list + help from one `MODE_META` map (include `proof-state`); add `default`s to MCP schema helpers.
- [ ] Delete or wire dead `consolidateDue`/`archiveCandidates` in `sessions.js`.
- [ ] `docs/CONFIGURATION.md`: document the new `config.context`, `output_compression.mode`, retention, dream cadence keys and the small-window profile.

## Verification (required before each phase commit)

```bash
cd /Users/genejrgulanes/Documents/GulanesKorp/LaPis
npm test                 # vitest — must be clean (baseline: 207 files, 2727 tests)
npx tsc --noEmit         # must be clean
npm run lint             # 0 errors (style warnings are pre-existing)
npx oxfmt --check        # formatting, if you touched TS files
```

Run the specific new tests first, then the full suite. Report pass/fail counts and any new warnings.

## Definition of done

- All phase checkboxes in the plan are implemented, each with a test.
- New/updated tests assert: spill round-trip, proof-state renders text, `contextLimit` changes rendered memory count, all touched transports read the same budget, formatter honors `top` and emits `(+N more)`, audit-diff count/skip fields, doc search returns snippets, dream repeats on a long session.
- `docs/CONFIGURATION.md` matches the shipped config schema.
- Final report: per-phase summary of files changed, tests added, commands run with output, and any deviation from the plan with its reason.
