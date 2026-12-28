import type { RepoLeitrechnerService } from "./repo-leitrechner";
import { admitRoleCapacity } from "./codex-capacity";
/**
 * Standalone repo-level PR critic (issue #596). Reviews ANY open, CI-green, human/agent-authored
 * PR in a repo whose `criticAllPrs` flag is ON — DECOUPLED from the session lifecycle. Where
 * `ReviewService` (src/review.ts) reacts to a managed session's `session:git` event and reviews
 * that one session's PR, this service ENUMERATES every open PR in the repo on a timer and reviews
 * the ones a session critic would never touch (human PRs, PRs from other agents, fork PRs).
 *
 * It REUSES the pure helpers extracted into ./critic-core (patch-id fingerprint, scope backstop,
 * verdict assembly, usage capture, reap) and mirrors ReviewService's begin/tick/finalize structure
 * — but WITHOUT the session-only machinery: no streak/spawn ceiling, no author-decline notes, no
 * auto-address steer, no critic signal. A session-less PR has no agent pane to steer and no task to
 * satisfy, so the loop is just: enumerate → review → post a COMMENT → dedup. Findings are recorded
 * (and re-reviewed on a new push) but never request-changes (a blocking review on a third-party PR
 * under branch protection is too intrusive — see finalize).
 *
 * Dedup is keyed on (repoPath, prNumber) in the `pr_reviews` table (NOT the session-keyed
 * `reviews` table) via the store's getPrReview/putPrReview/bumpPrReviewHead accessors. The
 * patch-id churn/revert set mirrors ReviewService's clean-resets-[] / findings-appends logic so an
 * identical-diff rebase is skipped and a revert-to-an-earlier-buggy-diff is re-reviewed.
 */
import type { SessionStore } from "./store";
import type { HerdrDriver } from "./herdr";
import type { WorktreeMgr } from "./worktree";
import type { GitForge, PrReviewMeta, PullRequest } from "./forge/types";
import type { OpenPrSnapshotService } from "./open-pr-snapshot";
import { CRITIC_REVIEW_MARKER } from "./forge/types";
import { randomUUID } from "node:crypto";
import { buildTransientAgentArgv } from "./transient-agent-argv";
import { CODEX_ROLE_OUTPUT_SCHEMAS } from "./codex-role-output-schema";
import type { RoleEnvironment } from "./default-model";
import { isEpicChild, isEpicIntegrationBranch } from "./epic-branch";
import { checksCleared, repoHasNoCiCached } from "./checks-gate";
import { apiKeyFailClosed } from "./spawn-auth";
import type { SessionUsage } from "./usage";
import { readReviewerSpawnUsage } from "./reviewer-usage";
import {
  prReviewPrompt,
  defaultReadVerdict,
  defaultComputePatchId,
  defaultCollectBaseDelta,
  defaultReadReviewPolicy,
  buildVerdictCore,
  shouldSkipForPatchId,
  captureUsage,
  reapRun,
  VERDICT_FILE,
  VERDICT_BODY_FILE,
  type RawVerdict,
  type EpicContext,
  type LandingContext,
} from "./critic-core";
import { scrubStaleVerdictArtifacts } from "./codex-last-message";
import type { VerdictRead } from "./json-tolerant";
import { reapTransientByLabel } from "./transient-tab-reaper";
import {
  resolveAuxPatch,
  assembleAuxSpawn,
  resolveBackend,
  type MembraneSeams,
} from "./spawn-membrane";
import { spawnBudget } from "./spawn-budget";
import { redactSecretText } from "./redact";
import { fitAssembledPrompt, describeClamps } from "./prompt-fit";

/** One PR critic run between its spawn (begin) and its verdict (finalize). Carries everything
 *  finalize needs without re-querying — mirrors ReviewService's InFlight, minus the streak/note
 *  fields (a session-less critic has neither). */
