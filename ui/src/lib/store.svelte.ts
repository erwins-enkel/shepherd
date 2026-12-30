import type { AssistantRuntimeSettings, AssistantSwitchState } from "./types";
import { SvelteMap } from "svelte/reactivity";
import { doneSessions } from "./done.svelte";
import { clearDecommissioning } from "./decommissioning.svelte";
import type {
  TerminalClientInfo,
  Session,
  SessionStatus,
  LivenessState,
  WsEvent,
  PluginInfo,
  PluginUIView,
  PluginGearItem,
  UsageLimits,
  HeavySlotSnapshot,
  UpdateStatus,
  MachineUpdate,
  HerdrUpdateStatus,
  HerdrUpdateResult,
  CodexUpdateStatus,
  CodexUpdateResult,
  PluginUpdatesStatus,
  DiagnosticsSnapshot,
  DiagnosticState,
  StarPromptStatus,
  GitState,
  SessionActivity,
  SubagentEntry,
  BacklogPayload,
  BlockReason,
  DrainStatus,
  AutoMergeStatus,
  SpawnProgress,
  BuildQueue,
  Epic,
  CompletedEpic,
  DocAgentOutcome,
  HoldReason,
  LoginRequest,
  GhPermissionRequest,
  SharedRepoRequest,
  ActionRequest,
  OperatorAssistantState,
  OperatorAssistantUnavailableReason,
  AssistantPermissions,
  RemoteDispatch,
  RemoteEpic,
} from "./types";
import type { BlockState } from "./triage";
import { projectIcons } from "./projectIcons.svelte";
import { steers } from "./steers.svelte";
import { settingsSource } from "./settings-source.svelte";
import { repoBootstrap } from "./repo-bootstrap.svelte";
import { schedules } from "./schedules.svelte";
import { reviews, planGates, spawnNotices, agentReports, repoConfig } from "./reviews.svelte";
import { recaps } from "./recaps.svelte";
import { steeringReport } from "./steering-report.svelte";
import { stuckReport } from "./stuck-report.svelte";
import { amendments } from "./amendments.svelte";
import { reviewFeedback } from "./review-feedback.svelte";
import { upNext } from "./up-next.svelte";
import { issueFilterSettings } from "./issue-filter-settings.svelte";
import { toasts } from "./toasts.svelte";
import { repoSettingsWindow } from "./repo-settings-window.svelte";
import { reviveStranded as apiReviveStranded } from "./api";
import { m } from "#lib/paraglide/messages.js";
import { buildQueues as buildQueuesStore } from "./buildQueues.svelte";
import { epicDrafts as epicDraftsStore } from "./epic-draft.svelte";
import { postMergeSteps as postMergeStepsStore } from "./post-merge-steps.svelte";
import { SAFE_ID, dropKey, keySet, safeMerge, setKey, setPathKey } from "./safe-keys";
import {
  mirroredBlockChange,
  mirroredPreviewChange,
  mirroredReviewFeedbackChange,
  reduceRemoteSessions,
} from "./remote-sessions";
import { machines } from "./machines.svelte";
import { reduceRemoteDispatches, resolvedMessage } from "./remote-dispatches";
import { wakeMotionOn } from "./motion-settle";
import { firstSafeHttpUrl } from "./url";
import { basename } from "./basename";
import { withLandingGateOf } from "./integrated-epic-status";

