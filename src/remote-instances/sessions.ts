/**
 * Session mirror (issue #2762): the sessions running on each connected machine, held here as
 * read-only REFERENCES keyed by (machine instance ID, session ID). They never enter the
 * SessionStore, so `store.list()` — and with it every poller, reaper, autopilot, drain, critic and
 * plan-gate loop — never sees them; and their frames go out through this class's own listener set,
 * never through the server's EventHub, so no server-side subscriber reacts to them either. Only the
 * `/events` socket handler, `GET /api/sessions`, the `/pty/:id` bridge (#2764) and the forwarded
 * session actions (`route`/`machines`, #2765 — see `forward.ts`) read from here.
 *
 * Per machine: open `/events?host=local` with the stored token, then take a snapshot of
 * `GET /api/sessions?host=local` and replay the frames that arrived while it was in flight.
 * Its PR state (#3055) comes the same way: `GET /api/git` alongside the snapshot, `session:git`
 * frames after it. Each reference carries its own as `git`, so the herd can place it in the
 * lifecycle group it belongs to; it never enters this server's PR cache. Its project comes from the
 * machine's probe (`RemoteInstanceService.repoProjects`): a reference whose checkout the machine's
 * repo index knows carries that slug as `remoteSlug` and, when the machine names it, the origin's
 * host as `remoteHost` (both from one probe row), so a repo filter here can match it by project.
 * `host=local` asks the machine for its OWN sessions only — never the references it mirrors from
 * elsewhere — so two machines connected to each other neither loop nor duplicate; anything that
 * still carries a `host` is dropped here as well.
 *
 * The lifecycle follows the machine's probe (`RemoteInstanceService.onChange`): a connected probe
 * opens the socket or re-snapshots a live one (so drift heals every round), any other result closes
 * it. A lost connection keeps the references, marked `disconnected` with the time of the loss — a
 * connection error is not an end. Reconnecting always goes through a probe first, so a URL that
 * now answers as a different instance can never be mirrored under this one's ID.
 *
 * Epics: the machine's drain status (`GET /api/drain`) names the epic each repo's drain leads; each
 * one is read with `GET /api/epic` in the same snapshot round, and `drain:status` / `epic:update`
 * frames keep them current (`epics.ts`). They go out as `remote:epics`, one machine's whole set,
 * only to dashboards — so the herd can group a machine's epic children under their epic.
 *
 * Terminals (#2764): `openTerminal` bridges a caller's `/pty/:id` socket to the session's machine
 * (`terminal.ts`), but only while that machine's link is live — a reference shown as disconnected
 * has no terminal, and a link that drops or a machine that is removed ends its open terminals. The
 * machine's own `terminal:owners` frames ride the same `/events` socket and are relayed, so a
 * parked client here names the device that took the terminal over, wherever it is.
 *
 * The token goes into the `Authorization` header of the socket upgrades and the snapshot request,
 * and nowhere else: not into a URL, a frame or a log line. Next to it both carry this Shepherd's own
 * ID and name (#3056), so the machine can show who mirrors it; it never takes them as proof of
 * anything (`incoming.ts`).
 */
import { BATTERY_PAUSE_EVENT } from "../battery-pause-notice";
import type { SessionStore } from "../store";
import {
  type FetchLike,
  getRemoteJson,
  isRecord,
  type RemoteProject,
  type RemoteTarget,
  UUID_RE,
} from "./client";
import { activeParents, asDrain, asEpic, type RemoteDrain, type RemoteEpicRow } from "./epics";
import { mirrorIdentityHeaders } from "./identity";
import type { RemoteInstanceService, RemoteInstanceSummary } from "./service";
import {
  type OpenTerminalSocket,
  RemoteTerminalBridge,
  type TerminalAttach,
  type TerminalSink,
} from "./terminal";

/** Relayed frames the clients keep beside the session rows, never in them. */
const SIDE_MAP_EVENTS: ReadonlySet<string> = new Set([
  "session:activity",
  "session:review-feedback",
  "session:gh-permission-request",
  "session:shared-repo-request",
]);

/** Events that replace one list field of the session; a frame without a list only relays. */
const LIST_EVENTS: Partial<Record<string, string>> = {
  "session:gh-grants": "ghGrants",
  "session:shared-repo-grants": "sharedRepoGrants",
  "session:artifacts": "artifacts",
};

/** Backoff for re-probing a machine whose socket dropped; the regular 60 s round takes over after. */
const RECHECK_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];