interface InFlight {
  repoPath: string;
  prNumber: number;
  branch: string; // head branch name (carried for logging; live state is re-fetched number-keyed)
  headSha: string;
  patchId: string; // fingerprint of this run's reviewed diff; persisted for rebase-skip
  baseSha: string | null; // concrete base the critic diffs against (== the fingerprint's base); null = total git failure
  files: string[]; // repo-relative paths in `git diff baseSha...HEAD`; drives the buildVerdict scope backstop
  worktreePath: string;
  terminalId: string;
  criticSessionId: string; // the critic's claude session id → locates its transcript for usage capture
  startedAt: number;
  priorReviewedPatchIds: string[]; // churn/revert dedup set carried in from the prior pr_reviews row
  finalizing?: boolean;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_CONCURRENCY = 2;

export interface StandalonePrCriticDeps extends MembraneSeams {
  leitrechner?: Pick<RepoLeitrechnerService, "refresh" | "status">;
  store: Pick<
    SessionStore,
    | "getRepoConfig"
    | "getPrReview"
    | "putPrReview"
    | "bumpPrReviewHead"
    | "setReviewerSpawnProviderSessionId"
    | "listReviewerSpawns"
    | "recordReviewerSpawn"
    | "completeReviewerSpawn"
    | "listEpicCompleted"
    | "getEpicParentByBranch"
    | "getEpicIntegrationBranch"
  >;
  herdr: Pick<HerdrDriver, "start" | "stop" | "listAsync" | "tabsAsync" | "closeTab">;
  worktree: Pick<WorktreeMgr, "createDetached" | "remove" | "gitCommonDir">;
  resolveForge: (repoPath: string) => GitForge | null;
  openPrSnapshot: Pick<OpenPrSnapshotService, "get">;
  /** Candidate repos to consider each sweep. The sweep itself filters to those with
   *  `criticAllPrs` ON (read live, so a toggle takes effect on the next sweep). */
  repos: () => string[];
  /**
   * Head branch names currently owned by a LIVE session, per repo. Called at the TOP of every
   * sweep (rebuilt fresh from live sessions) and injected as a thunk — NEVER cached on the
   * instance — so a session that starts/ends between sweeps is reflected immediately. Used to
   * skip a PR the session critic already owns (only when that repo's `criticEnabled` is on; with
   * it off, the standalone critic is the ONLY reviewer and must cover those PRs too).
   */
  managedBranches: (repoPath: string) => Set<string>;
  /**
   * #3957: PR numbers, per repo, of the leading epic's children on another machine that wait for
   * this host's verdict on their head (`DrainService.remoteChildReviewPrs`). The drain lands those
   * PRs, so they are reviewed here even with `criticAllPrs` OFF — like the epic landing PR. Read
   * fresh each sweep. Absent: none.
   */
  remoteEpicChildPrs?: (repoPath: string) => ReadonlySet<number>;
  // optional environment thunk for the critic (CLI + model, read per spawn → live settings)
  env?: () => RoleEnvironment;
  now?: () => number;
  timeoutMs?: number; // give up waiting on the verdict file (default 10m)
  /** Global in-flight cap across ALL repos (inFlight + starting). Default 2. */
  concurrency?: number;
  /** Deferral/skip logging. Default console.log/console.warn. */
  log?: (msg: string) => void;
  /** Injectable verdict reader (default: read VERDICT_FILE from the worktree). */
  readVerdict?: (worktreePath: string, spawnSessionId?: string) => VerdictRead<RawVerdict>;
  /** Injectable diff fingerprint (default: real `git patch-id`). See ReviewService for the
   *  patchId/baseSha/files contract — identical here. */
  computePatchId?: (
    worktreePath: string,
    base: string,
    repoPath?: string,
  ) => Promise<{ patchId: string | null; baseSha: string | null; files: string[] }>;
  /** Injectable collector of an epic child's missing sibling work (default: real read-only git).
   *  Same contract as ReviewService — see critic-core's defaultCollectBaseDelta. */
  collectBaseDelta?: typeof defaultCollectBaseDelta;
  /** Injectable reader of a finished reviewer's token totals (default: readSessionUsage). */
  readUsage?: (worktreePath: string, criticSessionId: string) => Promise<SessionUsage | null>;
  /** Injectable reader for the repo's `REVIEW.md` review policy (#2154; default reads it from the
   *  BASE COMMIT via read-only git). Same contract as ReviewService — and the base-object read
   *  matters MOST here, where the PR can come from a fork nobody vetted. */
  readReviewPolicy?: typeof defaultReadReviewPolicy;
}

export class StandalonePrCriticService {
  // Runs recorded once the agent spawns. Keyed by `${repoPath}\0${prNumber}`.
  private inFlight = new Map<string, InFlight>();
  // Claimed SYNCHRONOUSLY at the top of begin(), BEFORE its awaits (prReviewMeta fetch / pull-ref
  // fetch / createDetached), cleared in a finally. This is the ONLY thing stopping the next 60s
  // sweep from re-selecting an in-flight PR: its pr_reviews row isn't written until finalize,
  // minutes later. Same role as ReviewService.starting. Keyed identically to inFlight.
  private starting = new Set<string>();
  // `key@headSha` of fork PRs already logged as refused for lack of a sandbox backend, so a
  // refusal that repeats every sweep logs once per head.
  private unsandboxedForkLogged = new Set<string>();
  // Rotating offset for round-robin repo fairness: advanced each sweep so one busy repo (whose
  // candidates keep filling the concurrency cap) can't perpetually starve the others.
  private rrOffset = 0;
  private now: () => number;
  private timeoutMs: number;
  private concurrency: number;
  private log: (msg: string) => void;
  private readVerdict: (worktreePath: string, spawnSessionId?: string) => VerdictRead<RawVerdict>;
  private computePatchId: StandalonePrCriticDeps["computePatchId"] & {};
  private collectBaseDelta: typeof defaultCollectBaseDelta;
  private readUsage: (
    worktreePath: string,
    criticSessionId: string,
  ) => Promise<SessionUsage | null>;
  private readReviewPolicy: typeof defaultReadReviewPolicy;

  constructor(private deps: StandalonePrCriticDeps) {
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.concurrency = deps.concurrency ?? DEFAULT_CONCURRENCY;
    this.log = deps.log ?? ((msg) => console.log(msg));
    this.readVerdict = deps.readVerdict ?? defaultReadVerdict;
    this.computePatchId = deps.computePatchId ?? defaultComputePatchId;
    this.collectBaseDelta = deps.collectBaseDelta ?? defaultCollectBaseDelta;
    this.readUsage = deps.readUsage ?? ((cwd, id) => readReviewerSpawnUsage(deps.store, cwd, id));
    this.readReviewPolicy = deps.readReviewPolicy ?? defaultReadReviewPolicy;
  }

  private key(repoPath: string, prNumber: number): string {
    // NUL separator — can't appear in a path or a number, so the key is unambiguous.
    return `${repoPath}\0${prNumber}`;
  }

  /** True while the global in-flight cap has room for one more spawn. Counts BOTH the recorded
   *  runs (inFlight) and the mid-spawn claims (starting) so a sweep can't over-commit across its
   *  own `await begin()` calls. */
  private underCap(): boolean {
    return this.inFlight.size + this.starting.size < this.concurrency;
  }

