import { readdirSync, readlinkSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { execFileSync } from "./instrument";
import { jsonlPathFor } from "./usage";
import { eachJsonlObject } from "./jsonl";
import { makeDarwinProbes } from "./proc-probes-darwin";

// ── leftover detection ──────────────────────────────────────────────────────
// When a session is decommissioned we stop the Claude agent + remove its worktree,
// but anything the agent spun up out-of-band keeps running. Three classes:
//   1. children of the agent (run_in_background bash, stdio MCP) — die WITH the
//      agent, so we never touch them.
//   2. detached processes the session left behind (Vite / `bun run dev`) — survive,
//      found by scanning /proc for a cwd under the worktree (or, since the scratchpad
//      fallback below, one under the agent scratch tree carrying this session's marker)
//      that also LISTENS on a port (the listening-port test is what tells a persistent
//      server apart from a transient agent child; servers listen, one-shot children don't).
//   3. system side-effects (`tailscale serve --bg` — its own daemon, often root) —
//      survive, found by scanning the transcript for the launching command and
//      derived back to a counter-command. Only offered when the port still LISTENS,
//      so a server the user already killed by hand isn't falsely surfaced.

export type LeftoverKind = "process" | "system";

export interface Leftover {
  kind: LeftoverKind;
  /** display name, e.g. "vite", "tailscale serve" */
  name: string;
  /** listening port, when known */
  port: number | null;
  /** stable key for round-tripping a selection back to the server */
  key: string;
  /** present for kind "process": the pid to kill */
  pid?: number;
  /**
   * present for kind "process": that pid's `starttime` (USER_HZ ticks since boot, /proc/<pid>/stat)
   * as captured by `openSignalBracket` at detection — the kernel's own pid-recycle fingerprint.
   * `reap()` re-reads it immediately before signalling and refuses on any mismatch, closing the
   * bracket that the cwd/comm re-read and the `portsForPid` read sit inside. A pid recycled
   * anywhere in the detect→kill window is therefore never signalled (bar same-tick reuse — see the
   * pid-recycle note further down).
   *
   * ALWAYS SERVER-PRODUCED, never client-supplied: `SessionService.archive` re-runs `detect` and
   * intersects by KEY, so the objects that reach `reap()` come from a fresh scan. The client only
   * ever echoes back key strings. Absent ⇒ `reap()` refuses to signal (fail closed).
   */
  startTicks?: number;
  /** present for kind "system": the counter-command to run */
  command?: { bin: string; args: string[] };
}

/** Low-level probes, injectable so the reaper is unit-testable without real /proc. */
export interface ReaperProbes {
  /** Every process with its cwd + comm (name). Cheap — no per-pid fd reads. */
  scanProcs(): { pid: number; cwd: string; comm: string }[];
  /** Listening TCP ports owned by a single pid (reads its fd table). */
  portsForPid(pid: number): number[];
  /**
   * All locally-listening TCP ports (for the class-3 counter-check). OPTIONAL:
   * the Linux backend reads the world-readable /proc/net/tcp (uid-agnostic, so it
   * sees a root-owned `tailscaled` listener); the darwin backend omits it because
   * a non-root `lsof` cannot. When absent, `scanSystemSideEffects` skips the
   * port-verification filter and offers NO class-3 leftovers (fail closed).
   */
  listeningPorts?(): Set<number>;
  /** Transcript text for a path; "" when missing/unreadable. */
  readTranscript(path: string): string;
  /** Terminate a pid (defaults to SIGTERM). */
  killPid(pid: number, signal?: NodeJS.Signals): void;
  /** Run a counter-command. */
  run(bin: string, args: string[]): void;
  /**
   * Build the full listening inode→port map from /proc/net/tcp[6].
   * Optional: used by `scanListeningPortsByWorktree` to build the map ONCE per sweep
   * rather than re-building it per-PID. Falls back to `portsForPid` when absent.
   */
  inodeToPortMap?(): Map<number, number>;
  /**
   * Return the socket inodes owned by a single pid (reads its fd table).
   * Optional: used alongside `inodeToPortMap` for the single-map batched scan.
   * Falls back to `portsForPid` when absent.
   */
  socketInodesForPid?(pid: number): number[];
  /**
   * Parent pid for a single process (the `PPid:` field of /proc/<pid>/status), or
   * null when unreadable. Used by the orphan sweeps to recognise a process the
   * kernel has reparented to PID 1 or the systemd user manager (its launching shell
   * exited) — the load-bearing "this is an orphan, not a live child" signal. Optional +
   * read per-candidate so the hot scanProcs() pollers never pay for it.
   */
  ppidForPid?(pid: number): number | null;
  /**
   * Every pid on the host, straight from /proc's numeric dirents. Deliberately NOT `scanProcs`:
   * that one silently `continue`s past any pid whose /proc/<pid>/cwd readlink fails, and the
   * runaway sweep must not depend on a readable cwd (it attributes by environ, not by directory).
   * Optional + fail-closed: absent ⇒ the sweep reaps nothing.
   */
  listPids?(): number[];
  /** A single process's comm (name), or "" when unreadable. */
  commForPid?(pid: number): string;
  /**
   * A single process's environment, parsed from the NUL-separated /proc/<pid>/environ, or null when
   * unreadable (process gone, or not ours). Read LAST in the sweep: unlike comm/stat this goes
   * through access_remote_vm and takes the TARGET's mmap lock, so it can block on a stalled process.
   */
  environForPid?(pid: number): Record<string, string> | null;
  /** How many pid namespaces deep a process runs: 1 = the host's, more = a sandbox. Null when
   *  unreadable. Optional + fail-closed: absent ⇒ {@link liveClaudeConfigDirs} reports "unknown". */
  pidNamespaceDepth?(pid: number): number | null;
  /**
   * CPU accounting + start time from /proc/<pid>/stat, in USER_HZ ticks. Null when unreadable.
   * `cutime`/`cstime` are the CPU of already-REAPED children — load-bearing, see cpuBusyFraction.
   */
  cpuStatForPid?(pid: number): CpuStat | null;
  /** System uptime in seconds (/proc/uptime), or null when unreadable. */
  uptimeSeconds?(): number | null;
  /**
   * A process's cwd. Null when unreadable. Two uses: the runaway sweep's log line, and — since
   * #1925 — the identity re-read inside `openSignalBracket`, where it IS a gate (absent ⇒ nothing
   * is signalled). Must be a LIVE read on any backend that authorizes signals, or the re-read
   * would just replay the same stale value `scanProcs` gave.
   */
  cwdForPid?(pid: number): string | null;
  // ── snapshot-cell backends (darwin) ────────────────────────────────────────
  /**
   * Rebuild the backing snapshot. No-op for the Linux backend and test fakes
   * (they read live /proc, so there is nothing to refresh). `force` bypasses the
   * coalescing window and chains behind any in-flight refresh, capped so it never
   * blocks a caller unboundedly. Absent ⇒ treated as an immediate no-op.
   */
  refresh?(opts?: { force?: boolean }): Promise<void>;
  /**
   * Freshness of the backing snapshot: `"none"` (never successfully refreshed),
   * `"stale"` (older than the negative-verdict bound), `"fresh"`. Absent ⇒
   * `"fresh"` (Linux/fakes read live /proc, so their data is never stale).
   */
  snapshotState?(): "none" | "stale" | "fresh";
  /**
   * Is anything currently driving refreshes of the backing snapshot? Absent ⇒ true
   * (Linux/fakes read live `/proc`, so they are never "undriven"). A snapshot
   * backend goes undriven on an idle host — the poller only refreshes when some
   * session has a worktree — which is expected, not a fault. Lets the Diagnose row
   * separate "nobody asked recently" from "asked, and it's lagging".
   */
  refreshAttemptedRecently?(): boolean;
  /**
   * Normalise a stored worktree root before comparing it against probe-reported
   * cwds. Absent ⇒ identity (Linux `/proc/<pid>/cwd` is already canonical). The
   * darwin backend realpaths, because lsof's `fcwd` is the kernel-resolved path
   * (`/tmp`→`/private/tmp`, `/var`→`/private/var`) while stored roots are not.
   */
  normalizeRoot?(path: string): string;
  /**
   * May this backend's data authorize a SIGTERM/SIGKILL ON ITS OWN? Absent ⇒ true
   * (Linux verifies pid→cwd→port at the instant of the signal via live /proc reads).
   * The darwin backend sets this false: its data is a snapshot, and macOS exposes no
   * cheap pid-recycle fingerprint.
   *
   * False does NOT mean "never signals" — it means cell data alone is not enough. A
   * backend that also supplies {@link ReaperProbes.liveProcForPid} can still be armed
   * for `stopListenersOnPort`, which re-proves each candidate live before signalling.
   * Everything else this flag gates (class-2 `scanWorktreeProcs`, `reap()`'s pid
   * branch, `canDetectLeftovers`) stays fail-closed regardless — see #1922 for why the
   * arming was kept that narrow.
   */
  canAuthorizeSignal?: boolean;
  /**
   * May the backing snapshot authorize a SIGNAL right now? Absent ⇒ true (Linux reads
   * live /proc, whose data has no age). A snapshot backend returns false once its cell
   * is older than a dedicated kill-age bound, deliberately tighter than the
   * negative-verdict bound `snapshotState` uses: that one governs teardown decisions,
   * this one governs a SIGKILL.
   *
   * `stopListenersOnPort` consults it ONCE, before iterating candidates — a stale cell
   * yielding zero candidates must read as a refusal, never as a stop that found
   * nothing to kill.
   */
  signalWindowOpen?(): boolean;
  /**
   * Re-read ONE pid's cwd, comm and listening ports LIVE, bypassing any snapshot.
   * Null ⇒ the pid could not be fully re-read, which callers must treat as "do not
   * signal". Absent ⇒ no re-verification is needed (Linux's probes already read live
   * /proc at the instant of the signal, so the check would be redundant).
   *
   * Supplied by snapshot backends to close the pid-recycle hazard: `stopListenersOnPort`
   * re-applies its OWN containment and port policy to this live answer, so a pid that
   * died and was recycled between snapshot and signal fails on its cwd, its ports, or
   * both. Deliberately returns facts rather than a verdict, so the policy lives in one
   * place instead of being duplicated into each backend.
   */
  liveProcForPid?(pid: number): { cwd: string; comm: string; ports: number[] } | null;
  /**
   * Direct children of a pid (union of every thread's `/proc/<pid>/task/<tid>/children`), or [] when unreadable.
   * Optional: only the background-shell scan uses it; absent ⇒ that scan answers null.
   */
  childrenOf?(pid: number): number[];
  /** A pid's argv joined by spaces (`/proc/<pid>/cmdline`), or null when unreadable. */
  cmdlineOf?(pid: number): string | null;
}

/** Raw CPU accounting for one process, in USER_HZ ticks (see {@link USER_HZ}). */
export interface CpuStat {
  utime: number;
  stime: number;
  /** CPU of reaped children — what makes a `wait()`-blocked supervisor shell visible. */
  cutime: number;
  cstime: number;
  /** Ticks since boot at which the process started. Doubles as a pid-recycle fingerprint. */
  starttime: number;
}

/**
 * The `sysconf(_SC_CLK_TCK)` unit that /proc/<pid>/stat reports its times in — NOT the kernel's
 * internal `HZ`. Universally 100 on Linux, and Node/Bun expose no `sysconf`, so it is hardcoded.
 */
export const USER_HZ = 100;

/**
 * Env var stamped on every agent spawn (issue #1144), inherited by every process the agent ever
 * spawns. `/proc/<pid>/environ` is fixed at exec, so the marker survives `cd`, backgrounding,
 * PID-1 reparenting and worktree deletion — which is what lets `reapMarkedOrphans` attribute an
 * orphan to a session EXACTLY, rather than guessing from its cwd.
 *
 * ID DOMAIN — load-bearing: the value MUST be a `sessions`-table id, because the reaper resolves it
 * against the store to decide whether the owning session is archived. The aux/satellite spawns
 * (review.ts, plan-gate.ts, doc-agent.ts, standalone-critic.ts — all via `resolveAuxSpawn`) pass a
 * critic/doc-agent id that is NOT a sessions row, so they are deliberately NOT marked: their leaks
 * stay unmarked and are therefore always spared. If they are ever marked, they must use
 * `descriptor.parentSessionId`, never their own id.
 */
export const SESSION_MARKER_ENV = "SHEPHERD_SESSION_ID";

// The agent itself runs `claude` with cwd == worktree; never offer to kill it.
// Exported so the darwin-only CI test can assert lsof's `c` field for a real
// `claude`-named process resolves into this set (the equivalence a fixture can't prove).
export const AGENT_COMMS = new Set(["claude", "codex"]);

/**
 * git spares. An agent's `git fetch` triggers a detached `git gc --auto` (gc.autoDetach defaults on)
 * which INHERITS the session marker, is non-listening, and runs at ~100% CPU from birth on a large
 * repo — it clears every other gate. SIGKILLing it strands a stale `gc.pid` lock, and the repo is
 * then never gc'd again.
 *
 * `/proc/<pid>/comm` is kernel-truncated to TASK_COMM_LEN-1 = 15 chars, so `git-pack-objects` (16)
 * surfaces as `git-pack-object` and can never match an exact entry — the `git-` PREFIX rule below is
 * what actually covers it. The exact set is kept for the names that do fit.
 */
const GIT_COMMS = new Set(["git", "git-gc", "git-repack", "git-maintenance"]);

function isGitComm(comm: string): boolean {
  return GIT_COMMS.has(comm) || comm.startsWith("git-");
}

// Path segment every shepherd session/review worktree lives under. The orphan
// sweeps refuse to act on any path lacking it, so a mistaken caller passing a repo
// root (or any non-worktree path) can never SIGKILL unrelated host processes.
// Exported so the tmp-sweep worktree reaper shares the exact same marker rather
// than forking the definition.
export const WORKTREE_MARKER = "/.shepherd-worktrees/";

// readlink(/proc/<pid>/cwd) appends this once the directory is unlinked; the kernel
// keeps the inode alive for the still-running process. A "(deleted)" cwd under the
// worktree marker is the unambiguous signal of an orphan whose worktree is already gone.
const DELETED_SUFFIX = " (deleted)";

/** Stable selection key — lets the client echo a choice back without trusting raw pids. */
export function leftoverKey(l: Pick<Leftover, "kind" | "name" | "port" | "pid">): string {
  return l.kind === "process" ? `process:${l.pid}` : `system:${l.name}:${l.port ?? ""}`;
}

/** Segment-aligned containment: `path` is `root` itself or lives under it. Exported
 *  so the tmp-sweep reaper reuses the same idiom (a `startsWith` without the `/`
 *  guard would treat `/a/bc` as under `/a/b`). */
export function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root + "/");
}