/** A session exactly as its machine reported it (that machine's own Session JSON). */
type RemoteRow = Record<string, unknown> & { id: string };

export interface SessionHost {
  instanceId: string;
  name: string;
  platform: string;
}

export interface SessionConnection {
  state: "connected" | "disconnected";
  /** When this state began; for `disconnected` it is when the shown data was last current. */
  since: number;
  /** Set only while `disconnected` because the machine's Mac app paused it on battery. */
  reason?: "battery_pause";
  /** When that battery pause was announced, on this clock. */
  batteryPauseSince?: number;
}

/** A session's PR state exactly as its machine reported it (that machine's own GitState JSON). */
type RemoteGit = Record<string, unknown>;

/** `git` is present when the machine reported PR state for the session, `remoteSlug` when its
 *  repo index names the project of the session's checkout, `remoteHost` when it also names that
 *  project's host. */
export type MirroredSession = RemoteRow & {
  host: SessionHost;
  connection: SessionConnection;
  git?: RemoteGit;
  remoteSlug?: string;
  remoteHost?: string;
};

/** An epic a connected machine leads, as that machine reported it, with the drain status of its
 *  repo there, its machine and the connection state. `remoteSlug`/`remoteHost` as for a session. */
export type MirroredEpic = RemoteEpicRow & {
  drain: RemoteDrain;
  host: SessionHost;
  connection: SessionConnection;
  remoteSlug?: string;
  remoteHost?: string;
};

/** A repo's led epic on a machine; `epic` null until it has been read. */
interface HeldEpic {
  parent: number;
  drain: RemoteDrain;
  epic: RemoteEpicRow | null;
}

/** Who holds a session's terminal on its machine, as that machine reports it. */
export interface TerminalClient {
  kind: string;
  platform: string;
}

/** A machine, and where to reach it while its link is live (`target` null otherwise). */
export interface MachineRoute {
  host: SessionHost;
  target: RemoteTarget | null;
  connection?: SessionConnection;
}

/** A bridged terminal, as the `/pty/:id` socket handler drives it. */
export type RemoteTerminal = Pick<RemoteTerminalBridge, "write" | "close">;

type Listener = (event: string, data: unknown) => void;

interface SocketHandlers {
  open(): void;
  message(data: unknown): void;
  close(event?: Pick<CloseEvent, "code" | "reason">): void;
}

/** Opens the live channel to a machine. The default is Bun's WebSocket client. */
export type OpenSocket = (
  url: string,
  headers: Record<string, string>,
  on: SocketHandlers,
) => { close(): void };

type Store = Pick<SessionStore, "getRemoteInstance">;

/** A machine's frame handed on as it came: `data` is untrusted, the receiver validates it. */
export type MachineEventHandler = (instanceId: string, event: string, data: unknown) => void;

/** The machine-level frames a settings source (#3967) cares about. Only these leave the mirror
 *  for `onMachineEvent`; they describe the machine's own settings, not its sessions, so they are
 *  never passed to the dashboards that subscribe here. */
const MACHINE_EVENTS: ReadonlySet<string> = new Set(["project-icons:update", "steers:update"]);
type Instances = Pick<
  RemoteInstanceService,
  "list" | "check" | "repoProjects" | "noteBatteryPause" | "noteTrustLoss"
>;

interface Link {
  publishedSessions?: string;
  /** The last `remote:epics` sent for this machine; "[]" until it had one. */
  publishedEpics: string;
  /** Repo path → the epic its drain leads there. */
  epics: Map<string, HeldEpic>;
  instanceId: string;
  host: SessionHost;
  sessions: Map<string, RemoteRow>;
  /** The machine's PR state per session ID, from its `GET /api/git` and `session:git` frames. */
  git: Map<string, RemoteGit>;
  /** The machine's checkout paths → project (slug + host), from its last successful probe. */
  repoProjects: ReadonlyMap<string, RemoteProject>;
  /** null until the socket first opened — a machine never synced has no references to show. */
  connection: SessionConnection | null;
  /** Identifies the current socket; callbacks from an older one are ignored. */
  socketToken: object | null;
  socket: { close(): void } | null;
  open: boolean;
  /** Frames received while a snapshot request is in flight, replayed on top of it. */
  buffer: [string, unknown][] | null;
  /** The machine's current terminal owners; empty while the socket is not live. */
  owners: Record<string, TerminalClient>;
  /** Terminals bridged to this machine right now. */
  terminals: Set<RemoteTerminalBridge>;
  attempt: number;
  retry: ReturnType<typeof setTimeout> | null;
}

