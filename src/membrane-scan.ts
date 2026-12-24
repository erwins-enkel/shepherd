/**
 * Finds running membranes from the host and reads which mounts they still have.
 *
 * A membrane belongs to a worktree when that worktree is a mount point in it. Read from
 * `/proc/<pid>/mountinfo` of the membrane's init process.
 */
import { readdir, readFile, readlink } from "node:fs/promises";
import { basename } from "node:path";
import { MEMBRANE_STORE_VIEW, STORE_READ_ONLY_ENTRIES } from "./sandbox";

export interface Mount {
  readOnly: boolean;
  fsType: string;
}

/** Mount point → its topmost mount. */
export type MountTable = ReadonlyMap<string, Mount>;

export interface Membrane {
  /** Host pid of the membrane's init: killing it ends every process inside. */
  pid: number;
  /** `/proc/<pid>/stat` start time, so a recycled pid is never taken for it. */
  startTime: string;
  mounts: MountTable;
  /** `preview`: the repo's preview script. `agent`: everything else. */
  kind: "agent" | "preview";
}

/** mountinfo escapes space, tab, newline and backslash as `\ooo`. */
const unescapePath = (p: string) =>
  p.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));

export function parseMountInfo(text: string): MountTable {
  const mounts = new Map<string, Mount>();
  for (const line of text.split("\n")) {
    const fields = line.split(" ");
    const sep = fields.indexOf("-", 6);
    if (sep < 0) continue;
    mounts.set(unescapePath(fields[4]!), {
      readOnly: fields[5]!.split(",").includes("ro"),
      fsType: fields[sep + 1] ?? "",
    });
  }
  return mounts;
}

/** The mount only a sandboxed preview has: `previewLogFile()` (membrane-state.ts). */
const PREVIEW_LOG_MOUNT = /\/membrane\/[^/]+\/preview-start\.log$/;

/**
 * - `current`: today's layout, complete.
 * - `outdated`: a layout from an earlier Shepherd version; complete or not is not looked at.
 * - `lost`: a mount that has to be there is gone.
 */
export type MembraneState = "current" | "outdated" | "lost";

export interface MembraneTarget {
  worktreePath: string;
  isolated: boolean;
  /** The worktree's own git admin dir; null when unknown. */
  adminDir: string | null;
}

export function classifyMembrane(mounts: MountTable, target: MembraneTarget): MembraneState {
  if (!target.isolated) {
    const store = `${target.worktreePath}/.git`;
    if (!mounts.has(store)) return "current"; // a repo whose `.git` is no store has none of these
    const complete = STORE_READ_ONLY_ENTRIES.every((e) => mounts.get(`${store}/${e}`)?.readOnly);
    return complete ? "current" : "lost";
  }
  if (!mounts.has(MEMBRANE_STORE_VIEW)) return "outdated";
  if (target.adminDir === null) return "current";
  // By name, not full path: the membrane mounts the store where the repo path says it is, while the
  // record holds the resolved one.
  const suffix = `/worktrees/${basename(target.adminDir)}`;
  const own = [...mounts].find(([path, m]) => path.endsWith(suffix) && !m.readOnly)?.[0];
  const complete =
    own !== undefined &&
    ["commondir", "config.worktree"].every((f) => mounts.get(`${own}/${f}`)?.readOnly === true);
  return complete ? "current" : "lost";
}

/** Read access to `/proc`; injectable for tests. */
export interface ProcFs {
  pids(): Promise<number[]>;
  readFile(path: string): Promise<string>;
  readlink(path: string): Promise<string>;
}

const hostProcFs: ProcFs = {
  pids: async () => (await readdir("/proc")).filter((n) => /^\d+$/.test(n)).map(Number),
  readFile: (path) => readFile(path, "utf8"),
  readlink: (path) => readlink(path),
};

const BATCH = 64;

async function inBatches<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += BATCH)
    out.push(...(await Promise.all(items.slice(i, i + BATCH).map(fn))));
  return out;
}

/** State letter, parent pid and start time from `/proc/<pid>/stat`; null when the process is gone. */
async function procStat(
  proc: ProcFs,
  pid: number,
): Promise<{ state: string; ppid: number; startTime: string } | null> {
  let text: string;
  try {
    text = await proc.readFile(`/proc/${pid}/stat`);
  } catch {
    return null; // best-effort: no such process any more
  }
  // The command name is in parentheses and may hold spaces and parentheses itself.
  const f = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { state: f[0]!, ppid: Number(f[1]), startTime: f[19]! };
}

