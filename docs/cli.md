# The `shepherd` CLI

`shepherd` is a command-line client for a Shepherd server, for operators and for external
agents. It reads the herd, streams server events, and steers sessions. Everything goes over the
same HTTP API and `/events` socket as the web UI. The client is generated from
[`contracts/openapi.rust.yaml`](../contracts/README.md#rust-derivation), so nothing about the
server is hand-typed. The CLI ships in lockstep with the server and warns on stderr when
`/api/health` reports a different version.

Claude sessions that Shepherd spawns learn the session commands (`new`, `steer`, `wait` and the
rest) from the shipped `shepherd-cli` agent skill
([`agent-skills/.claude/skills/shepherd-cli/SKILL.md`](../agent-skills/.claude/skills/shepherd-cli/SKILL.md)).
Its commands and flags are tested against this page, so a rename here has to update the skill too.

## Install

You don't need a Rust toolchain. `deploy/install.sh` installs a prebuilt `shepherd` binary into
`~/.local/bin`, and `deploy/update.sh` (`bun run update`) refreshes it on every deploy, so the CLI
stays at the server's version. When the installed binary is already at that version, nothing is
downloaded. Both scripts only warn, and carry on, when no binary is published for the version, for
example on a dev checkout or while the release is still building.

Prebuilt targets:

| Host                  | Target                      |
| --------------------- | --------------------------- |
| Linux x86_64          | `x86_64-unknown-linux-gnu`  |
| Linux aarch64         | `aarch64-unknown-linux-gnu` |
| macOS (Apple Silicon) | `aarch64-apple-darwin`      |

The Linux builds need glibc 2.35 or newer, for example Ubuntu 22.04 or Debian 12. Other hosts,
including musl distros such as Alpine and Intel Macs, build from source (below). If a downloaded
binary doesn't run on the host, the script leaves the existing one in place.

Each release `vX.Y.Z` has a companion release `cli-vX.Y.Z` that holds the binaries, each with a
`.sha256` file. They live in a separate release because Shepherd's releases are immutable once
published. To install or refresh by hand, run the same script the installer runs, from a checkout:

```bash
deploy/install-cli.sh            # the checkout's version, into ~/.local/bin
deploy/install-cli.sh 1.48.0     # a specific version
```

`SHEPHERD_CLI_DIR` changes the install directory. `SHEPHERD_NO_CLI=1` makes `install.sh` and
`update.sh` skip the CLI. If `~/.cargo/bin` comes before `~/.local/bin` on your `PATH`, a
`cargo install`ed `shepherd` shadows the managed one.

## Build

The crate lives in `cli/`. It needs a Rust toolchain (stable, 1.88 or newer):

```bash
cargo install --path cli     # installs `shepherd` into ~/.cargo/bin
```

## Connect and authenticate

By default the CLI talks to `http://127.0.0.1:7330`. To reach a remote server, for example the
Tailscale `ts.net` origin, pass `--url`, set `SHEPHERD_URL`, or store it in a profile.

Mint an access token in the web UI under **Settings → Access**, then store it:

```bash
shepherd login --token shp_…                                   # default profile, local server
shepherd --profile remote --url https://box.tail1234.ts.net login --token shp_…
```

`--token -` reads the token from stdin, which keeps it out of your shell history and the process
list. `login` picks its server the same way as every other command (see below) and first checks the
token against it, storing nothing if it is rejected. A URL given by `--url` or `SHEPHERD_URL` is
saved in the profile with the token, so the two stay paired. The CLI
can't mint tokens itself, because the server mints only for an interactive operator session.

The config file is `$XDG_CONFIG_HOME/shepherd/config.toml`, or `~/.config/shepherd/config.toml`
when that variable is unset. This path is the same on every OS. The file is written with mode
`0600` and its directory with `0700`, because it holds a bearer token.

```toml
default_profile = "default"

[profiles.default]
token = "shp_…"

[profiles.remote]
url = "https://box.tail1234.ts.net"
token = "shp_…"
```

**Where the URL comes from** (first match wins): `--url`, then `SHEPHERD_URL`, then the profile's
`url`, then `http://127.0.0.1:7330`.

**Where the token comes from:** `SHEPHERD_TOKEN`, then the profile's `token`. A profile's token is
sent only to that profile's own URL. If `--url` or `SHEPHERD_URL` points somewhere else, the CLI
withholds the stored token and says so on stderr. Set `SHEPHERD_TOKEN` to authenticate there.
On Linux, the CLI also withholds a stored token from a loopback URL when the process listening on
that port belongs to another user, because any local account can bind a free loopback port.
The check runs again before every new connection that would carry the stored token, so a server
restart can't hand the port to someone else: `events tail` and `wait` stop with an error instead of
reconnecting, and `login --token` refuses to send the token it is validating. A `SHEPHERD_TOKEN`
token is exempt.

Inside a Shepherd session or terminal tab, `SHEPHERD_TOKEN` is always unset or empty. The herdr daemon
may hold an outdated value, so the CLI there uses the profile token. A Claude session without a
usable token can still read its own repo's drain and epic state via the `repo_automation` MCP tool,
which runs over the session's agent ingress and is pinned to that repo.

`--profile <name>` picks a profile. Without it the CLI uses `default_profile`, and falls back to
`default` when that isn't set.

### Inspect profiles and access

```bash
shepherd profiles list
shepherd --profile remote profiles diagnose
```

`profiles list` works offline and prints just the stored profile names and the effective default.
Its JSON fields are `profiles` and `defaultProfile`. With no config file, the list is empty and
the default is `default`.

`profiles diagnose` requires a saved profile selected with `--profile`. It uses the normal URL
and token precedence, including `--url`, `SHEPHERD_URL`, and `SHEPHERD_TOKEN`. It reads `/api/me`,
`/api/repos`, and `/api/sessions`. A repo-restricted `read` token is sufficient. The report shows
the CLI host, the backend origin and available instance identity, the token's confirmed scope and
repository grants, and the repositories visible to this connection. The execution hosts come from
visible active sessions. An empty host list means none were observed in those sessions.

In JSON, `access: null` means the backend supplied no minted-token details. Within `access`,
`repoPaths: null` means unrestricted repository grants and `repoPaths: []` means no grants.
The visible `repositories` list reflects current checkouts. An unknown backend ID is `null`.
The origin omits URL credentials, and the command declines redirects. Errors are reported on
stderr with the usual exit codes, including `3` for rejected authentication, `4` for insufficient
scope, `6` for other refusals, and `7` for an unreachable backend.

### Token scopes

A token's scope, set when it is minted, limits what the CLI can do:

| Scope    | Commands                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`   | `sessions list`, `sessions show` (active sessions), `status`, `holds`, `attention`, `question`, `git` (all sessions), `reviews`, `events tail`, `wait` (active sessions), `login`                                                                                                                                                                                                                                    |
| `answer` | everything `read` can, plus `answer` and `answer-receipt`                                                                                                                                                                                                                                                                                                                                                            |
| `submit` | everything `read` can, plus `new`, `project start`, `held list\|spawn\|discard` and `train launch`                                                                                                                                                                                                                                                                                                                   |
| `full`   | everything else, including `project create`, `steer`, `interrupt`, `archive`, `resume`, `merge`, `merge-pr`, `go`, `halt`, `retry`, `epics`, `schedule`, `drain`, `up-next`, `settings`, `repo-config`, `diagnose`, `messages`, `git <session>`, `diff`, `cat`, `plan`, `sessions list --all`, `sessions show` or `wait` of an archived session, and the `awaitingInput`/`pendingQuestion` fields of `sessions show` |

The server's `403` doesn't say which scope was missing. The CLI names it for you, for example:
``error: `shepherd steer` needs a 'full' token; this token's scope does not include it.``

## Output

- **Tables** when stdout is a terminal. On a terminal, control characters (ANSI/OSC escapes
  included) and bidi overrides in server, agent and peer text are dropped from stdout and stderr;
  JSON output is unaltered.
- **JSON** when stdout is not a terminal, or when you pass `--json`. Each command prints one
  JSON document; list commands such as `sessions list` print one array.
- **NDJSON** from `events tail`, always.
- **JSON** from `attention` and `question`, also on a terminal.
- Errors and warnings go to **stderr** only, so stdout stays machine-readable.

The CLI never prompts. It reads stdin only when you pass `-` as the text argument of `new`,
`steer` or `schedule add`, or as the `--idea` of `project create` or `project start`.

## Exit codes

These codes are stable. New ones may be added, but existing ones never change meaning.

| Code | Meaning                                                                                         |
| ---- | ----------------------------------------------------------------------------------------------- |
| 0    | Success                                                                                         |
| 1    | Unexpected failure                                                                              |
| 2    | Usage error (bad flag or argument, bad URL, unknown profile)                                    |
| 3    | Unauthenticated (`401`, or no token configured)                                                 |
| 4    | Insufficient token scope (`403 insufficient_scope`)                                             |
| 5    | Not found (`404`)                                                                               |
| 6    | Refused by the server (`400`, other `403`, `409`, `415`, `422`)                                 |
| 7    | Server unreachable (connection, DNS, TLS, timeout)                                              |
| 8    | Server error (`5xx`, or a response the CLI cannot decode)                                       |
| 9    | `wait` only: `--timeout` passed first                                                           |
| 10   | `wait` only: `needs-input`                                                                      |
| 11   | `wait` only: `plan-ready`                                                                       |
| 12   | `wait` only: `pr`                                                                               |
| 13   | `wait` only: `done`                                                                             |
| 14   | `wait` only: `halted`                                                                           |
| 75   | `slot run` only: the slot is taken, the command did NOT run (other codes are the command's own) |

## Commands

A `<session>` argument takes a session id or the designation the UI shows: `TASK-07`, `task-7`,
or a bare `7`. The CLI resolves designations against the active session list. `sessions show` also
finds an archived session by its designation, with `archivedAt` set.

### Read

| Command                            | What it shows                                                                    |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| `shepherd sessions list [--all]`   | Active sessions. `--all` adds archived ones after them (needs a `full` token)    |
| `shepherd sessions show <session>` | One session. Archived sessions aren't in the active list and need a `full` token |
| `shepherd status`                  | Server URL and version, CLI version, session counts by status, held sessions     |
| `shepherd holds`                   | Sessions parked by a hold, and why                                               |
| `shepherd git`                     | Each session's cached pull-request state                                         |
| `shepherd git <session>`           | Its cached PR state plus the live worktree state (needs a `full` token)          |
| `shepherd diff <session>`          | The worktree against its fork point from the base (needs a `full` token)         |
| `shepherd cat <session> <path>`    | One file from the worktree (needs a `full` token)                                |
| `shepherd plan <session>`          | The session's current plan and its hash (needs a `full` token)                   |
| `shepherd reviews`                 | Critic reviews running right now, with the provider, model and effort of each    |
| `shepherd messages <session>`      | The agent's last messages, and the question it waits on (needs a `full` token)   |

Both `sessions list` and `sessions show` report each session's `phase` (the `PHASE` column, the
`phase` row, or the `phase` field in JSON). See [Session phase](#session-phase).

`messages` reads the agent's transcript on the server (Claude or Codex), so no SSH is needed.
`-n <N>` sets how many of the newest messages to show (default 5, at most 100). `--include-user`
adds the user's and the operator's steering messages, which are otherwise left out.

`sessions show` also reports `awaitingInput` and `pendingQuestion`. A session waits for input
when it is at rest (`idle`, `done` or `blocked`) and either an `AskUserQuestion` call is still
unanswered, or its last message ends its turn with a question (a `?` in one of the last three
paragraphs). `pendingQuestion` is then the question, or the whole last message. The check is
deterministic and can miss a question asked without a `?`, so read `messages` when in doubt. With
a token below `full`, both fields are `null` and a warning goes to stderr.

```bash
shepherd --json sessions show TASK-07 | jq '{awaitingInput, pendingQuestion}'
shepherd messages TASK-07 -n 3 --include-user
```

**Attention for known session UUIDs.** Use an explicit profile and repeat `--session` for
1–32 IDs. Pass full hyphenated UUIDs. The batch preserves input order and duplicates, counts
every flag toward the limit, and normalizes UUIDs to lowercase.

```bash
shepherd --profile work attention \
  --session abcd0000-0000-4000-8000-000000000001 \
  --session abcd0000-0000-4000-8000-000000000002
```

The command uses the selected profile's backend URL. It ignores `SHEPHERD_URL` and rejects
`--url`. As with other commands, `SHEPHERD_TOKEN` takes precedence over the stored token.
An unrestricted Read token can query known UUIDs on the backend's connected execution hosts.
A restricted Read token reaches the local checkouts in its grant. For a direct execution host
profile, that host's repository grant applies. The command sends one request and prints one
JSON document with `backend` (`instanceId`, `name`) and `sessions`.

- A `current` row includes `id`, the full `title`, and the execution host's `repoPath`,
  `machine` name, `machineInstanceId` and `observedAt` in Unix milliseconds. `attention` is `halted` with a `haltReason` of
  `operator`, `usage_limit` or `error` for a stored halt, and `none` otherwise. A plain turn
  end is `none`.
- When confirmed Claude or Codex questions are open, a `current` row also includes `nativeQuestions`.
  Each entry carries `decisionRef`, `provider`, `question`, `kind` (`single`, `multi` or `freeform`),
  display labels in `options` and a content `revision`. Use the opaque `decisionRef` to recognize
  the same question across CLI calls and reconnections. `revision` changes with the wording, the
  options or their order. [`answer`](#answer-one-question) binds a choice to both. A later question gets its own reference even if the wording
  is identical. Answered or dismissed questions drop out of the snapshot.
- When a plan approval is open, a `current` row includes `planApprovals`. Each entry contains
  `source` (`native` for the agent dialog or `shepherd` for the gate waiting for operator Go)
  and an opaque `decisionRef`. The reference survives reconnects and changes for a new round
  with identical plan text. The snapshot excludes plan text, reviewer notes and terminal data.
- A verified Research report PR or GitHub issue adds `result`, with exactly `resultRef` and `url`.
  The report can appear beside a pending decision in another session. An `archived` row with
  a result keeps the session identity and observation time. Decision fields describe live sessions.
  Keep the opaque `resultRef` in the originating chat after delivering the link once. Repeated
  reads, reconnects and archival preserve the reference. Opening the link uses the reader's
  own GitHub access.
- A `host_error` row carries `id`, `machine`, `machineInstanceId` and `reason`
  (`disconnected` or `query_failed`). The backend has no current observation for that UUID.
- An `unavailable` row contains only `id` and `availability`. It covers unknown and out-of-grant
  UUIDs, sessions without a known authorized host, Operator Assistant sessions and archived
  sessions without a verified result.

Exit 0 means the backend delivered a snapshot, including snapshots with partial failures.
An unreachable backend exits 7 and leaves stdout empty.

**Start and resume from another computer.** Save the coordinator's address and Read
token with `shepherd --profile work --url "$WORK_URL" login --token "$WORK_READ_TOKEN"`.
In this synthetic example, Builder and Researcher are connected execution hosts. Start
each task via the [keyed HTTP submission](external-task-api.md#idempotent-submission-idempotency-key)
on the intended host with its own Submit token, repo path and host ID.

```bash
curl -fsS "$BUILDER_URL/api/sessions" \
  -H "Authorization: Bearer $BUILDER_SUBMIT_TOKEN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: demo-build' \
  --data '{"repoPath":"/srv/demo","baseBranch":"main","prompt":"Ask which smoke test to run","target":{"instanceId":"abcd0000-0000-4000-8000-000000000043"}}'
curl -fsS "$RESEARCHER_URL/api/sessions" \
  -H "Authorization: Bearer $RESEARCHER_SUBMIT_TOKEN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: demo-research' \
  --data '{"repoPath":"/srv/demo","baseBranch":"main","prompt":"Compare two report formats","target":{"instanceId":"abcd0000-0000-4000-8000-000000000044"}}'
```

Builder returns `201` with a session `id`. Researcher returns `200` with `held: true` and a held
`id`. While held, keep Researcher's start target and key with its originating chat and query the
dispatch there on a schedule or at the next contact.

```bash
curl -fsS "$RESEARCHER_URL/api/dispatches/demo-research" \
  -H "Authorization: Bearer $RESEARCHER_SUBMIT_TOKEN"
```

Once the dispatch reports `state: "started"`, take its `sessionId`. Save both session UUIDs
with the `work` profile name and each task's originating chat. Poll those exact UUIDs.

```bash
shepherd --profile work attention \
  --session abcd0000-0000-4000-8000-000000000001 \
  --session abcd0000-0000-4000-8000-000000000002

# Repeat on the next scheduled run or contact.
shepherd --profile work attention \
  --session abcd0000-0000-4000-8000-000000000001 \
  --session abcd0000-0000-4000-8000-000000000002
```

In the first snapshot, `backend.name` is `Coordinator`, Builder's `current` row has its own
host ID, `observedAt` and an open `decisionRef`, and Researcher has `host_error`. Deliver
Builder's question once in its originating chat and store the reference after delivery.
Researcher's state is unknown, so keep its UUID pending. The second snapshot can include
Researcher's fresh row and Builder's still-open question with the same reference. Skip
references already delivered and send any new `decisionRef` or `resultRef` once in its own
originating chat. An assistant tracks the chat mappings, decides when to poll, and delivers
the messages.

**Question detail for one open decision.** `question` shows everything needed to present one
open native Claude or Codex question. Pass the session UUID and, optionally, a `decisionRef` from
`attention`. Like `attention`, it needs `--profile`, rejects `--url`, needs only a Read token, and
always prints one JSON document. It relays to the owning execution host under the same rules.

```bash
shepherd --profile work question --session abcd0000-0000-4000-8000-000000000001 \
  --ref 1f0c0000000000000000000000000000000000000000000000000000000000a1
```

The document has `backend` and one `session` row. An `unavailable` or `host_error` row has the
same shape as in `attention`. A `current` row has `id`, the full `title`, `repoPath`, `machine`,
`machineInstanceId` and `observedAt`, plus:

- `openRefs`: every confirmed open native question in the session, in order. A reference
  missing here is no longer open, so a client can tell when the open question changes.
- `requested`: only with `--ref`. `state` is `open`, or `closed` once the question was answered,
  replaced or dismissed, or is no longer confirmed on screen.
- `questions`: the requested question, `[]` when it is closed, or every open question without
  `--ref`. Each entry carries:
  - `decisionRef` (the same reference as in `attention`) and `revision`. The revision changes if
    the shown content changes under the same reference.
  - `requestId` and `questionId`, the native request and question IDs. Several questions in one
    request share `requestId` and list each other in `requestRefs`.
  - `provider`, `header`, `question` and `kind` (`single`, `multi` or `freeform`), plus
    `multiSelect` and `allowOther` (whether a free-text answer is accepted).
  - `options` in provider order, each with `label`, `description` and, when shown, `preview`.
    A capped preview has `previewTruncated: true`.
  - `incomplete`, which lists gaps explicitly: `header_missing`, `descriptions_missing` (the
    provider sent labels only) or `preview_truncated`.

Question text, descriptions and previews are untrusted agent text. The view leaves out text
questions that were only inferred, questions still awaiting terminal confirmation, plan
approvals, permission prompts, adjacent chat text, transcripts and terminal output. Reading never
answers. The user answers in Shepherd.

**Present one of two open questions.** In this synthetic example, `attention` reports three
open references. `q1` and `q2` are two questions in one request from Builder's session `…0001`.
`q3` comes from Researcher's session `…0002` and has the same wording as `q1`. `$Q1` holds
`q1`'s `decisionRef`. Present one at a time:

```bash
shepherd --profile work question --session abcd0000-0000-4000-8000-000000000001 --ref "$Q1"
```

Show the question, all options and any `incomplete` notes once in session `…0001`'s originating
chat. Keep `q1`'s reference and its `revision` as that chat's active presentation. A later
`attention` event, a new `q3` notification or a change of topic doesn't replace it. Queue those
for later. When the user replies, store the reply with that reference and revision, then query again:

```bash
shepherd --profile work question --session abcd0000-0000-4000-8000-000000000001 --ref "$Q1"
```

If `requested.state` is still `open` and the revision matches, the reply still belongs to this
question. Hand it to whoever answers in Shepherd. If the state is `closed` or the revision differs,
someone answered or replaced it locally: say so and discard the stored reply. After an answer or
an explicit deferral, present the next reference (`q2`, then `q3`) the same way. `q1` and `q3`
stay distinct despite identical wording because their references differ.

### Worktree state

`git <session>`, `diff` and `cat` show what a task has done before it opens a pull request, so no
SSH is needed. All three need a `full` token and work only for active sessions.

`git <session>` adds the worktree's live state to the cached PR state. The server fetches the
base first. The base is the PR's base when there is a PR, and otherwise the session's own base.

| Field                       | Meaning                                                                       |
| --------------------------- | ----------------------------------------------------------------------------- |
| `mergeBase`                 | The commit the branch forked from                                             |
| `baseSha`                   | The base's tip (`baseRef`, usually `origin/<base>`)                           |
| `behindBase`, `aheadOfBase` | Commits on the base that the branch lacks, and the reverse                    |
| `upstream`                  | `origin/<branch>`, or `null` when the branch was never pushed                 |
| `unpushedCount`, `unpushed` | Commits past `upstream` (past the base when there is none), newest first, ≤50 |
| `dirty`                     | Uncommitted or untracked changes in the worktree                              |

A session without its own branch reports these fields as `null`. JSON output is
`{"session", "pr", "worktree"}`, and `pr` is `null` when the session has no cached PR.

`diff` compares the fork point with the working tree, so uncommitted edits to tracked files show
up. Untracked files don't (see `dirty`). `--stat` prints per-file line counts instead of the
patch. `-- <path>…` keeps only those files and directories. A file without a patch shows as a
one-line note instead: a binary file, a file with more than 2000 changed lines (`too large to
show`), or a change with no changed lines, such as a pure rename (`old -> new: renamed`), an empty
added or deleted file, or a mode change. JSON output is the server's diff with the same filter
applied.

`cat` prints the file's bytes as they are when stdout is redirected (or with `--json`). On a
terminal it drops control characters, as for any text an agent wrote. A path that leaves the
worktree or enters `.git` is not found (exit `5`).

```bash
shepherd --json git TASK-07 | jq '.worktree | {behindBase, unpushedCount, dirty}'
shepherd diff TASK-07 --stat -- src/
shepherd cat TASK-07 .superpowers/plan.md
```

### Session phase

`phase` says in one field whether a session needs you. `status` doesn't: `done` means the agent
ended its turn, not that the task is finished. The server derives `phase` on every read of
`GET /api/sessions` and `GET /api/sessions/{id}`, from the session, its pull request, its plan
gate, any prompt on screen and the end of the transcript. The MCP `sessions_list` and
`sessions_show` tools report it too. It is not on `/events` frames, and a server older than the
CLI leaves it out (`-` in a table). When several rules hold, the first one wins:

| Phase         | Holds when                                                                                                                                      | You     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `finished`    | Archived, PR merged, halted as completed, or autopilot judged the task complete                                                                 | nothing |
| `halted`      | Halted for any other reason: usage limit, operator or error                                                                                     | act     |
| `needs_input` | A prompt is on screen, autopilot handed back a question, the plan gate has open questions or requested changes, or the turn ended on a question | act     |
| `plan_ready`  | Planning, and the plan gate approved the plan                                                                                                   | act     |
| `planning`    | Planning: writing the plan or under review                                                                                                      | wait    |
| `working`     | The agent is running, also while a PR is open                                                                                                   | wait    |
| `pr_open`     | At rest with an open PR                                                                                                                         | act     |
| `idle`        | At rest with no open PR and no question                                                                                                         | act     |

"Turn ended on a question" is the `awaitingInput` check described under [Read](#read). The
`phase` itself is readable with a `read` token; the question text still needs `full`.

The usual transitions:

- A plan-gated session starts in `planning`, others in `working`.
- `planning` → `needs_input` (questions, requested changes) → `planning` → `plan_ready` once the
  reviewer approves.
- `plan_ready` → `working` on `shepherd go`, on auto-release, or when you answer the session with
  `shepherd steer`: a reply to a session whose plan is approved counts as the go-ahead and moves
  its `planPhase` to `executing`. Task amendments and the Operator Assistant's steer don't. A pull
  request appearing while still planning moves it to `executing` as well.
- Each turn ends in `needs_input`, `pr_open` or `idle`, and the next steer goes back to `working`.
- Any phase → `halted` on a halt, and back on retry.
- `pr_open` → `finished` when the PR merges. Archiving finishes any session.

```bash
shepherd --json sessions list | jq -r '.[] | select(.phase | IN("plan_ready","needs_input","pr_open","halted","idle")) | .desig'
```

### Events

```bash
shepherd events tail [--session <session>] [--event <prefix>]… [--no-snapshot]
```

`/events` doesn't replay past events. So the CLI opens the socket first, then prints one synthetic
line, and only then streams:

```json
{"event":"snapshot","data":{"sessions":[…],"holds":{…},"git":{…}}}
```

After that line, every frame is printed verbatim as it arrives, as `{"event": …, "data": …}`.
With a `read` or `submit` token the server sends status events only; review verdicts, plan bodies
and other `full`-only events never arrive.
Frames that arrived while the snapshot was loading are printed right after it, so nothing falls
between the snapshot and the stream.

If the connection drops, the CLI reconnects with backoff (1 s up to 30 s) and prints a fresh
snapshot. `--event` keeps only frames whose name starts with the prefix, and you can repeat it.
`--session` keeps only frames about one session and narrows the snapshot to that session.
Ctrl-C exits `0`.

### Wait

```bash
shepherd wait <session> [--until <state>[,<state>…]] [--timeout <duration>]
```

`wait` blocks until the session is in one of the requested states. It then prints one line and
exits with that state's code, so an orchestrator can drive a task like a sub-agent without its own
polling loop. A state that already holds returns at once. Without `--until` it waits for any of the
five:

| State         | Exit | Holds when                                                                                                                                         |
| ------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `needs-input` | 10   | A native question is open, the agent waits on a menu or another answer, autopilot handed back, or the plan gate has questions or requested changes |
| `plan-ready`  | 11   | A native plan approval or a reviewed Shepherd plan awaits the operator                                                                             |
| `pr`          | 12   | The session has a pull request, open or merged                                                                                                     |
| `done`        | 13   | The session was archived, its pull request merged, or autopilot judged a non-PR task complete                                                      |
| `halted`      | 14   | The session halted: usage limit, operator or error                                                                                                 |

When several requested states hold at once, the first of `done`, `halted`, `needs-input`,
`plan-ready`, `pr` is reported. So a merged PR reports `done` unless you asked only for `pr`.

The line is JSON when stdout is not a terminal (or with `--json`). It always carries `state`,
`session`, `desig` and `status`, plus `pr` (`number`, `url`, `state`) whenever the session has one:

```json
{"state":"needs-input","session":"0b6f…","desig":"TASK-07","status":"idle","hold":"autopilot-paused","question":"Open the PR now, or wait for the migration review?"}
{"state":"pr","session":"0b6f…","desig":"TASK-07","status":"idle","pr":{"number":412,"url":"https://github.com/o/r/pull/412","state":"open"}}
{"state":"done","session":"0b6f…","desig":"TASK-07","status":"archived","reason":"merged","pr":{…}}
```

`needs-input` adds `hold` (the server's hold code, or `null`) and `question` (the text, when
there is one). `halted` adds `haltReason`. `done` adds `reason` (`archived`, `merged` or
`complete`) and, for `complete`, autopilot's `summary`.

`--timeout` takes a whole number with an optional unit: `90`, `90s`, `30m`, `2h`, `1d`. When it
passes first, `wait` prints `{"state":"timeout", …}` with the last status it saw and exits `9`.
Without `--timeout` it waits indefinitely.

```bash
shepherd wait TASK-07 --until needs-input,pr --timeout 2h
case $? in
  10) echo "TASK-07 is asking something" ;;
  12) echo "TASK-07 opened its PR" ;;
  9)  echo "still working after two hours" ;;
