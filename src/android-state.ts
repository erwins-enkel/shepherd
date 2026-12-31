/**
 * Per-session state behind the Android SDK switch: emulator (AVD) data, adb key and Gradle home on
 * disk, plus the session's port slot.
 *
 *   <root>/<sessionId>/meta.json   server bookkeeping
 *   <root>/<sessionId>/android     → `~/.android` in the membrane
 *   <root>/<sessionId>/avd
 *   <root>/<sessionId>/gradle
 *
 * The three directories are separate binds; their parent and `meta.json` are never mounted. An
 * agent can therefore put anything it likes INSIDE them but can't replace them, so every host-side
 * create and delete here works on server-owned path components only, and nothing inside is read.
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { findMembranes } from "./membrane-scan";
import { sleep } from "./async";

const ADB_PORT_BASE = 15037;
/** Emulator console port of slot 0; a slot takes this pair (console, adb). Above 5585, the last
 *  port an adb server scans for emulators, so no other adb server picks these up by itself. */
const EMULATOR_PORT_BASE = 5586;
/** The emulator accepts console ports up to 5680. */
const SLOTS = 48;
/** A session started less than this ago may not have mounted its directories yet. */
export const ANDROID_START_GRACE_MS = 2 * 60_000;
export const ANDROID_SWEEP_INTERVAL_MS = 60_000;
const TRASH_PREFIX = ".trash-";
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface AndroidSessionState {
  androidDir: string;
  avdDir: string;
  gradleDir: string;
  adbPort: number;
  emulatorPort: number;
}

interface Meta {
  slot: number;
  /** When the session last started (epoch ms). */
  startedAt: number;
}

export interface AndroidStateDeps {
  root: string;
  /** Asked again right before each removal. */
  status: (sessionId: string) => AndroidSessionStatus;
  find?: typeof findMembranes;
  portFree?: (port: number) => Promise<boolean>;
  now?: () => number;
  /** Ports no session may get as its adb server (the host's own adb server). */
  reservedPorts?: readonly number[];
}

/** `archived`: over for good. `unknown`: no row, which a session still being created hasn't got. */
export type AndroidSessionStatus = "live" | "archived" | "unknown";

/** A session's status from its row. One being restored counts as live: its agent starts while the
 *  row still says archived. */
export function androidSessionStatus(
  row: { status: string } | null | undefined,
  restoring: boolean,
): AndroidSessionStatus {
  if (!row) return "unknown";
  return row.status === "archived" && !restoring ? "archived" : "live";
}

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;

const slotPorts = (slot: number) => ({
  adbPort: ADB_PORT_BASE + slot,
  emulatorPort: EMULATOR_PORT_BASE + 2 * slot,
});

function defaultPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function isRealDir(path: string): Promise<boolean> {
  const st = await lstat(path).catch((err: unknown) => {
    if (errno(err) === "ENOENT") return null;
    throw err;
  });
  return st?.isDirectory() ?? false;
}

export class AndroidState {
  private readonly root: string;
  private readonly status: AndroidStateDeps["status"];
  private readonly find: typeof findMembranes;
  private readonly portFree: (port: number) => Promise<boolean>;
  private readonly now: () => number;
  private readonly reserved: ReadonlySet<number>;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(deps: AndroidStateDeps) {
    this.root = deps.root;
    this.status = deps.status;
    this.find = deps.find ?? findMembranes;
    this.portFree = deps.portFree ?? defaultPortFree;
    this.now = deps.now ?? Date.now;
    this.reserved = new Set(deps.reservedPorts);
  }

  /** One slot choice or removal decision at a time, so a start and a sweep never interleave. */
  private locked<T>(body: () => Promise<T>): Promise<T> {
    const next = this.tail.then(body, body);
    this.tail = next.catch(() => undefined); // best-effort: the caller of `next` gets the failure
    return next;
  }

  private parent(sessionId: string): string {
    if (!SESSION_ID_RE.test(sessionId)) throw new Error(`bad session id ${sessionId}`);
    return join(this.root, sessionId);
  }

  private async entries(): Promise<string[]> {
    return readdir(this.root).catch((err: unknown) => {
      if (errno(err) === "ENOENT") return [];
      throw err;
    });
  }

  private async meta(sessionId: string): Promise<Meta | null> {
    try {
      const m = JSON.parse(await readFile(join(this.parent(sessionId), "meta.json"), "utf8"));
      return Number.isInteger(m.slot) && m.slot >= 0 && m.slot < SLOTS ? (m as Meta) : null;
    } catch (err) {
      if (errno(err) === "ENOENT" || err instanceof SyntaxError) return null;
      throw err;
    }
  }

