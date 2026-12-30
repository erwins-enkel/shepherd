import {
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  statSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  mkdirSync,
  rmSync,
  openSync,
  closeSync,
  constants,
} from "node:fs";
import { execGit, execGitSync } from "./safe-git";
import { dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { expandHome, safeRepoDir } from "./validate";
import { sanitizeDetail } from "./forge/gh-attempt";
import type { ProjectDoc } from "./project-docs";
import { execFileAsync } from "./instrument";
import { withTimeout } from "./async";

/** Shape of Node child_process exec errors (code / signal / killed / stderr). */
interface ExecLikeError {
  code?: string | number;
  signal?: string;
  killed?: boolean;
  stderr?: string | Buffer;
  message?: string;
}

/** Narrow an unknown (e.g. a JSON.parse result) to an indexable object. */
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}

export interface RepoEntry {
  name: string;
  path: string;
  display: string;
  /** Most-recent session createdAt for this repo; undefined if never used. */
  lastUsedAt?: number;
  /** Count of sessions (agents) run on this repo within the recent window; undefined if none. */
  recentAgentCount?: number;
  /** realpathSync(path) — the form session.repoPath (safeRepoDir) carries; falls back
   *  to `path` when realpath fails. Lets the client resolve a realpath'd session repo
   *  and a raw backlog repo to the same entry. */
  realPath: string;
}

