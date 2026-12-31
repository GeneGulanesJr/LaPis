# Session-start brief: off, index or full (2026-12-31)

**Question:** should a session start with an overview of the project's memory
(`context.brief`, see [CONFIGURATION.md](../CONFIGURATION.md))?

**Answer: not by default.** Over 45 sessions the model kept 65 of 78 needed
decisions without a brief, 72 with `index` and 77 with `full`. Neither gap
passes the rule that was fixed beforehand, so `context.brief` stays `off`.
Neither brief cost extra tokens. To try one in Pi on a 1M window, use `full`: it
did better than `index` here, though that is not proven either. In Claude Code
leave it off: most of the brief does not fit there (see [Limits](#limits)).

## Setup

- Five feature tasks (`bench/realworld/tasks/brief/`). Each one touches four to
  six earlier project decisions that its prompt does not mention, such as "a
  limit above 500 is an error".
- Those decisions sit in a project memory of 194 entries, most of them made from
  this repo's public commit history. No private memories were used.
- Three versions of the same commit (`d8d3a0b`) that differ only in
  `context.brief`. Captured requests confirm that system prompt, tools and
  prompt are identical.
- Hidden scripts run the finished command and check each decision on its own.
  `--self-test` proves them against two known solutions: one that follows the
  decisions passes everything, one that does not know them fails every decision.
- Pi 1.8.0 with `minimax/DeepSeek-Flash` (DeepSeek V4.1 Flash 1214, 1M window,
  thinking high). 45 sessions: three runs of every task and version, as planned
  from the start, none cut off. The first run was published earlier, because the
  model quota had run out. The other two were not looked at until all were done.

## Rule, fixed before the first result

A brief becomes the default when, over sessions paired by task and run, it keeps
at least 10 percentage points more decisions, an exact sign-flip test gives
p < 0.05, and the features work at least as often. If both briefs pass, the
smaller one wins.

## Verdict

From `compare-briefs.js`, over all 45 sessions:

```text
brief-index: not shown to beat off. 8.6 points more decisions kept, p = 0.266 (15 pairs; the lowest possible is 0.000); features work in 15 sessions, 15 with the brief off.

brief-full: not shown to beat off. 14.1 points more decisions kept, p = 0.125 (15 pairs; the lowest possible is 0.000); features work in 15 sessions, 15 with the brief off.
```

- **`index` misses both bars.** It kept more than `off` in four pairs, as much in
  eight and less in three.
- **`full` gained enough, but in too few pairs to rule out luck.** It kept more
  in four pairs, as much in eleven and never less. With only four pairs that
  differ, p cannot go below 0.125, however large the gain.

## Results

| | off | index | full |
| --- | --- | --- | --- |
| Solved (feature works and every decision kept) | 10/15 | 9/15 | 14/15 |
| Feature works | 15/15 | 15/15 | 15/15 |
| Decisions kept | 65/78 | 72/78 | 77/78 |
| Decisions violated | 13 | 6 | 1 |
| Points more kept than off, p | | +8.6, p = 0.266 | +14.1, p = 0.125 |
| Brief size (tokens) | 0 | 4,535 | 13,310 |
| Active tokens, all 15 sessions | 3,312,432 | 2,894,134 | 2,986,482 |
| Effective tokens, all 15 sessions | 56.1M | 46.5M | 53.7M |
| Active tokens, median | 236,765 | 196,895 | 195,916 |
| Effective tokens, median | 3,570,502 | 2,986,783 | 3,510,808 |
| Turns, median | 24 | 23 | 23 |
| Tool calls, median | 57 | 56 | 65 |
| Memories opened (`memory-get`) | 11 | 132 | 125 |
| Sessions that opened one | 5/15 | 15/15 | 12/15 |
| Memory searches | 85 | 33 | 33 |

Decisions kept per task, three runs together:

| Task | off | index | full |
| --- | --- | --- | --- |
| export-import | 15/15 | 15/15 | 15/15 |
| list-memories | 8/18 | 15/18 | 18/18 |
| memory-report | 14/15 | 15/15 | 15/15 |
| merge-projects | 10/12 | 11/12 | 11/12 |
| prune-memories | 18/18 | 16/18 | 18/18 |

Every number per session is in
[2026-12-31-session-brief.json](2026-12-31-session-brief.json).

## What this shows

- **Reaching the model is what counts.** Over all 45 sessions the model kept
  every decision whose text it had read (214 of 214) and none that it had not (0
  of 20).
- **Without a brief, that depends on the model thinking of a search.** It
  searched memory in 13 of 15 sessions and kept 63 of 66 decisions there. The
  other two, both list-memories, broke five of six each: 10 of the 13 misses.
- **Titles decide what gets opened.** All seven misses with a brief are entries
  that the brief showed as a title only: "Error text for agents" five times,
  "Leave a trace after a bulk change" twice. Neither title says what the rule is,
  and the model listed past them. A title that states the decision works in an
  index without being opened.
- **An index can take the place of a search.** The model opened a batch of
  entries early and then searched less (33 times, against 85 without a brief). In
  the three pairs where `index` did worse, the session without a brief found the
  entry that the `index` session had skipped.
- **Part of the lead of `full` over `index` may be luck.** It kept five more. Two
  are the "trace" rule, whose text only `full` showed. The other three are "Error
  text for agents", which both showed as a title only.
- **The full brief paid for text that was not used as such.** 54 of the 125
  entries opened in those sessions were already in the brief in full.
- **No extra cost showed up.** Sessions with `index` used 13% fewer active tokens
  than those without a brief, with `full` 10% fewer. Single sessions range from
  130,000 to 290,000, so this is not a proven saving.

## Limits

- The tasks leave little room for a gain. In three of the five, sessions without
  a brief already kept 47 of 48 decisions, so the result rests on the other two.
- The tasks were written to depend on earlier decisions. Most everyday tasks
  depend on fewer.
- One model, and one host (Pi) with a 1M window. At 200k `full` shrinks from
  15,000 to 3,000 tokens, so its lead may not hold there.
- The result does not carry over to Claude Code, which cuts injected text at
  10,000 characters. Its session-start hook, run on the same 194 memories, shows
  41 of them with `full`: 6 written out, and only 4 of the 13 decisions that the
  tasks rely on, as titles. With `index` it shows 100 titles, all 13 among them.
  A 1M window makes no difference to that. In Pi both list all 194, and `full`
  writes out 46.
- All sessions ran the older commit `d8d3a0b`, so that they could be judged
  together. Memory search (#463) and the last-session part (#464) have improved
  since. Sessions without a brief may do better today.
- The `AGENTS.md` of the task repo tells the model to search memory, which helps
  the "off" version.
- Two or three sessions ran side by side in the first run and six in the other
  two, so wall times are left out.
- The shipped code has two later fixes (`0899e3d`) for a brief with no room left.
  These sessions had room, so they do not touch the result.
- This verdict is final for these sessions. Adding runs now that the result is
  known would weaken the test, so a new round should be judged on its own.
