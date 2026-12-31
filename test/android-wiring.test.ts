import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRUSTED_EGRESS_HOSTS } from "../shared/egress-trusted-hosts";
import type { AndroidReadiness } from "../src/android-sdk";
import { AndroidState, androidSessionStatus } from "../src/android-state";
import { classifyAndroidSdk, classifyHostAdbGuard } from "../src/diagnostics";
import { egressTmpDir } from "../src/egress";
import { ANDROID_GUEST_HOSTS, androidHostsFor } from "../src/egress-settings";
import { EgressWatcher } from "../src/egress-watch";
import { hostAdbGuardPath, startHostAdbGuard } from "../src/host-adb-guard";
import { SandboxAutoRefused } from "../src/sandbox";
import { SessionService } from "../src/service";
import { SessionStore } from "../src/store";

type Deps = ConstructorParameters<typeof SessionService>[0];

const READY: AndroidReadiness = {
  ok: true,
  toolchain: { sdkRoot: "/sdk", sdkReal: "/real/sdk", javaHome: "/usr/jdk", bindJava: false },
};
const STATE = {
  androidDir: "/state/android",
  avdDir: "/state/avd",
  gradleDir: "/state/gradle",
  adbPort: 15037,
  emulatorPort: 5586,
};
const DISTRIBUTIONS = "release-assets.githubusercontent.com";

const tmps: string[] = [];
afterEach(() => {
  startHostAdbGuard(async () => ({ active: false, cause: "kernel", detail: "off" }));
  for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true });
});

function setup(o: {
  profile: "trusted" | "standard" | "autonomous";
  enabled?: boolean;
  readiness?: AndroidReadiness;
  prepare?: () => Promise<typeof STATE>;
  over?: Partial<Deps>;
}) {
  const store = new SessionStore(":memory:");
  store.setRepoConfig("/repo", {
    ...store.getRepoConfig("/repo"),
    sandboxProfile: o.profile,
    androidSdkEnabled: o.enabled ?? true,
  });
  const seen = { argv: [] as string[], prepared: 0, removed: [] as string[], watch: [] as any[] };
  const service = new SessionService({
    transcriptExists: () => true,
    store,
    namer: async () => "s",
    worktree: {
      create: () => ({ worktreePath: "/wt/s", branch: "shepherd/s", isolated: true }),
      remove: () => {},
      gitCommonDir: () => "/wt/s/.git",
      ensureBaseRef: async () => {},
      branchExists: () => false,
    } as any,
    herdr: {
      start: async (_n: string, cwd: string, argv: string[]) => {
        seen.argv = argv;
        return { terminalId: "t", cwd, agent: "claude", agentStatus: "working" };
      },
      listAsync: async () => [],
      stop: async () => {},
      send: () => {},
      relabel: async () => {},
    } as any,
    detectBackend: () => "bwrap",
    detectEgressBackend: () => "slirp4netns",
    egressWatcher: {
      start: (_id: string, opts: any) => void seen.watch.push(opts),
      stop: () => {},
      setAllowlist: () => {},
      blockedHosts: () => null,
    } as any,
    android: {
      toolchain: async () => o.readiness ?? READY,
      state: {
        prepare: async () => {
          seen.prepared++;
          return o.prepare ? o.prepare() : STATE;
        },
        removeArchived: async (id) => void seen.removed.push(id),
      },
      gradleRoCache: async () => "/ro/gen-1",
    },
    ...o.over,
  });
  const create = async () => {
    const s = await service.create({
      repoPath: "/repo",
      baseBranch: "main",
      prompt: "x",
      images: [],
      model: null,
    } as any);
    tmps.push(egressTmpDir(s.id));
    return s;
  };
  return { store, service, seen, create };
}

