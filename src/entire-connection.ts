/**
 * Settings → Workspace → Entire (#4763): connect, renew and disconnect an Entire host without
 * editing `forges.json` by hand.
 *
 * The secret only ever goes in: it is tested against Entire first, stored in `forges.json` (0600),
 * and no status, error or log line here carries it. The running server keeps the hosts it loaded
 * at boot, so every change needs a restart to apply; `restartRequired` says when the two differ.
 */
import { readFile, realpath } from "node:fs/promises";
import { entireGitConfigPath, globalIncludes, includesOf } from "./entire-git-auth";
import {
  EntireLoginError,
  EntireTokenSource,
  parseEntireSecret,
  type EntireRepoAccess,
} from "./forge/entire-auth";
import type { ForgeConfig, ForgeMap } from "./forge/types";
import { writeSecretsFile } from "./plugins/secrets";
import { execGit } from "./safe-git";

const DAY_MS = 86_400_000;
/** From this many days before a secret expires, Settings and Diagnose warn about it. */
const ENTIRE_EXPIRY_WARN_DAYS = 14;
/** The longest lifetime Entire gives a secret. */
const MAX_VALID_DAYS = 365;
/** A git host: exactly one label before `.entire.io`, unlike `….auth.` and `….api.entire.io`. */
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.entire\.io$/;

export type EntireExpiry = "ok" | "soon" | "expired" | "unknown";

export interface EntireHostStatus {
  host: string;
  /** The entry holds a well-formed secret; whether Entire accepts it is not checked here. */
  secretValid: boolean;
  accountId: string | null;
  secretCreatedAt: number | null;
  expiresAt: number | null;
  expiry: EntireExpiry;
  /** Days until expiry, rounded up; 0 once expired, null when unknown. */
  daysLeft: number | null;
}

export interface EntireStatus {
  hosts: EntireHostStatus[];
  /** The file's Entire entries differ from what the running server loaded. */
  restartRequired: boolean;
  /** `present`: the global git config includes `path`; null when it could not be read. */
  gitInclude: { path: string; present: boolean | null };
  forgesPath: string;
}

export type EntireErrorCode =
  | "host_invalid"
  | "secret_invalid"
  | "validity_invalid"
  | "login_refused"
  | "unreachable"
  | "repos_failed"
  | "forges_unreadable"
  | "write_failed"
  | "git_config_failed"
  | "not_found";

export interface EntireError {
  error: EntireErrorCode;
  /** Entire's own explanation of a refused login. */
  reason?: string | null;
}

export interface EntireTestResult {
  accountId: string;
  secretCreatedAt: number;
  repos: EntireRepoAccess[];
  truncated: boolean;
}

export type CleanupState = "done" | "kept" | "failed";
export interface EntireDisconnected extends EntireStatus {
  cleanup: { token: CleanupState; gitInclude: CleanupState };
}

export interface EntireConnectionDeps {
  forgesPath: string;
  /** What the running server loaded at boot. */
  running: ForgeMap;
  gitDir: string;
  /** Stops token renewal for a host and deletes its token (`EntireGitAuth.forget`). */
  forget: (host: string) => Promise<void>;
  fetchFn?: typeof fetch;
  git?: typeof execGit;
  now?: () => number;
}

/** Expiry of the entry's secret as of `now`. */
function expiryOf(
  cfg: ForgeConfig,
  now: number,
): Pick<EntireHostStatus, "expiresAt" | "expiry" | "daysLeft"> {
  const at = typeof cfg.tokenExpiresAt === "string" ? Date.parse(cfg.tokenExpiresAt) : NaN;
  if (Number.isNaN(at)) return { expiresAt: null, expiry: "unknown", daysLeft: null };
  const left = at - now;
  if (left <= 0) return { expiresAt: at, expiry: "expired", daysLeft: 0 };
  const expiry = left <= ENTIRE_EXPIRY_WARN_DAYS * DAY_MS ? "soon" : "ok";
  return { expiresAt: at, expiry, daysLeft: Math.ceil(left / DAY_MS) };
}

function entireEntries(map: ForgeMap): Array<[string, ForgeConfig]> {
  return Object.entries(map).filter(([, cfg]) => cfg?.type === "entire");
}

