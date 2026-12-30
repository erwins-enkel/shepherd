/**
 * Git credentials for Entire repos (#4758), for agents and the server's own fetches alike.
 *
 * `git-remote-entire` is not needed: the generated git config sends `entire://<host>/` over HTTPS
 * and answers for that host with a short-lived token from a file kept fresh here. The operator
 * includes that config once (`git config --global include.path <dir>/gitconfig`). A sandboxed
 * session gets that config and its own host's token dir bound read-only, no other host's; the
 * service account secret never enters either.
 */
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  isEntireHost,
  parseEntireSecret,
  sharedEntireTokenSource,
  type EntireTokenSource,
} from "./forge/entire-auth";
import type { ForgeMap } from "./forge/types";
import { execGit } from "./safe-git";

const REFRESH_INTERVAL_MS = 60_000;
/** A push that starts now must be able to finish with the token it read. */
const MIN_VALIDITY_MS = 4 * 60_000;

export function entireGitDir(dbPath: string): string {
  return join(dirname(resolve(dbPath)), "entire-git");
}

/** The generated git config the operator includes in their global one. */
export function entireGitConfigPath(dir: string): string {
  return join(dir, "gitconfig");
}

/** A host name that is safe as a directory name and in the git config. */
function isServableHost(host: string): boolean {
  return isEntireHost(host) && /^[A-Za-z0-9.-]+$/.test(host);
}

/** The configured Entire hosts with a usable secret. */
function entireHosts(forges: ForgeMap): Array<{ host: string; secret: string }> {
  return Object.entries(forges).flatMap(([host, cfg]) =>
    cfg.type === "entire" && isServableHost(host) && parseEntireSecret(cfg.token)
      ? [{ host, secret: cfg.token! }]
      : [],
  );
}

/** One dir per host: a session is given only its own, as a directory so a renewed token shows up. */
const tokenDir = (dir: string, host: string) => join(dir, host.toLowerCase());
const tokenFile = (dir: string, host: string) => join(tokenDir(dir, host), "token");

/** The git config for `hosts`, reading each token from its file under `dir`. */
function entireGitConfig(dir: string, hosts: readonly string[]): string {
  return hosts
    .map((host) => {
      const file = `'${tokenFile(dir, host).replaceAll("'", `'\\''`)}'`;
      const helper =
        `!f() { [ "$1" = get ] || exit 0; t=$(cat ${file} 2>/dev/null) || exit 0; ` +
        `echo username=entire; echo "password=$t"; }; f`;
      const quoted = helper.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
      return (
        `[credential "https://${host}"]\n\thelper =\n\thelper = "${quoted}"\n` +
        `[url "https://${host}/"]\n\tinsteadOf = entire://${host}/\n`
      );
    })
    .join("");
}

