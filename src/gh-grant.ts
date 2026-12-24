/**
 * Opt-in gh permission grants for sandboxed task sessions in GitHub App mode (issue #4119).
 *
 * The default App token (`AGENT_GH_APP_PERMISSIONS`) has no `workflows`, so a push that touches
 * `.github/workflows/*` is refused. Instead of improvising, the agent raises a **gh permission
 * request** (`gh_request_permission` MCP tool → {@link GhPermissionRequestService}); the operator
 * answers Grant or Deny. A grant ({@link GhGrantService}) is persisted on the session
 * (`sessions.ghGrantsJson`), audited (`gh_grant_log`), and widens only that session's minted token —
 * the live membrane file is re-minted at once (`GhHostsRefresher.refreshNow`) and on every refresh
 * after. Revoke and archive write a default token back and then revoke the session's widened
 * tokens at GitHub (`releaseSession`), so a copied token stops working at once (or, if GitHub
 * can't be reached, when it expires within 1 h).
 *
 * Requests live in memory on purpose, like Login Requests (src/login-request.ts): one open request
 * per session, with the wait and steer mechanics of src/held-requests.ts.
 *
 * An answer no waiting call received (the agent stopped polling) is steered into the session after
 * a short grace window, unless the agent's own next call picks it up first; a revoke always steers.
 */
import { randomUUID } from "node:crypto";
import {
  GithubAppConfigError,
  type AgentGhAppTokenSource,
  type GhOptInPermission,
  type ReleaseScope,
} from "./agent-gh-app";
import type { GhGrant } from "./agent-gh-env";
import type { EventHub } from "./events";
import {
  HeldRequests,
  sendRequestSteer,
  type RequestOutcome,
  type RequestSteer,
  type RequestWaitResult,
} from "./held-requests";
import type { GhHostsRefresher } from "./membrane-state";
import type { SessionStore } from "./store";

export interface GhPermissionRequest {
  id: string;
  permission: GhOptInPermission;
  reason: string;
  /** The files the agent says need the permission (e.g. `.github/workflows/ci.yml`); may be []. */
  files: string[];
  createdAt: number;
}

export type GhPermissionOutcome = RequestOutcome;
export type GhPermissionWaitResult = RequestWaitResult;

/** Event carrying a session's current request (`null` once resolved or dropped). */
export const GH_PERMISSION_REQUEST_EVENT = "session:gh-permission-request";
/** Event carrying a session's active grants after every grant / revoke / archive. */
export const GH_GRANTS_EVENT = "session:gh-grants";

/** Steer for a grant the agent's waiting call didn't receive. */
export const ghGrantSteer = (permission: GhOptInPermission): string =>
  `The operator granted the \`${permission}\` permission for the rest of this session. Push again: your gh/git credentials already carry it.`;
/** Steer for a denial the agent's waiting call didn't receive. */
export const ghDenySteer = (permission: GhOptInPermission): string =>
  `The operator declined the \`${permission}\` permission. Do not ask again or work around it: report that the change needs a manual push, and stop.`;
/** Steer for a revoked grant. */
export const ghRevokeSteer = (permission: GhOptInPermission): string =>
  `The operator revoked the \`${permission}\` permission for this session. Don't push changes that need it; if one is still needed, report that it needs a manual push.`;

const TAG = "gh-grant";

export type GhPermissionRequestState =
  { status: "open"; request: GhPermissionRequest } | { status: GhPermissionOutcome };

/** The session's open gh permission request ({@link HeldRequests}, keyed by permission). */
export class GhPermissionRequestService {
  readonly #held: HeldRequests<GhPermissionRequest>;
  readonly #now: () => number;

  constructor(deps: {
    events: Pick<EventHub, "emit" | "subscribe">;
    now?: () => number;
    /** Steers an answer still undelivered after `steerDelayMs`; absent = no steers. */
    steer?: RequestSteer;
    steerDelayMs?: number;
  }) {
    this.#now = deps.now ?? Date.now;
    this.#held = new HeldRequests({
      events: deps.events,
      event: GH_PERMISSION_REQUEST_EVENT,
      tag: TAG,
      steer: deps.steer,
      steerDelayMs: deps.steerDelayMs,
      steerText: (_key, outcome, { permission }) =>
        outcome === "granted" ? ghGrantSteer(permission) : ghDenySteer(permission),
    });
  }

  get(sessionId: string): GhPermissionRequest | null {
    return this.#held.get(sessionId);
  }

  /** Every open request, keyed by session id (bootstrap GET). */
  snapshot(): Record<string, GhPermissionRequest> {
    return this.#held.snapshot();
  }

  /**
   * Open (or re-attach to) the session's request for `permission`. While one is open for the same
   * permission it is returned unchanged (its reason/files kept). A request for this permission
   * answered while no call waited returns that outcome, once.
   */
  request(
    sessionId: string,
    permission: GhOptInPermission,
    reason: string,
    files: string[],
  ): GhPermissionRequestState {
    const state = this.#held.open(sessionId, permission, () => ({
      id: randomUUID(),
      permission,
      reason,
      files,
      createdAt: this.#now(),
    }));
    // One opt-in permission exists, so an open request always has the same key; were there a
    // second, the agent would attach to the open one first.
    return state.status === "busy" ? { status: "open", request: state.request } : state;
  }

  /** Wait up to `ms` for request `requestId` to resolve; see {@link HeldRequests.wait}. */
  wait(
    sessionId: string,
    requestId: string,
    ms: number,
    signal?: AbortSignal,
  ): Promise<GhPermissionWaitResult> {
    return this.#held.wait(sessionId, requestId, ms, signal);
  }

  /** Drop `permission`'s held outcome so no steer repeats it: the agent learned it another way
   *  (its call hit the already-granted shortcut), or a revoke superseded it. */
  acknowledge(sessionId: string, permission: GhOptInPermission): void {
    this.#held.acknowledge(sessionId, permission);
  }

  /** Resolve the session's open request. False when it has none. */
  resolve(sessionId: string, outcome: GhPermissionOutcome): boolean {
    return this.#held.resolve(sessionId, outcome);
  }
}