// ── scratchpad provenance fallback ──────────────────────────────────────────
//
// Agents prototyping in the Claude scratchpad (`$TMPDIR/claude-$uid/…`, i.e. under
// `agentTmpDir()`) start their dev servers THERE, so a cwd-under-worktree test alone
// renders them invisible — no preview, no stop, no leftover offer.
//
// The fallback attributes such a process by PROVENANCE instead: `SESSION_MARKER_ENV` is
// stamped on every agent spawn and inherited by everything it spawns, so it survives the
// `cd` that moved the process out of the worktree. Two properties keep it narrow:
//
//   - the cwd must first be under the scratch root, a plain string test on data
//     `scanProcs` already read. Only then is the environ consulted, so the mmap-lock
//     read never touches an unrelated host process.
//   - `scratchRoot === null` (redirect disabled via SHEPHERD_AGENT_TMPDIR="") and a
//     backend without `environForPid` (darwin, deliberately, to keep the #1144 runaway
//     reaper fail-closed) both disable it entirely.
//
// The scratch root is passed IN rather than imported: `tmp-sweep.ts` already imports
// this module, so reading `agentTmpDir()` here would close a cycle. It doubles as the
// test seam.

/** This process's owning session per `SESSION_MARKER_ENV`, or null when the backend
 *  exposes no environ or the process carries no marker. */