  /**
   * The 60s enumeration. For each swept repo (round-robin), list its open PRs, filter to the
   * session-less ones worth reviewing, and spawn a critic for as many as the global concurrency
   * cap allows — deferring (and logging) the rest to the next sweep.
   *
   * The swept set is the UNION of (a) repos with `criticAllPrs` ON and (b) repos with a pending
   * epic LANDING PR (Stage B, #635). An epic completion opens an aggregate PR off the epic
   * integration branch; the operator wants the critic to review THAT PR even when the repo never
   * opted into all-PR review — so (b) is added unconditionally. We must union at the SWEEP level,
   * not just in eligible(): if no repo has criticAllPrs, an eligible()-only widening would never
   * run because sweep() early-returns here before ever calling sweepRepo. eligible() then carves
   * the (b)-only repos down to JUST the landing PR (head == the integration branch).
   */
  async sweep(): Promise<void> {
    for (const repo of this.deps.repos()) await this.deps.leitrechner?.refresh(repo);
    const flagged = this.deps
      .repos()
      .filter(
        (r) =>
          this.deps.store.getRepoConfig(r).criticAllPrs &&
          this.deps.leitrechner?.status(r).allowed !== false,
      );
    // A reviewable landing PR is a non-dismissed epic_completed row that is still open
    // (landingState === "open") — a merged landing PR is no longer reviewable, so it drops out of
    // the union. listEpicCompleted() already filters out dismissed rows. No-arg = every repo. The
    // set is small (one row per in-flight epic) so scanning it each sweep is cheap.
    const epicRepos = this.deps.store
      .listEpicCompleted()
      .filter((r) => r.landingState === "open" && r.landingPrNumber != null)
      .map((r) => r.repoPath);
    // #3957: a repo whose drain waits for a verdict on a remote epic child's PR.
    const remoteRepos = this.deps
      .repos()
      .filter((r) => (this.deps.remoteEpicChildPrs?.(r).size ?? 0) > 0);
    const enabled = [...new Set([...flagged, ...epicRepos, ...remoteRepos])];
    if (enabled.length === 0) return;
    // Round-robin: rotate the start index each sweep so a repo that keeps saturating the cap can't
    // perpetually starve later repos. Advance regardless of how far we got this sweep.
    const order = this.rotate(enabled);
    this.rrOffset = (this.rrOffset + 1) % Math.max(1, enabled.length);
    for (const repoPath of order) {
      if (!this.underCap()) {
        // Cap already full from an earlier repo this sweep — everything here is deferred.
        this.log(
          `[pr-critic] concurrency cap full; deferring all PRs in ${repoPath} to next sweep`,
        );
        continue;
      }
      await this.sweepRepo(repoPath);
    }
  }

  /** Rotate `repos` by the current round-robin offset (a no-mutation copy). */
  private rotate(repos: string[]): string[] {
    const n = repos.length;
    const off = ((this.rrOffset % n) + n) % n;
    return [...repos.slice(off), ...repos.slice(0, off)];
  }

  /** Enumerate + filter + spawn for ONE repo. Split out of sweep() so the per-repo filter
   *  reasoning isn't tangled with the cross-repo round-robin. */
  private async sweepRepo(repoPath: string): Promise<void> {
    await this.deps.leitrechner?.refresh(repoPath);
    const forge = this.deps.resolveForge(repoPath);
    if (!forge) return; // no forge → can't enumerate
    // Fresh, top-of-sweep snapshot of session-owned branches (NEVER cached — a session may have
    // started/ended since the last sweep). criticEnabled gates whether we defer to the session
    // critic at all: with it OFF, the standalone critic is the sole reviewer and must cover
    // session-managed PRs too (the coverage-hole the criticAllPrs flag closes).
    const managed = this.deps.managedBranches(repoPath);
    const cfg = this.deps.store.getRepoConfig(repoPath);
    const criticEnabled = cfg.criticEnabled;
    // criticAllPrs threaded into eligible() (alongside criticEnabled) so it can tell the two ways a
    // repo lands in the swept set apart: flag ON → review every eligible PR (old behavior); flag OFF
    // → this repo is here ONLY for its epic landing PR, so eligible() restricts to that one PR.
    const criticAllPrs = cfg.criticAllPrs;
    // Resolve no-CI status ONCE per repo per sweep (not per candidate PR): a GitHub repo with zero
    // workflows has no CI to wait on, so its PRs' terminal checks:"none" is reviewable.
    const noCi = repoHasNoCiCached(forge.kind, repoPath);

    let prs: PullRequest[];
    try {
      const snapshot = await this.deps.openPrSnapshot.get(forge, { background: true });
      if (!snapshot && forge.listOpenPrSnapshot) throw new Error("open-PR snapshot unavailable");
      prs = snapshot?.prs ?? (await forge.listPullRequests());
    } catch (err) {
      this.log(`[pr-critic] open-PR listing failed for ${repoPath}: ${String(err)}`);
      return;
    }

    let candidates = prs.filter((pr) =>
      this.eligible(repoPath, pr, managed, criticEnabled, criticAllPrs),
    );
    // CI transitions don't change the PR fingerprint. Derive a watch-list AFTER the other
    // eligibility gates; copy live rollups onto candidate rows without mutating the shared cache.
    const watchedHeads = new Set(candidates.map((pr) => pr.headSha!));
    if (watchedHeads.size > 0 && forge.listCommitChecks) {
      let checks = new Map<string, PullRequest["checks"]>();
      try {
        checks = await forge.listCommitChecks([...watchedHeads]);
      } catch (err) {
        this.log(`[pr-critic] CI watch failed for ${repoPath}: ${String(err)}`);
      }
      candidates = candidates.map((pr) =>
        watchedHeads.has(pr.headSha!)
          ? { ...pr, checks: checks.get(pr.headSha!) ?? "pending" }
          : pr,
      );
    }
    candidates = candidates.filter((pr) => checksCleared(pr.checks, noCi));
    let deferred = 0;
    for (const pr of candidates) {
      // Another sweep can claim or finish this head while the live CI probe is awaiting.
      if (!this.eligible(repoPath, pr, managed, criticEnabled, criticAllPrs)) continue;
      if (!this.underCap()) {
        deferred++;
        continue;
      }
      await this.begin(repoPath, pr, forge);
    }
    if (deferred > 0) {
      // No silent cap: surface how many eligible PRs are waiting on a free slot next sweep.
      this.log(`[pr-critic] concurrency cap reached for ${repoPath}; deferred ${deferred} PR(s)`);
    }
  }

