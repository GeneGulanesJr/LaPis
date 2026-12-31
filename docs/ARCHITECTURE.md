# LaPis Architecture

LaPis is a modular monolith: one Node.js package and one SQLite database, divided into modules. This page gives the overall picture and the dependency rules. For what each module owns and what it may depend on, see [`MODULE_MAP.md`](MODULE_MAP.md).

## Integration transports

Four adapters connect coding agents to one backend. They all run the same commands, normally on the same database ([Hermes](HERMES.md#lapis_home) needs one edit for that).

```text
 Pi extension       MCP server       Claude Code bridge     Hermes bridge
 hooks + tools        tools                hooks                hooks
       |                |                    |                    |
       +----------------+---------+----------+--------------------+
                                  |
                      commands: src/cli/gateway.js
                                  |
                    feature modules: src/<feature>/
                                  |
                  SQLite: ~/.pi/memory/memory.db
```

| Transport | Entry | How it runs a command | Guide |
| --- | --- | --- | --- |
| Pi extension | `extensions/memory-layer/index.ts` | In Pi's own process. Slow commands (indexing, `save`, `dream` and a few more) run in a child process, so that Pi's screen does not freeze. A command that throws an error in process is retried in a child process. | [`PI.md`](PI.md) |
| MCP server | `src/mcp/server.js` | In the server process that the MCP client starts with `lapis mcp`. | [`MCP.md`](MCP.md) |
| Claude Code bridge | `src/claude-code/hooks.js` | Claude Code starts a new process for every hook event. It runs the command itself, or sends it to a running daemon (`POST /dispatch`). | [`CLAUDE_CODE.md`](CLAUDE_CODE.md) |
| Hermes Agent bridge | `src/hermes/hook.js` | Hermes starts a new process for every hook event, which starts `memory-store.js <command>`. | [`HERMES.md`](HERMES.md) |

In Claude Code and Hermes, the bridge adds hooks only; the tools come from the MCP server. The same commands also work in a terminal (`lapis <command>`) and over HTTP (`lapis serve`).

## Runtime layers

```text
coding agent, terminal or HTTP client
  -> adapters           extensions/memory-layer/, src/mcp/, src/claude-code/, src/hermes/, src/http/
  -> shared hook logic  src/hooks-engine/
  -> commands           memory-store.js, cli.js, src/cli/
  -> feature modules    src/<feature>/, with older handlers in commands/ and services/
  -> storage            src/platform/, data-access/, db.js
```

For example, a memory search goes through `src/cli/gateway.js`, `src/cli/commands/memory.js`, `commands/search.js`, `src/memory-domain/search.js` and `db.js`.

![LaPis module boundaries](diagrams/lapis-module-boundaries.png)

[`diagrams/lapis-module-boundaries.html`](diagrams/lapis-module-boundaries.html) is the interactive version. GitHub shows the source of an HTML file, not the page, so open it from a local clone.

## Memory lifecycle view

![LaPis memory lifecycle](diagrams/lapis-memory-lifecycle.png)

Hooks capture what happens in a session and add what LaPis remembers to the agent's context. The feature modules save, search, index and adjust trust. One database holds it all: memories, sessions, code symbols, doc sections, links between memories and symbols, and full-text indexes. `compact` and the [Dream Cycle](DREAM_CYCLE.md) clean it up.

[`diagrams/lapis-memory-lifecycle.html`](diagrams/lapis-memory-lifecycle.html) is the interactive version.

## Layer responsibilities

### Pi extension adapters

`extensions/memory-layer/` registers hooks, tools and slash commands, finds the current project, and formats results for Pi. Each part registers on its own, so one that fails does not take the others down.

### CLI command gateway

`memory-store.js` is the program behind the `lapis` command. It sends Claude Code hook calls straight to `src/claude-code/hooks.js`, because loading the whole CLI would slow down every hook, and everything else to `cli.js`. `cli.js` handles `run`, `serve`, `mcp`, `claude-code` and `hermes` itself and leaves the other commands to the gateway.

`src/cli/gateway.js` maps each command to a router in `src/cli/commands/`. Pi, MCP, Claude Code and the HTTP server call its `dispatch()`, which loads a router the first time a command needs it. A router reads the arguments and calls a feature module; it should not hold feature logic.

### Feature services

Each module under `src/` owns one feature family:

- `src/memory-domain/`: memories, search, context, sessions, duplicates, clean-up and workspaces.
- `src/code-index/`: scanning and parsing repositories, background indexing, code search and source retrieval.
- `src/code-analysis/`: builds the import, call and complexity data, and answers questions about it (callers, blast radius, dead code, hotspots, risk).
- `src/doc-index/`: Markdown and HTML docs, with their sections, links, glossary and reports.
- `src/trust-sync/`: links memories to code symbols, and changes their trust when that code changes.
- `src/agent-intel/`: checks before and after an edit, such as `preflight`, `agent-pack`, `dupes` and `audit-diff`.
- `src/verification/`: results of type checkers, linters, tests and provers, and the check gate.
- `src/token-saver/`: compresses command output and counts the savings.
- `src/icm-map/`: reads the guide files that some repositories keep for agents.
- `src/judgment/`: optional questions to a hosted model, off by default. When it is off or fails, callers use their own rules. See [`JUDGMENT.md`](JUDGMENT.md).
- `src/compression/`: summarizes a mission for the HTTP API.

Part of this work still lives outside `src/`, in live code: handlers in `commands/` and `services/`, SQL in `data-access/`, and the root files `db.js`, `parse-code.js`, `git-analysis.js` and `ast-patterns.js`. New behavior goes into `src/`.

### MCP transport adapter

`src/mcp/` lists the tools, turns each tool call into a command, and turns the result into an MCP result. It has no hooks and does not track sessions.

### Claude Code hooks bridge

`src/claude-code/` answers Claude Code's hook events. Because every event is a new process, the state of a session is kept in files under `~/.pi/memory/claude-sessions/`. The module also contains the installer, the self-check and the daemon.

### Hermes Agent hooks bridge

`src/hermes/` does the same for the shell hooks of the Hermes Agent, with session files under `~/.pi/memory/hermes-sessions/`. One command reads every event from stdin. When something goes wrong, the hook stays silent and the agent continues.

### Shared hooks engine

`src/hooks-engine/` holds the hook logic that the hosts share: what a prompt asks for, what the injected context contains and how long it may be, what to capture, and the read and search guardrails.

### HTTP server (Aurex domain)

`src/http/` is an optional server, started with `lapis serve` on `127.0.0.1:9100`. It offers `POST /dispatch` for any gateway command, memory search, code index endpoints, and storage for the missions, milestones, todos and costs of Aurex, a separate program. See [`API.md`](API.md).

### Platform helpers

`src/platform/` holds what several modules share: storage repositories, response formats, the list of `memory-code` and `memory-doc` modes that Pi and MCP both use, and cached lists of the known repositories and projects.

## Dependency rules

These are the lines not to cross. [`MODULE_MAP.md`](MODULE_MAP.md) lists what each module may use.

1. `extensions/` holds no SQL and no parser internals. It runs commands through the gateway.
2. `memory-domain` does not use the code or doc parsers.
3. `code-index` does not rank memories, and does not import `doc-index` or `trust-sync`.
4. `code-analysis` works on the code index tables and git history. It does not import `memory-domain` or `doc-index`, and knows nothing of Pi.
5. `doc-index` does not import `memory-domain` or `trust-sync`. The only code data it reads is the symbol list, for the coverage report.
6. `trust-sync` is the only feature module that connects memories with code symbols. It does not import `code-index`, `code-analysis` or `doc-index`.
7. `platform/protocol` owns `_meta`, compact and auto output, and the text formats made for agents.
8. `src/http/` holds no business logic and no SQL. It calls repositories and feature modules.
9. CrossHash (`crosshash/`, Rust) stays behind a command or API boundary. It is an experiment; the JavaScript code index is the canonical one.
10. `agent-intel` never changes memories or the code index. It writes only its own result tables.
11. `token-saver` stands alone, apart from the opt-in `judgment` step for commands it cannot classify.
12. `hooks-engine` knows no host, no Pi API and no SQL. Hosts depend on it, never the other way round.
13. `src/mcp/`, `src/claude-code/` and `src/hermes/` are adapters. They hold no feature logic and no SQL.
14. `verification` never writes memories, and does not import `memory-domain`, `trust-sync` or `doc-index`.

`test/import-boundaries.test.js` checks the imports named in rules 3 to 6 and 14. Nothing checks the other rules, so look at them in review.

The code still breaks some of these rules. Do not copy these places:

- Rule 6: `src/memory-domain/compaction.js` cleans up `symbol_links` and `trust_adjustments` and lowers old trust scores itself.
- Rule 8: `src/http/handlers/code-index.js` and `src/http/handlers/settings.js` run their own SQL.
- Rule 12: `src/hooks-engine/passive-capture.js` and `src/hooks-engine/session-summary.js` import path helpers from `src/claude-code/file-keys.js`.
- Rule 13: `src/claude-code/dispatch-client.js` and `src/hermes/hook.js` count the memories of a session with their own SQL.
- Commands: `src/cli/commands/memory.js` holds the logic of `save-classified`, `src/cli/commands/maintenance.js` that of `prune-orphan-rows`, and `cli.js` that of `run --remember`.
- Platform: two repositories in `src/platform/storage/repositories/` import from `src/code-index/` and `src/memory-domain/`.

## Testability expectations

Most modules receive the database functions they need as arguments, so a test can pass its own. Tests use a temporary database and do not start Pi. [`CONTRIBUTING.md`](../CONTRIBUTING.md#tests) says which tests a change needs.
