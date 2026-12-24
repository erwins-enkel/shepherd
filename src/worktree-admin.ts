/**
 * Owns the state of each isolated worktree's git admin dir (`<store>/worktrees/<id>`) around
 * sandboxed runs. A membrane has that dir read-write (HEAD, index, logs) except `commondir` and
 * `config.worktree`. This module resolves the dir, makes sure the files git trusts there are in
 * order before anything starts, and puts them back in order after a membrane has ended.
 *
 * One record per worktree:
 * - `clean`: no writable membrane of the worktree is running and its files have been checked.
 * - `open`: a writable membrane, agent or preview, has run since the last check.
 * The content of `config.worktree` is remembered (the baseline) only in the step from `clean` to
 * `open`, and kept until the next one. A worktree without a record counts as `open` without a baseline.
 *
 * docs/sandbox-security.md#host-side-git describes the rules.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { gitWithInput } from "./git-store-prep";
import { classifyMembrane, findMembranes, membraneAlive, type Membrane } from "./membrane-scan";
import { execGit, gitPointerPath, isStandardCommondir, resolveWorktreePin } from "./safe-git";

export interface AdminRecord {
  repoPath: string;
  worktreePath: string;
  adminDir: string;
  state: "clean" | "open";
  /** `config.worktree` before the current run; null when unknown. */
  baseline: string | null;
  /** When the record last became `open` (epoch ms). */
  openedAt: number;
}

export interface WorktreeAdminDeps {
  /** Private directory for the records; no membrane binds it. */
  dir: string;
  /** False where no membrane can exist (not Linux): every method is then a no-op. */
  enabled?: boolean;
  find?: typeof findMembranes;
  alive?: (m: Membrane) => Promise<boolean>;
  kill?: (pid: number) => void;
  now?: () => number;
  /** How long a stopped agent may take to exit before its membrane is killed. */
  exitGraceMs?: number;
}

/** What a sandboxed agent's own git may legitimately leave in `config.worktree`: git lists names in
 *  lower case. */
const ACCEPTED_KEYS = new Set([
  "core.sparsecheckout",
  "core.sparsecheckoutcone",
  "index.sparse",
  "core.bare",
]);
/** Far above any real `config.worktree`; a larger one is not looked into. */
const MAX_CONFIG_BYTES = 64 * 1024;
const EXIT_GRACE_MS = 10_000;
const KILL_WAIT_MS = 10_000;
const POLL_MS = 50;

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;

/** Content of a regular file of at most {@link MAX_CONFIG_BYTES}, never through a symlink.
 *  `absent` when there is none, `irregular` for anything else. */
async function readPlain(
  path: string,
): Promise<{ text: string } | { text: null; why: "absent" | "irregular" }> {
  try {
    // O_NONBLOCK: opening a pipe must not wait for a writer.
    const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return { text: null, why: "irregular" };
      return { text: await fh.readFile("utf8") };
    } finally {
      await fh.close();
    }
  } catch (err) {
    if (errno(err) === "ENOENT") return { text: null, why: "absent" };
    // A symlink, a socket.
    if (["ELOOP", "ENXIO"].includes(errno(err) ?? "")) return { text: null, why: "irregular" };
    throw err;
  }
}

