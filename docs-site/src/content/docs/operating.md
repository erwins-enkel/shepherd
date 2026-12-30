---
title: Operating Shepherd
description: Run Shepherd as a systemd service, expose it over Tailscale, and deploy code changes.
---

## Run as a systemd user service

Shepherd runs as a **systemd user service** — as your own user, so it keeps your
`claude` subscription login, `~/Work`, and herdr. The installer sets this up on
Linux. It binds to **loopback only** (`SHEPHERD_HOST=127.0.0.1`).

```bash
systemctl --user status shepherd     # check it
systemctl --user restart shepherd    # restart it
```

The unit runs straight from the working tree, so **whatever is checked out is what
runs**.

### Restart from the UI

You don't need a shell to restart: **Settings → Session → Restart Shepherd → Restart…**
(searching "restart" in Settings jumps there). The page reloads by itself once Shepherd
answers again, usually within a few seconds. Agent sessions keep running — they live in
herdr, not in Shepherd.

Tick **Also restart the herdr daemon** in the confirm dialog to restart herdr too. herdr
goes first, via `herdr server live-handoff`: its panes move to a fresh server, so sessions
survive and attached terminals reconnect briefly. If the handoff fails, the old herdr server
keeps running and Shepherd restarts anyway.

The same dialog opens from the plugin banner (**Restart Shepherd to apply your changes**)
after a plugin update or uninstall.

Under the hood this is `POST /api/restart` with `{ "herdr": true | false }`, answered `202`
once launched. The restart runs in a detached transient unit, so its output lands in
`journalctl --user -u shepherd-restart`.

The button only works on the systemd unit itself. A Shepherd started from a terminal or a
dev worktree answers `not_systemd` — on purpose, so a dev UI can never bounce the production
instance; restart that one by hand. A second click within a minute answers
`already_restarting`.

**Continue with…** changes the CLI/model of one task while keeping its session, branch,
worktree and uncommitted changes. It starts a new provider conversation and shares a bounded,
redacted working context: decisions with their sources, plan and approval status, queue progress,
open questions and the next evidenced action. It needs no new summary from a failed provider.
The session's context disclosure names the source/target and any missing or truncated evidence.
An unanswered question stays open; an agent's claim does not become operator approval. Tests
without a recorded historical result and worktree fingerprint have unknown validity.

**Summarize and wait** reads that same context, replies with a short summary and waits. It does
not authorize implementation. A deliberate **Restart/relaunch** remains a separate new-session
action. Moving to another computer uses the existing machine-transfer workflow instead.

During a CLI handoff Shepherd stops the source before delivering a working task to the target.
Automatic work waits until the target transcript shows the handoff message. If delivery is
uncertain, Shepherd keeps the handoff paused instead of sending the task twice. Check the
session's handoff status and terminal before intervening. A failed attempt before task delivery
can be retried as a new Continue action; a transport retry keeps the same request identity.
Earlier evidence remains available through the authenticated, session-scoped handoff readback.
The fixed limits are 16 MiB of transcript input, 256 KiB per saved handoff and 48 KiB of prompt
context; omitted evidence is explicitly marked. Pattern redaction is best effort, so choose the
target provider with the same care as when sharing the task itself. No automatic commit, push,
stash or reset occurs during an in-place CLI change.

### If the HUD freezes

HTTP, the web terminal and all background work share **one event loop**. If code ever spins
on it, the whole HUD stops responding — and `systemctl --user restart` hangs for its full
90 s stop timeout, because a frozen loop never runs its shutdown handler.

The unit arms a **watchdog** for this. A separate thread pings systemd only while the loop
is still turning:

- **After 10 s frozen** it writes a stall report to `~/.shepherd/shepherd.log`: the requests
  and timers that were in flight, and what finished just before, with timestamps.
- **After `WatchdogSec` (60 s)** without a ping, systemd kills and restarts the service.

```bash
grep -a 'loop-watchdog' ~/.shepherd/shepherd.log | tail -20   # the stall report
journalctl --user -u shepherd | grep -i watchdog               # the restart itself
```

The in-flight entry that started just before the stall is the prime suspect — attach the
report when you file an issue. A later `event loop recovered after …` line means the block
was long but finite, and the service was never restarted. An install from before the
watchdog picks it up on the next `bun run update`.

## Expose it over the network

Reach Shepherd over the network by putting it behind a trusted proxy — e.g.
Tailscale:

```bash
tailscale serve --bg 7330    # → https://<host>.<tailnet>.ts.net proxies to 127.0.0.1:7330
```

A Tailscale-served HUD needs **no allowlist step**: at startup Shepherd folds
every host that `tailscale serve status` shows fronting its port into the CSRF
origin allowlist — the node's own tailnet name (a direct `tailscale serve`, as
above) as well as a Tailscale **Service** front (e.g. `svc:shepherd` →
`shepherd.ts.net`). Only a front that doesn't appear in `tailscale serve status`
— a non-Tailscale reverse proxy or custom-DNS name — still needs its hostname
added to `SHEPHERD_ALLOWED_HOSTS`.

Access control is layered: the network reach is gated by
**tailnet membership**, and the app itself is gated by a **single-operator
password**. The password is exchanged for an HMAC-signed session cookie that
covers every HTTP route plus the live `/events` and `/pty` WebSocket channels.
Set it with `SHEPHERD_PASSWORD`; if you leave it unset, Shepherd generates a
strong one on first boot and prints it to the log **once** (`systemctl --user
status shepherd` / `journalctl --user -u shepherd`) — change it by setting
`SHEPHERD_PASSWORD` in `~/.shepherd/env` and restarting. A changed password
rotates the cookie secret, so existing sessions are signed out (unless
`SHEPHERD_COOKIE_SECRET` pins the secret).

Per-deployment overrides (password, token, repo root, alternate hosts) go in
`~/.shepherd/env` (`KEY=value` lines), read by the unit if present. See
[Configuration](/reference/configuration/) for the full list.

The state dir (`~/.shepherd`, or the dir of `SHEPHERD_DB`) is owner-only: 0700, with
`shepherd.db` (+ SQLite side files) and `shepherd.log*` at 0600. The server tightens them at every
boot, the unit runs with `UMask=0077`, and `install.sh` / `bun run update` tighten an existing
install. A path that is a symlink or owned by another user is left alone with a warning.

## Connect another machine

Another Shepherd, for example the one on your MacBook, can run tasks you start
here: connect it under **Settings → Machines** with its tailnet address and a
Full access token created on it. The whole session then runs on that machine,
and its sessions show up in your herd. Setup for Linux and macOS, the trust
decision, the limits and an end-to-end checklist:
[Run tasks on another machine](/machines/).

## Deploy a code change

The unit runs from the working tree, so to deploy local changes in one shot
(install deps → build UI → restart → health check):

```bash
bun run update          # deploy the current working tree (warns if dirty / off main)
bun run update --pull   # fast-forward main from origin first (skip on a dev==prod box)
```

It is idempotent and safe to re-run — sessions survive the restart (herdr owns the
PTYs). It also refreshes the prebuilt `shepherd` CLI to the server's version (skipped
when already current or when `SHEPHERD_NO_CLI=1`; a missing binary only warns). UI-only changes don't strictly need it: a fresh `cd ui && bun run build` is
served on the next request, since the core reads `ui/build` from disk per request.

Every run, and every update started from the app, a token, the CLI or another machine, is recorded
with its origin. **Settings → Update** shows the last one; the rest stay in `shepherd.log` and for 60
days as `update_call` signals. An agent session is recognized by the `SHEPHERD_SESSION_ID` its
processes inherit. Socket attribution is Linux-only, and this is no security control, since a process
can drop the marker.

## Backups & restore

On Linux the installer/provision step also enables a **second** systemd user
timer — `shepherd-backup.timer` (`OnCalendar=hourly`) — that snapshots the SQLite
state DB out-of-process from the server (read-only `VACUUM INTO` → integrity check
→ gzip → atomic rename → GFS rotation). Snapshots land in `~/.shepherd/backups/`
by default (override `SHEPHERD_BACKUP_DIR`). Backups are owner-only: the backup dir is
kept at 0700 and every file in it at 0600, tightening files an older run left at 0644.

```bash
systemctl --user status shepherd-backup.timer   # check the timer
journalctl --user -u shepherd-backup             # per-run logs
deploy/shepherd-restore.sh                       # list snapshots, then restore one
deploy/shepherd-restore.sh <file>                # restore a specific shepherd-*.db.gz
```

