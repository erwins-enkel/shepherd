import type { HoldReason, Session } from "./types";
import type { GitState } from "./forge/types";
import type { ReviewVerdict, PlanGate, Recap } from "./types";
import type { BlockReason } from "./blocked";
import type { EventHub } from "./events";
import { explainHold } from "./attention-core";
import { isOperatorAssistant } from "./operator-assistant-core";
import { isShelved } from "./shelve";
import type { SharedRepoRequest } from "./shared-repo-grant";
import type { RepoConfig } from "./store";
import type { EpicRun } from "./epic-core";
import { sessionEpicParent } from "./epic-branch";
import { drainEnabled, readyToRetire, type AutoSessionView } from "./drain-core";
import { codeReviewGate } from "./forge/claude-ship";
import { OPERATOR_HOLD_WAIT_CODES, type MergeWaitCode } from "./automerge-core";

// ── types ─────────────────────────────────────────────────────────────────────

/** Minimal session-store surface the service needs. */
export interface SessionStore {
  get(id: string): Session | null;
  list(opts?: { activeOnly?: boolean }): Session[];
}

/** The store reads behind the epic-run-stopped hold (#2735): sync in-process SQLite, no fs/git. */
export interface EpicRetireReader {
  getRepoConfig(
    repoPath: string,
  ): Pick<
    RepoConfig,
    | "autoDrainEnabled"
    | "criticEnabled"
    | "draftMode"
    | "signoffAuthority"
    | "claudeReviewSkipsCritic"
  >;
  getEpicRun(repoPath: string): Pick<EpicRun, "status" | "parentIssueNumber"> | null;
  getEpicIntegrationBranch(repoPath: string, parentIssueNumber: number): string | null;
}

export interface HoldServiceDeps {
  store: SessionStore;
  events: EventHub;
  gitSnapshot: () => Record<string, GitState>;
  reviewSnapshot: () => Record<string, ReviewVerdict>;
  gateSnapshot: () => Record<string, PlanGate>;
  recapSnapshot: () => Record<string, Recap>;
  /** Called when a hold changes (or clears). Wired to events.emit("session:hold", …) in Task 4. */
  onChange: (id: string, hold: HoldReason | null) => void;
  /** Epic run + repo config reads for the epic-run-stopped hold; absent → that hold never fires. */
  epicRetire?: EpicRetireReader;
  /** Inject for deterministic tests; defaults to Date.now. */
  now?: () => number;
}

/** The epic whose drain retire would integrate this session — an auto child the drain may hand off
 *  (not a landing repair, not misrouted) — else null. */
function drainRetiredEpic(s: Session): number | null {
  if (!s.auto || s.landingRepair || s.misroutedTarget) return null;
  return sessionEpicParent(s);
}

/** The drain's AutoSessionView of a session, from the hold service's caches (drain.ts → buildState). */
function retireView(
  s: Session,
  git: GitState,
  review: ReviewVerdict | undefined,
  epic: number,
  cfg: Pick<RepoConfig, "criticEnabled" | "claudeReviewSkipsCritic">,
): AutoSessionView {
  return {
    id: s.id,
    desig: s.desig,
    issueNumber: s.issueNumber,
    status: s.status,
    git,
    reviewDecision: review?.decision ?? null,
    reviewHeadSha: review?.headSha ?? null,
    findings: review?.findings ?? [],
    humanApproved: git.latestReview?.state === "approved",
    isDraft: git.isDraft ?? false,
    codeReviewGate: codeReviewGate(cfg, git.claudeShip),
    fullAuto: false,
    epicParent: epic,
    landingRepair: false,
  };
}

/** Repo-scoped events that can start or stop the drain integrating a repo's epic children. */
const REPO_EVENTS = new Set(["epic:update", "drain:status"]);

/** Id-bearing session events whose only effect is a recompute of the named session. */
const RECOMPUTE_EVENTS: ReadonlySet<string> = new Set([
  "session:git",
  "session:review",
  "session:plangate",
  "session:status",
  "session:halt",
  "session:autopilot",
  "session:merging",
  "session:ready",
  "session:shelved",
  "session:manual-steps",
]);

// ── service ───────────────────────────────────────────────────────────────────

/**
 * Live in-memory hold-reason service.
 *
 * Subscribes to the EventHub, maintains per-session hold state, and calls
 * `onChange` whenever a session's hold changes. All caches are in-memory; zero
 * I/O (no fs/git/transcript reads — single-loop rule).
 *
 * Seeding choice: the constructor seeds holds for all current active sessions
 * via `recompute`, which DOES emit via `onChange`. This means a reconnecting
 * client gets up-to-date holds immediately on the next broadcast cycle. Task 4
 * can alternatively use `snapshot()` for the bootstrap GET without relying on
 * seed emissions.
 */