function sessionMarkerFor(pid: number, probes: ReaperProbes): string | null {
  const id = probes.environForPid?.(pid)?.[SESSION_MARKER_ENV];
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** Cheap gate: is this cwd inside the agent scratch tree at all? False whenever the
 *  redirect is disabled, which is what keeps the whole fallback opt-out-able. */
function isScratchRooted(cwd: string, scratchRoot: string | null): boolean {
  return scratchRoot !== null && isUnder(cwd, scratchRoot);
}

/**
 * Does this process belong to the session rooted at `root`?
 *
 * cwd containment first (unchanged fast path), then the scratchpad provenance fallback.
 * THE single predicate for every single-session site — the class-2 leftover sweep and
 * BOTH halves of the stop path (`candidatesOn` proposes, `verifiesLive` re-proves).
 * Teaching only one half of that pair would either propose candidates the live check
 * then rejects — turning every stop of a scratchpad-rooted server into `"refused"` — or
 * signal on a weaker rule than the one that proposed it. `scanListeningPortsByWorktree`
 * resolves many sessions at once so it cannot use this shape, but it is built from the
 * same two primitives above.
 */
function containedBySession(
  proc: { pid: number; cwd: string },
  root: string,
  sessionId: string | null | undefined,
  scratchRoot: string | null,
  probes: ReaperProbes,
): boolean {
  if (isUnder(proc.cwd, root)) return true;
  if (!sessionId || !isScratchRooted(proc.cwd, scratchRoot)) return false;
  return sessionMarkerFor(proc.pid, probes) === sessionId;
}

/** Max hint directories reported per scratchpad-rooted listener (see `hintDirsFor`). */
const MAX_HINT_DIRS = 4;

/**
 * Directories to look for a `.shepherd-preview` hint next to a scratchpad-rooted
 * server: its own cwd, then ancestors, stopping at (and excluding) the scratch root.
 *
 * An agent that writes the hint one level up from where it started the server is the
 * case this covers. Capped, and every entry is already proven to be under the scratch
 * root, so the preview sweep reads a bounded number of tiny files.
 */
function hintDirsFor(cwd: string, scratchRoot: string): string[] {
  const out: string[] = [];
  let dir = cwd;
  while (out.length < MAX_HINT_DIRS && isUnder(dir, scratchRoot) && dir !== scratchRoot) {
    out.push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

// ── pid-recycle fingerprint (#1925) ─────────────────────────────────────────
//
// Every path in this file that signals a pid does so on the strength of data read EARLIER: a cwd
// and comm from `scanProcs`, a "(deleted)" suffix, a port from `portsForPid`, a ppid. Between those
// reads and the `killPid` the process can exit and the kernel can hand its pid to something
// unrelated, which the signal would then hit. `starttime` (ticks since boot) is the kernel's own
// answer to "is this still the same process", and `reapMarkedOrphans` uses it too.
//
// The idiom is OPEN A BRACKET, VERIFY LATE. `openSignalBracket` captures `starttime` and then
// RE-READS the cwd/comm that qualified the candidate; `isSameProcess` re-reads `starttime` at the
// signal. Every read the decision rests on therefore happens strictly BETWEEN two matching
// `starttime` reads, so a recycle anywhere in that span is caught.
//
// WHY THE RE-READ IS LOAD-BEARING and not belt-and-braces: `scanProcs` is a full-host /proc walk
// that readlinks a cwd per pid, so the identity of a pid enumerated early is already many
// milliseconds stale by the time the loop reaches it — a WIDER window than the per-candidate probes
// that follow. Capturing `starttime` without re-reading cwd/comm would fingerprint whatever now
// holds the pid and then happily match it at verify time, signalling the recycled process on the
// dead one's cwd. The bracket has to start before the identity is established, not after.
//
// RESIDUAL, inherent to the fingerprint: `starttime` has USER_HZ (10ms) granularity, so a pid
// recycled into a process that started within the same tick is indistinguishable. Closing that
// needs pidfd, which is out of scope here — `reapMarkedOrphans` carries the same residual.

/** The identity `scanProcs` reported for a candidate — what every site's filter actually judged. */
type ScannedProc = { pid: number; cwd: string; comm: string };

/**
 * A pid's `starttime`, or null when it cannot be read: the backend supplies no `cpuStatForPid`
 * (darwin, `nullProbes`), or the process is already gone.
 */
function startTicksFor(pid: number, probes: ReaperProbes): number | null {
  return probes.cpuStatForPid?.(pid)?.starttime ?? null;
}

/**
 * Open the signal bracket for a candidate `scanProcs` qualified: capture its recycle fingerprint,
 * then re-read the cwd and comm the caller's filter judged and require them UNCHANGED. Returns the
 * captured `starttime` to hand to {@link isSameProcess} at the signal, or null when this process
 * must not be signalled at all.
 *
 * Byte-equality against the scanned values rather than re-running each site's predicate: the
 * predicate already passed on exactly these strings, so "still the same strings" is both sufficient
 * and site-agnostic. A process that legitimately `chdir`s (or `prctl(PR_SET_NAME)`s) between the
 * scan and here is therefore spared — the safe direction, and rare enough not to cost real coverage.
 *
 * FAILS CLOSED — an unreadable stat, an absent `cpuStatForPid`/`cwdForPid`/`commForPid`, and any
 * divergence all answer null. That costs nothing on either real backend: `linuxProbes` supplies all
 * three and reads world-readable /proc, so a null there means the process is already gone;
 * `makeDarwinProbes` omits `cpuStatForPid` and sets `canAuthorizeSignal: false`, so every caller
 * here is already a no-op on that backend.
 */
function openSignalBracket(p: ScannedProc, probes: ReaperProbes): number | null {
  const startTicks = startTicksFor(p.pid, probes);
  if (startTicks === null) return null;
  // Strictly AFTER the capture, so a recycle before this point is caught by the verify.
  if (!probes.cwdForPid || !probes.commForPid) return null;
  if (probes.cwdForPid(p.pid) !== p.cwd || probes.commForPid(p.pid) !== p.comm) return null;
  return startTicks;
}

/**
 * Does `pid` still fingerprint the process `captured` was taken from?
 *
 * FAILS CLOSED — an absent capture, an absent probe, an unreadable stat and a genuine mismatch all
 * answer false, i.e. "do not signal". That costs nothing on either real backend: `linuxProbes`
 * always supplies `cpuStatForPid` and /proc/<pid>/stat is world-readable, so a null there means the
 * process is already gone; `makeDarwinProbes` omits the probe but also omits `ppidForPid` and sets
 * `canAuthorizeSignal: false`, so every caller here is already a no-op on that backend.
 */
function isSameProcess(
  pid: number,
  captured: number | null | undefined,
  probes: ReaperProbes,
): boolean {
  return captured != null && startTicksFor(pid, probes) === captured;
}

/** Upper bound on the descendant tree {@link killReparentedOrphan} walks under one orphan root. */
const MAX_ORPHAN_DESCENDANTS = 256;

/**
 * Is `ppid` the parent an ABANDONED process gets? PID 1, or — on a systemd host — the user
 * manager (`systemd --user`), which is a child subreaper (`PR_SET_CHILD_SUBREAPER`): the kernel
 * reparents an orphan from a herdr pane or an agent scope to IT, never to PID 1 (#4039). Matched by
 * comm, not `$MANAGERPID`, so it holds however Shepherd itself was started. No uid check: a
 * same-uid orphan can only be reparented to one of its own ancestor subreapers.
 */
function isReparentedParent(ppid: number | null, probes: ReaperProbes): boolean {
  if (ppid === null) return false;
  return ppid === 1 || probes.commForPid?.(ppid) === "systemd";
}

/**
 * Every descendant of `rootPid` (BFS over `childrenOf`, capped at {@link MAX_ORPHAN_DESCENDANTS}),
 * each with the `starttime` captured NOW so its kill can be re-verified against recycling. Spares
 * the server itself and agent comms. `childrenOf` absent ⇒ [] (the root alone is signalled).
 */
function collectDescendants(
  rootPid: number,
  probes: ReaperProbes,
): { pid: number; startTicks: number }[] {
  const out: { pid: number; startTicks: number }[] = [];
  if (!probes.childrenOf) return out;
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0 && out.length < MAX_ORPHAN_DESCENDANTS) {
    const fresh = probes.childrenOf(queue.shift()!).filter((c) => !seen.has(c));
    for (const child of fresh) {
      seen.add(child);
      queue.push(child);
      const entry = descendantEntry(child, probes);
      if (entry && out.length < MAX_ORPHAN_DESCENDANTS) out.push(entry);
    }
  }
  return out;
}

/** A descendant to signal, fingerprinted — or null for the server itself, an agent, or a pid gone. */
function descendantEntry(
  pid: number,
  probes: ReaperProbes,
): { pid: number; startTicks: number } | null {
  if (pid === process.pid || AGENT_COMMS.has(probes.commForPid?.(pid) ?? "")) return null;
  const startTicks = startTicksFor(pid, probes);
  return startTicks === null ? null : { pid, startTicks };
}

/** SIGKILL `pid`; whether a signal was actually SENT (a throw = the process already exited). */
function sigkill(pid: number, probes: ReaperProbes): boolean {
  try {
    probes.killPid(pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

/**
 * The shared tail of both orphan sweeps ({@link ProcessReaper.reapOrphansUnder},
 * {@link reapDeletedWorktreeOrphans}): confirm the kernel has reparented this process to PID 1 or
 * the systemd user manager ({@link isReparentedParent}) — the "abandoned, not a live child" signal
 * — then SIGKILL it AND its descendant tree. The bracket spans the cwd/comm re-read and the
 * `ppidForPid` read, so every gate the root's kill rests on is verified against one unchanged
 * `starttime`.
 *
 * The tree matters for wrappers (#4039): an orphaned `npm run dev` has `vite` as its child, which
 * is NOT an orphan (its parent is the wrapper) — kill only the wrapper and vite survives until the
 * next daily sweep. Descendants are enumerated BEFORE the root dies (after, they are reparented and
 * the tree is gone), each fingerprinted and re-verified right before its own SIGKILL.
 *
 * Returns the number of signals actually SENT (not death confirmations). Best-effort: a `killPid`
 * that throws because the process exited first does not count, and is not an error.
 */
function killReparentedOrphan(p: ScannedProc, probes: ReaperProbes): number {
  const startTicks = openSignalBracket(p, probes);
  if (startTicks === null) return 0;
  if (!isReparentedParent(probes.ppidForPid?.(p.pid) ?? null, probes)) return 0;
  const descendants = collectDescendants(p.pid, probes);
  if (!isSameProcess(p.pid, startTicks, probes)) return 0;
  if (!sigkill(p.pid, probes)) return 0;
  let sent = 1;
  for (const d of descendants) {
    if (isSameProcess(d.pid, d.startTicks, probes) && sigkill(d.pid, probes)) sent++;
  }
  return sent;
}

/** Canonical worktree root for comparison against probe-reported cwds: trailing
 *  slashes stripped, then `probes.normalizeRoot` applied (identity on Linux;
 *  realpath on darwin, where lsof reports the kernel-resolved cwd). */
function normRoot(worktreePath: string, probes: ReaperProbes): string {
  const stripped = worktreePath.replace(/\/+$/, "");
  return probes.normalizeRoot ? probes.normalizeRoot(stripped) : stripped;
}

// ── class-3 transcript heuristic ────────────────────────────────────────────

/** Yield every Bash tool command recorded in a Claude JSONL transcript. */
function* bashCommands(text: string): Iterable<string> {
  for (const o of eachJsonlObject(text)) {
    const rec = o as { message?: { content?: unknown } } | undefined;
    const content = rec?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (
        item?.type === "tool_use" &&
        item?.name === "Bash" &&
        typeof item?.input?.command === "string"
      ) {
        yield item.input.command as string;
      }
    }
  }
}

/**
 * Map a launching command to a system leftover + its counter-command. Only the
 * `tailscale serve --bg` proxy qualifies today: it backgrounds its own daemon
 * (no cwd in the worktree), so the cwd scan can't see it — but the transcript can,
 * and `tailscale serve --https=<port> off` reverses it.
 */
function systemLeftoverFor(cmd: string): Omit<Leftover, "key"> | null {
  if (!/\btailscale\s+serve\b/.test(cmd) || !/--bg\b/.test(cmd)) return null;
  const m = cmd.match(/--https[=\s]+(\d+)/);
  if (!m) return null;
  const port = Number(m[1]);
  return {
    kind: "system",
    name: "tailscale serve",
    port,
    command: { bin: "tailscale", args: ["serve", `--https=${port}`, "off"] },
  };
}

function scanTranscript(text: string): Leftover[] {
  const byKey = new Map<string, Leftover>();
  for (const cmd of bashCommands(text)) {
    const hit = systemLeftoverFor(cmd);
    if (!hit) continue;
    const key = leftoverKey(hit);
    if (!byKey.has(key)) byKey.set(key, { ...hit, key });
  }
  return [...byKey.values()];
}

// ── default probes (real /proc + child_process) ─────────────────────────────

/** Parse /proc/net/tcp[6] into a map of socket inode → listening local port. */
function listeningInodeToPort(): Map<number, number> {
  const map = new Map<number, number>();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== "0A") continue; // 0A == TCP_LISTEN
      const port = parseInt(f[1]!.split(":")[1] ?? "", 16);
      const inode = Number(f[9]);
      if (Number.isFinite(port) && Number.isFinite(inode)) map.set(inode, port);
    }
  }
  return map;
}

/** Read a process's parent pid from the `PPid:` line of /proc/<pid>/status. */
function readPpid(pid: number): number | null {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return null; // process gone, or not ours to inspect
  }
  const m = text.match(/^PPid:\s+(\d+)/m);
  return m ? Number(m[1]) : null;
}

/** Depth of a pid's pid namespace: `NSpid:` lists its pid in each one, outermost first. */
function readPidNamespaceDepth(pid: number): number | null {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return null; // process gone, or not ours to inspect
  }
  const m = text.match(/^NSpid:((?:\s+\d+)+)$/m);
  return m ? m[1]!.trim().split(/\s+/).length : null;
}

/** Every numeric dirent under /proc — i.e. every pid on the host. */
function readPids(): number[] {
  try {
    return readdirSync("/proc")
      .filter((e) => /^\d+$/.test(e))
      .map(Number);
  } catch {
    return [];
  }
}