  /** Whether an enumerated PR is a session-less, never-yet-reviewed-at-this-head candidate.
   *  The live CI gate runs after this filter. Drops drafts,
   *  bots, session-owned PRs (when the session critic is on), in-flight/mid-spawn
   *  runs, and already-reviewed heads. A host that didn't supply headSha/headRefName is skipped +
   *  logged (we can't dedup or detach without them). */
  private eligible(
    repoPath: string,
    pr: PullRequest,
    managed: Set<string>,
    criticEnabled: boolean,
    criticAllPrs: boolean,
  ): boolean {
    if (!this.repoStartAllowed(repoPath, pr)) return false;
    if (pr.isDraft) return false;
    if (pr.kind !== "regular") return false; // Dependabot / release-please bots — not for the critic
    if (!pr.headSha || !pr.headRefName) {
      this.log(`[pr-critic] ${repoPath}#${pr.number} missing headSha/headRefName — skipping`);
      return false;
    }
    // Stage B (#635): a repo without criticAllPrs is swept ONLY because it has an epic landing PR.
    // Review ONLY that PR (head == the epic integration branch) — a child PR's head is its own task
    // branch (base=integration), so isEpicIntegrationBranch(head) is false and it stays excluded.
    // With criticAllPrs ON this carve-out is inert (every regular PR is in scope as before).
    // #3957: the same carve-out for a remote epic child's PR the drain asked a verdict for.
    if (
      !criticAllPrs &&
      !isEpicIntegrationBranch(pr.headRefName) &&
      !this.deps.remoteEpicChildPrs?.(repoPath).has(pr.number)
    )
      return false;
    // The session critic already owns this branch — only defer to it when it's actually running
    // (criticEnabled). With the session critic off, we are the sole reviewer and must cover it.
    // A PR from another repository only shares the branch name; no session covers it.
    if (criticEnabled && !pr.foreignHead && managed.has(pr.headRefName)) return false;
    const key = this.key(repoPath, pr.number);
    if (this.inFlight.has(key) || this.starting.has(key)) return false; // already running / mid-spawn
    // Already reviewed at this exact head — the per-head dedup (a new push moves headSha and
    // re-arms review; the patch-id skip in begin() then handles pure rebases of that new head).
    if (this.deps.store.getPrReview(repoPath, pr.number)?.headSha === pr.headSha) return false;
    return true;
  }

  /**
   * Epic LANDING context (issue #1761): non-null iff this PR is the aggregate landing PR of an epic
   * still draining. Detected off the authoritative `epic_completed` row — a PR whose number matches
   * an OPEN landing row — NOT a branch-name heuristic, so it can't misfire on a hand-opened
   * `epic/*`→main PR outside the epic flow, and it yields the child count for the prompt. Works
   * whether the repo is swept via `criticAllPrs` ON or purely for its landing PR (Stage B). Returns
   * null (→ today's whole-diff behavior) when there is no matching open landing row.
   */
  private resolveLandingContext(repoPath: string, pr: PullRequest): LandingContext | null {
    const row = this.deps.store
      .listEpicCompleted(repoPath)
      .find((r) => r.landingPrNumber === pr.number && r.landingState === "open");
    if (!row) return null;
    // childCount drives the prompt's "(N child PRs)" parenthetical; an unparseable childrenJson
    // degrades to 0, and landingBlock then OMITS the count rather than emitting a false "0 child".
    let childCount = 0;
    try {
      const parsed = JSON.parse(row.childrenJson) as unknown;
      if (Array.isArray(parsed)) childCount = parsed.length;
    } catch {
      childCount = 0;
    }
    return { integrationBranch: pr.headRefName!, childCount };
  }

  /** Audit N10: a fork PR is untrusted input, and with no sandbox backend its critic would run
   *  unconfined with the operator's real HOME (gh token, gitconfig). Refuse it; same-repo PRs
   *  still review unconfined, as every other reviewer role does on such a host. */
  private refuseUnsandboxedFork(
    repoPath: string,
    pr: PullRequest,
    meta: PrReviewMeta,
    key: string,
  ): boolean {
    if (!meta.isCrossRepository || resolveBackend(this.deps) !== null) return false;
    const logKey = `${key}@${pr.headSha}`;
    if (!this.unsandboxedForkLogged.has(logKey)) {
      this.unsandboxedForkLogged.add(logKey);
      this.log(
        `[pr-critic] ${repoPath}#${pr.number}: fork PR not reviewed — no sandbox backend to confine its critic`,
      );
    }
    return true;
  }

  private async admittedMetadata(
    repoPath: string,
    pr: PullRequest,
    forge: GitForge,
    key: string,
  ): Promise<PrReviewMeta | null> {
    if (
      !(await admitRoleCapacity(this.deps, {
        owner: "standalone",
        key: `standalone:${key}`,
        target: repoPath,
        fingerprint: pr.headSha ?? undefined,
      }))
    )
      return null;
    // Number-keyed metadata (body/base/fork/state) — number-keyed so a recurring or fork head
    // branch name can't resolve a different PR (unlike branch-keyed prStatus).
    const meta = forge.prReviewMeta ? await forge.prReviewMeta(pr.number) : null;
    if (!meta) {
      // Host without a PR-view API, or the PR is gone/unreadable → can't review without
      // body/base. Skip (the pr_reviews row stays absent, so a later sweep retries).
      this.log(`[pr-critic] ${repoPath}#${pr.number}: no PR metadata available — skipping`);
      return null;
    }
    if (meta.state !== "open") {
      // Raced to merged/closed since enumeration → don't review (nothing left to gate).
      this.log(`[pr-critic] ${repoPath}#${pr.number} no longer open (${meta.state}) — skipping`);
      return null;
    }
    return meta;
  }

