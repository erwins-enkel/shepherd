import { isEpicChild } from "./epic-branch";
import type { SessionStore } from "./store";
import type { Session } from "./types";
import { buildIssueUrl } from "./forge";
import type { GitForge, GitState, PrStatus, WorkflowJob } from "./forge/types";
import { annotateHandoff } from "./repo-roles";
import type { CiStartupFailureService } from "./ci-startup-failure";
import type { OpenPrSnapshotService } from "./open-pr-snapshot";
import type { GithubReadCache } from "./github-read-cache";
import { withGhCaller } from "./forge/gh-caller";
import { claudeShipInFlight } from "./forge/claude-ship";
import type { WorktreeMgr } from "./worktree";

type PrPollerStore = Pick<
  SessionStore,
  | "list"
  | "get"
  | "listSessionGitCache"
  | "putSessionGitCache"
  | "deleteSessionGitCache"
  | "recordCiJobDurations"
  | "typicalCiJobDurations"
  | "getResearchResultState"
  | "recordResearchResultUrl"
>;

interface ResearchAttempt {
  repoPath: string;
  branch: string;
  batchNumber: number | undefined;
  status: string;
  nextAt: number;
}

interface PollOptions {
  forceResearchReport?: boolean;
  researchBatch?: PrBatch | null;
}

/** Caller label (#2743) of the targeted polls — turn end, autopilot's re-check. */
const SESSION_CALLER = "pr-poller:session";

/** A base's merge queue: its PR numbers, null = no queue, "unknown" = the read failed. */
type QueueRead = number[] | null | "unknown";
/** How long one (repo, base) merge-queue read is reused across polls. */
const MERGE_QUEUE_TTL_MS = 30_000;
/** How long a PR Shepherd enqueued counts as queued while a readable queue does not list it yet
 *  (read lag). Mirrors automerge's ENQUEUE_GRACE_MS. */
const ENQUEUE_GRACE_MS = 60_000;

/** How long the fast sweep keeps a PR with running CI (or a queued PR) on its cadence, measured
 *  from the push / new head — long native CI runs 20–40 min (#2867). */
export const CI_FAST_MAX_MS = 3_600_000;

/**
 * Fast-sweep cadence for a transient PR whose window opened `ageMs` ago (#2867): 15 s for the
 * first 2 min after a push or new head, 30 s until 5 min, then 60 s. `null` = parked — past
 * {@link CI_FAST_MAX_MS} while CI runs, past `transientMaxMs` for any other transient state.
 */
export function fastCadenceMs(
  ageMs: number,
  ciRunning: boolean,
  transientMaxMs: number,
): number | null {
  if (ageMs >= (ciRunning ? CI_FAST_MAX_MS : transientMaxMs)) return null;
  if (ageMs < 120_000) return 15_000;
  return ageMs < 300_000 ? 30_000 : 60_000;
}

/** CI is still running, or the PR waits in a merge queue — it moves without a human. */
function ciRunning(git: GitState): boolean {
  return git.checks === "pending" || (git.runningChecks?.length ?? 0) > 0 || !!git.inMergeQueue;
}

interface ReadProvenance {
  contentKey: string | null;
  revision: number | undefined;
}
interface PrBatch extends ReadProvenance {
  statuses: Map<string, PrStatus>;
  at: number;
}

function currentPrBatch(batch: PrBatch | null | undefined, provenance: ReadProvenance) {
  return batch?.contentKey === provenance.contentKey && batch.revision === provenance.revision
    ? batch
    : null;
}

/** A head status read ahead of the per-session loop, with the repo's cache revision and the
 *  clock when the read started. */
interface Prefetched {
  status: PrStatus;
  revision: number | undefined;
  at: number;
}
interface TransientWindow {
  since: number;
  number?: number;
  headSha?: string;
}

/** Read/write handle the HTTP layer uses to serve snapshots and apply instant
 *  updates from PR actions. `PrPoller` implements it. */
export interface PrCache {
  snapshot(): Record<string, GitState>;
  /** Read one session's cached state without materializing the whole map — O(1) for
   *  per-request callers (e.g. GET /git) that only need a single key. */
  get(id: string): GitState | undefined;
  set(id: string, git: GitState): void;
  drop(id: string): void;
  /** Shepherd just handed this session's PR (at `headSha`) to a merge queue: stamp it queued now.
   *  The enqueue moves no PR fingerprint, so no poll would otherwise notice it. */
  noteEnqueued?(id: string, headSha?: string | null): void;
}

/** `gh pr list --head <branch>` matches by branch NAME only and `--state all`
 *  includes history, so a prior, already-merged PR that reused this branch name
 *  surfaces as a terminal hit even though the session opened no PR. Trust a
 *  merged/closed PR only when its head commit is reachable from the session's
 *  branch tip (`owns(headSha)` — true/false/null when unknowable); otherwise it's
 *  a name collision, so drop it to "none" rather than flip the row to a false
 *  MERGED. Open PRs are the inherently-current one and pass through untouched.
 *  Pure + shared so the background poller and the on-demand GET endpoint guard
 *  identically — the list overview and GitRail can't disagree. */
export function guardStaleTerminal(
  git: GitState,
  owns: (headSha: string) => boolean | null,
): GitState {
  if (
    (git.state === "merged" || git.state === "closed") &&
    git.headSha &&
    owns(git.headSha) === false
  ) {
    return {
      kind: git.kind,
      state: "none",
      checks: "none",
      deployConfigured: git.deployConfigured,
    };
  }
  return git;
}

/** Whether a terminal (`merged`/`closed`) `raw` is this session's genuine PR transition and should
 *  bypass `guardStaleTerminal` (which would mis-downgrade it to "none" when the merge train
 *  rebased/force-pushed the head out of the session's worktree, so the ownership check can't see it).
 *  Returns false immediately for any non-terminal `raw` — `guardStaleTerminal` is a no-op off-terminal
 *  anyway, and this prevents a malformed `{state:"none"}` from ever being trusted.
 *  True (for a terminal `raw`) when either:
 *   - `marked && markedNumber === raw.number` — the session is merge-train-flagged AND its recorded
 *                 observed PR number matches the terminal result: server-side reconcile only sets
 *                 `mergingSince` when it observed the PR as `state:"open"` with that number, so this
 *                 still holds for the cold-cache rebase/force-push case (same PR number, head moved).
 *                 A different-number terminal (reused branch name) falls through to the prev-cache check
 *                 rather than being blanket-trusted; or
 *   - `prev` already cached THIS PR (same number, non-"none" state) — a PR we already owned. Since
 *                 #1929 that cache is PERSISTED (`session_git_cache`) and rehydrated at construction,
 *                 so this identity survives a restart; or
 *   - (#1790) the PR was opened no earlier than the session itself. This is the fallback for the one
 *                 case the two proofs above can't cover: a PR the poller never observed as `open`
 *                 (created and merged between sweeps, or a cache row that never landed), whose remote
 *                 head a reviewer/rebase push has since moved out of the session's stale worktree —
 *                 `ownsPr` then says false and a genuine merge would be downgraded to "none" forever.
 *                 It is deliberately LAST and deliberately weakest: a cached identity, when there is
 *                 one, is authoritative in BOTH directions (a different number rejects outright rather
 *                 than falling through to here), and a payload without `createdAt` (an older cache
 *                 entry, a forge that doesn't supply it) gets no proof at all. The reused-branch-name
 *                 collision this whole function guards against is a PR created BEFORE the session, so
 *                 it still fails here and still runs the ownership check.
 *  When this returns false, `raw` may be a reused-branch-name collision and must run through
 *  `guardStaleTerminal`. */
export function trustsTerminal(
  prev: GitState | undefined,
  raw: GitState,
  marked: boolean,
  markedNumber: number | null,
  /** `session.createdAt` (epoch ms), for the temporal fallback. Omitted ⇒ that proof is skipped. */
  sessionCreatedAt: number | null = null,
): boolean {
  if (raw.state !== "merged" && raw.state !== "closed") return false; // guardStaleTerminal is a no-op off-terminal anyway
  if (marked && markedNumber != null && raw.number === markedNumber) return true;
  // A cached identity settles it either way — never fall through to the weaker temporal proof
  // when we already know which PR this session owns.
  if (prev && prev.number != null && prev.state !== "none") return prev.number === raw.number;
  return sessionCreatedAt != null && raw.createdAt != null && raw.createdAt >= sessionCreatedAt;
}