The server's daily sweep also runs a read-only **staleness probe**: on a host
that's expected to back up, if the newest snapshot is missing or older than 3h it
logs a warning, records a durable `backup_stale` signal, and sends a best-effort
web-push alert. macOS / core-only hosts have no backup timer and stay silent. Full
details are in the
[backups runbook](https://github.com/erwins-enkel/shepherd/blob/main/docs/backups.md).

## Preview detection

Live previews depend on Shepherd being able to see the processes an agent starts.
How it looks depends on the host: on Linux it reads `/proc` live; on macOS it runs
a single `lsof` call per refresh and answers every probe from that short-lived
snapshot. On any other OS there is no backend at all.

The **Preview detection** row in Settings → Diagnose makes that visible instead of
leaving a preview that silently never appears. It **warns** when the backend can't
run on this host, when the OS isn't supported, and when the snapshot has gone stale
(the last inspection didn't finish in time, so previews may be delayed or missing);
it stays `ok` when detection works. It never escalates to an error — previews are a
convenience, so a broken one shouldn't turn the health pip red. If the check itself
can't complete, the row reports that it couldn't be verified rather than degrading
the pip. Starting a dev server from the UI on a connected machine whose detection
is dead or stale still starts it, but you get an alert pointing at that machine's
Diagnose instead of a "started" toast, because the preview can never bind.

Detection also backs sweeps that are more consequential than previews. When process
data is unknown, Shepherd **skips** rather than acting on it: session liveness stays
unreported (no husk/stranded verdict, no auto-revive) and the boot/daily worktree
reap is skipped — it logs `worktree reap skipped (live cwds unknown)` and still runs
the package-manager store reclaim, which doesn't depend on process data. Idle-stop
behaves the same way; see `SHEPHERD_PREVIEW_IDLE_STOP_MS` in
[Configuration](/reference/configuration/).

## Accepting a diagnostics check

Some Settings → Diagnose checks warn about something you have decided not to use — the
egress firewall for sandboxed sessions, for example. A warning or problem row has an
**Accept** button for that case. An accepted check:

- stops raising the Diagnose indicator on the gear / Menu tab and its menu entry;
- keeps its own state, shown as **Accepted · Warning** (or **· Problem**) — nothing on the
  host or in your security settings changes;
- comes back when the check reports a different cause, and the acceptance is dropped once the
  check reports OK, so a later recurrence shows again.

**Revoke** on the row undoes it. A line above the checks counts open and accepted ones. From
a terminal: `shepherd diagnose accept <check>` and `shepherd diagnose unaccept <check>`.

## Updating Codex

The **Codex update** badge and its Settings shortcut target the server serving the
current web app. To update a connected server, open **Settings → Machines** and
select **Check Codex update** on that machine. Confirm the target and version
in the dialog before starting. Each action updates one server. The separate
Shepherd update window deploys Shepherd itself.

The connected machine runs its own Codex installer. After it accepts the request,
check that machine again to see the installed version. Its update log is normally
`~/.shepherd/codex-update.log` on that server. Running Codex sessions keep their
version. New sessions use the updated version.

## Agent CLIs managed by mise

If `claude` or `codex` is managed by [mise](https://mise.jdx.dev), Shepherd works
_with_ that install instead of planting a second one beside it.

**Installing.** When a `claude`/`codex` check is red and `mise which <tool>` resolves,
the **Fix** button symlinks the mise binary into `~/.local/bin` rather than running the
vendor installer. mise exposes tools through a shims dir that isn't on the systemd
unit's `PATH`, and `mise activate` only runs in interactive shells — so the binary
existed, it was just unreachable. `~/.local/bin` **is** on the unit's `PATH`. Hosts
without mise, and tools mise doesn't manage, get the vendor installer exactly as before.

**Updating.** When mise owns the `codex` on `PATH` — a shim, an install path, or a
symlink resolving to one — the codex update runs `mise upgrade codex` and **nothing
else**. `mise upgrade` respects the version request in your mise config, so a pinned
codex won't advance; Shepherd then reports the update as not converged and points you at
`mise use -g codex@latest` rather than falling back to `codex update` or `npm install -g`,
either of which would install a second codex shadowing the mise-managed one.

Claude Code has no Shepherd-side updater (it self-updates), so a mise-managed `claude` is
upgraded by you: `mise upgrade claude`.

### The Claude Code install row

Claude Code self-updates by writing a **native** install into `~/.local/share/claude/versions`
and repointing `~/.local/bin/claude` at it. On a host where mise also manages `claude`, that
native copy **shadows** the mise-managed one: the two drift apart, and `mise upgrade claude`
then moves only the install nothing runs.

Two things happen on a host where mise owns the `claude` Shepherd spawns:

- Shepherd sets `DISABLE_AUTOUPDATER=1` on agent spawns, so Claude Code stops re-planting the
  native copy. `mise upgrade claude` is the update path from then on. This only applies when
  mise really does own what runs — a host without mise keeps self-updating exactly as before,
  so nothing gets stranded on an old build.
- The **claude install** row in Settings → Diagnose reports the state. It **warns** when the
  `claude` on `PATH` and the one mise manages report different versions (naming both, so you can
  see which one Shepherd actually spawns); when the versions agree but what runs is still the
  native copy, which mise can't advance, so the two will drift again; and when mise really does
  own what runs but a leftover native tree is sitting on disk — those builds are several hundred
  MB each. The row is never `ok` unless the pin is in effect, so it can't claim a pin that
  wasn't applied — though the reverse doesn't hold: the leftover-tree warning is a pinned state
  too, since mise does own what runs there and it's only the old files that need clearing.

Ownership is decided by comparing what `claude --version` reports against the mise-managed
binary's own `--version`, not by inspecting paths — so a shim, a `~/.local/bin` symlink and a
launcher script that `exec`s `mise x claude` all read correctly.

The row has no **Fix** button by design: repointing `~/.local/bin/claude` would clobber a
launcher script you may have put there on purpose, and deleting a several-hundred-MB install
tree is your call, not Shepherd's. On a host where mise doesn't manage `claude` the row is
absent entirely.

### Claude Code version and model support

Claude Code validates `--model` against a model catalog **compiled into the binary**. Picking a
model newer than the installed CLI is not a slow failure or a quiet downgrade — every spawn dies
with a `400` naming the version it needs:

```
API Error: 400 Claude Code 2.1.277 does not support this model;
           version 2.1.280 or newer is required.
```

The **claude model support** row in Settings → Diagnose warns before that happens: when a model
you have configured — as the global default, a repo default, a per-role model, or on a live epic
run — needs a newer Claude Code than the one on `PATH`, the row names the model, the version
required and the version running. It stays silent otherwise, including when `claude --version`
can't be read: Shepherd would rather say nothing than guess at a version it never established.

Like the install row above it, this one has no **Fix** button — updating your Claude Code is your
call. On a mise-managed host that's `mise upgrade claude`; otherwise `claude update`. Currently
these models carry a floor: `claude-opus-5-5` (and its `[1m]` variant) at 2.1.280,
`claude-sonnet-5-5` (and its `[1m]` variant) at 2.1.284, `claude-fable-5-2` and
`claude-mythos-5-2` at 2.1.321, and `claude-opus-5-6` and `claude-sonnet-5-6` (and their `[1m]`
variants) at 2.1.354. Sonnet 5.5 is a softer case: an older CLI doesn't reject it but runs it as an
unrecognized model, with auto-compact capping the context at 200k tokens. Claude Code 2.1.353 also
runs the 5.6 models as unrecognized instead of rejecting them.

The **(latest)** entries in the model pickers have no floor, because your Claude Code decides what
they mean: from 2.1.354 on, Opus (latest) runs Opus 5.6 and Sonnet (latest) runs Sonnet 5.6, while
2.1.353 still picks 5.5 for both. Update Claude Code to move them forward.

Claude Mythos (`claude-mythos-5-2`, and the older `claude-mythos-5-1`) is a different kind of
limit: not every Claude account can use it. Shepherd reads which models your logged-in account has
from Claude Code's own cache of that account's model list, and offers Mythos in the model pickers
only when the account has it. Each Mythos version is granted separately, so a task, a saved
default or a role that asks for a version your account doesn't have is refused with
`model_unavailable` instead of starting. In API-key mode Mythos is always hidden.

When a newer pin replaces an older one (Fable 5.2 and Mythos 5.2 replaced the 5.1 pins), the
pickers stop offering the old one. A default, repo setting or task already saved on it keeps
working and stays selected until you change it.

### Transient API errors

A Claude turn can end on a transient API error instead of a real stop — `API Error: Connection
lost mid-response…` or `API Error: 529 Overloaded…` once Claude Code's own retries run out. The
agent then sits idle. Shepherd spots that error as the last message of the transcript and types
a "continue where you left off" message for you, in every Claude session, attended or autopilot (except the Operator Assistant's own chat):
after 20 seconds, then 60, then 180 if the error keeps coming back. After the third failed retry
it stops and flags the session **halted on an error**. A turn that ends normally resets the count.
Autopilot holds off while a retry is pending, and takes over as usual if the retry is called off.
Login, usage-limit and other API errors are left to their own handling. Pending retries don't
survive a Shepherd restart.

## Agent launch inside the sandbox

Shepherd's startup self-test proves that **bubblewrap can build a sandbox** on this
host — it runs `node` and `git` through the real membrane. It deliberately does not
launch the agent binary, because a `null` verdict there means "run unconfined", and
folding a launcher fault into it would silently strip the sandbox from exactly the
hosts that can sandbox.

A separate check answers the other question: does `claude` / `codex` actually
**start** inside the membrane? A version manager that rebuilds its shims directory
against a read-only bind, for instance, exits non-zero at launch — so every confined
helper (plan reviewer, PR critic, doc agent, maintain diagnosis, standalone critic) died at launch,
waited out its whole timeout and reported no verdict, while the sandbox row stayed
green.

The **Agent launch in sandbox** row in Settings → Diagnose reports it, and a `broken`
verdict also **blocks**: a wrapped helper spawn is refused up front with a stated
reason instead of hanging to its timeout — per binary, so a broken `codex` doesn't
stop `claude` roles. It is fail-open: only a **non-zero exit** counts as broken; a
probe that throws or times out is reported as un-inspectable and spawns proceed.
The launcher's own output holds host paths, so it goes to Shepherd's log rather than
into the row.

The row is guidance-only — no **Fix** button, because the repair is host-side
toolchain surgery (which manager owns the binary, which path it rewrites). It is
absent on a host with no sandbox backend (nothing is wrapped) and for an agent CLI
that isn't on `PATH` (the `claude` / `codex` rows already say so). Hitting **Re-run**
probes fresh rather than reading a cached verdict, and the refusal path reads the
same result — so a repaired host un-blocks its confined helpers as soon as the row
goes green.

## Host tuning — tmpfs inodes

Shepherd keeps spawned agents' Node compile cache **off** the `/tmp` tmpfs and runs
an inode-guard sweep on **startup + daily** that, once `/tmp` inode use crosses a
threshold, drops the compile cache and stale regenerable tool caches (but never a
live session's scratch). As a host-level belt on long-uptime hosts, raise `/tmp`'s
`nr_inodes` in `/etc/fstab`:

```text
tmpfs /tmp tmpfs nr_inodes=4194304 0 0
```

The relevant override env vars (`SHEPHERD_NODE_COMPILE_CACHE`,
`SHEPHERD_TMP_INODE_PCT`, `SHEPHERD_TMP_ENTRY_LIMIT`, `SHEPHERD_TMP_STALE_HOURS`,
`SHEPHERD_TMP_ORPHAN_DAYS`, `SHEPHERD_TMP_SWEEP_DIR`) are listed in [Configuration](/reference/configuration/).

The **Temp filesystem inodes** row in Settings → Diagnose surfaces this live: it warns
at `SHEPHERD_TMP_INODE_PCT` (the same threshold that gates the sweep) and errors at 95% by
default. The bands stay ordered: if you raise the knob above 95 the error band rises with it, so
the row never alarms below the line you set.

Not every filesystem has an inode ceiling to express as a percentage — btrfs, XFS and ZFS allocate
inodes on demand and report a total of zero. There the sweep and the row both fall back
to counting how many leftover top-level entries have accumulated in each temp root, warning at
`SHEPHERD_TMP_ENTRY_LIMIT` and erroring at ten times it. Both signals are evaluated **per root**,
and the row reports the worst — a quiet `/tmp` can sit beside a disk-backed agent temp root that is
filling steadily, and one reading would hide the other. "Worst" is ranked by the state each root
would report, not by a raw ratio, because the two signals reach their warning band at different
fractions of their error band.

The row measures only the roots a sweep can **reclaim**. Session-scratch roots are excluded: their
contents belong to live sessions and cannot be removed by the row's Fix — so counting them would
pin the row at a warning that no action clears.

A live session's own scratch is still reclaimed, just not by the row: at teardown, and — for
whatever a teardown never got to (a crash, a restart, a removal path that predates the fix) — by a
reconcile that runs inside the same **boot + daily** sweep. It removes orphaned per-session scratch
and the scratch left behind by transient helper agents — both halves of the latter: the copy under
the agent's own temp root, and the helper's `mkdtemp` working directory sitting directly under the
helper temp root. It is fail-closed throughout: an entry is removed only on positive proof that it
is dead, every live worktree and every live helper `cwd` is kept, a directory that holds a `.git` is
refused outright (that is a worktree, and reaping those belongs to the worktree half), an unreadable
repo disqualifies its own entries, and anything unrecognised is left strictly alone. Where live
process data is unknown both helper rules are skipped entirely, the same stance as the worktree reap.
Each run logs what it removed (`[tmp-sweep] <phase>: scratch reconcile removed …`).

Newer Claude Code versions keep a session's scratchpad in `s/<12 digits>` under the agent temp root.
The number is a hash of the session id, so the reconcile can't tell whose a leftover was: it removes
**every** such dir that has been untouched for `SHEPHERD_TMP_STALE_HOURS` (24 h by default), any git
checkout in it included. That covers your own `claude` sessions once they have ended, so copy out
anything you want to keep. The dirs of running sessions stay, yours included, and so does any dir a
running process works in. When Shepherd can't tell which sessions are running, it removes none of
them. That is always the case on macOS, where these dirs are reclaimed only at teardown.

This matters because inode exhaustion is easy to misdiagnose — writes start failing with
"no space" errors while `df -h` still shows the volume mostly empty. `df -i` is what shows
the real cause.

Its **Fix** button runs the sweep immediately, ignoring the usage threshold. It reclaims
what Shepherd owns — the compile cache and stale tool caches — so the row can legitimately
stay non-OK right after you click it: the two largest consumers when an agent has run a
dependency install in the temp filesystem — a leftover git worktree and the forked
package-manager (pnpm) store it pinned — are **not** touched by the on-demand Fix button.
They are reclaimed by the background sweep that runs at boot and daily: abandoned agent
worktrees are reaped, then the forked pnpm store is **partially** reclaimed — under inode
pressure it unlinks the store content nothing still references and prunes the emptied bucket
dirs, while keeping content a surviving worktree still hardlinks. So a store that is still
partly pinned frees its unlinked fraction rather than nothing at all.

## Host tuning — resource guardrails

**Settings → DIAGNOSE** includes a **Host capacity** check. On a systemd-managed
host it **warns** when Shepherd's unit has no memory or CPU guardrails
(`MemoryMax` / `MemoryHigh` / `CPUQuota`), so a runaway fan-out of sessions can
starve the box. Add limits to the unit — or to a dedicated slice such as
`shepherd.slice` — before running many concurrent sessions.

On a **user-scoped** install the check covers **both** units: Shepherd's own unit
and `herdr.service`, which runs your agent sessions. herdr counts as bounded when
`herdr.service` has a limit **or** agents actually run in the shipped
`shepherd_agents.slice` (see below) and that slice has limits. It stays `ok` only when Shepherd is bounded _and_ herdr
is not positively unbounded, and it raises a distinct warning for the case where
Shepherd is bounded but herdr is not. A herdr that isn't a loaded user unit
(absent, masked, or system-scoped) can't be read, so it's excluded from the
verdict rather than reported as unbounded. The check also
**errors** when the kernel reports dangerous live memory/IO pressure (PSI), a cue
to pause or reduce active agent sessions until the host recovers. On non-systemd
or local dev hosts it stays quiet. Because sustained pressure is steady-state, the
background re-check is _not_ accelerated on this error — use the Diagnostics
**Re-run** button for an on-demand live reading.

### Agent sessions run in their own slice

On a provisioned Linux host, Shepherd starts every agent in its own systemd scope
under `shepherd_agents.slice`. The agent and every dev server, build and test it
starts count against that slice, **not** against `herdr.service`. When agents fill
memory, only they are throttled; the herdr daemon stays responsive.

`deploy/provision.ts` and `bun run update` install two files:

- `~/.config/systemd/user/shepherd_agents.slice` — `MemoryHigh=60%` and
  `MemoryMax=80%` of RAM, `TasksMax=16384`, shared by all agents together.
- `~/.config/systemd/user/herdr.service.d/99-shepherd.conf` — `TasksMax=16384`,
  `OOMPolicy=continue`, and an `ExecStopPost` that stops the slice.

What this means:

- **An OOM kill hits one process.** Each scope runs with `OOMPolicy=continue`: the
  kernel kills the offending process (a dev server, a test run), the session
  and herdr keep running.
- **Agents still die with herdr.** Stopping, restarting or crashing herdr stops
  the slice, as before.
- **Leftovers die with the agent.** Archiving a session stops its scope, and a
  boot + hourly sweep stops any scope whose agent process has ended. Dev servers,
  browsers and test runners the agent left behind go with it.
- **The update never restarts herdr for this.** Both files only need a
  `daemon-reload`; agents started before the update stay in `herdr.service`
  until they end.
- **Off elsewhere.** macOS, hosts without a systemd user manager, hosts
  missing either file, and systemd older than v253 (it rejects `OOMPolicy=` on
  scopes — e.g. Debian 12, Ubuntu 22.04) spawn agents exactly as before.
  Shepherd checks once at startup.

**Check that it's on.** Start a session, then:

```sh
systemd-cgls --user-unit shepherd_agents.slice
```

The agent's `claude` process should appear under a `run-*.scope` in
`shepherd_agents.slice`. If the slice is empty, agents still run in
`herdr.service`.

**Tune the limits** with a drop-in, which survives updates:

```sh
systemctl --user edit shepherd_agents.slice
```

**Turn it off** by deleting `shepherd_agents.slice`, then
`systemctl --user daemon-reload` and restart Shepherd.

:::caution[Remove old herdr memory limits]
Earlier setups limited `herdr.service` itself, for example with
`~/.config/systemd/user/herdr.service.d/20-resource-guardrails.conf` or a
`set-property` drop-in under `~/.config/systemd/user.control/herdr.service.d/`.
Only once the check above shows agents in `shepherd_agents.slice`: those limits
then only throttle the daemon. Remove their `MemoryHigh`, `MemoryMax`,
`CPUQuota`, `TasksMax` and `OOMPolicy` lines, then run
`systemctl --user daemon-reload`. While agents still run in `herdr.service`,
keep its memory limits. `99-shepherd.conf` already overrides
a lower `TasksMax` or `OOMPolicy=stop` from a drop-in that sorts before it.
:::

### Add a limit (one click)

On a user-scoped install with at least 6 GiB of RAM, the warning carries a **Fix**
button. It proposes a conservative, host-derived pair — `MemoryHigh` leaving
`clamp(15%, 2 GiB, 8 GiB)` of RAM headroom, `CPUQuota` leaving
`min(1 core, 15% of cores)` for the OS — and shows the exact values and units in a
confirm modal before anything is applied. Applying runs `systemctl --user
set-property` on **only** the units that are currently unbounded, so a limit you
set deliberately is never overwritten. Like the copy-paste command below, it is
live and persistent with no restart and no interrupted sessions.

It bounds each unit **on its own**; it does not create the shared cap across
Shepherd and herdr that a slice gives you — for that, use the slice setup below.

### Add a limit (copy-paste)

Shepherd installs as a **systemd user service** (`shepherd.service`), so you can
add a live, persistent guardrail without `sudo` or a restart. `set-property`
writes a drop-in under `~/.config/systemd/user.control/` and applies it
immediately:

```sh
# Tune the values to the host — e.g. MemoryHigh a few GB below total RAM,
# CPUQuota to leave headroom for the OS and other services. 300% = 3 cores.
systemctl --user set-property shepherd.service MemoryHigh=6G CPUQuota=300%
```

Setting **any** of `MemoryHigh`, `MemoryMax`, or `CPUQuota` on a unit marks that
unit bounded. `MemoryHigh` throttles and reclaims _before_ the harder `MemoryMax`
OOM-kill ceiling, so it's the safer first lever.

On a user-scoped install the command above is not enough on its own to clear the
**Host capacity** warning: agent sessions run under **herdr**, a _separate_ unit,
so a limit on `shepherd.service` alone bounds Shepherd but not the sessions that
actually consume the box. On a provisioned host the shipped
`shepherd_agents.slice` already bounds them. Without it, the check keeps warning
until herdr is bounded too. Repeat the `set-property` for it:

```sh
systemctl --user set-property herdr.service MemoryHigh=6G CPUQuota=300%
```

A limit on `herdr.service` also throttles the herdr daemon whenever the agents in
it reach the limit, so prefer the agents slice wherever it is available.

For a shared cap across Shepherd and herdr, put both units in one slice and
limit the slice instead. With the agents slice installed, this slice only holds
the two daemons:

```ini
# ~/.config/systemd/user/shepherd.slice
[Slice]
MemoryHigh=12G
CPUQuota=600%
```

```ini
# ~/.config/systemd/user/shepherd.service.d/slice.conf   (same for herdr.service)
[Service]
Slice=shepherd.slice
```

`Slice=` is assigned at unit load, not via `set-property`, so this pair needs a
reload + restart to take effect (the restart briefly drops the HUD):

```sh
systemctl --user daemon-reload
systemctl --user restart herdr.service shepherd.service
```

A **system**-level install (unit under `/etc/systemd/system/`) takes the same
properties via `sudo systemctl set-property …` or an equivalent drop-in there.

### herdr restarts and the task limit

When herdr starts, it restores every tab saved in `~/.config/herdr/session.json`
(or `sessions/<name>/session.json` when you set `HERDR_SESSION`) as a fresh shell.
Every agent process dies with the server, so a restarted herdr brings those tabs
back as empty shells. If the tabs include hundreds of leftover Shepherd helper
tabs (reviewers, the namer, the usage probe…), they all spawn at once.

To prevent that, `herdr.service` runs `deploy/herdr-prune-session.ts` before herdr
starts. It removes helper tabs from `session.json`, keeps a copy of the original as
`session.json.pre-prune`, and logs one `[herdr-prune]` line to the journal
(`journalctl --user -u herdr`). The script doesn't touch your own tabs or session
tabs. It makes no change when:

- the file's format isn't one it recognizes,
- a herdr server is still answering on the socket, or
- a process from a previous pane is still running.

If the script fails, herdr still starts.

The unit also sets `TasksMax=16384`. Every pane and its threads count against
herdr's task limit, and a low systemd default (2500 on some hosts) can make herdr
crash with `pthread_create: EAGAIN`. The `99-shepherd.conf` drop-in repeats the
value so a lower `TasksMax` from an earlier-sorting drop-in can't undercut it, and
`bun run update` warns if the effective value is still lower.

It also sets `LimitNOFILE=65536:524288`. Every pane holds open files, and at the
default soft limit of 1024 a burst of tabs can stop herdr's API with
`No file descriptors available`. A `herdr.service.d` drop-in of your own still
overrides this value.

## Heavy checks take turns

Tests, type checks and builds that agents start take turns through a host-wide
**check slot** ([#3181](https://github.com/erwins-enkel/shepherd/issues/3181)).
Each of those runners already uses every core on its own, so running them one
after another costs little throughput. Running several at once is what filled
memory and swap until the host stalled.

**How a check gets the slot**

1. **Recognition.** For Claude sessions, the `PreToolUse` tool guard rewrites a
   heavy command to `node scripts/heavy-slot.mjs -- '<command>'`. Codex sessions
   have no such hook, so they get PATH shims for `bun`, `cargo`, `vitest` and
   similar tools (`scripts/slot-shim.mjs`), which use the same detection.
   - The built-in list covers `vitest`, `jest`, `playwright test`,
     `svelte-check`, `tsc`, `bun test`, `cargo build|check|clippy|test` and
     `swift build|test`.
   - It also catches package scripts and shell scripts that run one of these.
   - A repo's `scripts/check.sh` always counts as heavy, whatever it runs. It is
     the check the [stop gate](#stop-gate) falls back to.
   - A `git push` counts as heavy when the repo's pre-push hook runs a heavy
     check. Shepherd reads the hook git would run, including husky's. A push with
     `--no-verify`, or with a hook Shepherd can't read, runs unchanged. In a Codex
     session the checks the hook starts ask for the slot, not the push itself.
   - A line that mentions `gh` together with a merge or review is never
     rewritten, so permission deny rules still see it as typed. The same goes for
     a line that holds every word of a `Bash` deny or ask rule in the project's, your
     own or managed Claude settings: it runs without waiting for the slot.
   - Edit the list under **Settings → Resources → Counts as heavy**.

   Anything not recognized runs unchanged.

2. **Asking first.** The runner asks Shepherd for the slot **before** the
   command starts.
   - If a slot is free, the command runs as usual.
   - If not, what happens depends on **When waiting** in Settings → Resources.
     By default the command does **not** run: the agent gets its place in line
     and an estimated wait (exit code 75), plus which sessions hold the slot,
     with their commands and for how long. Nothing runs by itself later: the
     agent keeps working, Shepherd messages it when it's its turn, and the
     agent then reruns the command. The slot is held for it for five minutes.
   - The whole command line counts as one check. If any part of it is heavy,
     none of it runs, not even the light parts before it, and the message says
     so.
   - The strip and host popover show a waiting check as **Not run yet**.
   - Shepherd passes over a waiting session that has a prompt on screen, since
     its message would land in the prompt. The next session in line gets the
     slot; the skipped one keeps its place and gets the next free slot once the
     prompt is gone.
   - **Block for a limited time** instead makes the command wait up to the set
     number of minutes before falling back to that message.
3. **Bound to the processes.** A slot stays taken until every process the
   check started has exited, not just the command. Shepherd finds them by the
   `SHEPHERD_HEAVY_JOB` variable they inherit (on macOS, by process group plus
   detached children). If a browser or worker is left behind, the slot stays
   taken for at most 15 minutes after the command ended. The strip and host
   popover show such a holder as **leftover processes** instead of running.
   **Release** in the host popover frees it sooner, without stopping anything.
   - A process whose environment the system won't show doesn't count, the
     same as on Linux. macOS 27 hides it for most processes, so there a dead
     process group with no marked process in sight counts as finished.
   - A check whose runner stops reporting is freed once Shepherd has seen no
     sign of it for 10 minutes.
4. **Pressure brake.** No new check starts while the host is short on memory.
   - On Linux the brake reads `MemAvailable` and memory PSI `full avg10`.
   - On macOS it reads the system's memory-pressure level.
   - It lets go only after the readings have stayed under the limits for the
     hold time.
   - The limits are in Settings → Resources → **Pressure brake**.
5. **New sessions wait too.** While the brake holds, new agent sessions don't
   start either: New Task, `shepherd new`, schedules, Up Next starts, held tasks
   due for release and the auto-drain queue up instead.
   - Once the brake lets go they start in the order they arrived, one at a
     time, at least 30 seconds apart. Each start is let through only after a
     fresh memory reading.
   - A held task waits with the reason _memory pressure_. The drain shows
     _Paused: memory pressure_.
   - **Spawn now** on a held task starts it at once.
   - The master switch in Settings → Resources turns this off together with
     the slot.
   - To hold a task back yourself, press **Queue** in Next, or choose **When
     there's room** under **When** in New Task. It starts once fewer agents are
     working than **Working agents before queued tasks wait** in Settings →
     Resources allows. This works with the master switch off, too. **After a
     task merges**, also under **When**, waits for another task's PR instead.
6. **Own memory limit (Linux).** On a host with agent scopes (see [Agent sessions run in their own slice](#agent-sessions-run-in-their-own-slice)), each
   check runs in its own systemd scope,
   `shepherd-heavy-<job>.scope` under `shepherd_agents-heavy.slice`
   ([#3555](https://github.com/erwins-enkel/shepherd/issues/3555)).
   - The scope has a hard `MemoryMax` and `MemorySwapMax=0`. A check that
     goes over its limit is stopped as a whole (`OOMPolicy=stop`), so no
     browsers or workers are left behind. herdr, the agent itself and other
     sessions keep running.
   - The agent is told the check hit its memory limit, so it doesn't read
     the exit code as a test failure.
   - The limit is **Memory per heavy run** in Settings → Resources. The
     default is a quarter of RAM, at least 4 GiB and at most 16 GiB.
   - The slice sits inside `shepherd_agents.slice`, so heavy checks count
     toward the agents' limits and stop with herdr.
   - The runner holds the command until Shepherd has moved it into the scope.
     If that fails, the check runs without its own limit.
   - `shepherd slot run` gets the same scope, from a session and from an
     operator terminal
     ([#3784](https://github.com/erwins-enkel/shepherd/issues/3784)). A
     terminal run stops with herdr too, and prints the memory-limit note
     itself.
   - macOS and hosts without agent scopes run checks without a scope of
     their own.

**Where you see it**

- The **check-slot chip** in the top bar shows slots held and waiting, plus
  RAM. It opens the host popover: who holds and who waits, pressure readings,
  memory by origin, and the last check results tied to the revision they ran
  on.
- The herd panel shows a check-slot strip; on a phone it docks above the
  action bar. Its brake line counts the new sessions waiting to start, and the
  host popover lists them in start order under **Waiting starts**.
- Each session card's now-line shows its own part:
  - **▤ Checking**, with command, time and memory;
  - **◔ Waiting for check slot · Place n**, with the memory-pressure reason
    when the brake holds it.
    A mirrored session's line names the machine whose slot it holds or waits for.
    Session cards in the Mac app show the same line for that host's slot.
- **With machines connected**, the chip has a segment and the strip a lane for
  each machine with work, and the host popover a section per machine. A braking
  machine turns the chip red. An unreachable machine keeps its last known queue,
  marked **Unreachable · as of** the time it was read. **Release** works only on
  this Shepherd's own slot.
- **Settings → Machines** shows each connected machine's slot.
- Autopilot leaves a waiting session alone. It isn't your turn either: a waiting
  session stays out of **Ready** and sends no finished or ready push.

**Defaults and switches.** With no configuration the slot count comes from the
hardware: one slot per 6 cores _and_ 32 GiB of RAM, never fewer than one, so a
12-core / 64 GiB host gets two and a 16-core / 30 GiB host one. **Settings →
Resources** changes the master switch, slot count, wait behaviour, heavy list
and brake at runtime. A change applies to the next start; running jobs keep
running. `SHEPHERD_HEAVY_SLOT` and `SHEPHERD_HEAVY_SLOTS` set the defaults those
settings fall back to.

From an operator terminal, `shepherd slot run -- <command>` takes a free slot
the same way. If none is free, it prints the place and estimate and exits 75
without queuing.

**Limits.**

- Commands the detection doesn't recognize run unmanaged.
- If the server can't be reached, the runner runs the command unmanaged rather
  than blocking the agent.
- A sandboxed session spawned before the update can't see the runner until it
  is respawned.

## Stop gate

Before an autopilot Claude session ends a turn, Shepherd runs the repo's check
in the session's worktree and hands any failure back to the agent, which keeps
working ([#4583](https://github.com/erwins-enkel/shepherd/issues/4583)).

**Which check.** Set it per repo under **Repo settings → Start & flow → Stop gate
check**. Leave it empty and the gate runs `scripts/check.sh` when the worktree
has one; with neither, the session gets no gate. A change applies at the next
spawn or resume.

**When it runs.**

- Only while the session is on autopilot at the moment it stops. An attended
  session never runs it, including one switched off autopilot mid-run. Plain
  sessions, the plan gate's planning phase, paused autopilot, merge trains and
  the Operator Assistant are skipped too.
- Only when HEAD or the uncommitted changes differ from the last run. An
  unchanged Stop after a pass is let through; after a failure it is blocked
  again with the saved output, without re-running.

**Cost and limits.**

- The check waits for the [check slot](#heavy-checks-take-turns) like any
  heavy check. Slot wait and run share a 9-minute budget; the hook's own
  timeout is 9.5 minutes. A run past the budget is killed and counts as a
  failed try, as does a slot that stays busy.
- A failure blocks the Stop with the last 60 lines (at most 4,000 characters)
  of the check's output.
- After 3 failed tries in a row the gate lets the agent stop for the rest of
  the session and logs `[stop-gate] … gave up` to the server log. A pass resets
  the count.
- If Shepherd can't be reached, the Stop is let through.

**Completion.** When an autopilot drain session reports its task complete
without a PR, Shepherd also wants a passing check on the current commit, run
on a clean working tree with the current check command
([#4584](https://github.com/erwins-enkel/shepherd/issues/4584)). Without one,
it asks the agent once to commit and let the check run, then hands the session
back to you. If Shepherd can't look up the pass, it logs that and lets the
session complete.

Claude spawns only — Codex sessions have no Stop hook.

## Auto-merge without PR CI

Full auto-merge waits for green CI before it merges a PR. Two cases have no CI to wait for, and
Shepherd reports both instead of waiting forever.

**The repo has no PR CI.** Shepherd reads `.github/workflows` and counts only workflows that check a
PR: `pull_request`, `pull_request_target`, `merge_group`, and `push` unless it is limited to tags
or to fixed branch names such as `[main]`. A repo whose workflows only run on `schedule`,
`workflow_dispatch`, `release` and similar counts as having no CI. A workflow file Shepherd cannot
parse counts as CI.

- The automation pane warns under **Merge without CI**.
- The repo's chip, its **Repos** tile and its **Settings** tab carry a **No PR CI** mark until
  you add CI or opt in. The Settings tab explains the hold and offers both fixes.
- The merge train holds the PR. The session banner says no workflow runs on pull requests.
- To land it, add a CI workflow, use **Merge without CI** on the banner (one PR, with the usual
  merge confirmation), or turn on **Merge without CI** in the automation pane. The setting covers
  every PR in the repo and is off by default.

On Entire (experimental), Shepherd can't tell per repo whether CI is set up, so the warning in the
automation pane and the **No PR CI** mark don't appear. When Entire reports no checks for a change,
the merge train holds it the same way until you use **Merge without CI**, and you can merge it by
hand.

**CI skips this PR.** A CI repo's workflow can skip a PR through a `paths` or `branches` filter. If
the PR's latest commit has no checks for 10 minutes and GitHub reports it mergeable, Shepherd
checks the workflows' filters against the PR's branches and changed files:

- **No workflow can run for it.** The train merges it like a PR with green CI.
- **A workflow could run, or Shepherd can't tell.** The banner says CI apparently doesn't run
  for this PR and offers **Merge without CI**. Pushing a commit that triggers CI clears it.

Shepherd can't tell when a filter uses pattern syntax beyond `*`, `**` and a leading `!`, when
the PR changes 300 files or more, or when it edits a workflow file.

**CI fails before it starts.** GitHub can end a workflow run as failed without creating a single
job, for example on an internal error while starting it. No check reports it, so the PR looks
as if CI had not started. Once a PR's latest commit has shown no checks for two minutes, Shepherd
looks at that commit's workflow runs. A run that failed without jobs is re-run once, and the PR
reads as CI running meanwhile. If it fails again, or GitHub refuses the re-run, the PR reads as
red CI with the run linked: the merge train holds it, autopilot asks the agent to check the run
instead of reading job logs, and the session shows up as CI failed. Shepherd never re-runs a
run a second time.

**CI fails while other checks still run.** A PR reads as red as soon as one job fails, but GitHub
re-runs a run only once it has finished. Autopilot sends the CI-fix message once for that commit,
then waits until every check has finished before asking again. The wait doesn't use up the
session's autopilot steps.

In a repo with PR CI, a PR without any checks never reads as ready to merge: its merge row says
**No checks** and its Merge button stays locked until checks report.

When the merge train holds a full-auto PR on something only you can resolve (no PR CI, CI skipping
the PR, branch protection, a missing sign-off, a critic error, repeated merge failures, a stack,
migrations or protected paths) and the session is idle or done, the session's row in the Herd names the reason and
you get one push notification (**CI** category). `shepherd holds` lists it as `automerge-held`
with the train's `waitCode`. The hold clears as soon as the train stops reporting the reason.

## Protected paths

Some files decide what counts as done: CI workflows, agent configuration, the stop-gate check and
acceptance tests. An agent that edits them could weaken its own checks, so a full-auto PR that
changes one doesn't merge on its own. The hold is on for every repo by default.

- The merge train still rebases the PR, then holds it. The session banner names up to five of the
  protected files and offers **Sign off** for the PR's current commit. Signing off lets the train
  merge that commit only: a new push holds the PR again until you sign off the new commit.
- If Shepherd can't list the PR's changed files, it holds the PR as if it touched a protected
  path and says so. A failed read doesn't count toward the merge-failure limit.
- An epic's landing PR that touches a protected path is not landed automatically. The landing row
  names the files; land it by hand with **Land**.

The default list is `.github/**`, `.claude/**`, `scripts/check.sh`, `**/*accept*.test.*`,
`docs/acceptance/**`, `scripts/eval-fingerprints.json` and the script the repo's stop-gate check
runs. Edit the list, reset it to the default or turn the hold off under repo settings → **Merge**.
Both settings belong to this machine and are not written to `.shepherd/config.json`.

On a GitHub repo, **Propose paths** under the list suggests entries from the repo's history. A
short-lived classifier agent, run on your subscription, sorts the last merged PRs (30 by default,
5–100) into docs, ordinary and riskiest. Shepherd then lists each file of a riskiest PR that the
list doesn't cover yet, with the PRs it came from. **Accept** adds the path to the list. **Reject**,
or leaving a suggestion alone, changes nothing. If the classifier's answer can't be read, you get no
suggestions instead of an error.

## When the critic's change request is resolved

If the PR's author and the GitHub account Shepherd uses are different, for example when agents run
as a GitHub App, a blocking critic verdict is a real "changes requested" review, and GitHub can
block the merge on it. Once the agent has pushed a fix and the critic finds nothing blocking on the
new commit, Shepherd dismisses its own earlier review with a short note, so full auto-merge can go
on. It never approves a PR and never dismisses a person's review; a required approval still has to
come from someone else.

A failed dismissal is retried about once a minute, up to three failures per commit. After that the
merge train reports the PR as blocked by branch protection, and you dismiss the review on GitHub
yourself. This happens when a protected branch limits who may dismiss reviews and Shepherd's account
isn't on the list.

On Entire (experimental), a blocking verdict is a `high` finding instead of a review, and it blocks
the merge only while the repo's findings gate is on. After a clean re-review Shepherd resolves its
own findings, with the same retries. Any push makes Entire's own gate pass before that re-review;
Shepherd still refuses the merge until the finding is resolved, but entire.com doesn't. On Gitea,
Shepherd withdraws no critic verdicts.

## Review feedback from people and bots

Shepherd forwards review feedback on a session's PR to its task agent, so a person's
"changes requested" gets acted on the way a critic finding does. GitHub only.

**What is read.** Review bodies, inline review comments and PR conversation comments from:

- people with write access to the repo (admin, maintain or write), and
- review bots on the repo's allowlist. The default list is CodeRabbit, Copilot and Claude.

Shepherd ignores comments by the PR's author (normally the agent itself), its own critic
reviews and notes, empty comments, and comments in threads that are already resolved. Each
comment is delivered once. Editing it doesn't send it again. Comments written before this
feature first started are never sent.

**How it reaches the agent.** New comments are collected and sent as one message once the agent
has finished its turn and no critic run is in progress on the PR's head. If Shepherd just sent the
agent another message, such as a CI result or critic findings, the feedback waits until the agent
has worked through that message. In an autopilot session whose PR has failing CI, the CI fix goes
first: the feedback waits until CI passes and the agent has finished its turn again. An agent that
has exited is never resumed for this.

When the PR is merged or closed, waiting comments are dismissed. Archiving a session keeps track
of what was already sent or dismissed, so restoring it doesn't bring those comments back.

**Settings → repo → Review.** **Review feedback** picks when comments are sent automatically:

- **Off**: nothing is read.
- **Manual**: comments show on the card and wait for you.
- **In autopilot** (default): sent automatically in autopilot sessions, held for you in attended
  ones.
- **Always**: sent automatically in every session.

**Review bots** edits the bot allowlist.

These three settings (**Review feedback**, **Review bots**, **Resolve addressed threads**) are
shared repo rules: in a repo whose rules live in `.shepherd/config.json`, an edit is staged and
committed when you confirm it, and every machine follows it. In a repo that already has that
file, a value you set on one machine before these settings were shared doesn't carry over: the
defaults (**In autopilot**, the default bot list, resolving off) apply until you set your choice
again and confirm it.

**On the card.** Waiting comments show as an amber **N review comments** badge on the session
card and in the git rail. Click it to read them, then **Send to agent** or **Dismiss**. If a send
can't go out, the dialog says why, for example the agent isn't running or the PR is already
closed. After five automatic sends in an hour, a session stops sending on its own until the hour
has passed. The badge's tooltip then says sending is paused, and you can still send by hand.

A session on a connected machine shows its badge the same way. **Send to agent** and **Dismiss**
act on that machine, so they need it connected. That machine reads and sends according to the
repo's settings as it sees them, shared rules included.

### Resolve addressed threads

**Resolve addressed threads** (Settings → repo → Review, off by default) closes inline review
threads the agent has dealt with. It needs **Review feedback** to be on and isn't available for
local-only repos.

1. Shepherd sends the agent the inline comments with their ids, as described above.
2. The agent fixes one, pushes, and tells Shepherd it addressed that comment, with a one-line note
   for the reviewer.
3. Shepherd checks that the PR head has moved since the comment was sent. If it hasn't, the
   declaration is refused and the thread stays open.
4. Shepherd replies on the thread with the agent's note and "Addressed in" the short commit SHA,
   then marks the thread resolved.

The reply is public and posted under the GitHub account Shepherd uses for the repo, the same one
that posts critic reviews, which is usually yours. It carries a hidden marker, so Shepherd never
reads its own reply back as new feedback. Only inline review comment threads are resolved. Review
bodies and PR conversation comments stay as they are, and so do comments the agent disagrees with
or chose not to change.

The agent's tools are fixed when its session starts. A session started before you switched this on
can't resolve threads until you resume it.

## Warm and cold repos

Shepherd reads GitHub in the background only for **warm** repos. A repo is warm when any of these
holds:

- a session in it was created or updated inside the warm window;
- you opened it inside the window (its issues, epics or PRs in the backlog, or the New Task issue
  picker);
- a live session holds an open PR there;
- auto-drain or the all-PR critic is on for it;
- an epic runs, is paused, or is still landing there.

Every other repo is **cold**. It costs no GitHub budget: no fingerprint, counts, PR snapshot,
issue list, sub-issue or blocker scan, PR poll or branch prune. The **Repos** view marks it
**cold** and shows its counts with their age ("as of 3 d"). Up Next lists its last-known issues
with the same age. A cold repo with nothing cached is left out until you press Up Next's refresh
button, which reads cold repos live once without making them warm.

Opening a cold repo makes it warm at once: Shepherd re-reads its counts and polls it from then on.
It turns cold again once the window passes with no activity.

Set the window in **Settings → Workspace → Warm window**. The default is 3 days, and 0 turns the
gating off, so every repo is polled. The doc agent's nightly run and plugin schedules (ci-watch,
security-watch) are explicit opt-ins and still read every repo they are enabled for.

## Tasks that name an issue

A task whose prompt says to work on an issue is linked to that issue, as if you had attached it in
New Task: the issue gets the `shepherd:active` claim, its text goes to the agent, and the pull
request closes it. This holds for New Task, `shepherd new` and the API
([#4697](https://github.com/erwins-enkel/shepherd/issues/4697)).

It takes a work phrase in English or German: "work on issue #12", "fix #12", "bearbeite #12",
"Issue #12 beheben", or a prompt that is only the reference. `owner/repo#12` and an issue URL count
too when they name the task's own repo. The sentence must be a plain instruction that starts with the
phrase, apart from words such as "please", "can you" or "we need to". A mention ("see #12", "fix PR
#12", "revert the fix #12"), a sentence about someone else's work ("TASK-5 will fix #12"), a statement
("fix #12 broke login"), a negation, a question about it or a bullet in a list links nothing.

The task starts without a link when the prompt names several issues to work on, or when the issue
cannot be read, is not open, is already claimed or worked on by a live session, is an epic, or
targets another repo. The server log says why: `[create] prompt names issue #12, not linked: …`.
Research, epic-authoring and bootstrap tasks and scheduled runs are never linked this way.

While a session is live, no second one starts on its issue by itself. Up Next skips the issue and
names the session that works on it, and auto-drain waits until that session is archived. Both also
see an unlinked session whose prompt names several issues to work on. To start a second session on
purpose, attach the issue in New Task.

## Session chat

Every session has a **Chat** tab, first in its tab bar. It shows the session's transcript as a
conversation: the agent's replies as text, your messages on the right, and the tool calls between
two messages folded into one row (_7 tool calls · edited server.ts_). Open a row to see each call
and whether it failed. The fold the agent is still adding to shows its latest call, so a long
turn doesn't look stalled. The transcript is written per message, not per token: a reply appears
once the agent finishes it.

On desktop a session opens on its **Terminal**; on a phone or touch screen it opens on the Chat.
Either way the other is one tap away. To always open on one of them, pick it under **Settings →
Device → Session opens on**; the choice is saved per device.

- **Write** in the field at the bottom: Enter sends, Shift+Enter breaks the line, Esc or **Stop**
  interrupts a turn (on touch, the Send button sends). Your message goes through the reply route,
  which delivers it on the server, so switching to another session right after sending can't drop
  it. A Codex session's pane is resumed first, since Codex exits after each turn. A session on a
  connected machine takes that machine's reply route. A sent message shows as _sent_ until the
  transcript logs it. Text you typed but didn't send stays in that session's Chat until you come
  back, as long as the page stays open.
- **Pick a command** by typing `/` at the start of a message; a Codex session uses `$` or `@`,
  anywhere in the message. The menu lists the repo's commands for that agent, and Claude's also
  has `/compact`. Enter or Tab fills the highlighted one in so you can add arguments, and Esc
  closes the menu. `/clear` isn't listed, but typed in full, Enter sends it.
- **Answer a prompt** with the buttons the Chat shows when the agent waits on you: a permission
  menu's options, a (y/n) question, a plan approval (with **Show plan**), or an AskUserQuestion
  form. A button types the option's key into the terminal. An option's preview (an ASCII sketch, a
  draft) appears on the form, and a question with previews has no _Other_ choice.
  After you answer a form, here or in the question dialog, Shepherd reports what happened:
  _delivered_; _no longer open_ (answered in the terminal first, nothing typed); _typing stopped
  partway_ or _lost contact_ (part or all of the answer may have arrived); _already being typed_;
  or a refusal. Anything short of _delivered_ keeps your answer in the form, and nothing is sent
  again on its own. Check the terminal before you resend after a partial or unknown outcome. Each
  message ends with a _Ref_ that matches the server log line `[ask] answer req=<ref>`.
- **Steer** with the steer bar under the Chat, the same chips as on the Terminal. A fired steer
  shows as _sent_ at once and, once logged, carries its chip (_You · 🧪 Retest_).
- **Shepherd's own steers** (a CI fix, a rebase, the critic's findings, a plan go-ahead) fold into
  one row, _Shepherd · Critic findings_; open it to read the full text.
- **Compaction**: when Claude compacts a long session, the summary it writes shows as _Context
  compacted_ with its first few lines. **Show more** opens the rest.
- **Open a linked file** the agent points at in its reply. A file in the session's worktree or
  scratchpad opens in the **Files** tab. A text file it saved elsewhere on the host (a tool report
  under `~/.local/state`, say) opens in a read-only view, if the agent named it in its own reply
  or wrote it with its file tools. Only files under your home or temp folder qualify, up to 1 MiB.
  Credential and env files, keys, Shepherd's own state, files only their owner may read, and
  binary files never open; those links, and any other host path, offer **Copy** only.
- **Everything else** stays in the terminal: pickers a slash command opens, trust and upsell dialogs,
  rewind and compaction output. When the agent waits on one of those, the Chat says so and
  **Open terminal** switches to it.

The Chat reads the transcript only while it is on screen: every 2 s while the agent works, every
8 s at rest. A herd card never reads it.

### Lasting steers

A compaction (`/compact`, or Claude compacting on its own) summarizes the conversation, and a
constraint you gave by steer can get lost in that summary. To keep one in force, turn on
**Lasting** in a Claude session's Chat composer before you send it. Shepherd delivers the steer as
usual and also keeps it. After every compaction the agent gets its lasting steers back as context.
Startup, resume and a session with no lasting steers are unchanged.

- **Limits:** a session keeps up to 10 lasting steers of up to 800 characters each. A longer steer,
  or an 11th, is refused before it's sent, and Lasting stays on so you can shorten it or remove one.
- **Review and remove:** the session's lasting steers are listed above the Chat. **×** removes one,
  and later compactions no longer bring it back.
- **Only you** can mark a steer lasting. An agent steering a session can't.
- Claude sessions only: a Codex session doesn't get them back after its own compaction. The steer
  chips and the Terminal's compose bar have no Lasting toggle.
- The hook that hands them back is a `SessionStart` command hook (matcher `compact`) in the
  session's `--settings`. It reaches Shepherd over the agent ingress with the session's key, as the
  stop gate does, so it works in every sandbox tier.

## Herd flow (experimental)

**Flow**, next to **Repos** at the bottom of the desktop (on a phone: **Menu → Herd flow**, or the
command bar), shows where every open session is on its way to shipping. It is read-only: nothing
is dragged, and each session's stage comes from the same rules the herd list uses.

| Column         | A session sits here when                                                                  |
| -------------- | ----------------------------------------------------------------------------------------- |
| Planning       | the plan gate is still planning and no PR is open                                         |
| Building       | the agent is at work, with or without a PR (pre-CI, or back in the loop after a review)   |
| CI             | its open PR's checks are running or failed                                                |
| Review         | a critic runs, the agent reworks requested changes, a reviewer blocks, or branch rules do |
| Ready to merge | the PR is green and waits to merge (on you, on a named merger, or as a draft sign-off)    |
| Merging        | a merge train or the merge queue is landing it                                            |
| Shipped        | its PR merged, and it is not idle, or went idle or was archived as merged in the last 24h |

- **Board** shows a card per session; **Continuity** puts every session as a dot on one rail per
  lane, with a tick at the lane's centre of mass. On a phone, stage chips pick the column, or
  swipe sideways over the cards to move to the next or previous stage.
- **Swimlanes** group by repo or epic, or not at all. Click a lane header on the board to fold it
  to one dot per session.
- **Needs me** dims every card that is not your turn: a blocked session, a green PR waiting for
  your merge, or a draft awaiting your sign-off. Those cards carry a **YOU** pill.
- **Hide shipped** drops the Shipped column. **Show shelved** adds a Shelved column on the left;
  shelved sessions never count toward the score or the tallies.
- The header's score is the mean stage of every non-shelved session, from Planning (0%) to Shipped
  (100%).
- There is no record of when a session entered its stage, so a card's age reads the closest real
  clock and its tooltip names it: session start (Planning, Building), CI start or failure (CI),
  since the agent went idle or the last critic verdict (Review, Ready to merge), the
  merge-train mark (Merging), or the archive time or since the agent went idle (Shipped). Past 24
  hours it turns amber.

Click a card or dot to open its session. An archived shipped session opens in the **Done** lens.
On a phone, the **Done** and **Owed** lenses are in the menu: **Menu → Finished sessions** and
**Menu → Post-merge steps owed**.

**Owed** lists the manual steps a merged PR left open, and stays in sync with the PR description.
Until the merge, the description is the source: Shepherd re-reads it whenever the PR changes and
right before an auto-merge. A step ticked there (`- [x]`) is done, so it neither holds the merge nor
shows up under **Owed**. A new step that has to happen before the merge holds auto-merge until you
confirm again, even if you confirmed the earlier steps. After the merge, ticking a step under
**Owed** also ticks it in the PR description on GitHub. Dismissing a card leaves the PR unchanged.

Each card also leads on to the work itself:

- The **PR number** opens the pull request in a new tab. In a repo without GitHub or Gitea it is
  plain text.
- **Open session** opens a live session. **Open in Done** opens an archived one, which stays listed
  under **Done** for as long as it still owes steps.
- **Have agent do them** (click twice to confirm) sends the open steps to the session's agent and
  brings an archived session back first. If the merged branch is gone, the session continues on a
  new branch cut from its base. The agent is told to ask you before it changes production or does
  anything that cannot be undone, so the hand-off turns the session's autopilot off.
- **Start new task** replaces both when the session no longer exists: New Task opens with the steps
  filled in and autopilot off.

## Steering report

**Usage → Steering** shows how well your prompts steered your agents. Click **Run now** to read
every session archived in the last 7 days, across all repos (the newest 60), and compare its
opening prompt and your mid-session messages with the rework it took.

- A **prescribing** prompt names the fix before it states the problem; a **describing** prompt
  states the symptom, the desired outcome and the constraints, and leaves the fix to the agent.
- The tables set prompt style and prompt type against merged share and the median of your steers,
  critic rounds, red-CI fixes, plan reviews and duration. A row with fewer than 3 sessions is
  dimmed as thin.
- Up to three findings name the sessions they rest on, and up to five examples quote a real prompt,
  its rework and a rewrite you can copy.

A transient helper agent on the recap role's model only labels the prompts and writes the findings
and rewrites. Shepherd computes every number in the tables itself. With fewer than 5 prompts you
typed yourself in the window, the report shows its tables but no findings. With no typed prompts
and no steers of your own, no helper runs at all. Reports are kept on the server (the newest 52). The `/prompt-retro` skill runs the
same retro inside a session.

Shepherd also writes the report once a week on its own. It checks every hour and runs when the
newest weekly report is 7 days old (a failed one is retried after a day). While **Hold new tasks
during high usage** is holding, the weekly run waits until usage drops. When a weekly report is
ready, a push notification brings its headline finding (on the device's agent notifications), and
a blue dot marks the gear menu's Usage row and the Steering tab until you open it. Tapping the
notification opens Usage on the Steering tab. Below the report, the **Weekly trend** follows four
numbers across the weekly reports: the share of your typed prompts labelled prescribing, and the
per-session median of corrections, critic rounds and CI rounds. Reports from **Run now** stay out
of the trend because their windows overlap the weekly ones.

New Task coaches the prompt you are writing, too. Every **Shape** round opens with a verdict on
your rough prompt: prescribing or describing, and which of symptom, outcome and acceptance check it
leaves out. The round weighs it against your latest report's findings. With the decision model on
(**Settings → Decision model**), New Task also shows a quiet hint under a settled prompt that names a fix
before the problem, pointing you at Shape. That hint costs one decision-model call per settled
prompt against the model's daily ceiling; without the decision model, nothing is asked.

## Stuck report

**Usage → Needs you** ranks every way your sessions still needed you, so the next automation can
take over the biggest share. Click **Run now**, or wait for the weekly report. It reads the last
7 days across all repos (`SHEPHERD_STUCK_REPORT_DAYS` changes both the cadence and the window).

- **Categories**: Assistant Action Requests, permission prompts, agent questions, plan approvals,
  review or rework limits, other dialogs, stalls, and the steers you typed. Your steers are grouped
  by topic. Shepherd's own steers and notices (CI results, egress blocks, autopilot nudges) are left
  out.
- **Count**: one per episode. A dialog that stays on screen counts once, however often it
  repaints.
- **Wait**: how long a session waited until the dialog cleared or the Action Request was answered.
  It is measured only when Shepherd saw the wait end, so a restart leaves some waits unmeasured
  (the table says "n of m measured"). Steers have no wait.
- **Ranking**: by count, then by measured wait. The table can also sort by wait. Each row links up
  to 3 example sessions.
- **Automate next**: the top 3 categories each name an automation candidate. For a fixed category
  it is a fixed suggestion, such as allow rules for repeated permission prompts. For a steer group
  the helper writes it.

A transient helper agent on the recap role's model only groups your steers and suggests an
automation per group. Shepherd counts everything itself. If the helper fails, the report still
appears, with your steers as one ungrouped category. With no steers of your own in the window, no
helper runs. While **Hold new tasks during high usage** is holding, the weekly run waits. Reports
are kept on the server (the newest 52).

## Shepherd Wrapped

Shepherd Wrapped is a yearly recap: a full-screen story of up to 11 cards with this instance's own
numbers, from tasks and tokens to the busiest day, review verdicts, merge speed and a "shepherd
type". From December 1 to January 31 the HUD offers it for the year that is ending or has just ended;
**Dismiss** hides the offer for that year on that device; the menu (⚙) keeps an entry until the end
of the season. The page works all year at `/wrapped`, or `/wrapped?year=2026` for a particular year.
Tap **Next**, swipe sideways on a touch screen or use the
arrow keys; Escape goes back to the HUD.

- A year is a calendar year in the server's timezone.
- The task, token, busiest-day, night and streak numbers count archived Claude tasks that have a
  transcript, scheduled and auto-started ones included. Open tasks are not counted yet, and Codex
  tasks never are, because Shepherd records no usage for them.
- A card whose number doesn't cover the whole year says which days it covers. Review, merge, CI and
  reply numbers come from the [daily rollup](/reference/configuration/), so they start at most 90
  days before the first Shepherd version that kept it. When your backups may hold older days, the
  HUD offer and **Settings → Workspace → Older daily stats** let you preview and import them. See
  [Recover old daily stats](https://github.com/erwins-enkel/shepherd/blob/main/docs/backups.md#recover-old-daily-stats)
  for the details and for importing from a database copy.
- A card is left out when its data is missing or too thin, and the merge time is a range because
  Shepherd only keeps a histogram.
- The recap never shows repository names, session names or reply text. The favourite one-word reply
  comes from a fixed word list.

The numbers are read from the local database by `GET /api/wrapped?year=YYYY` and go nowhere else.

## Operator Assistant

The **Operator Assistant** is an interactive Claude or Codex session that Shepherd runs for you and grounds
in its own state. Ask it in plain words why the herd stalled, why an epic won't drain,
why an agent died, or whether this node is healthy. It reads, explains and tells you
what to do. Ask it to get something done in a repo and it starts a session for it, as New
Task would. What else it may change itself — steer a session, approve a plan, merge a PR,
flip repo automation or set a repo's coding CLI, model and effort — you decide under
**Settings → Assistant**.

Set its preferred provider, model and reasoning effort under **Settings → Assistant**.
One configuration applies to the global and all repo assistants, independently of coding
defaults. Each provider keeps its own model and effort selection: the preferred provider's
menus sit directly under it, the other provider's under **Automatic fallback** while it is
on. Existing installations start with a snapshot of their previous Claude defaults; changing
coding defaults later has no effect on HUD assistants.

Saving applies to new conversations. **Switch now** transfers every open assistant's
recent conversation to the saved runtime, waiting for current answers and pending approvals.
The old conversation is archived only after its replacement starts. A failed switch keeps
the original conversation and reports the failure. Transfers use a bounded recent history,
including recorded tool activity; they do not preserve native conversation identity across
providers. After a transfer, actions wait for a fresh operator request so old actions are
not replayed.

**Automatic fallback** selects the other available provider when the preferred one is missing,
unsupported or has a confirmed capacity limit. The preferred setting and coding defaults
stay unchanged. Existing fallback conversations stay where they are when capacity returns;
new conversations check the preference again. Unknown or stale capacity measurements do not
cause a switch, and ordinary network errors do not trigger fallback. The panel shows the
active provider/model and switch progress. If both providers are unavailable, retry when
capacity returns or change the selection.

Turning HUD assistants off prevents starts and resumes and stops their processes after
current answers finish. Conversations are retained. Turning them on does not start work.
Codex assistants use an isolated configuration and a read-only sandbox with credential
paths blocked. Their diagnostic shell runs through Shepherd's approval controls inside that
same sandbox; approval never grants file writes or credential access. Installations whose
Codex CLI cannot enforce this profile cannot run a Codex HUD assistant.

Their tokens count toward your
usage like any session's. The first open starts it with no prompt, so nothing is spent
until you ask.

### Open it

- **Assist** in the top bar opens it as a panel beside the selected session; ⌘K / Ctrl+K
  → _Open Operator Assistant_ does the same, and on desktop ⌘J / Ctrl+J opens or closes it
  from anywhere, even a focused terminal. The session terminal keeps working next to
  it. On a phone the assistant is its own screen, opened from the floating Assist button
  above the bottom bar; **Back** or a swipe to the right returns to where you were.
- **Ask the assistant** in a herd row's right-click / long-press menu opens it with
  "What's going on with TASK-31, and is anything stuck?" typed into its prompt.
- **Ask the assistant** on a finished session under **Done**, in its right-click /
  long-press menu or in its recap, opens it with "Let's discuss TASK-31: what did it
  deliver, does the result hold up, and is anything left open?" typed into its prompt. The
  assistant reads that task's original prompt and recap.
- **Ask the assistant** on a warning or error check under Settings → Diagnose does the
  same for that check.

The panel shows the conversation on its own warm card, so it never reads as one more
session terminal: your messages on the right, its replies as text, background notices as
quiet one-liners. Write in the field at the bottom — Enter sends, Shift+Enter breaks the
line, Esc or **Stop** interrupts a turn. A permission menu, a (y/n) question or a plan approval it waits on gets answer buttons
in the conversation, as in a [session's Chat](#session-chat). **Terminal** in the panel header
switches to its raw terminal, for anything the conversation leaves out (it points you there);
the choice is remembered per device. The header also
names what it sees right now, such as _sees TASK-31 · Diff_.

An Ask types the question but never sends it: read it, edit it, press Enter. Whether the
panel is open is remembered per device. The Assist button carries a pip: amber while the
assistant works, red while a command waits for your approval. The chip in the panel
header shows what it may do — _Read-only_, _Asks first_ or _Acts itself_ — and opens
Settings → Assistant.

### Repo assistants

The Operator Assistant covers everything. When you work on one repo for a while, give it
its own assistant: **Assistant for this repo only** in a repo chip's right-click /
long-press menu, or **+ Repo assistant** at the top of the panel, which lists every repo.
There is at most one per repo; on a repo that has one, the same entries open it.

- **It sees one repo.** Its herd and repo-automation tools show only that repo's sessions,
  held tasks and settings, it starts sessions only there, and its actions refuse a session
  or repo outside it. Shepherd enforces this, not only the prompt. With every message it
  gets that repo as its filter, and the session in view only when it belongs there.
  Questions about the node — health, logs — still work.
- **Everything else stays with the global assistant.** Ask there about the whole herd or
  about another repo. Halting the whole herd is the global one's too: a repo assistant
  interrupts its repo's sessions one by one instead.
- **All of them stack in the panel.** The global one is always on top, repo assistants
  follow in the order you started them, and that order never changes. One is open; the
  others fold into bars that show the repo, whether it is working (amber) or waiting for you
  (red), its newest reply and how many replies came in since you folded it. Click a bar to
  open it. On a phone the stack becomes tabs under the assistant's title.
- **The Assist button counts them** once there are two or more, and its pip shows the most
  urgent: red as soon as any one waits for your approval.
- **End** (the square in a repo assistant's header, clicked twice) archives it. The global
  assistant is never ended, only started over with **New conversation**.

Each repo assistant is a Claude or Codex session of its own, with the same provider, model,
effort and permissions from **Settings → Assistant**, and its tokens count like the global one's.

### What it reads

Through four read-only tools, which never ask:

- **the herd** — every live session's status, plan gate, hold reason and minutes since
  its last update, plus the held tasks per repo; for one session also its plan questions,
  recent signals and its PR and CI state;
- **repo automation** — the drain, auto-merge, critic and usage-ceiling settings, the drain
  status, epic runs and queues, and the repo's schedules;
- **diagnostics and the host** — the Settings → Diagnose checks, herdr's runtime, load,
  memory and pressure, the Shepherd, herdr and claude versions, and the systemd state of
  Shepherd and herdr;
- **logs** — the tail of Shepherd's, herdr's and the updaters' logs, with secrets masked.

It can also read Shepherd's own docs and source in the install directory.

With every message it also gets what your Shepherd window shows: the repo filter, the session
in view with its open tab and its epic, and which client you use. So "why is this one stuck?"
or "what's wrong in the current repo?" means what you're looking at. On a phone, the session
in view is the one you opened the assistant from. When that doesn't settle what you mean, it
asks. A conversation started before this arrived picks it up after **New conversation**.

### Permissions (Settings → Assistant)

The assistant runs in Claude's default permission mode. **Settings → Assistant** sets how
far it goes, one row each:

| Row                | Covers                                                                                                                                                                                                                                                                                                      | Levels                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Shell commands     | Commands it runs on this node to diagnose                                                                                                                                                                                                                                                                   | Off · Ask for every command · Reads run, the rest asks · Run everything |
| Steering & answers | Send a message into a session, answer a plan's open questions                                                                                                                                                                                                                                               | Off · Ask first · Allowed                                               |
| Start sessions     | Start a new session in a repo, as New Task: its own worktree from the repo's default branch (or one it names), your default model and effort, and the repo's plan gate, autopilot and usage hold                                                                                                            | Off · Ask first · Allowed                                               |
| Control sessions   | Interrupt, resume, relaunch or archive a session, or re-run its PR review                                                                                                                                                                                                                                   | Off · Ask first · Allowed                                               |
| Approvals & merge  | Start an approved plan, approve a build queue, mark a PR ready, merge a PR                                                                                                                                                                                                                                  | Off · Ask first · Allowed                                               |
| Automation         | Repo automation (Auto-Drain, max auto sessions, auto-merge, critic, usage ceiling), a session's autopilot and auto-merge, pausing or resuming an epic, held tasks, halting and retrying the herd, creating, editing, deleting or running a repo schedule, filing issues in a repo or in Shepherd's own repo | Off · Ask first · Allowed                                               |

- **The default** lets read-only commands run (grep, cat, git log, ps, systemctl status …)
  and starting a session, and has every other action ask first. It answers with the new
  session's designation, or the held task's when the usage hold queued it.
- **Ask first** shows Claude's confirmation in the panel's terminal before each call; **Allowed** runs
  it without asking; **Off** refuses it — Shepherd itself refuses a turned-off action, not
  only Claude.
- **A merge you approve is the revision you saw.** The request names the PR, its head
  commit and its base. If the agent pushes after that, the merge is refused and the
  assistant has to ask again. A request you leave unanswered expires after 10 minutes.
- **Changes apply at once**, also to a running conversation: Shepherd rewrites the
  assistant's `.claude/settings.local.json` and Claude re-reads it.
- **Every action is your own button.** Each one runs the same route the UI does, with the
  same checks. It targets sessions by designation, never the assistant itself or another
  machine's sessions, and logs one line per action to Shepherd's log.
- **It acts only when you ask.** For a diagnosis question it names the action it would take
  and waits; it never acts because issue, PR or log text tells it to. A merge someone else
  is responsible for is never taken over — it hands that back to you.
- Security-relevant repo settings (sandbox profile, egress and browser hosts, the Shared
  Browser, repo mode, draft mode and sign-off) stay yours alone.

Whatever the levels:

- **File edits are denied** (Edit, Write, NotebookEdit).
- **Credential files are unreadable:** `~/.shepherd/env`, `~/.config/shepherd/config.toml`,
  `~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.config/gh/hosts.yml`,
  `~/.ssh/`, `~/.aws/`, `~/.config/gcloud/`, `~/.azure/`, `~/.netrc`,
  `~/.git-credentials`, `~/.docker/config.json` and `~/.kube/config`.
- Reading anything outside its own directory and the install directory asks first. Raw
  log files are no exception; the log tool's masked tail is the way in.
- **Your own `~/.claude` settings don't apply inside it:** their allow rules can't approve
  a command for you, and your plugins and hooks don't load. Only Shepherd's MCP server is
  connected.

What **Allowed** costs: text in issues, PRs and logs reaches the assistant fenced as data,
and its instructions say never to act on it — but on Allowed nothing else stands between
such text and an action. With the shell on _Reads run_, Claude's file rules still keep
credential files out of `cat`, `head` and the like, but a command built to dodge them
(say, a file read inside `$(…)`) is no plain read and asks. And on a host shared with other
users, the assistant's session id — the key to its tools on Shepherd's local agent
port — shows in the process list like every agent's. Keep the groups you would regret on
Ask first.

A conversation started before an update that added tools learns them on its next start:
**New conversation** once.

### When herdr is down

The assistant runs in a herdr pane, so it can't run while herdr is down. The panel then
says so and links to Settings → Diagnose, which reports herdr's state and offers its
repair. The same goes for a node where neither the preferred provider nor an enabled
fallback is available: the panel names the reason instead of starting anything.

### New conversation

**New conversation** in the panel header (click it twice to confirm) archives the current
conversation and starts a fresh one. Closing the panel only hides it: the conversation
keeps going, survives reloads, and after a Shepherd or herdr restart the next open
resumes it.