/** Bun's client takes `headers` (absent from the DOM typings) and sends no `Origin`, which the
 *  target's origin check admits as a non-browser client — its auth gate applies unchanged. */
const openWebSocket: OpenSocket = (url, headers, on) => {
  const ws = new WebSocket(url, { headers } as never);
  ws.onopen = () => on.open();
  ws.onmessage = (ev) => on.message(ev.data);
  ws.onclose = (event) => on.close(event);
  ws.onerror = () => on.close();
  return ws;
};

/** The project fields a reference carries, both from the same repo-index entry: `remoteSlug`,
 *  plus `remoteHost` when the probe named one. */
function projectFields(project: RemoteProject | undefined): {
  remoteSlug?: string;
  remoteHost?: string;
} {
  if (!project) return {};
  return project.host
    ? { remoteSlug: project.slug, remoteHost: project.host }
    : { remoteSlug: project.slug };
}

/** A machine's own session: a record with a UUID as its ID and no `host` (a `host` means it is
 *  itself a mirrored reference, which is never passed on). Every Shepherd mints session IDs with
 *  `randomUUID`; anything else is refused, so a machine can never report an ID that reads as one of
 *  this server's literal routes under `/api/sessions/` (`clear-merged`, `done`, `archived`, #2765). */
function asRow(value: unknown): RemoteRow | null {
  if (!isRecord(value) || typeof value.id !== "string" || "host" in value) return null;
  return UUID_RE.test(value.id) ? (value as RemoteRow) : null;
}

function parseSnapshot(body: unknown): RemoteRow[] | null {
  if (!Array.isArray(body)) return null;
  return body.flatMap((entry: unknown) => {
    const row = asRow(entry);
    return row ? [row] : [];
  });
}

/** A `GET /api/git` answer: session ID → GitState record. Anything else is no PR state at all. */
function parseGitSnapshot(body: unknown): Map<string, RemoteGit> {
  if (!isRecord(body)) return new Map();
  return new Map(
    Object.entries(body).filter((entry): entry is [string, RemoteGit] => {
      return UUID_RE.test(entry[0]) && isRecord(entry[1]);
    }),
  );
}

function parseFrame(raw: unknown): { event: string; data: unknown } | null {
  if (typeof raw !== "string") return null;
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    return null;
  }
  return isRecord(frame) && typeof frame.event === "string"
    ? { event: frame.event, data: frame.data }
    : null;
}

/** A `terminal:owners` payload: session ID → client. Only string kind/platform pass through. */
function parseOwners(data: unknown): Record<string, TerminalClient> {
  if (!isRecord(data) || !isRecord(data.owners)) return {};
  const owners: Record<string, TerminalClient> = {};
  for (const [id, client] of Object.entries(data.owners)) {
    if (isRecord(client) && typeof client.kind === "string" && typeof client.platform === "string")
      owners[id] = { kind: client.kind, platform: client.platform };
  }
  return owners;
}

/** Display names that are unique across machines: a name two machines share gets the first four
 *  characters of each one's instance ID, so "MacBook · TASK-07" can never mean two sessions. */
export function hostNames(
  machines: Pick<RemoteInstanceSummary, "instanceId" | "name">[],
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const { name } of machines) counts.set(name, (counts.get(name) ?? 0) + 1);
  return new Map(
    machines.map(({ instanceId, name }) => [
      instanceId,
      counts.get(name)! > 1 ? `${name} (${instanceId.slice(0, 4)})` : name,
    ]),
  );
}

export class RemoteSessionMirror {
  private readonly links = new Map<string, Link>();
  private readonly listeners = new Set<Listener>();
  private readonly store: Store;
  private readonly instances: Instances;
  private readonly fetch: FetchLike | undefined;
  private readonly openSocket: OpenSocket;
  private readonly openTerminalSocket: OpenTerminalSocket | undefined;
  private readonly now: () => number;
  private readonly recheckDelays: number[];
  private readonly self: (() => { instanceId: string; name: string }) | undefined;
  private readonly onMachineEvent: MachineEventHandler | undefined;

