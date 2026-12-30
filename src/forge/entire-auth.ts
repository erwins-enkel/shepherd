/**
 * Service account login and repo lookup for Entire (https://entire.com), API v0.1.0.
 *
 * The secret in `forges.json` is only ever sent to its own login host, in the token exchange form;
 * every other request carries the short-lived token that exchange returns. No error here contains
 * the secret or a token.
 */
import { crc32 } from "node:zlib";

const ULID = "[0-7][0-9A-HJKMNP-TV-Z]{25}";
const SECRET_RE = new RegExp(
  `^ent_svc_([a-z]{2,8})_(${ULID})_${ULID}_[a-z2-7]{52}([0-9A-Za-z]{6})$`,
);
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const CHECKSUM_LENGTH = 6;

/** Renew this long before expiry, so no request starts with a token about to lapse. */
const EXPIRY_MARGIN_MS = 2 * 60_000;
/** After a refused exchange, wait this long before sending the secret again. */
const REFUSED_BACKOFF_MS = 60_000;
/** A repo's placement can move between regions, so a lookup is only reused briefly. */
const PLACEMENT_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** A git host of Entire (`<cluster>.entire.io`). */
export function isEntireHost(host: string): boolean {
  return host.toLowerCase().endsWith(".entire.io");
}

export interface EntireAccount {
  /** `https://<jurisdiction>.auth.entire.io` */
  loginUrl: string;
  /** Bare account ULID, without the `svc_` prefix. */
  accountId: string;
}

/** The last six characters of a secret: CRC-32 of everything before them, in base62. */
export function entireSecretChecksum(body: string): string {
  let sum = crc32(body);
  let out = "";
  for (let i = 0; i < CHECKSUM_LENGTH; i++) {
    out = BASE62[sum % 62]! + out;
    sum = Math.floor(sum / 62);
  }
  return out;
}

/** What a secret names, or null when it is malformed, mistyped or truncated. */
export function parseEntireSecret(secret: string | null | undefined): EntireAccount | null {
  const m = SECRET_RE.exec(secret ?? "");
  if (!m || entireSecretChecksum(secret!.slice(0, -CHECKSUM_LENGTH)) !== m[3]) return null;
  return { loginUrl: `https://${m[1]}.auth.entire.io`, accountId: m[2]! };
}

export interface EntireToken {
  token: string;
  expiresAt: number;
}

export interface EntirePlacement {
  /** Placement id: the `{repo_id}` of every region API call. */
  id: string;
  /** `https://<cluster>.api.entire.io/api/v1` */
  apiBaseUrl: string;
}

interface RepoLookup {
  repos?: Array<{
    full_name?: string;
    placements?: Array<{ id?: string; apiBaseUrl?: string }> | null;
    primaries?: { processing?: string | null } | null;
  }> | null;
}

