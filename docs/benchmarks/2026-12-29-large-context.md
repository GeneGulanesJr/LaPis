# Large-Context Modernization Benchmark — 2026-12-29

Benchmarks the merge of PR #454 (`5f0d7a0`, "large-context modernization") against the committed
`bench/baselines/baseline-2026-10-05.json` and records a new baseline at
`bench/baselines/baseline-2026-12-29.json`.

**Question:** did large-context tuning actually reduce tokens / turns per solved task without losing
answer quality — or did it just make injected context bigger?

**Verdict (short):** on the paired knowledge-retrieval pack it reduced the money metrics — **active
tokens per solved task −49%** (per-task median sum 69,020 → 35,485; per-run median 63,913 → 37,253,
−42%), **turns −22%** (median 32 → 25), **tool calls −51%** (median 41 → 20) with **facts unchanged
18/18**. It did grow the injected block (UPS stdout 1,971 → 6,082 bytes; positive-task blocks avg
4,711 chars, max 7,681, ceiling 12,000 not hit), but that block is ~2k tokens while the saved turns
are worth far more. **Effective tokens did NOT improve** (ON 1.85M vs OFF 439k per-run median) — but
that number is dominated by an ON/OFF harness asymmetry (the ON side loads the real user environment:
50,604 chars of skills + global `AGENTS.md` + extra extension tool schemas ≈ 33k-token system prompt
vs 4k for vanilla Pi), **not** by the memory block. The realworld smoke is **invalid as a memory
comparison** (memory-on received 0 seeded memories — see below).

Environment: macOS 27.2.1 / Apple M4 / Node v26.10.0 / better-sqlite3 12.11.1,
commit `5f0d7a0523178797d675b4efaba86dfad7547a55` (main, clean production tree), Pi model
`minimax/DeepSeek-Flash` (contextWindow 1,000,000, thinkingLevel high).
**OS caveat:** the 2026-10-05 baseline was recorded on a Windows 10 i5 box. Absolute ms (and test
wall times) are not comparable across OS/CPU — compare shape and magnitude only.

All writing benches ran against `LAPIS_HOME=/tmp/lapis-bench-20261229` (fresh sqlite backup of the
live `~/.pi/memory/memory.db`, 980 MB, no user config → heuristic judgment), never the live DB.
The dataset is much larger than October's (observations 960 → 3,210; recall_log 177 → 34,646; 552k
indexed symbols across 11 repos), so raw byte totals are not directly comparable either.

---

## Stage 0 — no-LLM benches

| Bench | 2026-10-05 (Windows i5) | 2026-12-29 (macOS M4) | Verdict |
|---|---|---|---|
| `bench-tokens` totals | 5,837 rows / 1,227,182 raw / 648,002 compact / −47% | 3,003 rows / 627,684 raw / 391,740 compact / −38% | raw down mostly from dead-code algorithm fixes (4,735→1,844 rows); compact ratio −9pp from payload shape; **not** a #454 regression |
| `bench-tokens` `call-hierarchy` raw | 16,407 B | 21,179 B (+29%) | expected: P3 body_preview 5→50 lines / 8 KB |
| `bench-tokens` `import-graph` raw | 85,464 B | 96,150 B (+13%) | bigger bodies |
| `bench-tokens` `dead-code` raw | 931,410 B (4,735 rows) | 380,759 B (1,844 rows) | row-set shrank; algorithm fixes since Oct |
| `mcp-cold` init median | 545 / 689 ms (spread 144) | 175 / 135 ms (spread 40) | faster box |
| `mcp-warm` p50/p90 | see baseline | memory-search 1.19/1.86 · get 0.27/0.38 · code_search 3.99/4.77 · outline 0.10/0.18 · doc_search 0.10/0.15 · related 0.14/0.25 · preflight 382/401 · agent-pack 350/367 · save 0.27/0.41 ms | memory-search returns content (1,200 chars) with candidate pool 200 and stayed ~1 ms; code search returns 20 rows (11.2 KB) at ~4 ms |
| `hooks-bench` p50 (2 runs) | Read 143–147 · Bash 162–178 · UPS 704–824 ms | Read 65–67 · Bash 66–70 · UPS 640–670 ms | UPS wall same magnitude on a faster box despite larger payload |
| UPS injected stdout bytes | 1,971 | 6,082 (3.1×) | expected: block ceiling 1,800 → 12,000; actual block is task-dependent |
| `cli-one-shot` p50 | stats 392–410 · search 367–578 ms | stats 89–90 · search 92 ms | faster box |
| `memory-soak` 3,000 calls | 69→129 MB | 80→114 / 118 MB, 0 errors | same shape, no leak |
| test suite | 470–486 s, 17F / 2,378P | 38.9 s, **0F / 2,837P** (219 files) | platform + test fixes since Oct |

