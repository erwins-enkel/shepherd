/**
 * Asking for, granting and revoking access to another GitHub repo from a sandboxed session (GitHub
 * App mode). Two kinds of access, asked for and granted separately ({@link RepoAccess}): `read`
 * puts a read-only token into the membrane (src/shared-repos.ts); `create_issues` puts nothing
 * there — the server creates each issue itself ({@link SharedRepoGrantService.createIssue}).
 *
 * The agent calls `gh_request_repo_access`; the operator answers **This session** (kept on the
 * session, `sessions.sharedRepoGrantsJson`), **Always for this repo** (joins the project's
 * `sharedRepos` list; `read` only) or **Deny**. Every answer names the request it answers by id, so a client
 * can only ever grant the repo it showed. Kept apart from gh permission requests (src/gh-grant.ts):
 * clients that know only those never see, and can't answer, a shared-repo request.
 */
import { randomUUID } from "node:crypto";
import {
  GithubAppConfigError,
  IssueOutcomeUnknownError,
  type AgentGhAppTokenSource,
} from "./agent-gh-app";
import type { EventHub } from "./events";
import { parseGithubSlug } from "./forge/remote";
import {
  HeldRequests,
  sendRequestSteer,
  type HeldRequestState,
  type RequestOutcome,
  type RequestSteer,
  type RequestWaitResult,
} from "./held-requests";
import { composeIssueBody } from "./issue-create";
import type { GhHostsRefresher } from "./membrane-state";
import { redactSecretText } from "./redact";
import { sameRepo, type SharedRepoSync } from "./shared-repos";
import type { SessionStore } from "./store";

/** What a session may do in another repo: read it, or have Shepherd create issues there. */
export type RepoAccess = "read" | "create_issues";

export const isRepoAccess = (v: unknown): v is RepoAccess => v === "read" || v === "create_issues";

export interface SharedRepoRequest {
  id: string;
  /** `owner/name`. */
  repo: string;
  access: RepoAccess;
  reason: string;
  createdAt: number;
}

/** Access to a repo the operator granted to one session. */
export interface SharedRepoGrant {
  repo: string;
  access: RepoAccess;
  grantedAt: number;
  /** `operator` (cookie session) or `token:<name>` (an access token). */
  grantedBy: string;
}

export const SHARED_REPO_REQUEST_EVENT = "session:shared-repo-request";
/** Event carrying a session's own grants after every grant / revoke / archive. */
export const SHARED_REPO_GRANTS_EVENT = "session:shared-repo-grants";

const TAG = "shared-repo-grant";

export const sharedRepoCloneUrl = (repo: string): string => `https://github.com/${repo}.git`;

/** The repos `grants` let a session create issues in. */
export const issueRepos = (grants: readonly SharedRepoGrant[] | undefined): string[] =>
  (grants ?? []).filter((g) => g.access === "create_issues").map((g) => g.repo);

const sharedRepoGrantSteer = (repo: string): string =>
  `The operator granted read access to \`${repo}\`. Clone it from ${sharedRepoCloneUrl(repo)} or use \`gh -R ${repo}\`: your credentials already carry it.`;
const sharedRepoDenySteer = (repo: string): string =>
  `The operator declined access to \`${repo}\`. Do not ask again or work around it: continue without it, or report what you are missing and stop.`;
const sharedRepoRevokeSteer = (repo: string): string =>
  `The operator revoked this session's access to \`${repo}\`. Don't use it any more.`;

const issueGrantSteer = (repo: string): string =>
  `The operator allowed this session to create issues in \`${repo}\`. Call \`gh_create_issue\` with that repo.`;
const issueDenySteer = (repo: string): string =>
  `The operator declined creating issues in \`${repo}\`. Do not ask again or work around it: report the issue text to the operator instead.`;
const issueRevokeSteer = (repo: string): string =>
  `The operator revoked this session's permission to create issues in \`${repo}\`. Don't create any more there.`;

