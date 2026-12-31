# Code Indexing

The code index lets agents search a repo's code and ask who calls what. It holds the full text of every indexed file, the symbols in it (functions, classes, constants and so on), and the imports and calls between them. It is kept in the same local database as the memories.

Claude Code builds and refreshes the index by itself ([auto-indexing](CLAUDE_CODE.md#auto-indexing)). Elsewhere, you or your agent run it:

```bash
lapis index-repo --path /path/to/my-project --name my-project   # build the index
lapis reindex-repo --repo my-project                            # later: read what changed
lapis health-code-repo --repo my-project                        # is it current, did files fail?
lapis search-code --repo my-project --query "database is locked"
```

[`COMMANDS.md`](COMMANDS.md#code-indexing) lists every command and option, [`CONFIGURATION.md`](CONFIGURATION.md#index-quality-symbol_body_lines-search) the settings.

## Names

Every repo has one name, by default the name of its folder. A name belongs to one folder.

- Your agents file the memories of the folder under this name too. If it differs from the folder's name, memories saved before are no longer found.
- Indexing another folder under a used name replaces the first index. Give a second checkout a name of its own.
- Indexing the same folder under a new name renames its index.
- If the folder already has an index and the name belongs to another one, the command fails with `UNIQUE constraint failed` and changes nothing. Remove one of the two with `remove-code-repo` first.
- `--path .` without `--name` calls the repo `.`, so pass a name.
- After moving a repo, run `index-repo` with the new path and the old name. If that fails, Claude Code has probably indexed the new folder already: remove that index and try again.

## Which files are indexed

Files with an extension from the [language table](#languages), except:

- **Folders** named `node_modules`, `dist`, `build` or `coverage`, and all folders whose name starts with a dot, such as `.github`. `vendor`, `target` and `out` are not on this list.
- **What `.gitignore` excludes**, in the repo root and in subfolders. `.git/info/exclude` and your global ignore file are not read.
- **What `.memorycodeignore` excludes.** This file has the syntax of `.gitignore` and is meant for files that git tracks but that you don't want in the index. It works in the repo root only.
- **Environment files and private keys**: `.env`, `.env.*`, `id_rsa` and its siblings, `*.pem`, `*.key`, `*.p12` and `*.pfx`. Secrets in other files are not recognised, so exclude a `credentials.json` yourself.
- **Lock files and tool settings**, such as `package.json`, `tsconfig.json`, `eslint.config.js` and `pnpm-lock.yaml`.
- **Files over 1 MiB, binary files and symbolic links.**
- **Everything past 20,000 files.** Files in `src/`, `lib/`, `pkg/`, `cmd/`, `internal/`, `app/` and `packages/` are taken first.

These limits are fixed. `skip_report`, in the result of `index-repo` and of `health-code-repo`, counts what was left out, and why.

In a git worktree or a submodule, where `.git` is a file, the ignore files of the parent folders count too, up to the first folder that has a `.git` folder.

## Languages

The kinds are the values that `search-code --kind` takes.

| Language | Extensions | Symbol kinds |
| --- | --- | --- |
| JavaScript, TypeScript | `.js` `.jsx` `.mjs` `.cjs` `.ts` `.mts` `.cts` `.tsx` | `function`, `class`, `method`, `constant` (`const`, `let` and `var` with one name, except functions), `test` (`it` and `test` blocks), `dynamic_import`; TypeScript also `interface`, `type`, `enum`, `property` |
| Python | `.py` `.pyw` | `function` (also methods), `class`, `constant` and `type` (variables of the module), `decorator`, `import` |
| Go | `.go` | `function` (also methods), `constant` (`const` and `var` of the package), `import` |
| Rust | `.rs` | `function` (also methods and macros), `class` (structs and `impl` blocks), `enum`, `interface` (traits), `type`, `module`, `import` |
| HTML | `.html` | `id`, `css_class`, `heading`, `component`, `element`, `link_ref`, `form_control`, `meta`, `script`, `style`, `aria`, `data_attr`, `microdata` |
| SQL | `.sql` | `table`, `view`, `index`, `function`, `procedure`, `trigger`, and one symbol for each `alter`, `drop`, `select`, `insert`, `update` and `delete` |
| CSS, SCSS | `.css` `.scss` | `selector`, `custom_property`, `keyframes`, `media_query`; SCSS also `scss_variable`, `mixin`, `include`, `extend`, `import` |
| Shell | `.sh` `.bash` | `function`, `env_var` (variables in capitals) |
| JSON, YAML | `.json` `.jsonc` `.yaml` `.yml` | `config_key`; top-level YAML keys are `config_section` |

The first five rows are parsed with tree-sitter. The others are matched with text patterns, so a symbol there is only its first line.

Imports are followed in JavaScript and TypeScript, in module scripts of HTML files, and in `@import` of CSS files. Calls are also followed in Python, Go and Rust, but a call into another file is matched by name there. [Code Analysis](COMMANDS.md#code-analysis) says what that means for each command.

Some declarations never become a symbol. Use `grep` for these:

- TypeScript: an `abstract class` (its methods are found)
- JavaScript and TypeScript: a function assigned to a property, such as `exports.load = () => …`, class fields in JavaScript files, and the names in `const { a, b } = …`
- Go: `type` declarations, unless the file holds nothing else
- Rust: `const`, `static` and the variants of an enum

## Full and incremental runs

**Incremental** (`reindex-repo`) parses only files whose content changed. If the repo has a new commit since the last run, git names the candidates: files changed between the two commits, uncommitted and untracked files. Otherwise LaPis compares every file with the index. Deleted files, and files you now ignore, leave the index. If you throw away edits that were already indexed and then commit something else, run it twice.

**Full** (`index-repo`, or `reindex-repo --mode full`) starts from scratch. You need it after changing `symbol_body_lines` or `symbol_body_bytes`, and after a LaPis update that recognises more code, because an incremental run skips unchanged files. A full run also deletes what other commands added to the index: run `churn` again before `hotspots`, and `enrich-symbols`, `dupes` and `runtime-ingest` if you use them.

During a full run, searches answer from the old index. LaPis switches to the new one in one step, so a run that fails or is stopped before that changes nothing. Imports, calls and complexity are rebuilt after the switch and are incomplete for some seconds. If a run is stopped at that point, the next `reindex-repo` rebuilds them.

A repo has one run at a time. A second one waits up to 10 minutes, then gives up. A lock left by a process that died doesn't count. From 50 files on, a full run parses with up to 4 threads, or one less than your number of CPU cores if that is lower.

## When the index is out of date

Nothing updates the index while you edit. Run `reindex-repo` after you changed code, pulled or switched branches; Claude Code does so when a session starts. This is how you notice that it is needed:

| Where | Sign |
| --- | --- |
| `health-code-repo` | `stale: true` means that another commit is checked out than at the last run; uncommitted edits don't count. `scan.indexed_file_delta` is how many more files there are now than in the index; it is negative when files were deleted. |
| Analysis commands in a shell, such as `lapis outline` | `_meta.freshness`, see [Code Analysis](COMMANDS.md#code-analysis). |
| `memory-code` over MCP (Claude Code, Hermes, other clients) | After new commits, a line `_meta: freshness: stale_index` with the result. Pi's `memory-code` doesn't show it. |
| `get-code-source --symbol` | `stale: true` on a symbol whose code changed on disk; you then see the old version. For code that only moved, the line numbers are the current ones. |
| `search-code`, `ranked-code-context` | None. They show the indexed text without looking at the file. |

## Background jobs

With 500 or more files to index, `index-repo` runs as a job: it answers with a job ID and indexes in a separate thread. [`async_index_file_threshold`](CONFIGURATION.md#setting-reference) sets that number; `--async true` or `index-repo-async` starts a job for any repo.

```bash
lapis index-status --job 42
lapis list-index-jobs --running true
```

- **A job lives in the process that started it.** In a shell the ID appears at once, but the command ends only when the job does, and Ctrl+C stops the job. An MCP server runs its jobs itself, so they end with the server.
- **Errors are in the job.** You get a job ID even if the [repo guard](#repo-guard) then refuses the folder. Look at `status` and `error`.
- **100% is not the end.** When all files are read, the imports and calls are still to be built. Wait for `status` to become `completed`.
- **A killed job stays `running`** in the list. You can index the repo again right away.
- **`cancel-index` reaches only jobs of its own process.** It works for the MCP server that started the job. In a shell or in Pi it stops nothing.

`index-status` returns the job as JSON; in Pi it is a progress bar. `language_breakdown` counts progress messages, not files.

## Repo guard

LaPis refuses to index a folder that is not a code repo, with an error that starts with `repo guard:`.

- **Always refused**: your home folder, the folders `Desktop`, `Documents`, `Downloads`, `Pictures`, `Music`, `Movies`, `Public` and `Library` in it, and the root of the disk. A repo inside `Documents` is fine.
- **Refused unless you allow it**: a folder without `.git`. That includes the subfolders of a repo, so index its root. For a folder that has no git, set `LAPIS_INDEX_ALLOW_NON_GIT=1`, each time you index or reindex it.

`index-repo` counts the files before it asks the guard, so refusing a very large folder can take minutes.

## Grammar files

The tree-sitter parsers are WebAssembly files in `grammars/`: JavaScript, TypeScript, TSX, Python, Go, Rust and HTML. They are committed and part of the npm package, so there is nothing to install. There is none for SQL, which is why SQL is matched with text patterns.

To update them in a checkout, run `bash scripts/fetch-grammars.sh`. It replaces the JavaScript, TypeScript and TSX files with the latest ones from npm, and tries to build one for SQL (`sql.wasm`), which LaPis then uses. The script doesn't touch the Python, Go, Rust and HTML files.

## Troubleshooting

| You see | What to do |
| --- | --- |
| `repo guard: …` | See [Repo guard](#repo-guard). |
| 0 files indexed | Look at `skip_report`: an ignore rule probably covers them. In a worktree, check the `.gitignore` files of the parent folders too. |
| A symbol is missing | Run `reindex-repo`. Then check that the [file is indexed](#which-files-are-indexed) and that LaPis [knows the declaration](#languages). |
| `hotspots` is empty | Run `lapis churn --repo my-project`. |
| `partial: true` and a `cochange` error | The folder has no git history. The rest of the index is complete. |
| `zero_symbols` in `health-code-repo` | LaPis found no symbol in that file. That is normal for a file that only calls or re-exports something. |
| `Timed out waiting for index lock` | Another run on this repo took longer than 10 minutes. Wait for it or stop it. |
| Pi: `Indexing failed or timed out.` for a large repo | Pi stops a command that is silent for two minutes, and a job is silent. Index the repo in a shell, or set `async_index_file_threshold` above its number of files. |
| Pi: the code index is called stale even after a reindex | Pi's check is a rough guess: it marks every repo with more than 50 source files. Go by `health-code-repo`. |
| Pi: `Repo "undefined" indexed: 0 files, 0 symbols` | The repo was indexed as a job, which this message doesn't know. Check the result with `health-code-repo`. |
| `WASM tree-sitter parser not available` | The npm package `web-tree-sitter` is missing. `index-repo` prints the command that installs it. |
