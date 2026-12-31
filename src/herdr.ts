import { join, resolve } from "node:path";
import { recordPowerPane } from "./power-panes";
import { config } from "./config";
import {
  detectedHerdrVersion,
  HERDR_LAST_SPAWNABLE_VERSION,
  herdrSpawnSupported,
  herdrUsesExternalRegistrationSpawn,
} from "./herdr-capabilities";
import { posixShellJoin, oversizedFromArgv, isArgvTooLarge } from "./argv-limit";
import { maintenance } from "./maintenance";
import { prepareSpawnScript } from "./spawn-script";
import { compileCacheDir, agentTmpDir } from "./tmp-sweep";
import { claudeSpawnPinned } from "./mise-claude";
import { agentScopeEnabled, agentScopePrefix } from "./agent-scope";
import { SpawnCanceled } from "./spawn-progress";
import { SHELLS } from "./json-tolerant";
import type { HerdrState, LivenessState, SessionStatus } from "./types";
import type { RequestPaneAgentState } from "./generated/herdr-protocol";
import { execFileAsync } from "./instrument";
import { sleep as defaultSleep } from "./async";
import { secretLauncherSkip } from "./agent-secrets";
import { hostAdbGuardSkip } from "./host-adb-guard";

export interface HerdrAgent {
  agent: string;
  agentStatus: HerdrState;
  cwd: string;
  /** herdr's unique agent name — **absent on 0.7.5, which never emits `name` at all** (#2029;
   *  its `--agent` label surfaces under {@link HerdrAgent.agent} instead, holding the sanitized
   *  name for externally-registered spawns but the bare agent KIND (`"claude"`) for
   *  auto-detected ones). Optional exactly as the generated schema declares it
   *  (`SuccessResponseAgentInfo.name?: string | null`): coercing it to `""` in the mapper is what
   *  silently turned three name-prefix reapers into no-ops. Consumers that need a helper/session
   *  label must read the TAB label, which every herdr still supplies as a required field. */
  name?: string;
  paneId: string;
  tabId: string;
  terminalId: string;
  workspaceId: string;
}

export interface HerdrTab {
  tabId: string;
  /** the tab's display label (e.g. "__usage_probe__", "review TASK-09", a session branch). */
  label: string;
  /** "unknown" when no live agent backs the tab — i.e. an orphaned husk. */
  agentStatus: HerdrState;
  workspaceId: string;
}

export interface HerdrPane {
  paneId: string;
  tabId: string;
  /** The pane's own label — **absent for every helper pane on 0.7.5** (#2029): measured against a
   *  live daemon, 35 of 508 panes carried one and NONE of the 325 helper panes did. Optional
   *  exactly as the generated schema declares it (`SuccessResponsePaneInfo.label?: string | null`).
   *  Husk scope is derived from the TAB label ({@link HerdrTab.label}, required) instead. */
  label?: string;
  cwd: string;
  agentStatus: HerdrState;
}

/** Runs one herdr CLI call off Bun's single loop. There is deliberately no synchronous runner:
 *  a blocking call froze the whole server for up to `HERDR_TIMEOUT_MS` per call when herdr
 *  stopped answering (#3127). */
export type AsyncRunner = (args: string[]) => Promise<string>;

/** A herdr CLI call attempted while an update is in flight. Thrown WITHOUT
 *  spawning, so nothing resurrects the herdr server mid-update. */
export class HerdrUnavailableError extends Error {
  constructor() {
    super("herdr is unavailable (update in progress)");
    this.name = "HerdrUnavailableError";
  }
}

/** Thrown by `start()` when the installed herdr is newer than the driver can spawn on — its
 *  protocol is untested and Shepherd's spawn path is not known to work against it. Steering/reading
 *  existing agents is unaffected; only spawning is gated. Pin herdr to
 *  {@link HERDR_LAST_SPAWNABLE_VERSION} or earlier. */
export class HerdrSpawnUnsupportedError extends Error {
  constructor(version: string | null) {
    super(
      `herdr ${version ?? "?"} is not supported for spawning agents — Shepherd requires herdr ` +
        `<= ${HERDR_LAST_SPAWNABLE_VERSION}; this version is newer than the driver can spawn on. ` +
        `Pin herdr to ${HERDR_LAST_SPAWNABLE_VERSION} or earlier to run Shepherd.`,
    );
    this.name = "HerdrSpawnUnsupportedError";
  }
}

/** Hard ceiling on any herdr CLI call. Calls run off the loop, so this bounds how long a
 *  waiting tick or request hangs on a half-down server, not how long the loop stalls. */
const HERDR_TIMEOUT_MS = 10_000;

/** Build an AsyncRunner around a raw exec fn. Refuses (throws) while maintenance is active;
 *  otherwise delegates. Exported so tests can inject a fake exec.
 *
 *  A kernel `E2BIG` is re-thrown as {@link OversizedArgvError} (#1944): its default rendering,
 *  `spawn herdr E2BIG`, named neither the cause (one argv element over `MAX_ARG_STRLEN`) nor the
 *  cure, so ten such failures in one session read as an unexplained spawn flake. Mapping the
 *  kernel's OWN verdict — rather than predicting the limit — means this can never over-refuse an
 *  argv a large-page kernel would have accepted. Every other error rethrows untouched. */
export function makeHerdrAsyncRunner(exec: (args: string[]) => Promise<string>): AsyncRunner {
  return async (args) => {
    if (maintenance.active) throw new HerdrUnavailableError();
    try {
      return await exec(args);
    } catch (err) {
      throw oversizedFromArgv(err, args) ?? err;
    }
  };
}

const defaultAsyncRunner: AsyncRunner = makeHerdrAsyncRunner(async (args) => {
  const { stdout } = await execFileAsync(config.herdrBin, args, {
    encoding: "utf8",
    timeout: HERDR_TIMEOUT_MS,
  });
  return stdout;
});

export function mapState(s: HerdrState): SessionStatus {
  switch (s) {
    case "working":
      return "running";
    case "blocked":
      return "blocked";
    case "done":
      return "done";
    default:
      return "idle";
  }
}

/** The reachable subset of {@link RequestPaneAgentState} Shepherd derives for a LIVE session — never
 *  `done` (not a valid report-agent state) nor `unknown` (a live session always resolves to one of
 *  these three). */
export type PushableAgentState = "idle" | "working" | "blocked";

/**
 * Map Shepherd's own per-tick classifier view to the state to push to herdr via `pane report-agent`
 * (issue #1891). herdr freezes `agent_status` for externally-registered, sandboxed 0.7.5 agents (its
 * pane/PID view is `bwrap`, not the agent binary), so Shepherd must report the state IT derives from
 * the terminal + hook signals. Pure so the classifier→push seam is unit-testable in isolation.
 *
 *  - `blocked` — a block reason is currently surfaced for the session (menu/y-n/awaiting-input/stall/
 *    quota); takes precedence, since a block is the actionable state regardless of turn activity.
 *  - `working` — no block AND a fresh active-turn signal (a live turn's spinner/transcript still
 *    advancing, or a fresh hook activity).
 *  - `idle` — no block AND no fresh activity (the agent finished its turn / is resting).
 */
export function deriveHerdrState(input: {
  blocked: boolean;
  working: boolean;
}): PushableAgentState {
  if (input.blocked) return "blocked";
  return input.working ? "working" : "idle";
}

/**
 * Lazily resolves `tab_id` → the tab's raw label. Called AT MOST ONCE per match pass and ONLY
 * when a contended cwd has to be disambiguated, so the 1s poller pays nothing in steady state
 * (where every session matches on `terminal_id`). Returns `undefined` when tab labels are
 * unavailable — a herdr read failed, or the caller has no source — which degrades matching to
 * "no name evidence", never to a wrong pairing.
 */
export type TabLabelSource = () => ReadonlyMap<string, string> | undefined;

/** `tab_id` → raw label, the lookup {@link TabLabelSource} hands to the matchers. */
export function tabLabelMap(tabs: HerdrTab[]): ReadonlyMap<string, string> {
  return new Map(tabs.map((t) => [t.tabId, t.label]));
}

/** Memoize a {@link TabLabelSource} so a pass that disambiguates several sessions still issues at
 *  most one herdr read. A source that returned `undefined` is not retried within the pass. */
function onceLabels(src: TabLabelSource | undefined): TabLabelSource {
  if (!src) return () => undefined;
  let called = false;
  let value: ReadonlyMap<string, string> | undefined;
  return () => {
    if (!called) {
      called = true;
      value = src();
    }
    return value;
  };
}

/**
 * Compare a herdr agent's label to a session's name for the cwd-collision disambiguator. The
 * comparison is RAW on every herdr version, because both surfaces carry the raw name: ≤0.7.4 puts
 * it on `agent.name`, and the TAB label is whatever `tab create --label` / `tab rename` was given
 * (`HerdrDriver.relabel` renames the tab with the raw, human-facing label).
 *
 * The TAB label wins where available, since 0.7.5 emits no `agent.name` at all (#2029). The
 * previous sanitized-space comparison is gone: it assumed 0.7.5 would return the `--agent` label
 * under `name`, but that value surfaces under `agent` — and only for externally-registered
 * (sandboxed) spawns, while a trusted auto-detected agent reports the bare kind `"claude"`. So
 * `agent` cannot disambiguate two sessions and the tab label is the only usable evidence.
 *
 * Without this, 2+ same-cwd 0.7.5 sessions could never re-pair after a herdr daemon restart (stale
 * terminalIds), and both would be misclassified as gone.
 */
function agentNameMatchesSession(
  a: HerdrAgent,
  sessionName: string,
  labels: TabLabelSource,
): boolean {
  const label = labels()?.get(a.tabId) ?? a.name;
  return label !== undefined && label === sessionName;
}

/**
 * Resolve a session to its live herdr agent by a STABLE key. terminalId is the fast
 * path but is volatile across a herdr daemon restart, so on a miss we fall back to the
 * immutable worktree cwd. A cwd shared by 2+ agents (non-isolated same-repo sessions)
 * is disambiguated by name; still ambiguous → no match (never risk mis-pairing).
 *
 * `labels` is consulted ONLY inside that disambiguation branch (see {@link TabLabelSource}), so
 * callers on hot paths can pass a thunk that issues a herdr read and still pay nothing while
 * every session matches by id. Omitting it degrades to `agent.name`, which 0.7.5 never sends.
 */
export function matchAgent(
  s: { herdrAgentId: string; worktreePath: string; name: string; isolated?: boolean },
  agents: HerdrAgent[],
  labels?: TabLabelSource,
): HerdrAgent | null {
  const byId = agents.find((a) => a.terminalId === s.herdrAgentId);
  if (byId) return byId;
  if (s.isolated === false) return null; // shared cwd is never task identity
  const byCwd = agents.filter((a) => a.cwd === s.worktreePath);
  if (byCwd.length === 1) return byCwd[0]!;
  if (byCwd.length > 1) {
    const once = onceLabels(labels);
    const byName = byCwd.filter((a) => agentNameMatchesSession(a, s.name, once));
    if (byName.length === 1) return byName[0]!;
  }
  return null;
}

