# Judgment Layer

LaPis normally finds, ranks and filters memories on your machine, with word matching and fixed rules. The judgment layer lets it ask a remote decision model for a second opinion in a few places, such as the order of search results. The model answers with a probability, a grade or a choice. It writes no text.

The layer is **off by default**. While it is on, parts of your memories, prompts and assistant messages go to Liquid AI's Decisions API: see [What leaves the machine](#what-leaves-the-machine).

Three things have similar names:

- **The judgment layer** is this page: the `LAPIS_JUDGE_*` variables and the `judgment` block in `config.jsonc`.
- **The check after a compaction** exists only in Pi. It asks the same provider with the same key, but has its own switches, the `DECISION_*` variables. See [Check after a compaction (Pi)](#check-after-a-compaction-pi).
- **DecisionMCP** is a separate service, on your own machine by default. Only `save-classified` uses it. Its variables are `LAPIS_DECISIONMCP_*`, see [Environment Variables](CONFIGURATION.md#environment-variables).

Nothing else in LaPis sends text to a remote service, unless you point `LAPIS_DAEMON_URL` at another machine, which works over `https` only. What it keeps on your machine: [What Gets Stored](CONFIGURATION.md#what-gets-stored).

## Switch it on

1. Set your Liquid AI key and the provider where every program that runs LaPis (your shell, Pi, Claude Code, Hermes) sees them, for example in `~/.zshenv`:

   ```bash
   export LIQUID_API_KEY="your-key"
   export LAPIS_JUDGE_PROVIDER=decision
   ```

   Instead of the second line you can set `"provider": "decision"` in the [`judgment` block](CONFIGURATION.md#semantic-judgments-optional) of `config.jsonc`. The key is read from the environment only. Keep it out of project files.

2. Restart these programs, and the Claude Code daemon if you run it.

3. Run a search that finds something, then read the last line of the log:

   ```bash
   lapis search --query "a word from one of your memories"
   tail -n 1 ~/.pi/memory/judgment.log
   ```

   `"status":"ok"` means it works. If the key is missing or the provider is misspelled, the layer stays off without a warning and the log gets no line.

This switches on every surface below. A surface is one place where LaPis may ask. To keep some of them off, see [Switch it off](#switch-it-off).

## What leaves the machine

A request goes to `https://api.liquid.ai/decisions/v1/systemone`, or to the endpoint you set. It carries your key, fixed question texts and the text below. A number is the most characters sent of that field; a field without a number is sent in full. Nothing is masked: a secret inside a memory, a prompt or a command is sent like any other text.

| Surface | Text sent |
| --- | --- |
| `recall` | The search query. For each of the first 10 results: id, title, and the search snippet or, without one, the text (400). |
| `context` | The query or topic (400); in Pi and Hermes that is your prompt. For each memory found: id, type, title (80) and text (300). |
| `context`, [Claude Code prompt filter](#claude-code-prompt-filter) | Your prompt (2,000). Memories: title (160), type, and the summary Claude would see (`context.snippet_chars`, 600). Memories of other projects: title (160), type, project name. Code symbols: name, kind, absolute file path, signature (200). Related files: absolute path. |
| `autosave` | The assistant's message (4,000). |
| `dedupe` | The new memory: title and text (400). Each similar saved memory, at most 3: id, title and text (400). |
| `dream` | Memories marked as replaced by another one, together with that other one, and memories whose title starts with `CORRECTION:`: id, title and text (400). They come from **every project** in the database, not only the current one. |
| `guard` | The command line (500). |
| [Check after a compaction](#check-after-a-compaction-pi) | Titles of the memories Pi gets back and of those it lost. The pinned policies in the project's `AGENTS.md`. |

## When each surface runs, what it costs, how it fails

| Surface | Runs | Requests | What the answer changes | Without an answer |
| --- | --- | --- | --- | --- |
| `recall` | A memory search with results: `lapis search`, or the `memory-search` tool in Pi and over MCP | 1 | The order of the first 10 results: central, related, irrelevant. Each gets a `decision` field. | The normal order |
| `context` | A request for context on a topic that finds memories: each prompt in Pi and Hermes, `memory-load-context` with a topic, `lapis context` | 1 per 10 memories | Memories graded "filler" are left out. If the others exceed the token budget, the lowest grades go first. | All memories found |
| `context`, Claude Code prompt filter | A prompt whose candidates do not fit the context budget | 1 | Candidates that would probably not help are left out. | All candidates |
| `autosave` | Pi only: an assistant message of 150 characters or more in which the built-in patterns find nothing to save | 1 | LaPis saves an auto-captured memory, for 7 days, if the model calls the message a decision, bugfix, discovery, architecture or pattern with a confidence of at least 0.6. | Nothing is saved |
| `dedupe` | A save that stops as a possible duplicate | 1 | The reply gets a `decisionVerified` field: how likely it is that each match records the same thing. The save stays stopped. | No such field |
| `dream` | The start of a [Dream Cycle](DREAM_CYCLE.md) | 1 per 10 replaced memories, 1 per 10 corrections | The report gets a `dreamDecisionReview` field. The cleanup does not use it. | The field says `unavailable` |
| `guard` | `lapis run`, also with `--raw`, if no built-in rule knows the command; before the command starts | 1 | Which rule shortens the output. | The general rule |

- `context`: Pi and Hermes judge up to 15 memories per prompt. `memory-load-context` can find dozens, so it sends more requests. Give `lapis context` a `--token-budget`: without one the selection stops at 4,000 characters of memory text, and a long memory can be left out although it is essential.
- `autosave` skips messages that mention `memory-save`, `memory-search` or `memory-get`, and pauses for 60 seconds after each auto-capture.
- The settings also know a surface `trust`. Nothing calls it yet, so it sends nothing.

**Cost.** LaPis does not record or show what the requests cost; look at your account with the provider. The caller waits for each request, at most 2 seconds, and several requests run one after another. Measured on 2026-10-16 with `d1-ultra`: about 0.4 seconds per request (median of 20 calls per surface), and about 0.55 seconds per prompt in the Claude Code prompt filter.

**Failure.** After a timeout, an HTTP or network error or a malformed reply you get the result in the last column, as if the layer were off. LaPis does not retry, and the only trace is a line in the [log](#the-log). During an outage each judged call therefore waits up to 2 seconds, a Dream Cycle up to 4. Only `autosave` gives up for a while: 60 seconds after three failures in a row.

## Switch it off

| To switch off | Do this |
| --- | --- |
| Every surface | `LAPIS_JUDGE_LOCAL_ONLY=1`, or `"local_only": true` in the `judgment` block. It wins over the provider setting. |
| One surface | `LAPIS_JUDGE_DISABLE_<SURFACE>=1`, for example `LAPIS_JUDGE_DISABLE_AUTOSAVE=1`, or `"disables": { "autosave": true }`. `context` includes the Claude Code prompt filter. |
| The check after a compaction | Unset `DECISION_ENABLED`. `LAPIS_JUDGE_LOCAL_ONLY` does **not** stop it. |

These variables only switch off: `0` does not undo a `true` in the file. After changing a variable, restart the program that runs LaPis. A change in `config.jsonc` counts from the next call, except for `autosave`: a running Pi keeps the settings it started with.

## Settings

`judgment.*` keys belong in [`config.jsonc`](CONFIGURATION.md#semantic-judgments-optional). A variable wins over the key in the same row.

| Key | Variable | Default | Effect |
| --- | --- | --- | --- |
| `judgment.provider` | `LAPIS_JUDGE_PROVIDER` | `heuristic` | `decision` switches the layer on; `heuristic` and `off` keep it off. The old name `jev` still works for `decision` but is deprecated. |
| none | `LIQUID_API_KEY` | (unset) | The provider key. Without it the layer stays off. |
| `judgment.local_only` | `LAPIS_JUDGE_LOCAL_ONLY` | `false` | `true` or `1`: no surface sends a request. |
| `judgment.disables.<surface>` | `LAPIS_JUDGE_DISABLE_<SURFACE>` | (none) | `true` or `1`: this surface sends no request. |
| none | `LAPIS_JUDGE_MODEL` | `d1-ultra` | The model: `d1-ultra` or `d1`. When measured on 2026-10-16, `d1` was as fast at about half the price. |
| none | `LAPIS_JUDGE_ENDPOINT` | `https://api.liquid.ai/decisions/v1/systemone` | Where requests go. Your key goes there too. |
| `judgment.surface_timeout_ms` | `LAPIS_JUDGE_SURFACE_TIMEOUT_MS` | `2000` | Longest wait per request, for every surface but `context`. |
| `judgment.prompt_filter_timeout_ms` | none | `2000` | The same for `context`, not only in the prompt filter. |
| `judgment.prompt_filter_only_over_budget` | none | `true` | Prompt filter: ask only when the candidates do not fit the context budget. |
| `judgment.prompt_filter_threshold` | none | `0.25` | Prompt filter: keep a candidate with at least this probability (0 to 1). |
| `judgment.breaker_threshold` | none | `3` | Failures in a row after which `autosave` stops asking. The other surfaces count anew with each call. |
| `judgment.breaker_cooldown_ms` | none | `60000` | How long it stops asking. |
| none | `LAPIS_JUDGE_LOG` | `judgment.log` next to the database | Another log file, or `0` for no log. |
| `judgment.timeout_ms` | `LAPIS_JUDGE_TIMEOUT_MS` | `5000` | Not for surfaces, only for `scripts/judgment-usability.js` in the repository. The variable also limits each attempt of that script (otherwise 8000). |
| none | `LAPIS_JUDGE_MAX_RETRIES` | `2` | The same script: extra attempts after a network error. |
| `judgment.max_retries` | none | `2` | Nothing reads it. |
| `judgment.confident_threshold` | none | `0.6` | Nothing reads it. `autosave` and `guard` always require 0.6. |

## Claude Code prompt filter

For each prompt, the `UserPromptSubmit` hook looks for candidates that share words with it: up to 15 memories of the project, up to 3 of other projects and, for a coding prompt in an indexed repo, code symbols and related files. Many of them have nothing to do with the prompt. With the layer on:

1. The hook adds up the size of the candidates. If they fit the context budget, it asks nothing and injects as usual. The budget is [`context.max_injected_chars`](CONFIGURATION.md#context-budget-context), but never more than 9,500 characters in Claude Code. Fifteen memories with long texts already exceed it. To ask on every prompt, set `prompt_filter_only_over_budget` to `false`.
2. Otherwise it leaves out code and files that are not on this disk (an index built on another machine lists such paths). It then sends one request with one question per candidate: is it about the same subject as the prompt, and would it help to answer it?
3. It keeps the candidates that reach `prompt_filter_threshold` and builds the injected block from them. So a relevant memory further down the list can replace an irrelevant one, and an empty section disappears. The docs and past memories of the preflight section are left out as well, because the model did not judge them.

If the request fails, everything is injected as usual.

The threshold is low on purpose: in a large context window an extra memory costs less than a missing one. For comparison, with `d1-ultra` on 2026-10-16 (10 real prompts) irrelevant candidates scored 0.31 or less and relevant ones 0.52 or more.

## Check after a compaction (Pi)

After a compaction LaPis gives Pi its memories back. With `DECISION_ENABLED=1` it also asks the model two questions about their titles:

- Do they still show the project's pinned policies (`yes`, `partial` or `no`)? These are the `- **Title:** text` bullets below the first line in `AGENTS.md` that contains "pinned policies".
- How well do they cover the memories that came back after the previous compaction of the session but not after this one (`incomplete` to `complete`)?

The answers appear as one line in the conversation: "Decision post-compact: policies: … · coverage: …". Nothing else changes.

| Variable | Default | Effect |
| --- | --- | --- |
| `DECISION_ENABLED` | (unset) | `1` switches the check on. It also needs `LIQUID_API_KEY`. |
| `DECISION_DRY_RUN` | (unset) | `1` shows made-up answers and sends nothing. It wins over `DECISION_ENABLED`. |
| `DECISION_MODEL` | `d1-ultra` | The model. |
| `DECISION_ENDPOINT` | `https://api.liquid.ai/decisions/v1/systemone` | Where requests go, with your key. |
| `DECISION_TIMEOUT_MS` | `8000` | Longest wait per attempt. |
| `DECISION_MAX_RETRIES` | `2` | Extra attempts after any failure. |

The old names `JEV_ENABLED`, `JEV_DRY_RUN`, `JEV_TIMEOUT_MS` and `JEV_MAX_RETRIES` still work but are deprecated. The `LAPIS_JUDGE_*` settings have no effect here, and the check writes nothing to the log.

It costs two requests per compaction, one after the other. If one fails, the line is missing. Pi gets its memories back only when the check is over: with a provider that does not answer, that takes 24 seconds with the default settings.

## The log

Each judged call adds one JSON line to `judgment.log`, next to the database (`~/.pi/memory/judgment.log` by default). The prompt filter also logs the prompts it skipped. LaPis never trims the file. A line from a search:

```json
{"ts":"2026-12-31T13:26:05.133Z","surface":"recall","status":"ok","n":1,"levels":[{"id":1,"level":2}],"moved":false,"ms":33}
```

LaPis writes no memory text, prompt, message or command into the log. Every line has:

- `ts` (UTC), `surface` and `ms` (duration);
- `status`: `ok`, `unavailable` (no answer), `invalid` (malformed reply) or `error`; for the prompt filter also `skipped` and `no-candidates`;
- `reason`, after a failure or a skip: up to 200 characters, which can include the provider's own error text.

| Surface | Other fields |
| --- | --- |
| `recall` | `n` (results judged), `levels` (memory id and grade, 0 to 2), `moved` (whether the order changed) |
| `context` | `hook` (`gateway`), `n`, `kept`, `levels` |
| `context`, Claude Code prompt filter | `hook` (`UserPromptSubmit`), `threshold`, `missing_paths`, `p` (kind, probability and, for a memory, its id), `kept` and `dropped` (counts per kind); after a skip `candidates` (a count) instead of the last three |
| `autosave` | `pick` (the type chosen), `confidence` |
| `dedupe` | `n`, `p` (memory id and probability) |
| `dream` | `superseded` and `corrections` (how many were found), `p` |
| `guard` | `pick`, `confidence`, `used` (whether `lapis run` followed it) |

## For contributors

- A surface checks `surfaceEnabled(name)`, builds its judge with `buildSurfaceJudge()` and logs with `logSurfaceCall()`. `judge(questions, { surface })` never throws. It returns `{ status: 'ok', answers }`, `{ status: 'unavailable', reason }` or `{ status: 'invalid', reason }`; treat everything but `ok` as no answer.
- A question is a `probability`, a `classify` or a `grade`. Give each question its own state keys (`memory_0`, `memory_1`): the adapter merges the state of all questions in a request, so equal keys overwrite each other.
- `test/judgment-surfaces-wire.test.js` runs every surface with only `fetch` replaced. Add a new surface there, and to `SURFACES` in `src/judgment/contract.js`.
- Another provider needs an adapter in `src/judgment/adapters/` and a change in `src/judgment/surface.js`, which accepts only `decision`. `npx vitest run test/judgment-goldens.test.js` checks that the provider-neutral questions in `test/judgment-goldens/` are valid and that the adapter can translate them. It sends no request, so try a new provider live as well.

### Module map

| File | Responsibility |
| --- | --- |
| `src/judgment/surface.js` | The one way in for every surface: is it enabled, and a judge with one capped attempt |
| `src/judgment/index.js` | `createJudge()`: picks the adapter, enforces the timeout, pauses after failures, never throws |
| `src/judgment/contract.js` | The shape of questions and answers, and their validation |
| `src/judgment/adapters/decision.js` | The Liquid AI adapter; its header lists the provider's limits |
| `src/judgment/adapters/heuristic.js` | The default adapter: always `unavailable` |
| `src/judgment/log.js` | The log |
| `src/judgment/internal.js` | Shared helpers and the fixed confidence of 0.6 |
| `src/judgment/evaluate.js` | Policy for answers marked as dangerous; only tests use it |
| `src/memory-domain/search-decision.js`, `src/memory-domain/context-decision.js`, `src/memory-domain/dedupe-decision.js`, `src/memory-domain/dream-decision.js` | The surfaces `recall`, `context`, `dedupe` and `dream` |
| `src/claude-code/prompt-filter.js` | The Claude Code prompt filter |
| `src/hooks-engine/autosave-judge.js` | `autosave` |
| `src/token-saver/classify-decision.js` | `guard` |
| `src/trust-sync/trust-decision.js` | `trust`, without a caller |
| `extensions/memory-layer/hooks/decision-post-compact.ts` | The check after a compaction; its own client is `extensions/memory-layer/host/decision-client.ts` |

The [original design](superpowers/specs/2026-09-26-jev-judgment-layer-design.md) uses the old names.
