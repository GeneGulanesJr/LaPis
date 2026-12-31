# Pi Extension

LaPis is a native extension for [Pi](https://github.com/earendil-works/pi-coding-agent). It gives the agent tools for memory, code and docs, and it loads and saves memory by itself while you work. Memories and indexes are kept in one local SQLite database, `~/.pi/memory/memory.db`, which [Claude Code](CLAUDE_CODE.md) and other [MCP](MCP.md) clients on the same machine use too.

## Quick start

```bash
pi install git:github.com/GeneGulanesJr/LaPis
```

Restart Pi. The footer then shows `session` with a number, and `/memory-stats` prints what is stored.

Memory works right away. Questions about code need an index, and Pi doesn't build or refresh it by itself: ask the agent to index the repository with `memory-code`, and to reindex it after large changes.

To update or remove LaPis, run one of these and restart Pi:

```bash
pi update --extension git:github.com/GeneGulanesJr/LaPis
pi remove git:github.com/GeneGulanesJr/LaPis   # your memories stay in ~/.pi/memory
```

To use a local clone, run `npm install` in it, then `pi install /path/to/LaPis`. Pi runs LaPis from that folder.

## What you get

| Part | What it is for |
| --- | --- |
| Hooks | What LaPis does by itself: see [Hook → feature mapping](#hook--feature-mapping) |
| 13 [tools](#tools) | What the agent calls |
| 4 [commands](#commands) | What you type |
| Skill `memory-layer` | The agent's reference. Pi shows the agent its description, and the agent reads the rest when it needs it. `/skill:memory-layer` loads it by hand |
| Prompt `/memory-layer-protocols` | Sends the agent the short rules: which tool to use when. Pi doesn't load it by itself. To have the rules in every session, copy the text into `~/.pi/agent/AGENTS.md` |
| CLI | Every [command](COMMANDS.md), in a terminal. `pi install` doesn't put `lapis` on your PATH: write `npx -y @genegulanesjr/lapis <command>` |

## Hook → feature mapping

If a hook fails, Pi logs the error and goes on.

| Pi event | LaPis behavior |
| --- | --- |
| `session_start` | Finds the project and opens a session. Closes the project's last session if it was left open and quiet for 6 hours. Remembers which checks already fail. Deletes stored command output older than 7 days |
| `before_agent_start` (every prompt) | Adds [context](#what-is-injected-and-when) |
| `tool_call` | Nothing, unless you turned on the [guardrails](#guardrails-opt-in) |
| `tool_result` of `edit`, `write` | Notes the file for the session summary, checkpoints and the check gate |
| `tool_result` of `bash` | Records [check results](COMMANDS.md#check-results-everyday-projects) such as `tsc` or `npm test` (also from `powershell`). After `git pull`, `checkout`, `merge`, `rebase`, `reset` or `stash pop` in an indexed repository, updates the trust scores of memories linked to its code. [Compresses long output](CONFIGURATION.md#output-compression-output_compression) and names the file with the full text |
| `message_end` | Saves a reply that sounds like a decision, a fix or a discovery: see [Automatic saves](#automatic-saves) |
| `turn_end` | Saves a progress checkpoint every 25 turns or after 5 newly edited files. Runs the [Dream Cycle](DREAM_CYCLE.md) at turn 50 and every 50 turns after that |
| `agent_end` (the agent stops) | Rewrites the session summary in the background. Notes which search hits the agent didn't open: they gain less rank than the opened ones. Runs the check gate |
| `session_compact` | Rewrites the summary and hands it back to the agent, also in the middle of a run. An optional check of what got lost is described in [JUDGMENT.md](JUDGMENT.md) |
| `session_shutdown` | Rewrites the summary, runs the Dream Cycle if the session had at least 10 turns and it never ran, and closes the session. When you quit, Pi waits 2 seconds at most |

A turn is one model response with its tool calls, so one prompt can take many turns.

**Check gate.** If the agent edited files and stops with failures that a check did not report before the session, or with edits that the last `tsc`, ESLint, Vitest, Jest or pytest run didn't see, LaPis tells it to go on. It does so at most 3 times per session, and never in a project where no check ever ran. Details and switches: [Check results](COMMANDS.md#check-results-everyday-projects).

## What is injected and when

Nothing is added before your first prompt. With each prompt the agent gets a hidden message with what is new:

- the project: its folder, description, code index and [map](COMMANDS.md#repo-maps) if it keeps one, and the names of other indexed repositories;
- the latest check results;
- up to 5 saved memories that match the prompt, or 8 when you ask where something is;
- the titles of your 3 newest personal memories and, if a memory of this project matches too, of up to 3 matching memories from other projects;
- for [coding tasks](COMMANDS.md#preflight-results) in an indexed repository: code and docs that may already cover it, and the most likely target with its risk, related files, tests and map cards.

Each part is sent once per session, and again only when it changed. If nothing is new, nothing is added. Resuming, forking or reloading a session starts over.

LaPis matches on the first 500 characters of a prompt, so put the task first. A prompt that asks about the "current code" gets no memories, only a hint to read the source.

With [judgments](JUDGMENT.md) on (off by default), the prompt and up to 15 matching memories also go to a remote model, which leaves out those that do not fit.

After a compaction the agent gets the session summary back at once (goal, latest prompts, last reply, changed files, saved memories), with the memories used most and your personal ones. The next prompt brings the rest again.

The size limits follow the model's context window. They are listed under [Context budget](CONFIGURATION.md#context-budget-context), with the optional project brief.

## Automatic saves

LaPis saves a reply of at least 150 characters that contains a phrase like "going with", "switching to", "strategy:", "root cause", "turns out" or "constraint is". It saves at most one a minute, and skips near duplicates and replies that name a memory tool.

These saves are hints. They are never injected; `memory-search` and `memory-load-context` find them, and they expire after 7 days. For anything that should last, ask the agent to remember it, so that it calls `memory-save`. An optional [judgment service](JUDGMENT.md) can catch replies that the phrases miss.

## Tools

| Tool | What the agent uses it for |
| --- | --- |
| `memory-search` | Finds memories of this project, or of all projects when this one has no match |
| `memory-get`, `memory-related`, `memory-load-context` | Reads memories in full, finds memories about the same code, loads everything on a topic or an overview of the project |
| `memory-save`, `memory-update`, `memory-delete` | Saves (and warns about near duplicates), corrects, removes |
| `memory-save-classified` | Saves after a check by a separate DecisionMCP service, for example for prompt injection. Without that service it saves unchecked, with a warning |
| `memory-sync-code-trust` | Updates trust scores after git changes made outside Pi |
| `memory-code`, `memory-doc` | Answers questions about indexed code and docs: search, callers, what a change breaks, broken links |
| `index-status`, `cancel-index` | Shows the progress of a background indexing job. `cancel-index` has no effect in Pi |

## Commands

| Command | What it does |
| --- | --- |
| `/dashboard` | Overview of the whole database: memories by type, low trust, never used, expiring soon, Dream Cycle runs and indexed repositories. `q` or Esc closes it |
| `/memory-stats` | Number of memories, sessions and code links in all projects |
| `/memory-context` | Counts the memories of this project that are ready to load, up to 10. It adds nothing to the conversation |
| `/memory-dream` | Runs the [Dream Cycle](DREAM_CYCLE.md) now and says how many memories it cleaned |

## Guardrails (opt-in)

Off by default. With `"tool_guardrails": { "enabled": true }` in `~/.pi/memory/config.jsonc`, or `LAPIS_GUARDRAILS=1`, LaPis refuses two things in an indexed repository and names the `memory-code` call to use instead:

- `read` of a whole code file. Still allowed: a part of it (`offset` or `limit`), project files such as `package.json`, files outside the folder Pi runs in, and a file the agent already passed to `memory-code`.
- a broad `grep`, `rg`, `ag`, `ack` or `find` in `bash`. Still allowed: one quoted name of 4 or more characters, a quoted pattern in one text, JavaScript or TypeScript file, and `grep` on the output of another command.

Without an index, the first such call builds one and is refused. Where that fails, for example in a folder without git, every such call is refused: start Pi with `LAPIS_GUARDRAILS=0` there.

## How it runs

LaPis answers inside Pi's own process. Saving, cleaning up and indexing run in a separate Node process, so that Pi doesn't freeze. That process is stopped after 15 seconds. Indexing docs gets 2 minutes, and indexing code may go on as long as it reports progress. A repository with 500 or more code files is indexed by a job that reports none, so it has 2 minutes too. If that is not enough, run `lapis index-repo` in a terminal, or set [`async_index_file_threshold`](CONFIGURATION.md#setting-reference) above the number of files.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Memory: failed to start session`, then `Memory context failed to load` | LaPis can't open its database, and Pi goes on without it. To see why, run `node memory-store.js stats` in the LaPis folder, `~/.pi/agent/git/github.com/GeneGulanesJr/LaPis`. Mostly `better-sqlite3` is missing there, and LaPis never installs packages by itself: run `npm install`. After a Node upgrade run `npm rebuild better-sqlite3`. Then restart Pi |
| `file is not a database` | The database file is damaged. Close Pi, move the `memory.db*` files in `~/.pi/memory/` aside and keep them. LaPis then starts a new, empty database |
| `Memory layer partially loaded: …` | The parts it names failed to load. The others work |
| `Repo "undefined" indexed: 0 files, 0 symbols` | The repository has 500 or more code files and was indexed by a background job, which has ended. `lapis health-code-repo --repo NAME` shows the result. If the repository is missing there, the job was cut off: see [How it runs](#how-it-runs) |
| `Stale code index` right after indexing | Often a false alarm: Pi says it about every repository with more than 50 source files. Reindexing is quick when nothing changed |
| `memory-code` mode `hotspots` finds nothing | It ranks only files with stored commit counts, and in Pi the mode `churn` counts one file at a time. Run `lapis churn --repo NAME` in a terminal first |
| `Failed to save memory.` | The reason is on stderr. If another process kept the database busy, try again |
| Memories land in the wrong project | The project is the indexed repository around the current folder, or else the nearest folder with the name of a known project, or else the current folder's name. Index the repository under the name you want. `LAPIS_PROJECT_KEY` sets the name only in folders without a code index |
| `pinned-policies: …` after the first compaction | Harmless. It belongs to the optional check in [JUDGMENT.md](JUDGMENT.md) and appears even when that check is off |

## See also

- [`COMMANDS.md`](COMMANDS.md): every CLI command
- [`CONFIGURATION.md`](CONFIGURATION.md): settings, defaults and environment variables
- [`DREAM_CYCLE.md`](DREAM_CYCLE.md): what gets cleaned up and why
- [`CLAUDE_CODE.md`](CLAUDE_CODE.md), [`HERMES.md`](HERMES.md), [`MCP.md`](MCP.md): the other hosts
