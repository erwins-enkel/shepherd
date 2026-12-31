/**
 * GitHub App mode for task-agent gh credentials. Shepherd holds the App's ID and private key
 * host-side (the key is never bound into a membrane) and, per task spawn, mints a short-lived
 * installation access token scoped to the session's own GitHub repo — instead of handing agents
 * the operator's token, which usually spans every repo of the operator's account and orgs.
 *
 * Flow: App JWT (RS256) → `GET /repos/{owner}/{repo}/installation` (cached per owner/repo) →
 * `POST /app/installations/{id}/access_tokens` limited to that one repo (cached per installation +
 * repo, reused until {@link TOKEN_REFRESH_MARGIN_MS} before expiry). A session the operator granted
 * an opt-in permission ({@link GH_OPT_IN_PERMISSIONS}, #4119) gets a WIDENED token, cached per
 * session — never shared with another session or a default caller — and revoked at GitHub by
 * {@link GithubAppTokenMinter.releaseSession} once the grant ends. A repo shared with the session
 * (src/shared-repos.ts) gets its own read-only token ({@link SHARED_REPO_PERMISSIONS}), also cached
 * and revoked per session: one installation token can't span accounts. Issues in another repo are
 * created here, with a token no session ever sees ({@link CREATE_ISSUE_PERMISSIONS}). Every failure throws; the
 * callers (`prepareMembraneGhHosts`, `GhHostsRefresher`) then give the membrane NO token, never a
 * fallback.
 */

import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { OwnerOnlyFileError, readOwnerOnlyFile } from "./owner-only-file";
import { execGit } from "./safe-git";
import { parseGithubSlug, parseRemote, type GithubRepo } from "./forge/remote";
import {
  AGENT_GH_APP_ID_ENV,
  AGENT_GH_APP_KEY_FILE_ENV,
  agentGhAppConfigured,
  GH_OPT_IN_PERMISSIONS,
  type GhOptInPermission,
} from "./agent-gh-env";

export { AGENT_GH_APP_ID_ENV, AGENT_GH_APP_KEY_FILE_ENV, type GhOptInPermission };
export { parseGithubSlug } from "./forge/remote";

const GITHUB_API = "https://api.github.com";
/** One deadline for all API calls of a single mint, so a GitHub outage delays a spawn ≤ this. */
const API_TIMEOUT_MS = 10_000;
/** Reuse a minted token until it is this close to expiry (GitHub issues them for 1 h): a spawn
 *  always starts with ≥ 20 min, and `GhHostsRefresher`'s 5-min ticks re-mint before a live
 *  membrane's token gets within 15 min of expiry. */
const TOKEN_REFRESH_MARGIN_MS = 20 * 60_000;
/** After a failed App bot-user lookup, how long {@link AgentGhAppTokenSource.botUserId} answers
 *  null before asking GitHub again — the drain re-checks a refused issue on a cooldown. */
const BOT_ID_RETRY_MS = 5 * 60_000;

/** What a task agent's token may do: push + PRs + issues, read CI. Nothing org- or admin-level. */
export const AGENT_GH_APP_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  metadata: "read",
  checks: "read",
  statuses: "read",
  actions: "read",
} as const;

/** What a session may do in a repo shared with it: read code, issues and PRs. Never a write. */
const SHARED_REPO_PERMISSIONS = {
  contents: "read",
  pull_requests: "read",
  issues: "read",
  metadata: "read",
} as const;

/** The token {@link GithubAppTokenMinter.createIssue} posts with. GitHub has no create-only
 *  permission, so this token stays in the server and never reaches a session. */
const CREATE_ISSUE_PERMISSIONS = { issues: "write", metadata: "read" } as const;

/** Which of a session's own tokens {@link GithubAppTokenMinter.releaseSession} ends: every one, the
 *  widened ones (#4119), or those of one repo it may read (`shared`) or create issues in
 *  (`issues`). */
export type ReleaseScope = "all" | "widened" | { shared: GithubRepo } | { issues: GithubRepo };