  constructor(deps: {
    store: Store;
    instances: Instances;
    /** This Shepherd's own ID and name, sent to each machine it mirrors (#3056). Absent: nothing
     *  is sent, as from a Shepherd that predates it. */
    self?: () => { instanceId: string; name: string };
    fetch?: FetchLike;
    openSocket?: OpenSocket;
    openTerminalSocket?: OpenTerminalSocket;
    now?: () => number;
    recheckDelaysMs?: number[];
    /** Receives the machine's own settings frames (`MACHINE_EVENTS`) — how a settings source's
     *  edits reach this Shepherd live (#3967). Never relayed to dashboards. */
    onMachineEvent?: MachineEventHandler;
  }) {
    this.store = deps.store;
    this.instances = deps.instances;
    this.self = deps.self;
    this.onMachineEvent = deps.onMachineEvent;
    this.fetch = deps.fetch;
    this.openSocket = deps.openSocket ?? openWebSocket;
    this.openTerminalSocket = deps.openTerminalSocket;
    this.now = deps.now ?? Date.now;
    this.recheckDelays = deps.recheckDelaysMs ?? RECHECK_DELAYS_MS;
  }

  /** Every mirrored session, annotated with its machine and the connection state. */
  list(): MirroredSession[] {
    return [...this.links.values()].flatMap((link) => this.refs(link));
  }

  /** Every epic a connected machine leads, annotated like `list()`. */
  epics(): MirroredEpic[] {
    return [...this.links.values()].flatMap((link) => this.epicRefs(link));
  }

  /** Receives relayed `session:*` frames (annotated), `remote:sessions` / `remote:epics` replacements and
   *  `terminal:owners` (the machines' merged owners) whenever a machine's owners change. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** True when `sessionId` is a mirrored session (connected or not). */
  has(sessionId: string): boolean {
    return this.linkOf(sessionId) !== undefined;
  }

  /** The held reference for `sessionId`, annotated like `list()`; undefined for one no machine
   *  has reported. */
  session(sessionId: string): MirroredSession | undefined {
    const link = this.linkOf(sessionId);
    const row = link?.sessions.get(sessionId);
    return link?.connection && row ? this.annotate(link, row) : undefined;
  }

  /**
   * Where an action on a mirrored session goes (#2765): its machine, and the machine's address and
   * token while the link is live. `target` is null while the machine is disconnected — nothing is
   * sent then. Null for a session no machine reports — and for one that more than one machine
   * reports (a cloned or misbehaving machine), so an action never lands on the wrong one.
   */
  route(sessionId: string): MachineRoute | null {
    const links = [...this.links.values()].filter((link) => link.sessions.has(sessionId));
    return links.length === 1 ? this.routeOf(links[0]!) : null;
  }

  /** Every machine that has reported its sessions at least once — the collective actions' reach. */
  machines(): MachineRoute[] {
    return [...this.links.values()].filter((link) => link.connection).map((l) => this.routeOf(l));
  }

  /** A forwarded answer can beat session:new. Register its route now without replacing a newer
   * socket snapshot for an already-known ID — but only for the session the request was forwarded
   * for (#3338): any other ID the machine answers with waits for its own session:new, so a peer
   * cannot plant routes for IDs it was never asked about. The normal mirror remains the authority. */
  acceptSession(
    instanceId: string,
    session: RemoteRow,
    forwardedId: string,
  ): MirroredSession | undefined {
    const link = this.links.get(instanceId);
    if (!link?.connection) return undefined;
    if (session.id === forwardedId && !link.sessions.has(session.id) && UUID_RE.test(session.id)) {
      link.sessions.set(session.id, session);
      this.publish(link);
    }
    return this.annotate(link, session);
  }

  /** Every live machine's terminal owners, by session ID (session IDs are global UUIDs). */
  terminalOwners(): Record<string, TerminalClient> {
    return Object.assign({}, ...[...this.links.values()].map((link) => link.owners));
  }

  /**
   * Bridge a caller's `/pty/:id` socket to the session's machine. Only a live link has a target:
   * otherwise (unknown session, machine disconnected) the caller is closed as unreachable at once.
   */
  openTerminal(sessionId: string, sink: TerminalSink, attach: TerminalAttach): RemoteTerminal {
    const link = this.linkOf(sessionId);
    const row = link?.open ? this.store.getRemoteInstance(link.instanceId) : null;
    const bridge: RemoteTerminalBridge = new RemoteTerminalBridge(row, sessionId, sink, attach, {
      openSocket: this.openTerminalSocket,
      onDone: () => link?.terminals.delete(bridge),
    });
    // Tracked before open: a bridge without a target ends inside open() and untracks itself.
    link?.terminals.add(bridge);
    bridge.open();
    return bridge;
  }