/**
 * Parse /proc/<pid>/stat.
 *
 * The comm field (2) is wrapped in parens AND may itself contain spaces and parens — e.g. a process
 * named `foo (bar)`. So the only safe split point is the LAST ')': everything after it is field 3
 * onward, whitespace-separated. Fields (1-indexed): 14 utime, 15 stime, 16 cutime, 17 cstime,
 * 22 starttime — which land at offsets 11, 12, 13, 14 and 19 of that remainder.
 */
function readCpuStat(pid: number): CpuStat | null {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null; // process gone, or not ours to inspect
  }
  const close = text.lastIndexOf(")");
  if (close === -1) return null;
  const f = text
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const at = (i: number) => Number(f[i]);
  const stat = {
    utime: at(11),
    stime: at(12),
    cutime: at(13),
    cstime: at(14),
    starttime: at(19),
  };
  return Object.values(stat).every(Number.isFinite) ? stat : null;
}

/** Parse the NUL-separated /proc/<pid>/environ into a map. */
function readEnviron(pid: number): Record<string, string> | null {
  let raw: string;
  try {
    raw = readFileSync(`/proc/${pid}/environ`, "utf8");
  } catch {
    return null; // process gone, or not ours to inspect
  }
  const env: Record<string, string> = {};
  for (const entry of raw.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/** Direct children of a pid: the union of every thread's /proc/<pid>/task/<tid>/children. */
function readChildren(pid: number): number[] {
  let tids: string[];
  try {
    tids = readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  const out = new Set<number>();
  for (const tid of tids) {
    let text: string;
    try {
      text = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
    } catch {
      continue;
    }
    for (const c of text.split(/\s+/)) if (/^\d+$/.test(c)) out.add(Number(c));
  }
  return [...out];
}

/** A pid's NUL-separated /proc/<pid>/cmdline joined by spaces, or null when unreadable. */
function readCmdline(pid: number): string | null {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
  } catch {
    return null;
  }
}

/** System uptime in seconds — the first field of /proc/uptime. */
function readUptimeSeconds(): number | null {
  try {
    const n = Number(readFileSync("/proc/uptime", "utf8").trim().split(/\s+/)[0]);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** Read the socket inodes held open by a single process from /proc/<pid>/fd. */
function readSocketInodes(pid: number): number[] {
  let fds: string[];
  try {
    fds = readdirSync(`/proc/${pid}/fd`);
  } catch {
    return [];
  }
  const inodes: number[] = [];
  for (const fd of fds) {
    let target: string;
    try {
      target = readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue;
    }
    const m = target.match(/^socket:\[(\d+)\]$/);
    if (m) inodes.push(Number(m[1]));
  }
  return inodes;
}

const linuxProbes: ReaperProbes = {
  scanProcs() {
    let entries: string[];
    try {
      entries = readdirSync("/proc");
    } catch {
      return [];
    }
    const out: { pid: number; cwd: string; comm: string }[] = [];
    for (const e of entries) {
      if (!/^\d+$/.test(e)) continue;
      const pid = Number(e);
      let cwd: string;
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        continue; // process gone, or not ours to inspect
      }
      let comm = "";
      try {
        comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
      } catch {
        /* best-effort: process exited mid-scan — keep comm empty */
      }
      out.push({ pid, cwd, comm });
    }
    return out;
  },
  portsForPid(pid) {
    const listen = listeningInodeToPort();
    const ports = readSocketInodes(pid)
      .map((inode) => listen.get(inode))
      .filter((p): p is number => p != null);
    return [...new Set(ports)].sort((a, b) => a - b);
  },
  listeningPorts() {
    return new Set(listeningInodeToPort().values());
  },
  inodeToPortMap() {
    return listeningInodeToPort();
  },
  socketInodesForPid(pid) {
    return readSocketInodes(pid);
  },
  ppidForPid(pid) {
    return readPpid(pid);
  },
  listPids() {
    return readPids();
  },
  commForPid(pid) {
    try {
      return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    } catch {
      return "";
    }
  },
  environForPid(pid) {
    return readEnviron(pid);
  },
  pidNamespaceDepth(pid) {
    return readPidNamespaceDepth(pid);
  },
  cpuStatForPid(pid) {
    return readCpuStat(pid);
  },
  uptimeSeconds() {
    return readUptimeSeconds();
  },
  cwdForPid(pid) {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  },
  childrenOf(pid) {
    return readChildren(pid);
  },
  cmdlineOf(pid) {
    return readCmdline(pid);
  },
  readTranscript(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  },
  killPid(pid, signal) {
    process.kill(pid, signal);
  },
  run(bin, args) {
    execFileSync(bin, args, { stdio: "ignore" });
  },
};

/**
 * Probes for an unsupported platform (Windows, etc.): every read is empty AND
 * `snapshotState()` reports `"none"`, so the `| null`-returning scan helpers return
 * `null` ("unknown") rather than an all-`false` map. Without the `snapshotState`
 * declaration the "absent ⇒ fresh" default would apply, and the fail-open sweeps
 * (`reapStaleReviewWorktrees`, `reapAbandonedWorktrees`) would treat empty data as
 * "nothing alive" and delete worktrees / disable their live-cwd guard. `false`
 * `canAuthorizeSignal` AND no `liveProcForPid` keep `stopListenersOnPort` a no-op here
 * too — reporting `"unsupported"`. Both halves matter: since #1922 darwin also sets the
 * flag false, but supplies the live re-read that earns it a signal per candidate, so it
 * reports `"refused"` rather than `"unsupported"` when it declines.
 */
const nullProbes: ReaperProbes = {
  scanProcs: () => [],
  portsForPid: () => [],
  readTranscript: () => "",
  killPid: () => {},
  run: () => {},
  listPids: () => [],
  commForPid: () => "",
  cwdForPid: () => null,
  snapshotState: () => "none",
  canAuthorizeSignal: false,
  refresh: () => Promise.resolve(),
};

/**
 * Select the probe backend for a platform. Exported as a PURE selector so the
 * darwin/linux/win32 branches are assertable without touching the module-level
 * default (which is built once at import time, so `process.platform` can never be
 * re-read in a test). `linuxProbes` reads /proc live; `makeDarwinProbes()` runs an
 * `lsof`-backed snapshot cell; anything else gets `nullProbes`.
 */
export function makeDefaultProbes(platform: NodeJS.Platform = process.platform): ReaperProbes {
  if (platform === "linux") return linuxProbes;
  if (platform === "darwin") return makeDarwinProbes();
  return nullProbes;
}

/** The module default: dispatched once for this host. */
const defaultProbes: ReaperProbes = makeDefaultProbes();

/**
 * A snapshot of every same-uid process's current working directory (raw
 * `/proc/<pid>/cwd` readlink targets), reusing the existing synchronous
 * `scanProcs` /proc scan. `readlink` on another user's process yields `EACCES`
 * and is skipped by `scanProcs` — so this is a same-uid guarantee, not absolute.
 *
 * SYNCHRONOUS by design: the tmp-sweep worktree reaper's live-cwd refusal needs
 * this signal, but that module is all-async — so the caller (`fireTmpSweep`) takes
 * ONE deferred snapshot here and passes the resolved set in, keeping the sync
 * `/proc` walk out of the async module. A deleted cwd carries a `" (deleted)"`
 * suffix; that never resolves to an on-disk worktree, so it is harmless noise the
 * reaper's realpath step drops.
 *
 * Returns `null` when the snapshot backend cannot support a negative verdict
 * (`snapshotState()` is `"none"`/`"stale"`, i.e. darwin with no successful recent
 * `lsof`). The tmp-sweep live-cwd guard is FAIL-OPEN — an empty array refuses
 * nothing — so the caller MUST treat `null` as "unknown, skip the reap" rather
 * than defaulting to `[]`, or it would silently delete worktrees whose live cwd
 * it cannot see.
 */
export function liveProcCwds(probes: ReaperProbes = defaultProbes): string[] | null {
  if (probes.snapshotState && probes.snapshotState() !== "fresh") return null;
  return probes.scanProcs().map((p) => p.cwd);
}

/**
 * The distinct config dirs of the Claude processes running as this user: `CLAUDE_CONFIG_DIR`, else
 * `$HOME/.claude`, from each process's own environment. Claude registers its running sessions there
 * (`readLiveClaudeSessionIds` in `tmp-sweep.ts`), so these are the registries to read to know them all.
 *
 * Sandboxed agents (a nested pid namespace) are left out: they can't register on the host, and
 * Shepherd knows their session ids. SYNCHRONOUS, like {@link liveProcCwds}.
 *
 * Returns `null` ("unknown") when the backend can't read environments (darwin), or when the config
 * dir of a process that is still running can't be determined.
 */
export function liveClaudeConfigDirs(probes: ReaperProbes = defaultProbes): string[] | null {
  const { environForPid, pidNamespaceDepth, commForPid } = probes;
  if (!environForPid || !pidNamespaceDepth || !commForPid) return null;
  const dirs = new Set<string>();
  for (const { pid, comm } of probes.scanProcs()) {
    if (comm !== "claude") continue;
    const depth = pidNamespaceDepth(pid);
    if (depth !== null && depth > 1) continue;
    const dir = depth === null ? null : claudeConfigDirOf(environForPid(pid));
    if (dir !== null) dirs.add(dir);
    else if (commForPid(pid) === "claude") return null; // still running, yet unreadable
  }
  return [...dirs];
}

/** The config dir a Claude process with this environment uses, or null when it can't be told. */
function claudeConfigDirOf(env: Record<string, string> | null): string | null {
  if (!env) return null;
  const dir = env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, ".claude") : "");
  return isAbsolute(dir) ? dir : null;
}

export class ProcessReaper {
  /** `scratchRoot` enables the scratchpad provenance fallback for the single-session
   *  paths (leftover sweep + stop). Null (the default) leaves them cwd-only; production
   *  wires `agentTmpDir()` in src/index.ts. */
  constructor(
    private probes: ReaperProbes = defaultProbes,
    private scratchRoot: string | null = null,
  ) {}

  /** Detect surviving leftovers for a session (classes 2 + 3). */
  detect(s: {
    id: string;
    worktreePath: string;
    claudeSessionId: string;
    isolated: boolean;
    spawnAccountDir?: string | null;
  }): Leftover[] {
    // Non-isolated sessions never got a private worktree — their `worktreePath` IS
    // the shared repo root, where the shepherd server itself (and other unrelated
    // long-running servers) are rooted. A cwd scan there flags processes that merely
    // share the dir, not ones the session launched, so skip class 2 entirely.
    const procs = s.isolated ? this.scanWorktreeProcs(s.worktreePath, s.id) : [];
    return [...procs, ...this.scanSystemSideEffects(s)];
  }

  /** Class 2 — processes belonging to the session that listen on a port: living in its
   *  worktree, or scratchpad-rooted and carrying its marker. */
  private scanWorktreeProcs(worktreePath: string, sessionId: string): Leftover[] {
    // A backend that may not authorize a signal on its own (darwin) must not OFFER
    // class-2 leftovers: `reap()` gates its pid branch on that same
    // `canAuthorizeSignal` flag, so every one of them would be listed under
    // "Terminate & close" and signal nothing — strictly worse than the pre-#1912
    // behaviour, where an empty `scanProcs` meant nothing was ever offered. So fail
    // closed, exactly as class-3 does when `listeningPorts` is absent. (The COUNT is
    // honest either way since #1925: `reap()` returns terminations actually performed
    // and `SessionService.archive` reports THAT, not the size of the list it was
    // handed. It is the dead menu entry that is worth avoiding.)
    //
    // The gate is the flag, NOT an inert `killPid`: #1922 made darwin's a real
    // `process.kill`. It armed `stopListenersOnPort` alone, and only because that path
    // re-proves one pid live against one known port immediately before signalling. A
    // whole-worktree leftover sweep has no equivalent of that check, so this stays
    // closed deliberately, not by omission.
    if (this.probes.canAuthorizeSignal === false) return [];
    const root = normRoot(worktreePath, this.probes);
    const out: Leftover[] = [];
    for (const p of this.probes.scanProcs()) {
      // Never offer to reap ourselves: the shepherd server runs in the worktree's
      // own repo and listens on a port, so without this it could surface itself.
      if (p.pid === process.pid) continue;
      if (AGENT_COMMS.has(p.comm)) continue;
      if (!containedBySession(p, root, sessionId, this.scratchRoot, this.probes)) continue;
      // Open the signal bracket BEFORE the portsForPid read, so both that read and `reap`'s later
      // verify sit inside it. A process the bracket refuses is not OFFERED at all: `reap` would
      // refuse to signal it, so offering it would put an un-killable entry under "Terminate &
      // close" that silently does nothing — the same dead affordance the no-authority
      // short-circuit above exists to prevent. The COUNT is honest either way (`reap` returns
      // terminations performed); it is the phantom menu entry that is worth avoiding.
      const startTicks = openSignalBracket(p, this.probes);
      if (startTicks === null) continue;
      const ports = this.probes.portsForPid(p.pid);
      if (ports.length === 0) continue; // no listener ⇒ a transient child, not a server
      out.push({
        kind: "process",
        name: p.comm || `pid ${p.pid}`,
        port: ports[0]!,
        pid: p.pid,
        startTicks,
        key: leftoverKey({ kind: "process", name: p.comm, port: ports[0]!, pid: p.pid }),
      });
    }
    return out;
  }

  /** Class 3 — system side-effects scraped from the transcript, port-verified. */
  private scanSystemSideEffects(s: {
    worktreePath: string;
    claudeSessionId: string;
    spawnAccountDir?: string | null;
  }): Leftover[] {
    if (!s.claudeSessionId) return [];
    const text = this.probes.readTranscript(
      jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir),
    );
    if (!text) return [];
    // No `listeningPorts` probe (darwin) ⇒ class-3 detection is not implemented on
    // this backend. Fail closed: offer NO leftovers rather than surface a
    // `tailscale serve … off` counter-command for a mapping we cannot verify is
    // still live. Matches today's macOS behaviour (empty /proc → empty filter).
    if (!this.probes.listeningPorts) return [];
    const listening = this.probes.listeningPorts();
    // drop any whose port no longer listens — already stopped by hand
    return scanTranscript(text).filter((hit) => hit.port == null || listening.has(hit.port));
  }

  /**
   * Signal every process under `worktreePath` that is currently listening on
   * exactly `port`, to terminate it. Excludes the shepherd process itself and
   * the `claude` agent. Returns the count of processes signalled (a signals-SENT
   * count — NOT a death confirmation; a process may ignore the signal or take
   * time to exit). Used by preview stop (idle-stop sends SIGTERM then escalates
   * to SIGKILL; force-stop sends SIGKILL).
   *
   * SCOPE: only the process actually LISTENING on `port` is signalled — that is
   * the RAM-heavy bundler/server (Vite/Next/esbuild/node), so the bulk of memory
   * is reclaimed. A lightweight parent WRAPPER that merely spawned it (e.g.
   * `npm run dev` → vite) is not under this port and may linger holding its own
   * (small) footprint until the agent's shell reaps it. We deliberately don't
   * walk the process tree: the wrapper is often the agent's own backgrounded job,
   * and killing up the tree risks disrupting the agent's pane/job control — the
   * exact harm the opt-in, agent-idle-gated design avoids.
   *
   * Returns `{ signalled, outcome }`:
   *
   * - `"ok"` — the run completed. `signalled` may still be 0, meaning nothing matched
   *   (the normal Linux "already gone" answer).
   * - `"unsupported"` — this backend cannot signal at all: it may not authorize on its
   *   own (`canAuthorizeSignal === false`) AND supplies no `liveProcForPid` to earn it.
   *   Windows/`nullProbes`.
   * - `"refused"` — the backend COULD have signalled, but this attempt could not be
   *   made safely: the snapshot is past its kill-age bound, or every candidate failed
   *   live re-verification. Distinct from `"ok"` with 0 precisely so it never reads as
   *   "nothing was running".
   *
   * Neither `"unsupported"` nor `"refused"` sends anything, so neither may advance the
   * idle-stop escalation ladder — see `StatusPoller.escalateIdleStop`. The Linux
   * backend only ever returns `"ok"`: both verification seams are absent there, which
   * defaults to permissive because its probes already read live /proc at the instant of
   * the signal.
   */
  stopListenersOnPort(
    worktreePath: string,
    port: number,
    signal: NodeJS.Signals = "SIGTERM",
    sessionId?: string | null,
  ): { signalled: number; outcome: "ok" | "unsupported" | "refused" } {
    const verify = this.probes.liveProcForPid?.bind(this.probes);
    // No authority of its own AND no way to earn it per-signal ⇒ nothing to do here.
    if (this.probes.canAuthorizeSignal === false && !verify) {
      return { signalled: 0, outcome: "unsupported" };
    }
    // BEFORE iterating: candidates come from the backing snapshot, so an out-of-window
    // cell yielding zero of them is indistinguishable from "nothing is listening".
    if (this.probes.signalWindowOpen?.() === false) {
      return { signalled: 0, outcome: "refused" };
    }
    const root = normRoot(worktreePath, this.probes);
    let count = 0;
    let rejected = 0;
    for (const { pid, startTicks } of this.candidatesOn(root, port, sessionId)) {
      // TWO WAYS to prove the pid still belongs to the process the snapshot proposed, and a
      // backend supplies exactly one of them:
      //  - `liveProcForPid` (darwin, #1922) — re-prove the SAME predicates against live data.
      //    macOS has no cheap starttime equivalent, so identity is proven by consequence: a
      //    recycled pid fails on its cwd, its ports, or both.
      //  - the starttime bracket (Linux, #1925) — re-read the fingerprint captured in
      //    `candidatesOn` before `portsForPid`, so that read and this check straddle it.
      // Requiring BOTH would disarm darwin, which has no `cpuStatForPid`; requiring neither is
      // the hole #1925 closed. `isSameProcess` fails closed on a null capture, so a backend with
      // neither seam signals nothing.
      const proven = verify
        ? this.verifiesLive(verify, pid, root, port, sessionId)
        : isSameProcess(pid, startTicks, this.probes);
      if (!proven) {
        rejected++;
        continue;
      }
      try {
        this.probes.killPid(pid, signal);
        count++;
      } catch {
        /* best-effort: process may have already exited */
      }
    }
    // A partial success is a success; only an all-rejected run is a refusal. A kill that
    // threw (the process exited underneath us) is neither — that is the benign race the
    // Linux path has always reported as `ok`.
    if (count === 0 && rejected > 0) return { signalled: 0, outcome: "refused" };
    return { signalled: count, outcome: "ok" };
  }

  /** Candidates the backing snapshot PROPOSES for a stop: contained by the session (under
   *  `root`, or scratchpad-rooted with its marker), listening on `port`, and neither ourselves
   *  nor the agent. Only a proposal — `stopListenersOnPort` proves each one before it may be
   *  signalled, either live (`verifiesLive`) or by fingerprint.
   *
   *  `startTicks` is captured BEFORE the `portsForPid` read so that read falls inside the
   *  bracket (#1925); it is null on a snapshot backend with no `cpuStatForPid`, which proves
   *  its candidates the other way and never consults it. */
  private *candidatesOn(
    root: string,
    port: number,
    sessionId?: string | null,
  ): Iterable<{ pid: number; startTicks: number | null }> {
    for (const proc of this.probes.scanProcs()) {
      if (proc.pid === process.pid) continue;
      if (AGENT_COMMS.has(proc.comm)) continue;
      if (!containedBySession(proc, root, sessionId, this.scratchRoot, this.probes)) continue;
      const startTicks = openSignalBracket(proc, this.probes);
      if (!this.probes.portsForPid(proc.pid).includes(port)) continue;
      yield { pid: proc.pid, startTicks };
    }
  }

  /** Re-apply this class's own containment/port/agent policy to a LIVE re-read of one
   *  candidate pid — the same three tests `candidatePidsOn` applies to snapshot data,
   *  so live and proposed candidates are judged by identical rules and the backend
   *  only ever supplies facts. */
  private verifiesLive(
    verify: NonNullable<ReaperProbes["liveProcForPid"]>,
    pid: number,
    root: string,
    port: number,
    sessionId?: string | null,
  ): boolean {
    const live = verify(pid);
    if (!live) return false;
    if (!containedBySession({ pid, cwd: live.cwd }, root, sessionId, this.scratchRoot, this.probes))
      return false;
    if (AGENT_COMMS.has(live.comm)) return false;
    return live.ports.includes(port);
  }

  /**
   * Rebuild the backing probe snapshot (darwin only; no-op otherwise). Exposed as
   * a method so it rides the already-injected `deps.reaper` seam — the poller,
   * server handlers and `SessionService` refresh through this rather than importing
   * a module-level default.
   */
  async refresh(opts?: { force?: boolean }): Promise<void> {
    await this.probes.refresh?.(opts);
  }

  /**
   * Can `detect` yield anything at all on this backend? False when BOTH leftover
   * classes are structurally short-circuited: class-2 when the backend cannot
   * authorize a signal (offering un-killable processes would report phantom
   * kills), class-3 when `listeningPorts` is absent (no uid-agnostic listener set
   * to verify against). Both hold on darwin today.
   *
   * Callers use this to skip the refresh-before-`detect` that would otherwise pay a
   * full-host `lsof` scan per session to feed a detector that cannot return a hit.
   * It is a capability question, not a freshness one — keeping it here means the two
   * short-circuit conditions stay in the one file that owns them.
   *
   * Unaffected by #1922: arming `stopListenersOnPort` on darwin left
   * `canAuthorizeSignal` false, so this still returns false there. The preview-stop
   * path drives its own refresh (`SessionService.refreshForStop`) rather than riding
   * this one.
   */
  canDetectLeftovers(): boolean {
    const classTwo = this.probes.canAuthorizeSignal !== false;
    const classThree = this.probes.listeningPorts !== undefined;
    return classTwo || classThree;
  }

  /** Health of the backing snapshot, for the Diagnose `preview_probes` row and the
   *  preview-start affordance. A pure cell read — never spawns. `driven` is false
   *  when nothing has asked for a refresh recently (an idle host), which the
   *  Diagnose row treats as "not currently exercised" rather than a fault. */
  health(): { state: "none" | "stale" | "fresh"; driven: boolean } {
    return {
      state: this.probes.snapshotState?.() ?? "fresh",
      driven: this.probes.refreshAttemptedRecently?.() ?? true,
    };
  }

  /**
   * Layer A (worktree teardown): SIGKILL every orphaned process (PPID 1 or the systemd user
   * manager, see `isReparentedParent`) — with its descendant tree — whose cwd is
   * under `worktreePath`. This is the leak the port-based class-2 detector misses — a
   * detached busy-loop (`yes &`, a load generator) listens on nothing, so the
   * listening-port test never flags it, yet it pegs cores forever once its launching
   * shell exits and reparents it to PID 1 (issue #1133).
   *
   * The reparented-parent filter is the orphan signal: a live agent-managed process has its
   * herdr/PTY as parent, not 1 or the user manager, so this never touches a running child — making it safe
   * at the generic teardown chokepoint regardless of whether the agent was stopped
   * first. `claude`/`codex` and the shepherd server itself are always spared.
   *
   * Defensive precondition: refuses any path not under `/.shepherd-worktrees/`, so a
   * caller that mistakenly passes a repo root cannot sweep unrelated host processes.
   *
   * Returns the count of processes signalled (signals SENT, not deaths confirmed).
   */
  reapOrphansUnder(worktreePath: string): number {
    const root = normRoot(worktreePath, this.probes);
    if (!(root + "/").includes(WORKTREE_MARKER)) return 0;
    let count = 0;
    for (const p of this.probes.scanProcs()) {
      if (p.pid === process.pid || AGENT_COMMS.has(p.comm)) continue;
      if (!isUnder(p.cwd, root)) continue;
      count += killReparentedOrphan(p, this.probes);
    }
    return count;
  }

  /**
   * Best-effort terminate each leftover (kill pid / run counter-command).
   *
   * Returns the number of terminations actually PERFORMED — a signal sent, or a counter-command
   * that returned without throwing. Not a death confirmation (a process may ignore SIGTERM), but
   * strictly honest about what this method did, which is why `SessionService.archive` reports it
   * rather than the size of the list it was handed: the recycle guard below and a throwing
   * `run()` both make the two diverge. BOTH kinds count — a class-3 `tailscale serve … off` is a
   * termination the operator asked for, and dropping it would silently deflate the Clear-merged
   * total `archiveMany` sums.
   *
   * The pid branch is gated twice, independently of `detect`:
   *  - SIGNAL AUTHORITY. Today `scanWorktreeProcs` already returns [] on a no-authority backend, so
   *    a caller that derives leftovers from `detect` (SessionService.archive) can't reach it — but
   *    this method is what actually signals, and its keys round-trip through the client, so it
   *    refuses on its own rather than trusting an upstream filter.
   *  - PID RECYCLE. `startTicks` was captured when the leftover was detected; it is re-read here and
   *    must still match. Fails closed, so a leftover carrying no fingerprint is never signalled.
   *
   * The counter-command branch is NOT gated: it targets a port mapping rather than a pid, so it has
   * no recycle hazard.
   */
  reap(leftovers: Leftover[]): number {
    const canSignal = this.probes.canAuthorizeSignal !== false;
    let terminated = 0;
    for (const l of leftovers) {
      try {
        if (l.kind === "process" && l.pid != null) {
          if (!canSignal) continue;
          if (!isSameProcess(l.pid, l.startTicks, this.probes)) continue;
          this.probes.killPid(l.pid);
          terminated++;
        } else if (l.command) {
          this.probes.run(l.command.bin, l.command.args);
          terminated++;
        }
      } catch {
        /* best-effort: a process may have already exited, a counter-command may have failed */
      }
    }
    return terminated;
  }
}