esac
```

`wait` opens `/events` before reading the session, its hold and its PR state
(`GET /api/sessions`, `/api/holds`, `/api/git`). It reads open questions and plan approvals from
`POST /api/attention` for the watched session UUID. A relevant event for that session triggers a
fresh read. A reconnect refreshes the state after either the CLI socket or the watched session's
peer link drops. When a peer reconnects, `wait` also checks whether the session was archived
while the peer was offline.

A `read` token is enough for active sessions, including decisions already open when `wait` starts.
Starting `wait` on a session that is already archived requires a `full` token and returns `done`
at once.

`needs-input` covers what the server can tell. When an agent without autopilot ends its turn with
a question in plain chat, the server doesn't know it asked anything. Its status is just `idle` or
`done`, and `wait` doesn't report `needs-input`.

### Answer one question

| Command                                                                                                   | Route                                         | Scope    |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------- | -------- |
| `shepherd --profile <p> answer --session <uuid> --decision <ref> --revision <rev> --option <n> --key <k>` | `POST /api/sessions/:id/question-answers`     | `answer` |
| `shepherd --profile <p> answer-receipt --session <uuid> --key <k>`                                        | `GET /api/sessions/:id/question-answers/:key` | `answer` |

`answer` delivers the option the user explicitly chose for **one** open native question from an
[`attention`](#read) snapshot. Send it only after the user answered the question you presented.
`--decision` and `--revision` are that question's `decisionRef` and `revision`. `--option` is the
zero-based index into its `options`. `--key` is your own name for this answer. Choose it and
save it with the originating chat **before** sending, so a lost response can still be read back.
Both commands need an explicit `--profile`, a full session UUID and an `answer` or `full` token.

Only a single-select question that stands alone in its request can be answered. Shepherd
checks the backend, session, native request, question position, revision and option against
the question that is open **now**, then types the answer and checks the provider's own record
of it. Both commands print a receipt and exit 0 whenever the server returned one. Read `state`:

| `state`       | Meaning                                                                                                                           |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `verified`    | The provider recorded exactly this answer.                                                                                        |
| `mismatch`    | The provider recorded a different answer. Check the terminal.                                                                     |
| `unverified`  | Fully typed, but no provider record arrived in time. HTTP success alone is not verification.                                      |
| `stale`       | Refused before any key press. `code`: `not_open`, `revision_changed`, `ask_in_flight` or `unsupported_shape`.                     |
| `unclear`     | Keys may have reached the terminal, but the outcome is unknown. `code`: `interrupted` (`keys` says how many), `restart`, `error`. |
| `in_progress` | Still being typed or verified. Read the receipt again.                                                                            |

A receipt is final for its key. Resending the same key with the same answer replays the receipt
and types nothing. The same key with a different answer exits 6 (`answer_key_conflict`). Shepherd
never retypes an answer, and neither should the assistant. After `stale`, read `attention` again
and present the current question. After `mismatch` or `unclear`, ask the user to check the session.
The receipt and the server logs contain no question or answer text.

These synthetic examples use the `work` profile and session
`abcd0000-0000-4000-8000-000000000001`. `$REF` and `$REV` come from its `attention` row.

```bash
# The user chose option 1 ("E2E"). Save the key with the chat first, then send.
shepherd --profile work answer --session abcd0000-0000-4000-8000-000000000001 \
  --decision "$REF" --revision "$REV" --option 1 --key chat-42-smoke-1
