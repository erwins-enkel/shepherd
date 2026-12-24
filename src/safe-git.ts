/**
 * The ONE way the server runs git against a managed repo or worktree (audit F01/F02/F05/F07).
 *
 * Agents and fork-PR authors control repo content (worktree files, shared `.git` config/hooks,
 * the worktree's `.git` gitfile); plain host git over it runs their code as the operator. This
 * module neutralizes hooks, fsmonitor, `ext::`, external diff/textconv, optionally pins
 * `GIT_DIR`/`GIT_WORK_TREE` from the TRUSTED repo path (never the gitfile,
 * {@link resolveWorktreePin}) and names Shepherd's own union merge driver
 * ({@link trustedUnionDriverConfig}). The neutralized set is deliberately narrow. Vectors and
 * scope: `docs/sandbox-security.md#host-side-git`.
 *
 * test/safe-git-guard.test.ts fails on any raw `execFile("git", …)` outside its allowlist.
 */
import {
  execFile,
  spawn,
  type ChildProcess,
  type ExecFileOptions,
  type ExecFileSyncOptions,
  type ExecFileSyncOptionsWithStringEncoding,
  type SpawnOptions,
} from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, normalize, resolve } from "node:path";
import { promisify } from "node:util";
import { execFileSync } from "./instrument";

const execFileP = promisify(execFile);

export const SAFE_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["protocol.ext.allow", "never"],
];

/** Subcommands that can render a patch, and so run `diff.external` / textconv drivers. */
const PATCH_SUBCOMMANDS = new Set(["diff", "log", "show"]);

/** Global options that consume the following argv entry. */
const GLOBAL_OPTS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

/** Index of the subcommand in `args` (skipping git's global options), or -1. */
function subcommandIndex(args: readonly string[]): number {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (GLOBAL_OPTS_WITH_VALUE.has(a)) i += 2;
    else if (a.startsWith("-")) i += 1;
    else return i;
  }
  return -1;
}

/** `args` with the hardening `-c` pairs (plus `extraConfig`) in front and, for patch-rendering
 *  subcommands, `--no-ext-diff --no-textconv` right after the subcommand. */
export function safeGitArgs(
  args: readonly string[],
  extraConfig: ReadonlyArray<readonly [string, string]> = [],
): string[] {
  const out = [...args];
  const sub = subcommandIndex(out);
  if (sub >= 0 && PATCH_SUBCOMMANDS.has(out[sub]!)) {
    out.splice(sub + 1, 0, "--no-ext-diff", "--no-textconv");
  }
  const config = [...SAFE_GIT_CONFIG, ...extraConfig].flatMap(([k, v]) => ["-c", `${k}=${v}`]);
  return [...config, ...out];
}

/** A worktree's git admin dir, resolved from the trusted repo path. */
export interface GitPin {
  gitDir: string;
  workTree: string;
}

export interface SafeGitOptions {
  /** Pin `GIT_DIR`/`GIT_WORK_TREE` (from {@link resolveWorktreePin}); null/undefined = no pin. */
  pin?: GitPin | null;
  /** Extra `-c key=value` pairs, applied after the hardening set. */
  config?: ReadonlyArray<readonly [string, string]>;
}

function safeEnv(env: NodeJS.ProcessEnv | undefined, pin: GitPin | null | undefined) {
  if (!pin) return env;
  return { ...(env ?? process.env), GIT_DIR: pin.gitDir, GIT_WORK_TREE: pin.workTree };
}

/** Hardened async git. Same options/result as `promisify(execFile)`; stdout is a string unless
 *  the caller asks for a buffer encoding. */
export function execGit(
  args: readonly string[],
  opts: ExecFileOptions & SafeGitOptions & { encoding: "buffer" },
): Promise<{ stdout: Buffer; stderr: Buffer }>;
export function execGit(
  args: readonly string[],
  opts?: ExecFileOptions & SafeGitOptions & { encoding?: BufferEncoding },
): Promise<{ stdout: string; stderr: string }>;
export async function execGit(
  args: readonly string[],
  opts: ExecFileOptions & SafeGitOptions = {},
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const { pin, config, ...rest } = opts;
  const r = await execFileP("git", safeGitArgs(args, config), {
    encoding: "utf8",
    ...rest,
    env: safeEnv(rest.env, pin),
  });
  if (opts.encoding === "buffer") return r;
  return { stdout: String(r.stdout), stderr: String(r.stderr) };
}