describe("spawn", () => {
  test("Standard: SDK, KVM and storage are mounted, behind the guard", async () => {
    startHostAdbGuard(async () => ({ active: true }));
    const { seen, create } = setup({ profile: "standard" });
    await create();
    const flags = seen.argv.join(" ");
    expect(seen.argv.slice(0, 2)).toEqual(["perl", hostAdbGuardPath()]);
    expect(seen.argv[3]).toBe("bwrap");
    expect(flags).toContain("--ro-bind /real/sdk /sdk");
    expect(flags).toContain("--dev-bind /dev/kvm /dev/kvm");
    expect(flags).toContain("--setenv GRADLE_RO_DEP_CACHE /ro/gen-1");
    expect(seen.argv).not.toContain("/state"); // the parent dir is never mounted
    expect(flags).not.toContain("meta.json");
  });

  test("Autonomous: own network, so no guard; hosts allowed and guest noise muted", async () => {
    startHostAdbGuard(async () => ({ active: true }));
    const { seen, create } = setup({ profile: "autonomous" });
    await create();
    expect(seen.argv).not.toContain(hostAdbGuardPath());
    expect(seen.argv.join(" ")).toContain("--dev-bind /dev/kvm /dev/kvm");
    expect(seen.watch[0].allowlist).toEqual(expect.arrayContaining(androidHostsFor(true)));
    expect(seen.watch[0].mutedHosts).toEqual(ANDROID_GUEST_HOSTS);
  });

  test("Autonomous without its firewall is on the host network, so it gets the guard", async () => {
    startHostAdbGuard(async () => ({ active: true }));
    const { seen, create } = setup({
      profile: "autonomous",
      over: { detectEgressBackend: () => null },
    });
    await create();
    expect(seen.argv[1]).toBe(hostAdbGuardPath());
  });

  test("switch off: nothing of it, and the argv is what it is without the feature", async () => {
    const off = setup({ profile: "standard", enabled: false });
    await off.create();
    expect(off.seen.prepared).toBe(0);
    expect(off.seen.argv[0]).toBe("bwrap");
    expect(off.seen.argv.join(" ")).not.toMatch(/kvm|ANDROID|GRADLE|\/sdk/);
    const auto = setup({ profile: "autonomous", enabled: false });
    await auto.create();
    for (const host of androidHostsFor(true))
      expect(auto.seen.watch[0].allowlist).not.toContain(host);
    expect(auto.seen.watch[0].mutedHosts).toBeUndefined();
  });

  test("Trusted, or no sandbox on the host: untouched", async () => {
    for (const s of [
      setup({ profile: "trusted" }),
      setup({ profile: "standard", over: { detectBackend: () => null } }),
    ]) {
      await s.create();
      expect(s.seen.prepared).toBe(0);
      expect(s.seen.argv.join(" ")).not.toContain("/dev/kvm");
    }
  });

  const refusals: [string, Parameters<typeof setup>[0], RegExp][] = [
    [
      "no SDK",
      { profile: "standard", readiness: { ok: false, missing: ["sdk"] } },
      /an Android SDK with/,
    ],
    ["no KVM", { profile: "standard", readiness: { ok: false, missing: ["kvm"] } }, /\/dev\/kvm/],
    ["no JDK", { profile: "autonomous", readiness: { ok: false, missing: ["jdk"] } }, /JDK 17/],
    [
      "no free slot",
      { profile: "standard", prepare: () => Promise.reject(new Error("all slots in use")) },
      /all slots in use/,
    ],
    ["not wired", { profile: "standard", over: { android: undefined } }, /not available/],
  ];
  for (const [name, opts, reason] of refusals) {
    test(`${name}: refused with the reason, nothing starts`, async () => {
      const { seen, create, store } = setup(opts);
      const err = await create().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(SandboxAutoRefused);
      expect((err as Error).message).toMatch(reason);
      expect(seen.argv).toEqual([]);
      expect(store.list()).toEqual([]);
    });
  }

  test("archive removes the session's state", async () => {
    const { service, seen, create } = setup({ profile: "standard" });
    const s = await create();
    await service.archive(s.id);
    expect(seen.removed).toEqual([s.id]);
  });
});

test("the setting is off by default and survives a round trip", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/a").androidSdkEnabled).toBe(false);
  store.setRepoConfig("/a", { ...store.getRepoConfig("/a"), androidSdkEnabled: true });
  expect(store.getRepoConfig("/a").androidSdkEnabled).toBe(true);
  expect(store.getRepoConfig("/b").androidSdkEnabled).toBe(false);
});

test("egress hosts: rated trusted, except the one that serves anyone's uploads", () => {
  expect(androidHostsFor(false)).toEqual([]);
  const untrusted = androidHostsFor(true).filter((h) => !TRUSTED_EGRESS_HOSTS.includes(h));
  expect(untrusted).toEqual([DISTRIBUTIONS]);
});