/**
 * Layer B (boot + daily safety net): SIGKILL every orphaned process (PPID 1 or the systemd user
 * manager, see `isReparentedParent`) — with its descendant tree — whose cwd
 * resolves to an already-DELETED shepherd worktree (`…/.shepherd-worktrees/… (deleted)`).
 *
 * This catches leaks the teardown sweep (`reapOrphansUnder`) could not — anything that
 * leaked before this fix existed, or whose worktree was removed by a path that did not
 * run the teardown sweep. The "(deleted)" cwd + worktree marker + reparented conjunction is
 * unambiguous, so this carries zero false-positive risk: it acts only on processes
 * whose working directory is a gone shepherd worktree and that the kernel has
 * reparented to PID 1 / the user manager. `claude`/`codex` and the shepherd server itself are
 * spared.
 *
 * It deliberately does NOT touch orphans whose worktree still exists on disk (a quiet
 * but possibly-active session) — that needs liveness checks and is out of scope (#1133).
 *
 * Returns the count of processes signalled (signals SENT, not deaths confirmed).
 */
export function reapDeletedWorktreeOrphans(probes: ReaperProbes = defaultProbes): {
  reaped: number;
} {
  let reaped = 0;
  for (const p of probes.scanProcs()) {
    if (p.pid === process.pid || AGENT_COMMS.has(p.comm)) continue;
    if (!p.cwd.endsWith(DELETED_SUFFIX)) continue;
    const realCwd = p.cwd.slice(0, -DELETED_SUFFIX.length);
    if (!(realCwd + "/").includes(WORKTREE_MARKER)) continue;
    reaped += killReparentedOrphan(p, probes);
  }
  return { reaped };
}

