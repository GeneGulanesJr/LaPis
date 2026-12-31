# Claude Code Integration

LaPis gives the [Claude Code CLI](https://code.claude.com/docs/en/overview) a memory that lasts across sessions. One command sets up both parts:

- an **MCP server** with the tools Claude can call, such as `mcp__lapis__memory-search` and `mcp__lapis__memory-code` ([all tools](MCP.md));
- **hooks**: commands that Claude Code runs by itself at fixed moments. They give Claude the memories it needs and record what happened.

Memories and indexes live in `~/.pi/memory/memory.db`, the same database that Pi and other MCP clients use.

## Quick start

You need Node.js 20 or newer. From your project root:

```bash
npx -y @genegulanesjr/lapis claude-code install
```

Start `claude` in that folder and approve the LaPis server when Claude Code asks, or in `/mcp`. Then check the install:

```bash
npx -y @genegulanesjr/lapis claude-code doctor
```

To remove it:

```bash
npx -y @genegulanesjr/lapis claude-code uninstall
```

`uninstall` takes out only what LaPis added. Your memories and indexes stay.

Run `install` again after a new LaPis release: new hooks and changes to the `CLAUDE.md` text only arrive that way. The rest [updates itself](#install-options) with the default install. It replaces its own entries and keeps yours.

The rest of this page writes `lapis …`, which needs a global install (`npm install -g @genegulanesjr/lapis`). Without one, write `npx -y @genegulanesjr/lapis …`.

## What you get

| When | What LaPis does |
| --- | --- |
| A session starts | Shows Claude the project's most used memories, the titles of your three newest personal ones, the latest check results and the state of the code index. |
| You send a prompt | Adds memories that match it. For [many coding tasks](COMMANDS.md#preflight-results) in an indexed repo, also related code, docs and tests. |
| The conversation is compacted | Gives Claude the [summary](#session-summary) of its own session back. |
| Claude runs `tsc`, ESLint, Vitest, Jest or pytest | Records the result. If Claude stops with unchecked edits, or with failures that the check did not report before the session, the [check gate](COMMANDS.md#check-results-everyday-projects) sends it back, at most three times per session. |
| Claude pulls, merges or checks out with git | Lowers the trust in memories whose code changed. |
| A turn ends | Updates the session summary and [saves hints and checkpoints](#automatic-saves). |
| In the background | [Indexes](#auto-indexing) the repo's code and docs, and keeps both up to date. |

A hook that fails or takes too long never stops Claude: the work goes on without it.

## Check the install

Run `lapis claude-code doctor` in the project. It runs five checks and exits with 1 when one fails:

| Check | What to do when it fails |
| --- | --- |
| `better-sqlite3 native module` | SQLite does not load in this Node version. Reinstall LaPis with the Node you use now; in a checkout, run `npm install`. |
| `database` | The database can't be opened or written. Check the permissions of `~/.pi/memory/`, and `db_path` if you set it. |
| `MCP server config` | There is no LaPis server for this project, or its command no longer exists. Run `install` again. If you installed with `--mcp-name`, give `doctor` the same flag. |
| `hooks config` | No settings file has LaPis hooks, or two files have different ones, so that every hook runs twice. Run the `install` you want again. |
| `session state store` | `~/.pi/memory/claude-sessions/` is not writable. |

If `hooks config` lists two files and passes, both hold the same hooks, and Claude Code runs them once. `doctor` does not see whether you approved the server in Claude Code, and it does not check the [daemon](#daemon).

To see what Claude would get for a prompt:

```bash
echo '{"prompt":"hello"}' | lapis claude-code hook UserPromptSubmit
```

This prints JSON with the text, and errors on stderr. It does not touch your memories.

## Install options

All flags are in [`COMMANDS.md`](COMMANDS.md#claude-code-bridge). These are the choices that matter.

**Where it goes.** Pick one kind of install per project.

| Install | MCP server | Hooks | `CLAUDE.md` text |
| --- | --- | --- | --- |
| Default: this project | `.mcp.json` | `.claude/settings.json` | `.claude/CLAUDE.md` |
| `--global`: all your projects | `~/.claude.json` | `~/.claude/settings.json` | `~/.claude/CLAUDE.md` |
| `--bin <path>`: this project, from a checkout | `~/.claude.json`, under this project | `.claude/settings.local.json` | `.claude/CLAUDE.md` |

The files of the default install hold no paths from your machine, so you can commit them for your team. Keep `.claude/settings.local.json` out of git.

A new install of another kind replaces the earlier one in this project. Two places it leaves alone, with a warning that every hook runs twice: a settings file that is in git, because your team may use it, and the install for all projects.

**How LaPis is started.** By default through `npx`. On every hook, `npx` asks the npm registry for the newest LaPis and installs a new release by itself; your prompts are not part of that request. To choose the time of an update yourself, or if the registry is slow or blocked, install LaPis globally and use `--bin lapis`, which starts it directly. `--bin ./memory-store.js` runs a checkout.

**Approval.** Claude Code does not start a server from `.mcp.json` before you approve it. Until then the LaPis tools are missing, but the hooks work. `--auto-allow` is something else: it lets Claude call the LaPis tools without asking you each time.

**`CLAUDE.md` text.** A short section between `<!-- lapis:start -->` and `<!-- lapis:end -->` tells Claude when to use which tool. `--no-claude-md` leaves it out.

**Your own config.** `install` stops before it changes anything when a config file is not valid JSON. A file that is a symlink is left alone with a warning: add the config to the target by hand.

## Hook → feature mapping

`install` writes these hooks. Timeouts are in seconds; `async` hooks run in the background.

| Event | Runs for | Timeout | What LaPis does |
| --- | --- | --- | --- |
| `SessionStart` | start, resume, `/clear`, fork | 30 | Opens a LaPis session and [injects](#injected-context) the project context. Also starts the [index jobs](#auto-indexing) and deletes old [state files](#session-state-files). |
| `SessionStart` | after a compaction | 30 | Updates the session summary and injects it with the project context. The LaPis session goes on. |
| `UserPromptSubmit` | every prompt | 30 | Injects memories that match, and related code for [many coding tasks](COMMANDS.md#preflight-results). |
| `PreToolUse` | `Read`, `Grep`, `Glob`, `Bash` | 15 | Applies the [guardrails](#guardrails) if you turned them on. Starts the index of an unindexed repo. |
| `PreToolUse` | LaPis tools | 15 | Notes the file a `memory-code` call asks about, so that the guardrails let Claude read it. |
| `PostToolUse` | `Write`, `Edit`, `MultiEdit`, LaPis tools | 15 | Records edited files, saved memories, files seen through `memory-code`, and which search results Claude opened. |
| `PostToolUse` | `Bash` | 60, async | After `git pull`, `checkout`, `merge`, `rebase`, `reset` or `stash pop`: updates the trust of memories linked to code. After a check command: records the result. |
| `PostToolUseFailure` | `Bash` | 60, async | Records the result of a check command that failed. |
| `Stop` | end of every turn | 30 | Runs the [check gate](COMMANDS.md#check-results-everyday-projects). |
| `Stop` | end of every turn | 60, async | Updates the session summary and makes the [automatic saves](#automatic-saves). |
| `SessionEnd` | end of the session | 30 | Writes the last summary, cleans up stale memories if the session was long and did not do so yet, and closes the LaPis session. |

An entry looks like this:

```json
{ "type": "command", "command": "npx", "args": ["-y", "@genegulanesjr/lapis", "claude-code", "hook", "SessionStart"], "timeout": 30 }
```

LaPis knows its own entries by `claude-code`, `hook` and the event name in `args`. Keep those if you edit an entry, or `install` and `uninstall` will not find it. For `Bash`, LaPis looks at the command itself, so `cd repo && git pull` counts too.

## Injected context

- **Nothing is sent twice.** LaPis remembers what a session already received. A prompt gets only what is new or was edited since; if nothing is new, nothing is added. Compaction, `/clear` and a new session start over. A resumed session does not, because Claude Code replays the earlier text. A forked session gets one repeat.
- **At most 9,500 characters.** Claude Code replaces longer text with a short preview, so LaPis leaves out the least important parts first. How much goes in: [Context budget](CONFIGURATION.md#context-budget-context).
- **Only your own words count.** A prompt that holds nothing but messages from subagents, background tasks or other sessions adds nothing.
- **Repo maps.** If the repo keeps a map for agents, the session start names it, and a prompt that gets related code also gets the cards for the file: see [Repo maps](COMMANDS.md#repo-maps).
- **Optional filter.** An outside model can judge which memories fit the prompt. This is off by default: see [`JUDGMENT.md`](JUDGMENT.md).

## Session summary

Each session has one `session_summary` memory. LaPis rewrites it at the end of every turn, after a compaction and at the end of the session, so a session that is killed still leaves the summary of its last finished turn. It holds:

- the goal (your first prompt) and Claude's last reply;
- the latest prompts, edited files and saved memories, newest first;
- other files that changed since the session started. These come from git: uncommitted files, and files in commits made in this work tree. They are listed apart, because a script or another session in the same folder may have changed them.

One short question that changed and saved nothing leaves no summary.

After a compaction Claude gets the summary back by itself. In a new session it has to ask: `memory-load-context` without a topic returns the last summary with an overview of the project's memories.

## Auto-indexing

`memory-code` and `memory-doc` need an index. LaPis builds both by itself; this is on by default.

In a git repo without a code index, the first session start or `Read`, `Grep`, `Glob` or `Bash` call starts `index-repo` in the background and tells Claude about it. Hooks never wait for an index. Claude works with its own tools until it is ready; after that no restart is needed, but it can take the hooks up to 5 minutes to notice.

Each session start and each compaction also runs two jobs in the background, at most once every 10 minutes per repo:

- `reindex-repo --mode incremental` updates the code index. When nothing changed, it takes about a second.
- `index-docs --mode incremental` builds or updates the doc index. It leaves out files that git ignores.

Good to know:

- **Only git repos.** Your home folder, the filesystem root and the system's temp folder never count as a repo.
- **Two repos with the same folder name.** Only the first is indexed by itself. In the second, Claude learns a free name for its index, such as `work-api`, and that it has to ask you first: with an index of its own, the new memories of that folder are filed under its name, and the older ones stay under the shared one.
- **A git work tree with the same folder name** as its indexed main checkout gets no index of its own: it would lose the memories that the two share.
- **A repo that you moved** keeps its name and index if its folder is still called the same.
- **A doc index you made by hand** for the repo is left alone.
- **When the first index fails**, LaPis waits 10 minutes before it tries again. Until then, a session start tells Claude the command to run by hand.
- **Logs** are in `~/.pi/memory/auto-index/`: `<repo>.log`, `<repo>-refresh.log` and `<repo>-docs.log`.

To turn all three jobs off, set `"auto_index": { "enabled": false }` in `~/.pi/memory/config.jsonc`, or `LAPIS_AUTO_INDEX=0`.

## Guardrails

Off by default. When on, they block broad reads and searches in an indexed repo and point Claude to `memory-code`:

| Tool | Blocked | Still allowed |
| --- | --- | --- |
| `Read` | A whole code file | A part (`offset` or `limit`), config files such as `package.json`, files outside the project, and files Claude already looked at with `memory-code` |
| `Grep` | A search through the repo | A search in one code file, or for one plain name of at least 4 characters |
| `Glob` | Patterns over the whole repo, such as `**/*.ts` | Patterns inside a folder |
| `Bash` | `grep`, `rg`, `ag`, `ack` and `find` | A search for one quoted name of at least 4 characters (not with `find`), and a filter on another command's output |

Turn them on with `"tool_guardrails": { "enabled": true }` in `~/.pi/memory/config.jsonc`, or `LAPIS_GUARDRAILS=1`. They do nothing in a repo whose index has no parsed files, such as one in an unsupported language.

## Automatic saves

Claude saves what matters with `memory-save`. At the end of a turn (one prompt and the work that follows) LaPis also writes by itself, without showing it:

- **Hints.** A reply that reads like a decision, a fix or a discovery is saved, at most once a minute. Nobody checked these, so LaPis never injects them. `memory-search` finds them until they expire after 7 days.
- **Checkpoints and cleanup.** Every so many turns LaPis saves a `progress` memory with the files edited last, and [cleans up stale memories](DREAM_CYCLE.md). `checkpoint.*` and `dream.*` in [`CONFIGURATION.md`](CONFIGURATION.md) say how often.
- **Search feedback.** Search results that Claude opens rank higher later than results it never opens.

## Daemon

Optional. Every hook is a new process, and most of them open the database. With the daemon, they send their database work to one LaPis server that keeps running. Hooks do the same without it, and it may not be faster on your machine.

```bash
lapis claude-code install --daemon    # set up and start it
lapis claude-code start --detached    # or start it later
lapis claude-code stop
```

One daemon serves all your projects. Restart it after you update LaPis, and to change its port. `uninstall` stops it, also when you run it in only one of those projects.

- **How hooks find it.** `~/.pi/memory/claude-daemon.json` holds its process id, host, port and start time. Hooks use it only when that same process answers on that port. `LAPIS_DAEMON_URL` names a server directly; on another machine it needs `https`.
- **When it does not answer**, hooks do the work themselves. One exception: a request that may write and gets no answer within 5 seconds is not repeated, because the daemon may still finish it.
- **Start it from the hooks.** With `LAPIS_HOOK_AUTODAEMON=1`, a hook that finds no daemon starts one on port 9100 and waits at most 2.5 seconds for it.
- **API key.** If you set one ([HTTP Server Configuration](CONFIGURATION.md#http-server-configuration)), the daemon requires it and the hooks send it.

## Session state files

Hooks are separate processes, so LaPis keeps the state of each session in a file:

```text
~/.pi/memory/claude-sessions/<session id>.json
```

It holds what the hooks must remember between two calls: the LaPis session id, the turn count, edited and explored files, saved memories, what was already injected, and the check results at the start.

A session start deletes files that were not written for 24 hours; `lapis claude-code gc` does it right away. A session that sat idle for longer loses its state and gets no more summaries until you resume it. If you keep sessions open for days, raise [`LAPIS_SESSION_TTL_HOURS`](CONFIGURATION.md#claude-code-bridge-configuration).

`LAPIS_HOME` moves these files and `claude-daemon.json` too, like everything else that LaPis keeps.

## Differences from Pi

| | Pi | Claude Code |
| --- | --- | --- |
| A turn, for checkpoints and cleanup | One reply of the model | One prompt, so both come much later |
| A repo without an index | Indexed only with guardrails on, while the blocked call waits | Indexed in the background |
| An outdated code index | Reported to the model | Updated at session start, and reported with `memory-code` results |
| Injected text | Up to `context.max_injected_chars` (12,000) | Never more than 9,500 characters |
| Long command output | Compressed | Not compressed |

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| The LaPis tools are missing | Approve the server in `/mcp`. If it is not listed, run `doctor`. |
| Nothing is injected | Normal when nothing is new for this session. If it never happens, run `doctor` and [try the hook by hand](#check-the-install). |
| Hooks seem to do nothing | They never stop Claude, so a problem shows only on stderr: `claude-code <event> handler error: …`. Try the hook by hand to see it. |
| Claude gets memories of another project | Both folders have the same name. [Index one under another name](#auto-indexing). |
| The code index never appears | The folder is not a git repo, or the job failed: read the logs in `~/.pi/memory/auto-index/`. |
| No new summaries in a session that was idle for days | Its [state file](#session-state-files) was deleted. Resume the session. |
| Hooks do not use the daemon | Run `lapis claude-code start --detached`. It fails when another program holds the port: pick one with `--port`. |

## Programmatic access

The npm package exports the hook router and the logic it shares with Pi:

```js
const { runHook } = require('@genegulanesjr/lapis/claude-code');
const hooksEngine = require('@genegulanesjr/lapis/hooks-engine');
```

Install, doctor and the daemon are only available on the command line, as `lapis` or its alias `lapis-cc`.

## See also

- [`MCP.md`](MCP.md): the MCP server and its tools
- [`COMMANDS.md`](COMMANDS.md#claude-code-bridge): every `claude-code` command and flag
- [`CONFIGURATION.md`](CONFIGURATION.md#claude-code-bridge-configuration): settings and environment variables
- [`MODULE_MAP.md`](MODULE_MAP.md): who owns `src/claude-code/` and `src/hooks-engine/`
- Upstream: [Claude Code hooks](https://code.claude.com/docs/en/hooks), [MCP in Claude Code](https://code.claude.com/docs/en/mcp)
