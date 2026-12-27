import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, basename, resolve } from "node:path";
import { timedAsync } from "./instrument";
import {
  execGit,
  execGitSync,
  resolveWorktreePin,
  resolveWorktreePinSync,
  type GitPin,
} from "./safe-git";
import { provesResearchCommit, type ResearchCommitProof } from "./research-report-git";
import { ensureShepherdExclude } from "./shepherd-exclude";
import { removeWorktreeScratch } from "./tmp-sweep";
import { upstreamStatus } from "./upstream-status";
import { ProcessReaper } from "./process-reaper";

export interface WorktreeResult {
  worktreePath: string;
  branch: string | null;
  isolated: boolean;
  /** The commit the new worktree's HEAD sits on — the base the session actually starts from
   *  (#2761). null when it can't be read (non-git repo, unreadable HEAD). */
  baseCommit?: string | null;
}

/** A full SHA-1 / SHA-256 object id — the only form `ensureCommit` will fetch by. */
const FULL_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface ResolvedBase {
  /** The ref or sha to pass to `worktree.create()` as the base commit. For a
   *  non-diverged branch with an upstream, this is the upstream sha (so the new
   *  task always starts fresh even when the local fast-forward was skipped due to
   *  a dirty tree or a worktree checkout elsewhere). For diverged / no-upstream
   *  branches it falls back to the branch name. */
  baseRef: string;
  behind: number;
  ahead: number;
  diverged: boolean;
  hasUpstream: boolean;
  localExists: boolean;
  /** What happened to the local branch during the fast-forward attempt:
   *  - "applied"                    — local branch was moved to the upstream sha
   *  - "skipped-dirty"              — checked-out branch, working tree had changes
   *  - "skipped-diverged"           — local branch has commits not on upstream
   *  - "skipped-checked-out-elsewhere" — branch is HEAD in another worktree
   *  - "not-needed"                 — local was already at the upstream sha
   *  - "none"                       — no upstream to freshen toward
   */
  localFf:
    | "applied"
    | "skipped-dirty"
    | "skipped-diverged"
    | "skipped-checked-out-elsewhere"
    | "not-needed"
    | "none";
}

export class WorktreeRestoreError extends Error {
  constructor(public readonly code: "branch_gone" | "branch_in_use") {
    super(`worktree restore failed: ${code}`);
    this.name = "WorktreeRestoreError";
  }
}

export class WorktreeMissingBaseError extends Error {
  constructor(public readonly baseRef: string) {
    super(
      `base ref "${baseRef}" does not resolve to a commit; create an initial commit or choose an existing base branch`,
    );
    this.name = "WorktreeMissingBaseError";
  }
}

/** The target path is already a REGISTERED worktree of this repo — i.e. another session lives
 *  there. Raised instead of reclaiming the path: the reclaim is an `rm -rf`, and doing that to a
 *  live session's checkout destroys uncommitted work (a planning session's `.shepherd-plan.md`
 *  above all). Name selection makes this unreachable on the normal path; this is the backstop for
 *  a race between choosing the name and adding the worktree. */
export class WorktreeOccupiedError extends Error {
  constructor(public readonly worktreePath: string) {
    super(`worktree path ${worktreePath} is already checked out by another session`);
    this.name = "WorktreeOccupiedError";
  }
}

/** Why a moved session's branch cannot be checked out here (see `createOnBranch`). */
export type ContinuationBranchCode =
  | "continuation_stale"
  | "continuation_diverged"
  | "continuation_branch_in_use"
  | "continuation_fetch_failed";

export class ContinuationBranchError extends Error {
  constructor(public readonly code: ContinuationBranchCode) {
    super(`cannot continue the moved branch: ${code}`);
    this.name = "ContinuationBranchError";
  }
}

/** The worktree path `create()` derives for `name`. Exported so name selection can test a
 *  candidate against the directory without re-deriving (and drifting from) the shape. */
export function worktreePathFor(repoPath: string, name: string): string {
  return join(dirname(repoPath), ".shepherd-worktrees", `${basename(repoPath)}-${name}`);
}

export class WorktreeMgr {
  /** Injectable so tests can assert the teardown orphan sweep fires without real /proc. */
  constructor(
    private reaper: ProcessReaper = new ProcessReaper(),
    private cleanupCompose?: (worktreePath: string) => Promise<unknown>,
  ) {}

