import type {
  BlockReason,
  HeavySlotSnapshot,
  RemoteInstance,
  RepoEntry,
  ReviewFeedbackItem,
  Session,
  SessionConnection,
  SessionHost,
} from "./types";
import { m } from "#lib/paraglide/messages.js";

/**
 * Sessions mirrored from connected machines (#2762) — references the server marks with `host` +
 * `connection`; the actions it forwards to their machine (#2765) run there, never here. The store
 * keeps them apart from its own `sessions`, so nothing that acts on a local session (attention
 * queue, merge train, side maps) ever sees one. Only the herd's view joins them into its lifecycle
 * groups (#3055), with the PR state their machine reports (`git`).
 */

/** A remote session with its annotation guaranteed. */
export type MirroredSession = Session & { host: SessionHost; connection: SessionConnection };

export function isMirrored(s: Pick<Session, "host" | "connection">): s is MirroredSession {
  return !!s.host && !!s.connection;
}

/** "MacBook · TASK-07" for a mirrored session, the bare designation for a local one. Machine
 *  names are unique among connected machines and local labels stay bare, so a label names exactly
 *  one session in the shared view. */
export function qualifiedDesig(s: Pick<Session, "desig" | "host">): string {
  return s.host ? `${s.host.name} · ${s.desig}` : s.desig;
}

/**
 * What to tell the operator when an action on a mirrored session did not reach its machine, or is
 * not one this server forwards (#2765) — keyed on the server's stable `code`. Null for any other
 * failure: the machine itself answered, so the caller's own copy for that action applies.
 */
export function remoteActionMessage(err: unknown, machine: string): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "machine_unreachable") return m.remote_action_unreachable({ machine });
  if (code === "machine_timeout") return m.remote_action_timeout({ machine });
  if (code === "machine_unauthorized") return m.remote_action_unauthorized({ machine });
  if (code === "remote_unsupported") return m.remote_action_unsupported({ machine });
  return null;
}

/** Proper names of the platforms the server reports; anything else passes through. */
export function platformName(platform: string): string {
  return { linux: "Linux", macos: "macOS", windows: "Windows" }[platform] ?? platform;
}

/** The time the shown data was last current: a clock time today, date and time before. */
export function lastKnownLabel(since: number, nowMs: number): string {
  const at = new Date(since);
  return at.toDateString() === new Date(nowMs).toDateString()
    ? at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : at.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}

/**
 * The herd's machine filter (#3055): every machine, this Shepherd's own sessions, or one connected
 * machine by instance ID. Instance IDs are UUIDs, so they never read as "all" or "local".
 */
export type MachineFilter = "all" | "local" | (string & {});

/** What the herd lists under `filter` — sessions or unconfirmed tasks alike: a local one has no
 *  `host`, a mirrored one names its machine. */
export function byMachine<T extends { host?: SessionHost }>(
  items: readonly T[],
  filter: MachineFilter,
): T[] {
  if (filter === "all") return [...items];
  if (filter === "local") return items.filter((x) => !x.host);
  return items.filter((x) => x.host?.instanceId === filter);
}

const PROJECT_KEY_PREFIX = "project:";

/** A forge repository: its `owner/repo` slug, in the case its source gave (compared ignoring case),
 *  and its origin's lower-case host — null when not reported (a machine on an older release). */
export interface ForgeRepo {
  host: string | null;
  slug: string;
}

/** The checkout fields a repository identity is read from. */
export type IdentityRepo = Pick<
  RepoEntry,
  "path" | "realPath" | "remoteSlug" | "originSlug" | "remoteHost"
>;

/** Maps a reported identity to the one a view shows for it (see `repoResolver`). */
export type RepoResolve = (repo: ForgeRepo) => ForgeRepo;

/** Identities exactly as reported, nothing inferred — for actions (the bulk-clear batch) that may
 *  only act on what a machine observed. */
export const reportedRepo: RepoResolve = (repo) => repo;

/**
 * The repo-filter key of a project only other machines have checked out: there is no path of
 * this Shepherd's to name it by, so it is named by its identity — `project:<host>:<slug>`, or
 * `project:<slug>` without a host — in lower case. Equal keys mean the same identity. Never an
 * absolute path, so it can't collide with a checkout's key.
 */
