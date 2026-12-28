/**
 * PostMergeStepsService — durable post-merge materialization of a session's manual operator steps
 * (#1061). On a managed session's PR merging, it freezes the session's manual steps into the
 * archive-decoupled `post_merge_steps` table so they outlive teardown + the prune window, and —
 * only behind a per-repo opt-in — opens a GitHub tracking issue and links it back to the PR.
 *
 * Wired to the `session:git` merged event (mirrors the doc-agent merge fast-path in index.ts),
 * and to settleMergedSession for the merge-train / local-merge paths that emit none (#3133).
 *
 * Up to the merge the PR body is the source of the steps; from then on this record is, and each tick
 * is carried back to the PR's checkbox ({@link PostMergeStepsService.mirrorTick}).
 *
 * Three correctness properties this service must hold:
 *  1. Stored steps can be stale: a body edited just before the merge may not have been polled, and
 *     detection fires `void`-async on the SAME merged event. So onMerged re-reads the PR body and
 *     uses `session.manualSteps` only when that fails (it never reads the worktree, so
 *     archive/teardown imposes no ordering on it).
 *  2. Event replay: the merged event fires more than once (notably the boot warm-tick). The
 *     `sessionId PRIMARY KEY` insert-or-ignore makes the record idempotent; the `trackingIssueUrl`
 *     null-guard + in-flight set make the single outbound write idempotent AND self-healing (a
 *     transient createIssue failure retries on the next replay, never duplicates once linked).
 *  3. No throw escapes: every re-read / materialize / issue step is wrapped so a failure logs and
 *     recovers on the next replay rather than stranding the (independent) archive flow.
 *
 * Materialization scope: every step the PR body leaves unticked, never reading `manualStepsAckedAt`.
 * The ack (epic #1056 P2) means "will do", not "done", and an un-acked non-POST-MERGE step can still
 * land via a manual merge that bypassed the ack gate. Steps ticked in the PR body are done and are
 * not owed; with every step ticked there is no record.
 */
import type { SessionStore } from "./store";
import type { GitForge } from "./forge/types";
import type { PostMergeSteps, Session } from "./types";
import { normalizeStepText, tickStepsInBody, type ManualStep } from "./manual-steps";
import { refreshManualSteps, type ManualStepsRefreshDeps } from "./manual-steps-refresh";

export interface PostMergeStepsServiceDeps extends ManualStepsRefreshDeps {
  store: Pick<
    SessionStore,
    | "get"
    | "getRepoConfig"
    | "setSessionManualSteps"
    | "materializePostMergeSteps"
    | "getPostMergeSteps"
    | "setPostMergeTrackingIssue"
  >;
  /** Notify the UI that the outstanding set changed (emits `post-merge-steps:changed`). */
  emitChange: () => void;
}

/** Render the steps as a GitHub-flavored checklist (POST-MERGE marked), authored in English to
 *  match the repo's other outbound forge content (PR bodies, issue-log comments). */
function issueBody(prNumber: number | null, steps: { text: string; postMerge: boolean }[]): string {
  const lines = steps.map((s) => `- [ ] ${s.postMerge ? "POST-MERGE: " : ""}${s.text}`);
  const ref = prNumber != null ? ` from #${prNumber}` : "";
  return [
    `Manual operator steps${ref} that a human must complete now that the PR has merged.`,
    "",
    ...lines,
    "",
    "_Opened automatically by Shepherd. Tick each step as you complete it._",
  ].join("\n");
}

export class PostMergeStepsService {
  /** Per-session guard against two near-simultaneous merged events both opening an issue. */
  private issuing = new Set<string>();
  /** Last queued PR write per record: writes to one body run one at a time. */
  private mirroring = new Map<string, Promise<void>>();

  constructor(private deps: PostMergeStepsServiceDeps) {}

  /**
   * Materialize `session`'s manual steps on its PR merge. Never throws.
   * @param prNumber the merged PR number (from the git event), used for the body read + PR linkback.
   * @param prTitle  the merged PR title (from the git event), denormalized onto the record.
   */
  async onMerged(session: Session, prNumber: number | null, prTitle = ""): Promise<void> {
    // A landing-repair session's PR IS the epic landing PR, whose steps the epic's own Owed record
    // owns (#3103, src/epic-landing-steps.ts) — materializing here too would list them twice.
    if (session.landingRepair) return;
    const forge = this.deps.resolveForge(session.repoPath);
    // A replay finds the record, which owns the steps from the merge on: no body read.
    const steps =
      this.deps.store.getPostMergeSteps(session.id)?.steps ??
      (await this.resolveSteps(session, prNumber));
    if (steps.length === 0) return;

    // Materialize (idempotent). A re-fire finds the row present → inserted=false, tick-state kept.
    let inserted: boolean;
    try {
      inserted = this.deps.store.materializePostMergeSteps({
        sessionId: session.id,
        desig: session.desig,
        repoPath: session.repoPath,
        prNumber,
        prTitle,
        steps: steps.map((s) => ({ id: s.id, text: s.text, postMerge: s.postMerge, doneAt: null })),
      });
    } catch (err) {
      // DB failure (e.g. transient lock) — nothing written, so the replay retries from scratch.
      console.warn(`[post-merge-steps] materialize for ${session.id} failed:`, err);
      return;
    }
    if (inserted) {
      // Observability (#1257): a fresh owed record is the real-world signal that an agent actually
      // declared manual steps in its PR body. Logging it lets the operator audit which PRs populate
      // the Owed lens and watch the false-positive (fabricated-step) rate — the prompt notice that
      // drives this is unverifiable in-PR, so this log is the verification path.
      const pr = prNumber != null ? `pr#${prNumber}` : "no-pr";
      console.info(
        `[post-merge-steps] materialized ${steps.length} step(s) for ${session.desig} (${session.id}, ${pr})`,
      );
      this.deps.emitChange();
    }

    await this.maybeOpenTrackingIssue(session, prNumber, steps, forge);
  }