# → {"key":"chat-42-smoke-1", …, "state":"verified"}

# The user answered in the terminal before the assistant sent its answer.
shepherd --profile work answer --session abcd0000-0000-4000-8000-000000000001 \
  --decision "$REF" --revision "$REV" --option 0 --key chat-42-smoke-2
# → {"key":"chat-42-smoke-2", …, "state":"stale","code":"not_open"}: nothing was typed

# The connection dropped right after sending (no receipt, exit 7). Read, never resend anew.
shepherd --profile work answer-receipt --session abcd0000-0000-4000-8000-000000000001 \
  --key chat-42-smoke-3
# → "in_progress" (read again later), a final state, or exit 5 if the answer never arrived
```

After a lost response, the next operation is always `answer-receipt` with the saved key.
Exit 5 means the answer never reached the server. Sending it again with the **same** key is safe.

### Session control

| Command                                | Route                                                     | Scope    |
| -------------------------------------- | --------------------------------------------------------- | -------- |
| `shepherd new [flags] <prompt\|->`     | `POST /api/sessions` (`--on`: also `POST /api/placement`) | `submit` |
| `shepherd steer <session> <text\|->`   | `POST /api/sessions/:id/reply`                            | `full`   |
| `shepherd interrupt <session>`         | `POST /api/sessions/:id/interrupt`                        | `full`   |
| `shepherd archive <session>`           | `DELETE /api/sessions/:id`                                | `full`   |
| `shepherd resume <session> [--force]`  | `POST /api/sessions/:id/resume`                           | `full`   |
| `shepherd go <session> [--plan-hash]`  | `POST /api/sessions/:id/go`                               | `full`   |
| `shepherd halt --yes`                  | `POST /api/halt`                                          | `full`   |
| `shepherd retry [<session>…] [--text]` | `POST /api/retry`                                         | `full`   |

`go` releases an approved plan gate and starts execution. The server refuses (exit `6`) when the
session isn't in the planning phase or its plan isn't approved.

Plain `go` starts whatever the plan file says at that moment, even if the agent changed it after you
read it. To start only the version you read, pass the hash that `shepherd plan` printed. If the plan
is a different one by then, nothing starts and the CLI exits `6`:

```bash
shepherd plan TASK-07                      # "plan hash: <hash>", then the plan
shepherd go TASK-07 --plan-hash <hash>
```

Servers before 2.14.0 ignore the hash and start the plan unchecked.

`halt` interrupts every live working agent at once, the fleet-wide emergency stop. It needs
`--yes`; without it the CLI exits `2` and sends nothing.

`retry` resumes halted sessions and steers each to continue. Without sessions it takes every
session the usage limit halted, and prints `nothing to retry` when there is none. `--text` replaces
the default steer, the one the UI's Retry dialog sends.

Flags for `new`:

- `--repo <path>`: the repository path on the server. Defaults to the current directory's main
  git checkout (the repository root, also when run from a linked worktree), which is only right
  when the CLI runs on the server's host.
- `--base <branch>`: the base branch. Defaults to `main`.
- `--model`, `--effort <low|medium|high|xhigh|max|ultra>`, `--provider <claude|codex>`: override
  the server's defaults.
- `--plan-gate`, `--autopilot`: turn on the plan gate or autopilot for this session.
- `--no-autopilot`: turn autopilot off for this session, even when the repo default turns it on.
  Without `--autopilot` or `--no-autopilot` the session follows the repo default. The opt-out
  also stops an approved plan from being released automatically, keeps the plan gate and the
  other guards, and changes no repo setting. Not with `--autopilot` (exit `2`, nothing sent).
- `--epic-authoring`, `--research`, `--plain`: start the session in that mode instead of as a
  code task, like the UI's mode switch. Epic authoring shapes the prompt into an epic draft (the
  session gets the `epic_draft` tool), research produces a report, and plain runs the agent without
  Shepherd's guards. A mode also sends the plan gate and autopilot off. Pass at most one mode and
  neither `--plan-gate` nor `--autopilot` with it; otherwise the CLI exits `2` and sends nothing.
  The human output tags a mode session, e.g. `created TASK-09 (…) — name [epic authoring]`.
- `--force`: spawn now even if the usage hold would queue the task.
- `--after <task>`: hold the task until that task's PR has landed (id or designation, e.g.
  `TASK-1490`; merged, or squash-merged into its epic branch). It is queued as a held task with
  reason `after` and spawns on a fresh base once the PR lands. A predecessor that already landed
  spawns it now; an unknown one is `404`, one archived without landing is `409`. `held spawn`
  starts it early, `held discard` drops it. A predecessor running on a connected machine takes the
  task there: it is held on that machine (the output names it) and spawns there once the PR lands.
  Each machine numbers its own tasks, so a designation that matches a task here and one on a
  machine (or tasks on several machines) is `409` `after_ambiguous`: pass the session id.
- `--on <machine>`: run the whole session on that machine, by name (case doesn't matter) or
  instance id. The CLI looks it up among the machines `POST /api/placement` lists for `--repo`
  (this one first, then every connected machine that can take tasks and has the project checked
  out) and sends it as `target`. Naming this machine is allowed and means "here". An unknown or
  ambiguous name exits `2` and lists the machines; so does any other name while no other machine is
  connected. The server refuses a machine that doesn't fit (exit `6`), e.g. `missing_capabilities`
  or `remote_target_unavailable`. Without `--on`, the server chooses (Linux before macOS by
  default).
- `--require <capability>`: only a machine with this capability may run the task; repeat it or
  separate values with commas. Sent as `requirements`. Known values: `platform:linux`,
  `platform:macos`, `platform:windows`, `xcode`, `sdk:macos`, `sdk:ios`, `ios-simulator`,
  `android-sdk`, `agent:claude`, `agent:codex`, `sandbox:trusted`, `sandbox:standard`,
  `sandbox:autonomous`. Another value draws a warning on stderr and is sent anyway, so a newer
  server can accept it; one the server doesn't know is `400` (exit `6`). With `--on`, the server
  checks that machine has them all. When no machine fits, the refusal (exit `6`,
  `no_suitable_machine`) names the missing capabilities and any machine that has them but no
  checkout of the project.
- `--after` with `--on` exits `2` without sending anything: a dependent task always runs on the
  machine its predecessor runs on. `--after` with `--require` is allowed; the requirements are then
  checked against that machine.

When the usage hold trips, `new` still exits `0`. It prints the held task (`{"held": true, …}`)
instead of a session.

In text mode, a session placed on a machine names it: `created TASK-12 (…) — name on macbook`.

Once running, an idle agent is steered when its base branch gains commits it does not have
(checked every 2 minutes, at most one notice per 30 minutes), with the list of new commits, so it
can rebase if they affect its work.

```bash
shepherd new --repo ~/Work/my-repo "Add OAuth login to the settings page"
shepherd new --repo ~/Work/my-repo --after TASK-07 "Use the new OAuth hook on the profile page"
shepherd new --repo ~/Work/my-app --on macbook "Fix the iOS share sheet crash"
shepherd new --repo ~/Work/my-app --require xcode --require sdk:ios "Add a widget extension"
echo "please rebase onto main" | shepherd steer TASK-07 -
shepherd --json sessions list | jq -r '.[] | select(.status == "done") | .desig'
```

### Projects

Create a new project on the server and start its bootstrap, the same as the web dialog's
**Create & start**. The server does all the work: `git init`, the initial files and commit, the
imported documents and the optional GitHub repository. The CLI never runs `git` or `gh` itself.

| Command                                                     | Route                                                                                                    | Scope    |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------- |
| `shepherd project create <name> [flags]`                    | `POST /api/projects`, then `POST /api/sessions`                                                          | `full`   |
| `shepherd project start <name\|path> [--key <key>] [flags]` | `GET /api/repos`, `GET /api/dispatches/:key`, `GET /api/sessions`, `GET /api/held`, `POST /api/sessions` | `submit` |

`project create` creates the project folder `<name>` under the server's repo root, then starts the
bootstrap session: `POST /api/sessions` with `bootstrap: true`, base `main` and the bootstrap seed
prompt with the idea. The new project starts in bootstrap phase 1. The session starting doesn't
complete the bootstrap: follow it with `shepherd wait <task>`. Starting another phase or authoring a
PRD first is not part of this command.

Flags for `project create`:

- `--idea <text|->`: what the project is. It goes into the README and the seed prompt; `-` reads it
  from stdin.
- `--remote`: also create a GitHub repository through `gh` on the server and push to it. Private
  under your personal account unless you add:
  - `--owner <login>`: an organization you belong to.
  - `--public`: a public repository.

  `--owner` and `--public` need `--remote` (exit `2` otherwise).

- `--prd <path>`, `--design <path>` (repeatable): documents to import into `docs/prd/` and
  `docs/design/` of the initial commit, where the bootstrap reads them. A file keeps its file name;
  a directory is imported with its contents' paths relative to it, subdirectories included.
  Symlinks inside a directory are skipped with a warning, never followed. The CLI checks the
  server's limits before sending anything (at most 500 files and 50 MiB across both, no `..` or
  `.git` path segment, no backslash or quote in a name, no two files at the same path) and exits
  `2` on a violation. The server checks them again.
- `--no-start`: only create the project. Start it later with `project start`. Not with `--model`,
  `--effort` or `--provider`.
- `--model`, `--effort`, `--provider`: as for `new`, for the bootstrap session.

Every start sends a new `Idempotency-Key: pb:<uuid>` and is never retried automatically. The key is
always in the output, also when the start failed or its outcome is unknown. With a key, the server
runs a start at most once and keeps its outcome; a failed start stays failed under its key.

`project start` starts the bootstrap of a project created with `--no-start`, or tries again. It
takes the project's name, its path on the server (also as `shepherd backlog` shows it, e.g.
`~/projects/todo-api`) or its GitHub `owner/name`, plus `--idea`, `--model`, `--effort` and
`--provider`. It looks the project up in `GET /api/repos` and uses the path the server stores; a
project it can't find there exits `5` without sending anything.

- With `--key <key>` it first reads that start's outcome. If the key never arrived (`404`) it sends
  the start once, with that key; pass the same `--idea` and flags as the first time, or the server
  refuses it (`409 dispatch_payload_mismatch`) and nothing starts. A start that is still running
  (`pending`), started a session that is still active, or was held is reported and not sent again.
  A failed start, or one whose session is gone, continues as without `--key`.
- Without `--key` it refuses (exit `6`, nothing sent) when the project already has an active
  bootstrap session or a held bootstrap task, and names it. A held task counts as a bootstrap when
  the server doesn't say otherwise. Otherwise it sends the start with a new key.

When the start's answer is lost (exit `7`), run the printed
`shepherd project start <path> --key <key>`: it reads first and only sends when the key never
arrived, so it never starts a second session.

Running `project create` again with the same name is refused (`409 newproject_failed_exists`), so
it never creates a second repository. A project deleted and created again gets new keys.

Output, as JSON when stdout is not a terminal:

```json
{
  "project": { "name": "todo-api", "path": "/home/me/projects/todo-api" },
  "warnings": [],
  "start": {
    "status": "started",
    "session": { "id": "…", "designation": "TASK-12" },
    "heldId": null,
    "idempotencyKey": "pb:3f1c…",
    "error": null
  },
  "bootstrap": { "state": "active", "phase": 1, "complete": false }
}
```

- `start.status`: `started`, `held` (`heldId` set), `pending` (`project start --key` only),
  `not_requested` (`--no-start`), `failed` (`error` says why; `existing` names the bootstrap that
  blocked `project start`) or `unknown`.
- `warnings`: codes of a GitHub step that failed while the local repository was created
  (`newproject_failed_gh_missing`, `newproject_failed_gh_auth`, `newproject_failed_gh_exists`,
  `newproject_failed_remote`, `newproject_failed_timeout`). They also go to stderr, and the exit
  code stays `0`.
- `project start` prints `project` and `start` only.

Exit codes: a failed create exits as usual (`2` usage, `4` scope, `6` refused, e.g. `409
newproject_failed_exists`, `8` server error) and prints nothing on stdout. When the project was
created but the start was refused, the output is printed and the exit code is `6`. An unknown start
exits `7` (no answer) or `8` (an answer the CLI can't read).

`project create` needs a `full` token that is not restricted to repositories; anything else is
`403 insufficient_scope` (exit `4`). A repository-restricted token gets `403
repository_not_allowed` (exit `6`) from `project start` for a repository it may not reach.

```bash
# Local project, bootstrap starts right away
shepherd project create recipe-box --idea "A recipe manager with tags and search"