/** Why a grant or revoke was refused — `code` is stable for clients, `error` is for the operator. */
export type GhGrantResult =
  | { ok: true }
  | {
      ok: false;
      status: 404 | 409 | 502;
      code:
        | "not-found"
        | "not-sandboxed"
        | "app-mode-off"
        | "no-membrane-token"
        | "installation-lacks-permission"
        | "mint-failed"
        | "not-granted";
      error: string;
    };

export interface GhGrantServiceDeps {
  store: Pick<SessionStore, "get" | "setGhGrants" | "logGhGrant">;
  events?: Pick<EventHub, "emit">;
  requests: Pick<GhPermissionRequestService, "get" | "resolve" | "acknowledge">;
  /** The App token source the spawn path and the refresher share (its minter + caches). */
  source: AgentGhAppTokenSource;
  refresher: Pick<GhHostsRefresher, "isRunning" | "refreshNow">;
  /** Is GitHub App mode configured? */
  appModeConfigured: () => boolean;
  /** Tells the agent about a revoke; absent = no steer. */
  steer?: RequestSteer;
  now?: () => number;
}

const refuse = (
  status: 404 | 409 | 502,
  code: Extract<GhGrantResult, { ok: false }>["code"],
  error: string,
): GhGrantResult => ({ ok: false, status, code, error });

export class GhGrantService {
  /** Per-session tail of grant/revoke/archive work, so two never interleave. */
  readonly #chains = new Map<string, Promise<void>>();

  constructor(private readonly deps: GhGrantServiceDeps) {}

  /** Grant `permission` to `sessionId` (the operator answered its request with Grant). */
  grant(sessionId: string, permission: GhOptInPermission, actor: string): Promise<GhGrantResult> {
    return this.#serial(sessionId, () => this.#grant(sessionId, permission, actor));
  }

  /** Revoke `permission` from `sessionId`; its widened token is revoked at GitHub too. */
  revoke(sessionId: string, permission: GhOptInPermission, actor: string): Promise<GhGrantResult> {
    return this.#serial(sessionId, () => this.#revoke(sessionId, permission, actor));
  }

  /** Archive ends every grant. Call after the session's refresher loop has stopped. Never throws. */
  endForArchive(sessionId: string): Promise<void> {
    return this.#serial(sessionId, () => this.#endForArchive(sessionId));
  }

  #serial<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#chains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn);
    // The chain only orders operations (it never rejects); each caller gets `next`'s own outcome.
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