  private repoStartAllowed(repoPath: string, pr: PullRequest): boolean {
    if (this.deps.leitrechner?.status(repoPath).allowed !== false) return true;
    // Only this host's recorded open landing PR is exempt, never an arbitrary epic/* PR.
    return (
      !!pr.headRefName &&
      isEpicIntegrationBranch(pr.headRefName) &&
      this.deps.store
        .listEpicCompleted(repoPath)
        .some(
          (row) =>
            row.landingState === "open" &&
            row.landingPrNumber === pr.number &&
            (!this.deps.store.getEpicIntegrationBranch(repoPath, row.parentIssueNumber) ||
              this.deps.store.getEpicIntegrationBranch(repoPath, row.parentIssueNumber) ===
                pr.headRefName),
        )
    );
  }

  /**
   * Spawn a critic for one eligible PR. Mirrors ReviewService.begin: claim `starting`
   * synchronously, allocate the disposable worktree at the PR head, fingerprint the diff,
   * patch-id-skip if unchanged, build the session-less prompt, spawn, and record the run +
   * its spawn row. The `starting` claim is released in a finally so a failed spawn (fork
   * fetch failure, etc.) frees the slot for the next sweep.
   */
  private async begin(repoPath: string, pr: PullRequest, forge: GitForge): Promise<void> {
    const key = this.key(repoPath, pr.number);
    this.starting.add(key); // claimed SYNCHRONOUSLY, before any await — the next sweep's guard
    try {
      const meta = await this.admittedMetadata(repoPath, pr, forge, key);
      if (!meta) return;
      if (this.refuseUnsandboxedFork(repoPath, pr, meta, key)) return;
      // Fork PR: its head sha lives off-branch on the contributor's fork, not the base origin.
      // GitHub exposes it on the base repo under refs/pull/<n>/head, which createDetached fetches.
      const pullRef = meta.isCrossRepository ? `refs/pull/${pr.number}/head` : undefined;

      let wt;
      try {
        // A unique cwd per launch lets the Codex resolver distinguish a restarted review
        // from the interrupted run at the same head. pullRef lands a fork's head.
        wt = await this.deps.worktree.createDetached(
          repoPath,
          pr.headRefName!,
          pr.headSha!,
          randomUUID(),
          pullRef,
        );
      } catch (err) {
        // A fork whose pull-ref fetch failed (or any worktree failure) → skip; the next sweep
        // retries. The `finally` releases `starting`.
        this.log(`[pr-critic] worktree failed for ${repoPath}#${pr.number}: ${String(err)}`);
        return;
      }

      const {
        patchId: rawPatchId,
        baseSha,
        files,
      } = await this.computePatchId(wt.worktreePath, meta.baseRefName, repoPath);
      const patchId = rawPatchId ?? "";

      const prior = this.deps.store.getPrReview(repoPath, pr.number);
      // Identical diff already reviewed this streak (pure rebase / churn back to a reviewed state)
      // → re-point the dedup row at the new head and skip. shouldSkipForPatchId wants
      // {decision, patchId, reviewedPatchIds}; the pr_reviews row carries exactly those (decision
      // is "" until the first real verdict, which never equals a ReviewDecision → never skips).
      if (
        shouldSkipForPatchId(
          prior
            ? {
                decision: prior.decision === "" ? undefined : prior.decision,
                patchId: prior.patchId,
                reviewedPatchIds: prior.reviewedPatchIds,
              }
            : null,
          patchId,
        )
      ) {
        this.deps.store.bumpPrReviewHead(repoPath, pr.number, pr.headSha!, this.now());
        this.deps.worktree.remove(wt.worktreePath);
        this.log(`[pr-critic] ${repoPath}#${pr.number} unchanged diff (patch-id) — skip re-review`);
        return;
      }

      // Resolve the base for the prompt: the concrete fingerprinted SHA when we have it (so the
      // review diffs the identical base the skip decision used), else the base branch name.
      const diffBase = baseSha ?? meta.baseRefName;
      // Epic child (#1757): this critic reviews child PRs too — whenever `criticAllPrs` is ON (the
      // eligibility carve-out above is then inert) and whenever the session critic is OFF (here it
      // is the SOLE reviewer). Same stale-tree problem: the child was never rebased onto its epic
      // integration base, so merged sibling work is absent from the checked-out tree.
      //
      // Session-less by design, so the identity fact (#2067) is read by head branch: a PR with no
      // Shepherd session (or a legacy one) resolves to null and falls back to the base-branch test
      // inside the predicate — the answer this site gave before the fact existed. A PR from another
      // repository only shares the branch name, so no session's fact applies to it.
      const epic: EpicContext | null = isEpicChild({
        epicParent: pr.foreignHead
          ? null
          : this.deps.store.getEpicParentByBranch(repoPath, pr.headRefName!),
        baseBranch: meta.baseRefName,
      })
        ? {
            base: meta.baseRefName,
            baseSha,
            delta: baseSha ? await this.collectBaseDelta(wt.worktreePath, baseSha, repoPath) : null,
          }
        : null;
      // Epic LANDING PR (#1761): the aggregate landing of a draining epic — head is the integration
      // branch, base is the default branch (so `epic` above is null; the two are mutually exclusive).
      // Reframes the whole-epic sweep toward integration-level defects. Cheap synchronous store read.
      const landing = this.resolveLandingContext(repoPath, pr);
      // Fail-closed guard + membrane-wrapped spawn + spawn-row record live in spawnAndRecord (keeps
      // begin under the cognitive budget). Returns false when nothing spawned (fail-closed / spawn
      // error) — the worktree is reaped inside, so begin just bails.
      await this.spawnAndRecord(repoPath, pr, wt.worktreePath, diffBase, meta.body, key, {
        patchId,
        baseSha,
        files,
        priorReviewedPatchIds: prior?.reviewedPatchIds ?? [],
        epic,
        landing,
      });
    } finally {
      this.starting.delete(key);
    }
  }

