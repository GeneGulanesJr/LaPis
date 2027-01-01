# Changelog

All notable changes to LaPis are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [1.6.0] - 2027-01-01

### Added

- **`lapis hermes install --copy-memories`** copies the memories that Hermes' tools saved
  in a database of their own up to 1.4.0. The installer says so when it finds some. The
  old file stays as it is.
- **`repo: "all"` searches the code of every indexed repo,** in the modes `search` and
  `ranked-context` of `memory-code`, for example to find something you built elsewhere.
  Without `repo` the search stays in the repo you work in.

### Changed

- **Copies of a project share their memories,** also when each has a code index of its
  own. LaPis recognises them by the `origin` of their git repositories or, if one has
  none, by the first commit.
- **Different projects with the same folder name keep their memories apart,** such as two
  clients' `api` folders. Until the second one had an index, they used to share them.
- **The second repo with the same folder name is indexed by itself:** a copy as
  `api@<parent>`, another project as `<parent>-api`. `index-repo` refused it and asked for
  a name. A `--name` that another folder uses is still refused.
- A repo that moved keeps its index and its memories, whatever its index is called. So far
  this worked only if it had the folder's name.

### Fixed

- `preflight` finds the memories of a session with `LAPIS_PROJECT_KEY`. It searched under
  the name of the repo.

## [1.5.0] - 2027-01-01

**Updating from 1.4.0:**

- Run `lapis reindex-repo --repo <name> --mode full` once per repo. Until then an index
  keeps its old symbols and values.
- If you use Hermes, run `lapis hermes install` again. Memories that it saved before stay
  in their old file.
- Run `lapis claude-code install` again for the new `CLAUDE.md` text and for memory in
  forked sessions.
- Guardrails are off now. `"tool_guardrails": { "enabled": true }` turns them on again.
- A mistake in `config.jsonc` now stops LaPis and names the place. Before, LaPis silently
  used the defaults.

### Added

- **`memory-code source`** (Pi and MCP) returns the code of one or more symbols by
  name or `Class.method` in one call, within the token budget. Line numbers follow
  the file on disk, and code that changed since it was indexed is marked.
- **`memory-get` reads several memories in one call** (`ids`).
- **The code index refreshes itself.** Claude Code built an index once and never
  updated it. Each session start now runs `reindex-repo --mode incremental` in the
  background. `auto_index.enabled` switches it off.
- **LaPis uses the guide files a repo keeps for agents** (Claude Code, Pi and
  MCP). For a file with a card in the repo's system map (the `icm-architect`
  skill), `coding-context` and the block injected before an edit show the card:
  what it is, what a change **Hits** and **Does not hit**, whether it is a stub,
  leftover or ghost, and whether its source was committed again since it was
  verified. They also name the nearest `CONTEXT.md` above the file, and the
  session-start block points to the map in one line. Cards are read from disk, so
  they work without an index and for files the code index does not have. LaPis
  never edits a map, and a repo without one gets the same output as before.
- **The current repo's docs are indexed in the background** (Claude Code). Each
  session start builds the doc index, or refreshes it when a doc file changed. An
  index made by hand is left alone. `auto_index.enabled` switches this off too.
- **`memory-doc search` finds a page by the `description`, `entity` and `status`
  in its header.**
- **Project brief at session start (`context.brief`: `off`, `index`, `full`; off
  by default).** A session started with at most three memories, the ones recalled
  most often, and the budget was the same at 160k and at 1M. The brief holds the
  last session's summary and the project's memories, ranked by type and then
  newest first: `index` lists one line per memory (up to 5,000 tokens), `full`
  adds decisions and architecture notes in full (1.5% of the window, up to 15,000
  tokens). Pi attaches it to the first prompt and again after compaction; Claude
  Code gets a shorter one at session start. `memory-load-context` without a topic
  returns it on demand (MCP and Pi), and so does the new `brief` command.
  It stays off because the benefit is not proven: over 45 sessions the model kept
  77 of 78 needed decisions with `full`, 72 with `index` and 65 without a brief,
  short of the rule fixed beforehand
  (`docs/benchmarks/2026-12-31-session-brief.md`).
- **Benchmark for the brief** (`bench-pi-realworld.js --brief`): five tasks whose
  hidden checks test earlier decisions that the prompt does not mention, in a
  project with about 190 memories. `--self-test` checks the checks, and
  `compare-briefs.js` judges the runs by a rule fixed beforehand.

### Changed

- **Each session keeps one summary, up to date while it runs.** It was written once,
  at the very end and after the Dream Cycle, so a killed or slowly closing session
  left none. Claude Code now rewrites it at the end of every turn, Pi after every
  run and at checkpoints; both also after a compaction and, first of all, at the end.
- **Summaries hand off the latest work.** Topics, files and memories started with
  the oldest and dropped the newest. They now start with the newest, and the
  assistant's last reply is included. Files changed by scripts or shell commands are
  listed from git. Checkpoints name the files edited last. A single short question
  leaves no summary: ten of those used to push out the last useful one.
- **After compaction the session gets its own handoff back,** in Claude Code and Pi.
  Pi listed 15 memory titles without content, and held them until the next prompt,
  so a run that compacted halfway went on without them.
- **Pi compares output size with the model window in tokens.** `auto` compression
  compared characters with a token window, so on 1M models it compressed everything
  over 2,500 tokens instead of 10,000.
- **Search finds partial matches beside full ones.** Memory and doc search showed
  partial matches only when nothing matched every word, so one weak hit could hide
  better ones. Memories and doc sections with more than half of the words now
  follow the full matches. A partial memory carries a snippet, not its text.
- **Code results use paths relative to the repo** and name the root once
  (`paths_relative_to` on MCP).
- **Pi prints what the engine returned.** `coding-context`, `preflight` and
  `agent-pack` left out callers, callees, outline, docs and memory ids;
  `ranked-context` was a cut JSON dump; `memory-load-context` listed titles only.
  Every cut is now marked `… (+N more)`.
- **Decisions and architecture notes respect the token budget** like every other
  type. A memory that does not fit is shortened to its What/Why/Learned.
- **An oversized MCP result drops whole rows** and says how many. It was cut in the
  middle, which left broken JSON.
- `coding-context` lists 25 rows by default, as documented (it was 10).
- **Tool guardrails are now opt-in (`tool_guardrails.enabled` defaults to
  `false`).** Blocking native Read/Grep/Glob and `grep`/`find` cost agents a
  turn per block, since models are trained on those tools, and the redirect to
  `memory-code` misfired on doc/config searches and stale indexes. Turn them back
  on with `"tool_guardrails": { "enabled": true }` or `LAPIS_GUARDRAILS=1`
  (Pi, Claude Code, Hermes).
- **Agent guidance no longer says "memory-code first".** `AGENTS.md`, the
  protocol prompt, the generated CLAUDE.md block and the Hermes skill now say to
  use native tools freely and reach for `memory-code` when grep can't answer
  (callers, blast-radius, deps, cycles, semantic search). They also drop
  "always `memory-search` before `memory-save`", because `memory-save` checks
  for duplicates itself. Re-run `lapis claude-code install` to refresh an
  existing CLAUDE.md block.
- **Context budgets are sized for 200k–1M models instead of 2k–8k.** The new
  `context` config block (`LAPIS_CONTEXT_*` env vars) replaces the old
  constants: 12 000 injected chars (was 1800), 8000-token context budget (was
  2000), 5 memories per prompt (was 1; 8 for "where is X" navigation prompts,
  was 2), 600-char snippets (was 180), preflight limits 10/5/3 (was 3/2/1),
  200 search candidates (was 50). One accessor (`getContextBudget()`) is read
  by Pi, Claude Code, Hermes, MCP and the memory tools; a host-reported window
  scales it down (`clamp(window/20, floor, configured)` — the floors are the
  old constants), and `context.window` / `LAPIS_CONTEXT_WINDOW` declares a
  window for hosts that cannot report one. Rendered memory count now follows
  the budget, so `contextLimit` actually changes what is injected.
