# Contributing to LaPis

This guide covers setup, where a change belongs, the checks, and releases. To see how the code fits together, read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) first.

## Setup

You need git and Node.js 20 or newer.

```bash
git clone https://github.com/GeneGulanesJr/LaPis.git
cd LaPis
npm install
```

`npm install` downloads a prebuilt SQLite module. If there is none for your platform, npm compiles it, which needs Python 3 and a C++ compiler.

Commands that you run from a checkout use your real memory database in `~/.pi/memory/`. Give them another home while you work:

```bash
export LAPIS_HOME="$(mktemp -d)"
node memory-store.js stats
```

The tests do this on their own.

To try your checkout in Pi, run `pi install /path/to/LaPis`. To try it in Claude Code, run this in the project where you want to use it:

```bash
node /path/to/LaPis/memory-store.js claude-code install --bin /path/to/LaPis/memory-store.js
```

## Baseline verification commands

Run these before you open a pull request. CI runs them too.

```bash
npm test                            # unit and integration tests
node test/smoke-cli.js              # most CLI commands, each in its own process
npm run check                       # lint and format check
npx tsc --noEmit -p tsconfig.json   # type check
```

`npm run lint:fix` and `npm run format` fix most of what `npm run check` reports. Lint warnings do not fail the check, errors do. The format check also covers Markdown files outside `docs/`, such as this one.

## Where to add a feature

[`docs/MODULE_MAP.md`](docs/MODULE_MAP.md) lists every module with what it owns and what it may use. Put new behavior in the module under `src/` that owns the feature, even when a neighboring file in `commands/` or `services/` still holds older code.