/** tmp + rename: the token dir is bound into sessions, so a reader never sees a partial file. */
async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.tmp.${randomUUID()}`;
  await writeFile(tmp, content, { mode: 0o600 });
  await rename(tmp, file);
}

/** The `include.path` values of the operator's global git config; [] when there are none. */
export async function globalIncludes(git: typeof execGit = execGit): Promise<string[]> {
  try {
    const { stdout } = await git(["config", "--global", "--get-all", "include.path"]);
    return stdout.split("\n").filter(Boolean);
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return []; // git's "no such key"
    throw err;
  }
}

/** Those of `includes` that name `path`, as spelled (git allows `~/`). */
export function includesOf(includes: readonly string[], path: string): string[] {
  return includes.filter((p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p) === path);
}

export interface EntireGitAuthDeps {
  dir: string;
  forges: ForgeMap;
  sourceFor?: (secret: string) => Pick<EntireTokenSource, "token">;
  readIncludes?: () => Promise<string[]>;
  now?: () => number;
}

export class EntireGitAuth {
  readonly dir: string;
  private hosts: Array<{ host: string; source: Pick<EntireTokenSource, "token"> }>;
  /** What each host's token file holds, as far as this process wrote it. */
  private readonly written = new Map<string, { token: string; expiresAt: number }>();
  private readonly failing = new Set<string>();
  /** The config and token dirs exist, so a sandbox can bind them. */
  private ready = false;
  /** Runs file changes one at a time, so {@link forget} can't race a renewal's write. */
  private fileWork: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: EntireGitAuthDeps) {
    this.dir = deps.dir;
    const sourceFor = deps.sourceFor ?? ((secret) => sharedEntireTokenSource(secret));
    this.hosts = entireHosts(deps.forges).map(({ host, secret }) => ({
      host,
      source: sourceFor(secret),
    }));
  }

  /** Write the config and first tokens, then keep them fresh. A no-op without an Entire host. */
  async start(): Promise<void> {
    if (this.hosts.length === 0) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    await Promise.all(
      this.hosts.map((h) => mkdir(tokenDir(this.dir, h.host), { recursive: true, mode: 0o700 })),
    );
    await this.writeGitConfig();
    this.ready = true;
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_INTERVAL_MS);
    this.timer.unref?.();
    await this.warnUnlessIncluded();
  }

  /** What a sandboxed session of a repo on `host` needs bound; [] when there is nothing to bind. */
  sandboxPaths(host: string): string[] {
    const known = this.hosts.some((h) => h.host.toLowerCase() === host.toLowerCase());
    return this.ready && known ? [entireGitConfigPath(this.dir), tokenDir(this.dir, host)] : [];
  }

  /** Stop serving `host` for good: no more renewals, its token file gone, its block out of the git
   *  config. A renewal already under way can't bring the token back. */
  async forget(host: string): Promise<void> {
    if (!isServableHost(host)) return; // never had a token
    const same = (h: string) => h.toLowerCase() === host.toLowerCase();
    this.hosts = this.hosts.filter((h) => !same(h.host));
    await this.exclusive(async () => {
      for (const h of this.written.keys()) if (same(h)) this.written.delete(h);
      if (this.hosts.length === 0) await rm(this.dir, { recursive: true, force: true });
      else {
        await rm(tokenDir(this.dir, host), { recursive: true, force: true });
        await this.writeGitConfig();
      }
    });
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.fileWork.then(work);
    this.fileWork = run.catch(() => {}); // best-effort: the caller gets the failure through `run`
    return run;
  }

  private writeGitConfig(): Promise<void> {
    const hosts = this.hosts.map((h) => h.host);
    return writeAtomic(entireGitConfigPath(this.dir), entireGitConfig(this.dir, hosts));
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Renew every token that runs out soon. Never throws. */
  async refresh(): Promise<void> {
    await Promise.all(this.hosts.map((h) => this.refreshHost(h.host, h.source)));
  }

  private async refreshHost(host: string, source: Pick<EntireTokenSource, "token">): Promise<void> {
    const file = tokenFile(this.dir, host);
    try {
      const next = await source.token(MIN_VALIDITY_MS);
      await this.exclusive(async () => {
        if (!this.hosts.some((h) => h.host === host)) return; // forgotten meanwhile
        if (next.token !== this.written.get(host)?.token) await writeAtomic(file, next.token);
        this.written.set(host, next);
      });
      this.failing.delete(host);
    } catch (err) {
      if (!this.failing.has(host))
        console.warn(
          `[entire] ${host}: no fresh git token:`,
          err instanceof Error ? err.message : err,
        );
      this.failing.add(host);
      // Without a token git reports a clear login failure; an expired one only confuses.
      const now = (this.deps.now ?? Date.now)();
      if ((this.written.get(host)?.expiresAt ?? 0) > now) return;
      this.written.delete(host);
      await rm(file, { force: true }).catch((rmErr: unknown) =>
        console.warn(`[entire] ${host}: could not remove the expired git token:`, rmErr),
      );
    }
  }

  private async warnUnlessIncluded(): Promise<void> {
    const wanted = entireGitConfigPath(this.dir);
    let includes: string[];
    try {
      includes = await (this.deps.readIncludes ?? (() => globalIncludes()))();
    } catch (err) {
      console.warn("[entire] could not read the global git config:", err);
      return;
    }
    if (includesOf(includes, wanted).length === 0)
      console.warn(
        `[entire] git can't sign in to Entire yet. Run: git config --global --add include.path "${wanted}"`,
      );
  }
}
