# LaPis Large-Context Modernization Plan

**Date:** 2026-12-29
**Status:** Draft for approval
**Goal:** Remove the small-context (2k–8k token) assumptions baked into LaPis and let 200k–1M+ models do less round-tripping for more trustworthy context.

## Where we are

A full read-only review (5 parallel reviewers, ~9k lines of surface code) found:

- **Nothing in the codebase reads the model's context window.** Zero hits for `contextWindow` / `maxTokens` outside tests. Every budget is a hard-coded constant.
- **`constants.js` `CONTEXT` block is 8k-era:** `MAX_INJECTED_CONTEXT_CHARS: 1800`, `TOKEN_BUDGET_DEFAULT: 2000`, `PROMPT_INJECT_LIMIT: 1`, `PROMPT_MEMORY_SNIPPET_LENGTH: 180`, `TRUNCATE_CONTENT_CHARS: 100`, `PREFLIGHT_CODE/MEMORY/DOC_LIMIT: 3/2/1`. Auto-injected memory is ~450 tokens (≈0.2% of a 200k window).
- **Deliberate round trips everywhere:** search returns titles/snippets and forces `memory-get`; doc search drops section content entirely; `memory-code search` defaults to 5 results; `"search again with top: N"` hints cannot be satisfied because the renderer slices to 10.
- **Silent data loss (the worst offenders):**
  - Pi `tool_result` hook **destroys** raw bash output when it compresses (≥2000 chars, ≥30% savings), no spill, no way back.
  - `lapis run git diff` erases every +/- line (no `LOSSY_TYPES` guard on the CLI path).
  - `memory-code proof-state` has no formatter → falls into `JSON.stringify(...).slice(0, 2000)` → invalid JSON.
  - `audit-diff` audits only the first 50 files but reports all as checked; a session that edits >20 files skips the audit entirely.
  - `runCompactCheap` hard-DELETEs every session summary but the newest.
- **Two shipped prompts disagree** on whether to use native Read/Grep (AGENTS.md says freely; `prompts/memory-layer-protocols.md` says avoid).
- **Tier machinery (`core/standard/full`) is vestigial** — `available_commands` is computed from a half-loaded router and read by nothing.
- **Health:** `npm test` clean (207 files / 2727 tests), `tsc --noEmit` clean, oxlint 0 errors / 2787 style warnings. Nothing blocks the work.

## Design principles

1. **Config-first, model-aware.** One `config.context` block; defaults are a sane large-context profile, and where a host can supply `contextWindow` (Pi `tool_result` ctx, MCP clientInfo) scale from it. Never hard-fail when the window is unknown.
2. **Never destroy — spill or mark.** Compression/spill preserves recoverability; truncation always carries a `… (+N more)` counter or `truncated: true`; no mid-token JSON cuts.
3. **Safety caps stay; their size changes.** `capInjectedContext`, buffer caps, worker pools, WAL/VACUUM gates, timeout races, and `gate_max_blocks: 3` are correctness, not context policy. Don't touch them.
4. **Smallest complete change per phase.** Each phase is shippable and testable on its own.

## Non-goals

- No rewrite of the storage schema (one additive column + reindex is the max).
- No new dependency, no cloud/LLM requirement (judgment stays default-off, zero-key identity preserved).
- No removal of native-tool guardrails' opt-in mechanics (default stays off).
- No splitting `memory-code` / `memory-doc` into one tool per mode.

---

## Phase 0 — Stop losing data (highest value, no behavior debate)