/** Put a new regular file at `path`, whatever is there now. */
async function putFile(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp-${randomUUID()}`;
  await writeFile(tmp, content, { flag: "wx", mode: 0o644 });
  try {
    await rename(tmp, path);
  } catch (err) {
    // rename replaces a file or a symlink itself, but not a directory.
    if (errno(err) !== "EISDIR") throw err;
    await rename(path, `${path}.moved-${randomUUID()}`);
    await rename(tmp, path);
  }
}

/** Key names in git config text; null when git can't parse it. */
async function configKeys(text: string): Promise<string[] | null> {
  try {
    const out = await gitWithInput(["config", "--file", "-", "--list", "--name-only", "-z"], text);
    return out.split("\0").filter(Boolean);
  } catch {
    return null; // not valid config: the caller rejects the file
  }
}

/** The real path of the worktree a `gitdir` file in `dir` names; null when it names nothing or is
 *  malformed. */
async function namedWorktree(dir: string, content: string): Promise<string | null> {
  try {
    return await realpath(dirname(gitPointerPath(dir, content)));
  } catch {
    return null; // the caller treats it as a mismatch
  }
}

export interface Problem {
  file: "commondir" | "gitdir" | "config.worktree";
  /** Offending config keys; empty for the other files and for an unreadable config. */
  keys: string[];
}

export class WorktreeAdmin {
  private readonly dir: string;
  readonly enabled: boolean;
  private readonly find: typeof findMembranes;
  private readonly alive: (m: Membrane) => Promise<boolean>;
  private readonly kill: (pid: number) => void;
  private readonly now: () => number;
  private readonly exitGraceMs: number;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(deps: WorktreeAdminDeps) {
    this.dir = deps.dir;
    this.enabled = deps.enabled ?? process.platform === "linux";
    this.find = deps.find ?? findMembranes;
    this.alive = deps.alive ?? ((m) => membraneAlive(m));
    this.kill = deps.kill ?? ((pid) => process.kill(pid, "SIGKILL"));
    this.now = deps.now ?? Date.now;
    this.exitGraceMs = deps.exitGraceMs ?? EXIT_GRACE_MS;
  }

  /** One operation per worktree at a time. */
  async locked<T>(worktreePath: string, body: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(worktreePath);
    // best-effort: the earlier holder's caller owns its failure
    const next = (previous ?? Promise.resolve()).catch(() => undefined).then(body);
    this.locks.set(worktreePath, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(worktreePath) === next) this.locks.delete(worktreePath);
    }
  }

  /** Whether an operation on the worktree is running or waiting. */
  busy(worktreePath: string): boolean {
    return this.locks.has(worktreePath);
  }

  // ── records ─────────────────────────────────────────────────────────────────

  private recordPath(worktreePath: string): string {
    const id = createHash("sha256").update(worktreePath).digest("hex").slice(0, 32);
    return join(this.dir, `${id}.json`);
  }

  async record(worktreePath: string): Promise<AdminRecord | null> {
    try {
      return JSON.parse(await readFile(this.recordPath(worktreePath), "utf8")) as AdminRecord;
    } catch (err) {
      if (errno(err) === "ENOENT") return null;
      throw err;
    }
  }

  async records(): Promise<AdminRecord[]> {
    const names = await readdir(this.dir).catch((err: unknown) => {
      if (errno(err) === "ENOENT") return [];
      throw err;
    });
    const out: AdminRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        out.push(JSON.parse(await readFile(join(this.dir, name), "utf8")) as AdminRecord);
      } catch (err) {
        if (errno(err) !== "ENOENT") throw err; // removed since the listing
      }
    }
    return out;
  }

  private async write(rec: AdminRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = this.recordPath(rec.worktreePath);
    const tmp = `${file}.tmp-${randomUUID()}`;
    await writeFile(tmp, JSON.stringify(rec), { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  }

  /** The worktree is gone. */
  async forget(worktreePath: string): Promise<void> {
    if (this.enabled) await rm(this.recordPath(worktreePath), { force: true });
  }

  /** A worktree Shepherd has just made: remember its admin dir, with an existing `config.worktree`
   *  kept as git left it. */
  async created(repoPath: string, worktreePath: string): Promise<void> {
    if (!this.enabled) return;
    await this.locked(worktreePath, async () => {
      const pin = await resolveWorktreePin(repoPath, worktreePath);
      if (!pin) return; // the worktree is the repo itself
      await this.ensureConfig(pin.gitDir);
      await this.write({
        repoPath,
        worktreePath,
        adminDir: pin.gitDir,
        state: "clean",
        baseline: null,
        openedAt: 0,
      });
    });
  }

  // ── lookup ──────────────────────────────────────────────────────────────────

  /** The worktree's own admin dir: from its record, else by the one `gitdir` backlink that names it.
   *  `commondir` is not consulted, so a changed one can still be repaired. */
  async adminDir(repoPath: string, worktreePath: string): Promise<string> {
    const rec = await this.record(worktreePath);
    if (rec) return rec.adminDir;
    const { stdout } = await execGit(["rev-parse", "--git-common-dir"], { cwd: repoPath });
    const root = join(await realpath(resolve(repoPath, stdout.trim())), "worktrees");
    const real = await realpath(worktreePath);
    const hits: string[] = [];
    for (const name of await readdir(root)) {
      const dir = join(root, name);
      const link = await readPlain(join(dir, "gitdir"));
      if (link.text === null) continue;
      if ((await namedWorktree(dir, link.text)) === real) hits.push(dir);
    }
    if (hits.length !== 1)
      throw new Error(`no git admin dir clearly belongs to worktree ${worktreePath}`);
    return hits[0]!;
  }

  // ── files ───────────────────────────────────────────────────────────────────

  /** Create a missing `config.worktree` empty: it is a required bind. */
  private async ensureConfig(adminDir: string): Promise<void> {
    const file = join(adminDir, "config.worktree");
    try {
      await writeFile(file, "", { flag: "wx" });
    } catch (err) {
      if (errno(err) !== "EEXIST") throw err;
    }
    if (!(await lstat(file)).isFile()) throw new Error(`${file} is not a regular file`);
  }

  /** The files {@link clean} would replace. */
  async inspect(rec: AdminRecord): Promise<Problem[]> {
    const { adminDir, worktreePath, baseline } = rec;
    const problems: Problem[] = [];
    const common = await readPlain(join(adminDir, "commondir"));
    if (common.text === null || !isStandardCommondir(common.text))
      problems.push({ file: "commondir", keys: [] });

    const link = await readPlain(join(adminDir, "gitdir"));
    if (
      link.text === null ||
      !/(^|\/)\.git[\r\n]*$/.test(link.text) ||
      (await namedWorktree(adminDir, link.text)) !== (await realpath(worktreePath))
    )
      problems.push({ file: "gitdir", keys: [] });

    const conf = await readPlain(join(adminDir, "config.worktree"));
    if (conf.text === null) {
      if (conf.why === "irregular") problems.push({ file: "config.worktree", keys: [] });
    } else if (conf.text !== "" && conf.text !== baseline) {
      const keys = await configKeys(conf.text);
      const extra = keys?.filter((k) => !ACCEPTED_KEYS.has(k)) ?? [];
      if (keys === null || extra.length > 0)
        problems.push({ file: "config.worktree", keys: extra });
    }
    return problems;
  }

  /** Put the reported files back in order. No membrane of the worktree may be running. */
  private async repair(rec: AdminRecord, problems: Problem[]): Promise<void> {
    for (const { file, keys } of problems) {
      const path = join(rec.adminDir, file);
      const kept = await this.quarantine(rec, path);
      const content = {
        commondir: "../..\n",
        gitdir: `${join(rec.worktreePath, ".git")}\n`,
        "config.worktree": rec.baseline ?? "",
      }[file];
      try {
        await putFile(path, content);
      } catch (err) {
        // The changed file is still there and the check runs again: don't pile up copies.
        if (kept !== null) await rm(kept, { force: true });
        throw err;
      }
      console.error(
        `[worktree-admin] ${rec.worktreePath}: restored ${file}` +
          `${keys.length > 0 ? ` (unexpected keys: ${keys.join(", ")})` : ""}; ${kept === null ? "it was missing" : `previous content in ${kept}`}`,
      );
    }
  }

  /** Keep what a replaced file held. Returns where; null when there was no file. */
  private async quarantine(rec: AdminRecord, path: string): Promise<string | null> {
    const plain = await readPlain(path);
    if (plain.text === null && plain.why === "absent") return null;
    const dir = join(this.dir, "quarantine");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    const to = join(dir, `${basename(rec.adminDir)}-${basename(path)}-${stamp}-${randomUUID()}`);
    let content = plain.text;
    if (content === null) {
      const target = await readlink(path).catch(() => null); // best-effort: null = not a symlink
      content = target === null ? "(not a small regular file)\n" : `symlink to ${target}\n`;
    }
    await writeFile(to, content, { flag: "wx", mode: 0o600 });
    return to;
  }

  // ── membranes ───────────────────────────────────────────────────────────────

  async membranes(worktreePath: string): Promise<Membrane[]> {
    return (await this.find(new Set([worktreePath]))).get(worktreePath) ?? [];
  }

  private async exited(membranes: Membrane[], waitMs: number): Promise<Membrane[]> {
    const deadline = this.now() + waitMs;
    let left = membranes;
    for (;;) {
      const alive = await Promise.all(left.map((m) => this.alive(m)));
      left = left.filter((_, i) => alive[i]);
      if (left.length === 0 || this.now() >= deadline) return left;
      await Bun.sleep(POLL_MS);
    }
  }

  /** Kill membranes and wait until nothing in them runs. Throws when one survives. */
  async stop(membranes: Membrane[]): Promise<void> {
    for (const m of membranes) {
      if (!(await this.alive(m))) continue;
      try {
        this.kill(m.pid);
      } catch (err) {
        if (errno(err) !== "ESRCH") throw err;
      }
    }
    const left = await this.exited(membranes, KILL_WAIT_MS);
    if (left.length > 0)
      throw new Error(`sandboxed processes did not end: ${left.map((m) => m.pid).join(", ")}`);
  }

  // ── operations ──────────────────────────────────────────────────────────────

  /** The record, or for a worktree without one an `open` stand-in. */
  async current(repoPath: string, worktreePath: string): Promise<AdminRecord> {
    return (
      (await this.record(worktreePath)) ?? {
        repoPath,
        worktreePath,
        adminDir: await this.adminDir(repoPath, worktreePath),
        state: "open",
        baseline: null,
        openedAt: 0,
      }
    );
  }

  /** Check and repair an `open` worktree whose membranes have all ended, and mark it `clean`.
   *  Callers hold the lock. Returns what had to be replaced. */
  async clean(rec: AdminRecord): Promise<Problem[]> {
    const problems = await this.inspect(rec);
    await this.repair(rec, problems);
    await this.write({ ...rec, state: "clean" });
    return problems;
  }

  /** Last step before a start: the files are complete, git agrees on the admin dir, and a sandboxed
   *  run has its baseline and its `open` record. */
  private async ready(rec: AdminRecord, sandboxed: boolean): Promise<void> {
    await this.ensureConfig(rec.adminDir);
    const pin = await resolveWorktreePin(rec.repoPath, rec.worktreePath);
    if (pin?.gitDir !== rec.adminDir)
      throw new Error(`git admin dir of ${rec.worktreePath} changed unexpectedly`);
    if (!sandboxed) return;
    const { text } = await readPlain(join(rec.adminDir, "config.worktree"));
    await this.write({
      ...rec,
      state: "open",
      baseline: rec.state === "clean" ? text : rec.baseline,
      openedAt: this.now(),
    });
  }

  /**
   * Start a session's agent in an existing or new worktree: wait until the previous agent's
   * membrane has ended, bring the admin dir in order, then run `start`. Every session spawn goes
   * through here directly before the pane starts, so a changed file can never become the baseline.
   * Throws, without starting, when a step fails.
   */
  async start<T>(
    opts: {
      repoPath: string;
      worktreePath: string;
      /** This start is wrapped in a membrane. */
      sandboxed: boolean;
      /** The session's previous agent was. */
      wasSandboxed: boolean;
    },
    start: () => Promise<T>,
  ): Promise<T> {
    if (!this.enabled) return start();
    const { repoPath, worktreePath, sandboxed } = opts;
    return this.locked(worktreePath, async () => {
      if (!sandboxed && !opts.wasSandboxed && !(await this.record(worktreePath))) return start();
      let rec = await this.current(repoPath, worktreePath);
      if (rec.state === "open") rec = await this.settle(rec);
      await this.ready(rec, sandboxed);
      return start();
    });
  }

  /** Bring an `open` worktree in order before a new agent. A preview with all its mounts may keep
   *  running as long as no file has to be replaced; the record then stays `open`. */
  private async settle(rec: AdminRecord): Promise<AdminRecord> {
    const running = await this.membranes(rec.worktreePath);
    const agents = running.filter((m) => m.kind === "agent");
    await this.stop(await this.exited(agents, this.exitGraceMs));
    const isCurrent = (m: Membrane) =>
      classifyMembrane(m.mounts, { ...rec, isolated: true }) === "current";
    const previews = (await this.membranes(rec.worktreePath)).filter((m) => m.kind === "preview");
    await this.stop(previews.filter((m) => !isCurrent(m)));
    const intact = previews.filter(isCurrent);
    if (intact.length > 0 && (await this.inspect(rec)).length === 0) return rec;
    await this.stop(intact);
    await this.clean(rec);
    return { ...rec, state: "clean" };
  }

  /** Before a sandboxed preview starts. Never touches files while another membrane of the worktree
   *  runs: throws when one would need replacing. */
  async preparePreview(repoPath: string, worktreePath: string): Promise<void> {
    if (!this.enabled) return;
    await this.locked(worktreePath, async () => {
      let rec = await this.current(repoPath, worktreePath);
      if (rec.state === "open") {
        if ((await this.membranes(worktreePath)).length === 0) {
          await this.clean(rec);
          rec = { ...rec, state: "clean" };
        } else if ((await this.inspect(rec)).length > 0) {
          throw new Error(`git admin dir of ${worktreePath} needs a check first`);
        }
      }
      await this.ready(rec, true);
    });
  }

  /** A worktree made for one sandboxed helper agent (doc agent, plugin agent). */
  async prepareHelper(repoPath: string, worktreePath: string): Promise<void> {
    if (!this.enabled) return;
    await this.created(repoPath, worktreePath);
    await this.locked(worktreePath, async () =>
      this.ready(await this.current(repoPath, worktreePath), true),
    );
  }
}
