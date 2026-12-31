# Configuration Guide

This guide covers configuration for the LaPis memory layer extension.

## Tree-sitter grammar ownership

LaPis uses two grammar ownership paths:

- **JavaScript, TypeScript, and SQL**: `scripts/fetch-grammars.sh` fetches the development grammar packages and builds/copies their WASM files.
- **HTML, Go, Python, Rust, and other bundled grammars**: the WASM artifacts are committed under `grammars/` and shipped in the package.

For development grammar refreshes, run `bash scripts/fetch-grammars.sh`.

## Setup

LaPis does not install npm dependencies during Pi startup or database access. Install dependencies explicitly when running from a local checkout:

```bash
npm install
```

If the local SQLite/libSQL dependency is missing, LaPis reports the missing dependency and the command to run instead of attempting a runtime install.

## Config File

LaPis reads optional JSONC configuration from:

```text
~/.pi/memory/config.jsonc
```

Supported settings include:

```jsonc
{
  "db_path": "~/.pi/memory/memory.db",
  "wal_autocheckpoint": 1000,
  "busy_timeout_ms": 30000,
  "busy_retry_max": 5,
  "ranking": {
    "fts_relevance": 0.4,
    "recency": 0.3,
    "trust": 0.15,
    "recall": 0.15
  },
  "dedup": {
    "warning_threshold": 0.6
  },
  "compact_every_n_sessions": 5,
  "context_limit": 5,
  "tier_config_path": "~/.pi/memory/tier.jsonc",
  "async_index_file_threshold": 500,
  "auto_index": {
    "enabled": true
  },
  "output_compression": {
    "enabled": true,
    "mode": "auto",             // "off" | "auto" | "aggressive"
    "min_chars": 2000,
    "min_savings_percent": 30
  },
  "context": {
    "max_injected_chars": 12000,
    "token_budget": 8000,
    "prompt_inject_limit": 5,
    "snippet_chars": 600,
    "preflight": { "code": 10, "memory": 5, "docs": 3 },
    "search_max_rows": 200,
    "brief": "off"              // "off" | "index" | "full"
  },
  "search": {
    "content_chars": 1200,
    "fts_terms": 8,
    "candidate_multiplier": 6,
    "body_match_lines": 50,
    "body_match_chars": 400,
    "body_scan_files": 300,
    "outline_files": 100
  },
  "dream": { "first_turn": 50, "every_n_turns": 50, "session_end_min_turns": 10 },
  "checkpoint": { "interval": 25, "edit_trigger": 5 },
  "retention": { "session_summaries": 10, "prompts": 50, "sessions": 25 },
  "symbol_body_lines": 50,
  "symbol_body_bytes": 8192
}
```

### Context budget (`context.*`)

One budget is read by every transport (Pi, Claude Code, Hermes, MCP, the memory
tools) through `getContextBudget()` in `src/hooks-engine/context-builder.js`.

| Key | Default (large window) | Small-window floor | Meaning |
| --- | --- | --- | --- |
| `context.max_injected_chars` | `12000` | `1800` | Ceiling on the auto-injected memory block. Over it, whole low-value sections are dropped first. Claude Code never gets more than 9,500, because the host hides longer text from the model. |
| `context.token_budget` | `8000` | `500` | Tokens the `context` command may spend. |
| `context.prompt_inject_limit` | `5` | `1` | Memories rendered per prompt (also the default `context` fetch limit). |
| `context.navigation_inject_limit` | `8` | `2` | Memories rendered for a "where is X" navigation prompt (the old 2-vs-1 ratio, scaled). |
| `context.snippet_chars` | `600` | `180` | Per-memory snippet length. `truncate_content_chars` derives from it (`snippet_chars / 2`, min 100). |
| `context.preflight.{code,memory,docs}` | `10 / 5 / 3` | `3 / 2 / 1` | Preflight limits. |
| `context.search_max_rows` | `200` | `50` | Candidate rows fetched per memory search. |
| `context.window` | `0` (unset) | — | The model's context window in tokens, for hosts that cannot report it (Claude Code, Hermes, MCP hooks). `0`/unset → flat defaults. `LAPIS_CONTEXT_WINDOW` overrides it; a host-reported window (Pi `ctx.model.contextWindow`, MCP `contextWindow`) wins over it. |