/** A widened mint (#4119): the opt-in permissions to add, and the session the token belongs to. */
export interface AgentGhAppTokenOptions {
  extra?: readonly GhOptInPermission[];
  /** Required with a non-empty `extra`: widened tokens are cached and revoked per session. */
  sessionId?: string;
}

/** {@link GithubAppTokenMinter.releaseSession}'s outcome: how many tokens GitHub revoked,
 *  or why one could not be (it then stays valid until it expires, ≤ 1 h). */
export type ReleaseSessionResult = { ok: true; revoked: number } | { ok: false; failure: string };

/** A minted installation token and when GitHub expires it (epoch ms). */
export interface AgentGhAppToken {
  token: string;
  expiresAt: number;
}

/**
 * App mode cannot work until the operator changes something: App vars unset/half-set, a
 * non-numeric App ID, an unusable key file, a non-GitHub repo, or GitHub refusing the App itself —
 * 404 (not installed / installation gone), 401 (JWT rejected: wrong App ID or revoked key), 422
 * (permissions or the repo not granted to the installation). Every other failure — network,
 * timeout, 5xx, 403/429 rate limits, a malformed response — is transient: a live membrane's
 * refresh keeps its still-valid token through it, but drops the token at once on this error.
 */
export class GithubAppConfigError extends Error {
  override name = "GithubAppConfigError";
  /** The GitHub HTTP status behind it, when GitHub refused (422 = permission not on the App). */
  readonly status?: number;
  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options);
    this.status = options?.status;
  }
}

/** GitHub may or may not have created the issue (timeout, network, 5xx, unreadable success): a
 *  retry could file it twice. */
export class IssueOutcomeUnknownError extends Error {
  override name = "IssueOutcomeUnknownError";
}

/** HTTP statuses that mean the App/installation itself is refused (see GithubAppConfigError). */
const CONFIG_STATUSES = new Set([401, 404, 422]);

/**
 * The GitHub repo of `repoPath`'s `origin` remote, or null when origin is absent or not on
 * github.com. `origin` is the clone's push target — in fork mode the fork, not the upstream the
 * forge reads issues/PRs from — because pushing is what the agent's token must always allow.
 */
export async function githubOriginRepo(repoPath: string): Promise<GithubRepo | null> {
  const url = await execGit(["-C", repoPath, "remote", "get-url", "origin"], {
    timeout: 10_000,
  }).then(
    (r) => r.stdout.trim(),
    () => null, // no origin, or not a repo
  );
  const parsed = url ? parseRemote(url) : null;
  if (parsed?.host.toLowerCase() !== "github.com") return null;
  return parseGithubSlug(parsed.slug);
}

/**
 * The App's private key from `path`. Throws {@link GithubAppConfigError} when it is missing,
 * unreadable, not a regular file, accessible by group/other, or not an RSA private key. Messages
 * name the path, never the key.
 */