| Change | Files |
|---|---|
| Spill raw bash output to `~/.pi/memory/spill/<hash>.txt` when compressing; prefix with path + line count. Add `output_compression.mode: off\|auto\|aggressive`. | `extensions/memory-layer/hooks/output-compression.ts`, `config.js` |
| Share `LOSSY_TYPES` with the CLI path so `lapis run git diff` / `rg` stop erasing payloads. | `src/token-saver/{index,compress-output}.js`, `src/token-saver/rules/git-diff.js` |
| Add `case 'proof-state'` to `formatCodeResult`; remove the `JSON.stringify(...).slice(0, 2000)` fallback (or emit a clearly marked summary). | `src/platform/protocol/llm-format.ts` |
| `audit-diff`: report `files_checked = min(len, cap)`, add `files_skipped`; never skip audit at >20 edited files — batch up to `MAX_FILES`. | `src/agent-intel/audit-diff.js`, `extensions/…/passive-capture.ts`, `src/claude-code/handlers/stop.js` |
| Parse whole check output instead of last 256 KB tail (so the verification baseline diff is correct). | `src/verification/capture.js` |
| Claude Code `audit-diff` repo resolution (use `findRepoForAnyFile` like the Pi hook). | `src/claude-code/handlers/stop.js` |
| Truncate docstring to `MAX_INTENT_LENGTH` instead of discarding it; clamp `memory-search` `limit` against NaN. | `src/agent-intel/symbol-enrichment.js`, `src/memory-domain/search.js` |

**Acceptance:** new tests for spill round-trip, proof-state render, audit-diff counts, capture baseline; existing suite green.

## Phase 1 — One model-aware budget layer

New `config.context` block (env-overridable like `LAPIS_GUARDRAILS`):

```jsonc
context: {
  max_injected_chars: 12000,   // was 1800
  token_budget: 8000,          // was 2000
  prompt_inject_limit: 5,      // was 1 (nav 2)
  snippet_chars: 600,          // was 180
  preflight: { code: 10, memory: 5, docs: 3 }, // was 3/2/1
  search_max_rows: 200,        // was 50
}
```

- Single helper (`getContextBudget()` from `src/hooks-engine/context-builder.js`) consumed by Pi extension, Claude Code bridge, Hermes hook, MCP `tools.js`, `memory-tools.ts`. Remove duplicate `|| literal` fallbacks (they already drifted: 180 vs 280).
- Derive `TRUNCATE_CONTENT_CHARS` from the budget; keep `NEVER_TRUNCATE_TYPES`.
- If host passes a context window, scale (`clamp(window/20, min, max)`); otherwise defaults above.
- Fix the Claude Code bridge injecting **zero memories** at session start / post-compact (`context-inject.js:98-102` — fill `effectiveObservations` when `query` is null).
- Compaction planner threshold: derive from model window (fallback 100k) instead of fixed 100k; stop `slice(-20)` file ledger caps.

**Acceptance:** test that `contextLimit` actually changes rendered memory count; test all three transports read the same budget; preflight block survives `capInjectedContext`.

## Phase 2 — Make retrieval one-shot instead of N round trips

- `memory-search`: return `content` (truncated to configurable `search.content_chars`, default 1200) alongside `snippet`; keep `snippet` for highlighting.
- `memory-doc`: keep a section `snippet` (fixes always-empty `preflight.relevant_docs[].snippet`), accept `top`/limit, add a section-content read path.
- Code search: default `top` 5→20, candidate pool 4×→6×, return all body matches up to a cap, raise per-symbol line/char caps, honor `top` through the formatter and print `… (+N more)`.
- Remove transport-side `compactOutlinePayload` duplicate caps (keep `truncated` flag).
- Preflight `DEFAULT_LIMITS` 8/5/5 → 12/8/5 and clamp ceilings 25/15/15 → 200; delete duplicate `compact_context` re-slice in `agentPack`.
- `coding-context`: `DEFAULT_TOP` 10→25; hardcoded `slice(0, 10)` coupling → `top`.
- Doc `answerability`: drop the >3000-char length penalty; examples limit configurable; outline directory listing configurable (default 100).
- `memory-code search` / `ranked-context`: expose `--token-budget` on the tool, default larger for large windows.

**Acceptance:** a single `memory-code search` returns enough to act on without a follow-up `read`/`top:` call; formatter never silently drops below requested `top`.

## Phase 3 — Index quality (requires reindex)

