/**
 * Read-only access to a repo's files, from the checkout ({@link diskFiles}) or from one commit
 * ({@link treeFiles}). The Readiness scanners read through this, so a score can describe the remote
 * default branch without touching the operator's checkout.
 *
 * Paths are repo-relative with `/` separators; `"."` is the root. Symlinks are followed like the
 * file system does. "Missing" is an answer (`null` / `[]`); a git failure is not: `treeFiles`
 * throws, so lost data never reads as an absent file.
 */
import type { ChildProcess } from "node:child_process";
import { constants, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { execGit, spawnGit } from "./safe-git";

export interface DirEntry {
  name: string;
  /** A real directory; a symlink to one is not. */
  isDir: boolean;
}

/** Where a path leads once symlinks are resolved. */
export type Located = { path: string } | { problem: "missing" | "outside" };

export interface RepoFiles {
  /** The checkout this repo lives in, whatever the files are read from. */
  dir: string;
  /** The ref the files come from (`origin/main`), or null for the checkout. */
  ref: string | null;
  /** Entries of a directory; [] when it is missing, unreadable or not a directory. */
  list(rel: string): Promise<DirEntry[]>;
  /** What `rel` resolves to; null when it is missing. */
  kind(rel: string): Promise<"file" | "dir" | "other" | null>;
  /** A regular file's bytes, at most `cap` of them; null when it isn't a readable regular file. */
  read(rel: string, cap?: number): Promise<Buffer | null>;
  /** `path` (repo-relative or absolute) with symlinks resolved, contained in the repo. */
  locate(path: string): Promise<Located>;
}

/** {@link RepoFiles.read} as UTF-8 text. */
export async function readText(
  files: RepoFiles,
  rel: string,
  cap?: number,
): Promise<string | null> {
  return (await files.read(rel, cap))?.toString("utf8") ?? null;
}

// ── checkout ────────────────────────────────────────────────────────────────

async function readCapped(fh: FileHandle, cap: number): Promise<Buffer> {
  const buf = Buffer.alloc(cap);
  let n = 0;
  while (n < cap) {
    const { bytesRead } = await fh.read(buf, n, cap - n, n);
    if (!bytesRead) break;
    n += bytesRead;
  }
  return buf.subarray(0, n);
}

/** The files as checked out in `dir`, uncommitted ones included. */
export function diskFiles(dir: string): RepoFiles {
  return {
    dir,
    ref: null,
    async list(rel) {
      try {
        const entries = await readdir(join(dir, rel), { withFileTypes: true });
        return entries.map((e) => ({ name: e.name, isDir: e.isDirectory() }));
      } catch {
        return []; // missing or unreadable — no entries
      }
    },
    async kind(rel) {
      try {
        const s = await stat(join(dir, rel));
        return s.isFile() ? "file" : s.isDirectory() ? "dir" : "other";
      } catch {
        return null; // missing or unreachable — absent
      }
    },
    // Opened non-blocking and gated on `isFile()`, so a FIFO or device in the repo can't hang it.
    async read(rel, cap) {
      let fh: FileHandle | undefined;
      try {
        fh = await open(join(dir, rel), constants.O_RDONLY | constants.O_NONBLOCK);
        if (!(await fh.stat()).isFile()) return null;
        return cap === undefined ? await fh.readFile() : await readCapped(fh, cap);
      } catch {
        return null; // missing or unreadable — no evidence
      } finally {
        await fh?.close();
      }
    },
    async locate(path) {
      let root: string;
      let real: string;
      try {
        root = await realpath(dir);
        real = await realpath(resolve(root, path));
      } catch {
        return { problem: "missing" };
      }
      const rel = relative(root, real);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
        return { problem: "outside" };
      return { path: rel || "." };
    },
  };
}

// ── commit ──────────────────────────────────────────────────────────────────

const LS_TREE_TIMEOUT_MS = 20_000;
/** Longest one scan may keep its blob reader. */
const BLOB_READER_TIMEOUT_MS = 30_000;
const MAX_TREE_BYTES = 256 * 1024 * 1024;
const MAX_SYMLINK_HOPS = 40;
const MAX_SYMLINK_TARGET_BYTES = 4096;
/** A file read without a cap may be this large; a larger one is an error, never cut silently. */
const MAX_BLOB_BYTES = 8 * 1024 * 1024;

interface BlobRequest {
  /** Bytes to keep; the rest is dropped as it streams in. */
  cap: number;
  resolve: (b: Buffer) => void;
  reject: (e: Error) => void;
}

/** The blob being received. */
interface BlobBody {
  /** Bytes still to come, the newline after the body included. */
  left: number;
  /** How many of them the request still wants. */
  keep: number;
  kept: Buffer[];
}

/** One `git cat-file --batch` process, started on the first read. Answers come in request order. */
class BlobReader {
  #child: ChildProcess | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #pending: BlobRequest[] = [];
  /** Header bytes received so far. */
  #header = "";
  #body: BlobBody | null = null;
  #failed: Error | null = null;

  constructor(
    private readonly dir: string,
    private readonly timeoutMs: number,
  ) {}

  /** The first `cap` bytes of blob `oid`. */
  read(oid: string, cap: number): Promise<Buffer> {
    if (this.#failed) return Promise.reject(this.#failed);
    const child = (this.#child ??= this.#start());
    return new Promise((resolve, reject) => {
      this.#pending.push({ cap, resolve, reject });
      child.stdin!.write(`${oid}\n`);
    });
  }

  close(): void {
    this.#fail(new Error("git cat-file: reader closed"));
  }

  #start(): ChildProcess {
    const child = spawnGit(["cat-file", "--batch"], {
      cwd: this.dir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.#timer = setTimeout(
      () => this.#fail(new Error(`git cat-file timed out after ${this.timeoutMs}ms`)),
      this.timeoutMs,
    );
    child.on("error", (e) => this.#fail(e));
    child.stdin!.on("error", (e) => this.#fail(e));
    child.on("close", (code) => this.#fail(new Error(`git cat-file exited (${code})`)));
    child.stdout!.on("data", (chunk: Buffer) => this.#receive(chunk));
    return child;
  }

  #fail(err: Error): void {
    if (this.#failed) return;
    this.#failed = err;
    clearTimeout(this.#timer);
    this.#child?.kill("SIGKILL");
    for (const p of this.#pending.splice(0)) p.reject(err);
  }

  #receive(chunk: Buffer): void {
    let rest = chunk;
    while (rest.length && !this.#failed)
      rest = this.#body ? this.#takeBody(this.#body, rest) : this.#takeHeader(rest);
  }

  /** Reads up to the header's newline; returns what follows. */
  #takeHeader(chunk: Buffer): Buffer {
    const nl = chunk.indexOf(10);
    this.#header += chunk.toString("latin1", 0, nl < 0 ? chunk.length : nl);
    if (nl < 0) return Buffer.alloc(0);
    const header = this.#header;
    this.#header = "";
    // `<oid> blob <size>`, or `<oid> missing`.
    const size = /^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1];
    if (size === undefined) this.#fail(new Error(`git cat-file: ${header}`));
    else {
      const keep = Math.min(Number(size), this.#pending[0]?.cap ?? 0);
      this.#body = { left: Number(size) + 1, keep, kept: [] };
    }
    return chunk.subarray(nl + 1);
  }

  /** Keeps what the request wants of the body; returns what follows it. */
  #takeBody(body: BlobBody, chunk: Buffer): Buffer {
    if (body.keep > 0) {
      // Copied: a view would keep the whole chunk alive.
      const part = Buffer.from(chunk.subarray(0, body.keep));
      body.kept.push(part);
      body.keep -= part.length;
    }
    const used = Math.min(body.left, chunk.length);
    body.left -= used;
    if (body.left === 0) {
      this.#body = null;
      this.#pending.shift()?.resolve(Buffer.concat(body.kept));
    }
    return chunk.subarray(used);
  }
}

interface TreeEntry {
  type: "file" | "symlink" | "dir" | "submodule";
  oid: string;
}

function entryType(mode: string): TreeEntry["type"] {
  if (mode === "040000") return "dir";
  if (mode === "120000") return "symlink";
  return mode === "160000" ? "submodule" : "file";
}

async function readTree(dir: string, sha: string): Promise<Map<string, TreeEntry>> {
  const { stdout } = await execGit(["ls-tree", "-r", "-t", "-z", "--full-tree", sha], {
    cwd: dir,
    timeout: LS_TREE_TIMEOUT_MS,
    maxBuffer: MAX_TREE_BYTES,
  });
  const entries = new Map<string, TreeEntry>();
  for (const line of stdout.split("\0")) {
    if (!line) continue;
    const m = /^(\d{6}) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
    if (!m) throw new Error("git ls-tree: invalid entry");
    entries.set(m[3]!, { type: entryType(m[1]!), oid: m[2]! });
  }
  return entries;
}

/** Directory listings of a tree; `"."` is the root. */
function listings(entries: Map<string, TreeEntry>): Map<string, DirEntry[]> {
  const out = new Map<string, DirEntry[]>([[".", []]]);
  for (const [path, { type }] of entries) {
    const slash = path.lastIndexOf("/");
    const parent = slash < 0 ? "." : path.slice(0, slash);
    const siblings = out.get(parent) ?? [];
    siblings.push({ name: path.slice(slash + 1), isDir: type === "dir" || type === "submodule" });
    out.set(parent, siblings);
  }
  return out;
}

/** The files of commit `sha` in the repo at `dir`, read from git objects. `ref` names the commit's
 *  origin. A submodule is an empty directory. {@link TreeFiles.close} ends the reader. */
export interface TreeFiles extends RepoFiles {
  close(): void;
}

export async function treeFiles(
  dir: string,
  sha: string,
  ref: string,
  timeoutMs = BLOB_READER_TIMEOUT_MS,
): Promise<TreeFiles> {
  const entries = await readTree(dir, sha);
  const children = listings(entries);
  const blobs = new BlobReader(dir, timeoutMs);

  /** Moves `at` by one path segment: the entry it lands on, null when `seg` names none, or why it
   *  can't. `more`: further segments follow. */
  function advance(at: string[], seg: string, more: boolean) {
    if (seg === "" || seg === ".") return null;
    if (seg === "..") return at.pop() === undefined ? "outside" : null;
    at.push(seg);
    const entry = entries.get(at.join("/"));
    return !entry || (entry.type === "file" && more) ? "missing" : entry;
  }

  /** Resolves `path` segment by segment, following in-tree symlinks. */
  async function locate(path: string): Promise<Located> {
    if (isAbsolute(path)) return { problem: "outside" };
    const queue = path.split("/");
    const at: string[] = [];
    let hops = 0;
    while (queue.length) {
      const step = advance(at, queue.shift()!, queue.length > 0);
      if (typeof step === "string") return { problem: step };
      if (step?.type !== "symlink") continue;
      if (++hops > MAX_SYMLINK_HOPS) return { problem: "missing" };
      const target = (await blobs.read(step.oid, MAX_SYMLINK_TARGET_BYTES)).toString("utf8");
      if (isAbsolute(target)) return { problem: "outside" };
      at.pop();
      queue.unshift(...target.split("/"));
    }
    return { path: at.join("/") || "." };
  }

  return {
    dir,
    ref,
    locate,
    async list(rel) {
      const l = await locate(rel);
      return "path" in l ? (children.get(l.path) ?? []) : [];
    },
    async kind(rel) {
      const l = await locate(rel);
      if (!("path" in l)) return null;
      return entries.get(l.path)?.type === "file" ? "file" : "dir";
    },
    async read(rel, cap) {
      const l = await locate(rel);
      const entry = "path" in l ? entries.get(l.path) : undefined;
      if (entry?.type !== "file") return null;
      if (cap !== undefined) return blobs.read(entry.oid, cap);
      const bytes = await blobs.read(entry.oid, MAX_BLOB_BYTES + 1);
      if (bytes.length > MAX_BLOB_BYTES) throw new Error(`${rel} is larger than 8 MiB`);
      return bytes;
    },
    close: () => blobs.close(),
  };
}

/** `files`, with whatever its commit lacks read from the checkout: installed packages and generated
 *  files are never committed. The checkout's own files when `files` already is the checkout. */
export function withCheckoutFallback(files: RepoFiles): RepoFiles {
  if (files.ref === null) return files;
  const disk = diskFiles(files.dir);
  const sourceOf = async (rel: string) => ((await files.kind(rel)) === null ? disk : files);
  return {
    dir: files.dir,
    ref: files.ref,
    list: async (rel) => (await sourceOf(rel)).list(rel),
    kind: async (rel) => (await files.kind(rel)) ?? disk.kind(rel),
    read: async (rel, cap) => (await sourceOf(rel)).read(rel, cap),
    async locate(path) {
      const l = await files.locate(path);
      return "problem" in l && l.problem === "missing" ? disk.locate(path) : l;
    },
  };
}
