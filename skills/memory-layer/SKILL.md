---
name: memory-layer
description: LaPis reference for saved memories, the code index and the doc index. Read it for CLI commands, search and duplicate rules, what LaPis does by itself in Pi, and what to do when it blocks, warns or fails.
---

# Pi Memory Layer

LaPis keeps memories, a code index and a doc index in one local SQLite database, `~/.pi/memory/memory.db`. All projects on this machine share it, and so do Claude Code, Hermes and other MCP clients. It needs no cloud service and no API key.

In Pi, use the tools in your tool list first: `memory-search`, `memory-save`, `memory-code`, `memory-doc` and the others. The commands below cover what the tools don't.

- Run a command as `lapis <command>`. If `lapis` is not on the PATH, which is normal after `pi install`, run `node ../../memory-store.js <command>` from this folder.
- `lapis <command> --help` prints its main flags, except for `serve`, `mcp`, `claude-code` and `hermes`. Where it differs from this page, go by this page.
- Results are JSON on stdout. An error is `{"error": "…"}` on stderr, with exit code 1.

A saved decision stands until the user changes it. Follow it and cite it. If the code contradicts it, say so and ask first.

## CLI Quick Reference

### Session lifecycle

LaPis runs `session-start`, `session-summary` and `session-end` by itself: do not call them.

- `recover-orphans` — close sessions that a crash left open, once they are idle for 6 hours

### LaPis install/update

- Install: `pi install git:github.com/GeneGulanesJr/LaPis`
- Update: `pi update --extension git:github.com/GeneGulanesJr/LaPis`
- Restart Pi after either one.

### Observations

- `save --title T --content C --type TYPE --project NAME [--scope personal] [--topic-key KEY] [--expires-in 7d] [--force]` — save a memory. Types: decision, architecture, bugfix, pattern, preference, config, discovery, learning. `personal` memories show up in every project.
  - Answer `potential_duplicate`: nothing was saved, because a memory of that type and project has a similar title. `update` the match, or save again with `--force`. LaPis never merges on save.
- `update --id ID [--title T] [--content C] [--type TYPE] [--topic-key KEY] [--clear-expiry]` — correct a memory in place, instead of saving a correction.
- `delete --id ID [--hard]` — hide a wrong or outdated memory. It is purged after 30 days; no command restores it. `--hard` deletes it now; for a password or key, run `compact` afterwards, because until then the text stays in the database file.
- `mark-dup --source KEEP --target DROP` — keep one of two duplicates and hide the other.
- `search --query TEXT [--project NAME] [--type TYPE] [--limit N]` — find memories by whole words (`retry` does not find `retries`), 10 by default.
  - Full matches come first. A hit with `partial: true` has most of the words and only a snippet: open it with `get`. `degraded: "or"` means that no memory has every word.
- `get --id ID[,ID…]` — whole text, edit history and relations; several IDs return `{ memories, errors }`. In Pi, `memory-get` refuses a project memory of another project unless `allow_cross_project=true`.
- `context --project NAME [--query TEXT]` — the project's most recalled memories, or those about the query, plus personal ones. Leaves out session logs.
- `brief --project NAME [--style full]` — the last session's summary and a list of the project's memories.
- `timeline --id ID` — what was saved just before and after a memory, in any project.
- `save-classified --title T --content C --project NAME` — `save` after a check by a DecisionMCP service. If that service is not running, short texts are refused: use `save`.
- `create-workspace --name NAME`, `list-workspaces`, `archive-workspace --name NAME` — labels for projects. Saving, searching and context ignore them.

### Code Indexing

`--repo` is the name the repo was indexed under. The `memory-code` modes are `search`, `source`, `ranked-context`, `health`, `index-repo` and `reindex-repo`.

- `search-code --query TEXT --repo NAME [--kind function] [--scope DIR] [--max-results N]` — Find symbols by name, signature, comment or text in the code; 20 results. Add `--kind test` for test blocks. An unknown repo gives an empty list.
- `get-code-source --repo NAME --symbol A,B [--file PATH]` — Source of several symbols in one call. `stale: true` means the code changed since: read the file.
- `ranked-code-context --query TEXT --repo NAME [--token-budget N]` — Search with the source of each hit, not checked against the files.
- `reindex-repo --repo NAME [--mode full]` — Bring the index up to date after edits, a pull or a branch switch. The tool can't do `--mode full`: use `index-repo`.
- `index-repo --path ABS_PATH [--name NAME]` — Index a git repo from scratch, by default under the folder's name: memories are filed under it. If another folder uses that name, the command refuses and suggests a free one: ask the user before you take it, because the new memories of the folder are then filed under it. With 500 or more code files it returns a job ID: wait until `index-status --job N` says `completed`.
- `health-code-repo --repo NAME` — `stale: true` means another commit is checked out than was indexed. Uncommitted edits don't count.
- `list-code-repos` / `remove-code-repo --repo NAME` — List or delete indexes.

