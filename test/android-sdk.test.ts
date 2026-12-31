import { describe, expect, test } from "bun:test";
import {
  androidHoldReason,
  resolveAndroidToolchain,
  type AndroidHostDeps,
  type AndroidMembraneInputs,
  type AndroidMissing,
} from "../src/android-sdk";
import { buildMembraneFlags, type MembraneInputs } from "../src/sandbox";

const HOME = "/home/me";
const SDK = `${HOME}/Android/Sdk`;

/** A fake host: files (path → content), directories follow from them. */
function host(files: Record<string, string>, over: AndroidHostDeps = {}): AndroidHostDeps {
  const paths = Object.keys(files);
  const exists = (p: string) => p === HOME || paths.some((f) => f === p || f.startsWith(`${p}/`));
  const need = (p: string) => {
    if (!exists(p)) throw new Error(`ENOENT ${p}`);
  };
  return {
    env: {},
    home: HOME,
    arch: "x64",
    realpath: async (p) => (need(p), p),
    access: async (p) => need(p),
    readFile: async (p) => (need(p), files[p]!),
    readdir: async (p) => {
      need(p);
      const names = paths.filter((f) => f.startsWith(`${p}/`)).map((f) => f.slice(p.length + 1));
      return [...new Set(names.map((n) => n.split("/")[0]!))];
    },
    ...over,
  };
}

const sdkFiles = (root = SDK) => ({
  [`${root}/platforms/android-37/android.jar`]: "",
  [`${root}/build-tools/37.0.0/aapt2`]: "",
  [`${root}/platform-tools/adb`]: "",
  [`${root}/emulator/emulator`]: "",
  [`${root}/cmdline-tools/latest/bin/avdmanager`]: "",
  [`${root}/system-images/android-37/google_apis/x86_64/system.img`]: "",
});
const missingFor = (part: string) =>
  part.includes("cmdline-tools")
    ? "cmdlineTools"
    : part.includes("system-images")
      ? "systemImage"
      : "sdk";
const jdk = (dir: string, version: string) => ({
  [`${dir}/bin/javac`]: "",
  [`${dir}/release`]: `IMPLEMENTOR="x"\nJAVA_VERSION="${version}"\n`,
});
const kvm = { "/dev/kvm": "" };
const full = { ...sdkFiles(), ...jdk("/usr/lib/jvm/java-21-openjdk", "21.0.1"), ...kvm };

async function javaOf(files: Record<string, string>, env = {}) {
  const r = await resolveAndroidToolchain(host({ ...sdkFiles(), ...kvm, ...files }, { env }));
  return r.ok ? r.toolchain.javaHome : r.missing;
}