/** Order-independent equality for two optional string lists. `runningChecks` is
 *  derived from `jobsFromRollup`, whose order isn't guaranteed stable, so a plain
 *  index compare would flag a pure reorder as a change and emit a spurious push. */
function sameSet(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === b) return true;
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false;
  const as = [...(a ?? [])].sort();
  const bs = [...(b ?? [])].sort();
  return as.every((v, i) => v === bs[i]);
}

/** Order-independent identity of the per-check list: name, state and start/end times. A job
 *  starting or finishing must reach the UI (the status panel shows how long it has run), but
 *  `jobsFromRollup`'s order isn't stable, so a pure reorder must not count as a change. */
function jobsKey(jobs: WorkflowJob[] | undefined): string {
  return (jobs ?? [])
    .map((j) => `${j.name}\u0000${j.state}\u0000${j.startedAt ?? ""}\u0000${j.completedAt ?? ""}`)
    .sort()
    .join("\u0001");
}

/** `git` with each job's typical duration stamped from `typical` (job name → ms). */
function withTypicalDurations(git: GitState, typical: Map<string, number>): GitState {
  if (!git.jobs?.length || typical.size === 0) return git;
  return {
    ...git,
    jobs: git.jobs.map((j) => {
      const typicalMs = typical.get(j.name);
      return typicalMs == null ? j : { ...j, typicalMs };
    }),
  };
}

function stableJson(v: unknown): string {
  if (!v || typeof v !== "object") return JSON.stringify(v ?? null);
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
        a.toLowerCase().localeCompare(b.toLowerCase()),
      ),
    ),
  );
}

/** The review + responsibility half of {@link gitStateChanged}, split out so each comparison
 *  chain stays one readable screen. */
function reviewStateChanged(prev: GitState, git: GitState): boolean {
  return (
    prev.latestReview?.submittedAt !== git.latestReview?.submittedAt ||
    stableJson(prev.reviewerStates) !== stableJson(git.reviewerStates) ||
    prev.criticBlock !== git.criticBlock ||
    prev.handoff !== git.handoff ||
    prev.handoffWho !== git.handoffWho ||
    stableJson(prev.reviewBlock) !== stableJson(git.reviewBlock) ||
    // The merge confirmation reads this, and unlike `handoff` it is not CI-gated — on a stable
    // open PR nothing else here moves, so without this term a freshly derived (or cleared)
    // responsibility would be recomputed and then discarded, forever.
    stableJson(prev.mergeGate) !== stableJson(git.mergeGate) ||
    // #4145: Claude Ship's review gates move without a new head (an Approvals check completing).
    stableJson(prev.claudeShip) !== stableJson(git.claudeShip)
  );
}

/** The linked issue's URL on a polled state, as `resolveGitState` stamps it on the GET: each
 *  `session:git` replaces the client's copy, so the merge row's Issue link must survive a poll. */
export function withIssueUrl(
  git: GitState,
  forge: Pick<GitForge, "webUrl">,
  s: Pick<Session, "issueNumber">,
): GitState {
  const issueUrl = buildIssueUrl(forge.webUrl, s.issueNumber);
  return issueUrl ? { ...git, issueUrl } : git;
}

/** True when a freshly polled PR state differs from the cached one in any field
 *  the UI renders (status, CI/merge-eligibility, review, handoff) — i.e. worth
 *  pushing a session:git update. Exported for unit testing. */
export function gitStateChanged(prev: GitState | undefined, git: GitState): boolean {
  return (
    !prev ||
    prev.state !== git.state ||
    prev.number !== git.number ||
    prev.checks !== git.checks ||
    !sameSet(prev.runningChecks, git.runningChecks) ||
    jobsKey(prev.jobs) !== jobsKey(git.jobs) ||
    prev.mergeable !== git.mergeable ||
    prev.mergeStateStatus !== git.mergeStateStatus ||
    prev.isDraft !== git.isDraft ||
    prev.isFork !== git.isFork ||
    prev.authorLogin !== git.authorLogin ||
    !sameSet(prev.requestedReviewers, git.requestedReviewers) ||
    prev.headSha !== git.headSha ||
    // #4126: a new review or comment moves only this; the review-feedback fetch keys on it.
    prev.updatedAt !== git.updatedAt ||
    prev.baseRefName !== git.baseRefName ||
    prev.inMergeQueue !== git.inMergeQueue ||
    prev.issueUrl !== git.issueUrl ||
    reviewStateChanged(prev, git)
  );
}

/**
 * Polls PR status for active sessions and caches it in memory. One `gh` process
 * runs at a time (sequential awaits) to bound the synchronous `execFileSync`
 * blocking in the forge runner and avoid GitHub rate spikes.
 *
 * Two cadences. The full `tick` sweep (every `intervalMs`, default 120s) covers
 * every active session and prunes the cache. A faster `fastTick` (every
 * `fastIntervalMs`, default 15s) re-polls only sessions with an *open* PR — the
 * in-flight ones whose CI/merge/review state can still move. Without it the list
 * overview lags the detail view (GitRail, which polls its open PR every 15s):
 * `checks: "pending"` is short-lived, so the 120s sweep can sample `none` then
 * `success` and never record the running state — the list would jump straight to
 * green and never show the pulsing "CI running" dot.
 * Each transient PR backs off on the fast cadence (15 s for 2 min after a push or new
 * head, then 30 s, then 60 s while CI runs, up to {@link CI_FAST_MAX_MS}; #2867), and while
 * the fast sweep covers a PR the full sweep leaves it alone. A due head pulls its repo's other
 * fast-covered heads into the same aliased `prStatusMany` query (~1 point per 20 heads), never
 * the repo's open-PR snapshot (#2799).
 *
 * The full sweep reuses the shared snapshot while the repo's PR fingerprint (count, newest
 * PR, default-branch head) holds, refetching it only when that moves or when the cached
 * snapshot caught a PR mid-move. Transient and merge-train sessions are read by head instead.
 * Below the GraphQL reserve both sweeps leave GitHub sessions alone.
 */
export class PrPoller implements PrCache {
  onResearchResult?: (id: string) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private fastTimer: ReturnType<typeof setInterval> | null = null;
  private cache = new Map<string, GitState>();
  private issueLinks = new Map<string, string>();
  private debounce = new Map<string, ReturnType<typeof setTimeout>>();
  private inFlight = new Set<string>();
  /** Serializes every forge poll so at most one blocking `gh` runs at a time
   *  across ALL paths — full sweep, fast sweep, and the targeted `pollSession`.
   *  Concurrent `execFileSync` would stall the single-process event loop. */
  private ghChain: Promise<void> = Promise.resolve();
  /** True while a periodic sweep (full or fast) is mid-flight. Distinct from the
   *  gh mutex: this drops *overlapping periodic ticks* so a slow sweep can't pile
   *  up a backlog of queued ticks. The targeted poll does NOT consult it — it
   *  serializes via `ghChain` instead, so a turn-end poll is never dropped. */
  private sweeping = false;
  /** Tracks when each open PR entered (or re-entered via a new headSha) a transient
   *  state — used to time-bound how long `fastTick` keeps re-polling it. */
  private transientSince = new Map<string, TransientWindow>();
  /** Content key under which this session was last checked, seeded from the warm snapshot. */
  private readonly freshnessBySession = new Map<string, string>();
  /** Per (repo, base) merge-queue read, cached for {@link MERGE_QUEUE_TTL_MS}. The promise is
   *  cached so the sessions of one sweep share a single forge read. */
  private readonly queueCache = new Map<string, { read: Promise<QueueRead>; at: number }>();
  /** Per (repo, base): did its last readable queue read find a merge queue? Absent = never read. */
  private readonly queueExists = new Map<string, boolean>();
  /** PRs Shepherd enqueued, keyed by session — queued through the queue read's lag. */
  private readonly enqueuedMarks = new Map<string, { number: number; head: string; at: number }>();
  /** Epoch-ms of each session's last poll — gates {@link terminalPollMs}. */
  private readonly lastPolledAt = new Map<string, number>();
  /** Epoch-ms of each session's last poll that did NOT read the repo batch (head lookup or
   *  per-session) — a batch fetched before it is older than the cached state. */
  private readonly directReadAt = new Map<string, number>();
  private readonly researchAttempts = new Map<string, ResearchAttempt>();

