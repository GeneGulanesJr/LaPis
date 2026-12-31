# Hermes Agent Integration

`lapis hermes install` connects LaPis to [Hermes Agent](https://hermes-agent.nousresearch.com/), the open-source agent framework of Nous Research. Hermes gets the LaPis tools through its MCP client, matching memories in every prompt through shell hooks, and a skill that tells the agent when to use the tools.

Everything is written to the Hermes home: `$HERMES_HOME`, or `~/.hermes` if that is not set.

| File | What install writes |
| --- | --- |
| `config.yaml` → `mcp_servers.lapis` | The [MCP server](MCP.md) with all LaPis tools: `mcp_lapis_memory_save`, `mcp_lapis_memory_code` and so on |
| `config.yaml` → `hooks` | [Five hooks](#hook--feature-mapping) |
| `config.yaml` → `hooks_auto_accept` | `true`, unless the file already sets it. This lets every shell hook in the file run without asking, not only those of LaPis |
| `shell-hooks-allowlist.json` | Your consent for the five hooks |
| `$HERMES_HOME/skills/memory/lapis/SKILL.md` | The skill |

The rest of these files stays as it is.

## Quick start

1. Install, from any folder:

   ```bash
   npx -y @genegulanesjr/lapis hermes install
   ```

2. Restart Hermes. `/reload-mcp` in a session loads the tools, but hooks load only when Hermes starts.

3. Check the install:

   ```bash
   npx -y @genegulanesjr/lapis hermes doctor
   ```

`--no-hooks` leaves out the hooks, their consent and `hooks_auto_accept`; `--no-skill` leaves out the skill. All flags: [`COMMANDS.md`](COMMANDS.md#hermes-bridge).

The entries hold the full path of `node` and of the LaPis that ran the command (with `npx`, a copy in npm's cache). Run `install` again when either moves, and after a LaPis update, because the skill is a copy. It replaces its own entries.

To remove everything that install wrote:

```bash
npx -y @genegulanesjr/lapis hermes uninstall
```

Your memories stay, and so does `hooks_auto_accept` if you set it yourself or have other hooks.

## Hook → feature mapping

Hermes runs `node <lapis>/memory-store.js hermes hook` for each event and passes the event as JSON on stdin. A hook that fails or runs out of time changes nothing: the prompt or tool call goes on.

| Hermes event | Tools | Timeout | What LaPis does |
| --- | --- | --- | --- |
| `pre_llm_call` | | 15 s | Adds the [memory context](#memory-context) to the user message |
| `pre_tool_call` | `read_file`, `search_files` | 15 s | Applies the [guardrails](#guardrails), which are off by default |
| `post_tool_call` | `write_file`, `patch` | 20 s | Starts `sync-code-trust` in the background if the current folder is in an indexed repo |
| `on_session_start` | | 20 s | Starts a LaPis session and stores its id in `~/.pi/memory/hermes-sessions/` |
| `on_session_end` | | 20 s | Closes that session and runs LaPis' usual end-of-session cleanup |

`sync-code-trust` compares commits, so an edit alone changes no trust score. The next edit after a commit, pull or checkout does. To sync right after a `git pull`, let the agent call `mcp_lapis_memory_sync_code_trust`.

### Memory context

The hook searches the project's memories with the first 500 characters of the message. The block it adds holds:

- up to 5 matching memories, or 8 for questions about where code is;
- the project folder, its code index, its [map](COMMANDS.md#repo-maps) if it keeps one, and other indexed repos;
- the latest check results that Pi or Claude Code recorded for the repo;
- the titles of the 3 newest personal memories and, if a memory of this project matches, 3 related titles from other projects.

It is at most 12,000 characters long (`context.max_injected_chars`); the least important parts go first when it would be longer. For a model with a small context window, set `context.window`: see [`CONFIGURATION.md`](CONFIGURATION.md#context-budget-context). Hermes gets the whole block with every message, not only what is new.

With [judgments](JUDGMENT.md) turned on (off by default), the message and the memories it matched also go to that remote service, which leaves out those that don't fit.

### Guardrails

Turn them on with `"tool_guardrails": { "enabled": true }` in `~/.pi/memory/config.jsonc`. In an indexed repo, LaPis then refuses:

- `read_file` on a whole code file. Allowed: a call with `offset` or `limit`, config files such as `package.json`, `node_modules`, and files outside the current folder.
- `search_files`, unless the pattern is one plain word of at least 4 characters or the path is a single code file.

The refusal points the agent to `memory-code`.

## What Hermes does not get

In Hermes, LaPis does not save decisions by itself, write session summaries or checkpoints, run the Dream Cycle, record check results, stop a premature "done", index repos or compress output. So the agent has to save memories, and to call `memory-code` with `index-repo` once and `reindex-repo` after larger changes. [`MCP.md`](MCP.md#what-mcp-provides-vs-pi-claude-code-and-hermes) compares all hosts.

## LAPIS_HOME

LaPis keeps its database in `.pi/memory/` below `LAPIS_HOME`, or below your home directory if that variable is not set. The installer writes the home of the `lapis` that runs it into the entry of the MCP server. So the LaPis tools in Hermes, its hooks, your terminal, Pi and Claude Code all use one database, `~/.pi/memory/memory.db`.

If you set `LAPIS_HOME` yourself, set it for Hermes too: the hooks take it from the environment that Hermes was started in.

LaPis 1.4.0 and older gave the tools a database of their own, `~/.hermes/.pi/memory/memory.db`. `hermes doctor` reports such an entry: run `hermes install` of a newer LaPis again and restart Hermes. As long as you use 1.4.0, change `LAPIS_HOME` under `mcp_servers.lapis.env` in Hermes' `config.yaml` to your home directory instead. Memories saved before are still in the old file. The installer says how many there are; run it with `--copy-memories` to copy them into the shared database. It never changes or deletes the old file, and a second run copies nothing twice.

## Troubleshooting

`lapis hermes doctor` checks the MCP entry and its `LAPIS_HOME`, the five hooks, `hooks_auto_accept`, the consent file, the database your terminal uses, the `better-sqlite3` module and the skill. It exits with 1 when a check fails.

| Symptom | Fix |
| --- | --- |
| The LaPis tools are missing | Restart Hermes or run `/reload-mcp`, then run `doctor` |
| The hooks do nothing | Restart Hermes, then run `doctor` |
| `doctor` says the hooks are missing, but they are in `config.yaml` | They point to another `node` or another copy of LaPis. Run `install` again |
| `doctor` fails after `--no-hooks` or `--no-skill` | It always checks for all parts. Ignore the parts you left out |
| Memories the agent saved never come back in a prompt, or `memory-code` says `Repo "…" not found` for a repo you indexed in a terminal | The tools use another database. Run `doctor`, and see [LAPIS_HOME](#lapis_home) |
| Memories land in the wrong project | The tools take the [project](MCP.md#project-detection) from the folder Hermes was started in, the hooks from the folder Hermes sends with each event. Start Hermes in the project folder |
| Hermes asks for consent when it starts | Look at `hooks_auto_accept` in `config.yaml`: `install` leaves your own value alone, even `false` |
| `install` stops with "has an inline value" or "is not valid JSON" | It wrote nothing. Rewrite the named block over several lines, or repair the file, and try again |
| `uninstall` leaves an MCP server behind | Pass the `--mcp-name` you installed with |

## See also

- [`MCP.md`](MCP.md) — the tools, their parameters and results
- [`CLAUDE_CODE.md`](CLAUDE_CODE.md) — the Claude Code integration
- [`MODULE_MAP.md`](MODULE_MAP.md) — who owns `src/hermes/`