# Private GitHub repo in the acme org, created now, started later
shepherd project create billing-ui --remote --owner acme --no-start
shepherd project start billing-ui --idea "Invoices and payment status for acme customers"

# Python project from a PRD directory (docs/prd/prd.md, docs/prd/api/endpoints.md) and a
# design file, as a public repo under your own account
shepherd project create todo-api --remote --public \
  --idea "A small todo REST API in Python, tested with pytest" \
  --prd ./prd --design ./design/tokens.json
shepherd wait TASK-12 --until pr --timeout 2h
```

### Work intake

A `--repo <path>` flag defaults to the current directory's main git checkout, as it does for `new`.

| Command                                  | Route                                                       | Scope    |
| ---------------------------------------- | ----------------------------------------------------------- | -------- |
| `shepherd backlog`                       | `GET /api/backlog`                                          | `full`   |
| `shepherd issues [--repo]`               | `GET /api/issues?repo=`                                     | `full`   |
| `shepherd drain status`                  | `GET /api/drain`                                            | `full`   |
| `shepherd drain queue [--repo]`          | `GET /api/drain/queue?repo=`                                | `full`   |
| `shepherd drain start\|stop [--repo]`    | `PUT /api/repo-config?repo=` (`autoDrainEnabled`)           | `full`   |
| `shepherd up-next list`                  | `POST /api/up-next/refresh`, then `GET /api/up-next?peek=1` | `full`   |
| `shepherd up-next start <item>… [flags]` | same, then `POST /api/up-next/start`                        | `full`   |
| `shepherd held list`                     | `GET /api/held`                                             | `submit` |
| `shepherd held spawn <id> [--provider]`  | `POST /api/held/:id/spawn`                                  | `submit` |
| `shepherd held discard <id>`             | `DELETE /api/held/:id`                                      | `submit` |

`backlog` hides repos hidden in the UI from its table. Its JSON carries every repo with a `hidden`
flag. `drain start` and `drain stop` flip the repo's auto-drain setting, the same one the UI
toggles.

`up-next` opens `/events` before asking the server to recompute the queue. After an
`upnext:changed` signal, it reads `GET /api/up-next?peek=1` and prints that snapshot. This
cache-only read does not trigger another recomputation. Older servers can still send a legacy
`upnext:snapshot` frame directly. The recompute lists every repo on its forge, so it can take a
while; the CLI waits up to 90 s and then exits `1`.

`up-next start` takes items as `<repo>#<number>`, where `<repo>` is the slug (`owner/repo`), the
repo name or its label. A bare `<number>` works when only one queued item has it. An unknown or
ambiguous item exits `2` and names the candidates. `--provider <claude|codex>`, `--model` and
`--effort` override the defaults; `--model` and `--effort` need `--provider`. A start that fails
for every item exits `8` and names each failure.