  /** True when an open PR can still move without a human action — i.e. it is worth
   *  fast-polling. A PR that is fully settled (CI green, mergeable, clean) is parked. */
  private isTransientOpen(git: GitState): boolean {
    return (
      git.state === "open" &&
      (git.checks === "pending" ||
        // Queued: it lands (or is ejected) without a human, so fast-poll it to see that.
        !!git.inMergeQueue ||
        (git.runningChecks?.length ?? 0) > 0 ||
        // #4145: Claude checks are out of `checks` but still settle without a push.
        claudeShipInFlight(git.claudeShip) ||
        git.mergeable == null ||
        git.mergeStateStatus === "unknown")
    );
  }

  /** Finished/idle sessions need running CI (or a queued PR) to stay on the fast cadence. */
  private isTransientSession(s: Session, git: GitState): boolean {
    return (
      this.isTransientOpen(git) &&
      ((s.status !== "done" && s.status !== "idle") ||
        git.checks === "pending" ||
        (git.runningChecks?.length ?? 0) > 0 ||
        claudeShipInFlight(git.claudeShip) ||
        !!git.inMergeQueue)
    );
  }

  /** Run `fn` with the single-`gh` lock held; queues behind any in-flight poll. */
  private withGh<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.ghChain.then(fn, fn);
    this.ghChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  constructor(
    private store: PrPollerStore,
    private resolveForge: (repoPath: string) => GitForge | null,
    private onChange: (id: string, git: GitState) => void,
    private intervalMs = 120_000,
    /** Coalescing window for `pollSession` — bursts of status flips near a
     *  turn's end collapse into one `gh` call. */
    private pollDelayMs = 1000,
    /** Called when the stored branch yields no PR: re-resolves the session's live
     *  worktree branch (an agent may have renamed it), persists the adoption, and
     *  returns the new branch to retry against — or null when nothing changed. */
    private reconcileBranch: (s: Session) => Promise<string | null> = async () => null,
    /** Fast cadence for re-polling open PRs (in-flight CI/merge state). */
    private fastIntervalMs = 15_000,
    /** Whether a name-matched terminal (merged/closed) PR's head commit actually
     *  belongs to the session's branch. Guards against `gh pr list --head <name>`
     *  returning a prior, already-merged PR that merely reused this branch name.
     *  `false` → discard the stale PR; `true`/`null` → trust it. */
    private ownsPr: (s: Session, headSha: string) => boolean | null = () => true,
    /** Cadence gate: poll at full rate only while *warm* (a dashboard is open OR
     *  autonomous merge work is in flight). When cold, the fast sweep pauses
     *  entirely and the full sweep throttles to `idleIntervalMs`. */
    private warm: () => boolean = () => true,
    /** True while the shared GraphQL backoff is engaged. Full sweeps still run
     *  through the per-session path so GitHub REST fallback keeps live PR state
     *  moving; terminal sessions, GraphQL batch work and fast sweeps are paused. */
    private rateLimited: () => boolean = () => false,
    /** Coarse full-sweep cadence while cold (no warmth) — the fast sweep is paused
     *  outright, so this is the only PR refresh path when nobody's watching. */
    private idleIntervalMs = 300_000,
    /** How long a PR can remain transient without running CI (mergeable unknown / merge
     *  state unknown) before `fastTick` parks it; running CI or a queued PR stays on up to
     *  {@link CI_FAST_MAX_MS}. A new headSha resets the clock. Default: 5 minutes. */
    private transientMaxMs = 300_000,
    /** Batch the full sweep for a non-fork repo only while its open-PR count
     *  `P ≤ batchOpenRatio × (sessions with a branch in that repo)`. Above it,
     *  the per-repo full-rollup batch costs more GraphQL points than per-session,
     *  so fall back. Measured cost ≈ 0.4 pt/open-PR vs ~1 pt/session ⇒ default 2. */
    private batchOpenRatio = 2,
    /** Coarse cadence at which cached-`none` sessions are re-confirmed via
     *  per-session `prStatus` (a `--state open` batch can't surface a PR that was
     *  created and reached terminal between sweeps). Bounds stuck-`none` self-heal
     *  latency without per-sweep O(none-sessions) fan-out. */
    private noneRecheckMs = 600_000,
    /** Shared per-repo open-PR snapshot cache. When present, the full-sweep batch is sourced
     *  from it (reused under an unchanged PR fingerprint, #2799) so the PRs tab shares the
     *  poller's fetch; when absent (older test wiring), the batch falls back to the forge's
     *  direct `listOpenPrStatuses`. */
    private snapshotSvc?: OpenPrSnapshotService,
    /** Current PR fingerprint content (plus own-write revision), or null without coverage. */
    private repoFreshness?: (repoPath: string) => string | null,
    private readCache?: GithubReadCache,
    /** Background re-poll floor for a terminal session (merged/closed PR, or `done` with no PR)
     *  (#2743). Fingerprint moves don't override it; turn-end polls and merge-train sessions do. */
    private terminalPollMs = 600_000,
    /** True while the GraphQL bucket is below the background reserve (#2799): both sweeps leave
     *  GitHub sessions alone — no batch, head lookup or per-session read. Turn-end and
     *  `pollNow` polls still run. */
    private budgetPaused: () => boolean = () => false,
    /** Warm repo gate (#2837): the full sweep leaves sessions in cold repos alone. A session
     *  holding an open PR keeps its repo warm; turn-end and `pollNow` polls still run. */
    private isWarmRepo: (repoPath: string) => boolean = () => true,
    /** #3831: makes a CI run that failed before creating any job visible (one re-run, then red
     *  CI). Shared with the on-demand `/git` read. Absent (older test wiring) ⇒ raw state. */
    private ciStartup?: Pick<CiStartupFailureService, "stamp">,
    private researchWorktree?: Pick<WorktreeMgr, "currentBranch" | "containsCommitAfter">,
  ) {
    this.cache = new Map(Object.entries(this.store.listSessionGitCache()));
    this.hydrateTransientWindows();
    this.hydrateSessionFreshness();
    // Heads the fast sweep reads don't need the snapshot's pending-CI re-read (#3764).
    this.snapshotSvc?.setPrCoverage((slug) => this.fastCoveredPrs(slug));
  }

  private now(): number {
    return this.readCache?.now() ?? Date.now();
  }

  private hydrateTransientWindows(): void {
    if (!this.readCache) return;
    for (const [id, git] of this.cache) {
      if (!this.isTransientOpen(git)) continue;
      const s = this.store.get(id);
      const forge = s ? this.resolveForge(s.repoPath) : null;
      if (!s || forge?.kind !== "github" || !forge.slug) continue;
      this.transientSince.set(id, this.cachedTransientWindow(s, git, forge.slug));
    }
  }

  private cachedTransientWindow(s: Session, git: GitState, slug: string): TransientWindow {
    const identity = { number: git.number, headSha: git.headSha };
    const saved = this.readCache!.get("transient", slug, s.id);
    if (saved && saved.value.number === git.number && saved.value.headSha === git.headSha)
      return { since: saved.at, ...identity };
    const sessionRead = this.readCache!.get("session", slug, s.id);
    const snapshot = this.readCache!.get("prs", slug);
    const head = snapshot?.value.statuses.get(s.branch ?? "");
    // Older warm caches lack a dedicated stamp: seed from a matching observation.
    // With no provenance, park the rehydrated PR until a new head/state transition.
    let since = this.now() - Math.max(this.transientMaxMs, CI_FAST_MAX_MS);
    if (sessionRead?.value === s.branch) since = sessionRead.at;
    else if (head && head.number === git.number && head.headSha === git.headSha)
      since = snapshot!.at;
    const entry = { since, ...identity };
    this.persistTransient(s.id, entry);
    return entry;
  }

  private persistTransient(id: string, entry?: TransientWindow): void {
    if (!this.readCache) return;
    const s = this.store.get(id);
    const forge = s ? this.resolveForge(s.repoPath) : null;
    if (forge?.kind !== "github" || !forge.slug) return;
    if (entry)
      this.readCache.put(
        "transient",
        forge.slug,
        null,
        { number: entry.number, headSha: entry.headSha },
        id,
        entry.since,
      );
    else this.readCache.delete("transient", forge.slug, id);
  }

