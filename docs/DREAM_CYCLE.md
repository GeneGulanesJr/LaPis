# Dream Cycle

The Dream Cycle keeps the memory database clean. It hides memories that were replaced and automatic notes that nobody used, merges memories on the same topic, and deletes old session records. Age alone never removes a memory: a decision you saved a year ago and never opened again stays.

## When It Runs

| Host | When |
| --- | --- |
| Pi | At turn 50 of a session, then every 50 turns. A turn is one model reply, so one prompt can take many. |
| Claude Code | At turn 50, then every 50 turns. A turn is one finished answer, so that takes 50 prompts. |
| Hermes, other MCP clients | Never. Run `lapis dream` yourself. |

A Pi or Claude Code session of at least 10 turns that ends without a run gets one then. These numbers are settings: see [Lifecycle cadence](CONFIGURATION.md#lifecycle-cadence-dream-checkpoint-retention).

To run it now, use `lapis dream`, or `/memory-dream` in Pi. A run always covers every project in the database. If an automatic run fails, the session goes on.

## What It Cleans

The steps run in this order. *Hidden* means soft-deleted: the memory is gone from search and context, but [its text can still be read for 30 days](#undo-a-cleanup). *Deleted* means gone for good.

| Step | What it does |
| --- | --- |
| 1. Expired | Deletes memories whose expiry date has passed. Memories that LaPis detected in the agent's messages by itself expire 7 days after saving, even if they were recalled. To keep one, save it yourself. |
| 2. Superseded | Hides a memory if another one that is not hidden is recorded as its `duplicate`, or as one that `supersedes` it, with a confidence of at least 0.6. `mark-dup` already hides the duplicate itself, so this step is a safety net. |
| 3. Old checkpoints | Hides every memory of type `progress` or `accomplished` that is older than 7 days and was never recalled. LaPis saves its checkpoints with these types. |
| 4. Old auto-detected | Hides auto-detected decisions, bugfixes, discoveries, architecture notes and patterns that are older than 7 days and were never recalled, unless one of their code links has a trust of 0.3 or more. This only matters for those without an expiry date; step 1 takes the rest. |
| 5. Corrections | Hides memories whose title starts with `CORRECTION:` once they are older than 7 days, even if they were recalled. Correct a memory with `update` instead. |
| 6. Status titles | Hides auto-detected decisions whose title starts like a status message, at any age: `Architecture choice:` followed by `Done!`, `OK`, `Now I`, `Here's what`, `All <number>`, `The complex`, `The symlink`, `Good concern`, `You're right` or `Approved`, and `Constraint identified:` followed by `Here's my review`, `Two issues` or `All errors`. Decisions that you saved yourself stay, whatever their title. |
| 7. Same topic | Merges three or more memories of one project with the same `topic_key` and scope. The first one saved keeps its id and type and receives every text with its title and date; its own title becomes `<topic_key> — consolidated (N entries)`. The others are hidden. Skills, session summaries and memories with an expiry date are left out. Personal memories merge only with each other, so they still show up in every project. |
| 8. Session summaries | Hides all but the newest 10 per project (`retention.session_summaries`). |
| 9. Empty sessions | In a project with more than 5 sessions, keeps the newest 5 ended sessions that saved no memory and deletes the records of older ones, with their stored prompts. |
| 10. Compaction | Applies the [housekeeping rules](#compaction) below. |

`lapis dream` prints a JSON report: a count per step (`phases`) and every hidden memory with its id, title and reason (`cleaned`). `lapis dashboard` shows when the cycle last ran and how much it has cleaned in total.

### What Counts as Recalled

A memory counts as recalled once one of these has happened, no matter how long ago:

- Pi: `memory-search` returned it. Hits marked as partial do not count.
- Claude Code: the agent opened it with `memory-get`.
- CLI: `search` returned it or `get` opened it, with `--session-id`.

Context that LaPis adds by itself does not count. Hermes and other MCP clients record no recalls.

## What It Does Not Do

- It does not remove a memory you saved yourself for being old, unused or low in trust, unless you gave it the type `progress` or `accomplished`.
- It does not shorten your text. Merging keeps every text in full.
- It does not touch code indexes, doc indexes or the records of open sessions.
- No model decides what goes. With [semantic judgments](JUDGMENT.md) on, the report adds a model's opinion on the candidates of steps 2 and 5, and the steps ignore it.

## Undo a Cleanup

A hidden memory stays in the database for 30 days; the first compaction after that deletes it. There is no restore command. Read the text with `lapis get --id N` and save it again. Its code links are gone.

An automatic run does not show what it hid. To list the latest:

```bash
sqlite3 ~/.pi/memory/memory.db "SELECT id, project, title, deleted_at FROM observations WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 20"
```

What was deleted can only come back from your own copy of the database.

## Related Maintenance

### Compaction

Compaction is the housekeeping part. It runs as the last step of every Dream Cycle, and each time a session ends in Pi, Claude Code or Hermes. It:

- deletes expired memories, and hidden ones after 30 days
- hides session summaries beyond the newest 10 per project
- deletes ended session records beyond the newest 25 per project, stored prompts beyond the newest 50, and prompts whose session is gone
- deletes the code links of hidden memories, and the log of trust changes after 90 days
- lowers the [trust](COMMANDS.md#symbol-links-and-trust) of links by 0.05 if their memory was not updated for 90 days, at most once a day

The limits per project are the `retention.*` settings.

At the end of every fifth session, counted over all projects (`compact_every_n_sessions`), LaPis also optimizes the search indexes of memories and prompts. If at least 10% of the database file is free space, it does the same for the indexes of code and docs and shrinks the file. If the write-ahead log (`memory.db-wal`) is larger than 256 MB when a session ends, LaPis tries to empty it.

`lapis compact` does all of this at once. It always rewrites the file and empties the write-ahead log, so afterwards no deleted text is left in either.

### Session Cleanup

`lapis cleanup-sessions` reports how many session records each project has. With `--yes` it cuts them to the newest 10 ended ones per project. See [Maintenance](COMMANDS.md#maintenance) for its flags.