  private isGit(repoPath: string): boolean {
    try {
      execGitSync(["rev-parse", "--is-inside-work-tree"], { cwd: repoPath, stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  }

  create(repoPath: string, baseBranch: string, name: string): WorktreeResult {
    if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(baseBranch)) {
      throw new Error("invalid baseBranch");
    }
    if (!this.isGit(repoPath)) {
      return { worktreePath: repoPath, branch: null, isolated: false };
    }
    if (!this.baseRefResolvesToCommit(repoPath, baseBranch)) {
      throw new WorktreeMissingBaseError(baseBranch);
    }
    ensureShepherdExclude(repoPath);
    const branch = `shepherd/${name}`;
    const worktreePath = worktreePathFor(repoPath, name);
    const parent = dirname(worktreePath);

    try {
      mkdirSync(parent, { recursive: true });
      execGitSync(["worktree", "add", "-b", branch, worktreePath, baseBranch], {
        cwd: repoPath,
        stdio: "pipe",
      });
      return this.withBaseCommit({ worktreePath, branch, isolated: true });
    } catch (err) {
      return this.withBaseCommit(
        this.recoverFromAddFailure(repoPath, baseBranch, branch, worktreePath, err),
      );
    }
  }

  /**
   * A worktree on an EXISTING work branch pushed by another machine (a session move): fetch
   * `origin/<branch>`, require that it contains `headCommit` (what the source pushed — anything
   * older is stale), and check it out under its own name so an open PR stays the same. A local
   * branch of that name left here by an earlier session is reset to origin only when origin already
   * contains it (never drops commits), and never while another worktree has it checked out.
   * `baseCommit` is the fork point from `baseRef`, not HEAD: the branch already carries work.
   */
  async createOnBranch(
    repoPath: string,
    args: { branch: string; headCommit: string; baseRef: string; name: string },
  ): Promise<WorktreeResult> {
    const { branch, headCommit, baseRef, name } = args;
    if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(branch)) throw new Error("invalid branch");
    if (!FULL_COMMIT_RE.test(headCommit)) throw new Error("invalid headCommit");
    if (!this.isGit(repoPath)) throw new Error("continuation needs a git checkout");
    const remoteRef = `refs/remotes/origin/${branch}`;
    try {
      await timedAsync("git fetch", () =>
        execGit(
          [
            "-c",
            "http.lowSpeedLimit=1000",
            "-c",
            "http.lowSpeedTime=5",
            "fetch",
            "--no-write-fetch-head",
            "origin",
            `+refs/heads/${branch}:${remoteRef}`,
          ],
          { cwd: repoPath, timeout: 60_000, killSignal: "SIGKILL" },
        ),
      );
    } catch (err) {
      console.warn(`[worktree] createOnBranch: fetching ${branch} failed: ${err}`);
      throw new ContinuationBranchError("continuation_fetch_failed");
    }
    if (!this.isAncestor(repoPath, headCommit, remoteRef))
      throw new ContinuationBranchError("continuation_stale");
    if (this.branchExists(repoPath, branch)) {
      if (this.checkedOutIn(repoPath, branch))
        throw new ContinuationBranchError("continuation_branch_in_use");
      if (!this.isAncestor(repoPath, `refs/heads/${branch}`, remoteRef))
        throw new ContinuationBranchError("continuation_diverged");
    }
    const worktreePath = worktreePathFor(repoPath, name);
    if (existsSync(worktreePath)) throw new WorktreeOccupiedError(worktreePath);
    ensureShepherdExclude(repoPath);
    mkdirSync(dirname(worktreePath), { recursive: true });
    execGitSync(["worktree", "add", "--track", "-B", branch, worktreePath, remoteRef], {
      cwd: repoPath,
      stdio: "pipe",
    });
    let baseCommit: string | null = null;
    try {
      baseCommit =
        execGitSync(["merge-base", baseRef, "HEAD"], {
          cwd: worktreePath,
          stdio: "pipe",
          encoding: "utf8",
        }).trim() || null;
    } catch {
      /* best-effort: unrelated histories or an unreadable base: recorded as unknown */
    }
    return { worktreePath, branch, isolated: true, baseCommit };
  }

  private isAncestor(repoPath: string, ancestor: string, descendant: string): boolean {
    try {
      execGitSync(["merge-base", "--is-ancestor", ancestor, descendant], {
        cwd: repoPath,
        stdio: "pipe",
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Whether any worktree of `repoPath` (the main checkout included) has `branch` checked out. */
  private checkedOutIn(repoPath: string, branch: string): boolean {
    const out = execGitSync(["worktree", "list", "--porcelain"], {
      cwd: repoPath,
      stdio: "pipe",
      encoding: "utf8",
    });
    return out.split("\n").some((line) => line === `branch refs/heads/${branch}`);
  }

  /** Stamp the commit the fresh worktree's HEAD sits on. Read AFTER the add rather than resolved
   *  from the base ref up front, so the retry path's reused orphan branch reports what was really
   *  checked out. Never throws — an unreadable HEAD is recorded as unknown (null). */
  private withBaseCommit(wt: WorktreeResult): WorktreeResult {
    try {
      const out = execGitSync(["rev-parse", "--verify", "HEAD^{commit}"], {
        cwd: wt.worktreePath,
        stdio: "pipe",
        encoding: "utf8",
      });
      return { ...wt, baseCommit: out.trim() || null };
    } catch {
      return { ...wt, baseCommit: null };
    }
  }

  /** Make an explicitly requested base commit available locally (#2761): a no-op when the object
   *  is already present, else a bounded fetch of exactly that commit from origin (hosts like
   *  GitHub serve any reachable sha). Never throws and never moves a ref — a commit still missing
   *  afterwards surfaces as `create()`'s WorktreeMissingBaseError. `--no-write-fetch-head` keeps
   *  concurrent fetches from racing on FETCH_HEAD (see upstreamStatus). */
  async ensureCommit(repoPath: string, sha: string): Promise<void> {
    if (!FULL_COMMIT_RE.test(sha)) return;
    try {
      await execGit(["cat-file", "-e", `${sha}^{commit}`], { cwd: repoPath });
      return;
    } catch {
      // best-effort: existence probe; not present locally — fetch it below
    }
    try {
      await timedAsync("git fetch", () =>
        execGit(
          [
            "-c",
            "http.lowSpeedLimit=1000",
            "-c",
            "http.lowSpeedTime=5",
            "fetch",
            "--no-write-fetch-head",
            "origin",
            sha,
          ],
          { cwd: repoPath, timeout: 30_000, killSignal: "SIGKILL" },
        ),
      );
    } catch (err) {
      console.warn(`[worktree] ensureCommit: fetching ${sha} from origin failed: ${err}`);
    }
  }

  private baseRefResolvesToCommit(repoPath: string, baseRef: string): boolean {
    try {
      execGitSync(["rev-parse", "--verify", `${baseRef}^{commit}`], {
        cwd: repoPath,
        stdio: "pipe",
      });
      return true;
    } catch {
      return false;
    }
  }

  private gitStderr(err: unknown): string {
    return (
      String((err as { stderr?: unknown }).stderr ?? "").trim() ||
      (err instanceof Error ? err.message : String(err))
    );
  }

  private recoverFromAddFailure(
    repoPath: string,
    baseBranch: string,
    branch: string,
    worktreePath: string,
    err: unknown,
  ): WorktreeResult {
    const stderr = this.gitStderr(err);

    // Fast-fail: invalid base ref — git created nothing, no cleanup needed
    if (/invalid reference|not a valid object name|unknown revision/i.test(stderr)) {
      console.error(
        `[worktree] create: invalid base ref — worktreePath=${worktreePath} branch=${branch} stderr=${stderr}`,
      );
      throw new Error(`worktree isolation failed for ${branch} at ${worktreePath}: ${stderr}`, {
        cause: err,
      });
    }

    // Occupied path: another session is checked out here. The cleanup below is an `rm -rf`, so
    // reclaiming would delete that session's working tree — including work it has not committed,
    // which for a planning-phase session is everything. Refuse, loudly. Historically this branch
    // fired ONLY on `already exists`, and every one of those was a live checkout.
    if (this.isRegisteredWorktree(repoPath, worktreePath)) {
      console.error(
        `[worktree] create: path already checked out, refusing to reclaim — worktreePath=${worktreePath} branch=${branch} stderr=${stderr}`,
      );
      throw new WorktreeOccupiedError(worktreePath);
    }

    // Transient-looking failure: cleanup + retry
    console.warn(
      `[worktree] create: first worktree add failed, will cleanup+retry — branch=${branch} worktreePath=${worktreePath} stderr=${stderr}`,
    );
    this.cleanupPartial(repoPath, worktreePath);
    return this.retryWorktreeAdd(repoPath, baseBranch, branch, worktreePath, err, stderr);
  }

  private retryWorktreeAdd(
    repoPath: string,
    baseBranch: string,
    branch: string,
    worktreePath: string,
    firstErr: unknown,
    firstStderr: string,
  ): WorktreeResult {
    // If git auto-created the branch before dying (e.g. dir already existed), it
    // sits at baseBranch with no extra commits — safe to reuse.
    // If the branch pre-existed with unmerged commits, abort to preserve that work.
    const branchAhead = this.branchExists(repoPath, branch)
      ? this.commitsAhead(repoPath, baseBranch, branch)
      : -1; // -1 = branch does not exist

    if (branchAhead > 0) {
      // Pre-existing branch has unmerged work → abort, no cleanup (preserve the branch)
      console.error(
        `[worktree] create: branch ${branch} has ${branchAhead} unmerged commit(s), refusing shared checkout — worktreePath=${worktreePath}`,
      );
      throw new Error(
        `worktree isolation failed for ${branch} at ${worktreePath}: ${firstStderr}`,
        { cause: firstErr },
      );
    }

    const retryArgs =
      branchAhead === 0
        ? ["worktree", "add", worktreePath, branch] // reuse orphaned branch at baseBranch
        : ["worktree", "add", "-b", branch, worktreePath, baseBranch]; // fresh branch

    try {
      execGitSync(retryArgs, { cwd: repoPath, stdio: "pipe" });
      console.info(
        `[worktree] create: retry succeeded — branch=${branch} worktreePath=${worktreePath}`,
      );
      return { worktreePath, branch, isolated: true };
    } catch (err2) {
      const stderr2 = this.gitStderr(err2);
      this.cleanupPartial(repoPath, worktreePath);
      console.error(
        `[worktree] create: retry also failed, refusing shared checkout — worktreePath=${worktreePath} branch=${branch} stderr=${stderr2}`,
      );
      throw new Error(`worktree isolation failed for ${branch} at ${worktreePath}: ${stderr2}`, {
        cause: err2,
      });
    }
  }

  /** Whether `worktreePath` is a live checkout of `repoPath` — registered in `git worktree list`
   *  AND still present on disk. Both halves matter: a registration whose directory is gone is a
   *  stale record that the caller's `worktree prune` should clear, not an occupant to protect.
   *  Compared through realpath so a symlinked repo parent doesn't read as a different path.
   *  Fails CLOSED — an unreadable `git worktree list` answers "occupied", because the cost of
   *  guessing wrong is deleting a live session's uncommitted work. */
  private isRegisteredWorktree(repoPath: string, worktreePath: string): boolean {
    if (!existsSync(worktreePath)) return false;
    const real = (p: string): string => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    };
    let out: string;
    try {
      out = execGitSync(["worktree", "list", "--porcelain"], {
        cwd: repoPath,
        stdio: "pipe",
        encoding: "utf8",
      });
    } catch (err) {
      console.warn(`[worktree] worktree list failed for ${repoPath}; assuming occupied:`, err);
      return true;
    }
    const target = real(worktreePath);
    return out
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .some((l) => real(l.slice("worktree ".length).trim()) === target);
  }

  private cleanupPartial(repoPath: string, worktreePath: string): void {
    // Second line of defence for the same hazard recoverFromAddFailure guards: this also runs
    // from retryWorktreeAdd's catch, where a registered checkout must survive just as much.
    if (this.isRegisteredWorktree(repoPath, worktreePath)) {
      console.error(
        `[worktree] cleanup: ${worktreePath} is a registered worktree — refusing to remove it`,
      );
      return;
    }
    try {
      if (existsSync(worktreePath)) rmSync(worktreePath, { recursive: true, force: true });
    } catch (err) {
      console.warn(`[worktree] cleanup: could not remove partial ${worktreePath}:`, err);
    }
    try {
      execGitSync(["worktree", "prune"], { cwd: repoPath, stdio: "pipe" });
    } catch {
      /* best-effort: a stale registration is pruned by the next successful prune */
    }
  }

  /** True iff a local branch `branch` exists in `repoPath`. Used to pre-empt a
   *  rename collision before touching any remote. */
  branchExists(repoPath: string, branch: string): boolean {
    if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(branch)) return false;
    try {
      execGitSync(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
        cwd: repoPath,
        stdio: "pipe",
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Rename a local branch. `git branch -m` works even while the branch is checked
   *  out in a worktree, so this is safe to run on a live session's branch. Throws
   *  when the target name is already taken (the caller surfaces that as a conflict). */
  renameBranch(repoPath: string, oldBranch: string, newBranch: string): void {
    for (const b of [oldBranch, newBranch]) {
      if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(b)) throw new Error("invalid branch");
    }
    execGitSync(["branch", "-m", oldBranch, newBranch], { cwd: repoPath, stdio: "pipe" });
  }

  /** The branch currently checked out in `worktreePath`, or null when HEAD is
   *  detached or the path isn't a readable git worktree. This is the source of
   *  truth for which branch a session's PR will come from — an agent that runs
   *  `git checkout -b` / `git branch -m` moves it out from under the stored value.
   *  `repoPath` (trusted) pins the gitdir; an untrusted gitdir reads as null. */
  currentBranch(worktreePath: string, repoPath?: string): string | null {
    try {
      const pin = repoPath ? resolveWorktreePinSync(repoPath, worktreePath) : null;
      const out = execGitSync(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: worktreePath,
        stdio: "pipe",
        encoding: "utf8",
        pin,
      });
      return out.trim() || null;
    } catch {
      return null; // detached HEAD or not a worktree
    }
  }

  async currentHead(worktreePath: string, repoPath: string): Promise<string | null> {
    try {
      const pin = await resolveWorktreePin(repoPath, worktreePath);
      if (!pin) return null;
      const { stdout } = await execGit(["rev-parse", "--verify", "HEAD^{commit}"], {
        cwd: worktreePath,
        pin,
      });
      return FULL_COMMIT_RE.test(stdout.trim()) ? stdout.trim() : null;
    } catch {
      return null;
    }
  }

  async containsCommitAfter(proof: ResearchCommitProof): Promise<boolean> {
    const { repoPath, worktreePath, headSha, startHead } = proof;
    if (!FULL_COMMIT_RE.test(headSha) || !FULL_COMMIT_RE.test(startHead) || headSha === startHead)
      return false;
    try {
      const pin = await resolveWorktreePin(repoPath, worktreePath);
      if (!pin) return false;
      return await provesResearchCommit(proof, pin);
    } catch {
      return false;
    }
  }

  /** Commits on `branch` not yet on `baseBranch` (`git rev-list --count base..branch`).
   *  0 means the branch tip still equals base — the "nothing committed yet" window in
   *  which an auto-rename can safely move the branch. Returns a large number on any
   *  git error so callers treat an unknowable state as "not safe to rename". */
  commitsAhead(repoPath: string, baseBranch: string, branch: string): number {
    for (const b of [baseBranch, branch]) {
      if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(b)) return Number.MAX_SAFE_INTEGER;
    }
    try {
      const out = execGitSync(["rev-list", "--count", `${baseBranch}..${branch}`], {
        cwd: repoPath,
        stdio: "pipe",
        encoding: "utf8",
      });
      return Number.parseInt(out.trim(), 10) || 0;
    } catch {
      return Number.MAX_SAFE_INTEGER; // unknowable → not safe
    }
  }

  /** Freshen `baseBranch` from upstream at task-launch time, then return a `ResolvedBase`
   *  the caller uses to base the new worktree on.
   *
   *  Contract:
   *  1. Validates `baseBranch` — fails closed (no git calls) on an invalid refname.
   *  2. Calls `upstreamStatus()` to fetch and evaluate the branch against origin.
   *  3. Computes `baseRef`:
   *     - Non-diverged branch with an upstream → upstream sha (the new worktree starts fresh
   *       even when the local fast-forward below is skipped).
   *     - Diverged or no upstream → branch name (fall back to whatever is local).
   *  4. Best-effort local fast-forward (never throws, never blocks):
   *     - No upstream              → `localFf = "none"`.
   *     - Diverged                 → warn, `localFf = "skipped-diverged"`, local untouched.
   *     - Already up-to-date       → `localFf = "not-needed"`.
   *     - Behind / origin-only     → determine if `baseBranch` is HEAD in `repoPath`:
   *       - Checked out here (clean tree) → `git merge --ff-only <sha>` → "applied".
   *       - Checked out here (dirty tree) → skip, `localFf = "skipped-dirty"` (warn).
   *       - Not checked out here → `git branch -f <branch> <sha>` (creates or ff's the local
   *         ref without touching any working tree). Fails when the branch is HEAD in ANOTHER
   *         worktree → `localFf = "skipped-checked-out-elsewhere"` (warn). `baseRef` is
   *         unaffected — the new task still starts at the upstream sha.
   *
   *  All git calls are async (no sync I/O on the server loop) and individually try/caught.
   *  `ensureBaseRef` never throws. */
  async ensureBaseRef(repoPath: string, baseBranch: string): Promise<ResolvedBase> {
    const FAIL_CLOSED: ResolvedBase = {
      baseRef: baseBranch,
      behind: 0,
      ahead: 0,
      diverged: false,
      hasUpstream: false,
      localExists: false,
      localFf: "none",
    };

    if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(baseBranch)) return FAIL_CLOSED;

    let st;
    try {
      st = await upstreamStatus(repoPath, baseBranch);
    } catch {
      return FAIL_CLOSED;
    }

    // Compute baseRef: prefer the upstream sha for a clean fast-forwardable branch so
    // the new worktree starts fresh even when the local ff below is skipped.
    const baseRef = st.hasUpstream && !st.diverged && st.upstreamSha ? st.upstreamSha : baseBranch;

    const base: ResolvedBase = {
      baseRef,
      behind: st.behind,
      ahead: st.ahead,
      diverged: st.diverged,
      hasUpstream: st.hasUpstream,
      localExists: st.localExists,
      localFf: "none",
    };

    // Fast-forward logic — best-effort, each step individually try/caught.
    if (!st.hasUpstream) {
      base.localFf = "none";
      return base;
    }

    if (st.diverged) {
      console.warn(
        `[worktree] ensureBaseRef: ${baseBranch} has diverged from upstream — skipping local ff`,
      );
      base.localFf = "skipped-diverged";
      return base;
    }

    // Up to date?
    if (st.localExists && st.behind === 0) {
      base.localFf = "not-needed";
      return base;
    }

    // Behind or origin-only: try to bring local branch to st.upstreamSha.
    base.localFf = await this.fastForwardLocalBase(repoPath, baseBranch, st.upstreamSha!);
    if (base.localFf === "applied") base.localExists = true;
    return base;
  }

  /** Attempt to fast-forward the local `baseBranch` ref to `upstreamSha` in `repoPath`.
   *  Returns the `localFf` outcome:
   *  - "applied"                     — ff succeeded (merge --ff-only or branch -f)
   *  - "skipped-dirty"               — checked out here but tree is dirty (or ff-only failed)
   *  - "skipped-checked-out-elsewhere" — not checked out here, branch -f refused (other worktree)
   *  Never throws. */
  private async fastForwardLocalBase(
    repoPath: string,
    baseBranch: string,
    upstreamSha: string,
  ): Promise<ResolvedBase["localFf"]> {
    // Is baseBranch currently checked out in repoPath?
    let checkedOutHere = false;
    try {
      const { stdout } = await execGit(["symbolic-ref", "--short", "HEAD"], {
        cwd: repoPath,
      });
      checkedOutHere = stdout.trim() === baseBranch;
    } catch {
      // best-effort: detached HEAD or error → treat as not checked out here
    }

    if (checkedOutHere) {
      // Check working tree cleanliness — treat any error as dirty (safe default).
      let dirty = true;
      try {
        const { stdout } = await execGit(["status", "--porcelain"], {
          cwd: repoPath,
        });
        dirty = stdout.trim().length > 0;
      } catch {
        // best-effort: can't determine → treat as dirty (safe)
      }

      if (dirty) {
        console.warn(
          `[worktree] ensureBaseRef: ${baseBranch} is checked out with a dirty tree — skipping ff`,
        );
        return "skipped-dirty";
      }

      // Clean + checked out → merge --ff-only
      try {
        await execGit(["merge", "--ff-only", upstreamSha], { cwd: repoPath });
        return "applied";
      } catch (err) {
        console.warn(`[worktree] ensureBaseRef: ff-only merge failed for ${baseBranch}:`, err);
        return "skipped-dirty";
      }
    }

    // Not checked out in repoPath — use `git branch -f` (works for create + ff,
    // fails when the branch is HEAD in another worktree).
    try {
      await execGit(["branch", "-f", baseBranch, upstreamSha], { cwd: repoPath });
      return "applied";
    } catch (err) {
      // git refuses to move a ref that is HEAD in any worktree → skipped-checked-out-elsewhere
      console.warn(
        `[worktree] ensureBaseRef: branch -f ${baseBranch} failed (checked out elsewhere?):`,
        err,
      );
      return "skipped-checked-out-elsewhere";
    }
  }

  /** Whether the branch checked out at `worktreePath` is BEHIND `baseBranch` — i.e.
   *  base has commits not yet in HEAD, so a strict merge train must rebase first.
   *  Best-effort fetches `origin/<base>` and prefers it; falls back to the local
   *  base ref when offline. Returns:
   *    false → base is an ancestor of HEAD (up-to-date, safe to merge)
   *    true  → base has commits HEAD lacks (stale, rebase needed)
   *    null  → unknowable (bad worktree / git error / untrusted gitdir) → "do not merge"
   *  `repoPath` (trusted) pins the gitdir against a rewritten worktree `.git` gitfile.
   */
  async behindBase(
    worktreePath: string,
    baseBranch: string,
    repoPath?: string,
  ): Promise<boolean | null> {
    if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(baseBranch)) return null;
    let pin: GitPin | null;
    try {
      pin = repoPath ? await resolveWorktreePin(repoPath, worktreePath) : null;
    } catch {
      return null;
    }
    try {
      await timedAsync("git fetch", () =>
        execGit(["fetch", "origin", "--", baseBranch], { cwd: worktreePath, pin }),
      );
    } catch {
      /* best-effort: offline / no origin — compare against whatever base ref is local */
    }
    // Prefer the just-fetched remote ref; fall back to a local base branch.
    const candidates = [`origin/${baseBranch}`, baseBranch];
    for (const ref of candidates) {
      try {
        execGitSync(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
          cwd: worktreePath,
          stdio: "pipe",
          pin,
        });
      } catch {
        continue; // ref doesn't exist locally; try the next
      }
      try {
        execGitSync(["merge-base", "--is-ancestor", ref, "HEAD"], {
          cwd: worktreePath,
          stdio: "pipe",
          pin,
        });
        return false; // ref is an ancestor of HEAD → up-to-date
      } catch (err) {
        // exit 1 = "not an ancestor" → genuinely behind; any other exit (e.g. 128,
        // a transient/ref error) is unknowable → null (caller treats as "do not merge").
        if ((err as { status?: number }).status === 1) return true;
        return null;
      }
    }
    return null; // no usable base ref → unknown
  }

