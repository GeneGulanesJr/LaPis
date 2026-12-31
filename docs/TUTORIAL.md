# Tutorial

A first tour of LaPis: connect your agent, let it remember something, then look at memories, code and docs from a terminal.

## Getting Started

You need Node.js 20 or newer. Install LaPis for the agent you use:

| Agent | Install | Then |
| --- | --- | --- |
| [Pi](PI.md) | `pi install git:github.com/GeneGulanesJr/LaPis` | Restart Pi. |
| [Claude Code](CLAUDE_CODE.md) | In your project folder: `npx -y @genegulanesjr/lapis claude-code install` | Start `claude` there and approve the LaPis server. |
| [Hermes Agent](HERMES.md) | `npx -y @genegulanesjr/lapis hermes install` | Change [one line](HERMES.md#quick-start) in its config and restart Hermes. |
| [Another MCP client](MCP.md) | Add the command `npx -y @genegulanesjr/lapis mcp` to its [MCP settings](MCP.md#quick-start). | Say in its rules file when to use the memory tools. |

Now let the agent remember something:

1. Open the agent in a project and tell it something worth keeping: "Remember that we store dates in UTC, because the reports span time zones." It saves that with the `memory-save` tool.
2. Start a new session in the same project and ask: "Which time zone do we use for dates?" Pi, Claude Code and Hermes get the memory together with your prompt. Another MCP client has to look it up with `memory-search`.

To see what was saved, run this in a terminal:

```bash
npx -y @genegulanesjr/lapis search --query dates
```

You can also use LaPis yourself, in a terminal. The steps below do by hand what the agent does with its tools.

### The `lapis` command

```bash
npm install -g @genegulanesjr/lapis
```

Without a global install, write `npx -y @genegulanesjr/lapis` instead of `lapis` in every command below.

The examples save a made-up decision. To keep it out of your real memory, use a temporary one until you close this terminal. What your agent saved is not in it:

```bash
export LAPIS_HOME="$(mktemp -d)"
```

## Step 1: Save a Decision

```bash
lapis save --project my-project --type decision \
  --title "Use SQLite for storage" \
  --content "Chose SQLite because it needs no server and keeps all data on one machine."
```

`--project` is the name the memory is filed under. Agents take it from the [indexed repository or the folder](MCP.md#project-detection) they work in. Put the decision itself into the title, because overviews show only titles.

## Step 2: Search Memories

```bash
lapis search --project my-project --query "sqlite storage"
```

Search matches whole words, so "database choice" finds nothing here. [How search works](COMMANDS.md#how-search-works) explains the order of the results.

## Step 3: Index a Repository

Go to a git repository of yours, and build its index:

```bash
cd /path/to/my-project
lapis index-repo --path . --name my-project
```

LaPis finds the functions, classes and other symbols in JavaScript, TypeScript, Python, Go, Rust, HTML, SQL, CSS, shell, JSON and YAML files. The folder must be the root of a git repository. In your real memory use the folder's own name, because LaPis also files the memories of the folder under it. [Code Indexing](code-indexing.md) says which files are left out and how to keep the index up to date.

## Step 4: Analyze Code

```bash
# Count commits per file; hotspots needs them
lapis churn --repo my-project

# Complex functions in files that change often
lapis hotspots --repo my-project

# The symbols that most other code depends on
lapis importance --repo my-project --top 5

# Code that fits a description
lapis search-code --repo my-project --query "load the config file" --max-results 3
```

Take the name of a function from these results and ask who calls it:

```bash
lapis call-hierarchy --repo my-project --symbol NAME
```

Your agent can do the same with its `memory-code` tool, but in its own memory, not in the temporary one of this terminal. Claude Code indexes the repository by itself; tell any other agent "Index this repository with memory-code" first. Then ask "Who calls NAME?" or "What breaks if I change NAME?". All of them: [Code Analysis](COMMANDS.md#code-analysis).

## Step 5: Index Documentation

Index Markdown and HTML docs to search them:

```bash
lapis index-docs --path . --name my-project-docs
lapis doc-search --repo my-project-docs --query "installation"
lapis broken-links --repo my-project-docs
```

More, such as a glossary and stale pages: [Documentation](COMMANDS.md#documentation).

## Step 6: Use the HTTP Server (Optional)

Other programs can ask LaPis over HTTP. The server runs until you press Ctrl+C. If port 9100 is taken, add `--port 9200` and use that number below:

```bash
lapis serve
```

In a second terminal:

```bash
curl http://127.0.0.1:9100/health

curl http://127.0.0.1:9100/memory/search \
  -H "Content-Type: application/json" \
  -d '{"query": "sqlite storage", "project": "my-project"}'
```

The server can also run most `lapis` commands, and it stores missions and todos for agents that work together: see the [HTTP API](API.md).

## How Auto-Detection Works

In Pi and Claude Code, LaPis saves a reply that contains a phrase like "going with", "root cause" or "turns out". These saves are hints: they expire after 7 days, and LaPis never adds them to a prompt. The agent finds them with `memory-search` or `memory-load-context`. For anything that should last, ask the agent to remember it. Details: [Pi](PI.md#automatic-saves), [Claude Code](CLAUDE_CODE.md#automatic-saves).

## Session Lifecycle

What Pi and Claude Code do by themselves:

1. **Each prompt**: LaPis adds the memories that match it, the titles of your three newest personal ones and facts about the project, each only once per session. Claude Code also gets the project's most used memories when the session starts.
2. **During the session**: LaPis keeps a summary of the session up to date, so a crash doesn't lose it. The agent gets it back when the conversation is compacted.
3. **When the agent stops**: the [check gate](COMMANDS.md#check-results-everyday-projects) sends it back if it leaves failures that a check did not report before the session, or edits that the last check didn't see.
4. **Session end**: LaPis writes the summary a last time, raises the trust of memories that were used and deletes old history.
5. **Dream Cycle**: at turn 50 and every 50 turns after that, or at the end of a session of 10 turns or more that had none, LaPis hides memories that were replaced and automatic ones that nobody used, and merges three or more on the same topic. The exact rules are in [`DREAM_CYCLE.md`](DREAM_CYCLE.md).

Hermes gets less: memories with each prompt, but no summaries, hints, check gate or Dream Cycle. [`MCP.md`](MCP.md#what-mcp-provides-vs-pi-claude-code-and-hermes) compares the integrations.

## Clean Up

The temporary memory of this tutorial holds the text of the repository you indexed. `echo $LAPIS_HOME` shows its folder: delete it when you are done.

## See Also

- [`COMMANDS.md`](COMMANDS.md): every command and its options
- [`CONFIGURATION.md`](CONFIGURATION.md): settings, and [what gets stored](CONFIGURATION.md#what-gets-stored)
- [`INDEX.md`](INDEX.md): all documentation
