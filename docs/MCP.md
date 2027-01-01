# MCP Server

`lapis mcp` serves LaPis' memory, code and documentation tools over the [Model Context Protocol](https://modelcontextprotocol.io) (stdio). It serves tools only: nothing is recalled, saved or indexed until the agent calls one.

Use it for hosts such as Cursor. [Pi](PI.md), [Claude Code](CLAUDE_CODE.md) and [Hermes Agent](HERMES.md) have integrations that also work [between tool calls](#what-mcp-provides-vs-pi-claude-code-and-hermes).

## Quick start

Let your host start this command in the project folder:

```bash
npx -y @genegulanesjr/lapis mcp
```

With LaPis installed globally, `lapis mcp` does the same. `lapis-mcp` is only another name for `lapis`, so it needs the word `mcp` too. The command takes no flags.

In the JSON form that many hosts read:

```json
{
  "mcpServers": {
    "lapis": {
      "command": "npx",
      "args": ["-y", "@genegulanesjr/lapis", "mcp"]
    }
  }
}
```

Settings go into the entry's `env`: `LAPIS_HOME` chooses the [database](#shared-storage), `CLAUDE_PROJECT_DIR` or `LAPIS_PROJECT_KEY` the [project](#project-detection). The other variables are in [`CONFIGURATION.md`](CONFIGURATION.md).

Without hooks, the agent uses its memory only when it thinks of it. Say in your host's rules file when to call the tools, for example `memory-search` before a decision and `memory-save` after one.

### Claude Code project config

To use Claude Code without hooks, save the JSON above as `.mcp.json` in the project folder. `lapis claude-code install` writes the same entry and adds the hooks.

## What MCP provides vs Pi, Claude Code and Hermes

| Capability | Pi | Claude Code | Hermes | MCP only |
| --- | --- | --- | --- | --- |
| Memory, code and doc tools | Yes | Yes | Yes | Yes |
| Adds matching memories to each prompt | Yes | Yes | Yes | No, call `memory-load-context` |
| Adds existing code, related files and docs to [coding prompts](COMMANDS.md#preflight-results) | Yes | Yes | No | No, call `memory-code` with `preflight` |
| Read and search guardrails (off by default) | Yes | Yes | Yes | No |
| Saves decisions and fixes it spots in replies | Yes | Yes | No | No |
| Writes session summaries and progress checkpoints | Yes | Yes | No | No |
| Runs the [Dream Cycle](DREAM_CYCLE.md) | Yes | Yes | No, run `lapis dream` | No, run `lapis dream` |
| Records check results and stops a premature "done" | Yes | Yes | Only shows recorded results | No, `proof-state` shows recorded results |
| Syncs memory trust with code changes | After git commands | After git commands | At the next file edit | No, call `memory-sync-code-trust` |
| Indexes the repo and keeps the index current | Only when a guardrail fires in a repo without an index | Yes, in the background | No | No, call `index-repo` and `reindex-repo` |
| Compresses shell output | Yes | No | No | No |

## Project detection

Every memory belongs to a project. The server chooses it once, when it starts. The first match wins:

1. `LAPIS_PROJECT_KEY`, if set, in lower case.
2. The name of the indexed repo that contains the folder. With nested repos, the innermost. A [copy of the same project](code-indexing.md#names), indexed as `api@work`, belongs to `api`.
3. The name of a project that already has memories and is called like the folder or one of its parents, nearest first.
4. The folder's own name.

"The folder" is `CLAUDE_PROJECT_DIR` if set, else the one the server was started in. Matching ignores upper and lower case and keeps the spelling LaPis has stored.

No tool takes a project: to work on another one, start a server there. Memories saved with `scope: "personal"` are found from every project. `memory-get`, `memory-update` and `memory-delete` refuse a memory of another project unless `allow_cross_project` is `true`.

## Tool catalog

Required parameters are in bold. The full schemas come with the MCP `tools/list` request.

| Tool | What it does | Parameters |
| --- | --- | --- |
| `memory-save` | Saves a memory. If a memory of the same type in the project has a similar title, it saves nothing and returns the closest matches. | **`title`**, **`content`**, `type`, `scope` (`project` or `personal`), `topic_key`, `expires_in` (`12h`, `7d`, `2w`, `1m` for 30 days), `force` |
| `memory-save-classified` | Lets a [DecisionMCP](https://github.com/GeneGulanesJr/DecisionMCP) service check the text first. Without that service it saves like `memory-save`, with a warning that the text was not checked. [Details](COMMANDS.md#classified-saves). | As `memory-save`, plus `classification`, `on_injection` |
| `memory-search` | Finds memories of this project, and personal ones, by words. | **`query`**, `type`, `scope`, `limit` (10) |
| `memory-get` | Returns one memory, or several, in full, with edit history. | **`id`** or **`ids`**, `allow_cross_project` |
| `memory-update` | Changes a memory in place. | **`id`**, `title`, `content`, `type`, `scope`, `topic_key`, `expires_in`, `clear_expiry`, `allow_cross_project` |
| `memory-delete` | Hides a memory from every search (soft delete). | **`id`**, `allow_cross_project` |
| `memory-related` | Lists memories linked to the same code symbols. | **`id`** |
| `memory-load-context` | Returns the memories on a topic. Without `query`: the project brief, which is the last session's summary and a list of the memories, most useful first. | `query`, `token_budget` (8000), `deep` (looks at twice as many memories; `token_budget` still limits the answer) |
| `memory-code` | Answers questions about indexed code. | **`mode`** ([below](#memory-code-modes)), `repo`, … |
| `memory-doc` | Answers questions about indexed docs. | **`mode`** ([below](#memory-doc-modes)), `repo`, … |
| `memory-sync-code-trust` | Links new memories to the code they name, and lowers the trust of those whose code changed in commits since the last sync. | **`repo`** |
| `index-status` | Shows the progress of an index job. | **`job`** |
| `cancel-index` | Stops an index job. Works only in the server that started it. | **`job`** |

### `memory-code` modes

`repo` is the name the repo was indexed under, in the same spelling; `lapis list-code-repos` lists the names. Leave it out for the indexed repo that contains the server's folder. Elsewhere every mode needs it unless the table says otherwise. How the answers are made and what they leave out: [Code Analysis](COMMANDS.md#code-analysis), [Code Analytics](COMMANDS.md#code-analytics), [Agent Intelligence](COMMANDS.md#agent-intelligence).

| Mode | Answers | Needs |
| --- | --- | --- |
| `search` | Symbols that match a question, a name or a text in their body | `query`. `repo: "all"` searches every indexed repo, for example to find something you built elsewhere, but only the first lines of each body. So does leaving `repo` out in a folder outside every indexed repo |
| `ranked-context` | The same, with the full source of each hit | `query`; `repo` as in `search` |
| `source` | The source of one or more symbols | `symbol` (`a,b,Class.method`) |
| `outline` | The symbols of a file, or the files of a folder | `file` |
| `callers`, `callees` | Who calls a symbol; what it calls | `symbol` |
| `blast-radius` | What a change to a symbol reaches | `symbol` |
| `hierarchy` | The members of a class, and the class a method belongs to | `symbol` |
| `deps` | Imports and importers of the repo, or of one `file` | |
| `coding-context` | What to know before an edit: outline, callers, callees, likely tests, risk, and what the repo's own [map](COMMANDS.md#repo-maps) says | `symbol` or `file` |
| `preflight` | For a task: existing code, possible duplicates, past decisions, docs | `task` |
| `agent-pack` | `preflight` plus files to read and a plan | `task` |
| `audit-diff` | After an edit: similar names, missing tests and much-used symbols in the changed files, with a risk | `files` (`a.js,b.js`) |
| `complexity`, `churn`, `hotspots` | The most complex symbols; the most changed files; both combined (run `churn` once before `hotspots`) | |
| `importance`, `coupling`, `extractable` | The most depended-on symbols; coupling per file; complex symbols with several callers | |
| `dead-code`, `cycles`, `dupes`, `layer-violations` | Unused code; import cycles; look-alike symbols; imports that break the rules in `.pimemory-layers.jsonc` | |
| `signal-chains` | Call chains that start at an HTTP route; [which ones](COMMANDS.md#what-signal-chains-finds) | |
| `enrich-symbols` | Stores a summary, intent and constraints for each symbol | |
| `proof-state` | The latest results of tsc, ESLint, tests and provers | No `repo`: uses the server's folder, or `path` |
| `health` | The state of the index | |
| `index-repo` | Builds the index | The full `path`, not `repo`; `name` defaults to the folder name, or to [another one](code-indexing.md#names) if a different folder has that |
| `reindex-repo` | Reads the changed files again | |

`top` limits the number of results (20 for `search`), `token_budget` the size of `source` and `ranked-context` (8000), `depth` (1 to 5) the steps through the call graph. `file` picks one of several symbols with the same name.

`index-repo` on a repo with 500 files or more returns a `jobId` at once; pass it to `index-status`. The folder must contain `.git`. More: [`code-indexing.md`](code-indexing.md).

### `memory-doc` modes

`repo` is the name you gave `index-docs`. Every other mode needs it.

| Mode | Answers | Needs |
| --- | --- | --- |
| `search` | Sections that answer a question, with a snippet; `content: true` adds the text | `query` |
| `section` | One whole section | `section`: the `id` of a search hit |
| `outline` | The list of pages, or the headings of one `file` | |
| `code-examples` | Code blocks, of one language with `lang` | `query` |
| `glossary` | Terms and their definitions, or one `term` | |
| `backlinks` | Links to a page | `doc_path` |
| `tutorial-path` | The way on from a section: the page its `Next:` link names, and up to 5 later pages numbered like `02-setup.md` | `section` |
| `broken-links`, `orphans` | Links that lead nowhere; sections nobody links to | |
| `stale-pages`, `duplicates` | Pages changed or deleted since indexing; sections with the same text | |
| `coverage` | Which code symbols the docs mention | `repo` is the code repo; `doc_repo` if the docs have another name |
| `index-docs` | Builds the index | `path`, `name` |
| `reindex-docs` | Rebuilds the index | |

### Results

- A result is one block of compact JSON, after a warning line if the index is behind. `memory-load-context` without `query` returns plain text.
- A failed call has `isError: true`. The text names CLI flags: `Missing --repo` means the parameter `repo`.
- `"status":"potential_duplicate"` from `memory-save` is not an error, but nothing was saved. Update the match, or save again with `force: true`.
- A `memory-search` hit holds up to 1,200 characters of the memory (`search.content_chars`). `"partial":true` marks one that contains more than half of the words but not all; it has only a snippet, so open it with `memory-get`. `"degraded":"or"` means no memory contains all the words.
- Most `memory-code` results for a `repo` name its folder once, in `paths_relative_to`. The other paths are relative to it.
- A result above 100,000 characters loses rows from the end of its longest list, or part of a long text. It stays valid JSON and starts with what is missing: `"_truncated":"403 more results — narrow the query or pass top/limit"`.
- When the repo has commits that the index hasn't seen, a `memory-code` result starts with `_meta: freshness: stale_index`; an error ends with it. Uncommitted edits don't count: for those, `source` marks each symbol whose code on disk has changed. Run `reindex-repo`.

## Implementation boundary

`src/mcp/` is an adapter. It lists the tools, turns a call into a CLI command, runs it through `src/cli/gateway.js` and shapes the result. The work happens in the feature modules: see [`MODULE_MAP.md`](MODULE_MAP.md).

## Programmatic use

The npm package does not export the server; start the command instead. In a clone, tests and custom hosts can build it themselves:

```js
const { createServer } = require('./src/mcp/server');
const server = createServer({ project: 'my-app' }); // connect it to an MCP transport
```

`project` replaces the detection above. `contextWindow` (tokens) scales the [context budget](CONFIGURATION.md#context-budget-context), `dispatch` replaces the function that runs the commands.

## Shared storage

The server uses the same SQLite file as the CLI, Pi and Claude Code, so each sees what the others save and index:

```text
~/.pi/memory/memory.db          # or db_path in ~/.pi/memory/config.jsonc
```

With `LAPIS_HOME` set, that folder takes the place of `~`. The Hermes installer sets it to the home that your `lapis` uses, so Hermes works on the same file.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| The host says the server failed to start | The reason is on stderr: `lapis mcp: database initialization failed: …`, or `Cannot use …/config.jsonc` with the place of a mistake in the [config file](CONFIGURATION.md#config-file). `lapis init` in a terminal fails the same way, or prints the path of the database |
| `No SQLite backend found` | Read what follows `Reason:`. `SQLITE_NOTADB`: the database file is damaged, so go back to a [backup](CONFIGURATION.md#database-and-files). `SQLITE_CANTOPEN`: LaPis can't open the file or its folder, so check the permissions. Otherwise `better-sqlite3` is missing or was built for another Node version: reinstall LaPis with the Node that runs the server |
| Memories are missing or saved under the wrong project | Set `CLAUDE_PROJECT_DIR` in the entry's `env` to the project folder and restart the server |
| `Missing --repo` | The server's folder is in no indexed repo. Pass `repo`, or index the repo first |
| `Repo "…" not found` | The repo is not indexed, or its name is spelled differently. Check with `lapis list-code-repos` |
| `repo guard: …` | `index-repo` refuses home folders and folders without `.git`. See [`code-indexing.md`](code-indexing.md) |

## See also

- [`COMMANDS.md`](COMMANDS.md) — the CLI commands behind the tools
- [`CONFIGURATION.md`](CONFIGURATION.md) — settings and environment variables
- [`ARCHITECTURE.md`](ARCHITECTURE.md) — how the parts fit together
