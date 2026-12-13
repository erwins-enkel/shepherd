/**
 * Connected machines (issue #2759): other Shepherd instances this one has been explicitly
 * connected to with a URL and a `full`, unrestricted access token minted on the target.
 *
 * Rows live in SQLite (`remote_instances`, keyed by the REMOTE's instance ID); each machine's
 * connection state lives in memory and is refreshed by a periodic probe (`client.ts`). With no
 * row there is no probe and therefore no outbound connection at all.
 *
 * The stored token is a credential for the other machine. It leaves this module only towards
 * that machine: summaries are built field by field and carry at most a 4-character hint, nothing
 * here emits an event, and logs name the machine and a status code — never the token or a header.
 */
import type { SessionStore } from "../store";
import {
  FEDERATION_API_VERSION,
  type InstanceIdentity,
  instanceIdentity,
  isSingleKeyBody,
  parseOptionalName,
} from "./identity";
import {
  type CapabilityReport,
  type CapabilitySnapshot,
  capabilityReport,
  platformReleased,
} from "./capabilities";
import {
  type FetchLike,
  type ProbeFailure,
  type ProbeOutcome,
  type RemoteProject,
  type RemoteRepo,
  type RemoteTarget,
  getRemoteJson,
  isRecord,
  lostReach,
  postRemoteJson,
  probeRemote,
} from "./client";
import { type MachineSelfUpdate, parseSelfUpdate } from "./self-update";
import { RELAY_USER_AGENT_PREFIX } from "../update-call";
import { SHEPHERD_VERSION } from "../version";
import { type HeavySlotSnapshot, parseHeavySlotSnapshot } from "../heavy-slot-snapshot";

import {
  type HostLoadSnapshot,
  type HostLoadReport,
  hostLoadReport,
  parseRemoteLoad,
  LOAD_FRESH_MS,
  LOAD_TIMEOUT_MS,
} from "./load";

const REMOTE_PROBE_INTERVAL_MS = 60_000;

/** After a machine announced its battery pause, its answers are ignored this long: it keeps
 *  answering until its Mac app has actually suspended it. A pause that then fails shows as one no
 *  longer than this plus one probe round. */
const BATTERY_PAUSE_GRACE_MS = 30_000;

/** What a machine paused on battery reads as: out of reach, and why. */
const BATTERY_PAUSE = { status: "unreachable", reason: "battery_pause" } as const;

/** A relayed self-update request: starting it may first fingerprint the machine's dirty tree, and
 *  so may reading that tree — both take seconds where a status read takes milliseconds. */
const SELF_UPDATE_TIMEOUT_MS = 30_000;

const TOKEN_RE = /^\S{1,1024}$/;

/** Below this length a 4-character hint gives away too much of an operator-chosen env token. */
const TOKEN_HINT_MIN_LENGTH = 20;

const NO_REPO_PROJECTS: ReadonlyMap<string, RemoteProject> = new Map();
const NO_REPOS: readonly RemoteRepo[] = [];

/** A row as it sits in SQLite. `label` null = show the name the machine reports. */
export interface RemoteInstanceRow {
  instanceId: string;
  url: string;
  token: string;
  label: string | null;
  reportedName: string;
  createdAt: number;
}

export type RemoteInstanceStatus =
  "checking" | "connected" | "unreachable" | "unauthorized" | "incompatible" | "identity_mismatch";

type MachineInfo = Omit<InstanceIdentity, "instanceId" | "name">;

/** What the API and the UI see. Never the token. */
export interface RemoteInstanceSummary {
  instanceId: string;
  name: string;
  label: string | null;
  reportedName: string;
  url: string;
  tokenHint: string | null;
  createdAt: number;
  status: RemoteInstanceStatus;
  reason: string | null;
  checkedAt: number | null;
  /** Last successful probe in this process; `info` and `projects` are from that probe. */
  lastSeenAt: number | null;
  info: MachineInfo | null;
  projects: string[] | null;
  /** The machine's verified capabilities (#2770) from the last successful probe, aged on this
   *  clock; null when it has not reported any. */
  capabilities: CapabilityReport | null;
  load?: HostLoadReport | null;
  /** The machine's heavy-check slot (#3181) as of its last answered probe; `stale` when that
   *  machine is not connected right now, i.e. this is its last known state. Null when it never
   *  reported one (an older release). */
  heavySlot?: { snapshot: HeavySlotSnapshot; readAt: number; stale: boolean } | null;
  /** When the machine announced its battery pause, on this clock; null unless it is paused now
   *  (then `status` is `unreachable` with reason `battery_pause`). */
  batteryPauseSince?: number | null;
  /** Whether the machine's platform is cleared to run tasks. Windows is listed but not released;
   *  pickers must offer only released machines. False while the platform is unknown. */
  released: boolean;
}