/** What a restart would change: each Entire host with its secret. Compared, never shown. */
function loadedShape(map: ForgeMap): string {
  return JSON.stringify(
    entireEntries(map)
      .map(([host, cfg]) => [host, cfg.token ?? null])
      .sort(),
  );
}

const sameHost = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const code = (err: unknown) => (err as { code?: unknown }).code;

export class EntireConnection {
  private readonly includePath: string;
  private readonly git: typeof execGit;
  private readonly now: () => number;
  /** Changes run one at a time: two saves, or two include clicks, never interleave. */
  private changes: Promise<unknown> = Promise.resolve();
  /** Hosts disconnected since boot, lowercase: only a restart serves them to git again, even when
   *  the same secret is saved again. */
  private readonly forgotten = new Set<string>();

  constructor(private readonly deps: EntireConnectionDeps) {
    this.includePath = entireGitConfigPath(deps.gitDir);
    this.git = deps.git ?? execGit;
    this.now = deps.now ?? Date.now;
  }

  async status(): Promise<EntireStatus | EntireError> {
    const map = await this.read();
    return map ? this.statusOf(map) : { error: "forges_unreadable" };
  }

  /** The Entire entries' expiry, for Diagnose. Throws when the file can't be read. */
  async expiries(): Promise<EntireHostStatus[]> {
    const map = await this.read();
    if (!map) throw new Error("forges.json is not readable");
    return this.hostsOf(map);
  }

  /** Log in with the secret and list the repos it reaches. Stores nothing. */
  async test(input: { host: string; secret: string }): Promise<EntireTestResult | EntireError> {
    if (!HOST_RE.test(input.host.trim().toLowerCase())) return { error: "host_invalid" };
    const secret = input.secret.trim();
    const account = parseEntireSecret(secret);
    if (!account) return { error: "secret_invalid" };
    const source = new EntireTokenSource(secret, this.deps.fetchFn, this.now);
    try {
      await source.token();
    } catch (err) {
      return loginFailure(err);
    }
    try {
      const { repos, truncated } = await source.repos();
      const { accountId, secretCreatedAt } = account;
      return { accountId, secretCreatedAt, repos, truncated };
    } catch (err) {
      console.warn("[entire] repo list failed:", err instanceof Error ? err.message : err);
      return { error: "repos_failed" };
    }
  }

  /** Test the secret, then store it for `host`. `validDays` is the lifetime chosen when the secret
   *  was created; Entire doesn't let a service account read it. */
  async save(input: {
    host: string;
    secret: string;
    validDays: number;
  }): Promise<EntireStatus | EntireError> {
    const { validDays } = input;
    if (!Number.isInteger(validDays) || validDays < 1 || validDays > MAX_VALID_DAYS)
      return { error: "validity_invalid" };
    const tested = await this.test(input);
    if ("error" in tested) return tested;
    const expiresAt = tested.secretCreatedAt + validDays * DAY_MS;
    // The login just worked, so a date in the past can only be a wrong lifetime.
    if (expiresAt <= this.now()) return { error: "validity_invalid" };
    const host = input.host.trim().toLowerCase();
    return this.exclusive(async () => {
      const map = await this.read();
      if (!map) return { error: "forges_unreadable" };
      const key = Object.keys(map).find((h) => sameHost(h, host)) ?? host;
      const next: ForgeMap = {
        ...map,
        [key]: {
          ...map[key],
          type: "entire",
          token: input.secret.trim(),
          tokenExpiresAt: new Date(expiresAt).toISOString(),
        },
      };
      return (await this.write(next)) ? this.statusOf(next) : { error: "write_failed" };
    });
  }

  /** Remove the entry, then the stored short-lived token and, with the last Entire entry, the
   *  global git config line. `cleanup` reports each of the two, since the entry is gone either way. */
  disconnect(host: string): Promise<EntireDisconnected | EntireError> {
    return this.exclusive(async () => {
      const map = await this.read();
      if (!map) return { error: "forges_unreadable" };
      const key = entireEntries(map).find(([h]) => sameHost(h, host))?.[0];
      if (!key) return { error: "not_found" };
      const next = { ...map };
      delete next[key];
      if (!(await this.write(next))) return { error: "write_failed" };
      this.forgotten.add(key.toLowerCase());
      const token = await cleanup("token", () => this.deps.forget(key));
      const gitInclude =
        entireEntries(next).length > 0
          ? "kept"
          : await cleanup("git config line", () => this.removeInclude());
      return { ...(await this.statusOf(next)), cleanup: { token, gitInclude } };
    });
  }