/** Whether a membrane still runs. Its init turns into a zombie only after every process inside has
 *  ended, so false means nothing in it can write any more. */
export async function membraneAlive(m: Membrane, proc: ProcFs = hostProcFs): Promise<boolean> {
  const st = await procStat(proc, m.pid);
  return st !== null && st.startTime === m.startTime && !["Z", "X"].includes(st.state);
}

/** One mount namespace other than ours, with the init of the membrane that owns it. */
interface Namespace {
  init: number;
  pids: number[];
}

async function foreignNamespaces(proc: ProcFs): Promise<Namespace[]> {
  const own = await proc.readlink("/proc/self/ns/mnt");
  const byNs = new Map<string, number[]>();
  await inBatches(await proc.pids(), async (pid) => {
    try {
      const ns = await proc.readlink(`/proc/${pid}/ns/mnt`);
      if (ns === own) return;
      byNs.set(ns, [...(byNs.get(ns) ?? []), pid]);
    } catch {
      // best-effort: gone meanwhile, or another user's process — neither is one of our membranes
    }
  });
  const found = await inBatches([...byNs.values()], async (pids) => {
    // Pid 1 of a pid namespace, as its chain of pids shows. A process inside may start further pid
    // namespaces, whose first process has a longer chain: the shortest is the membrane's init.
    let init: { pid: number; depth: number } | null = null;
    for (const pid of pids) {
      try {
        const chain = /^NSpid:\s*(.*)$/m.exec(await proc.readFile(`/proc/${pid}/status`))?.[1];
        const ids = chain?.trim().split(/\s+/) ?? [];
        if (ids.length < 2 || ids.at(-1) !== "1") continue;
        if (init === null || ids.length < init.depth) init = { pid, depth: ids.length };
      } catch {
        // best-effort: this process is gone; the namespace's others still get looked at
      }
    }
    return init && { init: init.pid, pids };
  });
  return found.filter((n): n is Namespace => n !== null);
}

/**
 * Every running membrane that has one of `worktrees` mounted writable, by worktree. A sandbox an
 * agent starts inside its membrane inherits those mounts; it is left out, because it ends with the
 * outer one. Throws when a live membrane's mounts can't be read: "none found" must stay reliable.
 */
export async function findMembranes(
  worktrees: ReadonlySet<string>,
  proc: ProcFs = hostProcFs,
): Promise<Map<string, Membrane[]>> {
  const matches: (Membrane & { worktree: string; pids: number[] })[] = [];
  await inBatches(await foreignNamespaces(proc), async ({ init, pids }) => {
    const stat = await procStat(proc, init);
    if (!stat) return;
    let mounts: MountTable;
    try {
      mounts = parseMountInfo(await proc.readFile(`/proc/${init}/mountinfo`));
    } catch (err) {
      const now = await procStat(proc, init);
      if (now === null || now.state === "Z") return; // ended while we looked
      throw new Error(`mounts of process ${init} are not readable: ${String(err)}`, { cause: err });
    }
    for (const worktree of worktrees) {
      if (mounts.get(worktree)?.readOnly !== false) continue;
      const kind = [...mounts.keys()].some((m) => PREVIEW_LOG_MOUNT.test(m)) ? "preview" : "agent";
      matches.push({ worktree, pids, pid: init, startTime: stat.startTime, mounts, kind });
    }
  });
  const memberOf = new Map(matches.flatMap((m) => m.pids.map((pid) => [pid, m.pid] as const)));
  const nested = async (m: Membrane): Promise<boolean> => {
    let pid = (await procStat(proc, m.pid))?.ppid ?? 0;
    while (pid > 1) {
      const owner = memberOf.get(pid);
      if (owner !== undefined && owner !== m.pid) return true;
      pid = (await procStat(proc, pid))?.ppid ?? 0;
    }
    return false;
  };
  const out = new Map<string, Membrane[]>();
  for (const { worktree, pid, startTime, mounts, kind } of matches) {
    const membrane: Membrane = { pid, startTime, mounts, kind };
    if (await nested(membrane)) continue;
    out.set(worktree, [...(out.get(worktree) ?? []), membrane]);
  }
  return out;
}