- **Retrieval is one-shot.** `memory-search` returns the memory content (capped
  at `search.content_chars`, 1200) beside the snippet; `memory-doc search` keeps
  a section snippet, honours `top`, and gains a `section` read path for the full
  body; code search defaults to `top` 20 with a 6× candidate pool and prints
  `… (+N more)` instead of silently slicing, and the transport no longer
  re-slices outlines. FTS keeps 8 query terms (was 5).
- **Output compression keeps the output.** Raw bash output is spilled to
  `~/.pi/memory/spill/<hash>.txt` before anything is compressed and the prefix
  names the file and its line count. `output_compression.mode`
  (`off|auto|aggressive`, default `auto`) skips compression when the host window
  is ≥200k and the output is under ~1% of it. `LOSSY_TYPES` moved to
  `src/token-saver/lossy-types.js` and applies to the CLI path too, so
  `lapis run git diff` keeps its hunks.
- **Long-session cadence.** The Dream Cycle runs at turn 50 and then every
  `dream.every_n_turns` (50) with a session-end fallback; checkpoints share one
  `checkpoint.interval` (25) plus an edit-count trigger (`checkpoint.edit_trigger`,
  5 files); retention keeps `retention.session_summaries` (10) / `prompts` (50)
  / `sessions` (25) per project and soft-deletes old summaries instead of
  hard-deleting them. Verification gate/render sizes: 25 files, 10 checks,
  400-char lines (`verification.gate_max_*`), and check output is parsed whole
  (4 MB cap, was the last 256 KB).
- **Index quality — needs a reindex.** `symbol_body_lines` (50, was 5) and
  `symbol_body_bytes` (8 KB) size each symbol's `body_preview`; duplicate
  detection fingerprints the indexed full body (`detection_type:
structural_full_body`); `stale-flags` reads the indexed content. Apply with
  `memory-code reindex-repo --repo <name> --mode full`.
- **One `MODE_META` catalog** (`src/platform/tool-catalog.js`) drives the Pi
  mode enums, the MCP mode map, the help text (`proof-state` was missing) and
  the tool descriptions (defaults, units, when-to-use); MCP schemas advertise
  defaults and return compact JSON with one `_meta` line when the envelope is
  stale or low-confidence.
- **Tool tiers are deprecated.** `session-start` no longer emits the
  `available_commands` list (nothing read it); the fail-closed `readTierConfig`
  parse stays.
- **The judgment prompt filter is budget-gated** —
  `judgment.prompt_filter_only_over_budget` (default `true`) only asks the judge
  when the candidate block would not fit the context budget anyway, and
  `prompt_filter_threshold` is 0.25 (was 0.5). Set the flag to `false` for the
  old judge-every-prompt behavior.
- Docs: every page was checked against the code and corrected, and Pi has a guide of
  its own, `docs/PI.md`. The README gives new benchmark figures and the license in
  `LICENSE`, MIT.

### Removed

- **The Pi compaction planner** (`compaction.judg*` settings, `PI_COMPACTION_JUDG*`
  and `DECISION_COMPACTION_ENABLED` variables, custom `judgPath` strategies). It was
  off by default. When on, it replaced Pi's own compaction summary with one that only
  counted messages. The settings are ignored now. The check after a compaction
  (`DECISION_ENABLED`) stays.
- **The AI step of CrossHash,** the experimental Rust engine. It asked a language
  model to guess links between repositories, was on by default, and sent names and
  signatures of exported code to z.ai, even without an API key. Gone with it are
  `--no-ai`, `--force-ai`, `--validate`, `feedback`, `ai-stats`, `/v1/feedback`,
  `/v1/ai-stats`, `crosshash_feedback` and the `[ai]` settings. Existing databases
  still open and keep the links it added.
- **The every-5th-call "💡 Memory reminder"** (Pi `context` hook and Claude
  Code `UserPromptSubmit`), along with its `callsSinceLastMemory` /
  `lastMemoryToolCall` session counters and the `memory-reminder-reset`
  PreToolUse role. Its only effect was to prompt memory-tool calls nobody needed.

### Fixed

- **Cleanup deletes and hides only what it should.**
  - `cleanup-sessions --dry-run --yes` deleted session records. `--dry-run` now wins.
    `--yes` leaves open sessions alone, and `--keep-last abc` is refused.
  - The Dream Cycle merged personal memories into project memories on the same topic,
    so they vanished from other projects. It merges only memories of the same scope.
  - The Dream Cycle hid decisions you had saved because of their title, such as
    `Architecture choice: Approved vendors only`. Only auto-detected ones are hidden.
  - Claude Code recorded 0 saved memories for every session, so the Dream Cycle
    took them all for empty ones. Sessions that already ended keep their 0.
  - `scripts/judgment-usability.js --apply` showed the model only the last of ten
    memories and then hid memories on its answers for all ten.
- **One `lapis compact` removes deleted text from the database file.** Words of deleted
  memories survived the first run, words of removed repos every run. If another
  program keeps the old text alive, `truncated` is `false` in the output.
- The paired benchmark deletes its copy of Pi's login when the terminal is closed.
- `--yes`, `--include-dream` and `--bypass-age-gates` also work as `--yes true`, and as
  the string `"true"` over HTTP.
- **The check gate no longer holds an agent back over errors that are already fixed.**
  - A check that passed, failed and passed again kept its failure: the last result
    was dropped as a duplicate of the first. The newest result now always counts.
  - Clean `tsc` and ESLint runs were missed in combined commands, such as
    `npx tsc --noEmit; echo "tsc $?"`, and in package scripts. In real sessions 4 of
    44 clean type checks were recorded, but every failing one.
  - A command that only mentions a checker, in quotes or a here-document, no longer
    counts as running it. Error text for files that don't exist is ignored.
  - Results from a git worktree were filed under the main checkout, so a failure
    there could hold up another session. Each work tree now has its own.
- **Prompts in a Claude Code summary are the ones a person typed.** Compaction
  summaries and "Tool loaded." counted as prompts, and a message typed while the
  agent was working was listed under its wrapper text.
- **A clean `npm test` satisfies the check gate, however long its output.** Claude Code
  cuts output after 30,000 characters, and the totals at its end never reached LaPis. It
  reads them from the file that Claude Code saves now.
- **Runs that failed no longer count as clean:** a Vitest run with an unhandled error, a
  full Vitest, Jest or pytest-cov run with too little coverage, a pytest run in which no
  test ran, and a check that has only started in the background.
- `pytest -q` is recorded.
- The check gate no longer asks about test files that you deleted, or about a checker that
  `package.json` dropped.
- The summary of a killed Claude Code session keeps the final reply after the check gate
  sent Claude back. It kept the rejected one.
- **Installing LaPis for Claude Code in another way no longer runs every hook twice.** The
  new install replaces the earlier one in the project. A settings file in git and the
  install for all projects stay; then `install` and `doctor` say that hooks run twice.
- **`memory-code` over MCP uses the repo you work in when `repo` is left out,** as its
  description says. Most modes failed with `Missing --repo`. A `search` without `repo` no
  longer covers your other repos.
- `memory-code` over MCP warns when the repo has commits that the index hasn't seen.
- The read and search guards in Hermes name the tool as Hermes does. The `CLAUDE.md` text
  no longer calls the code search semantic: run `lapis claude-code install` again.
- **Pi starts every session from a clean state.** Memories saved, recall feedback,
  checkpoint and dream counters of the previous session leaked into the next one.
- **Recovering a crashed session no longer hides the latest handoff.** The recovered
  summary got today's date, and a session that had its own got a second one.
- **Raw outputs in `~/.pi/memory/spill/` are deleted after 7 days.** They piled up
  forever.