export function projectFilterKey(repo: ForgeRepo): string {
  return (PROJECT_KEY_PREFIX + (repo.host ? `${repo.host}:` : "") + repo.slug).toLowerCase();
}

/** The identity a project key names — the host is what precedes the last `:`, which a slug never
 *  holds — or null for a checkout's path. A key from before hosts names a host-less identity. */
export function projectKeyRepo(key: string): ForgeRepo | null {
  if (!key.startsWith(PROJECT_KEY_PREFIX)) return null;
  const rest = key.slice(PROJECT_KEY_PREFIX.length);
  const cut = rest.lastIndexOf(":");
  return { host: cut < 0 ? null : rest.slice(0, cut) || null, slug: rest.slice(cut + 1) };
}

/** The slug a project key names, or null for a checkout's path. */
export function projectKeySlug(key: string): string | null {
  return projectKeyRepo(key)?.slug ?? null;
}

/** The repository a checkout here belongs to, as other machines' sessions name it: its forge's
 *  `remoteSlug`, else a lightweight checkout's `origin` (`originSlug`), with that origin's host. */
export function checkoutRepo(
  repo: Pick<RepoEntry, "remoteSlug" | "originSlug" | "remoteHost">,
): ForgeRepo | null {
  const slug = repo.remoteSlug ?? repo.originSlug;
  return slug ? { host: repo.remoteHost?.toLowerCase() || null, slug } : null;
}

/** The repository a mirrored session (or remote epic) belongs to, as its machine reports it. */
export function sessionRepo(item: { remoteSlug?: string; remoteHost?: string }): ForgeRepo | null {
  return item.remoteSlug
    ? { host: item.remoteHost?.toLowerCase() || null, slug: item.remoteSlug }
    : null;
}

/**
 * The identity a view shows for a reported one. A reported host is kept; a missing one (a machine
 * on an older release) takes its slug's host when exactly one is known among `repos` and `items`,
 * and stays missing otherwise — so it never joins one of two repositories by guess. For display
 * only: actions use `reportedRepo`. Every consumer of one view shares one resolver, so a chip,
 * its count and its selection agree.
 */
export function repoResolver(
  repos: readonly Pick<RepoEntry, "remoteSlug" | "originSlug" | "remoteHost">[],
  items: readonly { remoteSlug?: string; remoteHost?: string }[],
): RepoResolve {
  const hosts = new Map<string, Set<string>>();
  for (const repo of [...repos.map(checkoutRepo), ...items.map(sessionRepo)]) {
    if (!repo?.host) continue;
    const slug = repo.slug.toLowerCase();
    const known = hosts.get(slug) ?? new Set<string>();
    known.add(repo.host);
    hosts.set(slug, known);
  }
  return (repo) => {
    if (repo.host) return repo;
    const known = hosts.get(repo.slug.toLowerCase());
    return known?.size === 1 ? { host: [...known][0]!, slug: repo.slug } : repo;
  };
}

/**
 * The mirrored sessions (or remote epics) a repo filter keeps: those whose repository (`remoteSlug`
 * + `remoteHost`, as their machine's repo index names it, then `resolve`d) is the repository of a
 * selected checkout, or the one a selected project key names. The filter names this Shepherd's
 * checkouts by path, which a session on another machine never shares, so the match is by
 * identity. Every one while no repo is selected.
 */
export function inRepoFilter<T extends { remoteSlug?: string; remoteHost?: string }>(
  remote: readonly T[],
  repoFilter: ReadonlySet<string>,
  repos: readonly IdentityRepo[],
  resolve: RepoResolve,
): T[] {
  if (repoFilter.size === 0) return [...remote];
  const keys = new Set<string>();
  for (const r of repos) {
    const repo = checkoutRepo(r);
    if (repo && (repoFilter.has(r.path) || repoFilter.has(r.realPath))) {
      keys.add(projectFilterKey(resolve(repo)));
    }
  }
  for (const key of repoFilter) {
    const repo = projectKeyRepo(key);
    if (repo) keys.add(projectFilterKey(repo));
  }
  return remote.filter((s) => {
    const repo = sessionRepo(s);
    return !!repo && keys.has(projectFilterKey(resolve(repo)));
  });
}

/**
 * Display names that are unique across machines, so a machine chip reads like the label on its
 * sessions. DRIFT: mirrors `hostNames` in src/remote-instances/sessions.ts, which names the `host`
 * of every mirrored session — a name two machines share gets each one's first four ID characters.
 */