  private hydrateSessionFreshness(): void {
    if (!this.repoFreshness || !this.readCache) return;
    for (const id of this.cache.keys()) {
      const s = this.store.get(id);
      const key = s ? this.repoFreshness(s.repoPath) : null;
      const forge = s ? this.resolveForge(s.repoPath) : null;
      if (!s || forge?.kind !== "github" || !forge.slug || !this.readCache) continue;
      const saved = this.readCache.get("session", forge.slug, id);
      if (
        key != null &&
        saved &&
        saved.value === s.branch &&
        saved.contentKey === this.readCache.contentKey("prs", forge.slug) &&
        !this.readCache.expired(saved)
      )
        this.freshnessBySession.set(id, key);
    }
    if (this.cache.size > 0) this.lastNoneRecheckAt = this.now();
  }

  /** Epoch-ms of the last full sweep that actually ran — gates the cold-path
   *  throttle in `tick`. */
  private lastFullSweepAt = 0;

  /** Epoch-ms of the last sweep that re-confirmed cached-`none` sessions. */
  private lastNoneRecheckAt = 0;

  async tick(): Promise<void> {
    const graphqlLimited = this.rateLimited();
    // Cold path: nobody's watching and no autonomous merge work — throttle the full
    // sweep to the coarse idle cadence instead of every `intervalMs`.
    if (!this.warm() && this.now() - this.lastFullSweepAt < this.idleIntervalMs) return;
    if (this.sweeping) return; // a fast tick is mid-flight — it'll be re-covered here next interval
    this.lastFullSweepAt = this.now();
    this.sweeping = true;
    try {
      const sessions = [...this.store.list({ activeOnly: true })];
      const polled = sessions.filter((s) => this.isWarmRepo(s.repoPath));
      const recheckNone = this.now() - this.lastNoneRecheckAt >= this.noneRecheckMs;
      if (recheckNone) this.lastNoneRecheckAt = this.now();
      const paused = this.budgetPaused();
      const due = this.sweepDue(polled, recheckNone, graphqlLimited, paused);
      due.push(...(await this.queueMoved(polled, due)));
      const batches = graphqlLimited
        ? new Map<string, PrBatch | null>()
        : await this.buildBatches(due, !this.repoFreshness);
      const targeted = new Set(
        due.filter((s) => this.wantsTargeted(s, this.batchFor(s, batches))).map((s) => s.id),
      );
      const pre = graphqlLimited
        ? new Map<string, Prefetched>()
        : await this.prefetchHeads(due, batches, recheckNone, targeted);
      const active = new Set<string>();
      for (const s of sessions) {
        active.add(s.id);
        if (!due.includes(s)) continue;
        const researchBatch = this.batchFor(s, batches);
        const batch = targeted.has(s.id) ? null : researchBatch;
        await this.withGh(() =>
          this.refresh(s, batch, recheckNone, pre.get(s.id), { researchBatch }),
        );
      }
      if (!graphqlLimited) await this.refetchStale(polled, paused);
      for (const id of [...this.cache.keys()]) {
        if (!active.has(id)) {
          this.drop(id);
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  /** The sessions this full sweep reads. Leaves out GitHub sessions below the reserve, ones the
   *  live fast sweep covers (#2867), and terminal ones under the GraphQL backoff. */
  private sweepDue(
    sessions: Session[],
    recheckNone: boolean,
    graphqlLimited: boolean,
    paused: boolean,
  ): Session[] {
    // Only a scheduled fast sweep covers anything; without its timer the full sweep reads all.
    const fastLive = this.fastTimer != null && this.fastLive();
    return sessions.filter(
      (s) =>
        !(paused && this.resolveForge(s.repoPath)?.kind === "github") &&
        !(fastLive && this.fastCovers(s)) &&
        this.shouldPoll(s, recheckNone) &&
        !(graphqlLimited && this.terminalUnderBackoff(s)),
    );
  }

  /** Settled open-PR sessions (not already `due`) whose PR entered or left its base's merge
   *  queue. Enqueuing does not bump the PR's `updatedAt`, so the fingerprint never re-polls them.
   *  Skipped under the same GraphQL limits as the sweep's other GitHub work. */
  private async queueMoved(sessions: Session[], due: Session[]): Promise<Session[]> {
    if (this.rateLimited() || this.budgetPaused()) return [];
    const moved: Session[] = [];
    for (const s of sessions) if (!due.includes(s) && (await this.queueFlipped(s))) moved.push(s);
    return moved;
  }

  /** Does the base's queue disagree with `s`'s cached `inMergeQueue`? Bases known to have no
   *  queue are not read; an unreadable queue disagrees with nothing. */
  private async queueFlipped(s: Session): Promise<boolean> {
    const git = this.cache.get(s.id);
    const forge = this.resolveForge(s.repoPath);
    if (git?.state !== "open" || !git.number || !git.baseRefName || !forge?.mergeQueueEntries)
      return false;
    const base = git.baseRefName;
    if (this.queueExists.get(`${s.repoPath}\0${base}`) === false) return false;
    const queue = await this.withGh(() => this.cachedQueue(s.repoPath, forge, base));
    if (queue === "unknown") return false;
    return (Array.isArray(queue) && queue.includes(git.number)) !== !!git.inMergeQueue;
  }

  /** A session whose PR state can't move without an event Shepherd sees anyway — a merged or
   *  closed PR, or `done` with no PR. Left alone while GraphQL is limited: each poll would be a
   *  REST fallback read (#2834). */
  private terminalUnderBackoff(s: Session): boolean {
    const prev = this.cache.get(s.id);
    if (prev?.state === "merged" || prev?.state === "closed") return true;
    return s.status === "done" && (!prev || prev.state === "none");
  }

  /** Refetch each repo snapshot a head read found stale (#2799) — CI that settled past the
   *  transient window — so the PRs tab doesn't keep showing what the poller already saw move. */
  private async refetchStale(sessions: Session[], paused: boolean): Promise<void> {
    const svc = this.snapshotSvc;
    if (!svc) return;
    const done = new Set<string>();
    for (const s of sessions) {
      const forge = this.resolveForge(s.repoPath);
      if (!forge?.slug || done.has(forge.slug) || !svc.isStale(forge)) continue;
      if (paused && forge.kind === "github") continue;
      done.add(forge.slug);
      await this.withGh(() => svc.refresh(forge));
    }
  }

  /** A session the full sweep reads by head instead of from the repo snapshot (#2799): its PR can
   *  move under an unchanged fingerprint (transient, merge train), or it was read directly after
   *  the batch was fetched, so a batch hit could roll it back. */
  private wantsTargeted(s: Session, batch: PrBatch | null): boolean {
    const prev = this.cache.get(s.id);
    if (s.mergingSince != null || (!!prev && this.isTransientSession(s, prev))) return true;
    return batch != null && (this.directReadAt.get(s.id) ?? -Infinity) > batch.at;
  }

  private shouldPoll(s: Session, recheckNone: boolean): boolean {
    const prev = this.cache.get(s.id);
    if (this.readCache?.canRefresh() !== false && this.researchDue(s, prev)) return true;
    if (this.terminalCapped(s, prev)) return false;
    if (
      this.readCache &&
      !this.readCache.canRefresh() &&
      this.resolveForge(s.repoPath)?.kind === "github"
    )
      return s.mergingSince != null || (!!prev && this.isTransientSession(s, prev));
    const key = this.repoFreshness?.(s.repoPath);
    return (
      !prev ||
      this.needsIssueLink(s, prev) ||
      key == null ||
      this.freshnessBySession.get(s.id) !== key ||
      s.mergingSince != null ||
      this.isTransientSession(s, prev) ||
      (prev.state === "none" && recheckNone) ||
      this.sessionReadStale(s)
    );
  }

  private researchStart(s: Session) {
    if (
      !this.researchWorktree ||
      !s.isolated ||
      !s.research ||
      !s.branch ||
      s.status === "archived"
    )
      return null;
    const saved = this.store.getResearchResultState(s.id);
    if (!saved || saved.url) return null;
    if (saved.startHead && saved.startedAt !== null)
      return { startHead: saved.startHead, since: Math.floor(saved.startedAt / 1000) * 1000 };
    if (saved.startHead === null && saved.startedAt === null && s.baseCommit)
      return { startHead: s.baseCommit, since: Math.floor(s.createdAt / 1000) * 1000 + 1000 };
    return null;
  }

  private researchStatus(git: PrStatus | null | undefined): string {
    return JSON.stringify([git?.number, git?.headSha, git?.baseRefName, git?.state, git?.isDraft]);
  }

  private researchDue(s: Session, git?: PrStatus | null): boolean {
    if (!this.researchStart(s) || this.rateLimited()) return false;
    if (!this.resolveForge(s.repoPath)?.prResearchReportCandidates) return false;
    const attempt = this.researchAttempts.get(s.id);
    return (
      !attempt ||
      attempt.branch !== s.branch ||
      attempt.repoPath !== s.repoPath ||
      attempt.status !== this.researchStatus(git) ||
      this.now() >= attempt.nextAt
    );
  }

  private async researchBranch(s: Session): Promise<string | null> {
    const live = this.researchWorktree!.currentBranch(s.worktreePath, s.repoPath);
    if (!live || live === s.branch) return live;
    // The normal status read may have adopted the rename in this same refresh.
    if (this.store.get(s.id)?.branch === live) return live;
    return this.reconcileBranch(s);
  }

  private beginResearchAttempt(
    s: Session,
    branch: string,
    raw: PrStatus | null,
    prev: GitState | undefined,
    batch: PrBatch | null | undefined,
  ): number[] {
    const attempt = this.researchAttempts.get(s.id);
    const previousBatch =
      attempt?.branch === branch && attempt.repoPath === s.repoPath
        ? attempt.batchNumber
        : undefined;
    const previousNumber = s.branch === branch ? prev?.number : undefined;
    const batchNumber = batch?.statuses.get(branch)?.number ?? previousBatch ?? previousNumber;
    this.researchAttempts.set(s.id, {
      repoPath: s.repoPath,
      branch,
      batchNumber,
      status: this.researchStatus(raw ?? prev),
      nextAt: this.now() + this.intervalMs,
    });
    return [batchNumber, raw?.number, previousNumber].filter((n): n is number => n !== undefined);
  }

  private persistResearchReport(s: Session, branch: string, url: string): void {
    const current = this.store.get(s.id);
    if (
      !current ||
      !this.researchStart(current) ||
      current.repoPath !== s.repoPath ||
      current.worktreePath !== s.worktreePath ||
      current.branch !== branch ||
      this.researchWorktree!.currentBranch(s.worktreePath, s.repoPath) !== branch
    )
      return;
    if (this.store.recordResearchResultUrl(s.id, s.repoPath, branch, url))
      this.onResearchResult?.(s.id);
    this.researchAttempts.delete(s.id);
  }

  private async confirmResearchReport(
    s: Session,
    forge: GitForge,
    raw: PrStatus | null,
    prev: GitState | undefined,
    batch: PrBatch | null,
    force: boolean,
  ): Promise<void> {
    const start = this.researchStart(s);
    if (!start || !forge.prResearchReportCandidates || this.rateLimited()) return;
    const observed = batch?.statuses.get(s.branch!)?.number;
    const newBatchNumber =
      observed !== undefined && observed !== this.researchAttempts.get(s.id)?.batchNumber;
    if (!force && !newBatchNumber && !this.researchDue(s, raw ?? prev)) return;
    const branch = await this.researchBranch(s);
    if (!branch) return;
    const knownNumbers = this.beginResearchAttempt(s, branch, raw, prev, batch);
    const candidates = await forge.prResearchReportCandidates(branch, knownNumbers);
    const signal = AbortSignal.timeout(7_000);
    for (const candidate of candidates) {
      if (signal.aborted) return;
      if (candidate.headBranch !== branch || candidate.createdAt < start.since) continue;
      if (
        !(await this.researchWorktree!.containsCommitAfter({
          ...start,
          repoPath: s.repoPath,
          worktreePath: s.worktreePath,
          headSha: candidate.headSha,
          path: candidate.path,
          signal,
        }))
      )
        continue;
      this.persistResearchReport(s, branch, candidate.url);
      return;
    }
  }

  /** A terminal session polled less than {@link terminalPollMs} ago (#2743). */
  private terminalCapped(s: Session, prev: GitState | undefined): boolean {
    if (!prev || s.mergingSince != null) return false;
    const terminal =
      prev.state === "merged" ||
      prev.state === "closed" ||
      (prev.state === "none" && s.status === "done");
    const last = this.lastPolledAt.get(s.id);
    return terminal && last != null && this.now() - last < this.terminalPollMs;
  }

  /**
   * Read ahead, in one batched query per 20 heads across repos (#2743), every stored head the
   * per-session loop would otherwise look up one `prStatus` at a time: sessions without a usable
   * batch, `targeted` ones ({@link wantsTargeted}), and batch misses that need confirming. Keyed
   * by session id; a head the batch couldn't answer is absent, so `refresh` falls back to
   * `prStatus` for it.
   */
  private async prefetchHeads(
    sessions: Session[],
    batches: Map<string, PrBatch | null>,
    recheckNone: boolean,
    targeted: ReadonlySet<string> = new Set(),
  ): Promise<Map<string, Prefetched>> {
    const byRepo = new Map<string, { forge: GitForge; sessions: Session[] }>();
    for (const s of sessions) {
      const forge = s.branch ? this.resolveForge(s.repoPath) : null;
      if (!forge?.prStatusMany || forge.slug == null) continue;
      const batch = this.batchFor(s, batches);
      const pick = targeted.has(s.id);
      if (batch?.statuses.has(s.branch!) && !pick) continue;
      const prev = this.cache.get(s.id);
      const needsConfirm =
        pick || s.mergingSince != null || prev == null || prev.state !== "none" || recheckNone;
      if (batch && !needsConfirm) continue;
      const e = byRepo.get(forge.slug) ?? { forge, sessions: [] };
      e.sessions.push(s);
      byRepo.set(forge.slug, e);
    }
    const out = new Map<string, Prefetched>();
    if (byRepo.size === 0) return out;
    await this.withGh(() =>
      Promise.all(
        [...byRepo.values()].map(async ({ forge, sessions: ss }) => {
          const revision = this.readProvenance(forge).revision;
          const at = this.now();
          const found = await forge.prStatusMany!([...new Set(ss.map((s) => s.branch!))]);
          for (const s of ss) {
            const status = found.get(s.branch!);
            if (status) out.set(s.id, { status, revision, at });
          }
        }),
      ),
    );
    return out;
  }

  private sessionReadStale(s: Session): boolean {
    if (!this.readCache) return false;
    const forge = this.resolveForge(s.repoPath);
    if (forge?.kind !== "github" || !forge.slug) return false;
    const entry = this.readCache.get("session", forge.slug, s.id);
    return !entry || entry.value !== s.branch || this.readCache.expired(entry);
  }

  /** Fetch the batch status for one repo. Returns the open-PR map, or null when
   *  the repo should fall back to per-session polling (no batch methods, fork,
   *  count-gate trip, or a transient fetch failure). All `gh` calls under `withGh`.
   *  count < 2: batching costs 2 gh calls (countOpenPrs + refresh) vs
   *  S = count per-session calls; break-even is S ≥ 2, so a single-session repo
   *  is a strict regression — skip both probe and list call. A current shared
   *  snapshot supplies the count instead of the probe (#2659). */
  private async batchForRepo(
    forge: GitForge,
    count: number,
    fresh = true,
  ): Promise<PrBatch | null> {
    if (!forge.countOpenPrs || forge.isFork || count < 2) return null;
    if (!forge.listOpenPrSnapshot && !forge.listOpenPrStatuses) return null;
    const provenance = this.readProvenance(forge);
    try {
      const p =
        this.currentSnapshotCount(forge) ?? (await this.withGh(() => forge.countOpenPrs!()));
      if (p >= 200 || p > this.batchOpenRatio * count) {
        return null; // cap-hit (truncated batch) or count-gate → per-session
      }
      if (this.snapshotSvc && forge.listOpenPrSnapshot) {
        return await this.withGh(() => this.snapshotBatch(forge, fresh, provenance));
      }
      return {
        statuses: await this.withGh(() => forge.listOpenPrStatuses!()),
        ...provenance,
        at: this.readCache?.now() ?? Date.now(),
      };
    } catch {
      return null; // transient failure → per-session this sweep
    }
  }

  /** Open-PR count from a current shared snapshot (capped reads as the 200 cap), else null. */
  private currentSnapshotCount(forge: GitForge): number | null {
    if (!forge.listOpenPrSnapshot) return null;
    const cur = this.snapshotSvc?.peekCurrent(forge)?.value;
    return cur ? (cur.capped ? 200 : cur.prs.length) : null;
  }

  private async snapshotBatch(
    forge: GitForge,
    fresh: boolean,
    provenance: ReadProvenance,
  ): Promise<PrBatch | null> {
    const snap = await (fresh ? this.snapshotSvc!.refresh(forge) : this.snapshotSvc!.get(forge));
    if (!snap || (this.repoFreshness && !this.snapshotSvc!.isCurrent(forge, snap))) return null;
    const entry =
      forge.kind === "github" && forge.slug ? this.readCache?.get("prs", forge.slug) : null;
    return {
      statuses: snap.statuses,
      ...this.readProvenance(forge),
      contentKey: entry?.contentKey ?? provenance.contentKey,
      at: entry?.at ?? this.readCache?.now() ?? Date.now(),
    };
  }

  /** One open-PR batch per distinct non-fork repo, subject to the count-gate.
   *  Maps `forge.slug` → its `Map<headRefName, PrStatus>`, or `null` when that
   *  repo must use the per-session path (no batch methods, fork mode, count-gate
   *  over ratio, or a transient fetch failure). All `gh` under `withGh`. */
  private async buildBatches(
    sessions: Session[],
    fresh: boolean,
  ): Promise<Map<string, PrBatch | null>> {
    const out = new Map<string, PrBatch | null>();
    const byKey = new Map<string, { forge: GitForge; count: number }>();
    for (const s of sessions) {
      if (!s.branch) continue;
      const forge = this.resolveForge(s.repoPath);
      if (!forge || forge.slug == null) continue;
      const e = byKey.get(forge.slug);
      if (e) e.count++;
      else byKey.set(forge.slug, { forge, count: 1 });
    }
    for (const [key, { forge, count }] of byKey) {
      // The cached snapshot is reused while its fingerprint holds, unless it caught a PR mid-move
      // (#2799) — CI and mergeability settle without bumping `updatedAt`. A head read that
      // disagrees with it is caught up by {@link refetchStale}.
      const refetch = fresh || !!this.snapshotSvc?.hasTransient(forge, this.transientMaxMs);
      out.set(key, await this.batchForRepo(forge, count, refetch));
    }
    return out;
  }

  /** The prefetched batch for `s`'s repo, or null (→ per-session path). */
  private batchFor(s: Session, batches: Map<string, PrBatch | null>): PrBatch | null {
    if (!s.branch) return null;
    const forge = this.resolveForge(s.repoPath);
    if (!forge || forge.slug == null) return null;
    return batches.get(forge.slug) ?? null;
  }

  /** The fast sweep runs: warm, GraphQL not limited, above the reserve. */
  private fastLive(): boolean {
    return !this.rateLimited() && !this.budgetPaused() && this.warm();
  }

  /** `s`'s fast cadence (#2867), or null when the fast sweep doesn't cover it — not a transient
   *  open PR, no window stamp (a missing stamp never opens a new restart window), or parked. */
  private fastCadence(s: Session, git: GitState, now: number): number | null {
    if (!this.isTransientSession(s, git)) return null;
    const entry = this.transientSince.get(s.id);
    if (!entry) return null;
    return fastCadenceMs(now - entry.since, ciRunning(git), this.transientMaxMs);
  }

  /** A session the live fast sweep reads on its own cadence (#2867), so the full sweep leaves it
   *  alone. Merge-train sessions keep their full-sweep read. */
  private fastCovers(s: Session): boolean {
    const git = this.cache.get(s.id);
    return s.mergingSince == null && !!git && this.fastCadence(s, git, this.now()) != null;
  }

  /** PR numbers of `slug`'s sessions the scheduled, live fast sweep reads on its own cadence
   *  (#3764) — their CI finishing reaches the snapshot via {@link refetchStale}. */
  fastCoveredPrs(slug: string): Set<number> {
    const out = new Set<number>();
    if (this.fastTimer == null || !this.fastLive()) return out;
    for (const [id, git] of this.cache) {
      if (git.number == null) continue;
      const s = this.store.get(id);
      if (!s || s.status === "archived" || this.resolveForge(s.repoPath)?.slug !== slug) continue;
      if (this.fastCovers(s)) out.add(git.number);
    }
    return out;
  }

  /** Every fast-covered live session of each repo that has at least one due head. Half a tick of
   *  slack keeps the timer from slipping a 30/60 s cadence by one tick. */
  private fastDueSessions(now: number): Session[] {
    const byRepo = new Map<string, Session[]>();
    const dueRepos = new Set<string>();
    for (const [id, git] of this.cache) {
      const s = this.store.get(id);
      if (!s || s.status === "archived") continue; // pruned by the next full tick
      const cadence = this.fastCadence(s, git, now);
      if (cadence == null) continue;
      const repo = this.resolveForge(s.repoPath)?.slug ?? s.repoPath;
      const ss = byRepo.get(repo);
      if (ss) ss.push(s);
      else byRepo.set(repo, [s]);
      const last = this.lastPolledAt.get(id) ?? -Infinity;
      if (now - last >= cadence - this.fastIntervalMs / 2) dueRepos.add(repo);
    }
    return [...byRepo].flatMap(([repo, ss]) => (dueRepos.has(repo) ? ss : []));
  }

  /** Accelerated re-poll of in-flight PRs (cached `state === "open"`) so the list
   *  overview tracks CI running/transition as live as the detail view, without the
   *  120s sweep's lag. Each transient PR runs on {@link fastCadenceMs} (15 s → 30 s → 60 s,
   *  #2867); when any head of a repo is due, every fast-covered head of that repo is read in
   *  the same `prStatusMany` query (~1 point per 20 heads), so a repo's heads stay in phase and
   *  N concurrent CI runs cost about one. Never touches the repo's open-PR snapshot (#2799); a
   *  head the query couldn't answer falls back to `prStatus`. Skipped while GraphQL is limited
   *  (its per-session REST fallback costs a multiple, #2660 — the full sweep still keeps every
   *  session moving) or below the reserve. */
  async fastTick(): Promise<void> {
    // Cadence gates first: skip entirely when limited or not warm, before the activity-aware filter.
    if (!this.fastLive()) return;
    if (this.sweeping) return; // don't overlap (or double-poll behind) the full sweep
    const sessions = this.fastDueSessions(this.now());
    if (sessions.length === 0) return;
    // Flag BEFORE the head lookup so it runs inside the mutual-exclusion window — a
    // concurrent full tick can't interleave.
    this.sweeping = true;
    try {
      // Head lookups only, never the repo snapshot (#2799): ~1 point per 20 heads.
      const pre = await this.prefetchHeads(sessions, new Map(), false);
      for (const s of sessions) {
        if (this.inFlight.has(s.id)) continue; // a targeted pollSession is already covering it
        this.inFlight.add(s.id);
        try {
          await this.withGh(() => this.refresh(s, null, false, pre.get(s.id)));
        } finally {
          this.inFlight.delete(s.id);
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  /** Reject a reused-name terminal PR for `s` via the shared `guardStaleTerminal`.
   *  Applied to every poll result (stored and adopted-live branch alike). */
  private rejectStaleTerminal(s: Session, git: GitState): GitState {
    return guardStaleTerminal(git, (headSha) => this.ownsPr(s, headSha));
  }

  private needsIssueLink(s: Session, git: GitState): boolean {
    return (
      s.issueNumber != null &&
      !isEpicChild(s) &&
      git.state === "open" &&
      git.number != null &&
      !!this.resolveForge(s.repoPath)?.ensureIssueLink &&
      this.issueLinks.get(s.id) !== `${git.number}:${s.issueNumber}`
    );
  }

  private async linkIssue(s: Session, git: GitState, forge: GitForge): Promise<boolean> {
    if (!this.needsIssueLink(s, git)) return true;
    try {
      await forge.ensureIssueLink!(git.number!, s.issueNumber!);
      this.issueLinks.set(s.id, `${git.number}:${s.issueNumber}`);
      return true;
    } catch {
      console.warn(`[pr-poller] ensureIssueLink failed for ${s.id}; retrying next poll`);
      return false;
    }
  }

  /** Poll one session and emit `session:git` if its PR state moved. Shared by
   *  the full sweep (which passes the prefetched per-repo `batch`) and the
   *  targeted `pollSession`/`fastTick` paths (no batch → per-session). The
   *  post-processing (handoff / transient stamp / change-emit) is shared; only
   *  raw-status resolution differs (`statusFromBatch` vs `statusPerSession`). */
  private async refresh(
    s: Session,
    batch?: PrBatch | null,
    recheckNone = false,
    pre?: Prefetched,
    options: PollOptions = {},
  ): Promise<void> {
    const forge = s.branch ? this.resolveForge(s.repoPath) : null;
    if (!forge || !s.branch) return; // no PR possible — leave uncached
    const fresh = this.freshPrefetch(s.id, pre);
    this.lastPolledAt.set(s.id, this.now());
    const me = (await forge.currentUser?.()) ?? null;
    const prev = this.cache.get(s.id);
    const fpKey = this.repoFreshness?.(s.repoPath);
    const provenance = this.readProvenance(forge);
    const currentBatch = currentPrBatch(batch, provenance);
    const prefetched = fresh && fresh.revision === provenance.revision ? fresh.status : undefined;
    const raw = await this.rawStatus(s, forge, prev, currentBatch, recheckNone, prefetched);
    await this.confirmResearchReport(
      s,
      forge,
      raw,
      prev,
      currentPrBatch(options.researchBatch ?? batch, provenance),
      Boolean(options.forceResearchReport),
    ).catch(() => {
      // best-effort: the normal PR status and next sweep still run.
    });
    if (raw === null) return; // transient gh failure → keep last cached value
    if (!currentBatch) {
      this.directReadAt.set(s.id, this.now());
      this.snapshotSvc?.noteHeadRead(forge, s.branch, raw);
    }
    if (provenance.revision !== this.readProvenance(forge).revision) return;

    const linked = await this.linkIssue(s, raw, forge);

    // Learn how long each green job usually takes on this repo, then stamp that on every job so
    // the status panel can tell "still within the usual time" from "unusually long".
    this.store.recordCiJobDurations(s.repoPath, raw.jobs);
    const typed = withTypicalDurations(raw, this.store.typicalCiJobDurations(s.repoPath));
    // Who's up (open+green): computed from .shepherd/roles.json + the operator's
    // login, so the herd can show "waiting on scoop" instead of "your turn".
    // After annotateHandoff: the start-failure overlay needs the `noCi` it stamps.
    const stamped = await this.stampCiStartup(
      s,
      forge,
      annotateHandoff(typed, s.repoPath, me, prev),
    );
    const git = withIssueUrl(await this.stampMergeQueue(s, forge, stamped, prev), forge, s);
    if (provenance.revision !== this.readProvenance(forge).revision) return; // moved during the queue read
    this.trackTransient(s.id, git);
    if (gitStateChanged(prev, git) && this.set(s.id, git)) {
      this.onChange(s.id, git);
    }
    if (linked) this.rememberSessionRead(s, forge, fpKey, provenance, currentBatch?.at);
  }

  /** Raw status for {@link refresh}: from the current batch when one applies, else per session,
   *  with stale terminal reads guarded. null = transient `gh` failure. */
  private async rawStatus(
    s: Session,
    forge: GitForge,
    prev: GitState | undefined,
    currentBatch: PrBatch | null,
    recheckNone: boolean,
    prefetched: PrStatus | undefined,
  ): Promise<GitState | null> {
    const marked = s.mergingSince != null;
    const markedNumber = s.mergingPrNumber ?? null;
    const guard = (raw: GitState): GitState =>
      trustsTerminal(prev, raw, marked, markedNumber, s.createdAt)
        ? raw
        : this.rejectStaleTerminal(s, raw);
    return currentBatch
      ? this.statusFromBatch(
          s,
          forge,
          currentBatch.statuses,
          prev,
          marked,
          recheckNone,
          guard,
          prefetched,
        )
      : this.statusPerSession(s, forge, guard, prefetched);
  }

  /** `pre`, unless a poll of `id` started at or after it — a turn-end pollSession queued on
   *  withGh saw newer state than the prefetch did, so read live rather than roll it back. Read
   *  before `refresh` stamps its own poll. */
  private freshPrefetch(id: string, pre: Prefetched | undefined): Prefetched | undefined {
    return pre && (this.lastPolledAt.get(id) ?? -Infinity) < pre.at ? pre : undefined;
  }

  /** #3831: a CI run that failed before creating any job, made visible (see ci-startup-failure). */
  private stampCiStartup(s: Session, forge: GitForge, git: GitState): Promise<GitState> {
    return this.ciStartup ? this.ciStartup.stamp(s.id, git, forge) : Promise.resolve(git);
  }

  /** `base`'s merge queue, cached per (repo, base). A failed read is "unknown". */
  private cachedQueue(repoPath: string, forge: GitForge, base: string): Promise<QueueRead> {
    const key = `${repoPath}\0${base}`;
    const hit = this.queueCache.get(key);
    if (hit && this.now() - hit.at < MERGE_QUEUE_TTL_MS) return hit.read;
    const read = forge.mergeQueueEntries!(base).then(
      (queue): QueueRead => {
        this.queueExists.set(key, queue !== null);
        return queue;
      },
      (err: unknown): QueueRead => {
        console.warn(`[pr-poller] merge-queue read for ${base} failed; keeping last value:`, err);
        return "unknown";
      },
    );
    this.queueCache.set(key, { read, at: this.now() });
    return read;
  }

  /** Stamp `inMergeQueue` on an open PR from its base's merge queue, so a queued session leaves
   *  "Your turn". An unreadable queue keeps the previous stamp rather than flicker; a PR Shepherd
   *  enqueued on this head counts as queued through the grace. */
  private async stampMergeQueue(
    s: Session,
    forge: GitForge,
    git: GitState,
    prev: GitState | undefined,
  ): Promise<GitState> {
    const rest: GitState = { ...git };
    delete rest.inMergeQueue;
    if (git.state !== "open" || !git.number || !git.baseRefName || !forge.mergeQueueEntries)
      return rest;
    const queue = await this.cachedQueue(s.repoPath, forge, git.baseRefName);
    // After the await: an enqueue noted while this read was in flight must still count.
    const queued =
      this.liveEnqueueMark(s.id, git) ||
      (queue === "unknown"
        ? !!prev?.inMergeQueue && prev.number === git.number && prev.headSha === git.headSha
        : Array.isArray(queue) && queue.includes(git.number));
    return queued ? { ...rest, inMergeQueue: true } : rest;
  }

  /** Is `id`'s enqueue mark for this open PR and head, inside the grace? Drops a mark that isn't. */
  private liveEnqueueMark(id: string, git: GitState): boolean {
    const mark = this.enqueuedMarks.get(id);
    if (!mark) return false;
    const live =
      git.state === "open" &&
      mark.number === git.number &&
      mark.head === git.headSha &&
      this.now() - mark.at < ENQUEUE_GRACE_MS;
    if (!live) this.enqueuedMarks.delete(id);
    return live;
  }

  noteEnqueued(id: string, headSha?: string | null): void {
    const git = this.cache.get(id);
    const s = this.store.get(id);
    if (!s || git?.state !== "open" || !git.number || !headSha || git.headSha !== headSha) return;
    this.enqueuedMarks.set(id, { number: git.number, head: headSha, at: this.now() });
    // The next read must be fresh: a cached pre-enqueue read would clear the stamp after the grace.
    if (git.baseRefName) this.queueCache.delete(`${s.repoPath}\0${git.baseRefName}`);
    if (git.inMergeQueue) return;
    const queued: GitState = { ...git, inMergeQueue: true };
    if (this.set(id, queued)) this.onChange(id, queued);
  }

  private readProvenance(forge: GitForge): ReadProvenance {
    if (forge.kind !== "github" || !forge.slug || !this.readCache)
      return { contentKey: null, revision: undefined };
    return {
      contentKey: this.readCache.contentKey("prs", forge.slug),
      revision: this.readCache.revision(forge.slug),
    };
  }

  private rememberSessionRead(
    s: Session,
    forge: GitForge,
    fpKey: string | null | undefined,
    provenance: ReadProvenance,
    at?: number,
  ): void {
    if (
      fpKey == null ||
      !this.cache.has(s.id) ||
      provenance.revision !== this.readProvenance(forge).revision
    )
      return;
    this.freshnessBySession.set(s.id, fpKey);
    if (forge.kind === "github" && forge.slug && s.branch)
      this.readCache?.put("session", forge.slug, provenance.contentKey, s.branch, s.id, at);
  }

  /** Per-session raw status — TODAY'S logic verbatim (the no-batch fallback).
   *  Returns null on a transient `gh` throw ("keep last cached value"). */
  private async statusPerSession(
    s: Session,
    forge: GitForge,
    guard: (raw: GitState) => GitState,
    prefetched?: PrStatus,
  ): Promise<GitState | null> {
    let git: GitState;
    try {
      git = guard({ kind: forge.kind, ...(prefetched ?? (await forge.prStatus(s.branch!))) });
    } catch {
      return null;
    }
    // No PR for the stored branch — the agent may have renamed the worktree's
    // branch out from under us. Adopt the live branch and retry against it. The
    // adopted branch is just as susceptible to a reused-name terminal hit, so run
    // the same ownership guard over its status too.
    if (git.state === "none") {
      const live = await this.reconcileBranch(s);
      if (live) {
        try {
          git = guard({ kind: forge.kind, ...(await forge.prStatus(live)) });
        } catch {
          return null;
        }
      }
    }
    return git;
  }

  /** Raw status from the per-repo open-PR batch. A batch hit is the live open PR.
   *  On a miss: confirm a terminal/none via per-session `prStatus` only when
   *  bounded (`marked || prev == null || prev.state !== "none" || recheckNone`);
   *  then `reconcileBranch` every sweep (local git) and look the renamed branch up
   *  in the batch first (no GraphQL) so an open-rename is adopted at the normal
   *  sweep cadence; finally synthesize a definitive `none`. */
  private async statusFromBatch(
    s: Session,
    forge: GitForge,
    batch: Map<string, PrStatus>,
    prev: GitState | undefined,
    marked: boolean,
    recheckNone: boolean,
    guard: (raw: GitState) => GitState,
    prefetched?: PrStatus,
  ): Promise<GitState | null> {
    const hit = batch.get(s.branch!);
    if (hit) return guard({ kind: forge.kind, ...hit });

    const needsConfirm = marked || prev == null || prev.state !== "none" || recheckNone;
    const noneGit = (): GitState => ({
      kind: forge.kind,
      state: "none",
      checks: "none",
      deployConfigured: !!forge.deployWorkflow,
    });

    let git: GitState | null = null;
    if (needsConfirm) {
      try {
        git = guard({ kind: forge.kind, ...(prefetched ?? (await forge.prStatus(s.branch!))) });
      } catch {
        return null;
      }
    }

    if (git != null && git.state !== "none") return git;

    const live = await this.reconcileBranch(s);
    if (!live || live === s.branch) return git ?? noneGit();

    const liveHit = batch.get(live);
    if (liveHit) return guard({ kind: forge.kind, ...liveHit });

    if (!needsConfirm) return git ?? noneGit();

    try {
      return guard({ kind: forge.kind, ...(await forge.prStatus(live)) });
    } catch {
      return null;
    }
  }

  /** Maintain the transient-window stamp for `id` from its latest observed `git`,
   *  regardless of whether visible state changed. A non-transient state clears the
   *  stamp; a headSha change (new push) resets the window; the same headSha keeps the
   *  original `since` so the time-bound in `fastTick` measures from the first
   *  transient observation. Extracted from `refresh` to keep that method's branch
   *  count under the complexity gate. */
  private trackTransient(id: string, git: GitState): void {
    if (!this.isTransientOpen(git)) {
      if (this.transientSince.delete(id)) this.persistTransient(id);
      return;
    }
    const entry = this.transientSince.get(id);
    if (!entry || entry.headSha !== git.headSha || entry.number !== git.number) {
      const next = { since: this.now(), number: git.number, headSha: git.headSha };
      this.transientSince.set(id, next);
      this.persistTransient(id, next);
    }
  }

  /**
   * Targeted poll triggered by an external signal — chiefly an agent finishing
   * a turn, which is when it has most likely just run `gh pr create`. Surfaces
   * the PR badge within seconds instead of waiting up to `intervalMs` for the
   * next full sweep. Debounced per session (so a burst of status flips makes at
   * most one `gh` call); de-duped per session via `inFlight`, and serialized
   * behind any in-flight sweep through `withGh` so it never runs `gh`
   * concurrently with one (queued, not dropped).
   */
  pollSession(id: string): void {
    const pending = this.debounce.get(id);
    if (pending) clearTimeout(pending);
    this.debounce.set(
      id,
      setTimeout(() => {
        this.debounce.delete(id);
        void this.refreshOne(id);
      }, this.pollDelayMs),
    );
  }

  /**
   * Awaitable, undebounced poll for a caller that must act on FRESH PR state (autopilot's
   * open-a-PR re-check). Deliberately NOT de-duped on `inFlight`: a poll already in flight may
   * have started before the agent's `gh pr create`, so its answer can be stale. `withGh`
   * serializes it behind that poll, and the change-gated set/emit makes the repeat harmless.
   * Supersedes a pending debounced `pollSession` for the same session.
   */
  async pollNow(id: string, options?: Pick<PollOptions, "forceResearchReport">): Promise<void> {
    const pending = this.debounce.get(id);
    if (pending) {
      clearTimeout(pending);
      this.debounce.delete(id);
    }
    await withGhCaller(SESSION_CALLER, () =>
      this.withGh(async () => {
        const s = this.store.get(id);
        if (s && s.status !== "archived")
          await this.refresh(s, undefined, false, undefined, options);
      }),
    );
  }

  private async refreshOne(id: string): Promise<void> {
    if (this.inFlight.has(id)) return;
    const s = this.store.get(id);
    if (!s || s.status === "archived") return; // gone → the next tick prunes it
    this.inFlight.add(id);
    try {
      await withGhCaller(SESSION_CALLER, () => this.withGh(() => this.refresh(s)));
    } finally {
      this.inFlight.delete(id);
    }
  }

  snapshot(): Record<string, GitState> {
    return Object.fromEntries(this.cache);
  }
  get(id: string): GitState | undefined {
    return this.cache.get(id);
  }
  set(id: string, git: GitState): boolean {
    this.forgetFreshness(id);
    if (!this.store.putSessionGitCache(id, git)) {
      this.cache.delete(id);
      this.issueLinks.delete(id);
      this.transientSince.delete(id);
      this.persistTransient(id);
      return false;
    }
    this.cache.set(id, git);
    this.trackTransient(id, git);
    return true;
  }
  drop(id: string): void {
    this.researchAttempts.delete(id);
    this.enqueuedMarks.delete(id);
    this.forgetFreshness(id);
    this.lastPolledAt.delete(id);
    this.directReadAt.delete(id);
    this.store.deleteSessionGitCache(id);
    this.cache.delete(id);
    this.issueLinks.delete(id);
    this.transientSince.delete(id);
    this.persistTransient(id);
  }

  private forgetFreshness(id: string): void {
    this.freshnessBySession.delete(id);
    if (!this.readCache) return;
    const s = this.store.get(id);
    const forge = s ? this.resolveForge(s.repoPath) : null;
    if (forge?.kind === "github" && forge.slug) this.readCache.delete("session", forge.slug, id);
  }

  start(): void {
    this.timer = setInterval(
      () => void withGhCaller("pr-poller:full", () => this.tick()),
      this.intervalMs,
    );
    this.fastTimer = setInterval(
      () => void withGhCaller("pr-poller:fast", () => this.fastTick()),
      this.fastIntervalMs,
    );
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.fastTimer) clearInterval(this.fastTimer);
    this.timer = this.fastTimer = null;
    for (const t of this.debounce.values()) clearTimeout(t);
    this.debounce.clear();
  }
}