describe("resolveAndroidToolchain", () => {
  test("complete host", async () => {
    expect(await resolveAndroidToolchain(host(full))).toEqual({
      ok: true,
      toolchain: {
        sdkRoot: SDK,
        sdkReal: SDK,
        javaHome: "/usr/lib/jvm/java-21-openjdk",
        bindJava: false,
      },
    });
  });

  test("names everything that is missing", async () => {
    expect(await resolveAndroidToolchain(host({}))).toEqual({
      ok: false,
      missing: ["sdk", "cmdlineTools", "systemImage", "kvm", "jdk"],
    });
    expect(androidHoldReason(["kvm", "jdk"])).toContain("/dev/kvm; a JDK 17");
  });

  for (const part of Object.keys(sdkFiles())) {
    test(`SDK without ${part.slice(SDK.length + 1)} is missing`, async () => {
      const files: Record<string, string> = { ...full };
      delete files[part];
      expect(await resolveAndroidToolchain(host(files))).toEqual({
        ok: false,
        missing: [missingFor(part)],
      });
    });
  }

  test("a system image for another CPU doesn't count", async () => {
    expect(await resolveAndroidToolchain(host(full, { arch: "arm64" }))).toEqual({
      ok: false,
      missing: ["systemImage"],
    });
    expect(androidHoldReason(["cmdlineTools", "systemImage"])).toMatch(/avdmanager.*system image/);
  });

  test("no access to /dev/kvm is missing", async () => {
    const h = host(full);
    const denied = {
      ...h,
      access: async (p: string, mode: number) => {
        if (p === "/dev/kvm") throw new Error("EACCES");
        await h.access!(p, mode);
      },
    };
    expect(await resolveAndroidToolchain(denied)).toEqual({ ok: false, missing: ["kvm"] });
  });

  const noSdk: AndroidMissing[] = ["sdk", "cmdlineTools", "systemImage"];
  test("ANDROID_HOME wins; a root that covers $HOME is refused", async () => {
    const custom = { ...sdkFiles("/opt/sdk"), ...full };
    const r = await resolveAndroidToolchain(host(custom, { env: { ANDROID_HOME: "/opt/sdk" } }));
    expect(r.ok && r.toolchain.sdkRoot).toBe("/opt/sdk");
    for (const root of ["/", "/home", HOME, `${HOME}/`]) {
      const wide = await resolveAndroidToolchain(host(full, { env: { ANDROID_HOME: root } }));
      expect(wide).toEqual({ ok: false, missing: noSdk });
    }
    // The same through a symlink.
    const linked = host({ ...full, "/opt/link": "" }, { env: { ANDROID_HOME: "/opt/link" } });
    const real = linked.realpath!;
    linked.realpath = async (p) => (p === "/opt/link" ? HOME : real(p));
    expect(await resolveAndroidToolchain(linked)).toEqual({ ok: false, missing: noSdk });
  });

  test("JDK choice: 21, 17, 25, then the lowest other; never below 17 or without javac", async () => {
    const at = (n: string) => `/usr/lib/jvm/${n}`;
    const j27 = jdk(at("a27"), "27.0.1");
    const j26 = jdk(at("b26"), "26");
    const j25 = jdk(at("c25"), "25.0.2");
    const j17 = jdk(at("d17"), "17.0.9");
    expect(await javaOf({ ...j27, ...j26 })).toBe(at("b26"));
    expect(await javaOf({ ...j27, ...j26, ...j25 })).toBe(at("c25"));
    expect(await javaOf({ ...j27, ...j25, ...j17 })).toBe(at("d17"));
    expect(await javaOf({ ...j17, ...jdk(at("e21"), "21") })).toBe(at("e21"));
    expect(await javaOf(jdk(at("old"), "11.0.2"))).toEqual(["jdk"]);
    expect(await javaOf(jdk(at("eight"), "1.8.0_392"))).toEqual(["jdk"]);
    expect(await javaOf({ [`${at("jre")}/release`]: 'JAVA_VERSION="21"' })).toEqual(["jdk"]);
  });

  test("a usable JAVA_HOME wins, an unusable one falls back", async () => {
    const files = { ...jdk("/srv/jdk", "26"), ...jdk("/usr/lib/jvm/j21", "21") };
    const own = host({ ...sdkFiles(), ...kvm, ...files }, { env: { JAVA_HOME: "/srv/jdk" } });
    const r = await resolveAndroidToolchain(own);
    expect(r.ok && r.toolchain).toMatchObject({ javaHome: "/srv/jdk", bindJava: true });
    expect(await javaOf(files, { JAVA_HOME: "/nope" })).toBe("/usr/lib/jvm/j21");
  });

  test("mise JDKs are found and bound", async () => {
    const dir = `${HOME}/.local/share/mise/installs/java/21.0.2`;
    expect(await javaOf(jdk(dir, "21.0.2"))).toBe(dir);
  });
});