- **A mistake in `config.jsonc` no longer switches to the default database.** Commands
  stop with exit code 1 and name line and column; hooks skip LaPis until it is
  repaired. Trailing commas are allowed.
- **Hermes' tools use the same database as your other agents.** Run
  `lapis hermes install` again. Memories saved before stay in the old file, and the
  installer says where that is.
- **Two repos with the same folder name no longer take each other's index.** A name
  belongs to a repo as long as its folder exists: `index-repo` and `index-docs` refuse
  a taken one and suggest a free one. A moved repo keeps its name, also if its new
  folder was indexed already (`UNIQUE constraint failed`).
- **Only your account can read LaPis' files.** The folder, database, session files, logs
  and spilled output had default permissions; existing ones are changed too.
- **Secrets stay out of the code index.** `credentials.json`, service accounts and
  similar JSON and YAML files were stored with their text. Run
  `reindex-repo --mode full` to remove old copies, then `compact`.
- **`LAPIS_DAEMON_URL` needs `https` for another machine,** because the hooks send
  prompts, memories and the API key there.
- `LAPIS_HOME` also moves Claude Code's session files and the daemon's lockfile.
- `index-repo` refuses a home folder or `/` before it reads it. `--async` and
  `--running` work without the word `true`.
- `pi --print` no longer waits 2 seconds after its work is done.
- **Doc search accepts plain questions.** A `?`, quote, dot or hyphen was an FTS
  syntax error, so preflight never found a doc for a normal prompt.
- **`memory-doc section` returns the whole section** (it was cut at 1,200
  characters), and MCP no longer advertises `top: 20` for it, which means characters.
- **Search snippets show the text around the match,** not the title. The HTTP API
  returned that snippet as `content`; it now returns the content.
- **Prompts that ask for a code change get the existing code,** also when they name a
  file, path, module or hook. "Add a function that loads the config file" counted as
  a question. Plain questions such as "How do I add a route?" no longer get it.
- **The duplicate check compares with every memory** of the same type and project, not
  only the 20 newest, and names the most similar first.
- **Search finds words with accents and in other alphabets,** in memories and docs.
  `résumé parsing für Größe` was searched as `sum parsing`.
- **`memory-load-context` with `deep` no longer returns fewer memories** than without.
- **Trust sync recovers when the commit of its last sync is gone,** for example after a
  rewritten history. It failed forever; now it starts over and says what it did not check.
- **`save-classified` saves with a warning when no classifier can be reached.** It
  refused every short text. A classifier that gets the text and finds an injection,
  fails or stalls still leads to a refusal.
- `lapis run` exits with 124 after its timeout, and with 128 plus the signal number when
  its command was killed. It exited with 0.
- `tutorial-path` returns the next pages of a tutorial; it always returned one section.
  `doc-orphans --include-same-doc` works without the word `true`.
- **HTTP API:** missing or taken fields are a 400 and unknown parents a 404, without SQL
  in the message. A failed rescope no longer raises the count, and nothing is stored
  without an id.
- **Incremental reindexing no longer stalls.** One query compared every caller with
  every changed name: 79s for 360 files, now 0.1s. It also blocked every other
  write to the database for that long.
- **The prompt hook is about 40% faster on large repos** (2.7s to 1.6s with 360,000
  symbols): preflight scanned all symbols for each code match.
- **The code index finds more code:** Go types, Rust constants, TypeScript abstract
  classes and functions assigned to `exports`. An index keeps its old symbols until you
  run `reindex-repo --mode full` once.
- **Complexity is right below umlauts, Chinese characters or emoji.** Positions were
  counted in the wrong unit. Needs the same full reindex.
- **`blast-radius` and `coding-context` list files that often change together.** That data
  was never stored. Needs the same full reindex. It can raise the risk level.
- **`pr-risk` takes every branch name** and reports an unknown one as an error. Names with
  `#` or `@` were rated "low, no changes", and a diff that only adds lines had size 0.
- **`importance` and `winnow` follow a reindex** without a restart of Pi or the MCP server.
- **`hotspots` and `winnow` no longer rank a single file** after `coding-context` ran. They
  ask for a repo-wide `churn` first.
- **`signal-chains` finds normal Express routes,** and no longer takes `params.get('…')`
  for one. `ast-patterns` finds nested loops again.
- **`blast` lists the docs of the repo,** not those of another project.
- `--include-tests`, `--refresh` and `--include-private` work without the word `true`.
- **`memory-get` shortens old values in the edit history,** which could be 20 times
  the memory itself.
- Pi showed `?` for every callee, and `index-docs` / `reindex-docs` as raw JSON.
- **Pi keeps `LAPIS_PROJECT_KEY` for the whole session.** Inside an indexed repo it went
  over to the repo's name at the first prompt, so people who share a repo mixed their
  memories.
- **Pi indexes large repos.** From 500 files on it gave up after two silent minutes and
  answered `Repo "undefined" indexed: 0 files`. It shows the progress now, waits, and
  gives the real counts or the reason of a failure.
- **Pi calls an index stale only when another commit is checked out** than the one
  indexed. It said so about every repo with more than 50 source files. `/dashboard`
  compares the same commit.
- Pi can save text that starts with `--`, such as Markdown front matter.
- Pi counts and lists a memory only after it was saved, so refused duplicates no longer
  show up.
- **Two repos with the same folder name are kept apart in Pi too.** It took the second one
  for indexed, and told the agent to index it under the first one's name.
- `reindex-repo` takes the repo from `--name` too, and no longer says that nothing changed
  when files were removed.
- Pi syncs trust after a git command also when `LAPIS_PROJECT_KEY` is set.
- **Doc indexing leaves out files that git ignores**, as the code index does.
  `index-docs` used to copy ignored exports and notes into the memory database.
  Naming an ignored folder still indexes it.
- **Doc search no longer has false sections.** A horizontal rule, and a
  `# comment` in a code block, counted as headings: 28% of the sections of
  LaPis's own docs. Apply with `memory-doc reindex-docs --repo <name>`.
- **`reindex-docs --mode incremental` works.** It was accepted and ignored; now it
  does nothing when no doc file changed. `index-docs` takes it too.
- **Benchmark graders never touch the real memory database.** The realworld tasks
  check out an old LaPis, whose tests opened `~/.pi/memory/memory.db`. They now
  run in a throwaway home.
- **Injected memory reaches the model in Claude Code.** Claude Code swaps any
  injected text above 10,000 characters for a preview the model is not told to
  open, and LaPis allowed 12,000. The block, including the auto-index note, now
  stays under 9,500 characters and drops whole low-value sections instead of
  cutting off the end, where the memories were. The header shows at most 120
  characters of the prompt instead of all of it.
- **A long pasted prompt no longer kills the hook.** Preflight searched code for
  every word of the prompt (44s for 50,000 characters, over the 30s hook
  timeout, so nothing was injected). It now uses the first 500 characters.
- **Nothing is injected twice in a session** (Claude Code and Pi). Memories are
  tracked by id and content, so an edited memory is sent again; static sections
  are sent again only when they change; a prompt with nothing new injects
  nothing. Compaction, `/clear` and a new session reset the record; a resumed
  Claude Code session keeps it.
- **Subagent and cross-session messages are not treated as prompts.** Only
  `<task-notification>` was recognised before.
- **`Learned` is part of the injected memory summary**, and long fields share the
  snippet length so `What` cannot push the others out.
- **Preflight shows what it fetched:** all code matches, related docs, and
  related memories as titles with ids (it fetched 10/5/3 and showed 2/0/0). Docs
  come only from the current project's doc index, never another project's.
- **Forked Claude Code sessions start a LaPis session.** Re-run
  `lapis claude-code install` to add the `fork` matcher to existing settings.
- `audit-diff` reports `files_checked` (audited) and `files_skipped`, the Pi and
  Claude Code checkpoints batch up to `AUDIT_DIFF.MAX_FILES` instead of skipping
  the audit past 20 edited files, and the Claude Code checkpoint resolves the
  code repo with `findRepoForAnyFile` instead of the memory project label.
