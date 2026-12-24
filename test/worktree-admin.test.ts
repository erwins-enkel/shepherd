import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMBRANE_STORE_VIEW } from "../src/sandbox";
import type { Membrane, MountTable } from "../src/membrane-scan";
import { WorktreeAdmin } from "../src/worktree-admin";

const root = realpathSync(mkdtempSync(join(tmpdir(), "worktree-admin-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

let n = 0;
let repo: string;
let wt: string;
let adminDir: string;
let records: string;
let running: Membrane[];
let killed: number[];
/** Pids that ignore the kill. */
let unkillable: Set<number>;
let admin: WorktreeAdmin;

const mounts = (complete = true): MountTable =>
  new Map([
    [wt, { readOnly: false, fsType: "ext4" }],
    [MEMBRANE_STORE_VIEW, { readOnly: true, fsType: "ext4" }],
    [adminDir, { readOnly: false, fsType: "ext4" }],
    [`${adminDir}/commondir`, { readOnly: true, fsType: "ext4" }],
    ...(complete
      ? ([[`${adminDir}/config.worktree`, { readOnly: true, fsType: "ext4" }]] as const)
      : []),
  ]);
const membrane = (pid: number, kind: Membrane["kind"], complete = true): Membrane => ({
  pid,
  startTime: "1",
  kind,
  mounts: mounts(complete),
});

beforeEach(async () => {
  const base = join(root, String(++n));
  repo = join(base, "repo");
  wt = join(base, "wt");
  records = join(base, "records");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "i",
  );
  git(repo, "config", "extensions.worktreeConfig", "true");
  git(repo, "worktree", "add", "-q", "-b", "wt", wt);
  adminDir = join(repo, ".git", "worktrees", "wt");
  running = [];
  killed = [];
  unkillable = new Set();
  admin = new WorktreeAdmin({
    dir: records,
    enabled: true,
    exitGraceMs: 0,
    find: async () => new Map(running.length > 0 ? [[wt, running]] : []),
    alive: async (m) => running.some((r) => r.pid === m.pid),
    kill: (pid) => {
      killed.push(pid);
      if (!unkillable.has(pid)) running = running.filter((m) => m.pid !== pid);
    },
  });
});

const conf = () => join(adminDir, "config.worktree");
const quarantined = () =>
  existsSync(join(records, "quarantine")) ? readdirSync(join(records, "quarantine")) : [];
/** Run one sandboxed start; returns whether the agent was started. */
const start = async (over: { sandboxed?: boolean; wasSandboxed?: boolean } = {}) => {
  let started = false;
  await admin.start(
    { repoPath: repo, worktreePath: wt, sandboxed: true, wasSandboxed: true, ...over },
    async () => void (started = true),
  );
  return started;
};
async function quiet<T>(body: () => Promise<T>): Promise<{ value: T; log: string }> {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const value = await body();
    return { value, log: spy.mock.calls.flat().join("\n") };
  } finally {
    spy.mockRestore();
  }
}

describe("records", () => {
  test("a new worktree gets an empty config.worktree and a private clean record", async () => {
    expect(existsSync(conf())).toBe(false);
    await admin.created(repo, wt);
    expect(readFileSync(conf(), "utf8")).toBe("");
    expect(await admin.record(wt)).toMatchObject({ adminDir, state: "clean", baseline: null });
    const [file] = readdirSync(records);
    expect(statSync(join(records, file!)).mode & 0o777).toBe(0o600);
    await admin.forget(wt);
    expect(await admin.record(wt)).toBeNull();
  });

  test("a start opens the record with the settings the worktree had", async () => {
    writeFileSync(conf(), "[user]\n\tname = kept\n");
    await admin.created(repo, wt);
    expect(await start()).toBe(true);
    expect(await admin.record(wt)).toMatchObject({
      state: "open",
      baseline: "[user]\n\tname = kept\n",
    });
    expect(await start()).toBe(true);
    expect(readFileSync(conf(), "utf8")).toBe("[user]\n\tname = kept\n");
    expect(quarantined()).toEqual([]);
  });

  test("without a record the admin dir comes from its backlink, whatever commondir says", async () => {
    writeFileSync(join(adminDir, "commondir"), "/nowhere\n");
    expect(await admin.adminDir(repo, wt)).toBe(adminDir);
    writeFileSync(join(adminDir, "gitdir"), "/nowhere/.git\n");
    await expect(admin.adminDir(repo, wt)).rejects.toThrow("clearly belongs");
  });

  test("a config.worktree deleted after a clean run is back before the next start", async () => {
    await admin.created(repo, wt);
    unlinkSync(conf());
    expect(await start({ sandboxed: false, wasSandboxed: false })).toBe(true);
    expect(readFileSync(conf(), "utf8")).toBe("");
  });

  test("a never sandboxed worktree without a record is left alone", async () => {
    expect(await start({ sandboxed: false, wasSandboxed: false })).toBe(true);
    expect(existsSync(conf())).toBe(false);
    expect(existsSync(records)).toBe(false);
  });
});

describe("a changed file is put back before the next start", () => {
  test("config.worktree: previous content kept aside, baseline restored, git no longer reads it", async () => {
    writeFileSync(conf(), "[user]\n\tname = before\n");
    await admin.created(repo, wt);
    await start();
    writeFileSync(conf(), "[probe]\n\tset = yes\n");
    expect(git(wt, "config", "probe.set")).toBe("yes");
    const { value, log } = await quiet(() => start());
    expect(value).toBe(true);
    expect(log).toContain("probe.set");
    expect(() => git(wt, "config", "probe.set")).toThrow();
    expect(git(wt, "config", "user.name")).toBe("before");
    expect((await admin.record(wt))?.baseline).toBe("[user]\n\tname = before\n");
    const [file] = quarantined();
    expect(readFileSync(join(records, "quarantine", file!), "utf8")).toContain("set = yes");
    expect(statSync(join(records, "quarantine")).mode & 0o777).toBe(0o700);
  });

  test("no record: only a symlink, foreign keys or broken syntax are replaced, by an empty file", async () => {
    const elsewhere = join(root, `${n}`, "elsewhere");
    writeFileSync(elsewhere, "[probe]\n\tset = yes\n");
    const cases: (() => void)[] = [
      () => symlinkSync(elsewhere, conf()),
      () => writeFileSync(conf(), "[include]\n\tpath = x\n"),
      () => writeFileSync(conf(), "[broken"),
      () => mkdirSync(conf()),
      () => void spawnSync("mkfifo", [conf()]),
    ];
    for (const change of cases) {
      rmSync(conf(), { recursive: true, force: true });
      await admin.forget(wt);
      change();
      expect((await quiet(() => start())).value).toBe(true);
      expect(lstatSync(conf()).isFile()).toBe(true);
      expect(readFileSync(conf(), "utf8")).toBe("");
    }
    expect(quarantined()).toHaveLength(cases.length);
    expect(readFileSync(elsewhere, "utf8")).toContain("set = yes");
  });

  test("sparse-checkout settings stay", async () => {
    await admin.created(repo, wt);
    await start();
    git(wt, "sparse-checkout", "set", "--cone", "src");
    const text = readFileSync(conf(), "utf8");
    expect(text).toContain("sparseCheckout");
    await start();
    expect(readFileSync(conf(), "utf8")).toBe(text);
    expect(quarantined()).toEqual([]);
  });

  test("commondir and gitdir", async () => {
    await admin.created(repo, wt);
    await start();
    writeFileSync(join(adminDir, "commondir"), `${root}\n`);
    writeFileSync(join(adminDir, "gitdir"), `${root}/.git\n`);
    expect((await quiet(() => start())).value).toBe(true);
    expect(readFileSync(join(adminDir, "commondir"), "utf8")).toBe("../..\n");
    expect(readFileSync(join(adminDir, "gitdir"), "utf8")).toBe(`${wt}/.git\n`);
    git(wt, "status");
  });
});

test("a missing file is put back, or the check fails, without leaving anything aside", async () => {
  await admin.created(repo, wt);
  await start();
  unlinkSync(join(adminDir, "commondir"));
  await quiet(() => start());
  expect(readFileSync(join(adminDir, "commondir"), "utf8")).toBe("../..\n");
  rmSync(adminDir, { recursive: true });
  await expect(quiet(() => start())).rejects.toThrow();
  expect(quarantined()).toEqual([]);
});

test("a restore that fails leaves the file and no copy", async () => {
  await admin.created(repo, wt);
  await start();
  writeFileSync(conf(), "[probe]\n\tset = yes\n");
  chmodSync(adminDir, 0o500);
  try {
    await expect(quiet(() => start())).rejects.toThrow("EACCES");
  } finally {
    chmodSync(adminDir, 0o700);
  }
  expect(quarantined()).toEqual([]);
  expect(readFileSync(conf(), "utf8")).toContain("probe");
});

test("two admin dirs naming one worktree: neither is used", async () => {
  git(repo, "worktree", "add", "-q", "-b", "other", `${wt}-other`);
  writeFileSync(join(repo, ".git", "worktrees", "wt-other", "gitdir"), `${wt}/.git\n`);
  await expect(admin.adminDir(repo, wt)).rejects.toThrow("clearly belongs");
  await expect(admin.created(repo, wt)).rejects.toThrow("no trusted git admin dir");
});

test("a commondir that names the store by a detour is put back", async () => {
  await admin.created(repo, wt);
  await start();
  symlinkSync(join(repo, ".git"), join(wt, "detour"));
  writeFileSync(join(adminDir, "commondir"), `${wt}/detour\n`);
  await quiet(() => start());
  expect(readFileSync(join(adminDir, "commondir"), "utf8")).toBe("../..\n");
});

test.each([" ../..\n", "../.. \n", "x/../../..\n", "../..\n\n ", ""])(
  "commondir %j is not what git writes: put back",
  async (text) => {
    await admin.created(repo, wt);
    await start();
    writeFileSync(join(adminDir, "commondir"), text);
    await quiet(() => start());
    expect(readFileSync(join(adminDir, "commondir"), "utf8")).toBe("../..\n");
  },
);

describe("running membranes", () => {
  beforeEach(async () => {
    await admin.created(repo, wt);
    await start();
  });
  const change = () => writeFileSync(conf(), "[probe]\n\tset = yes\n");

  test("a previous agent that does not exit is killed before the files are looked at", async () => {
    running = [membrane(7, "agent")];
    change();
    expect((await quiet(() => start())).value).toBe(true);
    expect(killed).toEqual([7]);
    expect(readFileSync(conf(), "utf8")).toBe("");
  });

  test("one that survives the kill prevents the start and any replacement", async () => {
    running = [membrane(7, "agent")];
    unkillable.add(7);
    change();
    let clock = 0;
    const strict = new WorktreeAdmin({
      dir: records,
      enabled: true,
      exitGraceMs: 0,
      find: async () => new Map([[wt, running]]),
      alive: async () => true,
      kill: (pid) => void killed.push(pid),
      now: () => (clock += 6_000),
    });
    let started = false;
    await expect(
      strict.start(
        { repoPath: repo, worktreePath: wt, sandboxed: true, wasSandboxed: true },
        async () => void (started = true),
      ),
    ).rejects.toThrow("did not end");
    expect(started).toBe(false);
    expect(readFileSync(conf(), "utf8")).toContain("probe");
  });

  test("an intact preview keeps running, with the baseline unchanged, unless a file needs replacing", async () => {
    const before = await admin.record(wt);
    running = [membrane(8, "preview")];
    expect(await start()).toBe(true);
    expect(killed).toEqual([]);
    expect((await admin.record(wt))?.baseline).toBe(before!.baseline);
    change();
    expect((await quiet(() => start())).value).toBe(true);
    expect(killed).toEqual([8]);
    expect(readFileSync(conf(), "utf8")).toBe("");
  });

  test("a preview that lost a mount is stopped and its change not taken over", async () => {
    running = [membrane(8, "preview", false)];
    change();
    expect((await quiet(() => start())).value).toBe(true);
    expect(killed).toEqual([8]);
    expect((await admin.record(wt))?.baseline).toBe("");
  });

  test("a preview start next to a live agent is refused when a file needs replacing", async () => {
    running = [membrane(7, "agent")];
    await admin.preparePreview(repo, wt);
    change();
    await expect(admin.preparePreview(repo, wt)).rejects.toThrow("needs a check");
    expect(readFileSync(conf(), "utf8")).toContain("probe");
    running = [];
    await quiet(() => admin.preparePreview(repo, wt));
    expect(readFileSync(conf(), "utf8")).toBe("");
    expect((await admin.record(wt))?.state).toBe("open");
  });

  test("operations on one worktree never overlap", async () => {
    const log: string[] = [];
    const op = (name: string) =>
      admin.locked(wt, async () => {
        log.push(`${name}+`);
        await Bun.sleep(5);
        log.push(`${name}-`);
      });
    await Promise.all([op("a"), op("b")]);
    expect(log).toEqual(["a+", "a-", "b+", "b-"]);
    expect(admin.busy(wt)).toBe(false);
  });
});

test("not enabled: starts straight away and writes nothing", async () => {
  const off = new WorktreeAdmin({ dir: records, enabled: false });
  await off.created(repo, wt);
  expect(
    await off.start(
      { repoPath: repo, worktreePath: wt, sandboxed: true, wasSandboxed: true },
      async () => "ran",
    ),
  ).toBe("ran");
  expect(existsSync(records)).toBe(false);
});
