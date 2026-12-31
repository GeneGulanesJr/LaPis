# LaPis Documentation Index

Every page of the documentation, grouped by what you want to do. New to LaPis? Read the [README](../README.md), then follow the [tutorial](TUTORIAL.md).

The pages describe the `main` branch. The npm release, which `npx` installs, [differs](../README.md#supported-integrations).

## Integration transports

LaPis has one backend and four ways to connect an agent to it:

| Integration | Install | Writes to | What the agent gets | Guide |
| --- | --- | --- | --- | --- |
| **Pi extension** (primary) | `pi install git:github.com/GeneGulanesJr/LaPis` | `~/.pi/agent/settings.json` | Hooks, tools, commands, output compression; no automatic indexing | [`PI.md`](PI.md) |
| **Claude Code** (MCP + hooks) | `lapis claude-code install` | `.mcp.json`, `.claude/settings.json`, `.claude/CLAUDE.md` | Tools, memories in every prompt, check gate, trust sync, background indexing | [`CLAUDE_CODE.md`](CLAUDE_CODE.md) |
| **Hermes Agent** (MCP + shell hooks) | `lapis hermes install` | `config.yaml`, `shell-hooks-allowlist.json` and a skill in the Hermes home | Tools, memories in every prompt, trust sync after edits; no automatic saves, checks or indexing | [`HERMES.md`](HERMES.md) |
| **MCP server** (tools only) | `lapis mcp`, started by the client | The client's own MCP settings | Tools | [`MCP.md`](MCP.md) |

[`MCP.md`](MCP.md#what-mcp-provides-vs-pi-claude-code-and-hermes) compares them point by point.

## Use LaPis

| Topic | Page |
| --- | --- |
| Overview, install, FAQ, benchmarks | [`README.md`](../README.md) |
| First steps: remember, search, index, ask | [`TUTORIAL.md`](TUTORIAL.md) |
| Code index: files, languages, reindexing, background jobs | [`code-indexing.md`](code-indexing.md) |
| Dream Cycle: which memories are cleaned up, when and why | [`DREAM_CYCLE.md`](DREAM_CYCLE.md) |
| Judgment layer: optional, asks a remote decision model | [`JUDGMENT.md`](JUDGMENT.md) |
| Supported versions, reporting a vulnerability | [`SECURITY.md`](../SECURITY.md) |

## Look something up

| Topic | Page |
| --- | --- |
| Commands and options | [`COMMANDS.md`](COMMANDS.md) |
| Trust: how memories follow the code | [`COMMANDS.md`](COMMANDS.md#symbol-links-and-trust) |
| Settings and environment variables | [`CONFIGURATION.md`](CONFIGURATION.md) |
| The database: back up, move, upgrade | [`CONFIGURATION.md`](CONFIGURATION.md#database-and-files) |
| What is stored, for how long, and how to remove it | [`CONFIGURATION.md`](CONFIGURATION.md#what-gets-stored) |
| MCP tools and their parameters | [`MCP.md`](MCP.md#tool-catalog) |
| HTTP API | [`API.md`](API.md) |

## Contribute

| Topic | Page |
| --- | --- |
| Setup, where a change belongs, checks, releases | [`CONTRIBUTING.md`](../CONTRIBUTING.md); [`docs/CONTRIBUTING.md`](CONTRIBUTING.md) points there |
| The overall picture and the dependency rules | [`ARCHITECTURE.md`](ARCHITECTURE.md) |
| What each module owns and may use | [`MODULE_MAP.md`](MODULE_MAP.md) |
| Interactive diagrams | [architecture](diagrams/lapis-architecture.html), [module boundaries](diagrams/lapis-module-boundaries.html), [memory lifecycle](diagrams/lapis-memory-lifecycle.html) |
| Benchmarks: how to run and quote them | [`bench/README.md`](../bench/README.md) |
| Landing page: preview and deploy | [`website/README.md`](../website/README.md) |
| Source of the walkthrough video, a [HyperFrames](https://hyperframes.heygen.com/) composition (`npx hyperframes render`) | [`lapis-slideshow/index.html`](../repo-media/html-video/lapis-slideshow/index.html) |
| CrossHash, a separate, experimental Rust engine | [overview](../crosshash/README.md), [configuration](../crosshash/docs/configuration.md), [languages](../crosshash/docs/language-support.md) |
| Forms for issues and pull requests | [bug report](../.github/ISSUE_TEMPLATE/bug_report.md), [feature request](../.github/ISSUE_TEMPLATE/feature_request.md), [pull request](../.github/pull_request_template.md) |
| Code of conduct | [`CODE_OF_CONDUCT.md`](../CODE_OF_CONDUCT.md) |

GitHub shows the source of an HTML file, not the page, so open the diagrams and the video source from a local clone. [`ARCHITECTURE.md`](ARCHITECTURE.md) shows two of the diagrams as pictures.

## Instructions for agents

Text that agents load. The first page explains which agent gets which file.

| Topic | Page |
| --- | --- |
| Where the agent-facing instructions are | [`SKILL.md`](SKILL.md) |
| Rules for agents that work in this repository | [`AGENTS.md`](../AGENTS.md) |
| Skill of the Pi extension | [`skills/memory-layer/SKILL.md`](../skills/memory-layer/SKILL.md) |
| Short rules, `/memory-layer-protocols` in Pi | [`prompts/memory-layer-protocols.md`](../prompts/memory-layer-protocols.md) |
| Skill for Hermes | [`hermes/SKILL.md`](../hermes/SKILL.md) |

## Records and history

These pages keep what was true on their date.

| Topic | Page |
| --- | --- |
| Changes in each version | [`CHANGELOG.md`](../CHANGELOG.md) |
| Benchmark, 2026-12-31: overview of the memory at session start | [`2026-12-31-session-brief.md`](benchmarks/2026-12-31-session-brief.md) |
| Benchmark, 2026-12-29: with and without LaPis, speed | [`2026-12-29-large-context.md`](benchmarks/2026-12-29-large-context.md) |
| Decision, May 2026: CrossHash and the JavaScript index | [`crosshash-strategy.md`](decisions/crosshash-strategy.md) |
| Plan, October 2026: decision engine (not built) | [`decision-engine-plan.md`](decisions/decision-engine-plan.md) |
| Audit, June 2026: dead code and wiring | [`AUDIT-2026-06-16.md`](AUDIT-2026-06-16.md) |
| Assessment that led to the modules in `src/` | [`ARCHITECTURE_MODULARIZATION.md`](ARCHITECTURE_MODULARIZATION.md) |
| Drafts of the issues for that work | [`GITHUB_ISSUE_BREAKDOWN.md`](GITHUB_ISSUE_BREAKDOWN.md) |
| Old plans and designs | [`superpowers/`](superpowers/) |
