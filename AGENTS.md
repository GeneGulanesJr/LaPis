# Protocols

## 1. Code & Doc Retrieval — memory-code / memory-doc

LaPis is the canonical Pi memory stack. Its code/doc indexes answer structural questions that plain search cannot:

- **Code** → `memory-code` tool
  - Modes: search, ranked-context, source, callers, callees, blast-radius, dead-code, complexity, deps, outline, churn, hotspots, cycles, importance, coupling, extractable, hierarchy, signal-chains, layer-violations, coding-context, preflight, agent-pack, health, dupes, audit-diff, enrich-symbols, index-repo, reindex-repo
- **Docs** → `memory-doc` tool
  - Modes: search, section, outline, backlinks, broken-links, glossary, tutorial-path, code-examples, orphans, coverage, stale-pages, duplicates, index-docs, reindex-docs

If a repo isn't indexed yet, the tool will tell you exactly how to index it.

**When to reach for which tool:**

- Use native read / grep / find freely — they are the default for reading and exact-name searches.
- Reach for `memory-code` when it answers what grep cannot: `callers`, `callees`, `blast-radius`, `deps`, `cycles`, `hotspots`, or a semantic `search` ("how does context injection work"). Use `memory-doc` the same way for docs.
- Include `--repo` with `memory-code`/`memory-doc` when known.
- Optional enforcement: `tool_guardrails.enabled: true` (or `LAPIS_GUARDRAILS=1`) blocks whole-file reads of indexed code and broad grep/find scans. Off by default.

## 2. Persistent Memory — Automatic

Memory is handled automatically by the `memory-layer` extension. It:

- **Injects context** at session start (decisions, preferences, recent memories)
- **Re-injects context after compaction** — with the session's own handoff: goal, latest work, changed files
- **Auto-detects decisions** — pattern-matches assistant messages for decisions, bugfixes, discoveries, and auto-saves them
- **Periodic progress checkpoints** — every `checkpoint.interval` turns (default 25) or `checkpoint.edit_trigger` edited files (default 5), saves an auto-checkpoint with the files edited last
- **Git-triggered trust sync** — after git pull/checkout/merge/rebase, auto-syncs code trust scores
- **Keeps one summary per session** up to date while the session runs: goal, latest prompts and last reply, files changed (also by scripts, from git), memories saved. A killed session leaves its last one
- **Auto-recovers** incomplete sessions
- **Detects stale indexes** and warns when code indexes are out of date
- **Auto-dreams on a cadence** — runs the Dream Cycle at turn `dream.first_turn` (default 50), then every `dream.every_n_turns` (default 50), to clean stale memories (not just old). Targets superseded, zero-recall auto-saved, stale corrections, and replaced configs. Age alone is NOT a signal.

### When to use the tools

- **`memory-save`** — Decisions, bugfixes, architecture constraints, patterns, discoveries. It checks for duplicates itself.
- **`memory-update`** — Correct or refine an existing memory in-place by ID. Use instead of saving a correction entry, and only when the user says the memory is wrong or the code shows it no longer holds.
- **Saved decisions stand** until the user changes them. Being asked about a decision, or its age, does not make it stale: follow it and cite it. If the code now contradicts it, say so and ask before going against it.
- **`memory-delete`** — Remove stale, incorrect, or duplicate memories by ID (soft-delete, recoverable).
- **`memory-search`** — Before making decisions, to avoid repeating past mistakes or re-deciding settled questions.
- **`memory-get`** — To read the full content of a memory, or of several at once with `ids`.
- **`memory-related`** — To find all memories linked to the same code symbol.
- **`memory-load-context`** — Deep-dive into everything memory knows about a specific topic. Without a topic: the project brief (last session, decisions, an index of every memory).
- **`memory-sync-code-trust`** — After git pulls / branch switches, to sync trust scores with changed symbols. Compares stored HEAD vs current HEAD automatically using the built-in code index.

### Content format

Use **What/Why/Where/Learned** in the content field:

```
**What**: …
**Why**: …
**Where**: …
**Learned**: …
```

### No manual protocol needed

The extension handles session start, context loading, and session shutdown automatically. No bash calls to memory-store.js needed during sessions.

Full feature docs: `~/.pi/agent/skills/memory-layer/SKILL.md`

## 3. Important: Two Different "Cache" Systems

Pi's footer shows `cache` usage — but this is **NOT** the persistent memory layer. There are two separate systems:

### API Prompt Cache (what the footer shows)

- Controlled by: `PI_CACHE_RETENTION` environment variable
- Purpose: LLM provider's own token reuse to **save cost**
- Scope: **Per-session, time-limited** (Anthropic: 5min default / 1h with `long`; OpenAI: in-memory / 24h with `long`)
- The `cache` number in the footer = tokens served from this short-lived cache
- This is purely an API-level optimization you generally don't need to think about

### Memory Layer (persistent across all sessions)

- Stored in: `~/.pi/memory/memory.db` (SQLite)
- Purpose: **Permanent knowledge** — stores decisions, code index, docs across all your projects forever
- Scope: **All sessions, all time** (only cleaned by Dream Cycle if stale/superseded)
- Accessed via: the `memory-search` tool, auto-saved decisions, symbol links
- **This is the "real" cache** — your persistent assistant memory

**Why the confusion?** The `PI_CACHE_RETENTION` name suggests it controls Pi's memory retention, but it only controls the LLM API's prompt cache (a cost-saving feature). The memory layer has no retention setting — it's permanent by design.

> **Bottom line:** The `cache` stat in the footer is transient API optimization. The memory layer (`memory-*` tools) is your permanent knowledge base that grows across sessions.

## 4. Claude Code CLI — Same rules, different transport

When working in [Claude Code](https://code.claude.com/docs/en/overview) with LaPis installed (`lapis claude-code install`), the same retrieval and memory protocols apply. Tools arrive as `mcp__lapis__*` (or `mcp__<custom-name>__*` if renamed at install):

- **Code** → `mcp__lapis__memory-code` (same modes as Pi's `memory-code`)
- **Docs** → `mcp__lapis__memory-doc`
- **Memory** → `mcp__lapis__memory-save`, `memory-search`, `memory-get`, etc.

The optional guardrails (off by default, `LAPIS_GUARDRAILS=1`) run via Claude Code `PreToolUse` hooks (not MCP): whole-file `Read` blocks, `Grep`/`Glob` search redirects, and secondary `Bash` search detection.

In an **unindexed git repo** the hooks don't skip silently: `SessionStart` / `PreToolUse` start a detached background `index-repo` and tell the agent (on by default; opt out with `auto_index.enabled: false` or `LAPIS_AUTO_INDEX=0`). Each session start also refreshes the repo's code and doc index in the background. See [Auto-indexing](docs/CLAUDE_CODE.md#auto-indexing).

Claude Code spawns a **fresh process per hook**, so session state (`turnCount`, `editedFiles`, recall feedback) lives on disk at `~/.pi/memory/claude-sessions/`, not in-process. The SQLite database at `~/.pi/memory/memory.db` is **shared** with Pi — same memories and indexes.

Full setup: [`docs/CLAUDE_CODE.md`](docs/CLAUDE_CODE.md). Verify with `lapis claude-code doctor`.
