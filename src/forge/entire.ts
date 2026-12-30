/**
 * Experimental Entire forge (https://entire.com), pull requests only (#4758), API v0.1.0.
 *
 * Entire's "change" is Shepherd's PR. Every change belongs to a "trail" (the task it serves), so
 * opening one creates a trail and links the branch to it. A critic verdict is a "finding", which
 * blocks the merge when the repo's Findings gate is on. Failed or unexpected reads throw: nothing
 * here turns an unreadable answer into an empty one.
 */
import { randomUUID } from "node:crypto";
import { mapBounded } from "../map-bounded";
import { mapCheckState } from "./checks";
import {
  sharedEntireTokenSource,
  type EntirePlacement,
  type EntireTokenSource,
} from "./entire-auth";
import { MergeConflictError } from "./local";
import { classifyPr } from "./pr-kind";
import {
  CRITIC_REVIEW_MARKER,
  EmptyDiffError,
  DraftsUnsupportedError,
  MergeNotReadyError,
  MergePendingError,
  StackedMergeRefusedError,
  changedFilePaths,
  type ChecksState,
  type ForgeConfig,
  type GitForge,
  type Issue,
  type MergeInput,
  type MergeMethod,
  type MergeStateStatus,
  type OpenPrInput,
  type PostReviewInput,
  type PrStatus,
  type PullRequest,
  type RepoCounts,
  type WorkflowJob,
} from "./types";

export const ENTIRE_WEB = "https://entire.com";

/** Simultaneous per-change detail reads in {@link EntireForge.listPullRequests}. */
const DETAIL_CONCURRENCY = 6;
const PAGE_SIZE = 100;
/** Page backstop of every cursor loop; reaching it is an error, never a silent cut. */
const MAX_PAGES = 50;

/** A native repo slug, `et/<project>/<repo>`. */
export function isEntireSlug(slug: string): boolean {
  return /^et\/[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug);
}

interface Change {
  id: string;
  number: number;
  title: string;
  status: string; // draft | open | merged | closed
  branch: string | null;
  original_branch?: string | null;
  base: string;
  author?: { login?: string | null } | null;
  ready_for_review: boolean;
  created_at: string;
  url?: string | null;
}

interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  details_url?: string | null;
}

interface Gate {
  gate_type?: string;
  blocking?: boolean;
  status?: string;
  state?: string;
}

interface Mergeability {
  mergeable: boolean;
  behind_by?: number | null;
  conflict_status?: string | null;
  gates?: Gate[] | null;
  checks?: { availability?: string; runs?: CheckRun[] | null } | null;
}

interface ChangeDetail extends Change {
  head_sha: string | null;
  mergeability?: Mergeability | null;
  /** The trail it belongs to. */
  parent?: { id: string } | null;
}

interface Finding {
  id: string;
  review_id: string;
  actor_id: string | null;
  body: string | null;
}

/** A non-2xx answer from the region API. */
class EntireApiError extends Error {
  constructor(
    method: string,
    path: string,
    readonly status: number,
    /** Entire's stable error code, "" when the answer carried none. */
    readonly code: string,
    detail: string,
  ) {
    super(`entire ${method} ${path} → ${status}${code ? ` ${code}` : ""}: ${detail}`);
    this.name = "EntireApiError";
  }
}

const NOT_READY_CODES = new Set([
  "merge_gates_failed",
  "merge_gates_pending",
  "behind",
  "merge_not_mergeable",
]);

/** A refused merge as the error its callers know. */
function mergeError(err: unknown, prNumber: number, change: ChangeDetail): unknown {
  if (!(err instanceof EntireApiError)) return err;
  if (err.code === "branch_conflict")
    return new MergeConflictError(change.branch ?? `#${prNumber}`, change.base);
  if (err.code === "merge_pending" || err.code === "merge_in_progress")
    return new MergePendingError(prNumber);
  if (NOT_READY_CODES.has(err.code)) return new MergeNotReadyError(prNumber, err.code);
  return err;
}

/** Entire evaluates the findings gate only once a review or a merge attempt asks for it. Until then
 *  it reads as pending although nothing is wrong, and waiting for it would never end. */
const isIdleFindingsGate = (g: Gate) => g.gate_type === "findings" && g.state === "not_run";

/** Whether the repo wants open findings to hold a merge. Gates Entire didn't report count as on. */
const findingsGateOn = (m: Mergeability | null | undefined) =>
  !m?.gates ||
  m.gates.some((g) => g.gate_type === "findings" && g.blocking && g.state !== "disabled");