// ── #1144: resource-gated reaper for MARKED orphans ──────────────────────────

/** What the store knows about the session a marked process claims to belong to. */
export type SessionTerminality =
  /** row present, `status === 'archived'` — the agent is definitively done. */
  | "archived"
  /** row present, any other status (running/idle/blocked/done, husk, mid-respawn). */
  | "live"
  /** no such row in THIS instance's store. */
  | "absent";

/** A process that cleared every gate (or, in `observe` mode, would have). */
export interface RunawayCandidate {
  pid: number;
  comm: string;
  sessionId: string;
  cwd: string | null;
  /** Lifetime-average fraction of ONE core, incl. reaped children. */
  cpuFraction: number;
  ageSeconds: number;
  /** Recorded for the log only — see the note on PPID below. */
  ppid: number | null;
}

export interface ReapMarkedOptions {
  /**
   * Resolve a marker's session id against the store. MUST THROW (not return "absent") when the
   * store is unavailable — "absent" is a positive claim that no such session exists here, and the
   * sweep treats an unavailable store as a reason to reap NOTHING.
   */
  sessionStatus(id: string): SessionTerminality;
  /**
   * When given, only reap marked processes whose session id is in this set (the teardown call
   * scopes to the just-archived ids). Omitted ⇒ any archived session qualifies (boot/hourly).
   */
  ids?: ReadonlySet<string>;
  mode: "armed" | "observe" | "off";
  /** Lifetime-average fraction of one core (config.reapRunawayMinCpu). */
  minCpu: number;
  /** Minimum process age in seconds (config.reapRunawayMinAgeS). */
  minAgeS: number;
  probes?: ReaperProbes;
}

/** Everything the per-pid gate chain needs, resolved once per sweep. */
interface SweepContext extends Required<
  Pick<ReapMarkedOptions, "sessionStatus" | "minCpu" | "minAgeS">
> {
  ids: ReadonlySet<string> | undefined;
  probes: ReaperProbes;
  /** System uptime (s), for deriving each process's age from its starttime. */
  uptime: number;
  /** True when the pid holds any listening socket. Builds its inode→port map at most once. */
  isListening(pid: number): boolean;
}

/** A candidate plus the `starttime` that fingerprints it, for the pre-kill recycle check. */
interface Scanned {
  candidate: RunawayCandidate;
  starttime: number;
}

/**
 * The gate chain for ONE pid, cheapest-first — see {@link reapMarkedOrphans} for why the order
 * matters and why provenance + terminality (and NOT the CPU gate, and NOT PPID) are what make this
 * safe. Returns null the moment any gate rejects, so the expensive reads are never reached for the
 * overwhelming majority of pids.
 */
