/**
 * Asking for, granting and revoking read access to another GitHub repo from a sandboxed session
 * (GitHub App mode; what a grant does to the membrane is in src/shared-repos.ts).
 *
 * The agent calls `gh_request_repo_access`; the operator answers **This session** (kept on the
 * session, `sessions.sharedRepoGrantsJson`), **Always for this repo** (joins the project's
 * `sharedRepos` list) or **Deny**. Every answer names the request it answers by id, so a client
 * can only ever grant the repo it showed. Kept apart from gh permission requests (src/gh-grant.ts):
 * clients that know only those never see, and can't answer, a shared-repo request.
 */
import { randomUUID } from "node:crypto";
import { GithubAppConfigError, type AgentGhAppTokenSource } from "./agent-gh-app";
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
import type { GhHostsRefresher } from "./membrane-state";
import { sameRepo, type SharedRepoSync } from "./shared-repos";
import type { SessionStore } from "./store";

export interface SharedRepoRequest {
  id: string;
  /** `owner/name`. */
  repo: string;
  reason: string;
  createdAt: number;
}

/** A repo the operator shared with one session. */
export interface SharedRepoGrant {
  repo: string;
  grantedAt: number;
  /** `operator` (cookie session) or `token:<name>` (an access token). */
  grantedBy: string;
}

export const SHARED_REPO_REQUEST_EVENT = "session:shared-repo-request";
/** Event carrying a session's own grants after every grant / revoke / archive. */
export const SHARED_REPO_GRANTS_EVENT = "session:shared-repo-grants";

const TAG = "shared-repo-grant";

export const sharedRepoCloneUrl = (repo: string): string => `https://github.com/${repo}.git`;

const sharedRepoGrantSteer = (repo: string): string =>
  `The operator granted read access to \`${repo}\`. Clone it from ${sharedRepoCloneUrl(repo)} or use \`gh -R ${repo}\`: your credentials already carry it.`;
const sharedRepoDenySteer = (repo: string): string =>
  `The operator declined access to \`${repo}\`. Do not ask again or work around it: continue without it, or report what you are missing and stop.`;
