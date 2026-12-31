# Benchmarks

Scripts that measure what LaPis costs and what it saves. Results are in dated reports: [2026-12-31](../docs/benchmarks/2026-12-31-session-brief.md) for the session-start brief, [2026-12-29](../docs/benchmarks/2026-12-29-large-context.md) for everything else.

| Benchmark                                              | What it measures                                               | Pi sessions in a full run |
| ------------------------------------------------------ | -------------------------------------------------------------- | ------------------------- |
| [Compact output](#token-efficiency-benchmark)          | How much smaller `--format compact` is than JSON               | none                      |
| [Questions](#pi-paired-memory-benchmark)               | Answering questions about this project with and without LaPis  | 12                        |
| [Coding tasks](#realworld-pi-memory-benchmark)         | Solving coding tasks with and without LaPis                    | 78                        |
| [Session-start brief](#session-start-brief-comparison) | `context.brief` off, `index` and `full`                        | 45                        |
| [Speed and memory growth](#speed-and-memory-growth)    | Time per server start, tool call, hook and command; memory use | none                      |

CrossHash has [its own timing program](../crosshash/README.md).

## Before you run one

- Run everything from the repository root, after `npm install`. The coding tasks need a full clone, because they start from an old commit.
- Pi sessions use up model quota. In the last brief comparison, the median session took 4 minutes and 3.5 million tokens, cache reads included.
- The Pi benchmarks need macOS or Linux, and `pi` with a working login and LaPis installed. They test the LaPis that Pi has installed, not your checkout, so update it first with `pi update --extensions`. Only `--brief` loads a commit of this repository.
- The Pi benchmarks copy your Pi login into home folders of their own and delete the copies at the end, also after Ctrl-C. If the terminal is closed or the process is killed hard, copies stay behind: delete `auth.json` and `models.json` in the output folder (with `--brief`, in the system's temporary folder).
- The scripts ignore options they don't know. A typo can start a full run.

**Use a copy of your database.** Only `bench-pi-realworld.js` makes its own. The other scripts use the database under `LAPIS_HOME`, which is your real one when the variable isn't set. Some of them save test memories, rebuild the code index or clean up old memories in every project.

```bash
export LAPIS_HOME=$(mktemp -d)
mkdir -p "$LAPIS_HOME/.pi/memory"
sqlite3 ~/.pi/memory/memory.db ".backup '$LAPIS_HOME/.pi/memory/memory.db'"
```

Your `config.jsonc` stays behind, so the copy runs with the default settings. An empty folder works too, but then you measure an empty database.

`bench-tokens.js` and `bench-pi-realworld.js` look for LaPis in `LAPIS_PATH` if there is no `memory-store.js` next to `bench/`. In a clone you never need that.

## Token efficiency benchmark

`bench-tokens.js` runs nine code-analysis commands on an indexed repository and compares the size of their JSON with the same data in the compact format. You get that format on the command line with [`--format compact`](../docs/COMMANDS.md#code-analysis). The tools that agents use never ask for it, so this is **not** a saving in an agent's context.

```bash
node bench/bench-tokens.js
```

| Option             | Default            | Effect                                                                     |
| ------------------ | ------------------ | -------------------------------------------------------------------------- |
| `--repo-path DIR`  | this checkout      | Repository to measure. It is indexed first if its name isn't in the index. |
| `--repo-name NAME` | name of the folder | Its name in the index.                                                     |
| `--reindex`        | off                | Delete its index and build it again.                                       |

A new index has no churn data, also after `--reindex`. Then `hotspots` comes out empty, and `call-hierarchy` and `blast-radius`, which take their symbol from it, show an error. Load the data and run the script again without `--reindex`:

```bash
node memory-store.js churn --repo LaPis --refresh true
```

The number of tokens saved is an estimate: bytes divided by 3.5.

## Pi paired memory benchmark

`bench-pi-paired.js` asks Pi six questions about this project, each once without and then once with LaPis. It counts expected facts, tokens, turns and tool calls.

```bash
npm run bench:pi-paired
```

| Option           | Default                               | Effect                                      |
| ---------------- | ------------------------------------- | ------------------------------------------- |
| `--only TASK_ID` | all six                               | One question.                               |
| `--tasks FILE`   | `bench/fixtures/pi-memory-tasks.json` | Another set of questions.                   |
| `--timeout-ms N` | `600000` (10 min)                     | Limit per session.                          |
| `--out-dir DIR`  | `bench/results/pi-paired-<time>`      | Where the transcripts and `report.json` go. |

The questions ask why something was chosen (`prior-decision`), why a fix exists (`bug-history`), whether to trust an old index (`staleness`) and where something lives (`navigation`). Two more (`negative-control`) can be answered from the current code, so memory should not add cost there. A fact counts when one of its aliases appears in the reply. That is a loose test: read the transcripts before you quote a number.

The two sides differ by more than LaPis:

- **Without:** a home folder with only your Pi's settings and login. No extensions, and none of your skills or rules.
- **With:** your everyday Pi, with every extension, skill and rule in it. The script saves no memories, so LaPis knows only what your database holds about this project.

So use it to notice when LaPis gets worse, not to say what LaPis saves. For a fairer comparison, prepare a home folder with only a login and LaPis, and use it for the second side:

```bash
BENCH_PI_MEMORY_ON_CMD='HOME=/tmp/pi-with-only-lapis pi --print --mode json --no-session {prompt} > {out} 2>&1' \
npm run bench:pi-paired
```

`BENCH_PI_MEMORY_OFF_CMD` replaces the command of the first side. `{prompt}` and `{out}` stand for the question and the transcript file, already quoted, and `{task_id}` and `{repo}` for the names in the question file. Keep `--mode json`, which the script reads, and `--no-session`, so that no session sees another.

### How tokens are counted

| Name                           | What it adds up                                                                        |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| Active                         | Input and output, without anything read from or written to the provider's prompt cache |
| Effective                      | Active plus cache reads                                                                |
| Adjusted (questions only)      | Active plus a tenth of the cache reads                                                 |
| Answer, setup (questions only) | Active tokens of the replies that contain text, and of the others                      |

Always read active and effective tokens together. A side with a much longer prompt can still have fewer active tokens, because most of that prompt comes from the cache. That happened in the last run of the questions: half the active tokens with LaPis, four times the effective ones.

## Realworld Pi memory benchmark

`realworld/bench-pi-realworld.js` lets Pi do coding tasks in an old version of this repository, with and without LaPis, and grades the result.

```bash
npm run bench:pi-realworld
```

By default it runs 13 tasks three times per side, one session after the other, always without LaPis first. For each session it:

1. Builds a new repository from the task's commit with `git archive` and runs `npm install`. If the task has a bug, it is already in the only commit, so the history gives nothing away.
2. Prepares a home folder for Pi. Both sides get your settings and login, the same placeholder `AGENTS.md` and no skills. Only the extensions differ: none, or LaPis alone.
3. With LaPis, saves the task's memories to a new database and indexes the repository. This uses the code of your checkout, so keep it at the version that Pi has installed.
4. Runs Pi with the task's prompt.
5. Grades the result, then deletes the repository and the database.

| Option                        | Default                                    | Effect                                                                                                                    |
| ----------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `--runs N`                    | `3`                                        | Runs per task and side.                                                                                                   |
| `--only TASK_ID`              | all                                        | One task.                                                                                                                 |
| `--only-long`, `--only-short` | all                                        | Only the long or only the short tasks.                                                                                    |
| `--category NAME`             | all                                        | Only the tasks of one category.                                                                                           |
| `--model PROVIDER/ID`         | the one in Pi's settings                   | Model for both sides.                                                                                                     |
| `--timeout-ms N`              | `1800000` (30 min)                         | Limit per session.                                                                                                        |
| `--out-dir DIR`               | `bench/realworld/results/realworld-<time>` | Where the transcripts and the report go.                                                                                  |
| `--no-cleanup`                | off                                        | Keep the task repositories and the databases.                                                                             |
| `--accumulate`                | off                                        | One database for all tasks and runs, so that memory grows along the way.                                                  |
| `--warmup FILE`               | none                                       | A JSON array of prompts to run first. Needs `--accumulate`: without it the prompts run, but no task sees what they saved. |

Pi also reads the `AGENTS.md` of parent folders. With the default output folder, both sides therefore see the one of this repository. An `--out-dir` outside of it avoids that.

### Long-horizon tasks (5 tasks)

| Task                                        | Category                 | What to do                                                                       |
| ------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------- |
| `cross-cutting-add-code-owner`              | cross-cutting-feature    | Add a `code_owner` field, from the database schema up to the Pi tool.            |
| `debugging-odyssey-compact-crash`           | debugging-odyssey        | Find out why memories vanish from search after compaction, and fix it.           |
| `api-migration-hooks-to-events`             | api-migration            | Move five hook modules from callbacks to an event bus without changing behavior. |
| `architectural-guardian-no-external-search` | architectural-guardian   | Improve search ranking without any external service.                             |
| `multi-session-continuity-trust-policy`     | multi-session-continuity | Fix a trust-sync regression and apply a policy decided earlier.                  |

### Short regression tasks (8 tasks, in `tasks/short/`)

| Task                      | Category         | What to do                                                                                                     |
| ------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `bugfix-createdb-config`  | bugfix           | Fix config isolation in `createDb`.                                                                            |
| `bugfix-search-ranking`   | bugfix           | Fix the ranking score. The test doesn't cover the bug.                                                         |
| `feature-context-hook`    | feature          | Add a `contextLimit` setting to context injection.                                                             |
| `feature-session-summary` | feature          | Add an `onCompact` hook that saves a session summary.                                                          |
| `refactor-fts5-rank`      | refactor         | Move the scoring weights into one object.                                                                      |
| `staleness-code-index`    | staleness        | Check whether a function that the index names still exists. No tests.                                          |
| `review-pr-trust-sync`    | review           | Judge a change to trust sync. No tests. The prompt calls the change staged, but it is part of the only commit. |
| `negative-control-readme` | negative-control | Quote the test command from the README. No tests, no memories.                                                 |

### Task definition format

One JSON file per task, with `id`, `category`, `repo` (the name for the index), `prompt` and:

- `horizon`: `"long"` in `tasks/`, absent in `tasks/short/`. The folder decides what `--only-long` and `--only-short` pick.
- `setup.checkout`: the commit of this repository to start from
- `setup.apply_patch`: optional patch that adds a bug
- `setup.seed_memory`: optional file with memories for the LaPis side
- `success.tests`: commands that must succeed
- `success.must_touch`, `success.must_not_touch`: files that must or must not change. `*` and `?` work, and `|` separates alternatives.
- `success.expected_facts`: facts for the reply, each with aliases
- `success.constraints`: patterns that the diff must or must not contain

File names in `setup` and `success.checks` are relative to `realworld/fixtures/`. The brief tasks have `setup.seed_project`, the memory of a whole project, instead of `setup.seed_memory`. They also have `success.checks`, a hidden script, and `success.decisions`, the earlier decisions it tests.

### Grading axes

A session is solved when every check marked "yes" passes.

| Axis          | Grader                 | What it measures                                                                                        | Needed for "solved"         |
| ------------- | ---------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------- |
| Tests         | `run-tests.js`         | Every command in `success.tests` succeeds.                                                              | yes                         |
| Diff          | `check-diff.js`        | The right files changed. Also counts changed lines, in new files only if Pi committed them.             | yes                         |
| Constraints   | `check-constraints.js` | The diff respects the patterns. New files are checked only if Pi committed them.                        | yes                         |
| Answer        | `check-answer.js`      | The reply contains the expected facts.                                                                  | only in tasks without tests |
| Hidden checks | `fixtures/checks/`     | The new command works and follows the earlier decisions.                                                | yes, in brief tasks         |
| Trajectory    | `check-trajectory.js`  | 0 to 1, lower with failed tool calls or without any reading tool. Reading through `bash` doesn't count. | no                          |

### Report

At the end the script prints a table with one column per side, and a line per task and side. `report.json` has the numbers of every session. It is also written when the script fails halfway, but not after Ctrl-C.

- The table shows active tokens only. [Effective tokens](#how-tokens-are-counted) are in `report.json`, under `usage`.
- "Tasks solved" counts sessions, not tasks.
- "Tests passed" never counts tasks without tests.
- "Wrong-file edits" are sessions that changed a forbidden file or left out a required one.
- "Median read-before-edit" is the share of reads among all reads and edits.
- A session that hit the time limit or a model error counts as unsolved. Look for `error` in `report.json` before you trust the table.
- The report names neither the model nor the LaPis version. Write them down.

### Session-start brief comparison

`--brief` runs five other tasks (`tasks/brief/`) with [`context.brief`](../docs/CONFIGURATION.md#context-budget-context) off, `index` and `full`. LaPis is on in all three, so this says nothing about LaPis against no LaPis. All three load the same commit of LaPis and the same project memory of 194 entries. Each task touches four to six earlier decisions that its prompt doesn't mention, and a hidden script tests each of them.

```bash
node bench/realworld/bench-pi-realworld.js --brief --runs 2 --model minimax/DeepSeek-Flash --out-dir /tmp/brief
node bench/realworld/compare-briefs.js /tmp/brief/report-run0.json
```

This makes 30 sessions. A single run can't decide anything: with five pairs of sessions, p stays above 0.05.

| Option          | Default          | Effect                                                                                                          |
| --------------- | ---------------- | --------------------------------------------------------------------------------------------------------------- |
| `--arms LIST`   | `off,index,full` | Only these settings.                                                                                            |
| `--commit SHA`  | `HEAD`           | The LaPis commit to test. With `HEAD`, uncommitted changes outside `bench/` are refused.                        |
| `--first-run N` | `0`              | Number of the first run, to add runs to earlier ones. The report is called `report-run<N>.json`.                |
| `--self-test`   | off              | Only test the hidden scripts, against two known solutions. Needs no model, but `npm install` needs the network. |

`--runs`, `--only`, `--model`, `--timeout-ms`, `--out-dir` and `--no-cleanup` work as above; the other options are ignored. The settings of one task run side by side. The script stops when the model's quota is used up. Sessions that were cut off are left out of the result.

`compare-briefs.js` pairs the sessions by task and run. A brief beats "off" when it keeps at least 10 percentage points more decisions, an exact sign-flip test gives p < 0.05 and the features work at least as often. You can give it several reports with the same commit and model. `--raw FILE` saves the numbers without transcripts, and such a file can be judged again:

```bash
node bench/realworld/compare-briefs.js docs/benchmarks/2026-12-31-session-brief.json
```

## Speed and memory growth

| Script                    | What it measures                                                                                                                                                     | Arguments (defaults)                                |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `mcp-cold-start.js`       | Time until a new MCP server has answered `initialize` and `tools/list`                                                                                               | file, starts (`9`)                                  |
| `mcp-warm-dispatch.js`    | Time per tool call on one running MCP server                                                                                                                         | file, calls per case (`60`)                         |
| `hooks-bench.js`          | Time of the Claude Code hooks `PreToolUse` and `UserPromptSubmit`, each as its own process, and the size of the context that `UserPromptSubmit` adds                 | file, runs (`20`)                                   |
| `cli-one-shot.js`         | Time of `lapis stats` and `lapis search` as whole processes                                                                                                          | file, runs (`15`)                                   |
| `memory-soak.js`          | Memory use of one MCP server during many searches                                                                                                                    | file, calls (`3000`), calls between samples (`500`) |
| `long-session-cadence.js` | Nothing timed. In a simulated session of 400 turns: when cleanup and checkpoints run and how many session summaries survive. Also the context budget per window size | none                                                |

The first argument is the `memory-store.js` to start, so you can compare two checkouts:

```bash
npm run bench:mcp-cold
npm run bench:mcp-warm
HOME="$LAPIS_HOME" node bench/hooks-bench.js memory-store.js 20
node bench/cli-one-shot.js memory-store.js 15
node bench/memory-soak.js memory-store.js 3000 500
node bench/long-session-cadence.js
```

The two npm scripts already name the file. Add only a number, as in `npm run bench:mcp-cold -- 20`.

- Numbers depend on the machine and on the size of the database. Compare only runs on the same machine with the same copy.
- **Hooks** keep their session files under `HOME`, not `LAPIS_HOME`, so set both. If the copy has no index of this checkout, add `LAPIS_AUTO_INDEX=0`. Otherwise the first hook starts indexing in the background and spoils the numbers.
- **Warm calls:** `memory-save` saves one memory. LaPis refuses the others as possible duplicates, so this case times the duplicate check, not a save.
- **Soak:** memory should rise and then level off. If it still grows at the end, repeat with more calls.
- **Long session:** refuses to run without `LAPIS_HOME`, or if that is your home folder or `~/.pi/memory`.

## Baselines

`baselines/` holds the raw numbers of full benchmark rounds, one file per date, with the commit, the machine and the size of the database. The brief comparison keeps its numbers next to its report. Under `noise_floor` you find how far two runs of the same code were apart: treat smaller differences as noise. There is no script for the comparison.

`bench/results/` and `bench/realworld/results/` are not in Git. Put what you want to keep into a new report under `docs/benchmarks/` and a new baseline file, and leave the old ones unchanged.

## Quoting a result

- Give the date, the model and the number of sessions, and say that the tasks come from LaPis' own repository.
- Give active and effective tokens together.
- Don't quote runs that the report calls invalid. For coding tasks with and without LaPis, only the run with 4 tasks and 24 sessions is valid ("Validity re-run" in the report of 2026-12-29). The other nine tasks have no valid run yet.
- Don't put a difference between the two sides of the questions benchmark down to LaPis alone, unless both had the same Pi setup.
- Don't claim better code. Both sides solved every task in the valid run, so it can't show a difference.