function scanPid(pid: number, ctx: SweepContext): Scanned | null {
  const { probes, uptime, minAgeS, minCpu, ids } = ctx;
  if (pid === process.pid) return null; // never reap the server itself

  // ── cheap gates first: one comm read, one stat read ────────────────────────
  const comm = probes.commForPid!(pid);
  if (AGENT_COMMS.has(comm) || isGitComm(comm)) return null;

  const stat = probes.cpuStatForPid!(pid);
  if (!stat) return null;

  const ageSeconds = uptime - stat.starttime / USER_HZ;
  if (!(ageSeconds >= minAgeS)) return null; // NaN-safe

  // cutime/cstime (the CPU of already-REAPED children) are load-bearing: a
  // `while true; do <work>; done &` supervisor sits blocked in wait() with its own utime/stime at
  // ~0, while each child burns a core and dies under the age floor. Without these columns the
  // shell falls below the threshold, every child is too young, and the leak is never reaped.
  const cpuSeconds = (stat.utime + stat.stime + stat.cutime + stat.cstime) / USER_HZ;
  const cpuFraction = cpuSeconds / ageSeconds;
  if (!(cpuFraction >= minCpu)) return null;

  // A busy-loop listens on nothing (#1133), so this costs zero coverage on the target class while
  // sparing a marked dev server an agent started (`bun run dev &`).
  if (ctx.isListening(pid)) return null;

  // ── expensive gates last: reading environ takes the TARGET's mmap lock ─────
  const sessionId = probes.environForPid!(pid)?.[SESSION_MARKER_ENV];
  if (!sessionId) return null; // unmarked, or unreadable ⇒ not ours ⇒ spared
  if (ids && !ids.has(sessionId)) return null;

  let terminality: SessionTerminality;
  try {
    terminality = ctx.sessionStatus(sessionId);
  } catch {
    return null; // store unavailable ⇒ terminality unprovable ⇒ spare
  }
  if (terminality !== "archived") return null;

  return {
    starttime: stat.starttime,
    candidate: {
      pid,
      comm,
      sessionId,
      cwd: probes.cwdForPid?.(pid) ?? null,
      cpuFraction,
      ageSeconds,
      ppid: probes.ppidForPid?.(pid) ?? null,
    },
  };
}

/**
 * SIGKILL processes an agent left burning a core after its session was archived (issue #1144).
 *
 * WHAT MAKES THIS SAFE is the conjunction of two gates, and ONLY those two:
 *
 *  - PROVENANCE — the process carries {@link SESSION_MARKER_ENV} in its environ, so an *agent*
 *    spawned it. Attribution is exact, not a guess from its cwd: the marker is inherited by every
 *    descendant and survives `cd`, backgrounding, PID-1 reparenting and worktree deletion. An
 *    operator's own `nohup cargo bench &`, their editor's `rust-analyzer`, a stray `ffmpeg` — none
 *    of them carry it, so none of them can EVER be a candidate. Unmarked ⇒ spared. Unreadable ⇒ spared.
 *  - TERMINALITY — the session that owns the marker is PRESENT in the store and `archived`, so its
 *    agent is definitively finished. This is what spares an agent's in-flight `cargo build &`: a
 *    one-shot Bash tool call reparents its background job to PID 1 the moment the call's shell exits,
 *    while the agent is still working. PPID-1 means signal-unmanageable, NOT abandoned.
 *    "absent" ⇒ SPARED: SHEPHERD_DB/SHEPHERD_PORT make a second Shepherd on one host a supported
 *    setup, and reaping on absent would let instance A SIGKILL instance B's LIVE session's work.
 *
 * The CPU + age pair is NOT a safety floor — it is a PERFORMANCE PREFILTER. Reading environ goes
 * through access_remote_vm and takes the target's mmap lock; without a cheap gate in front, an
 * hourly host-wide sweep would take that lock hundreds of times on the event loop, any one of which
 * can block on a stalled process. So the gates run cheapest-first and environ is read LAST, for the
 * handful of hot, old, non-agent, non-git, non-listening survivors. Semantics are unaffected (every
 * gate is conjunctive); only the cost is. It does mean the threshold silently costs coverage (a
 * late-onset spin, or a leak at 60% of a core, is missed) — an accepted trade, see #1144.
 *
 * PPID is deliberately NOT a gate. It is redundant here (an archived session's agent is dead, so a
 * survivor IS an orphan), it would cost coverage (a marked child of a still-live marked wrapper has
 * PPID != 1), and requiring it would make this a no-op in a container where Shepherd is PID 1 and
 * every process reads as PPID-1. It is recorded on the candidate for the log only.
 *
 * LOAD-BEARING TIMING CONSTRAINT — an orphan must be SWEPT BEFORE ITS SESSION ROW IS PRUNED.
 *
 * `archived` is the only status that authorises a kill, and `absent` spares. So a marked orphan is
 * reapable only during the window between its session being archived and its row being deleted.
 * `pruneArchivedSessions` (store.ts) hard-deletes archived rows — the very rows this sweep depends
 * on — so once it runs, that session's surviving orphans are unreapable FOREVER. "Never
 * hard-delete a row without archiving it first" is NOT the invariant: the prune deletes only
 * archived rows, so it satisfies that phrasing while causing exactly this failure.
 *
 * What actually guarantees the ordering is CADENCE, not a rule about deletion:
 *   - the sweep runs at teardown (SessionService.archive, synchronously after store.archive), then
 *     hourly;
 *   - the prune runs at most DAILY (runDailySweep) and only past a retention window
 *     (SESSION_RETENTION_DAYS = 30, SESSION_RETENTION_KEEP = 250).
 * So an orphan gets a teardown sweep plus ~24 hourly sweeps before its row is even eligible to be
 * pruned. The margin is enormous, but it is a MARGIN, not a proof — anything that shortens
 * retention toward the sweep interval, or lengthens the sweep interval toward retention, erodes it.
 * Keep the sweep strictly more frequent than the prune.
 *
 * Fails closed throughout: any missing probe, an unreadable environ/stat, or a throwing
 * `sessionStatus` reaps nothing.
 */
export function reapMarkedOrphans(opts: ReapMarkedOptions): {
  reaped: number;
  /** Everything that cleared every gate — in `observe` mode, what WOULD have been killed. */
  observed: RunawayCandidate[];
  /**
   * The subset actually SIGKILLed. Strictly ⊆ `observed`, and smaller whenever the pid-recycle
   * guard fired or `killPid` threw — so callers must log from THIS, not from `observed`, or their
   * per-candidate lines will claim kills that never happened and contradict `reaped`.
   */
  killed: RunawayCandidate[];
} {
  const { sessionStatus, ids, mode, minCpu, minAgeS, probes = defaultProbes } = opts;
  const none = { reaped: 0, observed: [] as RunawayCandidate[], killed: [] as RunawayCandidate[] };
  if (mode === "off") return none;

  // Fail closed: without every probe the gates can't be established, so reap nothing.
  const { listPids, commForPid, environForPid, cpuStatForPid, uptimeSeconds } = probes;
  if (!listPids || !commForPid || !environForPid || !cpuStatForPid || !uptimeSeconds) return none;
  const uptime = uptimeSeconds();
  if (uptime === null) return none;

  // Built at most once per sweep, and only if some pid actually reaches the listening gate.
  let inodeMap: Map<number, number> | null = null;
  const batched =
    typeof probes.inodeToPortMap === "function" && typeof probes.socketInodesForPid === "function";
  const ctx: SweepContext = {
    sessionStatus,
    ids,
    minCpu,
    minAgeS,
    probes,
    uptime,
    isListening: (pid) => {
      if (!batched) return probes.portsForPid(pid).length > 0;
      inodeMap ??= probes.inodeToPortMap!();
      return probes.socketInodesForPid!(pid).some((inode) => inodeMap!.has(inode));
    },
  };

  const observed: RunawayCandidate[] = [];
  const killed: RunawayCandidate[] = [];

  for (const pid of listPids()) {
    const hit = scanPid(pid, ctx);
    if (!hit) continue;
    observed.push(hit.candidate);
    if (mode !== "armed") continue;

    // Pid-recycle guard: between the scan above and the kill below, the pid may have been recycled
    // onto an unrelated process. starttime is the kernel's own fingerprint for "still the same one".
    const recheck = cpuStatForPid(pid);
    if (!recheck || recheck.starttime !== hit.starttime) continue;

    try {
      probes.killPid(pid, "SIGKILL");
      killed.push(hit.candidate);
    } catch {
      /* best-effort: the process may have exited between the re-check and here */
    }
  }

  return { reaped: killed.length, observed, killed };
}

// ── batched port scan ─────────────────────────────────────────────────────────

/** Find the first worktree path whose normalised root contains `cwd`, or null. */
function matchWorktreePath(cwd: string, roots: string[], paths: string[]): string | null {
  for (let i = 0; i < roots.length; i++) {
    if (isUnder(cwd, roots[i]!)) return paths[i]!;
  }
  return null;
}

/**
 * Resolve listening ports for a single PID.
 * Uses the batched path (inode→port map + socketInodesForPid) when `inodeMap`
 * is non-null; otherwise falls back to `probes.portsForPid`.
 * Supply both `inodeToPortMap` + `socketInodesForPid` or neither.
 */
function portsForProcBatched(
  pid: number,
  inodeMap: Map<number, number> | null,
  probes: ReaperProbes,
): number[] {
  if (inodeMap !== null) {
    return probes.socketInodesForPid!(pid)
      .map((inode) => inodeMap.get(inode))
      .filter((p): p is number => p != null);
  }
  return probes.portsForPid(pid);
}

/**
 * Which of the given worktrees currently host a live `claude` agent process
 * (comm == "claude", cwd under the worktree). A single scanProcs() pass with no
 * per-pid fd reads — cheap enough for a frequent poller sweep. This is the
 * husk detector herdr's `agent list` can't provide: a claude that exited to a
 * bare shell keeps its agent listed as idle, but its process is gone from /proc.
 * Sessions sharing a cwd (non-isolated, same repo) share one verdict — any
 * claude in the dir counts for all of them.
 *
 * Returns a Map with every supplied worktreePath as a key (false when no claude),
 * or `null` when the snapshot backend cannot support a negative verdict
 * (`snapshotState()` is `"none"`/`"stale"` — darwin with no recent `lsof`). A false
 * here DRIVES husk/stranded classification and auto-revive, so the caller MUST NOT
 * coerce `null` to an all-false map: it means "unknown", not "everything is dead".
 */
export function scanClaudeAliveByWorktree(
  worktreePaths: string[],
  probes: ReaperProbes = defaultProbes,
): Map<string, boolean> | null {
  if (probes.snapshotState && probes.snapshotState() !== "fresh") return null;
  const result = new Map<string, boolean>(worktreePaths.map((p) => [p, false]));
  if (worktreePaths.length === 0) return result;
  const roots = worktreePaths.map((p) => normRoot(p, probes));
  for (const proc of probes.scanProcs()) {
    if (!AGENT_COMMS.has(proc.comm)) continue;
    const matchedPath = matchWorktreePath(proc.cwd, roots, worktreePaths);
    if (matchedPath !== null) result.set(matchedPath, true);
  }
  return result;
}