- Claude Code session-start and post-compact injected **zero memories** — the
  auto-capture filter was applied to a null query.
- `memory-code proof-state` has a text formatter (it fell into a
  `JSON.stringify(...).slice(0, 2000)` cut); modes without a formatter now get a
  marked, line-aligned excerpt with a `truncated: true` marker.
- `enrich-symbols` truncates a long docstring intent instead of discarding it,
  and `memory-search` clamps a non-numeric `--limit` (NaN reached SQL).
- **CrossHash keeps the links from other repositories when you index a library
  again.** They were dropped every time. After this update, index repositories that
  use methods of a Rust library once more.
- **CrossHash's MCP server works with standard MCP clients.** It waited for a header
  that MCP does not send.
- **CrossHash rates callers of a changed function as high risk.** Every real
  dependency was rated low.
- The install command on the website is readable; it was dark text on dark blue.
- `package.json` names the MIT license, like `LICENSE`. It said ISC.

## [1.4.0] - 2026-11-05

Includes 1.3.0 and 1.3.1 of 2026-09-25.

### Added

- **Check results for everyday projects, with a stop gate (on by default).**
  When the agent runs `tsc`, ESLint, Vitest, Jest or pytest (directly or via
  `npm test`/`lint`/`typecheck`), Claude Code and Pi record the result
  (`capture-checks`; tested against real output of each tool). The latest
  result per checker is shown in injected context before memories (Claude
  Code, Pi, Hermes; `memory-code` mode `proof-state` for MCP). The gate refuses
  the agent's "done" when it edited files after a checker's last run or caused
  new failures; pre-existing failures never block, and it stops after 3
  reminders per session (`verification.gate`, `LAPIS_VERIFY_GATE=0`;
  `LAPIS_VERIFICATION=0` turns it all off). Claude Code gains a synchronous
  `Stop` hook and a `PostToolUseFailure` hook: re-run `lapis claude-code install`.
  Migration V32 stores a fingerprint of uncommitted files per run, so a file
  counts as changed only after the check ran. A run covering fewer test files
  than the largest recent run is labeled partial and keeps the last full run's
  failures in view (and in the gate) until a full run passes.
- **`verify-scan`: prover-bypass detection over a git diff** (new `src/verification/`
  module). Flags added SPARK escape hatches (`pragma Assume`, `SPARK_Mode => Off`,
  GNATprove annotations), vacuous contracts (`Post => True`, `Pre => False`),
  removed Pre/Post/Contract_Cases, and Lean `sorry`/`axiom`/`native_decide`.
  Exits 1 on high-severity findings for CI; exceptions need a reason in
  `.lapis-verify-allow.json`. First step of the verification layer.
- **`verify-ingest` and `proof-state`: stored prover results** (migration V31,
  tables `verifier_runs` / `verifier_results`). `verify-ingest` reads a GNATprove
  output folder (tested against real GNATprove FSF 16.1.0 reports) or a
  verifier-neutral JSON and ties the run to HEAD, flagging dirty worktrees.
  `proof-state` gives each unit's status (proved / justified / unproved /
  not-analyzed / stale); a unit goes stale as soon as its spec or body changes.
  Justified checks and `pragma Assume` are counted separately, never as proved.
  Imported runs are always unsigned.
