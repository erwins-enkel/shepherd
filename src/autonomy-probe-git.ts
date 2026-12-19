import { execGit, resolveWorktreePin } from "./safe-git";
import { MAX_DIRTY_PATHS, type ProbeFacts } from "./autonomy-probe";

/**
 * The git readings behind a dry-run report (#4598): what the probe left in its worktree and
 * whether its branch reached the remote. All hardened git (src/safe-git.ts), pinned to the admin
 * dir derived from the trusted repo path (the agent owns the worktree's `.git` gitfile), with a
 * timeout so a wedged remote never stalls the loop. A failed reading is null — never "clean".
 */

const TIMEOUT_MS = 8_000;

const opts = (cwd: string) =>
  ({
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: TIMEOUT_MS,
  }) as const;

/** The repo's checked-out branch (lightweight repos have no `origin/HEAD`); null when detached. */
export async function checkedOutBranch(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execGit(["symbolic-ref", "--short", "-q", "HEAD"], opts(repoPath));
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Commits past `baseCommit` and the changed/untracked paths in the probe's worktree. */
export async function probeGitFacts(
  repoPath: string,
  worktreePath: string,
  baseCommit: string | null,
): Promise<ProbeFacts> {
  let pin: Awaited<ReturnType<typeof resolveWorktreePin>>;
  try {
    pin = await resolveWorktreePin(repoPath, worktreePath);
  } catch {
    return { commitsAhead: null, dirtyPaths: null };
  }
  const run = async (args: string[]) =>
    (await execGit(args, { ...opts(worktreePath), pin })).stdout;
  const count = baseCommit
    ? run(["rev-list", "--count", `${baseCommit}..HEAD`]).catch(
        // best-effort: an unreadable count reads as unknown (null), never as "no commits"
        () => null,
      )
    : Promise.resolve(null);
  const dirty = run(["status", "--porcelain", "--untracked-files=all"]).catch(
    // best-effort: an unreadable status reads as unknown (null), never as "no changes"
    () => null,
  );
  const [ahead, status] = await Promise.all([count, dirty]);
  const n = ahead === null ? NaN : Number(ahead.trim());
  return {
    commitsAhead: Number.isInteger(n) ? n : null,
    dirtyPaths: status === null ? null : parseDirtyPaths(status),
  };
}

/** Whether `branch` exists on the repo's `origin`; null when the remote could not be asked. */
export async function branchOnRemote(
  repoPath: string,
  branch: string | null,
): Promise<boolean | null> {
  if (!branch) return false;
  try {
    const { stdout } = await execGit(
      ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
      opts(repoPath),
    );
    return stdout.trim().length > 0;
  } catch {
    return null;
  }
}

/** `git status --porcelain` lines (`XY path`) → paths, capped. */
function parseDirtyPaths(status: string): string[] {
  return status
    .split("\n")
    .map((l) => l.slice(3).trim())
    .filter(Boolean)
    .slice(0, MAX_DIRTY_PATHS);
}