/** One machine as the update window lists it: its own self-update as of its last answered probe
 *  (null until one answered), beside what tells the operator whether it can be updated now. */
export interface MachineUpdate {
  instanceId: string;
  name: string;
  /** `linux` | `macos` | `windows` | raw; null until the machine identified itself. */
  platform: string | null;
  status: RemoteInstanceStatus;
  /** Machine code refining a non-connected status (`timeout`, `battery_pause`, …). */
  reason: string | null;
  /** See `RemoteInstanceSummary.batteryPauseSince`. */
  batteryPauseSince: number | null;
  update: MachineSelfUpdate | null;
}

/** A request to a machine's self-update routes, and what came back. */
export type SelfUpdateCall =
  { kind: "apply"; discard: boolean; sig?: string } | { kind: "log" } | { kind: "dirty" };

export type SelfUpdateRelay =
  | { ok: true; status: number; body: unknown }
  | { ok: false; failure: ProbeFailure | { status: "identity_mismatch"; reason?: never } };

interface ProbeState {
  status: Exclude<RemoteInstanceStatus, "checking">;
  reason: string | null;
  checkedAt: number;
  lastSeenAt: number | null;
  info: MachineInfo | null;
  projects: string[] | null;
  repoProjects: ReadonlyMap<string, RemoteProject> | null;
  repos: readonly RemoteRepo[] | null;
  capabilities: CapabilitySnapshot | null;
  update: MachineSelfUpdate | null;
  heavySlot: { snapshot: HeavySlotSnapshot; readAt: number } | null;
}

type InstanceProbeResult = ProbeOutcome | { status: "identity_mismatch" } | typeof BATTERY_PAUSE;

function failedProbeStatus(
  result: Exclude<InstanceProbeResult, { status: "connected" }>,
  prev: ProbeState | undefined,
): Pick<ProbeState, "status" | "reason"> {
  // Transport and compatibility failures cannot re-establish identity or authorization.
  if (
    (prev?.status === "unauthorized" || prev?.status === "identity_mismatch") &&
    (result.status === "unreachable" || result.status === "incompatible")
  )
    return { status: prev.status, reason: prev.reason };
  return { status: result.status, reason: "reason" in result ? result.reason : null };
}

export interface ConnectRequest {
  url: string;
  token: string;
  label: string | null;
}

export type ConnectError =
  | "remote_unreachable"
  | "remote_unauthorized"
  | "remote_incompatible"
  | "self_connection"
  | "already_connected";

export type ConnectResult =
  | { ok: true; instance: RemoteInstanceSummary }
  | { ok: false; error: ConnectError; reason?: string };

type Store = Pick<
  SessionStore,
  | "getSetting"
  | "setSetting"
  | "deleteSetting"
  | "listRemoteInstances"
  | "getRemoteInstance"
  | "insertRemoteInstance"
  | "updateRemoteInstanceLabel"
  | "updateRemoteInstanceReportedName"
  | "deleteRemoteInstance"
>;

/**
 * A machine's base URL: http(s), no credentials, query or fragment (the URL is shown and logged,
 * and the token is the only credential). Stored as origin + path without a trailing slash.
 * Loopback is allowed — two instances on one host is a legitimate setup.
 */
export function normalizeRemoteUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/** Validate a `POST /api/remote-instances` body; the error is a machine code the UI maps. */
export function parseConnectRequest(body: unknown): ConnectRequest | { error: string } {
  if (!isRecord(body) || Object.keys(body).some((k) => !["url", "token", "label"].includes(k))) {
    return { error: "invalid_body" };
  }
  const url = normalizeRemoteUrl(body.url);
  if (!url) return { error: "invalid_url" };
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!TOKEN_RE.test(token)) return { error: "invalid_token" };
  const label = body.label === undefined ? null : parseOptionalName(body.label);
  if (label === undefined) return { error: "invalid_label" };
  return { url, token, label };
}