export class HoldReasonService {
  private holds = new Map<string, HoldReason>();
  private lastSig = new Map<string, string>();
  private blockCache = new Map<string, BlockReason | null>();
  private loginCache = new Map<string, { url: string }>();
  private ghPermissionCache = new Map<string, { permission: string }>();
  private sharedRepoCache = new Map<string, Pick<SharedRepoRequest, "repo" | "access">>();
  private mergeErrorSessions = new Set<string>();
  /** #3832: operator-owned train wait code per session, from the latest `automerge:status.waiting`. */
  private trainWait = new Map<string, MergeWaitCode>();
  /** Sessions with a `trainWait` entry, per repo — what the next status for that repo replaces. */
  private trainWaitRepo = new Map<string, Set<string>>();
  private resetAt: number | undefined;
  private nowFn: () => number;
  private unsubscribe: () => void;

  constructor(private deps: HoldServiceDeps) {
    this.nowFn = deps.now ?? (() => Date.now());

    // Single subscriber handles all events.
    this.unsubscribe = deps.events.subscribe((event, data) => {
      if (REPO_EVENTS.has(event)) this.handleRepoEvent(data);
      else this.handleEvent(event, data);
    });

    // Seed: compute holds for all currently active sessions.
    for (const session of deps.store.list({ activeOnly: true })) {
      this.recompute(session.id);
    }
  }

  // ── public ──────────────────────────────────────────────────────────────────

  /** Current hold map — for the bootstrap GET (Task 4). */
  snapshot(): Record<string, HoldReason> {
    return Object.fromEntries(this.holds);
  }

  /** Unsubscribe from the EventHub; call on teardown if needed. */
  dispose(): void {
    this.unsubscribe();
  }

  // ── private ──────────────────────────────────────────────────────────────────

  private handleEvent(event: string, data: unknown): void {
    const d = data as Record<string, unknown>;

    // ── id-bearing session events — recompute the named session ──────────
    if (RECOMPUTE_EVENTS.has(event)) {
      this.recompute(d.id as string);
      return;
    }

    switch (event) {
      case "session:block": {
        const id = d.id as string;
        // Update blockCache BEFORE recomputing so the new value feeds explainHold.
        this.blockCache.set(id, (d.block as BlockReason | null) ?? null);
        this.recompute(id);
        break;
      }

      case "session:login-request": {
        const request = d.request as { url: string } | null;
        this.cacheRequest(this.loginCache, d.id as string, request && { url: request.url });
        break;
      }

      case "session:gh-permission-request": {
        const request = d.request as { permission: string } | null;
        const held = request && { permission: request.permission };
        this.cacheRequest(this.ghPermissionCache, d.id as string, held);
        break;
      }

      case "session:shared-repo-request": {
        const request = d.request as SharedRepoRequest | null;
        const held = request && { repo: request.repo, access: request.access };
        this.cacheRequest(this.sharedRepoCache, d.id as string, held);
        break;
      }

      case "automerge:status": {
        this.handleAutoMergeStatus(d);
        break;
      }

      case "usage:limits": {
        const limits = d as { session5h?: { pct: number; resetAt: number } | null };
        this.resetAt = limits.session5h?.resetAt;
        // Recompute ALL active sessions — bounded; dedup guard suppresses no-ops.
        for (const session of this.deps.store.list({ activeOnly: true })) {
          this.recompute(session.id);
        }
        break;
      }

      case "session:archived": {
        const id = d.id as string;
        const hadHold = this.holds.has(id);
        this.holds.delete(id);
        this.lastSig.delete(id);
        this.blockCache.delete(id);
        this.loginCache.delete(id);
        this.ghPermissionCache.delete(id);
        this.sharedRepoCache.delete(id);
        this.mergeErrorSessions.delete(id);
        this.trainWait.delete(id);
        for (const ids of this.trainWaitRepo.values()) ids.delete(id);
        if (hadHold) {
          this.deps.onChange(id, null);
        }
        break;
      }
    }
  }

  /** Keep one kind of open operator request per session (null = none open), then recompute. */
  private cacheRequest<T>(cache: Map<string, T>, id: string, request: T | null): void {
    if (request) cache.set(id, request);
    else cache.delete(id);
    this.recompute(id);
  }

  /** Track merge-train error/cap state per session, then recompute. Extracted from handleEvent so
   *  that switch stays under the complexity gate. A non-error state (incl. the manual_steps hold)
   *  clears the error flag — manual-steps holds come from the session's own fields, not train state. */
  private handleAutoMergeStatus(d: Record<string, unknown>): void {
    this.handleTrainWaiting(d);
    const sessionId = d.sessionId as string | null;
    if (!sessionId) return;
    const state = d.state as string | null;
    if (state === "merge_error" || state === "rebase_cap") {
      this.mergeErrorSessions.add(sessionId);
    } else {
      this.mergeErrorSessions.delete(sessionId);
    }
    this.recompute(sessionId);
  }