export class HerdStore {
  sessions = $state<Session[]>([]);
  /** Every live Operator Assistant row (#1446): the global one first, then the repo assistants in
   *  the order they started. Never part of `sessions` (the herd): seeded by GET
   *  /api/operator-assistant, replaced by `operator-assistant:update`, and kept live by the ordinary
   *  per-session events (patchSession matches them by id). */
  assistants = $state<Session[]>([]);
  /** The global assistant's row: null = none spawned yet, or archived. */
  readonly assistant = $derived(this.assistants.find((s) => !s.assistantRepo) ?? null);
  /** Whether the assistant can run right now; null until the bootstrap GET lands. */
  assistantAvailable = $state<boolean | null>(null);
  /** Why it can't run (`assistantAvailable === false`); null otherwise. */
  assistantUnavailableReason = $state<OperatorAssistantUnavailableReason | null>(null);
  /** What the operator lets the assistant do (Settings → Assistant): seeded by the bootstrap GET
   *  and replaced by `operator-assistant:update`, which every save in Settings emits. null until
   *  known. */
  assistantPermissions = $state<AssistantPermissions | null>(null);
  assistantRuntime = $state<AssistantRuntimeSettings | null>(null);
  assistantSwitches = $state<Record<string, AssistantSwitchState>>({});
  assistantRuntimes = $state<Record<string, AssistantSwitchState["target"]>>({});
  /** Sessions mirrored from connected machines (#2762), held apart from `sessions` so nothing
   *  that acts on a local session — or keys a side map by its id — ever sees one. Only the herd's
   *  view (which joins them into its lifecycle groups, #3055), the jump to the next waiting session
   *  and the remote detail read them. */
  remoteSessions = $state<Session[]>([]);
  remotePlan = $state.raw<import("./remote-plan.svelte").RemotePlan>();
  /** Tasks sent to connected machines whose start no machine has confirmed (#2774); bootstrapped
   *  via GET /api/remote-dispatches, kept live by `remote:dispatch`. Shown atop the herd. */
  remoteDispatches = $state<RemoteDispatch[]>([]);
  /** Epics connected machines' drains lead, each machine's set in arrival order; bootstrapped via
   *  GET /api/remote-epics, kept live by `remote:epics`. The herd groups their mirrored children
   *  under them, view-only. */
  remoteEpics = $state<RemoteEpic[]>([]);
  blocks = $state<Record<string, BlockState>>({});
  connected = $state(false);
  terminalOwners = $state<Record<string, TerminalClientInfo> | null>(null);
  /** Counts every socket that reached `onopen` (1 = the initial page-load connect).
   *  The resync trigger anchors here rather than on a `connected` false→true edge:
   *  a mobile freeze kills the socket WITHOUT ever firing `onclose`, so `connected`
   *  never goes false and an edge-watcher would miss the replacement socket. */
  connectionEpoch = $state(0);
  /** The /events socket has been down past OFFLINE_GRACE_MS (or never opened within it). */
  #socketStale = $state(false);
  /** The browser reported `offline` and has not reported `online` since. */
  #browserOffline = $state(false);
  /** The UI can't reach the server: what it shows is a frozen snapshot. Derived, never latched,
   *  so a socket that survived a short blip reads online again on the `online` event. */
  get offline(): boolean {
    return this.#browserOffline || this.#socketStale;
  }
  /** Reconnecting has failed for UNREACHABLE_AFTER_MS; reset by every fresh operator-driven attempt. */
  #unreachable = $state(false);
  /** Offline and reconnecting has not succeeded for UNREACHABLE_AFTER_MS: only now does the UI say
   *  it can't reach the server. Before that it is merely reconnecting. */
  get unreachable(): boolean {
    return this.offline && this.#unreachable;
  }
  /** When the data on screen was last live (ms); null while online. */
  offlineSince = $state<number | null>(null);
  /** Reconnect the /events socket now on a fresh socket. Set while connect() runs. */
  reconnectNow: () => void = () => {};
  /** True when THIS tab is focused+visible (the "attended" tier of the attention
   *  ladder — same `active()` notion connect() reports for push suppression). The
   *  ambient tab-signal (tab-signal.svelte.ts) suppresses its title/favicon/badge
   *  while attended and shows them only when the tab is backgrounded. Set on every
   *  presence edge in connect(); false during SSR. */
  attended = $state(false);
  usageLimits = $state<UsageLimits | null>(null);
  /** The heavy-check slot; null until the first snapshot (or when the server predates it). */
  heavySlot = $state<HeavySlotSnapshot | null>(null);
  update = $state<UpdateStatus | null>(null);
  /** Every connected machine's self-update — the update window lists those behind beside this
   *  one. Seeded by a bootstrap GET, live-updated by the `remote:updates` event. */
  machineUpdates = $state<MachineUpdate[]>([]);
  herdrUpdate = $state<HerdrUpdateStatus | null>(null);
  codexUpdate = $state<CodexUpdateStatus | null>(null);
  /** Installed-plugin update snapshot (informational). Seeded by the
   *  `plugin-update:status` event; drives the plugin-update badge + modal. */
  pluginUpdates = $state<PluginUpdatesStatus | null>(null);
  diagnostics = $state<DiagnosticsSnapshot | null>(null);
  /** Loaded server-side plugins (issue #1124). Empty → Settings → Plugins tab hidden.
   *  Seeded by a bootstrap GET /api/plugins; live-updated by the `plugin:status` event. */
  plugins = $state<PluginInfo[]>([]);
  herdrUpdateLog = $state<string[]>([]);
  herdrUpdateDone = $state<HerdrUpdateResult | null>(null);
  codexUpdateLog = $state<string[]>([]);
  codexUpdateDone = $state<CodexUpdateResult | null>(null);
  /** Worst-of diagnostics state; "ok" until a snapshot lands. */
  get diagnosticsOverall(): DiagnosticState {
    return this.diagnostics?.overall ?? "ok";
  }
  /** True when at least one installed plugin has a newer released version. Drives
   *  the plugin-update badge; false until a snapshot lands. */
  get anyPluginUpdate(): boolean {
    return this.pluginUpdates?.updateAvailable ?? false;
  }
  /** Number of tasks currently held (waiting for usage to reset). Updated by `held:changed` WS events. */
  heldCount = $state(0);
  /** "Star us on GitHub?" nudge state; null until the first GET/push. */
  starPrompt = $state<StarPromptStatus | null>(null);
  git = $state<Record<string, GitState>>({});
  /** Live per-session activity signal (heartbeat + current tool), pushed by the server's `session:activity` event. */
  activity = $state<Record<string, SessionActivity>>({});
  /** Live per-session sub-agent roster (sessionId → SubagentEntry[]), pushed by the
   *  server's `session:subagents` event; bootstrapped via GET /api/subagents. An
   *  entry with no `endedAt` is still live. */
  subagents = $state<Record<string, SubagentEntry[]>>({});
  /** Live per-session agent liveness (sessionId → LivenessState), pushed by the server's
   *  `session:claude-alive` event (#1630). `husk`/`stranded` = the agent exited → the Resume
   *  affordance applies (`stranded` additionally gets the distinct "agent died — revive" framing);
   *  `alive` = the agent still runs. Absent = not swept yet (treated as unknown → Resume stays
   *  offered). Seeded from the boolean bootstrap and self-heals to the precise 3-state on the next
   *  event. */
  claudeAlive = $state<Record<string, LivenessState>>({});
  /** Display-only flag (sessionId → true), pushed by the server's
   *  `session:working-blocked` event: the server says this herdr-"blocked"
   *  session is actually mid-turn (herdr latches "blocked" after an answered
   *  dialog). Used ONLY to derive the display status (see display-status.ts) —
   *  never behavioral. Entries drop on working=false and on archive. */
  workingBlocked = $state<Record<string, boolean>>({});
  /** Display-only flag (sessionId → true), pushed by the server's
   *  `session:background-busy` event: this resting (idle/done) session's claude still runs
   *  a non-server background shell (e.g. a `git push` running pre-push gates). Used ONLY to
   *  derive the display status (see display-status.ts), which keeps it out of Ready.
   *  Entries drop on busy=false and on archive. */
  backgroundBusy = $state<Record<string, boolean>>({});
  /** Live per-session hold reasons (sessionId → HoldReason), pushed by the
   *  server's `session:hold` event; bootstrapped via GET /api/holds.
   *  Absent = no hold active for that session. */
  holds = $state<Record<string, HoldReason>>({});
  /** Open Login Requests (#2882), keyed by session id. */
  loginRequests = $state<Record<string, LoginRequest>>({});
  /** Open gh permission requests of sandboxed sessions (#4119), keyed by session id. */
  ghPermissionRequests = $state<Record<string, GhPermissionRequest>>({});
  /** sessionId -> its open request to read another GitHub repo. Live via `session:shared-repo-request`. */
  sharedRepoRequests = $state<Record<string, SharedRepoRequest>>({});
  /** Sessions whose agent waits on the operator's answer to any of the three requests above. This
   *  server's sessions only: mirrored request frames never reach these maps. */
  readonly operatorRequestIds: ReadonlySet<string> = $derived(
    keySet(this.loginRequests, this.ghPermissionRequests, this.sharedRepoRequests),
  );
  /** The assistant's open Action Requests (audit F08), keyed by session id. */
  actionRequests = $state<Record<string, ActionRequest>>({});
  /** Live per-session preview-listener port (sessionId → port), pushed by the
   *  server's `session:preview` event. A present, non-null value is the single
   *  source of truth for "this agent has a live preview"; absent/null = none. */
  preview = $state<Record<string, number | null>>({});
  /** Bumped per mirrored session whenever its machine reports a preview change (#2767); the remote
   *  detail re-reads where the preview opens. Holds no port: a machine's slot is never this
   *  server's, so it stays out of `preview`. */
  remotePreviewTick = $state<Record<string, number>>({});
  /** Block reasons of mirrored sessions, kept apart from `blocks` so no local consumer (attention
   *  queue, merge train) ever sees a mirrored id. */
  remoteBlocks = $state<Record<string, BlockState>>({});
  /** Live per-session tailscale-serve registration status (sessionId → "ok"|"failed"),
   *  pushed by the server's `session:preview-serve` event and merged from the
   *  /api/preview bootstrap. "failed" → the preview is reachable on loopback only
   *  (Tailscale exposure didn't register); surfaced as a degraded Preview badge/pane.
   *  Absent = not managed (auto off / tailscale absent) or no mapping yet. */
  previewServe = $state<Record<string, "ok" | "failed">>({});
  /** Live backlog overview, pushed over the WS by the server's warm poller
   *  (`backlog:update`, ~every 45s). Stays null until the first push arrives —
   *  the page's instant first paint comes from a separate one-shot GET
   *  /api/backlog into page-local state, not from here; each push thereafter
   *  keeps the open dashboard live. */
  backlog = $state<BacklogPayload | null>(null);
  /** Live drain status keyed by repoPath; bootstrapped via GET /api/drain,
   *  updated in real-time by the `drain:status` WS event. */
  drain = $state<Record<string, DrainStatus>>({});
  /** Live automerge status keyed by repoPath; bootstrapped via GET /api/automerge,
   *  updated in real-time by the `automerge:status` WS event. */
  autoMerge = $state<Record<string, AutoMergeStatus>>({});
  /** Phase of the spawn a New Task dialog is currently waiting on (`spawn:progress`). No
   *  bootstrap and no history — it exists only for the seconds a create request is open. */
  spawnProgress = $state<SpawnProgress | null>(null);
  /** Live build queue keyed by sessionId; bootstrapped via GET /api/sessions/:id/queue,
   *  updated in real-time by the `queue:update` WS event. */
  buildQueues = $state<Record<string, BuildQueue>>({});
  private buildQueueRevision = 0;
  private buildQueueRevisions = new SvelteMap<string, number>();
  /** Live epic state keyed by `${repoPath}#${parentIssueNumber}`;
   *  updated in real-time by the `epic:update` WS event. */
  epics = $state<Record<string, Epic>>({});
  /** Completed-epic records (newest first); bootstrapped via GET /api/epics/completed,
   *  kept live by the `epic:completed` / `epic:completed-cleared` WS events. */
  completedEpics = $state<CompletedEpic[]>([]);
  /** Whether the PR-gated doc agent feature is enabled; set from loadSettings(). Gates the doc-agent toast. */
  docAgentEnabled = $state(false);
  /** Reactive signal set on each `doc-agent:done` WS event; Task 3 components watch this to re-fetch runs. */
  docAgentDone = $state<{ repoPath: string; url: string | null; outcome: DocAgentOutcome } | null>(
    null,
  );
  /** true once the user has confirmed an update; cleared by the reload it triggers */
  updating = $state(false);
  /** SHA we booted on; a different `current` after an update means a fresh build is live */
  private runningVersion: string | null = null;
  /** toast id keyed by sessionId for active draft-reconcile error alerts; used to dismiss on success. */
  private draftReconcileToastIds = new SvelteMap<string, number>();

  /** A `listSessions()` result has landed at least once, so `sessions` is real, not the
   *  pre-bootstrap `[]` — the command bar drops pins for removed sessions only after this. */
  sessionsLoaded = $state(false);