test("a session's muted hosts are not reported, other blocked hosts are", async () => {
  const reported: string[] = [];
  const lines = ["www.gstatic.com", "www.gstatic.com.evil.test"]
    .map((h) => `Jun 12 10:23:45 dnsmasq[1]: query[A] ${h} from 127.0.0.1\n`)
    .join("");
  const watcher = new EgressWatcher({
    addSignal: (s) => void reported.push(s.payload),
    readTail: async () => ({ data: lines, size: lines.length }),
    setInterval: () => 0 as any,
    clearInterval: () => {},
  });
  const dir = mkdtempSync(join(tmpdir(), "android-watch-"));
  tmps.push(dir);
  watcher.start("s", {
    repoPath: "/r",
    dnsLogPath: join(dir, "dns.log"),
    allowlist: [],
    mutedHosts: ANDROID_GUEST_HOSTS,
  });
  await watcher.flush("s");
  expect(reported).toEqual(["www.gstatic.com.evil.test"]);
});

describe("diagnose", () => {
  test("android_sdk: a row only for repos with the switch, an error naming what is missing", () => {
    const facts = { repos: ["app"], readiness: READY, gradleCacheSeeded: false };
    expect(classifyAndroidSdk({ ...facts, repos: [] })).toBeNull();
    expect(classifyAndroidSdk(facts)).toMatchObject({
      state: "ok",
      hintKey: "diagnostics_hint_android_sdk_ok_unseeded",
    });
    expect(
      classifyAndroidSdk({ ...facts, readiness: { ok: false, missing: ["sdk", "kvm", "jdk"] } }),
    ).toEqual({
      id: "android_sdk",
      state: "error",
      hintKey: "diagnostics_hint_android_sdk_missing",
      hintParams: { parts: "Android SDK, /dev/kvm, JDK 17+", repos: "app" },
    });
  });

  test("host_adb_guard: warns with the cause, keeps other details in the log", () => {
    expect(classifyHostAdbGuard(null)).toBeNull();
    expect(classifyHostAdbGuard({ active: true })?.state).toBe("ok");
    expect(classifyHostAdbGuard({ active: false, cause: "failed", detail: "/home/x" })).toEqual({
      id: "host_adb_guard",
      state: "warning",
      hintKey: "diagnostics_hint_host_adb_guard_failed",
    });
    expect(
      classifyHostAdbGuard({ active: false, cause: "open", detail: "mptcp" })?.hintParams,
    ).toEqual({ routes: "mptcp" });
  });
});

test("a sweep during a restore leaves the new state alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "android-restore-"));
  tmps.push(root);
  let now = 1_000_000;
  let onStart: () => Promise<void> = async () => {};
  const state: AndroidState = new AndroidState({
    root,
    now: () => now,
    status: (id) => androidSessionStatus(store.get(id), service.isRestoring(id)),
    portFree: async () => true,
    find: async () => new Map(),
  });
  const { store, service, create } = setup({
    profile: "standard",
    over: {
      android: { toolchain: async () => READY, state, gradleRoCache: async () => null },
      worktree: {
        create: () => ({ worktreePath: "/wt/s", branch: "shepherd/s", isolated: true }),
        remove: () => {},
        gitCommonDir: () => "/wt/s/.git",
        ensureBaseRef: async () => {},
        branchExists: () => false,
        restoreExisting: () => {},
      } as any,
      herdr: {
        start: async (_n: string, cwd: string) => {
          await onStart();
          return { terminalId: "t", cwd, agent: "claude", agentStatus: "working" };
        },
        listAsync: async () => [],
        stop: async () => {},
        send: () => {},
        relabel: async () => {},
      } as any,
    },
  });
  const s = await create();
  store.archive(s.id);
  now += 60 * 60_000;
  let during = "";
  onStart = async () => {
    during = store.get(s.id)!.status;
    await state.sweep();
    expect(existsSync(join(root, s.id, "avd"))).toBe(true);
    expect(existsSync(join(root, s.id, "gradle"))).toBe(true);
  };
  expect(await service.restore(s.id)).not.toBeNull();
  expect(during).toBe("archived");
});