const STEERS: Record<RepoAccess, Record<RequestOutcome | "revoked", (repo: string) => string>> = {
  read: {
    granted: sharedRepoGrantSteer,
    denied: sharedRepoDenySteer,
    revoked: sharedRepoRevokeSteer,
  },
  create_issues: { granted: issueGrantSteer, denied: issueDenySteer, revoked: issueRevokeSteer },
};

/** One held request or outcome per access and repo. */
const heldKey = (repo: string, access: RepoAccess) => `${access}:${repo.toLowerCase()}`;

export class SharedRepoRequestService {
  readonly #held: HeldRequests<SharedRepoRequest>;
  readonly #now: () => number;

  constructor(deps: {
    events: Pick<EventHub, "emit" | "subscribe">;
    now?: () => number;
    steer?: RequestSteer;
    steerDelayMs?: number;
  }) {
    this.#now = deps.now ?? Date.now;
    this.#held = new HeldRequests({
      events: deps.events,
      event: SHARED_REPO_REQUEST_EVENT,
      tag: TAG,
      steer: deps.steer,
      steerDelayMs: deps.steerDelayMs,
      steerText: (_key, outcome, { repo, access }) => STEERS[access][outcome](repo),
    });
  }

  get(sessionId: string): SharedRepoRequest | null {
    return this.#held.get(sessionId);
  }

  snapshot(): Record<string, SharedRepoRequest> {
    return this.#held.snapshot();
  }

  request(
    sessionId: string,
    repo: string,
    reason: string,
    access: RepoAccess = "read",
  ): HeldRequestState<SharedRepoRequest> {
    return this.#held.open(sessionId, heldKey(repo, access), () => ({
      id: randomUUID(),
      repo,
      access,
      reason,
      createdAt: this.#now(),
    }));
  }

  wait(
    sessionId: string,
    requestId: string,
    ms: number,
    signal?: AbortSignal,
  ): Promise<RequestWaitResult> {
    return this.#held.wait(sessionId, requestId, ms, signal);
  }

  acknowledge(sessionId: string, repo: string, access: RepoAccess = "read"): void {
    this.#held.acknowledge(sessionId, heldKey(repo, access));
  }

  /** The session can read `repos` now, however they got there: an open request to read one of them
   *  is answered. */
  settleReady(sessionId: string, repos: readonly string[]): void {
    const open = this.#held.get(sessionId);
    if (open?.access === "read" && repos.some((r) => sameRepo(r, open.repo)))
      this.#held.resolve(sessionId, "granted");
  }

  /** The session can't read `repos` (any more): a read grant still waiting to be delivered is
   *  void. */
  dropGranted(sessionId: string, repos: readonly string[]): void {
    for (const repo of repos) this.#held.dropGranted(sessionId, heldKey(repo, "read"));
  }

  /** Resolve exactly request `requestId`; false when it is not the open one. */
  resolve(sessionId: string, requestId: string, outcome: RequestOutcome): boolean {
    if (this.#held.get(sessionId)?.id !== requestId) return false;
    return this.#held.resolve(sessionId, outcome);
  }
}

export type SharedRepoGrantResult =
  | { ok: true }
  | {
      ok: false;
      status: 404 | 409 | 502;
      code:
        | "not-found"
        | "stale-request"
        | "session-closing"
        | "not-sandboxed"
        | "app-mode-off"
        | "resume-needed"
        | "repo-unreachable"
        | "session-only"
        | "list-refused"
        | "mint-failed"
        | "not-granted";
      error: string;
    };

type Refusal = Extract<SharedRepoGrantResult, { ok: false }>;

export type CrossRepoIssueResult =
  | { ok: true; number: number; url: string }
  | {
      ok: false;
      status: 404 | 409 | 502;
      code: Refusal["code"] | "issue-refused" | "issue-outcome-unknown";
      error: string;
    };

const refuse = (status: Refusal["status"], code: Refusal["code"], error: string): Refusal => ({
  ok: false,
  status,
  code,
  error,
});

const staleRequest = () =>
  refuse(409, "stale-request", "this request is no longer open; nothing was granted");