| You want to                              | Change                                                                                                                                                          | And also                                                                                                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a CLI command                        | A router in `src/cli/commands/`, with its flags in `USAGE`. It reads the arguments and calls the feature module.                                                | Its name in `COMMAND_ROUTERS` in `src/cli/gateway.js` (a new router file is registered there too), a call in `test/smoke-cli.js`, and `docs/COMMANDS.md` |
| Add a `memory-code` or `memory-doc` mode | `src/platform/tool-catalog.js`, which Pi and MCP both read                                                                                                      | The mode lists in `prompts/memory-layer-protocols.md` (a test compares them), `AGENTS.md` and `hermes/SKILL.md`                                          |
| Add or change an agent tool              | `extensions/memory-layer/tools/` for Pi and `src/mcp/tools.js` for the rest. A test compares the two.                                                           | `docs/MCP.md` and the tool table in `docs/PI.md`                                                                                                         |
| Change what a hook does                  | `src/hooks-engine/` when hosts share it, else `extensions/memory-layer/hooks/`, `src/claude-code/handlers/` or `src/hermes/hook.js`                             | The guide of that host in `docs/`                                                                                                                        |
| Add a setting                            | `DEFAULTS` in `config.js`. A new section also goes into the list in `loadConfig()`.                                                                             | `docs/CONFIGURATION.md`                                                                                                                                  |
| Add a table or a column                  | `schema.sql`, plus a new migration at the end of `MIGRATIONS` in `db.js`. New databases run both, so the migration must accept that the table or column exists. | A test with a temporary database                                                                                                                         |
| Add a language                           | The parser in `parse-code.js`, and the extension lists in `utils.js`, `src/code-index/parser-registry.js` and `src/code-index/scope-builder/index.js`           | A grammar in `grammars/`, see [grammar files](docs/code-indexing.md#grammar-files)                                                                       |

If two feature modules seem to need each other, stop. Pass the data in from the router, or use the module that already connects the two, such as `src/trust-sync/` for memories and code.

## Project structure

```text
extensions/memory-layer/            Pi extension
src/                                feature modules, host adapters, CLI, HTTP server
commands/, services/, data-access/  older live code, called from src/
memory-store.js, cli.js             the lapis program
db.js, schema.sql                   database and migrations
skills/, prompts/, hermes/          text that agents load, shipped in the npm package
grammars/                           tree-sitter parsers
scripts/                            maintenance, package checks, pre-commit hook
test/, bench/                       tests; benchmarks (see bench/README.md)
docs/, website/                     documentation; landing page
crosshash/                          CrossHash, an experimental Rust engine with its own README
```

## Dependency boundaries

[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#dependency-rules) holds the rules and the few places that still break them. `test/import-boundaries.test.js` fails when one of five feature modules imports a module that it must not know. The other rules are up to review.

## Adding or changing modules

When a pull request adds, removes or renames a module, or changes what it may depend on:

1. Update [`docs/MODULE_MAP.md`](docs/MODULE_MAP.md).
2. Update the module-boundary comment at the top of the module's entry point.
3. If a dependency must never exist, add it to `FORBIDDEN_IMPORTS` in `test/import-boundaries.test.js`.

## Tests

Tests live in `test/` and use Vitest. Some modules have their own folder there, such as `test/hooks-engine/` and `test/claude-code/`; sample files are in `test/fixtures/`. Run one file with:

```bash
npx vitest run test/config.test.js
```

- Every test file gets its own `LAPIS_HOME` in a temporary folder. LaPis refuses to open your real database under Vitest.
- Test a feature module directly, without starting Pi. Test anything that touches storage against a temporary database.
- Test a router only for how it reads arguments and what it calls.
- When a feature can fail, test that it returns an error and leaves the other features working.
- A failing test is retried twice, so look for `retry` in the output of a test that you suspect.
- `npm test` lists every test, which is about 400 KB of text. `npx vitest run --reporter=dot --silent` prints little more than failures and totals. Use it in Claude Code: with longer output, the check gate never sees the result.
- The files under `exclude` in `vitest.config.mjs` do not run: all of `test/agent-intel/` and four more. To run them, take them off that list.
- The smoke test counts a command that answers with an `error` as passed. It finds crashes, not wrong answers.

### Mutation tests

Mutation tests change the code on purpose and check that a test notices. They are slow, optional and not part of CI.

- `npm run test:mutation` covers the five files named in `stryker.config.mjs`: memory search, context, duplicates, recall and memory storage. It fails below a score of 60 and writes `reports/stryker-report.html`.
- `npm run test:mutation:diff` covers every file in `src/` instead.

Both reuse the results of the previous run. To run them before each commit that touches `src/memory-domain/` or `src/platform/storage/repositories/memory.js`, enable the hook in `scripts/hooks/`:

```bash
git config core.hooksPath scripts/hooks
```

`git commit --no-verify` skips it once.

## Pull requests

- Open pull requests against `main`. Every CI check should pass before the merge.
- If a change alters what an existing test expects, change the test in the same pull request and say why in the description.
- Add changes that users notice to `CHANGELOG.md`, under `## [Unreleased]`.
- Commit messages start with a type and an optional scope, for example `fix(search): …`.

## CI

| Workflow                 | Runs on                            | What it checks                                                                                                                                                                                                  |
| ------------------------ | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test.yml`               | Pushes and pull requests to `main` | Audit of the production dependencies, lint, format, types, tests, files in the npm package, the smoke test, and indexing this repository. On pull requests also `verify-scan`, which looks for weakened proofs. |
| `pack-verify.yml`        | The same, and every release        | Installs the packed npm package the way a user would and runs a few commands. Locally: `bash scripts/verify-packed-package.sh`.                                                                                 |
| `hermes-pack-verify.yml` | The same as `test.yml`             | Installs, checks, uses and uninstalls the Hermes integration from the packed package. Locally: `bash scripts/verify-hermes-packed.sh`.                                                                          |
| `codeql.yml`             | The same as `test.yml`, and weekly | CodeQL security analysis of the JavaScript, TypeScript, Rust and workflow files, without `test/` and `bench/`.                                                                                                  |
| `crosshash-ci.yml`       | Changes in `crosshash/`            | Rust format check, Clippy, tests and build.                                                                                                                                                                     |

## Releasing

1. Set the new version in `package.json` and `package-lock.json`: `npm version 1.2.3 --no-git-tag-version`.
2. To record the release in `CHANGELOG.md`, rename `## [Unreleased]` to `## [1.2.3] - YYYY-MM-DD` and add an empty `## [Unreleased]` above it.
3. Update the version note under "Supported Integrations" in `README.md`, which says how the npm release differs from `main`. If nothing differs any more, remove it, and the sentences in `README.md` and `docs/INDEX.md` that link to it.
4. Merge to `main`. The workflows do the rest.

A push to `main` that changes `package.json` starts `auto-release.yml`. When the version has no tag yet, the workflow runs lint, tests and `pack-verify.yml`, pushes the tag `v1.2.3`, creates a GitHub Release with generated notes, and calls `publish.yml`. That workflow repeats the checks, stops when the tag and `package.json` disagree, and publishes to npm. When the version already has a tag, nothing is released.

Both workflows can also be started by hand on GitHub, and publishing a GitHub Release by hand starts `publish.yml`. Started by hand, `publish.yml` publishes the branch or tag that you select; its `tag` field is only compared with `package.json`.

### Why OIDC trusted publishing?

npm trusts the workflow itself, so no npm token is stored anywhere. For that, the package settings on npmjs.com must list the workflow as a trusted publisher. It also needs npm 11.5.1 or newer, which is why the publish job runs on Node 24 and updates npm first.