/**
 * Run a sync matcher with tab labels read only when it actually asks for them. The matcher runs
 * once with a probe source; if it never consulted labels (the uncontended case — no herdr read at
 * all) that result stands. Otherwise `tab list` is read asynchronously and the matcher re-runs with
 * the real labels. A failed tab read keeps the label-free result: no name evidence, never a wrong
 * pairing. This is the async replacement for passing a thunk that issued a blocking `tab list`.
 */
export async function withLazyTabLabels<T>(
  herdr: Pick<IHerdrDriver, "tabsAsync">,
  match: (labels: TabLabelSource) => T,
): Promise<T> {
  let wanted = false;
  const first = match(() => {
    wanted = true;
    return undefined;
  });
  if (!wanted) return first;
  let labels: ReadonlyMap<string, string>;
  try {
    labels = tabLabelMap(await herdr.tabsAsync());
  } catch {
    return first;
  }
  return match(() => labels);
}

/** {@link matchAgent} against a fresh `agent list`, with lazily-read tab labels. Throws when herdr
 *  cannot be listed. */
export async function matchAgentLive(
  s: { herdrAgentId: string; worktreePath: string; name: string; isolated?: boolean },
  herdr: Pick<IHerdrDriver, "listAsync" | "tabsAsync">,
): Promise<HerdrAgent | null> {
  const agents = await herdr.listAsync();
  return withLazyTabLabels(herdr, (labels) => matchAgent(s, agents, labels));
}

/**
 * True when `agent` is a pane herdr re-created (its terminalId is NOT the one Shepherd last spawned
 * on the owning account) for a session that HAS an owning plugin account. Such a pane is a bare
 * `claude --resume` under the wrong CLAUDE_CONFIG_DIR and must be re-driven through onSpawn, not
 * adopted/steered. Keys on spawnTerminalId (written only by the spawn-finish path, never by
 * reconcile/poller) so their re-pointing of herdrAgentId cannot mask a herdr-restored husk.
 */
export function needsAccountRedrive(
  s: { spawnAccountDir: string | null; spawnTerminalId: string | null },
  agent: { terminalId: string },
): boolean {
  return s.spawnAccountDir !== null && agent.terminalId !== s.spawnTerminalId;
}

/** The Session fields the stranded/liveness helpers read (a structural subset so tests can pass
 *  bare literals). */
export type StrandFields = {
  status: SessionStatus;
  readyToMerge: boolean;
  autopilotComplete: boolean;
  spawnTerminalId: string | null;
  spawnAccountDir: string | null;
};

/**
 * True when a session's pane is a herdr-restored **husk** — the daemon restarted (or the pane was
 * re-created) and the `claude`/`codex` process inside is gone, so the session is stranded and needs
 * reviving. Evaluated against the tick's MATCH RESULT (`agent`), never `session.herdrAgentId`, so a
 * session with no live pane this tick (about to be reaped) is never misread as stranded.
 *
 *  - `agent != null` — a pane matched this tick (restored husk), not gone.
 *  - `claudeAlive === false` — the `/proc` sweep confirms no agent process (herdr's `agent_status`
 *    can't see this; a bare shell still lists `idle`).
 *  - active + not operator/auto-concluded — a parked/finished session's dead agent is expected.
 *  - `spawnTerminalId === null` (legacy row, no verified spawn recorded → fingerprint-free fallback)
 *    OR `terminalId !== spawnTerminalId` (the daemon-restart fingerprint: `spawnTerminalId` advances
 *    only on a verified spawn, so a re-created pane's id differs). A normal Codex exit sits at its OWN
 *    pane (`terminalId === spawnTerminalId`, non-null) → excluded.
 */
export function isStranded(
  s: StrandFields,
  agent: { terminalId: string } | null,
  claudeAlive: boolean,
): boolean {
  return (
    agent !== null &&
    claudeAlive === false &&
    s.status !== "archived" &&
    !s.readyToMerge &&
    !s.autopilotComplete &&
    (s.spawnTerminalId === null || agent.terminalId !== s.spawnTerminalId)
  );
}

/**
 * Fold the `/proc` husk bit + the match result into the 3-state liveness surfaced to the UI.
 * `claudeAlive === undefined` (pre-first-sweep) counts as not-husk → `alive`, so a session is never
 * flagged before `/proc` confirms the husk.
 */
export function classifyLiveness(
  s: StrandFields,
  agent: { terminalId: string } | null,
  claudeAlive: boolean | undefined,
): LivenessState {
  if (claudeAlive !== false) return "alive";
  return isStranded(s, agent, claudeAlive) ? "stranded" : "husk";
}

/**
 * True when a stranded session may be AUTONOMOUSLY force-resumed (auto-revive). A *positively*
 * default-account session: `spawnTerminalId !== null` (a verified spawn happened) AND
 * `spawnAccountDir === null` (that spawn recorded no owning account → genuinely default). This
 * excludes (a) account/plugin panes — already handled every tick by `reDriveAccount` — and (b) legacy
 * rows whose account is unknown, so `resume(force)` can never silently respawn a possible account
 * session under the default `CLAUDE_CONFIG_DIR`. Legacy/account strands stay on operator-initiated
 * revive (manual Resume / "revive all").
 */
export function isAutoRevivable(s: {
  spawnTerminalId: string | null;
  spawnAccountDir: string | null;
}): boolean {
  return s.spawnTerminalId !== null && s.spawnAccountDir === null;
}

/**
 * Pick the cwd-fallback agent for one still-unmatched session from the untaken
 * candidates. When the session contends for its cwd with another active session, only
 * an unambiguous agent-NAME match is safe; a sole session adopts its lone cwd agent via
 * `matchAgent` regardless of name (so a renamed isolated session still re-pairs).
 */
function pickByCwd(
  s: { herdrAgentId: string; worktreePath: string; name: string; isolated?: boolean },
  candidates: HerdrAgent[],
  contended: boolean,
  labels: TabLabelSource,
): HerdrAgent | null {
  if (s.isolated === false) return null;
  if (!contended) return matchAgent(s, candidates, labels);
  const byName = candidates.filter(
    (c) => c.cwd === s.worktreePath && agentNameMatchesSession(c, s.name, labels),
  );
  return byName.length === 1 ? byName[0]! : null;
}

/**
 * Resolve EVERY active session to its live herdr agent at once, arbitrating
 * cross-session collisions so a dead session can't steal a live sibling's agent.
 *
 * Pass 1 — exact terminalId (the stable-within-a-daemon fast path).
 * Pass 2 — cwd fallback for stale ids (e.g. after a herdr daemon restart). When 2+
 *   still-unmatched sessions share a cwd (non-isolated same-repo), only an exact
 *   agent-NAME match is safe. A session that is the SOLE one at its cwd adopts its lone
 *   agent via `matchAgent` regardless of name, so an isolated session whose name drifted
 *   from its herdr agent still re-pairs. Each agent is adopted by at most one session.
 *
 * `labels` is memoized for the whole pass and only touched by the contended branch, so a caller
 * may pass a thunk that reads `tab list` without paying for it on an uncontended tick.
 */
export function matchAgents(
  sessions: {
    id: string;
    herdrAgentId: string;
    worktreePath: string;
    name: string;
    isolated?: boolean;
  }[],
  agents: HerdrAgent[],
  labels?: TabLabelSource,
): Map<string, HerdrAgent | null> {
  const once = onceLabels(labels);
  const out = new Map<string, HerdrAgent | null>();
  const taken = new Set<string>(); // claimed terminalIds
  const matched = new Set<string>(); // resolved session ids

  for (const s of sessions) {
    const a = agents.find((x) => x.terminalId === s.herdrAgentId);
    if (a && !taken.has(a.terminalId)) {
      out.set(s.id, a);
      taken.add(a.terminalId);
      matched.add(s.id);
    }
  }

  // Frozen before pass 2 so claim order can't shift contention.
  const remaining = sessions.filter((s) => !matched.has(s.id));
  const sessionsPerCwd = new Map<string, number>();
  for (const s of remaining) {
    sessionsPerCwd.set(s.worktreePath, (sessionsPerCwd.get(s.worktreePath) ?? 0) + 1);
  }

  for (const s of remaining) {
    const candidates = agents.filter((a) => !taken.has(a.terminalId));
    const a = pickByCwd(s, candidates, (sessionsPerCwd.get(s.worktreePath) ?? 0) > 1, once);
    out.set(s.id, a);
    if (a) taken.add(a.terminalId);
  }

  return out;
}

/**
 * Returns true when the error thrown by `runner` signals that a same-named agent is
 * already registered in herdr. The CLI emits `agent_name_taken` as a JSON code on
 * stderr/stdout, which execFile surfaces on the thrown error's `.stderr`/`.stdout`/
 * `.message`. The socket transport surfaces it as `HerdrSocketError.code` (the `.message`
 * is human prose without the marker, so the `.code` check is load-bearing there —
 * confirmed against live herdr 0.7.3). Defensive: coerces unknown fields to string safely;
 * non-Error throws return false.
 */
export function isNameTakenError(err: unknown): boolean {
  if (err == null) return false;
  const marker = "agent_name_taken";
  if (typeof err === "string") return err.includes(marker);
  if (typeof err === "object") {
    const e = err as Record<string, unknown>;
    for (const field of ["stderr", "stdout", "message", "code"]) {
      const v = e[field];
      if (v != null && String(v).includes(marker)) return true;
    }
  }
  return false;
}

/** Reply records are typed `string | null` per the generated schema — several fields are declared
 *  `?: string | null`, and a JSON `null` must not reach a domain field typed `string | undefined`
 *  (`Record<string, string>` would let it through unnoticed). The mappers below normalize with
 *  `?? ""` where the domain field is required and `?? undefined` where it is optional. */
type HerdrRecord = Record<string, string | null>;

type AgentListResult = { agents?: HerdrRecord[] } | null;

/**
 * Maps a herdr `agent.list` reply's `result` object to `HerdrAgent[]`. Pure and
 * module-level so BOTH the sync CLI driver (`HerdrDriver.list`/`listAsync`) and the
 * socket driver (issue #1529) can share the exact same parsing — the reply
 * shape doesn't change with the transport. Read `result?.agents ?? []`.
 */
export function parseAgents(result: unknown): HerdrAgent[] {
  const agents = (result as AgentListResult)?.agents ?? [];
  return agents.map(mapAgentRecord);
}

/** The one snake_case→HerdrAgent field mapping, shared by `parseAgents` and
 *  `parseAgentInfo` so the two reply shapes can't drift apart.
 *  `noUncheckedIndexedAccess` widens the indexing to `| undefined`, and {@link HerdrRecord}
 *  carries the schema's `| null`; `?? ""` keeps the fields herdr genuinely always supplies
 *  honest. `name` is NOT one of them — 0.7.5 omits it entirely — so it is normalized to
 *  `undefined` rather than laundered into `""` (#2029): an absent field must reach consumers as
 *  absent, not as a value that silently matches nothing. `?? undefined` rather than a bare
 *  pass-through, so a JSON `null` cannot masquerade as a `string` in a `string | undefined` field. */
function mapAgentRecord(a: HerdrRecord): HerdrAgent {
  return {
    agent: a.agent ?? "",
    agentStatus: (a.agent_status ?? "unknown") as HerdrState,
    cwd: a.cwd ?? "",
    name: a.name ?? undefined,
    paneId: a.pane_id ?? "",
    tabId: a.tab_id ?? "",
    terminalId: a.terminal_id ?? "",
    workspaceId: a.workspace_id ?? "",
  };
}

