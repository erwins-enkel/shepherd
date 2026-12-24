import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MEMBRANE_STORE_VIEW, STORE_READ_ONLY_ENTRIES } from "../src/sandbox";
import {
  classifyMembrane,
  findMembranes,
  membraneAlive,
  parseMountInfo,
  type Membrane,
  type ProcFs,
} from "../src/membrane-scan";
import { MembraneWatch, type WatchedSession } from "../src/membrane-watch";
import type { AdminRecord, Problem, WorktreeAdmin } from "../src/worktree-admin";

const WT = "/r/.shepherd-worktrees/a b";
const STORE = "/r/.git";
const ADMIN = `${STORE}/worktrees/ab`;
const line = (path: string, mode: "ro" | "rw", fs = "ext4") =>
  `10 1 0:1 / ${path.replace(/[\\ ]/g, (c) => (c === " " ? "\\040" : "\\134"))} ${mode},relatime master:1 - ${fs} /dev/x rw`;
const OWN = [
  line(ADMIN, "rw"),
  line(`${ADMIN}/commondir`, "ro"),
  line(`${ADMIN}/config.worktree`, "ro"),
];
const CURRENT = [
  line(WT, "rw"),
  line(MEMBRANE_STORE_VIEW, "ro"),
  line(STORE, "rw", "tmpfs"),
  ...OWN,
];
const OUTDATED = [line(WT, "rw"), line(STORE, "rw"), ...OWN];
const table = (lines: string[]) => parseMountInfo(lines.join("\n"));

describe("classifyMembrane", () => {
  const target = { worktreePath: WT, isolated: true, adminDir: ADMIN };
  test.each([
    ["complete", CURRENT, "current"],
    ["earlier layout", OUTDATED, "outdated"],
    ["one admin file unmounted", CURRENT.slice(0, -1), "lost"],
    ["admin file writable", [...CURRENT, line(`${ADMIN}/commondir`, "rw")], "lost"],
  ])("isolated, %s", (_name, lines, state) => {
    expect(classifyMembrane(table(lines), target)).toBe(state as "current");
  });

  test("the record may name the store by another path than the mounts do", () => {
    expect(
      classifyMembrane(table(CURRENT), { ...target, adminDir: "/real/r/.git/worktrees/ab" }),
    ).toBe("current");
  });

  test("non-isolated: every read-only store mount has to be there", () => {
    const shared = { worktreePath: "/r", isolated: false, adminDir: null };
    const lines = [line("/r", "rw"), line(STORE, "rw")];
    const all = STORE_READ_ONLY_ENTRIES.map((e) => line(`${STORE}/${e}`, "ro"));
    expect(classifyMembrane(table([...lines, ...all]), shared)).toBe("current");
    for (let i = 0; i < all.length; i++)
      expect(classifyMembrane(table([...lines, ...all.toSpliced(i, 1)]), shared)).toBe("lost");
    expect(classifyMembrane(table([line("/r", "rw")]), shared)).toBe("current");
  });
});