- `symbol_body_lines` config (default ~50 lines / 8 KB) for `body_preview` in `parse-code.js`; unlocks correct search snippets, duplicate fingerprints, and symbol constraints. Keep old value as a documented small-window profile; add a reindex/migration note.
- Duplicate detection fingerprints the fuller body when available (label `detection_type`).
- Search query: FTS term cap 5→8–10 (config), keep the AND→OR→LIKE degradation.
- `stale-flags`: read indexed `code_files.content` instead of `fs.readFileSync` per file; lower priority.

**Acceptance:** reindex one real repo; dupes and search snippets improve; no schema-breaking change.

## Phase 4 — Lifecycle cadence for long sessions

- Dream: `turn === 50` → repeat cadence (`turn >= firstAt && (turn - firstAt) % every === 0`), reset latch per fire, config `dream.every_n_turns`, session-end fallback if never dreamed.
- Checkpoint: single shared config-driven interval (default 25–50) + edit-count trigger; stop writing 40 never-recalled `progress` rows per long session.
- Verification gate message: config-driven `max_listed` (5→25), `max_checks_shown` (3→10), `max_line` (220→400).
- Retention config (`retention.{session_summaries, prompts, sessions, recent_sessions}`) with larger defaults; soft-delete session summaries instead of hard DELETE in `runCompactCheap`.
- Judgment prompt-filter: only run when the candidate block exceeds the budget, or lower default threshold to ~0.25.
- Session-summary handoff: config-driven size; include saved memories' What/Why/Where.

**Acceptance:** 400-turn simulated session dreams more than once, writes fewer `progress` rows, keeps >1 session summary.

## Phase 5 — Docs, prompts, deprecations

- Align `prompts/memory-layer-protocols.md` with AGENTS.md (native Read/Grep freely; structural questions → `memory-code`). Shrink per-turn `buildSourceLookupGuidance` to two lines.
- Tier machinery: either wire to MCP `ListTools` or stop emitting dead `available_commands` and mark `tier` deprecated (keep fail-closed parse).
- Keep MUNCH/compact wire format opt-in; drop pretty-print `JSON.stringify(..., null, 2)` in MCP `translate-result.js`; keep an absolute backstop with a pagination hint.
- Surface `_meta` freshness/confidence as one text line when stale/low-confidence.
- Tool descriptions: defaults, units, when-to-use; derive mode list + help from one `MODE_META` map (fixes missing `proof-state` help); add `default`s to MCP schema.
- Delete dead `consolidateDue`/`archiveCandidates` outputs or wire them.

**Acceptance:** no contradictory agent guidance in shipped prompts; MCP/Pi schema parity tests green.

---

## Risk register

| Risk | Mitigation |
|---|---|
| Bigger injects cost money/cache churn on small-window users | Defaults config-driven; scale from `contextWindow` when available; document small-window profile in `CONFIGURATION.md`. |
| Phase 3 changes make old indexes inconsistent | Additive column; `truncated`/warning until reindex; reindex command documented. |
| Raising caps inflates runaway payloads | Keep absolute backstops (token budget ceiling, `capInjectedContext`, MCP char cap) + truncation markers. |
| Hook latency regresses | Do not raise hook timeouts (`prompt_filter_timeout_ms`, `BUDGET_MS`); size payloads not waits. |
| Retention change is destructive | Soft-delete only; keep old values available as a config profile. |

## Suggested order

P0 → P1 → P2 → P4 → P3 → P5. P0 ships alone. P1+P2 are the actual "large-context" unlock. P3 needs a reindex window. P4 and P5 are independent.

## Open questions for the owner

1. Should default budgets scale from the host's `contextWindow`, or stay a flat larger default (e.g. 12k chars / 8k tokens) until a model-window API is stable across all transports?
2. Is MUNCH/compact wire format still wanted at all, or purely opt-in legacy?
3. Keep or delete the `core/standard/full` tier concept?
4. Should the Pi `tool_result` compression default flip to off for windows ≥200k, or stay on but spill?