  /** Follow a machine's current state — called after each of its probes, renames and removal. */
  sync(instanceId: string): void {
    const machines = this.instances.list();
    const machine = machines.find((m) => m.instanceId === instanceId);
    if (!machine) return this.drop(instanceId);
    const link = this.link(machine, hostNames(machines).get(instanceId)!);
    if (machine.status === "connected") this.ensureLive(link);
    else if (machine.status !== "checking")
      this.disconnect(link, machine.batteryPauseSince ?? null);
  }

  stop(): void {
    for (const instanceId of [...this.links.keys()]) this.drop(instanceId, false);
  }

  private link(machine: RemoteInstanceSummary, name: string): Link {
    let link = this.links.get(machine.instanceId);
    if (!link) {
      link = {
        instanceId: machine.instanceId,
        host: { instanceId: machine.instanceId, name, platform: "unknown" },
        sessions: new Map(),
        git: new Map(),
        epics: new Map(),
        publishedEpics: "[]",
        repoProjects: new Map(),
        connection: null,
        socketToken: null,
        socket: null,
        open: false,
        buffer: null,
        attempt: 0,
        retry: null,
        owners: {},
        terminals: new Set(),
      };
      this.links.set(machine.instanceId, link);
    }
    link.host = {
      instanceId: machine.instanceId,
      name,
      platform: machine.info?.platform ?? link.host.platform,
    };
    link.repoProjects = this.instances.repoProjects(machine.instanceId);
    return link;
  }

  private ensureLive(link: Link): void {
    if (!link.socket) this.connect(link);
    else if (link.open) void this.refresh(link);
  }

  private connect(link: Link): void {
    const row = this.store.getRemoteInstance(link.instanceId);
    if (!row) return;
    const token = {};
    link.socketToken = token;
    const current = () => link.socketToken === token;
    link.socket = this.openSocket(
      `${row.url.replace(/^http/, "ws")}/events?host=local`,
      { ...this.identityHeaders(), authorization: `Bearer ${row.token}` },
      {
        open: () => {
          if (!current()) return;
          link.open = true;
          link.attempt = 0;
          if (link.connection?.state !== "connected") {
            link.connection = { state: "connected", since: this.now() };
          }
          void this.refresh(link);
        },
        message: (raw) => {
          if (current() && link.open) this.receive(link, raw);
        },
        close: (event) => {
          if (!current()) return;
          if (event?.code === 1008 && event.reason === "authorization changed") {
            this.instances.noteTrustLoss(row, { status: "unauthorized", reason: "token_rejected" });
          }
          if (current()) this.disconnect(link);
        },
      },
    );
  }

  /** Replace the machine's sessions (and their PR state) with a fresh snapshot, then replay what
   *  arrived meanwhile. A PR state the machine cannot answer leaves its sessions without one —
   *  they still show, in the group their status implies — and is not a lost connection. */
  private async refresh(link: Link): Promise<void> {
    const row = this.store.getRemoteInstance(link.instanceId);
    if (link.buffer || !row) return;
    const token = link.socketToken;
    link.buffer = [];
    const [res, gitRes, epics] = await Promise.all([
      getRemoteJson(row, "/api/sessions?host=local", {
        fetch: this.fetch,
        headers: this.identityHeaders(),
      }).then((answer) => {
        // A refusal applies to the HTTP credential even if its socket closed in the meantime.
        if (!answer.ok && answer.failure.status === "unauthorized") {
          this.instances.noteTrustLoss(row, answer.failure);
        }
        return answer;
      }),
      getRemoteJson(row, "/api/git", { fetch: this.fetch }),
      this.fetchEpics(link, row),
    ]);
    const buffered = link.buffer;
    link.buffer = null;
    if (this.links.get(link.instanceId) !== link) return;
    if (link.socketToken !== token) {
      // The socket was replaced while this request was out: the new one's snapshot was skipped
      // as a duplicate, so take it now.
      if (link.open) void this.refresh(link);
      return;
    }
    const sessions = res.ok ? parseSnapshot(res.body) : null;
    if (!sessions) {
      console.warn(
        `[remote-sessions] ${link.host.name}: snapshot failed (${res.ok ? "bad_response" : res.failure.reason})`,
      );
      return this.disconnect(link);
    }
    if (!gitRes.ok) {
      console.warn(
        `[remote-sessions] ${link.host.name}: PR state failed (${gitRes.failure.reason})`,
      );
    }
    link.sessions = new Map(sessions.map((s) => [s.id, s]));
    link.git = gitRes.ok ? parseGitSnapshot(gitRes.body) : new Map();
    link.epics = epics;
    for (const [event, data] of buffered) this.apply(link, event, data);
    this.publish(link);
    this.publishEpics(link);
  }