describe("findMembranes", () => {
  interface Proc {
    ns: string;
    nspid: string;
    ppid?: number;
    mounts?: string[] | Error;
    state?: string;
  }
  const fakeProc = (procs: Record<number, Proc>): ProcFs => ({
    pids: async () => Object.keys(procs).map(Number),
    readlink: async (path) => {
      if (path === "/proc/self/ns/mnt") return "host";
      return procs[Number(path.split("/")[2])]!.ns;
    },
    readFile: async (path) => {
      const [, , pid, file] = path.split("/");
      const p = procs[Number(pid)];
      if (!p) throw new Error("ENOENT");
      if (file === "status") return `Name:\tx\nNSpid:\t${p.nspid}\nThreads:\t1\n`;
      if (file === "stat")
        return `${pid} (a) b) ${p.state ?? "S"} ${p.ppid ?? 1} ${"0 ".repeat(17)}77 0`;
      if (p.mounts instanceof Error) throw p.mounts;
      return (p.mounts ?? []).join("\n");
    },
  });

  test("finds init processes, leaves out read-only worktrees and nested sandboxes, tells previews", async () => {
    const preview = [...CURRENT, line("/run/x/membrane/id/preview-start.log", "rw")];
    const found = await findMembranes(
      new Set([WT]),
      fakeProc({
        5: { ns: "host", nspid: "5" },
        10: { ns: "a", nspid: "10\t1", mounts: CURRENT },
        11: { ns: "a", nspid: "11\t2", ppid: 10 },
        12: { ns: "nested", nspid: "12\t3\t1", ppid: 11, mounts: CURRENT },
        20: { ns: "p", nspid: "20\t4\t1", mounts: preview },
        30: { ns: "reviewer", nspid: "30\t1", mounts: [line(WT, "ro")] },
        40: { ns: "service", nspid: "40", mounts: CURRENT },
      }),
    );
    expect(found.get(WT)?.map((m) => [m.pid, m.kind, m.startTime])).toEqual([
      [10, "agent", "77"],
      [20, "preview", "77"],
    ]);
  });

  test("the init is the shortest pid chain, not the lowest pid", async () => {
    const found = await findMembranes(
      new Set([WT]),
      fakeProc({
        3: { ns: "a", nspid: "3\t9\t1", ppid: 11, mounts: CURRENT },
        10: { ns: "a", nspid: "10\t1", mounts: CURRENT },
        11: { ns: "a", nspid: "11\t2", ppid: 10 },
      }),
    );
    expect(found.get(WT)?.map((m) => m.pid)).toEqual([10]);
  });

  test("an unreadable mount table of a live process is an error; of an ended one it is not", async () => {
    const procs = (state: string) =>
      fakeProc({ 10: { ns: "a", nspid: "10\t1", mounts: new Error("EACCES"), state } });
    await expect(findMembranes(new Set([WT]), procs("S"))).rejects.toThrow("not readable");
    expect((await findMembranes(new Set([WT]), procs("Z"))).size).toBe(0);
  });

  test("membraneAlive: a zombie and a recycled pid are not alive", async () => {
    const m = { pid: 10, startTime: "77" } as Membrane;
    const at = (state: string) => fakeProc({ 10: { ns: "a", nspid: "1", state } });
    expect(await membraneAlive(m, at("S"))).toBe(true);
    expect(await membraneAlive(m, at("Z"))).toBe(false);
    expect(await membraneAlive({ ...m, startTime: "1" }, at("S"))).toBe(false);
    expect(await membraneAlive(m, fakeProc({}))).toBe(false);
  });
});