export function machineDisplayNames(
  machines: readonly Pick<RemoteInstance, "instanceId" | "name">[],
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

/** Data hues a machine may wear (#3055) — identity, never a status color. */
const MACHINE_HUES = 6;

/**
 * A machine's color: its place among the configured machines in the order they were connected,
 * so it stays the same across reloads and devices and the first six machines never share one.
 * Null for a machine not (yet) in the list — its label then stays neutral.
 */
export function machineColorVar(
  instanceId: string,
  machines: readonly Pick<RemoteInstance, "instanceId" | "createdAt">[],
): string | null {
  const order = [...machines].sort(
    (a, b) => a.createdAt - b.createdAt || a.instanceId.localeCompare(b.instanceId),
  );
  const slot = order.findIndex((x) => x.instanceId === instanceId);
  return slot === -1 ? null : `var(--color-data-${(slot % MACHINE_HUES) + 1})`;
}

/**
 * The heavy-check slot (#3181) a mirrored session's card reads: its own machine's snapshot from the
 * last connection check, never this host's — the session queues on the machine it runs on. Null
 * while that machine is unreachable (its snapshot is only the last known state), has not reported
 * one, or is not in the list.
 */
export function machineHeavySlot(
  instanceId: string,
  machines: readonly Pick<RemoteInstance, "instanceId" | "heavySlot">[],
): HeavySlotSnapshot | null {
  const slot = machines.find((x) => x.instanceId === instanceId)?.heavySlot;
  return slot && !slot.stale ? slot.snapshot : null;
}

/**
 * Mirrored sessions the jump to the next waiting session may land on (#3055): blocked, on a machine
 * whose link is live — an answer or a plan approval is forwarded there (#2765), so the jump leads
 * somewhere the operator can act. The machines mirror no block reason or time, so the longest
 * unchanged comes first by its last update.
 */
export function mirroredNeedsYou(remote: readonly Session[]): string[] {
  return remote
    .filter(
      (s) =>
        isMirrored(s) && s.connection.state === "connected" && s.status === "blocked" && !s.shelved,
    )
    .sort((a, b) => a.updatedAt - b.updatedAt)
    .map((s) => s.id);
}

function isMirroredFrame(data: unknown): data is Session & { host: SessionHost } {
  return (
    typeof data === "object" &&
    data !== null &&
    typeof (data as { id?: unknown }).id === "string" &&
    // an object: `session:egress-drop` carries `host` as the blocked hostname string (#3922)
    typeof (data as { host?: unknown }).host === "object" &&
    !!(data as { host?: unknown }).host
  );
}

/** A frame's fields over the held session. A frame carrying `repoPath` states the session's current
 *  project (the server derives `remoteSlug` + `remoteHost` from it), so the held identity is
 *  replaced as a whole — an absent field was withdrawn; one without `repoPath` leaves it be. Object
 *  spread defines properties, so an own `__proto__` key in the payload stays a plain key. */
function mergeMirrored(held: Session, data: Session): Session {
  if (typeof data.repoPath !== "string") return { ...held, ...data };
  const base = { ...held };
  delete base.remoteSlug;
  delete base.remoteHost;
  return { ...base, ...data };
}

/** The patch a frame about a mirrored session applies; only what a view-only card shows. */
function applyMirroredFrame(list: Session[], event: string, data: Session): Session[] {
  const known = list.some((s) => s.id === data.id);
  switch (event) {
    case "session:new":
      return known ? list.map((s) => (s.id === data.id ? data : s)) : [...list, data];
    case "session:archived":
      return list.filter((s) => s.id !== data.id);
    case "session:status":
    case "session:renamed":
    case "session:git":
      return known ? list.map((s) => (s.id === data.id ? mergeMirrored(s, data) : s)) : list;
    case "session:plangate":
      return data.planPhase === "planning" || data.planPhase === "executing"
        ? list.map((s) =>
            s.id === data.id && s.host?.instanceId === data.host?.instanceId
              ? { ...s, planPhase: data.planPhase }
              : s,
          )
        : list;
    case "session:artifacts": {
      // #3875: only the list is session state; the frame's other keys are routing.
      const { artifacts } = data as { artifacts?: unknown };
      if (!known || !Array.isArray(artifacts)) return list;
      return list.map((s) => (s.id === data.id ? { ...s, artifacts } : s));
    }
    default:
      return list;
  }
}

/**
 * The id of the mirrored session whose machine just reported a preview change (#2767), or null.
 * Only the change is taken from the frame, never its `previewPort`: that is the machine's slot, not
 * one of this server's, so the caller re-reads where the preview opens instead.
 */
export function mirroredPreviewChange(ev: { event: string; data: unknown }): string | null {
  if (ev.event !== "session:preview" && ev.event !== "session:preview-serve") return null;
  return isMirroredFrame(ev.data) ? ev.data.id : null;
}

/**
 * The block change a machine reported for one of its mirrored sessions, or null. Exists so the
 * store keeps the reason apart from its local `blocks` (nothing local may see a mirrored id) and
 * the remote detail can show what the machine is waiting on; `block` is null once it cleared.
 */
export function mirroredBlockChange(ev: {
  event: string;
  data: unknown;
}): { id: string; block: BlockReason | null } | null {
  if (ev.event !== "session:block" || !isMirroredFrame(ev.data)) return null;
  const { id, block } = ev.data as { id: string; block?: BlockReason | null };
  return { id, block: block ?? null };
}

/**
 * When the selected mirrored session's machine block reasons need reading (`GET /api/blocks?host=`):
 * a key that changes once per machine connection and once per socket of this page (`epoch`, the
 * store's `connectionEpoch`): a reopened socket may have missed `session:block` frames. Null while
 * there is nothing to read. A string, so a status frame — a fresh session object — never re-reads.
 */
export function remoteBlocksReadKey(
  s: Pick<Session, "host" | "connection"> | null,
  epoch: number,
): string | null {
  if (!s?.host || s.connection?.state !== "connected") return null;
  return JSON.stringify([s.host.instanceId, s.connection.since, epoch]);
}

/**
 * The review feedback a machine reported for one of its mirrored sessions (#4139), or null. Kept
 * apart from the local map so nothing local ever sees a mirrored id.
 */
export function mirroredReviewFeedbackChange(ev: {
  event: string;
  data: unknown;
}): { id: string; pending: ReviewFeedbackItem[]; autoPaused: boolean } | null {
  if (ev.event !== "session:review-feedback" || !isMirroredFrame(ev.data)) return null;
  const { id, pending, autoPaused } = ev.data as {
    id: string;
    pending?: unknown;
    autoPaused?: unknown;
  };
  return {
    id,
    pending: Array.isArray(pending) ? (pending as ReviewFeedbackItem[]) : [],
    autoPaused: autoPaused === true,
  };
}

/** One connected machine's snapshot read: `key` changes once per machine connection and once per
 *  socket of this page (`epoch`), when frames may have been missed. */
export interface MachineRead {
  instanceId: string;
  key: string;
}

/** A read per machine that has a connected mirrored session, in first-seen order. */
export function connectedMachineReads(
  sessions: Pick<Session, "host" | "connection">[],
  epoch: number,
): MachineRead[] {
  const reads = new Map<string, MachineRead>();
  for (const s of sessions) {
    if (!s.host || s.connection?.state !== "connected" || reads.has(s.host.instanceId)) continue;
    const key = JSON.stringify([s.connection.since, epoch]);
    reads.set(s.host.instanceId, { instanceId: s.host.instanceId, key });
  }
  return [...reads.values()];
}

/**
 * The remote list after `ev`, or `null` when `ev` is not about mirrored sessions (the caller then
 * applies it as a local frame). `remote:sessions` replaces one machine's set; a `session:*` frame
 * whose data carries `host` is consumed here even when it changes nothing, so it can never fall
 * through into the local sessions or a side map.
 */
export function reduceRemoteSessions(
  list: Session[],
  ev: { event: string; data: unknown },
): Session[] | null {
  if (ev.event === "remote:sessions") {
    const { instanceId, sessions } = ev.data as { instanceId: string; sessions: Session[] };
    return [...list.filter((s) => s.host?.instanceId !== instanceId), ...sessions];
  }
  if (ev.event === "queue:update" && ev.data && typeof ev.data === "object" && "host" in ev.data)
    return list;
  if (!ev.event.startsWith("session:") || !isMirroredFrame(ev.data)) return null;
  return applyMirroredFrame(list, ev.event, ev.data);
}