  setAll(list: Session[]) {
    this.sessionsLoaded = true;
    this.sessions = list.filter((s) => !s.host);
    this.remoteSessions = list.filter((s) => s.host);
  }
  /** Seed (or replace) the assistant's availability + row after the bootstrap GET. */
  seedAssistant(state: OperatorAssistantState) {
    this.setAssistants(state.sessions ?? (state.session ? [state.session] : []));
    this.assistantAvailable = state.available;
    this.assistantUnavailableReason = state.available ? null : state.reason;
    if (state.permissions) this.assistantPermissions = state.permissions;
    if (state.assistantRuntime) this.assistantRuntime = state.assistantRuntime;
    if (state.switches) this.assistantSwitches = state.switches;
    if (state.runtimes) this.assistantRuntimes = state.runtimes;
  }
  /** Replace one assistant's row (an ensure/reset response, or an older server's update event):
   *  the row of the same scope gives way. null clears the global one. The server only hands a row
   *  out after it spawned or resumed it, so a row also proves availability. */
  setAssistant(session: Session | null) {
    const scope = session?.assistantRepo ?? null;
    const rest = this.assistants.filter((s) => (s.assistantRepo ?? null) !== scope);
    this.setAssistants(session ? [...rest, session] : rest);
    if (session) {
      this.assistantAvailable = true;
      this.assistantUnavailableReason = null;
    }
  }
  /** Replace every assistant row, kept in dock order: global first, then repo ones by start. */
  setAssistants(list: Session[]) {
    this.assistants = [...list].sort(
      (a, b) =>
        Number(Boolean(a.assistantRepo)) - Number(Boolean(b.assistantRepo)) ||
        a.createdAt - b.createdAt,
    );
  }
  /** Forget a repo's assistant at once when the operator ends it (its archive event follows). */
  dropAssistantScope(repo: string) {
    this.assistants = this.assistants.filter((s) => s.assistantRepo !== repo);
  }
  /** An ensure/reset came back 503: the assistant can't run, for `reason`. */
  setAssistantUnavailable(reason: OperatorAssistantUnavailableReason) {
    this.assistantAvailable = false;
    this.assistantUnavailableReason = reason;
  }
  setGit(map: Record<string, GitState>) {
    this.git = map;
  }
  setActivity(map: Record<string, SessionActivity>) {
    this.activity = map;
  }
  /** Seed (or replace) the sub-agent roster map after a bootstrap GET. */
  setSubagents(map: Record<string, SubagentEntry[]>) {
    this.subagents = map;
  }
  /** Seed (or replace) the liveness map after a bootstrap GET. The `/api/claude-alive` snapshot is
   *  the raw boolean (unchanged wire format); fold it into the 3-state (true → alive, false → husk),
   *  then upgrade any `strandedIds` (from `GET /api/stranded`) to `stranded` — the boolean snapshot
   *  can't distinguish a restart-strand from a plain husk, and `session:claude-alive` re-emits on
   *  flips only, so without this a client reloading mid-strand would lose the banner + framing. */
  setClaudeAlive(map: Record<string, boolean>, strandedIds: string[] = []) {
    const folded: Record<string, LivenessState> = Object.fromEntries(
      Object.entries(map).map(([id, alive]) => [id, alive ? "alive" : "husk"]),
    );
    // Guarded computed ASSIGNMENT (not the literal-spread form used elsewhere): `folded[id] = …`
    // goes through [[Set]], so an `__proto__` id would hit the prototype setter. Inert only while
    // `LivenessState` is a string union — the setter ignores non-object values — so guard the key
    // rather than rely on that.
    //
    // A rejected id simply gets no upgrade, which lands one of two ways: if the boolean snapshot
    // carried it, it keeps whatever that said (`alive` or `husk`); if it did NOT, the entry is
    // absent entirely, where the pre-guard code would have created it. Absent is not the same as
    // `husk` — it reads as "not swept yet" (see the `claudeAlive` field doc). Either way the revive
    // banner is lost, and no real `randomUUID()` id can trigger it.
    for (const id of strandedIds) if (SAFE_ID.test(id)) folded[id] = "stranded";
    this.claudeAlive = folded;
  }
  /** Seed (or replace) the working-while-blocked flag map after a bootstrap GET. */
  setWorkingBlocked(map: Record<string, boolean>) {
    this.workingBlocked = map;
  }
  /** Seed (or replace) the background-busy flag map after a bootstrap GET. */
  setBackgroundBusy(map: Record<string, boolean>) {
    this.backgroundBusy = map;
  }
  /** Seed the per-session block map after a bootstrap GET /api/blocks. Blocks are
   *  edge-emitted via `session:block`, so a fresh load / push-then-open would otherwise
   *  show no block (and no MCP-auth affordance) until the next re-classify. `since` is
   *  best-effort (bootstrap can't recover the original block time). Live events keep the
   *  earlier `since` via `setBlock`. */
  setBlocks(map: Record<string, BlockReason>) {
    const now = Date.now();
    this.blocks = Object.fromEntries(
      Object.entries(map).map(([id, reason]) => [id, { reason, since: now }]),
    );
  }
  /** Replace one machine's mirrored block reasons with its snapshot (`GET /api/blocks?host=`).
   *  Only that machine's known mirrored sessions are touched; `since` carries over like live events. */
  seedRemoteBlocks(instanceId: string, map: Record<string, BlockReason>) {
    let next = this.remoteBlocks;
    for (const s of this.remoteSessions) {
      if (s.host?.instanceId !== instanceId) continue;
      const reason = Object.hasOwn(map, s.id) ? map[s.id] : null;
      next = reason
        ? setKey(next, s.id, { reason, since: next[s.id]?.since ?? Date.now() })
        : dropKey(next, s.id);
    }
    this.remoteBlocks = next;
  }
  /** Seed (or replace) the hold-reason map after a bootstrap GET. */
  setHolds(map: Record<string, HoldReason>): void {
    this.holds = map;
  }
  /** Seed (or replace) the assistant's open Action Requests after the bootstrap GET. */
  setActionRequests(map: Record<string, ActionRequest>): void {
    this.actionRequests = map;
  }
  /** Seed (or replace) the open Login Requests after the bootstrap GET. */
  setLoginRequests(map: Record<string, LoginRequest>): void {
    this.loginRequests = map;
  }
  /** Seed (or replace) the open gh permission requests after the bootstrap GET (#4119). */
  setGhPermissionRequests(map: Record<string, GhPermissionRequest>): void {
    this.ghPermissionRequests = map;
  }
  /** Seed (or replace) the open shared-repo requests after the bootstrap GET. */
  setSharedRepoRequests(map: Record<string, SharedRepoRequest>): void {
    this.sharedRepoRequests = map;
  }
  /** Seed (or replace) the loaded-plugins list after the bootstrap GET /api/plugins. */
  setPlugins(list: PluginInfo[]): void {
    this.plugins = list;
  }
  /** Live `plugin:status` push: update the matching plugin's core-derived health +
   *  published blob in place. Extracted from apply() for the complexity gate. */
  private applyPluginStatus(data: { id: string; health: PluginInfo["health"]; status: unknown }) {
    const i = this.plugins.findIndex((p) => p.id === data.id);
    if (i === -1) return; // unknown id (pre-bootstrap race) — the GET seed will catch up
    this.plugins = this.plugins.map((p) =>
      p.id === data.id ? { ...p, health: data.health, status: data.status } : p,
    );
  }
  /** Live `plugin:ui` push: update the matching plugin's descriptor view in place.
   *  Mirrors applyPluginStatus, including the pre-bootstrap unknown-id no-op. */
  private applyPluginUi(data: { id: string; ui: PluginUIView | null }) {
    const i = this.plugins.findIndex((p) => p.id === data.id);
    if (i === -1) return; // unknown id (pre-bootstrap race) — the GET seed will catch up
    this.plugins = this.plugins.map((p) => (p.id === data.id ? { ...p, ui: data.ui } : p));
  }
  /** Live `plugin:gear` push: update the matching plugin's gear-menu item in place.
   *  Mirrors applyPluginUi, including the pre-bootstrap unknown-id no-op. */
  private applyPluginGear(data: { id: string; gearItem: PluginGearItem | null }) {
    const i = this.plugins.findIndex((p) => p.id === data.id);
    if (i === -1) return; // unknown id (pre-bootstrap race) — the GET seed will catch up
    this.plugins = this.plugins.map((p) =>
      p.id === data.id ? { ...p, gearItem: data.gearItem } : p,
    );
  }
  /** Seed (or replace) the preview-port map after a bootstrap GET. */
  setPreview(map: Record<string, number | null>) {
    this.preview = map;
  }
  /** Seed (or replace) the preview-serve map after a bootstrap GET. */
  setPreviewServe(map: Record<string, "ok" | "failed">) {
    this.previewServe = map;
  }
  setDrain(list: DrainStatus[]) {
    this.drain = Object.fromEntries(list.map((d) => [d.repoPath, d]));
  }
  setAutoMerge(list: AutoMergeStatus[]) {
    this.autoMerge = Object.fromEntries(list.map((s) => [s.repoPath, s]));
  }
  /** Seed (or replace) the build queue for a session — called after a bootstrap GET. */
  setBuildQueue(q: BuildQueue) {
    if (!SAFE_ID.test(q.sessionId)) return;
    this.buildQueueRevision++;
    this.buildQueueRevisions.set(q.sessionId, this.buildQueueRevision);
    this.buildQueues = setKey(this.buildQueues, q.sessionId, q);
    buildQueuesStore.upsert(q);
  }
  getBuildQueueRevision(): number {
    return this.buildQueueRevision;
  }
  /** Replace the queue snapshot while retaining per-session updates newer than the request. */
  setBuildQueues(map: Record<string, BuildQueue>, preserveAfterRevision = this.buildQueueRevision) {
    let next = map;
    for (const [sessionId, revision] of this.buildQueueRevisions) {
      const current = this.buildQueues[sessionId];
      if (revision > preserveAfterRevision && current) next = setKey(next, sessionId, current);
    }
    this.buildQueues = next;
    this.buildQueueRevisions = new SvelteMap(
      Object.keys(next).map((sessionId) => [
        sessionId,
        Math.max(preserveAfterRevision, this.buildQueueRevisions.get(sessionId) ?? 0),
      ]),
    );
    buildQueuesStore.seed(next);
  }
  /** Upsert an epic — called after GET/PUT /api/epic or on `epic:update` WS push.
   *  FINISHED epics (idle + every child merged — the drain's own auto-complete
   *  condition, and the shape of its final post-completion emit) are PRUNED instead
   *  of upserted: `epics` is otherwise append-only, and +page's resync() re-fetches
   *  every key on each wake/socket-reopen, so a long-lived tab would issue one
   *  GET /api/epic per epic EVER seen, forever. The prune also self-cleans on the
   *  wake path — a resync re-pull of a since-completed epic drops its key rather
   *  than refreshing it. Display of completed epics is unaffected: the backlog
   *  grouping keys off drain.epicParent and IssuesPanel falls back to its own
   *  one-shot fetch when the live record is absent. */
  setEpic(e: Epic) {
    const key = `${e.repoPath}#${e.parentIssueNumber}`;
    const finished =
      e.run.status === "idle" &&
      e.children.length > 0 &&
      e.children.every((c) => c.state === "merged");
    if (finished) {
      this.dropEpic(key);
      return;
    }
    this.epics = { ...this.epics, [key]: e };
  }
  /** Remove a live epic record (no-op when absent). */
  private dropEpic(key: string) {
    if (!(key in this.epics)) return;
    const next = { ...this.epics };
    delete next[key];
    this.epics = next;
  }
  /** Seed (or replace) the completed-epics list after a bootstrap GET. */
  seedCompletedEpics(list: CompletedEpic[]): void {
    this.completedEpics = list;
  }
  setHeavySlot(s: HeavySlotSnapshot) {
    this.heavySlot = s;
  }
  setUsageLimits(l: UsageLimits) {
    this.usageLimits = l;
  }
  byId(id: string) {
    return this.sessions.find((s) => s.id === id);
  }