/** Validate a `PATCH /api/remote-instances/{id}` body. */
export function parseLabelPatch(body: unknown): { label: string | null } | { error: string } {
  if (!isSingleKeyBody(body, "label")) return { error: "invalid_body" };
  const label = parseOptionalName(body.label);
  return label === undefined ? { error: "invalid_label" } : { label };
}

/** What a failed probe keeps from the last successful one ("last seen"). */
function lastSeen(
  prev: ProbeState | undefined,
): Pick<
  ProbeState,
  "lastSeenAt" | "info" | "projects" | "repoProjects" | "repos" | "capabilities"
> {
  return {
    lastSeenAt: prev?.lastSeenAt ?? null,
    info: prev?.info ?? null,
    projects: prev?.projects ?? null,
    repoProjects: prev?.repoProjects ?? null,
    repos: prev?.repos ?? null,
    capabilities: prev?.capabilities ?? null,
  };
}

function machineInfo({ version, federationApi, platform, arch }: InstanceIdentity): MachineInfo {
  return { version, federationApi, platform, arch };
}

function heavySlotReport(state: ProbeState | undefined): RemoteInstanceSummary["heavySlot"] {
  return state?.heavySlot ? { ...state.heavySlot, stale: state.status !== "connected" } : null;
}

export class RemoteInstanceService {
  private readonly states = new Map<string, ProbeState>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly loads = new Map<
    string,
    { snapshot: HostLoadSnapshot | null; checkedAt: number }
  >();
  private readonly loadInflight = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(instanceId: string) => void>();
  /** Machines paused on battery, by when they said so (this clock). In memory, like `states`. */
  private readonly pauses = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly store: Store;
  private readonly fetch: FetchLike | undefined;
  private readonly now: () => number;

  constructor(deps: { store: Store; fetch?: FetchLike; now?: () => number }) {
    this.store = deps.store;
    this.fetch = deps.fetch;
    this.now = deps.now ?? Date.now;
  }

  list(): RemoteInstanceSummary[] {
    return this.store.listRemoteInstances().map((row) => this.summary(row));
  }

  get(instanceId: string): RemoteInstanceSummary | null {
    const row = this.store.getRemoteInstance(instanceId);
    return row ? this.summary(row) : null;
  }

  /** A confirmed rejection belongs to the registration that sent the request. */
  noteTrustLoss(
    registration: RemoteInstanceRow,
    failure: Extract<ProbeFailure, { status: "unauthorized" }> | { status: "identity_mismatch" },
  ): void {
    const row = this.store.getRemoteInstance(registration.instanceId);
    if (
      !row ||
      row.createdAt !== registration.createdAt ||
      row.url !== registration.url ||
      row.token !== registration.token
    )
      return;
    this.apply(row, failure);
  }

  /** Which project (slug and host, from one probe row) each of the machine's checkout paths belongs
   *  to, as of its last successful probe; empty until one answered. Kept out of the summary: the
   *  session mirror tags the machine's sessions with it, so a repo filter here can match them by
   *  project. */
  repoProjects(instanceId: string): ReadonlyMap<string, RemoteProject> {
    return this.states.get(instanceId)?.repoProjects ?? NO_REPO_PROJECTS;
  }

  /** Every checkout the machine listed in its last successful probe (slug or not); empty until one
   *  answered. A settings source (#3967) translates repo emojis and matches repo-bound steers by it,
   *  so it is kept as last seen like `repoProjects`. */
  repoIndex(instanceId: string): readonly RemoteRepo[] {
    return this.states.get(instanceId)?.repos ?? NO_REPOS;
  }

