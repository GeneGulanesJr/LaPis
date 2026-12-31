# LaPis — Local AI Memory for Coding Agents

**LaPis is a local, persistent AI memory layer for coding agents.** It gives [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent), [Claude Code](https://code.claude.com/docs/en/overview), [Hermes Agent](https://hermes-agent.nousresearch.com/), and MCP-compatible clients long-term project memory backed by SQLite.

LaPis remembers architectural decisions, bug fixes, project constraints, patterns, discoveries, and previous work across sessions. It also indexes your code and documentation, so the agent can ask who calls a function or what a change would break.

**Local-first:** project memory lives in one SQLite database on your machine, with no hosted memory service and no API keys. What LaPis gives the agent goes to your model provider, like the rest of the conversation. By default LaPis itself sends nothing to a remote service; the optional [judgment layer](docs/JUDGMENT.md) would.

![LaPis banner showing local, persistent AI memory for coding agents](banner.jpeg)

## Walkthrough

A 30-second tour of the LaPis memory lifecycle. The GIF is silent; click it to watch on YouTube with the voiceover.

[![LaPis coding-agent memory walkthrough showing memory types, lifecycle, Dream Cycle, and shipping](repo-media/html-video/lapis-slideshow-walkthrough.gif)](https://www.youtube.com/watch?v=dm5XT0b0jM4)

## Quick Start

Install LaPis for Pi Coding Agent:

```bash
pi install git:github.com/GeneGulanesJr/LaPis
```

Restart Pi. Memory then works by itself; for questions about code, ask the agent to index the repository first. `pi update --extensions` updates LaPis along with your other Pi packages.

For Claude Code, Hermes Agent and other MCP clients, see [Supported Integrations](#supported-integrations). The [tutorial](docs/TUTORIAL.md) walks you through the first steps.

### Requirements

Node.js 20 or newer. npm downloads a prebuilt SQLite module (`better-sqlite3`); if there is none for your platform, npm compiles it, which needs Python 3 and a C++ compiler.

## Supported Integrations

> **Version note.** These pages describe the `main` branch, which `pi install` gives you. The `npx` commands below install release 1.4.0, which differs: its guardrails are on, so agents are refused whole-file reads of indexed code until you set `LAPIS_GUARDRAILS=0`; `index-docs` also stores files that git ignores; and a killed session leaves no summary.

### Pi Coding Agent Persistent Memory

The native Pi extension adds matching memories to your prompts, keeps a summary of each session, and gives the agent tools for memory, code and docs. Install it with the [Quick Start](#quick-start) command above.

Hooks, commands and troubleshooting: [`docs/PI.md`](docs/PI.md).

### Claude Code Persistent Memory

LaPis connects to the [Claude Code CLI](https://code.claude.com/docs/en/overview) with an MCP server and hooks: memory in every session, background indexing of the repository, and a [check gate](docs/COMMANDS.md#check-results-everyday-projects). Run this in your project:

```bash
npx -y @genegulanesjr/lapis claude-code install
npx -y @genegulanesjr/lapis claude-code doctor   # check the install
```

This writes `.mcp.json` (MCP tools), `.claude/settings.json` (hooks) and `.claude/CLAUDE.md` (when to use the tools). Start `claude` in the project and approve the LaPis server when it asks, or in `/mcp`.

Options, hooks and troubleshooting: [`docs/CLAUDE_CODE.md`](docs/CLAUDE_CODE.md).

### Hermes Agent Persistent Memory

LaPis connects to [Hermes Agent](https://hermes-agent.nousresearch.com/) through its MCP client and shell hooks. Hermes gets the LaPis tools, matching memories with every prompt, and a skill. Unlike in Pi and Claude Code, the agent has to save memories itself.

```bash
npx -y @genegulanesjr/lapis hermes install
npx -y @genegulanesjr/lapis hermes doctor   # check the install
```

Then open `~/.hermes/config.yaml`, change `LAPIS_HOME` under `mcp_servers.lapis.env` to your home directory, and restart Hermes. Without this edit, the memories that Hermes saves go to a [database of their own](docs/HERMES.md#lapis_home) and don't come back in its prompts.

Setup, hooks and troubleshooting: [`docs/HERMES.md`](docs/HERMES.md).

### MCP Server

Other MCP clients, such as Cursor, get the LaPis tools without hooks: nothing is recalled, saved or indexed until the agent calls a tool. Let the client start this command in the project folder:

```bash
npx -y @genegulanesjr/lapis mcp
```

Setup, all tools, and [what each integration gets](docs/MCP.md#what-mcp-provides-vs-pi-claude-code-and-hermes): [`docs/MCP.md`](docs/MCP.md).

## Why LaPis?

Coding agents lose useful project knowledge when a session ends, or depend on context files like `CLAUDE.md` and `AGENTS.md` that someone keeps up by hand. LaPis keeps that knowledge in a structured, searchable store: why a decision was made, how a bug was fixed, which constraint a file must respect. The agent gets what matches the task at hand, and a note when the code behind a memory has changed since.

## AI Memory for Coding Agents

- **Persists memory across sessions** - the agent saves decisions, bug fixes, patterns, constraints and discoveries, on its own or when you ask. In Pi and Claude Code, LaPis also notes likely ones by itself, as hints that expire after 7 days.
- **Recalls context automatically** - in Pi, Claude Code and Hermes, each prompt brings the project's memories that match it, the titles of your three newest personal memories, and related titles from your other projects. The agent looks up the rest.
- **Survives compaction and crashes** - Pi and Claude Code sessions keep a summary up to date. The agent gets it back when the conversation is compacted, and a killed session leaves its last one.
- **Keeps memory clean** - a save whose title is close to an earlier memory of the same type and project is held back, and memories lose [trust](docs/COMMANDS.md#symbol-links-and-trust) when the code they name changes. The [Dream Cycle](docs/DREAM_CYCLE.md) hides replaced memories and unused automatic ones, and merges three or more on the same topic, by [fixed rules](docs/DREAM_CYCLE.md#what-it-cleans). What you saved is never hidden for its age alone.

  ![LaPis Dream Cycle for cleaning stale and superseded project memory](repo-media/modules/illustration-dream-cycle.jpeg)

- **Indexes code** - finds the symbols in JavaScript, TypeScript, Python, Go, Rust, SQL, HTML, CSS, shell, JSON and YAML, and who calls what in the first five: see [code indexing](docs/code-indexing.md).

  ![LaPis code indexing and retrieval module for coding-agent memory](repo-media/modules/illustration-memory-code.jpeg)

- **Indexes docs** - Markdown and HTML sections, links, glossary terms, and code examples become searchable: see [documentation commands](docs/COMMANDS.md#documentation).
- **Pre-coding intelligence** - for [prompts that ask for a code change](docs/COMMANDS.md#preflight-results) in an indexed repository, Pi and Claude Code add code that may already do it, related files and docs, and what the repository's own [map for agents](docs/COMMANDS.md#repo-maps) says.
- **Check gate** - LaPis remembers the last `tsc`, ESLint, Vitest, Jest and pytest results. When the agent stops with unchecked edits, or with failures that a check did not report before the session, Pi and Claude Code [send it back](docs/COMMANDS.md#check-results-everyday-projects).
- **Compresses CLI output** - shortens long shell output in Pi, and in any terminal with [`lapis run`](docs/COMMANDS.md#token-saver).
- **Works without an agent** - every [command](docs/COMMANDS.md) runs in a terminal, such as `lapis dashboard` for an overview as JSON. An optional [HTTP API](docs/API.md) serves other programs.

  ![LaPis dispatch flow from coding-agent integration to the local memory backend](repo-media/modules/illustration-dispatch-flow.jpeg)

**Off by default:** [guardrails](docs/CONFIGURATION.md#setting-reference) that block whole-file reads and broad searches, a [project brief](docs/CONFIGURATION.md#context-budget-context) at session start, and [judgments](docs/JUDGMENT.md) by a remote model.

**Not included:** sync between machines or teammates. Each machine has its own memory.

## Architecture

LaPis is one Node.js package with one SQLite database, divided into modules that each own one feature. Thin adapters connect it to the coding agents: the Pi extension, the MCP server, the Claude Code hooks and the Hermes hooks. They all run the same commands, which you can also use in a terminal (`lapis <command>`) and over HTTP (`lapis serve`).

```text
Pi · Claude Code · Hermes · MCP clients · terminal · HTTP
                          |
                       commands
                          |
memory · code index · code analysis · docs · trust · check results · output compression
                          |
             ~/.pi/memory/memory.db (SQLite)
```

Three diagrams show more. GitHub shows the source of an HTML file, not the page, so open the interactive versions from a local clone.

### Architecture Overview

The full stack, from an agent's prompt to a row in the database: [interactive](docs/diagrams/lapis-architecture.html).

### Module Boundaries

Which module depends on which: [picture](docs/diagrams/lapis-module-boundaries.png), [interactive](docs/diagrams/lapis-module-boundaries.html).

### Memory Lifecycle

What LaPis reads, saves and cleans up during a session: [picture](docs/diagrams/lapis-memory-lifecycle.png), [interactive](docs/diagrams/lapis-memory-lifecycle.html).

For the dependency rules see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), and for the owner of each module [`docs/MODULE_MAP.md`](docs/MODULE_MAP.md).

## Benchmarks

What LaPis saves has only been measured on a small scale. On 2026-12-31, Pi with the model `minimax/DeepSeek-Flash` did four coding tasks in an older version of this repository, three times each with and without LaPis (24 sessions). Both sides had the same setup and differed only in LaPis, which held one to three memories written for each task. Each side solved all 12 of its sessions. Thousands of tokens per session, median:

| Task                              | Active, without | Active, with LaPis | All, without | All, with LaPis |
| --------------------------------- | --------------- | ------------------ | ------------ | --------------- |
| Bug fix                           | 48              | 46 (−4%)           | 409          | 560 (+37%)      |
| Two features                      | 141             | 106 (−25%)         | 1,664        | 1,489 (−11%)    |
| Fix plus a policy decided earlier | 175             | 102 (−42%)         | 2,126        | 1,410 (−34%)    |
| All four                          | 138             | 81 (−41%)          | 1,636        | 1,075 (−34%)    |

Active tokens are new input and output. "All" adds the input that the provider read from its prompt cache.

- **What it shows:** the same results for fewer tokens on the larger tasks. Sessions with LaPis were not faster (95 s against 91 s).
- **What it doesn't show:** better code. Both sides solved everything, and solved is a low bar: the given tests pass and the expected files changed. The bug-fix task's tests don't cover its bug.
- **How far it goes:** one model, one repository, four of the benchmark's 13 tasks (the other nine have no valid run yet). Only in the third row did every session with LaPis use fewer active tokens than every session without.

Two other tests:

- **Six questions about this project**, three runs (2026-12-29). Both sides gave all 18 expected facts. With LaPis they took 35,485 active tokens instead of 69,020 (medians per question, added up), but 1,704,734 in all instead of 423,885. That side was an everyday Pi with other extensions and skills, the other a bare Pi, so the difference can't be put down to LaPis alone.
- **An overview of the memory at session start**, 45 sessions (2026-12-31). With the full overview the model kept 77 of 78 earlier decisions, without it 65. That could still be chance (p = 0.125), so [`context.brief`](docs/CONFIGURATION.md#context-budget-context) is off by default.

Reports: [2026-12-29](docs/benchmarks/2026-12-29-large-context.md) with its [raw numbers](bench/baselines/baseline-2026-12-29.json), which also covers the coding tasks, and [2026-12-31](docs/benchmarks/2026-12-31-session-brief.md) on the overview. How to run them: [`bench/README.md`](bench/README.md).

## Website

The LaPis landing page is in [`website/`](website/), a static site without a build step. [`website/README.md`](website/README.md) says how to preview and deploy it.

## Documentation

[`docs/INDEX.md`](docs/INDEX.md) lists every page. The ones you are most likely to need:

- [`docs/TUTORIAL.md`](docs/TUTORIAL.md) - first steps, from saving a memory to asking about code.
- [`docs/PI.md`](docs/PI.md), [`docs/CLAUDE_CODE.md`](docs/CLAUDE_CODE.md), [`docs/HERMES.md`](docs/HERMES.md), [`docs/MCP.md`](docs/MCP.md) - the guide for your agent.
- [`docs/COMMANDS.md`](docs/COMMANDS.md) - every command and its options.
- [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md) - settings, environment variables, the database and what is stored.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) - setup, checks and releases, for changes to LaPis itself.

The [glossary](docs/CONFIGURATION.md#glossary) explains words such as hook, trust and Dream Cycle. The pages describe the `main` branch; the npm release [differs](#supported-integrations).

## FAQ

### What is LaPis?

An open-source, local AI memory system for coding agents. It keeps project knowledge in a SQLite database and gives it back to the agent in later sessions.

### Does LaPis give Claude Code persistent memory?

Yes. `lapis claude-code install` adds an MCP server with the memory tools, and hooks that load and save memory as described in the [Claude Code guide](docs/CLAUDE_CODE.md).

### Does LaPis work with Pi Coding Agent?

Yes, as a native extension. See the [Pi guide](docs/PI.md).

### Does LaPis work with Hermes Agent?

Yes. `lapis hermes install` adds the LaPis tools, hooks that put matching memories into every prompt, and a skill. It needs one edit afterwards: see the [Hermes guide](docs/HERMES.md#quick-start).

### Where does LaPis store its memory?

In the SQLite database `~/.pi/memory/memory.db`, which all your agents and projects share (Hermes after [one edit](docs/HERMES.md#lapis_home)). It is not encrypted. [What gets stored](docs/CONFIGURATION.md#what-gets-stored) lists everything LaPis writes, how long it stays and how to remove it.

### Is LaPis an MCP server?

It includes one: `lapis mcp` serves the LaPis tools to any MCP client. In Pi, Claude Code and Hermes, hooks add what happens between tool calls. [`docs/MCP.md`](docs/MCP.md#what-mcp-provides-vs-pi-claude-code-and-hermes) compares them.

## License

[MIT](LICENSE)