/** Hardened sync git (via `./instrument`'s execFileSync). Only for call sites that are already
 *  synchronous — never add new sync git to the server loop. */
export function execGitSync(
  args: readonly string[],
  opts: ExecFileSyncOptionsWithStringEncoding & SafeGitOptions,
): string;
export function execGitSync(
  args: readonly string[],
  opts?: ExecFileSyncOptions & SafeGitOptions,
): Buffer;
export function execGitSync(
  args: readonly string[],
  opts: ExecFileSyncOptions & SafeGitOptions = {},
): string | Buffer {
  const { pin, config, ...rest } = opts;
  return execFileSync("git", safeGitArgs(args, config), {
    ...rest,
    env: safeEnv(rest.env, pin),
  }) as string | Buffer;
}

/** Hardened streaming git (`spawn`), for callers that must consume stdout incrementally. */
export function spawnGit(args: readonly string[], opts: SpawnOptions = {}): ChildProcess {
  return spawn("git", safeGitArgs(args), opts);
}

/** Rejection of {@link execGitGroup}: the same fields an `execFile` error carries. */
export type GitGroupError = Error & {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  killed: boolean;
};

/** Hardened async git in its own session and process group. At `timeout` the whole group —
 *  `git fetch` together with `git-remote-https`, `index-pack` and any stopped helper — gets
 *  SIGKILL; the promise settles once they are gone. `execFile` only SIGTERMs its direct child. */
export function execGitGroup(
  args: readonly string[],
  opts: { env?: NodeJS.ProcessEnv; timeout: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnGit(args, {
      env: opts.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let killed = false;
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => {
      killed = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // best-effort: the group already exited between the timer and the kill
      }
    }, opts.timeout);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !killed) return resolve({ stdout, stderr });
      // Subcommand only: arguments can carry a remote URL with credentials.
      const sub = args[subcommandIndex(args)] ?? "";
      const message = killed
        ? `git ${sub} timed out after ${opts.timeout}ms`
        : `git ${sub} failed (${code ?? signal})`;
      reject(Object.assign(new Error(message), { stdout, stderr, code, signal, killed }));
    });
  });
}

/** The worktree's `.git` gitfile can't be trusted to name its admin dir, and no admin dir under
 *  the repo's common dir claims it. Fail closed: the caller treats it as any git failure. */
export class UntrustedGitDirError extends Error {
  constructor(public readonly worktreePath: string) {
    super(`no trusted git admin dir for worktree ${worktreePath}`);
    this.name = "UntrustedGitDirError";
  }
}

/** One `<common>/worktrees/<id>` admin dir, its backlinks realpath'd (null = unreadable). */
interface AdminEntry {
  dir: string;
  /** realpath of the worktree its `gitdir` file names (the dir holding that `.git`). */
  worktree: string | null;
  /** Its `commondir` has the content git gives it, naming the store it lies in. */
  linked: boolean;
}

/** Whether an admin dir's `commondir` reads as git writes it: `../..`. Compared as text, so the
 *  answer can't change with what is on disk. */
export function isStandardCommondir(content: string): boolean {
  return /^\.\.\/\.\.[\r\n]*$/.test(content);
}

/** The one admin dir whose `gitdir` backlink names `wtReal`; null when none or several do.
 *  Realpath'd on both sides, so a symlinked path git recorded (macOS `/tmp`) still matches. */
function matchAdmin(wtReal: string, entries: AdminEntry[]): string | null {
  const hits = entries.filter((e) => e.worktree === wtReal && e.linked);
  return hits.length === 1 ? hits[0]!.dir : null;
}

/** The path a git pointer file (`commondir`, `gitdir`) in `dir` names, read the way git reads it:
 *  only trailing newlines are dropped. Throws unless the path is in normal form, as git writes it. */
export function gitPointerPath(dir: string, content: string): string {
  const path = content.replace(/[\r\n]+$/, "");
  if (path === "" || path !== normalize(path))
    throw new Error(`unexpected git path file in ${dir}`);
  return resolve(dir, path);
}