  /** The epics the machine's drains lead, each read in full. A drain status the machine cannot
   *  answer (an older release, a failure) leaves it without epics — its sessions still show. An
   *  epic that cannot be read keeps the copy held for the same parent, if any. */
  private async fetchEpics(link: Link, row: RemoteTarget): Promise<Map<string, HeldEpic>> {
    const res = await getRemoteJson(row, "/api/drain", { fetch: this.fetch });
    if (!res.ok) {
      console.warn(
        `[remote-sessions] ${link.host.name}: drain status failed (${res.failure.reason})`,
      );
      return new Map();
    }
    const active = activeParents(res.body);
    const entries = await Promise.all(
      [...active].map(async ([repoPath, { parent, drain }]) => {
        const held = link.epics.get(repoPath);
        const epic =
          (await this.fetchEpic(row, repoPath, parent)) ??
          (held?.parent === parent ? held.epic : null);
        return [repoPath, { parent, drain, epic }] as const;
      }),
    );
    return new Map(entries);
  }

  private async fetchEpic(
    row: RemoteTarget,
    repoPath: string,
    parent: number,
  ): Promise<RemoteEpicRow | null> {
    const path = `/api/epic?repo=${encodeURIComponent(repoPath)}&parent=${parent}`;
    const res = await getRemoteJson(row, path, { fetch: this.fetch });
    const epic = res.ok ? asEpic(res.body) : null;
    return epic?.repoPath === repoPath && epic.parentIssueNumber === parent ? epic : null;
  }

  /** A frame replayed after a snapshot: session frames patch the sessions, the others the epics. */
  private apply(link: Link, event: string, data: unknown): void {
    if (event.startsWith("session:")) this.patch(link, event, data as RemoteRow);
    else this.patchEpics(link, event, data);
  }

  /** A `drain:status` starts, changes or ends the epic its repo leads (a newly led one is read
   *  at once); an `epic:update` replaces a held epic when its repo leads exactly that one. */
  private patchEpics(link: Link, event: string, data: unknown): void {
    if (event === "epic:update") {
      const epic = asEpic(data);
      const held = epic && link.epics.get(epic.repoPath);
      if (held && held.parent === epic.parentIssueNumber) held.epic = epic;
      return;
    }
    const status = asDrain(data);
    if (!status) return;
    const repoPath = status.drain.repoPath;
    if (status.parent == null) {
      link.epics.delete(repoPath);
      return;
    }
    const held = link.epics.get(repoPath);
    if (held?.parent === status.parent) {
      held.drain = status.drain;
      return;
    }
    const entry: HeldEpic = { parent: status.parent, drain: status.drain, epic: null };
    link.epics.set(repoPath, entry);
    void this.readEpic(link, repoPath, entry);
  }

  /** Read a newly led epic; dropped if the link or the repo's led epic changed meanwhile. */
  private async readEpic(link: Link, repoPath: string, entry: HeldEpic): Promise<void> {
    const row = this.store.getRemoteInstance(link.instanceId);
    if (!row) return;
    const epic = await this.fetchEpic(row, repoPath, entry.parent);
    if (!epic || this.links.get(link.instanceId) !== link || link.epics.get(repoPath) !== entry)
      return;
    entry.epic = epic;
    this.publishEpics(link);
  }

  private receive(link: Link, raw: unknown): void {
    const frame = parseFrame(raw);
    if (!frame) return;
    // Its Mac app is about to suspend it on battery: the probe would only see a timeout.
    if (frame.event === BATTERY_PAUSE_EVENT)
      return this.instances.noteBatteryPause(link.instanceId);
    if (MACHINE_EVENTS.has(frame.event))
      return this.onMachineEvent?.(link.instanceId, frame.event, frame.data);
    if (frame.event === "terminal:owners") {
      // Always the machine's full current map, so it never needs the snapshot buffer.
      link.owners = parseOwners(frame.data);
      return this.emitOwners();
    }
    if (
      frame.event === "queue:update" &&
      isRecord(frame.data) &&
      typeof frame.data.sessionId === "string" &&
      link.sessions.has(frame.data.sessionId)
    ) {
      this.emit(frame.event, this.annotate(link, { ...frame.data, id: frame.data.sessionId }));
      return;
    }
    if (frame.event === "drain:status" || frame.event === "epic:update")
      return this.receiveEpicFrame(link, frame.event, frame.data);
    if (frame.event === "session:attention-changed")
      return this.receiveAttentionChange(link, frame.data);
    const data = frame.event.startsWith("session:") ? asRow(frame.data) : null;
    if (!data) return;
    if (link.buffer) link.buffer.push([frame.event, data]);
    else this.patch(link, frame.event, data);
    // A relayed row change can make the clients differ from the last full snapshot. Its next
    // replacement must correct that even if the machine returns the old full snapshot again.
    // Activity and review feedback live in separate client maps and never change the rows.
    if (!SIDE_MAP_EVENTS.has(frame.event)) link.publishedSessions = undefined;
    this.emit(frame.event, this.annotate(link, data));
  }

