---
name: lapis
description: "Persistent coding memory and code index (MCP server 'lapis'): recall and save decisions, ask who calls what, search code and docs."
version: 1.0.0
author: LaPis
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [memory, coding, mcp, lapis, sqlite, code-index]
    related_skills: [hermes-agent]
---

# LaPis: memory and code index

LaPis keeps memories across sessions and an index of code and docs, on this machine. Its hooks add matching memories to user messages ("Memory Context") but save nothing: save what is worth keeping yourself.

## Memory

- `mcp_lapis_memory_search` (`query`): before a decision, so settled questions stay settled. A hit with `partial: true` holds only a snippet.
- `mcp_lapis_memory_get` (`id`, or `ids: [1, 2]`): the full text.
- `mcp_lapis_memory_load_context` (`query`): everything on a topic. Without `query`: the last session and a list of the memories.
- `mcp_lapis_memory_save` (`title`, `content`, `type`): decisions, bug fixes, constraints, patterns, discoveries. It compares the title with all of the same type in the project: `potential_duplicate` means nothing was saved, so update the match, or repeat with `force: true` if it is a different fact. Options: `scope: "personal"` for every project, `expires_in: "7d"`.
- `mcp_lapis_memory_update`, `mcp_lapis_memory_delete` (`id`): only when the user says a memory is wrong or the code shows it. Correct it in place; don't save a correction entry.
- `mcp_lapis_memory_related` (`id`): memories about the same code.

`type`: decision, bugfix, architecture, pattern, discovery, config, preference or learning. `content`:

```
**What**: …
**Why**: …
**Where**: file or symbol
**Learned**: …
```

A saved decision stands until the user changes it: follow it and cite it. If the code now contradicts it, say so and ask first.

## Code and docs

Use `read_file` and `search_files` for reading and exact names. Ask LaPis what they cannot answer: who calls what, what a change breaks, how something works.

- `mcp_lapis_memory_code` (`mode`, `repo`): `search` and `ranked-context` (`query`); `source`, `callers`, `callees`, `blast-radius`, `hierarchy` (`symbol`); `outline` (`file`); `coding-context` (`symbol` or `file`); `preflight`, `agent-pack` (`task`); `audit-diff` (`files`); `deps`, `complexity`, `churn`, `hotspots`, `cycles`, `importance`, `coupling`, `extractable`, `dead-code`, `dupes`, `signal-chains`, `layer-violations`, `enrich-symbols`, `health`, `proof-state` (latest test and lint results).
- `mcp_lapis_memory_doc` (`mode`, `repo`): `search`, `code-examples` (`query`); `section`, `tutorial-path` (`section`: the id of a search hit); `backlinks` (`doc_path`); `outline`, `glossary`, `broken-links`, `orphans`, `coverage`, `stale-pages`, `duplicates`.

`repo` is the indexed name. `mcp_lapis_memory_code` takes the repo Hermes was started in when you leave it out, and `search` and `ranked-context` search every indexed repo with `all`; `mcp_lapis_memory_doc` needs it. Not indexed yet: mode `index-repo` with the full `path`; the answer says what the `repo` is called. For docs `index-docs`, with the same `name`. A large repo returns a `jobId`: follow it with `mcp_lapis_index_status` (`job`), stop it with `mcp_lapis_cancel_index`.

Nothing refreshes the index for you: run `reindex-repo` (docs: `reindex-docs`) after larger changes, and `mcp_lapis_memory_sync_code_trust` (`repo`) after git pull, checkout, merge or rebase.

## Pitfalls

- Memories belong to the project folder Hermes was started in.
- Memories from Pi or Claude Code are missing, or a repo indexed in a terminal is "not found": the tools use another database. Tell the user to run `lapis hermes install` again and restart Hermes. It also says whether older memories of Hermes are waiting to be copied.
- Error texts name CLI flags: `Missing --repo` means the argument `repo`.
- LaPis refused a read or search: read with `offset` and `limit`, or use `outline` or `search`.
- `mcp_lapis_memory_save_classified` lets a DecisionMCP service check the text first. Without one it saves unchecked and says so in `decision_warning`.