### Reviews and merge

| Command                                                                       | Route                                             | Scope    |
| ----------------------------------------------------------------------------- | ------------------------------------------------- | -------- |
| `shepherd review-pr <session>`                                                | `POST /api/sessions/:id/review-pr`                | `full`   |
| `shepherd review-plan <session>`                                              | `POST /api/sessions/:id/review-plan`              | `full`   |
| `shepherd merge <session> [--method] [--keep-branch] [--takeover]`            | `POST /api/sessions/:id/git/merge`                | `full`   |
| `shepherd train status`                                                       | `GET /api/automerge`                              | `full`   |
| `shepherd train start\|stop [--repo]`                                         | `PUT /api/repo-config?repo=` (`autoMergeEnabled`) | `full`   |
| `shepherd train set <session> on\|off\|default`                               | `PUT /api/sessions/:id/automerge`                 | `full`   |
| `shepherd merge-pr <number> [--repo] [--method] [--keep-branch] [--takeover]` | `POST /api/prs/merge`                             | `full`   |
| `shepherd train launch [<number>…] [--repo] [--base]`                         | `POST /api/sessions`                              | `submit` |

`review-pr` and `review-plan` start the critic or the plan review now and print what the server
did, for example `started` or `running`.

`merge --method <merge|squash|rebase>` picks the merge method; the forge default applies without
it. `--keep-branch` keeps the head branch. When someone else is responsible for the pull request,
the server refuses the merge and the CLI exits `6` and suggests `--takeover`. `--takeover` confirms
the takeover with the PR state the server has cached (head commit, target branch and who is
responsible), and the server refuses again if any of it changed.