If you know the exact name, plain `grep` is fine. After a hit, read those lines instead of searching again.

Indexed: JS/TS, Python, Go, Rust, HTML, SQL, CSS/SCSS, shell, JSON, YAML. Never listed as symbols, so use `grep`: TypeScript `abstract class`, functions assigned to a property (`exports.x = …`), Go `type`, Rust `const` and `static`. To leave files out, use `.gitignore`, or `.memorycodeignore` in the repo root.

### Code Analysis

All need `--repo NAME`. In the `memory-code` tool, `call-hierarchy` is mode `callers` or `callees` and `import-graph` is `deps`; `winnow`, `ast-patterns`, `provenance`, `untested` and `pr-risk` are CLI only. `--symbol` is a bare name (`save`, not `Store.save`), except in `coding-context`.

One symbol or file:

- `coding-context --symbol S | --file F` — start here before an edit: outline, callers, callees, imports, blast radius, tests, risk, and the repo's own map cards
- `call-hierarchy --symbol S [--file F] [--direction callers|callees] [--depth 1-5]` — who calls S, or what S calls; `--file` picks one of several same-named symbols
- `blast-radius --symbol S [--file F]` — files and symbols a change to S can reach, strongest first; for a class, also its subclasses
- `import-graph --file F [--depth 1-5]` — what F imports and which files import it
- `outline --file F` — the symbols of a file, or the files of a folder
- `complexity --symbol S` — cyclomatic complexity (`high` above 10); without `--symbol`, or with an unknown name, every function
- `hierarchy --symbol S` — the class of a method, or the members of a class
- `provenance --symbol S` — commits and authors behind S's current lines

Whole repo (`dead-code`, `untested` and `coupling` have no row limit):

- `dead-code [--min-confidence 0.3]` — uncalled symbols in files that no entry file reaches through imports; `0.3` adds uncalled symbols elsewhere
- `untested` — symbols no test file calls, judged from the call graph
- `cycles` — files that import each other in a loop
- `coupling [--file F]` — how many files import a file, and how many it imports
- `importance [--top N] [--scope DIR]` — most depended-on symbols
- `extractable` — complex functions called from several files
- `churn [--file F] [--days 90] [--refresh true]` — commits per file from git, stored until `--refresh true`
- `hotspots [--top N]` — complexity × churn; run `lapis churn --repo NAME` first, since it ranks only files with stored churn
- `pr-risk [--base main] [--branch HEAD]` — risk score of a branch's committed changes
- `layer-violations` — imports that break `.pimemory-layers.jsonc` in the repo root: `{"layers":[{"name":"db","paths":["src/db/"],"may_not_import":["ui"]},{"name":"ui","paths":["src/ui/"]}]}`
- `winnow [--kind K] [--name-regex R] [--file-glob '*/src/*'] [--min-complexity N] [--min-callers N] [--sort-by pagerank|complexity|churn|callers]` — symbols that pass every filter
- `ast-patterns [--category security]` — code smells: empty `catch`, `eval`, strings that look like secrets, TODOs, deep nesting
- `signal-chains` — HTTP route → handler calls; misses routes written as plain `app.get(…)` statements

**"No callers" is a hint, not proof.** Calls through variables or callbacks, JSX, and methods named `get`, `set` or `delete` leave no trace. Imports are read from JS/TS, HTML and CSS only: in other languages `dead-code` calls every file unreachable, and `cycles` and `coupling` are empty. Search for the name before you delete code.

### Doc Indexing

Markdown and HTML files, split into sections by heading. `--repo` is the name the docs were indexed under. In the `memory-doc` tool the modes have no `doc-` prefix: `doc-search` is mode `search`.

