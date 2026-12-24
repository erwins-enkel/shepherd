/**
 * Host-side preparation of a shared git store before a membrane with a writable store starts.
 *
 * The membrane sees a private top level and live binds of whole directories (sandbox.ts,
 * `isolatedStoreFlags`). `packed-refs` is a top-level file that host and membrane both rewrite, so
 * it moves into its own directory, `shepherd-refs/`; `<store>/packed-refs` becomes a symlink, which
 * git follows for reads, locks and rewrites.
 *
 * Async throughout: it waits for git's locks and runs on the server loop. Layout and rationale:
 * docs/sandbox-security.md#host-side-git.
 */
import { randomUUID } from "node:crypto";
import { constants, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execGit, gitPointerPath, spawnGit } from "./safe-git";

/** The store directory that holds the real `packed-refs`. */
export const PACKED_REFS_DIR = "shepherd-refs";
/** Text of the `<store>/packed-refs` symlink. */
export const PACKED_REFS_LINK = `${PACKED_REFS_DIR}/packed-refs`;

/** Store directories a session's membrane binds read-write when the host has them. */
export const STORE_WRITABLE_DIRS = ["objects", "refs", "logs"] as const;
export const STORE_OPTIONAL_DIRS = ["reftable", "lfs", "rr-cache"] as const;

const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 50;
const FSCK_KEY = "fsck.badRefFiletype";

export interface GitStorePrepDeps {
  /** Whether the host git knows the {@link FSCK_KEY} message id; default {@link hostGitKnowsFsckId}. */
  knowsFsckId?: () => Promise<boolean>;
  lockWaitMs?: number;
}

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;

type Kind = "absent" | "file" | "dir" | "link" | "other";

async function kindOf(path: string): Promise<Kind> {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink()) return "link";
    if (st.isDirectory()) return "dir";
    return st.isFile() ? "file" : "other";
  } catch (err) {
    if (errno(err) === "ENOENT") return "absent";
    throw err;
  }
}

/** Run `body` while holding git's `<file>.lock` for every file in `files`. */
async function withGitLocks<T>(
  files: string[],
  waitMs: number,
  body: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + waitMs;
  const held: string[] = [];
  try {
    for (const file of files) {
      const lock = `${file}.lock`;
      for (;;) {
        try {
          await (await open(lock, "wx", 0o644)).close();
          held.push(lock);
          break;
        } catch (err) {
          if (errno(err) !== "EEXIST") throw err;
          if (Date.now() >= deadline)
            throw new Error(`${lock} is held by another process`, { cause: err });
          await Bun.sleep(LOCK_POLL_MS);
        }
      }
    }
    return await body();
  } finally {
    for (const lock of held) await rm(lock, { force: true });
  }
}

/** Run hardened git with `input` on stdin; resolves stdout, rejects on a non-zero exit. */
export function gitWithInput(args: readonly string[], input: string): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawnGit(args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr!.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    child.on("error", fail);
    child.on("close", (code) =>
      code === 0 ? done(stdout) : fail(new Error(`git failed (${code}): ${stderr.trim()}`)),
    );
    // best-effort: git may exit before it read everything; its exit code decides above
    child.stdin!.on("error", () => undefined);
    child.stdin!.end(input);
  });
}

/** `<oid> refs/…` lines → ref → oid. Header (`#`), peeled (`^`) and any other lines are skipped. */
function parseRefs(text: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{40,64}) (refs\/\S+)$/.exec(line);
    if (m) refs.set(m[2]!, m[1]!);
  }
  return refs;
}

/**
 * Both files exist: another tool replaced the link with a regular file while running membranes still
 * pointed at the relocated one. Refs only the relocated file knows become loose refs, so replacing
 * it loses nothing. Throws, with both files unchanged, when they disagree about a ref and no loose
 * ref settles it.
 */
async function reconcileRelocated(store: string, relocated: string): Promise<void> {
  const { text, mode } = await readRegular(relocated);
  const known = parseRefs(text);
  const { stdout } = await execGit(
    ["--git-dir", store, "for-each-ref", "--format=%(objectname) %(refname)"],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  const host = parseRefs(stdout);
  const missing: string[] = [];
  const conflicts: string[] = [];
  for (const [ref, oid] of known) {
    const current = host.get(ref);
    if (current === undefined) missing.push(ref);
    else if (current !== oid && (await kindOf(join(store, ref))) === "absent") conflicts.push(ref);
  }
  if (conflicts.length > 0) {
    throw new Error(
      `git store ${store}: packed-refs and ${PACKED_REFS_LINK} disagree on ${conflicts.join(", ")}`,
    );
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await writeFile(`${relocated}.${stamp}-${randomUUID()}.bak`, text, { flag: "wx", mode });
  if (missing.length === 0) return;
  await gitWithInput(
    ["--git-dir", store, "update-ref", "--stdin"],
    missing.map((ref) => `create ${ref} ${known.get(ref)}\n`).join(""),
  );
  console.warn(`[git-store] ${store}: restored ${missing.join(", ")} from ${PACKED_REFS_LINK}`);
}

/** Content and mode of a regular file; throws on a symlink or anything else. */
async function readRegular(path: string): Promise<{ text: string; mode: number }> {
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`${path} is not a regular file`);
    return { text: await fh.readFile("utf8"), mode: st.mode & 0o777 };
  } finally {
    await fh.close();
  }
}