  /** The session's own slot again, else the lowest one no other session has and whose ports are
   *  free. A resumed session keeps its slot unprobed: its previous run may still be ending. */
  private async pickSlot(sessionId: string): Promise<number> {
    const own = await this.meta(sessionId);
    if (own) return own.slot;
    const others = (await this.entries()).filter((n) => SESSION_ID_RE.test(n));
    const taken = new Set(
      (await Promise.all(others.map((id) => this.meta(id)))).map((m) => m?.slot),
    );
    for (let slot = 0; slot < SLOTS; slot++) {
      if (taken.has(slot)) continue;
      const { adbPort, emulatorPort } = slotPorts(slot);
      if (this.reserved.has(adbPort)) continue;
      const free = await Promise.all([adbPort, emulatorPort, emulatorPort + 1].map(this.portFree));
      if (free.every(Boolean)) return slot;
    }
    throw new Error(`all ${SLOTS} emulator port slots are in use`);
  }

  /** Create (or reuse) the session's directories and slot, and mark it as starting. Throws when
   *  there is no free slot or a directory is not what this class made. */
  prepare(sessionId: string): Promise<AndroidSessionState> {
    return this.locked(async () => {
      const parent = this.parent(sessionId);
      const slot = await this.pickSlot(sessionId);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const tmp = join(parent, `meta.${randomUUID()}.tmp`);
      const meta: Meta = { slot, startedAt: this.now() };
      await writeFile(tmp, JSON.stringify(meta), { flag: "wx", mode: 0o600 });
      await rename(tmp, join(parent, "meta.json"));
      const dirs = {
        androidDir: join(parent, "android"),
        avdDir: join(parent, "avd"),
        gradleDir: join(parent, "gradle"),
      };
      for (const dir of Object.values(dirs)) {
        await mkdir(dir, { mode: 0o700 }).catch((err: unknown) => {
          if (errno(err) !== "EEXIST") throw err;
        });
        if (!(await isRealDir(dir))) throw new Error(`${dir} is not a directory`);
      }
      return { ...dirs, ...slotPorts(slot) };
    });
  }

  /** Sessions among `ids` whose membrane still runs. */
  private async running(ids: string[]): Promise<Set<string>> {
    const byMount = new Map(ids.map((id) => [join(this.parent(id), "android"), id]));
    const found = await this.find(new Set(byMount.keys()));
    return new Set([...found.keys()].map((mount) => byMount.get(mount)!));
  }

  /** Move a server-owned directory aside, then delete it. `rm` unlinks symlinks, never follows. */
  private async discard(dir: string): Promise<string | null> {
    if (!(await isRealDir(dir))) return null;
    const trash = join(this.root, `${TRASH_PREFIX}${randomUUID()}`);
    await rename(dir, trash);
    return trash;
  }

  /** Remove what is over, for sessions with no running membrane. */
  private async collect(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const running = await this.running(ids);
    for (const id of ids) {
      if (running.has(id)) continue;
      const trash = await this.locked(async () => {
        const state = this.status(id);
        const startedAt = (await this.meta(id))?.startedAt ?? 0;
        const starting = this.now() - startedAt < ANDROID_START_GRACE_MS;
        if (state !== "archived" && starting) return null;
        return this.discard(state === "live" ? join(this.parent(id), "avd") : this.parent(id));
      });
      if (trash) await rm(trash, { recursive: true, force: true });
    }
  }

  /**
   * Remove the state of archived and unknown sessions, and the AVDs of live ones whose membrane is
   * gone (a resume makes a new AVD). Rejects, having removed nothing, when running membranes can't
   * be listed.
   */
  async sweep(): Promise<void> {
    const names = await this.entries();
    await this.collect(names.filter((n) => SESSION_ID_RE.test(n)));
    // Left behind by a server that stopped between the move and the delete.
    for (const name of names.filter((n) => n.startsWith(TRASH_PREFIX)))
      await rm(join(this.root, name), { recursive: true, force: true });
  }

  /** For a session whose row says archived: remove its state once its membrane has ended, waiting
   *  up to `waitMs`. Whatever is left is the next sweep's. */
  async removeArchived(sessionId: string, waitMs = 10_000): Promise<void> {
    if (!(await isRealDir(this.parent(sessionId)))) return;
    const until = this.now() + waitMs;
    while ((await this.running([sessionId])).size > 0) {
      if (this.now() >= until) return;
      await sleep(250);
    }
    await this.collect([sessionId]);
  }
}
