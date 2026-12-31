/**
 * The host toolchain behind the per-repo Android SDK switch (`androidSdkEnabled`): where the SDK
 * and a JDK are, whether `/dev/kvm` is usable, and what a sandboxed session gets of them. Host
 * reads are injectable; nothing here writes.
 */
import { constants } from "node:fs";
import { access, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** SDK root: `ANDROID_HOME`, `ANDROID_SDK_ROOT`, else Android Studio's default location. */
export function androidSdkRoot(host: {
  platform: string;
  env: Record<string, string | undefined>;
  home: string;
}): string {
  const fallback = host.platform === "macos" ? "Library/Android/sdk" : "Android/Sdk";
  return host.env.ANDROID_HOME || host.env.ANDROID_SDK_ROOT || join(host.home, fallback);
}

const KVM_DEVICE = "/dev/kvm";

/** Lowest JDK the Android Gradle Plugin runs on. */
const MIN_JDK_MAJOR = 17;
/** Majors tried first: the LTS releases Gradle and the Android Gradle Plugin support longest. */
const PREFERRED_JDK_MAJORS = [21, 17, 25];

/** What the switch needs and the host lacks. */
export type AndroidMissing = "sdk" | "cmdlineTools" | "systemImage" | "kvm" | "jdk";

export interface AndroidToolchain {
  /** SDK path as the host names it; `sdkReal` is what gets bound there. */
  sdkRoot: string;
  sdkReal: string;
  javaHome: string;
  /** Whether `javaHome` needs a bind of its own (it is outside `/usr` and `/opt`). */
  bindJava: boolean;
}

export type AndroidReadiness =
  { ok: true; toolchain: AndroidToolchain } | { ok: false; missing: AndroidMissing[] };

export interface AndroidHostDeps {
  env?: Record<string, string | undefined>;
  home?: string;
  /** CPU architecture as in `process.arch`. */
  arch?: string;
  /** Entry names; rejects when the directory can't be read. */
  readdir?: (path: string) => Promise<string[]>;
  readFile?: (path: string) => Promise<string>;
  realpath?: (path: string) => Promise<string>;
  /** Rejects unless this user has `mode` on `path`. */
  access?: (path: string, mode: number) => Promise<void>;
}

type Host = Required<AndroidHostDeps>;

function hostDeps(deps: AndroidHostDeps): Host {
  return {
    env: deps.env ?? process.env,
    home: deps.home ?? homedir(),
    arch: deps.arch ?? process.arch,
    readdir: deps.readdir ?? ((p) => readdir(p)),
    readFile: deps.readFile ?? ((p) => readFile(p, "utf8")),
    realpath: deps.realpath ?? ((p) => realpath(p)),
    access: deps.access ?? ((p, mode) => access(p, mode)),
  };
}

const can = (host: Host, path: string, mode: number): Promise<boolean> =>
  host.access(path, mode).then(
    () => true,
    () => false, // missing or no permission: the caller reports it as missing
  );

const under = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** The real path of a directory that may be bound: never `/`, `$HOME` or an ancestor of `$HOME`,
 *  which would put the home back that the membrane hides. */
async function bindable(host: Host, path: string): Promise<string | null> {
  if (!path.startsWith("/")) return null;
  try {
    const real = await host.realpath(path);
    const home = await host.realpath(host.home);
    const covers = [path, real].some(
      (p) => p === "/" || under(home, p) || under(host.home, p.replace(/\/+$/, "")),
    );
    return covers ? null : real;
  } catch {
    return null; // missing: reported as such
  }
}

async function hasEntries(host: Host, path: string): Promise<boolean> {
  const names = await host.readdir(path).catch(() => []); // best-effort: unreadable counts as missing
  return names.some((n) => !n.startsWith("."));
}

/** Android's name for the CPU of an emulator image that KVM can run here. */
const IMAGE_ABI: Record<string, string> = { x64: "x86_64", arm64: "arm64-v8a" };

/** Whether `system-images/<api>/<tag>/<abi>` holds an image for this host's CPU. */
async function hasSystemImage(host: Host, sdk: string): Promise<boolean> {
  const abi = IMAGE_ABI[host.arch];
  if (!abi) return false;
  const list = async (dir: string) => {
    const names = await host.readdir(dir).catch(() => []); // best-effort: unreadable counts as missing
    return names.map((n) => join(dir, n));
  };
  const apis = await list(join(sdk, "system-images"));
  const tags = (await Promise.all(apis.map(list))).flat();
  const images = tags.map((tag) => can(host, join(tag, abi, "system.img"), constants.R_OK));
  return (await Promise.all(images)).includes(true);
}

/** The SDK and what it lacks. A session can't install anything into it, so everything needed to
 *  build an app and create an emulator must be there. */
async function findSdk(
  host: Host,
): Promise<{ root: { sdkRoot: string; sdkReal: string }; missing: AndroidMissing[] }> {
  // The membrane is Linux-only, so the Linux default location applies.
  const sdkRoot = androidSdkRoot({ platform: "linux", env: host.env, home: host.home });
  const sdkReal = await bindable(host, sdkRoot);
  if (sdkReal === null) {
    const root = { sdkRoot, sdkReal: sdkRoot };
    return { root, missing: ["sdk", "cmdlineTools", "systemImage"] };
  }
  const base = await Promise.all([
    hasEntries(host, join(sdkReal, "platforms")),
    hasEntries(host, join(sdkReal, "build-tools")),
    can(host, join(sdkReal, "platform-tools", "adb"), constants.X_OK),
    can(host, join(sdkReal, "emulator", "emulator"), constants.X_OK),
  ]);
  const avdmanager = join(sdkReal, "cmdline-tools", "latest", "bin", "avdmanager");
  const missing: AndroidMissing[] = [];
  if (!base.every(Boolean)) missing.push("sdk");
  if (!(await can(host, avdmanager, constants.X_OK))) missing.push("cmdlineTools");
  if (!(await hasSystemImage(host, sdkReal))) missing.push("systemImage");
  return { root: { sdkRoot, sdkReal }, missing };
}

interface Jdk {
  home: string;
  major: number;
  bind: boolean;
}

/** `dir` as a usable JDK (has `javac`, new enough), or null. */
async function inspectJdk(host: Host, dir: string): Promise<Jdk | null> {
  const real = await bindable(host, dir);
  if (real === null || !(await can(host, join(real, "bin", "javac"), constants.X_OK))) return null;
  const release = await host.readFile(join(real, "release")).catch(() => ""); // best-effort: no version, so not used
  const major = Number(/^JAVA_VERSION="?(\d+)/m.exec(release)?.[1] ?? 0);
  if (major < MIN_JDK_MAJOR) return null;
  return { home: real, major, bind: !under(real, "/usr") && !under(real, "/opt") };
}

const rank = (major: number) => {
  const i = PREFERRED_JDK_MAJORS.indexOf(major);
  return i === -1 ? PREFERRED_JDK_MAJORS.length + major : i;
};

/** The server's own `JAVA_HOME` when it is usable, else the best JDK in the usual places. */
async function findJdk(host: Host): Promise<Jdk | null> {
  const own = host.env.JAVA_HOME ? await inspectJdk(host, host.env.JAVA_HOME) : null;
  if (own) return own;
  const roots = ["/usr/lib/jvm", join(host.home, ".local/share/mise/installs/java")];
  const dirs = await Promise.all(
    roots.map(async (root) => {
      const names = await host.readdir(root).catch(() => []); // best-effort: no such place on this host
      return names.sort().map((n) => join(root, n));
    }),
  );
  const found = await Promise.all(dirs.flat().map((d) => inspectJdk(host, d)));
  const usable = found.filter((j): j is Jdk => j !== null);
  return usable.sort((a, b) => rank(a.major) - rank(b.major))[0] ?? null;
}

/** Everything the switch promises, or what is missing. */
export async function resolveAndroidToolchain(
  deps: AndroidHostDeps = {},
): Promise<AndroidReadiness> {
  const host = hostDeps(deps);
  const [sdk, jdk, kvm] = await Promise.all([
    findSdk(host),
    findJdk(host),
    can(host, KVM_DEVICE, constants.R_OK | constants.W_OK),
  ]);
  if (sdk.missing.length === 0 && jdk && kvm) {
    return { ok: true, toolchain: { ...sdk.root, javaHome: jdk.home, bindJava: jdk.bind } };
  }
  const missing: AndroidMissing[] = [...sdk.missing];
  if (!kvm) missing.push("kvm");
  if (!jdk) missing.push("jdk");
  return { ok: false, missing };
}

const MISSING_TEXT: Record<AndroidMissing, string> = {
  sdk: "an Android SDK with platforms, build-tools, platform-tools and emulator",
  cmdlineTools: "the SDK's cmdline-tools/latest (avdmanager)",
  systemImage: "an SDK system image for this host's CPU",
  kvm: "read/write access to /dev/kvm",
  jdk: "a JDK 17 or newer",
};

/** Why a spawn with the switch on is refused. */
export function androidHoldReason(missing: readonly AndroidMissing[]): string {
  return `Android SDK is on for this repo, but the host lacks: ${missing.map((m) => MISSING_TEXT[m]).join("; ")}.`;
}

/** The dependency cache generation `scripts/seed-gradle-ro-cache.sh` made current under `dir`, or
 *  null when there is none. Resolved, so a later seed doesn't change a running session's mount. */
export async function seededGradleCache(dir: string): Promise<string | null> {
  try {
    const current = await realpath(join(dir, "current"));
    if (dirname(current) !== (await realpath(dir))) return null;
    await access(join(current, "modules-2"));
    return current;
  } catch {
    return null; // not seeded: sessions download into their own cache
  }
}

// ── membrane ─────────────────────────────────────────────────────────────────

/** One session's share of the switch, resolved before the flags are built. */
export interface AndroidMembraneInputs extends AndroidToolchain {
  /** `~/.android` inside: adb key, emulator and Android Gradle Plugin settings. */
  androidDir: string;
  avdDir: string;
  gradleDir: string;
  /** Seeded dependency cache generation, or null. */
  gradleRoCache: string | null;
  adbPort: number;
  emulatorPort: number;
}

/** Mount flags. Must follow `--dev /dev` and `--tmpfs $HOME`, and precede the root seal. */
export function androidMountFlags(
  home: string,
  a: AndroidMembraneInputs | null | undefined,
): string[] {
  if (!a) return [];
  const rw = [a.androidDir, a.avdDir, a.gradleDir].flatMap((d) => ["--bind", d, d]);
  return [
    ...["--ro-bind", a.sdkReal, a.sdkRoot],
    ...(a.bindJava ? ["--ro-bind", a.javaHome, a.javaHome] : []),
    ...["--dev-bind", KVM_DEVICE, KVM_DEVICE],
    ...rw,
    // One directory for adb, the emulator and the Android Gradle Plugin, so they share one key.
    ...["--symlink", a.androidDir, `${home}/.android`],
    ...(a.gradleRoCache ? ["--ro-bind", a.gradleRoCache, a.gradleRoCache] : []),
  ];
}

/** PATH entries, ahead of `/usr/bin` so `java` is the JDK in `JAVA_HOME`. */
export function androidPathEntries(a: AndroidMembraneInputs | null | undefined): string[] {
  if (!a) return [];
  return [
    `${a.javaHome}/bin`,
    `${a.sdkRoot}/platform-tools`,
    `${a.sdkRoot}/emulator`,
    `${a.sdkRoot}/cmdline-tools/latest/bin`,
  ];
}

/** Below every port adb scans for emulators (5555–5585), so the session's own server scans none. */
const ADB_NO_SCAN_PORT = 5553;

/** `--setenv` flags. Must follow `--clearenv`. */
export function androidEnvFlags(a: AndroidMembraneInputs | null | undefined): string[] {
  if (!a) return [];
  const env: [string, string][] = [
    ["ANDROID_HOME", a.sdkRoot],
    ["ANDROID_SDK_ROOT", a.sdkRoot],
    ["ANDROID_AVD_HOME", a.avdDir],
    ["ANDROID_ADB_SERVER_PORT", String(a.adbPort)],
    ["ADB_LOCAL_TRANSPORT_MAX_PORT", String(ADB_NO_SCAN_PORT)],
    ["SHEPHERD_ANDROID_EMULATOR_PORT", String(a.emulatorPort)],
    ["JAVA_HOME", a.javaHome],
    ["GRADLE_USER_HOME", a.gradleDir],
    ...(a.gradleRoCache ? [["GRADLE_RO_DEP_CACHE", a.gradleRoCache] as [string, string]] : []),
  ];
  return env.flatMap(([k, v]) => ["--setenv", k, v]);
}