  private receiveAttentionChange(link: Link, data: unknown): void {
    const row = asRow(data);
    if (row && link.sessions.has(row.id)) this.emit("session:attention-changed", { id: row.id });
  }

  /** A `drain:status` / `epic:update` frame: buffered during a snapshot, else applied at once. */
  private receiveEpicFrame(link: Link, event: string, data: unknown): void {
    if (link.buffer) return void link.buffer.push([event, data]);
    this.patchEpics(link, event, data);
    this.publishEpics(link);
  }

  /** Keep the held copy current for what `GET /api/sessions` serves. Other frames only relay; the
   *  next snapshot (every probe round) carries their effect. */
  private patch(link: Link, event: string, data: RemoteRow): void {
    switch (event) {
      case "session:new":
        link.sessions.set(data.id, data);
        return;
      case "session:archived":
        link.sessions.delete(data.id);
        link.git.delete(data.id);
        return;
      case "session:git":
        if (isRecord(data.git)) link.git.set(data.id, data.git);
        return;
    }
    const current = link.sessions.get(data.id);
    if (!current) return;
    const listField = LIST_EVENTS[event];
    if (listField) {
      if (Array.isArray(data[listField]))
        link.sessions.set(data.id, { ...current, [listField]: data[listField] });
      return;
    }
    let patch: Record<string, unknown>;
    switch (event) {
      case "session:ready":
        patch = { readyToMerge: data.ready };
        break;
      case "session:shelved":
        patch = { shelved: data.shelved };
        break;
      case "session:automerge":
        patch = { autoMergeEnabled: data.enabled };
        break;
      case "session:autopilot":
        patch = {
          autopilotEnabled: data.enabled,
          autopilotPaused: data.paused,
          autopilotComplete: data.complete,
          autopilotQuestion: data.question,
        };
        break;
      case "session:status":
      case "session:renamed":
        patch = data;
        break;
      case "session:plangate":
      case "session:halt":
      case "session:manual-steps":
        // A gate verdict is not a Session field; copy only actual session state.
        patch = Object.fromEntries(
          Object.entries(data).filter(([key]) =>
            ["planPhase", "haltReason", "haltedAt", "manualSteps", "manualStepsAckedAt"].includes(
              key,
            ),
          ),
        );
        break;
      default:
        return;
    }
    link.sessions.set(data.id, { ...current, ...patch });
  }