  /** Record the user's confirmation; the next status carrying a new SHA reloads. */
  beginUpdate() {
    this.updating = true;
  }

  setUpdate(u: UpdateStatus) {
    // the first status we ever see pins the version the page was loaded against
    if (this.runningVersion === null) this.runningVersion = u.current;
    // after a confirmed update the server returns on a new SHA → reload so the
    // browser (e.g. the phone) picks up the freshly built UI assets
    if (
      this.updating &&
      u.current &&
      this.runningVersion &&
      u.current !== this.runningVersion &&
      typeof location !== "undefined"
    ) {
      location.reload();
      return;
    }
    this.update = u;
  }

  /** Set or clear a session's block (null reason clears). Extracted from apply()
   *  to keep that dispatch switch under the complexity gate. */
  private setBlock(id: string, reason: BlockReason | null) {
    if (!reason) {
      this.blocks = dropKey(this.blocks, id);
      return;
    }
    const prev = this.blocks[id];
    this.blocks = setKey(this.blocks, id, { reason, since: prev?.since ?? Date.now() });
  }

  /** Set or clear a session's live preview-listener port (null tears the entry
   *  down so `preview[id] != null` reads false and the badge/tab clear). Extracted
   *  from apply() to keep that dispatch switch under the complexity gate. */
  private setPreviewPort(id: string, port: number | null) {
    if (port == null) this.preview = dropKey(this.preview, id);
    else this.preview = setKey(this.preview, id, port);
  }

  /** Set or clear a session's tailscale-serve registration status. null drops the
   *  entry (not managed or cleared); "ok"/"failed" merges it in. Extracted from
   *  apply() to keep that dispatch switch under the complexity gate. */
  private setServe(id: string, serve: "ok" | "failed" | null) {
    if (serve == null) this.previewServe = dropKey(this.previewServe, id);
    else this.previewServe = setKey(this.previewServe, id, serve);
  }

  /** Set or clear a session's working-while-blocked display flag. false drops the
   *  entry (keeps the map small — absent reads the same as false). Extracted from
   *  apply() to keep that dispatch switch under the complexity gate. */
  private setWorkingBlockedFlag(id: string, working: boolean) {
    if (working) this.workingBlocked = setKey(this.workingBlocked, id, true);
    else this.workingBlocked = dropKey(this.workingBlocked, id);
  }

  /** Set or clear a session's background-busy display flag (false drops the entry). */
  private setBackgroundBusyFlag(id: string, busy: boolean) {
    if (busy) this.backgroundBusy = setKey(this.backgroundBusy, id, true);
    else this.backgroundBusy = dropKey(this.backgroundBusy, id);
  }

  /** Patch a session's name + branch, then surface the rename (esp. the async
   *  namer's auto-rename, which lands while the agent is already working) so the
   *  row changing under the user is explained. Toasts only when the visible name
   *  actually changed: the contingency path (syncWorktreeBranch) re-emits with an
   *  unchanged name when only the branch moved, which would otherwise read as a
   *  "Renamed to <same name>" non-event. Extracted from apply() to keep that
   *  dispatch switch under the complexity gate. */
  private applyRenamed(id: string, name: string, branch: string | null) {
    const prevName = this.byId(id)?.name;
    this.patchSession(id, { name, branch });
    if (prevName !== undefined && prevName !== name) toasts.info(m.toast_renamed({ name }));
  }

  /** Mutate a session's fields in place. `sessions` is a deeply-reactive $state
   *  proxy, so property writes give fine-grained updates without replacing the
   *  array (which would re-run every keyed {#each} row for a one-session
   *  change). Full-array replacement is reserved for events that change the SET
   *  of sessions (session:new / session:archived / setAll). */
  private patchSession(id: string, patch: Partial<Session>, includeArchived = false) {
    // Per-session pushes also address assistants. Codex speed changes can reach an archived
    // session from its recap, so that event may patch the lazily loaded Done list as well.
    const s =
      this.byId(id) ??
      this.assistants.find((a) => a.id === id) ??
      (includeArchived ? doneSessions.sessions.find((row) => row.id === id) : undefined);
    // `Object.assign` uses [[Set]], so an own `__proto__` key in a decoded WS payload would set the
    // target's prototype instead of landing as a property. Guarded HERE rather than in the callers
    // because this is the single Object.assign chokepoint — every present and future caller of
    // patchSession is covered by the one check.
    if (s) Object.assign(s, safeMerge(patch));
  }

  /** Apply a session:status push. Merges the turn-end scratchpad flag (#1164) only when this
   *  push carries it (idle/done transitions); the undefined guard stops a status-only push
   *  (e.g. → running) from clobbering the live flag back to falsy. */
  private applyStatus(
    d: { id: string; status: SessionStatus; hasScratchpadFiles?: boolean } & Partial<Session>,
  ) {
    const patch: Partial<Session> = { ...d, status: d.status };
    if (d.hasScratchpadFiles !== undefined) patch.hasScratchpadFiles = d.hasScratchpadFiles;
    this.patchSession(d.id, patch);
  }

  /** Drop an assistant when its row is archived (New conversation archives it server-side; the
   *  fresh row follows as `operator-assistant:update`). */
  private dropAssistant(id: string) {
    if (this.assistants.some((s) => s.id === id))
      this.assistants = this.assistants.filter((s) => s.id !== id);
  }

  /** Append a session, ignoring a duplicate id: on session:new (pushes can race the bootstrap), and
   *  from the page for one it just brought back. */
  addSession(s: Session) {
    if (!this.byId(s.id)) this.sessions = [...this.sessions, s];
  }

  setRemoteDispatches(list: RemoteDispatch[]) {
    this.remoteDispatches = list;
  }

  setRemoteEpics(list: RemoteEpic[]) {
    this.remoteEpics = list;
  }

  /** `remote:epics` replaces one machine's whole set, in the place its old set held (appended for
   *  a machine not shown yet), so the other machines' epics keep their order. */
  private applyRemoteEpics(instanceId: string, epics: RemoteEpic[]) {
    const at = this.remoteEpics.findIndex((e) => e.host.instanceId === instanceId);
    const others = this.remoteEpics.filter((e) => e.host.instanceId !== instanceId);
    const i = at === -1 ? others.length : at;
    this.remoteEpics = [...others.slice(0, i), ...epics, ...others.slice(i)];
  }

  /** A shown task that resolved leaves the herd — its session, if it started, is in the machine's
   *  group already — and a toast says how it ended. */
  private applyRemoteDispatch(d: RemoteDispatch) {
    const { list, resolved } = reduceRemoteDispatches(this.remoteDispatches, d);
    this.remoteDispatches = list;
    const message = resolved && resolvedMessage(resolved);
    if (message) toasts.info(message.text, { alert: message.alert });
  }

  apply(ev: WsEvent) {
    // A status change re-animates the rested pulses so the change catches the eye (#3035).
    wakeMotionOn(ev.event);
    if (ev.event === "remote:dispatch") return this.applyRemoteDispatch(ev.data);
    if (ev.event === "remote:epics")
      return this.applyRemoteEpics(ev.data.instanceId, ev.data.epics);
    // A machine connected, dropped, was removed or re-synced: its chip in the herd follows (#3055).
    if (ev.event === "remote:sessions") void machines.refresh();
    // A decommissioned row leaves in this same update, so it never shows un-dimmed; a restore
    // brings the same id back via session:new, which must not inherit the dim (local + mirrored).
    if (ev.event === "session:archived" || ev.event === "session:new")
      clearDecommissioning(ev.data.id);
    const remote = reduceRemoteSessions(this.remoteSessions, ev);
    if (!remote) return this.applyLocal(ev);
    this.remoteSessions = remote;
    this.remotePlan?.apply(ev);
    this.applyRemoteBlock(ev);
    this.applyRemoteReviewFeedback(ev);
    const previewed = mirroredPreviewChange(ev);
    if (previewed) {
      this.remotePreviewTick = setKey(
        this.remotePreviewTick,
        previewed,
        (this.remotePreviewTick[previewed] ?? 0) + 1,
      );
    }
  }

  /** Track a mirrored session's block reason, and prune those of sessions that left the list. */
  private applyRemoteBlock(ev: WsEvent) {
    const change = mirroredBlockChange(ev);
    if (change) {
      const prev = this.remoteBlocks[change.id];
      this.remoteBlocks = change.block
        ? setKey(this.remoteBlocks, change.id, {
            reason: change.block,
            since: prev?.since ?? Date.now(),
          })
        : dropKey(this.remoteBlocks, change.id);
    }
    if (ev.event !== "remote:sessions" && ev.event !== "session:archived") return;
    const live = this.remoteSessions.map((s) => s.id);
    for (const id of Object.keys(this.remoteBlocks)) {
      if (!live.includes(id)) this.remoteBlocks = dropKey(this.remoteBlocks, id);
    }
  }

  /** Track a mirrored session's review feedback (#4139), and prune sessions that left the list. */
  private applyRemoteReviewFeedback(ev: WsEvent) {
    const change = mirroredReviewFeedbackChange(ev);
    if (change) reviewFeedback.applyRemote(change);
    if (ev.event === "remote:sessions" || ev.event === "session:archived")
      reviewFeedback.pruneRemote(this.remoteSessions.map((s) => s.id));
  }

