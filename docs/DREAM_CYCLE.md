# Dream Cycle

The Dream Cycle is LaPis' memory-quality cleanup pass. It targets stale or low-value memory, not old memory.

It runs **inside active sessions**: when the turn counter reaches **turn 50** (`dream.first_turn`) and then every 50 turns (`dream.every_n_turns`; see Issue #194 / PR #195). Before that change it ran per project every 10 sessions after `session-end`; the trigger moved into the session so the cycle can act on fresh turn context. A 6-month-old valid decision should stay; a 1-day-old superseded setup note can be removed or consolidated.

For databases created before the trigger moved, run the one-shot retroactive cleanup:

```bash
node memory-store.js cleanup-sessions
```

This consolidates accumulated `session_summary` observations into one per project and prunes empty/orphaned sessions. The in-session cycle keeps the newest `retention.session_summaries` (10) per project.

## What It Cleans

| Phase               | What it cleans                                                   | Why it is stale                      |
| ------------------- | ---------------------------------------------------------------- | ------------------------------------ |
| Superseded          | Memories with `duplicate` or `supersedes` relations.             | A newer memory replaces it.          |
| Stale auto-progress | `progress` and `accomplished` entries with zero recall.          | Never useful, just noise.            |
| Stale auto-detected | Auto-detected decisions with zero recall and low trust.          | Pattern-matched junk never acted on. |
| Stale corrections   | Titles starting with `CORRECTION:`.                              | Should have used `update` instead.   |
| Replaced configs    | Superseded setup/config memories.                                | Setup information was replaced.      |
| Noise titles        | Auto-saved decisions matching known low-value title patterns.    | Session progress, not a real decision. |
| Topic consolidation | 3+ memories sharing a `topic_key` merged into one entry.         | Better represented as a single consolidated memory. |

## What It Does Not Do

- It does not delete memory because of age alone.
- It does not replace explicit user decisions with inferred memories.
- It does not run only at session end. A session of at least `dream.session_end_min_turns` (10) turns that never reached turn 50 gets one run when it ends, after its summary is saved.

## Related Maintenance

`compact` is separate housekeeping. It prunes dead links, decays trust, runs SQLite vacuum, and optimizes FTS5.

`dream` is semantic cleanup. It reviews whether memories are superseded, never recalled, low-trust, or better represented by an existing updated memory.
