/**
 * Which state of a repo the Readiness scanners score: the remote default branch, freshly fetched, so
 * merged work counts whatever the operator has checked out. The checkout is scored only when there is
 * no remote branch to read. Only the remote-tracking ref moves; checkout, index and HEAD stay as is.
 */
import { withTimeout } from "./async";
import type { GitForge } from "./forge/types";
import { mapBounded } from "./map-bounded";
import { resolveDefaultBranch } from "./pull";
import { diskFiles, treeFiles, type RepoFiles } from "./repo-files";
import { execGit, execGitGroup } from "./safe-git";

/** Longest a scan waits for one repo's remote: default-branch lookup plus fetch. */
export const SCAN_FETCH_TIMEOUT_MS = 8_000;
/** Longest a scan then waits for the forge to name the default branch, when the remote didn't. */
export const FORGE_LOOKUP_TIMEOUT_MS = 3_000;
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
      /** False when the remote couldn't be fetched: `sha` is the last fetched state. */
      refreshed: boolean;
    }
  /** `no_remote`: a purely local repo. `unresolved`: there is (or may be) a remote, but no default
   *  branch of it could be read, so merged work may be missing. */
  | { kind: "checkout"; reason: "no_remote" | "unresolved" };

/** Whether merged work may be missing from what `source` shows. */
export function isStaleSource(source: ScanSource): boolean {
  return source.kind === "remote" ? !source.refreshed : source.reason === "unresolved";
}

/** The commit `origin/<branch>` points at locally; null when there is none or git can't answer. */
async function trackedSha(dir: string, branch: string): Promise<string | null> {
  try {
    const ref = `refs/remotes/origin/${branch}^{commit}`;
    return await localGit(dir, ["rev-parse", "--verify", "--quiet", ref]);
  } catch {
    return null;
  }
}

/** What origin said. */
interface RemoteAnswer {
  /** Its default branch; null when it names none. */
  branch: string | null;
  /** Whether `origin/<branch>` now matches it. */
  current: boolean;
}

/** Asks origin for its default branch and updates `origin/<branch>` in the repo at `dir`. Rejects when
 *  origin doesn't answer; a fetch that fails after it did still names the branch. */
export type FetchDefault = (dir: string) => Promise<RemoteAnswer>;

/** The name ends up in a refspec. */
const isBranchName = (name: string) => /^(?!-)[\w./-]{1,200}$/.test(name);

const fetchDefault: FetchDefault = async (dir) => {
  const until = performance.now() + SCAN_FETCH_TIMEOUT_MS;
  const remoteGit = (args: string[]) =>
    execGitGroup(["-C", dir, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeout: Math.max(1, Math.round(until - performance.now())),
    });
  // The local origin/HEAD isn't updated by a fetch: it keeps naming a former default branch.
  const { stdout } = await remoteGit(["ls-remote", "--symref", "origin", "HEAD"]);
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(stdout)?.[1];
  if (!branch || !isBranchName(branch)) return { branch: null, current: false };
  // Same answer without a second connection when the tracking ref is already there.
  const tip = /^([0-9a-f]+)\tHEAD$/m.exec(stdout)?.[1];
  if (tip && (await trackedSha(dir, branch)) === tip) return { branch, current: true };
  try {
    await remoteGit([
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "origin",
      // Explicit, so a clone with a narrowed fetch refspec updates its tracking ref too.
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ]);
    return { branch, current: true };
  } catch (e) {
    console.warn(`[readiness-source] fetch of ${branch} in ${dir} failed: ${reason(e)}`);
    return { branch, current: false };
  }
};

/** Only the message: git's stderr can carry a remote URL with credentials. */
const reason = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : "unknown error");

const inFlight = new Map<string, Promise<RemoteAnswer | null>>();

/** Ask origin once per repo at a time; scans that overlap share the answer. Null: it gave none. */
function refresh(dir: string, fetch: FetchDefault): Promise<RemoteAnswer | null> {
  const running = inFlight.get(dir);
  if (running) return running;
  const run = fetch(dir)
    .catch((e: unknown) => {
      console.warn(`[readiness-source] origin of ${dir} didn't answer: ${reason(e)}`);
      return null;
    })
    .finally(() => inFlight.delete(dir));
  inFlight.set(dir, run);
  return run;
}

/** Trimmed stdout of a local git command, its messages untranslated. */
async function localGit(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execGit(args, {
    cwd: dir,
    timeout: LOCAL_GIT_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout.trim();
}

/** Whether `dir` is itself the root of a repo with an `origin`, not a folder inside one. `unknown`
 *  when git can't tell (timeout, broken or untrusted repo): that is not the same as having none. */
async function originState(dir: string): Promise<"present" | "none" | "unknown"> {
  try {
    if ((await localGit(dir, ["rev-parse", "--show-prefix"])) !== "") return "none";
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? "");
    return stderr.includes("not a git repository (or any") ? "none" : "unknown";
  }
  try {
    await localGit(dir, ["config", "--get", "remote.origin.url"]);
    return "present";
  } catch (e) {
    return (e as { code?: unknown }).code === 1 ? "none" : "unknown"; // 1: the key isn't set
  }
}

export interface ScanSourceOptions {
  fetch?: FetchDefault;
  /** False: no network at all — the last fetched state, marked as not refreshed. */
  online?: boolean;
  forgeTimeoutMs?: number;
}

/** Decides what to scan in the repo at `dir`, fetching its remote default branch first. */
export async function resolveScanSource(
  dir: string,
  forge: GitForge | null,
  {
    fetch = fetchDefault,
    online = true,
    forgeTimeoutMs = FORGE_LOOKUP_TIMEOUT_MS,
  }: ScanSourceOptions = {},
): Promise<ScanSource> {
  const unresolved: ScanSource = { kind: "checkout", reason: "unresolved" };
  const origin = forge?.isLightweight ? "none" : await originState(dir);
  if (origin === "none") return { kind: "checkout", reason: "no_remote" };
  if (origin === "unknown") return unresolved;
  const answer = online ? await refresh(dir, fetch) : null;
  const forgeDefault =
    forge && online
      ? () => withTimeout(forge.defaultBranch(), forgeTimeoutMs, () => null)
      : undefined;
  const branch = answer ? answer.branch : await resolveDefaultBranch(dir, { forgeDefault });
  if (!branch || !isBranchName(branch)) return unresolved;
  const sha = await trackedSha(dir, branch);
  return sha ? { kind: "remote", branch, sha, refreshed: answer?.current ?? false } : unresolved;
}

export interface RefreshOptions {
  fetch?: FetchDefault;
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
