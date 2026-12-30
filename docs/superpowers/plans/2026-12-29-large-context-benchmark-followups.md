# Plan — Large-context benchmark follow-ups (2026-12-29)

Source: `docs/benchmarks/2026-12-29-large-context.md` (baseline `bench/baselines/baseline-2026-12-29.json`).

PR #454 showed no regression on the paired knowledge pack (active tokens −49%, turns −22%, tool
calls −51%, facts 18/18). The follow-ups below are benchmark-harness and product issues exposed by
running it, not retuning of the large-context defaults. No default was changed to move a number.

## 1. Align the paired bench's memory-off environment (harness)

- **Problem:** memory-off HOME copies only Pi config/auth → ON effective tokens include 50,604 chars
  of user skills + global `AGENTS.md` + extra tool schemas (~33k-token system prompt vs ~4k OFF),
  dominating `effective_tokens` (ON 1.85M vs OFF 439k per-run median).
- **Change:** add an opt-in `--align-env` flag to `bench/bench-pi-paired.js` that copies the user's
  `skills/` and `~/.pi/agent/AGENTS.md` into the memory-off HOME (still no LaPis package/memory).
  Keep the default as-is so 2026-10-05 / 2026-12-29 numbers stay comparable.
- **Acceptance:** 3 aligned runs recorded next to the aligned ones; report both active-token and
  effective-token deltas.
- **Files:** `bench/bench-pi-paired.js`, `bench/README.md`, a unit test for the flag's home prep.

## 2. Fix realworld memory-on project scoping (harness + product)

- **Problem:** each task runs in a worktree `<task>.<side>.run0`; memory project identity is derived
  from the cwd basename, so the memory-on arm reports `0 memories` and `Code index: not indexed for
  this project`. Fixtures also seed under `PiMemoryExtension` while the repo is indexed as `LaPis`.
- **Harness fix (done, this PR):** `bench-pi-realworld.js` now seeds with an isolated `HOME` **and**
  `LAPIS_HOME` (an ambient `LAPIS_HOME` no longer leaks seeds into another DB), and indexes each
  memory-on worktree synchronously under the task fixture's `repo` name (`PiMemoryExtension`) before
  Pi runs — so project detection matches the seeded project and preflight/coding-context fire. The
  smoke now shows `Project: PiMemoryExtension`, `Code index: PiMemoryExtension with 290 files /
  7,783 symbols`, and `### Prompt-Matched Memory` with the seeded memories.
- **Product change (still open):** resolve the memory project label from the git common dir / remote
  rather than the cwd basename, so agents in git worktrees outside the repo tree keep the same
  project memory even when the worktree is not indexed under a matching repo name.
- **Acceptance (done 2026-12-30):** `--runs 3` matrix recorded (78 sessions; `results.realworld_matrix`
  in the baseline, Stage 3 of the report). 32/39 memory-on sessions got the seeded memories + code
  index. The matrix itself was later marked **invalid as a memory comparison** (arms differed by more
  than memory; the fixture repo exposed the reference solution) — see `results.realworld_matrix.validity`
  and the validity re-run in `results.realworld_matrix_validity`.
- **Files:** `bench/realworld/bench-pi-realworld.js`, `test/bench-pi-realworld.test.js`,
  `src/hooks-engine/project.js` (product follow-up).

## 3. Realworld grader accepts a new test file, and answer-only tasks can pass — DONE

- **Status (2026-12-31):** fixed in `b51afd8` (`check-diff` globs + untracked files + baseline diff +
  surfaced git errors; `overall` grades answer-only tasks on `answer.matched/total`; guardian regex
  narrowed to imported dependency names; `must_not_touch test/trust-sync.test.js` dropped).
  `5e22d4a` removed the two upstream causes (task repos are now standalone one-commit repos and the
  two arms get identical bench-owned homes). Re-ran the 4 affected tasks: 24 sessions, both arms 12/12
  solved, memory-on 41% fewer active tokens — recorded in `results.realworld_matrix_validity` and
  Stage 3 of the report.

- **Problem:** (a) `must_touch` pins an exact test path: 4 memory-on runs did the requested work in a
  new file (`test/context-limit-override.test.js`, `test/session-compact.test.js`) and were graded
  unsolved — `feature-context-hook` 3/3 OFF vs 0/3 ON on that rule alone. (b) `grade.overall`
  requires `tests.total > 0`, so the 3 answer-only tasks (`negative-control-readme`,
  `staleness-code-index`, `review-pr-trust-sync`) can never be solved. (c) `architectural-guardian`
  `must_not_contain /embedding/` fires on pre-existing wording in the touched files, on both sides.
- **Change:** allow `must_touch` entries to accept any new file matching a glob (or an alternative
  list); grade answer-only tasks on `answer.matched/total`; narrow the guardian regex to new
  dependency names.
- **Files:** `bench/realworld/graders/check-diff.js`, `bench/realworld/bench-pi-realworld.js`,
  `bench/realworld/tasks/short/*.json`, `bench/realworld/tasks/architectural-guardian-no-external-search.json`.

## 4. `reindex-repo` should rebuild churn (product/harness)

- **Problem:** `reindex-repo --mode full` deletes `churn_metrics` and does not rebuild them →
  `hotspots` and `blast-radius` return empty until `churn --refresh` is run. The 2026-12-29 bench had
  to run `churn --refresh` after reindex.
- **Change:** rebuild churn in the reindex pipeline (or stop clearing it), or make the code-index
  health/freshness report flag missing churn.
- **Files:** `src/code-index/repos.js`, `src/code-analysis/git-metrics.js`, tests.

## 5. Spill-dir retention (product, minor)

- **Problem:** `~/.pi/memory/spill/<hash16>.txt` files are never pruned. `mode: auto` skips <1%
  outputs on ≥200k windows (0 spills observed), but distinct large outputs still accumulate.
- **Change:** prune by age/size (e.g. keep last N / 30 days) in `runCompactCheap` or at session end.
- **Files:** `extensions/memory-layer/hooks/output-compression.ts`, retention config/tests.

## 6. Re-evaluate the prompt-filter gate with a valid API key

- **Problem:** `LIQUID_API_KEY` returned HTTP 401 during the bench; the judge failed open 22× on
  `surface=context`, so the `prompt_filter_only_over_budget` gate could not be measured.
- **Change:** none in code; re-run the two arms (gated vs ungated) with a working key and record the
  result in a follow-up baseline note.