/**
 * Maps a herdr `tab.list` reply's `result` object to `HerdrTab[]`. Takes the `result`
 * (not the whole parsed reply) so BOTH transports share it — the CLI driver passes
 * `JSON.parse(out)?.result`, the socket driver passes the request's resolved result
 * directly (same convention as `parseAgents`).
 */
export function parseTabs(result: unknown): HerdrTab[] {
  const tabs = (result as { tabs?: HerdrRecord[] } | null)?.tabs ?? [];
  return tabs.map((t) => ({
    tabId: t.tab_id ?? "",
    label: t.label ?? "",
    agentStatus: (t.agent_status ?? "unknown") as HerdrState,
    // The `?? ""` is a fail-SOFT the last-tab guard leans on: `isLastTabInWorkspace` groups by this
    // field, so were herdr ever to stop sending it, every tab would collapse into one pseudo-
    // workspace and the guard would quietly weaken to "decline only when the daemon has exactly one
    // tab in total" — no error, no log. Probe-verified present and non-null on 0.7.5 AND 0.8.0
    // (#2039), and `test/herdr-fixture-shape.test.ts` pins the captured shape; if a future capture
    // drops it, treat that as a stop-and-review, not a regeneration.
    workspaceId: t.workspace_id ?? "",
  }));
}

/**
 * Maps a single herdr `AgentInfo` object (the `result.agent` of an `agent.start`
 * `agent_started` reply) to one `HerdrAgent`, using the SAME field mapping as
 * `parseAgents`' per-item map. Both start transports resolve their started agent straight
 * from this reply — `agent_started.agent` carries `terminal_id`/`tab_id`/… directly
 * (confirmed against live herdr 0.7.3), so no post-start re-list is needed.
 */
export function parseAgentInfo(agent: unknown): HerdrAgent {
  return mapAgentRecord((agent ?? {}) as HerdrRecord);
}

/**
 * Coerce an arbitrary Shepherd label into herdr's agent-name grammar `^[a-z][a-z0-9_-]{0,31}$`
 * (spike-confirmed on 0.7.5: `TASK-01`, `plan-review TASK-707` are rejected as
 * `invalid_agent_name`). Deterministic + stable: lowercase → replace every run of chars outside
 * `[a-z0-9_-]` with a single `-` → strip leading chars that are not `[a-z]` (the first char must be
 * a letter) → fall back to `agent` when nothing survives → truncate to 32. Applied on the 0.7.5
 * path to the `pane report-agent`/`report-agent-session` `--agent` label and to `agent rename`.
 * ≤0.7.4 never calls it (that path passes the raw name to `agent start`), so its behavior is
 * unchanged.
 */
export function sanitizeHerdrAgentName(raw: string): string {
  const lowered = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  const trimmed = lowered.replace(/^[^a-z]+/, "");
  return (trimmed.length > 0 ? trimmed : "agent").slice(0, HERDR_AGENT_NAME_MAX);
}

/** herdr's agent-name length cap (`^[a-z][a-z0-9_-]{0,31}$`). Anything de-duplicated in herdr's
 *  name space must keep its distinguishing part inside this many chars — see `uniqueName`. */
export const HERDR_AGENT_NAME_MAX = 32;

/**
 * The agents that HOLD herdr agent name `rawName` — the squatters an `agent_name_taken` retry has
 * to evict before it can re-attempt (#2033). `rawName` is the raw, human-facing name: ≤0.7.4 binds
 * it verbatim through `agent start`, and the 0.7.5+ register path binds
 * {@link sanitizeHerdrAgentName}(rawName).
 *
 * A VERSION SWITCH, not a fall-through: which surface herdr populates decides which one is read.
 *  1. ANY record carries `name` → this herdr populates the field, so its name space is
 *     authoritative and is used EXCLUSIVELY — strict equality, labels never read. A record without
 *     `name` in such a list genuinely holds no name. ≤0.7.4 always lands here.
 *  2. NO record carries `name` (0.7.5+, which emits it for nobody) → the TAB label, compared in
 *     herdr's own name space (`sanitize` on both sides): `tab create --label` carries the RAW name
 *     while the register call binds the SANITIZED one, so sanitized equality is what makes the two
 *     surfaces comparable. Deliberately NOT keyed on `agent`: that field holds the bare agent KIND
 *     (`"claude"`) for trusted auto-detected agents, so matching it would both alias the kind and
 *     miss an auto-detected squatter, which reports the kind rather than its name.
 *
 * The switch is load-bearing: branch 2's comparison is necessarily COARSER than herdr's ≤0.7.4
 * space. `sanitize` is lossy, so two genuinely different live sessions (`fix login`, `fix-login`)
 * share one sanitized label. Letting branch 2 run as a mere fallback wherever branch 1 found nothing
 * would let a raw-name collision evict the unrelated live session that merely sanitizes alike.
 * Where herdr tells us the names, we believe it and evict nothing rather than guess from a coarser
 * surface.
 *
 * No labels available (a herdr read failed, or the caller has no source) → empty set, never a
 * broader match: a failed read must not widen what gets closed.
 *
 * `labels` is read AT MOST ONCE, and only on the collision path — a successful spawn pays nothing.
 * Callers must exclude their OWN freshly-created handle from the result: the tab was created with
 * `label: name` moments earlier, so it matches branch 2 by construction.
 */
export function agentsHoldingName(
  agents: HerdrAgent[],
  rawName: string,
  labels: TabLabelSource,
): HerdrAgent[] {
  // One record carrying the field is proof this herdr populates it — see the version switch above.
  if (agents.some((a) => a.name !== undefined)) return agents.filter((a) => a.name === rawName);
  const map = labels();
  if (!map) return [];
  const wanted = sanitizeHerdrAgentName(rawName);
  return agents.filter((a) => {
    const label = map.get(a.tabId);
    return label !== undefined && sanitizeHerdrAgentName(label) === wanted;
  });
}

/** Read `tab_id` → label for an {@link agentsHoldingName} lookup, best-effort: a failed `tab list`
 *  yields `undefined`, which NARROWS the match to the `name` branch rather than widening it.
 *  Shared by both drivers' collision retries, and only ever called from inside one (#2033). */
export async function readTabLabels(
  driver: Pick<IHerdrDriver, "tabsAsync">,
): Promise<ReadonlyMap<string, string> | undefined> {
  try {
    return tabLabelMap(await driver.tabsAsync());
  } catch {
    return undefined;
  }
}

/**
 * Resolve a herdr `terminal_id` to its `pane_id` from an `agent list` snapshot. On herdr 0.7.5 the
 * driver's read/send/relabel must target `pane_id` — `terminal_id` and label are rejected as
 * `agent_not_found` — but Shepherd keys sessions on `terminal_id`, so this lookup is load-bearing.
 * Returns null when no agent carries that `terminal_id` (gone/exited) or the matched record has no
 * `pane_id` (unusable as a target).
 */
export function resolvePaneId(agents: HerdrAgent[], terminalId: string): string | null {
  return agents.find((a) => a.terminalId === terminalId)?.paneId || null;
}

/** A single 0.7.5 pane write: either literal PTY text (`pane send-text`) or named keys
 *  (`pane send-keys`). */
export type PaneWrite = { kind: "text"; text: string } | { kind: "keys"; keys: string[] };

/**
 * Classify a driver `send(text)` payload for the 0.7.5 write path (spike-confirmed writes go through
 * `pane send-text` + `pane send-keys Enter`, NOT `agent send`/`agent send-keys` — those return
 * `agent_not_ready` on a registered-but-undetected sandboxed agent). A lone CR/LF becomes the
 * `Enter` key; everything else (including a lone ESC byte and the bracketed-paste-wrapped steer
 * blob) is delivered as literal PTY text. Only the `Enter` key name is spike-confirmed, so ESC and
 * the paste markers ride `pane send-text` as literal bytes rather than depending on an unverified
 * key name. This keeps `SessionService.sendSteerTo`'s two-call paste-then-CR sequence correct with
 * no caller change: the CR maps to `Enter`, the paste blob to `send-text` (markers preserved).
 */
export function classifyPaneWrite(text: string): PaneWrite {
  if (text === "\r" || text === "\n" || text === "\r\n") return { kind: "keys", keys: ["Enter"] };
  return { kind: "text", text };
}

/**
 * Join argv into a single POSIX-shell command line, single-quoting every token so paths with
 * spaces or shell metacharacters survive intact (empty-string token → `''`). Used ONLY by the
 * socket driver's 0.7.5 spawn path: herdr's protocol-17 socket API exposes no direct pane-run RPC
 * (unlike the CLI `pane run`, #1892), so the wrapped argv is typed into the pane's ready shell as a
 * command line. Single-quoting is complete for POSIX shells: nothing inside `'…'` is special, and
 * an embedded `'` is emitted as the standard `'\''` break-out sequence.
 *
 * DEFINED in `argv-limit.ts` (#1944) and re-exported here for its existing importers: the argv
 * byte-budget must measure the string this produces, and this module imports that one for
 * `OversizedArgvError` — so the quoting primitive lives on the dependency-free side.
 */
export { posixShellJoin };