  /** Fetch `origin/<baseBranch>` in the (trusted) main checkout and return its tip sha, or null
   *  when the branch name is unsafe or no usable ref exists. A worktree shares the main checkout's
   *  refs, so one fetch serves every session on that base (#2589). */
  async baseTip(repoPath: string, baseBranch: string): Promise<string | null> {
    if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(baseBranch)) return null;
    try {
      await timedAsync("git fetch", () =>
        execGit(["fetch", "origin", "--", baseBranch], { cwd: repoPath, timeout: 60_000 }),
      );
    } catch {
      /* best-effort: offline / no origin — compare against whatever remote ref is local */
    }
    try {
      const { stdout } = await execGit(
        ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}^{commit}`],
        { cwd: repoPath, timeout: 10_000 },
      );
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  /** Commits reachable from `tip` but neither from the worktree's HEAD nor from `exclude` (a
   *  commit the session was already told about): `total` and the newest `max` as `<short> <subject>`
   *  lines. Retries without `exclude` if it no longer resolves. null when git can't answer. */
  async commitsMissingFromHead(
    repoPath: string,
    worktreePath: string,
    tip: string,
    exclude: string | null,
    max: number,
  ): Promise<{ total: number; lines: string[] } | null> {
    let pin: GitPin | null;
    try {
      pin = await resolveWorktreePin(repoPath, worktreePath);
    } catch {
      return null;
    }
    const run = async (range: string[]) => {
      const opts = { cwd: worktreePath, pin, timeout: 10_000 };
      const count = await execGit(["rev-list", "--count", ...range, "--"], opts);
      const log = await execGit(
        ["log", `--max-count=${max}`, "--format=%h %s", ...range, "--"],
        opts,
      );
      return {
        total: Number(count.stdout.trim()) || 0,
        lines: log.stdout.split("\n").filter((l) => l.length > 0),
      };
    };
    const base = [tip, "^HEAD"];
    try {
      return await run(exclude ? [...base, `^${exclude}`] : base);
    } catch {
      if (!exclude) return null;
    }
    try {
      return await run(base);
    } catch {
      return null;
    }
  }

  /** Whether `sha` is reachable from the branch tip checked out at `worktreePath`
   *  — i.e. the commit genuinely belongs to this session's branch. Used to reject
   *  a PR that `gh pr list --head <name>` matched purely on branch NAME: a prior,
   *  already-merged PR that reused this branch name reports a head commit that this
   *  freshly-cut branch does not contain. Returns:
   *    true  → `sha` is HEAD or an ancestor of it (this branch's own commit)
   *    false → `sha` is absent locally OR not an ancestor (a foreign / stale PR)
   *    null  → unknowable (worktree unusable / git couldn't run) → caller keeps the PR
   *
   *  Two known limitations of the reachability test:
   *  - **Assumes squash/rebase merges** (this repo's policy — merge commits are
   *    disabled). Under those, a merged feature commit is NOT an ancestor of main,
   *    so a reused-name branch cut from main fails to reach the old PR head → the
   *    collision is caught. On a repo using plain *merge commits*, the old PR's
   *    head stays reachable from main, so a fresh same-name branch would still
   *    "own" it and the collision would slip through.
   *  - **Transient false-negative after a self-rebase.** If a session's own PR
   *    merges and the still-active branch is then rebased/reset, the PR head is no
   *    longer an ancestor of HEAD, so a genuine MERGED is dropped to `none`. Rare
   *    (a session usually archives once its PR lands) and self-heals once the PR
   *    head returns to the history; acceptable versus the false-MERGED it prevents.
   *
   *  `repoPath` (trusted) pins the gitdir; an untrusted gitdir is unknowable → null.
   */
  containsCommit(worktreePath: string, sha: string, repoPath?: string): boolean | null {
    if (!/^[0-9a-fA-F]{7,64}$/.test(sha)) return null;
    let pin: GitPin | null;
    try {
      pin = repoPath ? resolveWorktreePinSync(repoPath, worktreePath) : null;
    } catch {
      return null;
    }
    try {
      execGitSync(["cat-file", "-e", `${sha}^{commit}`], {
        cwd: worktreePath,
        stdio: "pipe",
        pin,
      });
    } catch (err) {
      // git ran and reported the object missing (numeric exit) → a clean miss, the
      // commit isn't in this branch's store → false. No exit code means git never
      // ran (e.g. ENOENT on an unusable worktree cwd) → unknowable → null, so the
      // caller doesn't mistake a broken worktree for a foreign PR.
      return typeof (err as { status?: number }).status === "number" ? false : null;
    }
    try {
      execGitSync(["merge-base", "--is-ancestor", sha, "HEAD"], {
        cwd: worktreePath,
        stdio: "pipe",
        pin,
      });
      return true; // reachable from HEAD → this session's own commit
    } catch (err) {
      // exit 1 = "not an ancestor" → foreign commit; any other exit (e.g. 128) or a
      // spawn failure is unknowable → null (caller leaves the PR untouched).
      return (err as { status?: number }).status === 1 ? false : null;
    }
  }

  /** The ABSOLUTE shared git object store for `worktreePath` (`git rev-parse
   *  --git-common-dir`, resolved against the worktree). A worktree's own `.git` is a
   *  file pointing here; the bwrap membrane must bind this store rw so the agent's
   *  git ops reach the real refs/objects. Falls back to `<worktreePath>/.git` on any
   *  git error so a non-worktree (isolated:false) still yields a usable path.
   *  With `repoPath` (trusted) the store is read from the repo, never from the worktree's
   *  agent-writable `.git` gitfile — else a repointed gitfile would pick the RW bind. */
  gitCommonDir(worktreePath: string, repoPath?: string): string {
    const from = repoPath ?? worktreePath;
    try {
      const out = execGitSync(["rev-parse", "--git-common-dir"], {
        cwd: from,
        stdio: "pipe",
        encoding: "utf8",
      });
      return resolve(from, out.trim());
    } catch {
      return join(worktreePath, ".git");
    }
  }

  remove(worktreePath: string, opts?: { branch?: string | null; baseBranch?: string }): void {
    // Reap detached orphans (PPID-1 busy-loops/servers the agent left running) BEFORE
    // unlinking the worktree, while their cwd still resolves to the real path so the
    // sweep can match them (#1133). Best-effort: a sweep failure must never block
    // teardown. reapOrphansUnder self-guards against non-worktree paths.
    try {
      const reaped = this.reaper.reapOrphansUnder(worktreePath);
      if (reaped > 0) console.warn(`[worktree] reaped ${reaped} orphan(s) under ${worktreePath}`);
    } catch (err) {
      console.warn("[worktree] orphan sweep failed:", err);
    }
    let mainRepo: string | null = null;
    if (existsSync(worktreePath)) {
      try {
        // git worktree remove requires cwd in the main repo; find it via --git-common-dir
        const gitCommonDir = execGitSync(["rev-parse", "--git-common-dir"], {
          cwd: worktreePath,
          stdio: "pipe",
        })
          .toString()
          .trim();
        // --git-common-dir may be relative to the worktree; resolve before taking its parent
        mainRepo = dirname(resolve(worktreePath, gitCommonDir));
        execGitSync(["worktree", "remove", "--force", worktreePath], {
          cwd: mainRepo,
          stdio: "pipe",
        });
      } catch {
        /* best-effort: git refused (locked/edge/not-a-worktree); fall through to filesystem cleanup */
      }
    }
    // guarantee the workspace is gone even if `git worktree remove` failed or was skipped
    if (existsSync(worktreePath)) rmSync(worktreePath, { recursive: true, force: true });
    if (mainRepo) {
      // drop any stale worktree registration left behind
      try {
        execGitSync(["worktree", "prune"], { cwd: mainRepo, stdio: "pipe" });
      } catch {
        /* best-effort: a stale registration is pruned by the next successful prune */
      }
      // delete the branch only once it's merged into its base; keep unmerged work
      if (opts?.branch && opts.baseBranch) {
        this.pruneMergedBranch(mainRepo, opts.branch, opts.baseBranch);
      }
    }
    // Compose can reconstruct the project from labels after its files are gone. Keep this
    // asynchronous: an unavailable daemon must never hold up archival or the Bun event loop.
    try {
      // best-effort: an unavailable compose daemon must never fail archival
      void this.cleanupCompose?.(worktreePath).catch(() => {});
    } catch {
      /* best-effort: same, including a synchronously throwing injected hook */
    }
    // best-effort reclamation of the nested claude scratch dir for this worktree;
    // never blocks or fails archival (fire-and-forget, removeWorktreeScratch never throws).
    void removeWorktreeScratch(worktreePath).catch(() => {}); // best-effort: scratch reclamation only
  }

  /** Detached worktree at a specific commit, fetching it from origin first so a
   *  PR head pushed by the agent is present even when the local repo is behind.
   *  Used by the critic to review the exact PR head.
   *
   *  `slug` disambiguates the worktree path when callers do NOT have a unique sha to key
   *  on. The PR critic detaches at the PR head sha (unique per PR), so it omits `slug` and
   *  the path stays `…-review-<sha>` — reused-on-restart to reclaim an interrupted run (the
   *  `existsSync`-reclaim below is load-bearing for that slugless path). The plan reviewer,
   *  however, detaches every session at the SAME base-branch sha, so without a slug all plan
   *  reviews in a repo would collide on one path: a second begin() would blow away the first's
   *  live worktree, and both inflight records would then read the same `.shepherd-plan-review.json`
   *  — delivering one run's plan findings to another. It passes a per-RUN unique id (the reviewer's
   *  pinned session id, a fresh randomUUID per spawn) as `slug`, so the path disambiguates across
   *  RUNS — even two reviews of the SAME session at the SAME sha get distinct paths (#631), not
   *  just two different sessions.
   *
   *  `pullRef` is the OPTIONAL fork escape hatch for the standalone PR critic. A fork PR's head
   *  sha is NOT on the base repo's `origin` (it lives on the contributor's fork), so the `branch`
   *  fetch below can't land it and `worktree add --detach <sha>` would fail with a missing object.
   *  When provided (e.g. `refs/pull/<n>/head`, which GitHub exposes on the base repo's origin) it
   *  is ALSO fetched — same `--`-guarded grammar as the branch fetch — so the head sha reaches the
   *  local store before the checkout. Same-repo callers (ReviewService, the plan reviewer) omit it
   *  and behavior is unchanged. */
  async createDetached(
    repoPath: string,
    branch: string,
    sha: string,
    slug?: string,
    pullRef?: string,
  ): Promise<WorktreeResult> {
    if (!/^[0-9a-fA-F]{7,40}$/.test(sha)) throw new Error("invalid sha");
    // same refname grammar as create(); rejecting a leading "-" also blocks argv
    // flag-smuggling into the `git fetch` below (the `--` is belt-and-suspenders)
    if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(branch)) throw new Error("invalid branch");
    // A pull ref like `refs/pull/<n>/head` has the same safe refname shape; the leading-"-"
    // rejection + the `--` guard on its fetch block flag-smuggling identically to `branch`.
    if (pullRef !== undefined && !/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(pullRef)) {
      throw new Error("invalid pullRef");
    }
    // flat filesystem-safe token only — no `/` (subdirs) and no `.` (so no `..` traversal);
    // a session UUID satisfies this.
    if (slug !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(slug)) throw new Error("invalid slug");
    const parent = join(dirname(repoPath), ".shepherd-worktrees");
    const tag = slug ? `${slug}-${sha.slice(0, 8)}` : sha.slice(0, 8);
    const worktreePath = join(parent, `${basename(repoPath)}-review-${tag}`);
    mkdirSync(parent, { recursive: true });
    try {
      // best-effort: pull the PR head into the local object store (no-op if local)
      await timedAsync("git fetch", () =>
        execGit(["fetch", "origin", "--", branch], { cwd: repoPath }),
      );
    } catch {
      /* best-effort: offline / no origin — the sha may already be local; let worktree add decide */
    }
    if (pullRef !== undefined) {
      try {
        // Fork head: the `branch` fetch above can't reach it (the branch lives on the fork, not
        // base origin), so fetch the PR's pull ref too. Best-effort like the branch fetch — a
        // failure just leaves `worktree add` to surface a missing-object error the caller catches.
        await timedAsync("git fetch", () =>
          execGit(["fetch", "origin", "--", pullRef], { cwd: repoPath }),
        );
      } catch {
        /* best-effort: offline / no origin / ref gone — let worktree add decide */
      }
    }
    // A prior critic run interrupted by a restart can leave this path behind;
    // reclaim it (git worktree remove + fs cleanup) so a re-spawned review for
    // the same head isn't permanently blocked by `worktree add` hitting an
    // occupied directory.
    if (existsSync(worktreePath)) this.remove(worktreePath);
    // `worktree add --detach` is a full working-tree checkout — the heaviest local git op
    // here — and createDetached runs on the plan-gate / critic background-poll path, so run
    // it async to keep the checkout off the Bun event loop. (No stdin constraint, unlike
    // patch-id, so execGit works directly.)
    await timedAsync("git worktree add", () =>
      execGit(["worktree", "add", "--detach", worktreePath, sha], { cwd: repoPath }),
    );
    return { worktreePath, branch: null, isolated: true };
  }

  /**
   * Attach an existing branch to a new worktree path. Unlike `create()`, does NOT create
   * a new branch — it checks out an existing one. Used by `restore()` to re-surface an
   * archived session whose branch survived on disk.
   *
   * Steps:
   * 1. Validate `branch` refname.
   * 2. Remove any stale `worktreePath` (no branch opts — must not prune the branch).
   * 3. Verify the branch ref exists; throw `WorktreeRestoreError("branch_gone")` if not.
   * 4. Ensure the parent directory exists.
   * 5. `git worktree add <worktreePath> <branch>` (no -b).
   *    - Already checked out elsewhere → `WorktreeRestoreError("branch_in_use")`.
   *    - Any other failure → rethrow.
   * 6. Return `worktreePath`.
   */
  restoreExisting(repoPath: string, branch: string, worktreePath: string): string {
    if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(branch)) {
      throw new Error("invalid branch");
    }
    if (existsSync(worktreePath)) {
      this.remove(worktreePath); // no branch opts → never prunes the branch
    }
    // Pre-check: branch ref must exist
    try {
      execGitSync(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
        cwd: repoPath,
        stdio: "pipe",
      });
    } catch {
      throw new WorktreeRestoreError("branch_gone");
    }
    mkdirSync(dirname(worktreePath), { recursive: true });
    try {
      execGitSync(["worktree", "add", worktreePath, branch], {
        cwd: repoPath,
        stdio: "pipe",
      });
    } catch (err) {
      const stderr = this.gitStderr(err);
      if (/already checked out|is already used by worktree/i.test(stderr)) {
        throw new WorktreeRestoreError("branch_in_use");
      }
      throw err;
    }
    return worktreePath;
  }

  /**
   * `restoreExisting` for a session whose merged branch was deleted: the same worktree path (the
   * conversation is resumed by its cwd) on a NEW `branch` cut from `baseRef`, which already holds
   * the merged work. A base that is gone too leaves nothing to restore onto →
   * `WorktreeRestoreError("branch_gone")`. Async: the checkout must not block the server loop.
   */
  async restoreOnNewBranch(
    repoPath: string,
    branch: string,
    baseRef: string,
    worktreePath: string,
  ): Promise<void> {
    if (![branch, baseRef].every((r) => /^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(r))) {
      throw new Error("invalid branch");
    }
    try {
      await timedAsync("git rev-parse", () =>
        execGit(["rev-parse", "--verify", `${baseRef}^{commit}`], { cwd: repoPath }),
      );
    } catch {
      throw new WorktreeRestoreError("branch_gone");
    }
    mkdirSync(dirname(worktreePath), { recursive: true });
    await timedAsync("git worktree add", () =>
      execGit(["worktree", "add", "-b", branch, worktreePath, baseRef], { cwd: repoPath }),
    );
  }

  /** Delete `branch` iff it is fully merged into `baseBranch`; otherwise retain it. */
  private pruneMergedBranch(mainRepo: string, branch: string, baseBranch: string): void {
    try {
      // exits 0 when branch's tip is an ancestor of base (i.e. nothing would be lost)
      execGitSync(["merge-base", "--is-ancestor", branch, baseBranch], {
        cwd: mainRepo,
        stdio: "pipe",
      });
    } catch {
      return; // unmerged (or check failed) → keep the branch and its commits
    }
    try {
      execGitSync(["branch", "-D", branch], { cwd: mainRepo, stdio: "pipe" });
    } catch {
      /* best-effort: the branch is merged, so a failed delete loses no work */
    }
  }
}
