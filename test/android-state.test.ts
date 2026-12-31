import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANDROID_START_GRACE_MS,
  AndroidState,
  androidSessionStatus,
  type AndroidStateDeps,
} from "../src/android-state";

let base: string;
let root: string;
let outside: string;
let now = 1_000_000;
let running: Set<string>;
let status: AndroidStateDeps["status"];

const make = (over: Partial<AndroidStateDeps> = {}) =>
  new AndroidState({
    root,
    status: (id) => status(id),
    now: () => now,
    portFree: async () => true,
    find: async (mounts) =>
      new Map(
        [...mounts]
          .filter((m) => running.has(m))
          .map((m) => [m, [{ pid: 1, startTime: "1", mounts: new Map(), kind: "agent" as const }]]),
      ),
    ...over,
  });
const later = () => (now += ANDROID_START_GRACE_MS + 1);

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "android-state-"));
  root = join(base, "android");
  outside = join(base, "operator");
  mkdirSync(join(outside, "avd"), { recursive: true });
  writeFileSync(join(outside, "avd", "keep"), "mine");
  writeFileSync(join(outside, "keep"), "mine");
  running = new Set();
  status = () => "live";
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const untouched = () => {
  expect(readFileSync(join(outside, "avd", "keep"), "utf8")).toBe("mine");
  expect(readFileSync(join(outside, "keep"), "utf8")).toBe("mine");
};

describe("prepare", () => {
  test("creates private dirs and the first slot; a resume keeps both", async () => {
    const a = await make().prepare("s1");
    expect(a).toEqual({
      androidDir: join(root, "s1/android"),
      avdDir: join(root, "s1/avd"),
      gradleDir: join(root, "s1/gradle"),
      adbPort: 15037,
      emulatorPort: 5586,
    });
    expect(statSync(join(root, "s1")).mode & 0o777).toBe(0o700);
    writeFileSync(join(a.gradleDir, "x"), "");
    expect(await make({ portFree: async () => false }).prepare("s1")).toEqual(a);
    expect(existsSync(join(a.gradleDir, "x"))).toBe(true);
    expect(readdirSync(join(root, "s1")).sort()).toEqual(["android", "avd", "gradle", "meta.json"]);
  });

  test("parallel sessions get different ports, outside adb's scan range", async () => {
    const state = make();
    const all = await Promise.all(["a", "b", "c"].map((id) => state.prepare(id)));
    expect(new Set(all.map((s) => s.adbPort)).size).toBe(3);
    expect(new Set(all.map((s) => s.emulatorPort)).size).toBe(3);
    for (const s of all) {
      expect(s.emulatorPort).toBeGreaterThan(5585);
      expect(s.emulatorPort % 2).toBe(0);
    }
  });

  test("skips a slot with a busy or reserved port", async () => {
    const busy = new Set([15037, 5589]); // slot 0's adb server, slot 1's emulator adb port
    const state = make({ portFree: async (p) => !busy.has(p), reservedPorts: [15039] });
    expect((await state.prepare("a")).adbPort).toBe(15040);
  });

  test("no free slot fails", async () => {
    await expect(make({ portFree: async () => false }).prepare("a")).rejects.toThrow("slots");
  });

  test("a dir that is a symlink fails, as does an id that is a path", async () => {
    await make().prepare("a");
    rmSync(join(root, "a/avd"), { recursive: true });
    symlinkSync(outside, join(root, "a/avd"));
    await expect(make().prepare("a")).rejects.toThrow("not a directory");
    expect(() => make().prepare("../a")).toThrow("bad session id");
  });
});

test("androidSessionStatus: a session being restored is live", () => {
  expect(androidSessionStatus({ status: "archived" }, false)).toBe("archived");
  expect(androidSessionStatus({ status: "archived" }, true)).toBe("live");
  expect(androidSessionStatus({ status: "running" }, false)).toBe("live");
  expect(androidSessionStatus(null, false)).toBe("unknown");
});

