# CrossHash Configuration

Two things can be configured: where the database is, and the [AI step](../README.md#ai-step). Everything else is a flag, see [Commands](../README.md#commands).

## Database

`--db <file>` comes first, then the variable `CROSSHASH_DB`. Without either, CrossHash uses `.crosshash/crosshash.db` in the folder you run it from, and creates it when it is missing.

## AI settings

The settings come from one place only: the first of these that is usable. They are not combined.

1. `config/default.toml` in the folder you run `crosshash` from
2. `config/default.toml` next to the `crosshash` binary
3. the file named in the variable `CROSSHASH_CONFIG`
4. the `CROSSHASH_AI_*` variables below, with the defaults for the rest

A file is usable if its `[ai]` section has all nine keys. A file with an incomplete `[ai]` section is skipped without a message, and the next place counts. A file without an `[ai]` section is usable too and means the defaults, so a `config/default.toml` that belongs to another program hides the places after it. In both cases you can end up with the AI step on.

If you run from `crosshash/`, the shipped [`config/default.toml`](../config/default.toml) is always found first. Change that file; the other places are not read.

| Key in `[ai]` | Default | Variable | Meaning |
| --- | --- | --- | --- |
| `enabled` | `true` | None | `false` switches the AI step off, also for `--force-ai` |
| `auto_gate` | `true` | None | `false` runs the AI step on every `index`, `watch` and `discover-edges`, whether or not exports changed |
| `provider` | `"openai-compatible"` | `CROSSHASH_AI_PROVIDER` | Where requests go, see [Providers](#providers) |
| `model` | `"glm-5.1"` | `CROSSHASH_AI_MODEL` | Model name |
| `api_key_env` | `"ZAI_API_KEY"` | `CROSSHASH_AI_API_KEY_ENV` | Name of the variable that holds the API key, not the key itself |
| `temperature` | `0.0` | `CROSSHASH_AI_TEMPERATURE` | Passed to the model |
| `max_tokens` | `2048` | `CROSSHASH_AI_MAX_TOKENS` | Longest answer |
| `confidence_auto_accept` | `0.95` | None | Suggestions with at least this confidence become edges without review |
| `max_daily_cost_usd` | `10.0` | None | Required, but not enforced |

### Providers

| `provider` | Requests go to |
| --- | --- |
| `openai-compatible`, `zai`, `zhipu` | The variable `CROSSHASH_AI_ENDPOINT` if it is set (it works with every place above), else `https://api.z.ai/api/coding/paas/v4/chat/completions` |
| `openai` | `https://api.openai.com/v1/chat/completions` |
| `anthropic`, `claude` | `https://api.anthropic.com/v1/messages` |
| `ollama`, and any name not in this table | `http://localhost:11434/api/chat` |

### Switch the AI step off

Set `enabled = false`; there is no variable for it. If you run from `crosshash/`, change it in the shipped file. Otherwise copy that file, change the copy, and point `CROSSHASH_CONFIG` at it.

To check, run `crosshash discover-edges --format json` from the same folder. Under `gate`, `reasons` must say `Disabled`.

## Settings without effect

CrossHash reads no other section of `config/default.toml`, and no configuration file in the repositories it indexes.

| Section | What applies instead |
| --- | --- |
| `[indexing]` | Files are parsed one after another, without a limit on their number. [Architecture](../README.md#architecture) lists what is skipped. |
| `[impact]` | The values shown in the file, but fixed in the code |
| `[output]` | Text, unless you pass `--format json` |