  /** The steps to materialize: what the PR body leaves open right now, else (no PR-body API, or a
   *  failed read, which the refresh logs) the steps stored by the last successful read. */
  private async resolveSteps(session: Session, prNumber: number | null): Promise<ManualStep[]> {
    const read =
      prNumber == null ? "unsupported" : await refreshManualSteps(this.deps, session, prNumber);
    if (typeof read !== "string") return read;
    return this.deps.store.get(session.id)?.manualSteps ?? session.manualSteps;
  }

  /**
   * Carry a ticked / un-ticked step over to its checkbox in the PR body. Best-effort and never
   * throws: the record is the source of truth after the merge, so a failed write only logs. Writes
   * for one record run in order, each reading the record's state when it starts.
   */
  mirrorTick(sessionId: string, stepId: string): Promise<void> {
    const run = (this.mirroring.get(sessionId) ?? Promise.resolve()).then(() =>
      this.writeTick(sessionId, stepId),
    );
    this.mirroring.set(sessionId, run);
    return run.finally(() => {
      if (this.mirroring.get(sessionId) === run) this.mirroring.delete(sessionId);
    });
  }

  private async writeTick(sessionId: string, stepId: string): Promise<void> {
    let rec: PostMergeSteps | null = null;
    try {
      rec = this.deps.store.getPostMergeSteps(sessionId);
      if (rec?.prNumber == null) return;
      const forge = this.deps.resolveForge(rec.repoPath);
      if (!forge?.prReviewMeta || !forge.editPr) return;
      const meta = await forge.prReviewMeta(rec.prNumber);
      if (!meta) throw new Error("PR body could not be read");
      // Every done step rides along, which repairs a tick an earlier failed write left behind. Only
      // the toggled step may be un-ticked, so a box ticked on GitHub by hand stays ticked.
      const ticks = new Map(
        rec.steps
          .filter((s) => s.doneAt != null || s.id === stepId)
          .map((s) => [normalizeStepText(s.text), s.doneAt != null]),
      );
      const body = tickStepsInBody(meta.body, ticks);
      if (body != null) await forge.editPr(rec.prNumber, { body });
    } catch (err) {
      console.warn(`[post-merge-steps] tick for ${sessionId} pr#${rec?.prNumber} failed:`, err);
    }
  }

  /** Opt-in only: open a GitHub tracking issue + link it back to the PR. Replay-safe + self-healing
   *  — guards on `trackingIssueUrl == null` (NOT newly-inserted) so a transient createIssue failure
   *  retries on the next merged event, and an in-flight set blocks concurrent double-creation. Never
   *  throws; with the opt-in off there is no outbound write at all (house rule). */
  private async maybeOpenTrackingIssue(
    session: Session,
    prNumber: number | null,
    steps: Pick<ManualStep, "text" | "postMerge">[],
    forge: GitForge | null,
  ): Promise<void> {
    const cfg = this.deps.store.getRepoConfig(session.repoPath);
    if (!cfg.manualStepsIssueEnabled || !forge?.createIssue) return;
    if (this.issuing.has(session.id)) return;
    const rec = this.deps.store.getPostMergeSteps(session.id);
    if (!rec || rec.trackingIssueUrl != null) return;

    this.issuing.add(session.id);
    try {
      const title = `Manual operator steps — ${session.desig}`;
      const issue = await forge.createIssue({ title, body: issueBody(prNumber, steps) });
      this.deps.store.setPostMergeTrackingIssue(session.id, issue.url, issue.number);
      this.deps.emitChange();
      await this.linkIssueToPr(session.id, prNumber, issue.url, forge);
    } catch (err) {
      // createIssue failed — record stays with a null URL, so the next merged-event replay retries.
      console.warn(`[post-merge-steps] createIssue for ${session.id} failed:`, err);
    } finally {
      this.issuing.delete(session.id);
    }
  }

  /** Best-effort PR linkback comment (issue scope #4). A failure must not undo the issue creation. */
  private async linkIssueToPr(
    sessionId: string,
    prNumber: number | null,
    issueUrl: string,
    forge: GitForge,
  ): Promise<void> {
    if (prNumber == null || !forge.comment) return;
    try {
      await forge.comment(prNumber, `Manual operator steps tracked in ${issueUrl}`);
    } catch (err) {
      console.warn(`[post-merge-steps] PR linkback comment for ${sessionId} failed:`, err);
    }
  }
}