  /**
   * Build the membrane-wrapped critic argv and spawn it, recording the in-flight run + spawn row on
   * success. Extracted from begin() so begin stays under the complexity budget. Fail-closed: in
   * api-key mode with no configured key it logs, reaps the worktree, and returns without spawning
   * (never bills the subscription) — mirrors ReviewService.begin. On a spawn error it likewise reaps
   * and returns. The FS membrane matches ReviewService (#601): an isolated worktree gets per-task
   * binds (worktree + git common dir), not the whole repo; wrapArgv degrades to passthrough when no
   * bwrap backend (no behavior change on backend-less hosts), and api-key mode masks the OAuth
   * credential + binds the helper (passthrough carries a credential-less CLAUDE_CONFIG_DIR instead).
   */
  private async spawnAndRecord(
    repoPath: string,
    pr: PullRequest,
    worktreePath: string,
    diffBase: string,
    prBody: string,
    key: string,
    fp: {
      patchId: string;
      baseSha: string | null;
      files: string[];
      priorReviewedPatchIds: string[];
      /** Non-null only when the PR's base is an epic integration branch (#1757). */
      epic?: EpicContext | null;
      /** Non-null only when the PR is the epic's aggregate landing PR (#1761). */
      landing?: LandingContext | null;
    },
  ): Promise<void> {
    const env = this.deps.env?.() ?? { provider: "claude" as const, model: null };
    if (apiKeyFailClosed(env.provider)) {
      this.log(
        `[pr-critic] ${repoPath}#${pr.number} api-key mode enabled but no API key configured — skipping (fail closed, not billing subscription)`,
      );
      this.deps.worktree.remove(worktreePath);
      return;
    }
    // #2154: repo policy from the BASE COMMIT (never the checked-out PR head — this is the site
    // where the head may be a fork nobody vetted). Null ⇒ the composed prompt is unchanged.
    const reviewPolicy = fp.baseSha
      ? await this.readReviewPolicy(worktreePath, fp.baseSha, repoPath)
      : null;
    // ONE pinned id for every argv this spawn builds (#1944): buildTransientAgentArgv falls back to
    // `randomUUID()`, so the budget probe and the clamped rebuild would otherwise each mint their
    // own `--session-id` and the verdict would land where readVerdict never looks.
    const criticSessionId = randomUUID();
    const composePrompt = (body: string, policy: string | null): string =>
      prReviewPrompt(diffBase, pr.title, body, fp.epic ?? null, fp.landing ?? null, {
        reviewPolicy: policy,
      });
    const argvFor = (p: string): string[] =>
      buildTransientAgentArgv("reviewer", {
        provider: env.provider,
        model: env.model,
        effort: env.effort,
        prompt: p,
        // The critic READS the `-o` last-message fallback (per-spawn name for its untrusted checkout).
        captureLastMessage: true,
        outputSchemaFile: CODEX_ROLE_OUTPUT_SCHEMAS.critic,
        sessionId: criticSessionId,
      }).argv;
    // Fire plugin onSpawn hooks (issue #1205) + bind patched env THROUGH the membrane. Session-less
    // PR critic → no parentSessionId. An abortSpawn cleanly skips (worktree reaped).
    const auxArgs = {
      argv: argvFor(composePrompt(prBody, reviewPolicy)),
      worktreePath,
      repoPath,
      worktree: this.deps.worktree,
      seams: this.deps,
    };
    const patch = await resolveAuxPatch({
      ...auxArgs,
      descriptor: {
        sessionId: criticSessionId,
        kind: "review",
        model: env.model,
      },
    });
    if ("refused" in patch) {
      // #2111: the critic's binary does not start inside the membrane. Session-less, so there is no
      // `spawn_notices` row and no badge to adorn — log-only, exactly like the argv-budget refusal
      // below. The host-global `sandbox_membrane` DIAGNOSE row is the operator-facing surface.
      this.log(`[pr-critic] spawn refused for ${repoPath}#${pr.number}: ${patch.refused.reason}`);
      this.deps.worktree.remove(worktreePath);
      return;
    }
    if ("aborted" in patch) {
      this.log(`[pr-critic] onSpawn aborted for ${repoPath}#${pr.number}: ${patch.aborted.reason}`);
      this.deps.worktree.remove(worktreePath);
      return;
    }

    // #1944: fit the prompt inside the OS argv budget or refuse. This site has no plan and no
    // consumed-once state — the only unbounded input a third-party PR contributes is its BODY, so
    // that is what clamps (then the title, which is bounded in practice but completes the ladder).
    // Session-less, so there is no `spawn_notices` row and no badge to adorn: log-only (§4a).
    // #2154: the review policy joins the ladder AFTER the body — the PR's own description is the
    // more expendable of the two, and the policy is already hard-capped on read.
    const fitted = fitAssembledPrompt({
      ...spawnBudget((p) => assembleAuxSpawn(patch, auxArgs, argvFor(p))),
      specs: [
        { id: "body", kind: "text", text: prBody, mode: "head" },
        ...(reviewPolicy
          ? [
              {
                id: "reviewPolicy",
                kind: "text" as const,
                text: reviewPolicy,
                mode: "head" as const,
              },
            ]
          : []),
      ],
      compose: (v) =>
        composePrompt(v.body as string, reviewPolicy ? (v.reviewPolicy as string) : null),
    });
    if (!fitted.ok) {
      this.log(
        `[pr-critic] refusing to spawn the critic for ${repoPath}#${pr.number}: ${fitted.detail}`,
      );
      this.deps.worktree.remove(worktreePath);
      return;
    }
    if (fitted.clamps.length) {
      this.log(
        `[pr-critic] prompt clamped to fit the OS argv limit for ${repoPath}#${pr.number}: ${describeClamps(fitted.clamps)}`,
      );
    }
    const aux = assembleAuxSpawn(patch, auxArgs, argvFor(fitted.prompt));

    // The worktree is checked out at the UNTRUSTED PR head (a fork's `refs/pull/<n>/head`); a
    // malicious PR could commit a strict-JSON verdict / `-o` fallback to short-circuit the real critic
    // (see scrubStaleVerdictArtifacts). Scrub right before spawn.
    scrubStaleVerdictArtifacts(worktreePath, VERDICT_FILE, VERDICT_BODY_FILE);
    await this.deps.leitrechner?.refresh(repoPath);
    if (!this.repoStartAllowed(repoPath, pr)) {
      this.deps.worktree.remove(worktreePath);
      return;
    }
    let terminalId: string;
    try {
      terminalId = (
        await this.deps.herdr.start(
          `pr-critic ${repoPath}#${pr.number}`,
          worktreePath,
          aux.wrapped,
          aux.spawnEnv,
        )
      ).terminalId;
    } catch (err) {
      this.log(`[pr-critic] spawn failed for ${repoPath}#${pr.number}: ${String(err)}`);
      this.deps.worktree.remove(worktreePath);
      return;
    }

    this.inFlight.set(key, {
      repoPath,
      prNumber: pr.number,
      branch: pr.headRefName!,
      headSha: pr.headSha!,
      patchId: fp.patchId,
      baseSha: fp.baseSha,
      files: fp.files,
      worktreePath,
      terminalId,
      criticSessionId,
      startedAt: this.now(),
      priorReviewedPatchIds: fp.priorReviewedPatchIds,
    });
    // Persist the spawn row now (totals NULL until finalize) so review burn is attributable even if
    // the run crashes/times out before a verdict (issue #502). The taskSessionId column is opaque
    // TEXT with no FK to `sessions`, so a synthetic `pr:<repo>#<n>` is safe — it just labels the cost
    // as belonging to this PR, not a managed session.
    this.deps.store.recordReviewerSpawn({
      reviewerSessionId: criticSessionId,
      taskSessionId: `pr:${repoPath}#${pr.number}`,
      kind: "review",
      worktreePath,
      reviewerProvider: env.provider,
      model: env.model,
      reviewerEffort: env.effort ?? null,
      spawnedAt: this.now(),
    });
  }