export async function loadGithubAppKey(path: string): Promise<KeyObject> {
  const bad = (why: string, cause?: unknown) =>
    new GithubAppConfigError(`${AGENT_GH_APP_KEY_FILE_ENV}: ${path} ${why}`, { cause });
  let pem: string;
  try {
    pem = await readOwnerOnlyFile(path);
  } catch (err) {
    if (err instanceof OwnerOnlyFileError) {
      throw bad(
        err.problem === "not-regular"
          ? "is not a regular file"
          : "is readable by group/other (chmod 600)",
        err,
      );
    }
    throw bad(`cannot be read (${(err as NodeJS.ErrnoException).code ?? String(err)})`, err);
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch (err) {
    throw bad("is not a PEM private key", err);
  }
  if (key.asymmetricKeyType !== "rsa") throw bad("is not an RSA key");
  return key;
}

/** An RS256 App JWT: issued 60 s in the past (clock drift), valid 9 min — GitHub caps it at 10. */
export function githubAppJwt(appId: string, key: KeyObject, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const input = `${part({ alg: "RS256", typ: "JWT" })}.${part({
    iat: now - 60,
    exp: now + 540,
    iss: Number(appId),
  })}`;
  return `${input}.${sign("sha256", Buffer.from(input), key).toString("base64url")}`;
}

export interface GithubAppMinterDeps {
  /** Numeric App ID (the JWT `iss`). */
  appId: string;
  /** The App's private key; called on every {@link GithubAppTokenMinter.token}, so a key that
   *  turns missing/insecure fails closed even while a minted token is cached. Any failure counts
   *  as a {@link GithubAppConfigError}. */
  loadKey: () => Promise<KeyObject>;
  /** default global `fetch`. */
  fetch?: typeof fetch;
  /** default `Date.now`. */
  now?: () => number;
  /** Deadline for one mint's API calls; default {@link API_TIMEOUT_MS}. */
  timeoutMs?: number;
}

interface ApiResult {
  status: number;
  json: unknown;
}

/** GitHub's own error `message`, printable-ASCII and bounded, for a log line; "" when absent. */
function apiMessage(json: unknown): string {
  const m = (json as { message?: unknown } | null)?.message;
  return typeof m === "string" && m ? ` (${m.replace(/[^ -~]/g, "?").slice(0, 200)})` : "";
}

/** An API refusal as an error: {@link GithubAppConfigError} when the status says the App itself
 *  is refused, a plain (transient) Error otherwise. */
function httpError(what: string, r: ApiResult): Error {
  const message = `${what}: HTTP ${r.status}${apiMessage(r.json)}`;
  return CONFIG_STATUSES.has(r.status)
    ? new GithubAppConfigError(message, { status: r.status })
    : new Error(message);
}

/** The sorted, de-duplicated opt-in list: one permission set, one cache key. */
function normalizeExtra(extra: readonly GhOptInPermission[] | undefined): GhOptInPermission[] {
  return [...new Set(extra ?? [])].sort();
}

/** A `201` access-token body as a token + expiry, or null when malformed. */
function parseMinted(json: unknown): AgentGhAppToken | null {
  const body = json as { token?: unknown; expires_at?: unknown } | null;
  const expiresAt = typeof body?.expires_at === "string" ? Date.parse(body.expires_at) : NaN;
  if (typeof body?.token !== "string" || !body.token || !Number.isFinite(expiresAt)) return null;
  return { token: body.token, expiresAt };
}

/** GitHub names are case-insensitive: one key per repo. */
const repoKeyOf = (repo: GithubRepo) => `${repo.owner}/${repo.name}`.toLowerCase();

/** What one mint asks for. `prefix` keeps its cache entries apart from every other scope's;
 *  `owner` marks a session's own token, remembered for revocation. */
interface MintScope {
  prefix: string;
  permissions: Record<string, string>;
  owner?: { sessionId: string; purpose: string };
}

const WIDENED = "widened";
const sharedPurpose = (repo: GithubRepo) => `shared:${repoKeyOf(repo)}`;
const issuesPurpose = (repo: GithubRepo) => `issues:${repoKeyOf(repo)}`;

/** The `purpose` tag `which` ends; null = every one. */
function releasePurpose(which: ReleaseScope): string | null {
  if (which === "all") return null;
  if (which === "widened") return WIDENED;
  return "shared" in which ? sharedPurpose(which.shared) : issuesPurpose(which.issues);
}

/** A `201` create-issue body as number + URL, or null when malformed. */
function parseCreatedIssue(json: unknown): { number: number; url: string } | null {
  const body = json as { number?: unknown; html_url?: unknown } | null;
  const { number, html_url: url } = body ?? {};
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return null;
  return typeof url === "string" && url.startsWith("https://github.com/") ? { number, url } : null;
}

/**
 * Mints repo-scoped installation tokens for one App, caching installation IDs per owner/repo and
 * default-set tokens per installation + repo. A widened token (opt-in permissions) is cached per
 * session + repo + permission set instead, a shared repo's read-only token per session + repo, and
 * every such token a session got is remembered until {@link releaseSession} revokes it. Every failure throws with a reason that holds no secret —
 * a {@link GithubAppConfigError} when the App config itself is unusable.
 */
export class GithubAppTokenMinter {
  private readonly installations = new Map<string, number>();
  private readonly tokens = new Map<string, AgentGhAppToken>();
  private readonly inflight = new Map<string, Promise<AgentGhAppToken>>();
  /** Every token minted for one session alone, with its cache key, for {@link releaseSession}. */
  private readonly sessionTokens = new Map<
    string,
    { key: string; purpose: string; token: AgentGhAppToken }[]
  >();

  /** The App's bot user id once resolved; the in-flight lookup while one runs. */
  private botId: number | null = null;
  private botIdInflight: Promise<number> | null = null;

  constructor(private readonly deps: GithubAppMinterDeps) {}

  /**
   * The numeric user id of the App's bot user (`<slug>[bot]`), which authors every issue and comment
   * an agent writes in App mode (#4305). App JWT → `GET /app` (slug) → `GET /users/<slug>[bot]`
   * (public, sent unauthenticated: an App JWT only works on `/app` endpoints). Cached for the
   * minter's life; concurrent callers share one lookup. Throws on any failure.
   */
  async botUserId(): Promise<number> {
    if (this.botId !== null) return this.botId;
    this.botIdInflight ??= this.lookupBotUserId().finally(() => {
      this.botIdInflight = null;
    });
    return this.botIdInflight;
  }

  private async lookupBotUserId(): Promise<number> {
    const key = await this.deps.loadKey();
    const jwt = githubAppJwt(this.deps.appId, key, (this.deps.now ?? Date.now)());
    const signal = AbortSignal.timeout(this.deps.timeoutMs ?? API_TIMEOUT_MS);
    const app = await this.api("/app", jwt, signal, "lookup");
    if (app.status !== 200) throw httpError("GitHub App lookup", app);
    const slug = (app.json as { slug?: unknown } | null)?.slug;
    if (typeof slug !== "string" || !/^[a-z0-9-]+$/.test(slug)) {
      throw new Error("GitHub App lookup: malformed response");
    }
    const login = `${slug}[bot]`;
    const user = await this.api(
      `/users/${encodeURIComponent(login)}`,
      null,
      signal,
      "bot user lookup",
    );
    if (user.status !== 200) throw httpError(`GitHub App bot user lookup for ${login}`, user);
    const u = user.json as { id?: unknown; login?: unknown; type?: unknown } | null;
    if (
      u?.type !== "Bot" ||
      u.login !== login ||
      typeof u.id !== "number" ||
      !Number.isSafeInteger(u.id) ||
      u.id <= 0
    ) {
      throw new Error(`GitHub App bot user lookup for ${login}: unexpected response`);
    }
    this.botId = u.id;
    return u.id;
  }

  async token(repo: GithubRepo, opts: AgentGhAppTokenOptions = {}): Promise<AgentGhAppToken> {
    const extra = normalizeExtra(opts.extra);
    if (extra.length === 0)
      return this.scoped(repo, { prefix: "", permissions: AGENT_GH_APP_PERMISSIONS });
    if (!opts.sessionId) {
      throw new Error("a widened GitHub App token needs the session it belongs to");
    }
    return this.scoped(repo, {
      // A widened token is its session's own: never served to another session or a default caller.
      prefix: `s:${opts.sessionId}|${extra.join(",")}|`,
      permissions: {
        ...AGENT_GH_APP_PERMISSIONS,
        ...Object.fromEntries(extra.map((p) => [p, GH_OPT_IN_PERMISSIONS[p]])),
      },
      owner: { sessionId: opts.sessionId, purpose: WIDENED },
    });
  }

  /** `sessionId`'s own read-only token for `repo`, a repo shared with it. */
  sharedToken(repo: GithubRepo, sessionId: string): Promise<AgentGhAppToken> {
    return this.scoped(repo, {
      prefix: `ro:${sessionId}|`,
      permissions: SHARED_REPO_PERMISSIONS,
      owner: { sessionId, purpose: sharedPurpose(repo) },
    });
  }

  /** The server-held token `sessionId`'s issues in `repo` are created with. Throws when the App
   *  can't create issues there. */
  issueToken(repo: GithubRepo, sessionId: string): Promise<AgentGhAppToken> {
    return this.scoped(repo, {
      prefix: `is:${sessionId}|`,
      permissions: CREATE_ISSUE_PERMISSIONS,
      owner: { sessionId, purpose: issuesPurpose(repo) },
    });
  }

  /** Create an issue in `repo` as the App's bot, with nothing but a title and a body. Throws
   *  {@link IssueOutcomeUnknownError} when it may exist anyway; any other error means it doesn't. */
  async createIssue(
    repo: GithubRepo,
    sessionId: string,
    issue: { title: string; body: string },
  ): Promise<{ number: number; url: string }> {
    const { token } = await this.issueToken(repo, sessionId);
    const slug = `${repo.owner}/${repo.name}`;
    const signal = AbortSignal.timeout(this.deps.timeoutMs ?? API_TIMEOUT_MS);
    const { title, body } = issue;
    let r: ApiResult;
    try {
      r = await this.api(`/repos/${slug}/issues`, token, signal, "issue creation", {
        body: { title, body },
      });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new IssueOutcomeUnknownError(why, { cause: err });
    }
    const what = `GitHub issue creation in ${slug}`;
    if (r.status >= 500) throw new IssueOutcomeUnknownError(httpError(what, r).message);
    if (r.status !== 201) throw httpError(what, r);
    const created = parseCreatedIssue(r.json);
    if (!created) throw new IssueOutcomeUnknownError(`${what}: malformed response`);
    return created;
  }

  /** Can the App reach `repo` at all? Resolves when it can; throws like {@link token}. */
  async checkRepo(repo: GithubRepo): Promise<void> {
    const jwt = githubAppJwt(this.deps.appId, await this.key(), (this.deps.now ?? Date.now)());
    const signal = AbortSignal.timeout(this.deps.timeoutMs ?? API_TIMEOUT_MS);
    await this.lookupInstallation(repo, repoKeyOf(repo), jwt, signal);
  }

  /** The App key; any failure to load it is a {@link GithubAppConfigError}. */
  private async key(): Promise<KeyObject> {
    try {
      return await this.deps.loadKey();
    } catch (err) {
      if (err instanceof GithubAppConfigError) throw err;
      throw new GithubAppConfigError(err instanceof Error ? err.message : String(err), {
        cause: err,
      });
    }
  }

  private async scoped(repo: GithubRepo, scope: MintScope): Promise<AgentGhAppToken> {
    const key = await this.key();
    const now = (this.deps.now ?? Date.now)();
    const repoKey = repoKeyOf(repo);
    const installation = this.installations.get(repoKey);
    const hit =
      installation === undefined
        ? undefined
        : this.tokens.get(`${scope.prefix}${installation}/${repo.name.toLowerCase()}`);
    if (hit && hit.expiresAt - now > TOKEN_REFRESH_MARGIN_MS) return hit;
    // Concurrent callers for one repo + scope (a drain burst, the boot-time refresh) share one mint.
    const flightKey = `${scope.prefix}${repoKey}`;
    const pending = this.inflight.get(flightKey);
    if (pending) return pending;
    const minting = this.mint(repo, repoKey, key, now, scope).finally(() =>
      this.inflight.delete(flightKey),
    );
    this.inflight.set(flightKey, minting);
    return minting;
  }

  /** Forget `sessionId`'s own tokens (`which`), here and in the cache; returns them. */
  private dropSessionTokens(sessionId: string, which: ReleaseScope) {
    const purpose = releasePurpose(which);
    const all = this.sessionTokens.get(sessionId) ?? [];
    const ended = all.filter((t) => purpose === null || t.purpose === purpose);
    const kept = all.filter((t) => !ended.includes(t));
    if (kept.length > 0) this.sessionTokens.set(sessionId, kept);
    else this.sessionTokens.delete(sessionId);
    for (const t of ended) this.tokens.delete(t.key);
    return ended.map((t) => t.token);
  }

  /**
   * End `sessionId`'s own tokens (`which`, default all): evict them from the cache and revoke each
   * still-unexpired one at GitHub (`DELETE /installation/token`, authenticated with that token).
   * Call it only after the session's membrane files no longer hold them. Never throws; a failure
   * means the token stays valid until it expires (≤ 1 h).
   */
  async releaseSession(
    sessionId: string,
    which: ReleaseScope = "all",
  ): Promise<ReleaseSessionResult> {
    const now = (this.deps.now ?? Date.now)();
    const live = this.dropSessionTokens(sessionId, which).filter((t) => t.expiresAt > now);
    const failures: string[] = [];
    for (const t of live) {
      const signal = AbortSignal.timeout(this.deps.timeoutMs ?? API_TIMEOUT_MS);
      try {
        const r = await this.api("/installation/token", t.token, signal, "token revoke", {
          method: "DELETE",
        });
        if (r.status !== 204) failures.push(`HTTP ${r.status}${apiMessage(r.json)}`);
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
    }
    if (failures.length > 0) {
      return { ok: false, failure: `GitHub App token revoke: ${failures.join("; ")}` };
    }
    return { ok: true, revoked: live.length };
  }

  private async mint(
    repo: GithubRepo,
    repoKey: string,
    key: KeyObject,
    now: number,
    scope: MintScope,
  ): Promise<AgentGhAppToken> {
    const jwt = githubAppJwt(this.deps.appId, key, now);
    const signal = AbortSignal.timeout(this.deps.timeoutMs ?? API_TIMEOUT_MS);
    const installation =
      this.installations.get(repoKey) ??
      (await this.lookupInstallation(repo, repoKey, jwt, signal));
    const r = await this.api(
      `/app/installations/${installation}/access_tokens`,
      jwt,
      signal,
      "token mint",
      {
        body: { repositories: [repo.name], permissions: scope.permissions },
      },
    );
    const slug = `${repo.owner}/${repo.name}`;
    if (r.status !== 201) {
      // The installation is gone (App uninstalled/reinstalled): look it up afresh next time.
      if (r.status === 404) this.installations.delete(repoKey);
      throw httpError(`GitHub App token mint for ${slug}`, r);
    }
    const minted = parseMinted(r.json);
    if (!minted) throw new Error(`GitHub App token mint for ${slug}: malformed response`);
    const cacheKey = `${scope.prefix}${installation}/${repo.name.toLowerCase()}`;
    this.tokens.set(cacheKey, minted);
    if (scope.owner) {
      const { sessionId, purpose } = scope.owner;
      const live = (this.sessionTokens.get(sessionId) ?? []).filter((t) => t.token.expiresAt > now);
      this.sessionTokens.set(sessionId, [...live, { key: cacheKey, purpose, token: minted }]);
    }
    return minted;
  }

  /** `GET /repos/{owner}/{repo}/installation` → the installation ID, cached per owner/repo. */
  private async lookupInstallation(
    repo: GithubRepo,
    repoKey: string,
    jwt: string,
    signal: AbortSignal,
  ): Promise<number> {
    const slug = `${repo.owner}/${repo.name}`;
    const r = await this.api(`/repos/${slug}/installation`, jwt, signal, "installation lookup");
    if (r.status === 404) {
      throw new GithubAppConfigError(`GitHub App is not installed on ${slug} (HTTP 404)`);
    }
    if (r.status !== 200) throw httpError(`GitHub App installation lookup for ${slug}`, r);
    const id = (r.json as { id?: unknown } | null)?.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error(`GitHub App installation lookup for ${slug}: malformed response`);
    }
    this.installations.set(repoKey, id);
    return id;
  }

  /** One API call authenticated with `bearer` (the App JWT, or the token being revoked); `null`
   *  sends it unauthenticated. */
  private async api(
    path: string,
    bearer: string | null,
    signal: AbortSignal,
    what: string,
    opts: { body?: object; method?: string } = {},
  ): Promise<ApiResult> {
    const { body } = opts;
    try {
      const res = await (this.deps.fetch ?? fetch)(`${GITHUB_API}${path}`, {
        method: opts.method ?? (body ? "POST" : "GET"),
        headers: {
          Accept: "application/vnd.github+json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Shepherd",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal,
      });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        // best-effort: a non-JSON (error) body — the status alone decides.
      }
      return { status: res.status, json };
    } catch (err) {
      // fetch rejects with the signal's reason: a DOMException named TimeoutError.
      const timedOut = (err as { name?: unknown } | null)?.name === "TimeoutError";
      const reason = timedOut ? "timed out" : err instanceof Error ? err.message : String(err);
      throw new Error(`GitHub App ${what} failed: ${reason}`, { cause: err });
    }
  }
}

export interface AgentGhAppDeps {
  /** default `process.env`, read on every call. */
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => number;
  /** default {@link loadGithubAppKey}. */
  loadKey?: (path: string) => Promise<KeyObject>;
  /** default {@link githubOriginRepo}. */
  githubRepo?: (repoPath: string) => GithubRepo | null | Promise<GithubRepo | null>;
}

/** An App-mode token source ({@link makeAgentGhAppToken}): mint for a repo (optionally widened
 *  for one session) or for a repo shared with a session, and revoke a session's own tokens. */
export type AgentGhAppTokenSource = ((
  repoPath: string,
  opts?: AgentGhAppTokenOptions,
) => Promise<AgentGhAppToken | null>) & {
  releaseSession: (sessionId: string, which?: ReleaseScope) => Promise<ReleaseSessionResult>;
  /** `sessionId`'s read-only token for a repo shared with it; null when App mode is off. */
  sharedToken: (repo: GithubRepo, sessionId: string) => Promise<AgentGhAppToken | null>;
  /** Can the App create issues in `repo`? false when App mode is off; throws like a mint when not. */
  checkIssueAccess: (repo: GithubRepo, sessionId: string) => Promise<boolean>;
  /** {@link GithubAppTokenMinter.createIssue}; null when App mode is off. */
  createIssue: (
    repo: GithubRepo,
    sessionId: string,
    issue: { title: string; body: string },
  ) => Promise<{ number: number; url: string } | null>;
  /** Throws (a {@link GithubAppConfigError} when definite) if the App can't reach `repo`; a no-op
   *  when App mode is off. */
  checkRepo: (repo: GithubRepo) => Promise<void>;
  /** The configured App's bot user id (#4305), or null when App mode is off, misconfigured, or the
   *  lookup failed (then retried after {@link BOT_ID_RETRY_MS}). Never throws. */
  botUserId: () => Promise<number | null>;
};

/**
 * The App-mode agent token source. Its result is null when App mode is not configured (neither
 * env var set); otherwise an installation token scoped to `repoPath`'s GitHub repo — or it throws
 * (fail closed): {@link GithubAppConfigError} for one var missing, a non-numeric App ID, a
 * non-GitHub repo or an unusable App, a plain Error for a transient minter failure. The closure
 * owns its minter, so its caches live as long as the closure does.
 */
export function makeAgentGhAppToken(deps: AgentGhAppDeps = {}): AgentGhAppTokenSource {
  let current: { appId: string; keyFile: string; minter: GithubAppTokenMinter } | null = null;
  /** Minters an App-config change replaced: their session tokens are still revocable (a revoke
   *  authenticates with the token itself, not the App key). */
  const retired: GithubAppTokenMinter[] = [];
  /** The minter for the configured App (replacing it on a config change); null when App mode is
   *  off. Throws {@link GithubAppConfigError} on a half config or a non-numeric App ID. */
  const minterFor = (env: NodeJS.ProcessEnv): GithubAppTokenMinter | null => {
    if (!agentGhAppConfigured(env)) return null;
    const appId = env[AGENT_GH_APP_ID_ENV]?.trim() ?? "";
    const keyFile = env[AGENT_GH_APP_KEY_FILE_ENV]?.trim() ?? "";
    if (!appId || !keyFile) {
      throw new GithubAppConfigError(
        `GitHub App mode needs both ${AGENT_GH_APP_ID_ENV} and ${AGENT_GH_APP_KEY_FILE_ENV}`,
      );
    }
    if (!/^\d+$/.test(appId)) {
      throw new GithubAppConfigError(`${AGENT_GH_APP_ID_ENV} is not a numeric App ID`);
    }
    if (current?.appId !== appId || current.keyFile !== keyFile) {
      if (current) retired.push(current.minter);
      const loadKey = deps.loadKey ?? loadGithubAppKey;
      current = {
        appId,
        keyFile,
        minter: new GithubAppTokenMinter({
          appId,
          loadKey: () => loadKey(keyFile),
          fetch: deps.fetch,
          now: deps.now,
        }),
      };
    }
    return current.minter;
  };
  const source = async (repoPath: string, opts?: AgentGhAppTokenOptions) => {
    const minter = minterFor(deps.env ?? process.env);
    if (!minter) return null;
    const repo = await (deps.githubRepo ?? githubOriginRepo)(repoPath);
    if (!repo) {
      throw new GithubAppConfigError(
        `${repoPath} has no github.com origin remote (GitHub App mode)`,
      );
    }
    return minter.token(repo, opts);
  };
  /** A failed bot-id lookup: which minter, and when to ask again. */
  let botIdFailure: { minter: GithubAppTokenMinter; retryAt: number } | null = null;
  return Object.assign(source, {
    sharedToken: async (repo: GithubRepo, sessionId: string) =>
      (await minterFor(deps.env ?? process.env)?.sharedToken(repo, sessionId)) ?? null,
    checkIssueAccess: async (repo: GithubRepo, sessionId: string) => {
      const minter = minterFor(deps.env ?? process.env);
      if (!minter) return false;
      await minter.issueToken(repo, sessionId);
      return true;
    },
    createIssue: async (
      repo: GithubRepo,
      sessionId: string,
      issue: { title: string; body: string },
    ) => (await minterFor(deps.env ?? process.env)?.createIssue(repo, sessionId, issue)) ?? null,
    checkRepo: async (repo: GithubRepo) => {
      await minterFor(deps.env ?? process.env)?.checkRepo(repo);
    },
    releaseSession: async (
      sessionId: string,
      which?: ReleaseScope,
    ): Promise<ReleaseSessionResult> => {
      const minters = [...retired, ...(current ? [current.minter] : [])];
      const results = await Promise.all(minters.map((m) => m.releaseSession(sessionId, which)));
      const failures = results.flatMap((r) => (r.ok ? [] : [r.failure]));
      if (failures.length > 0) return { ok: false, failure: failures.join("; ") };
      return { ok: true, revoked: results.reduce((n, r) => n + (r.ok ? r.revoked : 0), 0) };
    },
    botUserId: async (): Promise<number | null> => {
      let minter: GithubAppTokenMinter | null;
      try {
        minter = minterFor(deps.env ?? process.env);
      } catch {
        return null; // misconfigured App mode: no bot trust (the token path reports the error)
      }
      if (!minter) return null;
      const now = (deps.now ?? Date.now)();
      if (botIdFailure?.minter === minter && now < botIdFailure.retryAt) return null;
      try {
        return await minter.botUserId();
      } catch (err) {
        botIdFailure = { minter, retryAt: now + BOT_ID_RETRY_MS };
        console.warn(
          `[agent-gh-app] App bot user lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    },
  });
}

/** The process-wide App-mode token source (env-configured; caches live for the process). */
export const agentGhAppTokenFromEnv = makeAgentGhAppToken();