  /** Socket gone — dropped by the machine, failed, or closed because the probe failed. The
   *  references stay, marked disconnected; a probe is re-tried on a short backoff. */
  private disconnect(link: Link, pausedSince: number | null = null): void {
    const socket = link.socket;
    link.socketToken = null;
    link.socket = null;
    link.open = false;
    socket?.close();
    this.endTerminals(link);
    const current = link.connection;
    if (current) {
      // A battery pause names itself on the connection; a later loss of any other kind does not.
      const since = current.state === "connected" ? this.now() : current.since;
      const pause =
        pausedSince !== null
          ? { reason: "battery_pause" as const, batteryPauseSince: pausedSince }
          : {};
      const next: SessionConnection = { state: "disconnected", since, ...pause };
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        link.connection = next;
        this.publish(link);
        this.publishEpics(link);
      }
    }
    this.scheduleRecheck(link);
  }

  /** A machine that is no longer live has no terminals here and no known owners. */
  private endTerminals(link: Link, announce = true): void {
    for (const terminal of [...link.terminals]) terminal.abort();
    if (Object.keys(link.owners).length === 0) return;
    link.owners = {};
    if (announce) this.emitOwners();
  }

  private scheduleRecheck(link: Link): void {
    if (link.retry || link.attempt >= this.recheckDelays.length) return;
    const delay = this.recheckDelays[link.attempt++]!;
    link.retry = setTimeout(() => {
      link.retry = null;
      // best-effort: a failed recheck leaves the next one (or the regular probe round) to try again.
      this.instances.check(link.instanceId).catch(() => {});
    }, delay);
    link.retry.unref?.();
  }

  private drop(instanceId: string, announce = true): void {
    const link = this.links.get(instanceId);
    if (!link) return;
    this.links.delete(instanceId);
    if (link.retry) clearTimeout(link.retry);
    const socket = link.socket;
    link.socketToken = null;
    link.socket = null;
    socket?.close();
    this.endTerminals(link, announce);
    if (announce) this.emit("remote:sessions", { instanceId, sessions: [] });
    if (announce && link.publishedEpics !== "[]")
      this.emit("remote:epics", { instanceId, epics: [] });
  }

  private identityHeaders(): Record<string, string> {
    return this.self ? mirrorIdentityHeaders(this.self()) : {};
  }

  private linkOf(sessionId: string): Link | undefined {
    return [...this.links.values()].find((link) => link.sessions.has(sessionId));
  }

  private routeOf(link: Link): MachineRoute {
    const row = link.open ? this.store.getRemoteInstance(link.instanceId) : null;
    return {
      host: link.host,
      target: row ? { url: row.url, token: row.token } : null,
      ...(link.connection ? { connection: link.connection } : {}),
    };
  }

  private emitOwners(): void {
    this.emit("terminal:owners", { owners: this.terminalOwners() });
  }

  private publish(link: Link): void {
    const sessions = this.refs(link).sort((a, b) => a.id.localeCompare(b.id));
    // Even an empty machine must invalidate the clients' machine list on name/connection changes.
    const signature = JSON.stringify({ sessions, host: link.host, connection: link.connection });
    if (signature === link.publishedSessions) return;
    this.emit("remote:sessions", { instanceId: link.instanceId, sessions });
    link.publishedSessions = signature;
  }

  /** Sends the machine's epics when they differ from the last ones sent. */
  private publishEpics(link: Link): void {
    const epics = this.epicRefs(link);
    const signature = JSON.stringify(epics);
    if (signature === link.publishedEpics) return;
    link.publishedEpics = signature;
    this.emit("remote:epics", { instanceId: link.instanceId, epics });
  }

  private epicRefs(link: Link): MirroredEpic[] {
    if (!link.connection) return [];
    const connection = link.connection;
    return [...link.epics.values()]
      .flatMap(({ epic, drain }) => (epic ? [{ epic, drain }] : []))
      .sort(
        (a, b) =>
          a.epic.repoPath.localeCompare(b.epic.repoPath) ||
          a.epic.parentIssueNumber - b.epic.parentIssueNumber,
      )
      .map(({ epic, drain }) => {
        // Only this side derives the project, as for sessions: a machine-sent one is dropped.
        const own = { ...epic };
        delete own.remoteSlug;
        delete own.remoteHost;
        return {
          ...own,
          drain,
          ...projectFields(link.repoProjects.get(epic.repoPath)),
          host: link.host,
          connection,
        };
      });
  }

  private refs(link: Link): MirroredSession[] {
    if (!link.connection) return [];
    return [...link.sessions.values()].map((row) => this.annotate(link, row));
  }

  /** A row the machine sent with its own `git` (a `session:git` frame) keeps it; any other gets
   *  the held one, so every reference and relayed frame says where its PR stands. A row whose
   *  checkout the machine's repo index knows names its project as `remoteSlug` + `remoteHost`, both
   *  from the same index entry. So a row (or relayed frame) that carries `repoPath` always states
   *  the current identity — an absent field is withdrawn — and one without `repoPath` states none. */
  private annotate(link: Link, row: RemoteRow): MirroredSession {
    const git = link.git.get(row.id);
    const project =
      typeof row.repoPath === "string" ? link.repoProjects.get(row.repoPath) : undefined;
    // Only this side derives the project (#3338): a machine-sent one is dropped, never trusted.
    const own = { ...row };
    delete own.remoteSlug;
    delete own.remoteHost;
    return {
      ...(git ? { git } : {}),
      ...own,
      ...projectFields(project),
      host: link.host,
      connection: link.connection!,
    };
  }

  private emit(event: string, data: unknown): void {
    for (const listener of this.listeners) listener(event, data);
  }
}