  /** The 15s finalize poll. Mirror ReviewService.tick: for each in-flight run not already
   *  finalizing, read its verdict file; if absent and not timed out, leave it running; else claim
   *  the finalizing guard and finalize in a try/finally that always drops the entry (so a throw
   *  can't wedge the run forever / leak its worktree+terminal). */
  async tick(): Promise<void> {
    for (const f of [...this.inFlight.values()]) {
      if (f.finalizing) continue; // an overlapping tick already owns it
      // Per-spawn session id → reconstructs this run's unguessable `-o` fallback name (a PR can't
      // pre-commit a match; a Claude critic passes its id too but wrote no `-o` file → no fallback).
      const read = this.readVerdict(f.worktreePath, f.criticSessionId);
      const timedOut = this.now() - f.startedAt > this.timeoutMs;
      // A strict OR repaired parse is a usable verdict → finalize (repair recovers a malformed-but-
      // complete verdict that JSON.parse would have rejected). `absent`/`unparseable` mean no usable
      // verdict yet → wait, exactly as before, until the hard timeout finalizes with null. This
      // service has no herdr.listAsync() dep so it can't gate a repaired parse on spawn-completion like
      // ReviewService; that's acceptable here because this critic only ever posts COMMENTS (it never
      // request-changes / blocks a merge), so an over-trusted repaired verdict can't flip a gate.
      let raw: RawVerdict | null;
      if (read.status === "parsed") {
        raw = read.value;
      } else {
        if (!timedOut) continue; // still running, no usable verdict yet
        raw = null;
      }
      f.finalizing = true;
      const key = this.key(f.repoPath, f.prNumber);
      try {
        await this.finalize(f, raw);
      } finally {
        this.inFlight.delete(key);
      }
    }
  }

  private async deferCapacityInterruption(f: InFlight): Promise<boolean | undefined> {
    const row = this.deps.capacityInterrupted
      ? this.deps.store.listReviewerSpawns().find((r) => r.reviewerSessionId === f.criticSessionId)
      : undefined;
    return await this.deps.capacityInterrupted?.(
      {
        owner: "standalone",
        key: `standalone:${f.repoPath}:${f.prNumber}`,
        target: f.repoPath,
        provider: row?.reviewerProvider ?? "claude",
        model: row?.model ?? null,
        fingerprint: f.headSha,
      },
      f.worktreePath,
      f.criticSessionId,
    );
  }

