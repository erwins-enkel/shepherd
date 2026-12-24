# Backups & restore

Shepherd's entire state lives in one SQLite file (`~/.shepherd/shepherd.db`). This doc covers the
automated hourly backups and how to restore from one. (Issue #1080.)

## What runs

A systemd **user** timer (`shepherd-backup.timer`, `OnCalendar=hourly`, `Persistent=true`) triggers
a oneshot service that runs `scripts/backup.ts` — out-of-process from the server, so snapshot I/O
never touches the single Bun event loop.

Each run:

1. Opens the live DB **read-only** and `VACUUM INTO`s a temp snapshot — atomic and transactionally
   consistent on a running DB, compacted, and emitting no `-wal`/`-shm` sidecars.
2. Runs `PRAGMA integrity_check` on the raw snapshot. A failing snapshot is **discarded** (the run
   exits non-zero) — a corrupt snapshot is never kept.
3. gzips it (`Bun.gzipSync`) to a temp sibling, then **atomically renames** it to
   `shepherd-<YYYYMMDDTHHmmssZ>.db.gz` — a crashed run never leaves a half-file.
4. Applies **GFS rotation**.
5. Writes `.last-success` (ISO timestamp) and appends a line to `backup.log`.

### Locking

Both the server connection (`src/store.ts`) and the backup connection set `PRAGMA busy_timeout =
5000`. `VACUUM INTO` holds a shared read lock for its (sub-second) duration; the timeout makes a
concurrent server write **wait** for it rather than throwing `SQLITE_BUSY`. The wait is bounded by
the snapshot duration on a small DB.

## Layout & configuration

|                           |                                                         |
| ------------------------- | ------------------------------------------------------- |
| DB                        | `~/.shepherd/shepherd.db` — override `SHEPHERD_DB`      |
| Backups                   | `~/.shepherd/backups/` — override `SHEPHERD_BACKUP_DIR` |
| Per-run log               | `~/.shepherd/backups/backup.log`                        |
| Last success              | `~/.shepherd/backups/.last-success`                     |
| "Backups expected" marker | `~/.shepherd/backups/.backup-configured`                |
| Unit logs                 | `journalctl --user -u shepherd-backup`                  |

Overrides go in `~/.shepherd/env` (read by both `shepherd.service` and `shepherd-backup.service`).

Backups are owner-only (#3404): each run sets umask 077, keeps the backup dir at 0700 and every
file in it (snapshots, temp files, `backup.log`, `.last-success`) at 0600 — tightening files an
older run left at 0644.

> **Same-disk caveat.** Backups land on the same disk as the DB by default — this protects against
> corruption and accidental deletion, **not** disk/host failure (out of scope for v1). Point
> `SHEPHERD_BACKUP_DIR` at a different mount for that.

### GFS retention

A union keep-set, newest-per-bucket — everything else is pruned each run:

| Tier    | Keep | Bucket                                      |
| ------- | ---- | ------------------------------------------- |
| Hourly  | 48   | newest 48 overall                           |
| Daily   | 14   | newest per UTC day, 14 most-recent days     |
| Weekly  | 8    | newest per ISO week, 8 most-recent weeks    |
| Monthly | 12   | newest per UTC month, 12 most-recent months |

~82 small compacted files; monthlies reach ~1 year, outlasting the 30/60/90-day retention prunes.
Daily counts from the pruned tables also stay in the live DB for good (`daily_stats`, see
`src/daily-stats.ts`); [older ones can be recovered from snapshots](#recover-old-daily-stats).
Counts are tunable constants (`GFS` in `scripts/backup.ts`).

## Staleness alerting

The server's once-daily sweep does a **read-only** check: if `.backup-configured` exists (so the
host is _expected_ to back up), the marker is **itself older than 3h** (a grace window so a
just-configured host isn't flagged before its first backup runs), and `.last-success` is absent or
older than 3h, it emits a guaranteed log line, a durable `backup_stale` signal, and a best-effort
web push. This catches a hard run failure, a box broken from its first run, and a silently-dead
timer alike. (Provision/update also kick one backup immediately on enable, so a healthy host has a
`.last-success` within seconds.)

> **Detection latency.** The probe only runs once per daily sweep, so worst-case detection is ~24h —
> the 3h threshold defines _stale_, not how fast it's noticed. A host with **no** marker (macOS /
> core-only, which has no systemd timer) stays silent. If no push device is subscribed, the alert is
> still recorded in `shepherd.log` and the signal row.

## Restore

> A backup you've never restored isn't a backup.

```sh
deploy/shepherd-restore.sh            # list snapshots, then pick one
deploy/shepherd-restore.sh <file>     # restore a specific shepherd-*.db.gz
```

It stops `shepherd` **and** `shepherd-backup.timer` (so nothing reopens the DB mid-restore), copies
the current DB aside to `shepherd.db.pre-restore-<ts>`, removes any stale `*-journal`/`*-wal`/`*-shm`
sidecars (a crash-left rollback journal would otherwise be replayed into the restored file →
re-corruption), gunzips the snapshot into place, verifies `integrity_check = ok`, and restarts. If
the integrity check fails it aborts and leaves your previous DB at the `.pre-restore-<ts>` copy.

## Recover old daily stats

`daily_stats` keeps daily counts for good, but only from the first server start that had it. Rows
pruned before then may still be in the monthly snapshots and can be counted from there. Nothing is
ever imported automatically; without backups there is nothing to do.

### In the UI

When the backups may hold missing days, **Settings → Workspace** shows a row **Older daily stats**,
and from December to January the Shepherd Wrapped prompt has a line for it. **Preview** reads the
backups without saving anything and shows what they would add, what stays unknown, and the repos
that need an answer: renamed (to which repo?) or deleted. **Import** then saves it.

- The offer goes by file names and the first stored day; no snapshot is opened. If that can't
  settle it, the text says the backups "may hold" more. It goes away after an import, or after a
  preview that finds nothing.
- The import counts everything again. It saves nothing and asks for a new preview if a snapshot the
  preview used is gone, or if it finds a repo you were not asked about.
- The run is a separate process, one at a time, for at most 10 minutes. On hosts with
  agent scopes (`deploy/shepherd_agents.slice`) it gets its own systemd scope with a 4 GB memory
  limit, so running out of memory can't stop Shepherd.
- If the run fails, is killed or is cut off by a restart, the window says so. Running it again is safe.

### With the script

`scripts/import-stats-from-backups.ts` does the same by hand. It can also read a database copy from
elsewhere, such as on macOS, which has no backup timer.

```sh
bun scripts/import-stats-from-backups.ts                          # dry run: prints what would change
bun scripts/import-stats-from-backups.ts --map-repo /old=/new     # count a renamed repo under its new path
bun scripts/import-stats-from-backups.ts --map-repo /old=/new --write
bun scripts/import-stats-from-backups.ts /mnt/usb/shepherd.db     # also read these files (.db or .gz)
```

If `SHEPHERD_DB` or `SHEPHERD_BACKUP_DIR` is set in `~/.shepherd/env`, load it first
(`set -a; . ~/.shepherd/env; set +a`). Run it in the server's timezone: days are local. Shepherd may
keep running.

It combines the source rows of the live DB and all snapshots by row id (the newest version of a row
wins), counts them with the rollup's own code, and raises the stored counts in one short
transaction. Counts are never lowered, so a second run changes nothing.

### Renamed repos and limits

**Check the listed repos before `--write`.** The dry run lists repo paths that have no activity in
the live DB. Each is either a deleted repo (leave it) or the old path of a renamed one: pass
`--map-repo old=new` for those. Counts stored under an old path can't be moved later, and the script
refuses a mapping for a path that already has stored counts.

What it can't recover is reported, never written as zero:

- Older snapshots lack newer tables and columns (`delivery_facts`, `reviewer_spawns.outcome`), so
  those metrics start later than the others.
- A period between two snapshots further apart than the retention window is shown as a possible gap.
- A session still live 90 days after its creation can have its delivery fact pruned and re-created
  with a late merge time. Its merge may then be missing, but is never counted twice.

Snapshots hold secrets, so they are unpacked in memory only and never modified. Expect up to
about 1 GB of RAM on a large install. An unreadable or corrupt snapshot stops the run before anything is
written, with the file named. If an hourly backup rotates a snapshot away mid-run, the run stops the
same way: start it again.

## macOS / core-only

No systemd ⇒ no backup timer ⇒ no `.backup-configured` marker ⇒ no automated backups and no
staleness alerts. Linux is the primary deployment target; on macOS, snapshot manually with
`SHEPHERD_DB=… bun run scripts/backup.ts` if needed.