  /** Add the include line to the global git config, unless it is there already. */
  addGitInclude(): Promise<EntireStatus | EntireError> {
    return this.exclusive(async () => {
      const map = await this.read();
      if (!map) return { error: "forges_unreadable" };
      try {
        if ((await this.ownIncludes()).length === 0)
          await this.git(["config", "--global", "--add", "include.path", this.includePath]);
      } catch (err) {
        console.warn("[entire] could not change the global git config:", err);
        return { error: "git_config_failed" };
      }
      return this.statusOf(map);
    });
  }

  /** The include lines for our config, each as spelled. */
  private async ownIncludes(): Promise<string[]> {
    return includesOf(await globalIncludes(this.git), this.includePath);
  }

  private async removeInclude(): Promise<void> {
    for (const value of new Set(await this.ownIncludes()))
      await this.git(["config", "--global", "--fixed-value", "--unset-all", "include.path", value]);
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.changes.then(work);
    this.changes = run.catch(() => {}); // best-effort: the caller gets the failure through `run`
    return run;
  }

  private hostsOf(map: ForgeMap): EntireHostStatus[] {
    return entireEntries(map).map(([host, cfg]) => {
      const account = parseEntireSecret(cfg.token);
      return {
        host,
        secretValid: account !== null,
        accountId: account?.accountId ?? null,
        secretCreatedAt: account?.secretCreatedAt ?? null,
        ...expiryOf(cfg, this.now()),
      };
    });
  }

  private async statusOf(map: ForgeMap): Promise<EntireStatus> {
    let present: boolean | null = null;
    try {
      present = (await this.ownIncludes()).length > 0;
    } catch (err) {
      console.warn("[entire] could not read the global git config:", err);
    }
    return {
      hosts: this.hostsOf(map),
      restartRequired:
        loadedShape(map) !== loadedShape(this.deps.running) ||
        entireEntries(map).some(([host]) => this.forgotten.has(host.toLowerCase())),
      gitInclude: { path: this.includePath, present },
      forgesPath: this.deps.forgesPath,
    };
  }

  /** The whole file, or null when it exists but isn't a readable JSON object. Unlike `loadForgeMap`
   *  this never reads a broken file as empty: writing that back would delete the other hosts. */
  private async read(): Promise<ForgeMap | null> {
    let text: string;
    try {
      text = await readFile(this.deps.forgesPath, "utf8");
    } catch (err) {
      return code(err) === "ENOENT" ? {} : null;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as ForgeMap)
        : null;
    } catch {
      return null; // not JSON; its text may hold tokens, so it is not quoted anywhere
    }
  }

  private async write(map: ForgeMap): Promise<boolean> {
    const { forgesPath } = this.deps;
    try {
      // Through a symlink to its target: a rename onto the link would replace it.
      const target = await realpath(forgesPath).catch((err: unknown) => {
        if (code(err) === "ENOENT") return forgesPath;
        throw err;
      });
      await writeSecretsFile(target, `${JSON.stringify(map, null, 2)}\n`);
      return true;
    } catch (err) {
      console.warn(`[entire] could not write ${forgesPath}:`, err);
      return false;
    }
  }
}

function loginFailure(err: unknown): EntireError {
  // Entire answered and said no; anything else (network, 429, 5xx, no usable token) may pass.
  if (err instanceof EntireLoginError && err.status < 500 && err.status !== 429)
    return { error: "login_refused", reason: err.reason };
  console.warn("[entire] login check failed:", err instanceof Error ? err.message : err);
  return { error: "unreachable" };
}

async function cleanup(what: string, work: () => Promise<void>): Promise<CleanupState> {
  try {
    await work();
    return "done";
  } catch (err) {
    console.warn(`[entire] could not remove the ${what}:`, err);
    return "failed";
  }
}