describe("sweep", () => {
  test("live and running: kept. live and ended: only the AVDs go. archived/unknown: all goes", async () => {
    const state = make();
    for (const id of ["run", "ended", "arch", "orphan"]) {
      const s = await state.prepare(id);
      writeFileSync(join(s.avdDir, "t.ini"), "");
    }
    running.add(join(root, "run/android"));
    later();
    status = (id) => (id === "arch" ? "archived" : id === "orphan" ? "unknown" : "live");
    await state.sweep();
    expect(readdirSync(root).sort()).toEqual(["ended", "run"]);
    expect(existsSync(join(root, "run/avd/t.ini"))).toBe(true);
    expect(readdirSync(join(root, "ended")).sort()).toEqual(["android", "gradle", "meta.json"]);
    expect((await state.prepare("ended")).avdDir).toBe(join(root, "ended/avd"));
  });

  test("a session that is just starting keeps everything, an archived one does not", async () => {
    const state = make();
    await state.prepare("new");
    await state.prepare("live");
    await state.prepare("arch");
    now += ANDROID_START_GRACE_MS - 1;
    status = (id) => (id === "new" ? "unknown" : id === "live" ? "live" : "archived");
    await state.sweep();
    expect(readdirSync(root).sort()).toEqual(["live", "new"]);
    expect(existsSync(join(root, "live/avd"))).toBe(true);
  });

  test("a start between the scan and the removal wins", async () => {
    const state: AndroidState = make({
      find: async () => {
        await state.prepare("s");
        return new Map();
      },
    });
    await state.prepare("s");
    later();
    status = () => "live";
    await state.sweep();
    expect(existsSync(join(root, "s/avd"))).toBe(true);
  });

  test("an archived session whose membrane still runs is kept", async () => {
    const state = make();
    await state.prepare("a");
    running.add(join(root, "a/android"));
    later();
    status = () => "archived";
    await state.sweep();
    expect(existsSync(join(root, "a/avd"))).toBe(true);
  });

  test("removes nothing when membranes can't be listed", async () => {
    const state = make({ find: () => Promise.reject(new Error("proc")) });
    await state.prepare("a");
    later();
    status = () => "archived";
    await expect(state.sweep()).rejects.toThrow("proc");
    expect(existsSync(join(root, "a/avd"))).toBe(true);
  });

  test("without state it doesn't look for membranes", async () => {
    const find = () => Promise.reject(new Error("called"));
    await make({ find }).sweep();
    mkdirSync(root);
    await make({ find }).sweep();
  });

  for (const state0 of ["live", "archived"] as const) {
    for (const dir of ["android", "avd"]) {
      test(`${state0}: ${dir} replaced by a symlink leaves the target alone`, async () => {
        const state = make();
        await state.prepare("a");
        rmSync(join(root, "a", dir), { recursive: true });
        symlinkSync(outside, join(root, "a", dir));
        later();
        status = () => state0;
        await state.sweep();
        untouched();
        expect(existsSync(join(root, "a"))).toBe(state0 === "live");
      });
    }
    test(`${state0}: symlinks planted inside avd leave their targets alone`, async () => {
      const state = make();
      const s = await state.prepare("a");
      symlinkSync(outside, join(s.avdDir, "link"));
      symlinkSync(join(outside, "keep"), join(s.avdDir, "file"));
      later();
      status = () => state0;
      await state.sweep();
      untouched();
      expect(existsSync(s.avdDir)).toBe(false);
    });
  }

  test("finishes a removal an earlier server started", async () => {
    mkdirSync(join(root, ".trash-1", "x"), { recursive: true });
    await make().sweep();
    expect(readdirSync(root)).toEqual([]);
  });
});

describe("removeArchived", () => {
  beforeEach(() => {
    status = () => "archived";
  });

  test("a session restored while it waits keeps its state", async () => {
    let scans = 0;
    const state: AndroidState = make({
      find: async () => {
        if (++scans === 1) {
          status = () => "live";
          await state.prepare("a");
        }
        return new Map();
      },
    });
    await state.prepare("a");
    later();
    await state.removeArchived("a");
    expect(existsSync(join(root, "a/avd"))).toBe(true);
  });

  test("waits for the membrane to end, then removes despite the start grace", async () => {
    const mount = join(root, "a/android");
    let scans = 0;
    const state = make({
      find: async () =>
        ++scans < 3
          ? new Map([[mount, [{ pid: 1, startTime: "1", mounts: new Map(), kind: "agent" }]]])
          : new Map(),
    });
    await state.prepare("a");
    await state.removeArchived("a");
    expect(readdirSync(root)).toEqual([]);
  });

  test("gives up on one that stays, and ignores a session without state", async () => {
    const state = make();
    await state.prepare("a");
    running.add(join(root, "a/android"));
    await state.removeArchived("a", 0);
    expect(existsSync(join(root, "a/avd"))).toBe(true);
    await state.removeArchived("none");
  });
});