const isOpen = (c: Change) => c.status === "open" || c.status === "draft";

function stateOf(c: Change): "open" | "merged" | "closed" {
  if (isOpen(c)) return "open";
  if (c.status === "merged" || c.status === "closed") return c.status;
  throw new Error(`entire: change #${c.number} has unknown status "${c.status}"`);
}

/** `mergeable` says only whether there is a conflict, because a `false` reads as one downstream;
 *  gates and a stale base are told by `mergeStateStatus`. */
export function entireMergeState(m: Mergeability | null | undefined): {
  mergeable: boolean | null;
  mergeStateStatus: MergeStateStatus;
} {
  if (m?.conflict_status === "conflicting") return { mergeable: false, mergeStateStatus: "dirty" };
  if (m?.conflict_status !== "clean") return { mergeable: null, mergeStateStatus: "unknown" };
  if (m.mergeable) return { mergeable: true, mergeStateStatus: "clean" };
  const held = (m.gates ?? []).filter(
    (g) => g.blocking && (g.status === "failed" || g.status === "pending"),
  );
  if (held.some((g) => !isIdleFindingsGate(g)))
    return { mergeable: true, mergeStateStatus: "blocked" };
  if ((m.behind_by ?? 0) > 0) return { mergeable: true, mergeStateStatus: "behind" };
  return { mergeable: true, mergeStateStatus: held.length > 0 ? "clean" : "blocked" };
}

function runState(run: CheckRun): ChecksState {
  const conclusion = (run.conclusion ?? "").toLowerCase();
  if (conclusion === "startup_failure" || conclusion === "stale") return "failure";
  // Entire counts both as passed. Anything else unknown stays pending rather than green.
  if (conclusion === "neutral" || conclusion === "skipped") return "success";
  const state = mapCheckState(run.status, conclusion);
  return state === "none" ? "pending" : state;
}

/** The head's CI. `none` when Entire has no checks for the repo (`not_applicable`) or a complete read
 *  lists no run; an unfinished or failed read is `pending`, so nothing mistakes it for a repo
 *  without CI. */
export function entireChecks(m: Mergeability | null | undefined): {
  checks: ChecksState;
  jobs: WorkflowJob[];
} {
  if (m?.checks?.availability === "not_applicable") return { checks: "none", jobs: [] };
  if (m?.checks?.availability !== "available") return { checks: "pending", jobs: [] };
  const jobs = (m.checks.runs ?? []).map((run) => ({
    name: run.name,
    state: runState(run),
    url: run.details_url || undefined,
  }));
  const has = (state: ChecksState) => jobs.some((j) => j.state === state);
  if (jobs.length === 0) return { checks: "none", jobs };
  if (has("failure")) return { checks: "failure", jobs };
  return { checks: has("pending") ? "pending" : "success", jobs };
}

function epoch(raw: string): number | undefined {
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : undefined;
}

/** `value` when it is a list, else an error naming what was expected. */
function list<T>(value: T[] | null | undefined, what: string): T[] {
  if (!Array.isArray(value)) throw new Error(`entire: answer without ${what}`);
  return value;
}

export class EntireForge implements GitForge {
  readonly kind = "entire" as const;
  /** Entire has one merge style and no option for it. */
  readonly mergeMethod: MergeMethod = "merge";
  readonly deployWorkflow = null;
  readonly originHost: string;
  readonly webUrl: string;
  private readonly project: string;
  private cachedDefaultBranch: string | null = null;

  constructor(
    readonly slug: string,
    cfg: ForgeConfig,
    originHost: string,
    fetchFn?: typeof fetch,
    private readonly tokens: EntireTokenSource = sharedEntireTokenSource(cfg.token, fetchFn),
  ) {
    this.originHost = originHost.toLowerCase();
    this.webUrl = `${ENTIRE_WEB}/${slug}`;
    this.project = slug.split("/")[1]!;
  }

  // ── transport ──────────────────────────────────────────────────────────────

