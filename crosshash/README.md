# CrossHash

CrossHash is an experimental Rust engine for impact analysis across repositories: if this function or type changes, what depends on it, here and in your other repositories? It extracts entities (functions, types, modules) from source code, stores them and the dependencies between them (edges) in its own SQLite file, and follows the edges backwards.

It is separate from LaPis. LaPis answers code questions with its own JavaScript index (`memory-code`) and never calls CrossHash. The npm package does not contain it, and the two share no data. The reasons are in the [strategy decision](../docs/decisions/crosshash-strategy.md).

## Quickstart

You need a stable Rust toolchain and a C compiler (SQLite and the grammars are built from source). Use a library, an app that calls it, and one of the library's [exported](docs/language-support.md#exported-entities) functions in place of `createUser`:

```bash
cd crosshash
cargo build --workspace
cargo run -p crosshash-cli -- repo add /path/to/library --name library
cargo run -p crosshash-cli -- repo add /path/to/app --name app
cargo run -p crosshash-cli -- index --repo library --no-ai
cargo run -p crosshash-cli -- index --repo app --no-ai
cargo run -p crosshash-cli -- graph blast-radius createUser --repo library --cross-repo
cargo run -p crosshash-cli -- impact --entity createUser --output markdown
```

Index a library before the repositories that use it. Indexing a repository again drops the edges that lead to it from other repositories, so index those again afterwards. `index` without `--repo` takes all repositories in name order and therefore keeps only edges that lead to an earlier name.