  /**
   * Turn a finished run's raw verdict into its outward effects + dedup row. Branches on the PR's
   * LIVE, number-keyed state (re-fetched here — the critic can finish minutes after enumeration,
   * by which point the PR may have merged/closed):
   *   - open   → post the review as a COMMENT (NEVER REQUEST_CHANGES — a blocking review on a
   *              third-party PR under branch protection is too intrusive, and postReview's
   *              self-authored-422 fallback doesn't apply). Posted even with no findings, as a
   *              visible "reviewed" signal (matching the session critic's open path).
   *   - merged + findings → a best-effort post-merge issue comment (for a human follow-up).
   *   - else (closed / clean-merged / unconfirmable) → silent.
   * Then persist the (repoPath, prNumber) dedup row and reap the worktree + terminal.
   */
  private async finalize(f: InFlight, raw: RawVerdict | null): Promise<void> {
    try {
      if (!raw && (await this.deferCapacityInterruption(f))) {
        await captureUsage(
          this.readUsage,
          this.deps.store.completeReviewerSpawn.bind(this.deps.store),
          f.worktreePath,
          f.criticSessionId,
          this.now(),
          f.repoPath,
        );
        return;
      }

      const verdict = buildVerdictCore(
        raw,
        f.baseSha,
        f.files,
        f.patchId,
        `pr:${f.repoPath}#${f.prNumber}`,
      );
      const forge = this.deps.resolveForge(f.repoPath);

      // Re-fetch live state, number-keyed (mirrors ReviewService's at-finalize recheck). A throw
      // or missing prReviewMeta leaves `state` undefined → fail-closed (post nothing).
      let state: PrReviewMeta["state"] | undefined;
      try {
        state = forge?.prReviewMeta ? (await forge.prReviewMeta(f.prNumber))?.state : undefined;
      } catch (err) {
        this.log(
          `[pr-critic] state recheck failed for ${f.repoPath}#${f.prNumber}: ${String(err)}`,
        );
      }

      if (forge && state === "open" && verdict.decision !== "error") {
        // COMMENT only — never REQUEST_CHANGES on a session-less third-party PR. Post even when
        // findings are empty (a clean "comment" verdict): a visible "the critic looked at this"
        // signal. EXCEPT an error verdict (timeout / unparseable run) — it has no real content
        // (body:""), so posting would leave a contentless comment on a third-party PR. Mirror
        // ReviewService, which emits nothing on error verdicts; the dedup row + usage capture
        // below still run, and shouldSkipForPatchId re-reviews the same diff next push.
        try {
          await forge.postReview(f.prNumber, {
            event: "COMMENT",
            body: `${redactSecretText(verdict.body)}\n\n${CRITIC_REVIEW_MARKER}`,
          });
        } catch (err) {
          this.log(`[pr-critic] postReview failed for ${f.repoPath}#${f.prNumber}: ${String(err)}`);
        }
      } else if (forge && state === "merged" && verdict.findings.length > 0 && forge.comment) {
        // Critic finished after the PR merged: record findings as a post-merge comment so they
        // aren't silently dropped (a human can follow up). Same rider as the session critic's
        // merged path (Task 4). A clean verdict on a merged PR stays silent.
        try {
          await forge.comment(
            f.prNumber,
            `_Critic review completed after this PR merged — recording the findings here for a follow-up._\n\n${redactSecretText(verdict.body)}\n\n${CRITIC_REVIEW_MARKER}`,
          );
        } catch (err) {
          this.log(
            `[pr-critic] post-merge comment failed for ${f.repoPath}#${f.prNumber}: ${String(err)}`,
          );
        }
      }
      // else: error verdict / closed-unmerged / clean-merged / unconfirmable → silent.

      // Persist the (repoPath, prNumber) dedup row. reviewedPatchIds mirrors ReviewService:
      // a CLEAN verdict (no findings) RESETS the set to [] (so a later revert to an earlier
      // buggy diff is re-reviewed), a findings verdict APPENDS this run's patch-id (deduped) to
      // the prior set (so an identical-diff rebase is skipped). An error verdict stores
      // patchId:'' (from buildVerdictCore) — shouldSkipForPatchId short-circuits on
      // decision==="error" before checking set membership, so the same diff re-reviews next push.
      const reviewedPatchIds =
        verdict.findings.length === 0 ? [] : [...new Set([...f.priorReviewedPatchIds, f.patchId])];
      this.deps.store.putPrReview({
        repoPath: f.repoPath,
        prNumber: f.prNumber,
        headSha: f.headSha,
        patchId: f.patchId,
        decision: verdict.decision,
        reviewedPatchIds,
        updatedAt: this.now(),
      });

      // Best-effort token attribution (issue #502); a missing transcript leaves totals null.
      await captureUsage(
        this.readUsage,
        this.deps.store.completeReviewerSpawn.bind(this.deps.store),
        f.worktreePath,
        f.criticSessionId,
        this.now(),
        `pr:${f.repoPath}#${f.prNumber}`,
      );
    } finally {
      await reapRun(this.deps.herdr, this.deps.worktree, f.terminalId, f.worktreePath);
    }
  }

  /** PR keys with a critic run currently in flight (for diagnostics / shutdown). */
  inFlightKeys(): string[] {
    return [...this.inFlight.keys()];
  }

  /** Worktree paths of standalone critic runs currently owned in-memory — the GC sweep must spare
   *  these (a re-adopted #631 orphan's tick() still needs its worktree). */
  inflightWorktrees(): string[] {
    return [...this.inFlight.values()].map((f) => f.worktreePath);
  }

  /** Boot reconcile (#1136): close orphaned `pr-critic ` tabs left by a prior lifetime. The
   *  standalone critic's `inFlight` is memory-only, so a restart loses tracking of a live run;
   *  its interactive `claude` idles at the prompt forever (agent_status "done", pane alive) and
   *  the husk-only {@link reapOrphanTabs} spares it as a non-shell `claude`. Scan herdr once at
   *  boot for `pr-critic ` agents NOT owned by a current-process inflight run and close their tabs.
   *  The disposable
   *  `*-review-*` worktrees these orphans hold are reaped separately by `reapStaleReviewWorktrees`. */
  reapOrphans(): void {
    const ownedTerms = new Set(
      [...this.inFlight.values()].map((f) => f.terminalId).filter(Boolean),
    );
    void reapTransientByLabel(this.deps.herdr, "pr-critic ", ownedTerms, "[pr-critic]");
  }

  /** Tear down every in-flight run (reap its terminal + worktree). For process shutdown —
   *  stays SYNC (a process `exit` handler can't await). The important teardown is the
   *  synchronous worktree removal; the herdr tab is stopped best-effort fire-and-forget
   *  (it dies with the parent on exit anyway). Mirrors `reapRun`'s ordering. */
  stopAll(): void {
    for (const f of this.inFlight.values()) {
      void this.deps.herdr.stop(f.terminalId).catch(() => {}); // best-effort: shutdown; the tab dies with the parent anyway
      this.deps.worktree.remove(f.worktreePath);
    }
    this.inFlight.clear();
    this.starting.clear();
  }
}