/** An `apiBaseUrl` the token may be sent to: https on Entire's own API domain, default port. */
function trustedApiBase(raw: string | undefined): string | null {
  let url: URL;
  try {
    url = new URL(raw ?? "");
  } catch {
    return null;
  }
  const ok =
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    url.hostname.endsWith(".api.entire.io");
  if (!ok) return null;
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path || "/api/v1"}`;
}

/** One service account's token and repo lookups, shared by its adapters and the git token files. */
export class EntireTokenSource {
  private readonly account: EntireAccount | null;
  private current: EntireToken | null = null;
  private inFlight: Promise<EntireToken> | null = null;
  private refused: { until: number; error: Error } | null = null;
  private readonly placements = new Map<string, { at: number; value: EntirePlacement }>();

  constructor(
    private readonly secret: string | null | undefined,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.account = parseEntireSecret(secret);
  }

  private identity(): EntireAccount {
    if (this.account) return this.account;
    throw new Error("entire: forges.json holds no valid service account secret (ent_svc_…)");
  }

  /** Bare account ULID, for recognizing our own findings. */
  get accountId(): string {
    return this.identity().accountId;
  }

  /** A token valid for at least `minValidityMs` more, exchanging the secret when needed. */
  async token(minValidityMs = EXPIRY_MARGIN_MS): Promise<EntireToken> {
    if (this.current && this.current.expiresAt - this.now() > minValidityMs) return this.current;
    if (this.refused && this.now() < this.refused.until) throw this.refused.error;
    this.inFlight ??= this.exchange().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** Drop `token` after a 401, unless a newer one already replaced it. */
  invalidate(token: string): void {
    if (this.current?.token === token) this.current = null;
  }

  private async exchange(): Promise<EntireToken> {
    const { loginUrl, accountId } = this.identity();
    const res = await this.fetchFn(`${loginUrl}/oauth/token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Basic ${btoa("entire-cli:")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
        subject_token: this.secret!,
        audience: loginUrl,
        resource: `svc_${accountId}`,
      }).toString(),
      // A 307/308 would resend the body, and with it the secret, to another host.
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const error = new Error(`entire: service account login failed with HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429)
        this.refused = { until: this.now() + REFUSED_BACKOFF_MS, error };
      throw error;
    }
    const body = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string" || typeof body.expires_in !== "number")
      throw new Error("entire: service account login answered without a token");
    // The token goes into an HTTP header and a git credential line: no whitespace or controls.
    if (!/^[\x21-\x7e]+$/.test(body.access_token))
      throw new Error("entire: service account login answered with a malformed token");
    this.refused = null;
    this.current = {
      token: body.access_token,
      expiresAt: this.now() + body.expires_in * 1000,
    };
    return this.current;
  }

  /** `fetch` with the bearer token; a 401 renews the token and retries once. Never follows a
   *  redirect, so the token stays on the host it was meant for. */
  async authorizedFetch(url: string, init: RequestInit = {}): Promise<Response> {
    const send = async () => {
      const { token } = await this.token();
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      const res = await this.fetchFn(url, {
        ...init,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.status === 401) this.invalidate(token);
      return res;
    };
    const first = await send();
    return first.status === 401 ? send() : first;
  }

  /** Where the native repo `slug` (`et/project/repo`) is served from. */
  async placement(slug: string): Promise<EntirePlacement> {
    const key = slug.toLowerCase();
    const hit = this.placements.get(key);
    if (hit && this.now() - hit.at < PLACEMENT_TTL_MS) return hit.value;
    const url = `${this.identity().loginUrl}/api/v1/repos?filter=${encodeURIComponent(slug)}`;
    const res = await this.authorizedFetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`entire: repo lookup failed with HTTP ${res.status}`);
    const body = (await res.json()) as RepoLookup;
    const repo = (body.repos ?? []).find((r) => entireRepoName(r.full_name) === key);
    if (!repo) throw new Error(`entire: ${slug} not found, or the service account has no access`);
    const primary = repo.placements?.find((p) => p.id && p.id === repo.primaries?.processing);
    const apiBaseUrl = trustedApiBase(primary?.apiBaseUrl);
    if (!primary?.id || !apiBaseUrl)
      throw new Error(`entire: ${slug} has no usable primary region`);
    const value = { id: primary.id, apiBaseUrl };
    this.placements.set(key, { at: this.now(), value });
    return value;
  }

  /** Forget a repo's region after the region says it does not serve it. */
  dropPlacement(slug: string): void {
    this.placements.delete(slug.toLowerCase());
  }
}

/** `full_name` as a lower-case `et/…` slug; the directory omits the prefix. A mirror keeps its own
 *  `gh/` prefix, so it never matches a native slug. */
function entireRepoName(raw: string | undefined): string {
  const name = (raw ?? "").replace(/^\/+/, "").toLowerCase();
  return name.split("/").length === 2 ? `et/${name}` : name;
}

const sources = new Map<string, EntireTokenSource>();

/** The process-wide source for one configured secret, so its adapters and the git token files share
 *  one token. An injected `fetchFn` (tests) gets a source of its own. */
export function sharedEntireTokenSource(
  secret: string | null | undefined,
  fetchFn?: typeof fetch,
): EntireTokenSource {
  if (fetchFn && fetchFn !== fetch) return new EntireTokenSource(secret, fetchFn);
  const key = secret ?? "";
  let source = sources.get(key);
  if (!source) {
    source = new EntireTokenSource(secret);
    sources.set(key, source);
  }
  return source;
}