`--no-ai` keeps names and signatures from your code on your machine. The [AI step](#ai-step) is on by default.

## Commands

`cargo build` puts the `crosshash` binary in `target/debug/`. Every command accepts `--format json` (the default is text) and `--db <file>` (default: `CROSSHASH_DB`, else `.crosshash/crosshash.db` in the current folder).

| Command                                                                                          | What it does                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repo add <path> --name <name> [--workspace-aware]`                                              | Registers a repository and the languages found in it. A name that exists is replaced and its index dropped. Languages added to the repository later are ignored until you add it again. `--workspace-aware` only labels Cargo and npm workspaces as such.                                                                                          |
| `repo list`, `repo info <name>`, `repo remove <name>`                                            | List repositories, show the counts of one, or delete one from the database.                                                                                                                                                                                                                                                                        |
| `index [--repo <name>] [--incremental] [--no-ai] [--force-ai]`                                   | Parses one repository, or all. `--incremental` skips files whose content did not change. A source file that is not valid UTF-8 stops the run; list it in a `.crosshashignore` file in that repository.                                                                                                                                             |
| `watch [--repo <name>] [--debounce-ms <ms>]`                                                     | Runs an incremental index 2000 ms after a file changes under a repository's folder. Keep the database outside that folder: writing to it counts as a change.                                                                                                                                                                                       |
| `entity lookup <name> [--repo <repo>] [--all]`                                                   | Finds entities in one repository, or in all (the default).                                                                                                                                                                                                                                                                                         |
| `entity hash <name> --repo <repo>`                                                               | Prints the five hashes of an entity.                                                                                                                                                                                                                                                                                                               |
| `graph callers <name> --repo <repo> [--depth <n>] [--cross-repo]`                                | What uses an entity, 2 levels deep by default. `graph callees` takes the same flags and shows what the entity uses.                                                                                                                                                                                                                                |
| `graph blast-radius <name> --repo <repo> [--cross-repo]`                                         | Everything that depends on an entity, at any depth.                                                                                                                                                                                                                                                                                                |
| `graph path-between <from> <to> --repo <repo>`                                                   | The shortest dependency path, as entity IDs.                                                                                                                                                                                                                                                                                                       |
| `graph cycles --repo <repo>`                                                                     | Groups of entities that depend on each other.                                                                                                                                                                                                                                                                                                      |
| `graph validate-edges --repo <repo>`                                                             | Counts edges that lead to deleted entities.                                                                                                                                                                                                                                                                                                        |
| `impact --entity <name> [--output json\|markdown\|sarif]`                                        | The impact report, see below.                                                                                                                                                                                                                                                                                                                      |
| `discover-edges [--repo <name>] [--static-only] [--dry-run] [--validate] [--no-ai] [--force-ai]` | `--force-ai` runs the AI step between all indexed repositories, so leave out `--repo`. Otherwise the command only adds the edges inside each repository again, as `index` does. `--dry-run` and `--validate` change nothing: they count the exported entities, or the AI suggestions that wait for a decision, and list them with `--format json`. |
| `feedback accept <id>`, `feedback reject <id>`                                                   | Decides on an AI suggestion. `feedback stats` counts past decisions, `feedback export --format json` lists them.                                                                                                                                                                                                                                   |
| `ai-stats`                                                                                       | Totals of the last 1000 AI requests.                                                                                                                                                                                                                                                                                                               |
| `serve [--addr <ip:port>] [--api-key <key>]`, `mcp`                                              | See [HTTP API and MCP server](#http-api-and-mcp-server).                                                                                                                                                                                                                                                                                           |

Entity names must match exactly, without the class or module in front. If several entities in a repository share a name, `graph` and `entity hash` take the first one.

### Reading an impact report

Pass `--entity`: without it the report covers only the first entity in the database. Every entity with exactly that name counts as changed, in every repository. An unknown name gives an empty report, not an error. Dependents are followed for up to 8 steps, over edges with a confidence of 0.5 or more.

The report does not know what you changed. Read the affected entities, not the risk rating: without edges from the AI step, the rating is always low. JSON lists entities by ID, Markdown gives totals, and SARIF results have no file location. For names and files, use `graph blast-radius` with `--format json`. (On `impact` itself, `--format json` overrides `--output`.)

`--source`, `--target` and `--all` only set which repositories the report counts (by default all registered ones). `--commit` and `--diff` are accepted but do nothing.

## Architecture

1. Collect source files. `.gitignore` and `.crosshashignore` are followed, and anything named `node_modules`, `target`, `vendor`, `.git`, `dist` or `build` is skipped.
2. Parse them with Tree-sitter and extract entities. Each gets five BLAKE3 hashes: signature, content, structure, identity and context. `impact` does not compare them yet.
3. Add the edges inside the repository: calls, imports, inheritance and nesting. They come from [text rules](docs/language-support.md#edges), not from a compiler.
4. Add edges to other repositories by text match: an entity depends on an exported entity elsewhere if its name, signature, calls or imports contain that name. Short, common names give false hits.
5. Store everything in SQLite (WAL mode). `graph` and `impact` read only that.

## Language Support

CrossHash recognises 21 languages and extracts entities from 16 of them. See [language-support.md](docs/language-support.md).

## HTTP API and MCP server

`crosshash serve` answers on `127.0.0.1:3000`. With `--api-key`, every request needs the key in an `x-api-key` header. Without a key, `--addr` refuses `0.0.0.0` and `::` but accepts any other address, so set a key for anything but localhost. The API cannot index; do that on the command line.

| Route                     | JSON body                                    | What it does                                                          |
| ------------------------- | -------------------------------------------- | --------------------------------------------------------------------- |
| `GET /v1/repos`           |                                              | Lists repositories                                                    |
| `POST /v1/repos`          | `path`, `name`, optional `workspace_aware`   | Registers a repository                                                |
| `POST /v1/impact`         | `entity`, optional `source`, `target`, `all` | Returns the impact report                                             |
| `POST /v1/discover-edges` | optional `repo`                              | Lists exported entities and counts stored edges; it discovers nothing |
| `POST /v1/feedback`       | `edge_id`, `decision` (`accept` or `reject`) | Decides on an AI suggestion                                           |
| `GET /v1/ai-stats`        |                                              | Totals of the last 1000 AI requests                                   |

`crosshash mcp` is an MCP server over stdio, but standard MCP clients get no answer from it yet: it waits for a `Content-Length` line before each message, while MCP sends one JSON message per line. It defines nine tools: `crosshash_list_repos`, `crosshash_entity_lookup`, `crosshash_entity_context`, `crosshash_graph_traverse`, `crosshash_impact`, `crosshash_feedback`, `crosshash_discover_edges` (counts only), `crosshash_diff` (does not compare versions yet) and `crosshash_index` (only points to the command line).

## AI step

`impact`, `graph` and `entity` never call a model. `index`, `watch` and `discover-edges` can: an optional step, on by default, asks a language model for dependencies between repositories that the text match misses.

- **When:** during `index` and `watch`, if another repository with exported entities is indexed, and this one is new or its exports were added or removed. `--force-ai` asks whether or not something changed. `discover-edges` asks only with `--force-ai`.
- **What is sent:** for each pair of repositories, their languages, the name, kind and signature of every exported entity, and your earlier accept and reject decisions. File paths and whole files are not sent. A signature is cut out by a simple text rule, so it can contain the value of a constant or part of a short body. `discover-edges --dry-run --format json` shows the entities without sending them.
- **Where to:** `api.z.ai`, unless the [configuration](docs/configuration.md) names another provider. The request is sent even if no API key is set.
- **Keep it off:** `index --no-ai` for one run. `watch` has no such flag, so [switch the step off](docs/configuration.md#switch-the-ai-step-off) before you use it.
- **What comes back:** suggestions with a confidence of 0.95 or more become edges without review. The others wait for `feedback accept` or `feedback reject`; `discover-edges --validate --format json` lists them with their IDs. Parsing a file again drops the AI edges of its entities.
- **Cost:** `ai-stats` shows an estimate based on the number of entities, not the provider's figures. There is no spending limit.

## Crates

| Crate                             | Description                                                                 |
| --------------------------------- | --------------------------------------------------------------------------- |
| `crosshash-core`                  | Shared types, errors and the direction of edges                             |
| `crosshash-parser`                | File collection, language detection, Tree-sitter parsing, entity extraction |
| `crosshash-hash`                  | BLAKE3 hashes of entities and files                                         |
| `crosshash-graph`                 | SQLite storage, static edges, graph traversal, cycles                       |
| `crosshash-git`                   | Git access through libgit2                                                  |
| `crosshash-ai`                    | AI settings, the check that decides when to ask, prompt, model client       |
| `crosshash-impact`                | Impact analysis, rating, reports                                            |
| `crosshash-cli`                   | The `crosshash` binary                                                      |
| `crosshash-api`                   | HTTP API (Axum)                                                             |
| `crosshash-mcp`                   | MCP server                                                                  |
| `crosshash-bench` (in `benches/`) | Timing program: `cargo run --release -p crosshash-bench`                    |

## CI

`.github/workflows/crosshash-ci.yml` runs `cargo fmt --check`, `cargo clippy` (warnings fail the build), `cargo test` and `cargo build` on every push and pull request that changes `crosshash/` or the workflow itself.
