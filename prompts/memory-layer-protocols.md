---
description: How to use LaPis - memory, code and doc tools
---

# Protocols

## 1. Code & Doc Retrieval — memory-code / memory-doc

LaPis' indexes answer structural questions that plain search cannot:

- **Code** → `memory-code`
  - Modes: search, ranked-context, source, callers, callees, blast-radius, dead-code, complexity, deps, outline, churn, hotspots, cycles, importance, coupling, extractable, hierarchy, signal-chains, layer-violations, coding-context, preflight, agent-pack, health, index-repo, reindex-repo, dupes, audit-diff, enrich-symbols, proof-state
- **Docs** → `memory-doc`
  - Modes: search, section, outline, backlinks, broken-links, glossary, tutorial-path, code-examples, orphans, coverage, stale-pages, duplicates, index-docs, reindex-docs

**When to reach for which tool:**

- Use native read / grep / find freely: they are the default for reading and exact-name searches.
- Reach for `memory-code` when it answers what grep cannot: `callers`, `callees`, `blast-radius`, `deps`, `cycles`, `hotspots`, or a `search` by words from names, comments and code (it knows no synonyms: try other words before you decide that something doesn't exist). `source` returns several symbols in one call (`a,b,c`). `proof-state` shows the latest check results.
- Use `memory-doc` the same way: `search` takes a plain question and returns snippets, `section` returns one whole section.
- Pass `repo` when you know it. A repo without an index needs `index-repo` (code) or `index-docs` (docs) first.
- Guardrails are off unless the user sets `tool_guardrails.enabled: true` or `LAPIS_GUARDRAILS=1`. They block whole-file reads of indexed code and broad grep/find scans.

## 2. Persistent Memory — Automatic

LaPis does this by itself, so don't do it by hand:

- **Adds context to prompts**: matching memories, the titles of the three newest personal ones, the latest check results and, for many coding tasks, existing code that fits (`memory-code` mode `preflight` gives it on demand). After compaction also the session's own handoff: goal, latest work, changed files.
- **Saves hints** from replies that sound like a decision, bug fix or discovery. They expire after 7 days and are never injected: save what should last with `memory-save`.
- **Keeps one summary per session** up to date, and saves a progress checkpoint every `checkpoint.interval` turns (25) or `checkpoint.edit_trigger` newly edited files (5).
- **Updates trust scores** after git pull, checkout, merge or rebase in your shell tool.
- **Cleans up (Dream Cycle)** at turn `dream.first_turn` (50), then every `dream.every_n_turns` (50), or at the end of a session of 10 or more turns that had none. It hides replaced memories and automatic ones that nobody recalled, and merges three or more with the same `topic_key`. Age alone is not a reason.
- **Checks your work**: if you stop with failures that a check didn't report before the session, or with edits that the last tsc, ESLint or test run didn't see, it tells you to go on. Run checks in the foreground and without a pipe, or a clean run doesn't count.

### When to use the tools

- **`memory-search`**: before making decisions, to avoid repeating past mistakes or re-deciding settled questions. Hits carry their text; a partial one matches only most of the words.
- **`memory-save`**: decisions, bug fixes, architecture constraints, patterns, discoveries. It holds back a title that is close to one of the 20 newest of its type. Don't start a title with `Correction:` or `Architecture choice:`: the cleanup can hide such memories.
- **Saved decisions stand** until the user changes them. Being asked about a decision, or its age, does not make it stale: follow it and cite it. If the code now contradicts it, say so and ask before going against it.
- **`memory-update`**, **`memory-delete`**: fix or remove a memory in place instead of saving a correction, and only when the user says it is wrong or the code shows it no longer holds. Exact duplicates may go too.
- **`memory-get`**: one memory in full, or several with `ids`.
- **`memory-related`**: memories linked to the same code symbol.
- **`memory-load-context`**: everything on one topic. Without a topic: the project brief (last session, decisions, an index of every memory).
- **`memory-sync-code-trust`**: only after git changes made outside your shell tool.

### Content format

Use **What/Why/Where/Learned** in the content field:

```
**What**: …
**Why**: …
**Where**: …
**Learned**: …
```

More: the `memory-layer` skill.