// ── background shells ───────────────────────────────────────────────────────

/** Marker in the cmdline of every Bash-tool shell Claude Code spawns (it sources a snapshot). */
const SNAPSHOT_SHELL_MARKER = "shell-snapshots/snapshot-";
/** Bound on the descendant walk per shell — a runaway fork tree must not stall the loop. */
const MAX_SHELL_DESCENDANTS = 64;
const MAX_COMMAND_CHARS = 200;

/**
 * The user command inside a snapshot shell's `eval '<cmd>'` segment, undoing the shell-quote
 * escapes Claude Code emits for an embedded `'` (`'\''` and `'"'"'`). Falls back to the raw
 * cmdline, truncated, when there is no eval segment.
 */
function snapshotShellCommand(cmdline: string): string {
  const start = cmdline.indexOf("eval '");
  if (start === -1) return cmdline.slice(0, MAX_COMMAND_CHARS);
  let out = "";
  let i = start + "eval '".length;
  while (i < cmdline.length) {
    const ch = cmdline[i]!;
    if (ch !== "'") {
      out += ch;
      i++;
    } else if (cmdline.startsWith("'\\''", i)) {
      out += "'";
      i += 4;
    } else if (cmdline.startsWith(`'"'"'`, i)) {
      out += "'";
      i += 5;
    } else break; // closing quote
  }
  return out;
}

/** Does `root` or any descendant (bounded, cycle-guarded) hold a listening TCP socket? */
function treeListens(
  root: number,
  inodeMap: Map<number, number> | null,
  probes: ReaperProbes,
): boolean {
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (portsForProcBatched(pid, inodeMap, probes).length > 0) return true;
    for (const child of probes.childrenOf!(pid)) {
      if (seen.has(child) || seen.size >= MAX_SHELL_DESCENDANTS) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return false;
}

/**
 * Commands of the still-running Claude Code background Bash shells per worktree, ignoring any
 * shell whose process tree LISTENS on a TCP port (a dev server is not "work in flight").
 *
 * A background shell is a DIRECT child of a `claude` process (comm exactly `claude` — codex has
 * no such shells) whose cmdline contains `shell-snapshots/snapshot-`. DEPENDS on Claude Code's
 * snapshot-shell cmdline shape (`zsh -c 'source …/snapshot-….sh … && eval '<cmd>' …'`); if that
 * changes, nothing matches and callers see empty arrays — the fail-open status quo. Assumes the
 * agent is idle: mid-turn the foreground Bash tool's shell has the same shape and is reported too.
 *
 * Returns a Map with every supplied worktreePath as a key (empty array when none), or `null` when
 * the backend cannot answer (no `childrenOf`/`cmdlineOf` — darwin/null probes — or a non-fresh
 * snapshot). Sessions sharing a cwd share the verdict, as in {@link scanClaudeAliveByWorktree}.
 */
export function scanBackgroundShellsByWorktree(
  worktreePaths: string[],
  probes: ReaperProbes = defaultProbes,
): Map<string, string[]> | null {
  if (!probes.childrenOf || !probes.cmdlineOf) return null;
  if (probes.snapshotState && probes.snapshotState() !== "fresh") return null;
  const result = new Map<string, string[]>(worktreePaths.map((p) => [p, []]));
  if (worktreePaths.length === 0) return result;
  const roots = worktreePaths.map((p) => normRoot(p, probes));
  let inodeMap: Map<number, number> | null | undefined; // built lazily, once per scan
  const lazyInodeMap = (): Map<number, number> | null =>
    (inodeMap ??=
      typeof probes.inodeToPortMap === "function" && typeof probes.socketInodesForPid === "function"
        ? probes.inodeToPortMap()
        : null);
  for (const proc of probes.scanProcs()) {
    if (proc.comm !== "claude") continue;
    const path = matchWorktreePath(proc.cwd, roots, worktreePaths);
    if (path === null) continue;
    result.get(path)!.push(...backgroundShellCommands(proc.pid, lazyInodeMap, probes));
  }
  return result;
}

/** Commands of one `claude` pid's non-listening snapshot-shell children. */
function backgroundShellCommands(
  claudePid: number,
  inodeMap: () => Map<number, number> | null,
  probes: ReaperProbes,
): string[] {
  const out: string[] = [];
  for (const child of probes.childrenOf!(claudePid)) {
    const cmdline = probes.cmdlineOf!(child);
    if (cmdline === null || !cmdline.includes(SNAPSHOT_SHELL_MARKER)) continue;
    if (treeListens(child, inodeMap(), probes)) continue;
    out.push(snapshotShellCommand(cmdline));
  }
  return out;
}

/** Everything one sweep needs to attribute a single process; built once per scan. */
interface AttributionCtx {
  roots: string[];
  worktreePaths: string[];
  /** sessionId → worktreePath, for the provenance fallback. */
  pathBySession: Map<string, string>;
  inodeMap: Map<number, number> | null;
  scratchRoot: string | null;
  probes: ReaperProbes;
}

/**
 * Resolve ONE process to the worktree whose listeners it belongs to.
 *
 * Returns null whenever the process is not a session's server: it is us or the agent, its
 * cwd is neither under a worktree nor under the scratch root, it listens on nothing, or
 * its marker names no session in this sweep.
 */
function attributeListener(
  proc: { pid: number; cwd: string; comm: string },
  ctx: AttributionCtx,
): { path: string; ports: number[]; hintDirs: string[] } | null {
  if (proc.pid === process.pid || AGENT_COMMS.has(proc.comm)) return null;
  const owned = matchWorktreePath(proc.cwd, ctx.roots, ctx.worktreePaths);
  if (owned === null && !isScratchRooted(proc.cwd, ctx.scratchRoot)) return null;

  const ports = portsForProcBatched(proc.pid, ctx.inodeMap, ctx.probes);
  if (ports.length === 0) return null; // not a server — and no reason to read its environ
  if (owned !== null) return { path: owned, ports, hintDirs: [] };

  // Environ LAST: only a scratchpad-rooted process that actually LISTENS is worth the
  // mmap-lock read, which keeps the fallback's cost at zero on a normal sweep.
  const sessionId = sessionMarkerFor(proc.pid, ctx.probes);
  const path = sessionId === null ? undefined : ctx.pathBySession.get(sessionId);
  if (path === undefined) return null;
  return { path, ports, hintDirs: hintDirsFor(proc.cwd, ctx.scratchRoot!) };
}

/** One session to resolve listeners for. The id is the provenance key the scratchpad
 *  fallback matches against `SESSION_MARKER_ENV`. */
export interface ListenerScanTarget {
  worktreePath: string;
  sessionId: string;
}

/** What a worktree's listeners amount to for one sweep. */
export interface WorktreeListeners {
  /** Sorted unique listening ports. */
  ports: number[];
  /** Extra directories to look for a `.shepherd-preview` hint in, contributed by
   *  scratchpad-rooted listeners. Always empty on a backend without `environForPid`. */
  hintDirs: string[];
}

/**
 * Scan listening ports for a set of sessions in a single pass.
 *
 * Builds the listening inode→port map EXACTLY ONCE, then resolves each
 * candidate PID's socket inodes against it — never rebuilds per-PID.
 * Excludes `claude` agent processes and the current process (process.pid).
 *
 * A process whose cwd is under a worktree is that worktree's, as before. One whose cwd
 * is under `scratchRoot` instead is resolved by its `SESSION_MARKER_ENV` marker (see the
 * fallback header above) and contributes its own directory tree as hint locations.
 *
 * Returns a Map from worktreePath → listeners (every supplied worktreePath appears as a
 * key, empty when nothing found), or `null` when the snapshot backend cannot support a
 * negative verdict (`snapshotState()` is `"none"`/`"stale"`). An empty map here would
 * drive `converge` to tear down every bound preview, so `null` must be treated as
 * "unknown, leave listeners bound", not as "no ports".
 */
export function scanListeningPortsByWorktree(
  targets: ListenerScanTarget[],
  probes: ReaperProbes = defaultProbes,
  scratchRoot: string | null = null,
): Map<string, WorktreeListeners> | null {
  if (probes.snapshotState && probes.snapshotState() !== "fresh") return null;
  const worktreePaths = [...new Set(targets.map((t) => t.worktreePath))];
  const result = new Map<string, WorktreeListeners>(
    worktreePaths.map((p) => [p, { ports: [], hintDirs: [] }]),
  );
  if (worktreePaths.length === 0) return result;

  const roots = worktreePaths.map((p) => normRoot(p, probes));
  // Keyed by session id, not worktree path: ids are unique, so two sessions sharing a
  // worktree path resolve to that same path rather than shadowing each other.
  const pathBySession = new Map(targets.map((t) => [t.sessionId, t.worktreePath]));

  // Build the inode→port map exactly once for all PIDs.
  // Both inodeToPortMap + socketInodesForPid must be supplied together;
  // a partial pair falls back to portsForPid for the whole scan.
  const inodeMap =
    typeof probes.inodeToPortMap === "function" && typeof probes.socketInodesForPid === "function"
      ? probes.inodeToPortMap()
      : null;

  const portSets = new Map<string, Set<number>>(worktreePaths.map((p) => [p, new Set()]));
  const hintSets = new Map<string, Set<string>>(worktreePaths.map((p) => [p, new Set()]));

  const ctx: AttributionCtx = {
    roots,
    worktreePaths,
    pathBySession,
    inodeMap,
    scratchRoot,
    probes,
  };
  for (const proc of probes.scanProcs()) {
    const hit = attributeListener(proc, ctx);
    if (hit === null) continue;
    const set = portSets.get(hit.path)!;
    for (const port of hit.ports) set.add(port);
    const hintSet = hintSets.get(hit.path)!;
    for (const dir of hit.hintDirs) hintSet.add(dir);
  }

  for (const path of worktreePaths) {
    result.set(path, {
      ports: [...portSets.get(path)!].sort((a, b) => a - b),
      hintDirs: [...hintSets.get(path)!],
    });
  }
  return result;
}