/** Copy `from` over `to` through a temp file beside `to`. */
async function replaceWithCopy(from: string, to: string): Promise<void> {
  const tmp = `${to}.tmp-${randomUUID()}`;
  const { text, mode } = await readRegular(from);
  await writeFile(tmp, text, { flag: "wx", mode });
  await rename(tmp, to);
}

async function relocatePackedRefs(store: string, waitMs: number): Promise<void> {
  const top = join(store, "packed-refs");
  const dir = join(store, PACKED_REFS_DIR);
  const relocated = join(store, PACKED_REFS_LINK);
  await mkdir(dir, { recursive: true });
  if ((await kindOf(dir)) !== "dir") throw new Error(`${dir} is not a directory`);
  /** True when the link is in place. Throws on anything Shepherd did not put there. */
  const linked = async (): Promise<boolean> => {
    if (!["absent", "file"].includes(await kindOf(relocated)))
      throw new Error(`${relocated} is not a regular file`);
    const kind = await kindOf(top);
    if (kind === "absent" || kind === "file") return false;
    if (kind === "link" && (await readlink(top)) === PACKED_REFS_LINK) return true;
    throw new Error(`${top} is neither a regular file nor the expected link`);
  };
  if (await linked()) return;
  await withGitLocks([top, relocated], waitMs, async () => {
    if (await linked()) return; // another process finished the move while this one waited
    if ((await kindOf(top)) === "file") {
      if ((await kindOf(relocated)) === "file") await reconcileRelocated(store, relocated);
      await replaceWithCopy(top, relocated);
    }
    const tmp = `${top}.tmp-${randomUUID()}`;
    await symlink(PACKED_REFS_LINK, tmp);
    await rename(tmp, top);
  });
}

let fsckIdKnown: Promise<boolean> | undefined;

/** `git fsck` dies on a message id it does not know, so ask the host's git once per process. Any
 *  failure reads as "unknown": the key is then left out, which only costs an fsck notice. */
export function hostGitKnowsFsckId(): Promise<boolean> {
  fsckIdKnown ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), "shepherd-fsck-probe-"));
    try {
      await execGit(["init", "-q", dir]);
      await execGit(["-C", dir, "-c", `${FSCK_KEY}=ignore`, "fsck"]);
      return true;
    } catch {
      return false;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  })();
  return fsckIdKnown;
}

/** Newer `git fsck` reports a symlinked `packed-refs` as an error; tell it not to. Appends in place
 *  under git's own lock. */
async function ignoreLinkedPackedRefs(
  store: string,
  waitMs: number,
  knowsId: () => Promise<boolean>,
): Promise<void> {
  const config = join(store, "config");
  const isSet = () =>
    execGit(["config", "--file", config, "--get", FSCK_KEY]).then(
      () => true,
      (err: { code?: unknown }) => {
        if (err.code === 1) return false; // git's "key not set"
        throw err;
      },
    );
  if ((await isSet()) || !(await knowsId())) return;
  await withGitLocks([config], waitMs, async () => {
    if (await isSet()) return;
    const text = await readFile(config, "utf8");
    const gap = text === "" || text.endsWith("\n") ? "" : "\n";
    await appendFile(config, `${gap}[fsck]\n\tbadRefFiletype = ignore\n`);
  });
}

const inFlight = new Map<string, Promise<void>>();

/** Bring `store` into the layout {@link verifyGitStore} expects. Idempotent; one run per store at a
 *  time. Throws when the store holds something unexpected or a git lock stays taken. */
export function prepareGitStore(store: string, deps: GitStorePrepDeps = {}): Promise<void> {
  const waitMs = deps.lockWaitMs ?? LOCK_WAIT_MS;
  const run = async () => {
    await mkdir(join(store, "logs"), { recursive: true });
    if ((await kindOf(join(store, "reftable"))) === "absent") {
      await relocatePackedRefs(store, waitMs);
      await ignoreLinkedPackedRefs(store, waitMs, deps.knowsFsckId ?? hostGitKnowsFsckId);
    }
    verifyGitStore(store);
  };
  const previous = inFlight.get(store);
  // best-effort: the earlier caller owns its failure; this run starts over either way
  const next = previous ? previous.catch(() => undefined).then(run) : run();
  inFlight.set(store, next);
  const done = () => {
    if (inFlight.get(store) === next) inFlight.delete(store);
  };
  next.then(done, done);
  return next;
}

/** Sync check, for the flag builder, that {@link prepareGitStore} ran and nothing changed since.
 *  A few `lstat`s; never waits, never writes. */
export function verifyGitStore(store: string): void {
  const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  if (stat(join(store, "commondir"))) {
    const target = gitPointerPath(store, readFileSync(join(store, "commondir"), "utf8"));
    if (realpathSync(target) !== realpathSync(store))
      throw new Error(`git store ${store}: commondir points outside the store`);
  }
  for (const dir of [...STORE_WRITABLE_DIRS, ...STORE_OPTIONAL_DIRS, PACKED_REFS_DIR]) {
    const st = stat(join(store, dir));
    if (st && !st.isDirectory())
      throw new Error(`git store ${store}: ${dir} is not a real directory`);
  }
  if (stat(join(store, "reftable"))) return;
  const relocated = stat(join(store, PACKED_REFS_LINK));
  const ok =
    stat(join(store, "packed-refs"))?.isSymbolicLink() &&
    readlinkSync(join(store, "packed-refs")) === PACKED_REFS_LINK &&
    stat(join(store, PACKED_REFS_DIR))?.isDirectory() &&
    (!relocated || relocated.isFile());
  if (!ok) throw new Error(`git store ${store} is not prepared for a sandboxed session`);
}