export interface SharedRepoGrantServiceDeps {
  store: Pick<SessionStore, "get" | "setSharedRepoGrants" | "logGhGrant">;
  events?: Pick<EventHub, "emit">;
  requests: Pick<SharedRepoRequestService, "get" | "resolve" | "acknowledge">;
  source: Pick<
    AgentGhAppTokenSource,
    "sharedToken" | "checkIssueAccess" | "createIssue" | "releaseSession"
  >;
  sync: Pick<SharedRepoSync, "isPrepared" | "status" | "forget">;
  refresher: Pick<GhHostsRefresher, "isRunning" | "refreshNow">;
  appModeConfigured: () => boolean;
  /** Is the session's archive running? Its grants end partway through, before `archivedAt` is set. */
  isClosing: (sessionId: string) => boolean;
  /** Add `repo` to the project's shared repositories and bring its other live sessions up to date;
   *  an error text when the list refused it. */
  addToProject: (repoPath: string, repo: string) => Promise<string | null>;
  steer?: RequestSteer;
  now?: () => number;
}

export class SharedRepoGrantService {
  /** Per-session tail of grant/revoke/archive work, so two never interleave. */
  readonly #chains = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: SharedRepoGrantServiceDeps) {}

  /** Grant what request `requestId` asks for: to this session, or with `always` to the project.
   *  `access` is what the operator was shown; a request for anything else is not granted. */
  grant(
    sessionId: string,
    requestId: string,
    always: boolean,
    actor: string,
    access: RepoAccess = "read",
  ): Promise<SharedRepoGrantResult> {
    return this.#serial(sessionId, () => this.#grant(sessionId, requestId, always, actor, access));
  }

  /** Take back access to a repo granted to this session. The project's list is not touched. */
  revoke(
    sessionId: string,
    repo: string,
    actor: string,
    access: RepoAccess = "read",
  ): Promise<SharedRepoGrantResult> {
    return this.#serial(sessionId, () => this.#revoke(sessionId, repo, actor, access));
  }

  /** Create an issue in `repo` for a session holding a `create_issues` grant on it. Serialized with
   *  grant and revoke, so a revoke that returned is never followed by another issue. */
  createIssue(
    sessionId: string,
    repo: string,
    issue: { title: string; body: string },
  ): Promise<CrossRepoIssueResult> {
    return this.#serial(sessionId, () => this.#createIssue(sessionId, repo, issue));
  }

  /** Archive ends every grant. Call after the refresher loop stopped and before the session's
   *  tokens are released at GitHub (`GhGrantService.endForArchive`). */
  endForArchive(sessionId: string): Promise<void> {
    return this.#serial(sessionId, async () => {
      for (const g of this.#grants(sessionId)) this.#log(sessionId, g, "archive", "shepherd");
      if (this.#grants(sessionId).length > 0) this.#store(sessionId, []);
      await this.deps.sync.forget(sessionId);
    });
  }