**Project brief (`context.brief`).** A one-time overview at the start of a
session, and again after compaction. Pi attaches it to the first prompt; Claude
Code gets it from `SessionStart`. It has its own token budget: 1.5% of the
model's window, up to the ceiling below, and 3,000 tokens when the window is
unknown. Windows under about 33k get no brief.

| Value | Content | Ceiling |
| --- | --- | --- |
| `off` (default) | No brief. A session starts with at most three memories. | — |
| `index` | The last session's summary, then one line per memory (type, title, id). The model opens what it needs with `memory-get`. | 5,000 tokens |
| `full` | The same, with decisions and architecture notes in full before the titles. | 15,000 tokens (reached at 1M; 3,000 at 200k) |

Memories are ranked by type, then those whose linked code changed go last, then
newest first. Session logs and unreviewed auto-captures are left out. In Claude
Code the whole block stays under 9,500 characters, so the brief is shorter there
and points to `memory-load-context`, which returns it without a topic.
`LAPIS_CONTEXT_BRIEF` overrides the setting.

It is off because its benefit is not proven: over 45 benchmark sessions the model
kept 65 of 78 earlier project decisions without a brief, 72 with `index` and 77
with `full`, and neither gap passed the rule fixed beforehand
([results](benchmarks/2026-12-31-session-brief.md)). Neither cost extra tokens.
The benchmark ran in Pi. To try a brief there on a 1M window, start with `full`;
smaller windows were not tested. In Claude Code leave it off, whatever the
model's window: of that project's 194 memories its character limit leaves room
for 41 with `full`, only 6 of them written out, or for 100 titles with `index`.
Ask for the overview when you need it instead, with `memory-load-context`.
Titles decide what the model opens: a title that states the decision ("a limit
above 500 is an error") helps more than one that names the topic ("limits").

**Scaling from the model window.** When a transport knows the model's context
window (Pi `ctx.model.contextWindow`, MCP `contextWindow`), the token budget is
`clamp(window / 20, floor, configured)` — about 5% of the window — and the other
fields scale with it, clamped to the floors above. A 200k or 1M model therefore
gets the flat defaults; an 8k model gets the small-window profile (exactly the
pre-modernization constants). An unknown window always uses the flat defaults.

**Hosts without a window API.** Claude Code, Hermes and the MCP hook processes
cannot read the model's window from their payload. Declare it once —

```jsonc
{ "context": { "window": 200000 } }
```

or `LAPIS_CONTEXT_WINDOW=200000` — and every one of them scales the same way as
Pi. With no window declared they use the flat defaults above.

**Small-window profile.** To pin the old 2k–8k behavior regardless of the host,
set the floors directly:

```jsonc
{
  "context": {
    "max_injected_chars": 1800,
    "token_budget": 2000,
    "prompt_inject_limit": 1,
    "navigation_inject_limit": 2,
    "snippet_chars": 180,
    "preflight": { "code": 3, "memory": 2, "docs": 1 },
    "search_max_rows": 50
  }
}
```

### Output compression (`output_compression.*`)

- `enabled` (default `true`) — master toggle.
- `mode` (default `auto`): `off` disables; `auto` skips compression when the host
  window is ≥200k tokens and the output is under 1% of it, in tokens (cheaper to
  keep the text verbatim: about 8,000 characters at 200k, 40,000 at 1M);
  `aggressive` always compresses.
- Raw output is **always** spilled to `~/.pi/memory/spill/<hash>.txt` before
  compression, and the prefix names the file and its line count. If the spill
  fails, the original output is kept untouched. Files not written again for 7 days
  are deleted when a Pi session starts.

### Lifecycle cadence (`dream.*`, `checkpoint.*`, `retention.*`)

- `dream.first_turn` (50) / `dream.every_n_turns` (50): the Dream Cycle runs at
  turn 50 and then every 50 turns of a long session; `dream.session_end_min_turns`
  (10) is the session-end fallback for a session that never dreamed.
- `checkpoint.interval` (25) / `checkpoint.edit_trigger` (5): one shared
  checkpoint cadence for Pi and Claude Code — every 25 turns or after 5 new
  edited files. The session summary does not wait for a checkpoint: it is also
  rewritten whenever the agent finishes its turn.
- `retention.session_summaries` (10) / `retention.prompts` (50) /
  `retention.sessions` (25): history kept per project. Old session summaries are
  soft-deleted (recoverable) and purged 30 days later, never hard-deleted.

### Index quality (`symbol_body_lines`, `search.*`)

- `symbol_body_lines` (50) and `symbol_body_bytes` (8192) size each symbol's
  `body_preview`; the pre-P3 value was 5 lines (`{"symbol_body_lines": 5}` is the
  small-window profile). **Reindex to apply**:
  `memory-code reindex-repo --repo <name> --mode full`. Existing indexes keep
  their old previews (and old duplicate fingerprints) until then.
- `search.content_chars` (1200): content returned with each memory-search hit, and with doc-search hits when `content` is on. `memory-doc section` returns the whole section.
- `search.fts_terms` (8): FTS terms kept from a query, for memory and doc search. All terms first; memories or sections with more than half of them fill up the rest.
- `search.candidate_multiplier` (6), `body_match_lines` (50), `body_match_chars`
  (400), `body_scan_files` (300), `outline_files` (100): code-search sizing.

### Setting reference

| Key                         | Default                              | Purpose                                                                 |
| --------------------------- | ------------------------------------ | ----------------------------------------------------------------------- |
| `db_path`                   | `~/.pi/memory/memory.db`             | SQLite database path. `~` is expanded.                                  |
| `wal_autocheckpoint`        | `1000`                               | Pages between WAL checkpoints.                                          |
| `busy_timeout_ms`           | `30000`                              | SQLite busy timeout in milliseconds.                                    |
| `busy_retry_max`            | `5`                                  | Maximum retries when the database reports `SQLITE_BUSY`.                |
| `ranking.*`                 | see above                            | Hybrid search weights (must sum to 1.0).                                |
| `dedup.*`                   | see above                            | Duplicate-warning threshold.                                            |
| `compact_every_n_sessions`  | `5`                                  | Sessions between compaction passes.                                     |
| `context_limit`             | `5`                                  | Default context-packet size for the `context` command.                  |
| `tier_config_path`          | `~/.pi/memory/tier.jsonc`            | Path to the tool tier configuration file.                               |
| `async_index_file_threshold` | `500`                                | File count at which `index-repo` auto-switches to async.                |
| `auto_index.enabled`        | `true`                               | Claude Code bridge: start a detached background `index-repo` when a hook sees an unindexed git repo, and refresh the repo's code and doc index at each session start. Override with `LAPIS_AUTO_INDEX=0\|1` (env wins). See [Auto-indexing](CLAUDE_CODE.md#auto-indexing). |
| `output_compression.*`      | `{ enabled: true, mode: "auto", min_chars: 2000, min_savings_percent: 30 }` | Output compression defaults for the `run` subcommand and extension tool guardrails. Raw output is spilled to `~/.pi/memory/spill/<hash>.txt` first. |
| `context.*`                 | see [Context budget](#context-budget-context) | The single model-aware budget every transport reads. |
| `search.*`                  | see [Index quality](#index-quality-symbol_body_lines-search) | One-shot retrieval sizing (content chars, FTS terms, code-search caps). |
| `dream.*`, `checkpoint.*`   | `{ first_turn: 50, every_n_turns: 50 }`, `{ interval: 25, edit_trigger: 5 }` | Long-session cadence for the Dream Cycle and progress checkpoints. |
| `retention.*`               | `{ session_summaries: 10, prompts: 50, sessions: 25 }` | History kept per project (summaries are soft-deleted, purged after 30 days). |
| `symbol_body_lines`         | `50`                                 | `body_preview` lines per symbol (was 5). Needs a reindex to apply. |
| `symbol_body_bytes`         | `8192`                               | Hard cap on a `body_preview`'s size. |
| `tool_guardrails.enabled`   | `false`                              | Opt-in read/search guardrails (raw `grep`/`find` redirect, unread-file read block). Set `true` to enable. Override with `LAPIS_GUARDRAILS=0\|1`. The guardrails (Pi, Claude Code, Hermes) also stand down for an index with zero parsed files (unsupported language). |
| `verification.enabled`      | `true`                               | Record tsc/ESLint/Vitest/Jest/pytest results when the agent runs them, and show the latest results in injected context (before memories). Override with `LAPIS_VERIFICATION=0\|1`. See [Check results](COMMANDS.md#check-results-everyday-projects). |
| `verification.gate`         | `true`                               | Stop gate (Claude Code, Pi): refuse "done" while the session left new failing checks or edited files that weren't re-checked. Off when `verification.enabled` is off. Override with `LAPIS_VERIFY_GATE=0\|1`. |
| `verification.gate_max_blocks` | `3`                               | Most gate blocks per session; after that the agent may finish (it is told the last reminder is the last). |
| `verification.gate_max_listed` | `25`                              | Files/failures listed in the gate message (was 5); the rest print `… and N more`. |
| `verification.gate_max_checks_shown` | `10`                        | Failing checks shown per run in injected check state (was 3). |
| `verification.gate_max_line` | `400`                                | Max characters per rendered check line (was 220). |
| `verification.max_output_chars` | `4194304`                         | Input cap for check-output parsing (4 MB); only output beyond it is tail-sliced. Override with `LAPIS_VERIFY_MAX_OUTPUT_CHARS`. |

## Tool Tier Configuration (deprecated)

> **Deprecated.** The tier concept is retired: `session-start` no longer emits an
> `available_commands` list (nothing read it) and no consumer filters commands by
> tier. The fail-closed `readTierConfig` parse is kept so an existing
> `tier.jsonc` cannot silently fail open (#302); `tool_tier` is still reported for
> logging. New integrations should not depend on either.

The tier is configured in the file specified by `tier_config_path` (defaults to `~/.pi/memory/tier.jsonc`):

```jsonc
{
  "tier": "full"  // "core", "standard", or "full"
}
```

### Tier Definitions

| Tier      | Commands included                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `core`    | `search`, `save`, `context`, `search-code`, `get-code-source`, `preflight`, `agent-pack`, `importance`, `outline`, `winnow`, `dream` |
| `standard`| All core commands + `complexity`, `dead-code`, `hotspots`, `blast-radius`, `call-hierarchy`, `cycles`, `coupling` |
| `full`    | All commands unrestricted                                                                               |

## Semantic Judgments (optional)

Provider-agnostic semantic judgments (search rerank, dedupe, trust-sync, the `lapis run` classifier, Pi auto-save, Dream Cycle and context surfaces) are **off by default** — every call site keeps its heuristic fallback. The `judgment` config block:

```jsonc
{
  "judgment": {
    "provider": "heuristic",   // "heuristic" | "decision" | "off"
    "timeout_ms": 5000,
    "max_retries": 2,
    "local_only": false,       // kill switch: force the heuristic path everywhere
    "confident_threshold": 0.6,
    "breaker_threshold": 3,    // consecutive failures before the circuit breaker opens
    "breaker_cooldown_ms": 60000,
    "disables": {},            // per-surface opt-outs, e.g. { "dream": true }
    "prompt_filter_threshold": 0.25, // Claude Code prompt context: keep a candidate at p >= this
    "prompt_filter_only_over_budget": true, // only ask the judge when the candidate block exceeds the context budget
    "prompt_filter_timeout_ms": 2000, // cap on that one request (no retries); fail open
    "surface_timeout_ms": 2000       // cap on each request of the other surfaces (no retries); fail open
  }
}
```

Opting in to the remote provider requires `LAPIS_JUDGE_PROVIDER=decision` and a machine-scoped `LIQUID_API_KEY`. Full env-var and surface reference: [`JUDGMENT.md`](JUDGMENT.md).

## Environment Variables

Environment overrides use precedence: env var > `config.jsonc` value > built-in default.

| Variable | Default | Purpose |
| --- | --- | --- |
| `LAPIS_HOME` | `HOME` / `USERPROFILE` / `os.homedir()` | Base directory for the `.pi/memory` config and data path (`$LAPIS_HOME/.pi/memory/`). |
| `LAPIS_ASYNC_INDEX_THRESHOLD` | (config default `500`) | Positive integer overriding `async_index_file_threshold`. |
| `LAPIS_INDEX_ALLOW_NON_GIT` | (unset) | Set to `1` to let `index-repo` / `reindex-repo` index a directory without a `.git` entry. Home directories, standard user content dirs, and the filesystem root are always refused. |
| `LAPIS_JUDGE_PROVIDER`, `LAPIS_JUDGE_TIMEOUT_MS`, `LAPIS_JUDGE_SURFACE_TIMEOUT_MS`, `LAPIS_JUDGE_LOCAL_ONLY`, `LAPIS_JUDGE_DISABLE_<SURFACE>`, `LAPIS_JUDGE_LOG` | (unset) | Environment overrides for the `judgment` config block. See [`JUDGMENT.md`](JUDGMENT.md). |
| `LAPIS_LAYAMCP_URL`, `LAPIS_LAYAMCP_ENABLED`, `LAPIS_LAYAMCP_TIMEOUT_MS` | `http://127.0.0.1:8765`, `true`, `5000` | LayaMCP classification sidecar used by the classified save path. |
| `LAPIS_CONTEXT_MAX_INJECTED_CHARS`, `LAPIS_CONTEXT_TOKEN_BUDGET`, `LAPIS_CONTEXT_PROMPT_INJECT_LIMIT`, `LAPIS_CONTEXT_NAVIGATION_INJECT_LIMIT`, `LAPIS_CONTEXT_SNIPPET_CHARS`, `LAPIS_CONTEXT_SEARCH_MAX_ROWS`, `LAPIS_CONTEXT_PREFLIGHT_CODE`, `LAPIS_CONTEXT_PREFLIGHT_MEMORY`, `LAPIS_CONTEXT_PREFLIGHT_DOCS` | (config `context.*`) | Per-field overrides of the `context` budget (positive integers; invalid values ignored). |
| `LAPIS_CONTEXT_BRIEF` | `off` (config `context.brief`) | Session-start project brief: `off`, `index` or `full`. |
| `LAPIS_CONTEXT_WINDOW` | (config `context.window`, unset) | Declares the model's context window (tokens) for hosts that cannot report one; enables the same budget scaling as Pi. |
| `LAPIS_SEARCH_CONTENT_CHARS`, `LAPIS_SEARCH_FTS_TERMS`, `LAPIS_SEARCH_CANDIDATE_MULTIPLIER`, `LAPIS_SEARCH_BODY_MATCH_LINES`, `LAPIS_SEARCH_BODY_MATCH_CHARS`, `LAPIS_SEARCH_OUTLINE_FILES` | (config `search.*`) | Overrides of the one-shot retrieval sizing. |
| `LAPIS_DREAM_FIRST_TURN`, `LAPIS_DREAM_EVERY_N_TURNS`, `LAPIS_DREAM_SESSION_END_MIN_TURNS`, `LAPIS_CHECKPOINT_INTERVAL`, `LAPIS_CHECKPOINT_EDIT_TRIGGER` | (config `dream.*` / `checkpoint.*`) | Overrides of the long-session cadence. |
| `LAPIS_RETENTION_SESSION_SUMMARIES`, `LAPIS_RETENTION_PROMPTS`, `LAPIS_RETENTION_SESSIONS` | (config `retention.*`) | Overrides of the per-project history retention. |
| `LAPIS_SYMBOL_BODY_LINES`, `LAPIS_SYMBOL_BODY_BYTES` | (config `symbol_body_*`) | Overrides of the `body_preview` budget (needs a reindex). |
| `LAPIS_OUTPUT_COMPRESSION_MODE` | (config `output_compression.mode`, `auto`) | `off` \| `auto` \| `aggressive`. |
| `LAPIS_VERIFY_MAX_OUTPUT_CHARS` | (config `verification.max_output_chars`, 4 MB) | Check-output input cap for the parsers. |

Claude Code bridge and HTTP server variables are covered in their sections below.

## HTTP Server Configuration

The optional HTTP server can be started via the `serve` command:

```bash
node memory-store.js serve [--host HOST] [--port PORT] [--api-key KEY]
```

| Option      | Default     | Description                                                                 |
| ----------- | ----------- | --------------------------------------------------------------------------- |
| `--host`    | `127.0.0.1` | Bind address. Use `0.0.0.0` or `::` to expose on the network.               |
| `--port`    | `9100`      | Port number.                                                                |
| `--api-key` | (unset)     | Require `x-api-key` or `Authorization: Bearer` on all routes except `/health`. |

### HTTP authentication

When an API key is configured, every route except `GET /health` requires one of:

- Header: `x-api-key: <your-key>`
- Header: `Authorization: Bearer <your-key>`

Configure the key via (first match wins):

1. CLI flag: `--api-key`
2. Environment variable: `LAPIS_HTTP_API_KEY`
3. Config file: `http_api_key` in `~/.pi/memory/config.jsonc`

**Security defaults:**

- `127.0.0.1` without a key remains open to local processes (intentional for single-user dev).
- Binding to `0.0.0.0` or `::` **without** an API key is refused at startup.
- When exposed on the network, always set an API key or place the server behind a reverse proxy with auth.

Binding to an unrestricted address exposes memory APIs on your network. Use only on trusted networks or behind a proxy.

## Claude Code bridge configuration

These environment variables tune the Claude Code hooks bridge. They are optional; defaults work for most installs.

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLAUDE_PROJECT_DIR` | (unset) | When set by Claude Code, overrides hook payload `cwd` for repo matching and context injection. Also honored by the MCP server. |
| `LAPIS_SESSION_TTL_HOURS` | `24` | Age threshold for automatic stale-session sweep on `SessionStart` and manual `lapis claude-code gc`. |
| `LAPIS_DAEMON_URL` | (derived from lockfile) | Force hook handlers to POST dispatch to this URL (e.g. `http://127.0.0.1:9100`). |
| `LAPIS_DAEMON_LOCKFILE` | `~/.pi/memory/claude-daemon.json` | Override daemon lockfile path. |

### Per-session hook state (Claude Code only)

Claude Code spawns a fresh process per hook event. LaPis persists session-scoped fields separately from the main database:

```text
~/.pi/memory/claude-sessions/<claude_session_id>.json
```

Fields include `sessionId`, `turnCount`, `editedFiles`, `exploredFiles`, `memoriesSavedThisSession`, `pendingRecallFeedback`, and related counters. The main SQLite database (`db_path`) stores observations, indexes, and trust data shared across Pi, MCP, and Claude Code.

Sweep stale files manually:

```bash
lapis claude-code gc [--max-age-hours N]
```

See [`CLAUDE_CODE.md`](CLAUDE_CODE.md) for install, hook mapping, and troubleshooting.

## What Gets Stored

LaPis stores data locally in the configured SQLite database. It can store:

- Explicit memories saved through `memory-save` or the `save` CLI command.
- Session lifecycle records, recall metadata, and context ranking signals.
- One summary per session: the first prompt and the last reply (up to 1,800 characters each), the first sentence of later prompts, paths of changed files, and memories saved.
- Edited-file checkpoints containing file paths and brief progress metadata.
- Auto-detected assistant decisions, bugfix notes, discoveries, and constraints inferred from assistant messages.
- Indexed code/documentation metadata for repositories explicitly indexed with `memory-code` and `memory-doc`.
- Code index diagnostics, including parse errors, zero-symbol files, freshness, and index health signals.
- Symbol links and trust scores used to reduce confidence when linked code changes.
- Aurex domain data: missions, milestones, working units, handoffs, contracts, verdicts, broadcasts, findings, sessions, costs, checkpoints, and settings (when using the HTTP server).

## Dream Cycle

The Dream Cycle is configured through the session cadence settings above and runs memory-quality cleanup after session end. See [`DREAM_CYCLE.md`](DREAM_CYCLE.md) for the cleanup policy and stale-memory criteria.

## Glossary

- **Agent** — An autonomous process that can store and retrieve memories.
- **Context Window** — The limited amount of information an AI can process at once.
- **Dream Cycle** — Periodic cleanup that removes stale, superseded, or low-value memories.

## See Also

See [SKILL.md](SKILL.md) for the main skill documentation.