/**
 * Builds the wrapped spawn argv shared by BOTH drivers (issue #1553), so a socket-backed
 * `start` spawns a byte-identical process to the CLI path. Wraps argv (always
 * `["claude", …]`) in a coreutils `env` shim that pins the V8 compile cache to a disk-backed
 * dir. `env` execvp's straight into claude (no extra process layer), so herdr's PTY/agent
 * detection is unaffected — but NODE_COMPILE_CACHE lands on disk, not in the tmpfs
 * `$TMPDIR/node-compile-cache`, where it accretes unbounded and exhausts inodes (#560).
 * Caller-supplied `env` vars (e.g. CLAUDE_CONFIG_DIR for api-key auth mode)
 * are injected as additional KEY=VALUE tokens after NODE_COMPILE_CACHE, in sorted-key order
 * for stability.
 *
 * Pins the CLASSIC renderer for every spawned claude UNLESS the caller already specified a
 * renderer choice in `env` (Shepherd's integration assumes the classic renderer; the
 * poller/blocked classifier scrape `agent read --source visible`, the web terminal forwards
 * xterm keystrokes). The main-session spawn computes its own renderer env and routes it
 * through both the membrane --setenv and this shim, so re-adding the pin here would
 * duplicate it (and `env`'s last-wins would let the pin override an intended NO_FLICKER).
 *
 * Points the agent at the disk-backed `agentTmpDir()` via `TMPDIR=` (#1875) so its temp I/O stays
 * off the `/tmp` tmpfs whose inode table it exhausts, and STRIPS the inherited `CLAUDE_CODE_TMPDIR`
 * via `env -u`: the server sets that on its OWN env so `claudeTmpRoot()` follows, but claude honours
 * it as a BASE and appends its own `claude-$uid`, so letting it reach the agent would double-suffix
 * the agent's root and desync it from the server's read path. Both are skipped when the redirect is
 * disabled (`agentTmpDir()===null`); the `TMPDIR=` token is skipped if the caller already set one.
 * NOTE: for a membrane-wrapped (sandboxed) spawn this OUTER `env` shim is wiped by `bwrap --clearenv`
 * (identically to `NODE_COMPILE_CACHE`), so the redirect is a TRUSTED-spawn guarantee — a sandbox's
 * temp I/O goes to its own ephemeral tmpfs mounts and never threatens the host inode table; its
 * `CLAUDE_CODE_TMPDIR` is set inside the membrane (`ScratchpadBind` in sandbox.ts).
 *
 * Pins `DISABLE_AUTOUPDATER=1` for a `claude` inner command WHEN mise owns the claude we run
 * (issue #2052). Claude Code's own updater otherwise keeps writing a native install into
 * `~/.local/share/claude` + `~/.local/bin/claude`, which shadows the mise-managed copy; the two then
 * diverge and `mise upgrade claude` moves only the one nothing runs. Gated on the host fact
 * (`claudeSpawnPinned()`, refreshed on a slow cadence) so a NON-mise host is never stranded on an
 * old build — there the agent keeps self-updating and the argv omits the token. Codex spawns
 * never get the token. Sandboxed spawns don't need it: the membrane
 * binds `~/.local/share/claude` and `~/.local/bin` read-only under a `--tmpfs $HOME`, so an
 * in-sandbox updater cannot plant on the host in the first place.
 *
 * Puts `scripts/winch-relay.sh` in front of an argv carrying bwrap `--new-session` — the one extra
 * process layer, sandboxed spawns only. `--new-session` detaches the sandbox from the pane's
 * controlling terminal, so a PTY resize never SIGWINCHes the agent and it keeps painting at its
 * launch width. The relay stays in the pane's foreground job and forwards the signal into the
 * sandbox. herdr's foreground list still names `bwrap` beside the relay's `bash`, which keeps the
 * pane out of the idle-shell checks (`awaitPaneLeftShell`, the tab reaper).
 *
 * ALWAYS strips the inherited `SHEPHERD_TOKEN` via `env -u` (#4167): herdr.service loads
 * `~/.shepherd/env` once at daemon start, and a deploy restarts only shepherd, so every pane would
 * inherit a token that may since have changed — and the `shepherd` CLI prefers it over the
 * operator's profile, so it 401s. Agents never need the operator bearer: hooks and directives use the
 * auth-exempt agent ingress, and the CLI falls back to the profile.
 *
 * Puts `agentScopePrefix()` (`systemd-run --user --scope --slice=shepherd_agents.slice …`) OUTERMOST
 * while `agentScopeEnabled()` (#3128): the agent and everything it spawns are charged to the agents
 * slice instead of herdr.service, so a memory-full herd never throttles the herdr daemon.
 * systemd-run execs in place (no extra process layer). Gate closed (macOS, unprovisioned host,
 * cold) ⇒ byte-identical argv.
 */
export function buildWrappedArgv(
  argv: string[],
  env?: Record<string, string>,
  unsetEnv: readonly string[] = [],
): string[] {
  const unset = new Set(unsetEnv);
  const envTokens = env
    ? Object.entries(env)
        .filter(([name]) => !unset.has(name))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
    : [];
  const callerSetRenderer =
    !!env && ("CLAUDE_CODE_NO_FLICKER" in env || "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN" in env);
  // `-u CLAUDE_CODE_TMPDIR` must precede the KEY=VALUE assignments (coreutils `env` stops option
  // parsing at the first operand). When enabled we ALWAYS strip CLAUDE_CODE_TMPDIR (even if a caller
  // set TMPDIR — claude prefers CLAUDE_CODE_TMPDIR over TMPDIR, so a leak would still double-suffix),
  // and add our TMPDIR= only when the caller didn't provide one.
  const agentTmp = agentTmpDir();
  const tmpTokens = agentTmp
    ? ["-u", "CLAUDE_CODE_TMPDIR", ...(env && "TMPDIR" in env ? [] : [`TMPDIR=${agentTmp}`])]
    : [];
  const pinAutoupdater = argv[innerCommandStart(argv)] === "claude" && claudeSpawnPinned();
  return [
    ...(agentScopeEnabled() ? agentScopePrefix() : []),
    "env",
    "-u",
    "SHEPHERD_TOKEN",
    ...unsetEnv.flatMap((name) => ["-u", name]),
    ...tmpTokens,
    `NODE_COMPILE_CACHE=${compileCacheDir()}`,
    ...(callerSetRenderer ? [] : ["CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1"]),
    ...(pinAutoupdater ? ["DISABLE_AUTOUPDATER=1"] : []),
    ...envTokens,
    ...(argv.includes("--new-session") ? [winchRelayPath(), "--"] : []),
    ...argv,
  ];
}

/** `scripts/winch-relay.sh`, resolved like `egressRunnerPath()`: src/ → repo root. */
export function winchRelayPath(): string {
  return join(resolve(import.meta.dir, ".."), "scripts", "winch-relay.sh");
}

/** Index of the actual command in a (possibly membrane-wrapped) argv: `bwrap … -- claude …`
 *  hides it behind the `--` separator (the host adb guard may precede `bwrap`), a trusted spawn
 *  starts with it. The per-repo secret
 *  launcher (#4122) that may follow is skipped too. */
function innerCommandStart(argv: string[]): number {
  const start = argv[hostAdbGuardSkip(argv)] === "bwrap" ? argv.indexOf("--") + 1 : 0;
  return start + secretLauncherSkip(argv, start);
}

/** A headless Codex role shares its tab's process lifetime with the initial shell pane.
 * Closing that pane immediately after `agent start` can terminate the role before it writes its
 * file-based result, so direct `codex exec` and membrane-wrapped `bwrap … -- codex exec` runs
 * deliberately retain it. */
export function isHeadlessCodexExec(argv: string[]): boolean {
  const commandStart = innerCommandStart(argv);
  return argv[commandStart] === "codex" && argv[commandStart + 1] === "exec";
}

/**
 * A promise-chain serializer (issue #1553): runs each submitted async fn only after the
 * prior one settles, restoring the mutual exclusion the blocking sync `execFileSync` path
 * gave the multi-step `start` orchestration. Without it, async yield points let two
 * concurrent `start`s interleave — both seeing an empty `workspace.list` and
 * double-creating the workspace, or racing collision-retry. NOT `singleFlight` (which
 * coalesces distinct calls onto one run); every `start` must actually run. Per-instance:
 * each driver owns its own chain. The internal tail swallows rejections so one failed call
 * never poisons the queue.
 */
export function createSerializer(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/**
 * {@link createSerializer} per key: calls sharing a key run strictly FIFO, calls on different keys
 * run concurrently. A key's entry is dropped once its chain drains, so the map holds only keys
 * with work in flight.
 */
export function createKeyedSerializer(): KeyedSerializer {
  const tails = new Map<string, Promise<unknown>>();
  const serialize = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  };
  return Object.assign(serialize, { inFlightKeys: () => tails.size });
}

export type KeyedSerializer = (<T>(key: string, fn: () => Promise<T>) => Promise<T>) & {
  /** Keys with work in flight (test probe for entry cleanup). */
  inFlightKeys(): number;
};

/**
 * Whether `tabId` is the only tab left in its workspace — the close both drivers must DECLINE
 * (#2039).
 *
 * herdr 0.8.0 (herdr #1760) changed teardown: closing a workspace's last tab now closes the
 * WORKSPACE too, where 0.7.5 refused with `tab_close_failed`. Since `closeTab` swallows errors as
 * best-effort, that refusal used to be a harmless no-op; on 0.8.0 the same call silently takes the
 * operator's workspace — its label, tab arrangement and worktree-group state — with it. Shepherd's
 * boot reconcilers (`reapTransientByLabel`) can close every Shepherd tab in a workspace at once,
 * which is exactly the trigger. Declining here restores the 0.7.5 outcome on every version.
 *
 * A tab that is ABSENT from `tabs` returns false: it is already gone, so there is no workspace left
 * to protect and the caller's close can proceed (it will simply no-op).
 */
export function isLastTabInWorkspace(tabs: HerdrTab[], tabId: string): boolean {
  const target = tabs.find((t) => t.tabId === tabId);
  if (!target) return false;
  return tabs.filter((t) => t.workspaceId === target.workspaceId).length <= 1;
}

/**
 * Extracts the buffer text from a herdr `agent.read` reply's `result` object
 * (`""` when absent). Shared with the socket driver — see `parseAgents`.
 */
type PaneReadResult = { read?: { text?: string } } | null;

export function parseReadText(result: unknown): string {
  return (result as PaneReadResult)?.read?.text ?? "";
}

/**
 * Maps a herdr `pane.process_info` reply's `result` object to the foreground
 * process **names** (`[]` when absent). Shared with the socket driver —
 * see `parseAgents`.
 */
type ProcessInfoResult = {
  process_info?: { foreground_processes?: Array<{ name: string }> };
} | null;

export function parseProcs(result: unknown): string[] {
  const procs = (result as ProcessInfoResult)?.process_info?.foreground_processes ?? [];
  return procs.map((p) => p.name);
}

/** How long a sandboxed spawn waits for its pane to leave the shell before registering anyway. */
const PANE_LEFT_SHELL_DEADLINE_MS = 5_000;
const PANE_LEFT_SHELL_POLL_MS = 100;

/**
 * Wait until the pane's foreground runs something other than a shell — i.e. the typed
 * `sh <script>` has exec'd into the sandboxed agent. herdr 0.9.2 (#4687) drops a self-reported
 * agent whenever its pane's shell is idle, so a registration that landed before the command forked
 * would be cleared for good while claude runs. `sh` itself counts as a shell: the wait ends once
 * the spawn script's `exec` has replaced it, milliseconds after `pane run`.
 *
 * Shell-only, empty and failed readings all poll again. Returns false at the wall-clock deadline
 * (the caller then registers anyway — exactly the pre-0.9.2 behaviour); a cancelled spawn throws
 * {@link SpawnCanceled}, checked once per round like the trusted auto-detect poll.
 */
export async function awaitPaneLeftShell(deps: {
  procs: () => Promise<string[]>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  signal?: AbortSignal;
}): Promise<boolean> {
  const deadline = deps.now() + PANE_LEFT_SHELL_DEADLINE_MS;
  for (;;) {
    if (deps.signal?.aborted) throw new SpawnCanceled();
    try {
      if ((await deps.procs()).some((name) => !SHELLS.has(name))) return true;
    } catch {
      /* best-effort: a transient process-info failure is no evidence either way — look again */
    }
    if (deps.signal?.aborted) throw new SpawnCanceled();
    if (deps.now() >= deadline) return false;
    await deps.sleep(PANE_LEFT_SHELL_POLL_MS);
  }
}

/**
 * Spawn-handle registry (issue #1852): remembers each `start()`'s authoritative
 * `tabId` + tab label, keyed by the started agent's terminalId, so `stop()` can close
 * the recorded tab WITHOUT rediscovering it through `agent list`. That rediscovery was
 * the leak: a helper that exited (or died milliseconds after `agent.start`) vanishes
 * from `agent list` while its tab persists as a husk — `stop()` then silently no-oped
 * and the tab accumulated until herdr exhausted its FD limit (334 tabs / 1,010 FDs).
 *
 * In-memory by design: entries live exactly as long as the in-process teardown paths
 * that need them; anything orphaned across a Shepherd restart is the orphan-tab
 * sweep's job. Entries are dropped on `stop()` so steady-state size tracks the live
 * agent count.
 */
export class TabLedger {
  private entries = new Map<string, { tabId: string; label: string }>();