`merge-pr` merges a repo's pull request by number, with or without a session, like **Merge** in
the backlog's PR panel. `--method` and `--keep-branch` work as for `merge`. `--takeover` has no
cached state to echo, so it sends the merge unconfirmed first. When the server refuses because
someone else is responsible, the CLI echoes the PR state from that refusal and retries once; the
server rechecks every field, and a second refusal is final.

`train` is the full-auto merge train. `train start` and `train stop` flip the repo's setting.
Like the UI toggle, `train start` also turns off the repo's draft mode, because the two can't both
be on. `train set` overrides the train for one session, and `default` goes back to the repo setting.

`train launch` spawns a merge-train agent session, like **Merge train** in the Herd or the PR
panel: it reviews the PRs, proposes a merge order and waits for your approval before merging.
Without numbers it takes every PR flagged ready to merge whose review isn't running. `--repo`
narrows them to one repo; without it the CLI picks the repo with the most ready PRs and warns on
stderr about the ones it left out. No ready PR exits `6`. With numbers it runs over exactly those
PRs in `--repo` (default: the current directory's main git checkout). The session skips the plan gate
and autopilot and bypasses the usage hold. `--base` defaults to `main`.

```bash
shepherd up-next list
shepherd up-next start owner/repo#42 --provider claude
shepherd merge TASK-07 --method squash
shepherd merge-pr 1234 --repo ~/Work/my-repo
shepherd train launch --repo ~/Work/my-repo
```

### Epics

`<parent>` is the epic's parent issue number. `--repo` defaults to the current directory's main
git checkout.

| Command                                                                    | Route                                       | Scope  |
| -------------------------------------------------------------------------- | ------------------------------------------- | ------ |
| `shepherd epics list [--repo]`                                             | `GET /api/epics?repo=`                      | `full` |
| `shepherd epics show <parent> [--repo]`                                    | `GET /api/epic?repo=&parent=`               | `full` |
| `shepherd epics start <parent> [--mode] [--provider] [--model] [--effort]` | `PUT /api/epic?repo=&parent=`               | `full` |
| `shepherd epics pause\|stop <parent> [--repo]`                             | `PUT /api/epic?repo=&parent=`               | `full` |
| `shepherd epics approve-next <parent> [--repo]`                            | `POST /api/epic/approve-next?repo=&parent=` | `full` |

`epics show` prints the epic's run settings, its warnings and one row per child with its state,
blockers, PR and session. `start` sets the run to running and, when given, its mode
(`auto|attended`), coding agent, model and effort; `pause` and `stop` set it to paused or idle,
like the epic panel's buttons. `approve-next` approves the next child spawn of an attended epic.
The server keeps one epic run per repo, so `pause`, `stop` and `approve-next` first read the
epic and exit `6` unless its own run is in the right state: running for `pause`, running or paused
for `stop`, running and attended for `approve-next`.
A server without the drain answers `503`, so these exit `8`.

### Schedules

A schedule runs a prompt or `/skill` as a fresh session in one repo, on chosen weekdays at
**server-local** times.

| Command                                     | Route                         | Scope  |
| ------------------------------------------- | ----------------------------- | ------ |
| `shepherd schedule ls [--repo]`             | `GET /api/schedules?repo=`    | `full` |
| `shepherd schedule add [flags] <prompt\|->` | `POST /api/schedules`         | `full` |
| `shepherd schedule run <schedule> [--repo]` | `POST /api/schedules/:id/run` | `full` |

`schedule ls` (also `schedule list`) lists every repo's schedules, or one repo's with `--repo`,
with the cadence, whether each is on, its next firing and its last run.

Flags for `schedule add`:

- `--name <name>` (required): 1–80 characters.
- `--at <HH:MM>` (required, repeatable, up to 12): a server-local time to fire at.
- `--days <days>`: comma-separated `mon`…`sun`, `weekdays`, `weekends` or `daily` (the default),
  e.g. `--days mon,wed,fri`.
- `--repo <path>`: defaults to the current directory's main git checkout, as for `new`.
- `--disabled`: create it switched off.
- `--provider`, `--model`, `--effort`, `--autopilot`, `--plan-gate`, `--base <branch>`: launch
  options for every firing, as for `new`. Omitted, they resolve when the schedule fires: the
  server's defaults, attended (no autopilot), the repo's plan-gate setting and its default branch.

A malformed `--at` or `--days` exits `2` before anything is sent. Slots already past when you add
a schedule never fire.

`schedule run` fires a schedule now, even a disabled one. `<schedule>` is its id, or its exact
name when that names one schedule (`--repo` narrows the lookup); an unknown name exits `5` and a
name several schedules share exits `2`. It prints the run, then exits `0` when the run spawned a
session or was held by the usage hold, `6` when it was skipped (its previous run is still open)
and `1` when the launch failed; the reason is on stderr.

```bash
shepherd schedule add --repo ~/Work/my-repo --name triage --days weekdays --at 09:00 /triage-feedback
shepherd schedule run triage
```

### Heavy-check slot

```sh
shepherd slot run -- cargo clippy        # one shell string, or the words after `--`
```

Runs the command through the host-wide heavy-check slot (#3181), the same way the tool guard does
for Claude sessions: Shepherd grants the slot before the command starts, the command runs with the
slot bound to its processes, and the slot frees once they are gone. If the slot is taken, nothing
runs: the place and estimate are printed to stderr and the exit code is **75**. Otherwise the exit
code is the command's own (128 + signal when it was killed). If the server cannot be reached or
answers with an error, the command runs unmanaged with a one-line note.

On a Linux host with agent scopes the command runs in its own memory-limited systemd scope
(`shepherd-heavy-<job>.scope`, #3784): it starts behind a gate until Shepherd has moved it into the
scope (if that fails, it runs without the limit). A run that goes over **Settings → Resources →
Memory per heavy run** is stopped as a whole, and a note on stderr says so — the exit code is then
not a test result. Only Shepherd's local host can scope: against a remote server the command runs
without a scope.

- **In a session** (`SHEPHERD_SESSION_ID`, `SHEPHERD_AGENT_API_URL` and
  `SHEPHERD_INGRESS_HEADER_FILE` set — also inside a sandbox membrane) it uses the session's own
  ingress key; a session that has to wait is steered when it is its turn.
- **In an operator terminal** it uses your token (`full` scope). A terminal cannot be steered, so a
  command that would have to wait is not queued: run it again later.

Codex sessions get the same behaviour without typing `slot run`: Shepherd puts PATH shims for
`bun`, `npm`, `cargo`, `vitest`, `tsc` and the like in front of the tools, and they route only
what the tool guard calls heavy. Direct paths (`./node_modules/.bin/vitest`) and shells that reset
`PATH` bypass them.

### Settings and diagnostics

| Command                                           | Route                            | Scope  |
| ------------------------------------------------- | -------------------------------- | ------ |
| `shepherd settings`                               | `GET /api/settings`              | `full` |
| `shepherd settings set <key> <value\|->`          | `PATCH /api/settings`            | `full` |
| `shepherd repo-config [--repo]`                   | `GET /api/repo-config?repo=`     | `full` |
| `shepherd repo-config set <key> <value> [--repo]` | `PUT /api/repo-config?repo=`     | `full` |
| `shepherd diagnose [--refresh]`                   | `GET /api/diagnostics`           | `full` |
| `shepherd diagnose fix <check>`                   | `POST /api/diagnostics/fix`      | `full` |
| `shepherd diagnose accept <check>`                | `POST /api/diagnostics/accept`   | `full` |
| `shepherd diagnose unaccept <check>`              | `POST /api/diagnostics/unaccept` | `full` |

`settings` and `repo-config` print one row per key. Use the key names they print with `set`.
`set` changes one key per call. The value is read as a JSON literal first (`true`, `80`,
`["a.com"]`) and as plain text when it isn't one, so `shepherd settings set defaultModel opus`
needs no quotes. The CLI checks the key and the value's type before sending anything; an unknown
key or a value of the wrong type exits `2`. The validated value is sent as written, so `null` and
`[]` reach the server, which reads them as "clear": `repo-config set egressExtraHosts '[]'`
removes every extra egress host. `repo-config set browserAllowedHosts '["accounts.example.com"]'`
sets the Browser Origin Allowlist an autonomous session's Shared Browser attach may reach.
`pluginAllowlist` and `skillAllowlist` are the exception to "`null` and `[]` both clear": `null`
lifts the limit, `[]` switches every plugin or personal skill off for the repo, and
`repo-config set pluginAllowlist '["context7@claude-plugins-official"]'` keeps only that plugin.

`anthropicApiKey` is only read from stdin, so the key stays out of your shell history and the
process list. A value on the command line exits `2`, and so does empty stdin, because the server
would read a blank key as "clear". `shepherd settings set anthropicApiKey null` clears it. The line
the CLI prints comes from the server's `hasApiKey`, not from what was sent:

```bash
shepherd settings set anthropicApiKey - < ~/.secrets/anthropic-key
```

`diagnose` prints each environment check with its state, its hint key and, when the check has
one, the fix the server can run. It exits `0` whatever the checks say; read `overall` in the JSON
to branch on it. `--refresh` probes again instead of answering from the cached snapshot.
`diagnose fix <check>` runs that check's fix on the server host, then prints the check as it
stands after a fresh probe. An unknown check, or one without a fix, exits `6`; a fix that fails on
the server exits `8`.
`diagnose accept <check>` marks a warning or error check as accepted: its state stays as it is,
the table shows it as `<state> (accepted)`, and it no longer counts toward `overall`. Nothing on
the host changes. The acceptance holds only while the check reports the same hint; a different
cause shows the check again, and an acceptance is dropped once the check reports `ok`. An unknown
check exits `5`, an `ok` or `optional` check exits `6`. `diagnose unaccept <check>` revokes it.

```bash
shepherd settings set usageHoldPct 80
shepherd repo-config set maxAuto 3 --repo ~/Work/my-repo
shepherd --json diagnose | jq -r '.checks[] | select(.state != "ok") | .id'
```