const sharedRepoRevokeSteer = (repo: string): string =>
  `The operator revoked this session's access to \`${repo}\`. Don't use it any more.`;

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
      steerText: (_key, outcome, { repo }) =>
        outcome === "granted" ? sharedRepoGrantSteer(repo) : sharedRepoDenySteer(repo),
    });
  }

  get(sessionId: string): SharedRepoRequest | null {
    return this.#held.get(sessionId);
  }

  snapshot(): Record<string, SharedRepoRequest> {
    return this.#held.snapshot();
  }

  request(sessionId: string, repo: string, reason: string): HeldRequestState<SharedRepoRequest> {
    return this.#held.open(sessionId, repo.toLowerCase(), () => ({
      id: randomUUID(),
      repo,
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

  acknowledge(sessionId: string, repo: string): void {
    this.#held.acknowledge(sessionId, repo.toLowerCase());
  }

  /** The session can read `repos` now, however they got there: an open request for one of them is
   *  answered. */
  settleReady(sessionId: string, repos: readonly string[]): void {
    const open = this.#held.get(sessionId);
    if (open && repos.some((r) => sameRepo(r, open.repo))) this.#held.resolve(sessionId, "granted");
  }

  /** The session can't read `repos` (any more): a grant still waiting to be delivered is void. */
  dropGranted(sessionId: string, repos: readonly string[]): void {
    for (const repo of repos) this.#held.dropGranted(sessionId, repo.toLowerCase());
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
        | "not-sandboxed"
        | "app-mode-off"
        | "resume-needed"
        | "repo-unreachable"
        | "list-refused"
        | "mint-failed"
        | "not-granted";
      error: string;
    };

type Refusal = Extract<SharedRepoGrantResult, { ok: false }>;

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
  source: Pick<AgentGhAppTokenSource, "sharedToken">;
  sync: Pick<SharedRepoSync, "isPrepared" | "status" | "forget">;
  refresher: Pick<GhHostsRefresher, "isRunning" | "refreshNow">;
  appModeConfigured: () => boolean;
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

  /** Grant what request `requestId` asks for: to this session, or with `always` to the project. */
  grant(
    sessionId: string,
    requestId: string,
    always: boolean,
    actor: string,
  ): Promise<SharedRepoGrantResult> {
    return this.#serial(sessionId, () => this.#grant(sessionId, requestId, always, actor));
  }

  /** Take back a repo granted to this session. The project's list is not touched. */
  revoke(sessionId: string, repo: string, actor: string): Promise<SharedRepoGrantResult> {
    return this.#serial(sessionId, () => this.#revoke(sessionId, repo, actor));
  }

  /** Archive ends every grant. Call after the refresher loop stopped and before the session's
   *  tokens are released at GitHub (`GhGrantService.endForArchive`). */
  endForArchive(sessionId: string): Promise<void> {
    return this.#serial(sessionId, async () => {
      for (const g of this.#grants(sessionId)) this.#log(sessionId, g.repo, "archive", "shepherd");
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

  #log(
    sessionId: string,
    repo: string,
    action: string,
    actor: string,
    detail: string | null = null,
  ) {
    const permission = `repo:${repo}`;
    this.deps.store.logGhGrant({ sessionId, permission, action, actor, detail, at: this.#now() });
  }

  #precheck(sessionId: string): Refusal | null {
    const session = this.deps.store.get(sessionId);
    if (!session || session.archivedAt) return refuse(404, "not-found", "session not found");
    if (session.sandboxApplied !== "standard" && session.sandboxApplied !== "autonomous")
      return refuse(409, "not-sandboxed", "only sandboxed sessions use the App token");
    if (!this.deps.appModeConfigured())
      return refuse(409, "app-mode-off", "GitHub App mode is not configured");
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
  ): Promise<SharedRepoGrantResult> {
    const request = this.deps.requests.get(sessionId);
    if (!request || request.id !== requestId) return staleRequest();
    const refused = this.#precheck(sessionId) ?? (await this.#preflight(sessionId, request.repo));
    if (refused) return refused;
    // Denied, or the session archived, while GitHub answered: grant nothing.
    if (this.deps.requests.get(sessionId)?.id !== requestId) return staleRequest();
    const { repo, reason } = request;
    const repoPath = this.deps.store.get(sessionId)!.repoPath;
    if (always) {
      const error = await this.deps.addToProject(repoPath, repo);
      if (error !== null) return refuse(409, "list-refused", error);
    } else if (!this.#grants(sessionId).some((g) => sameRepo(g.repo, repo))) {
      const grant = { repo, grantedAt: this.#now(), grantedBy: actor };
      this.#store(sessionId, [...this.#grants(sessionId), grant]);
    }
    this.#log(sessionId, repo, always ? "grant-always" : "grant", actor, reason);
    await this.deps.refresher.refreshNow(sessionId);
    const status = this.deps.sync
      .status({ sessionId, repoPath })
      .find((s) => sameRepo(s.repo, repo));
    if (status?.status !== "ready")
      return refuse(
        502,
        "mint-failed",
        `Granted, but the token is not in place yet: ${status?.reason ?? "unknown"}`,
      );
    this.deps.requests.resolve(sessionId, requestId, "granted");
    return { ok: true };
  }

  /** Mint the token once before persisting anything, so a repo the App can't reach is refused. */
  async #preflight(sessionId: string, repo: string): Promise<Refusal | null> {
    const parsed = parseGithubSlug(repo);
    if (!parsed) return refuse(409, "repo-unreachable", `${repo} is not a GitHub owner/name`);
    try {
      const minted = await this.deps.source.sharedToken(parsed, sessionId);
      return minted ? null : refuse(409, "app-mode-off", "GitHub App mode is not configured");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return err instanceof GithubAppConfigError
        ? refuse(409, "repo-unreachable", message)
        : refuse(502, "mint-failed", message);
    }
  }

  async #revoke(sessionId: string, repo: string, actor: string): Promise<SharedRepoGrantResult> {
    const session = this.deps.store.get(sessionId);
    if (!session) return refuse(404, "not-found", "session not found");
    const grants = this.#grants(sessionId);
    const remaining = grants.filter((g) => !sameRepo(g.repo, repo));
    if (remaining.length === grants.length)
      return refuse(404, "not-granted", `${repo} is not granted to this session`);
    this.#store(sessionId, remaining);
    this.#log(sessionId, repo, "revoke", actor);
    // The sync drops the token from the membrane, then revokes it at GitHub.
    await this.deps.refresher.refreshNow(sessionId);
    // A grant steer still held for this repo would now be wrong: drop it.
    this.deps.requests.acknowledge(sessionId, repo);
    const { steer, sync } = this.deps;
    // Still on the project's list: the session keeps its access, so don't say otherwise.
    const listed = sync
      .status({ sessionId, repoPath: session.repoPath })
      .some((s) => sameRepo(s.repo, repo));
    if (steer && !listed) void sendRequestSteer(TAG, steer, sessionId, sharedRepoRevokeSteer(repo));
    return { ok: true };
  }
}