  record(terminalId: string, tabId: string, label: string): void {
    if (terminalId && tabId) this.entries.set(terminalId, { tabId, label });
  }

  get(terminalId: string): { tabId: string; label: string } | null {
    return this.entries.get(terminalId) ?? null;
  }

  delete(terminalId: string): void {
    this.entries.delete(terminalId);
  }

  /** Mirror a TAB rename (the label check in `stopViaRecordedTab` compares tab labels). */
  relabel(terminalId: string, label: string): void {
    const e = this.entries.get(terminalId);
    if (e) e.label = label;
  }
}

/**
 * Shared `stop()` body for both drivers (issue #1852): the spawn-recorded tab is the
 * NORMAL teardown path; the fresh `agent list` lookup is only the fallback for handles
 * the ledger doesn't know (re-adopted after a Shepherd restart, legacy callers).
 *
 * - `terminalId === ""` → no-op: cwd-reconcile callers pass `""` deliberately when the
 *   pane is already gone from the live list.
 * - Ledger hit → verify against the live TAB list (which, unlike `agent list`, still
 *   contains an exited helper's husk): recorded tab present with the recorded label →
 *   close it, done — zero `agent list` calls. Tab absent → it died with the daemon or
 *   was already closed; nothing to close. Label mismatch → the id was re-minted by a
 *   restarted daemon (or a rename the ledger missed) — never close on a mismatch; warn
 *   and fall through to the agent-list resolution, which reflects current truth.
 * - A `tabsAsync()` throw (herdr hiccup) also falls through to the agent-list path, so
 *   this is never weaker than the pre-ledger behavior.
 * - Nothing found anywhere → warn: an observable no-op, never a silent one (#1852).
 */
export async function stopViaRecordedTab(
  driver: Pick<IHerdrDriver, "listAsync" | "tabsAsync" | "closeTab">,
  ledger: TabLedger,
  terminalId: string,
): Promise<void> {
  if (!terminalId) return;

  const known = ledger.get(terminalId);
  if (known) {
    let tabs: HerdrTab[] | null = null;
    try {
      tabs = await driver.tabsAsync();
    } catch {
      /* best-effort: transient tab-list failure — fall back to the agent-list path below */
    }
    if (tabs) {
      const tab = tabs.find((t) => t.tabId === known.tabId);
      if (!tab) {
        // Recorded tab no longer exists (daemon restart without restore, or already
        // closed) — nothing to close, nothing leaked.
        ledger.delete(terminalId);
        return;
      }
      if (tab.label === known.label) {
        ledger.delete(terminalId);
        // `allowLastTab`: an operator-initiated stop MUST actually take the agent down. Declining
        // here to spare a workspace would leave a live agent that ignored a stop — a worse failure
        // than the workspace churn, which `ensureWorkspace` repairs on the next spawn (#2039).
        await driver.closeTab(known.tabId, { allowLastTab: true });
        return;
      }
      // Label mismatch: recorded id now denotes some other tab — closing it could kill
      // live work. Drop the unusable entry and resolve from the live agent list instead.
      console.warn(
        `[herdr] stop: recorded tab ${known.tabId} for terminal ${terminalId} is now ` +
          `labeled ${JSON.stringify(tab.label)} (recorded ${JSON.stringify(known.label)}) — ` +
          `not closing it; falling back to agent list`,
      );
      ledger.delete(terminalId);
    }
  }

  const agent = (await driver.listAsync()).find((a) => a.terminalId === terminalId);
  if (agent?.tabId) {
    ledger.delete(terminalId);
    await driver.closeTab(agent.tabId, { allowLastTab: true }); // see above — stop must stop
    return;
  }
  console.warn(
    `[herdr] stop: no live agent and no usable recorded tab for terminal ${terminalId} — ` +
      `teardown is a no-op (orphan sweep will cover any residue)`,
  );
}

/** A plan decision may start only under native thread ownership covering every starter (including
 * independent Codex clients), from the final check through takeover by the child. A capable
 * driver rechecks process exit under that reservation, calls begin() and hands off atomically
 * with the gate comparison. It must not issue an unguarded write or retry. */
export interface PlanDecisionStartGuard {
  threadId: string;
  check(): Promise<"current" | "manual" | "stale">;
  begin(): boolean;
}

export class PlanDecisionStartRefused extends Error {
  constructor(readonly result: "manual" | "stale") {
    super(`Cannot start plan decision: ${result}`);
  }
}

/** Current CLI and socket protocols have no native thread reservation. Even positive evidence
 * of a previous exit can go stale while the workspace, tab and script are being prepared. */
export async function refuseUnreservedPlanDecision(guard: PlanDecisionStartGuard): Promise<never> {
  const state = await guard.check();
  throw new PlanDecisionStartRefused(state === "stale" ? "stale" : "manual");
}

export type GuardedPlanDecisionStart = (
  name: string,
  cwd: string,
  argv: string[],
  env: Record<string, string>,
  opts: HerdrStartOptions & { planDecision: PlanDecisionStartGuard },
) => Promise<HerdrAgent>;

/**
 * Per-spawn options for `start()`.
 *
 * `signal` exists for ONE reason: a trusted spawn resolves by waiting for herdr's own detection
 * (`resolveByAutoDetect`), which can sit for the full 30s budget. Without a signal reaching that
 * loop, "cancel" in the New Task dialog could only take effect between phases — i.e. never, during
 * the one phase an operator actually wants to escape.
 */
export interface HerdrStartOptions {
  signal?: AbortSignal;
  unsetEnv?: readonly string[];
  planDecision?: PlanDecisionStartGuard;
}

/**
 * Public method surface of `HerdrDriver`, extracted so the socket-backed
 * driver (`SocketHerdrDriver`, issue #1529) implements the same contract behind the existing seam —
 * callers keep using `Pick<HerdrDriver, …>` today; nothing about them changes.
 */
export interface IHerdrDriver {
  /** Positive exit evidence for this exact native thread and process instance. Drivers with
   * only foreground names, pane snapshots or an empty agent list leave this absent. */
  planDecisionProcessEnded?(
    sessionId: string,
    threadId: string,
    terminalId: string,
  ): Promise<boolean>;
  startPlanDecision?: GuardedPlanDecisionStart;
  /** Every live agent (`agent list`). The read surface is async-only (#3127): a blocking read
   *  stalls Bun's single loop for as long as herdr takes to answer. */
  listAsync(): Promise<HerdrAgent[]>;
  /** Every tab, including husks with no live agent (`tab list`). */
  tabsAsync(): Promise<HerdrTab[]>;
  paneForegroundProcs(paneId: string): Promise<string[]>;
  /** Push a Shepherd-derived lifecycle state to a pane's registered agent (`pane report-agent
   *  --state`, issue #1891). Used for externally-registered sandboxed 0.7.5 agents whose
   *  `agent_status` herdr cannot advance on its own. */
  reportAgentState(paneId: string, agentName: string, state: RequestPaneAgentState): Promise<void>;
  /** Spawn an agent (issue #1553: async — socket-backed when the socket driver is active,
   *  else non-blocking CLI). Returns the started `HerdrAgent`. */
  start(
    name: string,
    cwd: string,
    argv: string[],
    env?: Record<string, string>,
    opts?: HerdrStartOptions,
  ): Promise<HerdrAgent>;
  /** Write literal text to an agent's PTY (issue #1567: async — socket-backed when
   *  the socket driver is active, else non-blocking CLI). Callers that deliver a multi-send
   *  sequence (bracket-paste then CR) must serialize the pair — see `SessionService.sendSteerTo`. */
  send(target: string, text: string): Promise<void>;
  readAsync(target: string, source?: "visible" | "recent", lines?: number): Promise<string>;
  readRecentHistory?(
    target: string,
    visible: string,
    menuRow: number,
    previousBoundary?: number,
  ): Promise<PositionedPaneHistory | null>;
  stop(terminalId: string): Promise<void>;
  relabel(terminalId: string, newName: string): Promise<void>;
  /** Close a tab, declining when it is the last in its workspace unless `allowLastTab` —
   *  see `HerdrDriver.closeTab` (#2039). */
  closeTab(tabId: string, opts?: { allowLastTab?: boolean }): Promise<void>;
  /** Every pane across all tabs (`pane list`), including idle shell panes left behind by exited
   *  agents. */
  panesAsync(): Promise<HerdrPane[]>;
  /** Spawn a bare shell tab (clean terminal, pane-direct): `tab create` ONLY — deliberately no
   *  `agent start` (herdr hosts only known agent CLIs, and a shell needs none). The fresh tab's
   *  root pane IS an interactive shell at `cwd`; callers attach via the pane-level socket
   *  transport (`terminal session control <paneId>`), never `agent attach`. */
  startShellTab(cwd: string, label: string, env?: Record<string, string>): Promise<HerdrShellTab>;
}

/** Read-only evidence tied to absolute rows in a single pane. Never part of an API response. */
export interface PositionedPaneHistory {
  paneId: string;
  terminalId: string;
  width: number;
  boundary: number;
  origin: string;
  preceding: string;
  previous: { preceding: string; appended: string } | null;
}

/** The result of a clean-terminal `tab create` — the root pane IS the shell. `cwd` echoes what
 *  herdr reports back for that pane so the caller can assert it matches the requested repo. */
export interface HerdrShellTab {
  tabId: string;
  paneId: string;
  terminalId: string;
  cwd: string;
}

export class HerdrDriver implements IHerdrDriver {
  /** Serializes `start` so concurrent spawns can't race the workspace/tab orchestration
   *  now that the writes are async (issue #1553); see `createSerializer`. */
  private serializeStart = createSerializer();

  /** Serializes `closeTab` so concurrent reapers can't both clear the last-tab check and
   *  delete the workspace between them (#2039). Separate from `serializeStart` — a spawn
   *  rollback calls `closeTab` from inside that chain. */
  private serializeClose = createSerializer();

  /** Spawn-handle registry: authoritative tabId per started terminalId (#1852). */
  private ledger = new TabLedger();

  constructor(
    private asyncRunner: AsyncRunner = defaultAsyncRunner,
    /** Injectable delay for the trusted-spawn auto-detect poll; overridden in tests to run instantly. */
    private sleep: (ms: number) => Promise<void> = (ms) => defaultSleep(ms, { unref: true }),
    /** Injectable clock for the auto-detect deadline; tests pair it with a fake `sleep`. */
    private now: () => number = Date.now,
  ) {}

  /** `agent list` via `asyncRunner`, so it never blocks Bun's single loop. */
  async listAsync(): Promise<HerdrAgent[]> {
    return parseAgents(JSON.parse(await this.asyncRunner(["agent", "list"]))?.result);
  }

  /** Every tab in the workspace — including husks with no live agent (`tab list`). */
  async tabsAsync(): Promise<HerdrTab[]> {
    return parseTabs(JSON.parse(await this.asyncRunner(["tab", "list"]))?.result);
  }

  /** Every pane across all tabs (`pane list`). Includes idle shell panes left behind by exited agents. */
  async panesAsync(): Promise<HerdrPane[]> {
    return this.parsePanes(JSON.parse(await this.asyncRunner(["pane", "list"])));
  }