  private applyLocal(ev: WsEvent) {
    switch (ev.event) {
      case "terminal:owners":
        this.terminalOwners = ev.data.owners;
        break;
      case "session:new":
        this.addSession(ev.data);
        break;
      case "session:status":
        this.applyStatus(ev.data);
        break;
      case "session:renamed":
        this.applyRenamed(ev.data.id, ev.data.name, ev.data.branch);
        break;
      case "session:ready":
        this.patchSession(ev.data.id, { readyToMerge: ev.data.ready });
        break;
      case "session:merging":
        this.patchSession(ev.data.id, {
          mergingSince: ev.data.since,
          mergingTrainId: ev.data.trainId,
        });
        break;
      case "session:autopilot":
        this.patchSession(ev.data.id, {
          autopilotPaused: ev.data.paused,
          autopilotComplete: ev.data.complete,
          autopilotQuestion: ev.data.question,
          autopilotEnabled: ev.data.enabled,
        });
        break;
      case "session:automerge":
        this.patchSession(ev.data.id, { autoMergeEnabled: ev.data.enabled });
        break;
      case "session:experiment":
        // The variant carries its experiment in its session:new payload; this patches the
        // ALREADY-VISIBLE original (or any member) when it's (back-)linked into a group so its
        // card joins the experiment grouping live, without a reload.
        this.patchSession(ev.data.id, {
          experimentId: ev.data.experimentId,
          experimentRole: ev.data.experimentRole,
        });
        break;
      case "session:archived":
        this.sessions = this.sessions.filter((s) => s.id !== ev.data.id);
        this.dropAssistant(ev.data.id);
        this.blocks = dropKey(this.blocks, ev.data.id);
        this.git = dropKey(this.git, ev.data.id);
        this.activity = dropKey(this.activity, ev.data.id);
        this.subagents = dropKey(this.subagents, ev.data.id);
        this.claudeAlive = dropKey(this.claudeAlive, ev.data.id);
        this.clearStrandedToastIfEmpty(); // archiving the last stranded session → drop the banner
        this.workingBlocked = dropKey(this.workingBlocked, ev.data.id);
        this.backgroundBusy = dropKey(this.backgroundBusy, ev.data.id);
        this.holds = dropKey(this.holds, ev.data.id);
        this.loginRequests = dropKey(this.loginRequests, ev.data.id);
        this.ghPermissionRequests = dropKey(this.ghPermissionRequests, ev.data.id);
        this.sharedRepoRequests = dropKey(this.sharedRepoRequests, ev.data.id);
        this.actionRequests = dropKey(this.actionRequests, ev.data.id);
        this.preview = dropKey(this.preview, ev.data.id);
        this.previewServe = dropKey(this.previewServe, ev.data.id);
        reviews.drop(ev.data.id);
        planGates.drop(ev.data.id);
        spawnNotices.drop(ev.data.id);
        agentReports.drop(ev.data.id);
        // Drop the recap from the live cache on archive. DELIBERATELY re-populated later:
        // the post-archive `session:recap` finalize event re-adds this id (and the Done
        // lens calls recaps.load() to repopulate archived recaps from /api/recaps). This is
        // SAFE because the live Herd renders from the `sessions` array (which dropped the
        // session above), so a lingering recap entry can't resurrect a live row — and the
        // Done lens WANTS the recap. Do NOT "fix" the re-add, or the Done lens goes blank.
        recaps.drop(ev.data.id);
        // #2225: an archived session's amendments are gone from the snapshot too (the server's
        // snapshot is active-only), and nothing renders them once the row leaves the Herd.
        amendments.drop(ev.data.id);
        // #4126/#4144: an archived session shows no review feedback; a restore re-emits
        // session:review-feedback for what was still pending.
        reviewFeedback.drop(ev.data.id);
        this.clearDraftReconcileToast(ev.data.id);
        break;
      case "session:working-blocked":
        this.setWorkingBlockedFlag(ev.data.id, ev.data.working);
        break;
      case "session:preview":
        this.setPreviewPort(ev.data.id, ev.data.previewPort);
        break;
      case "session:preview-serve":
        this.setServe(ev.data.id, ev.data.serve);
        break;
      case "session:block":
        this.setBlock(ev.data.id, ev.data.block);
        break;
      case "session:hold":
        if (ev.data.hold) this.holds = setKey(this.holds, ev.data.id, ev.data.hold);
        else this.holds = dropKey(this.holds, ev.data.id);
        break;
      default:
        // Notification-toast, simple data-update, review/plan-gate, and app-global events are
        // handled out of line to keep this dispatch switch under the complexity gate.
        if (
          !this.applyNotificationEvent(ev) &&
          !this.applySessionDataEvent(ev) &&
          !this.applySessionCardEvent(ev)
        )
          this.applyGlobalEvent(ev);
        break;
    }
  }

  /** Count of sessions currently classified `stranded` (herdr-restored husk) — drives the herd-level
   *  "Revive stranded" banner. */
  get strandedCount(): number {
    let n = 0;
    for (const v of Object.values(this.claudeAlive)) if (v === "stranded") n++;
    return n;
  }

  /** Dismiss the sticky mass-strand toast + its now-inert "Revive all" button once the stranded set
   *  has drained to empty (auto-revive healed the last one, or it was archived). The manual
   *  `reviveAllStranded` path already replaces it via the shared key; this closes the auto/archive gap
   *  (the `app:auto-revived` outcome posts under a different key, so it can't replace it). */
  private clearStrandedToastIfEmpty(): void {
    if (this.strandedCount === 0) toasts.dismissKey("sessions-stranded");
  }

  /** "Revive all stranded" — force-resume every stranded session, then refresh the keyed toast with
   *  the outcome (which also dismisses the sticky one). Shared by the persistent toast CTA and the
   *  herd-level banner button (#1630). */
  async reviveAllStranded(): Promise<void> {
    try {
      const { revived, failed } = await apiReviveStranded();
      toasts.info(m.toast_revive_all_result({ revived, failed }), {
        key: "sessions-stranded",
        alert: true,
      });
    } catch {
      toasts.info(m.toast_revive_all_failed(), { key: "sessions-stranded", alert: true });
    }
  }

