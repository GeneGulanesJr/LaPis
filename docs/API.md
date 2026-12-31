# HTTP API Reference

LaPis has an optional HTTP server for other programs. It offers memory search, code indexes, most CLI commands through one route, and a store for work that several agents share: missions, milestones, todos and their records. In the code this store is called Aurex.

LaPis only keeps the mission and todo records. Planning the work and running the agents is up to the client, and no CLI command or MCP tool reads these records.

For the command line, see [`COMMANDS.md`](COMMANDS.md).

## Starting the Server

```bash
lapis serve
```

The server listens on `http://127.0.0.1:9100`, runs until you stop it, and uses the same database as the rest of LaPis. Its flags are in [`COMMANDS.md`](COMMANDS.md#http-server).

The [Claude Code daemon](CLAUDE_CODE.md#daemon) is this same server. While it runs, the API is already up on the daemon's port.

## Access Control

Without an API key, the server is local only:

- It refuses to start on any address but loopback: `localhost`, `*.localhost`, `127.x.x.x` or `::1`.
- It answers 403 to a request whose `Host` header is not loopback, or whose `Origin` header is present and not loopback. This keeps out web pages and DNS rebinding. Any program on the machine can still call it.

With an API key:

- It can listen on any address. If that is not loopback, it prints a warning at start. It speaks plain HTTP, so stay on a trusted network or put a TLS proxy in front.
- Every request needs the key, as `x-api-key: KEY` or `Authorization: Bearer KEY`. Without it the answer is 401. Only `GET /health` stays open. `Host` and `Origin` are not checked.

Three ways to set the key: [`CONFIGURATION.md`](CONFIGURATION.md#http-server-configuration).

The server sends no CORS headers, so a web page from another origin cannot read its answers.

## Conventions

- Bodies and answers are JSON. The `Content-Type` header is not checked. A body can be up to 1 MB (1,048,576 bytes).
- In the tables, `name?` is an optional field and a value in parentheses is its default. `?name=` is a query parameter; all of those are optional. Unknown fields are ignored.
- Path values are URL-decoded: send `/` as `%2F`.
- The server makes the ids. Verdicts, costs, todos and events also accept your own `id`.
- Lists come back whole, without paging. A list under an unknown id is empty, not a 404.
- There is no route to delete a mission or todo record.

Mission records (missions, milestones, units, contracts and so on) come back as database rows. Names are in `snake_case`, times are UTC, and lists and objects are JSON text inside a string:

```json
{
  "id": "m-1798723386526-wxbwsh",
  "description": "Ship the login page",
  "status": "planning",
  "config_json": "{\"budget\":5}",
  "created_at": "2026-12-31 13:23:06"
}
```

Ledgers, todos and events come back in `camelCase`, with real lists and objects.

### Status codes and errors

Most errors look like this. The `/settings` and `/code` routes answer `{"error": "<text>"}` instead.

```json
{ "error": { "code": "not_found", "message": "Mission not found" } }
```

| Status | `code` | When |
| --- | --- | --- |
| 200 | | Done. |
| 201 | | Created. The answer is the new record. |
| 204 | | Setting deleted. No body. |
| 400 | `bad_request`, or a name such as `invalid_status` or `invalid_todo` | The body is not valid JSON, or the route refused a value. |
| 401 | `unauthorized` | A key is set, and the request has none or a wrong one. |
| 403 | `forbidden` | No key is set, and `Host` or `Origin` is not loopback. |
| 404 | `not_found` | Unknown route, wrong method, or unknown id. |
| 413 | `payload_too_large` | The body is over 1 MB. |
| 500 | `internal_error` | Anything else. |

Many mission routes leave the check of their fields to the database. There, a missing required field, an id that is already taken, or a mission, milestone, unit or contract that does not exist gives a 500, with SQLite's constraint error as the message. The ledger and todo routes answer 400 for these errors. Other routes that answer 400 or 404 say so below.

## Terms

| Term | Meaning |
| --- | --- |
| Mission | The overall goal, with a description, a status and a free-form `config`. |
| Milestone | One step of a mission. It counts its retries and rescopes. |
| Working unit | A piece of a milestone for one worker, with the paths and modules it declares. |
| Handoff | A worker's report on a unit: what is done, what remains, and the commit. |
| Contract | What a milestone must satisfy. A changed contract is a new version that supersedes the old one. |
| Verdict | A validator's `pass` or `fail` for a milestone, judged against one contract. |
| Broadcast | A message posted to a mission. |
| Finding | Something an agent learned during a mission. |
| Session | One agent's run in a mission. Not the memory session that `session-start` opens. |
| Rescope | A change of a milestone's scope. |
| Checkpoint | A decision the mission waits for. |
| Todo ledger | The plan and todo list of one mission. |
| Todo | One task in a ledger, with a status, dependencies and evidence. |
| Event | One line in the history of a ledger or todo. |

## Routes

### Health

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | | Health check: `{ "status": "ok", "db": true, "pid": 4711 }`. If the database cannot be read, `status` is `degraded` and `db` is `false`; the code is still 200. |

### Gateway dispatch (daemon mode)

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/dispatch` | `cmd`, `args?`, `project?` | Run a CLI command and return its result. |

- `cmd` is any command in [`COMMANDS.md`](COMMANDS.md) except `run`, `serve`, `mcp`, `claude-code` and `hermes`.
- `args` holds the command's flags without the leading `--`. Send every value as a string, except `yes`, `include-dream` and `bypass-age-gates`: these must be the JSON value `true`, or the command only reports. `project` is used when `args.project` is missing.
- A command that works on the current folder uses the folder where the server was started.
- Code analysis commands return the bare result, without the `_meta` wrapper that the CLI prints.
- A command that is unknown or reports an error answers **200** with `{"error": "<text>"}`. A missing `cmd` is a 400.

```bash
curl http://127.0.0.1:9100/dispatch \
  -H "Content-Type: application/json" \
  -d '{"cmd":"search","args":{"query":"database choice","limit":"5"},"project":"my-app"}'
```

Claude Code hooks use this route while the [daemon](CLAUDE_CODE.md#daemon) runs.

### Missions

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/missions` | `description`, `config?` (`{}`) | Create a mission with status `planning`. |
| GET | `/missions` | `?status=` | List missions. |
| GET | `/missions/:id` | | Get a mission. Adds `configJson`, the parsed `config`. |
| PATCH | `/missions/:id/status` | `status` | Set the status. |

LaPis does not define the statuses of missions, milestones and units. Any text is accepted; an empty one is a 400.

### Milestones

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/missions/:missionId/milestones` | `title`, `description?`, `orderIndex?` (0) | Create a milestone with status `planned`. |
| GET | `/missions/:missionId/milestones` | | List a mission's milestones by `orderIndex`. |
| PATCH | `/milestones/:id/status` | `status` | Set the status. |

### Working Units

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/milestones/:milestoneId/units` | `description?`, `declaredPaths?` (`[]`), `declaredModules?` (`[]`) | Create a unit with status `spawned`. |
| GET | `/milestones/:milestoneId/units` | | List a milestone's units. |
| PATCH | `/units/:id/status` | `status` | Set the status. |

### Handoffs

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/units/:unitId/handoff` | `featureName`, `description`, `gitCommitHash`, `implemented?`, `remaining?`, `rationale?`, `assumptions?`, `unresolvedUncertainties?`, `errorsEncountered?`, `commandsRun?` (`[]`), `missionId?`, `milestoneId?` | Write a handoff. Answers `{ accepted, errors, handoff }`. |
| GET | `/units/:unitId/handoff` | | List a unit's handoffs. |
| GET | `/milestones/:milestoneId/handoffs` | | List a milestone's handoffs. |
| GET | `/missions/:missionId/handoffs` | | List a mission's handoffs. |

A missing required field is a 400. `missionId` and `milestoneId` default to those of the unit. The unit itself is not checked: a handoff for an unknown unit is stored without them.

### Contracts

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/milestones/:milestoneId/contracts` | `content?` (any JSON) | Create a contract, version 1. Without `content`, the whole body is stored. |
| POST | `/contracts/:oldId/supersede` | `newContract?` (any JSON, `{}`), `rescopeEvent?` (`{ reason, previousScope, newScope }`) | Create the next version and mark the old one as superseded. |
| GET | `/milestones/:milestoneId/contracts` | | List a milestone's contracts by version. |

### Verdicts

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/verdicts` | `sessionId`, `milestoneId`, `contractId`, `validatorType`, `verdict`, `findings`, `failedUnitIds` | Write a verdict. |
| PATCH | `/verdicts/:id` | `classification` | Classify a verdict with any text, such as `blocking`. An empty one is a 400. |
| GET | `/milestones/:milestoneId/verdicts` | | List a milestone's verdicts. |

`validatorType` is `validator_scrutiny` or `validator_user_testing`. `verdict` is `pass` or `fail`. `findings` is text and cannot be empty, also for a pass. `failedUnitIds` is a list and can be empty. Anything else is a 400 that names every problem.

### Broadcasts

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/broadcasts` | `missionId`, `agentId`, `authorType`, `category?` (`info`), `title?`, `content?`, `ttl?` (integer), `expiresAt?` | Post a broadcast with status `active`. |
| PATCH | `/broadcasts/:id` | `newStatus` | Set the status to any text. |
| GET | `/missions/:missionId/broadcasts` | `?status=` (one, or several with commas) | List a mission's broadcasts. |

`ttl` and `expiresAt` are only stored. Nothing expires by itself.

### Findings

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/findings` | `missionId`, `agentId`, `title?`, `content?`, `domain?` (`[]`), `relevance?` (`medium`) | Write a finding with status `unverified`. |
| PATCH | `/findings/:id` | `newStatus` | Set the status to any text. |
| GET | `/missions/:missionId/findings` | `?status=` (one) | List a mission's findings. |

### Sessions

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/sessions` | `sessionId`, `agentType`, `missionId`, `milestoneId?`, `unitId?` | Register a session. Answers 200 with `{ "ok": true }`. |
| GET | `/milestones/:milestoneId/sessions` | | List the sessions registered with this milestone. |

### Memory

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/memory/search` | `query`, `limit?` (10, at most 100), `project?`, `type?`, `scope?` | Search memories. Answers a list of `{ id, title, content, type, scope, topicKey }`, best match first. |

`project` also finds memories with scope `personal`. Memories that match only most of the words come last, with an excerpt instead of their text and nothing that says so; `/dispatch` with `search` marks them as `partial`. Long content is cut at `search.content_chars` ([`CONFIGURATION.md`](CONFIGURATION.md#index-quality-symbol_body_lines-search)). A missing `query` is a 400. For more, send `search` or `get` to `/dispatch`.

### Costs

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/costs` | `missionId`, `agentSessionId`, `model`, `promptTokens?` (0), `completionTokens?` (0), `cost?` (0), `timestamp?` (now) | Log a cost entry. Answers 200 with `{ "ok": true }`. |
| GET | `/missions/:missionId/costs` | | Get a mission's `{ totalCost, totalTokens, entries }`. |

### Retry / Rescope

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/milestones/:milestoneId/retry` | | Raise the retry count by one. Answers `{ retries, rescopes }`. |
| POST | `/milestones/:milestoneId/rescope` | `contractId`, `reason?`, `previousScope?`, `newScope?` | Raise the rescope count by one and store the change. Answers 200 with `{ "ok": true }`. |

An unknown milestone is a 404. A missing or unknown `contractId` is a 500, and the rescope count still goes up. No route lists stored rescopes.

### Compression

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/missions/:missionId/compression` | `trigger?` (`manual`) | Build a short digest of a mission. |

The digest lists the newest 50 findings, 50 handoffs and 50 failed verdicts, each shortened, and the total cost. The answer is `{ summary, compressed, tokensSaved }`: `compressed` is the digest and `summary` its length in lines.

A digest over 240 lines keeps its first and last 120 lines, plus up to 50 lines with words such as `error` or `todo`. `tokensSaved` counts only the shortening of such long digests, so it is usually 0. LaPis also stores the run, with `trigger` as a free label, but no route lists the runs. An unknown mission gets the same answer as an empty one, not a 404.

### Checkpoints

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/checkpoints` | `missionId`, `trigger`, `milestoneId`, `summary?` | Create a checkpoint with status `pending`. |
| GET | `/checkpoints/:id` | | Get a checkpoint. |
| PATCH | `/checkpoints/:id` | `decision`, `guidance?`, `reason?`, `rescopeGuidance?` | Resolve a checkpoint. |
| GET | `/missions/:missionId/checkpoints` | | List a mission's pending checkpoints. |

`trigger` and `decision` take any text. A missing required field is a 400. The first decision stays: resolving again changes nothing and answers 200 with the stored checkpoint.

### Todo Ledgers

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/todo-ledgers` | `missionId`, `missionTitle?`, `status?` (`planning`), `sourceMission?`, `plannerSummary?`, `acceptanceCriteria?`, `constraints?`, `assumptions?`, `humanQuestions?` | Create a ledger. The last four are lists. |
| GET | `/todo-ledgers` | `?status=` | List ledgers with their todos, last updated first. |
| GET | `/missions/:missionId/todo-ledger` | | Get a mission's ledger with its todos. |
| PATCH | `/missions/:missionId/todo-ledger` | Any field above except `missionId` | Change the fields you send. |
| PATCH | `/missions/:missionId/todo-ledger/status` | `status` | Set the status. |
| POST | `/missions/:missionId/todo-events` | `eventType?` (`mission_event`), `actorId?`, `payload?` (`{}`) | Add an event to the ledger's history. |
| GET | `/missions/:missionId/todo-events` | | List the events of the ledger and its todos, oldest first. |

There is one ledger per `missionId`. The id can be any text: a mission with that id does not have to exist. When there is no ledger, `todo-ledger` answers 404, `todo-ledger/status` 400, and a new event 500.

`status` is `planning`, `ready`, `in_progress`, `blocked`, `validating`, `completed` or `cancelled`. Anything else is a 400, also in the filter. The server adds an event for every change to a ledger or todo.

### Todo Items

A todo has these fields. All are optional when you create one, and so is your own `id`.

| Field | Value | Default |
| --- | --- | --- |
| `title` | Text | `goal`, or `Untitled todo` |
| `status` | `pending`, `ready`, `in_progress`, `blocked`, `implemented`, `validating`, `needs_changes`, `passed`, `merged`, `cancelled` | `pending` |
| `type` | `discovery`, `implementation`, `test`, `refactor`, `validation`, `documentation` | `implementation` |
| `priority`, `riskLevel`, `confidence` | `low`, `medium`, `high` | `medium` |
| `dependsOn` | List of todo ids | `[]` |
| `goal` | Text | Empty |
| `lapisContextQuery` | Text: the memory search that fits this todo | Empty |
| `scope` | `{ "in": [], "out": [] }` | Both empty |
| `likelyFiles`, `acceptanceCriteria`, `validationCriteria`, `testCommands`, `workerInstructions`, `validatorInstructions`, `escalationRules` | Lists | `[]` |
| `evidence` | `branch`, `validatorVerdict`, and the lists `commits`, `changedFiles`, `testsRun`, `testResults`, `notes` | Empty |
| `assignedWorkerId` | Text | `null` |

A value outside these sets is a 400. In a list field, anything but a list is stored as an empty list.

Any status can follow any other, but three of them need evidence first. Without it the answer is a 400:

| Status | Needs in `evidence` |
| --- | --- |
| `implemented` | At least one entry |
| `passed` | `validatorVerdict` |
| `merged` | `branch` and at least one of `commits` |

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/missions/:missionId/todos` | Todo fields | Create a todo. Without a ledger for the mission: 400. |
| POST | `/missions/:missionId/todos/bulk` | `todos`, or the bare list | Create several todos. It stops at the first invalid one with a 400; those before it are kept. |
| GET | `/missions/:missionId/todos` | | List a mission's todos, oldest first. |
| GET | `/todos` | `?missionId=`, `?status=`, `?type=` | List all todos, oldest first. |
| POST | `/todos/search` | `query?`, `missionId?` | Find todos with this text in `title`, `goal`, `lapisContextQuery` or `likelyFiles`. |
| POST | `/missions/:missionId/todos/claim-next` | `workerId?` | Claim the next ready todo (see below). |
| GET | `/todos/:todoId` | | Get a todo. |
| PATCH | `/todos/:todoId` | Todo fields | Change the fields you send. Lists and `evidence` are replaced. `id` and `missionId` cannot change. |
| PATCH | `/todos/:todoId/status` | `status` | Set the status. |
| POST | `/todos/:todoId/evidence` | Evidence fields | Add evidence. Lists grow; `branch` and `validatorVerdict` are replaced. |
| POST | `/todos/:todoId/notes` | `note` | Add a note to the evidence. |
| PATCH | `/todos/:todoId/assignment` | `workerId?` | Assign the todo. Without `workerId`, unassign it. |
| GET | `/todos/:todoId/context-query` | | Get `{ todoId, lapisContextQuery }`. |
| GET | `/todos/:todoId/context` | `?limit=` (10) | Search the memories of all projects with the todo's `lapisContextQuery`. Answers `{ todoId, query, context }`, where `context` is a list as in `/memory/search`. An empty query is a 400. |
| POST | `/todos/:todoId/events` | `eventType?` (`todo_event`), `actorId?`, `payload?` (`{}`) | Add an event to the todo's history. |
| GET | `/todos/:todoId/events` | | List the todo's events, oldest first. |

`claim-next` picks the `ready` todo with the highest priority, then the oldest. It skips a todo while one in its `dependsOn` is not `implemented`, `passed`, `merged` or `cancelled`; unknown ids do not block. It sets the todo to `in_progress` and assigns `workerId` in one step, so two workers never get the same todo. When nothing is ready the answer is a 404.

```bash
# A ledger with two todos; the second waits for the first
curl http://127.0.0.1:9100/todo-ledgers -d '{"missionId":"login","missionTitle":"Ship the login page"}'
curl http://127.0.0.1:9100/missions/login/todos/bulk -d '{"todos":[
  {"id":"login-form","title":"Build the form","status":"ready"},
  {"id":"login-limits","title":"Add rate limits","status":"ready","dependsOn":["login-form"]}
]}'

# A worker claims the form, records its commit and closes it
curl http://127.0.0.1:9100/missions/login/todos/claim-next -d '{"workerId":"worker-1"}'
curl http://127.0.0.1:9100/todos/login-form/evidence -d '{"branch":"task/login-form","commits":["abc123"]}'
curl -X PATCH http://127.0.0.1:9100/todos/login-form/status -d '{"status":"merged"}'

# Now the rate limits are next
curl http://127.0.0.1:9100/missions/login/todos/claim-next -d '{"workerId":"worker-1"}'
```

### Settings

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| GET | `/settings/:key` | | Get `{ key, value }`. |
| PUT | `/settings/:key` | `value` (any JSON) | Set a value. A missing `value` is a 400. |
| DELETE | `/settings/:key` | | Delete a setting. An unknown key is a 204 too. |

Clients can keep their own values here. They are stored unencrypted in the memory database. LaPis uses the same table for its own keys (`dream_*`, `trust_decay_last`, `code_derived_pending:*`); leave those alone.

### Code Indexing and Analysis

| Method | Endpoint | Body or query | Purpose |
| --- | --- | --- | --- |
| POST | `/code/index` | `path`, `name?` (folder name) | Index a repository. Same answer as `index-repo`. |
| POST | `/code/reindex` | `repo`, `mode?` (`incremental`, or `full`) | Update an index. Same answer as `reindex-repo`. |
| GET | `/code/health/:repo` | | Index health. Same answer as `health-code-repo`. |
| GET | `/code/summary/:repo` | | Counts of `files`, `symbols`, import `edges` and import `cycles`, and the five most imported files (`entryPoints`). |
| GET | `/code/graph/:repo` | | Import graph of the 50 files with the most symbols: `nodes`, `edges`, `cycles`. |
| GET | `/code/hotspots/:repo` | | The 20 files with the highest total cyclomatic complexity. Unlike the `hotspots` command, it ignores git churn. |

- `:repo` and `repo` are the name of the index. An unknown one is a 404.
- Both POST routes answer when the work is done, however large the repository, and other requests can wait for seconds meanwhile. To index in the background, send `index-repo-async` to `/dispatch`.
- A folder has one index. Indexing it again under another `name` renames it. Without `name` it keeps the one it has, or gets the folder's name. A name that another existing folder uses is a 400 that says which folder and suggests a free name.
- A missing `path` or `repo` is a 400, and so is a folder that LaPis refuses to index, for example one without `.git`.
- `modules` and `module`, in the last three answers, put every file in `root`.
- The graph's `edges` name files without their folder, so two `index.js` files look the same there.

## See Also

- [`COMMANDS.md`](COMMANDS.md) — the CLI commands that `/dispatch` can run
- [`CONFIGURATION.md`](CONFIGURATION.md) — the API key and other settings
- [`MODULE_MAP.md`](MODULE_MAP.md) — for contributors: which module owns what