  private parsePanes(parsed: { result?: { panes?: HerdrRecord[] } } | null): HerdrPane[] {
    const panes = parsed?.result?.panes ?? [];
    return panes.map((p: HerdrRecord) => ({
      paneId: p.pane_id ?? "",
      tabId: p.tab_id ?? "",
      // Normalized to absent, never `?? ""` — see HerdrPane.label (#2029). `?? undefined` also
      // keeps a schema-permitted JSON `null` out of a field typed `string | undefined`.
      label: p.label ?? undefined,
      cwd: p.cwd ?? "",
      agentStatus: (p.agent_status ?? "unknown") as HerdrState,
    }));
  }

  /**
   * Async: returns the foreground process **names** in a pane (`pane process-info`).
   * For a husk pane (idle shell) this is `["zsh"]`; for a live agent pane it includes
   * `"claude"` and companion processes.
   *
   * A JSON parse failure (missing/malformed reply) returns `[]` — the caller can treat
   * an unreadable pane as "no known foreground processes". A thrown CLI error (e.g.
   * herdr lacks the subcommand) **propagates** — callers must distinguish "shell-only"
   * (`["zsh"]`) from "subcommand unavailable" (throw).
   */
  async paneForegroundProcs(paneId: string): Promise<string[]> {
    const out = await this.asyncRunner(["pane", "process-info", "--pane", paneId]);
    try {
      return parseProcs(JSON.parse(out)?.result);
    } catch {
      return [];
    }
  }

  /**
   * Push a Shepherd-derived lifecycle state onto a pane's registered agent (issue #1891). Mirrors the
   * arg shape of the register pair (`pane report-agent <paneId> --source shepherd --agent <name>
   * --state <state>`; the paneId is a leading positional before the flags — CLI quirk). Used only for
   * externally-registered sandboxed 0.7.5 agents, whose `agent_status` herdr freezes at registration
   * (its pane/PID view is `bwrap`), so `agent list` reflects reality only if Shepherd reports it.
   */
  async reportAgentState(
    paneId: string,
    agentName: string,
    state: RequestPaneAgentState,
  ): Promise<void> {
    await this.asyncRunner([
      "pane",
      "report-agent",
      paneId,
      "--source",
      "shepherd",
      "--agent",
      agentName,
      "--state",
      state,
    ]);
  }

  /**
   * herdr ≥0.6 refuses `tab create` with `workspace_not_found: no active workspace`
   * unless a workspace exists. A fresh daemon — or one restarted after an update —
   * has none, so the very first New Task after a herdr restart used to 500. Create a
   * "shepherd" workspace on demand. Idempotent: skips when any workspace already exists.
   */
  private async ensureWorkspace(cwd: string | null): Promise<void> {
    let workspaces: unknown[];
    try {
      workspaces =
        JSON.parse(await this.asyncRunner(["workspace", "list"]))?.result?.workspaces ?? [];
    } catch {
      workspaces = []; // unparseable/empty reply → treat as "none", create one
    }
    if (workspaces.length === 0) {
      // `--cwd` is OPTIONAL (probe-verified against a live 0.8.0 daemon: herdr falls back to the
      // server's own cwd and the workspace is immediately usable for `tab create`). A null cwd must
      // therefore still create — the post-teardown restore has no cwd to offer when herdr reports
      // the closed pane without one, and skipping the create there is exactly the
      // workspace-loss the restore exists to prevent.
      const args = ["workspace", "create"];
      if (cwd) args.push("--cwd", cwd);
      args.push("--label", "shepherd", "--no-focus");
      await this.asyncRunner(args);
    }
  }

