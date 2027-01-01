# LaPis Commands

[Coding agents](INDEX.md#integration-transports) use these commands through their LaPis tools and hooks. Run them yourself to look into the memory store, in scripts and in CI.

```bash
lapis <command> [--option value ...]
```

`npm install -g @genegulanesjr/lapis` installs `lapis`. Without installing it, run `npx -y @genegulanesjr/lapis <command>`; in a checkout, `node memory-store.js <command>`. `lapis-cc`, `lapis-mcp` and `memory-store` are other names for the same program.

`lapis --help` lists the commands, and `lapis <command> --help` shows the main options of one. Where it differs from the tables here, the tables are right. `serve`, `mcp`, `claude-code` and `hermes` have no such help: see their sections below.

**Options**

- `--name value` and `--name=value` mean the same. Use `=` for a value that starts with `--`.
- A switch works alone (`--refresh`) and with the word `true` (`--refresh true`). An option that LaPis doesn't know may be ignored without a message.
- `--project` is the name that memories are filed under. Memory commands don't derive it from the folder: without it, `save` files a memory under no project, and an agent that works in a project normally doesn't get to see it.
- `--repo` is the name that a repo or a docs folder was indexed under.

**Output**

- The result is JSON on stdout. The [analysis commands](COMMANDS.md#code-analysis) wrap it in `_meta` and `data`.
- An error goes to stderr with exit code 1, normally as `{"error": "…"}`. Notices and warnings go to stderr too.
- Exit code 0 only means that the command ran. `save` also ends with 0 when it finds a possible duplicate and saves nothing, so read the result.
- `run` ends with the exit code of the command it ran, and `verify-scan` with 1 when the scan fails.

## Observations and Search

An observation is one saved memory: a title, a text, a type, a project, a scope and an optional topic key.

| Command | Purpose |
| --- | --- |
| `save --title T --content C [--type TYPE] [--project NAME] [--scope project\|personal] [--topic-key KEY] [--expires-in DUR] [--session-id ID] [--force]` | Save a memory. Defaults: type `manual`, scope `project`, no project, the latest session. If a memory with a similar title exists, nothing is saved: see [Duplicates](#duplicates). |
| `save-classified --title T --content C [--classification auto\|guard\|moderate\|triage\|email] [--on-injection refuse\|save_as_security_block] [--type TYPE] [--project NAME] [--scope project\|personal] [--topic-key KEY] [--expires-in DUR] [--force]` | Let a DecisionMCP service judge the text, then save it. Without that service it saves unchecked, with a warning: see [Classified saves](#classified-saves). |
| `update --id ID [--title T] [--content C] [--type TYPE] [--project NAME] [--scope project\|personal] [--topic-key KEY] [--expires-in DUR] [--expires-at TIME] [--clear-expiry] [--current-project NAME] [--allow-cross-project]` | Change the given fields of a memory in place. The edit history keeps the old title, text, type, scope and expiry. |
| `delete --id ID [--hard] [--current-project NAME] [--allow-cross-project]` | Hide a memory from search and context. `get` still shows it until a cleanup purges it after 30 days, but no command restores it. `--hard` removes it and its history from LaPis at once, but the text stays readable in the file `memory.db` until the next `lapis compact`. If it held a password or a key, run that right away, and change the password or key too. |
| `get --id ID[,ID…] [--full-history true] [--session-id ID] [--current-project NAME] [--allow-cross-project]` | Show a memory in full, with edit history, relations and linked code. Several IDs return `{ memories, errors }`. Old values are cut to 200 characters unless you pass `--full-history true`; `--session-id` records that the memory was useful. |
| `search --query TEXT [--project NAME] [--type TYPE] [--scope project\|personal] [--limit N] [--session-id ID] [--include-code]` | Find memories by their words, 10 by default, in all projects unless you name one. See [How search works](#how-search-works). |
| `context [--project NAME] [--query TEXT] [--topic-key KEY] [--limit N] [--token-budget N] [--truncate-chars N] [--context-window N] [--deep] [--all-projects]` | Load a project's memories (5 by default, `context_limit`), its last 5 sessions and 3 personal memories. `--query` picks memories that contain any of its words and adds up to 3 from other projects and matches topic keys too; `--topic-key` only decides between memories that were recalled equally often. Without `--project`, or with `--all-projects`, it ignores the query and lists the most recalled memories of every project. |
| `brief --project NAME [--style index\|full\|handoff] [--token-budget N] [--session-id ID]` | The last session's summary plus the project's memories, most useful first, cut to a token budget (`context.token_budget` by default). `index` (default) lists titles, `full` also gives decisions and architecture notes in full, `handoff` returns only the summary of `--session-id`. |
| `timeline --id ID [--before N] [--after N]` | List the memories whose IDs lie around this one, 5 on each side by default. IDs follow the order of saving and run across all projects. |
| `check-dup --title T --type TYPE [--project NAME] [--topic-key KEY]` | Run the duplicate check of `save` without saving. Without `--type` it never finds anything. |
| `mark-dup --source KEEP --target DROP [--confidence N]` | Keep the memory with the ID `KEEP`, hide `DROP` as `delete` does, and link the two as duplicates (confidence 0.9 by default). |
| `suggest-topic-key [--title T] [--content C]` | Turn the title, or else the text, into a topic key: `Fix: N+1 in /api/users` becomes `fix-n-1-in-api-users`. |
| `stats` | Count memories, stored prompts, sessions and links to code. |
| `log-negative-recall --entries JSON` | Record search hits that nobody opened, which lowers their rank. `JSON` is a list such as `[{"memoryId": 1, "sessionId": 2, "query": "wal mode"}]`. Pi and Claude Code do this on their own. |

Options that several commands share:

- `--type` is free text. LaPis gives extra weight to `decision`, `architecture`, `bugfix`, `pattern`, `preference` and `config`; `discovery` and `learning` are the other usual ones.
- `--scope personal` makes a memory show up in every project.
- `--topic-key` groups memories; it replaces nothing. The [Dream Cycle](DREAM_CYCLE.md) merges three or more memories of one project that share a key.
- `--expires-in` takes hours, days, weeks or months of 30 days: `12h`, `7d`, `2w`, `1m`. `--expires-at` takes a UTC time as `YYYY-MM-DD HH:MM:SS` and does not check it: another format can count as expired already. An expired memory is gone from search and context, and the next cleanup (session end, `compact` or `dream`) deletes it for good.
- `--project` ignores upper and lower case in `search`, but not in `context`, `brief` and the duplicate check.
- `--current-project` makes `get`, `update` and `delete` refuse a memory of another project, unless it is personal or you add `--allow-cross-project`. The MCP tools always set it.
- With `--token-budget`, `context` looks at up to three times `--limit` memories and shortens texts to fit. `--truncate-chars` sets how short; `--context-window` derives that from the model's window. `--deep` looks at twice as many memories; the token budget stays the same.

### Duplicates

`save` compares the new title with all memories of the same type and project (of all projects when you give none). When two titles share 60% or more of their three-letter sequences (`dedup.warning_threshold`), nothing is saved. The answer then has `"status": "potential_duplicate"` and up to three `matches`, the most similar first; the exit code is still 0.

`update` the match, or save again with `--force`, which skips the check. LaPis never merges memories on save, and it does not compare their texts.

### How search works

`search` uses the first 8 words of the query that count (`search.fts_terms`): no stop words, nothing shorter than three letters. It looks for them in title, text, type, project and topic key. Words must match whole: `retry` does not find `retries`. Upper and lower case and accents make no difference: `resume` finds `Résumé`. A query that is one piece of Chinese, Japanese or Thai text without spaces goes straight to step 4.

1. Memories with every word come first.
2. If they do not fill `--limit`, memories with more than half of the words follow. They have `partial: true` and a `snippet` instead of `content`. Session logs (`progress`, `accomplished`, `session_summary`) are left out of this group unless `--type` names them.
3. If no memory has every word, memories with any of the words are returned instead, with `content`. The result then says `degraded: "or"`.
4. If that finds nothing either, LaPis looks for the whole query as one piece of text in titles and texts.

Within a group, the best `3 × limit` text matches (200 at most, `context.search_max_rows`) are ordered by a score. It adds up text relevance, freshness (down to 37% after 7 days), trust in the linked code and past usefulness, weighted by `ranking.*`. The sum is multiplied by 1.3 for `decision` and `architecture`, 1.2 for `bugfix`, `pattern` and `preference`, 1.1 for `config`, and 0.7 for `session_summary`. When the query asks for a place (`where`, `file`, `module`, `path` and the like), a title that holds a path counts 1.5 times. With [judgments](JUDGMENT.md) on, the first ten hits are then reordered by relevance.

`content` is cut to 1,200 characters (`search.content_chars`); `get` returns all of it. `--project` also returns personal memories of other projects. `--session-id` records every hit that is not partial as useful, which raises its rank. `--include-code` adds symbols from all indexed repos as `code_results`.

### Classified saves

`save-classified` asks a [DecisionMCP](https://github.com/GeneGulanesJr/DecisionMCP) service, which LaPis neither ships nor starts, at `http://127.0.0.1:8765`. It waits 5 seconds at most; the `LAPIS_DECISIONMCP_*` [variables](CONFIGURATION.md#environment-variables) change that. The `memory-save-classified` tool of Pi and MCP runs this command.

`auto` (default) picks the classifier: `email` when a line near the top is a mail header such as `Subject:`; `triage` for a ticket number, `Status:`, `Priority:` or `Severity:`; `guard` for one paragraph under 800 characters; `moderate` for the rest.

| Classifier | Service judges the text | Service gets the text but gives no verdict |
| --- | --- | --- |
| `guard` | Saved, unless the text looks like a prompt injection. Then it is refused; with `--on-injection save_as_security_block` it is saved as a `bugfix` with topic key `security-blocks`. | Treated like an injection: refused by default. |
| `moderate` | Saved, whatever the verdict. | Saved as a `bugfix` with topic key `moderation-blocks`. The [Dream Cycle](DREAM_CYCLE.md) merges three or more of these in one project. |
| `triage`, `email` | Saved. | Saved, with a `decision_warning`. |

If no service can be reached, or `LAPIS_DECISIONMCP_ENABLED=false` skips it, everything is saved as given, and a `decision_warning` says that the text was not classified and why. The verdict and its confidence are only reported, not stored. Without `--project` the memory goes to a project named `unknown`.

## Passive Capture

Pi and Claude Code save likely decisions, fixes and discoveries from the assistant's replies on their own: see "Automatic saves" for [Pi](PI.md#automatic-saves) and [Claude Code](CLAUDE_CODE.md#automatic-saves). They do not use the commands below, which are there for your own scripts.

| Command | Purpose |
| --- | --- |
| `capture-passive --content TEXT [--project NAME] [--session-id ID]` | Save each list item after a `## Key Learnings:` heading in the text as its own `learning` memory, without a duplicate check. It reads to the end of the text, also below later headings, so pass only that section. The project defaults to that of the current folder. |
| `save-prompt --content TEXT [--project NAME] [--session-id ID]` | Store a user prompt with its session, at most 50 per project (`retention.prompts`). Open a session with `session-start` first, or the next cleanup deletes the prompt. `stats` counts them; no command shows them. |

## Code Indexing

These commands build and search the code index. [`code-indexing.md`](code-indexing.md) explains which files and languages are indexed, when the index is out of date and how background jobs work. Claude Code indexes git repos by itself ([auto-indexing](CLAUDE_CODE.md#auto-indexing)).

| Command | Purpose |
| --- | --- |
| `index-repo --path P [--name X] [--async] [--mode full] [--progress]` | Build the index of the repo in folder `P` from scratch. `X`, by default the folder's name, is what the other commands call it. If another folder has that name, LaPis [picks one](code-indexing.md#names), and the result says which. Read the same page before you choose one yourself: agents file memories under it too. A name that another existing folder uses is refused. With 500 or more files to index (`async_index_file_threshold`), `--async` or `--mode full` it runs as a [background job](code-indexing.md#background-jobs) and returns a job ID. `--progress` prints JSON lines on stderr, but not for a job. |
| `index-repo-async --path P [--name X] [--mode full\|incremental]` | The same, always as a job. `incremental` updates the index that `X` already has. |
| `reindex-repo --repo X [--mode incremental\|full] [--changed-paths LIST] [--progress]` | Bring an index up to date: only files whose content changed are parsed again. `full` [starts from scratch](code-indexing.md#full-and-incremental-runs), and not as a job. `--changed-paths src/a.js,src/b.js` checks only these files and then takes the index as current for the checked-out commit. |
| `health-code-repo --repo X` | Is the index [current](code-indexing.md#when-the-index-is-out-of-date) and complete? Shows `stale`, new or deleted files (`scan.indexed_file_delta`), files that failed (`error`) or gave no symbols (`zero_symbols`), and a `health_score` from 0 to 1. |
| `index-status --job N` | A job's `status` (`running`, `completed`, `error` or `cancelled`), files done, current file and error. |
| `list-index-jobs [--running] [--limit N]` | The 20 newest jobs, or all that are marked as running. A job whose process was killed stays `running`. |
| `cancel-index --job N` | Stop a job, but only one that the same LaPis process started. That makes it useful as an MCP tool. In a shell it prints `false`: stop the command that runs the job instead. |
| `list-code-repos` | All indexed repos with their folder, files and symbols. `indexed_at` is when a repo was first added, `updated_at` when its index last changed. |
| `remove-code-repo --repo X` | Delete the index of a repo. Your files and memories stay. |
| `search-code --query Q [--repo X\|all] [--kind K] [--scope DIR] [--max-results N]` | Find symbols, 20 by default ([how](#searching-code)). `--kind` is a [symbol kind](code-indexing.md#languages), such as `function`. `--scope src/db` keeps one folder. |
| `ranked-code-context --query Q [--repo X\|all] [--kind K] [--token-budget N] [--max-results N]` | The same search with the source of each hit, up to 4,000 tokens; the first hit always comes in full, whatever its length. The source is the indexed one, even if the file has changed. |
| `get-code-source --repo X --symbol A,B [--file F] [--token-budget N]` | Source of one or more symbols, by name or `Class.method`. `stale: true` marks code that changed since it was indexed. What doesn't fit the budget (`context.token_budget`, 8,000) is listed in `omitted`, unknown names in `not_found`. If several symbols share a name you get one and `same_name` lists the others of its kind; `--file` picks one. |
| `get-code-source --repo X --file F --name S` | One symbol of one file, as it was indexed. `F` is absolute or relative to the repo root. |

### Searching code

- One matching word is enough. LaPis looks for words that start like yours in the names, signatures, doc comments and paths of symbols, and in the first 50 lines of their code (`symbol_body_lines`). Symbols that are called and imported a lot rank higher.
- Without `--repo`, or with `--repo all`, it searches every indexed repo. In a single repo it also searches the whole code of every symbol, line by line, for your exact text or an identifier in it such as `full_reports`. These hits have `match: "body"` and take up to half of the list, or more if there is room. If there are more, `note` says how many results to ask for.
- A search by name finds `it` and `test` blocks only with `--kind test`. In a single repo, the exact-text search returns them too.
- An unknown `--repo` gives an empty list, not an error.

## Agent Intelligence

Checks to run around a code change. They read the code index: run `index-repo` first, and `reindex-repo` after editing. For a repo that is not indexed they return an error. None of them calls a model.

| Command | Purpose |
| --- | --- |
| `preflight --task "what to implement" [--repo X] [--project NAME] [--code-limit N] [--memory-limit N] [--doc-limit N]` | Before coding: what already exists for this task. Returns matching code, memories, related files, likely tests, docs, [duplicate warnings, a risk and a recommended action](#preflight-results). The limits default to 12, 8 and 5 and go up to 200; `0` leaves memories or docs out. Without `--repo` it takes the repo around the current folder, or the only indexed one; without `--project`, the memories of that repo. |
| `agent-pack --task "what to implement" [--repo X] [--project NAME] [--code-limit N] [--memory-limit N] [--doc-limit N]` | The same findings as a reading plan: up to 10 files to read first, relevant symbols, past decisions and suggested steps. |
| `dupes --repo X [--threshold 0.65] [--top 20]` | Groups of symbols whose bodies are nearly the same once comments, strings and numbers are ignored. `--threshold` is the similarity from 0 to 1, `--top` the number of groups. Bodies under 40 characters are skipped. |
| `enrich-symbols --repo X` | Derive a purpose, a summary and constraints ("do not …", "never …") for every symbol from its name, signature and comments. `preflight` and `audit-diff` show them. |
| `symbol-meta --symbol-id N` | What `enrich-symbols` stored for one symbol, or `null`. `outline` prints the ids. |
| `audit-diff --repo X --files f1,f2 [--task "description"]` | After editing: [check the symbols in the changed files](#audit-findings) for similar names, missing tests, many callers and stored constraints. `--files` takes paths from the repo root. It checks the first 50; `files_skipped` counts the rest. Run `reindex-repo` first: a path that is not in the index, such as a new file or a typo, counts as checked, with risk `low`. |
| `runtime-ingest --repo X --coverage <path>` | Store how often each function ran, from an Istanbul/NYC JSON report (`coverage-final.json`): `hot` from 1,000 hits, `warm` from 100, else `cold`. Other formats, such as lcov, do not work. Functions link to the index by absolute path and name, so use a report from this checkout. |
| `hot-symbols --repo X [--limit 20]` | Functions stored as hot or warm, most hits first. |
| `cold-symbols --repo X [--limit 20]` | Functions stored as cold, fewest hits first. |
| `blast --repo X --symbol <name>` | One risk level for changing a symbol, from the number of callers up to two steps away: `medium` from 5, `high` from 10, `critical` from 20, one level more when it is hot. Also lists likely tests and up to 10 indexed docs of the repo that mention the symbol (`docs_affected`). Ignore `routes_affected`, a placeholder. For the affected files and symbols use `blast-radius`. |
| `stale-flags --repo X` | Likely leftover switches in the indexed `.js` and `.ts` files: `if (true)`, `if (false)`, checks such as `FEATURE_X === 'enabled'`, and `if (!x)` blocks that start with a comment and have an `else`. It matches text, so comments and strings show up too. |

What `dupes`, `enrich-symbols` and `runtime-ingest` store is lost for every file that is indexed again, so run them again after a reindex. Claude Code reindexes changed files at session start.

### Preflight results

- `duplicate_warnings`: one of the six best code matches has two words of the task in its name or signature (one word, if the task has only one that counts). Go by these, not by `duplicate_risk`, which can be `high` without any warning.
- `structural_duplicates`: up to three groups from the last `dupes` run, whatever the task is.
- `risk` counts matches; it does not judge the change. `high` means five code matches or two duplicate warnings. `medium` means two code matches, four related files, or any duplicate warning or memory. If coverage marks one of the top three files as hot or warm, it goes up one level.
- `recommended_action`: one sentence that names the symbol to extend or to start from, or says that nothing similar was found.

Only the first 500 characters of the task are searched. Pi and Claude Code run a preflight by themselves when a prompt asks for a code change in an indexed repo, with the limits from [`context.preflight`](CONFIGURATION.md#context-budget-context). They go by verbs such as `add`, `fix`, `change`, `move` or `remove`, so "Add a function that loads the config file" gets one. A prompt that only asks something gets none, for example "How do I add a hook?", and a task without such a verb can be missed. Then the agent has to run it.

### Audit findings

`audit-diff` checks every symbol the index has for a file, not only the changed lines. Each finding adds its weight to `risk_score`. `risk` is `medium` from 0.6 and `high` from 0.8, so four untested functions are enough for `high`.

| Finding | Weight | Reported when |
| --- | --- | --- |
| `duplicate_creation` | 0.3 | Another file has a symbol with a similar name. |
| `hot_path_modified` | 0.25 | The symbol has five or more callers, or coverage marks a function in its file as hot or warm. |
| `untested_public_api` | 0.2 | No test file calls the symbol. Constants count too. |
| `constraint_violation` | 0.15 | `enrich-symbols` stored a constraint. LaPis shows it but does not check whether the change breaks it. |
| `existing_service_ignored` | 0.1 | With `--task`: a symbol named after a word of the task is in a file you did not pass. Counted once. |

### Repo maps

Some repos keep a map for agents: short Markdown cards, one per part of the system, that say what a change hits. The `icm-architect` skill uses this layout. LaPis finds such a map by itself and shows the matching cards next to its own analysis. It reads the map from disk each time and never writes to it. Where a card and the source disagree, the source wins.

LaPis looks for:

- **The map**: a top-level folder, or a `map/` folder inside one, that holds `objects/` and `effects/CONTEXT.md`. A top-level `map/` is tried first, then the one in `docs/`.
- **Its cards**: every `.md` file under `objects/`, except `CONTEXT.md` and names that start with `_`. The `entity:` field in the card's YAML header names the file or folder it describes, from the repo root. A file gets the cards for its own path, or else those for the closest folder above it.
- **A folder guide**: the nearest `CONTEXT.md` above the file. It works without a map.

A card is shown with its path, the date it was verified and its first sentence. `Hits` and `Does not hit` come from its `## If you change this` section:

```
- `map/objects/login.md` (verified 2026-12-19): Checks a name and a password and opens a session.
  Hits: the API handlers and the users card.
  Does not hit: checkout.
```

A label after the path warns you about a card:

| Label | Meaning | Set by |
| --- | --- | --- |
| `stub` | Not filled in yet. | `status: stub` |
| `stale` | Its author marked it as out of date. | `status: stale` |
| `leftover` | The part is still there, but no longer the main path. | `universe: leftover` |
| `ghost` | The part is named but not wired. Do not build on it. | `universe: ghost` |
| `its source changed since` | The file or folder was committed again after the commit the card was verified at. | LaPis, when the card names that commit: `commit: 4624c3aa` or `verified: 2026-12-19 @ 4624c3aa` |

Where it appears:

- **`coding-context`**, also as a mode of `memory-code`: the cards and the folder guide for the file. The repo must be indexed, the file need not be.
- **Before an edit**, in Pi and Claude Code: when a prompt asks for a code change in an indexed repo, the injected context holds the cards for the file or symbol it is about. A card is sent once per session.
- **At session start** (in Pi, with the first prompt): one line that names the map's `AGENTS.md`, `CLAUDE.md`, `README.md` or `CONTEXT.md` and its `effects/CONTEXT.md`. Hermes gets that line with every prompt, if it runs in the repo root, but no cards.

## Verification

| Command | Purpose |
| --- | --- |
| `proof-state [--verifier NAME] [--path <dir>]` | Show the latest run of each checker and prover for the git work tree at `--path`: totals, failures and the files changed since. Leaves out a checker that `package.json` no longer names, unless you ask for it with `--verifier`. Also `memory-code` mode `proof-state`. |
| `capture-checks --command <cmd> [--output <text>] [--ok true] [--path <dir>]` | Record a [check result](#check-results-everyday-projects) from a command line and what it printed. The hooks call this. Leave out `--output` when it printed nothing; `--ok true` means it exited with 0. |
| `verify-ingest --report <path> [--format gnatprove\|neutral] [--path <dir>]` | Store [prover results](#prover-results) for the current commit. |
| `verify-scan [--base <ref>] [--path <dir>]` | Look for changes that [bypass a prover](#prover-bypass-scan). Exits with 1 when it finds a serious one. |

`--path` is the current folder by default.

### Check results (everyday projects)

When the agent runs a check in its shell tool, Claude Code and Pi record the result. The agent sees the latest result of each checker with its context, before recalled memories:

```text
### Checks (last runs — hints, not proof; re-run after editing)
- **tsc** (4m ago): ✗ 1 failing: src/math.ts:4 TS2322 Type 'string' is not assignable to type 'number'.
- **vitest** (1h ago): ✓ clean (partial run: 3 of 202 test files; 2 files changed since — re-run to confirm)
  - last full run (2h ago): ✗ 1 failing: test/cart.test.ts test totals > adds tax
```

What is recorded:

- `tsc`, `vue-tsc`, `eslint`, `vitest`, `jest` and `pytest`, by name or through an npm, pnpm, yarn or bun script called `test`, `lint`, `typecheck`, `type-check` or `check` (also `test:unit`). Not `make test`, `pnpm -r test` or `turbo run lint`.
- Their default output, and `pytest -q`. LaPis can't read JSON reporters, or `pytest -qq`, which prints no totals.
- Long output too. Claude Code cuts it after 30,000 characters but saves all of it to a file, and LaPis reads the end of that file (up to 4 MB, `verification.max_output_chars`).
- Only checks in the foreground. A command in the background, or one that Claude Code moved there after its timeout, has no result that LaPis sees.
- ESLint errors, not warnings. Vitest, Jest and pytest are judged by what they print, not by their exit status. An unhandled error in Vitest is a failure. So is too little coverage (Vitest, Jest, pytest-cov), but not in a partial run. A pytest run in which no test ran is not recorded.
- Only runs in a git repository with a commit, and only errors in its files.

`tsc` and ESLint print nothing when all is well, so a clean run is recorded only when its success is visible:

- the whole command printed nothing, not even into a file;
- it exited with 0, and the check was its last part or was chained with `&&` up to the end;
- it printed the check's exit status: `npx tsc --noEmit; echo "tsc $?"`;
- a package script printed the check and succeeded: `npm run typecheck`.

Otherwise, as in `npx tsc --noEmit | tail -3; ls`, only failures are recorded.

Which run counts:

- The newest run of a checker, per git work tree: a check in a worktree says nothing about the main checkout.
- A Vitest or Jest run with fewer test files, or a pytest run with fewer tests, than the largest of the last 20 is a **partial run**. It can't clear the failures of the last full run; only another full run can. Failures in files that you deleted are forgotten, and deleted Vitest and Jest files no longer count towards a full run. After you delete pytest tests, full runs can look partial for up to 20 runs.
- A checker that `package.json` no longer names, for example Jest after a move to Vitest, no longer counts.
- For `tsc` and ESLint LaPis can't tell, so a run on fewer files does clear older failures.
- A file counts as changed since a run when its content differs from what the checker saw.

The **check gate** (Claude Code and Pi) keeps the agent from finishing when, in this session,

- it edited a file after the last run of a checker that covers it (that run can be from an earlier session), or
- a checker that had a result when the session started reports failures it didn't have then.

`tsc` covers TypeScript; ESLint, Vitest and Jest cover JavaScript, TypeScript, Vue and Svelte; pytest covers Python; GNATprove covers Ada and project files. Failures that were on record when the session started never block. Only the agent's edit and write tools count as edits, not shell commands; without edits nothing blocks. After 3 reminders in a session (`verification.gate_max_blocks`) the gate gives up.

`LAPIS_VERIFY_GATE=0` turns the gate off, `LAPIS_VERIFICATION=0` all of it; see [`verification.*`](CONFIGURATION.md#setting-reference). Hermes shows the results, but records none and has no gate.

### Prover-bypass scan

This part is for projects that prove their code with GNATprove (SPARK) or Lean. `verify-scan` compares the working tree, with uncommitted and untracked files, to the merge-base of `--base` (default `HEAD`) and `HEAD`. It reports changes that weaken a SPARK or Lean proof:

| Rule | Severity | What it reports |
| --- | --- | --- |
| `spark-assume` | high | A new `pragma Assume` |
| `spark-mode-off` | high | A new `SPARK_Mode => Off` or `pragma SPARK_Mode (Off)`, also in `.adc` files |
| `post-true`, `pre-false` | high | A new `Post => True` or `Pre => False` |
| `contract-removed` | high | A file with fewer `Pre`, `Post` and `Contract_Cases` than before, or a deleted file that had any |
| `lean-sorry` | high | A new `sorry` or `admit` |
| `lean-axiom` | high | A new `axiom` |
| `lean-native-decide` | high | A new `native_decide` |
| `spark-annotate` | warning | A new GNATprove annotation |
| `contract-changed` | warning | A changed contract in an `.ads` file |
| `project-file-changed` | warning | Any change in a `.gpr` file |
| `allowlist-changed` | warning | A change in the list of exceptions |

An edited line counts as new. The exit code is 1 for a finding of high severity and for an error, such as an unknown `--base`; warnings alone give 0. The scan never opens the memory database.

Exceptions go in `.lapis-verify-allow.json` at the root of the repository. An entry covers every finding of that rule in that file, and the reason is required:

```json
[{ "rule": "spark-mode-off", "file": "src/c_bindings.adb", "reason": "Binding to a C library" }]
```

Anyone with a shell can skip a local scan, so run it on pull requests, for example with this GitHub workflow:

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  verify-scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0 # the merge-base needs the full history
      - uses: actions/setup-node@v6
        with:
          node-version: '24'
      - env:
          BASE_REF: ${{ github.base_ref }}
        run: npx -y @genegulanesjr/lapis verify-scan --base "origin/$BASE_REF"
```

Require a review (for example with CODEOWNERS) for `.lapis-verify-allow.json` and `.github/workflows/`, so that a change can't approve its own exceptions or remove the scan.

### Prover results

`verify-ingest` stores a prover's report for the current commit. `--report` is the `gnatprove` folder that GNATprove writes in the object directory (LaPis reads its `*.spark` files and `gnatprove.sarif`), or a `.json` file in the neutral format below. LaPis sees which it is, so `--format` is optional.

```bash
gnatprove -P demo.gpr --level=2 --report=all
lapis verify-ingest --report obj/development/gnatprove
lapis proof-state --verifier gnatprove
```

A relative `--report` starts from `--path`. File names without a folder, as GNATprove prints them, are looked up in the repository; if one is missing or matches several files, the whole report is refused. Storing the newest report again changes nothing (`duplicate: true`).

LaPis keeps the last 20 reports per prover and shows the latest to the agent like a check result. After an edit to an Ada file, the check gate asks for a new GNATprove report. `dirty` means that Ada, Lean or project files had uncommitted changes. `origin` is always `imported`: a report can't prove where it came from.

`proof-state` gives each unit a status:

| Status | Meaning |
| --- | --- |
| `proved` | No open or justified checks |
| `justified` | Relies on `pragma Annotate` or `pragma Assume`; never counted as proved |
| `unproved` | A proof or flow check failed; `open_checks` lists them |
| `not-analyzed` | GNATprove skipped the body, for example because of `SPARK_Mode => Off`; a unit that is off altogether is not listed |
| `stale` | The file, or its Ada spec or body, changed after the run, committed or not |

A changed `.gpr`, `.adc` or Lake project file, or a run whose commit no longer exists, makes every unit stale.

The neutral format, for other provers or your own converter:

```json
{
  "verifier": "lean",
  "verifier_version": "4.20.0",
  "units": [
    {
      "file": "src/Demo.lean",
      "unit": "Demo.add_assoc",
      "line": 20,
      "proved": 3,
      "unproved": 1,
      "open_checks": [{ "line": 21, "rule": "goal", "message": "unsolved goals", "status": "unproved" }]
    }
  ]
}
```

`verifier` (a short lowercase name), `units`, and `file` and `unit` in each unit are required. The counts `proved`, `unproved`, `justified` and `flow_errors` default to 0; `"analyzed": false` marks a skipped unit. An open check with status `unproved` or `flow-error` is shown as a failure; at most 50 per unit are kept.

## Code Analysis

The commands in this section and the [next one](COMMANDS.md#code-analytics) answer from the code index, so [index the repo](COMMANDS.md#code-indexing) first. `--repo` is a name from `list-code-repos`. `--symbol` is a bare name (`save`, not `Store.save`), except in `coding-context`.

They print `{ "_meta": …, "data": … }`; errors go to stderr as JSON, with exit code 1. `_meta.freshness` compares the index with the code: `fresh`, `edited_uncommitted` (there are uncommitted or untracked files) or `stale_index` (HEAD moved since the last index). Outside git it is always `fresh`. Count the rows in `data` yourself: `_meta.result_count` and `_meta.confidence` are wrong for several commands. `complexity`, `dead-code`, `coupling`, `cycles` and `untested` have no row limit. `--format compact` packs simple lists into `|`-separated rows, for example in `importance`, and `--format auto` does so when that saves at least 20%. Neither changes `complexity`, `ast-patterns`, `cycles`, `signal-chains` or `coding-context`.

The `memory-code` tool runs the same commands. Its modes have the command's name, except `callers` and `callees` (`call-hierarchy`), `deps` (`import-graph`), `search` (`search-code`), `ranked-context` (`ranked-code-context`), `source` (`get-code-source`) and `health` (`health-code-repo`). `winnow`, `ast-patterns`, `provenance`, `untested` and `pr-risk` have no mode: run them in a shell.

| Command | Purpose |
| ------- | ------- |
| `import-graph --repo X [--file F] [--depth N] [--direction imports\|importers\|both]` | With `--file`: all import edges from and to that file. With `--depth` 2 to 5 (default 1): the files it imports (`downstream`) and the files that import it (`upstream`); `--direction` works only here. Without `--file`: the first 500 edges of the repo. |
| `call-hierarchy --repo X --symbol S [--file F] [--direction callers\|callees] [--depth N]` | Who calls a symbol (default), or what it calls, 3 levels deep (at most 5). A callee's `confidence` goes from 1 (resolved through an import or scope) to 0.7 (only the name matched); 0.5 means not resolved, such as a library call. If several symbols share the name it takes the first by path and says so (`disambiguated`); `--file` picks one. |
| `blast-radius --repo X --symbol S [--file F] [--depth N] [--top N]` | Files and symbols a change can reach through calls, imports, `extends`/`implements` and re-exports, highest `reachability` first. Files that often changed in the same commits as the symbol's file are listed too, as a hint: signal `cochange`, low `reachability`. 3 levels deep (at most 5), 50 files and 50 symbols. If several symbols share the name it fails and lists them; `--file` picks one, unless both are in the same file. |
| `dead-code --repo X [--min-confidence N] [--include-tests]` | Files that no entry file imports, directly or indirectly, and the symbols in them that nothing calls. `--min-confidence 0.3` (default 0.5) adds uncalled symbols in all other files. See [how it decides](#how-dead-code-decides). |
| `complexity --repo X [--symbol S]` | Cyclomatic complexity, nesting depth, parameters and lines of code of every function and method, highest first, or of one. Up to 4 is `low`, up to 10 `medium`, above that `high`. An unknown `--symbol` returns the whole list. |
| `outline --repo X --file F` | The symbols of a file, grouped by class, with lines, signature and complexity. For a folder with two or more indexed files: its files, at most [`search.outline_files`](CONFIGURATION.md#index-quality-symbol_body_lines-search) (100). |
| `churn --repo X [--file F] [--days N] [--refresh]` | Commits per file from git in the last 90 days: the 50 most changed files, or one file. The counts are stored for each `--days` value and reused until `--refresh` or a full reindex. |

What the results leave out:

- **Imports** are read from JavaScript and TypeScript, including workspace packages and `tsconfig.json` path aliases, from module scripts in HTML, and from `@import` in CSS. In other languages no file is linked to another: `cycles` and `coupling` find nothing, and `dead-code` reports the files as unreachable.
- **Calls** are read from JavaScript, TypeScript, Python, Go and Rust. Outside JavaScript and TypeScript, a call into another file is matched by name, so it is resolved only when that name is unique in the repo.
- **"No callers" is a hint, not proof.** A call through a variable, a function passed as a callback, a component used in JSX and a method named `get`, `set` or `delete` leave no trace. Search for the name before you delete code.
- **Complexity** is counted from the source text: `if`, loops, `case`, `catch`, `&&`, `||`, `??` and ternaries, but not `?.`. Such words in comments and strings count too; Python's `and`/`or` and Rust's `match` arms don't. Nesting depth counts braces, so it says nothing about Python.

### How `dead-code` decides

It follows imports from these entry files:

- `index.js`, `index.ts`, `app.js`, `app.ts`, `server.js`, `server.ts`, `main.js`, `cli.js` and `mod.ts`, in any folder
- `main` and `bin` of the `package.json` in the repo root
- scripts that start with `#!/usr/bin/env`
- files with an `export default`, and files that re-export another module

A symbol that nothing calls scores 0.33, plus 0.34 when its file is unreachable, so 0.67 is the maximum. Symbols of a re-exported file don't count as uncalled.

Symbols in test files are left out unless you pass `--include-tests`; `dead_files` lists test files either way. Here and in `untested`, a test file is one in a `test`, `tests`, `spec` or `__tests__` folder, or one named like `a.test.js`, `a_spec.rb` or `test_a.py`.

## Code Analytics

`hotspots`, `provenance` and `pr-risk` need git history. See [Code Analysis](COMMANDS.md#code-analysis) for the output format and for what the index can't see.

| Command | Purpose |
| ------- | ------- |
| `hotspots --repo X [--top N] [--days N]` | The 20 functions with the highest complexity × log10(1 + commits): `critical` from 20, `high` from 10, `medium` from 5. Run `churn` for the whole repo with the same `--days` (90) first; without it the list is empty and a note says so. |
| `cycles --repo X` | Groups of files that import each other in a loop, largest first. |
| `importance --repo X [--top N] [--scope DIR]` | The 20 symbols with the highest PageRank over calls, a score that is high for what many others depend on; `--scope src` keeps one folder. Calls matched only by name count too, so a symbol that shares its name with a builtin (`split`) can rank high. |
| `coupling --repo X [--file F] [--min-ca N] [--sort-by instability\|afferent\|efferent]` | For each file: how many files import it (`afferent`), how many it imports (`efferent`), and `instability`, the second as a share of both: `stable` up to 0.3, `unstable` from 0.7. `--min-ca` leaves out files with fewer importers. |
| `extractable --repo X [--min-complexity N] [--min-callers N] [--top N]` | Refactoring candidates: up to 20 functions with a complexity of at least 5 that are called from at least 2 files. |
| `hierarchy --repo X --symbol S [--direction both\|ancestors\|descendants]` | The class a method belongs to (`ancestors`) and the members of a class (`descendants`). It doesn't follow `extends`: `blast-radius` on a class lists its subclasses. |
| `signal-chains --repo X [--kind http\|cli] [--symbol S] [--max-depth N]` | HTTP routes and, from each, the first resolved call at every step, 5 steps deep. `--symbol` keeps the chains that reach a symbol. See [which routes it finds](#what-signal-chains-finds). |
| `layer-violations --repo X [--rules JSON]` | Imports that break your [layer rules](#layer-rules). Without rules the list is empty, with a note. |
| `winnow --repo X [--kind K] [--file-glob G] [--name-regex R] [--min-complexity N] [--min-churn N] [--min-callers N] [--min-pagerank N] [--sort-by pagerank\|complexity\|churn\|callers] [--top N]` | The 20 symbols with the highest PageRank that pass every filter you give. `--kind` is a symbol kind, such as `function` or `class`. `--file-glob` is matched against absolute paths, so start it with `*` (`'*/src/db/*'`). `--min-churn` and `--sort-by churn` use the stored 90-day churn: run `churn` first, or the list is empty and a note says so. |
| `ast-patterns --repo X [--category C] [--pattern P] [--limit N]` | [Code smells](#code-smells) in the indexed symbols, at most 200. |
| `provenance --repo X --symbol S` | The commits and authors behind the symbol's current lines (`git blame`), newest first, at most 50. Each commit gets a label from its message, such as `feature`, `bugfix` or `refactor`. If several symbols share the name it takes one of them without saying so. |
| `untested --repo X [--min-confidence N] [--include-private]` | Symbols that no test file calls, judged from the call graph (for real coverage, see `runtime-ingest`). `untested_confidence` is 1 when no test imports the file either, 0.7 when one does, and 0.4 when a test reaches the symbol through one other function; the default minimum is 0.5. Leaves out names that start with `_` (unless `--include-private`) and everything in `main.js`, `index.js`, `cli.js`, `app.js` and `server.js`. |
| `pr-risk --repo X [--base REF] [--branch REF]` | A [risk score](#how-pr-risk-scores) for what `--branch` (`HEAD`) committed since it left `--base` (`main`). Uncommitted edits don't count. |
| `coding-context --repo X --symbol S \| --file F [--depth N] [--top N] [--days N]` | What to know before an edit, in one call: outline, callers, callees, blast radius, imports, complexity, churn, coupling, authors, likely tests, a risk level with its reasons, and the cards the repo's own map has for the file (see [Repo maps](COMMANDS.md#repo-maps)). 2 levels deep (at most 5), 25 rows per list (at most 200), 90 days of churn. `--symbol` also takes `Class.method`; if several match, it prefers the one in `--file`, then functions, methods and classes. |

### What `signal-chains` finds

Routes that a JavaScript or TypeScript file registers on an app or a router, with the path written out: `app.get('/users', list)`, also behind middlewares, with an inline function, with a wrapper such as `asyncHandler(list)`, and as `router.route('/users').get(list)`. `app.use('/api', router)` is a `USE` entry of its own; `/api` is not added to the routes of that router.

An app or router is one that the file creates (`express()`, `Router()`, `fastify()`, `new Hono()`, `new Koa()`, `polka()`), or one named `app`, `router`, `server`, `fastify` or ending in `App`, `Router` or `Server`. So `axios.get('/users', options)` doesn't count. `--kind cli` looks for Python decorators, which the index doesn't store, so it finds nothing.

### Layer rules

Put `.pimemory-layers.jsonc` in the repo root, or pass the same JSON, without comments, to `--rules`:

```jsonc
{
  // The database code must not import the UI.
  "layers": [
    { "name": "db", "paths": ["src/db/"], "may_not_import": ["ui"] },
    { "name": "ui", "paths": ["src/ui/"] }
  ]
}
```

A file belongs to the first layer that has one of its `paths` anywhere in the file's absolute path. Files in no layer are ignored. Every layer needs `paths`. The file may have `//` comments, but no `/* */` comments and no trailing commas.

### Code smells

`ast-patterns` measures nesting, nested loops and length on the whole symbol. The other checks search its stored text: the first [50 lines](CONFIGURATION.md#index-quality-symbol_body_lines-search), without the line that declares it. The line numbers they report are therefore approximate.

| Category | Reports |
| -------- | ------- |
| `error_handling` | Empty `catch (…)` blocks, but not `catch {}`. |
| `quality` | Every function written on one line, empty or not (an empty one over two lines is missed), except abstract methods, and reassigned parameters. |
| `complexity` | Nesting of 5 or more, and functions of 100 lines or more. |
| `security` | `eval` and `new Function`, and strings that contain `password`, `secret`, `token` or `api_key`. |
| `maintenance` | `//` comments with `TODO`, `FIXME` or `HACK`, and unexplained numbers. |
| `performance` | Functions with three or more loops inside each other. It goes by indentation, so it misses minified code. |

`--pattern` adds your own checks, separated by commas: `call:NAME`, `string:REGEX` (which can't contain a comma), `nesting:N` and `lines:N`. A pattern it can't read is skipped without a message. `--category custom` runs only your patterns:

```bash
lapis ast-patterns --repo my-project --category custom --pattern 'call:fetch,lines:80'
```

### How `pr-risk` scores

| Signal | Weight | Full score at |
| ------ | ------ | ------------- |
| Direct and indirect callers of the changed symbol that has the most | 30% | 50 |
| Highest complexity of a changed symbol | 20% | 30 |
| Highest stored 90-day churn of a changed file (run `churn` first) | 20% | 20 commits |
| Untested symbols, as a share of the whole repo | 20% | all |
| Lines added and deleted | 10% | 500 |

`low` goes up to 0.3, `medium` up to 0.6, `high` up to 0.8, then comes `critical`. Every indexed symbol in a changed file counts as changed. Without test files, the weight of the fourth signal goes to the first three. Without a repo-wide `churn` run the third signal counts as 0 or too low, and a note says so.

A branch or commit that git doesn't know is an error.

## Documentation

Markdown (`.md`, `.mdx`) and HTML (`.html`, `.htm`) files are split into sections, one per heading, and stored as a doc repo. Claude Code indexes the docs of a git repo by itself at session start ([auto-indexing](CLAUDE_CODE.md#auto-indexing)); elsewhere run `index-docs`.

| Command | Purpose |
| --- | --- |
| `index-docs --path P --name X [--mode full\|incremental] [--ignore GLOB]` | Index the docs in folder `P` as doc repo `X`, except [files that are left out](#files-left-out). `full`, the default, rebuilds the index. `incremental` rebuilds it only when a doc was added, changed or removed. A folder has one index: a new name renames it. A name that another folder uses is refused as long as that folder exists; if the docs have moved, the new folder takes the name over. |
| `reindex-docs --repo X [--mode full\|incremental] [--ignore GLOB]` | The same for an existing doc repo. `--ignore` is not remembered, so pass it again. |
| `list-doc-repos` | Every doc repo with its folder, its number of files and sections, and when it was last rebuilt (`updated_at`). |
| `remove-doc-repo --repo X` | Remove a doc repo from the index. The files stay. |
| `doc-search --query Q --repo X [--top 20] [--level N] [--role TYPE] [--content]` | Find sections with a [plain question](#searching-docs). Each hit has an `id`, a file and a snippet. `--content` adds the text, up to `search.content_chars` characters (1,200). |
| `doc-section --section ID --repo X [--top N]` | Read one section, up to 50,000 characters, or its first `N`. The id comes from `doc-search` or `doc-outline` and changes when the index is rebuilt. |
| `doc-outline --repo X [--file F]` | The indexed files, or the heading tree of the first file whose path contains `F`. |
| `backlinks --repo X --path F` | Links to the first file whose path contains `F`, links inside that file included. |
| `broken-links --repo X` | Links to a file or heading that does not exist. Web links are not checked. |
| `glossary --repo X [--term T]` | One term or all of them. A term is written as `**Term** — definition`; `:` or `-` works too. If a term is defined twice, the first one counts. |
| `code-examples --query Q --repo X [--lang L]` | Up to 10 fenced code blocks in Markdown that contain the text `Q`. `--lang` must equal the language after the fence. |
| `tutorial-path --section ID --repo X` | The way through a tutorial from this section on: the page that its `Next: [Title](page.md)` link names, then up to 5 later pages of the same series, such as `02-setup.md` after `01-install.md`. Of each page you get the first section with the same heading level. |
| `doc-orphans --repo X [--include-same-doc]` | Sections of heading level 2 and deeper that no other file links to. With `--include-same-doc`, links from the same file count as well, and level 1 is listed too. |
| `doc-coverage --repo X [--doc-repo Y]` | How many functions, methods and constants of code repo `X` the docs mention, as a heading or as `name(`. Lists up to 20 of each kind, documented and not. `Y` defaults to the doc repo with the same name. |
| `stale-pages --repo X` | Docs changed or deleted since they were indexed. New files are not listed. |
| `doc-duplicates --repo X` | Sections with exactly the same text. Headings without text of their own show up as one group. |

### Searching docs

Ask a plain question; there are no search operators. Common words and words under three letters are dropped, and the first 8 that remain are used (`search.fts_terms`). If none remain, your text is searched as a phrase, so `CI` works too.

- Sections with all of those words come first.
- If they are fewer than `--top`, sections with more than half of the words follow.
- If no section has them all, you get sections with any of them, and the result says `"degraded": "or"`.

Only whole words match: `refund` does not find `refunds`. Upper and lower case and accents make no difference. Chinese, Japanese and Thai have no spaces, so there a whole run of text counts as one word. The `description`, `entity` and `status` fields in a page's YAML header are searched too.

`--level` is the heading level, 1 to 6. `--role` is LaPis' guess at the kind of section, from its heading and first lines: `tutorial`, `api`, `how_to`, `concept`, `troubleshooting`, `changelog`, `faq`, `example` or `other`, and in HTML also `navigation` or `landing`.

### Files left out

Indexing skips everything git ignores, names that start with a dot, and folders called `node_modules`, `vendor`, `dist`, `build` or `__pycache__`. If git ignores the very folder you index, its files are indexed.

`--ignore` adds one pattern, where `*` is any text and `?` is one character. Put a backslash before signs such as `( ) [ ] + . $`: without it, `[draft]` skips every path that contains one of these letters. Every path that contains the pattern is skipped. The pattern is compared with the full path, so one that also fits a folder above the docs skips them all. Claude Code's own refresh does not know your pattern and indexes the files again: to keep them out for good, use `.gitignore`.

## Symbol Links and Trust

A link ties a memory to a code symbol or file. Its trust, from 0 to 1, falls when that code changes.

| Command | Purpose |
| --- | --- |
| `auto-link --project NAME` | Link the project's unlinked memories to the indexed files and symbols that their text names, up to 10 per memory, with trust 1. Needs a code index with the project's name. A symbol name defined in several files is skipped. |
| `link-symbol --memory-id ID --symbol-id NAME --repo X [--file PATH] [--trust N]` | Link one memory by hand; an existing link to the same name is replaced. With `--file` (absolute, or relative to the repo) only changes to that file count. `--trust` defaults to 0.5, which already counts as outdated: pass `--trust 1` if the memory matches the code. |
| `sync-code-trust --repo X` | Compare HEAD with the commit of the last sync and [adjust the trust](#how-trust-changes) of the repo's links, then auto-link new memories. The first run has nothing to compare and changes no trust. Pi and Claude Code run it after git pull, checkout, merge, rebase, reset and stash pop, Hermes after a file edit. After `git switch`, run it yourself. |
| `stale-links --repo X` | List all links of a repo, lowest trust first. |
| `adjust-trust --memory-id ID [--delta N] [--reason TEXT]` | Add `--delta` to the trust of all links of a memory, within 0 and 1. A negative number lowers it; without `--delta` nothing changes. |
| `symbol-cluster --symbol NAME [--repo X]` | List the memories linked to a symbol name or a repo-relative file path, newest first. `--query` means the same as `--symbol`. |
| `related --id ID` | List the memories linked to the same symbols or files as this one, up to 5 for each. `--memory-id` means the same as `--id`. |
| `record-recall --session-id ID --memory-id ID` | Mark a memory as recalled in a session, so that `session-end --auto true` raises its trust. The Dream Cycle does not count this as a recall. |

If the commit of the last sync no longer exists, for example after a rewritten history or a fresh clone, `sync-code-trust` starts over at HEAD like a first run. The answer says so (`"baseline_lost": true`): what changed in between is not checked, and no trust score changes.

### How trust changes

| Event | Change |
| --- | --- |
| A sync finds commits that changed the linked file | -0.3, however many commits |
| A sync finds changed code, but not in the linked file | +0.05, for links below 0.95 |
| A session ends in which the memory was [recalled](DREAM_CYCLE.md#what-counts-as-recalled) | +0.1 |
| The memory was not updated for 90 days | -0.05, at most once a day |

Uncommitted changes do not count. A link without a file is matched by symbol name: -0.3 if a changed symbol has exactly the linked name, -0.15 if its name is only a part of it (`save` in `Store.save`).

No score hides a memory. A memory counts with the trust of its best link, or 0.7 without links:

- Search: trust is 15% of the ranking (`ranking.trust`).
- Injected context: below 0.8 a linked memory carries the note "linked code changed since saved".
- Project brief and Pi's `memory-search`: marked below 0.5. The brief also lists it after the others of its type.
- [Dream Cycle](DREAM_CYCLE.md): below 0.3 a code link no longer protects an auto-detected memory.

## Sessions and Workspaces

Pi, Claude Code and Hermes open and close sessions by themselves. Use the session commands in your own scripts, or to clean up after a crash. A session counts as abandoned when it is still open, started more than 6 hours ago and saved nothing in the last 6 hours.

| Command | Purpose |
| --- | --- |
| `session-start --project NAME` | Open a session and print its `sessionId`. Also closes the project's latest abandoned session, like `auto-recover`. |
| `session-summary --content TEXT [--project NAME] [--session-id ID]` | Save the summary of a session. With `--session-id`, a second call for the same project replaces the first; without it, every call adds one to the project's latest session. Pass `--project`: a summary without one appears in no project brief. |
| `session-end --id ID [--memories N] [--auto true]` | Close a session and record how many memories it saved (default 0, which marks it as empty for cleanup). Then runs the [database compaction](DREAM_CYCLE.md#compaction), which deletes expired memories and old history. `--auto true` runs `trust-recovery` first. |
| `auto-recover --session ID` | Close one session now, even if it is still running. If it saved memories but no summary, it gets one made of their titles. `nothing_to_recover` means that no summary was made; the session is closed all the same. |
| `recover-orphans` | Do the same for every abandoned session of every project. Run it after a crash: `session-start` closes only one, and only in its own project. |
| `trust-recovery --session ID` | Raise the [trust](COMMANDS.md#symbol-links-and-trust) of the memories this session recalled. Only needed when a script ends its sessions without `--auto true`. |
| `list-projects` | List the projects that have memories, each with its number of memories and the date of the newest. Memories saved without `--project` are counted under `null`. |
| `list-workspaces` | List the workspaces, archived ones last, each with the number of memories in the project of the same name. |
| `create-workspace --name NAME` | Add a workspace. Fails when the name exists, even if it is archived. |
| `archive-workspace --name NAME` | Mark a workspace as archived. Its memories stay and are still found. This cannot be undone. |

Workspaces are a list of names that you keep by hand. No other command reads that list: memories are grouped by project.

## Maintenance

| Command | Purpose |
| --- | --- |
| `init` | Create the database or upgrade its schema, and print its path. Other commands do this by themselves. |
| `dream` | Run the [Dream Cycle](DREAM_CYCLE.md) now, over all projects: hide replaced memories and automatic ones that nobody used, and merge three or more on one topic. Prints every memory it hid, with id and reason. In Pi: `/memory-dream`. |
| `compact` | Run the full [compaction](DREAM_CYCLE.md#compaction) now: delete expired and old rows, optimize the search indexes and rewrite the database file, so that nothing deleted can be read in it any more. LaPis does most of this whenever a session ends. |
| `cleanup-sessions [--yes] [--dry-run] [--project NAME] [--keep-last N] [--include-dream] [--bypass-age-gates]` | Report the session records of each project. Changes nothing without `--yes`, or with `--dry-run`; see [below](#cleaning-up-sessions). |
| `prune-orphan-rows [--yes]` | Report rows whose parent row is gone (left by deletes made with foreign keys off). With `--yes`, apply each foreign key's own `ON DELETE` rule: delete the row or clear the reference. Rows without such a rule stay and are listed as `remaining`. |
| `dashboard` | Print memory health as JSON; see [below](#dashboard-output). No options. In Pi: `/dashboard`. |

### Cleaning up sessions

`cleanup-sessions --yes` does this:

1. Deletes all but the newest 10 records of ended sessions in each project, with their stored prompts. Sessions with saved memories are deleted too; the memories stay, and so does every open session. `--keep-last` changes the 10. At least 5 are kept. Above 25 it has no effect, because step 3 deletes ended sessions beyond the newest 25: raise `retention.sessions` first to keep more. `--project` limits this step to one project.
2. With `--include-dream`, runs the Dream Cycle over all projects. `--bypass-age-gates` drops its 7-day waiting periods.
3. Runs `compact` over all projects.

There is no undo for the deleted records. Without `--yes`, or with `--dry-run`, the command only reports: `sessionsToPrune` is the number of records that step 1 would delete in a project.

### Dashboard output

| Block | Content |
| --- | --- |
| `overview` | Memories, projects, saved and soft-deleted in the last 7 days, average trust, memories never recalled, memories that expire within 7 days. |
| `byType` | Memories per type. |
| `trust` | Average trust, and the number of links (not memories) from 0.8 (`high`), from 0.5 (`medium`) and below 0.5 (`low`, without those at 0). `none` is the number of memories minus the number of links. |
| `recall` | Recalls recorded, the share marked useful, and how many different memories they reached. |
| `dream` | Last run of the Dream Cycle, entries cleaned in total, number of runs. |
| `codeIndex` | Name, path, files, symbols, index date and indexed commit of each repo. |

Pi's `/dashboard` draws these numbers in a panel. It marks a code index as stale when the repo's HEAD is not the indexed commit or the folder is gone. Close it with `q` or `Esc`.

## Token Saver

| Command | Purpose |
| --- | --- |
| `run [--raw] [--text] [--remember] [--cwd <dir>] <command...>` | Run a command and print a shortened version of its output as JSON, with the exit code and the tokens saved. `--text` prints plain text, `--raw` keeps the whole output, `--cwd` runs it in another folder, `--remember` saves the one-line summary (not the output) as a memory. |
| `token-saver-stats` | Show what shortening saved so far: runs, tokens before and after (4 characters count as one token), and the command types that saved most. Covers `lapis run` without `--raw`, and Pi. |
| `token-saver-clear` | Delete those statistics. They hold each command line with its sizes and summary, not the output. |

Flags go before the command; everything after it belongs to the command. Quote a pipeline as one argument: `lapis run 'git log --oneline | head -500'`.

What is kept depends on how the command starts:

| Command | Kept |
| --- | --- |
| `npm test`, `vitest`, `jest`, `mocha`, `pytest`, `cargo test`, `go test` | Failures, summary lines and a short coverage table. |
| `npm install`, `npm ci`, `npm add` | Errors, warnings and summary lines. |
| `cat`, `head`, `tail -n <N>` | The first and last 80 lines. |
| Everything else, including diffs, searches, lists and logs | The first and last 120 lines. |

pnpm, yarn and bun count like npm. The last two rows also keep up to 50 lines that mention an error, a warning, a TODO or the like, and leave shorter outputs whole.

`lapis run` doesn't save the rest anywhere, so use `--raw` when you need it. It gives the command no input and reads the first 2,000,000 characters of each output stream (`"truncated": true` when there was more). After 120 seconds it kills the command and sets `"timedOut": true`. It exits with the command's own exit code. If a signal killed the command, that is 128 plus the signal's number, for example 137; after the timeout it is 124.

The `output_compression.*` settings don't apply to `lapis run`. In Pi, the output of the `bash` tool is shortened by the same rules without a command: see [Output compression](CONFIGURATION.md#output-compression-output_compression).

## HTTP Server

| Command | Purpose |
| --- | --- |
| `serve [--host HOST] [--port PORT] [--api-key KEY]` | Start the optional HTTP server and run until stopped. It listens on `127.0.0.1`, port `9100`, unless you say otherwise; `--port` takes 1 to 65535. A `--host` other than loopback is refused without an API key. |

Routes, request bodies and access rules: [`API.md`](API.md). Other ways to set the key: [`CONFIGURATION.md`](CONFIGURATION.md#http-server-configuration).

## MCP Server

| Command | Purpose |
| --- | --- |
| `mcp` | Serve the LaPis tools to an MCP host over stdio, until the host closes the connection. Reads no flags: `LAPIS_HOME`, `LAPIS_PROJECT_KEY` and `CLAUDE_PROJECT_DIR` in its environment choose the database and the project. |

Setup, tools and results: [`MCP.md`](MCP.md).

## Claude Code Bridge

Commands that connect LaPis to the [Claude Code CLI](https://code.claude.com/docs/en/overview). What the hooks do, which files are written, and troubleshooting: [`CLAUDE_CODE.md`](CLAUDE_CODE.md).

```bash
lapis claude-code <subcommand> [flags]
```

| Subcommand | Purpose |
| --- | --- |
| `install [--global] [--bin <command or path>] [--mcp-name <name>] [--no-claude-md] [--auto-allow] [--daemon] [--daemon-port <port>]` | Set up the MCP server, the hooks and a short `CLAUDE.md` text for the project in the current folder. Run it again after an update: it replaces its own entries and keeps yours. An install of another kind (`--global`, or a `--bin` path) replaces the earlier one in this project. It leaves alone a settings file that is in git, and the install for all projects: then every hook runs twice, and `install` says so. |
| `uninstall [--global] [--mcp-name <name>]` | Remove what `install` added to this project, under any server name, and stop the daemon. `--global` removes the user-wide install instead. `--mcp-name` is only needed to clean up the `--auto-allow` rule of a renamed server that is already gone. |
| `doctor [--mcp-name <name>]` | Check the SQLite module, the database, the MCP server entry and its command, the hooks, and the session state folder. Exits with 1 when a check fails. Pass `--mcp-name` if you installed with it. |
| `start [--port <port>] [--host <host>] [--detached]` | Start the optional [daemon](CLAUDE_CODE.md#daemon), by default on `127.0.0.1:9100`. It runs in the foreground until Ctrl+C; `--detached` starts it in the background and waits up to 15 seconds until it answers. A daemon that already runs is kept, also when you ask for another port. A `--host` other than this machine needs an [API key](CONFIGURATION.md#http-server-configuration). |
| `stop` | Stop the daemon and remove its lockfile. |
| `gc [--max-age-hours <n>]` | Delete [session state files](CLAUDE_CODE.md#session-state-files) that were not written for `n` hours (default `LAPIS_SESSION_TTL_HOURS`, or 24). Prints nothing. |
| `hook <event> [--only <role>] [--skip <role>]` | What Claude Code runs. Reads the event as JSON on stdin and prints a decision as JSON, or nothing. Errors go to stderr and the exit code stays 0. Events: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `SessionEnd`. `install` uses the roles `git-trust` (`PostToolUse`) and `verify-gate` (`Stop`) to split one event into a part Claude Code waits for and a part in the background. |

| `install` flag | Effect |
| --- | --- |
| `--global` | Install for all your projects, in your home folder, instead of for this one. |
| `--bin <command or path>` | Start LaPis with this instead of `npx`: a command on your PATH (`--bin lapis`), or a path (`--bin ./memory-store.js`; `.js`, `.cjs` and `.mjs` files run with `node`). |
| `--mcp-name <name>` | Name of the MCP server, default `lapis`: letters, digits, `_` and `-`. The tools become `mcp__<name>__*`. |
| `--no-claude-md` | Do not write the `CLAUDE.md` text. |
| `--auto-allow` | Let Claude call the LaPis tools without asking: adds `mcp__<name>__*` to `permissions.allow`. |
| `--daemon` | Also start the daemon in the background. If that fails, the rest is still installed and the command exits with 1. |
| `--daemon-port <port>` | Port for `--daemon`, default 9100. |

`--help` prints only the general usage for these commands.

## Hermes Bridge

Commands for the [Hermes Agent](https://hermes-agent.nousresearch.com/) integration. Setup, hooks and troubleshooting: [`HERMES.md`](HERMES.md).

| Command | Purpose |
| --- | --- |
| `hermes install [--home <dir>] [--mcp-name <name>] [--no-hooks] [--no-skill] [--copy-memories]` | Add the MCP server, five hooks with their consent, and the skill to the Hermes home: `--home`, else `$HERMES_HOME`, else `~/.hermes`. The server gets the home of your `lapis`, so that [all agents use one database](HERMES.md#lapis_home); `doctor` checks this. `--copy-memories` also copies what Hermes' tools saved in a database of their own up to LaPis 1.4.0; without it, `install` only says that there is something to copy. Running it again replaces its own entries and nothing else. `--mcp-name` sets the name of the MCP server (default `lapis`); the skill keeps naming the tools `mcp_lapis_*`. To rename an installed server, run `hermes uninstall` with the old name first, or both stay. |
| `hermes doctor [--home <dir>] [--mcp-name <name>]` | Check every part that `install` writes, the database and the `better-sqlite3` module. Exits with 1 when a check fails. Parts left out with `--no-hooks` or `--no-skill` count as failed. |
| `hermes uninstall [--home <dir>] [--mcp-name <name>]` | Remove what `install` wrote and leave the rest, memories included. Give the same `--mcp-name` as for `install`. |
| `hermes hook` | Called by Hermes, not by you. Reads one event as JSON from stdin; prints a block decision, context or nothing. |

An unknown flag stops the command before it changes anything.
