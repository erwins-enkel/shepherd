// Host-wide heavy-check slot (#3181) — the service around the pure core in heavy-slot-core.ts.
//
// The tool guard rewrites an agent's heavy Bash command onto scripts/heavy-slot.mjs, which asks
// here (agent ingress `POST /api/sessions/<id>/heavy-slot`) BEFORE the process starts. This
// service owns everything with I/O: the persisted jobs, the memory sampler behind the pressure
// brake, the /proc scan that binds a slot to the job's process tree, the steer that hands a freed
// slot to the queue head, and the `heavyslot:status` snapshot the cards render.
//
// Binding to the process tree: the runner stamps SHEPHERD_HEAVY_JOB=<id> on the command it starts,
// every descendant inherits it, and a slot is held while ANY process carrying it lives — so a
// parent that exits early, a runner killed mid-run or a Shepherd restart never frees a slot whose
// browsers and workers still run. The marker survives `setsid` (Chromium) and the sandbox's PID
// namespace (the host's /proc sees membrane processes). macOS scans KERN_PROCARGS2 and also
// accepts the runner-reported process group as positive liveness evidence.
//
// The brake also gates new agent sessions: while it holds, New Task, Up Next, released held tasks
// and the auto-drain wait in a start queue (src/start-queue-core.ts) and start FIFO once it lets go.

import { readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { totalmem } from "node:os";
import { scanMarkersDarwin } from "./proc-markers-darwin";
import type { DarwinMarkerScan } from "./proc-markers-darwin-core";
import { sampleMemoryDarwin } from "./heavy-slot-darwin";
import { captureRevision } from "./heavy-slot-revision";
import {
  heavyScopeEnabled,
  heavyScopeOutcome,
  startHeavyScope,
  type HeavyScopeOutcome,
} from "./heavy-scope";
import {
  type HeavySlotHolder,
  type HeavySlotSnapshot,
  OPERATOR_HOLDER,
} from "./heavy-slot-snapshot";
import type { EventHub } from "./events";
import { parseMemAvailable, parsePsiAvg10 } from "./host-parse";
import { mapBounded } from "./map-bounded";
import type { SessionStore } from "./store";
import {
  BRAKE_OFF,
  ETA_HISTORY,
  HeavyLedger,
  buildSnapshot,
  disabledSteer,
  estimateWaits,
  heavyEtaKey,
  heavyOomMessage,
  isCompoundCommand,
  nextBrake,
  offerSteer,
  queuedMessage,
  type AcquireOutcome,
  type BrakeState,
  type HeavyJob,
  type HeavySlotBudget,
  OFFER_TTL_MS,
  type HeavyWaitReason,
  type LedgerContext,
  type MemorySample,
} from "./heavy-slot-core";
import { StartQueue, type StartEntry } from "./start-queue-core";

/** The env var the runner stamps on the command it starts (scripts/heavy-slot.mjs). */
const HEAVY_JOB_ENV = "SHEPHERD_HEAVY_JOB";
/** Sweep cadence: memory sampling while anything waits, the process scan at most every
 *  {@link SCAN_EVERY_MS} while anything holds a slot. Idle → no timer at all. */
const TICK_MS = 5_000;
const SCAN_EVERY_MS = 10_000;
/** A memory sample older than this is retaken before an acquire is decided. */
const SAMPLE_FRESH_MS = 5_000;
/** Finished rows older than this are pruned at boot; they only feed wait estimates. */
const PRUNE_AFTER_MS = 14 * 24 * 60 * 60_000;
/** Longest session name the queued message quotes for a slot holder. */
const HOLDER_NAME_MAX = 60;
/** /proc reads in flight at once during a scan. */
const SCAN_CONCURRENCY = 8;

export interface ProcStat {
  count: number;
  rssBytes: number;
  /** Host PIDs of the marker processes (Linux scan only). */
  pids?: number[];
}

/** The systemd side of heavy-run scopes (#3555); defaults to src/heavy-scope.ts. */
export interface HeavyScopeOps {
  enabled(): boolean;
  start(jobId: string, pids: readonly number[], maxBytes: number): Promise<boolean>;
  outcome(jobId: string): Promise<HeavyScopeOutcome>;
}

const DEFAULT_SCOPE: HeavyScopeOps = {
  enabled: heavyScopeEnabled,
  start: (jobId, pids, maxBytes) => startHeavyScope(jobId, pids, maxBytes),
  outcome: (jobId) => heavyScopeOutcome(jobId),
};

/** What the agent ingress route answers the runner. */
export type AcquireResponse =
  | { decision: "run"; jobId: string; scope?: true }
  | { decision: "run"; unmanaged: true }
  | {
      decision: "queued";
      jobId: string;
      position: number;
      total: number;
      etaMs: number | null;
      reason: HeavyWaitReason;
      message: string;
      waitUntil?: number;
    };

export interface HeavySlotDeps {
  store: Pick<
    SessionStore,
    "get" | "listHeavySlotJobs" | "upsertHeavySlotJob" | "heavySlotDurations" | "pruneHeavySlotJobs"
  >;
  events: Pick<EventHub, "emit">;
  /** Steer a LIVE pane only (SessionService.reply, automatic). false = it did not land. */
  steer: (sessionId: string, text: string) => Promise<boolean>;
  enabled: boolean;
  waitMinutes?: number;
  budget: HeavySlotBudget;
  now?: () => number;
  newId?: () => string;
  /** Linux: live marker processes per job id; null when the host cannot be scanned. */
  scanMarkers?: (jobIds: ReadonlySet<string>) => Promise<Map<string, ProcStat> | null>;
  scanMarkersDarwin?: (jobIds: ReadonlySet<string>) => Promise<DarwinMarkerScan>;
  /** macOS: does any process of this group still run? */
  groupAlive?: (pgid: number) => boolean;
  sampleMemory?: () => Promise<MemorySample>;
  platform?: NodeJS.Platform;
  /** A job ended; `peakRssBytes` is the largest summed RSS the scans saw (Settings → Resources). */
  onPeak?: (command: string, peakRssBytes: number) => void;
  /** Memory limit of one heavy run's own scope (#3555); absent = runs are never scoped. */
  runMemoryMaxBytes?: number;
  scope?: HeavyScopeOps;
}

/** The part of the deps the operator changes at runtime (Settings → Resources, #3552). */
export type HeavySlotConfig = Pick<
  HeavySlotDeps,
  "enabled" | "budget" | "waitMinutes" | "runMemoryMaxBytes"
>;

export class HeavySlotService {
  #deps: HeavySlotDeps;
  #peaks = new Map<string, number>();
  #blockingUntil = new Map<string, number>();
  // A runner polls every second; allow its 15-second request timeout before steering instead.
  #pollLease = new Map<string, number>();
  readonly #now: () => number;
  readonly #platform: NodeJS.Platform;
  #ledger = new HeavyLedger();
  #brake: BrakeState = BRAKE_OFF;
  #starts = new StartQueue();
  #procs = new Map<string, ProcStat>();
  #history = new Map<string, number[]>();
  #lastScanAt = 0;
  #timer: ReturnType<typeof setInterval> | null = null;
  #ticking = false;
  #filling = false;
  #refill = false;
  #lastEmitted = "";
  /** Jobs started inside their own scope → the session that bound them, until the exit report. */
  #scoped = new Map<string, string>();
  /** Queued jobs whose RAW command line is compound (#3626), for the offer steer: the ledger only
   *  keeps the normalized command, which flattens heredocs and newlines. In memory: after a
   *  restart the steer just omits the "heavy part only" hint. */
  #compound = new Set<string>();

  constructor(deps: HeavySlotDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#platform = deps.platform ?? process.platform;
  }

  get enabled(): boolean {
    return this.#deps.enabled;
  }

  /**
   * Apply a changed master switch / budget without a restart. Running and lingering jobs are never
   * touched; a new slot count or brake limit governs the NEXT admission. Switching off frees the
   * queue at once — each waiting session is told to rerun its check — and switching on makes new
   * checks queue again.
   */
  async applyConfig(config: HeavySlotConfig): Promise<void> {
    const wasEnabled = this.#deps.enabled;
    this.#deps = { ...this.#deps, ...config };
    if (wasEnabled && !config.enabled) {
      const now = this.#now();
      const waiting = [
        ...this.#ledger.queue(),
        ...this.#ledger.active().filter((j) => j.state === "offered"),
      ];
      const notify = waiting.filter((j) => (this.#pollLease.get(j.id) ?? 0) <= now);
      for (const job of waiting) {
        this.#ledger.drop(job.id, "disabled", now);
      }
      // Waiting starts need no message: their callers ask again and are let through.
      this.#starts.clear();
      this.#persist();
      this.#emit();
      this.#schedule();
      for (const job of notify) {
        void this.#deps.steer(job.sessionId, disabledSteer(job)).catch((err: unknown) => {
          console.warn(`[heavy-slot] disabled-notice steer to ${job.sessionId} failed:`, err);
          return false;
        });
      }
      return;
    }
    await this.#sample();
    await this.#changed();
  }

  /** Load persisted jobs, settle what a restart left behind, and start the sweep if needed. */
  async start(): Promise<void> {
    const { store } = this.#deps;
    const now = this.#now();
    store.pruneHeavySlotJobs(now - PRUNE_AFTER_MS);
    this.#ledger = new HeavyLedger(
      store.listHeavySlotJobs(["queued", "offered", "running", "lingering"]),
    );
    this.#history = store.heavySlotDurations(ETA_HISTORY);
    if (!this.#deps.enabled) {
      this.#ledger.dropAll("disabled", now);
      this.#persist();
      return;
    }
    await this.sweep(true);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** True while the session waits for the slot — autopilot stands down meanwhile. */
  waiting(sessionId: string): boolean {
    return this.#deps.enabled && this.#ledger.waiting(sessionId);
  }

  /**
   * May a new agent session start now? False queues it (see {@link StartQueue.admit}); the caller
   * holds the start and asks again later. `queued`: the start already waited where this queue
   * can't see it (a held task across a restart), so the next one is paced after it.
   */
  async admitStart(entry: StartEntry, queued = false): Promise<boolean> {
    if (!this.#deps.enabled) return true;
    if (this.#now() - (this.#brake.sampledAt ?? 0) > SAMPLE_FRESH_MS) await this.#sample();
    // Decided synchronously after the sample: two callers interleaving across the await (the
    // drain tick and the held-task sweep) can never both be let through.
    if (!this.#deps.enabled) return true;
    const now = this.#now();
    this.#starts.prune(now);
    const ok = this.#starts.admit(entry, { now, brakeEngaged: this.#brake.engaged }, queued);
    this.#emit();
    this.#schedule();
    return ok;
  }

  /** A waiting start left without starting (discarded, started by hand, no longer due). */
  forgetStart(key: string): void {
    if (!this.#starts.forget(key)) return;
    this.#emit();
    this.#schedule();
  }

  waitingStart(key: string): boolean {
    return this.#starts.waiting(key);
  }

  #ledgerView() {
    const waits = estimateWaits(
      this.#ledger.active(),
      this.#ledger.queue(),
      this.#history,
      this.#deps.budget.slots,
      this.#brake.engaged,
      this.#now(),
    );
    return buildSnapshot(this.#ledger, {
      enabled: this.#deps.enabled,
      budget: this.#deps.budget,
      brake: this.#brake,
      waits,
      procs: this.#procs,
    });
  }

  snapshot(): HeavySlotSnapshot {
    const view = this.#ledgerView();
    return {
      enabled: view.enabled,
      capacity: view.slots,
      holders: view.jobs
        .filter((j) => j.state !== "queued")
        .map((j) => ({
          sessionId: j.sessionId,
          command: j.command,
          startedAt:
            j.startedAt ??
            (j.offerExpiresAt === null ? j.enqueuedAt : j.offerExpiresAt - OFFER_TTL_MS),
          rssBytes: j.rssBytes,
          state: j.state as HeavySlotHolder["state"],
        })),
      waiters: view.jobs
        .filter((j) => j.state === "queued")
        .map((j) => ({
          sessionId: j.sessionId,
          position: j.position!,
          reason: j.waitReason!,
        })),
      brake: {
        active: view.brake.engaged,
        reason: view.brake.engaged ? "memory" : null,
        cause: view.brake.engaged ? view.brake.reason : null,
        releaseAt:
          view.brake.engaged && view.brake.clearSince !== null
            ? view.brake.clearSince + view.brake.releaseHoldMs
            : null,
        releaseHoldMs: view.brake.releaseHoldMs,
      },
      pressure: {
        ramAvailableBytes: view.brake.availableBytes,
        ramTotalBytes: totalmem(),
        ramMinAvailableBytes: view.brake.minAvailableBytes,
        swapUsedBytes: null,
        swapTotalBytes: null,
        memFullAvg10: view.brake.psiFullAvg10,
        memBrakeThreshold: view.brake.psiFullMax,
        cpuSomeAvg10: null,
      },
      memoryBySource: { agentsBytes: null, foreignBytes: null, foreignTop: [] },
      lastResults: [],
      startQueue: this.#starts.list().map((w, i) => ({
        kind: w.kind,
        repoPath: w.repoPath,
        issueNumber: w.issueNumber,
        label: w.label,
        since: w.since,
        position: i + 1,
      })),
    };
  }

  /** A heavy check asks for the slot (runner → agent ingress). Null: unknown session. */
  async acquire(
    sessionId: string,
    command: string,
    cwd: string | null,
    canWait = false,
    waitMs = 0,
  ): Promise<AcquireResponse | null> {
    const session = this.#deps.store.get(sessionId);
    if (!session || session.status === "archived") return null;
    return this.#acquire(
      sessionId,
      command,
      cwd,
      session.repoPath,
      session.worktreePath,
      canWait,
      waitMs,
    );
  }

  /**
   * `shepherd slot run` from an operator terminal (#3550): no session, so nobody to steer when it
   * is the command's turn. It takes a free slot like any check, but a command that would have to
   * wait gets the place and estimate and is NOT queued — re-running it retries. (An `offered` job
   * of the operator holder could only expire unclaimed and stall the queue behind it.)
   */
  async acquireOperator(command: string, cwd: string | null): Promise<AcquireResponse> {
    const out = await this.#acquire(OPERATOR_HOLDER, command, cwd, cwd ?? "", cwd ?? "");
    if (out.decision === "queued") {
      this.#ledger.drop(out.jobId, "released", this.#now());
      await this.#changed();
    }
    return out;
  }

  async #acquire(
    holder: string,
    command: string,
    cwd: string | null,
    repoPath: string,
    worktreePath: string,
    canWait = false,
    waitMs = 0,
  ): Promise<AcquireResponse> {
    if (!this.#deps.enabled) return { decision: "run", unmanaged: true };
    if (this.#now() - (this.#brake.sampledAt ?? 0) > SAMPLE_FRESH_MS) await this.#sample();
    if (!this.#deps.enabled) return { decision: "run", unmanaged: true };
    const out = this.#ledger.acquire(
      {
        id: (this.#deps.newId ?? randomUUID)(),
        sessionId: holder,
        command,
        cwd,
        etaKey: heavyEtaKey(repoPath, worktreePath, cwd, command),
      },
      this.#ctx(),
    );
    if (out.kind === "queued" && canWait) this.#renewPoll(out.job.id, waitMs);
    if (out.kind === "run") this.#clearPoll(out.job.id);
    const compound = this.#trackCompound(out, command);
    if (out.kind === "run" && holder !== OPERATOR_HOLDER) {
      // Bind the run to the source it starts on (#3554), before the runner is told to go. An
      // operator terminal has no session worktree to bind it to.
      const rev = await captureRevision(worktreePath, repoPath);
      this.#ledger.setRevision(out.job.id, rev.head, rev.treeHash);
    }
    await this.#changed();
    if (out.kind === "unmanaged") return { decision: "run", unmanaged: true };
    if (out.kind === "run") return this.#runAnswer(out.job.id);
    const etaMs = this.#ledgerView().jobs.find((j) => j.id === out.job.id)?.etaMs ?? null;
    return {
      decision: "queued",
      waitUntil: this.#blockingUntil.get(out.job.id),
      jobId: out.job.id,
      position: out.position,
      total: out.total,
      etaMs,
      reason: out.reason,
      message: queuedMessage(out.job.command, {
        ...out,
        etaMs,
        holders: this.#ledger
          .active()
          .map((j) => ({ ...j, label: this.#holderLabel(j.sessionId, holder) })),
        now: this.#now(),
        compound,
        operator: holder === OPERATOR_HOLDER,
      }),
    };
  }

  /** Whether the RAW command line is compound (normalizing flattens the newlines a heredoc
   *  depends on); remembered for a queued job's offer steer, forgotten once it runs. */
  #trackCompound(out: AcquireOutcome, command: string): boolean {
    const compound = isCompoundCommand(command);
    if (out.kind === "unmanaged") return compound;
    if (out.kind === "queued" && compound) this.#compound.add(out.job.id);
    else this.#compound.delete(out.job.id);
    return compound;
  }

  /** Who a slot holder is, as the queued message names it to `requester` (#3626); null: unknown. */
  #holderLabel(sessionId: string, requester: string): string | null {
    if (sessionId === OPERATOR_HOLDER) return "an operator terminal";
    if (sessionId === requester) return "this session";
    const s = this.#deps.store.get(sessionId);
    if (!s?.desig) return null;
    // Defensive: naming a holder must never fail the acquire.
    const name = (s.name ?? "").replace(/\s+/g, " ").trim();
    const short = name.length > HOLDER_NAME_MAX ? `${name.slice(0, HOLDER_NAME_MAX - 1)}…` : name;
    return short ? `${s.desig} (${short})` : s.desig;
  }

  /** `waitMs`: a caller that must wait itself (the stop gate, #4583) holds its place at least
   *  that long, even when the operator's `waitMinutes` is shorter. */
  #renewPoll(jobId: string, waitMs = 0): void {
    if (!this.#blockingUntil.has(jobId)) {
      const wait = Math.max((this.#deps.waitMinutes ?? 0) * 60_000, waitMs);
      this.#blockingUntil.set(jobId, this.#now() + wait);
    }
    this.#pollLease.set(jobId, Math.min(this.#blockingUntil.get(jobId)!, this.#now() + 20_000));
  }

  #clearPoll(jobId: string): void {
    this.#blockingUntil.delete(jobId);
    this.#pollLease.delete(jobId);
  }

  /** macOS: the runner reports the process group of the command it just started. */
  async started(sessionId: string, jobId: string, pgid: number): Promise<boolean> {
    const ok = this.#ledger.started(jobId, sessionId, pgid);
    if (ok) await this.#changed();
    return ok;
  }

  #scope(): HeavyScopeOps {
    return this.#deps.scope ?? DEFAULT_SCOPE;
  }

  /** A run on a scope-capable host starts behind the runner's gate and asks to be bound (#3555) —
   *  a session's runner and the operator's `shepherd slot run` alike (#3784). */
  #runAnswer(jobId: string): AcquireResponse {
    const scope = this.#scopeReady();
    return { decision: "run", jobId, ...(scope ? { scope: true as const } : {}) };
  }

  #scopeReady(): boolean {
    return this.#platform === "linux" && !!this.#deps.runMemoryMaxBytes && this.#scope().enabled();
  }

  /**
   * The runner holds its command at a gate and asks for its own scope (#3555): find the gated
   * process by its marker and start the job's memory-limited scope around it. `scoped: false` —
   * the run goes on unscoped (the runner opens the gate either way).
   */
  async bind(sessionId: string, jobId: string): Promise<{ ok: boolean; scoped: boolean }> {
    const job = this.#ledger.get(jobId);
    if (!job || job.sessionId !== sessionId || job.state !== "running")
      return { ok: false, scoped: false };
    const limit = this.#deps.runMemoryMaxBytes;
    if (!limit || !this.#scopeReady()) return { ok: true, scoped: false };
    const scan = this.#deps.scanMarkers ?? scanMarkersLinux;
    const pids = (await scan(new Set([jobId])))?.get(jobId)?.pids ?? [];
    const scoped = pids.length > 0 && (await this.#scope().start(jobId, pids, limit));
    if (scoped) this.#scoped.set(jobId, sessionId);
    return { ok: true, scoped };
  }

  /** After the exit report of a scoped run: the message for the agent when its limit stopped it. */
  async oomNote(sessionId: string, jobId: string): Promise<string | null> {
    if (this.#scoped.get(jobId) !== sessionId) return null;
    this.#scoped.delete(jobId);
    const outcome = await this.#scope().outcome(jobId);
    const limit = this.#deps.runMemoryMaxBytes;
    return outcome === "oom" && limit ? heavyOomMessage(limit) : null;
  }

  /** The runner reports its command's exit; leftover marker processes keep the slot bound. */
  async finish(sessionId: string, jobId: string, exitCode: number | null): Promise<boolean> {
    const job = this.#ledger.get(jobId);
    if (!job || job.sessionId !== sessionId) return false;
    const alive = (await this.#aliveMap([job]))(job);
    const ok = this.#ledger.finish(jobId, sessionId, exitCode, alive !== false, this.#now());
    if (ok) await this.#changed();
    return ok;
  }

  /** Operator: free a running/lingering slot by hand. Kills nothing. */
  async release(sessionId: string): Promise<boolean> {
    const holders = this.#ledger.active().filter((j) => j.sessionId === sessionId);
    if (holders.length === 0) return false;
    for (const job of holders) this.#ledger.release(job.id, this.#now());
    await this.#changed();
    return true;
  }

  #ctx(): LedgerContext {
    return {
      now: this.#now(),
      budget: this.#deps.budget,
      brakeEngaged: this.#brake.engaged,
      // A blocked session has a prompt on screen; the offer steer would land in it.
      offerable: (id) => this.#deps.store.get(id)?.status !== "blocked",
    };
  }

  async #sample(): Promise<void> {
    const sample = await (this.#deps.sampleMemory ?? (() => defaultSampleMemory(this.#platform)))();
    this.#brake = nextBrake(this.#brake, sample, this.#deps.budget, this.#now());
  }

  /** Marker liveness, plus positive process-group evidence on macOS; null = unknown. */
  async #aliveMap(jobs: readonly HeavyJob[]): Promise<(job: HeavyJob) => boolean | null> {
    if (this.#platform === "darwin") return this.#aliveDarwin(jobs);
    const scan = this.#deps.scanMarkers ?? (this.#platform === "linux" ? scanMarkersLinux : null);
    const found = scan && jobs.length > 0 ? await scan(new Set(jobs.map((j) => j.id))) : null;
    if (!found) return () => null;
    for (const job of jobs) {
      const stat = found.get(job.id);
      if (stat) {
        this.#procs.set(job.id, stat);
        this.#peaks.set(job.id, Math.max(this.#peaks.get(job.id) ?? 0, stat.rssBytes));
      } else this.#procs.delete(job.id);
    }
    return (job) => found.has(job.id);
  }

  async #aliveDarwin(jobs: readonly HeavyJob[]): Promise<(job: HeavyJob) => boolean | null> {
    const groupAlive = this.#deps.groupAlive ?? defaultGroupAlive;
    if (jobs.length === 0) return () => null;
    const found = await (this.#deps.scanMarkersDarwin ?? scanMarkersDarwin)(
      new Set(jobs.map((j) => j.id)),
    ).catch(() => null); // best-effort: scan failure ⇒ group liveness decides below
    if (found) {
      for (const job of jobs) {
        const stat = found.get(job.id);
        if (stat) this.#procs.set(job.id, stat);
        else this.#procs.delete(job.id);
      }
    }
    // A scan that listed the processes and found no marker, with the group gone, is proof the job
    // is over (#3631) — macOS 27 redacts most processes' environment, so a scan that read every
    // process is rare. Only a scan that could not run leaves it unknown.
    return (job) => {
      if (found?.has(job.id) || (job.pgid !== null && groupAlive(job.pgid))) return true;
      return found ? false : null;
    };
  }

  /** Live observations also sample an idle host, at most once per freshness interval. */
  async refreshPressure(): Promise<void> {
    if (this.#now() - (this.#brake.sampledAt ?? 0) <= SAMPLE_FRESH_MS) return;
    await this.#sample();
    await this.#changed();
  }

  /** One sweep: sample memory while anyone waits, scan holders, settle, refill, announce. The
   *  interval's body; public so tests can drive it against an injected clock. */
  async sweep(force = false): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      const now = this.#now();
      if (force || this.#ledger.queue().length > 0 || this.#brake.engaged) await this.#sample();
      const holders = this.#ledger.active().filter((j) => j.state !== "offered");
      let alive: (job: HeavyJob) => boolean | null = () => null;
      if (holders.length > 0 && (force || now - this.#lastScanAt >= SCAN_EVERY_MS)) {
        this.#lastScanAt = now;
        alive = await this.#aliveMap(holders);
      }
      this.#ledger.reconcile(this.#now(), alive, (id) => {
        const s = this.#deps.store.get(id);
        return !!s && s.status !== "archived";
      });
      this.#starts.prune(this.#now());
      await this.#changed();
    } finally {
      this.#ticking = false;
    }
  }

  /** Persist and announce what changed, hand freed slots to the queue head, keep the timer right. */
  async #changed(): Promise<void> {
    this.#persist();
    await this.#fill();
    this.#emit();
    this.#schedule();
  }

  #persist(): void {
    let finished = false;
    for (const job of this.#ledger.takeDirty()) {
      this.#deps.store.upsertHeavySlotJob(job);
      if (job.state === "done" || job.state === "dropped") {
        this.#clearPoll(job.id);
        this.#compound.delete(job.id);
        this.#procs.delete(job.id);
        const peak = this.#peaks.get(job.id);
        this.#peaks.delete(job.id);
        if (peak) this.#deps.onPeak?.(job.command, peak);
        finished ||= job.state === "done";
      }
    }
    if (finished) this.#history = this.#deps.store.heavySlotDurations(ETA_HISTORY);
  }

  /**
   * Offer free slots to the queue head and steer each offered session. A steer that does not land
   * (no live pane) drops that job and offers the slot to the next one. Re-entrant calls while a
   * steer is in flight only flag another round, so one slot is never offered twice.
   */
  async #fill(): Promise<void> {
    if (!this.#deps.enabled) return;
    if (this.#filling) {
      this.#refill = true;
      return;
    }
    this.#filling = true;
    try {
      do {
        this.#refill = false;
        const pending = this.#ledger
          .active()
          .filter((job) => job.state === "offered" && this.#blockingUntil.has(job.id));
        const offered = [...pending, ...this.#ledger.fill(this.#ctx())];
        this.#persist();
        for (const job of offered) {
          if ((this.#pollLease.get(job.id) ?? 0) > this.#now()) continue;
          this.#clearPoll(job.id);
          const text = offerSteer(job, this.#compound.has(job.id));
          // best-effort: an unlanded offer is dropped as steer_missed below
          const landed = await this.#deps.steer(job.sessionId, text).catch(() => false);
          if (!landed && this.#ledger.get(job.id)?.state === "offered") {
            this.#ledger.drop(job.id, "steer_missed", this.#now());
            this.#refill = true;
          }
        }
        this.#persist();
      } while (this.#refill);
    } finally {
      this.#filling = false;
    }
  }

  #emit(): void {
    const snap = this.snapshot();
    // Unchanged pictures stay off the wire. RSS is compared at 0.1 GiB and estimates at whole
    // minutes, so scan jitter and the clock alone don't re-announce the same picture every tick.
    const key = JSON.stringify(snap, (k, v) => {
      if (typeof v !== "number") return v;
      if (k === "rssBytes") return Math.round(v / 1024 ** 3 / 0.1);
      if (k === "etaMs") return Math.round(v / 60_000);
      return v;
    });
    if (key === this.#lastEmitted) return;
    this.#lastEmitted = key;
    this.#deps.events.emit("heavyslot:status", snap);
  }

  /** Run the sweep only while something is in flight; an idle host carries no timer. */
  #schedule(): void {
    const busy =
      this.#ledger.all().length > 0 || this.#brake.engaged || this.#starts.list().length > 0;
    if (busy && !this.#timer) {
      this.#timer = setInterval(() => void this.sweep(), TICK_MS);
      this.#timer.unref?.();
    } else if (!busy && this.#timer) {
      this.stop();
    }
  }
}

/** Native memory telemetry; unsupported platforms remain unassessable. */
async function defaultSampleMemory(platform: NodeJS.Platform): Promise<MemorySample> {
  if (platform === "darwin") return sampleMemoryDarwin();
  if (platform !== "linux") return { availableBytes: null, psiFullAvg10: null };
  // best-effort: absent /proc file ⇒ null sample
  const read = (path: string) => readFile(path, "utf8").catch(() => "");
  const [meminfo, psi] = await Promise.all([read("/proc/meminfo"), read("/proc/pressure/memory")]);
  return { availableBytes: parseMemAvailable(meminfo), psiFullAvg10: parsePsiAvg10(psi, "full") };
}

function defaultGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The value of `name` in a NUL-separated environ block, or null. */
export function environValue(environ: string, name: string): string | null {
  const needle = `${name}=`;
  for (const entry of environ.split("\0"))
    if (entry.startsWith(needle)) return entry.slice(needle.length);
  return null;
}

/**
 * Every live process carrying one of `jobIds` as SHEPHERD_HEAVY_JOB, with its RSS. Async and
 * bounded: an environ read takes the target's mmap lock and can stall on a process under memory
 * pressure — exactly when this runs — so it must never sit on the event loop.
 */
export async function scanMarkersLinux(
  jobIds: ReadonlySet<string>,
): Promise<Map<string, ProcStat> | null> {
  let pids: string[];
  try {
    pids = (await readdir("/proc")).filter((n) => /^\d+$/.test(n));
  } catch {
    return null;
  }
  const out = new Map<string, ProcStat>();
  await mapBounded(pids, SCAN_CONCURRENCY, async (pid) => {
    // best-effort: pid gone mid-scan / unreadable ⇒ skipped
    const environ = await readFile(`/proc/${pid}/environ`, "latin1").catch(() => "");
    const id = environ ? environValue(environ, HEAVY_JOB_ENV) : null;
    if (!id || !jobIds.has(id)) return;
    // best-effort: pid gone mid-scan ⇒ no RSS
    const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
    const kb = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    const stat = out.get(id) ?? { count: 0, rssBytes: 0, pids: [] };
    stat.count++;
    stat.rssBytes += kb ? Number(kb[1]) * 1024 : 0;
    stat.pids?.push(Number(pid));
    out.set(id, stat);
  });
  return out;
}