  #now(): number {
    return (this.deps.now ?? Date.now)();
  }

  #emit(sessionId: string, ghGrants: GhGrant[]): void {
    this.deps.events?.emit(GH_GRANTS_EVENT, { id: sessionId, ghGrants });
  }

  /** The preconditions a grant needs, or the refusal. */
  #precheck(sessionId: string): GhGrantResult | null {
    const session = this.deps.store.get(sessionId);
    if (!session || session.archivedAt) return refuse(404, "not-found", "session not found");
    if (session.sandboxApplied !== "standard" && session.sandboxApplied !== "autonomous")
      return refuse(409, "not-sandboxed", "only sandboxed sessions use the App token");
    if (!this.deps.appModeConfigured())
      return refuse(409, "app-mode-off", "GitHub App mode is not configured");
    if (!this.deps.refresher.isRunning(sessionId))
      return refuse(409, "no-membrane-token", "the session's membrane has no App token to widen");
    return null;
  }

  async #grant(
    sessionId: string,
    permission: GhOptInPermission,
    actor: string,
  ): Promise<GhGrantResult> {
    const session = this.deps.store.get(sessionId);
    if (session?.ghGrants?.some((g) => g.permission === permission)) {
      this.deps.requests.resolve(sessionId, "granted");
      return { ok: true };
    }
    const refused = this.#precheck(sessionId);
    if (refused || !session) return refused ?? refuse(404, "not-found", "session not found");
    const extra = [...(session.ghGrants ?? []).map((g) => g.permission), permission];
    const preflight = await this.#preflight(session.repoPath, sessionId, permission, extra);
    if (preflight) return preflight;
    const reason = this.deps.requests.get(sessionId)?.reason ?? null;
    const grants: GhGrant[] = [
      ...(session.ghGrants ?? []),
      { permission, grantedAt: this.#now(), grantedBy: actor },
    ];
    this.deps.store.setGhGrants(sessionId, grants);
    this.#log(sessionId, permission, "grant", actor, reason);
    this.#emit(sessionId, grants);
    await this.deps.refresher.refreshNow(sessionId);
    this.deps.requests.resolve(sessionId, "granted");
    return { ok: true };
  }

  /** Mint the widened token once before persisting anything: a 422 means the App installation
   *  itself lacks the permission, which only the operator can fix on GitHub. */
  async #preflight(
    repoPath: string,
    sessionId: string,
    permission: GhOptInPermission,
    extra: GhOptInPermission[],
  ): Promise<GhGrantResult | null> {
    try {
      const minted = await this.deps.source(repoPath, { extra, sessionId });
      if (!minted) return refuse(409, "app-mode-off", "GitHub App mode is not configured");
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof GithubAppConfigError && err.status === 422) {
        return refuse(
          409,
          "installation-lacks-permission",
          `The GitHub App installation lacks \`${permission}: write\`. Grant it on the App installation first. (${message})`,
        );
      }
      return refuse(502, "mint-failed", message);
    }
  }

  async #revoke(
    sessionId: string,
    permission: GhOptInPermission,
    actor: string,
  ): Promise<GhGrantResult> {
    const session = this.deps.store.get(sessionId);
    if (!session) return refuse(404, "not-found", "session not found");
    const current = session.ghGrants ?? [];
    if (!current.some((g) => g.permission === permission))
      return refuse(404, "not-granted", `\`${permission}\` is not granted to this session`);
    const remaining = current.filter((g) => g.permission !== permission);
    this.deps.store.setGhGrants(sessionId, remaining);
    this.#log(sessionId, permission, "revoke", actor, null);
    this.#emit(sessionId, remaining);
    if (remaining.length === 0) {
      // The file gets a default token first; only then are the widened ones revoked at GitHub.
      await this.deps.refresher.refreshNow(sessionId);
      await this.#release(sessionId, permission);
    } else {
      // Releasing revokes EVERY widened token of the session — the remaining set's fresh one too,
      // so release first and mint the remaining set afterwards.
      await this.#release(sessionId, permission);
      await this.deps.refresher.refreshNow(sessionId);
    }
    // A grant steer still held for this permission would now be wrong: drop it.
    this.deps.requests.acknowledge(sessionId, permission);
    if (this.deps.steer)
      void sendRequestSteer(TAG, this.deps.steer, sessionId, ghRevokeSteer(permission));
    return { ok: true };
  }

  async #endForArchive(sessionId: string): Promise<void> {
    const grants = this.deps.store.get(sessionId)?.ghGrants ?? [];
    if (grants.length > 0) {
      this.deps.store.setGhGrants(sessionId, []);
      for (const g of grants) this.#log(sessionId, g.permission, "archive", "shepherd", null);
      this.#emit(sessionId, []);
    }
    // Nothing granted and nothing revoked (the common archive) leaves no audit row.
    const permissions = grants.map((g) => g.permission).join(",") || "-";
    // "all": the tokens of the repos shared with the session end here too.
    await this.#release(sessionId, permissions, "all", grants.length === 0);
  }

  /** Revoke the session's own tokens (`which`) at GitHub and audit the outcome (`quietIfNone`: skip
   *  the row when there was nothing to revoke). Never throws. */
  async #release(
    sessionId: string,
    permission: string,
    which: ReleaseScope = "widened",
    quietIfNone = false,
  ): Promise<void> {
    const r = await this.deps.source.releaseSession(sessionId, which);
    if (r.ok && r.revoked === 0 && quietIfNone) return;
    if (r.ok) {
      this.#log(sessionId, permission, "github-revoke", "shepherd", `${r.revoked} token(s)`);
      return;
    }
    console.warn(
      `[sandbox] ${sessionId}: gh token not revoked at GitHub (expires within 1 h): ${r.failure}`,
    );
    this.#log(sessionId, permission, "github-revoke-failed", "shepherd", r.failure);
  }

  #log(
    sessionId: string,
    permission: string,
    action: string,
    actor: string,
    detail: string | null,
  ): void {
    this.deps.store.logGhGrant({ sessionId, permission, action, actor, detail, at: this.#now() });
  }
}