  /** Bounded-retry wrapper around `agent start` that evicts same-named squatter agents
   *  when herdr rejects with `agent_name_taken`. Up to 3 attempts; no sleep between them
   *  (the herdr round-trips provide real-world spacing). */
  private async startAgentWithCollisionRetry(
    name: string,
    tabId: string,
    cwd: string,
    wrapped: string[],
  ): Promise<HerdrAgent> {
    const agentStartArgs = [
      "agent",
      "start",
      name,
      "--tab",
      tabId,
      "--cwd",
      cwd,
      "--no-focus",
      "--",
      ...wrapped,
    ];
    const MAX_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        const parsed = JSON.parse(await this.asyncRunner(agentStartArgs));
        const agent = parseAgentInfo(parsed?.result?.agent);
        if (!agent.terminalId || agent.tabId !== tabId) {
          throw new Error(`herdr: agent start returned an invalid agent for tab ${tabId}`);
        }
        return agent;
      } catch (err) {
        if (!isNameTakenError(err) || attempt === MAX_ATTEMPTS - 1) {
          // Non-name-taken error → propagate immediately; or attempts exhausted → propagate
          throw err;
        }
        // Evict squatter(s) by name — never by regex-parsing the error string. Resolved through
        // `agentsHoldingName`, so an `agent list` that carries no `name` still identifies them by
        // TAB label (#2033). OUR just-created tab is excluded: it was labelled with the same name
        // moments ago, so it matches the label branch by construction.
        const labels = await readTabLabels(this);
        const squatters = agentsHoldingName(await this.listAsync(), name, () => labels).filter(
          (a) => a.tabId !== tabId,
        );
        for (const sq of squatters) await this.closeTab(sq.tabId, { allowLastTab: true });
      }
    }
    throw new Error(`herdr: agent start exhausted retries for ${name}`);
  }

  /** See IHerdrDriver.startShellTab. Rides the same start serializer as agent spawns — tab
   *  orchestration on the shared workspace must not interleave (issue #1553). */
  async startShellTab(
    cwd: string,
    label: string,
    env?: Record<string, string>,
  ): Promise<HerdrShellTab> {
    return this.serializeStart(() => this.startShellTabImpl(cwd, label, env));
  }

  private async startShellTabImpl(
    cwd: string,
    label: string,
    env?: Record<string, string>,
  ): Promise<HerdrShellTab> {
    await this.ensureWorkspace(cwd);
    // `--env` can only set, never unset: blank the daemon's possibly stale SHEPHERD_TOKEN (#4167,
    // see buildWrappedArgv) — the CLI treats an empty value as absent and uses the profile.
    const args = ["tab", "create", "--cwd", cwd, "--label", label, "--no-focus"];
    args.push("--env", "SHEPHERD_TOKEN=");
    for (const [k, v] of Object.entries(env ?? {})) args.push("--env", `${k}=${v}`);
    const created = JSON.parse(await this.asyncRunner(args));
    const tabId: string | undefined = created?.result?.tab?.tab_id;
    const pane = created?.result?.root_pane ?? {};
    const paneId: string | undefined = pane.pane_id;
    const terminalId: string | undefined = pane.terminal_id;
    if (!tabId || !paneId || !terminalId) {
      // A half-created tab must not linger — roll it back so a failed create leaves nothing.
      // allowLastTab: undoing OUR own just-created tab, so the last-tab guard (#2039) must not
      // turn "leaves nothing" into a permanent orphan.
      // best-effort: rollback only; the incomplete-pane error below is what surfaces
      if (tabId) await this.closeTab(tabId, { allowLastTab: true }).catch(() => {});
      throw new Error(`herdr: tab create returned an incomplete shell pane for ${label}`);
    }
    try {
      recordPowerPane(paneId);
    } catch (error) {
      // best-effort: rollback only; the recordPowerPane error rethrown below is what surfaces
      await this.closeTab(tabId, { allowLastTab: true }).catch(() => {});
      throw error;
    }
    return { tabId, paneId, terminalId, cwd: pane.cwd ?? "" };
  }

  /**
   * Spawn an agent (issue #1553: `async` — non-blocking via `asyncRunner`). Serialized so
   * concurrent spawns can't race the workspace/tab orchestration (the async yield points
   * removed the implicit mutual exclusion the blocking sync path had).
   */
  async start(
    name: string,
    cwd: string,
    argv: string[],
    env?: Record<string, string>,
    opts?: HerdrStartOptions,
  ): Promise<HerdrAgent> {
    // Refuse loudly on a herdr too new to spawn on at all (see HerdrSpawnUnsupportedError / #1889).
    // Steering/reading existing agents still works.
    if (!herdrSpawnSupported()) throw new HerdrSpawnUnsupportedError(detectedHerdrVersion());
    return this.serializeStart(() =>
      // 0.7.5 (protocol 17) can't launch the wrapped argv through `agent start`; use the
      // external-registration path instead (#1890). ≤0.7.4 keeps the byte-identical legacy path.
      herdrUsesExternalRegistrationSpawn()
        ? this.startImpl075(name, cwd, argv, env, opts)
        : this.startImpl(name, cwd, argv, env, opts),
    );
  }

  readonly startPlanDecision: GuardedPlanDecisionStart = this.start;

  /**
   * Create a dedicated full-width tab for one agent and return its id + root pane id. Shared by both
   * spawn paths (the ≤0.7.4 `agent start` split and the 0.7.5 `pane run`). Each agent gets its OWN
   * tab so its pane spans the full herdr window width: a `--tab`-less `agent start` splits the active
   * tab, so agents pile up as side-by-side panes each ~window/N wide — and that split-fixed width
   * (not the browser's attach size) is what the PTY renders at, so the HUD terminal comes out
   * tall-and-narrow and resizing the browser can't widen it. Throws if herdr returns no `tab_id`
   * (nothing created yet, so nothing to roll back).
   */
  private async createDedicatedTab(
    name: string,
    cwd: string,
  ): Promise<{ tabId: string; rootPaneId: string | undefined }> {
    const created = JSON.parse(
      await this.asyncRunner(["tab", "create", "--cwd", cwd, "--label", name, "--no-focus"]),
    );
    const tabId: string | undefined = created?.result?.tab?.tab_id;
    if (!tabId) throw new Error(`herdr: tab create returned no tab_id for ${name}`);
    const rootPaneId: string | undefined = created?.result?.root_pane?.pane_id;
    return { tabId, rootPaneId };
  }

  /**
   * herdr 0.7.5 (protocol 17) spawn via EXTERNAL REGISTRATION (#1890). `agent start --kind` can't
   * express Shepherd's `env`-shim + `bwrap` argv wrap, so instead: `tab create` → run the wrapped
   * argv in the tab's root pane once its shell is ready → register the agent
   * (`report-agent-session` + `report-agent`) so `agent list` surfaces it (the membrane's
   * `--unshare-pid` hides `claude` from herdr's passive detection) → resolve the started `HerdrAgent`
   * from the live list by `pane_id`. Preserves the dedicated-tab + `TabLedger` teardown semantics of
   * the ≤0.7.4 path; the wrapped argv (`buildWrappedArgv`) flows into `pane run` byte-identically.
   * Unlike the ≤0.7.4 path there is NO leftover shell pane to close — `pane run` reuses the tab's
   * root pane as the agent pane.
   */
  private async startImpl075(
    name: string,
    cwd: string,
    argv: string[],
    env?: Record<string, string>,
    opts?: HerdrStartOptions,
  ): Promise<HerdrAgent> {
    await this.ensureWorkspace(cwd);
    // Cancellation is checked at DEFINED points only — here (nothing created yet) and once per
    // auto-detect poll — never midway through a sub-step, so a cancel can't strand half a spawn.
    if (opts?.signal?.aborted) throw new SpawnCanceled();
    // Dedicated full-width tab per agent (same rationale as the ≤0.7.4 path). No --env: the wrapped
    // argv carries every env var itself (the `env …` shim, or bwrap `--setenv`), so the shell pane's
    // own environment is irrelevant to the launched process.
    const { tabId, rootPaneId } = await this.createDedicatedTab(name, cwd);

    // The tab already exists, so on ANY post-create failure we must close it — otherwise it lingers
    // forever as an empty husk. (Mirrors the ≤0.7.4 rollback.) A missing root pane is such a failure,
    // so it is checked INSIDE the try to get the same rollback.
    try {
      // On 0.7.5 the tab's root pane IS the agent pane (`pane run` reuses it) — not a leftover to
      // close, so a missing one is fatal.
      const paneId = rootPaneId;
      if (!paneId) throw new Error(`herdr: tab create returned no root pane for ${name}`);
      recordPowerPane(paneId);
      const wrapped = buildWrappedArgv(argv, env, opts?.unsetEnv);
      await this.runInReadyPane(paneId, wrapped, opts?.planDecision);
      // Second defined checkpoint. It matters most for the SANDBOXED branch below, which resolves
      // through a quick registration rather than a poll loop and would otherwise hand back a live
      // agent for a spawn the operator already cancelled. Throwing here lands in the catch, which
      // closes the tab — taking the process that `pane run` just launched with it.
      if (opts?.signal?.aborted) throw new SpawnCanceled();
      // A sandboxed spawn wraps the agent in `bwrap`, whose pane foreground hides `claude` from
      // herdr's detection — herdr can NEVER auto-detect it, so we must externally register it (and
      // Shepherd owns its lifecycle state via #1891). A TRUSTED spawn's foreground IS the agent
      // binary, which herdr auto-detects on its own: registering + pinning `--state` there would
      // SUPPRESS herdr's detection and freeze the status at `working` (herdr won't accept a client
      // de-escalation back to idle). So for trusted we register NOTHING and let herdr own the status
      // exactly as it did on ≤0.7.4 — resolving the spawn by waiting for auto-detection instead.
      // See docs/adr/0002-shepherd-owns-status-only-for-sandboxed-sessions.md.
      const sandboxed = argv.includes("bwrap");
      const agent = sandboxed
        ? await this.resolveByRegistration(paneId, name, opts?.signal)
        : await this.resolveByAutoDetect(paneId, name, opts?.signal);
      // Retain the authoritative spawn handle (#1852): the tab is ours even if the process inside
      // dies before it next appears in `agent list`.
      this.ledger.record(agent.terminalId, tabId, name);
      recordPowerPane(agent.paneId);
      return agent;
    } catch (err) {
      await this.closeTab(tabId, { allowLastTab: true }); // roll back OUR just-created tab fully (#2039)
      throw err;
    }
  }

  /**
   * Sandboxed 0.7.5 resolve: externally register the agent (`report-agent-session` + `report-agent
   * --state working`), which both surfaces it in `agent list` immediately AND establishes Shepherd's
   * lifecycle authority (herdr can't detect the bwrap'd agent, so Shepherd owns its state — #1891).
   * Resolve from the live list, joining on the pane_id we ran in; its terminal_id is Shepherd's key.
   * Takes the RAW name and sanitizes at the RPC boundary below, so the collision retry keeps the
   * raw form its TAB-label lookup needs (#2033). Registers only once the pane has left its shell
   * (`awaitPaneLeftShell`, herdr #4687).
   */
  private async resolveByRegistration(
    paneId: string,
    rawName: string,
    signal?: AbortSignal,
  ): Promise<HerdrAgent> {
    const left = await awaitPaneLeftShell({
      procs: () => this.paneForegroundProcs(paneId),
      sleep: this.sleep,
      now: this.now,
      signal,
    });
    if (!left) {
      console.warn(`[herdr] pane ${paneId} (${rawName}) never left its shell; registering anyway`);
    }
    await this.registerAgentWithCollisionRetry(paneId, rawName);
    const agent = (await this.listAsync()).find((a) => a.paneId === paneId);
    if (!agent || !agent.terminalId) {
      throw new Error(`herdr: agent list has no registered agent for pane ${paneId} (${rawName})`);
    }
    return agent;
  }

  /**
   * Trusted 0.7.5 resolve: register NOTHING and wait for herdr's own output-based detection to
   * surface the agent (it reads the claude TUI, which renders a few seconds after `pane run`). This
   * hands full status ownership to herdr — identical to the ≤0.7.4 model — so working/idle/blocked
   * track natively with no client push. Bounded poll (herdr's own `agent start --kind` uses a 30s
   * readiness budget, mirrored here); each `listAsync` is a real round-trip, paced by `sleep`.
   *
   * This is the wait an operator sees as "starting…" in the New Task dialog, so `signal` is checked
   * once per round: without it a cancel could only take effect after this loop had already run its
   * full budget, which is precisely what makes the wait feel like a hang.
   */
  private async resolveByAutoDetect(
    paneId: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<HerdrAgent> {
    const DEADLINE_MS = 30_000;
    const POLL_MS = 500;
    // Wall-clock deadline: each `listAsync` is a real round-trip, so counting only the sleeps
    // would stretch the budget by every list call's latency.
    const deadline = this.now() + DEADLINE_MS;
    for (;;) {
      if (signal?.aborted) throw new SpawnCanceled();
      const agent = (await this.listAsync()).find((a) => a.paneId === paneId);
      if (agent?.terminalId) return agent;
      if (this.now() >= deadline) break;
      await this.sleep(POLL_MS);
    }
    throw new Error(`herdr: agent for pane ${paneId} (${name}) not auto-detected within 30s`);
  }

  /**
   * Run `wrapped` in `paneId` once its shell is ready. Readiness is guaranteed by a bounded retry of
   * `pane run` itself, retrying on ANY failure — deliberately name-independent so it does not hinge
   * on herdr's exact busy-error code or prompt string (both unverified). No sleep between attempts:
   * each failed `pane run` is a real herdr round-trip, which provides the spacing (same rationale as
   * the ≤0.7.4 collision retry). A `pane run` that reaches the shell either launches the command or
   * rejects before executing, so a retry never double-launches. CLI quirk: the `pane_id` positional
   * precedes any flags — here it precedes the command argv.
   */
  private async runInReadyPane(
    paneId: string,
    wrapped: string[],
    guard?: PlanDecisionStartGuard,
  ): Promise<void> {
    // herdr's `pane run` TYPES the command into the pane's interactive shell (it does not execvp the
    // argv). Two consequences, both handled by `spawnCommandLine`:
    //  - a raw multi-arg spread (`...wrapped`) would be space-joined UNQUOTED, shattering any element
    //    with whitespace or a newline (e.g. claude's multi-line `--append-system-prompt`);
    //  - the typed line hits the tty's CANONICAL-mode `MAX_INPUT` (~1024 bytes on Darwin), which our
    //    multi-KB spawn line silently overran — truncated mid-`--settings`, unterminated quote, no
    //    `claude`, 30s auto-detect timeout (#1967).
    // So the argv goes into a throwaway script and only `sh '<path>'` is typed. Written ONCE, before
    // the retry loop: a rejected `pane run` never executed the script, so it is still on disk for the
    // next attempt (and self-deletes the moment it does run).
    const script = await prepareSpawnScript(wrapped);
    if (guard) await refuseUnreservedPlanDecision(guard).finally(script.discard);
    const cmdline = script.command;
    const MAX_ATTEMPTS = 3;
    let lastErr: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        await this.asyncRunner(["pane", "run", paneId, cmdline]);
        return;
      } catch (err) {
        if (isArgvTooLarge(err)) throw oversizedFromArgv(err, wrapped) ?? err;
        lastErr = err;
      }
    }
    throw lastErr ?? new Error(`herdr: pane run failed for pane ${paneId}`);
  }

  /**
   * Register an externally-launched agent so `agent list` surfaces it: `pane report-agent-session`
   * (establishes the agent session) then `pane report-agent --state working` (sets its live state).
   * Both take the `pane_id` positional BEFORE the flags (CLI quirk). Bounded retry mirrors the
   * ≤0.7.4 name-collision breaker but at the REGISTER step — on 0.7.5 the `--agent` name is bound
   * here, not at spawn, and our tab/pane/`claude` are already live — so a collision re-runs ONLY the
   * register pair (never tab-create/pane-run) after evicting same-named squatters. Whether
   * `report-agent(-session)` even emits `agent_name_taken` is unverified — measured by the
   * `herdr:compat` L10 probe since #2033; because the name is sanitized below AND de-duped upstream
   * (`uniqueName`) and each spawn registers a freshly-created pane, a real collision is expected to
   * be rare/absent, and the retry collapses to a single pass otherwise.
   */
  private async registerAgentWithCollisionRetry(paneId: string, rawName: string): Promise<void> {
    // herdr's name grammar is bound HERE, not at spawn — so this is the sanitize boundary. The raw
    // name is kept for the collision lookup below, which reads TAB labels (raw) (#2033).
    const agentName = sanitizeHerdrAgentName(rawName);
    // Opaque per-pane associator: claude's own session id is unknown at spawn, and herdr only echoes
    // this back on the agent record — keeping agent_status fresh via a real session id is a separate
    // child (#1889). Stable + unique per spawn (one pane per spawn).
    const agentSessionId = `shepherd-${paneId}`;
    const MAX_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        await this.asyncRunner([
          "pane",
          "report-agent-session",
          paneId,
          "--source",
          "shepherd",
          "--agent",
          agentName,
          "--agent-session-id",
          agentSessionId,
        ]);
        await this.asyncRunner([
          "pane",
          "report-agent",
          paneId,
          "--source",
          "shepherd",
          "--agent",
          agentName,
          "--state",
          "working",
        ]);
        return;
      } catch (err) {
        if (!isNameTakenError(err) || attempt === MAX_ATTEMPTS - 1) throw err;
        // Evict squatter(s) by name — never by regex-parsing the error string — then re-run the
        // register pair against our existing pane. Keyed through `agentsHoldingName` on the RAW
        // name: 0.7.5 sends no `agent.name`, so the squatter is identified by its TAB label (which
        // carries the raw name) compared in the sanitized space the registration binds (#2033).
        // OUR OWN pane is excluded — its tab carries the same label.
        const labels = await readTabLabels(this);
        const squatters = agentsHoldingName(await this.listAsync(), rawName, () => labels).filter(
          (a) => a.paneId !== paneId,
        );
        for (const sq of squatters) await this.closeTab(sq.tabId, { allowLastTab: true });
      }
    }
  }

  private async startImpl(
    name: string,
    cwd: string,
    argv: string[],
    env?: Record<string, string>,
    opts?: HerdrStartOptions,
  ): Promise<HerdrAgent> {
    // herdr needs an active workspace before any tab can be created — guarantee one.
    await this.ensureWorkspace(cwd);
    // a fresh tab opens with an empty shell pane; `agent start --tab` splits it, so
    // we close that leftover pane afterward to leave the agent as the sole pane
    const { tabId, rootPaneId } = await this.createDedicatedTab(name, cwd);

    // `agent start` can fail (e.g. name-taken exhaustion). The tab already exists, so on
    // failure we must close it — otherwise it lingers forever as an empty husk with no
    // claude in it.
    try {
      // Byte-identical spawn to the socket path — see `buildWrappedArgv`.
      const wrapped = buildWrappedArgv(argv, env, opts?.unsetEnv);
      // Collision-breaker: if herdr rejects with `agent_name_taken` (a stale same-named
      // agent is still registered — e.g. shepherd restarted while an interactive `claude`
      // was running), resolve the squatter(s) by name from `list()`, close their tabs
      // (which both kills the orphan via --die-with-parent and synchronously releases the
      // name), then retry. Bounded at 3 total attempts.
      // Capture the authoritative handle before root-pane cleanup: a fast role can already be
      // absent from agent.list, and closing the remaining shell pane can remove the whole tab.
      if (opts?.planDecision) await refuseUnreservedPlanDecision(opts.planDecision);
      const agent = await this.startAgentWithCollisionRetry(name, tabId, cwd, wrapped);
      // Retain the authoritative spawn handle (#1852): the tab exists and is ours even
      // if the process inside dies before it ever appears in `agent list`.
      this.ledger.record(agent.terminalId, tabId, name);
      recordPowerPane(agent.paneId);

      if (rootPaneId && !isHeadlessCodexExec(argv)) {
        try {
          await this.asyncRunner(["pane", "close", rootPaneId]);
        } catch {
          /* best-effort: agent still runs if the shell pane lingers, just at split width */
        }
      }

      return agent;
    } catch (err) {
      await this.closeTab(tabId, { allowLastTab: true }); // roll back OUR just-created tab fully (#2039)
      throw err;
    }
  }

  /**
   * Map a session `terminal_id` to the target the current herdr wants for read/send/relabel. ≤0.7.4:
   * identity (`terminal_id` is the target). 0.7.5: the `pane_id` — `terminal_id`/label are rejected
   * as `agent_not_found` (#1890) — resolved from a fresh `agent list`. Returns null on 0.7.5 when the
   * agent is gone (no live pane), so callers can no-op/throw rather than issue a doomed CLI call.
   */
  private async resolveTargetAsync(terminalId: string): Promise<string | null> {
    if (!herdrUsesExternalRegistrationSpawn()) return terminalId;
    return resolvePaneId(await this.listAsync(), terminalId);
  }

  /**
   * Write literal text to an agent's PTY (no implicit Enter). Async since #1567 — spawns via
   * `asyncRunner` so a steer never blocks Bun's loop, matching the other async writes. On 0.7.5 the
   * write goes through `pane send-text` / `pane send-keys` against the resolved `pane_id`
   * (`agent send` returns `agent_not_ready` on a registered-but-undetected sandboxed agent — #1890);
   * `send` is never best-effort, so a gone pane throws rather than silently dropping the steer.
   */
  async send(target: string, text: string): Promise<void> {
    if (!herdrUsesExternalRegistrationSpawn()) {
      await this.asyncRunner(["agent", "send", target, text]);
      return;
    }
    const paneId = resolvePaneId(await this.listAsync(), target);
    if (!paneId) throw new Error(`herdr: no live pane for terminal ${target} (send)`);
    const write = classifyPaneWrite(text);
    await this.asyncRunner(
      write.kind === "keys"
        ? ["pane", "send-keys", paneId, ...write.keys]
        : ["pane", "send-text", paneId, write.text],
    );
  }

  /** The `agent read` argv. */
  private readArgs(target: string, source: "visible" | "recent", lines: number): string[] {
    return [
      "agent",
      "read",
      target,
      "--format",
      "text",
      "--source",
      source,
      "--lines",
      String(lines),
    ];
  }

  /** Extract the buffer text from a herdr `agent read` reply (raw output on a parse miss). */
  private parseRead(out: string): string {
    try {
      return parseReadText(JSON.parse(out)?.result);
    } catch {
      return out;
    }
  }

  /** Read an agent's terminal buffer as plain text (default: the visible viewport). On 0.7.5 the
   *  same `agent read` command targets the resolved `pane_id` (#1890); a gone pane reads as `""`. */
  async readAsync(
    target: string,
    source: "visible" | "recent" = "visible",
    lines = 200,
  ): Promise<string> {
    const resolved = await this.resolveTargetAsync(target);
    if (resolved === null) return "";
    return this.parseRead(await this.asyncRunner(this.readArgs(resolved, source, lines)));
  }

  /**
   * Best-effort teardown of the agent backing a terminal id. Closes the agent's whole
   * TAB, not just its pane: every agent gets its own dedicated tab, so closing only the
   * pane left an empty husk tab behind. For a spawn this driver started, the tab recorded
   * at `start()` is the NORMAL path — verified against the live tab list and closed
   * directly, with no dependency on the agent still being present in `agent list` (an
   * exited helper vanishes from that list while its husk tab persists — the #1852 leak).
   * Unknown handles fall back to the fresh agent-list resolution; a full miss warns
   * instead of silently no-oping. See {@link stopViaRecordedTab}.
   */
  async stop(terminalId: string): Promise<void> {
    await stopViaRecordedTab(this, this.ledger, terminalId);
  }

  /**
   * Rename a live agent and its dedicated tab so a background re-name (the LLM namer)
   * is reflected in the herdr UI, not just shepherd's DB. Resolves the agent (and its
   * tabId) FRESH from the live list by terminal id — the live list is the source of truth;
   * a cached tabId may be stale. Best-effort: a dead/already-renamed agent must never
   * crash the caller, so every step is guarded.
   */
  async relabel(terminalId: string, newName: string): Promise<void> {
    let agent;
    try {
      agent = (await this.listAsync()).find((a) => a.terminalId === terminalId);
    } catch {
      return;
    }
    if (!agent) return;
    // 0.7.5: `agent rename` must target the pane_id and the agent label must satisfy herdr's name
    // grammar (#1890). ≤0.7.4: byte-identical — target the terminal_id with the raw name. The TAB
    // rename below always uses the raw, human-facing label (tab labels are unconstrained).
    const external = herdrUsesExternalRegistrationSpawn();
    const renameTarget = external ? agent.paneId : terminalId;
    const agentLabel = external ? sanitizeHerdrAgentName(newName) : newName;
    if (renameTarget) {
      try {
        await this.asyncRunner(["agent", "rename", renameTarget, agentLabel]);
      } catch {
        /* best-effort: agent rename is cosmetic; a failure keeps the old label */
      }
    }
    if (agent.tabId) {
      try {
        await this.asyncRunner(["tab", "rename", agent.tabId, newName]);
        // Mirror the successful TAB rename so the ledger label keeps matching the live
        // tab (the stop() fallback refuses to close on a label mismatch, #1852).
        this.ledger.relabel(terminalId, newName);
      } catch {
        /* best-effort: tab rename is cosmetic; the ledger keeps the old, still-matching label */
      }
    }
  }

  /**
   * Best-effort: close a tab by id (takes its panes + any agent down with it), DECLINING the close
   * when it would be the last tab in its workspace — see {@link isLastTabInWorkspace}.
   *
   * Serialized, and that is load-bearing rather than tidiness: every reaper is launched
   * fire-and-forget with `void` (`standalone-critic`, the boot label reaps), so
   * several run concurrently at boot. On a workspace down to its final two tabs, an unserialized
   * read-then-close lets both observers see two tabs, both conclude they are not closing the last
   * one, and together delete the workspace. Chaining makes the check and the close atomic, so the
   * second caller re-reads only after the first close has settled and then declines.
   *
   * Its OWN chain, never `serializeStart`: `startImpl`/`startImpl075`/`startShellTabImpl` call
   * `closeTab` to roll back an orphan tab while already inside `serializeStart`, so sharing one
   * chain would deadlock.
   *
   * Fails OPEN — a `tabsAsync()` throw falls through to the close. That failure means herdr is
   * effectively unreachable (so the close fails anyway), and declining instead would leak orphans.
   *
   * `allowLastTab` skips the DECLINE (never the serialization). The dividing line is whether a LIVE
   * process has to die for the caller to succeed — if it does, declining does not "play it safe",
   * it strands that process. `tab-reaper` deliberately spares any tab holding a non-shell proc, so
   * nothing else ever reclaims one. Three classes pass it:
   *  - TEARDOWN that must actually tear down — `stopViaRecordedTab` (both its recorded-tab and
   *    agent-list arms) and the clean-terminal arm of session archive.
   *  - EVICTION of a live squatter whose NAME we need — the `agent_name_taken` retries in both
   *    drivers, and `ReviewService.reapOrphans`, whose own comment is "free the name AND kill the
   *    still-alive claude process". Eviction is the only thing that changes state between retry
   *    attempts, so a declined close turns the retry into a no-op loop and the spawn fails named;
   *    for the reviewer that is the sticky `agent_name_taken` class (#751).
   *  - ROLLBACK of a tab we ourselves just created — the agent-spawn rollback in both drivers,
   *    `startShellTabImpl`'s half-created tab, and the clean-terminal session-row rollback in
   *    `SessionService`. Undoing our own creation must leave nothing, not a permanent orphan.
   *
   * None of them costs the operator their workspace: when a bypass closes a SOLE tab — the case
   * where herdr 0.8.0 takes the workspace with it (#1760) — `ensureWorkspace` puts one straight
   * back, so the process still dies and the operator is never left workspace-less. It is
   * idempotent, so it no-ops on 0.7.5 (which refuses the close) and whenever a workspace survives.
   * Two limits worth knowing: it creates only when ZERO workspaces remain, so a deleted workspace
   * is not restored while another survives; and its create races `start`'s own `ensureWorkspace`
   * (different serializer chains), which can yield two workspaces — benign and self-limiting.
   *
   * What KEEPS the guard is housekeeping of tabs holding no live process we need: the husk and
   * transient reapers, and doc-agent's husk cleanup.
   */
  async closeTab(tabId: string, opts: { allowLastTab?: boolean } = {}): Promise<void> {
    return this.serializeClose(async () => {
      // Set once we are knowingly closing a workspace's sole tab. `cwd` may be null — herdr reports
      // pane `cwd` as optional/nullable — but the REBUILD is unconditional: gating it on a truthy
      // cwd would silently drop the operator's workspace on exactly the response shape the protocol
      // permits, which is the loss this restore exists to prevent.
      let restore: { cwd: string | null } | null = null;
      try {
        if (isLastTabInWorkspace(await this.tabsAsync(), tabId)) {
          if (!opts.allowLastTab) return;
          restore = { cwd: await this.tabCwd(tabId) };
        }
      } catch {
        // Can't tell → fail open and attempt the close. A bypass caller closes either way, so ARM
        // the rebuild rather than skip it: if that tab happened to be the sole one, skipping would
        // lose the workspace on a transient read failure — the exact guarantee this path makes.
        // `ensureWorkspace` only creates when zero workspaces remain, so arming it costs one list
        // when the workspace survived.
        if (opts.allowLastTab) restore = { cwd: null };
      }
      try {
        await this.asyncRunner(["tab", "close", tabId]);
      } catch {
        /* best-effort: tab may already be gone */
      }
      if (restore) {
        await this.ensureWorkspace(restore.cwd).catch((err) => {
          console.warn("[herdr] workspace restore after tab close failed:", err);
        });
      }
    });
  }

  /** The cwd to seed a rebuilt workspace with after closing its sole tab: the tab's own pane cwd.
   *  Null when herdr reports no cwd for it — the rebuild still runs, just without `--cwd`. */
  private async tabCwd(tabId: string): Promise<string | null> {
    try {
      const pane = (await this.panesAsync()).find((p) => p.tabId === tabId);
      return pane?.cwd || null;
    } catch {
      return null;
    }
  }
}
