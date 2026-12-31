# CrossHash Configuration

Only the place of the database can be configured. Everything else is a flag, see [Commands](../README.md#commands).

## Database

`--db <file>` comes first, then the variable `CROSSHASH_DB`. Without either, CrossHash uses `.crosshash/crosshash.db` in the folder you run it from, and creates it when it is missing.

Older versions had an AI step that could add edges between repositories. Such edges stay in the database and count like all others; JSON output shows them with the source `AiInferred`. To get rid of them, delete the database file and index again.

## Settings without effect

CrossHash reads no configuration file, neither `config/default.toml` nor one in the repositories it indexes. An old file with an `[ai]` section does no harm. The variables `CROSSHASH_CONFIG` and `CROSSHASH_AI_*` are no longer read.

| Section | What applies instead |
| --- | --- |
| `[indexing]` | Files are parsed one after another, without a limit on their number. [Architecture](../README.md#architecture) lists what is skipped. |
| `[impact]` | The values shown in the file, but fixed in the code |
| `[output]` | Text, unless you pass `--format json` |
