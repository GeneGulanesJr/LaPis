# Session-start brief: off, index or full (2026-12-31)

**Question:** should a session start with an overview of the project's memory
(`context.brief`, see [CONFIGURATION.md](../CONFIGURATION.md))?

**Answer so far: promising, not proven. It stays off by default.** With either
brief the model kept 25 of 26 needed decisions, against 20 of 26 without one, at
no extra cost in tokens. But the gap comes from two of the five tasks, and one
run per task cannot meet the bar that was set beforehand. To try a brief, use
`index`: it did as well as `full` at a third of the size.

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
  thinking high). 15 sessions, one per task and version, none cut off. The plan
  was three runs per task; the model quota allowed one.

## Rule, fixed before the first result

A brief becomes the default when, over sessions paired by task and run, it keeps
at least 10 percentage points more decisions, an exact sign-flip test gives
p < 0.05, and the features work at least as often. If both briefs pass, the
smaller one wins. With five pairs p cannot go below 0.063, so this round could
show a direction but not pass.

## Results

| | off | index | full |
| --- | --- | --- | --- |
| Solved (feature works and every decision kept) | 3/5 | 4/5 | 4/5 |
| Feature works | 5/5 | 5/5 | 5/5 |
| Decisions kept | 20/26 | 25/26 | 25/26 |
| Decisions violated | 6 | 1 | 1 |
| Points more kept than off, p | | +18.3, p = 0.50 | +16.7, p = 1.00 |
| Brief size (tokens) | 0 | 4,535 | 13,310 |
| Active tokens, all five tasks | 1,125,491 | 1,059,117 | 943,815 |
| Effective tokens, all five tasks | 19.7M | 17.1M | 16.9M |
| Active tokens, median | 236,765 | 215,594 | 188,824 |
| Effective tokens, median | 2,663,006 | 3,504,298 | 3,510,808 |
| Turns, median | 22 | 24 | 23 |
| Tool calls, median | 57 | 59 | 73 |
| Memories opened (`memory-get`) | 2 | 42 | 42 |
| Sessions that opened one | 1/5 | 5/5 | 4/5 |
| Memory searches | 21 | 14 | 6 |

Decisions kept per task:

| Task | off | index | full |
| --- | --- | --- | --- |
| export-import | 5/5 | 5/5 | 5/5 |
| list-memories | 1/6 | 5/6 | 6/6 |
| memory-report | 5/5 | 5/5 | 5/5 |
| merge-projects | 3/4 | 4/4 | 3/4 |
| prune-memories | 6/6 | 6/6 | 6/6 |

Every number per session is in
[2026-12-31-session-brief.json](2026-12-31-session-brief.json).

## What this shows

- **Reaching the model is what counts.** Over all 15 sessions the model kept
  every decision whose text it had read (70 of 70) and none that it had not (0
  of 8).
- **Without a brief, that depends on the model thinking of a search.** It
  searched memory in four of five sessions. In the fifth, list-memories, it
  never did and broke five of six decisions.
- **The full brief paid for text that was not used as such.** 18 of the 42
  entries opened in those sessions were already in the brief in full.
- **Titles decide what gets opened.** Both misses with a brief are the same
  entry, "Error text for agents". Its title names the topic and not the rule,
  and the model listed past it. A title that states the decision works in an
  index without being opened.

## Limits

- One run per task. A single session that happens to search, or not, moves the
  result: 4 of the 5 decisions that the index gained come from one task.
- The tasks were written to depend on earlier decisions. Most everyday tasks
  depend on fewer.
- One model, and one host. In Claude Code the brief is shorter, because that
  host cuts injected text at 10,000 characters.
- The `AGENTS.md` of the task repo tells the model to search memory, which helps
  the "off" version.
- The "off" sessions ran as a pilot, three at a time, and the others two at a
  time, so wall times are left out.
- The shipped code has two later fixes (`0899e3d`) for a brief with no room left.
  These sessions had room, so they do not touch the result.

## Continue

Two more runs (30 sessions) would complete the plan. They add to the 15 above
and are judged together with them, by the same rule:

```bash
node bench/realworld/bench-pi-realworld.js --self-test
node bench/realworld/bench-pi-realworld.js --brief --commit d8d3a0b \
  --model minimax/DeepSeek-Flash --runs 1 --first-run 1 --out-dir <folder>   # 15 sessions
node bench/realworld/compare-briefs.js docs/benchmarks/2026-12-31-session-brief.json \
  <folder>/report-run1.json
```

The run stops by itself when the model's quota is used up and keeps what it has.