/** realpathSync with a fallback to the raw path on throw (broken symlink / vanished entry). */
export function realpathOrRaw(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Collapse the user's home directory to `~` in a display path, matching listRepos's convention. */
function toDisplay(p: string): string {
  const home = homedir();
  return home && p.startsWith(home) ? "~" + p.slice(home.length) : p;
}

/**
 * Home-directory children macOS guards behind a privacy (TCC) prompt, or that
 * are system folders rather than repos. With the default repo root ($HOME) every
 * child is a candidate repo that pollers read into (TODO.md, `.git`, workflows),
 * so a fresh install made the app that launched the server ask for Desktop,
 * Documents, Downloads, … access it never needed.
 */
const MACOS_HOME_PRIVACY_DIRS = new Set([
  "Applications",
  "Desktop",
  "Documents",
  "Downloads",
  "Library",
  "Movies",
  "Music",
  "Pictures",
  "Public",
]);

/** Sync clients' home folders (or aliases), each a separate File Provider prompt. */
const CLOUD_SYNC_NAME =
  /^(OneDrive|Google ?Drive|Dropbox|iCloud Drive|Box|Creative Cloud Files)\b/i;

/** Whether a symlink in $HOME points into a File Provider or iCloud location. */
function linksIntoCloudStorage(path: string, home: string): boolean {
  let target: string;
  try {
    if (!lstatSync(path).isSymbolicLink()) return false;
    target = resolve(dirname(path), readlinkSync(path));
  } catch {
    return false;
  }
  const guarded = [
    join(home, "Library", "CloudStorage"),
    join(home, "Library", "Mobile Documents"),
    "/Volumes/GoogleDrive",
  ];
  return guarded.some((dir) => target === dir || target.startsWith(dir + sep));
}

/**
 * Skip privacy-guarded and cloud-sync folders when the repo root is the home
 * directory itself, deciding from the name and link alone so nothing inside them
 * is touched. An operator who points the repo root at such a folder chose it, so
 * that case still lists — and prompts — as before.
 */
function isGuardedHomeEntry(name: string, path: string, home: string): boolean {
  return (
    MACOS_HOME_PRIVACY_DIRS.has(name) ||
    CLOUD_SYNC_NAME.test(name) ||
    linksIntoCloudStorage(path, home)
  );
}

export function listRepos(
  repoRoot: string,
  opts: { home?: string; platform?: NodeJS.Platform } = {},
): RepoEntry[] {
  let entries: string[];
  try {
    entries = readdirSync(repoRoot);
  } catch {
    return [];
  }
  const home = opts.home ?? homedir();
  const guardHome =
    (opts.platform ?? process.platform) === "darwin" &&
    !!home &&
    resolve(repoRoot) === resolve(home);
  return entries
    .filter((name) => !guardHome || !isGuardedHomeEntry(name, join(repoRoot, name), home))
    .map((name) => {
      const p = join(repoRoot, name);
      return { name, path: p, display: toDisplay(p), realPath: realpathOrRaw(p) };
    })
    .filter((e) => {
      try {
        return statSync(e.path).isDirectory() && !e.name.startsWith(".");
      } catch {
        return false;
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Map a realpath-resolved repo dir (e.g. from {@link safeRepoDir}, which follows
 * symlinks) back to the path form {@link listRepos} enumerates — the raw
 * `join(repoRoot, name)`. That raw form is the key the backlog counts cache and
 * `buildBacklogPayload` read by, so a caller holding the realpath (the merge
 * path) must reconcile to it or it writes/reads a *different* cache key under a
 * symlinked repoRoot/repo — silently operating on a phantom entry.
 *
 * Matches by realpath-comparing each enumerated repo against `realDir`. Returns
 * `realDir` unchanged when nothing matches (e.g. a repo outside repoRoot), so the
 * caller still refreshes a sane key rather than dropping the request.
 */
export function listReposPathForReal(realDir: string, repoRoot: string): string {
  const realpathOr = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p; // broken symlink / vanished entry — can't match, skip past it
    }
  };
  const match = listRepos(repoRoot).find((r) => realpathOr(r.path) === realDir);
  return match?.path ?? realDir;
}

/** realpath → raw listRepos path for the given repos; unresolvable entries are skipped. */
function realToRawMap(repos: readonly { path: string }[]): Map<string, string> {
  const realToRaw = new Map<string, string>();
  for (const r of repos) {
    try {
      realToRaw.set(realpathSync(r.path), r.path);
    } catch {
      // best-effort: broken symlink / vanished entry — can't be matched, skip it
    }
  }
  return realToRaw;
}

/**
 * Batch counterpart to {@link listReposPathForReal}: translate a set of realpath-
 * resolved repo dirs (e.g. repo_config keys written via safeRepoDir) into the raw
 * `join(repoRoot, name)` form {@link listRepos} enumerates, reusing an *already-
 * enumerated* `repos` list so it builds the realpath→raw map once instead of
 * re-readdir'ing per entry. Unmatched entries (a repo outside the root, a broken
 * symlink) pass through unchanged, mirroring the single-path fallback.
 */
export function reconcileRealPathsToRaw(
  realPaths: Iterable<string>,
  repos: readonly { path: string }[],
): Set<string> {
  const realToRaw = realToRawMap(repos);
  const out = new Set<string>();
  for (const p of realPaths) out.add(realToRaw.get(p) ?? p);
  return out;
}

/** {@link reconcileRealPathsToRaw} for a realpath-keyed record (e.g. issueFilter.repoOverrides):
 *  the same entries, re-keyed into raw listRepos space. Unmatched keys pass through. */
export function reconcileRealPathRecordToRaw<V>(
  record: Record<string, V>,
  repos: readonly { path: string }[],
): Record<string, V> {
  const keys = Object.keys(record);
  if (keys.length === 0) return {};
  const realToRaw = realToRawMap(repos);
  return Object.fromEntries(keys.map((k) => [realToRaw.get(k) ?? k, record[k]!]));
}

const TODO = "TODO.md";

/**
 * `O_NOFOLLOW` makes the open itself refuse a symlinked final component, replacing a
 * check-then-use pair (`lstat`/`existsSync` then read/write) that a swap between the two
 * calls could defeat. Only the FINAL component is covered — safe here because
 * {@link safeRepoDir} already `realpathSync`es the directory and enforces containment
 * before we build the path, so `dir` cannot itself be a planted symlink.
 *
 * POSIX, Linux and macOS report `ELOOP`; some BSDs report `EMLINK`. Both are accepted so
 * the refusal does not depend on a platform the tests never exercise.
 */
const SYMLINK_ERRNOS = new Set(["ELOOP", "EMLINK"]);

function isSymlinkRefusal(e: unknown): boolean {
  return SYMLINK_ERRNOS.has(String((e as NodeJS.ErrnoException).code));
}

export function readTodo(
  repoPathRaw: string,
  repoRoot: string,
): { ok: boolean; exists: boolean; content: string } {
  const dir = safeRepoDir(repoPathRaw, repoRoot);
  if (!dir) return { ok: false, exists: false, content: "" };
  const file = join(dir, TODO);
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    // Absent is the normal empty-TODO case. A SYMLINKED TODO.md reads as absent too:
    // `ok: false` would surface as a 400 "invalid repo path" on a perfectly valid repo,
    // and would regress a DANGLING symlink, which returns `exists: false` today.
    // Reporting "no TODO yet" leaks nothing and keeps the pane usable; `writeTodo` still
    // refuses that same file, so the symlink cannot be silently written through either.
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || isSymlinkRefusal(e)) {
      return { ok: true, exists: false, content: "" };
    }
    throw e;
  }
  try {
    return { ok: true, exists: true, content: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
}

export function writeTodo(repoPathRaw: string, repoRoot: string, content: string): boolean {
  const dir = safeRepoDir(repoPathRaw, repoRoot);
  if (!dir) return false;
  if (typeof content !== "string" || content.length > 100_000) return false;
  const file = join(dir, TODO);
  let fd: number;
  try {
    // O_TRUNC is what shortens an existing TODO.md: writeFileSync(fd, …) writes from the
    // current file position and does NOT truncate, so without it a shorter body would
    // leave the tail of the previous one behind.
    fd = openSync(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      0o666,
    );
  } catch (e) {
    if (isSymlinkRefusal(e)) return false; // symlinked TODO.md — same refusal as before
    throw e;
  }
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Clone a remote (or local) git repository into `<repoRoot>/<name>`.
 * Returns `{ ok: true, entry }` on success, or `{ ok: false, error }` with
 * one of: `clonerepo_failed_outside`, `clonerepo_failed_exists`, or a code
 * from `classifyCloneError` — the latter with git's own stderr as a
 * single-line, credential-redacted `detail` for the dialog's "technical details".
 * Async: a coordinator Shepherd clones a task's project onto this machine unasked, and the
 * clone must not hold up the sessions already running here.
 */
export async function cloneRepo(
  url: string,
  name: string,
  repoRoot: string,
): Promise<{ ok: true; entry: RepoEntry } | { ok: false; error: string; detail?: string }> {
  const root = resolve(expandHome(repoRoot));
  const target = join(root, name);

  // Containment guard — `name` must not escape the root (e.g. "../escape")
  if (!(target === root || target.startsWith(root + sep))) {
    return { ok: false, error: "clonerepo_failed_outside" };
  }

  // Existence guard — never overwrite an existing directory/file
  if (existsSync(target)) {
    return { ok: false, error: "clonerepo_failed_exists" };
  }

  try {
    await execGit(["clone", "--", url, target], {
      timeout: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  } catch (e) {
    const detail = sanitizeDetail(String((e as ExecLikeError).stderr ?? ""));
    return { ok: false, error: classifyCloneError(e), ...(detail ? { detail } : {}) };
  }

  const entry: RepoEntry = {
    name,
    path: target,
    display: toDisplay(target),
    realPath: realpathOrRaw(target),
  };
  return { ok: true, entry };
}

/**
 * The URL another machine clones this checkout's project from: its `origin`, or null when it has
 * none. User info in an http(s) URL (`https://user:token@host/…`) is dropped — a credential of this
 * machine never travels to another one, which clones with its own.
 */
export async function originCloneUrl(repoPath: string): Promise<string | null> {
  let url: string;
  try {
    url = (
      await execGit(["-C", repoPath, "remote", "get-url", "origin"], { timeout: 10_000 })
    ).stdout.trim();
  } catch {
    return null;
  }
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) return url;
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function classifyCloneError(e: unknown): string {
  const err = e as ExecLikeError;
  if (err.killed && err.signal === "SIGTERM") return "clonerepo_failed_timeout";
  const stderr = String(err.stderr ?? "").toLowerCase();
  if (
    stderr.includes("authentication failed") ||
    stderr.includes("could not read username") ||
    stderr.includes("terminal prompts disabled") ||
    stderr.includes("permission denied") ||
    stderr.includes("403") ||
    stderr.includes("could not read password")
  ) {
    return "clonerepo_failed_auth";
  }
  if (stderr.includes("already exists and is not an empty directory")) {
    return "clonerepo_failed_exists";
  }
  if (
    stderr.includes("repository not found") ||
    stderr.includes("does not appear to be a git repository") ||
    stderr.includes("could not resolve host") ||
    stderr.includes("unable to access")
  ) {
    return "clonerepo_failed_url";
  }
  return "clonerepo_failed_url";
}

// ── createProject ─────────────────────────────────────────────────────────────

/**
 * Injectable async gh runner so the network call never blocks Bun's loop and
 * tests can stub it. Mirrors GhRunner in forge/github.ts.
 */
export type GhRunner = (args: string[]) => Promise<void>;

/** How long a raced gh runner's child outlives the race before it is killed. */
const RUNNER_KILL_GRACE_MS = 5_000;

/** Run `gh`, rejecting with `code: "_timeout"` after `timeoutMs`. The child's own cap trails the
 *  race by {@link RUNNER_KILL_GRACE_MS}, so the race still classifies `_timeout`, then the child
 *  is reaped. */
async function raceGh(args: string[], timeoutMs: number, maxBuffer: number, message: string) {
  const timeoutErr = Object.assign(new Error(message), { code: "_timeout" });
  await withTimeout(
    execFileAsync("gh", args, { maxBuffer, timeout: timeoutMs + RUNNER_KILL_GRACE_MS }).then(
      () => undefined,
    ),
    timeoutMs,
    () => {
      throw timeoutErr;
    },
  );
}

/** Default gh runner: promisified execFile wrapped in a 60s timeout.
 *  On timeout, rejects with an error whose `code` is `"_timeout"` so
 *  classifyProjectError maps it to `newproject_failed_timeout`.
 */
const defaultGhRunner: GhRunner = (args) =>
  raceGh(args, 60_000, 2 * 1024 * 1024, "gh runner timed out");

/** Injectable gh runner that returns stdout — used to enumerate the GitHub
 *  owners (the authenticated user + their orgs) the new-project dialog offers. */
export type GhOutRunner = (args: string[]) => Promise<string>;

const defaultGhOutRunner: GhOutRunner = async (args) => {
  const { stdout } = await execFileAsync("gh", args, {
    maxBuffer: 2 * 1024 * 1024,
    timeout: 15_000,
  });
  return stdout.toString();
};

export type GithubOwners = { login: string; orgs: string[] };

/**
 * Enumerate the GitHub owners a new repo can be created under: the authenticated
 * user's login plus every org they belong to (`/user/orgs` needs the `read:org`
 * scope; if it's missing or the call fails we fall back to no orgs rather than
 * erroring, so the dialog still offers the personal account).
 * Throws only when the login itself can't be resolved (gh missing / not authed).
 */
export async function listGithubOwners(runner?: GhOutRunner): Promise<GithubOwners> {
  const run = runner ?? defaultGhOutRunner;
  const login = (await run(["api", "user", "--jq", ".login"])).trim();
  let orgs: string[];
  try {
    const out = await run(["api", "user/orgs", "--jq", ".[].login"]);
    orgs = out
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    // Missing read:org scope (or any org-list failure) → personal account only.
    orgs = [];
  }
  return { login, orgs };
}

/** A GitHub repository the authenticated user can clone — their own plus any they
 *  reach as a collaborator or org/team member. `url` is the HTTPS clone URL. */
export type GithubRepo = {
  /** "owner/repo" */
  nameWithOwner: string;
  owner: string;
  name: string;
  /** HTTPS clone URL (e.g. https://github.com/owner/repo.git). */
  url: string;
  isPrivate: boolean;
  isFork: boolean;
  isArchived: boolean;
  /** ISO timestamp of the last push, or null; used to sort most-recent first. */
  pushedAt: string | null;
};

/** Default stdout `gh` runner for repo enumeration: a 30s timeout and a larger
 *  buffer than {@link defaultGhOutRunner}, since `--paginate` over a user with many
 *  repos can return a few MB across pages. */
const defaultGhReposRunner: GhOutRunner = async (args) => {
  const { stdout } = await execFileAsync("gh", args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  });
  return stdout.toString();
};

/**
 * Enumerate every GitHub repo the authenticated user can clone: their own repos
 * plus any they reach as a collaborator or org/team member
 * (`affiliation=owner,collaborator,organization_member`). Paginates so users with
 * more than a page of repos get the full set, sorted most-recently-pushed first.
 *
 * Returns `{ login, repos }`; `login` (the authenticated user, best-effort) lets the
 * caller separate the user's own account from the teams they belong to. Throws when
 * the repo listing itself fails (gh missing / not authed) so the route can degrade to
 * the URL-only clone path.
 */
export async function listGithubRepos(
  runner?: GhOutRunner,
): Promise<{ login: string | null; repos: GithubRepo[] }> {
  const run = runner ?? defaultGhReposRunner;

  let login: string | null = null;
  try {
    login = (await run(["api", "user", "--jq", ".login"])).trim() || null;
  } catch {
    // best-effort: login is only used to group "your account" vs teams — degrade silently.
  }

  const out = await run([
    "api",
    "user/repos?per_page=100&affiliation=owner,collaborator,organization_member&sort=pushed",
    "--paginate",
    "--jq",
    ".[] | {nameWithOwner: .full_name, owner: .owner.login, name: .name, url: .clone_url, isPrivate: .private, isFork: .fork, isArchived: .archived, pushedAt: .pushed_at}",
  ]);

  const seen = new Set<string>();
  const repos: GithubRepo[] = [];
  for (const line of out.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(t);
    } catch {
      continue; // skip a malformed jq line rather than failing the whole list
    }
    const o = raw as Record<string, unknown>;
    if (
      !isRecord(raw) ||
      typeof o.nameWithOwner !== "string" ||
      typeof o.url !== "string" ||
      typeof o.owner !== "string" ||
      typeof o.name !== "string"
    ) {
      continue;
    }
    const key = o.nameWithOwner.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    repos.push({
      nameWithOwner: o.nameWithOwner,
      owner: o.owner,
      name: o.name,
      url: o.url,
      isPrivate: !!o.isPrivate,
      isFork: !!o.isFork,
      isArchived: !!o.isArchived,
      pushedAt: typeof o.pushedAt === "string" ? o.pushedAt : null,
    });
  }
  return { login, repos };
}

/** Check whether a commit identity is available — either via the GIT_AUTHOR_ /
 *  GIT_COMMITTER_ environment variables (which git honors over config, e.g. on
 *  CI runners without a global config) or via configured user.name/user.email. */
function gitIdentityPresent(): boolean {
  const env = process.env;
  if (
    env.GIT_AUTHOR_NAME &&
    env.GIT_AUTHOR_EMAIL &&
    env.GIT_COMMITTER_NAME &&
    env.GIT_COMMITTER_EMAIL
  ) {
    return true;
  }
  try {
    const name = execGitSync(["config", "--get", "user.name"], {
      stdio: "pipe",
      timeout: 5000,
    })
      .toString()
      .trim();
    const email = execGitSync(["config", "--get", "user.email"], {
      stdio: "pipe",
      timeout: 5000,
    })
      .toString()
      .trim();
    return name.length > 0 && email.length > 0;
  } catch {
    return false;
  }
}

type ProjectErrorPredicate = (e: unknown, stderr: string) => boolean;
const PROJECT_ERROR_TABLE: Array<[ProjectErrorPredicate, string]> = [
  // Explicit timeout code set by the default runner
  [(e) => (e as ExecLikeError).code === "_timeout", "newproject_failed_timeout"],
  // killed by SIGTERM (e.g. from execFileSync timeout option)
  [
    (e) => !!(e as ExecLikeError).killed && (e as ExecLikeError).signal === "SIGTERM",
    "newproject_failed_timeout",
  ],
  // gh not installed
  [
    (e, s) => (e as ExecLikeError).code === "ENOENT" || s.includes("command not found"),
    "newproject_failed_gh_missing",
  ],
  // gh auth failures
  [
    (_, s) =>
      s.includes("not logged") ||
      s.includes("auth status") ||
      s.includes("gh auth login") ||
      s.includes("authentication") ||
      s.includes("you are not logged"),
    "newproject_failed_gh_auth",
  ],
  // GitHub repo name already exists
  [
    (_, s) =>
      s.includes("name already exists") ||
      s.includes("already exists on") ||
      (s.includes("could not create repository") && s.includes("exists")),
    "newproject_failed_gh_exists",
  ],
  // local git failures
  [
    (_, s) =>
      s.includes("fatal:") ||
      s.includes("not a git repository") ||
      s.includes("author identity unknown"),
    "newproject_failed_git",
  ],
  // any other non-empty stderr from a gh repo create is a remote failure
  [(_, s) => s.length > 0, "newproject_failed_remote"],
];

/**
 * Classify an error from createProject into a stable `newproject_failed_*` code.
 * Mirrors classifyCloneError in style — lowercase stderr before matching.
 */
export function classifyProjectError(e: unknown): string {
  const err = e as ExecLikeError;
  const stderr = String(err.stderr ?? err.message ?? "").toLowerCase();
  for (const [predicate, code] of PROJECT_ERROR_TABLE) {
    if (predicate(e, stderr)) return code;
  }
  return "newproject_failed_generic";
}

/**
 * Classify a failure of the LOCAL bootstrap (mkdir, git init/add/commit, file writes). Only git's
 * own failures keep their code; everything else (a filesystem error, git missing, a git timeout)
 * is `newproject_failed_generic` — the remote/gh codes of {@link classifyProjectError} would blame
 * GitHub for a step that never touched it. The caller sends the raw cause as `detail`.
 */
export function classifyLocalBootstrapError(e: unknown): string {
  return classifyProjectError(e) === "newproject_failed_git"
    ? "newproject_failed_git"
    : "newproject_failed_generic";
}

/** The redacted single-line cause of a local bootstrap failure: git's stderr, else the message. */
function localFailureDetail(e: unknown): string {
  const err = e as ExecLikeError;
  const stderr = String(err.stderr ?? "").trim();
  return sanitizeDetail(stderr || String(err.message ?? ""));
}

/**
 * Bootstrap a new git project at `<repoRoot>/<input.name>`.
 *
 * Returns `{ ok: true, entry }` on full success,
 * `{ ok: true, entry, warning }` when local succeeded but GitHub failed (partial success),
 * or `{ ok: false, error }` when the local setup itself failed.
 *
 * Pre-commit failures clean up the half-created directory.
 * Remote failures never clean up — the local repo is kept.
 *
 * @param input - The new project's name, idea, remote toggle, visibility and optional owner.
 * @param repoRoot - Parent directory the project is created under (`~` is expanded).
 * @param ghRunner - Injectable async runner for `gh` CLI calls (default: promisified execFile + 60s timeout).
 * @param _identityCheck - Injectable identity checker; defaults to `gitIdentityPresent()`. Exposed for tests
 *   because Bun's process.env mutations don't propagate to child processes in the same way Node does.
 */
export async function createProject(
  input: {
    name: string;
    idea: string;
    createRemote: boolean;
    visibility: "private" | "public";
    owner?: string;
  },
  repoRoot: string,
  ghRunner?: GhRunner,
  _identityCheck?: () => boolean,
  docs: readonly ProjectDoc[] = [],
): Promise<
  { ok: true; entry: RepoEntry; warning?: string } | { ok: false; error: string; detail?: string }
> {
  const runner = ghRunner ?? defaultGhRunner;
  const identityOk = _identityCheck ?? gitIdentityPresent;

  // Step 1: Resolve paths + containment + existence checks (defense-in-depth)
  const root = resolve(expandHome(repoRoot));
  const target = join(root, input.name);

  const inside = target === root || target.startsWith(root + sep);
  if (!inside) return { ok: false, error: "newproject_failed_outside" };
  if (existsSync(target)) return { ok: false, error: "newproject_failed_exists" };

  // Step 2: Identity pre-check (before any fs mutation)
  if (!identityOk()) return { ok: false, error: "newproject_failed_identity" };

  // Steps 3–7: fs mutations (mkdir, git init, write files, git add + commit)
  const localResult = bootstrapLocalRepo(input, target, docs);
  if (!localResult.ok) return localResult;

  // Step 8: build RepoEntry
  const entry: RepoEntry = {
    name: input.name,
    path: target,
    display: toDisplay(target),
    realPath: realpathOrRaw(target),
  };

  // Step 9: if no remote requested, done
  if (!input.createRemote) return { ok: true, entry };

  // Step 10: remote step — local repo is already committed; keep it on any failure here
  const warning = await pushToGitHub(runner, input, target);
  return warning ? { ok: true, entry, warning } : { ok: true, entry };
}

/**
 * Write the bootstrap files (README.md, .gitignore, CLAUDE.md), git-init, add, and commit.
 * Cleans up the half-created directory on pre-commit failure.
 */
function bootstrapLocalRepo(
  input: { name: string; idea: string },
  target: string,
  docs: readonly ProjectDoc[],
): { ok: true } | { ok: false; error: string; detail?: string } {
  try {
    mkdirSync(target, { recursive: false });
    execGitSync(["init", "-b", "main"], { cwd: target, stdio: "pipe", timeout: 30_000 });
    writeBootstrapFiles(input, target);
    writeProjectDocs(target, docs);
    execGitSync(["add", "-A"], { cwd: target, stdio: "pipe", timeout: 30_000 });
    execGitSync(["commit", "-m", "chore: project bootstrap"], {
      cwd: target,
      stdio: "pipe",
      timeout: 30_000,
    });
  } catch (e) {
    // Everything in the try runs before (or is) the bootstrap commit, so any
    // failure leaves no usable repo — always clean up the half-created dir.
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      /* best-effort: cleanup; the bootstrap error below is what gets reported */
    }
    const error = classifyLocalBootstrapError(e);
    const detail = localFailureDetail(e);
    console.warn(`[newproject] local bootstrap failed (${error}): ${detail}`);
    return { ok: false, error, ...(detail ? { detail } : {}) };
  }
  return { ok: true };
}

/** #3112: the imported PRD + design export, under `docs/<area>/` — paths are pre-validated by
 *  `parseProjectDocs` (src/project-docs.ts), so the join can't leave the area. */
function writeProjectDocs(target: string, docs: readonly ProjectDoc[]): void {
  for (const d of docs) {
    const file = join(target, "docs", d.area, ...d.relPath.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, d.data);
  }
}

/** Write README.md, .gitignore, and CLAUDE.md into the newly-created project directory. */
function writeBootstrapFiles(input: { name: string; idea: string }, target: string): void {
  const ideaText = input.idea.trim();
  const readmeIdea = ideaText || "_No description yet._";
  const claudeIdea = ideaText || "(to be defined)";

  writeFileSync(join(target, "README.md"), `# ${input.name}\n\n${readmeIdea}\n`, "utf8");
  writeFileSync(
    join(target, ".gitignore"),
    `node_modules/\n.DS_Store\n*.log\n.env\n.env.*\ndist/\nbuild/\n`,
    "utf8",
  );
  writeFileSync(
    join(target, "CLAUDE.md"),
    `# ${input.name}\n\n## Idea\n\n${claudeIdea}\n\n## Notes\n\n<!-- Project conventions go here. The first agent session authors the PRD. -->\n`,
    "utf8",
  );
}

/**
 * Auth-check then create + push the GitHub remote.
 * Returns a warning code string on any failure, or undefined on success.
 * The local repo is kept regardless — remote failures are non-fatal.
 */
async function pushToGitHub(
  runner: GhRunner,
  input: { name: string; visibility: "private" | "public"; owner?: string },
  target: string,
): Promise<string | undefined> {
  try {
    await runner(["auth", "status"]);
  } catch (e) {
    const code = classifyProjectError(e);
    return code === "newproject_failed_gh_missing"
      ? "newproject_failed_gh_missing"
      : "newproject_failed_gh_auth";
  }

  // An explicit owner (an org the user belongs to) is created as `<owner>/<name>`;
  // an empty owner lets `gh` default to the authenticated user's personal account.
  const owner = input.owner?.trim();
  const repoArg = owner ? `${owner}/${input.name}` : input.name;

  try {
    await runner([
      "repo",
      "create",
      repoArg,
      "--source",
      target,
      input.visibility === "public" ? "--public" : "--private",
      "--push",
    ]);
  } catch (e) {
    const code = classifyProjectError(e);
    // Remap local-git codes to remote (they can't originate from a gh repo create call)
    return code === "newproject_failed_git" || code === "newproject_failed_generic"
      ? "newproject_failed_remote"
      : code;
  }

  return undefined;
}

// ── forkRepo ──────────────────────────────────────────────────────────────────

/** Default gh runner for fork: promisified execFile wrapped in a 120s timeout
 *  (forking + cloning can be slow — matches cloneRepo's 120s budget).
 *  On timeout, rejects with an error whose `code` is `"_timeout"` so
 *  classifyForkError maps it to `forkrepo_failed_timeout`. */
const defaultForkRunner: GhRunner = (args) =>
  raceGh(args, 120_000, 4 * 1024 * 1024, "gh fork timed out");

type ForkErrorPredicate = (e: unknown, stderr: string) => boolean;
const FORK_ERROR_TABLE: Array<[ForkErrorPredicate, string]> = [
  // Explicit timeout code set by the default runner
  [(e) => (e as ExecLikeError).code === "_timeout", "forkrepo_failed_timeout"],
  // killed by SIGTERM (e.g. from an execFileSync timeout option)
  [
    (e) => !!(e as ExecLikeError).killed && (e as ExecLikeError).signal === "SIGTERM",
    "forkrepo_failed_timeout",
  ],
  // gh not installed
  [
    (e, s) => (e as ExecLikeError).code === "ENOENT" || s.includes("command not found"),
    "forkrepo_failed_gh_missing",
  ],
  // gh auth failures / insufficient permission to fork
  [
    (_, s) =>
      s.includes("not logged") ||
      s.includes("auth status") ||
      s.includes("gh auth login") ||
      s.includes("authentication") ||
      s.includes("you are not logged") ||
      s.includes("permission") ||
      s.includes("403"),
    "forkrepo_failed_auth",
  ],
  // repo not found / unreachable host / bad slug
  [
    (_, s) =>
      s.includes("not found") ||
      s.includes("could not resolve host") ||
      s.includes("does not exist") ||
      s.includes("no such") ||
      s.includes("unable to access"),
    "forkrepo_failed_url",
  ],
];

/**
 * Classify an error from forkRepo into a stable `forkrepo_failed_*` code.
 * Mirrors classifyProjectError / classifyCloneError — lowercase stderr first.
 */
export function classifyForkError(e: unknown): string {
  const err = e as ExecLikeError;
  const stderr = String(err.stderr ?? err.message ?? "").toLowerCase();
  for (const [predicate, code] of FORK_ERROR_TABLE) {
    if (predicate(e, stderr)) return code;
  }
  return "forkrepo_failed_generic";
}

/**
 * Fork a GitHub repo under the authenticated user's account and clone it into
 * `<repoRoot>/<input.name>`. Uses `gh repo fork <repo> --clone`, which sets
 * `origin` = the fork and `upstream` = the original (default remote), so PRs from
 * the worktrees target upstream automatically. Idempotent: an existing fork is
 * synced and still cloned.
 *
 * Returns `{ ok: true, entry }` on success, or `{ ok: false, error }` with a
 * `forkrepo_failed_*` code. Forking always requires `gh` auth, so a not-logged-in
 * state is reported as `forkrepo_failed_auth` (not a generic failure).
 *
 * @param ghRunner - Injectable async runner for `gh` CLI calls (default: 120s timeout).
 */
export async function forkRepo(
  input: { repo: string; name: string },
  repoRoot: string,
  ghRunner?: GhRunner,
): Promise<{ ok: true; entry: RepoEntry } | { ok: false; error: string }> {
  const runner = ghRunner ?? defaultForkRunner;

  // Step 1: resolve paths + containment + existence checks (defense-in-depth)
  const root = resolve(expandHome(repoRoot));
  const target = join(root, input.name);
  const inside = target === root || target.startsWith(root + sep);
  if (!inside) return { ok: false, error: "forkrepo_failed_outside" };
  if (existsSync(target)) return { ok: false, error: "forkrepo_failed_exists" };

  // Step 2: auth pre-check (forking always requires a logged-in gh)
  try {
    await runner(["auth", "status"]);
  } catch (e) {
    const code = classifyForkError(e);
    return {
      ok: false,
      error:
        code === "forkrepo_failed_gh_missing"
          ? "forkrepo_failed_gh_missing"
          : "forkrepo_failed_auth",
    };
  }

  // Step 3: fork + clone. Git-clone flags after `--` route the destination dir to
  // `git clone <forkURL> <target>`, so it lands directly in repoRoot/<name>.
  try {
    await runner(["repo", "fork", input.repo, "--clone", "--", target]);
  } catch (e) {
    return { ok: false, error: classifyForkError(e) };
  }

  const entry: RepoEntry = {
    name: input.name,
    path: target,
    display: toDisplay(target),
    realPath: realpathOrRaw(target),
  };
  return { ok: true, entry };
}
