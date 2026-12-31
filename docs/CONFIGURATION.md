# Configuration Guide

LaPis needs no configuration. To change something, use the [config file](CONFIGURATION.md#config-file) or an [environment variable](CONFIGURATION.md#environment-variables). A variable wins over the config file, and the file wins over the built-in default.

## Database and files

LaPis keeps its data in `~/.pi/memory/`; [What Gets Stored](CONFIGURATION.md#what-gets-stored) lists the files. The main one is `memory.db`, an SQLite database that all projects and all agents on the machine share. If LaPis 1.4.0 or older set up your Hermes, its tools still use a database of their own: see [`HERMES.md`](HERMES.md#lapis_home).

**Back up.** Don't copy `memory.db` on its own: the latest writes can still be in `memory.db-wal`, even when nothing is running. SQLite's own command-line tool makes a complete copy, also while LaPis is in use. This one goes to the current folder:

```bash
sqlite3 ~/.pi/memory/memory.db ".backup lapis-backup.db"
```

**Move or restore.** Close every program that uses LaPis. Then set `db_path` to the copy: a fresh one in the new place to move the database, an older one to go back to it. Use a local disk, because SQLite's WAL mode, which LaPis uses, doesn't work on network drives. To move everything instead, move the `.pi/memory` folder and set [`LAPIS_HOME`](CONFIGURATION.md#environment-variables) to the folder that now contains `.pi`.

**Updates.** A new LaPis version upgrades an older database by itself the first time it opens it. If a step fails, LaPis prints `[db] Migration to V… failed` on stderr, goes on with the old structure and tries again at the next start. There is no downgrade, so back up first if you may want to return to the older version. `npx`, which the default Claude Code install uses, fetches new releases by itself: to decide the moment, install LaPis globally.

**Dependencies.** The database needs the npm package `better-sqlite3`. If it is missing, commands stop with the `npm install` line to run: LaPis never installs packages by itself.

## Config File

LaPis reads `~/.pi/memory/config.jsonc`. The file is optional, and LaPis never writes to it. It is JSON that may have `//` and `/* */` comments and trailing commas.

- Put in only what you want to change. Blocks are merged key by key: `{ "ranking": { "recency": 0.5 } }` keeps the other three weights.
- `db_path` and `tier_config_path` may start with `~/`. Otherwise use an absolute path.
- Running agents and servers pick up a change at their next call. Only `db_path`, `busy_timeout_ms`, `wal_autocheckpoint`, `http_api_key` and, for Pi's auto-save, `judgment` need a restart.
- If the file has a syntax error, commands stop with exit code 1 and name the place: `Cannot use …/config.jsonc: line 4, column 3: …`. Hooks skip LaPis until the file is repaired, with the same message on stderr. In Pi, LaPis is off until you repair the file and run `/reload`. Agents and servers that are already running keep the settings they have.
- Unknown keys are ignored without a message, and values are not checked. Most wrong numbers fall back to the default. A switch in quotes (`"false"`) counts as on. A wrong type in `db_path`, `context_limit`, `ranking` or `dedup` breaks the commands that use it.

To check the file, run `lapis init`: it reports a syntax error and prints the database in use.

All settings with their defaults:

```jsonc
{
  // Database
  "db_path": "~/.pi/memory/memory.db",
  "busy_timeout_ms": 30000,
  "busy_retry_max": 5,
  "wal_autocheckpoint": 1000,
  "compact_every_n_sessions": 5,

  // Saving and finding memories
  "dedup": { "warning_threshold": 0.6 },
  "ranking": { "fts_relevance": 0.4, "recency": 0.3, "trust": 0.15, "recall": 0.15 },
  "context_limit": 5,

  // What the agent gets to see
  "context": {
    "max_injected_chars": 12000,
    "token_budget": 8000,
    "prompt_inject_limit": 5,
    "navigation_inject_limit": 8,
    "snippet_chars": 600,
    "preflight": { "code": 10, "memory": 5, "docs": 3 },
    "search_max_rows": 200,
    "brief": "off",             // "off" | "index" | "full"
    "window": 0                 // the model's context window in tokens, 0 = not set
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

  // Code index
  "async_index_file_threshold": 500,
  "auto_index": { "enabled": true },
  "symbol_body_lines": 50,
  "symbol_body_bytes": 8192,

  // Sessions and history
  "dream": { "first_turn": 50, "every_n_turns": 50, "session_end_min_turns": 10 },
  "checkpoint": { "interval": 25, "edit_trigger": 5 },
  "retention": { "session_summaries": 10, "prompts": 50, "sessions": 25 },

  // The agent's own tools
  "tool_guardrails": { "enabled": false },
  "output_compression": {
    "enabled": true,
    "mode": "auto",             // "off" | "auto" | "aggressive"
    "min_chars": 2000,
    "min_savings_percent": 30
  },
  "verification": {
    "enabled": true,
    "gate": true,
    "gate_max_blocks": 3,
    "gate_max_listed": 25,
    "gate_max_checks_shown": 10,
    "gate_max_line": 400,
    "max_output_chars": 4194304
  },

  // HTTP server
  "http_api_key": null,

  // "judgment": { … } is off by default, see "Semantic Judgments"

  // Deprecated, see "Tool Tier Configuration"
  "tier_config_path": "~/.pi/memory/tier.jsonc"
}
```

### Context budget (`context.*`)

How much LaPis adds to the model's context, and how long its answers are by
default. What it adds, and when: [Pi](PI.md#what-is-injected-and-when),
[Claude Code](CLAUDE_CODE.md#injected-context), [Hermes](HERMES.md#memory-context).
All hosts and the MCP tools read the same settings, and each setting has an
[environment variable](CONFIGURATION.md#environment-variables). A zero or anything
that is not a number counts as not set.

| Key | Default | Small-window floor | Meaning |
| --- | --- | --- | --- |
| `context.max_injected_chars` | `12000` | `1800` | Most characters added at once. Over it, the least useful parts are dropped first: memories of other projects, then preferences, then project facts. Memories that match the prompt go last. Claude Code never gets more than 9,500, because it hides longer text from the model. |
| `context.token_budget` | `8000` | `500` | Most tokens of memories fetched for one prompt, and the default length of a `memory-load-context` answer and of `memory-code` `ranked-context` and `source`. Memories that do not fit are shortened, then cut to their title. |
| `context.prompt_inject_limit` | `5` | `1` | Most memories added for one prompt. Pi and Hermes stop at three times `context_limit` (15), so raise that too if you want more. |
| `context.navigation_inject_limit` | `8` | `2` | The same for a prompt about a place in the code: any prompt with a word such as `where`, `file`, `path`, `module` or `hook`. These memories also list the file paths they mention. |
| `context.snippet_chars` | `600` | `180` | Characters shown of each of these memories, and of each `Hits` or `Does not hit` text of a [map card](COMMANDS.md#repo-maps). The session summary grows with it too. |
| `context.preflight.{code,memory,docs}` | `10 / 5 / 3` | `3 / 2 / 1` | Symbols, memories and docs listed for a [coding prompt](COMMANDS.md#preflight-results) in an indexed repo (Pi and Claude Code). |
| `context.search_max_rows` | `200` | `50` | Most candidates a memory search fetches before it ranks them. |
| `context.window` | `0` (unknown) | — | The model's context window in tokens, for hosts that cannot report it. |

**Scaling with the model's window.** With a known window, `token_budget` becomes 5%
of it (window / 20), at most the value set here and at least the floor. The other
limits shrink by the same ratio, down to their own floor. With the defaults,
everything has its full size from 160,000 tokens up, 80% of it at 128,000, and its
floor at 10,000 or less. An unknown window scales nothing. The ratio comes from
`token_budget`, so setting that above 5% of the window lowers all other limits:
`20000` on a 200,000 token window halves them.

Pi's hooks know the active model's window, and that value wins. Claude Code, Hermes,
MCP and the LaPis tools in Pi do not know it: declare it for them when it is below
160,000 tokens. With the defaults, a larger one changes nothing.

```jsonc
{ "context": { "window": 32000 } }
```

**Small-window profile.** To use small limits whatever the window, set them
yourself:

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

**Project brief (`context.brief`).** An overview of the project's memory at the
start of a session, and again after the conversation was compacted. Pi adds it to the
first prompt, on top of `max_injected_chars`. Claude Code gets it at the session
start, within its 9,500 characters, so it is shorter there. Hermes never gets one.
Its size is 1.5% of the model's window, up to the ceiling below, or 3,000 tokens when
the window is unknown. Windows under about 33,000 tokens get none.

| Value | Content | Ceiling |
| --- | --- | --- |
| `off` (default) | No brief. Claude Code starts with up to three of the most used memories, Pi with those that match the first prompt. | — |
| `index` | The last session's summary, then one line per memory: id, type and title. The model opens what it needs with `memory-get`. | 5,000 tokens |
| `full` | The same, with decisions and architecture notes in full before the titles. | 15,000 tokens (reached at 1M; 3,000 at 200k) |

Memories are ranked by type, decisions and architecture notes first. Within a type
the newest come first, and those whose linked code has changed come last. Session
logs and unreviewed auto-captures are left out.

It is off because its benefit is not proven: over 45 benchmark sessions in Pi the
model kept 65 of 78 earlier project decisions without a brief, 72 with `index` and
77 with `full`, and neither gap passed the rule fixed beforehand
([results](benchmarks/2026-12-31-session-brief.md)). Neither cost extra tokens. To
try a brief in Pi on a 1M window, start with `full`; smaller windows were not
tested. In Claude Code leave it off, whatever the model's window: of that project's
194 memories its character limit leaves room for 41 with `full`, only 6 of them
written out, or for 100 titles with `index`. Ask for the overview when you need it
instead: `memory-load-context` without a topic returns it, also when the brief is
off.

Titles decide what the model opens: a title that states the decision ("a limit
above 500 is an error") helps more than one that names the topic ("limits").

**After the conversation was compacted**, Pi and Claude Code give the session its
own summary back, in at most a quarter of `token_budget`. When the brief is on, the
summary opens the brief instead.

### Output compression (`output_compression.*`)

In Pi, LaPis shortens long output of the `bash` tool before the model reads it; [Token Saver](COMMANDS.md#token-saver) lists what is kept. Claude Code and Hermes output is never changed, and `lapis run` ignores these settings.

- `enabled` (`true`): `false` turns it off.
- `mode` (`auto`): `off` turns it off too. `auto` leaves an output alone when the model's window is at least 200,000 tokens and the output is under 1% of it: about 8,000 characters at 200k, 40,000 at 1M. `aggressive` ignores the window. `LAPIS_OUTPUT_COMPRESSION_MODE` overrides `output_compression.mode`.
- `min_chars` (`2000`): shorter outputs are left alone, in every mode.
- `min_savings_percent` (`30`): so are outputs that would shrink by less than this.

Before it shortens anything, LaPis writes the text it got from Pi to `spill/<hash>.txt` next to the database (`~/.pi/memory/spill/` by default). The shortened output names that file and its line count. When Pi had already cut a very long output, the end of the file names Pi's own complete log. If the file can't be written, the output stays as it was. When a Pi session starts, files that were not written again for 7 days are deleted.

### Lifecycle cadence (`dream.*`, `checkpoint.*`, `retention.*`)

| Key | Default | Meaning |
| --- | --- | --- |
| `dream.first_turn` | `50` | Turn of a session at which the [Dream Cycle](DREAM_CYCLE.md) first runs. Pi counts model replies, Claude Code finished answers. |
| `dream.every_n_turns` | `50` | Turns between further runs in the same session. |
| `dream.session_end_min_turns` | `10` | A session with at least this many turns and no run yet gets one when it ends. |
| `checkpoint.interval` | `25` | Turns between progress checkpoints in Pi and Claude Code. A checkpoint is a `progress` memory with the files edited last. |
| `checkpoint.edit_trigger` | `5` | Newly edited files that trigger a checkpoint before the interval is over. |
| `retention.session_summaries` | `10` | Session summaries kept per project. Older ones are soft-deleted, and gone for good 30 days later. |
| `retention.prompts` | `50` | Prompts kept per project. Only the `save-prompt` command stores prompts. |
| `retention.sessions` | `25` | Session records kept per project. Open sessions stay. |

A `dream.*` or `checkpoint.*` value of `0` or less means the default. To stop the automatic Dream Cycle, set `dream.first_turn` and `dream.session_end_min_turns` to a number no session reaches. A `retention.*` value of `0` in the config file keeps none.

### Index quality (`symbol_body_lines`, `search.*`)

How much of each symbol the [code index](code-indexing.md) keeps as a preview, and how much searches return.

| Key | Default | Meaning |
| --- | --- | --- |
| `symbol_body_lines` | `50` | Lines of a function, method, class or type that go into its preview. The first line and blank lines don't count. `search-code` searches the preview and shows it. |
| `symbol_body_bytes` | `8192` | Most characters in a preview. Also the most that `dupes` compares of one body. |
| `search.content_chars` | `1200` | Characters of a memory in a `memory-search` hit, and of a section in a doc search with `content` on. |
| `search.fts_terms` | `8` | Words kept from a query in memory and doc search. Hits with all of them come first. |
| `search.candidate_multiplier` | `6` | Code search fetches this many times the results you asked for, ranks them and returns the best. |
| `search.body_match_lines` | `50` | Matching lines returned per symbol when code search finds your text inside its body. |
| `search.body_match_chars` | `400` | Characters returned of each of these lines. |
| `search.body_scan_files` | `300` | Most files with your text that one code search goes through. |
| `search.outline_files` | `100` | Files listed when `outline` gets a folder. |

The preview is written when a file is indexed, so a new `symbol_body_*` value needs a full reindex: `lapis reindex-repo --repo <name> --mode full`. The `memory-code` tool can't ask for `--mode full`; an agent calls `index-repo` with the repo's path and name instead. All `search.*` values apply at once.

For a model with a small context window, `{ "symbol_body_lines": 5 }` keeps code search results short.

### Setting reference

Settings with a section of their own above or below are only linked here.

| Key | Default | Purpose |
| --- | --- | --- |
| `db_path` | `~/.pi/memory/memory.db` | The SQLite database. See [Database and files](CONFIGURATION.md#database-and-files). |
| `busy_timeout_ms` | `30000` | How long a command waits, in milliseconds, while another process is writing to the database. |
| `busy_retry_max` | `5` | Extra tries after "database is locked", with a pause that starts at 100 ms and doubles. They stop once `busy_timeout_ms` has passed. |
| `wal_autocheckpoint` | `1000` | Pages SQLite collects in `memory.db-wal` before it merges them into `memory.db`. |
| `compact_every_n_sessions` | `5` | At the end of every Nth session, counted over all projects, LaPis also tidies the search index and gives unused space back to the disk (only when at least 10% of the file is unused). |
| `dedup.warning_threshold` | `0.6` | How alike two titles may be, from 0 to 1, before `save` reports a possible duplicate and saves nothing. See [Duplicates](COMMANDS.md#duplicates). |
| `ranking.*` | see above | Weights in the order of `search` results: text match (`fts_relevance`), age (`recency`), trust (`trust`) and how often a memory was used before (`recall`). Only their ratio counts, so they need not add up to 1. See [How search works](COMMANDS.md#how-search-works). |
| `context_limit` | `5` | Memories the `context` command returns without `--limit`; up to three times as many when it gets a token budget. Pi and Hermes use it for the lookup before each prompt. How many of those the agent sees is `context.prompt_inject_limit`. |
| `context.*` | see above | How much LaPis adds to the agent's context. See [Context budget](CONFIGURATION.md#context-budget-context). |
| `search.*`, `symbol_body_lines`, `symbol_body_bytes` | see above | How much text searches return and the code index keeps. See [Index quality](CONFIGURATION.md#index-quality-symbol_body_lines-search). |
| `async_index_file_threshold` | `500` | From this many files on, `index-repo` works in the background and returns a job ID. See [`code-indexing.md`](code-indexing.md). |
| `auto_index.enabled` | `true` | Claude Code only: index a git repo that has no index yet in the background, and refresh the code and doc index at each session start. See [Auto-indexing](CLAUDE_CODE.md#auto-indexing). |
| `dream.*`, `checkpoint.*`, `retention.*` | see above | Cleanup, progress notes and kept history. See [Lifecycle cadence](CONFIGURATION.md#lifecycle-cadence-dream-checkpoint-retention). |
| `tool_guardrails.enabled` | `false` | Pi, Claude Code and Hermes: block whole-file reads of code and broad `grep`/`find` searches, and point the agent to `memory-code` instead. Off by itself in a repo whose index holds no files. |
| `output_compression.*` | see above | Pi only: shorten long shell output. See [Output compression](CONFIGURATION.md#output-compression-output_compression). |
| `verification.enabled` | `true` | Record the results of `tsc`, ESLint, Vitest, Jest and pytest when the agent runs them, and show it the latest ones. See [Check results](COMMANDS.md#check-results-everyday-projects). |
| `verification.gate` | `true` | Pi and Claude Code: send the agent back when it wants to finish with new failures or unchecked edits. Needs `verification.enabled`. |
| `verification.gate_max_blocks` | `3` | How often the gate may do that per session. `0` means never. |
| `verification.gate_max_listed` | `25` | Files per checker, and new failures, listed in the gate's message. |
| `verification.gate_max_checks_shown` | `10` | Failing checks shown per run in the results the agent sees. |
| `verification.gate_max_line` | `400` | Characters per line in those results. |
| `verification.max_output_chars` | `4194304` | Characters of check output LaPis reads. Of longer output it reads the end. |
| `http_api_key` | `null` | API key of `lapis serve`. See [HTTP Server Configuration](CONFIGURATION.md#http-server-configuration). |
| `judgment.*` | off | Optional judgments by a remote model. See [Semantic Judgments](CONFIGURATION.md#semantic-judgments-optional). |
| `tier_config_path` | `~/.pi/memory/tier.jsonc` | Deprecated, see the next section. |

## Tool Tier Configuration (deprecated)

Tool tiers no longer do anything. No command is hidden or refused, whatever `~/.pi/memory/tier.jsonc` says, and `session-start` no longer returns a list of `available_commands`. The file only sets the `tool_tier` text in the output of `session-start` (`full` without a readable file). You can delete the file and the `tier_config_path` setting.

## Semantic Judgments (optional)

LaPis can ask a remote decision model for a second opinion, for example on the order of search results. This is **off by default**. While it is on, parts of your memories, prompts and assistant messages go to the provider. [`JUDGMENT.md`](JUDGMENT.md) says what is sent, what each setting does and how to switch it off again. The `judgment` block with its defaults:

```jsonc
{
  "judgment": {
    "provider": "heuristic", // "decision" switches it on; "heuristic" and "off" keep it off
    "local_only": false, // true: no requests, whatever the provider
    "disables": {}, // switch off single surfaces, e.g. { "dream": true }
    "surface_timeout_ms": 2000, // longest wait per request
    "prompt_filter_timeout_ms": 2000, // the same for the context surface
    "prompt_filter_only_over_budget": true, // Claude Code: ask only when the candidates exceed the context budget
    "prompt_filter_threshold": 0.25, // Claude Code: keep a candidate with at least this probability
    "breaker_threshold": 3, // failures in a row after which Pi's auto-save stops asking
    "breaker_cooldown_ms": 60000, // how long it stops asking
    "timeout_ms": 5000, // only for scripts/judgment-usability.js
    "max_retries": 2, // not read
    "confident_threshold": 0.6 // not read
  }
}
```

The key for the provider comes from the environment variable `LIQUID_API_KEY`, never from this file. Without the key nothing is sent.

## Environment Variables

Set a variable in your shell for the `lapis` command, and in the environment of the agent for hooks and the Pi extension. For the MCP server, see [`MCP.md`](MCP.md#quick-start). Restart the agent after a change.

Where the Default column names a setting, the variable replaces that setting. Switches (`LAPIS_AUTO_INDEX`, `LAPIS_GUARDRAILS`, `LAPIS_VERIFICATION`, `LAPIS_VERIFY_GATE`) are off with `0`, `false`, `off` or `no`, and on with anything else. Numbers must be positive and whole; zero, negative numbers and words are ignored.

| Variable | Default | Purpose |
| --- | --- | --- |
| `LAPIS_HOME` | your home folder (`HOME` or `USERPROFILE`) | The folder that contains `.pi/memory/`. It moves everything that LaPis keeps there: the config file, the database (unless `db_path` is set), session files and logs; `~` in the config file then means this folder. The agents' own folders (`~/.claude`, `~/.hermes`) follow `HOME`. Set it for every program that uses LaPis, or they work on different databases. See [What Gets Stored](CONFIGURATION.md#what-gets-stored). |
| `LAPIS_PROJECT_KEY` | (from the folder) | One fixed project name, in lower case, for all memories in Claude Code, Hermes, MCP and Pi. Inside an indexed repo, Pi drops it at the first prompt and uses the repo's name. Commands take `--project` instead. How the name is found without it: [Project detection](MCP.md#project-detection). |
| `LAPIS_CONTEXT_BRIEF`, `LAPIS_CONTEXT_WINDOW`, `LAPIS_CONTEXT_MAX_INJECTED_CHARS`, `LAPIS_CONTEXT_TOKEN_BUDGET`, `LAPIS_CONTEXT_PROMPT_INJECT_LIMIT`, `LAPIS_CONTEXT_NAVIGATION_INJECT_LIMIT`, `LAPIS_CONTEXT_SNIPPET_CHARS`, `LAPIS_CONTEXT_SEARCH_MAX_ROWS`, `LAPIS_CONTEXT_PREFLIGHT_CODE`, `LAPIS_CONTEXT_PREFLIGHT_MEMORY`, `LAPIS_CONTEXT_PREFLIGHT_DOCS` | `context.*` | How much LaPis adds to the agent's context. See [Context budget](CONFIGURATION.md#context-budget-context). |
| `LAPIS_SEARCH_CONTENT_CHARS`, `LAPIS_SEARCH_FTS_TERMS`, `LAPIS_SEARCH_CANDIDATE_MULTIPLIER`, `LAPIS_SEARCH_BODY_MATCH_LINES`, `LAPIS_SEARCH_BODY_MATCH_CHARS`, `LAPIS_SEARCH_OUTLINE_FILES` | `search.*` | How much text searches return. `search.body_scan_files` has no variable. See [Index quality](CONFIGURATION.md#index-quality-symbol_body_lines-search). |
| `LAPIS_SYMBOL_BODY_LINES`, `LAPIS_SYMBOL_BODY_BYTES` | `symbol_body_lines`, `symbol_body_bytes` | Size of the code previews in the index; needs a reindex. See [Index quality](CONFIGURATION.md#index-quality-symbol_body_lines-search). |
| `LAPIS_DREAM_FIRST_TURN`, `LAPIS_DREAM_EVERY_N_TURNS`, `LAPIS_DREAM_SESSION_END_MIN_TURNS`, `LAPIS_CHECKPOINT_INTERVAL`, `LAPIS_CHECKPOINT_EDIT_TRIGGER` | `dream.*`, `checkpoint.*` | When cleanup and progress notes run. See [Lifecycle cadence](CONFIGURATION.md#lifecycle-cadence-dream-checkpoint-retention). |
| `LAPIS_RETENTION_SESSION_SUMMARIES`, `LAPIS_RETENTION_PROMPTS`, `LAPIS_RETENTION_SESSIONS` | `retention.*` | History kept per project. See [Lifecycle cadence](CONFIGURATION.md#lifecycle-cadence-dream-checkpoint-retention). |
| `LAPIS_OUTPUT_COMPRESSION_MODE` | `output_compression.mode` | `off`, `auto` or `aggressive`. See [Output compression](CONFIGURATION.md#output-compression-output_compression). |
| `LAPIS_GUARDRAILS` | `tool_guardrails.enabled` | Switch for the read and search guardrails. See [Setting reference](CONFIGURATION.md#setting-reference). |
| `LAPIS_VERIFICATION`, `LAPIS_VERIFY_GATE`, `LAPIS_VERIFY_MAX_OUTPUT_CHARS` | `verification.enabled`, `verification.gate`, `verification.max_output_chars` | Recording of check results, the check gate, and how much output is read. See [Setting reference](CONFIGURATION.md#setting-reference). |
| `LAPIS_AUTO_INDEX` | `auto_index.enabled` | Switch for background indexing in Claude Code. See [Auto-indexing](CLAUDE_CODE.md#auto-indexing). |
| `LAPIS_ASYNC_INDEX_THRESHOLD` | `async_index_file_threshold` | File count from which `index-repo` works in the background. See [`code-indexing.md`](code-indexing.md). |
| `LAPIS_INDEX_ALLOW_NON_GIT` | (unset) | `1` allows indexing a folder without `.git`. See [`code-indexing.md`](code-indexing.md). |
| `LAPIS_DECISIONMCP_URL`, `LAPIS_DECISIONMCP_ENABLED`, `LAPIS_DECISIONMCP_TIMEOUT_MS` | `http://127.0.0.1:8765`, `true`, `5000` | The DecisionMCP service that `save-classified` asks: address, switch, and time limit in milliseconds. See [Classified saves](COMMANDS.md#classified-saves). |
| `LAPIS_HTTP_API_KEY` | `http_api_key` | API key of `lapis serve`, also used by hooks that call it. See [HTTP Server Configuration](CONFIGURATION.md#http-server-configuration). |
| `CLAUDE_PROJECT_DIR`, `LAPIS_SESSION_TTL_HOURS`, `LAPIS_HOOK_AUTODAEMON`, `LAPIS_DAEMON_URL`, `LAPIS_DAEMON_LOCKFILE`, `LAPIS_REPO_SNAPSHOT_TTL_MS` | see the link | Project folder, session files, daemon and project cache of the hooks. See [Claude Code bridge configuration](CONFIGURATION.md#claude-code-bridge-configuration). |
| `HERMES_HOME` | `~/.hermes` | Where `lapis hermes` finds the Hermes config. See [`HERMES.md`](HERMES.md). |
| `LAPIS_JUDGE_PROVIDER`, `LAPIS_JUDGE_LOCAL_ONLY`, `LAPIS_JUDGE_DISABLE_<SURFACE>`, `LAPIS_JUDGE_TIMEOUT_MS`, `LAPIS_JUDGE_SURFACE_TIMEOUT_MS`, `LAPIS_JUDGE_MAX_RETRIES`, `LAPIS_JUDGE_ENDPOINT`, `LAPIS_JUDGE_MODEL`, `LAPIS_JUDGE_LOG`, `LIQUID_API_KEY` | off | Optional judgments by a remote model. See [`JUDGMENT.md`](JUDGMENT.md#settings). |
| `DECISION_ENABLED`, `DECISION_DRY_RUN`, `DECISION_ENDPOINT`, `DECISION_MODEL`, `DECISION_TIMEOUT_MS`, `DECISION_MAX_RETRIES` | off | Pi's optional model check after a compaction. See [`JUDGMENT.md`](JUDGMENT.md#check-after-a-compaction-pi). |

## HTTP Server Configuration

The address and port of the HTTP server are flags of [`lapis serve`](COMMANDS.md#http-server). Its only setting is the API key. The first one set wins:

1. Flag: `--api-key KEY`
2. Environment variable: `LAPIS_HTTP_API_KEY`
3. Config file: `http_api_key` in `~/.pi/memory/config.jsonc` (default `null`, no key)

The server reads the key once, at start.

The Claude Code daemon has no `--api-key` flag. The daemon and the hooks that call it each read the key from the variable or the config file, so give both the same one.

What a key changes, and what a server without one refuses: [Access Control](API.md#access-control).

## Claude Code bridge configuration

The hooks follow the same `config.jsonc` and [variables](CONFIGURATION.md#environment-variables) as every other host, such as `LAPIS_AUTO_INDEX`, `LAPIS_GUARDRAILS`, `LAPIS_VERIFY_GATE` and `LAPIS_PROJECT_KEY`. These are extra, and all optional. Hooks inherit the environment that `claude` was started in.

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLAUDE_PROJECT_DIR` | set by Claude Code | The project folder. LaPis uses it instead of the working folder to find the project and its index. The MCP server and the Hermes hooks read it too. |
| `LAPIS_SESSION_TTL_HOURS` | `24` | A session start deletes [session state files](CLAUDE_CODE.md#session-state-files) that were not written for this many hours. Also the default age for `lapis claude-code gc`. |
| `LAPIS_HOOK_AUTODAEMON` | (unset) | `1` or `true`: a hook that finds no [daemon](CLAUDE_CODE.md#daemon) starts one on `127.0.0.1:9100`. |
| `LAPIS_DAEMON_URL` | (from the lockfile) | Send the hooks' work to this LaPis server, e.g. `http://127.0.0.1:9100`. For another machine the address must start with `https://`, because prompts, memories and the API key go there; with a plain `http://` address the hooks do nothing. `lapis serve` itself only speaks `http`: put an HTTPS proxy in front of it, or use an SSH tunnel to `127.0.0.1`. |
| `LAPIS_DAEMON_LOCKFILE` | `~/.pi/memory/claude-daemon.json` | Where the running daemon is recorded. |
| `LAPIS_REPO_SNAPSHOT_TTL_MS` | `300000` | How long, in milliseconds, LaPis reuses the list of indexed repos and projects in `repos-snapshot.json`, so that a hook need not open the database for it. `0` turns that file off. |

## What Gets Stored

LaPis keeps its data on your machine, in the files below. Nothing is encrypted, but only your account can open the folder `~/.pi/memory/` and the database, wherever `db_path` puts it. A folder that you chose with `db_path` keeps its permissions, and on Windows LaPis changes none. LaPis sends text elsewhere only if you turn on [judgments](JUDGMENT.md), or point `save-classified` or `LAPIS_DAEMON_URL` at another machine. Memories that it adds to a conversation go to that agent's model provider, like the rest of the prompt.

### In the database

`db_path`, by default `~/.pi/memory/memory.db`. Two side files, `-wal` and `-shm`, can sit next to it. They hold the latest writes: see [Database and files](CONFIGURATION.md#database-and-files).

| What | Contents | Kept |
| --- | --- | --- |
| Saved memories | Title, text, type, project and dates. Each edit also keeps the old and the new text. | Until you or the [Dream Cycle](DREAM_CYCLE.md) delete them, plus 30 days. An expired memory goes at the next cleanup. |
| Detected decisions (Pi, Claude Code) | The first 300 characters of a reply that reads like a decision, fix or discovery, titled with its last line. | 7 days. |
| Session summaries (Pi, Claude Code) | The first prompt and the last reply (up to 1,800 characters each), the first sentence of other prompts, paths of changed files, and the gist of the memories saved. | The newest 10 per project (`retention.session_summaries`); older ones 30 more days. |
| Checkpoints (Pi, Claude Code) | Names of the ten files edited last, counts and audit messages. | At least 7 days; then the Dream Cycle deletes those that nobody used. |
| Sessions | Project, start, end and number of memories. | The newest 25 per project (`retention.sessions`). |
| Search history | The words searched for, the memories found, and whether they were used. | As long as the memory. |
| Prompts | Only what a script passes to `lapis save-prompt`. | The newest 50 per project (`retention.prompts`). |
| Code index | The full text of every indexed source, JSON, YAML, HTML, CSS and SQL file, and what LaPis derives from it and from git: symbols, calls, change counts, links to memories, audits. | Until you remove the repo. |
| Doc index | The full text of every indexed Markdown and HTML file. | Until you remove the repo. |
| Check results (Pi, Claude Code) | File paths and messages from the type checkers, linters and tests that the agent ran, and prover reports stored with `verify-ingest`. | The newest 20 runs per tool and git work tree. |
| Shell commands | The full command line and a one-line summary of the output, for commands run with `lapis run` or shortened by Pi's output compression. | Until `lapis token-saver-clear`. |
| HTTP server data | Missions, todos, costs and the like, and any value a client stores under `/settings/:key`, in plain text. | No limit. |

Claude Code builds both indexes by itself for the git repo you work in ([`auto_index.enabled`](CLAUDE_CODE.md#auto-indexing)). The code index leaves out files listed in `.gitignore` or `.memorycodeignore`, private keys, environment files, and JSON and YAML files that are named after the secrets in them, such as `credentials.json`; it does not read `.git/info/exclude` or your global ignore file. The doc index leaves out what git ignores, so a doc that git already tracks stays in even if `.gitignore` lists it. A password in any other indexed file is stored with it.

### In other files

These sit in `~/.pi/memory/`. `spill/`, `repos-snapshot.json` and `judgment.log` follow the database when you move it.

| File | Contents | Kept |
| --- | --- | --- |
| `spill/<hash>.txt` | Pi: the output of a shell command as Pi returned it, before output compression shortened it. | 7 days; removed when a Pi session starts. |
| `claude-sessions/<id>.json` | Claude Code: paths of files edited or looked up, memories saved and searches made in the running session. After its end, only hashes of the text it was shown. | 24 hours (`LAPIS_SESSION_TTL_HOURS`); removed when a session starts. |
| `hermes-sessions/<id>.json` | Hermes: the number of the LaPis session. | No limit. |
| `auto-index/` | Claude Code: the path of each repo indexed in the background, and the indexer's log. | No limit. |
| `repos-snapshot.json` | A cache with the names and paths of indexed repos and the names of projects. | Overwritten as you work. |
| `judgment.log` | With judgments on: memory IDs and scores for each request, no text. | No limit. |
| `claude-daemon.json` | Address and process ID of the Claude Code daemon. | While the daemon runs. |

`LAPIS_HOME` moves this folder. The installers also edit the agents' own settings; [`CLAUDE_CODE.md`](CLAUDE_CODE.md) and [`HERMES.md`](HERMES.md) say which.

### Removing data

| To remove | Do this |
| --- | --- |
| A memory | `lapis delete --id ID --hard`. The summary of its session may quote it: `lapis search --query TEXT --type session_summary` finds that one. |
| A repo's index | `lapis remove-code-repo --repo NAME` and `lapis remove-doc-repo --repo NAME`. Claude Code indexes the repo again unless `auto_index.enabled` is `false`. |
| One file from the code index | Add it to `.gitignore` or `.memorycodeignore` in the repo, then run `lapis reindex-repo --repo NAME`. |
| One doc from the doc index | Stop tracking it with `git rm --cached FILE`, which also removes it from the repo for everyone else, add it to `.gitignore`, then run `lapis reindex-docs --repo NAME`. |
| Shell command history | `lapis token-saver-clear`. |
| Everything | Uninstall LaPis from your agents first, or the next session creates the folder again and Claude Code stores your project again. Then quit the agents, run `lapis claude-code stop` and delete `~/.pi/memory/`, and the database file if you moved it. Your `config.jsonc` is in that folder too. If LaPis 1.4.0 or older set up your Hermes, there is a second database: see [`HERMES.md`](HERMES.md#lapis_home). |

No command deletes all memories of one project. Removed text can stay readable inside the database file until SQLite rewrites it. To force that for a memory, quit your agents, stop the daemon if you use it, and run `lapis compact` twice: the first run leaves single words behind. After removing a repo or a file, words stay in the search indexes however often you run it. This clears them:

```bash
sqlite3 ~/.pi/memory/memory.db "INSERT INTO code_symbols_fts(code_symbols_fts) VALUES('optimize'); INSERT INTO doc_sections_fts(doc_sections_fts) VALUES('optimize'); VACUUM;"
```

## Glossary

- **Memory**, also called observation: one saved note with a title, a text and a type.
- **Host**: the program that LaPis works in, such as Pi, Claude Code or Hermes.
- **Hook**: code that the host runs by itself at a fixed moment, such as the start of a session. LaPis uses hooks to show memories to the model and to save new ones.
- **Context window**: how much text a model can take in at once, in tokens.
- **Compaction**: when a conversation outgrows the context window, the host replaces its older part with a summary. The `lapis compact` command is something else: it tidies the database.
- **Check gate**: LaPis sends the agent back when it stops with new failures or unchecked edits. See [Check results](COMMANDS.md#check-results-everyday-projects).
- **Trust**: a number from 0 to 1 that falls when the code a memory is linked to changes. See [Symbol Links and Trust](COMMANDS.md#symbol-links-and-trust).
- **Dream Cycle**: the automatic cleanup of outdated memories. See [`DREAM_CYCLE.md`](DREAM_CYCLE.md).

## See Also

- [`COMMANDS.md`](COMMANDS.md): every command and its options
- [`PI.md`](PI.md), [`CLAUDE_CODE.md`](CLAUDE_CODE.md), [`HERMES.md`](HERMES.md), [`MCP.md`](MCP.md): setup for each agent
- [`INDEX.md`](INDEX.md): all documentation