  /** #3832: replace the repo's operator-owned wait codes with this status's `waiting` list and
   *  recompute every session that entered, left or changed code. Every status carries the full
   *  list (empty when the train holds nothing or full-auto went off), so absence clears. */
  private handleTrainWaiting(d: Record<string, unknown>): void {
    const repoPath = d.repoPath;
    if (typeof repoPath !== "string" || !Array.isArray(d.waiting)) return;
    const next = new Map<string, MergeWaitCode>();
    for (const w of d.waiting as { sessionId: string; code: MergeWaitCode }[]) {
      if (OPERATOR_HOLD_WAIT_CODES.has(w.code)) next.set(w.sessionId, w.code);
    }
    const changed = new Set<string>();
    for (const id of this.trainWaitRepo.get(repoPath) ?? []) {
      if (!next.has(id)) {
        this.trainWait.delete(id);
        changed.add(id);
      }
    }
    for (const [id, code] of next) {
      if (this.trainWait.get(id) !== code) changed.add(id);
      this.trainWait.set(id, code);
    }
    this.trainWaitRepo.set(repoPath, new Set(next.keys()));
    for (const id of changed) this.recompute(id);
  }

  /** A repo's drain started/stopped, or an epic run changed: re-check its auto epic children — the
   *  only sessions these events can move (drain:status fires every pump). */
  private handleRepoEvent(data: unknown): void {
    const repoPath = (data as { repoPath?: unknown } | null)?.repoPath;
    if (typeof repoPath !== "string") return;
    for (const s of this.deps.store.list({ activeOnly: true })) {
      if (s.repoPath === repoPath && s.auto && sessionEpicParent(s) != null) this.recompute(s.id);
    }
  }

  /** #2735: an auto epic child whose PR passes the drain's retire gate while the repo drain is not
   *  acting — nothing will integrate it until the run starts. Mirrors the drain's own gates
   *  (`buildState` → enabled, `retireDecision`, `doRetire`'s pinned-branch check). */
  private epicHeld(
    s: Session,
    git: GitState | undefined,
    review: ReviewVerdict | undefined,
  ): { epic: number; leadEpic: number | null } | null {
    const reader = this.deps.epicRetire;
    const epic = drainRetiredEpic(s);
    if (!reader || epic == null || git?.state !== "open") return null;
    const cfg = reader.getRepoConfig(s.repoPath);
    const run = reader.getEpicRun(s.repoPath);
    if (drainEnabled(run, cfg.autoDrainEnabled)) return null;
    if (reader.getEpicIntegrationBranch(s.repoPath, epic) == null) return null;
    const view = retireView(s, git, review, epic, cfg);
    if (!readyToRetire(view, cfg.criticEnabled, cfg.draftMode, cfg.signoffAuthority)) return null;
    return { epic, leadEpic: run?.status === "paused" ? run.parentIssueNumber : null };
  }

  private recompute(id: string): void {
    const session = this.deps.store.get(id);
    if (!session || isOperatorAssistant(session) || isShelved(session)) {
      // Session absent → treat as cleared. So is the Operator Assistant: it is not herd work, so
      // it never holds and never asks for attention (#1446). A shelved session is out of play.
      const prev = this.lastSig.get(id);
      if (prev !== undefined && prev !== "null") {
        this.holds.delete(id);
        this.lastSig.set(id, "null");
        this.deps.onChange(id, null);
      }
      return;
    }

    const git = this.deps.gitSnapshot()[id];
    const review = this.deps.reviewSnapshot()[id];
    const caches = {
      git,
      review,
      gate: this.deps.gateSnapshot()[id],
      recap: this.deps.recapSnapshot()[id],
      train: this.mergeErrorSessions.has(id) ? { error: true as const } : undefined,
      block: this.blockCache.get(id) ?? null,
      loginRequest: this.loginCache.get(id) ?? null,
      ghPermissionRequest: this.ghPermissionCache.get(id) ?? null,
      sharedRepoRequest: this.sharedRepoCache.get(id) ?? null,
      autoMergeWait: this.trainWait.get(id) ?? null,
      resetAt: this.resetAt,
      epicHeld: this.epicHeld(session, git, review),
    };

    const hold = explainHold(session, caches, this.nowFn());
    const sig = JSON.stringify(hold); // null → "null"

    if (sig === this.lastSig.get(id)) return; // no change — suppress

    // Apply change.
    this.lastSig.set(id, sig);
    if (hold === null) {
      this.holds.delete(id);
    } else {
      this.holds.set(id, hold);
    }
    this.deps.onChange(id, hold);
  }
}