  #serial<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.#chains.get(sessionId) ?? Promise.resolve()).then(fn);
    // The chain only orders operations; each caller gets `next`'s own outcome.
    const tail: Promise<void> = next
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.#chains.get(sessionId) === tail) this.#chains.delete(sessionId);
      });
    this.#chains.set(sessionId, tail);
    return next;
  }

  #grants(sessionId: string): SharedRepoGrant[] {
    return this.deps.store.get(sessionId)?.sharedRepoGrants ?? [];
  }

  #store(sessionId: string, sharedRepoGrants: SharedRepoGrant[]): void {
    this.deps.store.setSharedRepoGrants(sessionId, sharedRepoGrants);
    this.deps.events?.emit(SHARED_REPO_GRANTS_EVENT, { id: sessionId, sharedRepoGrants });
  }

  #now(): number {
    return (this.deps.now ?? Date.now)();
  }

  #find(sessionId: string, repo: string, access: RepoAccess): SharedRepoGrant | undefined {
    return this.#grants(sessionId).find((g) => g.access === access && sameRepo(g.repo, repo));
  }

  #log(
    sessionId: string,
    { repo, access }: Pick<SharedRepoGrant, "repo" | "access">,
    action: string,
    actor: string,
    detail: string | null = null,
  ) {
    const permission = `${access === "read" ? "repo" : "issues"}:${repo}`;
    this.deps.store.logGhGrant({ sessionId, permission, action, actor, detail, at: this.#now() });
  }

  #precheck(sessionId: string, access: RepoAccess): Refusal | null {
    const session = this.deps.store.get(sessionId);
    if (!session || session.archivedAt) return refuse(404, "not-found", "session not found");
    // A grant stored after `endForArchive` would outlive the archive and come back on restore.
    if (this.deps.isClosing(sessionId))
      return refuse(409, "session-closing", "the session is being archived");
    if (session.sandboxApplied !== "standard" && session.sandboxApplied !== "autonomous")
      return refuse(409, "not-sandboxed", "only sandboxed sessions use the App token");
    if (!this.deps.appModeConfigured())
      return refuse(409, "app-mode-off", "GitHub App mode is not configured");
    // Issues are created server-side: nothing has to reach the membrane.
    if (access === "create_issues") return null;
    // A membrane from before this feature has no dir bound, so nothing could reach it.
    if (!this.deps.refresher.isRunning(sessionId) || !this.deps.sync.isPrepared(sessionId))
      return refuse(409, "resume-needed", "Resume this session once, then grant again.");
    return null;
  }

  async #grant(
    sessionId: string,
    requestId: string,
    always: boolean,
    actor: string,
    access: RepoAccess,
  ): Promise<SharedRepoGrantResult> {
    const request = this.deps.requests.get(sessionId);
    if (!request || request.id !== requestId || request.access !== access) return staleRequest();
    if (always && access !== "read")
      return refuse(409, "session-only", "creating issues can only be allowed for one session");
    const refused = await this.#refusal(sessionId, request);
    if (refused) return refused;
    const { repo, reason } = request;
    const repoPath = this.deps.store.get(sessionId)!.repoPath;
    if (always) {
      const error = await this.deps.addToProject(repoPath, repo);
      if (error !== null) return refuse(409, "list-refused", error);
    } else if (!this.#find(sessionId, repo, access)) {
      const grant = { repo, access, grantedAt: this.#now(), grantedBy: actor };
      this.#store(sessionId, [...this.#grants(sessionId), grant]);
    }
    this.#log(sessionId, request, always ? "grant-always" : "grant", actor, reason);
    if (access === "read") {
      const refusal = await this.#tokenInPlace(sessionId, repoPath, repo);
      if (refusal) return refusal;
    }
    this.deps.requests.resolve(sessionId, requestId, "granted");
    return { ok: true };
  }

  /** Why `request` can't be granted, checked again once GitHub answered; null when it can. */
  async #refusal(sessionId: string, request: SharedRepoRequest): Promise<Refusal | null> {
    const { id, repo, access } = request;
    const refused =
      this.#precheck(sessionId, access) ?? (await this.#preflight(sessionId, repo, access));
    if (refused) return refused;
    // Denied, or the session archived, while GitHub answered: grant nothing.
    if (this.deps.requests.get(sessionId)?.id !== id) return staleRequest();
    // The archive may have started meanwhile, with the request still open.
    return this.#precheck(sessionId, access);
  }

  /** Bring a new read grant's token into the membrane, or say why it isn't there. */
  async #tokenInPlace(sessionId: string, repoPath: string, repo: string): Promise<Refusal | null> {
    await this.deps.refresher.refreshNow(sessionId);
    const status = this.deps.sync
      .status({ sessionId, repoPath })
      .find((s) => sameRepo(s.repo, repo));
    if (status?.status === "ready") return null;
    return refuse(
      502,
      "mint-failed",
      `Granted, but the token is not in place yet: ${status?.reason ?? "unknown"}`,
    );
  }

  /** Mint the token once before persisting anything, so a repo the App can't reach is refused. */
  async #preflight(sessionId: string, repo: string, access: RepoAccess): Promise<Refusal | null> {
    const parsed = parseGithubSlug(repo);
    if (!parsed) return refuse(409, "repo-unreachable", `${repo} is not a GitHub owner/name`);
    try {
      const { source } = this.deps;
      const reachable =
        access === "read"
          ? (await source.sharedToken(parsed, sessionId)) !== null
          : await source.checkIssueAccess(parsed, sessionId);
      return reachable ? null : refuse(409, "app-mode-off", "GitHub App mode is not configured");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return err instanceof GithubAppConfigError
        ? refuse(409, "repo-unreachable", message)
        : refuse(502, "mint-failed", message);
    }
  }

  async #createIssue(
    sessionId: string,
    repo: string,
    issue: { title: string; body: string },
  ): Promise<CrossRepoIssueResult> {
    const refused = this.#precheck(sessionId, "create_issues");
    if (refused) return refused;
    const parsed = parseGithubSlug(repo);
    const target = this.#find(sessionId, repo, "create_issues");
    if (!parsed || !target)
      return refuse(404, "not-granted", `creating issues in ${repo} is not granted`);
    try {
      const created = await this.deps.source.createIssue(parsed, sessionId, {
        title: redactSecretText(issue.title),
        body: composeIssueBody(redactSecretText(issue.body)),
      });
      if (!created) return refuse(409, "app-mode-off", "GitHub App mode is not configured");
      this.#log(sessionId, target, "issue-created", "agent", created.url);
      this.deps.requests.acknowledge(sessionId, repo, "create_issues");
      return { ok: true, ...created };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (err instanceof IssueOutcomeUnknownError) {
        this.#log(sessionId, target, "issue-create-unknown", "agent", error);
        return { ok: false, status: 502, code: "issue-outcome-unknown", error };
      }
      return { ok: false, status: 502, code: "issue-refused", error };
    }
  }

  async #revoke(
    sessionId: string,
    repo: string,
    actor: string,
    access: RepoAccess,
  ): Promise<SharedRepoGrantResult> {
    const session = this.deps.store.get(sessionId);
    if (!session) return refuse(404, "not-found", "session not found");
    const grants = this.#grants(sessionId);
    const remaining = grants.filter((g) => g.access !== access || !sameRepo(g.repo, repo));
    if (remaining.length === grants.length)
      return refuse(404, "not-granted", `${repo} is not granted to this session`);
    this.#store(sessionId, remaining);
    this.#log(sessionId, { repo, access }, "revoke", actor);
    if (access === "create_issues") {
      await this.#releaseIssueToken(sessionId, repo);
      this.deps.requests.acknowledge(sessionId, repo, access);
      this.#steerRevoked(sessionId, repo, access);
      return { ok: true };
    }
    // The sync drops the token from the membrane, then revokes it at GitHub.
    await this.deps.refresher.refreshNow(sessionId);
    // A grant steer still held for this repo would now be wrong: drop it.
    this.deps.requests.acknowledge(sessionId, repo);
    // Still on the project's list: the session keeps its access, so don't say otherwise.
    const listed = this.deps.sync
      .status({ sessionId, repoPath: session.repoPath })
      .some((s) => sameRepo(s.repo, repo));
    if (!listed) this.#steerRevoked(sessionId, repo, access);
    return { ok: true };
  }

  #steerRevoked(sessionId: string, repo: string, access: RepoAccess): void {
    const { steer } = this.deps;
    if (steer) void sendRequestSteer(TAG, steer, sessionId, STEERS[access].revoked(repo));
  }

  /** End the server-held issue token at GitHub too. It never left this process, so a failure only
   *  means GitHub keeps an unused token until it expires (≤ 1 h). */
  async #releaseIssueToken(sessionId: string, repo: string): Promise<void> {
    const issues = parseGithubSlug(repo);
    if (!issues) return;
    const r = await this.deps.source.releaseSession(sessionId, { issues });
    if (r.ok) return;
    console.warn(`[${TAG}] ${sessionId}: issue token for ${repo} not revoked: ${r.failure}`);
    const target = { repo, access: "create_issues" as const };
    this.#log(sessionId, target, "github-revoke-failed", "shepherd", r.failure);
  }
}
