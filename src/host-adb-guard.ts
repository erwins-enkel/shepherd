/**
 * Keeps sandboxed processes on the host network from reaching the host's adb server: a launcher
 * (scripts/host-adb-guard.pl) in front of `bwrap` that denies its ports. Egress-confined spawns
 * have a network of their own and don't get it.
 *
 * Whether the launcher works depends on the kernel, so {@link startHostAdbGuard} tests it once
 * against listeners of its own. Only when it closes every way in is it put in front of spawns;
 * otherwise they start without it and Diagnose says so.
 */
import { createServer, type AddressInfo, type Server } from "node:net";
import { join, resolve } from "node:path";
import { execFileAsync } from "./instrument";

const DEFAULT_ADB_PORT = 5037;
const SELF_TEST_TIMEOUT_MS = 20_000;

/** Why the guard is off: no `perl`, a kernel (or architecture) it can't work on, ways in it leaves
 *  open, or anything else. */
export type HostAdbGuardCause = "perl" | "kernel" | "open" | "failed";

/** `detail` is for the log: it may carry host paths. For `open` it lists the ways in. */
export type HostAdbGuardStatus =
  { active: true } | { active: false; cause: HostAdbGuardCause; detail: string };

/** `scripts/host-adb-guard.pl`, resolved like `egressRunnerPath()`: src/ → repo root. */
export function hostAdbGuardPath(): string {
  return join(resolve(import.meta.dir, ".."), "scripts", "host-adb-guard.pl");
}

/** Ports the host's own adb server uses. */
export function hostAdbPorts(env: Record<string, string | undefined> = process.env): number[] {
  const own = Number(env.ANDROID_ADB_SERVER_PORT);
  const valid = Number.isInteger(own) && own > 0 && own < 65536;
  return [...new Set([DEFAULT_ADB_PORT, ...(valid ? [own] : [])])];
}

function guardPrefix(ports: readonly number[]): string[] {
  return ["perl", hostAdbGuardPath(), ports.join(",")];
}

/** How many leading args of `argv` belong to the guard (0 without it). */
export function hostAdbGuardSkip(argv: readonly string[]): number {
  return argv[1] === hostAdbGuardPath() ? guardPrefix([]).length : 0;
}

async function listen(): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((ready, failed) => {
    server.once("error", failed);
    server.listen(0, "127.0.0.1", ready);
  });
  return { server, port: (server.address() as AddressInfo).port };
}

function selfTestFailure(err: Error & { stderr?: string; code?: unknown }): HostAdbGuardStatus {
  const detail = err.stderr?.trim() || err.message;
  if (err.code === "ENOENT") return { active: false, cause: "perl", detail };
  const kernel = /no Landlock network rules|unsupported architecture/.test(detail);
  return { active: false, cause: kernel ? "kernel" : "failed", detail };
}

/** Run the launcher's own check behind the launcher and `bwrap`, against two listeners made here.
 *  Never touches an adb server. */
export async function testHostAdbGuard(): Promise<HostAdbGuardStatus> {
  const [denied, allowed] = await Promise.all([listen(), listen()]);
  try {
    const [command, ...args] = [
      ...guardPrefix([denied.port]),
      ...["bwrap", "--dev-bind", "/", "/", "--"],
      ...["perl", hostAdbGuardPath(), "--check", String(denied.port), String(allowed.port)],
    ];
    const { stdout } = await execFileAsync(command!, args, { timeout: SELF_TEST_TIMEOUT_MS });
    const open = stdout.split("\n").filter(Boolean);
    return open.length === 0
      ? { active: true }
      : { active: false, cause: "open", detail: open.join(", ") };
  } catch (err) {
    return selfTestFailure(err as Error & { stderr?: string; code?: unknown });
  } finally {
    denied.server.close();
    allowed.server.close();
  }
}

let status: Promise<HostAdbGuardStatus> | null = null;

/** Test the guard and use it from now on where it works. Called once at server start; without it
 *  (tests) no spawn gets the guard. */
export function startHostAdbGuard(
  test: () => Promise<HostAdbGuardStatus> = testHostAdbGuard,
): void {
  status = test().then((s) => {
    if (!s.active) console.warn(`[host-adb-guard] off (${s.cause}): ${s.detail}`);
    return s;
  });
}

/** The self-test's result, or null when it never ran. */
export function hostAdbGuardStatus(): Promise<HostAdbGuardStatus | null> {
  return status ?? Promise.resolve(null);
}

/** What goes in front of `bwrap` for a spawn on the host network; empty where the guard is off. */
export async function hostAdbGuardPrefix(): Promise<string[]> {
  return (await status)?.active ? guardPrefix(hostAdbPorts()) : [];
}

/** {@link hostAdbGuardPrefix} for a spawn that is sandboxed (`wrapped`) and has no network of its
 *  own (`egressConfined`); empty for any other. */
export async function hostNetworkGuard(
  wrapped: boolean,
  egressConfined: boolean,
): Promise<string[]> {
  return wrapped && !egressConfined ? hostAdbGuardPrefix() : [];
}