function adminEntrySync(dir: string): AdminEntry {
  const read = (file: string) => readFileSync(join(dir, file), "utf8");
  try {
    const worktree = realpathSync(dirname(gitPointerPath(dir, read("gitdir"))));
    return { dir, worktree, linked: isStandardCommondir(read("commondir")) };
  } catch {
    return { dir, worktree: null, linked: false };
  }
}

async function adminEntry(dir: string): Promise<AdminEntry> {
  const read = (file: string) => readFile(join(dir, file), "utf8");
  try {
    const worktree = await realpath(dirname(gitPointerPath(dir, await read("gitdir"))));
    return { dir, worktree, linked: isStandardCommondir(await read("commondir")) };
  } catch {
    return { dir, worktree: null, linked: false };
  }
}

/** The repo's git common dir, realpath'd. A `.git` directory is used directly; otherwise
 *  (the registered repo is itself a linked worktree) ask hardened git. */
function commonDirSync(repoPath: string): string {
  const dotGit = join(repoPath, ".git");
  if (existsSync(dotGit) && statSync(dotGit).isDirectory()) return realpathSync(dotGit);
  const out = String(
    execGitSync(["rev-parse", "--git-common-dir"], { cwd: repoPath, stdio: "pipe" }),
  ).trim();
  return realpathSync(resolve(repoPath, out));
}

async function commonDir(repoPath: string): Promise<string> {
  const dotGit = join(repoPath, ".git");
  const st = await stat(dotGit).catch(() => null); // best-effort: no .git entry → ask git below
  if (st?.isDirectory()) return realpath(dotGit);
  const { stdout } = await execGit(["rev-parse", "--git-common-dir"], { cwd: repoPath });
  return realpath(resolve(repoPath, stdout.trim()));
}

/** Sync {@link resolveWorktreePin}, for call sites that are already synchronous. */
export function resolveWorktreePinSync(repoPath: string, worktreePath: string): GitPin | null {
  const wtReal = realpathSync(worktreePath);
  if (wtReal === realpathSync(repoPath)) return null;
  const common = commonDirSync(repoPath);
  const root = join(common, "worktrees");
  const names = existsSync(root) ? readdirSync(root) : [];
  const entries = names.map((n) => adminEntrySync(join(root, n)));
  const dir = matchAdmin(wtReal, entries);
  if (!dir) throw new UntrustedGitDirError(worktreePath);
  return { gitDir: dir, workTree: wtReal };
}

/**
 * Pin for running git in `worktreePath`, derived from the trusted `repoPath`: the admin dir
 * under `<common>/worktrees/` whose backlink names this worktree and whose `commondir` points
 * back at the repo. The worktree's own `.git` gitfile is never read — an agent can repoint it at
 * a gitdir it owns. `null` when the worktree IS the repo (non-isolated session).
 * @throws UntrustedGitDirError when none or several match.
 */
export async function resolveWorktreePin(
  repoPath: string,
  worktreePath: string,
): Promise<GitPin | null> {
  const [wtReal, repoReal] = await Promise.all([realpath(worktreePath), realpath(repoPath)]);
  if (wtReal === repoReal) return null;
  const common = await commonDir(repoPath);
  const root = join(common, "worktrees");
  // best-effort: no worktrees dir ⇒ no match ⇒ UntrustedGitDirError below (fails closed)
  const names = await readdir(root).catch(() => [] as string[]);
  const entries = await Promise.all(names.map((n) => adminEntry(join(root, n))));
  const dir = matchAdmin(wtReal, entries);
  if (!dir) throw new UntrustedGitDirError(worktreePath);
  return { gitDir: dir, workTree: wtReal };
}

/** Shepherd's own copy of the i18n catalog union merge driver — never the branch's copy. */
export const TRUSTED_UNION_DRIVER = join(import.meta.dir, "..", "scripts", "json-union-merge.mjs");

/** `-c` pair pinning `merge.i18n-union.driver` to {@link TRUSTED_UNION_DRIVER}. */
export function trustedUnionDriverConfig(): readonly [string, string] {
  // git runs the driver through the shell: single-quote the path (install dirs can hold spaces).
  const quoted = `'${TRUSTED_UNION_DRIVER.replace(/'/g, "'\\''")}'`;
  return ["merge.i18n-union.driver", `node ${quoted} %O %A %B %P`];
}