describe("membrane flags with android", () => {
  const state = `${HOME}/.shepherd/android/s1`;
  const android: AndroidMembraneInputs = {
    sdkRoot: SDK,
    sdkReal: "/data/sdk",
    javaHome: "/srv/jdk",
    bindJava: true,
    androidDir: `${state}/android`,
    avdDir: `${state}/avd`,
    gradleDir: `${state}/gradle`,
    gradleRoCache: `${HOME}/.shepherd/gradle-ro-cache/g1`,
    adbPort: 15037,
    emulatorPort: 5586,
  };
  const membrane = (over: Partial<MembraneInputs> = {}): MembraneInputs => ({
    worktreePath: "/repos/wt",
    gitCommonDir: "/repos/p/.git",
    isolated: true,
    repoPath: "/repos/p",
    claudeDir: `${HOME}/.claude`,
    home: HOME,
    nodeBinReal: "/usr/bin/node",
    ...over,
  });
  const build = (over: Partial<MembraneInputs> = {}) =>
    buildMembraneFlags(membrane(over), {
      exists: () => false,
      readdir: () => [],
      credentialMirror: () => null,
      env: {},
    });
  const at = (flags: string[], ...seq: string[]) => {
    const i = flags.findIndex((_, k) => seq.every((v, j) => flags[k + j] === v));
    expect(i, seq.join(" ")).toBeGreaterThanOrEqual(0);
    return i;
  };
  const env = (flags: string[], key: string) =>
    flags[flags.findIndex((v, i) => v === key && flags[i - 1] === "--setenv") + 1];

  test("absent or null changes nothing", () => {
    expect(build({ android: null })).toEqual(build());
    expect(build().join(" ")).not.toMatch(/kvm|ANDROID|GRADLE|JAVA/);
  });

  test("mounts come after the home tmpfs and /dev, before the worktree and the sealed root", () => {
    const f = build({ android });
    const mounts = [
      at(f, "--ro-bind", "/data/sdk", SDK),
      at(f, "--ro-bind", "/srv/jdk", "/srv/jdk"),
      at(f, "--dev-bind", "/dev/kvm", "/dev/kvm"),
      at(f, "--bind", android.androidDir, android.androidDir),
      at(f, "--bind", android.avdDir, android.avdDir),
      at(f, "--bind", android.gradleDir, android.gradleDir),
      at(f, "--symlink", android.androidDir, `${HOME}/.android`),
      at(f, "--ro-bind", android.gradleRoCache!, android.gradleRoCache!),
    ];
    const first = Math.min(...mounts);
    const last = Math.max(...mounts);
    expect(first).toBeGreaterThan(at(f, "--tmpfs", HOME));
    expect(first).toBeGreaterThan(at(f, "--dev", "/dev"));
    expect(last).toBeLessThan(at(f, "--bind", "/repos/wt", "/repos/wt"));
    expect(last).toBeLessThan(at(f, "--remount-ro", "/"));
  });

  test("/dev/kvm is the only host device, and the server-owned parent is never bound", () => {
    const f = build({ android });
    expect(f.filter((v) => v === "--dev-bind" || v === "--dev-bind-try")).toHaveLength(1);
    expect(f).not.toContain(state);
    expect(f).not.toContain(`${state}/meta.json`);
    expect(f).not.toContain(`${HOME}/.gradle`);
  });

  test("env follows --clearenv; PATH keeps Shepherd's entries first and beats /usr/bin", () => {
    const f = build({ android });
    expect(at(f, "--setenv", "ANDROID_HOME", SDK)).toBeGreaterThan(f.indexOf("--clearenv"));
    expect(env(f, "ANDROID_AVD_HOME")).toBe(android.avdDir);
    expect(env(f, "ANDROID_ADB_SERVER_PORT")).toBe("15037");
    expect(env(f, "ADB_LOCAL_TRANSPORT_MAX_PORT")).toBe("5553");
    expect(env(f, "SHEPHERD_ANDROID_EMULATOR_PORT")).toBe("5586");
    expect(env(f, "JAVA_HOME")).toBe("/srv/jdk");
    expect(env(f, "GRADLE_USER_HOME")).toBe(android.gradleDir);
    expect(env(f, "GRADLE_RO_DEP_CACHE")).toBe(android.gradleRoCache!);
    const path = env(f, "PATH")!.split(":");
    expect(path.indexOf("/srv/jdk/bin")).toBeGreaterThan(path.indexOf(`${HOME}/.local/bin`));
    expect(path.indexOf(`${SDK}/cmdline-tools/latest/bin`)).toBeLessThan(
      path.lastIndexOf("/usr/bin"),
    );
  });

  test("no seeded cache and a JDK under /usr need no flags", () => {
    const f = build({ android: { ...android, gradleRoCache: null, bindJava: false } });
    expect(f).not.toContain("GRADLE_RO_DEP_CACHE");
    expect(f).not.toContain("--ro-bind /srv/jdk");
    expect(f.filter((v) => v === "/srv/jdk")).toHaveLength(1); // JAVA_HOME only
  });
});