  /** One region API call. `path` gets the repo's placement, whose id most paths carry. */
  private async send(
    method: string,
    path: (repo: EntirePlacement) => string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ data: unknown; etag: string | null }> {
    const repo = await this.tokens.placement(this.slug);
    const at = path(repo);
    const headers: Record<string, string> = { Accept: "application/json", ...extraHeaders };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.tokens.authorizedFetch(`${repo.apiBaseUrl}${at}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      // The repo may have moved to another region: look it up again next time.
      if (res.status === 404 || res.status === 421) this.tokens.dropPlacement(this.slug);
      throw apiError(method, at, res.status, text);
    }
    return { data: text ? JSON.parse(text) : null, etag: res.headers.get("etag") };
  }

  /** {@link send} below `/repos/{repo_id}`. */
  private async repoCall<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.send(method, (r) => `/repos/${r.id}${path}`, body)).data as T;
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  private async listChanges(filters: Record<string, string>): Promise<Change[]> {
    const out: Change[] = [];
    let cursor = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ ...filters, per_page: String(PAGE_SIZE) });
      if (cursor) query.set("cursor", cursor);
      const body = await this.repoCall<{ items?: Change[]; next_cursor?: string }>(
        "GET",
        `/changes?${query}`,
      );
      out.push(...list(body?.items, "changes"));
      cursor = body.next_cursor ?? "";
      if (!cursor) return out;
    }
    throw new Error(`entire: more than ${MAX_PAGES} pages of changes`);
  }

  /** The change of `branch`: the open one, else the newest. A merged change may have lost its
   *  branch, which `original_branch` still names. */
  private async findChange(branch: string): Promise<Change | null> {
    const found = (await this.listChanges({ q: branch })).filter(
      (c) => (c.branch ?? c.original_branch) === branch,
    );
    const newest = found.sort((a, b) => b.number - a.number);
    return newest.find(isOpen) ?? newest[0] ?? null;
  }

  private detail(prNumber: number): Promise<ChangeDetail> {
    return this.repoCall<ChangeDetail>("GET", `/changes/${prNumber}`);
  }

  private async toStatus(d: ChangeDetail): Promise<PrStatus> {
    const state = stateOf(d);
    const { checks, jobs } = entireChecks(d.mergeability);
    const running = jobs.filter((j) => j.state === "pending").map((j) => j.name);
    const blocked = state === "open" && (await this.ownOpenFindings(d.number)).length > 0;
    const merge = entireMergeState(d.mergeability);
    // Entire passes a stale finding, but merge() refuses it.
    if (blocked && merge.mergeable && findingsGateOn(d.mergeability))
      merge.mergeStateStatus = "blocked";
    return {
      state,
      number: d.number,
      url: d.url ?? this.webUrl,
      title: d.title,
      createdAt: epoch(d.created_at),
      ...merge,
      checks,
      jobs,
      ...(running.length > 0 ? { runningChecks: running } : {}),
      headSha: d.head_sha ?? undefined,
      baseRefName: d.base,
      authorLogin: d.author?.login ?? undefined,
      isDraft: isDraft(d),
      ...(blocked ? { criticBlock: true } : {}),
      deployConfigured: false,
      mergeMethod: this.mergeMethod,
    };
  }

  async prStatus(headBranch: string): Promise<PrStatus> {
    const change = await this.findChange(headBranch);
    if (!change) return { state: "none", checks: "none", deployConfigured: false };
    return this.prStatusByNumber(change.number);
  }

  async prStatusByNumber(prNumber: number): Promise<PrStatus> {
    return this.toStatus(await this.detail(prNumber));
  }

  async listPullRequests(): Promise<PullRequest[]> {
    const [changes, defaultBranch] = await Promise.all([
      this.listChanges({}).then((all) => all.filter(isOpen)),
      this.defaultBranch(),
    ]);
    const rows = await mapBounded(changes, DETAIL_CONCURRENCY, async (c) =>
      this.toPullRequest(await this.detail(c.number), defaultBranch),
    );
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  }

  private toPullRequest(d: ChangeDetail, defaultBranch: string): PullRequest {
    const author = d.author?.login ?? "";
    const branch = d.branch ?? undefined;
    return {
      number: d.number,
      title: d.title,
      url: d.url ?? this.webUrl,
      author,
      kind: classifyPr({ author, title: d.title, headRefName: branch, labels: [] }),
      createdAt: epoch(d.created_at) ?? Date.now(),
      isDraft: isDraft(d),
      ...entireMergeState(d.mergeability),
      ...entireChecks(d.mergeability),
      nonDefaultBase: d.base === defaultBranch ? undefined : d.base,
      baseRefName: d.base,
      headSha: d.head_sha ?? undefined,
      headRefName: branch,
      headPushable: branch !== undefined && branch !== defaultBranch,
      mergeMethod: this.mergeMethod,
    };
  }

  /** Out of scope for the experimental adapter; the UI says so instead of "no open issues". */
  async listIssues(): Promise<Issue[]> {
    return [];
  }

  async listBacklogCounts(): Promise<RepoCounts> {
    const repo = await this.repoCall<{ open_pr_count?: number }>("GET", "");
    return {
      openIssues: null,
      openPRs: typeof repo.open_pr_count === "number" ? repo.open_pr_count : null,
      ciStatus: null,
      prKinds: null,
    };
  }

  async defaultBranch(): Promise<string> {
    if (this.cachedDefaultBranch) return this.cachedDefaultBranch;
    const repo = await this.repoCall<{ default_branch?: string }>("GET", "");
    if (!repo.default_branch) throw new Error("entire: could not resolve the default branch");
    this.cachedDefaultBranch = repo.default_branch;
    return repo.default_branch;
  }

  async prChangedPaths(prNumber: number): Promise<string[]> {
    const { base, branch, head_sha } = await this.detail(prNumber);
    const head = head_sha ?? branch;
    if (!head) throw new Error(`entire: change #${prNumber} has no head to compare`);
    const files = await this.comparedFiles(base, head);
    return changedFilePaths(files);
  }

  /** The files `head` changed since it forked from `base`. Throws on a cut-off list. */
  private async comparedFiles(
    base: string,
    head: string,
  ): Promise<Array<{ filename?: string; previous_filename?: string }>> {
    const body = await this.repoCall<{
      files?: Array<{ filename?: string; previous_filename?: string }>;
      truncated?: boolean;
    }>("GET", `/compare/files?${new URLSearchParams({ base, head })}`);
    if (body?.truncated !== false) throw new Error("entire: the list of changed files is cut off");
    return list(body.files, "changed files");
  }

  // ── opening and editing ────────────────────────────────────────────────────

  async openPr(o: OpenPrInput): Promise<PrStatus> {
    const existing = await this.findChange(o.head);
    if (existing && isOpen(existing)) return this.prStatusByNumber(existing.number);
    if ((await this.comparedFiles(o.base, o.head)).length === 0)
      throw new EmptyDiffError(o.head, o.base);
    await this.createChange(o);
    const change = await this.findChange(o.head);
    if (!change || !isOpen(change))
      throw new Error(`entire: opened a change for ${o.head}, but it is not listed`);
    // Linking a branch Entire already tracks keeps that change's own base and draft state.
    if (change.base !== o.base || change.ready_for_review === Boolean(o.draft))
      await this.patchChange(change.number, { base: o.base, ready_for_review: !o.draft });
    const status = await this.prStatusByNumber(change.number);
    // Entire ignores a draft request while the approvals gate is off. A change meant to wait must
    // not stay open for merging, and a service account can't read the gate settings beforehand.
    if (o.draft && !status.isDraft) {
      await this.closePr(change.number);
      throw new DraftsUnsupportedError();
    }
    return status;
  }

  /** Create the trail, then link the pushed branch to it. A trail whose link failed is closed. */
  private async createChange(o: OpenPrInput): Promise<void> {
    const { id: repoId } = await this.tokens.placement(this.slug);
    const trails = `/et/${this.project}/trails`;
    const { data, etag } = await this.send("POST", () => trails, {
      title: o.title,
      intent: o.body,
      type: "task",
      repoIds: [repoId],
    });
    const trail = `${trails}/${(data as { id: string }).id}`;
    try {
      if (!etag) throw new Error("entire: the new trail came without an ETag");
      await this.send(
        "POST",
        () => `${trail}/changes`,
        {
          repositoryId: repoId,
          title: o.title,
          branchName: o.head,
          branchAction: "link",
          base: o.base,
          readyForReview: !o.draft,
          autoMerge: false,
        },
        { "If-Match": etag, "Idempotency-Key": randomUUID() },
      );
    } catch (err) {
      await this.send("PATCH", () => trail, { status: "closed" }).catch((closeErr: unknown) =>
        console.warn("[entire] could not close the trail of a failed change:", closeErr),
      );
      throw err;
    }
  }

  private patchChange(
    prNumber: number,
    patch: Record<string, unknown>,
  ): Promise<{ trail?: Change } | null> {
    return this.repoCall("PATCH", `/changes/${prNumber}`, patch);
  }

  /** The description is the intent of the change's trail; the change's own `body` shows up on
   *  entire.com only as a "legacy description". A trail someone else created is left alone. */
  async editPr(prNumber: number, o: { title?: string; body?: string }): Promise<void> {
    const { parent } = await this.detail(prNumber);
    const trail = parent ? await this.ownTrail(parent.id) : null;
    if (o.body !== undefined && !trail)
      throw new Error(
        `entire: change #${prNumber} has no trail created by Shepherd's account, so its description can't be edited`,
      );
    if (trail)
      await this.send(
        "PATCH",
        () => trail.path,
        { title: o.title, intent: o.body },
        { "If-Match": trail.etag },
      );
    if (o.title !== undefined) await this.patchChange(prNumber, { title: o.title });
  }

  /** Where to edit the trail `id`, or null when another account created it. */
  private async ownTrail(id: string): Promise<{ path: string; etag: string } | null> {
    const path = `/et/${this.project}/trails/${id}`;
    const { data, etag } = await this.send("GET", () => path);
    if (!this.isOwnAccount((data as { authorAccountId?: string | null }).authorAccountId))
      return null;
    if (!etag) throw new Error("entire: a trail came without an ETag");
    return { path, etag };
  }

  async closePr(prNumber: number): Promise<void> {
    await this.patchChange(prNumber, { status: "closed" });
  }

  async retargetPr(prNumber: number, base: string): Promise<void> {
    await this.patchChange(prNumber, { base });
  }

  async markReady(prNumber: number): Promise<void> {
    await this.patchChange(prNumber, { ready_for_review: true });
  }

  async convertToDraft(prNumber: number): Promise<void> {
    const result = await this.patchChange(prNumber, { ready_for_review: false });
    // Without the approvals gate the answer is a 200 that changed nothing.
    if (result?.trail?.ready_for_review !== false || !isDraft(await this.detail(prNumber)))
      throw new DraftsUnsupportedError();
  }

  /** As of API 0.1.0 Entire answers a service account's discussion with a 500, so this throws there;
   *  the same call works for a person. */
  async comment(prNumber: number, body: string): Promise<void> {
    await this.repoCall("POST", `/changes/${prNumber}/discussions`, { body });
  }

  // ── merging ────────────────────────────────────────────────────────────────

  /** Refuses while a finding of the critic is open and the findings gate is on: any push makes
   *  Entire's own gate pass, before the critic has seen the new head (#4762). */
  async merge(prNumber: number, o: MergeInput): Promise<void> {
    const change = await this.detail(prNumber);
    // Merging a change also lands every open change below it, which nothing here gated.
    if (!o.allowStacked) {
      const below = await this.findChange(change.base);
      if (below && isOpen(below)) throw new StackedMergeRefusedError(prNumber);
    }
    if (findingsGateOn(change.mergeability) && (await this.ownOpenFindings(prNumber)).length > 0)
      throw new MergeNotReadyError(prNumber, "open_finding");
    const attempt = () =>
      this.repoCall<{ ok?: boolean } | null>("POST", `/changes/${prNumber}/merge`, {
        deleteBranch: o.deleteBranch,
        ...(o.expectedHeadSha ? { expectedHeadSha: o.expectedHeadSha } : {}),
      });
    const idleGate = (change.mergeability?.gates ?? []).some(isIdleFindingsGate);
    let result: { ok?: boolean } | null;
    try {
      result = await attempt().catch((err: unknown) => {
        // The refused attempt is what evaluates an idle findings gate, so the second one counts.
        if (idleGate && err instanceof EntireApiError && err.code === "merge_gates_pending")
          return attempt();
        throw err;
      });
    } catch (err) {
      throw mergeError(err, prNumber, change);
    }
    if (result?.ok !== true) throw new Error(`entire: change #${prNumber} did not merge`);
  }

  async redeploy(): Promise<void> {
    throw new Error("redeploy is not supported on Entire");
  }

  // ── critic verdicts ────────────────────────────────────────────────────────

  /** A blocking verdict is a high finding on the whole change, which can be resolved later.
   *  `request_changes` is never used: Entire offers no way to withdraw it. Any other verdict is a
   *  review summary without findings, which blocks nothing. */
  async postReview(prNumber: number, o: PostReviewInput): Promise<{ url?: string }> {
    if (o.event === "REQUEST_CHANGES") await this.postFinding(prNumber, o.body);
    else await this.submitReview(prNumber, { summary: o.body, comments: [] });
    return { url: (await this.detail(prNumber)).url ?? undefined };
  }

  private async submitReview(
    prNumber: number,
    review: { summary?: string; comments: unknown[] },
  ): Promise<{
    results?: Array<{ comment?: { id?: string }; error?: { message?: string } | null }>;
  }> {
    const reviews = `/changes/${prNumber}/reviews`;
    const { review_id } = await this.repoCall<{ review_id: string }>("POST", reviews, {});
    return this.repoCall("POST", `${reviews}/${review_id}/comments`, review);
  }

  private async postFinding(prNumber: number, body: string): Promise<void> {
    const { results } = await this.submitReview(prNumber, {
      comments: [
        {
          client_id: randomUUID(),
          severity: "high",
          location: { granularity: "whole_change" },
          body,
        },
      ],
    });
    // The batch answers 200 even when its one finding was refused.
    const posted = list(results, "review results")[0];
    if (posted?.error || !posted?.comment?.id)
      throw new Error(`entire: finding refused: ${posted?.error?.message ?? "no result"}`);
  }

  /** The critic's own open findings. `stale=any`: any push marks a finding stale, whatever it
   *  changed. It stays open, but Entire's findings gate stops counting it (API 0.1.0). */
  private async ownOpenFindings(prNumber: number): Promise<Finding[]> {
    const out: Finding[] = [];
    let cursor = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ status: "open", stale: "any" });
      if (cursor) query.set("cursor", cursor);
      const body = await this.repoCall<{ comments?: Finding[]; next_cursor?: string }>(
        "GET",
        `/changes/${prNumber}/reviews/comments?${query}`,
      );
      out.push(...list(body?.comments, "findings").filter((f) => this.isOwnFinding(f)));
      cursor = body.next_cursor ?? "";
      if (!cursor) return out;
    }
    throw new Error(`entire: more than ${MAX_PAGES} pages of findings`);
  }

  private isOwnAccount(id: string | null | undefined): boolean {
    return (id ?? "").replace(/^svc_/, "") === this.tokens.accountId;
  }

  private isOwnFinding(f: Finding): boolean {
    return this.isOwnAccount(f.actor_id) && (f.body ?? "").includes(CRITIC_REVIEW_MARKER);
  }

  async dismissCriticReviews(prNumber: number, message: string): Promise<number> {
    const findings = await this.ownOpenFindings(prNumber);
    for (const f of findings) {
      await this.repoCall("PATCH", `/changes/${prNumber}/reviews/${f.review_id}/comments/${f.id}`, {
        status: "resolved",
        status_reason: message,
      });
    }
    return findings.length;
  }

  // ── branches ───────────────────────────────────────────────────────────────

  /** The tip of `branch`, or null when it does not exist. */
  private async branchTip(branch: string): Promise<string | null> {
    const regex = `^${branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
    const { data } = await this.send(
      "GET",
      (r) => `/git/repos/${r.id}/branches?${new URLSearchParams({ regex })}`,
    );
    const body = data as { branches?: Array<{ name: string; commitSHA: string }> | null } | null;
    if (!body || body.branches === undefined) throw new Error("entire: answer without branches");
    return (body.branches ?? []).find((b) => b.name === branch)?.commitSHA ?? null;
  }

  async ensureBranch(branch: string, fromRef: string): Promise<void> {
    if (await this.branchTip(branch)) return;
    const commitSHA = await this.branchTip(fromRef);
    if (!commitSHA) throw new Error(`entire: branch ${fromRef} not found`);
    try {
      await this.send("POST", (r) => `/git/repos/${r.id}/branches`, { branch, commitSHA });
    } catch (err) {
      // Someone else created it between the check and now; anything else is a real failure.
      if (!(err instanceof EntireApiError && err.status === 409 && (await this.branchTip(branch))))
        throw err;
    }
  }
}

/** `ready_for_review` means something only while the approvals gate is on; without it Entire always
 *  answers false. Unreadable gates count as a draft, which holds the change. */
function isDraft(c: ChangeDetail): boolean {
  if (!isOpen(c)) return false;
  if (c.status === "draft") return true;
  const gates = c.mergeability?.gates;
  const tracked =
    !gates || gates.some((g) => g.gate_type === "approvals" && g.state !== "disabled");
  return tracked && !c.ready_for_review;
}

function apiError(method: string, path: string, status: number, text: string): EntireApiError {
  let body: { code?: unknown; detail?: unknown } = {};
  try {
    body = (JSON.parse(text) ?? {}) as typeof body;
  } catch {
    // best-effort: not a problem document (a proxy page, say), so the status alone has to do.
  }
  const code = typeof body.code === "string" ? body.code : "";
  const detail = typeof body.detail === "string" ? body.detail : "no details";
  return new EntireApiError(method, path.split("?")[0]!, status, code, detail);
}