  /** Handle the operator-notification WS events — each surfaces a keyed, alert-level toast and
   *  mutates no store state. Extracted from apply() to keep that dispatch switch under the
   *  complexity gate. Returns true when `ev` was handled. */
  private applyNotificationEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "session:ci-restart-failed": {
        const name = this.byId(ev.data.id)?.name ?? ev.data.id;
        toasts.info(
          ev.data.reason === "cancel"
            ? m.toast_ci_restart_cancel_failed({ name })
            : m.toast_ci_restart_rerun_failed({ name }),
          { key: "ci-restart-" + ev.data.id, alert: true },
        );
        return true;
      }
      case "session:egress-drop": {
        // Review opens the repo's blocked-hosts list (#3922), where the host can be allowed.
        const session = this.byId(ev.data.id);
        const repoPath = session?.repoPath;
        const host = ev.data.host;
        const text = session
          ? m.toast_egress_drop_session({
              repo: basename(session.repoPath),
              name: session.name,
              host,
            })
          : m.toast_egress_drop({ host });
        toasts.info(text, {
          key: "egress-drop-" + ev.data.id,
          alert: true,
          action: repoPath
            ? {
                label: m.toast_egress_drop_review(),
                run: () =>
                  repoSettingsWindow.open(repoPath, {
                    section: "agent",
                    field: "egressBlockedHosts",
                  }),
              }
            : undefined,
        });
        return true;
      }
      case "session:uploads-dropped":
        toasts.info(m.toast_uploads_dropped({ count: ev.data.count }), {
          key: "uploads-dropped-" + ev.data.id,
          alert: true,
        });
        return true;
      case "session:injection-detected":
        toasts.info(m.toast_injection_detected({ count: ev.data.count }), {
          key: "injection-" + ev.data.id,
          alert: true,
        });
        return true;
      case "repo:untrusted-author":
        toasts.info(
          m.toast_untrusted_author({ repo: basename(ev.data.repoPath), issue: ev.data.issue }),
          {
            key: "untrusted-author-" + ev.data.repoPath + "-" + ev.data.issue,
            alert: true,
          },
        );
        return true;
      case "repo:target-repo-unregistered":
        toasts.info(
          m.toast_target_repo_unregistered({
            repo: basename(ev.data.repoPath),
            issue: ev.data.issue,
            slug: ev.data.slug,
          }),
          {
            key: "target-repo-unregistered-" + ev.data.repoPath + "-" + ev.data.issue,
            alert: true,
          },
        );
        return true;
      case "app:sessions-stranded":
        // Persistent, actionable: a daemon restart stranded N sessions (agents gone). One keyed,
        // sticky, alert toast with a "revive all" CTA (per the persistent-failure-toast house rule).
        toasts.info(m.toast_sessions_stranded({ count: ev.data.count }), {
          key: "sessions-stranded",
          sticky: true,
          alert: true,
          action: { label: m.toast_revive_all(), run: () => void this.reviveAllStranded() },
        });
        return true;
      case "app:auto-revived":
        toasts.info(m.toast_auto_revived({ revived: ev.data.revived, failed: ev.data.failed }), {
          key: "auto-revived",
          alert: true,
        });
        return true;
      default:
        return false;
    }
  }

  /** Handle the simple per-session data-update WS events (git, activity, subagents,
   *  claude-alive, halt) — extracted from apply() to keep that dispatch switch under
   *  the complexity gate. Returns true when `ev` was handled. */
  private applySessionDataEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "session:usage-pause":
        this.patchSession(ev.data.id, { usagePause: ev.data.usagePause });
        return true;
      case "session:shelved":
        this.patchSession(ev.data.id, { shelved: ev.data.shelved });
        return true;
      case "session:git":
        this.git = setKey(this.git, ev.data.id, ev.data.git);
        return true;
      case "session:activity":
        this.activity = setKey(this.activity, ev.data.id, ev.data.activity);
        return true;
      case "session:subagents":
        this.subagents = setKey(this.subagents, ev.data.id, ev.data.subagents);
        return true;
      case "session:artifacts":
        // #3875: always the session's full list.
        this.patchSession(ev.data.id, { artifacts: ev.data.artifacts });
        return true;
      case "session:background-busy":
        this.setBackgroundBusyFlag(ev.data.id, ev.data.busy);
        return true;
      case "session:claude-alive":
        // Prefer the folded 3-state; fall back to the boolean when an old server omits `liveness`.
        this.claudeAlive = setKey(
          this.claudeAlive,
          ev.data.id,
          ev.data.liveness ?? (ev.data.claudeAlive ? "alive" : "husk"),
        );
        this.clearStrandedToastIfEmpty(); // auto-revive/heal drained the last strand → drop the banner
        return true;
      case "session:halt":
        this.patchSession(ev.data.id, {
          haltReason: ev.data.haltReason,
          haltedAt: ev.data.haltedAt,
        });
        return true;
      case "session:login-request":
        this.loginRequests = ev.data.request
          ? setKey(this.loginRequests, ev.data.id, ev.data.request)
          : dropKey(this.loginRequests, ev.data.id);
        return true;
      case "session:gh-permission-request":
        this.ghPermissionRequests = ev.data.request
          ? setKey(this.ghPermissionRequests, ev.data.id, ev.data.request)
          : dropKey(this.ghPermissionRequests, ev.data.id);
        return true;
      case "session:action-request":
        this.actionRequests = ev.data.request
          ? setKey(this.actionRequests, ev.data.id, ev.data.request)
          : dropKey(this.actionRequests, ev.data.id);
        return true;
      case "session:manual-steps":
        this.patchSession(ev.data.id, {
          manualSteps: ev.data.manualSteps,
          // ackedAt rides along: an ack (#1060) sets it, a new blocking step clears it. An older
          // server's detection emit omits it → leave it untouched.
          ...(ev.data.manualStepsAckedAt !== undefined
            ? { manualStepsAckedAt: ev.data.manualStepsAckedAt }
            : {}),
        });
        return true;
      default:
        return false;
    }
  }

  /** Handle the review + plan-gate + recap WS events, all of which delegate to the
   *  `reviews`/`planGates`/`recaps` sub-stores. Split out of apply() so its dispatch
   *  switch stays under the complexity gate. Returns true if `ev` was handled. */
  private applySessionCardEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "session:codex-speed":
        this.patchSession(ev.data.id, ev.data, true);
        return true;
      case "session:recap":
        recaps.apply(ev.data);
        return true;
      case "session:amendments":
        amendments.apply(ev.data);
        return true;
      case "session:review-feedback":
        reviewFeedback.apply(ev.data);
        return true;
      case "session:review":
        reviews.apply(ev.data);
        return true;
      case "session:reviewing":
        reviews.setReviewing(ev.data.id, ev.data.reviewing, ev.data.env);
        if (!ev.data.reviewing) reviews.held.set(ev.data.id, false);
        return true;
      case "session:critic-activity":
        reviews.setActivity(ev.data.id, ev.data.summary);
        return true;
      case "session:review-held":
        (ev.data.kind === "plangate" ? planGates : reviews).held.set(ev.data.id, ev.data.held);
        return true;
      case "session:plangate":
        // Emitted two ways: a fresh verdict carries `gate`; a phase flip carries `planPhase`.
        if (ev.data.gate) planGates.apply(ev.data.id, ev.data.gate);
        if (ev.data.planPhase) this.patchSession(ev.data.id, { planPhase: ev.data.planPhase });
        return true;
      case "session:goal":
        this.patchSession(ev.data.id, {
          goalCondition: ev.data.goalCondition,
          goalState: ev.data.goalState,
        });
        return true;
      case "session:plangate-reviewing":
        planGates.applyReviewing(ev.data.id, ev.data.reviewing, ev.data.env);
        if (!ev.data.reviewing) planGates.held.set(ev.data.id, false);
        return true;
      case "session:plangate-activity":
        planGates.setActivity(ev.data.id, ev.data.summary);
        return true;
      case "session:spawn-notices":
        // #1944: the payload always carries the session's FULL notice list, so an empty array is a
        // genuine all-clear (a spawn that needed no clamp), not a no-op.
        spawnNotices.apply(ev.data.id, ev.data.notices ?? []);
        return true;
      default:
        return this.applySessionAccessEvent(ev);
    }
  }

  /** Per-session access — gh grants (#4119), shared repos and the on-demand Postgres flag (#4240). Split
   *  from applySessionCardEvent to keep each switch under the complexity gate. */
  private applySessionAccessEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "session:gh-grants":
        this.patchSession(ev.data.id, { ghGrants: ev.data.ghGrants });
        return true;
      case "session:shared-repo-grants":
        this.patchSession(ev.data.id, { sharedRepoGrants: ev.data.sharedRepoGrants });
        return true;
      case "session:shared-repo-request":
        this.sharedRepoRequests = ev.data.request
          ? setKey(this.sharedRepoRequests, ev.data.id, ev.data.request)
          : dropKey(this.sharedRepoRequests, ev.data.id);
        return true;
      case "session:postgres":
        this.patchSession(ev.data.id, { postgresDb: ev.data.postgresDb });
        return true;
      case "session:agent-reports":
        agentReports.apply(ev.data.id, ev.data.reports ?? []);
        return true;
      default:
        return false;
    }
  }

  setHerdrUpdate(status: HerdrUpdateStatus): void {
    if ((status.revision ?? 0) < (this.herdrUpdate?.revision ?? 0)) return;
    this.herdrUpdate = status;
    if (status.phase !== undefined) this.herdrUpdateDone = status.result ?? null;
  }

  /** Handle the three herdr self-update channel events (status / log / done). Returns true
   *  when it handled `ev`, false otherwise — split out of applyGlobalEvent so that dispatch
   *  switch stays under the complexity gate. */
  private applyHerdrUpdateEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "herdr-update:status":
        this.setHerdrUpdate(ev.data);
        return true;
      case "herdr-update:log":
        this.herdrUpdateLog = [...this.herdrUpdateLog, ev.data.line].slice(-200);
        return true;
      case "herdr-update:done":
        // Modern status snapshots carry the result with its phase/revision. A late
        // legacy done event must not finish a newer operation.
        if (this.herdrUpdate?.phase === undefined) this.herdrUpdateDone = ev.data;
        return true;
      default:
        return false;
    }
  }

  /** Handle the `codex-update:*` WS events (status / log / done), mirroring
   *  applyHerdrUpdateEvent. Split out so the dispatch switch stays under the
   *  complexity gate. Returns true if handled. */
  private applyCodexUpdateEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "codex-update:status":
        this.codexUpdate = ev.data;
        return true;
      case "codex-update:log":
        this.codexUpdateLog = [...this.codexUpdateLog, ev.data.line].slice(-200);
        return true;
      case "codex-update:done":
        this.codexUpdateDone = ev.data;
        return true;
      default:
        return false;
    }
  }

  /** Handle the `doc-agent:done` WS event. Sets the reactive `docAgentDone` signal and,
   *  when `docAgentEnabled` is true, fires an outcome-keyed toast. Returns true if handled. */
  private applyDocAgentEvent(ev: WsEvent): boolean {
    if (ev.event !== "doc-agent:done") return false;
    this.docAgentDone = ev.data;
    if (!this.docAgentEnabled) return true;
    const repo = ev.data.repoPath.split("/").pop() ?? ev.data.repoPath;
    const key = `doc-agent-done:${ev.data.repoPath}`;
    if (ev.data.outcome === "pr") {
      const url = ev.data.url;
      // Only wire the "view PR" action for a validated http(s) URL — never open an
      // unvalidated event-carried value (CodeQL js/client-side-unvalidated-url-redirection #3).
      const safeUrl = firstSafeHttpUrl(url);
      toasts.info(m.docagent_toast_pr_opened({ repo }), {
        key,
        ...(safeUrl != null
          ? {
              action: {
                label: m.docagent_toast_view_pr(),
                run: () => window.open(safeUrl, "_blank", "noopener"),
              },
            }
          : {}),
      });
    } else if (ev.data.outcome === "observe") {
      toasts.info(m.docagent_toast_observe({ repo }), { key });
    } else if (ev.data.outcome === "error") {
      toasts.info(m.docagent_toast_error({ repo }), {
        key: `doc-agent-error:${ev.data.repoPath}`,
        alert: true,
      });
    } else {
      toasts.info(m.docagent_toast_no_changes({ repo }), { key });
    }
    return true;
  }

  /** Handle the epic lifecycle WS events (update / completed / completed-cleared).
   *  Split out of applyGlobalEvent so its dispatch switch stays under the complexity
   *  gate (mirrors applyHerdrUpdateEvent / applyDocAgentEvent). Returns true if handled. */
  private applyEpicEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "epic:update":
        this.setEpic(ev.data);
        return true;
      case "epic:completed": {
        const key = `${ev.data.repoPath}#${ev.data.parentIssueNumber}`;
        // The run is over — drop the live record so the append-only `epics` map
        // doesn't pin a resync re-fetch for it forever (see setEpic). The drain's
        // trailing final epic:update (idle, all merged) is swallowed by setEpic's
        // finished-prune, so it can't resurrect the key.
        this.dropEpic(key);
        const prev = this.completedEpics.find(
          (e) => `${e.repoPath}#${e.parentIssueNumber}` === key,
        );
        const filtered = this.completedEpics.filter((e) => e !== prev);
        this.completedEpics = [withLandingGateOf(ev.data, prev), ...filtered];
        // A merged landing state is the operator's own land action resolving (#1039), not a fresh
        // completion — confirm the land instead of re-announcing "complete". Distinct dedupe-key
        // namespace (epic-landed:) so it never collides with the completion toast's key.
        if (ev.data.landingState === "merged") {
          toasts.info(m.landed_epic_toast({ number: ev.data.parentIssueNumber }), {
            key: `epic-landed:${ev.data.repoPath}#${ev.data.parentIssueNumber}`,
          });
        } else {
          toasts.info(
            m.completed_epic_toast({
              number: ev.data.parentIssueNumber,
              count: ev.data.children.length,
            }),
            { key: `epic-complete:${ev.data.repoPath}#${ev.data.parentIssueNumber}` },
          );
        }
        return true;
      }
      case "epic:landing-gate":
        // #2858: replace in place, never insert — a late frame must not resurrect a dismissed row.
        this.completedEpics = this.completedEpics.map((e) =>
          e.repoPath === ev.data.repoPath && e.parentIssueNumber === ev.data.parentIssueNumber
            ? ev.data
            : e,
        );
        return true;
      case "epic:completed-cleared":
        this.completedEpics = this.completedEpics.filter(
          (e) =>
            e.repoPath !== ev.data.repoPath || e.parentIssueNumber !== ev.data.parentIssueNumber,
        );
        return true;
      default:
        return false;
    }
  }

  /** Singleton status/snapshot pushes (usage, self-update, diagnostics, plugins,
   *  star-prompt). Extracted from applyGlobalEvent to keep that dispatch under the
   *  complexity gate. Returns true when handled. */
  private applyStatusEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "usage:limits":
        this.usageLimits = ev.data;
        return true;
      case "heavyslot:status":
        // The event never carries last results (their staleness needs a git look per worktree and
        // comes with GET /api/heavy-slot only), so keep what the last GET delivered.
        this.heavySlot = { ...ev.data, lastResults: this.heavySlot?.lastResults ?? [] };
        return true;
      case "update:status":
        this.setUpdate(ev.data);
        return true;
      case "remote:updates":
        this.machineUpdates = ev.data.machines;
        return true;
      case "diagnostics:status":
        this.diagnostics = ev.data;
        return true;
      case "plugin:status":
        this.applyPluginStatus(ev.data);
        return true;
      case "plugin:ui":
        this.applyPluginUi(ev.data);
        return true;
      case "plugin:gear":
        this.applyPluginGear(ev.data);
        return true;
      case "star-prompt:status":
        this.starPrompt = ev.data;
        return true;
      case "steering:report":
        steeringReport.apply(ev.data);
        return true;
      case "stuck:report":
        stuckReport.apply(ev.data);
        return true;
      case "plugin-update:status":
        this.pluginUpdates = ev.data;
        return true;
      case "spawn:progress":
        // Transient, never persisted: the New Task dialog reads it while its create request is in
        // flight and matches on its own spawn id. A stale value simply stops matching.
        this.spawnProgress = ev.data;
        return true;
      case "operator-assistant:update":
        this.applyAssistantUpdate(ev.data);
        return true;
    }
    return false;
  }

  private applyAssistantUpdate(
    data: Extract<WsEvent, { event: "operator-assistant:update" }>["data"],
  ): void {
    if (data.sessions) this.setAssistants(data.sessions);
    else this.setAssistant(data.session);
    if (data.permissions) this.assistantPermissions = data.permissions;
    if (data.assistantRuntime) {
      this.assistantRuntime = data.assistantRuntime;
      if (!data.assistantRuntime.enabled) this.setAssistantUnavailable("disabled");
      else if (this.assistantUnavailableReason === "disabled") {
        this.assistantAvailable = true;
        this.assistantUnavailableReason = null;
      }
    }
    if (data.switches) this.assistantSwitches = data.switches;
    if (data.runtimes) this.assistantRuntimes = data.runtimes;
  }

  /** Up Next invalidations and the default issue filter it applies (#3017). */
  private applyUpNextEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "upnext:changed":
        upNext.changed();
        return true;
      case "upnext:snapshot":
        upNext.apply(ev.data);
        return true;
      case "settings:issue-filter":
        issueFilterSettings.apply(ev.data.issueFilter);
        return true;
      case "settings:egress":
        repoConfig.applyEgressStandard(ev.data.egressStandardDefault, ev.data.egressStandardHosts);
        return true;
    }
    return false;
  }

  /** Steers, repo emojis and the machine they come from (#3967). */
  private applySettingsSourceEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "project-icons:update":
        projectIcons.apply(ev.data);
        return true;
      case "steers:update":
        steers.apply(ev.data);
        return true;
      case "settings-source:update":
        settingsSource.apply(ev.data);
        return true;
    }
    return false;
  }

  private applyRepoConfigEvent(ev: WsEvent): boolean {
    switch (ev.event) {
      case "repo:leitrechner":
        repoConfig.setLeitrechnerStatus(ev.data.repoPath, ev.data.leitrechnerStatus);
        return true;
      case "drain:status":
        if (ev.data.leitrechnerStatus)
          repoConfig.setLeitrechnerStatus(ev.data.repoPath, ev.data.leitrechnerStatus);
        this.drain = setPathKey(this.drain, ev.data.repoPath, ev.data);
        return true;
      default:
        return false;
    }
  }

  /** Handle the app-global (non per-session-row) WS events: usage limits, the
   *  self/herdr update channels, project icons, backlog + drain.
   *  Split out of apply() so its dispatch switch stays under the complexity gate. */
  private applyGlobalEvent(ev: WsEvent) {
    if (this.applySettingsSourceEvent(ev)) return;
    if (this.applyHerdrUpdateEvent(ev)) return;
    if (this.applyCodexUpdateEvent(ev)) return;
    if (this.applyDocAgentEvent(ev)) return;
    if (this.applyEpicEvent(ev)) return;
    if (this.applyStatusEvent(ev)) return;
    if (this.applyUpNextEvent(ev)) return;
    if (this.applyRepoConfigEvent(ev)) return;
    switch (ev.event) {
      case "repo-bootstrap:update":
        repoBootstrap.refresh(ev.data.repoPath);
        break;
      case "schedules:changed":
        schedules.refresh(ev.data.repoPath);
        break;
      case "backlog:update":
        this.backlog = ev.data;
        break;
      case "automerge:status":
        this.autoMerge = setPathKey(this.autoMerge, ev.data.repoPath, ev.data);
        break;
      case "queue:update":
        this.setBuildQueue(ev.data);
        break;
      case "session:epic-draft":
        epicDraftsStore.upsert(ev.data);
        break;
      case "post-merge-steps:changed":
        // Durable post-merge steps (#1061): refresh the Owed lens store if it's been opened.
        void postMergeStepsStore.refreshIfLoaded();
        break;
      case "held:changed":
        this.heldCount = ev.data.count;
        break;
      case "halt:done":
        // Fleet-wide stop landed: confirm the reach to EVERY connected operator (the
        // event fans out to all clients, not just the one who fired it). The shared
        // 'halt-done' key means this confirm supersedes the firing client's interim
        // "Halting N…" toast in place (haltHerd posts it under the same key), and also
        // dedupes back-to-back halts / the echo to the firer into one row.
        toasts.info(m.halt_done({ count: ev.data.halted }), { key: "halt-done" });
        break;
      case "mergetrain:landed":
        this.confirmMergeTrainLanded(ev.data.repoPath);
        break;
      case "draftreconcile:status":
        this.applyDraftReconcile(ev.data);
        break;
    }
  }

  /** Confirm a merge train landed. A train lands a batch (no single PR number), so this
   *  is a plain repo-keyed info toast — no per-merge update offer. The local default-branch
   *  checkout stays updatable on demand via BacklogView's Fast-forward button. */
  private confirmMergeTrainLanded(repoPath: string): void {
    const repo = repoPath.split("/").pop() ?? repoPath;
    toasts.info(m.toast_mergetrain_landed({ repo }), { key: `mergetrain-landed:${repoPath}` });
  }

  /** Handle a draft-reconcile status push. On error: raise a persistent, assertive
   *  toast (keyed per session, stays until dismissed). On success (state=null):
   *  dismiss the keyed toast for that session (if one is live). */
  private applyDraftReconcile(data: {
    repoPath: string;
    sessionId: string;
    state: "promote_error" | "enforce_error" | null;
    detail: string | null;
  }) {
    const { sessionId, state, detail } = data;
    const key = `draft-reconcile:${sessionId}`;
    if (state === "promote_error" || state === "enforce_error") {
      const text =
        state === "promote_error"
          ? m.draft_reconcile_promote_error({ desig: detail ?? "" })
          : m.draft_reconcile_enforce_error({ desig: detail ?? "" });
      const id = toasts.info(text, { key, sticky: true, alert: true });
      this.draftReconcileToastIds.set(sessionId, id);
    } else {
      // state === null: success — clear the alert if one is showing
      this.clearDraftReconcileToast(sessionId);
    }
  }

  /** Dismiss a session's persistent draft-reconcile error toast, if any. Called on a
   *  success (state=null) and on archive, so an archived session never strands a
   *  persistent error toast that can no longer self-resolve. */
  private clearDraftReconcileToast(sessionId: string) {
    const id = this.draftReconcileToastIds.get(sessionId);
    if (id !== undefined) {
      toasts.close(id);
      this.draftReconcileToastIds.delete(sessionId);
    }
  }

  /** Connect the /events WS with auto-reconnect. Returns a disposer. */
  connect(makeWs: () => WebSocket = () => new WebSocket(wsUrl("/events"))): () => void {
    let ws: WebSocket | null = null;
    let stopped = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    // Gives up on a handshake that hangs: a socket opened over a dead route (Android resume before
    // the network/VPN is back) can sit in CONNECTING with no onclose until the OS TCP timeout.
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    const clearConnectTimer = () => {
      if (connectTimer) clearTimeout(connectTimer);
      connectTimer = null;
    };
    // Consecutive short-lived connections — drives the reconnect backoff. Cleared only by a socket
    // that stayed open a while: on a flapping link the handshake often succeeds and the socket
    // dies seconds later, and resetting on every open would pin the loop at its 1 s floor.
    let failures = 0;
    let openedAt: number | null = null;
    // Last moment the stream was live, and the timer that turns a down socket into `offline`.
    let liveUntil = Date.now();
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    // Turns a reconnecting outage into `unreachable` once it has lasted UNREACHABLE_AFTER_MS.
    let unreachableTimer: ReturnType<typeof setTimeout> | null = null;
    const clearUnreachable = () => {
      if (unreachableTimer) clearTimeout(unreachableTimer);
      unreachableTimer = null;
      this.#unreachable = false;
    };
    const armUnreachable = () => {
      if (stopped || unreachableTimer || this.#unreachable || !this.offline) return;
      unreachableTimer = setTimeout(() => {
        unreachableTimer = null;
        this.#unreachable = true;
      }, UNREACHABLE_AFTER_MS);
    };
    // A fresh operator-driven attempt (wake, Retry): back to reconnecting with a full window.
    const restartReconnecting = () => {
      clearUnreachable();
      armUnreachable();
    };
    const syncSince = (at: number) => {
      if (!this.offline) {
        this.offlineSince = null;
        clearUnreachable();
        return;
      }
      if (this.offlineSince === null) this.offlineSince = at;
      armUnreachable();
    };
    const armGrace = () => {
      if (stopped || graceTimer || this.#socketStale) return;
      graceTimer = setTimeout(() => {
        graceTimer = null;
        this.#socketStale = true;
        syncSince(liveUntil);
      }, OFFLINE_GRACE_MS);
    };
    const clearGrace = () => {
      if (graceTimer) clearTimeout(graceTimer);
      graceTimer = null;
    };
    // Report whether this window is actively in use so the server can suppress
    // push banners while it is (the live UI already shows the change). Page-context
    // focus+visibility is reliable on Android, unlike a SW's WindowClient.focused.
    const active = () =>
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      document.hasFocus();
    const reportPresence = () => {
      if (ws?.readyState === WebSocket.OPEN) {
        // A fresh snapshot answers an active presence report, including after a frozen tab.
        if (active()) this.terminalOwners = null;
        ws.send(JSON.stringify({ type: "presence", active: active() }));
      }
    };
    // Mirror the same focus/visibility read into reactive state for the ambient
    // tab-signal. Set DIRECTLY in each presence handler below (not only here or in
    // wake()): on a become-visible-with-dead-socket edge onVisible→wake()→open()
    // defers presence to ws.onopen, and pageshow only wakes when persisted, so
    // routing attended through reportPresence/wake alone would let it lag.
    const syncAttended = () => {
      this.attended = active();
    };
    const open = () => {
      this.terminalOwners = null;
      // Drop the previous socket's handlers before replacing it so a superseded
      // socket's late onclose can't schedule a second, parallel reconnect.
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try {
          ws.close();
        } catch {
          /* already closed */
        }
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      clearConnectTimer();
      const sock = makeWs();
      ws = sock;
      connectTimer = setTimeout(() => {
        connectTimer = null;
        if (sock.readyState === WebSocket.CONNECTING) sock.close(); // → onclose → backoff retry
      }, connectTimeout(failures));
      ws.onopen = () => {
        clearConnectTimer();
        openedAt = Date.now();
        this.connected = true;
        clearGrace();
        // An open socket proves the link, whatever the browser last reported.
        this.#socketStale = this.#browserOffline = false;
        syncSince(openedAt);
        this.connectionEpoch += 1;
        upNext.reconnected();
        issueFilterSettings.reconnected();
        reportPresence();
      };
      ws.onmessage = (e) => {
        try {
          this.apply(JSON.parse(e.data));
        } catch {
          /* ignore malformed frames */
        }
      };
      ws.onclose = () => {
        clearConnectTimer();
        this.terminalOwners = null;
        if (this.connected) liveUntil = Date.now();
        this.connected = false;
        armGrace();
        if (openedAt !== null && Date.now() - openedAt >= STABLE_SOCKET_MS) failures = 0;
        openedAt = null;
        if (!stopped && !reconnectTimer)
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            open();
          }, reconnectDelay(failures++));
      };
      ws.onerror = () => ws?.close();
    };
    // Mobile freezes a backgrounded tab and silently drops the WS; the onclose
    // backoff timer is frozen too, so a returning tab can sit on a dead socket
    // and never resume the stream. On return, reconnect at once if the socket
    // isn't live — mirrors the PTY's visibility/pageshow poke. pageshow+persisted
    // covers iOS bfcache restore, which doesn't reliably fire visibilitychange.
    const wake = () => {
      if (stopped) return;
      // Only a confirmed-OPEN socket is left alone. A tab frozen mid-handshake
      // resumes in CONNECTING with a dead connection that may never fire
      // onopen/onclose, so treat it as stale and reopen — the open() swap nulls
      // the old socket's handlers first, so the abandoned connect is harmless.
      if (ws && ws.readyState === WebSocket.OPEN) return reportPresence();
      // The operator is back: retry fast. The backoff grown by a pre-freeze outage would otherwise
      // push the next try up to 30 s out when this first attempt beats the network back up.
      failures = 0;
      restartReconnecting();
      open(); // CONNECTING/CLOSING/CLOSED/none — resume the stream now
    };
    const onVisible = () => {
      syncAttended();
      return document.visibilityState === "visible" ? wake() : reportPresence();
    };
    // Focus can return without a visibilitychange (notification shade, split screen).
    const onFocus = () => {
      syncAttended();
      wake();
    };
    const onBlur = () => {
      syncAttended();
      reportPresence();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      syncAttended();
      if (e.persisted) wake();
    };
    const onOffline = () => {
      this.#browserOffline = true;
      syncSince(ws?.readyState === WebSocket.OPEN ? Date.now() : liveUntil);
    };
    // Back online: clear the browser's verdict and reconnect now instead of waiting out the backoff.
    const onOnline = () => {
      this.#browserOffline = false;
      syncSince(Date.now());
      wake();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisible);
      window.addEventListener("focus", onFocus);
      window.addEventListener("blur", onBlur);
      window.addEventListener("pageshow", onPageShow);
      window.addEventListener("offline", onOffline);
      window.addEventListener("online", onOnline);
    }
    syncAttended(); // correct initial value before the first open()
    // Always a fresh socket, even over an OPEN one the browser says is offline: the attempt then
    // either opens (online again) or fails and the outage turns unreachable again, never nothing.
    // The operator asked: retry fast, as on a wake.
    this.reconnectNow = () => {
      if (stopped) return;
      failures = 0;
      restartReconnecting();
      open();
    };
    armGrace();
    open();
    return () => {
      this.terminalOwners = null;
      stopped = true;
      this.reconnectNow = () => {};
      clearGrace();
      clearUnreachable();
      clearConnectTimer();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisible);
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("blur", onBlur);
        window.removeEventListener("pageshow", onPageShow);
        window.removeEventListener("offline", onOffline);
        window.removeEventListener("online", onOnline);
      }
      ws?.close();
    };
  }
}