describe("MembraneWatch", () => {
  let log: string[];
  let running: Membrane[];
  let record: AdminRecord | null;
  let problems: Problem[];
  let session: WatchedSession;
  let stopError: Error | null;
  let cleanError: Error | null;
  let replaceResult: () => Promise<boolean>;
  let gone: string[];
  let watch: MembraneWatch;
  let errors: string[];

  const membrane = (lines: string[], kind: Membrane["kind"] = "agent"): Membrane => ({
    pid: 10 + running.length,
    startTime: "1",
    kind,
    mounts: table(lines),
  });
  const CHANGED: Problem[] = [{ file: "config.worktree", keys: ["probe.set"] }];

  beforeEach(() => {
    log = [];
    running = [];
    problems = [];
    stopError = cleanError = null;
    replaceResult = async () => true;
    gone = [];
    errors = [];
    record = {
      repoPath: "/r",
      worktreePath: WT,
      adminDir: ADMIN,
      state: "open",
      baseline: "",
      openedAt: 0,
    };
    session = {
      id: "s1",
      repoPath: "/r",
      worktreePath: WT,
      isolated: true,
      sandboxed: true,
      working: false,
      resting: false,
    };
    const find = async () => new Map(running.length > 0 ? [[WT, running]] : []);
    const admin = {
      enabled: true,
      busy: () => false,
      locked: (_: string, body: () => Promise<unknown>) => body(),
      records: async () => (record ? [record] : []),
      record: async () => record,
      current: async () => record ?? { state: "open" },
      membranes: async () => running,
      inspect: async () => problems,
      stop: async (list: Membrane[]) => {
        if (list.length === 0) return;
        log.push(`stop ${list.map((m) => m.kind).join("+")}`);
        if (stopError) throw stopError;
        running = running.filter((m) => !list.includes(m));
      },
      clean: async () => {
        log.push("clean");
        if (cleanError) throw cleanError;
        const had = problems;
        problems = [];
        if (record) record = { ...record, state: "clean" };
        return had;
      },
      forget: async () => {
        log.push("forget");
        record = null;
      },
    } as unknown as WorktreeAdmin;
    watch = new MembraneWatch({
      admin,
      find,
      sessions: () => [session],
      resume: async (id, go) => {
        log.push(`resume ${id} ${go}`);
        return true;
      },
      replace: async (id) => {
        log.push(`replace ${id}`);
        return replaceResult();
      },
      exists: (path) => !gone.includes(path),
      now: () => 1_000_000,
    });
  });
  const tick = async () => {
    const spies = [spyOn(console, "error"), spyOn(console, "warn")].map((s) =>
      s.mockImplementation(() => {}),
    );
    await watch.tick();
    errors.push(...spies[0]!.mock.calls.map((c) => c.join(" ")));
    spies.forEach((s) => s.mockRestore());
    return log;
  };

  test("a complete membrane is left alone", async () => {
    running = [membrane(CURRENT)];
    expect(await tick()).toEqual([]);
  });

  test("lost mount: everything in the worktree stops, files are checked, the session goes on", async () => {
    running = [membrane(CURRENT.slice(0, -1))];
    running.push(membrane(CURRENT, "preview"));
    session.working = true;
    expect(await tick()).toEqual(["stop agent+preview", "clean", "resume s1 true"]);
  });

  test("a changed file stops the worktree with all mounts present; the session stays stopped", async () => {
    running = [membrane(CURRENT)];
    problems = CHANGED;
    expect(await tick()).toEqual(["stop agent", "clean"]);
    expect(errors.join()).toContain("stays stopped");
    expect(await tick()).toEqual(["stop agent", "clean"]);
  });

  test("only a preview was running: no resume", async () => {
    running = [membrane(CURRENT.slice(0, -1), "preview")];
    expect(await tick()).toEqual(["stop preview", "clean"]);
  });

  test("a failed check is repeated and logged once; the session resumes when it succeeds", async () => {
    running = [membrane(CURRENT.slice(0, -1))];
    cleanError = new Error("disk full");
    await tick();
    await tick();
    expect(log).toEqual(["stop agent", "clean", "clean"]);
    expect(errors.filter((e) => e.includes("disk full"))).toHaveLength(1);
    cleanError = null;
    expect((await tick()).slice(3)).toEqual(["clean", "resume s1 false"]);
  });

  test("a membrane that can't be stopped is neither checked nor resumed", async () => {
    running = [membrane(CURRENT.slice(0, -1))];
    stopError = new Error("did not end");
    expect(await tick()).toEqual(["stop agent"]);
  });

  test("after the last membrane ended the files are checked once", async () => {
    expect(await tick()).toEqual(["clean"]);
    expect(await tick()).toEqual(["clean"]);
  });

  test("a sandboxed session without a record is checked, a trusted one is not", async () => {
    record = null;
    session.sandboxed = false;
    expect(await tick()).toEqual([]);
    session.sandboxed = true;
    expect(await tick()).toEqual(["clean"]);
  });

  test("shortly after a start a missing membrane counts as on its way up", async () => {
    // Also when one was running before: an earlier look says nothing about the new run.
    running = [membrane(CURRENT)];
    await tick();
    running = [];
    record!.openedAt = 1_000_000 - 59_000;
    expect(await tick()).toEqual([]);
    record!.openedAt = 1_000_000 - 60_000;
    expect(await tick()).toEqual(["clean"]);
  });

  test("a changed file is found whatever state the record is in", async () => {
    record!.state = "clean";
    running = [membrane(CURRENT)];
    problems = CHANGED;
    expect(await tick()).toEqual(["stop agent", "clean"]);
  });

  test("non-isolated with a mount missing: stopped, and left to the operator", async () => {
    record = null;
    session = { ...session, isolated: false };
    running = [membrane([line(WT, "rw"), line(`${WT}/.git`, "rw")])];
    expect(await tick()).toEqual(["stop agent"]);
    expect(errors.join()).toContain("stays stopped");
  });

  test("earlier layout: replaced only once the agent rests, given up after three refusals", async () => {
    running = [membrane(OUTDATED)];
    expect(await tick()).toEqual([]);
    session.resting = true;
    replaceResult = async () => {
      throw new Error("no");
    };
    for (let i = 0; i < 5; i++) await tick();
    expect(log).toEqual(["replace s1", "replace s1", "replace s1"]);
    expect(errors.filter((e) => e.includes("resume it by hand"))).toHaveLength(1);
  });

  test("earlier layout: a preview is stopped, a helper agent finishes", async () => {
    running = [membrane(CURRENT)];
    running.push(membrane(OUTDATED, "preview"));
    expect(await tick()).toEqual(["stop preview"]);
    log.length = 0;
    session = { ...session, worktreePath: "/elsewhere", sandboxed: false };
    running = [membrane(OUTDATED)];
    expect(await tick()).toEqual([]);
  });

  test.each([
    ["worktree", WT],
    ["admin dir", ADMIN],
  ])("a record whose %s is gone is dropped", async (_name, path) => {
    gone = [path];
    session = { ...session, worktreePath: "/elsewhere", sandboxed: false };
    expect(await tick()).toEqual(["forget"]);
  });
});