  /** Called with the machine's ID after every probe result, rename and removal — the session
   *  mirror (#2762) follows a machine's state through this. Returns the unsubscribe. */
  onChange(listener: (instanceId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Probe the target first and store it only once it answers as a compatible, distinct machine. */
  async connect(req: ConnectRequest): Promise<ConnectResult> {
    const [outcome, update, slot] = await Promise.all([
      probeRemote(req, { fetch: this.fetch, now: this.now }),
      this.readSelfUpdate(req),
      this.readHeavySlot(req),
    ]);
    if (outcome.status !== "connected") {
      return { ok: false, error: `remote_${outcome.status}`, reason: outcome.reason };
    }
    const { instanceId, name } = outcome.info;
    if (instanceId === instanceIdentity(this.store).instanceId) {
      return { ok: false, error: "self_connection" };
    }
    if (this.store.getRemoteInstance(instanceId)) return { ok: false, error: "already_connected" };
    const row: RemoteInstanceRow = {
      instanceId,
      url: req.url,
      token: req.token,
      label: req.label,
      reportedName: name,
      createdAt: this.now(),
    };
    this.store.insertRemoteInstance(row);
    this.apply(row, outcome, update, slot);
    return { ok: true, instance: this.summary(row) };
  }

  rename(instanceId: string, label: string | null): RemoteInstanceSummary | null {
    if (!this.store.updateRemoteInstanceLabel(instanceId, label)) return null;
    this.notify(instanceId);
    return this.get(instanceId);
  }

  remove(instanceId: string): boolean {
    const removed = this.store.deleteRemoteInstance(instanceId);
    this.states.delete(instanceId);
    this.pauses.delete(instanceId);
    this.loads.delete(instanceId);
    this.loadInflight.delete(instanceId);
    if (removed) this.notify(instanceId);
    return removed;
  }

  /** Probe one machine now (joining a probe already in flight) and return its fresh summary. */
  async check(instanceId: string): Promise<RemoteInstanceSummary | null> {
    const row = this.store.getRemoteInstance(instanceId);
    if (!row) return null;
    await this.probe(row);
    const current = this.store.getRemoteInstance(instanceId);
    return current ? this.summary(current) : null;
  }

  /** Refresh only load, without repeating the full project/capability connection probe. */
  async refreshLoads(instanceIds: readonly string[]): Promise<void> {
    await Promise.all(instanceIds.map((id) => this.refreshLoad(id)));
  }

  private refreshLoad(id: string): Promise<void> {
    const running = this.loadInflight.get(id);
    if (running) return running;
    const cached = this.loads.get(id);
    const now = this.now();
    if (
      cached &&
      (cached.snapshot
        ? !hostLoadReport(cached.snapshot, now).stale
        : now - cached.checkedAt <= LOAD_FRESH_MS)
    )
      return Promise.resolve();
    const row = this.store.getRemoteInstance(id);
    if (!row || this.states.get(id)?.status !== "connected") return Promise.resolve();
    const run = this.readLoad(row, now).finally(() => {
      if (this.loadInflight.get(id) === run) this.loadInflight.delete(id);
    });
    this.loadInflight.set(id, run);
    return run;
  }

  private async readLoad(row: RemoteInstanceRow, requestedAt: number): Promise<void> {
    const res = await getRemoteJson(row, "/api/instance", {
      fetch: this.fetch,
      timeoutMs: LOAD_TIMEOUT_MS,
    });
    const current = this.store.getRemoteInstance(row.instanceId);
    if (
      !current ||
      current.createdAt !== row.createdAt ||
      current.token !== row.token ||
      current.url !== row.url ||
      this.states.get(row.instanceId)?.status !== "connected"
    )
      return;
    if ((this.loads.get(row.instanceId)?.checkedAt ?? -Infinity) > requestedAt) return;
    const body = res.ok ? res.body : null;
    if (!isRecord(body) || typeof body.instanceId !== "string") {
      this.noteLoad(row.instanceId, null, requestedAt);
      return;
    }
    if (body.instanceId !== row.instanceId) {
      this.noteLoad(row.instanceId, null, requestedAt);
      this.apply(row, { status: "identity_mismatch" }, null);
      return;
    }
    if (body.federationApi !== FEDERATION_API_VERSION) {
      this.noteLoad(row.instanceId, null, requestedAt);
      this.apply(row, { status: "incompatible", reason: "api_version" });
      return;
    }
    this.noteLoad(row.instanceId, parseRemoteLoad(body.load, requestedAt), requestedAt);
  }

  private noteLoad(id: string, snapshot: HostLoadSnapshot | null, checkedAt: number): void {
    const previous = this.loads.get(id);
    if (previous && previous.checkedAt > checkedAt) return;
    // A slower periodic probe must not overwrite a more recent on-demand observation.
    if (snapshot && previous?.snapshot && snapshot.sampledAt < previous.snapshot.sampledAt) return;
    this.loads.set(id, { snapshot, checkedAt });
  }

  /** Record a capability report fetched outside the probe — the fresh check right before a waiting
   *  task is sent (#2775) — so the machine's summary shows what it has now. Only while it is
   *  connected; no listener is told, nothing that follows a machine depends on its capabilities. */
  noteCapabilities(instanceId: string, snapshot: CapabilitySnapshot): void {
    const state = this.states.get(instanceId);
    if (state?.status === "connected")
      this.states.set(instanceId, { ...state, capabilities: snapshot });
  }

  /** Record a checkout made outside the probe — a task's project cloned there right before the task
   *  was sent — so the machine's summary lists the project now, not after the next probe. Only while
   *  it is connected; like `noteCapabilities`, no listener is told. The host is unknown here: a
   *  probe that already saw this checkout as the same project keeps its entry (and host), any other
   *  gets none until the next probe reports it. */
  noteProject(instanceId: string, project: string, path: string): void {
    const state = this.states.get(instanceId);
    if (state?.status !== "connected") return;
    const projects = [...new Set([...(state.projects ?? []), project])].sort();
    const repoProjects = new Map(state.repoProjects ?? []);
    const seen = repoProjects.get(path);
    if (seen?.slug.toLowerCase() !== project.toLowerCase()) {
      repoProjects.set(path, { slug: project, host: null });
    }
    this.states.set(instanceId, { ...state, projects, repoProjects });
  }

  /** The machine said on its live socket that its Mac app is about to suspend it on battery. It
   *  reads as paused at once — no task goes there — and stays so until it answers again. */
  noteBatteryPause(instanceId: string): void {
    const row = this.store.getRemoteInstance(instanceId);
    if (!row || this.states.get(instanceId)?.status !== "connected") return;
    this.pauses.set(instanceId, this.now());
    this.apply(row, BATTERY_PAUSE);
  }

  /** Every machine's self-update, for the update window. */
  updates(): MachineUpdate[] {
    return this.store.listRemoteInstances().map((row) => {
      const state = this.states.get(row.instanceId);
      return {
        instanceId: row.instanceId,
        name: row.label ?? row.reportedName,
        platform: state?.info?.platform ?? null,
        status: state?.status ?? "checking",
        reason: state?.reason ?? null,
        batteryPauseSince: this.pauses.get(row.instanceId) ?? null,
        update: state?.update ?? null,
      };
    });
  }

  /**
   * Hand one self-update request to a machine and return its answer as it came: starting the
   * update (`POST /api/update`, the discard of a dirty tree included), its deploy log or its dirty
   * tree. The body sent is rebuilt from the validated call, never copied. Null when the machine is
   * not connected here. Not gated on the machine's status: a machine that answered as incompatible
   * may need exactly this update, and one out of reach just fails the request.
   */
  async relaySelfUpdate(instanceId: string, call: SelfUpdateCall): Promise<SelfUpdateRelay | null> {
    const row = this.store.getRemoteInstance(instanceId);
    if (!row) return null;
    const opts = { fetch: this.fetch, timeoutMs: SELF_UPDATE_TIMEOUT_MS };
    if (call.kind !== "apply") {
      const path = call.kind === "log" ? "/api/update/log" : "/api/update/dirty";
      const res = await getRemoteJson(row, path, opts);
      return res.ok
        ? { ok: true, status: 200, body: res.body }
        : { ok: false, failure: res.failure };
    }
    const body = JSON.stringify(call.discard ? { discard: true, sig: call.sig } : {});
    const res = await postRemoteJson(row, "/api/update", body, {
      ...opts,
      headers: { "user-agent": `${RELAY_USER_AGENT_PREFIX}${SHEPHERD_VERSION}` },
    });
    if (res.kind === "no_answer") {
      return { ok: false, failure: { status: "unreachable", reason: res.reason } };
    }
    const failure = lostReach(res.status);
    return failure ? { ok: false, failure } : { ok: true, status: res.status, body: res.body };
  }

  async relayCodexUpdate(
    instanceId: string,
    action: "status" | "notes" | "apply",
  ): Promise<SelfUpdateRelay | null> {
    const row = this.store.getRemoteInstance(instanceId);
    if (!row) return null;
    if (action === "apply") return this.applyCodexUpdate(row);
    const path = action === "notes" ? "/api/codex-update/notes" : "/api/codex-update";
    const res = await getRemoteJson(row, path, {
      fetch: this.fetch,
      timeoutMs: action === "notes" ? SELF_UPDATE_TIMEOUT_MS : undefined,
    });
    return res.ok ? { ok: true, status: 200, body: res.body } : { ok: false, failure: res.failure };
  }

  private async applyCodexUpdate(row: RemoteInstanceRow): Promise<SelfUpdateRelay | null> {
    // Verify the identity again before a write in case the registered address was reassigned.
    const opts = { fetch: this.fetch };
    const identity = await getRemoteJson(row, "/api/instance", opts);
    if (!identity.ok) return { ok: false, failure: identity.failure };
    if (!isRecord(identity.body) || identity.body.instanceId !== row.instanceId) {
      return { ok: false, failure: { status: "identity_mismatch" } };
    }
    const current = this.store.getRemoteInstance(row.instanceId);
    if (!current || row.url !== current.url || row.token !== current.token) return null;

    const res = await postRemoteJson(row, "/api/codex-update", "{}", opts);
    if (res.kind === "no_answer") {
      return { ok: false, failure: { status: "unreachable", reason: res.reason } };
    }
    const failure = lostReach(res.status);
    if (failure) return { ok: false, failure };
    if (
      !isRecord(res.body) ||
      (res.status === 202 ? res.body.ok !== true : res.status !== 409 && res.status !== 503)
    ) {
      return { ok: false, failure: { status: "unreachable", reason: "bad_response" } };
    }
    return { ok: true, status: res.status, body: res.body };
  }

  /** One round over every machine. No rows ⇒ no request. */
  async probeAll(): Promise<void> {
    await Promise.all(this.store.listRemoteInstances().map((row) => this.probe(row)));
  }

  start(): void {
    if (this.timer) return;
    this.round();
    this.timer = setInterval(() => this.round(), REMOTE_PROBE_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A timer tick: probes never throw, but a store error must log, not float as a rejection. */
  private round(): void {
    this.probeAll().catch((err: unknown) =>
      console.warn(
        "[remote-instances] check round failed:",
        err instanceof Error ? err.message : String(err),
      ),
    );
  }

  private probe(row: RemoteInstanceRow): Promise<void> {
    const running = this.inflight.get(row.instanceId);
    if (running) return running;
    const run = this.runProbe(row).finally(() => this.inflight.delete(row.instanceId));
    this.inflight.set(row.instanceId, run);
    return run;
  }

  private async runProbe(row: RemoteInstanceRow): Promise<void> {
    const before = this.states.get(row.instanceId);
    // Its self-update is read beside the probe, so a slow answer never lengthens the round; it
    // counts only from a machine that answered — compatible or not.
    const [outcome, fresh, slot] = await Promise.all([
      probeRemote(row, { fetch: this.fetch, now: this.now }),
      this.readSelfUpdate(row),
      this.readHeavySlot(row),
    ]);
    const answered = outcome.status === "connected" || outcome.status === "incompatible";
    const update = answered ? fresh : undefined;
    // Removed (or re-added) while the probe was out: its result belongs to nobody.
    const current = this.store.getRemoteInstance(row.instanceId);
    if (!current || current.createdAt !== row.createdAt) return;
    const latest = this.states.get(row.instanceId);
    if (latest !== before && latest?.status !== "connected") return;
    if (this.inPauseGrace(row.instanceId, outcome)) return;
    if (outcome.status === "connected" && outcome.info.instanceId !== current.instanceId) {
      this.apply(current, { status: "identity_mismatch" }, null);
      return;
    }
    if (outcome.status === "connected" && outcome.info.name !== current.reportedName) {
      this.store.updateRemoteInstanceReportedName(current.instanceId, outcome.info.name);
      current.reportedName = outcome.info.name;
    }
    this.apply(current, outcome, update, outcome.status === "connected" ? slot : undefined);
  }

  /** The machine's self-update, or null when it does not say (a failed read never fails a probe). */
  private async readSelfUpdate(target: RemoteTarget): Promise<MachineSelfUpdate | null> {
    const res = await getRemoteJson(target, "/api/update", { fetch: this.fetch });
    return res.ok ? parseSelfUpdate(res.body) : null;
  }

  /** The machine's heavy-slot snapshot, or null when it does not say (an older release answers
   *  404); a failed read never fails a probe. */
  private async readHeavySlot(target: RemoteTarget): Promise<HeavySlotSnapshot | null> {
    const res = await getRemoteJson(target, "/api/heavy-slot", { fetch: this.fetch });
    return res.ok ? parseHeavySlotSnapshot(res.body) : null;
  }

  /** Record a probe result. A failure keeps the last successful info/projects/capabilities
   *  ("last seen"); the capabilities keep ageing, so a machine out of reach turns stale. `update`
   *  undefined = the machine did not answer, so its last known self-update stays. `slot` likewise:
   *  undefined keeps the last snapshot, null (answered, none given) clears it. */
  private apply(
    row: RemoteInstanceRow,
    result: InstanceProbeResult,
    update?: MachineSelfUpdate | null,
    slot?: HeavySlotSnapshot | null,
  ) {
    const prev = this.states.get(row.instanceId);
    const outcome = this.throughPause(row.instanceId, result);
    if (outcome.status === "connected")
      this.noteLoad(row.instanceId, outcome.load, outcome.loadReadAt);
    const at = this.now();
    const knownUpdate = update === undefined ? (prev?.update ?? null) : update;
    const knownSlot =
      slot === undefined ? (prev?.heavySlot ?? null) : slot && { snapshot: slot, readAt: at };
    const next: ProbeState =
      outcome.status === "connected"
        ? {
            status: "connected",
            reason: null,
            checkedAt: at,
            lastSeenAt: at,
            info: machineInfo(outcome.info),
            projects: outcome.projects,
            repoProjects: outcome.repoProjects,
            repos: outcome.repos,
            capabilities: outcome.capabilities,
            update: knownUpdate,
            heavySlot: knownSlot,
          }
        : {
            ...failedProbeStatus(outcome, prev),
            checkedAt: at,
            ...lastSeen(prev),
            update: knownUpdate,
            heavySlot: knownSlot,
          };
    this.states.set(row.instanceId, next);
    this.notify(row.instanceId);
    if (prev?.status === next.status && prev.reason === next.reason) return;
    const line = `[remote-instances] ${row.label ?? row.reportedName}: ${next.status}${next.reason ? ` (${next.reason})` : ""}`;
    if (next.status === "connected") console.log(line);
    else console.warn(line);
  }

  /** A result for a machine paused on battery: being out of reach keeps it paused, anything else
   *  ends the pause. */
  private throughPause<T extends { status: string }>(
    instanceId: string,
    result: T,
  ): T | typeof BATTERY_PAUSE {
    if (!this.pauses.has(instanceId)) return result;
    if (result.status === "unreachable") return BATTERY_PAUSE;
    this.pauses.delete(instanceId);
    return result;
  }

  /** An answer soon after a battery pause notice is not news: the machine keeps answering until
   *  its Mac app has actually suspended it. */
  private inPauseGrace(instanceId: string, outcome: ProbeOutcome): boolean {
    const pausedAt = this.pauses.get(instanceId);
    return (
      outcome.status === "connected" &&
      pausedAt !== undefined &&
      this.now() - pausedAt < BATTERY_PAUSE_GRACE_MS
    );
  }

  private notify(instanceId: string): void {
    for (const listener of this.listeners) listener(instanceId);
  }

  private loadReport(instanceId: string): HostLoadReport | null {
    const snapshot = this.loads.get(instanceId)?.snapshot;
    return snapshot ? hostLoadReport(snapshot, this.now()) : null;
  }

  private summary(row: RemoteInstanceRow): RemoteInstanceSummary {
    const state = this.states.get(row.instanceId);
    return {
      instanceId: row.instanceId,
      name: row.label ?? row.reportedName,
      label: row.label,
      reportedName: row.reportedName,
      url: row.url,
      tokenHint: row.token.length >= TOKEN_HINT_MIN_LENGTH ? row.token.slice(-4) : null,
      createdAt: row.createdAt,
      status: state?.status ?? "checking",
      reason: state?.reason ?? null,
      checkedAt: state?.checkedAt ?? null,
      lastSeenAt: state?.lastSeenAt ?? null,
      info: state?.info ?? null,
      projects: state?.projects ?? null,
      capabilities: state?.capabilities ? capabilityReport(state.capabilities, this.now()) : null,
      load: this.loadReport(row.instanceId),
      heavySlot: heavySlotReport(state),
      batteryPauseSince: this.pauses.get(row.instanceId) ?? null,
      released: state?.info ? platformReleased(state.info.platform) : false,
    };
  }
}