- `index-docs --path P --name NAME [--mode incremental] [--ignore GLOB]` — Index a docs folder, without the files git ignores. `incremental` does nothing when no doc changed.
- `reindex-docs --repo NAME [--mode incremental] [--ignore GLOB]` — Index it again. `--ignore` is not remembered.
- `list-doc-repos` / `remove-doc-repo --repo NAME` — Manage doc repos.
- `doc-search --query Q --repo NAME [--top N] [--content]` — Ask a plain question; returns section ids and snippets, with `--content` also the text. `"degraded": "or"` means no section has all the words.
- `doc-section --section ID --repo NAME` — Read one section, up to 50,000 characters. Ids change when the docs are indexed again.
- `doc-outline --repo NAME [--file F]` — The doc files, or the headings of one file.
- `backlinks --repo NAME --path F` — What links to a file.
- `broken-links --repo NAME` — Links to a missing file or heading. Web links are not checked.
- `glossary --repo NAME [--term T]` — Terms written as `**Term** — definition`.
- `code-examples --query Q --repo NAME [--lang X]` — Code blocks that contain a text.
- `doc-orphans --repo NAME` — Sections no other file links to.
- `doc-coverage --repo CODE_REPO [--doc-repo NAME]` — Which functions the docs mention.
- `stale-pages --repo NAME` — Docs changed or deleted since they were indexed.
- `doc-duplicates --repo NAME` — Sections with the same text.

### Agent Intelligence

These read the code index: reindex after editing, or they miss the change.

- `preflight --task TEXT --repo NAME` — Before coding: matching code, past decisions, related files, tests, docs and duplicate warnings. `risk` counts matches; it does not judge the change.
- `agent-pack --task TEXT --repo NAME` — The same as a reading list with suggested steps.
- `audit-diff --repo NAME --files a.js,b.js [--task TEXT]` — After editing: similar names, untested symbols and symbols with many callers in those files.
- `dupes --repo NAME` — Groups of nearly identical functions.
- `blast --repo NAME --symbol S` — Caller count and one risk level. `blast-radius` lists the affected files.
- `enrich-symbols --repo NAME` — Store each symbol's purpose and its "do not" comments; `preflight` and `audit-diff` then show them, and `symbol-meta --symbol-id N` shows one. Run it again after a reindex.
- `runtime-ingest --repo NAME --coverage FILE`, then `hot-symbols` / `cold-symbols --repo NAME` — Most and least executed functions, from an Istanbul JSON report.
- `stale-flags --repo NAME` — Conditions that look like leftover switches, such as `if (true)`.

### Symbol-aware recall

- `symbol-cluster --symbol NAME [--repo NAME]` — memories linked to a symbol name or a repo-relative file path
- `related --id N` — memories linked to the same symbols or files as memory N
- `auto-link --project NAME` — link the project's unlinked memories to the indexed files and symbols their text names
- `link-symbol --memory-id N --symbol-id NAME --repo NAME --file PATH --trust 1` — link one memory by hand (without `--trust` it starts at 0.5 and looks outdated)
- `sync-code-trust --repo NAME` — lower the trust of memories whose linked code changed in new commits, then link new memories
- `stale-links --repo NAME` — all links of a repo, lowest trust first
- `adjust-trust --memory-id N --delta -0.3` — change a memory's trust by hand

### Maintenance

- `dream` — clean up stale memories in all projects; prints each one with its reason. Pi and Claude Code run it by themselves; in Pi also `/memory-dream`. It hides memories marked as replaced, checkpoints and auto-detected memories older than 7 days that were never recalled, titles starting with `CORRECTION:` after 7 days (use `update` instead), auto-detected decisions whose title sounds like a status message (`Architecture choice: Done!`) and all but the newest 10 session summaries per project. It merges three or more memories of one project with the same `topic_key` and scope into the first one. Age alone removes nothing. A hidden memory can be read with `get --id N` for 30 days.
- `compact` — delete expired and old rows and shrink the database file; hosts do most of this at session end
- `cleanup-sessions` — report session records per project; `--yes` deletes all but the newest 10 ended ones of each
- `prune-orphan-rows` — report rows whose parent row is gone; `--yes` repairs them
- `dashboard` — memory counts, trust, recalls, last Dream Cycle, code indexes; in Pi also `/dashboard`
- `stats`, `list-projects` — totals; projects with their memory counts
- `init` — create or upgrade the database; other commands do this by themselves

## HTTP Server

`serve [--host HOST] [--port PORT] [--api-key KEY]` starts an optional REST API for other programs (missions, todos, memory search, code indexes) on `127.0.0.1:9100`; without a key it serves this machine only. You do not need it for your own memory or code work. Its routes are listed in `docs/API.md` of the LaPis repository.

## Project Detection

Memories are filed under a project, named after the working directory. The first match wins:

1. `LAPIS_PROJECT_KEY`, in lower case (Pi drops it at the first prompt inside an indexed repo)
2. The innermost indexed code repo that contains the directory. Index a repo under its project's name, or its earlier memories are no longer found
3. The nearest folder, from the directory upwards, that is named like a project with memories
4. The directory's own name

Outside Pi, `CLAUDE_PROJECT_DIR` replaces the working directory when it is set. On the command line pass `--project`: `save` without it files a memory under no project.

"Cross-Project Suggestions" in the injected context are up to three matching titles from other projects.

## Session Protocol

- Before a decision, `memory-search` for an earlier one. For an overview of the project, call `memory-load-context` without a topic.
- Save decisions, bugfixes, constraints, patterns and discoveries as they happen, with `memory-save`. There is nothing to call at the end.
- Save a preference that holds in every project with `scope: personal`. Only its title is injected, so state the preference there.

## Search Ranking

`search` puts full matches before partial ones. Inside each group it adds up text relevance, freshness (down to 37% after 7 days), trust in the linked code and past usefulness (weights: `ranking.*` in `~/.pi/memory/config.jsonc`). Decisions and architecture notes then count 1.3 times, bugfixes, patterns and preferences 1.2 times, config 1.1 times, session summaries 0.7 times.

## Trust Scoring

Trust (0 to 1) belongs to the link between a memory and a code symbol or file; a memory counts with its best link, or 0.7 without one. It falls when new commits change the linked file, and daily once the memory was not updated for 90 days. It rises when `sync-code-trust` finds the file unchanged and when the memory is recalled.

A low score hides nothing. The memory ranks lower and carries a note: "linked code changed since saved" (below 0.8), "code changed since" or a warning sign (below 0.5). Check the code before you rely on such a memory. If it no longer holds, `update` it; ask the user first when it is a decision.

## Graceful Degradation

A failing LaPis never stops Pi. Go on with the task and tell the user what is missing.

- `Failed to save memory.`: the tool doesn't say why. Check the format of `expires_in` (`7d`, `2w`, `1m`, `12h`). If that is fine, the database was busy: try once more, then see the next point.
- `Search failed.` or `Memory context failed to load`: the database can't be opened. `stats` from the CLI prints the reason. Mostly `better-sqlite3` is missing: the fix is `npm install` in the LaPis folder (`../..` from here) and a restart of Pi. Ask the user first.
- `file is not a database`: the database is damaged. Never delete it: `~/.pi/memory/memory.db` holds every saved memory. Tell the user, who can move the `memory.db*` files aside to start with an empty one.
- `Repo "undefined" indexed: 0 files`: the repo has 500 or more code files and was indexed by a background job, which has ended. Check it with `health-code-repo --repo NAME`. If the job was cut off after about 2 minutes, ask the user to run `lapis index-repo` in a terminal.
- `Stale code index`: often a false alarm, because Pi says it about every repo with more than 50 source files. Check exact facts in the source. Reindexing is quick when nothing changed.

## What Runs by Itself

In Pi, don't do these by hand:

- Each prompt brings the memories that match it, personal preferences, the latest check results and, for coding tasks, code that may already do the job. Each is sent once per session.
- The session summary is rewritten after every run, and you get it back after a compaction.
- Trust scores follow the git commands you run in `bash`. After git changes made elsewhere, call `memory-sync-code-trust`.
- Progress checkpoints and the Dream Cycle (cleanup) run on their own.
- A reply that sounds like a decision, a fix or a discovery is saved as a hint. Hints expire after 7 days and are never injected, so save what matters with `memory-save`.

### What Can Stop or Mislead You

- **Check gate** (`LaPis check gate: not done yet`, at most 3 times per session): you edited files after the last `tsc`, ESLint, Vitest, Jest or pytest run, or left new failures. Run the check again, not through a pipe, and pytest without `-q`: LaPis can't read those. `memory-code` mode `proof-state` shows what it has on record. If a failure isn't yours, tell the user.
- **Guardrails**, only if the user turned them on. A whole-file `read` is refused: call `memory-code` with `mode: outline` and that `file` first, or read a part with `offset` and `limit`. A broad `grep` or `find` is refused: use `memory-code` with `mode: search`, or grep for one quoted name.
- **Compressed output** starts with `[Output compressed: …]` and names the file with the full text. Read that file if you miss something.
- **Memories of another project**: `memory-search` looks in all projects when this one has no match, and doesn't say so. `memory-get` shows which project a memory belongs to.