- **Claude Code prompt context relevance filter** (judgment surface `context`).
  The `UserPromptSubmit` hook's Prompt-Matched Memory, Cross-Project
  Suggestions and Preflight entries are now judged for relevance to the prompt
  in one Liquid Decisions request (`noul`, keep at p ≥ 0.5,
  `judgment.prompt_filter_threshold`), and a section left empty is omitted.
  Preflight and coding-context entries whose file is not on disk are dropped
  first. Runs only with `provider: "decision"` and `LIQUID_API_KEY`; kill
  switch `LAPIS_JUDGE_DISABLE_CONTEXT=1`. Fails open to the unfiltered output
  on a timeout (2 s, `judgment.prompt_filter_timeout_ms`, no retries), an
  error or a malformed reply. One JSON line per prompt (counts, ids,
  probabilities, latency — no memory or prompt text) goes to
  `~/.pi/memory/judgment.log` (`LAPIS_JUDGE_LOG`). See
  [`docs/JUDGMENT.md`](docs/JUDGMENT.md#claude-code-prompt-filter).
- `memory-save-classified` tool — atomic LaPis memory-save + LayaMCP
  classification. Refuses prompt injections by default. New module
  `src/memory-domain/laya-mcp.js` provides the LayaMCP HTTP client.
  Configurable via `LAPIS_LAYAMCP_URL`, `LAPIS_LAYAMCP_ENABLED`,
  `LAPIS_LAYAMCP_TIMEOUT_MS`.
- **Claude Code auto-indexing** — an unindexed git repo used to be skipped
  silently (guardrails only fire in indexed repos). `SessionStart` and the
  `PreToolUse` guardrails now start a detached background `index-repo` for it
  and tell the agent, so `memory-code` and the guardrails take over once the
  index lands. On by default; disable with `auto_index.enabled: false` or
  `LAPIS_AUTO_INDEX=0`. Never indexes inline (no hook-timeout risk), only
  git work trees, never `$HOME`/tmp, one indexer per repo with a cooldown.
- **MCP transport benchmarks** — `npm run bench:mcp-cold` (cold start) and
  `npm run bench:mcp-warm` (warm dispatch), plus hooks/cli/soak bench
  harnesses. A baseline artifact is committed at
  `bench/baselines/baseline-2026-10-05.json` (#356, #358).

### Changed

- **Regex auto-saves are hints, not facts (Claude Code, Pi, Hermes).** Passive
  auto-saves expire after 7 days and are never injected into prompts or
  cross-project suggestions (still searchable).
- **Judgment surfaces: one capped request, no retries, a log line.** Every
  surface (`recall`, `dedupe`, `trust`, `guard`, `autosave`, `dream`, `context`)
  now caps each request at `judgment.surface_timeout_ms` (default 2000;
  `LAPIS_JUDGE_SURFACE_TIMEOUT_MS`) — `context` keeps
  `judgment.prompt_filter_timeout_ms` — at both the contract race and the wire,
  with no wire retries, and falls back to its non-judgment result on a
  timeout, an error or a malformed reply. Each judged call appends one JSON
  line to `~/.pi/memory/judgment.log` (status, counts, memory ids with p or
  level, latency; no memory, message or command text); the writer moved to
  `src/judgment/log.js`. The surface checks also honor
  `LAPIS_JUDGE_LOCAL_ONLY=1` (off = no request and no log line). Measured live
  (d1-ultra, 20 calls each): about 0.35–0.45 s median, 0.5–0.6 s p90 per call.
- **Judgment backend: TypeSafe → Liquid AI Decisions API; "jev" renamed
  "decision".** The judgment adapter and the memory-layer extension client now
  call `POST https://api.liquid.ai/decisions/v1/systemone` with
  `LIQUID_API_KEY` (no TypeSafe key fallback). Default model `d1-ultra`
  (`d1` via `LAPIS_JUDGE_MODEL` / `DECISION_MODEL`). Provider, strategy, env
  vars, files and identifiers are renamed from `jev` to `decision`
  (`LAPIS_JUDGE_PROVIDER=decision`, `compaction.judg: "decision"`,
  `DECISION_ENABLED`, `DECISION_DRY_RUN`, `DECISION_COMPACTION_ENABLED`,
  `DECISION_TIMEOUT_MS`, `DECISION_MAX_RETRIES`, `DECISION_ENDPOINT`,
  `DECISION_MODEL`); output fields `jevVerified` / `jevSelected` /
  `dreamJevReview` / per-row `jev` are now `decisionVerified` /
  `decisionSelected` / `dreamDecisionReview` / `decision`. A one-option
  choice, which the Decisions API rejects, is answered locally without a call.
  The extension client now sends the real `/systemone` request shape.
- **`index-repo` refuses non-codebase directories** — plain directories with
  no git history and no code are rejected by a repo guard instead of indexing
  nothing useful (test fixtures now need `git init`) (#362).
- `lapis serve` / `lapis mcp` start faster: the code-analysis graph is built
  lazily, out of server-mode startup (#356).
- Symbol provenance uses a single git spawn, roughly halving `coding-context`
  cost (#358).

### Deprecated

- For one release, `provider: "jev"` (config.jsonc or
  `LAPIS_JUDGE_PROVIDER`), the compaction strategy name `jev`, and the
  `JEV_ENABLED` / `JEV_DRY_RUN` / `JEV_COMPACTION_ENABLED` / `JEV_TIMEOUT_MS` /
  `JEV_MAX_RETRIES` env vars are still read as their `decision` names.
  `JEV_API_KEY`, `JEV_ENDPOINT`, `JEV_MODEL` and `TYPESAFE_API_KEY` are not.

### Removed

- **`trust_score` / `--trust-score` on `memory-save-classified`.** It was
  multiplied with the classifier confidence and then dropped: memories have no
  trust column (trust lives on symbol links), so it never had any effect.
  Classifier confidence is still returned as `confidence`.

### Fixed

- **Claude Code and Hermes ignored `tool_guardrails.enabled`.** Their
  guardrails now honor it (and the new `LAPIS_GUARDRAILS=0`, which Pi honors
  too). All three integrations stand down in a repo whose index has zero parsed
  files (an unsupported language), where redirecting to `memory-code` only
  blocked grep/`find`.
- **Injected "Code index: undefined files / undefined symbols".** The known-repo
  list now carries `file_count` / `symbol_count`.
- **Judgment `context` selection never ran.** `buildJudge` in
  `src/memory-domain/context-decision.js` returned the `createJudge()` object
  instead of its `judge` function, so every gateway `context` selection threw
  and silently fell back (the tests inject a judge function, so they passed).
  It now returns the function (as `dream-decision.js` already did); each
  candidate is sent under its own state key (the wire merges per-question
  state, so the shared `candidate` key let the last candidate overwrite the
  others); the selection runs only with a query or topic key and with the
  prompt cap (2 s, no retries). This turns the selection on for callers of the
  gateway `context` command (e.g. Pi's per-prompt context) when
  `provider: "decision"` and `LIQUID_API_KEY` are set —
  `LAPIS_JUDGE_DISABLE_CONTEXT=1` turns it off.
- **`createJudge` left its timeout timer running** after the adapter
  answered, keeping a short-lived hook process alive for up to
  `timeout_ms`. The timer is now cleared when the race settles.
- **Judgment `recall`, `dedupe`, `trust`, `guard` and `autosave` never ran
  either** — the same bug as `context`. `search-decision.js`,
  `dedupe-decision.js`, `trust-decision.js` and `classify-decision.js` built
  the `createJudge()` object and called it as a function, and the Pi
  passive-capture hook handed that object to `shouldAutoCaptureWithJudge`;
  every live call threw "judge is not a function" inside the surface's own
  `try`/`catch` and fell back with no request made (measured live: 0 requests
  on every surface with `provider: "decision"` and a key). Every surface now
  builds its judge through one seam, `src/judgment/surface.js`
  (`buildSurfaceJudge`), which returns the function. New tests
  (`test/judgment-surfaces-wire.test.js`) run each surface through that real
  path with only `fetch` stubbed; they fail if the object comes back. This
  turns these surfaces ON when `provider: "decision"` and `LIQUID_API_KEY` are
  set: memory search rerank (CLI `search`, the `memory-search` MCP / Pi tool),
  duplicate verification on a save that stops at `potential_duplicate`
  (annotation only — `decisionVerified`), the `lapis run` command classifier
  (unmatched commands only), and Pi's judgment-backed auto-save (Slice 2 — it
  saves a memory when the judge classifies an assistant message that the
  regex missed). `trust` still has no caller. Kill switch per surface:
  `LAPIS_JUDGE_DISABLE_<SURFACE>=1` or `judgment.disables.<surface>`.
- **Merged question state on `recall`, `dedupe`, `trust` and `dream`.** The wire
  takes one merged `state` per request; shared keys (`memory`, `existing`,
  `memory_a`/`memory_b`, `correction`) let the last item of a batch overwrite
  the others, so every question saw the same memory. Each item now has its own
  key (`memory_<i>`, `existing_<i>`, `memory_a_<i>`/`memory_b_<i>`,
  `correction_<i>`) named in its instructions, as `context` does since the fix
  above. `dedupe` also looks up the existing memory's content (read-only); the
  trigram matches carried titles only.
- **Search** — a corrupted FTS index self-heals (rebuild once and retry)
  instead of failing searches; multi-word natural-language queries that
  FTS-AND and the LIKE fallback would zero out are retried once with OR
  (bm25-ranked, flagged `degraded: 'or'`); project filters are
  case-insensitive and resolve to the canonical stored case (#361).
- **Windows** — token-saver `runCommand` spawns real executables directly
  (no shell) and tree-kills on timeout (#356); repo/path matching in
  `code-index` and `coding-context` is separator-insensitive (#355).
- **Judgment (JEV) activation** — production `buildJudge` could return a
  non-callable, silently disabling judgment; `CompactionJudg` registration in
  the Pi extension is idempotent across factory re-invocation (#359, #364).

## [1.2.0] - 2026-09-07

Security hardening, correctness, and resilience release: a full code review
(JS + Rust) produced 37 verified issues — all fixed — plus path-aware trust
linking and index-job cancellation.

### Added

- **Index-job cancellation** — `cancel-index --job <id>` (CLI), `cancel-index`
  MCP tool, and a matching Pi extension tool. Cancellation is cooperative: the
  worker aborts through its progress hook and releases its repo lock cleanly;
  forced termination cleans up stranded locks (#295, #316).
- **Path-aware trust links** — `link-symbol --file <path>` records where the
  linked symbol lives (migration V27: `symbol_links.symbol_path`), and
  `sync-code-trust` matches changes on (path, name): a same-named symbol
  changing in an unrelated file no longer penalizes path-anchored memories at
  all. Path-less links keep the legacy name-based behavior (#300, #333).
- **`discover-edges` runs static extraction** — `--static-only` now actually
  computes static edges instead of being a silent no-op (#324).

### Fixed

- **Index pipeline**
  - One pathological file no longer aborts a full index; parse failures are
    isolated per file with error diagnostics (#286).
  - Incremental (git-delta) re-index now sees uncommitted working-tree edits
    and untracked files — previously stale until a full reindex (#282).
  - Deferred full-index no longer buffers every file's full content (multi-GB
    RSS) (#294); one-file crash isolation also covers parse workers (#286).
  - Derived-graph builder failures surface as `derived_errors` +
    `partial: true` instead of silent empty graphs (#287).
  - Co-change builder: commits over 50 files skipped for pairing, single
    transaction, bounded git output — no more silent empty data on active
    repos (#293).
  - Cancellation is reachable and works; worker termination no longer strands
    a 10-minute repo lock (#295).
- **Memory / trust**
  - Dream Cycle no longer deletes live memories: superseded memories require a
    live replacement, progress/correction cleanups gained age gates, low-
    confidence relations are ignored, consolidation preserves type (#281).
  - `sync-code-trust` is path-aware (see Added) and boundary (fuzzy) name
    matches take a reduced penalty instead of the full wipe (#300, #333).
  - `auto-link` no longer writes `__unlinked__` placeholder rows that
    permanently blocked re-linking, and reports honest counts (#301).
  - Memory tools (`memory-search`/`related`/`load-context`/
    `sync-code-trust`) surface backend errors as tool errors instead of
    "No memories found."; session-start no longer sets `sessionId = undefined`
    (#291).
- **HTTP API**
  - Keyless server is loopback-only: non-loopback `Host`/`Origin` requests are
    refused (web pages and DNS rebinding could previously drive the API), and
    non-loopback binds without an API key are refused at startup (#285).
  - Mission-family mutations return 404 for missing ids and 400 for invalid
    status bodies instead of blind `200 {ok:true}`; code-index endpoints map
    failures to 404/500 (#288).
- **Claude Code / Hermes integrations**
  - SessionStart/SessionEnd state writes go through the locked
    `mutateState`/locked clear — no more lost updates or resurrected state on
    session resume (#296).
  - Daemon dispatch POST has a 5s timeout and falls back to direct mode when
    the daemon wedges (#297).
  - Hermes `install` tolerates a corrupt/null shell-hooks allowlist file
    (#298); Hermes `saveState` runs under a lock (#296).
- **Token saver / protocol**
  - `runCommand` no longer hangs forever on piped commands that exceed the
    output cap, kills the whole process group on timeout, and decodes UTF-8
    across chunk boundaries (#280).
  - Compact wire format round-trips losslessly (numeric-looking strings,
    empty strings, `@`-prefixed literals, booleans); lists that cannot be
    represented losslessly stay JSON (#283).
  - Compressed mission state is persisted (`mission_compression_log.
important_output`, migration V26) instead of being discarded (#284).
- **Security hardening (23 open CodeQL alerts resolved)**
  - 9 polynomial-ReDoS regexes replaced with linear scanners (secret-file
    paths, learning-item extraction, Bearer header parse, prompt
    classification, `mcp__` tool names, doc-index token matching).
  - Doc-index HTML text extraction: script/style stripping runs to a fixpoint
    and the output is hard-scrubbed, so encoded payloads
    (`&lt;script&gt;`, `<<scr<script>ipt>`) cannot survive; LIKE sanitizers
    escape the escape character and `ESCAPE ''` clauses were added where
    missing (#333/#334).
- **Integrations / CLI**
  - `crosshash` (Rust): index no longer aborts on .swift/.dart/.zig repos;
    re-index preserves AI-inferred and cross-repo edges; Unicode byte-slice
    panic fixed; index/remove writes are transactional; O(N²) edge extraction
    linearized; watcher failures no longer busy-spin at 100% CPU (#317–#328).
  - Gateway init failures are retryable instead of permanently bricking MCP
    tool calls (#289); `dream` runs off Pi's main thread (#290).
  - Tier config parsing is string-aware and fails closed to `core` instead of
    silently failing open to unrestricted (#302).
  - `postinstall` transitive-vuln patching is atomic, version-gated, and
    logged (#303).
  - Prototype-pollution-safe maps in token-saver rules (`__proto__` log lines
    no longer corrupt `Object.prototype`) (#299).
  - CLI arg validation: `--keep-last abc` / `serve --port abc` exit with
    usage errors instead of NaN crashes (#304).

### Changed

- **Keyless HTTP server is loopback-only** (see Fixed → HTTP API). Set
  `LAPIS_HTTP_API_KEY` for authenticated remote use (#285).
- **Tier config fails closed** to `core` on any parse problem other than a
  missing file (#302).
- **`auto-link`** reports honestly: no `__unlinked__` placeholder rows, so
  unlinked memories stay eligible for future linking (#301).
- Docs: `cancel-index`, `link-symbol --file`, and the loopback-only serve
  posture are documented across INDEX/COMMANDS/code-indexing/API (#316, #334).

## [1.1.4] - 2026-08-06

### Added

- **Hermes Agent integration — `lapis hermes install|uninstall|doctor|hook`**
  - New [`docs/HERMES.md`](docs/HERMES.md) — Hermes Agent setup, hook mapping, `LAPIS_HOME`, troubleshooting.
  - `src/hermes/install.js` wires `mcp_servers.lapis` + `hooks:` + `hooks_auto_accept` into `$HERMES_HOME/config.yaml`, first-use consent in `shell-hooks-allowlist.json`, and a bundled Hermes skill (`hermes/SKILL.md` → `$HERMES_HOME/skills/memory/lapis/`). Line-based YAML editor (`src/hermes/config-editor.js`) preserves comments and unknown keys.
  - `src/hermes/hook.js` — Hermes shell-hook dispatcher: `pre_tool_call` read guardrail (blocks whole-file reads of indexed code, reusing hooks-engine guardrails), `post_tool_call` fire-and-forget `sync-code-trust`, `on_session_end` best-effort close. Hooks fail open.
  - `src/hermes/uninstall.js` / `doctor.js` — sentinel-keyed reversal and install self-check (`lapis hermes doctor`).
  - `db.js` — `LAPIS_HOME` env override for the memory directory, so MCP servers and the CLI share one SQLite DB regardless of the host process `HOME`.
  - [`README.md`](README.md), [`docs/MODULE_MAP.md`](docs/MODULE_MAP.md) — transport overview and ownership row.

- **Documentation sync — three transports and Claude Code integration**
  - New [`docs/MCP.md`](docs/MCP.md) — standalone MCP server setup, capability comparison, project detection, troubleshooting.
  - [`docs/INDEX.md`](docs/INDEX.md) — integration transports table, updated doc map (MCP, interactive diagrams), bridge env vars, refreshed test-count guidance.
  - [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — transport diagram, `hooks-engine`, MCP adapter, Claude Code bridge, `POST /dispatch`.
  - [`docs/MODULE_MAP.md`](docs/MODULE_MAP.md) — `src/mcp/`, `src/platform/project-db.js` ownership rows.
  - [`docs/COMMANDS.md`](docs/COMMANDS.md) — `mcp` and `claude-code gc` subcommands; Bash handler classification note.
  - [`docs/API.md`](docs/API.md) — `POST /dispatch` daemon endpoint.
  - [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md) — Claude Code bridge env vars and per-session state paths.
  - [`docs/CLAUDE_CODE.md`](docs/CLAUDE_CODE.md) — daemon port re-install, `gc`, doctor observability cross-links.
  - [`docs/TUTORIAL.md`](docs/TUTORIAL.md) — Claude Code and MCP tutorial sections.
  - [`README.md`](README.md), [`AGENTS.md`](AGENTS.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), [`docs/SKILL.md`](docs/SKILL.md) — transport overview and cross-links.

### Fixed

- **npm packaging: ship `scripts/`, `hermes/`, `prompts/` so the published package boots**
  - `package.json` `files` whitelist omitted `scripts/`, so the published package crashed on every subcommand (`MODULE_NOT_FOUND` for `scripts/cleanup-sessions`, eager-loaded by the CLI gateway). `scripts/`, `hermes/`, and `prompts/` are now shipped — the bundled Hermes skill and Pi prompts install correctly from npm installs.
  - `test/config.test.js` tilde-expansion tests are now hermetic (`vi.resetModules` + `vi.stubEnv('LAPIS_HOME')`), passing whether or not `LAPIS_HOME` is set in the ambient environment.
  - `docs/HERMES.md`: corrected stale "three hook entries" wording to five.

- **Memory layer: self-heal stale cached project key from path-resolved repo**
  - `before_agent_start` now uses anchored, deepest-path `resolveIndexedRepo` (matching `detectProject`) instead of first-match `startsWith` prefix resolution.
  - When the path-resolved repo name differs from the session-start cached key, `state.currentProject` self-heals so memory saves and the context banner use the correct project bucket.
  - `buildSourceLookupGuidance` uses the same repo resolution to avoid nested-repo and unanchored-prefix mismatches.
  - Regression tests cover mid-session rename self-heal and nested-repo non-regression.

- **Code correctness review fixes**
  - Export `runCompactCheap` / `runVacuum` from `services/dream.js` so `session-end` runs cheap compact and gated vacuum again.
  - Add `source_module` column to `file_scope_bindings` (migration V24); persist module paths in `insertScopeBindings`.
  - Scope resolver resolves import targets via `source_module` before falling back to `LIMIT 1`.
  - HTTP `POST /memory/search` and `GET /todos/:id/context` read `search().results` instead of treating the object as an array.
  - `listMissionLedgers` includes todos; `claimNextReadyTodo` honors `depends_on` completion.
  - Incremental reindex progress guards null `head_commit`; derived-index failures log to stderr.
  - Session-end vacuum gate uses per-project session count (same query as `sessionStart`).
  - `log-negative-recall` returns a structured error for invalid `--entries` JSON.
  - Document `claim-next` dependency semantics in `docs/API.md`; wildcard synthetic bindings inherit `source_module`.
  - HTTP E2E test asserts non-empty `POST /memory/search` results.
  - `listMissionLedgers` batch-loads todos in one query (no per-ledger N+1).
  - `claim-next` treats `implemented` dependencies as satisfied.
  - V10 migration DDL includes `source_module` on `file_scope_bindings`.

- **Code review correctness fixes (ranking, trust, migrations, security)**
  - Stop passive context injection from writing to `recall_log` (was poisoning `useful_ratio` ranking every turn).
  - FTS search path now includes `useful_count` (parity with LIKE fallback).
  - `trustRecovery` reads useful recalls from `recall_log` (`was_useful = 1`) plus `session_recalls`.
  - Migration guard corrected (`version >= 23`) so V23 (`repo_index_locks`) runs for DBs at version 22.
  - Consolidated orphan recovery uses a real `session_log.id` instead of an observation id.
  - Dream cycle uses cheap compact only (no mid-session `VACUUM`); `report.ok` reflects compact success.
  - Dream config cleanup requires an explicit `supersedes`/`duplicate` relation (not topic_key alone).
  - `pr-risk` uses `execFileSync` with git ref validation (prevents shell injection via `--branch`/`--base`).
  - HTTP server rejects request bodies larger than 1MB.
  - Ranking handles timestamps that already include a `Z` suffix.
  - Index worker wraps `ensureDb()` in error handling.

- **Code review security and correctness fixes**
  - Incremental reindex `changed-paths` now enforces repo path boundaries and secret-file skips (parity with full scanner).
  - Full reindex defers `clearRepoIndex` until the first successful write batch so parse failures preserve the existing index.
  - Per-repo index locks prevent concurrent full/incremental rebuilds from interleaving writes.
  - Dream Cycle "never recalled" cleanup counts only `was_useful = 1` recalls.
  - `markDuplicate` rejects identical source/target IDs.
  - Pi trust-sync hook recognizes `git -C <path>` commands (parity with Claude Code bridge).
  - Trust sync applies adjustments in a transaction and initializes `head_commit` on first sync without a one-commit diff penalty.
  - Trust sync adapter notifies only after successful sync.
  - HTTP server supports optional API key auth (`--api-key`, `LAPIS_HTTP_API_KEY`) and refuses `0.0.0.0` binds without a key.
  - `claimNextReadyTodo` uses an atomic update to prevent duplicate claims.
  - Bash guardrail no longer blocks grep outside indexed repos based on `currentProject` alone.
  - Session quit waits up to 2s for shutdown persistence work.
  - `schema.sql` synced with `expires_at` on observations and the `index_jobs` table.
  - crosshash `serve` refuses unspecified bind addresses without `--api-key`.
  - Full reindex parses to memory first, then clears and writes in one SQLite transaction.
  - Cross-process repo index locks stored in `repo_index_locks` (SQLite).
  - Incremental `changed-paths` responses include `rejected_paths` for blocked entries.
  - HTTP auth documented in `docs/CONFIGURATION.md`; `::` bind requires API key.
  - Second review pass: defer diagnostics during buffered full rebuild; git delta path guards; derived-phase failure returns partial error; constant-time API key compare.
  - Third review pass: `updateRepoStats` runs after derived indexes succeed; incremental no-op reindex advances `head_commit` when git moved; trust sync resolves git-relative paths to indexed absolute paths; shared git-trust matcher supports quoted `-C` paths; HTTP auth accepts array-shaped headers.
  - Fourth review pass: trust sync uses `git diff --name-status` (rename old+new paths); scan-hash no-op reindex advances `head_commit`; HTTP Bearer scheme is case-insensitive.

- **Documentation review nits (PR #241)**
  - [`docs/MCP.md`](docs/MCP.md) — `lapis-mcp` requires the `mcp` subcommand; fix source links for `hooks-engine/project` and `project-db`; add `index-status` tool; clarify no `./mcp` npm export.
  - [`docs/COMMANDS.md`](docs/COMMANDS.md), [`docs/INDEX.md`](docs/INDEX.md) — align MCP bin invocation with CLI routing.
  - [`docs/TUTORIAL.md`](docs/TUTORIAL.md) — tidy See Also list formatting.

- **Claude Code bridge — issue #205 review follow-ups**
  - **Monorepo project detection:** `resolveProjectKey` / `resolveIndexedRepo` in
    `hooks-engine/project.js` prefer indexed repo path prefix over cwd basename,
    so git-trust sync and guardrails work from subdirectories like
    `packages/foo` when the repo is indexed as `my-monorepo`.
  - **Session summary count:** `SessionEnd` summary text now uses the same
    DB-derived memory count as `session-end` dispatch (not the mirrored counter).
  - **Stop checkpoint race:** progress checkpoints snapshot state under
    `mutateState` instead of an unlocked `loadState`.
  - **State lock budget:** `mutateState` lock timeout raised to 5s to reduce
    fail-open races under parallel PostToolUse hooks.
  - **MCP project key:** `detectMcpProject()` uses hooks-engine path-prefix
    resolution so MCP and the Claude Code bridge agree in monorepos.
  - **knownProjects fallback:** handlers and MCP load memory project names from
    the DB (list-projects parity) when cwd is not inside an indexed code repo.
  - **Nested repo match:** `findMatchingRepo` prefers the deepest matching path
    when several indexed repos overlap.
  - **Compact cwd refresh:** `SessionStart(compact)` updates `currentProject`
    when cwd resolves to a different project key.
  - **Polish:** MCP `detectMcpProject` reuses `dispatch-client` DB helpers;
    `SessionEnd` summary uses `resolveCwd` for relative file paths.
  - **Shared project DB reads:** `src/platform/project-db.js` centralizes
    `getKnownRepos` / `getKnownProjects` (5 min in-process cache); MCP no
    longer imports from `claude-code/`.
  - **Context injection:** `assembleContextLines` honors `CLAUDE_PROJECT_DIR`
    via `resolveCwd` for repo matching and index hints.
  - **`resolveCwd`:** prefers `CLAUDE_PROJECT_DIR` over payload `cwd` when set
    (aligns with hooks-engine module contract).

- **Claude Code bridge — issue #205 post-review hardening** (follow-up to #234).
  - **Stop / UserPromptSubmit state races (#228):** Stop and UserPromptSubmit now
    route all state writes through `mutateState` instead of unlocked load/save,
    so parallel PostToolUse hooks are not clobbered by stale snapshots.
  - **Path normalization (#227, #230):** `fileKey` / read-guardrail lookups and
    `findMatchingRepo` normalize `/` vs `\` so Windows and mixed-separator paths
    match correctly.
  - **`sanitizeKey`:** case-insensitive rejection of placeholder session ids
    (`Undefined`, `NaN`, …).
  - **Git trust sync:** `git -C <path> pull` (and similar) now trigger
    `sync-code-trust`.
  - **Edit-track:** `MultiEdit` / `Edit` `edits[]` paths are recorded.
  - **UserPromptSubmit timeout:** cancelled flag prevents state persistence after
    the 30s budget fires.
  - **Stop capture lock scope:** gateway dispatches (passive capture, dream,
    negative-recall) run outside the `mutateState` file lock so parallel
    PostToolUse hooks are not blocked for dispatch duration.
  - **Read guardrail:** repo path matching uses the same separator normalization
    as `findMatchingRepo`.
  - **Shared `makeMutate`:** extracted to `src/claude-code/state-mutate.js`.

- **Claude Code bridge — Phase 1–6 review polish** (#234 follow-up).
  - `uniqueEditedPaths` dedupes dual full-path + basename `editedFiles` entries
    before session summaries, checkpoints, and `audit-diff` (storage shape
    unchanged for read-guardrail matching).
  - Updated stale `post-tool-use.js` module comment to reflect `mutateState` locking.
  - Test coverage for `mutateState` lock-timeout fail-open path.

### Added

- **Claude Code bridge — Phase 6: docs + package.json + polish** (#211, part of #205).
  - New [`docs/CLAUDE_CODE.md`](docs/CLAUDE_CODE.md) — install guide, hook → feature mapping,
    two-config layout, state storage, first-use MCP approval, deliberate Pi divergences,
    troubleshooting (silent DB init, stdio-only errors, hooks fail open), and deferred
    output-compression follow-up.
  - README "Use with Claude Code" install subsection; updates to
    [`docs/COMMANDS.md`](docs/COMMANDS.md), [`docs/INDEX.md`](docs/INDEX.md),
    [`docs/SKILL.md`](docs/SKILL.md).
  - `package.json`: explicit `src/claude-code/` + `src/hooks-engine/` in `files`;
    `"./claude-code"` export; optional `lapis-cc` bin alias.
  - Review polish: hook table adds `MultiEdit` and PostToolUse `memory-code` harvest;
    documents `lapis-cc` alias; fixes relative doc links.

- **Claude Code bridge — Phase 5: daemon mode + POST /dispatch (optional perf tier)** (#210, part of #205).
  - `POST /dispatch` on the existing HTTP server — wraps `gateway.dispatch(cmd, args)`
    and returns the raw gateway JSON (including `{error}` envelopes for unknown cmds).
  - `dispatch-client.js` auto-selects daemon mode when `LAPIS_DAEMON_URL` or the
    daemon lockfile (`~/.pi/memory/claude-daemon.json`) points at a live process;
    falls back to direct in-process dispatch when unavailable.
  - `lapis claude-code start [--port 9100] [--host 127.0.0.1] [--detached]` /
    `lapis claude-code stop` — manage the shared-dispatch daemon (wraps `lapis serve`).
  - `lapis claude-code install --daemon [--daemon-port 9100]` — opt-in perf tier that
    starts a detached daemon after install and writes the lockfile for hook handlers.
  - Uninstall stops a running daemon when its lockfile is present; failed detached
    starts kill the spawned child instead of leaving an orphan process.

- **Claude Code bridge — Phase 4: install + CLI + doctor (direct dispatch)** (#209, part of #205).
  - `lapis claude-code install` — config writer for Claude Code's two separate
    config systems (never mixed):
    - MCP server → `.mcp.json` (project scope, committable, default), or
      `~/.claude.json` user scope (`--global`) / local scope (machine-specific
      `--bin` paths).
    - Hooks → `.claude/settings.json` (project), `~/.claude/settings.json`
      (`--global`), or `.claude/settings.local.json` (machine-specific `--bin`).
    - Exec-form command hooks throughout; SessionStart `startup|resume|clear`
      and `compact` as separate matcher groups; `PreToolUse` gated by
      `Read|Grep|Glob`, per-command `Bash(…)` `if` rules, and `mcp__<name>__.*`;
      no matcher on always-fire events; `async: true` on heavy handlers (Stop
      capture and the `--only git-trust` PostToolUse split).
    - `.claude/CLAUDE.md` memory-usage protocol block (append-only, delimited
      by `<!-- lapis:start -->`/`<!-- lapis:end -->`; skip with `--no-claude-md`).
    - Flags: `--global`, `--mcp-name <name>`, `--no-claude-md`, `--bin <path>`,
      `--auto-allow` (adds `permissions.allow: ["mcp__<name>__*"]`, default off).
    - Idempotent re-install: hook handlers replaced by sentinel identity, MCP
      servers deduped by name + resolved command string.
  - `lapis claude-code uninstall` — sentinel-based reversal; unrelated hooks,
    servers, permissions, and CLAUDE.md prose are left intact; files that end
    up empty are removed (`~/.claude.json` is only ever mutated, never deleted).
  - `lapis claude-code doctor` — install self-check: better-sqlite3 loads, DB
    writable, MCP `command`/`args` resolve (PATH lookup or script existence),
    hooks present, session state store writable. Non-zero exit on failure.
  - Hook router: `--only <role>` / `--skip <role>` flags let the install config
    split one Claude Code event across a synchronous handler (tracking and
    tool-state mirroring) and an async one (git-trust) without double-firing.

- **Claude Code bridge — Phase 3: guardrails + tracking + tool-state mirroring** (#208, part of #205).
  - `PreToolUse` guardrails wired into the hook router:
    - `Read` — blocks whole-file reads of indexed code, with bypasses for
      `offset`/`limit`, config files, `node_modules`, cross-project reads, and
      already-explored files.
    - `Grep` (PRIMARY code-search guardrail) — blocks broad/regex searches in an
      indexed repo; allows targeted single-symbol lookups and single-file scopes.
    - `Glob` (secondary) — blocks broad recursive discovery (`**/*`, `**/*.ext`);
      allows scoped globs.
    - `Bash` (secondary) — blocks raw `grep`/`rg`/`ag`/`ack`/`find` in an indexed
      repo; allows piped output filters and targeted symbol lookups.
    - `mcp__lapis__memory-code` seeds `exploredFiles`; any `mcp__lapis__memory-*`
      resets the memory-reminder cadence.
    - Auto-index on miss is deferred (documented divergence from the Pi extension)
      to protect the hook timeout budget.
  - `PostToolUse` tracking + tool-state mirroring (process-boundary fix):
    - `Write`/`MultiEdit`/`Edit` record edited files.
    - `Bash` git ops (`pull`/`checkout`/`merge`/`rebase`/`reset`/`stash pop`)
      trigger `sync-code-trust`.
    - `mcp__lapis__memory-save` (success only) increments the session save counter.
    - `mcp__lapis__memory-search` populates `pendingRecallFeedback` (restores the
      negative-recall feedback loop across the MCP↔hook process boundary).
    - `mcp__lapis__memory-get`/`memory-delete` mark recalled memories useful.
    - `mcp__lapis__memory-code` harvests file paths into `exploredFiles`.
  - New engine module `src/hooks-engine/tool-response-parse.js`
    (`parseMemoryIds`, `parseSearchResultIds`, `wasSaveSuccessful`,
    `extractToolResponseText`) — owns the `tool_response` marker format so render
    and parse stay in sync; tolerant of content-block, string, and structured
    JSON shapes.
  - New `src/claude-code/tool-map.js` — single source of truth mapping Claude
    Code tool names to PreToolUse/PostToolUse roles.
  - Extended `src/hooks-engine/guardrail-utils.js` with `isTargetedGrepLookup`,
    `isBroadGlob`, and `isSpecificCodeFilePath` for the native-tool guardrails.
  - Tests: `test/hooks-engine/tool-response-parse.test.js`,
    `test/claude-code/tool-hooks.test.js`, plus guardrail-utils and router
    coverage.

## [1.1.3] - 2026-06-15

Published to npm without a separate changelog cut; changes are captured in the [1.1.4] record and git history.

## [1.1.2] - 2026-05-25

Published to npm without a separate changelog cut; changes are captured in the [1.1.4] record and git history.

## [1.0.0] - 2026-05-25

Initial release. Published to npm without a separate changelog cut; changes are captured in the [1.1.4] record and git history.
