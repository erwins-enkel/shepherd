/**
 * Which state of a repo the Readiness scanners score: the remote default branch, freshly fetched, so
 * merged work counts whatever the operator has checked out. The checkout is scored only when there is
 * no remote branch to read. Only the remote-tracking ref moves; checkout, index and HEAD stay as is.
 */
import type { GitForge } from "./forge/types";
import { mapBounded } from "./map-bounded";
import { resolveDefaultBranch } from "./pull";
import { diskFiles, treeFiles, type RepoFiles } from "./repo-files";
import { execGit, execGitGroup } from "./safe-git";

/** Longest a scan waits for one repo's fetch. */
export const SCAN_FETCH_TIMEOUT_MS = 8_000;
/** A multi-repo request starts no fetch later than this after it began refreshing. */
export const REFRESH_DEADLINE_MS = 60_000;
/** Repos refreshed at once by a multi-repo request. */
const REFRESH_CONCURRENCY = 6;
const LOCAL_GIT_TIMEOUT_MS = 8_000;

export type ScanSource =
  | {
      kind: "remote";
      branch: string;
      sha: string;
      /** False when the remote wasn't reached: `sha` is the last fetched state. */
      refreshed: boolean;
    }
  /** `no_remote`: a purely local repo. `unresolved`: there is a remote, but no default branch of it
   *  could be read, so merged work may be missing. */
  | { kind: "checkout"; reason: "no_remote" | "unresolved" };

/** Whether merged work may be missing from what `source` shows. */
export function isStaleSource(source: ScanSource): boolean {
  return source.kind === "remote" ? !source.refreshed : source.reason === "unresolved";
}

/** Updates `origin/<branch>` in the repo at `dir`; rejects when the remote can't be read. */
export type FetchBranch = (dir: string, branch: string) => Promise<unknown>;

const fetchBranch: FetchBranch = (dir, branch) =>
  execGitGroup(
    [
      "-C",
      dir,
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "origin",
      // Explicit, so a clone with a narrowed fetch refspec updates its tracking ref too.
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ],
    { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: SCAN_FETCH_TIMEOUT_MS },
  );

/** Only the message: git's stderr can carry a remote URL with credentials. */
const reason = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : "unknown error");

const inFlight = new Map<string, Promise<boolean>>();

/** Fetch once per repo and branch at a time; scans that overlap share the answer. */
function refresh(dir: string, branch: string, fetch: FetchBranch): Promise<boolean> {
  const key = `${dir}\0${branch}`;
  const running = inFlight.get(key);
  if (running) return running;
  const run = fetch(dir, branch)
    .then(
      () => true,
      (e: unknown) => {
        console.warn(`[readiness-source] fetch of ${branch} in ${dir} failed: ${reason(e)}`);
        return false;
      },
    )
    .finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

/** Trimmed stdout of a local git command, or null when it fails. */
async function localGit(dir: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execGit(args, { cwd: dir, timeout: LOCAL_GIT_TIMEOUT_MS });
    return stdout.trim();
  } catch {
    return null; // not a repo, or git can't answer — the caller falls back and says so
  }
}

/** True when `dir` is itself the root of a repo with an `origin`, not a folder inside one. */
async function hasOrigin(dir: string): Promise<boolean> {
  if ((await localGit(dir, ["rev-parse", "--show-prefix"])) !== "") return false;
  return !!(await localGit(dir, ["config", "--get", "remote.origin.url"]));
}

export interface ScanSourceOptions {
  fetch?: FetchBranch;
  /** False: no network at all — the last fetched state, marked as not refreshed. */
  online?: boolean;
}

/** Decides what to scan in the repo at `dir`, fetching its remote default branch first. */
export async function resolveScanSource(
  dir: string,
  forge: GitForge | null,
  { fetch = fetchBranch, online = true }: ScanSourceOptions = {},
): Promise<ScanSource> {
  if (forge?.isLightweight || !(await hasOrigin(dir)))
    return { kind: "checkout", reason: "no_remote" };
  const branch = await resolveDefaultBranch(dir, {
    forgeDefault: forge && online ? () => forge.defaultBranch() : undefined,
  });
  // The name ends up in a refspec.
  if (!branch || !/^(?!-)[\w./-]{1,200}$/.test(branch))
    return { kind: "checkout", reason: "unresolved" };
  const refreshed = online && (await refresh(dir, branch, fetch));
  const ref = `refs/remotes/origin/${branch}^{commit}`;
  const sha = await localGit(dir, ["rev-parse", "--verify", "--quiet", ref]);
  if (!sha) return { kind: "checkout", reason: "unresolved" };
  return { kind: "remote", branch, sha, refreshed };
}

export interface RefreshOptions {
  fetch?: FetchBranch;
  deadlineMs?: number;
}

/**
 * {@link resolveScanSource} for every repo of one request, in order; null where it threw. Runs before
 * the request's own work, so slow scans or forge calls never use up the deadline. Repos whose turn
 * comes after the deadline are resolved without network.
 */
export async function resolveScanSources(
  repos: { dir: string; forge: GitForge | null }[],
  { fetch, deadlineMs = REFRESH_DEADLINE_MS }: RefreshOptions = {},
): Promise<(ScanSource | null)[]> {
  const until = performance.now() + deadlineMs;
  return mapBounded(repos, REFRESH_CONCURRENCY, async ({ dir, forge }) => {
    try {
      return await resolveScanSource(dir, forge, { fetch, online: performance.now() < until });
    } catch (e) {
      console.error(`[readiness-source] ${dir} could not be resolved: ${reason(e)}`);
      return null;
    }
  });
}

/** Runs `fn` over the files `source` stands for. */
export async function withSourceFiles<T>(
  dir: string,
  source: ScanSource,
  fn: (files: RepoFiles) => Promise<T>,
): Promise<T> {
  if (source.kind === "checkout") return fn(diskFiles(dir));
  const files = await treeFiles(dir, source.sha, `origin/${source.branch}`);
  try {
    return await fn(files);
  } finally {
    files.close();
  }
}