Notes on individual rows:

- **`bench-tokens`**: the `--reindex` path was blocked twice on this box and the harness was fixed
  (bench-only): `remove-code-repo` takes ~35 s on a large index (old 10 s timeout), and
  `index-repo` auto-switches to async above 500 files (599 here) — the run used
  `LAPIS_ASYNC_INDEX_THRESHOLD=5000` for a synchronous reindex. `reindex-repo` **clears**
  `churn_metrics` and does not rebuild them, so `hotspots`/`blast-radius` were empty until
  `churn --repo LaPis --refresh` was run (also fixed in the bench run order, noted as a finding).
  Probe of the one-shot retrieval changes: `memory-search` returns `content` (1,200 chars, rows 1,
  `search_max_rows` 200); `search-code` returns 20 results (11.2 KB, snippets up to 258 chars, `… (+N
  more)` markers present).
- **`mcp-warm` preflight / agent-pack**: 382 ms / 350 ms vs 61–79 ms in October. Attribution measured
  in-process: enforcing the small limits (3/2/1) drops preflight by ~130 ms (~30%); the rest is
  dataset scale (3,210 vs 960 observations, 552k symbols) and platform. Real cost, not a free win.
- **Spill dir**: `bench-tokens` never invokes output compression, so the temp spill dir stayed
  empty (0 files / 0 bytes). Behaviour verified with `test/output-compression-spill.test.ts` (8/8
  pass): raw output is written byte-identical to `<db_dir>/spill/<hash16>.txt`, the prefix names file
  and line count; `mode: auto` **skips** outputs <1% of a ≥200k window (so the 1M-window ON side
  wrote **0** spill files across all paired/realworld runs); `aggressive` overrides; missing window
  compresses. There is no spill cleanup/prune — files accumulate (content-hash deduped).

## Stage 1 — long-session simulation (`bench/long-session-cadence.js`)

400-turn simulated session with the merged defaults, against the temp `LAPIS_HOME`:

| Check | Expected (PR #454) | Observed | OK |
|---|---|---|---|
| Dream fires | 50/100/…/400 (8×, was 1×) | `[50,100,150,200,250,300,350,400]` (8) | ✓ |
| Checkpoint interval | 25 turns or 5 edited files | 16 fires on turn-only (was 40 at every 10); edit-trigger burst (5 files in turns 6–10) fires at turn 10 | ✓ |
| Retention | keep 10 session summaries, soft-delete rest | seeded 15 → 10 live, 15 rows kept (soft-deleted) | ✓ |
| `db.row_counts` before → after | progress rows only | observations 3,210 → 3,241 (+16 checkpoints +15 retention seeds), recall_log/session_log/symbol_links unchanged | ✓ |

`context_budget` (`getContextBudget()`):

| Profile | max_injected | token_budget | inject / nav | snippet | preflight | search rows |
|---|---|---|---|---|---|---|
| default | 12,000 | 8,000 | 5 / 8 | 600 | 10/5/3 | 200 |
| small-window profile | 1,800 | 2,000 | 1 / 2 | 180 | 3/2/1 | 50 |
| host window 128k | 9,600 | 6,400 | 4 / 6 | 480 | 8/4/2 | 160 |
| host window 1M | 12,000 | 8,000 | 5 / 8 | 600 | 10/5/3 | 200 |

(Default preflight is **10/5/3** in `config.context.preflight`; the handoff table's "12/8/5" is
the CLI `preflight` `DEFAULT_LIMITS` ceiling — the hook passes the config budget, so 10/5/3 is what
Pi injects.)

## Stage 2 — pi-paired (3 runs × 6 tasks × 2 sides, model `minimax/DeepSeek-Flash`)

Per-category medians across the 3 runs (facts 18/18 both sides in every run; memory tool calls were
**0** on both sides — the injected block alone satisfied every task, so the `memory-search` content
change was not exercised here):

| Category | Facts off → on | Turns off → on | Tool calls off → on | Active off → on | Effective off → on |
|---|---|---|---|---|---|
| prior-decision | 3/3 → 3/3 | 4 → 2 | 5 → 1 | 11,127 → 6,926 | 50,841 → 175,502 |
| bug-history | 3/3 → 3/3 | 8 → 7 | 9 → 8 | 26,196 → 8,282 | 163,924 → 500,058 |
| staleness | 3/3 → 3/3 | 5 → 2 | 6 → 1 | 8,581 → 5,127 | 62,745 → 140,295 |
| navigation | 3/3 → 3/3 | 4 → 3 | 4 → 2 | 5,944 → 4,448 | 43,064 → 209,504 |
| **negative-control** | 6/6 → 6/6 | 10 → 10 | 10 → 9 | 17,172 → 10,702 | 103,311 → 679,375 |
| **total (per-task medians)** | **18/18 → 18/18** | **31 → 24** | **34 → 21** | **69,020 → 35,485 (−49%)** | **423,885 → 1,704,734** |

Per-run totals (variance is real — model non-determinism):

| Run | Turns off/on | Tool calls off/on | Active off/on | Effective off/on |
|---|---|---|---|---|
| 1 | 30 / 22 | 31 / 19 | 63,913 / 38,937 | 428,969 / 1,571,481 |
| 2 | 32 / 25 | 41 / 20 | 54,235 / 37,253 | 439,259 / 1,846,405 |
| 3 | 46 / 38 | 47 / 31 | 126,790 / 31,322 | 970,566 / 2,621,018 |
| median | 32 / 25 | 41 / 20 | 63,913 / 37,253 | 439,259 / 1,846,405 |

**On the bet:** positive categories improved on every money metric (turns −33%, tool calls −50%,
active tokens −52%). Negative controls were neutral on turns (10 → 10) and lower on active tokens
(−38%). Answer quality is unchanged (18/18 facts every run). So the modernization did **not** just
make context bigger: the bigger block bought fewer turns and fewer tool calls.

**Why effective tokens got worse (and why that is not the block):** the harness's memory-off arm is
vanilla Pi in a temp HOME; the memory-on arm runs the real user HOME. For the same task the ON
system prompt is 78,795 chars (incl. **50,604 chars of installed skills**, 9,245 rules, global
`AGENTS.md`) vs 9,708 chars OFF, and the ON first request already pays ~32,768 cached tokens vs
~3,968 OFF. ON per-turn cache read averaged ~70k tokens vs ~12k OFF — that fixed-environment
difference dominates `effective_tokens`. The memory block itself was 6,361–7,681 chars on positive
tasks (0 on negative controls; ceiling 12,000 never hit), roughly 2k tokens. **Recommendation:**
either use active tokens + turns as the verdict metric, or add an opt-in harness flag that copies the
user's skills and global `AGENTS.md` into the memory-off HOME so `effective_tokens` compares like
with like (do not change the default without re-baselining).

**Small-window control arm (1 run):** the documented small-window profile injected exactly 1,800
chars per positive task (vs 6,361–7,681). ON active 38,692, ON turns 41, ON effective 2.92M, facts
18/18. Compared with the large-window medians (37,253 active, 25 turns, 1.85M effective) it shows no
benefit; single run, within variance — no evidence either way, but nothing suggests the old small
payloads would do better on this pack.

**Prompt-filter gate (1 run, `prompt_filter_only_over_budget: false`):** the judge never answered —
`LIQUID_API_KEY` in this environment returns HTTP 401 ("Invalid API key"); 22 `surface=context`
entries were `unavailable` and the hook failed open. ON active 34,433 / effective 2.66M / facts
18/18, inside single-run variance of the gated median. **The gate could not be evaluated
end-to-end here.**

## Stage 3 — realworld smoke (`--only-short --runs 1`, 8 tasks)

| Metric | memory-off | memory-on |
|---|---|---|
| Solved | 4/8 | 2/8 |
| Tests passed | 4/8 | 3/8 |
| Median active tokens | 54,965 | 63,821.5 |
| Median wall time | 1m 07s | 1m 24s |
| Median tool calls | 18.5 | 15.5 |
| Wrong-file edits | 0 | 1 |
| Constraint violations | 0 | 0 |
| Memory tool calls | 0 | 0 |

**This smoke is invalid as a memory comparison.** Every memory-on transcript shows
`Project: **<task>.memory-on.run0** | 0 memories` and "Code index: not indexed for this project"
— the memory-on arm received **zero** Prompt-Matched Memory. Root cause: the bench runs each task in
a git worktree under `bench/realworld/results/.../worktrees/<task>.<side>.run0`, and memory project
identity is derived from the cwd basename, while fixtures seed memories under project
`PiMemoryExtension` and no worktree index exists. The 2/8 vs 4/8 split is model variance on an
effectively memory-off arm. Second defect: 2 runs (both `refactor-fts5-rank`, one
`feature-session-summary` ON) graded 0/1 tests with "No test files found" at the pinned `cf6b83b`
checkout. The full `--runs 3` matrix was **not** run (needs the owner's go-ahead and the harness fix).

### Fixed-harness re-run (`fix(bench): seed and index the realworld memory-on worktree`)

The memory-on worktree is now seeded with an isolated `HOME`/`LAPIS_HOME` and indexed synchronously
under the task fixture's repo name before Pi runs. Re-ran `--only-short --runs 1`:

| Metric | memory-off | memory-on |
|---|---|---|
| Solved | 3/8 | 1/8 |
| Tests passed | 4/8 | 3/8 |
| Median active tokens | 64,871.5 | 51,436 |
| Median wall time | 49.0 s | 63.8 s |
| Median tool calls | 23.5 | 13.5 |
| Median assistant turns | 11.5 | 9 |
| Wrong-file edits | 1 | 2 |
| Memory tool calls | 0 | 9 |
| Median trajectory score | 0.974 | 0.998 |

**Harness fix verified:** 6/8 memory-on runs now show `Project: PiMemoryExtension`, a code index
(290 files / 7,783 symbols) and `### Prompt-Matched Memory` with the seeded memories
(`negative-control-readme` has no seed by design; `staleness-code-index` stores its seed but the
prompt match does not select it). The ON arm used 9 memory tool calls vs 0, with fewer tool calls
and turns and lower active tokens. The solved-rate comparison (3/8 vs 1/8) is **inconclusive at
n=1** — model variance; the grader "No test files found" defect still hits 3 runs
(`feature-session-summary` ON, `refactor-fts5-rank` both sides). Next: fix the grader pins and run
`--runs 3`.

### 3-run matrix (`--runs 3`, 13 tasks, 78 sessions) — INVALID as a memory comparison

> **Invalid, kept as harness/throughput data only.** The memory-on arm differed from memory-off by
> more than memory, and the task repo exposed the reference solution, so the ON/OFF gap below is
> not attributable to memory. Recorded in `results.realworld_matrix.validity`; the repaired re-run
> is `results.realworld_matrix_validity` (below).
>
> 1. **Arms not memory-only.** The memory-on home copied the live `~/.pi/agent/settings.json`, so ON
>    loaded 6 packages (LaPis, PiArgus, PiGen, PiSubagent, PiSync, ponytail) + the user's skills;
>    OFF loaded none. Median system prompt 27,096 chars ON vs 9,220 OFF; 13/38 ON sessions ended by
>    listing what they skipped (ponytail) vs 2/39 OFF; 4 failing ON runs said they skipped the
>    pinned test suite.
> 2. **Reference solution reachable.** Worktrees were `git worktree add` of this repo at `cf6b83b`,
>    so descendant `b3cb5cf` (exactly the `contextLimit` change + its test) was one `git show` away.
>    16/39 OFF and 10/38 ON sessions ran `git log --all` / `git show`.
> 3. **`check-diff` vs HEAD with the bug patch uncommitted.** The canonical fix (restoring the
>    pre-patch code) diffed empty: `bugfix-search-ranking` 1/6.
> 4. **Answer grading.** Alias matching scored a correct `bugfix-createdb-config` ON r2 0/1, and a
>    MiniMax 429 ate `debugging-odyssey` ON r2's answer.
> 5. **`overall` required `tests.total > 0`**, so the 3 answer-only tasks could never be solved.
> 6. **`architectural-guardian` `must_not_contain /embedding/`** fired on pre-existing wording, both
>    sides; **`must_not_touch test/trust-sync.test.js`** fired on 2 ON + 1 OFF runs although the task
>    asks for a new trust-sync test.
>
> Adjusting only for defects 3–4 gives 24/30 OFF vs ~22–23/30 ON — parity.

Harness fixes first (branch `bench/realworld-matrix-cleanup`): per-task memory-on homes are removed
after each task, `~/.pi/agent/git` + `npm` are symlinked into the isolated home instead of re-cloning
~136 MB per home, `report.json` is written in `finally`, `--out-dir` is resolved to an absolute path,
and the indexed worktree is realpath'd so project detection matches Pi's cwd. Peak disk stays ~0.4 GB
(was 5.5 GB). Raw report: `bench/realworld/results/realworld-2026-12-30T05-04-17-585Z/report.json`
(6 tasks) + `realworld-2026-12-30-p2-<task>/report.json` (the 7 tasks re-run after a MiniMax 429
`Token Plan usage limit reached` killed the rest of the first pass).

Medians over 3 runs with per-run ranges in parentheses. Solved is over the **30 graded sessions**
(10 tasks × 3 runs): `overall` requires `tests.total > 0`, so the 3 answer-only tasks
(`negative-control-readme`, `staleness-code-index`, `review-pr-trust-sync`) can never be solved.

| Metric | memory-off | memory-on |
|---|---|---|
| Solved (graded) | 24/30 | 18/30 |
| Tests pass (all-pass sessions) | 29/30 | 28/30 |
| Answer accuracy (mean) | 0.91 | 0.84 |
| Wrong-file sessions | 3 | 8 |
| Constraint violations | 2 | 2 |
| Assistant turns | 17 (3–30) | 16 (4–56) |
| Tool calls | 29 (3–71) | 23 (3–110) |
| Memory tool calls (total) | 0 | 75 |
| Active tokens | 80,259 (15.6k–278k) | 84,498 (36k–248k) |
| Effective tokens | 997,976 (37k–5.11M) | 1,009,896 (159k–6.64M) |
| Wall time | 94 s (8–291) | 90 s (28–416) |
| Trajectory score | 0.994 | 0.995 |

By horizon:

| Metric | off (short / long) | on (short / long) |
|---|---|---|
| Solved | 12/15 / 12/15 | 7/15 / 11/15 |
| Tests pass | 14/15 / 15/15 | 13/15 / 15/15 |
| Active tokens (median) | 54,084 / 159,322 | 63,302 / 122,331 |
| Turns / tools | 12 / 17 · 21 / 47 | 12 / 15 · 25 / 44 |
| Answer accuracy | 0.88 / 0.96 | 0.83 / 0.86 |

Per category (solved off vs on, median active tokens off → on):

| Category | Solved | Active tokens |
|---|---|---|
| api-migration | 3/3 vs 3/3 | 118,023 → 146,120 |
| architectural-guardian | 1/3 vs 1/3 | 130,690 → 84,810 |
| bugfix | 4/6 vs 3/6 | 50,150 → 63,302 |
| cross-cutting-feature | 3/3 vs 3/3 | 159,322 → 103,199 |
| debugging-odyssey | 3/3 vs 3/3 | 225,966 → 173,422 |
| feature | 5/6 vs 1/6 | 126,430 → 105,348 |
| multi-session-continuity | 2/3 vs 1/3 | 165,702 → 117,345 |
| refactor | 3/3 vs 3/3 | 64,402 → 51,294 |
| negative-control / review / staleness | 0/3 each (answer-only tasks) | 17k→37k / 52k→52k / 37k→47k |

**Verdict: parity, not a win.** The 6-session solved gap is almost entirely grader strictness, not
model failure: `must_touch` pins an exact test path, and 4 memory-on runs did the requested work in a
new test file (`test/context-limit-override.test.js` 3×, `test/session-compact.test.js` 1×) —
`feature-context-hook` is 3/3 OFF vs 0/3 ON purely on that rule. Counting those as solved gives
24/30 vs 22/30. Answer accuracy is 0.91 vs 0.84 with the whole deficit in run 2 (ON per-run
0.92 / 0.90 / 0.77) — variance, not systematic. On long tasks memory-on spends 23% fewer active
tokens (159k → 122k) and slightly fewer tools but 4 more turns; on short tasks it spends 17% more
(the injected memory block + two extra tool schemas). No quality regression attributable to memory,
and no measurable quality gain either. Memory injection verified: 32/39 memory-on sessions show
`Project: PiMemoryExtension` + code index (290 files / 7,783 symbols) + `### Prompt-Matched
Memory`; the 6 without are `negative-control-readme` (no seed by design) and `staleness-code-index`
(seed stored, not selected by prompt match); 0/39 memory-off sessions received a memory block.

Grader defects found (not retuned, recorded as follow-ups): `overall` requires `tests.total > 0` so
answer-only tasks cannot pass; `must_touch` does not accept a new test file; `architectural-guardian`
`must_not_contain /embedding/` fires on pre-existing wording in the touched files (both sides).

### Validity re-run (4 tasks, `--runs 3`, 24 sessions)

Harness fixed first (`5e22d4a`, `b51afd8`): each task gets a **standalone repo from `git archive`**
with the injected patch baked into its single baseline commit (no upstream history, no patch commit
to `git diff HEAD~1`), graders diff against that recorded baseline, **both homes get identical
bench-owned config** except `packages` (`[]` off, LaPis only on) with the same `AGENTS.md` and an
empty skills dir, `must_touch` accepts globs/new files, untracked files count as touched, and
answer-only tasks are graded on `answer.matched/total`. Captured with a local stub provider, the two
arms' prompts now share every section key and differ only by the ON arm's memory-layer skill block,
the injected `## Memory Context (auto-loaded)` message, and 13 `memory-*` tool schemas.

Re-ran only the 4 tasks whose matrix grades the defects distorted (`feature-context-hook`,
`feature-session-summary`, `bugfix-search-ranking`, `multi-session-continuity-trust-policy`).
Reports: `bench/realworld/results/realworld-2026-12-31-validity-<task>/report.json`.

| Metric | memory-off | memory-on | (invalid matrix, same 4 tasks) |
|---|---|---|---|
| Solved | 12/12 | 12/12 | 8/12 vs 2/12 |
| Tests all-pass | 12/12 | 12/12 | — |
| Answer accuracy (mean) | 0.94 | 0.92 | — |
| Wrong-file sessions | 0 | 0 | — |
| Constraint violations | 0 | 0 | — |
| Active tokens | 138,119 (42k–255k) | 81,268 (29k–205k) | 130,407 vs 101,868 |
| Tool calls | 34 (11–73) | 30 (14–64) | — |
| Assistant turns | 18 (8–31) | 16 (12–30) | — |
| Memory tool calls (total) | 0 | 23 | 0 vs 14 |
| Trajectory score | 0.99 | 1.00 | — |

Short tasks 136k → 68k active tokens, long task 175k → 102k. Memory injection: 12/12 memory-on
sessions show `Project: PiMemoryExtension` + code index (290 files / 7,783 symbols) + `### Prompt-
Matched Memory`; 0/12 memory-off sessions received a memory block. Every session still runs `git log`
/ `git show` (41 calls per side) but the task repo has one commit and none of the upstream objects,
so there is nothing to mine.

**Verdict: parity with a token advantage.** Both arms solve everything (the metric saturates at
12/12), 0 wrong-file edits and 0 constraint violations; memory-on spends 41% fewer active tokens
and slightly fewer tools/turns. n=4 tasks is too small to claim a quality win. Residual limitations:
task saturations; the fixture repo (and, by walking up from the worktree, this repo's `AGENTS.md`,
which mentions memory tools) is present on **both** arms; `bugfix-search-ranking`'s graded test passes
on the injected bug, so it grades `must_touch` + green tests rather than bug detection.

## Findings, root causes, recommendations

1. **Paired effective-token metric is confounded** (harness): ON-side fixed prompt is ~5× OFF
   (user skills + global AGENTS.md + extra tool schemas). Root cause: memory-off HOME copies only
   Pi config/auth. Fix: opt-in aligned-env flag (copy `skills/` + global `AGENTS.md` into the
   off-home) and report active tokens + turns as the primary decision metrics meanwhile. No
   production change.
2. **Realworld memory-on gets 0 seeded memories** (harness + product): project label derived from
   cwd basename → worktrees (and any agent working in a git worktree) get a separate memory project;
   fixtures also seed `PiMemoryExtension` while the repo is indexed as `LaPis`. **Harness part fixed**
   (isolated HOME/LAPIS_HOME seeding + synchronous worktree indexing under the fixture repo name; see
   Fixed-harness re-run above). Remaining: resolve the project label from the git root/remote for
   worktrees outside the repo tree (product follow-up), then run the `--runs 3` matrix.
3. **Realworld grader expects tests missing at the pinned checkout** (`cf6b83b`): 2 runs "No test
   files found". Pin tasks to a tree that contains their tests or make the grader tolerate
   missing test files.
4. **`reindex-repo` clears `churn_metrics` without rebuilding** → `hotspots`/`blast-radius` empty
   until `churn --refresh`. Recommendation: rebuild churn as part of reindex or document the
   required follow-up; the bench now runs `churn --refresh`.
5. **`bench-tokens` timeouts** (10 s remove / 120 s index) too small on a large index; fixed in the
   bench (180 s / 600 s) and run with `LAPIS_ASYNC_INDEX_THRESHOLD` above the file count.
6. **Preflight/agent-pack latency** +4–5× vs October: ~30% from the larger limits (12/8/5 vs
   3/2/1 measured in-process), remainder from dataset scale/platform. Accept, or scale the limits
   with the reported window (the hook already scales down to 3/2/1 for small windows).
7. **Output-compression spill dir has no cleanup.** Files are content-hashed (dedup) and only
   written when compression actually replaces output, and `mode: auto` now skips <1% outputs on
   large windows (0 spill files in all runs here). Recommendation: add an age/size prune if spill
   use grows.
8. **No regression attributable to PR #454 itself** on the paired knowledge pack; quality unchanged.
   Small-window profile preserved and verified (1,800 chars / 1–2 memories / 3-2-1 preflight).

## Reproduction

```bash
# Stage 0 (temp LAPIS_HOME; never the live db)
LAPIS_HOME=/tmp/lapis-bench-20261229 node bench/bench-tokens.js --reindex   # see timeout note in findings
LAPIS_HOME=/tmp/lapis-bench-20261229 node bench/mcp-cold-start.js memory-store.js 9
LAPIS_HOME=/tmp/lapis-bench-20261229 node bench/mcp-warm-dispatch.js memory-store.js 60
LAPIS_HOME=/tmp/lapis-bench-20261229 node bench/hooks-bench.js memory-store.js 20
LAPIS_HOME=/tmp/lapis-bench-20261229 node bench/cli-one-shot.js memory-store.js 15
LAPIS_HOME=/tmp/lapis-bench-20261229 node bench/memory-soak.js memory-store.js 3000 500
# Stage 1
LAPIS_HOME=/tmp/lapis-bench-20261229 node bench/long-session-cadence.js
# Stage 2
npm run bench:pi-paired             # ×3, raw reports under bench/results/pi-paired-<ts>/
# Stage 3
node bench/realworld/bench-pi-realworld.js --runs 3
```

Artifacts: `bench/baselines/baseline-2026-12-29.json` (all measurements + metadata),
`bench/results/large-context-2026-12-29/` (gitignored raw logs + paired summary).
