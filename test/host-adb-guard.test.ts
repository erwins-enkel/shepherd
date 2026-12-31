import { afterEach, describe, expect, test } from "bun:test";
import {
  hostAdbGuardPath,
  hostAdbGuardPrefix,
  hostAdbGuardSkip,
  hostAdbGuardStatus,
  hostAdbPorts,
  startHostAdbGuard,
  testHostAdbGuard,
} from "../src/host-adb-guard";
import { isHeadlessCodexExec } from "../src/herdr";
import { assembleAuxSpawn, type AuxPatch } from "../src/spawn-membrane";

const off = () =>
  startHostAdbGuard(async () => ({ active: false, cause: "kernel", detail: "off" }));
afterEach(off);

const prefix = ["perl", hostAdbGuardPath(), hostAdbPorts().join(",")];

test("guards the default port and the server's own", () => {
  expect(hostAdbPorts({})).toEqual([5037]);
  expect(hostAdbPorts({ ANDROID_ADB_SERVER_PORT: "5099" })).toEqual([5037, 5099]);
  expect(hostAdbPorts({ ANDROID_ADB_SERVER_PORT: "x" })).toEqual([5037]);
});

test("the prefix is there only when the self-test passed", async () => {
  startHostAdbGuard(async () => ({ active: true }));
  expect(await hostAdbGuardPrefix()).toEqual(prefix);
  off();
  expect(await hostAdbGuardPrefix()).toEqual([]);
  expect(await hostAdbGuardStatus()).toEqual({ active: false, cause: "kernel", detail: "off" });
});

test("herdr finds the agent command behind the guard", () => {
  expect(hostAdbGuardSkip(prefix)).toBe(3);
  expect(hostAdbGuardSkip(["bwrap"])).toBe(0);
  const wrapped = ["bwrap", "--ro-bind", "/", "/", "--", "codex", "exec"];
  expect(isHeadlessCodexExec([...prefix, ...wrapped])).toBe(true);
  expect(isHeadlessCodexExec(wrapped)).toBe(true);
});

describe("reviewer-style spawns", () => {
  const spawn = (backend: "bwrap" | null) =>
    assembleAuxSpawn(
      {
        backend,
        claudeJsonCopy: null,
        baseEnv: undefined,
        patchEnv: {},
        extraArgs: [],
        reviewer: true,
        gitAdminDir: null,
        adbGuard: prefix,
      } satisfies AuxPatch,
      {
        argv: ["claude", "x"],
        worktreePath: "/w",
        repoPath: "/r",
        worktree: { gitCommonDir: () => "/r/.git" },
        seams: {
          detectBackend: () => backend,
          membraneEnv: () => ({ claudeDir: "/c", home: "/h", nodeBinReal: "/n/bin/node" }),
        },
      },
    ).wrapped;

  test("start behind the guard", () => {
    expect(spawn("bwrap").slice(0, 4)).toEqual([...prefix, "bwrap"]);
  });
  test("without a sandbox there is no guard", () => {
    expect(spawn(null)).toEqual(["claude", "x"]);
  });
});

const run = (args: string[]) =>
  Bun.spawnSync(["perl", hostAdbGuardPath(), ...args], { stderr: "pipe", stdout: "pipe" });

const supported = process.platform === "linux" && (await testHostAdbGuard()).active;

test.skipIf(process.platform !== "linux")("a setup failure doesn't run the command", () => {
  const out = run(["nonsense", "echo", "ran"]);
  expect(out.exitCode).not.toBe(0);
  expect(out.stdout.toString()).toBe("");
});

describe.skipIf(!supported)("on this kernel", () => {
  test("a guarded port is out of reach, others and the exit code are not affected", async () => {
    const make = () => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const [denied, allowed] = [make(), make()];
    try {
      const check = ["perl", hostAdbGuardPath(), "--check", `${denied.port}`, `${allowed.port}`];
      // Without the guard the same check reports routes, so an empty result means something.
      expect(Bun.spawnSync(check).stdout.toString()).toContain("tcp\n");
      expect(run([`${denied.port}`, ...check]).stdout.toString()).toBe("");
      expect(run([`${allowed.port}`, ...check]).stdout.toString()).toContain("blocked\n");
    } finally {
      denied.stop();
      allowed.stop();
    }
    const out = run(["5037", "sh", "-c", "exit 7"]);
    expect(out.exitCode).toBe(7);
    expect(out.stderr.toString()).toBe("");
  });
});