/** Reconnect backoff for the /events socket: full jitter over 1 s doubling to a 30 s cap. A flat
 *  1 s loop on a flapping link (in-flight Wi-Fi) reopened constantly, and every reopen fires a
 *  forced ~20-request resync — saturating the very link that was failing. */
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_CAP_MS = 30_000;
/** A socket open at least this long counts as a recovered link and resets the backoff. */
const STABLE_SOCKET_MS = 10_000;
/** How long the socket may be down before the UI says it is offline: a deploy restart or a tab
 *  wake reconnects within ~1–2 s and must not flash the notice. */
const OFFLINE_GRACE_MS = 3_000;
/** How long the UI says "reconnecting" before it calls the server unreachable: a phone waking over
 *  a slow network usually reconnects within the first two attempts (4 s + 8 s connect timeouts). */
const UNREACHABLE_AFTER_MS = 15_000;
/** A handshake still pending after this long is abandoned and retried through the backoff. Doubles
 *  with each failure (4 s → 30 s cap) so a slow-but-working link (in-flight Wi-Fi, DERP relay) still
 *  connects eventually, while the first attempt after a wake gives up fast. */
const CONNECT_TIMEOUT_BASE_MS = 4_000;
export function connectTimeout(attempt: number): number {
  return Math.min(RECONNECT_CAP_MS, CONNECT_TIMEOUT_BASE_MS * 2 ** attempt);
}
export function reconnectDelay(attempt: number, rand: () => number = Math.random): number {
  return Math.round(rand() * Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** attempt));
}

export function wsUrl(path: string): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}${path}`;
}
