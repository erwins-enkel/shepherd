export type CodexSpeed = "codex" | "standard" | "fast";
export type CodexSpeedReason = "version" | "login" | "disabled" | "model" | "sandboxed" | "unknown";
export interface CodexSpeedOptions {
  fastUnavailable: CodexSpeedReason | null;
  standardAvailable?: boolean;
}
export interface CodexSpeedObservation {
  tier: string | null;
  at: number;
}

export type SessionStatus = "running" | "idle" | "blocked" | "done" | "archived";
/** Coarse liveness of a session's agent process (#1630). `alive` = a live agent backs the pane;
 *  `husk` = the agent process is gone but not a daemon-restart strand (e.g. a normal Codex
 *  between-turns exit); `stranded` = a herdr-restored husk needing revival. */
export type LivenessState = "alive" | "husk" | "stranded";
export type SessionArchiveReason = "operator" | "merged" | "drain" | "relaunch" | "stale" | "noop";
export const AGENT_PROVIDERS = ["claude", "codex"] as const;
export type AgentProvider = (typeof AGENT_PROVIDERS)[number];
/** A repo's coding-CLI setting (#3441): "inherit" follows the global default CLI. */
export type RepoAgentProviderSetting = "inherit" | AgentProvider;

/** Capacity failover state. While `active`, `current` is the counterpart the default CLI was
 *  switched to and `from` the exhausted provider it will be restored to once that one has
 *  weekly headroom again. Mirrors `ProviderFailoverStatus` in the server's `src/types.ts`. */
export interface ProviderFailoverStatus {
  active: boolean;
  from: AgentProvider | null;
  current: AgentProvider;
}

/** Role a session plays in a comparison experiment (see server `ExperimentRole`). */
export type ExperimentRole = "variant" | "comparison";

export type BuildStepStatus = "pending" | "active" | "done" | "skipped";

export interface BuildStep {
  id: string;
  title: string;
  detail?: string;
  status: BuildStepStatus;
  position: number;
}

/** Channel of one message typed into a session (mirrors server src/steer-log.ts). Unknown
 *  values from a newer server read as "operator". */
export type SteerKind =
  | "go"
  | "plan_review"
  | "ci_fix"
  | "rebase"
  | "open_pr"
  | "nudge"
  | "review"
  | "queue"
  | "api_retry"
  | "operator";

/** One entry of GET /api/sessions/:id/steer-log — when, and which channel; never the text. */
export interface SteerLogEntry {
  ts: number;
  kind: SteerKind;
  /** The PR head the message was sent on (#2863); absent when unknown. */
  headSha?: string;
}

export interface BuildQueue {
  sessionId: string;
  steps: BuildStep[];
  approved: boolean;
  /** "auto" = autopilot pre-approval at spawn; "operator" = a human clicked Approve & run.
   *  Absent for an unapproved queue or a legacy row → renders as plain "approved". */
  approvalKind?: "auto" | "operator";
}

// ── epic authoring draft (issue #1507) ──────────────────────────────────────────

/** One child issue in an epic draft, before any GitHub write. `key` is an agent-assigned temp id
 *  used for dependency (`blockedBy`) edges before real issue numbers exist. */
export interface EpicDraftChild {
  key: string;
  title: string;
  body: string;
  acceptanceCriteria: string[];
  blockedBy: string[];
  /** Stable anchors the child will likely edit (#3423) — authoring-time overlap signal. */
  touches?: string[];
}

export interface EpicDraftParent {
  title: string;
  body: string;
  acceptanceCriteria: string[];
  nonGoals: string[];
}

export type EpicDraftStatus = "draft" | "materializing" | "approved";

/** A session's epic draft: the reviewable EPIC structure the operator approves before any GitHub
 *  write. `materializedChildren`/`parentNumber` are populated by the server-side materializer. */
export interface EpicDraft {
  sessionId: string;
  /** Bumped on every content write; approve echoes the one the operator reviewed (#3324). */
  revision: number;
  parent: EpicDraftParent;
  children: EpicDraftChild[];
  status: EpicDraftStatus;
  materializedChildren: Record<string, number>;
  parentNumber: number | null;
  parentUrl: string | null;
  /** Live materialize progress — present only while `materializing`. */
  progress?: EpicDraftProgress;
}

/** Materialize progress over every forge step: issues (children + parent), then native links. */
export interface EpicDraftProgress {
  done: number;
  total: number;
  phase: "issues" | "links";
}

export interface RepoEntry {
  name: string;
  /** Owner-qualified remote repository identity, when its forge remote is known. */
  remoteSlug?: string;
  /** A fork's upstream repository identity (`owner/name`); absent on non-forks. */
  upstreamSlug?: string;
  /** A lightweight checkout's `origin` (`owner/name`), whose forge names no project: matches other
   *  machines' sessions to it (see `checkoutRepo`); never a dispatch identity like `remoteSlug`. */
  originSlug?: string;
  /** Lower-case host of the `origin` that names this checkout's project (`remoteSlug`, else
   *  `originSlug`); with the slug, the repository's identity across machines. */
  remoteHost?: string;
  path: string;
  display: string;
  /** Most-recent session createdAt for this repo; undefined if never used. */
  lastUsedAt?: number;
  /** Count of sessions (agents) run on this repo within the recent window; undefined if none. */
  recentAgentCount?: number;
  /** True when the repo is a fork (origin = fork, upstream = original) — the repo
   *  picker shows a "Sync fork" action on these. Absent/false ⇒ not a fork. */
  isFork?: boolean;
  /** True when the repo is flagged hidden (RepoConfig.hidden). The New Task picker
   *  hides these by default but reveals them on name search. Absent/false ⇒ visible. */
  hidden?: boolean;
  /** realpathSync(path) — the form session.repoPath (safeRepoDir) carries; falls back
   *  to `path` when realpath fails. Lets the client resolve a realpath'd session repo
   *  and a raw backlog repo to the same entry. */
  realPath: string;
}

/** Native iOS push setup (Settings → Notifications, #2696). Mirrors ApnsStatus in
 *  src/apns-settings.ts; never carries the key itself. */
export type ApnsField = "key" | "keyId" | "teamId" | "topic";
export interface ApnsStatus {
  state: "unconfigured" | "configured" | "error";
  hasKey: boolean;
  keyId: string | null;
  teamId: string | null;
  topic: string;
  /** When the stored key was saved; null when none is stored or the environment supplies it. */
  keySavedAt: number | null;
  /** Fields SHEPHERD_APNS_* sets — shown read-only. */
  env: Record<ApnsField, boolean>;
  keyError: "unreadable" | "invalid" | "not_p256" | null;
  lastError: { status: number; reason: string | null; at: number } | null;
  lastDeliveredAt: number | null;
}
/** Why a save was refused; `field` names the input to point at. */
export interface ApnsConfigError {
  error: string;
  field: ApnsField;
}
/** The decision model's connection (Settings → Decision model, #3071). Mirrors
 *  JudgeConnectionStatus in src/judge-settings.ts plus today's spend; never carries the key. */
export type JudgeConnectionField = "key" | "model" | "baseUrl" | "timeoutMs";
export interface JudgeConnectionStatus {
  keySource: "env" | "stored" | "none";
  keyLast4: string | null;
  keySavedAt: number | null;
  staleKeyHost: string | null;
  lastVerify: {
    result: "ok" | "rejected" | "unreachable";
    at: number;
    status: number | null;
  } | null;
  models: string[];
  model: string;
  baseUrl: string;
  timeoutMs: number;
  defaults: { model: string; baseUrl: string; timeoutMs: number };
  env: Record<JudgeConnectionField, boolean>;
  authFailure: { status: number; at: number } | null;
  lastOkAt: number | null;
  today: { day: string; calls: number; usd: number; ceilingUsd: number } | null;
}
/** Settings → Workspace → Entire (#4763). Mirrors src/entire-connection.ts; never carries a secret. */
export interface EntireHost {
  host: string;
  secretValid: boolean;
  accountId: string | null;
  secretCreatedAt: number | null;
  expiresAt: number | null;
  expiry: "ok" | "soon" | "expired" | "unknown";
  daysLeft: number | null;
}
export interface EntireStatus {
  hosts: EntireHost[];
  restartRequired: boolean;
  /** `present` is null when the global git config could not be read. */
  gitInclude: { path: string; present: boolean | null };
  forgesPath: string;
}
export type EntireCleanupState = "done" | "kept" | "failed";
export interface EntireDisconnected extends EntireStatus {
  cleanup: { token: EntireCleanupState; gitInclude: EntireCleanupState };
}
export interface EntireRepo {
  slug: string;
  host: string | null;
  permission: "read" | "write" | "admin" | null;
}
export interface EntireTestResult {
  accountId: string;
  secretCreatedAt: number;
  repos: EntireRepo[];
  truncated: boolean;
}
export interface EntireError {
  error:
    | "host_invalid"
    | "secret_invalid"
    | "validity_invalid"
    | "login_refused"
    | "unreachable"
    | "repos_failed"
    | "forges_unreadable"
    | "write_failed"
    | "git_config_failed"
    | "not_found";
  /** Entire's own explanation of a refused login. */
  reason?: string | null;
}

export interface JudgeConnectionError {
  error:
    | "env_locked"
    | "key_invalid"
    | "model_invalid"
    | "base_url_invalid"
    | "timeout_invalid"
    | "key_required"
    | "key_rejected"
    | "unreachable";
  field: JudgeConnectionField;
  status?: number | null;
}
/** One registered push device in the settings list (opaque id, never the endpoint). */
export interface PushDevice {
  id: string;
  kind: "ios" | "web";
  /** The app a "web" device belongs to; absent for browsers and on older servers. */
  platform?: string;
  environment: "sandbox" | "production" | null;
  userAgent: string;
  locale: string;
  createdAt: number;
  registeredAt: number;
  categories: { agent: boolean; reviews: boolean; ci: boolean };
}
/** What one test push came to, in the push service's own words. */
export interface PushTestResult {
  delivered: boolean;
  status: number | null;
  reason: string | null;
}

/** A minted machine access token as the server reports it (#2082) — never the plaintext value,
 *  which exists exactly once, in the response to the mint request. */
export interface AccessToken {
  id: string;
  name: string;
  /** Last 4 characters of the plaintext, so the list can render `shp_…a9Fz`. */
  hint: string;
  createdAt: number;
  /** null = never used. Stamped on use, throttled to one write per minute. */
  lastUsedAt: number | null;
  /** null = never expires. */
  expiresAt: number | null;
  /** What the token may reach (#2083). Fixed at mint — there is no route to change it, so the
   *  list renders this read-only. Tokens minted before scopes existed report `full`. */
  scope: TokenScope;
  /** null grants all repositories; [] grants none. Editable by the operator. */
  repoPaths: string[] | null;
}

/** Mirrors TOKEN_SCOPES in src/token-scopes.ts — the server rejects any other value at mint.
 *  Duplicated by hand because `ui/` cannot import from the server package. */
export type TokenScope = "read" | "answer" | "submit" | "full";

/** This Shepherd's identity as other machines see it (`GET /api/instance`, #2759). Mirrors
 *  `InstanceIdentity` in src/remote-instances/identity.ts. `platform` is linux | macos | windows,
 *  or the raw host platform for anything else. */
export interface InstanceIdentity {
  instanceId: string;
  name: string;
  version: string;
  federationApi: number;
  platform: string;
  arch: string;
  /** Last capability probe (#2770); null before the first one, absent from older servers. */
  capabilities?: CapabilityReport | null;
  load?: HostLoadReport | null;
}

/** Mirrors CapabilityCheck in src/remote-instances/capabilities.ts (#2770). `id` is a vocabulary
 *  entry (`agent:claude`, `android-sdk`, …); `reason` a machine code, null when `ok`; `detail` the
 *  language-neutral version the machine found (`16.4 (16F6)` for Xcode, #2771), if any. */
export interface CapabilityCheck {
  id: string;
  ok: boolean;
  reason: string | null;
  detail?: string | null;
}

/** What a Shepherd verified it can run: one check per vocabulary entry, with the probe's age and
 *  the server's stale verdict at response time. */
export interface CapabilityReport {
  vocabulary: number;
  probedAt: number;
  ageMs: number;
  stale: boolean;
  checks: CapabilityCheck[];
}

/** Mirrors RemoteInstanceStatus in src/remote-instances/service.ts. */
export type RemoteInstanceStatus =
  "checking" | "connected" | "unreachable" | "unauthorized" | "incompatible" | "identity_mismatch";

/** A connected machine as the update window lists it — mirrors MachineUpdate in
 *  src/remote-instances/service.ts. `update` is the machine's own GET /api/update as of its last
 *  answered probe; null until one answered. */
export interface MachineUpdate {
  instanceId: string;
  name: string;
  platform: string | null;
  status: RemoteInstanceStatus;
  /** Machine code refining a non-connected status (`timeout`, `battery_pause`, …). */
  reason?: string | null;
  /** When the machine announced its battery pause; null unless it is paused now. */
  batteryPauseSince?: number | null;
  update: UpdateStatus | null;
}

/** A connected machine as the server reports it (#2759) — never the token itself. */
export interface RemoteInstance {
  instanceId: string;
  /** `label` when set, else `reportedName`. */
  name: string;
  label: string | null;
  reportedName: string;
  url: string;
  /** Last 4 token characters, matching the target's access-token list; null for short tokens. */
  tokenHint: string | null;
  createdAt: number;
  status: RemoteInstanceStatus;
  /** Machine code refining a non-connected status (timeout, token_restricted, api_version, …). */
  reason: string | null;
  checkedAt: number | null;
  /** Last successful check; `info` and `projects` come from it. */
  lastSeenAt: number | null;
  info: { version: string; federationApi: number; platform: string; arch: string } | null;
  /** Forge slugs (`owner/repo`) of the machine's checkouts. */
  projects: string[] | null;
  /** The machine's verified capabilities from the last successful check; null if none reported. */
  capabilities: CapabilityReport | null;
  /** The machine's heavy-check slot as of its last answered check; `stale` = it is not connected
   *  now, so this is its last known state. Null if it never reported one. */
  heavySlot?: { snapshot: HeavySlotSnapshot; readAt: number; stale: boolean } | null;
  /** When the machine announced its battery pause; null unless it is paused now (then `status`
   *  is `unreachable` with reason `battery_pause`). */
  batteryPauseSince?: number | null;
  /** False for platforms not cleared to run tasks (Windows) and while the platform is unknown. */
  released: boolean;
}

/** A Shepherd mirroring this one right now (#3056), as `GET /api/remote-instances` lists it under
 *  `incoming`. Its `instanceId` and `name` are what it claims: unverified, for display only. */
export interface IncomingMirror {
  instanceId: string | null;
  name: string | null;
  /** The access token it uses here; null for `SHEPHERD_TOKEN`. */
  tokenName: string | null;
  since: number;
  /** `both` only when a machine connected here has that ID, confirmed by its latest check;
   *  `unknown` when it sends no ID (an older release). */
  direction: "both" | "one" | "unknown";
}

export interface HostLoadReport {
  sampledAt: number;
  load1: number;
  cpuCount: number;
  runningSessions: number;
  ageMs: number;
  stale: boolean;
}

export interface PlacementLoad {
  state: "normal" | "diverted" | "busy" | "unknown";
  preferredHost: SessionHost;
  preferredReport: HostLoadReport | null;
  selectedReport: HostLoadReport | null;
}

/** Where a task was placed and why (#2772) — mirrors `Placement` in
 *  src/remote-instances/placement.ts. Language-neutral; `#lib/placement.ts` puts it into words. */
export interface Placement {
  mode: "auto" | "manual";
  target: SessionHost;
  requirements: string[];
  /** What decided: the operator, the requirements (one platform fits), the platform order (several
   *  fit, `preferred` set), spare host capacity, or that only one machine can run the task. */
  basis: "manual" | "requirements" | "preference" | "only_candidate" | "load";
  preferred: string | null;
  /** The Shepherd that decided. */
  by: { instanceId: string; name: string };
  decidedAt: number;
  load?: PlacementLoad;
}

/** Why the create would refuse a task (#2772): its `code` and `error`, plus the fields that code
 *  carries — `missing` (capabilities, or `{capability, reason}` for a named machine), `together`,
 *  `elsewhere`, `host`, `reason`. */
export interface PlacementRefusal {
  code: string;
  error: string;
  host?: SessionHost;
  missing?: (string | { capability: string; reason: string })[];
  together?: boolean;
  elsewhere?: SessionHost[];
  reason?: string;
}

/** The machine a task is meant for is out of reach (#2775): the task would wait for it. `status`
 *  says why; `alternatives` fit too and are a manual choice away. */
export interface PlacementWait {
  status: string;
  alternatives: SessionHost[];
}

/** `POST /api/placement` (#2772): not active (no machine could take a task), or the machine and
 *  why — with `wait` when that machine is out of reach (#2775) — or the refusal.
 *  `deriveRequirements` (#2773): reading the task's requirements from its description can change
 *  where it runs. */
export interface PlacementPreview {
  active: boolean;
  placement?: Placement;
  wait?: PlacementWait;
  refusal?: PlacementRefusal;
  deriveRequirements?: boolean;
}

/** `POST /api/requirements/derive` (#2773) — mirrors `RequirementsDerivation` in
 *  src/requirements-classify-core.ts. Language-neutral: requirements, or the alternatives to ask
 *  about, never prose. `status` is open: an unknown one reads as nothing derived. */
export interface RequirementsDerivation {
  status: "skipped" | "derived" | "unclear" | "failed" | (string & {});
  requirements?: string[];
  options?: string[][];
  cause?: string;
}

export interface HeavyResourceSettings {
  enabled: boolean;
  slots: number | null;
  waitMinutes: number;
  /** Memory limit of one heavy run's own scope (#3555); null = the hardware default. */
  runMemoryMaxMiB: number | null;
  /** Read-only: does this host give each heavy run its own memory-limited scope? */
  runScope: boolean;
  brake: {
    minAvailableMiB: number | null;
    psiFullMax: number | null;
    releaseHoldSec: number | null;
  };
  heavyList: { custom: { command: string; subcommands: string[] }[]; disabled: string[] };
  defaults: {
    slots: number;
    minAvailableMiB: number;
    psiFullMax: number;
    releaseHoldSec: number;
    runMemoryMaxMiB: number;
    heavyList: { command: string; subcommands: string[] }[];
  };
  peaks: Record<string, number>;
}

/** #4232: per-repo on-demand Postgres. `auto` (#4238) gives every task-session spawn its own clone,
 *  its connection injected as DATABASE_URL + PG* env. */
export type PostgresMode = "off" | "on-request" | "auto";

/** Settings → Resources → Postgres (#4232): the shared on-demand server. */
export interface PostgresSettings {
  enabled: boolean;
  port: number;
  idleMinutes: number;
  image: string;
}

export interface Settings {
  heavySlot?: HeavyResourceSettings;
  /** Absent from older servers. */
  postgres?: PostgresSettings;
  repoRoot: string;
  repoRootDisplay: string;
  /** True on a genuine server-detected first run: the onboarding surface must block until the
   *  operator picks a repo root (see `Onboarding.svelte`'s `blocking` prop). Flips false once a
   *  root is persisted. */
  firstRunPending: boolean;
  remoteControlAtStartup: boolean;
  /** Whether an env-provisioned `SHEPHERD_TOKEN` is configured — the fact only, never the value.
   *  Drives the Access panel's status line so an empty token list can't read as "no machine
   *  access at all" on a deployment where the env token has been serving clients all along. */
  envTokenActive: boolean;
  /** Daily sweep that prunes old archived sessions; kill switch (default on). */
  sessionHousekeepingEnabled: boolean;
  /** Auto-revive stranded default-account sessions after a herdr daemon restart (#1630); opt-in
   *  (default off). */
  autoReviveEnabled: boolean;
  /** The platform order the machine choice ranks fitting machines by (#2772), Linux first by
   *  default; this instance's own. Absent from older servers. */
  machinePlatformOrder?: string[];
  /** The operator's House Stack (#3108): packages a project bootstrap pins to current stable.
   *  Absent from older servers. */
  houseStack?: HouseStack;
  /** The operator's default issue filter (#3017). Absent from older servers. */
  issueFilter?: IssueFilterSettings;
  /** Standard allowed hosts repos include via `egressIncludeStandard`. Absent from older servers. */
  egressStandardHosts?: string[];
  /** What a repo's `egressIncludeStandard: "inherit"` resolves to. */
  egressStandardDefault?: boolean;
  /** Hosts the egress firewall still blocks but never reports. */
  egressMutedHosts?: string[];
  /** Raw configured default-model setting (auto|default|<alias>); the New Task
   *  picker resolves `auto` via the client promo. */
  defaultModel: string;
  /** Raw Codex default-model setting (default|<curated Codex alias>). */
  defaultCodexSpeed?: Exclude<CodexSpeed, "standard">;
  defaultCodexModel: string;
  /** Global default-effort setting ("default"|<tier>); "default" emits no effort flag. */
  defaultEffort: string;
  /** Per-engine default effort ("inherit"|"default"|<tier>); "inherit" follows `defaultEffort`. */
  defaultClaudeEffort: string;
  defaultCodexEffort: string;
  /** Global default execution effort for plan-gated sessions ("default"|<tier>); "default" =
   *  same as planning, no switch at Go (#3434). Absent from older servers. */
  defaultExecutionEffort?: string;
  /** Language spawned agents use to talk to the operator ("en" | "de"). Independent of the
   *  interface language — set only from the Settings page. */
  operatorLanguage: string;
  /** What the Operator Assistant may do (Settings → Assistant); absent from an older server. */
  assistantRuntime?: AssistantRuntimeSettings;
  assistantPermissions?: AssistantPermissions;
  /** Per-role ENVIRONMENT settings for the helper agents Shepherd spawns: a CLI pair per role.
   *  `<role>Cli` ∈ "inherit" | "claude" | "codex" ("inherit" follows `defaultAgentProvider` +
   *  `defaultModel`); `<role>Model` ∈ "default" | <alias for that CLI>. The Settings UI shows each
   *  role's effective resolved CLI · model alongside its environment pickers. */
  criticCli: string;
  criticModel: string;
  criticEffort: string;
  plannerCli: string;
  plannerModel: string;
  plannerEffort: string;
  recapCli: string;
  recapModel: string;
  recapEffort: string;
  docAgentCli: string;
  docAgentModel: string;
  docAgentEffort: string;
  namerCli: string;
  namerModel: string;
  namerEffort: string;
  autopilotCli: string;
  autopilotModel: string;
  autopilotEffort: string;
  /** Default interactive agent provider for newly spawned task sessions. */
  defaultAgentProvider?: AgentProvider;
  /** While active, `defaultAgentProvider` above is a temporary capacity substitution. */
  providerFailover?: ProviderFailoverStatus;
  /** When true, Up Next quick-start launches with the default coding CLI without opening the
   *  "Choose coding CLI" picker, even when more than one CLI is ready. */
  upnextSkipCliPicker: boolean;
  /** Per-CLI quick-start presets (#3507); `{}` until one is set up. Absent on older servers. */
  upnextQuickStarts?: UpNextQuickStarts;
  /** How spawned agents authenticate: "subscription" (OAuth) | "api-key". */
  authMode: string;
  /** Whether an Anthropic API key is configured. The key itself is NEVER sent. */
  hasApiKey: boolean;
  /** Max PR-critic auto-address rounds before escalating to a human (global). */
  prReviewCyclesCap: number;
  /** Display-only: lower bound for prReviewCyclesCap (drives the stepper's min). */
  prReviewCyclesMin: number;
  /** Display-only: upper bound for prReviewCyclesCap (drives the stepper's max). */
  prReviewCyclesMax: number;
  /** Max plan-gate revise rounds before escalating to a human (global). */
  planReviewCyclesCap: number;
  /** Display-only: lower bound for planReviewCyclesCap (drives the stepper's min). */
  planReviewCyclesMin: number;
  /** Display-only: upper bound for planReviewCyclesCap (drives the stepper's max). */
  planReviewCyclesMax: number;
  /** Account-wide extra-credit (paid overage) spend ceiling; drain pauses above it.
   *  0 = pause on ANY extra-credit spend. */
  extraCreditsDrainCeiling: number;
  /** Display-only: archived sessions older than this many days are pruned. */
  sessionRetentionDays: number;
  /** Display-only: newest archived sessions kept regardless of age. */
  sessionRetentionKeep: number;
  /** Days without activity before a repo turns cold and its background GitHub reads stop
   *  (#2837); 0 = off, every repo polled. Absent from older servers. */
  warmRepoDays?: number;
  /** The agent node's own tailnet hostname; the UI builds preview iframe URLs from it
   *  when the HUD is fronted on a different host than the node. Null when tailscale is
   *  absent → fall back to the operator's own connection host. */
  previewHost: string | null;
  /** Whether usage-aware task holding is enabled (new tasks paused when usage is high). */
  usageHoldEnabled: boolean;
  /** Usage percentage at or above which new tasks are held (0–100); also the threshold
   *  below which the usage-halt retry trigger becomes available. */
  usageHoldPct: number;
  /** Whether held tasks auto-start once usage drops below the threshold. When false, held
   *  tasks stay queued until the operator starts (or discards) each one manually. */
  usageHoldAutoRelease: boolean;
  /** Working agents before a queued start waits; null = `queueMaxWorkingDefault`. */
  queueMaxWorking: number | null;
  /** The hardware default for `queueMaxWorking` (read-only). */
  queueMaxWorkingDefault: number;
  /** Whether usage-aware model downgrade is enabled: at/above usageDowngradePct, every spawn
   *  (main + role agents) runs on usageDowngradeModel instead of its configured model. */
  usageDowngradeEnabled: boolean;
  /** Usage percentage at or above which spawns downgrade to usageDowngradeModel (0–100).
   *  Meant to sit BELOW usageHoldPct: downgrade first, then hold. */
  usageDowngradePct: number;
  /** Model spawns downgrade to when usage is high — a default-model setting ("auto"|"default"|<alias>). */
  usageDowngradeModel: string;
  /** Read-only: whether the logged-in Claude account can spawn Claude Mythos. */
  mythosAvailable: boolean;
  /** Opt the main session into Claude Code's fullscreen renderer (research preview). */
  tuiFullscreen: boolean;
  /** Superpowers stays on in Claude sessions drain didn't start (repos without a plugin allowlist). */
  attendedSuperpowers: boolean;
  /** Global reduced-notifications mode: when on, only the ready-after-5s push (+ usage/credit alerts) is sent. */
  reducedPushMode: boolean;
  /** Whether the PR-gated doc agent feature is enabled. */
  docAgentEnabled: boolean;
  /** Whether the doc agent runs in observe-only mode (no PR opened). */
  docAgentAct: boolean;
  /** Judge (#2369): whether the stop classifier is routed through the decision model. Inert unless
   *  `judgeHasKey` is also true — the flag and the credential are separate on purpose. */
  judgeEnabled: boolean;
  /** Whether a judge credential is configured. Never the key itself; the toggle is inert without
   *  one, and an operator has to be able to tell "off" from "no key" apart. */
  judgeHasKey: boolean;
  /** Daily USD ceiling for judge calls. On breach the classifier falls back to the agent spawn. */
  judgeDailyUsd: number;
  /** #2375: how far the judge BEHIND the blocked-pane regexes is armed. "shadow" pays for answers
   *  and logs them but can never delay a block; "armed" lets the probability buy a short hold.
   *  Shares `judgeHasKey` and the daily ceiling above, but is armed independently of
   *  `judgeEnabled`. */
  blockJudgeMode: "off" | "shadow" | "armed";
  /** Up Next readiness rerank (#2535): reorders the Recommended sort within each group by a judge
   *  readiness band. Priority and repo groups never move. Inert unless the judge is armed. */
  upNextReadiness: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
}

export interface DirListing {
  path: string;
  display: string;
  parent: string | null;
  entries: DirEntry[];
}

/** One entry in a session scratchpad listing (#1164). `path` is relative to the scratchpad root. */
export interface ScratchEntry {
  name: string;
  type: "file" | "dir";
  path: string;
  /** Creation date in epoch ms — birth time when the filesystem records it, else modified-time
   *  fallback. Omitted when the server's stat failed (the entry is still surfaced). */
  createdMs?: number;
  /** true when this entry is a symlink resolving outside the root (worktree view only);
   *  rendered as a disabled, non-navigable row. */
  linkOutside?: boolean;
  /** true only on the synthetic "Attachments" overlay folder (#1717); the UI renders a
   *  localized label for it and treats its subtree as read-only. */
  attachments?: boolean;
}

/** Where a host path lives in a session's Files tab — `GET /api/sessions/:id/files/locate` (#3997).
 *  `host`: outside both roots, a file the session reported, opened read-only (#4017). */
export interface FileTarget {
  source: "scratchpad" | "worktree" | "host";
  /** Relative to the source root, forward slashes; for `host`, the absolute host path. */
  path: string;
  type: "file" | "dir";
}

/** A reported host file's text — `GET /api/sessions/:id/files/host` (#4017). */
export interface HostFileText {
  path: string;
  size: number;
  text: string;
}

/** A directory listing within a session's scratchpad subtree (#1164). Paths are relative to the
 *  scratchpad root ("" = root); `parent` is null at the root. */
export interface ScratchListing {
  path: string;
  parent: string | null;
  entries: ScratchEntry[];
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  /** Label name → hex color (`#rrggbb`) from the forge, when available. Additive/optional;
   *  `labels` stays authoritative. Absent/partial ⇒ neutral chip fallback. */
  labelColors?: Record<string, string>;
  createdAt: number;
  /** Epoch ms of the issue's last change on the forge; absent when the forge (or an older
   *  cached payload) doesn't report it — readers fall back to `createdAt`. */
  updatedAt?: number;
  /** GitHub/Gitea logins assigned to the issue (empty when unassigned). Drives the
   *  "mine & unassigned" filter (#824). */
  assignees: string[];
  /** Login of the issue's author, when the forge supplies it (GitHub always; Gitea via
   *  `user.login`). Absent on hosts/paths that don't fetch it. Surfaced as the "by {login}"
   *  row text and drives the author filter. */
  author?: string;
  /** Numbers of the issue's still-OPEN blockers (GitHub issue dependencies), attached by
   *  /api/issues. Absent/empty ⇒ not blocked. Drives the "blocked on #N" badge. */
  blockedBy?: number[];
}

/** Run settings the backlog task box (#2617) hands to the New Task dialog. Only fields the
 *  operator changed in the box are set — an absent field leaves the composer's own default
 *  (incl. its capacity routing and repo-override reseed) in charge. */
export interface TaskRunSeed {
  agentProvider?: AgentProvider;
  model?: string;
  effort?: string;
}

/** Global run defaults the backlog task box pre-fills from (the same settings the New Task
 *  dialog seeds with). */
export interface TaskRunDefaults {
  agentProvider: AgentProvider;
  model?: string;
  codexModel?: string;
  effort?: string;
  /** Per-engine default effort ("inherit" follows `effort`). */
  claudeEffort?: string;
  codexEffort?: string;
}

/** One `gh` transport that ran and failed while listing issues, as reported by
 *  /api/issues. Mirrors the server `GhFetchAttempt` (`src/forge/gh-attempt.ts`).
 *  GitHub lists issues over two independent budgets (`gh issue list` on GraphQL,
 *  `gh api` on REST) and falls back between them; the trail names the paths that
 *  were really tried, in the order they were tried. */
export interface IssueFetchAttempt {
  transport: "cli" | "rest";
  reason: "rate_limit" | "auth" | "not_found" | "gh_missing" | "network" | "http" | "unknown";
  /** HTTP status when gh reported one; absent otherwise. */
  status?: number;
  /** Sanitized gh output for the hover tooltip. May be empty. */
  detail: string;
}

/** Subset of an Issue attached to a task by reference (body rides out-of-band). */
export interface IssueRef {
  number: number;
  url: string;
  title: string;
  body: string;
}
/** An installed slash command (skill or command file) surfaced in the New Task
 *  "Commands" tab; picking one seeds the prompt with `/<name> `. */
export type SlashCommandScope = "project" | "user" | "plugin" | "builtin";
export interface SlashCommand {
  id?: string;
  name: string;
  displayName?: string;
  description: string;
  scope: SlashCommandScope;
  kind?: "skill" | "command" | "plugin";
  invocationName?: string;
  sourceNamespace?: string;
  sourcePath?: string;
  providers?: AgentProvider[];
  invocations?: Partial<Record<AgentProvider, string>>;
  /** Front-matter `argument-hint` (e.g. "<ticket>"), shown dimmed after the name. */
  argumentHint?: string;
}

export interface ProviderTokenConstraint {
  id: string;
  commandId?: string;
  token: string;
  providers: AgentProvider[];
  label: string;
}

export type BlockShape = "menu" | "yes-no" | "awaiting-input" | "stall" | "quota";
export interface BlockOption {
  label: string;
  send: string;
}
export interface BlockReason {
  shape: BlockShape;
  options: BlockOption[];
  tail: string[];
  /** The terminal lines above option 1 when a tall dialog pushed it out of `tail`. Mirrors server
   *  `BlockReason.context`. */
  context?: string[];
  /** Discriminator for quota blocks: which sub-kind of quota exhaustion triggered this. */
  quotaKind?: "rework" | "review" | "error" | "plan";
  /** Full OAuth authorization URL an awaiting-input block is waiting on the operator to
   *  open (MCP auth flows, e.g. Notion/Vercel), sourced from the JSONL transcript rather
   *  than the word-wrapped terminal. Drives the "open in browser" affordance. */
  authUrl?: string;
  /** The AskUserQuestion dialog on screen, as data from the PreToolUse hook (#3165). Drives the
   *  native answer dialog; absent without hooks. Mirrors server `PendingAsk`. */
  ask?: PendingAsk;
  asks?: PendingAsk[];
  recheckAsks?: PendingAsk[];
  /** The ExitPlanMode approval dialog on screen, as data from the PreToolUse hook (#2779). Its
   *  plan is shown above the terminal; approval stays in the terminal. Mirrors server `PendingPlan`. */
  plan?: PendingPlan;
}

/** Mirrors server `AskQuestion` (src/ask-user-question.ts). */
export interface AskQuestion {
  id?: string;
  kind?: "single" | "multi" | "freeform";
  allowOther?: boolean;
  question: string;
  header: string;
  options: { label: string; description: string; preview?: string }[];
  multiSelect: boolean;
}

/** Mirrors server `PendingAsk`. */
export interface PendingAsk {
  toolUseId: string;
  questions: AskQuestion[];
  nearbyMessage?: string;
}

/** Mirrors server `PendingPlan` (src/plan-approval.ts). `plan` is untrusted agent text: plain text only. */
export interface PendingPlan {
  toolUseId: string;
  plan: string;
  /** True when the server cut the plan at its 32 000-char cap. */
  truncated: boolean;
}

/** POST /api/sessions/:id/answer-ask's verdict (open enum on the wire). */
export type AnswerAskResult = "verified" | "mismatch" | "unverified";

export type HoldCode =
  | "halted-error"
  | "halted-usage"
  | "autopilot-paused"
  | "blocked-menu"
  | "blocked-yes-no"
  | "blocked-awaiting-input"
  | "blocked-stall"
  | "blocked-generic"
  | "quota-rework"
  | "quota-review"
  | "quota-error"
  | "quota-plan"
  | "plan-rework"
  | "plan-question"
  | "critic-rework"
  | "ci-red"
  | "pr-conflict"
  | "awaiting-merge"
  | "train-error"
  | "stalled"
  | "recap-attention"
  | "merging"
  | "merge-rebasing"
  | "ready-merge"
  | "manual-steps"
  | "login-request"
  | "gh-permission-request"
  | "shared-repo-request"
  | "misrouted-target"
  | "epic-run-stopped"
  | "automerge-held";

/** Display params interpolated into the localized hold line. All optional; each code
 *  uses the subset it needs. `question` is verbatim agent text (not translated). */
export interface HoldParams {
  round?: number; // plan-rework: current adversarial round
  cap?: number; // plan-rework: round cap
  findings?: number; // critic-rework: open finding count
  resetAt?: number; // halted-usage: epoch ms the usage window resets
  pr?: number; // ci-red/awaiting-merge/train-error/merging/ready-merge
  rebaseCount?: number; // merge-rebasing: auto-rebase attempts
  question?: string; // autopilot-paused: the agent's hand-back question (verbatim)
  steps?: number; // manual-steps: count of un-acked non-POST-MERGE manual operator steps
  host?: string; // login-request: host of the page the agent wants logged in
  permission?: string; // gh-permission-request: the opt-in gh permission asked for (#4119)
  repo?: string; // shared-repo-request: the `owner/name` the agent wants access to
  access?: RepoAccess; // shared-repo-request: `create_issues`; absent = read
  target?: string; // misrouted-target: the `owner/name` the ticket targets (#3245)
  epic?: number; // epic-run-stopped: the epic the session is a child of (#2735)
  leadEpic?: number; // epic-run-stopped: the paused epic that leads the repo, when one does
  waitCode?: MergeWaitCode; // automerge-held: the operator-owned merge-train wait code (#3832)
}

/** An agent's open Login Request (#2882): it waits until the operator marks it done or
 *  cancelled. `url` and `reason` are agent text — render as plain text only. */
export interface LoginRequest {
  id: string;
  url: string;
  reason: string;
  createdAt: number;
}

/** Opt-in gh permission a sandboxed session can ask for (#4119). */
export type GhOptInPermission = "workflows";

/** A sandboxed agent's open gh permission request (#4119): its push needs `permission`; it waits
 *  until the operator grants or denies. `reason` and `files` are agent text — plain text only. */
export interface GhPermissionRequest {
  id: string;
  permission: GhOptInPermission;
  reason: string;
  files: string[];
  createdAt: number;
}

/** What a session may do in another GitHub repo: read it, or have Shepherd create issues there.
 *  Absent (an older server) means `read`. */
export type RepoAccess = "read" | "create_issues";

/** A sandboxed agent's open request for access to another GitHub repo; it waits until the operator
 *  answers this exact `id`. `reason` is agent text — plain text only. */
export interface SharedRepoRequest {
  id: string;
  /** `owner/name`. */
  repo: string;
  access?: RepoAccess;
  reason: string;
  createdAt: number;
}

/** Access to a GitHub repo granted to one session. `grantedBy`: `operator` or `token:<name>`. */
export interface SharedRepoGrant {
  repo: string;
  access?: RepoAccess;
  grantedAt: number;
  grantedBy: string;
}

/** An opt-in gh grant on a session (#4119). `grantedBy`: `operator` or `token:<name>`. */
export interface GhGrant {
  permission: GhOptInPermission;
  grantedAt: number;
  grantedBy: string;
}

/** The Operator Assistant's open Action Request (audit F08): an action in an `ask` group, held
 *  until the operator approves or denies that exact call. `tool` and `target` are data; `args` is
 *  agent-chosen — render as plain text only. */
export interface ActionRequest {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  target: string;
  createdAt: number;
}

export interface HoldReason {
  code: HoldCode;
  params?: HoldParams;
}

export type ForgeKind = "github" | "gitea" | "local" | "entire";
export type MergeMethod = "merge" | "squash" | "rebase";
export type ChecksState = "none" | "pending" | "success" | "failure";
/** GitHub's mergeStateStatus (mirrors server `MergeStateStatus`); absent for Gitea. */
export type MergeStateStatus =
  "behind" | "blocked" | "clean" | "dirty" | "draft" | "has_hooks" | "unknown" | "unstable";

export interface PrStatus {
  authorLogin?: string;
  isFork?: boolean;
  requestedReviewers?: string[];
  state: "none" | "open" | "merged" | "closed";
  number?: number;
  url?: string;
  title?: string;
  /** ms epoch the PR was opened; undefined when there is no PR (or a cached
   *  payload predates the field). Drives the TimePopover's "open for X" line. */
  createdAt?: number;
  mergeable?: boolean | null;
  checks: ChecksState;
  /** Names of the checks currently in flight (the `pending` subset of the rollup),
   *  e.g. `["verify / test"]`. Populated only on the GitHub path; absent on the
   *  REST fallback / Gitea and absent (not `[]`) when nothing runs. Drives the
   *  terminal CI-running banner. Order isn't stable — compare as a set. */
  runningChecks?: string[];
  /** Per-check breakdown with start/end times (same availability as `runningChecks`).
   *  Drives the session status panel. */
  jobs?: WorkflowJob[];
  /** GitHub's precise merge-state signal; absent for Gitea (mirrors server PrStatus). */
  mergeStateStatus?: MergeStateStatus;
  deployConfigured: boolean;
  headSha?: string;
  latestReview?: {
    state: "approved" | "changes_requested" | "commented";
    author: string;
    submittedAt: number;
  };
  /** Latest terminal human review state per reviewer, critic reviews excluded. */
  reviewerStates?: Record<
    string,
    { state: "approved" | "changes_requested" | "commented"; latestAt: number | null }
  >;
  /** true = PR is a draft / not ready-for-review. Absent ⇒ treat as false. */
  isDraft?: boolean;
  /** The PR's actual base (target) branch ref name, e.g. "main" — the branch a merge really
   *  lands on. Undefined when there is no PR, or on hosts that don't supply it. */
  baseRefName?: string;
  /** The method Shepherd would land this PR with (the forge's configured method). Display-only. */
  mergeMethod?: MergeMethod;
  /** Claude Ship signs on this PR (#4145); its checks are not part of `checks`/`jobs`.
   *  GitHub only; absent when no sign is present. */
  claudeShip?: ClaudeShipSignal;
}

/** What Claude Ship is doing on one PR (mirrors server forge/types ClaudeShipSignal). A check
 *  field is absent when that Claude App check run is not on the head. */
export interface ClaudeShipSignal {
  /** The `claude-pr-steward-watching` label is on the PR: PR Steward may push to it. */
  stewardWatching: boolean;
  codeReview?: ChecksState;
  approvals?: ChecksState;
}

/** Which kind of PR this is — drives the PRs tab type tag (mirrors server `PrKind`). */
export type PrKind = "regular" | "dependabot" | "release";

/** An open PR row in the backlog PRs tab (mirrors server `PullRequest`). */
export interface PullRequest {
  number: number;
  title: string;
  url: string;
  author: string;
  /** Which kind of PR this is — drives the PRs tab type tag. Computed via classifyPr. */
  kind: PrKind;
  createdAt: number;
  isDraft: boolean;
  /** null = host still computing mergeability. */
  mergeable: boolean | null;
  /** GitHub's merge-eligibility signal; absent for Gitea. `dirty` is the earlier, definite
   *  conflict signal (mergeable lags it) — the conflict chip reads both. */
  mergeStateStatus?: MergeStateStatus;
  checks: ChecksState;
  /** Per-check breakdown of the head commit, expanded from the rollup dot. */
  jobs: WorkflowJob[];
  latestReview?: {
    state: "approved" | "changes_requested" | "commented";
    author: string;
    submittedAt: number;
  };
  /** The PR's base (target) branch, populated ONLY when it is NOT the repo's
   *  default branch (e.g. an epic/stacked branch); `undefined` for the common
   *  default-targeting PR. This is intentionally NOT the raw base ref — do not
   *  rely on it to read a PR's actual target; it exists solely to surface
   *  non-default (stacked) PRs in the backlog PRs tab. */
  nonDefaultBase?: string;
  /** True when a GitHub Actions workflow run on this PR's head is awaiting manual
   *  approval to run (the fork/outside-contributor & Actions-bot `action_required`
   *  flavor; deployment-environment `waiting` gates are not detected). Drives the
   *  PRs-tab "needs approval" chip. Display-only. Absent ⇒ false. */
  awaitingWorkflowApproval?: boolean;
  /** Head commit SHA. The merge confirmation binds the operator's confirmation to it. */
  headSha?: string;
  /** The PR's actual base (target) branch — unlike `nonDefaultBase`, always populated when the
   *  host supplies it. The merge confirmation names it. */
  baseRefName?: string;
  /** The method Shepherd would land this PR with. Display-only. */
  mergeMethod?: MergeMethod;
  /** Who a manual merge of this PR would be taken over from. Absent ⇒ nobody. */
  mergeGate?: MergeResponsibility;
}

/** Result of fast-forwarding a repo's local default-branch checkout after a merge
 *  (mirrors server `PullResult` from `src/pull.ts`). On failure `reason` distinguishes
 *  benign non-fast-forwardable local states (`wrong_branch`/`dirty`/`diverged`) from a
 *  genuine `error`. */
export type PullResult =
  | { ok: true; branch: string; updated: boolean; sha: string }
  | { ok: false; reason: "wrong_branch" | "dirty" | "diverged" | "error"; branch?: string };

/** One job within a workflow run (mirrors server `WorkflowJob`). */
export interface WorkflowJob {
  name: string;
  state: ChecksState;
  url?: string;
  /** Epoch ms the job started / completed (GitHub CheckRuns only). */
  startedAt?: number;
  completedAt?: number;
  /** Median duration (ms) of this job's recent green runs on the same repo. */
  typicalMs?: number;
  /** Stands for a whole run that failed before creating any job; `url` is the run (#3831). */
  startupFailure?: boolean;
}

/** Latest run of one workflow on the default branch (mirrors server `WorkflowRun`). */
export interface WorkflowRun {
  /** Host run id — the handle re-run / cancel act on. */
  runId: number;
  /** Workflow's stable id (server `workflowDatabaseId`); used to fetch history. */
  workflowId: number;
  workflowName: string;
  runUrl: string;
  headSha: string;
  createdAt: number;
  state: ChecksState;
  jobs: WorkflowJob[];
}

// ── #1944 spawn notices (display-only clamp/refusal sidecar) ────────────────
export type SpawnNoticeKind = "plan" | "review";
/** `clamped` — the spawn RAN but its prompt was truncated to fit the OS argv budget, so the
 *  verdict was formed on less than the whole input. `failed` — it was refused and never ran. */
export type SpawnNoticeSeverity = "clamped" | "failed";
export type SpawnNoticeReason = "over-budget" | "plan-unreviewable";
/** Mirrors server `AgentReport` (src/agent-control.ts): a harness/environment problem an agent
 *  filed with the `report_problem` MCP tool. Agent-authored text — render as plain text only. */
export type AgentReportCategory =
  "missing_file" | "credential" | "tool_failure" | "egress" | "environment" | "other";
export interface AgentReport {
  id: string;
  category: AgentReportCategory;
  message: string;
  detail: string | null;
  ts: number;
}
/** Mirrors server `SpawnNotice`. NEVER a verdict — see the `spawn_notices` table in src/store.ts. */
export interface SpawnNotice {
  sessionId: string;
  kind: SpawnNoticeKind;
  severity: SpawnNoticeSeverity;
  reason?: SpawnNoticeReason | null;
  detail: string;
  steers: number;
  inputKey?: string | null;
  updatedAt: number;
}

// ── pre-execution plan gate ─────────────────────────────────────────────────
/** Claude Code `/goal` state (#2596): "held" until the plan gate's Go, "active" while unmet. */
export type GoalState = "held" | "active";
export type PlanDecision = "approved" | "changes_requested" | "error";
/** Sentinel for a server-authored plan-gate summary rendered per-locale in the UI (mirrors server
 *  `PlanSummaryCode`). Only `error` verdicts carry one today. */
export type PlanSummaryCode = "no-verdict" | "membrane-launch";
/** IDs supplied by a versioned plan gate fit the 64-character plan_answer field. */
export function isVersionedPlanQuestionId(id: string): boolean {
  return id.length === 64 && /^pq1-[a-f0-9]{60}$/.test(id);
}

/** A plan-gate verdict (mirrors server `PlanGate`), keyed client-side by session id. */
export interface PlanGate {
  manualDelivery?: { id: string; threadId: string; text: string };
  decisionDelivery?: { id: string; threadId: string; status: "uncertain" };
  sessionId: string;
  planHash: string; // sha256 of the reviewed plan; dedups re-reviews of an unchanged plan
  decision: PlanDecision;
  summary: string; // <=100 char one-liner for the badge tooltip; "" when summaryCode is set
  // Sentinel code for a server-authored summary (error → "no-verdict"), rendered per-locale; when
  // set, `summary` is "" and the UI renders from the code. Absent → render `summary` verbatim.
  summaryCode?: PlanSummaryCode | null;
  body: string; // full markdown reviewer write-up
  findings: string[]; // discrete actionable items; [] = nothing to address
  round: number; // adversarial rounds spent on the current plan streak (0 = reset)
  cap: number; // the round cap this run used — the badge reads it instead of mirroring
  approved: boolean; // load-bearing gate flag: execution allowed only when true
  plan: string; // snapshot of the reviewed plan text (surfaced in the UI panel)
  // sha256 of the LIVE .shepherd-plan.md as of the last settle-edge check (#2224); null/absent when
  // never checked. `livePlanHash !== planHash` on an APPROVED gate ⇒ the plan was edited after
  // sign-off — the state that offers a re-review. Read through planEdited() in plan-gate-badge.ts.
  livePlanHash?: string | null;
  /** Resolved Plan Gate reviewer environment. Null/absent when unavailable for legacy or
   *  restart-adopted reviews. */
  reviewerProvider?: AgentProvider | null;
  reviewerModel?: string | null;
  reviewerEffort?: string | null;
  blocks?: VisualBlock[]; // optional typed visual plan blocks (model-authored); absent → flat markdown
  // Answered question-form questions, keyed `${blockId} ${questionId}` (#1332). Mirrors the
  // server field; absent ⇒ treated as []. Drives the "unanswered plan question" amber tab
  // signal via planQuestionsUnanswered in tab-signal.svelte.ts.
  answeredQuestionKeys?: string[];
  // The cap-th plan-rework steer just landed → the FINAL round is in flight (agent revising).
  // planStallStatus (plan-status.ts) reads it to keep the genuine final round in REWORK RUNNING.
  // Absent ⇒ false.
  finalRoundPending?: boolean;
  // Operator dismissed / took over this stalled rework; the rework classification skips it.
  // Absent ⇒ false.
  dismissed?: boolean;
  // Why the effort switch at Go (or the restore at re-gate) did not happen (#3434). busy /
  // unconfirmed: Go was withheld. restore_*: planning effort not restored. Absent ⇒ none.
  effortSwitchError?: EffortSwitchError | null;
  updatedAt: number;
}

/** A session's live `.shepherd-plan.md` (mirrors server `PlanSnapshot`). `planHash` is the same
 *  digest as `PlanGate.planHash`. */
export interface PlanSnapshot {
  plan: string;
  planHash: string;
  revision: number | null;
}

/** Plan-gate effort-switch failure codes (#3434). */
export type EffortSwitchError = "busy" | "unconfirmed" | "restore_skipped" | "restore_unconfirmed";

/** Mirror of src/types.ts ExecutionHold (#4311): why a delivered steer's session still may not
 *  execute. `round`/`cap`/`findings`/`summary` ride on `changes_requested` only. */
export interface ExecutionHold {
  gate: "plan";
  reason: "reviewing" | "changes_requested" | "review_error" | "awaiting_go" | "not_reviewed";
  round?: number;
  cap?: number;
  findings?: number;
  summary?: string;
}

/** A reviewer's resolved CLI + model + effort for the currently in-flight run. Carried on the
 *  review start signal and `/inflight` bootstrap so the UI can identify Plan Gate and critic jobs
 *  before a verdict exists. `provider: null` for legacy/restart-adopted runs. */
export type ReviewerEnv = {
  provider: AgentProvider | null;
  model: string | null;
  effort: string | null;
  /** Epoch ms the run started; absent on the run-end signal / older servers. */
  startedAt?: number;
  /** The run's hard deadline in ms from `startedAt` (PR critic only). */
  timeoutMs?: number;
};

// ── visual recap blocks ──────────────────────────────────────────────────────
// mirrors server VisualBlock union (Phase 1: rich-text + callout; file-tree + diff; Phase 2: code + more)
export type CalloutTone = "info" | "decision" | "risk" | "warning" | "success";
export type FileTreeChange = "added" | "modified" | "removed" | "renamed";
export interface FileTreeEntry {
  path: string;
  change: FileTreeChange;
  note?: string;
}
export interface DiffAnnotation {
  label?: string;
  note: string;
}
export type VisualBlock =
  | { type: "rich-text"; id: string; markdown: string }
  | { type: "callout"; id: string; tone: CalloutTone; markdown: string }
  | { type: "file-tree"; id: string; title?: string; entries: FileTreeEntry[] }
  | {
      type: "diff";
      id: string;
      path: string;
      summary: string;
      annotations?: DiffAnnotation[];
      file?: DiffFile;
    }
  | {
      type: "code";
      id: string;
      filename: string;
      /** Server-populated from DiffFile — never from LLM input. */
      code?: string;
      truncated?: boolean;
    }
  | {
      type: "annotated-code";
      id: string;
      filename: string;
      /** Prose-only annotations — no line anchors (decision #4). */
      annotations?: DiffAnnotation[];
      /** Server-populated from DiffFile — never from LLM input. */
      code?: string;
      truncated?: boolean;
    }
  | {
      type: "data-model";
      id: string;
      /** Server-forced to true — never trusted from LLM input. */
      inferred?: boolean;
      entities: {
        id: string;
        name: string;
        fields: {
          name: string;
          type: string;
          pk?: boolean;
          fk?: string;
          nullable?: boolean;
          change?: FileTreeChange;
          was?: string;
        }[];
      }[];
      relations?: { from: string; to: string; kind: string }[];
    }
  | {
      type: "api-endpoint";
      id: string;
      method: string;
      path: string;
      summary?: string;
      change?: string;
      deprecated?: boolean;
      /** Server-forced to true — never trusted from LLM input. */
      inferred?: boolean;
      params?: { name: string; in: string; type: string; required?: boolean; note?: string }[];
      responses?: { status: number; description?: string; example?: string }[];
    }
  | { type: "table"; id: string; columns: string[]; rows: string[][] }
  | {
      type: "checklist";
      id: string;
      items: { id: string; label: string; note?: string; checked?: boolean }[];
    }
  | { type: "mermaid"; id: string; source: string; caption?: string; inferred?: boolean }
  | {
      type: "wireframe";
      id: string;
      surface: "browser" | "desktop" | "mobile" | "popover" | "panel";
      html: string;
      caption?: string;
    }
  | {
      type: "question-form";
      id: string;
      questions: {
        id: string;
        prompt: string;
        kind: "single" | "multi" | "freeform";
        options?: string[];
        /** UI-only (#3165, AskUserQuestion): an extra "Other…" choice with a text input, a muted
         *  description and monospace preview per option and a short header chip. The plan gate
         *  never sets these. */
        allowOther?: boolean;
        optionDescriptions?: string[];
        optionPreviews?: (string | undefined)[];
        header?: string;
      }[];
    };

/** A single operator answer to a plan question-form question, keyed by (blockId, questionId).
 *  `optionIndices` is for single (one) / multi (zero+); `text` is for freeform. Mirrors the
 *  server's RawAnswer (#803). */
export interface RawAnswer {
  blockId: string;
  questionId: string;
  optionIndices?: number[];
  text?: string;
}

// ── session recap ────────────────────────────────────────────────────────────
// mirrors server Recap / RecapState / RecapVerdict
export type RecapState = "generating" | "ready" | "failed" | "empty";
export type RecapVerdict = "ready" | "parked" | "needs_attention";
/** Mirrors server RecapSkipCode/RecapEvidenceKind/RecapSkipParams/RecapSkip — declared explicitly
 *  here (the server's `LandedWorkEvidence` isn't importable from ui/). Kept in lockstep. */
export type RecapSkipCode =
  "metadata-mismatch" | "base-refresh-failed" | "ancestry-check-failed" | "empty-diff-contradicted";
export type RecapEvidenceKind = "merged_pr" | "review" | "existing_recap";
export interface RecapSkipParams {
  branch?: string;
  current?: string;
  evidenceKind?: RecapEvidenceKind;
  evidencePr?: number;
  baseRef?: string;
}
export interface RecapSkip {
  code: RecapSkipCode;
  params: RecapSkipParams;
}
export type RecapFailureCode =
  | "auth-unavailable"
  | "source-unavailable"
  | "launch-failed"
  | "timed-out"
  | "no-result"
  | "invalid-result";
export interface RecapFailure {
  code: RecapFailureCode;
  provider: AgentProvider;
  model: string | null;
  detail?: string;
}
export type RecapDiffState = "none" | "present" | "landed";
export interface Recap {
  sessionId: string;
  state: RecapState;
  headSha: string;
  verdict: RecapVerdict | null;
  headline: string; // "" on a coded skip — render the localized headline from `skip`
  body: string; // "" on a coded skip — render the localized body from `skip`
  // Sentinel code + params for a `failed` skip rendered per-locale; absent → render headline/body verbatim.
  skip?: RecapSkip | null;
  failure?: RecapFailure | null;
  diffState?: RecapDiffState | null;
  openItems: string[];
  changedFiles: string[];
  spawnSessionId: string;
  cwd: string;
  model: string | null;
  spawnedAt: number;
  generatedAt: number | null;
  updatedAt: number;
  blocks?: VisualBlock[]; // loaded by the recap detail endpoint; omitted from lists and events
}

/** One operator amendment to a session's task (#2225) — mirrors the server's `TaskAmendment`.
 *  Append-only: `text` is never edited. `retractedAt` is the soft delete: a retracted amendment
 *  reaches no prompt but stays visible (struck through) in the record. */
export interface TaskAmendment {
  id: string;
  sessionId: string;
  text: string;
  createdAt: number;
  retractedAt: number | null;
}

/** A steer the operator marked lasting (#4590): re-injected into a Claude session after a
 *  compaction. Mirrors LastingConstraint in src/lasting-constraints.ts. */
export interface LastingConstraint {
  id: string;
  sessionId: string;
  text: string;
  createdAt: number;
}

/** One piece of PR review feedback ingested for a session (#4126): a review body (`review`), an
 *  inline review comment (`rc`) or a PR conversation comment (`ic`), from someone with write access
 *  or an allowlisted review bot. Mirrors the server's `ReviewFeedbackItem`. `body` is untrusted
 *  Markdown — render it only through `renderMarkdown`. */
export interface ReviewFeedbackItem {
  /** `review:<id>`, `rc:<id>` or `ic:<id>`. */
  id: string;
  kind: "review" | "rc" | "ic";
  author: string;
  isBot: boolean;
  body: string;
  /** Epoch ms. */
  createdAt: number;
  /** Kind `review` only. */
  reviewState?: "approved" | "changes_requested" | "commented";
  /** Kind `rc` only: the commented file. */
  path?: string;
  /** Kind `rc` only: the commented line; null when outdated. */
  line?: number | null;
  /** Kind `rc` only: `review:<id>` of the review the comment belongs to. */
  parentReviewId?: string;
  status: "pending" | "sent" | "dismissed" | "primed";
  sentAt: number | null;
  sentBy: "auto" | "operator" | null;
}

/** A session's pending review feedback plus the rolling-cap cue: automatic sends paused after 5
 *  steers in an hour (#4126). */
export interface ReviewFeedbackPending {
  items: ReviewFeedbackItem[];
  autoPaused: boolean;
}

/** Why an operator send delivered nothing (#4144). Mirrors the server's
 *  `ReviewFeedbackSendRefusal`, an open enum: an unknown value reads as `failed`. */
export type ReviewFeedbackSendRefusal =
  "not_running" | "no_pr" | "pr_closed" | "nothing_pending" | "busy" | "failed";

/** Per-repo review-feedback delivery (#4126): `off` fetches nothing; `manual` shows it on the card
 *  only; `autopilot` (default) sends automatically while autopilot is on; `always` sends
 *  automatically in attended sessions too. */
export type ReviewFeedbackMode = "off" | "manual" | "autopilot" | "always";

export type ReviewDecision = "changes_requested" | "commented" | "error";
/** Sentinel for a server-authored no-verdict reason, rendered per-locale in the UI (mirrors server
 *  `ReviewSummaryCode`). Only `error` verdicts carry one. */
export type ReviewSummaryCode =
  | "no-verdict-blocked"
  | "no-verdict-timeout"
  | "no-verdict-exited"
  | "no-verdict-unparseable"
  | "membrane-launch";

export interface ReviewVerdict {
  sessionId: string;
  headSha: string;
  decision: ReviewDecision;
  summary: string;
  /** Server-authored reason code; when set, `summary` is "" and the UI renders from the code.
   *  Absent/null (legacy rows, real verdicts) → render `summary` verbatim. */
  summaryCode?: ReviewSummaryCode | null;
  body: string;
  findings: string[]; // discrete actionable items; [] = nothing to address
  addressRound: number; // auto-address steers spent on the current findings streak
  addressCap: number; // server's streak cap for this run — the badge reads it instead of mirroring
  /** Consecutive technical critic failures on this head — the automatic-retry budget is `addressCap`. */
  errorRound?: number;
  /** When the server re-runs a technically failed critic on this same head (epoch ms); absent/null =
   *  no automatic retry. Read off the payload, never derived here (the server owns the backoff). */
  autoRetryAt?: number | null;
  finalRoundPending: boolean; // cap-th steer just delivered, no re-review yet → dimmed FINAL badge
  finalRoundTimeoutMs: number; // live abandonment timeout (ms); UI escalates FINAL→STALLED after this
  // Operator dismissed / took over this stalled critic rework; the rework classification skips it.
  // Absent ⇒ false.
  dismissed?: boolean;
  /** #2155 — how far this round's diff departed from the approved plan the critic was shown.
   *  Absent = not measured (no plan, or the run errored). ADVISORY: it moves no decision, it is
   *  shown in the review popover as a note and nowhere else. */
  planDrift?: PlanDrift | null;
  /** One line naming the biggest departure (<=140 chars); absent when nothing drifted. */
  planDriftNote?: string | null;
  url?: string;
  updatedAt: number;
}

/** Mirror of PlanDrift in src/types.ts — keep in sync. */
export type PlanDrift = "none" | "minor" | "major";
/** The per-repo sandbox confinement profile. trusted = no sandbox (default);
 *  standard = filesystem/process membrane (interactive-only, unrestricted network);
 *  autonomous = same membrane + network-egress allowlist (Anthropic + forge),
 *  required for auto/drain sessions. */
export type SandboxProfile = "trusted" | "standard" | "autonomous";
/** A repo's stored sandbox setting: a profile, or "inherit" = the global default (#2100). */
export type RepoSandboxSetting = SandboxProfile | "inherit";

/** An autonomous-tier dry run (#4598); mirrors `ProbeView` in src/autonomy-probe.ts. */
export interface AutonomyProbeStep {
  command: string;
  exitCode: number | null;
  summary: string;
}
export interface AutonomyProbe {
  sessionId: string;
  startedAt: number;
  reportedAt: number | null;
  status: "running" | "reported" | "abandoned";
  sandboxApplied: SandboxProfile | null;
  egressApplied: boolean;
  report: {
    install: AutonomyProbeStep;
    check: AutonomyProbeStep;
    missingEnv: { test: string; vars: string[]; evidence: string }[];
  } | null;
  facts: { commitsAhead: number | null; dirtyPaths: string[] | null } | null;
  published: {
    branchOnRemote: boolean | null;
    pr: { number: number; url: string } | null;
  } | null;
  blocked: { host: string; allowed: boolean }[];
}

/** One host the Autonomous egress firewall blocked for a repo (#3922); mirrors src/types.ts. */
export interface EgressBlock {
  host: string;
  /** Times reported — once per session that hit it. */
  count: number;
  sessions: number;
  sessionIds: string[];
  lastSeen: number;
}

/** A registry host a repo's lockfiles name (#3927); mirrors src/types.ts. */
export interface EgressSuggestion {
  host: string;
  /** Up to 5 repo-relative lockfile paths that name it. */
  sources: string[];
}

/** A repo's agent secret (#4122) as the server lists it: the name and timestamps, never the value. */
export interface RepoSecret {
  name: string;
  /** Epoch ms of the last save. */
  updatedAt: number;
  /** Epoch ms a task agent last received it; null = never. */
  lastInjectedAt: number | null;
}

export type EgressIncludeStandard = "inherit" | "on" | "off";

export interface RepoConfig {
  criticEnabled: boolean;
  /** Standalone repo-level PR critic: review EVERY open CI-green PR, not just session PRs (default off). */
  criticAllPrs: boolean;
  /** Append the named Fowler code-smell lens to the session critic's prompt (#1824). Non-blocking
   *  (matches go to a body section, never findings). Experimental trial, default OFF. */
  criticSmellLensEnabled: boolean;
  /** Claude Ship (#4147): skip the critic on a head with a Claude Code Review check run; its
   *  gates wait on that check instead. Optional — absent reads as off. */
  claudeReviewSkipsCritic?: boolean;
  autoAddressEnabled: boolean;
  autopilotEnabled: boolean;
  autoDrainEnabled: boolean;
  autoMergeEnabled: boolean;
  buildQueueEnabled: boolean;
  /** Pre-execution plan gate: grill + adversarial plan review before execution (default off). */
  planGateEnabled: boolean;
  /** Open new PRs as drafts; mutually exclusive with autoMergeEnabled (default false). */
  draftMode: boolean;
  /** Who may promote a draft PR to ready-for-review (default "human"). */
  signoffAuthority: "human" | "critic" | "either";
  /** Per-repo sandbox confinement; "inherit" (default for a new repo) follows the global default. */
  sandboxProfile: RepoSandboxSetting;
  /** Per-repo coding CLI (#3441): "inherit" (default) follows the global default CLI. Absent from
   *  older servers. */
  agentProvider?: RepoAgentProviderSetting;
  /** Per-repo default-model override; "inherit" (default) defers to the global default. */
  defaultModel: string;
  /** Per-repo default-effort override; "inherit" (default) defers to the global default. */
  defaultEffort: string;
  /** Per-repo execution-effort override (#3434): "inherit" (→ global) | "default" (same as
   *  planning) | <tier>. Absent from older servers. */
  defaultExecutionEffort?: string;
  /** Extra hosts on this repo's autonomous egress allowlist (repo settings › Sandbox, #3446);
   *  absent from older servers. */
  egressExtraHosts?: string[];
  /** Other GitHub repos (`owner/name`) this repo's sandboxed sessions may read in GitHub App mode;
   *  absent from older servers. */
  sharedRepos?: string[];
  /** Whether the global standard allowed hosts join this repo's egress allowlist: "inherit"
   *  follows the global default. Absent from older servers. */
  egressIncludeStandard?: EgressIncludeStandard;
  maxAuto: number;
  autoLabel: string;
  /** Additional priority labels; absent from older servers means none. */
  priorityLabels?: string[];
  usageCeilingPct: number;
  /** Whether this repo uses a forge (GitHub/Gitea) or lightweight local-only mode. */
  repoMode: "forge" | "lightweight";
  /** On a session PR merge, open a GitHub tracking issue listing the manual operator steps (#1061).
   *  Default off — outbound write gated behind explicit per-repo opt-in. */
  manualStepsIssueEnabled: boolean;
  /** Opens the epic's landing PR early as a draft during drain so each child merge re-runs
   *  landing CI against main (#1664). Default off — opt-in. */
  preWarmEpicLandingCi: boolean;
  /** After 30 minutes with no session or PR, the drain releases the claim label on the running
   *  epic's next child (#4025). Default off — a person may hold the label by hand. */
  epicClaimAutoRelease: boolean;
  /** While Claude Ship's PR Steward watches a PR (label `claude-pr-steward-watching`), send no
   *  rebase, CI-fix or base-moved steer for it so only one agent pushes (#4146). Default off. */
  claudeShipStewardDefer: boolean;
  /** Let the merge train and epic auto-land merge in a GitHub repo where no workflow runs on PRs (#3104),
   *  or for an Entire change that reports no checks.
   *  Default off — without CI those autonomous merges hold. */
  mergeWithoutCi: boolean;
  /** Stack epic children onto their chain predecessor's PR branch instead of waiting for it to
   *  merge (#2069). GitHub-only. Default off — opt-in. */
  epicStacksEnabled: boolean;
  /** #4103: while an epic runs or is paused, standalone labeled issues may use free auto slots
   *  alongside it (epic children first; the slot cap is shared). Needs auto-drain. Default off.
   *  Optional: an older server does not send it. */
  labelDrainAlongsideEpics?: boolean;
  /** Per-repo Shared Browser: a headful Chromium on the Shepherd host with a persistent per-repo
   *  profile this repo's agents drive. Agents can read every login in it. Default off — opt-in. */
  sharedBrowserEnabled: boolean;
  /** Exact hostnames an autonomous session's confined Browser Attach may reach (#2883). */
  browserAllowedHosts: string[];
  /** Let this repo's Claude sessions load the operator's claude.ai account connectors (Docs, Gmail,
   *  Drive, Notion …). Default off. Flipping it restarts the repo's live Claude sessions. */
  claudeAiConnectorsEnabled: boolean;
  /** Android SDK, a JDK and `/dev/kvm` in this repo's sandboxed sessions. Default off. Optional: an
   *  older server does not send it. */
  androidSdkEnabled?: boolean;
  /** Operator plugin ids this repo's non-drain Claude sessions keep (#3780); every other installed
   *  plugin is off. `null`/absent = no list: all stay on, except superpowers unless
   *  `attendedSuperpowers` is on; `[]` = all off. */
  pluginAllowlist?: string[] | null;
  /** Personal skill names this repo's non-drain Claude sessions keep (#3780); every other personal
   *  skill is off. `null`/absent = untouched; `[]` = all off. */
  skillAllowlist?: string[] | null;
  /** Hidden from the Backlog repos panel (list-only declutter; sessions/drain unaffected). Default off. */
  hidden: boolean;
  /** Pinned to the top of the Backlog repos panel (list-only ordering; sessions/drain unaffected). Default off. */
  pinned: boolean;
  /** Local, non-replicated preview start script path stored by Shepherd. */
  previewStartScript?: string | null;
  /** Command captured when Shepherd generated the local preview start script. */
  previewStartCommand?: string | null;
  /** Stop gate (#4583): the check an autopilot session must pass before it may stop; null → the
   *  worktree's scripts/check.sh when present. Absent from older servers. */
  checkCommand?: string | null;
  /** #4587: hold train merges / landing-PR auto-land of PRs touching protected paths until the
   *  operator signs off (default on). Absent from older servers. */
  protectedPathsEnabled?: boolean;
  /** #4587: the protected-path globs; null = the default list (`protectedPathsDefault`). */
  protectedPaths?: string[] | null;
  /** #4587: derived, read-only — the list in force while `protectedPaths` is null. */
  protectedPathsDefault?: string[];
  /** What clicking a live Preview chip does by default for this repo. */
  previewOpenMode: "ask" | "inline" | "tab";
  /** Preferred remote for New Task on this Shepherd. */
  defaultTaskInstanceId?: string | null;
  /** Whether PR review feedback reaches the task agent (#4126); absent from older servers. */
  reviewFeedbackMode?: ReviewFeedbackMode;
  /** Review-bot logins whose feedback counts (#4126), normalized; absent from older servers. */
  reviewFeedbackBots?: string[];
  /** Reply on and resolve an inline review thread once the agent declares it addressed after a
   *  push (#4139); absent from older servers, which read as off. */
  reviewFeedbackResolve?: boolean;
  /** On-demand Postgres for this repo's sessions (#4232), machine-local; absent from older
   *  servers, which read as off. */
  postgresMode?: PostgresMode;
  /** BYPASSRLS for this repo's Postgres session roles, machine-local; absent from older servers,
   *  which read as off. */
  postgresBypassRls?: boolean;
}

/** Live per-repo merge-train status pushed to clients (mirrors server AutoMergeStatus). */
export interface AutoMergeStatus {
  repoPath: string;
  enabled: boolean;
  /** "merging" | "rebasing" | "merge_error" | "rebase_cap" | "stacked" | "stack_untested" |
   *  "migrations" | "protected_paths" | "manual_steps" while acting/paused; null when idle.
   *  Mirrors server AutoMergeState; a newer server may send others. */
  state: string | null;
  /** A desig for the operator banner, when relevant. */
  detail: string | null;
  /** The affected session's id, so a deep-link selects it; null when none. */
  sessionId: string | null;
  /** Every full-auto PR the train is not landing right now, with why (mirrors server
   *  AutoMergeStatus.waiting). Presence means the train owns that PR. */
  waiting?: AutoMergeWait[];
}

/** Why the merge train holds a full-auto PR (mirrors server automerge-core MergeWaitCode). */
export type MergeWaitCode =
  | "merge_backoff"
  | "conflict"
  | "checks_pending"
  | "checks_failed"
  | "not_mergeable"
  | "protection_blocked"
  | "approval_pending"
  | "code_review_pending"
  | "code_review_failed"
  | "steward_watching"
  | "steward_behind"
  | "behind"
  | "rebase_cap"
  | "signoff"
  | "changes_requested"
  | "critic_error"
  | "critic_pending"
  | "stacked"
  | "manual_steps"
  | "migrations"
  | "protected_paths"
  | "no_ci"
  | "checks_absent"
  | "queued";

/** One held full-auto PR on {@link AutoMergeStatus.waiting}. */
export interface AutoMergeWait {
  sessionId: string;
  code: MergeWaitCode;
  /** `protected_paths` only (#4587): the protected files the PR touches; [] = unlistable. */
  files?: string[];
  /** `protected_paths` only (#4587): the head `files` were read from; a sign-off names it. */
  headSha?: string;
}

/** Live draft-reconcile result pushed per session (mirrors server DraftReconcileStatus).
 *  state=null = success (clear any prior alert); state=promote_error/enforce_error = failure. */
export interface DraftReconcileStatus {
  repoPath: string;
  sessionId: string;
  state: "promote_error" | "enforce_error" | null;
  detail: string | null;
}

export interface ClaimDiagnostic {
  number: number;
  title: string;
  url: string;
  ownership: "unknown";
  evidence: "complete" | "unknown";
  mergedPrs: { number: number; url: string; state: "open" | "merged" | "closed" }[];
}

export interface DrainStatus {
  leitrechnerStatus?: import("./api").RepoLeitrechnerStatus;
  repoPath: string;
  enabled: boolean;
  paused: boolean;
  reason: string | null;
  detail: string | null;
  queued: number;
  inFlight: number;
  max: number;
  epicParent: number | null;
  /** The repo's usage ceiling (%) the `usage` hold compares against; optional on the wire. */
  usageCeilingPct?: number;
  /** The running epic's run lifted the usage ceiling (`EpicRun.ignoreUsageCeiling`). */
  usageCeilingIgnored?: boolean;
  /** Read-only run picture; optional on the wire (src/drain-core.ts → RunSummary). */
  runSummary?: DrainRunSummary;
  claimDiagnostics?: ClaimDiagnostic[];
  claimDiagnosticsFailed?: boolean;
  /** #4303: the repo-rules fetch failed this many times in a row; next background attempt at
   *  `retryAt` (epoch ms). Absent below the notice threshold and from older servers. */
  configFetchFailing?: { failures: number; retryAt: number };
  /** #3016: integrated children whose session on the machine that ran them is still to settle
   *  there — also once the epic's record is gone. Absent from older servers. */
  remoteSettle?: RemoteSettlePending[];
}

/** A live drain session in the run summary — a slot holder or a landing repair. */
export interface DrainRunSession {
  sessionId: string;
  desig: string;
  issueNumber: number | null;
  epicParent: number | null;
  /** The machine it runs on when the drain sent it to another one; absent here. `sessionId` is
   *  empty while that machine has not confirmed the start. */
  host?: SessionHost;
}

/** Mirrors src/drain-core.ts → RunSummary. */
export interface DrainRunSummary {
  /** The running/paused epic's parent; null in label mode. */
  leadingEpic: number | null;
  /** Superseded epics that still have a child in flight. */
  windingDown: { epic: number; inFlight: number[] }[];
  slots: {
    used: number;
    max: number;
    holders: DrainRunSession[];
  };
  /** Landing-repair sessions (CI repair / conflict rework of an epic's landing PR, #2973) — they
   *  hold no slot, so they are not in `slots`. Absent from older servers. */
  landingRepairs?: DrainRunSession[];
  /** Next startable issue #s in drain order — also while the epic is paused. */
  next: number[];
  /** Matching labels explaining priority in label mode; absent from older servers. */
  nextPriority?: { number: number; labels: string[] }[];
  /** #4103: unmapped standalone labeled issues in drain order — `next` in label mode, those that
   *  use free slots beside a leading epic otherwise. Absent from older servers. */
  standaloneNext?: number[];
  /** Open epic children directly blocked by next[0]. */
  after: number[];
  /** Epics queued behind the leading one, head first (#2624); the head starts once the leader
   *  completes or is stopped (#2973). Absent from older servers. */
  queued?: number[];
}

// ── epics ──────────────────────────────────────────────────────────────────
export type EpicSource = "native" | "markdown";
export type EpicMode = "auto" | "attended";
export type EpicRunStatus = "idle" | "running" | "paused";
export type EpicChildState = "merged" | "in-review" | "running" | "ready" | "blocked";
export interface EpicChild {
  number: number;
  title: string;
  url: string;
  order: number;
  body: string;
  blockedBy: number[];
  state: EpicChildState;
  sessionId: string | null;
  prNumber: number | null;
  issueClosed: boolean;
  claimed: boolean;
  /** Epoch ms work on the child began; null when unknown. Absent from older servers. */
  startedAt?: number | null;
  /** Epoch ms the child was done; null while not done or when unknown. Absent from older servers. */
  endedAt?: number | null;
  /** #3423: the PR the drain retired this session-less in-review child with (checks cleared,
   *  mergeable, left for a human merge). Absent otherwise. */
  retiredPrNumber?: number;
  /** A PR confirmed open for a child whose session has ended. */
  archivedReview?: { number: number; url: string };
  /** What it needs from the machine it runs on, read from its labels and its epic's. */
  requirements?: string[];
  /** The drain sent it to another machine; absent otherwise. */
  elsewhere?: EpicChildElsewhere;
  /** #3016: the PR merged into the epic branch for it; null when recorded without one. Absent while
   *  it is not integrated (an issue merely closed is not). Absent from older servers. */
  integratedPrNumber?: number | null;
  /** #3016: integrated, but its session on the machine that ran it is not settled there yet.
   *  Absent otherwise, and from older servers. */
  remoteSettle?: EpicChildRemoteSettle;
}
/** #3016: why an integrated child's settle on another machine is still open (src/epic-core.ts). */
export type RemoteSettleReason =
  | "requested"
  | "offline"
  | "busy"
  | "held"
  | "not_merged_there"
  | "rejected"
  | "unsupported"
  | "failed";
/** #3016: an integrated child's session on another machine, still to settle there. */
export interface EpicChildRemoteSettle {
  host: SessionHost;
  sessionId: string;
  reason: RemoteSettleReason;
}
/** #3016: the same with its child and epic, as the repo's drain status lists it. */
export interface RemoteSettlePending extends EpicChildRemoteSettle {
  issueNumber: number;
  parentIssueNumber: number;
}
/** A child on another machine: where, its mirrored session there (null until the start is
 *  confirmed) and its PR once it opened one. */
export interface EpicChildElsewhere {
  host: SessionHost;
  sessionId: string | null;
  prNumber: number | null;
}
/** How an epic's children land (#3191): via its integration branch (default) or one by one on the
 *  default branch. */
export type EpicLanding = "integration" | "incremental";
export interface EpicRun {
  repoPath: string;
  parentIssueNumber: number;
  mode: EpicMode;
  status: EpicRunStatus;
  agentProvider?: AgentProvider | null;
  model?: string | null;
  effort?: string | null;
  /** The operator lifted the repo's usage ceiling for this run; only ever true while running. */
  ignoreUsageCeiling?: boolean;
  /** How the children land (#3191); absent = "integration". */
  landing?: EpicLanding;
  /** The machine (instance ID) the children run on; absent/null = automatic. */
  machine?: string | null;
}
export interface Epic {
  repoPath: string;
  parentIssueNumber: number;
  parentTitle: string;
  /** The parent issue's forge URL; absent when the parent couldn't be read (or an older server). */
  parentUrl?: string;
  source: EpicSource;
  children: EpicChild[];
  warnings: string[];
  /** True when the epic has ≥2 `ready` children and 0 dependency edges — surfaced as a
   *  dedicated translated legibility line on the epic panel (mirrors src/epic-core.ts). */
  noDependencyEdges?: boolean;
  run: EpicRun;
  /** Why the epic last stopped leading; absent while it leads or when nothing was recorded. */
  runEnd?: EpicRunEnd;
  /** The epic clock; absent from older servers. */
  timing?: EpicTiming;
  /** When the epic lands; null when there is no data to forecast from, or once it landed. Absent
   *  from older servers. */
  forecast?: EpicForecast | null;
  /** True once the epic has ever run: its landing mode can no longer change (#3191). */
  landingLocked?: boolean;
}
/** The epic clock (mirrors src/epic-core.ts), epoch ms. It runs only while the epic's run is
 *  running; running time is `(pausedAt ?? now) − startedAt − pausedMs`. */
export interface EpicTiming {
  /** Null when the epic never ran. */
  startedAt: number | null;
  /** When the clock last stopped (pause, end, supersede or completion); null while it runs. */
  pausedAt: number | null;
  /** Time the clock stood still before its latest resume. */
  pausedMs: number;
  landingStartedAt: number | null;
  landedAt: number | null;
  /** Sum of child session wall time. */
  agentMs: number;
  /** Running-clock time when no child session was alive. */
  idleMs: number;
}
/** How much the forecast rests on the epic's own measured children (mirrors src/epic-core.ts). No
 *  data at all is not a rung: the epic then carries `forecast: null`. */
export type EpicForecastConfidence = "very-low" | "low" | "medium" | "high";
/** Which of the repo's histories prices a step (mirrors src/epic-core.ts): its past epic steps, or
 *  every task's lead time. */
export type EpicForecastRepoBasis = "epic-steps" | "lead-time";
/** One child still to finish, as the forecast schedules it (epoch ms). */
export interface EpicChildForecast {
  number: number;
  /** Its real start once in flight; null while the epic's clock is stopped. */
  projectedStart: number | null;
  /** Null while the epic's clock is stopped. */
  projectedEnd: number | null;
  /** In flight for more than 1.5× the step estimate. */
  overrun: boolean;
}
/** When the epic lands and how sure that is (mirrors src/epic-core.ts), epoch ms. While the epic's
 *  clock is stopped (paused, idle) nothing is absolute: only `remainingMsFromResume`. */
export interface EpicForecast {
  /** When the landing PR is projected to merge; null while the clock is stopped. */
  finishAt: number | null;
  /** The range, from the p25 / p75 step durations; null while the clock is stopped. */
  finishLow: number | null;
  finishHigh: number | null;
  /** While the clock is stopped: ms from a resume to the landing; else null. */
  remainingMsFromResume: number | null;
  confidence: EpicForecastConfidence;
  /** The per-child estimate: the epic's measured children blended with the repo's median. */
  stepMs: number;
  /** The landing estimate: the repo's past epic landings, else 20 min. */
  landingMs: number;
  /** The epic's children with a measured duration. */
  epicSamples: number;
  /** Samples behind the repo's median (0 when it has none). */
  repoSamples: number;
  /** What the repo's median is taken over; null when it has none. */
  repoBasis: EpicForecastRepoBasis | null;
  /** The first forecast made after the first child merged — the drift anchor. */
  firstFinishAt: number | null;
  /** The finish with one more agent slot; set only when that saves ≥ 15 min and a `ready` child
   *  waits on the cap. */
  fasterWithSlots: { slots: number; finishAt: number; savedMs: number } | null;
  /** Every child not yet merged, in epic order. */
  children: EpicChildForecast[];
}
/** Why an epic stopped leading its repo (mirrors src/epic-core.ts). `via` names the access token
 *  that made the request, null for the UI. */
export interface EpicRunEnd {
  cause: "ended" | "superseded" | "completed";
  /** The epic started over this one (superseded only). */
  successor: number | null;
  at: number;
  via: string | null;
}
export interface EpicSummary {
  parentIssueNumber: number;
  parentTitle: string;
  total: number;
  merged: number;
  status: EpicRunStatus;
  source: EpicSource;
  // ── "someone else is already working / owns this epic" signals (server: computeEpicOthersFlags) ──
  // NOTE: emitted by the /api/epics inline literal (src/server.ts), which has NO server-side
  // EpicSummary type — nothing cross-checks these names at compile time; keep them in sync.
  // Optional so older payloads / UI test fixtures stay valid; the server always populates them.
  /** Children with an OPEN PR by a non-viewer (viewer's own excluded from the count). 0 → no pill. */
  inFlight?: number;
  /** Distinct non-viewer authors of those in-flight child PRs — the pill's "by …". */
  inFlightBy?: string[];
  /** Parent assignees other than the viewer. */
  assignedOthers?: string[];
  /** Parent author when it isn't the viewer, else null — the tell for a fresh, unassigned epic. */
  authoredByOther?: string | null;
}

// ── epic diagnosis (GET /api/epic/diagnose) — mirrors src/epic-diagnosis.ts ──
export type EpicDiagnosisSeverity = "info" | "warning" | "error";
export type EpicDiagnosisAction = "import-structure";
/** One structural finding about an epic's shape. `id` is a stable slug (no-children |
 *  markdown-source | truncated-open-list | all-parallel | self-dependency |
 *  outside-epic-dependency | native-body-disagree); `params` feeds message interpolation;
 *  `action` names an offered remediation when present. */
export interface EpicDiagnosisFinding {
  id: string;
  severity: EpicDiagnosisSeverity;
  params?: Record<string, string | number>;
  action?: EpicDiagnosisAction;
}
export interface EpicDiagnosis {
  parentIssueNumber: number;
  recognized: boolean;
  source: EpicSource | null;
  findings: EpicDiagnosisFinding[];
  additionalWarnings: string[];
}

// ── epic auto-fix (GET|POST /api/epic/auto-fix, #3453) — mirrors src/auto-blockers.ts ──
// Ids and codes are open enums: a newer server may send one this client doesn't know yet.
export type EpicAutoBlockerCode =
  | "sandbox_interactive"
  | "sandbox_provider_unconfined"
  | "sandbox_backend_unavailable"
  | "sandbox_egress_unavailable"
  | (string & {});
/** Where a cause lives: the repo's settings, this epic's settings, or this machine. */
export type EpicAutoBlockerScope = "repo" | "epic" | "host" | (string & {});
export type EpicAutoFixOptionId = "autonomous" | "autonomous_claude" | "trusted" | (string & {});
export type EpicAutoFixCheckId = "cli" | "bwrap" | "egress" | "remote_https" | (string & {});
export interface EpicAutoBlockerCause {
  code: EpicAutoBlockerCode;
  scope: EpicAutoBlockerScope;
  /** The sandbox profile, or the CLI for `sandbox_provider_unconfined`. */
  detail: string;
  /** #3456: the change that clears this cause in its own scope; absent for a host cause (and from
   *  an older server). Applied with `{cause: code}`. */
  fix?: EpicAutoCauseFix;
}
/** #3456: the causes that carry a fix of their own. */
export type EpicAutoFixCauseCode = "sandbox_interactive" | "sandbox_provider_unconfined";
export interface EpicAutoFixCheck {
  id: EpicAutoFixCheckId;
  ok: boolean;
}
export interface EpicAutoFixOption {
  id: EpicAutoFixOptionId;
  /** The repo's sandbox profile and/or the epic's CLI this fix sets. */
  changes: { sandboxProfile?: SandboxProfile; agentProvider?: AgentProvider };
  /** Every check passes — applying it starts the epic's children. */
  enabled: boolean;
  /** The first failing check, when disabled. */
  why?: EpicAutoFixCheckId;
  checks: EpicAutoFixCheck[];
}
/** #3456: one cause's own fix — unlike an option it need not start the children, another scope
 *  may still hold. `enabled`: its checks pass, so applying it clears the cause. */
export type EpicAutoCauseFix = Omit<EpicAutoFixOption, "id">;
export interface EpicAutoBlockers {
  /** #3456: the CLI the epic's children spawn with; absent from an older server. */
  agentProvider?: AgentProvider;
  causes: EpicAutoBlockerCause[];
  /** Empty when nothing blocks. Confined fixes first. */
  options: EpicAutoFixOption[];
  /** The option to preselect; null without options. */
  preselect: EpicAutoFixOptionId | null;
}
/** The settings a fix wrote, as they were before — what Undo sends back as `restore`. */
export interface EpicAutoFixState {
  sandboxProfile?: RepoSandboxSetting;
  agentProvider?: AgentProvider | null;
  model?: string | null;
  effort?: string | null;
}
export interface EpicAutoFixResult {
  previous: EpicAutoFixState;
  blockers: EpicAutoBlockers;
}

/** One child issue in a completed epic record.
 *  Carried inside CompletedEpic; mirrors the server-side CompletedEpicChild shape. */
export interface CompletedEpicChild {
  number: number;
  title: string;
  url: string;
  prNumber: number | null;
  prUrl: string | null;
  mergedAt: number | null;
  integrated: boolean;
}

/** A durable record of a fully-integrated epic; surfaced in the completed-epics band.
 *  GET /api/epics/completed payload item; pushed live via the `epic:completed` WS event, and its
 *  live landing-gate fields via `epic:landing-gate` (#2858). */
export interface CompletedEpic {
  repoPath: string;
  parentIssueNumber: number;
  parentTitle: string;
  completedAt: number;
  children: CompletedEpicChild[];
  /** Pinned integration branch; absent on older payloads, null when no branch was recorded. */
  integrationBranch?: string | null;
  // Stage B (#635) landing-PR carried on the band; null/'pending' until the aggregate PR opens.
  landingPrNumber: number | null;
  landingPrUrl: string | null;
  // Landing-PR lifecycle state (mirrors server EpicLandingState): pending=not yet
  // resolved, open=PR opened/reused, merged=landing PR merged (epic landed), none=nothing
  // to land, error=last attempt failed.
  landingState: "pending" | "open" | "merged" | "none" | "error";
  // Migration-awareness checkpoint (#645): migration file paths detected in the landing PR
  // (empty when none / detection unavailable) + the epoch the operator acknowledged them (null
  // until acknowledged). A non-empty migrationPaths with a null migrationsAckedAt makes the row
  // ask for acknowledgement before it can be cleared — never gates the completion flip.
  migrationPaths: string[];
  migrationsAckedAt: number | null;
  /** #4587: protected files that hold the landing PR's auto-land ([] = unlistable); null/absent
   *  = not held. */
  protectedPaths?: string[] | null;
  /** #3838: how the epic ended (mirrors server EpicOutcome); null/absent while its landing is open.
   *  `landed`/`incremental` is a success that stays in view until the operator acknowledges it. */
  outcome?: "landed" | "incremental" | "closed-unlanded" | null;
  /** #3838: when it succeeded (landing PR merged, or an incremental epic completed); epoch ms. */
  succeededAt?: number | null;
  /** #3838: when the operator confirmed the success; null until then. */
  acknowledgedAt?: number | null;
  // Live, display-only landing-PR gate signals from GET /api/epics/completed and the
  // `epic:landing-gate` frame (server #1039, #2858); present only for open-landing rows the server
  // could read. Drive the "Land epic" CTA + escalation.
  landingChecks?: ChecksState;
  landingMergeable?: boolean | null;
  landingReady?: boolean;
  /** #2858: when the open+ready landing turns stranded (epoch ms); null while not ready. The
   *  "waiting since" chip shows once the client clock passes it — no frame needed. */
  landingStrandedAt?: number | null;
  /** #3104: ready, auto-merge on, but auto-land holds — the repo has no CI and no mergeWithoutCi opt-in. */
  landingNoCiHold?: boolean;
  // When the auto-rebase pass is paused and operator action is needed (#1071); null when not paused.
  landingRebasePauseReason?: "cap" | "conflict" | "driver" | null;
  /** When the current conflict pause began (#1841); null/absent outside a conflict pause. */
  landingConflictSince?: number | null;
  /** Live (#1841, #2858): when the conflict pause turns stranded (epoch ms); null outside a
   *  conflict pause or while a rework session works it. The "conflict unresolved" chip shows once
   *  the client clock passes it. */
  landingConflictStrandedAt?: number | null;
  /** Non-actionable: a capped auto-repair agent session is live and driving this landing PR's CI
   *  back to green — suppresses the operator's CI-failing surface while genuinely live (mirrors
   *  server CompletedEpic.landingRepairing). A stuck/finished session falls back to the plain
   *  CI-failing state instead. */
  landingRepairing?: boolean;
  /** Conflict-rework sessions dispatched against this landing PR so far (#1841; auto + manual). */
  landingConflictReworkCount: number;
  /** Live (#2872): the landing PR's red checks (name + log URL) and running/green counts. Absent
   *  when the forge reports no per-check detail. Mirrors server CompletedEpic.landingCiChecks. */
  landingCiChecks?: LandingCiChecks;
  /** Live (#2872): where Shepherd's automatic handling of a red landing PR stands — drives the
   *  card's "who's handling it" bar. Mirrors server CompletedEpic.landingCiAutomation. */
  landingCiAutomation?: LandingCiAutomation;
}

/** #2872: a landing PR's per-check breakdown (mirrors the server type). */
export interface LandingCiChecks {
  failed: { name: string; url: string | null }[];
  running: number;
  passed: number;
}

/** #2872: one automatic stage on a red landing PR. `done` = budget spent (still red); `running` = in
 *  flight; `pending` = Shepherd will still act; `skipped` = it will not, for `skipReason`. */
export type LandingStageStatus = "done" | "running" | "pending" | "skipped";

/** #2872: the rerun and agent-repair stages of a red landing PR (mirrors the server type). */
export interface LandingCiAutomation {
  reruns: {
    status: LandingStageStatus;
    used: number;
    cap: number;
    skipReason: "no-github" | "draft-mode" | "not-engaged" | "draft-pr" | "no-run" | null;
  };
  repair: {
    status: LandingStageStatus;
    used: number;
    cap: number;
    skipReason: "no-github" | "draft-mode" | "draft-pr" | "auto-drain-off" | null;
    sessionId: string | null;
    sessionStartedAt: number | null;
  };
}

/** One queued backlog issue behind DrainStatus.queued — a row in the queue popover.
 *  GET /api/drain/queue?repo= payload (in drain order). */
export interface QueuedItem {
  number: number;
  title: string;
  url: string;
}

/** GET /api/sessions/:id/git payload: forge kind + current PR status. */
export interface GitState extends PrStatus {
  kind: ForgeKind;
  /** True when the repo has no CI to wait on (GitHub + no PR-triggered workflow): a terminal `checks:"none"`
   *  is treated as cleared (reviewed/merge-ready/awaiting-merge) rather than as a pre-CI race.
   *  Stamped server-side; mirror of the server GitState field. Absent ⇒ false. */
  noCi?: boolean;
  /** Who is up once the PR is open + green, when it isn't the operator (computed
   *  server-side from `.shepherd/roles.json`). Absent = the operator's turn. */
  handoff?: "reviewer" | "merger";
  /** The responsible login; absent for a fork waiting on unnamed maintainers. */
  handoffWho?: string;

  /** Active changes requested by the configured reviewer, or a maintainer on an unconfigured fork. */
  reviewBlock?: {
    reviewer: string;
    state: "changes_requested";
    latestAt: number | null;
  };
  /** Web URL of the backlog issue this session was spawned for, or absent when the
   *  session has no linked issue or the repo has no web forge (local mode). */
  issueUrl?: string;
  /** The open PR is listed in its base's merge queue (stamped server-side by the PR poller):
   *  the queue lands it, so it reads as merging. Absent ⇒ false. */
  inMergeQueue?: boolean;
  /** Who a manual merge of this PR would be taken over from. Absent ⇒ nobody. */
  mergeGate?: MergeResponsibility;
}

/** Who a manual merge would be taken over FROM (mirrors server `MergeResponsibility`).
 *
 *  Server-stamped from `.shepherd/roles.json` by the same function the merge gate runs, so the
 *  confirmation dialog states — and echoes back — exactly what the gate will re-derive. NOT the
 *  same as `handoff`, which is the herd's "waiting on" readout: that one appears only on an open
 *  + green PR and is inferred from the PR's reviewers when a repo configures no roles. */
export interface MergeResponsibility {
  handoff?: "reviewer" | "merger";
  handoffWho?: string;
  reviewBlockBy?: string;
}

/** Per-repo reviewer + merger logins, from `.shepherd/roles.json`. */
export interface RepoRoles {
  reviewer: string | null;
  merger: string | null;
}

/** A roles change waiting in an open PR, because the default branch refused the direct push.
 *  `roles` is what the PR will commit; until it merges the committed roles still apply. */
export interface RepoRolesPending {
  number: number;
  url: string | null;
  roles: RepoRoles;
  /** Set only by the request that armed (or tried to arm) host auto-merge. */
  autoMerge?: "enabled" | "disallowed" | "failed" | "unsupported";
}

/** How the repo's default branch takes changes (GitHub only). */
export interface RepoMergeSettings {
  requiresPr: boolean;
  /** null when the host did not say. */
  autoMergeAllowed: boolean | null;
  canAdminister: boolean;
  /** The repo's plan lacks auto-merge (private repo on GitHub Free); set only when true. */
  planLimited?: boolean;
}

export interface RepoRolesResult {
  roles: RepoRoles;
  me: string | null;
  pending?: RepoRolesPending;
  mergeSettings?: RepoMergeSettings;
}

export interface SessionActivity {
  /** ms epoch of the newest transcript record — the heartbeat. 0 if none yet. */
  lastActivityTs: number;
  /** Latest meaningful tool-use summary, verbatim (e.g. "edited poller.ts", "$ bun test"); null if no tool-use yet. */
  summary: string | null;
  /** ms-epoch timestamps of in-window tool-use events (oldest→newest); the activity fuse brightens with the recent ones. */
  recentTs: number[];
  /** Subset of recentTs whose tool-use errored; the activity fuse turns red when the newest did. */
  recentErrTs: number[];
  /** Concrete model id reported by the provider's runtime log. */
  runtimeModel?: string;
  /** Effective reasoning effort reported by the provider's runtime log. */
  runtimeEffort?: string;
  codexSpeedObserved?: CodexSpeedObservation;
  /** The agent polls CI itself (#2863): CI reads in its trailing run, the input tokens they cost,
   *  and when the run began. Absent when it is not polling. */
  ciPolling?: { polls: number; inputTokens: number; since: number };
}

/** Scheduled run usage pause or terminal token-budget stop. Times are epoch ms. */
export interface UsagePause {
  reason?: "budget";
  tokenBudget?: number;
  tokensUsed?: number;
  phase: "requested" | "paused";
  since: number;
  resumeAt: number | null;
  stopPct: number;
  windows: ("week" | "5h")[];
  stopSteerSent: boolean;
}

export interface Session {
  providerHandoff?: {
    id: string;
    phase:
      | "preparing"
      | "stopped"
      | "bootstrap"
      | "pending"
      | "sent"
      | "observed"
      | "uncertain"
      | "failed";
    sourceProvider: AgentProvider;
    targetProvider: AgentProvider;
    gaps: string[];
    omitted: number;
    sourceStopped?: boolean;
    waitingForOperator?: boolean;
  };
  id: string;
  desig: string;
  name: string;
  prompt: string;
  repoPath: string;
  baseBranch: string;
  branch: string | null;
  worktreePath: string;
  isolated: boolean;
  herdrSession: string;
  herdrAgentId: string;
  claudeSessionId: string;
  providerSessionId?: string;
  codexLaunchId?: string;
  agentProvider?: AgentProvider;
  model: string | null;
  // Optional on the client mirror: the server always sends it, but the only consumer
  // (`s.effort ?? "default"` when seeding the relaunch composer) tolerates its absence,
  // so test fixtures need not set it.
  effort?: string | null;
  /** Plan-gated execution effort (#3434): the tier Shepherd switches to at Go. null = same as
   *  planning (no switch). `effort` above stays the PLANNING selection. Absent on older servers. */
  executionEffort?: string | null;
  /** The tier Shepherd last put in force — the spawn flag or a CONFIRMED mid-session switch.
   *  null = provider default. Absent on older servers. Read through `sessionEnvironment()`. */
  activeEffort?: string | null;
  /** OBSERVED runtime identity (#1823) — what the agent ACTUALLY ran, read out of its
   *  transcript/rollout server-side. Distinct from `model`/`effort` above, which are what the
   *  operator CONFIGURED and are null whenever the pickers were left on default (no flag is passed
   *  then, so the CLI picks for itself and only its own log names the choice). null/absent = not
   *  observed, never "default". `runtimeEffort` stays null for Claude — its transcripts record none.
   *  Read through `sessionEnvironment()` rather than directly. */
  runtimeModel?: string | null;
  runtimeEffort?: string | null;
  codexSpeed?: CodexSpeed;
  codexSpeedLaunch?: {
    applied: CodexSpeed;
    reason: CodexSpeedReason | null;
    startedAt: number;
  } | null;
  codexSpeedObserved?: CodexSpeedObservation | null;
  codexStandardBlocked?: boolean;
  /** COLD-RESUME reading (#2042) — what the FIRST turn back into this parked session will cost,
   *  measured server-side from the transcript when the session parked and cleared again when it
   *  resumes. All three move together; null/absent means there is no current park to price
   *  (running, never parked, Codex, or no usable transcript record).
   *
   *  Read through `isColdResume()` / `coldResumeUnits()` in `#lib/cold-resume.js` rather than
   *  directly — the threshold and the parked-only rule belong in one place, so the Herd row and
   *  the status bar cannot disagree about one session. */
  contextTokens?: number | null;
  /** ms epoch the prompt cache expires. Absolute rather than a server-evaluated boolean, so the
   *  marker flips on the client's own clock tick instead of waiting for the next poll. */
  coldResumeAt?: number | null;
  resumeCostUnits?: number | null;
  /** Epoch ms the session last stopped working (entered `idle`/`done` from a working status),
   *  carried across settled→settled transitions and cleared when it resumes. The clock the
   *  server's auto-archive sweep ages against; mirrored here like the other server-observed
   *  fields above so the two session shapes stay identical over the wire. */
  settledAt?: number | null;
  status: SessionStatus;
  /** Operator-set "parked / done" flag, orthogonal to status. Default false. */
  readyToMerge: boolean;
  /** Operator-shelved: rendered in the folded Shelved group, excluded from needs-you signals,
   *  and left alone by server automation until unshelved. The agent stays alive. */
  shelved?: boolean;
  /** The operator enabled Claude's Artifact tool for this session (#4293): it stays available on
   *  every later resume, whatever the task prompt says. */
  artifactEnabled?: boolean;
  usagePause?: UsagePause | null;
  /** Epoch ms when a merge train marked this PR-session in-flight; null when not.
   *  Transient — cleared server-side on merge/close, train archive, or TTL. */
  mergingSince: number | null;
  /** Id of the owning merge-train session; null when not merging. */
  mergingTrainId: string | null;
  /** PR numbers selected by the merge train for this TRAIN session; null on non-train sessions. */
  mergeTrainPrs: number[] | null;
  autopilotEnabled: boolean | null;
  autopilotStepCount: number;
  autopilotPaused: boolean;
  /** True when autopilot judged the task done with a non-PR deliverable (research / issue
   *  creation / one-off answer) — a clean "completed", distinct from a pause. */
  autopilotComplete: boolean;
  autopilotQuestion: string | null;
  /** Plan-gate opt-in: true/false override, or null to inherit the repo default. */
  planGateEnabled: boolean | null;
  /** Plan-gate phase: "planning" (grill+review) → "executing" (gate passed); null = gate off. */
  planPhase: "planning" | "executing" | null;
  /** Claude Code `/goal` condition (#2596): held by Shepherd until Go, or active in the agent.
   *  Null / absent when the session has no goal. */
  goalCondition?: string | null;
  /** "held" = Shepherd holds the prompt's goal until the plan gate's Go; "active" = an unmet
   *  goal is running in the agent. */
  goalState?: GoalState | null;
  autoMergeEnabled: boolean | null;
  autoMergeRebaseCount: number;
  /** Whether this session was launched by the auto-drain queue. */
  auto: boolean;
  /** The sandbox profile actually applied to this session's spawn; null if not stamped. */
  sandboxApplied: SandboxProfile | null;
  /** True when the requested sandbox couldn't be applied — the agent ran unconfined. */
  sandboxDegraded: boolean;
  /** Research task kind: web research → report PR or issue; never code-PR-steered. */
  research: boolean;
  /** The operator schedule (#3469) whose firing spawned this session; null/absent otherwise. */
  scheduleId?: string | null;
  /** That schedule's current name; null when deleted or not scheduled. */
  scheduleName?: string | null;
  /** Clean-terminal kind: a bare operator shell in the repo's MAIN checkout (pane-direct, no
   *  agent, no worktree). Optional like the server mirror — absent and false are equivalent. */
  terminal?: boolean;
  /** herdr tab hosting the clean-terminal shell; null/absent on non-terminal sessions. */
  terminalTabId?: string | null;
  /** herdr pane of the clean-terminal shell (socket attach target); null/absent otherwise. */
  terminalPaneId?: string | null;
  /** Operator Assistant kind (#1446): the one interactive `claude` Shepherd owns. Never in the herd
   *  list — it reaches the UI only through `/api/operator-assistant` and its update event. Optional
   *  like the server mirror — absent and false are equivalent. */
  operatorAssistant?: boolean;
  /** A repo assistant's repo (absolute path): it sees and acts on that one repo only. Null/absent on
   *  the global Operator Assistant and on every herd row. */
  assistantRepo?: string | null;
  /** Epic-authoring task kind: attended guided shaping → an EPIC draft; writes no GitHub issues. */
  epicAuthoring: boolean;
  /** Plain task kind: the agent without guards — no plan gate, autopilot or build queue. Optional
   *  like the server mirror — absent and false are equivalent. */
  plain?: boolean;
  /** Bootstrap task kind (#3109): pinned stack, scaffold and guardrails as one PR. Optional like
   *  the server mirror — absent and false are equivalent. */
  bootstrap?: boolean;
  /** True when the network-egress allowlist was applied (autonomous sessions only). */
  egressApplied: boolean;
  /** True when the egress backend was unavailable — outbound is unrestricted despite autonomous profile. */
  egressDegraded: boolean;
  /** Issue number that seeded this session; null when launched without an issue. */
  issueNumber: number | null;
  /** Epic PARENT issue number this session was spawned as a child of; null/absent on non-epic
   *  sessions and on rows written before the field existed. Server-side identity fact (it drives
   *  merge-train exclusion and the epic retire path) mirrored here for type parity — no client
   *  consumer today, and a raw null does NOT mean "not an epic child" (see the server's
   *  `isEpicChild`, which falls back to the base-branch name). */
  epicParent?: number | null;
  /** Launch-time display metadata for the task-id tooltip. Null/absent for legacy rows. */
  launchMetadata?: SessionLaunchMetadata | null;
  /** Web URL of the linked forge issue. Populated **only** by the Done-list endpoint
   *  (`GET /api/sessions/done`) for archived sessions — the live counterpart is
   *  {@link GitState.issueUrl}, keyed by active session id and absent once archived. Same
   *  semantic URL, two distinct population paths; neither is a single source of truth. */
  issueUrl?: string;
  /** The PR the session had when it was archived, and its http(s) URL (#3892). Populated
   *  **only** by the Done-list endpoint, like {@link issueUrl}; a live session's PR is its
   *  {@link GitState}. */
  prNumber?: number;
  prUrl?: string;
  lastState: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  /** How this session was completed; null/absent for pre-feature archived rows. */
  archiveReason?: SessionArchiveReason | null;
  /** Reason the session halted mid-run; null when not halted. */
  haltReason: "usage_limit" | "completed" | "operator" | "error" | null;
  /** Epoch ms when haltReason was set; null when not halted. */
  haltedAt: number | null;
  /** Manual operator steps detected in this session's PR body (#1059); [] when none/undetected. */
  manualSteps: ManualStep[];
  /** Epoch ms the operator acknowledged the manual steps; null until acknowledged (P2). */
  manualStepsAckedAt: number | null;
  /** Opt-in gh permissions the operator granted this sandboxed session (#4119); absent/[] = none. */
  ghGrants?: GhGrant[];
  /** Other GitHub repos shared with this sandboxed session; absent/[] = none. The project's own
   *  shared repositories are in its repo config, not here. */
  sharedRepoGrants?: SharedRepoGrant[];
  /** Transient, server-derived (#4240): the session holds an on-demand Postgres clone database —
   *  gates the card menu's promote item. Live via `session:postgres`; absent on archived rows. */
  postgresDb?: boolean;
  /** Artifacts the agent published with Claude Code's `Artifact` tool (#3875), first-seen order;
   *  absent from servers before #3875. */
  artifacts?: SessionArtifact[];
  /** Comparison-experiment group id this session belongs to; null = not part of an experiment. */
  experimentId: string | null;
  /** This session's role within its experiment; null when not in one. */
  experimentRole: ExperimentRole | null;
  /** Transient, server-derived: true when the session's scratchpad holds any file/dir (#1164).
   *  Gates the Files tab. Not persisted — folded into the /api/sessions payload + session:status
   *  (idle/done) push; absent (undefined) on partial pushes that don't recompute it. */
  hasScratchpadFiles?: boolean;
  /** Set only on a session mirrored from a connected machine (#2762) — a read-only reference
   *  whose actions are not offered here. Absent on this instance's own sessions. */
  host?: SessionHost;
  /** The link to `host`; present exactly when `host` is. */
  connection?: SessionConnection;
  /** Mirrored sessions only (#3055): the PR state `host` reports, which places the session in its
   *  lifecycle group. A local session's lives in the store's `git` map, never here. */
  git?: GitState;
  /** Mirrored sessions only: the forge slug (`owner/repo`) of the session's project, as `host`'s
   *  repo index names its checkout — how a repo filter here matches it. Absent when unknown. */
  remoteSlug?: string;
  /** Mirrored sessions only: the lower-case host of that project's origin, from the same index
   *  entry as `remoteSlug`. Absent when `host` names none (an older release). */
  remoteHost?: string;
  /** The commit the worktree was actually created on (#2761); absent on rows that predate it. */
  baseCommit?: string | null;
}

/** The connected machine a mirrored session runs on (#2762). `name` is unique among machines. */
export interface SessionHost {
  instanceId: string;
  name: string;
  platform: string;
}

/** `disconnected` keeps the session with its last known state; `since` is when the state began
 *  (for `disconnected`: when the shown data was last current). */
export interface SessionConnection {
  state: "connected" | "disconnected";
  since: number;
}

/** `GET /api/sessions/:id/preview` (#2767): where a session's preview opens, as the instance
 *  running it answers — for a mirrored session, the machine, through this server. `url` names that
 *  instance's own tailnet host and slot; `unavailable` says why there is none (also while nothing
 *  is bound, when the instance cannot publish previews at all). */
export interface PreviewReach {
  bound: boolean;
  url: string | null;
  unavailable: "not_served" | "serve_denied" | "serve_failed" | "serve_pending" | null;
}

/** One connected machine's part of a collective action (#2765). `ok: false` = it gave no usable
 *  answer (`reason` says why), so its sessions are not covered by the result. */
export interface MachineOutcome {
  instanceId: string;
  name: string;
  ok: boolean;
  reason?: string;
}

/** `GET /api/sessions/clear-merged`: the merged sessions here and on every machine that answered. */
export interface ClearMergedPreview {
  ids: string[];
  leftovers: number;
  /** Leftover count per merged id, so the modal can total just the subset it clears. */
  leftoversById: Record<string, number>;
  /** Any part (here or an answering machine) can't detect leftovers. */
  probesUnavailable: boolean;
  /** This instance can't detect leftovers; a machine's own flag is on its entry (#3694). */
  localProbesUnavailable?: boolean;
  machines: (MachineOutcome & { ids: string[]; probesUnavailable?: boolean })[];
}

/** `POST /api/sessions/clear-merged`. `partial` = a machine gave no usable answer. */
export interface ClearMergedResult {
  cleared: string[];
  leftovers: number;
  partial: boolean;
  machines: (MachineOutcome & { requested: string[]; cleared: string[] })[];
}

/** An epic a connected machine's drain leads, as that machine reports it (`GET /api/remote-epics`,
 *  `remote:epics`): its own `Epic` — `repoPath` is ITS checkout — plus that repo's drain status
 *  there, the machine, the link state and the project's forge slug. View-only here. */
export type RemoteEpic = Epic & {
  host: SessionHost;
  connection: SessionConnection;
  drain: DrainStatus;
  remoteSlug?: string;
  remoteHost?: string;
};

/** A task sent to a connected machine (#2774), mirrors RemoteDispatchView in
 *  src/remote-instances/dispatch.ts. The herd shows it while `unknown` (no answer came back, it may
 *  be running there) or `canceling`; every other state means it was settled. */
export interface RemoteDispatch {
  id: string;
  state:
    | "sending"
    | "unknown"
    | "canceling"
    | "started"
    | "held"
    | "rejected"
    | "upload_failed"
    | "canceled"
    | "waiting"
    | "redirected";
  host: SessionHost;
  /** The issue title, else the prompt's first line. */
  summary: string;
  sessionId?: string;
  heldId?: string;
  reason?: string;
  code?: string;
  createdAt: number;
  updatedAt: number;
  /** Waiting only (#2775): why it is meant for `host`, how far `host` is from taking it now, and
   *  the connected machines — this one included — it could run on now. */
  placement?: Placement;
  readiness?: DispatchReadiness;
  alternatives?: SessionHost[];
}

/** How far the machine a waiting task is meant for is from taking it (#2775). */
export interface DispatchReadiness {
  state: "offline" | "unreleased" | "project_missing" | "missing_capabilities" | "ready";
  /** offline: why — a connection status or an unreachable reason code. */
  status?: string;
  missing?: { capability: string; reason: string }[];
}

/** A manual operator step parsed from a PR's shepherd:manual-steps carrier (#1059). Mirrors the
 *  server `ManualStep` shape in src/manual-steps.ts. */
export interface ManualStep {
  id: string;
  text: string;
  postMerge: boolean;
}

/** One materialized post-merge step (#1061): a ManualStep frozen at merge + a per-step done stamp.
 *  Mirrors the server `PostMergeStep` in src/types.ts. */
export interface PostMergeStep {
  id: string;
  text: string;
  postMerge: boolean;
  doneAt: number | null;
}

/** Durable post-merge materialization of a merged session's outstanding manual operator steps
 *  (#1061, epic #1056 P3). Mirrors the server `PostMergeSteps` in src/types.ts. */
export interface PostMergeSteps {
  sessionId: string;
  desig: string;
  repoPath: string;
  prNumber: number | null;
  prTitle: string;
  steps: PostMergeStep[];
  trackingIssueUrl: string | null;
  trackingIssueNumber: number | null;
  createdAt: number;
  updatedAt: number;
  clearedAt: number | null;
  /** False once the session row is gone, and for an epic's record. Absent on older servers. */
  sessionExists?: boolean;
  /** The merged PR's web page. Absent without a web forge or PR number, and on older servers. */
  prUrl?: string;
}

/** Snapshot of a session's manual steps captured when its chip is clicked, so the Owed panel can
 *  render a read-only "frozen" card when no live outstanding record exists (pre-merge, cleared,
 *  dismissed, or load-failed). #<owed> */
export interface OwedFocusSnapshot {
  sessionId: string;
  desig: string;
  repoPath: string; // session.repoPath — feeds the frozen card's repo reference (keys projectIcons)
  prNumber: number | null;
  prUrl?: string; // the PR's web page, when the git state carried one
  steps: ManualStep[]; // frozen from session.manualSteps at click time
  merged: boolean; // git state === "merged" at click time
}

/** Wire mirror of the server's SessionUsageDto (GET /api/sessions/:id/usage).
 *  `available: false` means no resolvable data source (Codex, pre-feature, cleaned
 *  transcript) — distinct from a true zero, which is `available: true, total: 0`.
 *  Splits/messageCount/byModel are null when the resolved source doesn't carry them
 *  (e.g. archive snapshots withhold byModel: they store weighted units, not raw tokens). */
export interface SessionUsage {
  available: boolean;
  source: "live" | "snapshot" | "codex" | "none";
  total: number;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  messageCount: number | null;
  byModel: Record<string, number> | null;
}

export interface ActivityEntry {
  ts: number;
  tool: string;
  summary: string;
  status: "ok" | "error" | "pending";
  /** The transcript's `tool_use.id` (Claude sessions, #3877); absent from older servers. */
  toolUseId?: string;
}

/** Mirrors server `AgentMessage` (src/agent-messages.ts): one transcript text message. */
export interface AgentMessage {
  role: "assistant" | "user";
  /** Verbatim — untrusted agent output (and, for `user`, anything the transcript logged as input). */
  text: string;
  /** ms epoch; 0 when the record carried none. */
  ts: number;
  /** On a user message Shepherd typed: which steer it is. Absent on the operator's own. */
  steer?: SteerKind;
  /** On the session's initial prompt (the transcript's first message, the operator's). */
  initial?: true;
  /** On the summary Claude Code logs as a user message when it compacts the conversation. */
  compaction?: true;
}

/** A recorded native question and its verified transcript reply. */
export interface AnsweredQuestion {
  id: string;
  question: string;
  answer: string[];
  ts: number;
}

/** Mirrors server `SessionMessages` (GET /api/sessions/:id/messages). */
export interface SessionMessages {
  /** Oldest first. */
  messages: AgentMessage[];
  answeredQuestions?: AnsweredQuestion[];
  awaitingInput: boolean;
  pendingQuestion: string | null;
  unavailable: "no-transcript" | "file-missing" | null;
  /** With `includeTools`: the window's tool calls, oldest first. */
  tools?: ActivityEntry[];
}

/**
 * One entry in a session's sub-agent roster (mirrors the server shape).
 * `startedAt`/`endedAt` are ms-epoch server time; `endedAt` absent ⇒ the
 * sub-agent is still live.
 */
export interface SubagentEntry {
  agentId: string;
  agentType: string;
  startedAt: number;
  endedAt?: number;
  /** The Agent call's short task name; absent until the server reads it, or when unavailable. */
  description?: string;
}

/** One artifact a session's agent published (#3875, mirrors the server shape). `url` and `title`
 *  are agent data: render them as text only, and an href only after `isArtifactUrl`. */
export interface SessionArtifact {
  url: string;
  title: string;
  versions: number;
  firstSeenAt: number;
  updatedAt: number;
  /** The latest publish's call: where "show in Chat" jumps (#3877). */
  toolUseId: string | null;
  /** Every recorded publish's call, oldest first (#3877): the Chat marks these. Absent from servers
   *  before #3877 (fall back to `toolUseId`). */
  toolUseIds?: string[];
  /** Stamp of the operator hide that covered this entry (#3877); the row shows only while some
   *  entry has none. */
  hiddenAt?: number;
}

export interface LimitWindow {
  pct: number;
  resetAt: number;
}
/** A provider-confirmed usage sample. Unlike LimitWindow, this is never rolled forward locally. */
export interface ObservedLimitWindow extends LimitWindow {
  scrapedAt: number;
}
export interface ObservedLimitWindows {
  session5h: ObservedLimitWindow | null;
  week: ObservedLimitWindow | null;
  /** The plan has no 5-hour window (Ultra): `session5h` is null by design, not unconfirmed. */
  session5hAbsent?: true;
}
export interface UsageRefreshStatus {
  inProgress: boolean;
  failed: boolean;
  lastAttemptAt: number | null;
}
/**
 * Paid pay-as-you-go extra-credit overage (mirrors the server's CreditWindow).
 * The truth signal for "running into extra credits" is `spent > 0` on a FRESH
 * snapshot (`!stale`), NOT `pct` — pct rounds to 0 while money is already spent.
 */
export interface CreditWindow {
  /** Panel's rounded % — can be 0 while real money is spent; do NOT rely on it for "is spending". */
  pct: number;
  /** Money spent this monthly window (e.g. 0.29). */
  spent: number;
  /** Monthly extra-usage budget (e.g. 50). */
  cap: number;
  /** Currency symbol, e.g. "€" — passed through verbatim, NOT translated. */
  currency: string;
  /** Monthly reset epoch ms, or null. */
  resetAt: number | null;
  /** When this snapshot was scraped. */
  scrapedAt: number;
  /** True when the snapshot is older than 1h (credits is scrape-fresh-only). */
  stale: boolean;
}
/**
 * Live per-model weekly sub-limit ("Current week (Fable)") — a passthrough of the last /usage
 * scrape, keyed by model. Not recomputed from JSONL, so it carries its own `stale`/`scrapedAt`
 * and a nullable `resetAt` (the gauge may render without a reset label).
 */
export interface ModelWeekWindow {
  /** Lowercase model slug, e.g. "fable" (proper-noun display name derived in the UI). */
  model: string;
  pct: number;
  resetAt: number | null;
  scrapedAt: number;
  stale: boolean;
}
export interface UsageLimits {
  session5h: LimitWindow | null;
  week: LimitWindow | null;
  /** Per-model weekly sub-limits (passthrough). Empty when none rendered. */
  perModelWeek: ModelWeekWindow[];
  /** Paid extra-credit overage; null when extra usage is off or post-reset. */
  credits: CreditWindow | null;
  stale: boolean;
  calibratedAt: number | null;
  /** true in api-key auth mode: usage tracking is subscription-only, meters carry no data. */
  subscriptionOnly: boolean;
  /** Provider-confirmed Claude values for display. Presence makes these authoritative, including null. */
  observed?: ObservedLimitWindows;
  /** State of the Claude-only provider refresh. */
  refresh?: UsageRefreshStatus;
  providers?: UsageProviderSnapshot[];
}

export interface CodexResetStatus {
  autoEnabled: boolean;
  state: "ready" | "unavailable" | "redeeming" | "verifying" | "waiting" | "account_changed";
  checkedAt: number | null;
  availableCount: number | null;
  nextExpiryAt: number | null;
  reason: "capacity" | "expiry" | "manual" | null;
  lastOutcome: "reset" | "alreadyRedeemed" | "nothingToReset" | "noCredit" | null;
  waitingCount: number;
}

export type UsageProviderSnapshot =
  | {
      provider: "claude";
      kind: "limits";
      session5h: LimitWindow | null;
      week: LimitWindow | null;
      perModelWeek: ModelWeekWindow[];
      credits: CreditWindow | null;
      stale: boolean;
      calibratedAt: number | null;
      subscriptionOnly: boolean;
      /** Provider-confirmed values for display. Presence makes these authoritative, including null. */
      observed?: ObservedLimitWindows;
    }
  | {
      provider: "codex";
      kind: "tokens";
      totalTokens: number;
      session5hTokens: number;
      weekTokens: number;
      updatedAt: number | null;
      stale: boolean;
      /** 5h/weekly used-% + reset scraped from Codex's own session rollout logs; null when no
       *  rate-limit event has been logged yet (UI then shows just the raw token counts). */
      session5h: LimitWindow | null;
      week: LimitWindow | null;
      tokenDataAvailable?: boolean;
      resetStatus?: CodexResetStatus;
      rateLimitSource?: "rollout" | "missing" | "app-server";
      rateLimitCheckedAt?: number;
      rateLimitFilesScanned?: number;
      rateLimitLatestEventAt?: number | null;
    };

export type UsageRange = "24h" | "7d" | "30d" | "all";

/** One GitHub rate-limit bucket (REST core / GraphQL). Mirrors the server
 *  `GhRateBucket`. */
export interface GhRateBucket {
  limit: number;
  used: number;
  remaining: number;
  /** Epoch-ms when this bucket refills. */
  resetAt: number;
}

/** Shepherd's own backoff state for one GitHub bucket. Mirrors the server
 *  `RateLimitSnapshot`. */
export interface GhBackoff {
  remaining: number | null;
  resetAt: number | null;
  pausedUntil: number | null;
  blocked: boolean;
}

/** GitHub REST + GraphQL rate-limit state shown in the usage view's GitHub tab.
 *  Mirrors the server `GithubRateLimitPayload`. GitHub runs the REST and GraphQL
 *  buckets independently, so one can be exhausted while the other is healthy. */
export interface GithubRateLimit {
  rest: GhRateBucket | null;
  graphql: GhRateBucket | null;
  /** Epoch-ms when these readings were fetched. */
  fetchedAt: number;
  /** Shepherd's GraphQL backoff state — explains a polling pause even before a
   *  bucket is fully empty. */
  backoff: GhBackoff;
  /** Shepherd's REST read backoff state — the only signal of a REST pause, since
   *  `rest` can read full while every real REST call is refused. */
  restBackoff: GhBackoff;
  /** Shepherd's REST write backoff state (#2805) — GitHub limits writes on a counter
   *  of their own; while `blocked`, only background writes pause. */
  restWriteBackoff: GhBackoff;
  /** The current GraphQL window split into the Shepherd server's own spend and
   *  everything else on the account (#2840); null before a reading of a live window. */
  graphqlSplit: GraphqlSpendSplit | null;
  /** The current REST write window split the same way (#2943), in requests; null before a
   *  reading of a live window. Readings come only from Shepherd's own writes. */
  restWriteSplit: GraphqlSpendSplit | null;
  /** GitHub calls of the current GraphQL window per caller (#2743), most points first. */
  callers: GhCallerTally[];
}

/** Whether an account's Actions billing could be read: `missing-scope` is the personal account
 *  without the token's `user` scope, `no-access` an org you can't see billing for. */
export type ActionsAccountStatus = "ok" | "missing-scope" | "no-access" | "error";
export type ActionsRunnerOs = "linux" | "macos" | "windows" | "other";

/** One account's GitHub Actions month. Mirrors the server `ActionsAccountBilling`. Amounts are
 *  USD; `usedUsd` is the gross of private-repo minutes, the part that draws on the allowance. */
export interface ActionsAccountBilling {
  login: string;
  kind: "user" | "org";
  status: ActionsAccountStatus;
  plan: string | null;
  /** The plan's monthly included compute; null for an unknown plan. */
  includedUsd: number | null;
  budget: { amountUsd: number; stops: boolean } | null;
  usedUsd: number;
  paidUsd: number;
  /** Private-repo spend at which workflows stop; null when no stop is known. */
  stopAtUsd: number | null;
  projection: {
    monthEndUsd: number;
    /** Epoch-ms the included compute runs (or ran) out; null when it lasts the month. */
    includedOutAt: number | null;
    /** Epoch-ms workflows stop (or stopped); null when not before the reset. */
    stopAt: number | null;
  };
  runners: { os: ActionsRunnerOs; minutes: number; grossUsd: number }[];
  topRepos: { repo: string; minutes: number; grossUsd: number }[];
  publicMinutes: number;
  publicGrossUsd: number;
  topPublicRepo: { repo: string; minutes: number } | null;
}

/** GET /api/usage/github-actions. Mirrors the server `GithubActionsBillingPayload`. */
export interface GithubActionsBilling {
  fetchedAt: number;
  periodStart: number;
  /** Epoch-ms of the next reset (start of next month, UTC). */
  resetAt: number;
  accounts: ActionsAccountBilling[];
}

/** One caller's GitHub calls in the current window. Mirrors the server `GhCallerTally`. */
export interface GhCallerTally {
  caller: string;
  calls: number;
  graphqlPoints: number;
  restCalls: number;
}

/** Mirrors the server `SpendSplit` (GraphQL points, or REST write requests). Rates are null until the window's
 *  readings span 5 min; `otherPoints` is never negative. */
export interface GraphqlSpendSplit {
  resetAt: number;
  since: number;
  until: number;
  ownPoints: number;
  otherPoints: number;
  ownPerHour: number | null;
  otherPerHour: number | null;
}

/** Raw token detail (authoring side). */
export interface UsageTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** One task's spend within a repo. */
export interface UsageTaskBreakdown {
  sessionId: string;
  desig: string; // e.g. "TASK-07" — data, never translated
  name: string; // human-readable short name, e.g. "add-auth-flow"; "" for legacy rows — data, never translated
  model: string; // dominant model id, e.g. "claude-opus-4-8"
  authoringUnits: number; // weighted units, main agent
  satelliteUnits: number; // weighted units, reviewer/critic/etc spawns
  dollars: number | null; // absolute USD spend; null unless api-key auth mode
  tokens: UsageTokens; // raw authoring token detail
  byModel: Record<string, number>; // weighted units per model id
}

/** A repo grouping its tasks. */
export interface UsageRepoBreakdown {
  repoPath: string;
  repoName: string;
  authoringUnits: number;
  satelliteUnits: number;
  dollars: number | null; // absolute USD spend; null unless api-key auth mode
  tasks: UsageTaskBreakdown[];
}

/** One satellite-pass kind's global, spawn-timestamp-filtered tally (Overhead lens). */
export interface UsageKindUnits {
  kind: string; // "review" | "plan_gate" | "recap" | "doc_agent" | "maintain" | "classifier" | "plugin" (+ historical "rundown") — data, not translated
  units: number; // weighted units for that kind, in range
  count: number; // number of completed passes of that kind, in range
}

export type UsageRole =
  | "coding"
  | "classifier"
  | "review"
  | "plan_gate"
  | "recap"
  | "rundown"
  | "doc_agent"
  | "maintain"
  | "plugin";
export type UsageByRole = Partial<Record<UsageRole, Record<string, number>>>;

export interface UsageModelBreakdown {
  totalTokens: number;
  byModel: Record<string, number>;
  byRole: UsageByRole;
}

/** Top-level breakdown — serves the Spend + Overhead lenses. */
export interface UsageBreakdown {
  range: UsageRange;
  generatedAt: number; // ms epoch
  totalUnits: number; // authoring + satellite, all repos
  authoringUnits: number;
  satelliteUnits: number;
  cacheReadUnits: number; // cheap-cache share (Overhead b)
  generationUnits: number; // non-cacheRead share (Overhead b)
  satelliteByKind: UsageKindUnits[]; // global per-kind satellite tally, sorted desc by units
  dollars: number | null; // absolute USD spend; null unless api-key auth mode
  models: {
    claude: UsageModelBreakdown;
    codex: UsageModelBreakdown;
  };
  repos: UsageRepoBreakdown[];
  /** Today's judge spend, or null when the judge has never been armed. See {@link UsageJudgeSpend}. */
  judge: UsageJudgeSpend | null;
}

/**
 * Judge (decision-model) spend for TODAY (#2369).
 *
 * DELIBERATELY NOT part of `totalUnits` / `satelliteByKind`, and never priced through
 * `src/pricing.ts`. Those are weighted units denominated in Anthropic list prices, measuring
 * subscription work; this is real metered money paid to a different vendor. Summing the two would
 * mis-denominate the lens, and `pricing.ts` has no row for the model — left to fall through it
 * would price at default sonnet-like weights and overstate by nearly two orders of magnitude.
 *
 * Absent when the judge has never been armed, so the block stays out of the lens entirely rather
 * than rendering a zero row for a feature the operator does not use.
 */
export interface UsageJudgeSpend {
  /** Local calendar day the figures cover, `YYYY-MM-DD`. */
  day: string;
  calls: number;
  usd: number;
  ceilingUsd: number;
}

// ── Spawn-prompt budget (issue #1999) — mirrors src/types.ts, keep in sync ────

/** How the assembled directive payload reaches the agent: Claude takes it on
 *  `--append-system-prompt`, Codex inline on the prompt (it has no such flag). */
export type PromptBudgetDelivery = "append-system-prompt" | "inline-prompt";

// ── steering report (#4175) — mirrors src/steering-core.ts ──────────────────────────────────

export type SteeringOrigin = "typed" | "issue" | "auto" | "schedule" | "repair" | "template";
export type SteeringPromptStyle = "prescribing" | "describing";
export type SteeringIntent = "correction" | "scope" | "clarification" | "approval";
export type SteeringReportStatus = "ok" | "thin" | "empty" | "failed";

export interface SteeringReportSession {
  desig: string;
  repo: string;
  origin: SteeringOrigin;
  outcome: string | null;
  durationMin: number | null;
  operatorSteerCount: number;
  shepherdSteers: Record<string, number>;
}

export interface SteeringLabels {
  prompts: { desig: string; type: string; style: SteeringPromptStyle }[];
  steers: { desig: string; index: number; intent: SteeringIntent }[];
  findings: { text: string; desigs: string[] }[];
  examples: { desig: string; quote: string; evidence: string; rewrite: string }[];
}

/** One table row; every number is server-computed from the digest, never by the helper. */
export interface SteeringRow {
  key: string;
  n: number;
  /** Fewer than 3 sessions: read as an anecdote, not a pattern. */
  thin: boolean;
  /** 0..1 */
  mergedShare: number;
  medianOperatorSteers: number;
  medianReview: number;
  medianCi: number;
  medianPlanReview: number;
  medianDurationMin: number | null;
}

export interface SteeringIntentRow {
  intent: SteeringIntent;
  start: number;
  mid: number;
  end: number;
}

export interface SteeringTables {
  byType: SteeringRow[];
  byStyle: SteeringRow[];
  intents: SteeringIntentRow[];
}

export interface SteeringSample {
  windowStart: number;
  windowEnd: number;
  considered: number;
  capped: boolean;
  skipped: {
    unarchived: number;
    terminal: number;
    relaunch: number;
    noop: number;
    outOfWindow: number;
  };
}

/** A stored steering report (`GET /api/steering/report`). `labels`/`tables` are null for
 *  `empty` and `failed`; `sample` is null only when a run failed before its digest existed. */
export interface SteeringReport {
  id: string;
  createdAt: number;
  windowStart: number;
  windowEnd: number;
  trigger: "manual" | "weekly";
  status: SteeringReportStatus;
  /** `unavailable` | `oversized` | `timeout` | `unparseable` | `spawn-failed: <msg>` | other text. */
  error: string | null;
  model: string | null;
  sample: SteeringSample | null;
  sessions: SteeringReportSession[];
  labels: SteeringLabels | null;
  tables: SteeringTables | null;
}

// ── stuck report (#4600) — mirrors src/stuck-report-core.ts ─────────────────────────────────────

/** A session a stuck category happened in; `desig` is null once the session is gone. */
export interface StuckExample {
  sessionId: string;
  desig: string | null;
}

/** One ranked category. Fixed keys (`action_request`, `permission`, `question`, `plan`, `quota`,
 *  `dialog`, `stall`, `steer:other`, `steer:uncategorized`) are localized client-side; a `steer:<n>`
 *  key carries the helper's `label` and `automation` (operator language, data). */
export interface StuckCategory {
  key: string;
  source: "action_request" | "block" | "stall" | "steer";
  label: string | null;
  automation: string | null;
  count: number;
  sessions: number;
  waitMeasured: number;
  waitTotalMs: number | null;
  waitMedianMs: number | null;
  examples: StuckExample[];
}

export interface StuckReportBody {
  categories: StuckCategory[];
  byWait: string[];
  totals: { touches: number; waitTotalMs: number };
  steers: { total: number; categorized: boolean; capped: boolean };
  rowsCapped: boolean;
}

/** A stored stuck report (`GET /api/stuck/report`). `body` is null for `failed`. */
export interface StuckReport {
  id: string;
  createdAt: number;
  windowStart: number;
  windowEnd: number;
  trigger: "manual" | "weekly";
  status: "ok" | "empty" | "failed";
  error: string | null;
  /** `unavailable` | `oversized` | `timeout` | `unparseable` | `spawn-failed: <msg>`; null when the
   *  steers were grouped or no helper ran. */
  steerError: string | null;
  model: string | null;
  body: StuckReportBody | null;
}

export interface StuckReportSnapshot {
  running: boolean;
  report: StuckReport | null;
}

/** One weekly report reduced to the trend's numbers (#4176); metrics are null when the report had
 *  no typed, prompt-labelled session. */
export interface SteeringTrendPoint {
  reportId: string;
  createdAt: number;
  windowEnd: number;
  n: number;
  /** 0..1 */
  prescribingShare: number | null;
  medianCorrections: number | null;
  medianReview: number | null;
  medianCi: number | null;
}

export interface SteeringReportSnapshot {
  running: boolean;
  report: SteeringReport | null;
  /** Weekly ok/thin reports, oldest first. */
  trend: SteeringTrendPoint[];
  /** The newest weekly digest has not been opened yet. */
  unread: boolean;
}

/** What one named block of the spawn prompt cost. `tokens` is an ESTIMATE (chars/4), never a
 *  tokenizer measurement — every surface that shows it must say so. */
export interface PromptBlockMeasure {
  name: string; // the XML tag wrapping the block — data, never translated
  chars: number;
  bytes: number;
  tokens: number;
}

/** One spawn's recorded prompt breakdown, joined with its session for display. */
export interface PromptBudgetRecord {
  sessionId: string;
  desig: string;
  repoPath: string;
  agentProvider: AgentProvider;
  auto: boolean; // true for an unattended (drain) spawn
  delivery: PromptBudgetDelivery;
  totalChars: number;
  totalBytes: number;
  totalTokens: number; // estimated
  blocks: PromptBlockMeasure[]; // emission order
  createdAt: number; // ms epoch
}

// ── Delivery metrics (#2151 R1) ──────────────────────────────────────────────
// Mirror of the Delivery* contract in src/types.ts — keep in sync.

/** A metric with the sample size it was computed over. `value` is null when nothing qualified —
 *  render an em dash, NEVER a zero: an unmeasured window must not read as a measured one. */
export interface DeliverySample {
  value: number | null;
  n: number;
}

/** The delivery indicators for one scope (a repo, or the global total). */
export interface DeliveryStats {
  mergedTasks: number;
  firstPassRate: DeliverySample; // 0..1
  unreviewed: number; // merged tasks with no verdict-bearing review, excluded from firstPassRate
  reworkCyclesMedian: DeliverySample;
  reworkCyclesMean: DeliverySample;
  criticErrors: number; // critic runs that produced no verdict — never counted as rework
  planRoundsMedian: DeliverySample;
  planReworkRate: DeliverySample; // 0..1, over gated tasks only
  planDriftRate: DeliverySample; // 0..1, over tasks the critic measured against a plan (#2155)
  planDriftMajor: number; // of those, how many reported `major`
  timeToFirstReviewMs: DeliverySample;
  leadTimeMs: DeliverySample;
  // 0..1, over merged tasks whose first CI conclusion Shepherd observed (#2159); a task with no
  // observed conclusion — including every task in a repo without CI — is excluded, not scored red.
  firstPushGreenRate: DeliverySample;
}

export interface DeliveryRepoRow extends DeliveryStats {
  repoPath: string;
  repo: string; // basename — display only
}

/** One merged task, newest-merged first. `firstPass` is null when never reviewed. */
export interface DeliveryTaskRow {
  sessionId: string;
  desig: string;
  repo: string;
  issueNumber: number | null;
  prNumber: number | null;
  reviewRounds: number;
  planRounds: number;
  firstPass: boolean | null;
  timeToFirstReviewMs: number | null;
  leadTimeMs: number | null;
  mergedAt: number;
}

/** One UTC day of the trend line. */
export interface DeliveryBucket {
  dayKey: string; // YYYY-MM-DD
  mergedTasks: number;
  firstPassRate: number | null;
  leadTimeMedianMs: number | null;
}

/** In-window signals grouped by kind. `sessions` counts distinct sessions, separating one
 *  thrashing task from a recurring class of problem. */
export interface DeliveryIncidentRow {
  kind: string; // SignalKind — data, never translated
  occurrences: number;
  sessions: number;
}

/** GET /api/usage/delivery response. `measuringSince` is the earliest instrumented session:
 *  delivery instrumentation is forward-only, so an empty window means young instrumentation,
 *  not a delivery drought. Null when nothing has been recorded yet. */
export interface DeliveryMetrics {
  range: UsageRange;
  generatedAt: number;
  since: number; // 0 for range "all"
  measuringSince: number | null;
  totals: DeliveryStats;
  repos: DeliveryRepoRow[];
  incidents: DeliveryIncidentRow[];
  trend: DeliveryBucket[];
  tasks: DeliveryTaskRow[];
  /** Maintain-loop band state (#2157). Additive: absent on an older server, so the lens must
   *  tolerate `undefined` rather than assume the block. */
  maintain?: MaintainBlock;
}

// ── maintain loop (#2157) — mirror of the server contract in src/types.ts ────

export type BandId =
  "critic_error_rate" | "incident_spike" | "first_pass_collapse" | "dead_code_drift";

/** 0 = clear (or below the band's minimum sample), 1 = log, 2 = diagnose, 3 = open a PR for the
 *  band's pre-approved fix class (#2171). Tier 3 is a promotion of a tier-2 breach on a band that
 *  declares a fix class, not a fourth threshold. */
export type MaintainTier = 0 | 1 | 2 | 3;

export interface BandReading {
  key: string;
  bandId: BandId;
  repoPath: string | null;
  /** Signal kind for `incident_spike`, repo basename for `first_pass_collapse`, else null
   *  (`critic_error_rate`, `dead_code_drift`). */
  subject: string | null;
  tier: MaintainTier;
  value: number;
  sampleN: number;
  /** tier is 0 for want of data, NOT because the metric is healthy — rendered differently. */
  belowMinSample: boolean;
  evaluatedAt: number;
}

/** `filed` = a Tier-2 diagnosis became an issue; `opened` = a Tier-3 fix became a PR (#2171). */
export type MaintainOutcome = "filed" | "opened" | "skipped" | "error";

export interface MaintainRun {
  id: string;
  bandKey: string;
  bandId: BandId;
  tier: MaintainTier;
  value: number;
  worktreePath: string;
  agentName: string;
  spawnSessionId: string;
  spawnedAt: number;
  completedAt: number | null;
  outcome: MaintainOutcome | null;
  /** Issue number for a `filed` run, PR number for an `opened` one — `outcome` says which. */
  issueNumber: number | null;
  issueUrl: string | null;
}

export interface MaintainBlock {
  enabled: boolean;
  act: boolean;
  /** SHEPHERD_MAINTAIN_PR — a Tier-3 fix actually opens a PR. Independent of `act`. */
  pr: boolean;
  readings: BandReading[];
  recentRuns: MaintainRun[];
}

/** One hour of weighted-unit consumption (mirrors server UsageTimelineHour). */
export interface UsageTimelineHour {
  hourStart: number; // ms epoch, floored to the hour (UTC boundary); never 0 (timeless rows excluded)
  units: number; // weighted units consumed in that hour (authoring + live + satellite)
}

/** GET /api/usage/timeline response — the Timeline lens's per-hour series.
 *  `hours` is ASC by `hourStart` and contains only non-empty hours; `totalUnits`
 *  and `peakHourUnits` span the full range even when the UI grid is row-capped. */
export interface UsageTimeline {
  range: UsageRange;
  generatedAt: number; // ms epoch
  hours: UsageTimelineHour[];
  totalUnits: number; // Σ units across all in-range hours
  peakHourUnits: number; // max single-hour units (0 when empty) — heatmap color reference
}

/** Burn-down projection for the Limits lens. */
export interface UsageProjection {
  window: "5H" | "WK";
  projectedPct: number; // projected % at window reset if burn-rate holds
  resetAt: number; // ms epoch of window reset
  burnRatePerHour: number; // recent weighted units/hour
}

/** Combined payload of GET /api/usage/limits: the limit windows + their live burn-rate projections. */
export interface UsageLimitsResponse {
  limits: UsageLimits;
  projections: UsageProjection[];
}

/** One persisted cap-scrape sample (mirrors server CapRow). */
export interface CapHistoryPoint {
  window: "session5h" | "week";
  cap: number;
  resetAt: number;
  pct: number;
  scrapedAt: number;
}

/** One persisted credit-scrape sample (mirrors server CreditSnapshot). */
export interface CreditHistoryPoint {
  spent: number;
  cap: number;
  currency: string;
  pct: number;
  resetAt: number | null;
  scrapedAt: number;
}

/** GET /api/usage/history response: all three recorded series, ASC by scrapedAt. */
export interface UsageHistoryResponse {
  caps: {
    session5h: CapHistoryPoint[];
    week: CapHistoryPoint[];
  };
  credit: CreditHistoryPoint[];
  since: number;
}

export interface UpdateCommit {
  sha: string;
  subject: string;
}

export interface UpdateStatus {
  behind: number;
  current: string | null;
  latest: string | null;
  commits: UpdateCommit[];
  checkedAt: number;
  error?: string;
}

type UpdateClient = "cli" | "relay" | "other";

/** One self-update call on record (#3623). Mirrors `UpdateCallRecord` in src/update-call.ts. */
export interface UpdateCallRecord {
  v: 1;
  requestId: string | null;
  at: number;
  outcome: "started" | "nothing_to_do" | "rejected" | "applied";
  reason: string | null;
  from: string | null;
  to: string | null;
  discard: boolean;
  caller:
    | { kind: "surface"; ua: string | null }
    | { kind: "token"; name: string; client: UpdateClient; ua: string | null }
    | { kind: "env_token"; client: UpdateClient; ua: string | null }
    | { kind: "script"; tty: boolean }
    | { kind: "app" }
    | { kind: "unknown" };
  session: { id: string; desig: string | null } | null;
  machine: { id: string; name: string | null } | null;
}

/** Live state of the detached deploy launched by an update apply. */
export type DeployPhase = "idle" | "running" | "done" | "failed";

export interface DeployState {
  phase: DeployPhase;
  exitCode: number | null;
  log: string;
  /** classified failure cause so a dirty/stale deploy routes through the friendly
   *  dirty-repo flow instead of the raw log (mirrors src/update.ts) */
  reason?: "dirty" | "stale" | null;
}

/** Fresh snapshot of the running deployment's tracked dirty state (never cached),
 *  as served by `GET /api/update/dirty` (raw pathspec buffers stripped server-side). */
export interface DirtyStatus {
  dirty: boolean;
  /** capped, display-formatted `XY path` lines */
  dirtyFiles: string[];
  /** total changed entries, independent of the capped list */
  dirtyCount: number;
  /** content signature the discard is validated against; null when the diff was
   *  too large / timed out (auto-discard then unavailable) */
  sig: string | null;
}

/** Informational herdr-version update check (no auto-apply). */
export interface HerdrRuntimeStatus {
  state: "ready" | "restart_required" | "offline" | "unknown";
  installedVersion: string | null;
  serverVersion: string | null;
  reason?: "version_mismatch" | "protocol_mismatch" | "unreachable" | "probe_failed";
}

export interface HerdrUpdateResult {
  ok: boolean;
  from: string | null;
  to: string | null;
  serverVersion?: string | null;
  error?: string;
  errorCode?:
    | "restart_required"
    | "offline"
    | "probe_failed"
    | "update_failed"
    | "restart_failed"
    | "timeout";
  handoffPaneLimit?: number;
}

export interface HerdrUpdateStatus {
  /** Observed local runtime, independent of the release manifest. */
  runtime?: HerdrRuntimeStatus;
  phase?: "idle" | "updating" | "restarting" | "verifying";
  operation?: { from: string | null; to: string | null };
  result?: HerdrUpdateResult | null;
  /** Monotonic snapshot order: a late HTTP response must not overwrite newer progress. */
  revision?: number;
  current: string | null;
  latest: string | null;
  updateAvailable: boolean;
  /** true when `latest` is a herdr version Shepherd does not support (newer than the supported
   *  ceiling, so agent spawning would fail); the modal warns and the updater refuses it instead of
   *  offering it. */
  latestUnsupported?: boolean;
  /** true when the INSTALLED herdr is one Shepherd cannot drive (stranded on 0.7.5+,
   *  #1898). The modal offers the in-app downgrade and the diagnostics hint becomes
   *  actionable. */
  currentUnsupported?: boolean;
  /** The version the in-app downgrade installs (the supported ceiling) when
   *  `currentUnsupported`; null otherwise. Derived server-side from
   *  HERDR_LAST_SUPPORTED_VERSION so the UI never hardcodes a version. */
  downgradeTarget?: string | null;
  /** true when the installed herdr has the sandboxed-agent idle-status regression (external-
   *  registration spawn, 0.7.5+) AND this operator runs sandboxed sessions. NON-blocking advisory;
   *  the modal offers an optional downgrade to a regression-free version. (herdr issue #1716) */
  sandboxIdleRegressed?: boolean;
  /** The version the two-path advisory downgrades to (below the supported ceiling, to escape the
   *  regression) when `sandboxIdleRegressed`; null otherwise. */
  sandboxDowngradeTarget?: string | null;
  notes: string | null;
  checkedAt: number;
  error?: string;
}

/** Informational codex-version (npm @openai/codex) update check (manual apply).
 *  Same shape as HerdrUpdateStatus; `notes` is always null for codex. */
export interface CodexUpdateStatus {
  current: string | null;
  latest: string | null;
  updateAvailable: boolean;
  notes: string | null;
  checkedAt: number;
  error?: string;
}

export interface CodexReleaseNote {
  version: string;
  body: string;
}

export interface CodexReleaseNotesResult {
  current: string | null;
  latest: string | null;
  notes: CodexReleaseNote[];
  complete: boolean;
}

/** Terminal outcome of a codex update apply() — the UI mirror of the server's
 *  CodexUpdateResult (src/codex-update.ts). Shared by the `codex-update:done`
 *  event, the store's `codexUpdateDone` signal, and the modal's `done` prop. */
export interface CodexUpdateResult {
  ok: boolean;
  from: string | null;
  to: string | null;
  error?: string;
  /** On a non-converged update (version did not advance), the codex binary as
   *  resolved on PATH — lets the modal name which install is stuck instead of a
   *  blind retry loop. null/absent on success or when unresolved. */
  onPathBinary?: string | null;
}

/** Per-plugin update state (mirror of src/types.ts PluginUpdateState). */
export type PluginUpdateState =
  "up-to-date" | "update-available" | "incompatible" | "no-source" | "error";

/** One installed plugin's update status (mirror of src/types.ts PluginUpdateInfo). */
export interface PluginUpdateInfo {
  id: string;
  name: string;
  currentVersion: string;
  latestVersion: string | null;
  source: "repository" | "git" | "none";
  state: PluginUpdateState;
  detail?: string;
  /** Commits the local checkout is behind its upstream — set ONLY when that drift is what
   *  makes this an update (the upstream shipped code without bumping `version`, so
   *  `latestVersion === currentVersion`). Unset for a version-bump update, so the badge
   *  can pick the version wording over the commit wording. */
  behindCommits?: number;
}

/** Informational installed-plugin update check (no auto-apply). Mirror of
 *  src/types.ts PluginUpdatesStatus. */
export interface PluginUpdatesStatus {
  plugins: PluginUpdateInfo[];
  updateAvailable: boolean;
  checkedAt: number;
}

/** State of the "star us on GitHub?" nudge (see src/star-prompt.ts). */
export interface StarPromptStatus {
  /** Render the nudge now? False once dismissed/starred/snoozed or still in the grace window. */
  shouldPrompt: boolean;
  /** Repo already starred — terminal state, so the nudge never returns. (The
   *  thank-you toast is driven by the star action's result, not this flag.) */
  starred: boolean;
}

/** repoPath → emoji map for per-project icons. */
export type ProjectIcons = Record<string, string>;

/** One checkout on the settings-source machine (#3967), as that machine reports it. */
export interface RemoteRepo {
  name: string;
  path: string;
  realPath: string;
  /** Owner-qualified forge identity (`owner/repo`); null when the machine knows no remote. */
  remoteSlug: string | null;
  /** Lower-case host of that identity's origin; null/absent when the machine names none. */
  remoteHost?: string | null;
}

/** The connected machine whose steers and repo emojis this Shepherd uses live (#3967).
 *  `reachable` false = its last known state is served read-only. */
export interface SettingsSource {
  instanceId: string;
  name: string;
  reachable: boolean;
  /** The source machine's checkouts — what its repo-bound steers name. */
  repos: RemoteRepo[];
}

// ── backlog ────────────────────────────────────────────────────────────────
export interface BacklogProject {
  path: string;
  display: string;
  slug: string | null;
  kind: ForgeKind;
  lastUsedAt?: number;
  /** Agents run on this repo in the server's recent window — same metric the
   *  New Task repo picker pins its "recently worked on" group by. */
  recentAgentCount?: number | null;
  openIssues: number | null;
  openPRs: number | null;
  /** Open-PR breakdown by kind for the repo-list row; null for non-GitHub forges. */
  prKinds: { release: number; dependabot: number; regular: number } | null;
  /** Workflows defined under .github/workflows; null for non-GitHub forges. */
  workflows: number | null;
  /** Default-branch CI rollup for the Actions tab marker; null = unknown / non-GitHub. */
  ciStatus: "success" | "failure" | "pending" | null;
  /** Hidden from the repos panel (list-only declutter). The client filters/groups on this. */
  hidden: boolean;
  /** Operator-pinned to the top of the repos panel (list-only ordering). */
  pinned: boolean;
  /** Local origin/HEAD branch name (no forge call); null when unset or unreadable. */
  defaultBranch: string | null;
  /** Repo mark image (GitHub owner avatar); null/absent for other forges. */
  faviconUrl?: string | null;
  /** Auto-merge holds this repo's PRs for lack of PR CI (#3305) — read via repoConfig.noPrCiHeld. */
  noPrCiHold?: boolean;
  /** Inside the warm window (#2837): background GitHub reads run. False = cold, the counts are
   *  last-known as of `countsAt`. Absent from older servers — treat as warm. */
  warm?: boolean;
  /** When the shown counts were fetched (ms epoch); null when nothing is cached. */
  countsAt?: number | null;
}
export interface BacklogPayload {
  pinnedPath: string | null;
  projects: BacklogProject[];
  totals: { openIssues: number; openPRs: number };
}

// ── readiness (AI-readiness analyzer, Backlog "Readiness" mode) ──────────────
export type GuardrailId =
  | "formatter"
  | "linter"
  | "lint_strictness"
  | "type_checker"
  | "ts_strict"
  | "commit_lint"
  | "git_hooks"
  | "pre_push_ci"
  | "lint_staged"
  | "test_runner"
  | "dead_code_audit"
  | "ci"
  | "dependency_automation"
  | "dependency_vuln_scan"
  | "agent_instructions"
  | "issue_templates"
  | "env_schema"
  | "swallowed_errors"
  | "check_entrypoint"
  | "protected_paths"
  | "verify_skill"
  | "review_md"
  | "secret_read_deny"
  | "light_pre_push"
  | "pr_supersede";
export interface GuardrailCheck {
  id: GuardrailId;
  present: boolean;
  /** Leverage-to-cut-AI-churn; higher = more human↔AI back-and-forth removed. */
  weight: number;
  /** Matched markers (file names / package fields) — verbatim, not translated. */
  evidence: string[];
  /** The files that break it, on a missing check that can name them — verbatim. */
  offenders?: string[];
}
/** Which stack the repo matched, or null when it matches no supported ecosystem. */
export type Ecosystem = "js-ts" | "rust" | "swift" | "python";
/** Which state of the repo a Readiness scan read. */
export type ScanSource =
  | {
      kind: "remote";
      branch: string;
      sha: string;
      /** False: the remote wasn't reached, `sha` is the last fetched state. */
      refreshed: boolean;
    }
  /** The local files: a repo without a remote, or one whose default branch couldn't be read. */
  | { kind: "checkout"; reason: "no_remote" | "unresolved" };

export interface ReadinessReport {
  source: ScanSource;
  /** False when the repo matches no supported ecosystem (no package.json, Cargo.toml, Package.swift or pyproject.toml within two levels) — the baseline is N/A. */
  applicable: boolean;
  /** The matched ecosystem, or null on the not-applicable path. */
  ecosystem: Ecosystem | null;
  /** Weighted 0–100 score derived from `checks`. */
  score: number;
  checks: GuardrailCheck[];
  hasAgentInstructions: boolean;
  /** Whether the repo already ships issue templates (prescription says merge, not create). */
  hasIssueTemplates: boolean;
  /** Generated CLAUDE.md snippet (rules the code can't show + the check command) — verbatim
   *  artifact, exempt from i18n. */
  claudeMd: string;
  /** To-install list for the missing guardrails (#4592) — verbatim artifact, exempt from i18n;
   *  "" when nothing is missing. */
  prescription: string;
  /** The prescribed intent-shaped issue template (#2158) — same sections as a shaped task brief.
   *  Verbatim artifact, exempt from i18n; "" on the not-applicable path. */
  issueTemplate: string;
}

// ── readiness overview (every visible repo at once) ──────────────────────────
/** core = counts and weighs >= 8; smaller = counts; new = still in its release of grace. */
export type CheckTier = "core" | "smaller" | "new";
export interface OverviewCheck {
  id: GuardrailId;
  tier: CheckTier;
  weight: number;
  /** Release that introduced it, or "baseline". */
  since: string;
  /** New now, core with the next minor/major release. */
  becomesCoreNext: boolean;
  /** An operator setting an agent can't change: never filed. */
  operatorOnly: boolean;
  /** Scored repos the check applies to, and how many of them miss it. */
  applicable: number;
  missing: number;
}
export interface ScoredRepo {
  status: "scored";
  source: ScanSource;
  path: string;
  name: string;
  score: number;
  /** Score without the currently new checks. */
  before: number;
  missing: Record<CheckTier, GuardrailId[]>;
  autoDrain: boolean;
  autoMerge: boolean;
  autoLabel: string;
  /** False without a forge that can take an issue. */
  canFile: boolean;
}
export type OverviewRepo =
  | ScoredRepo
  | { status: "not_scored"; path: string; name: string; source: ScanSource }
  | { status: "failed"; path: string; name: string };
export interface ReadinessOverview {
  version: string;
  newVersions: string[];
  checks: OverviewCheck[];
  repos: OverviewRepo[];
}
/** An open issue that already asks for `checks`. */
export interface ReadinessIssue {
  number: number;
  url: string;
  checks: GuardrailId[];
}
export interface RepoReadinessIssues {
  path: string;
  /** unknown = the listing failed or may be cut off, so a missing issue proves nothing. */
  state: "ok" | "unknown";
  issues: ReadinessIssue[];
}
export type ReadinessFileFailure =
  "scan_failed" | "issue_list_failed" | "issue_list_incomplete" | "create_failed";
export type ReadinessFileResult = { path: string } & (
  | { status: "filed"; issue: ReadinessIssue; labelled: boolean }
  | { status: "already_open"; issues: ReadinessIssue[] }
  | { status: "failed"; reason: ReadinessFileFailure }
  | { status: "no_forge" }
  | { status: "nothing_to_file" }
);

// ── Readiness → greenfield profile (#3107); mirrors src/greenfield-core.ts ──
export type GreenfieldItemId =
  | "stack_pinned"
  | "scaffold_builds"
  | "ci_on_main"
  | "hooks_pre_push"
  | "dead_code_audit"
  | "forge_settings"
  | "prd"
  | "design_export"
  | "foundation_decisions"
  | "issue_templates"
  | "env_schema"
  | "dependency_automation";
/** must = bootstrap exit predicate (holds the drain); nice = scored, never blocking. */
export type GreenfieldTier = "must" | "nice";
export interface GreenfieldItem {
  id: GreenfieldItemId;
  tier: GreenfieldTier;
  present: boolean;
  /** Matched markers — verbatim, not translated. */
  evidence: string[];
}
export interface GreenfieldReport {
  /** Scaffold ecosystem once a manifest exists; null before. */
  ecosystem: Ecosystem | null;
  /** Weighted 0–100 (must 3, nice 1). */
  score: number;
  items: GreenfieldItem[];
  /** Red must-haves — what the bootstrap gate still waits for. */
  mustHavesMissing: GreenfieldItemId[];
  checkedAt: number;
}

// ── Readiness → Forge settings (#3106); mirrors src/readiness-forge-core.ts ──
export type ForgeCheckId =
  | "merge_methods"
  | "auto_merge"
  | "delete_branch_on_merge"
  | "required_checks"
  | "auto_label"
  | "required_check_jobs"
  | "required_check_app"
  | "required_check_unconditional"
  | "bypass_empty"
  | "dismiss_stale_reviews"
  | "deploy_environment"
  | "risky_triggers";
/** settings = what the drain needs (Apply where possible); hardening = hint-only (#4595). */
export type ForgeCheckGroup = "settings" | "hardening";
/** ok = matches; fix = Apply offered; hint = mismatch without Apply; unknown = host withheld it. */
export type ForgeCheckState = "ok" | "fix" | "hint" | "unknown";
export type ForgeCheckReason = "no_admin" | "no_push" | "no_ci" | "no_stable_job" | "plan";
export interface ForgeCheck {
  id: ForgeCheckId;
  group: ForgeCheckGroup;
  state: ForgeCheckState;
  /** Enabled merge methods, a boolean, or required check contexts; null when unknown. */
  current: string[] | boolean | null;
  target: string[] | boolean;
  reason?: ForgeCheckReason;
}
export type ForgeReadiness =
  | { supported: false }
  | { supported: true; defaultBranch: string; autoLabel: string; checks: ForgeCheck[] };

// ── Readiness → repo-defined agent config (#4596); mirrors src/repo-agent-config.ts ──
export type AgentConfigPath = ".claude/settings.json" | ".claude/settings.local.json" | ".mcp.json";
export type AgentConfigUnparseableReason =
  "too_large" | "invalid_json" | "not_object" | "not_regular" | "unreadable";
export interface AgentHook {
  event: string;
  matcher: string | null;
  type: string;
  detail: string;
}
export interface AgentMcpServer {
  name: string;
  transport: string;
  detail: string;
}
export interface AgentMcpSettings {
  enableAll: boolean | null;
  enabled: string[];
  disabled: string[];
}
export type AgentConfigFile =
  | {
      path: AgentConfigPath;
      status: "ok";
      hooks: AgentHook[];
      allow: string[];
      sandbox: string[];
      mcpServers: AgentMcpServer[];
      mcpSettings: AgentMcpSettings | null;
      malformed: string[];
      truncated: boolean;
    }
  | { path: AgentConfigPath; status: "unparseable"; reason: AgentConfigUnparseableReason };
export interface RepoAgentConfig {
  /** The sandbox tier this repo's sessions run under. */
  tier: SandboxProfile;
  /** Files that define something or can't be parsed; empty = nothing repo-defined. */
  files: AgentConfigFile[];
}

// ── Readiness → Framework majors (#3113); mirrors src/readiness-drift-core.ts ──
export type DriftState = "ok" | "behind" | "held" | "unknown";
export type DriftHold = "alias" | "dependabot";
export interface DependabotBump {
  number: number;
  url: string;
  from: string;
  to: string;
}
export interface DriftRow {
  ecosystem: "npm" | "crates" | "swift" | "pypi";
  name: string;
  /** Lowest declared line (major, or `0.minor`) across the repo's manifests. */
  installed: string;
  /** Registry's current stable version; null when the lookup failed. */
  latest: string | null;
  target: string | null;
  state: DriftState;
  manifests: string[];
  /** Set exactly when `state` is `held`. */
  hold: DriftHold | null;
  dependabot: DependabotBump[];
}
export interface FrameworkDrift {
  rows: DriftRow[];
  resolver: "ok" | "partial" | "offline" | "none";
  epicBranches: string[];
  runningEpic: number | null;
  canCreateStory: boolean;
  openStory: { number: number; url: string } | null;
}
export interface UpgradeStoryResult {
  status: "created" | "exists";
  number: number;
  url: string;
}

// ── New Task "shape this" round (issue #2158) ───────────────────────────────
/** The four sections the shaping helper drafts; mirrors the server's TaskBriefDraft. */
export interface TaskBriefDraft {
  problem: string;
  outcome: string;
  constraints: string[];
  nonGoals: string[];
}

/** The round's verdict on the rough ask as written (#4177); mirrors the server's ShapeVerdict.
 *  Open enums: an unknown value from a newer server is ignored by the renderer. */
export interface ShapeVerdict {
  style: "prescribing" | "describing" | (string & {});
  missing: ("symptom" | "outcome" | "acceptance" | (string & {}))[];
}

/** A shaped round: what the helper understood, plus the questions only the operator can settle. */
export interface ShapeRound {
  draft: TaskBriefDraft;
  block: Extract<VisualBlock, { type: "question-form" }>;
  /** Absent when the helper wrote none (or an unusable one), and from older servers. */
  verdict?: ShapeVerdict;
}

// ── environment-readiness diagnostics (issue #623) ──────────────────────────
export type DiagnosticState = "ok" | "optional" | "warning" | "error";
export interface DiagnosticCheck {
  id: string;
  state: DiagnosticState;
  hintKey: string;
  /** A non-secret public install command the operator can one-click-run via the Fix
   *  button. Present only on non-ok, auto-fixable checks (server sets it; guidance-only
   *  rows like tailscale and ok rows have none → no Fix button). */
  remediation?: string;
  /** A path-free message key naming a server-side code fix (no shell command),
   *  rendered as prose in the confirm modal instead of a `<code>` block. Mutually
   *  exclusive with `remediation`; either one enables the Fix button. */
  fixActionKey?: string;
  /** Non-secret params interpolated into the `fixActionKey` message (host facts only — unit names +
   *  limit strings, e.g. host_capacity #1839). `undefined` for param-less code fixes. */
  fixActionParams?: Record<string, string>;
  /** Non-secret params interpolated into the row's OWN hint message (claude_install #2052:
   *  two version triples, or a size + a build count). `undefined` for param-less hints. */
  hintParams?: Record<string, string>;
  /** #4313: the operator accepted this warning/error. `state` is unchanged; it no longer counts
   *  toward `overall` (so no Diagnose pip). Absent unless accepted. */
  accepted?: boolean;
}
export interface DiagnosticsSnapshot {
  checks: DiagnosticCheck[];
  generatedAt: number;
  overall: DiagnosticState;
}

export type DocAgentOutcome = "pr" | "observe" | "nochange" | "error";
export interface DocAgentRun {
  at: number;
  url: string | null;
  outcome: DocAgentOutcome;
}

/** One node in a plugin-authored declarative UI descriptor (issue #1185). `type` must
 *  match a host registry key, else the UI renders a fallback tile. `props` are
 *  JSON-serializable only; string props render VERBATIM (plugin-authored DATA, never an
 *  i18n key — consistent with the verbatim-data rule for tool-use summaries / PR titles).
 *
 *  Graphical node types (issue #1189) the host renders from `PLUGIN_UI_REGISTRY`, in
 *  addition to the flat primitives. All props are JSON-serializable; string props render
 *  VERBATIM (plugin-authored data). Tones reuse the vocabulary `neutral | ok | warn | error | info`.
 *
 *  - `gauge`        — radial snapshot of one value.
 *                     props: { label: string; value: number; max: number; tone?: Tone; caption?: string }
 *  - `sparkline`    — inline mini-trend from a short history.
 *                     props: { label?: string; points: number[]; tone?: Tone; caption?: string }
 *  - `time-series`  — line/area chart of a value over time.
 *                     props: { series: { label: string; tone?: Tone; points: number[] }[]; yMax?: number; kind?: "line" | "area"; caption?: string }
 *  - `bar-chart`    — categorical distribution.
 *                     props: { bars: { label: string; value: number; tone?: Tone }[]; max?: number; orientation?: "horizontal" | "vertical" }
 *  - `timeline`     — recent discrete events.
 *                     props: { events: { at: string; label: string; caption?: string; tone?: Tone }[] }
 *
 *  Interactive node (issue #1209) — POSTs a plugin-authored body to one of THIS plugin's own
 *  routes. The owning plugin id comes from context, never from props, which is what scopes the
 *  request to the plugin's own namespace.
 *
 *  - `action-button` — props: { label: string; tone?: Tone; route: { method: "POST"; path: string };
 *                              body?: unknown; confirm?: string; submit?: boolean }
 *
 *  Input nodes (issue #1961) — editable settings. These NEVER post on their own: each one
 *  contributes a NAMED FIELD to the body of a `submit: true` action-button, so "POST a
 *  plugin-authored body to your own route" stays the only network primitive. The field scope is
 *  the whole published view, and on a key collision the FIELD wins over the button's static
 *  `body`. Every input needs a `name` (`/^[A-Za-z0-9_.-]{1,64}$/`) unique across the view;
 *  `value` seeds the field and re-seeds it only when the published value actually changes, so a
 *  timer-driven re-publish never clobbers what the operator is typing.
 *
 *  - `text-input`   — props: { name: string; label?: string; value?: string; placeholder?: string;
 *                              secret?: boolean }   → posts a string. `secret` MASKS ONLY.
 *  - `select`       — props: { name: string; label?: string; value?: string; searchable?: boolean;
 *                              mono?: boolean; options: { value: string; label?: string }[] }
 *                     → posts a string. `searchable` posts "" until an option is picked.
 *  - `multi-select` — props: { name: string; label?: string; value?: string[]; mono?: boolean;
 *                              options: { value: string; label?: string }[] } → posts a string[]
 *  - `checkbox`     — props: { name: string; label?: string; value?: boolean } → posts a boolean
 *  - `number`       — props: { name: string; label?: string; value?: number; placeholder?: string }
 *                     → posts a number, or null when empty/unparseable
 *
 *  Structure nodes:
 *  - `section`      — props: { id: string; label: string; count?: number } + children. Directly
 *                     under the root stack, sections render as tabs; elsewhere as headed blocks.
 *  - `form`         — children only. A `submit: true` button inside sends only the form's own
 *                     fields, and stays disabled until one of them changed. Forms can't nest.
 *
 *  `action-list` is not an input: a filterable list whose row click POSTs `{ [param]: value }`.
 *  props: { label?: string; param: string; route: { method: "POST"; path: string };
 *           mono?: boolean;
 *           items: { value: string; label?: string; meta?: string; current?: boolean }[] }
 */
export interface PluginUINode {
  type: string;
  props?: Record<string, unknown>;
  children?: PluginUINode[];
}
/** Tone vocabulary shared by the plugin UI nodes. */
export type PluginUITone = "neutral" | "ok" | "warn" | "error" | "info";

/** What the host renders in the fixed top part of a plugin's settings page. Every part is
 *  optional; strings are verbatim plugin data. */
export interface PluginUIHeader {
  /** What the plugin does, in a sentence or two. */
  description?: string;
  /** The plugin's main on/off switch. Flipping it POSTs `{ [param]: <new value> }` at once. */
  toggle?: { param: string; value: boolean; route: { method: "POST"; path: string } };
  /** One line on how the plugin is doing. The host formats `at` (epoch ms) for the reader. */
  status?: { text: string; tone?: PluginUITone; at?: number };
  /** Props of one `action-button`, rendered beside the status. */
  action?: Record<string, unknown>;
}

export interface PluginUIView {
  schemaVersion: 1;
  slot: "settings-panel" | "session-sidebar" | "dashboard-card";
  title?: string;
  /** Fixed top part of the plugin's page: description, on/off switch, status, one action. */
  header?: PluginUIHeader;
  /** Complete translations of this view by two-letter language. The UI picks the operator's
   *  language and falls back to the outer view. An entry can't carry `locales` itself. */
  locales?: Record<string, PluginUIView>;
  root: PluginUINode;
}

/** A declarative action a plugin's gear-menu item performs on click. Discriminated by `kind`.
 *  All fields JSON-serializable; strings are verbatim plugin-authored DATA, never i18n keys. */
export type PluginGearAction =
  | { kind: "route"; method: "GET" | "POST"; path: string }
  | { kind: "url"; href: string }
  | { kind: "panel" };

/** One gear-menu item a plugin contributes via `ctx.publishGearItem`. At most ONE per plugin;
 *  latest publish wins; `null` clears it. Strings are verbatim plugin-authored DATA, not i18n. */
export interface PluginGearItem {
  /** Verbatim plugin-authored label (NOT an i18n key). */
  label: string;
  /** Optional single glyph/emoji icon (verbatim). */
  icon?: string;
  action: PluginGearAction;
}

/** A loaded server-side plugin as shown in Settings → Plugins (issue #1124). `health` is
 *  core-derived (unspoofable); `status` is the plugin's last publishStatus blob (verbatim). */
export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  /** Browser-clickable manifest repository URL, when declared and valid. */
  repository?: string;
  /** Shipped in Shepherd's source tree — never in the plugins-dir scan, so never "removed". */
  bundled?: boolean;
  health: "ok" | "errored" | "timed-out";
  lastError: string | null;
  status: unknown;
  ui: PluginUIView | null;
  /** Last `publishGearItem` (validated/normalized), or null. */
  gearItem: PluginGearItem | null;
}

/** A plugin FOLDER on disk, as surfaced to the Settings → Plugins manager. Mirrors
 *  `InstalledPlugin` in src/plugins/types.ts — reflects the filesystem, so pending-restart,
 *  soft-disabled, and broken folders are listed too. The manager unions this by `id` with
 *  the live `PluginInfo[]`. */
export interface InstalledPlugin {
  id: string;
  name: string;
  version: string;
  /** Browser-clickable manifest repository URL, when declared and valid. */
  repository?: string;
  /** Directory name under the plugins dir — the uninstall key. */
  folder: string;
  loaded: boolean;
  disabled: boolean;
  broken: boolean;
}

// Up Next (#1169) — cross-repo ranked queue of un-started work. Mirrors src/up-next-core.ts.
export type UpNextKind = "epic" | "bug" | "feature";
export interface UpNextItem {
  repoPath: string;
  repoSlug: string | null;
  repoLabel: string;
  number: number;
  title: string;
  url: string;
  kind: UpNextKind;
  priority: boolean;
  createdAt: number;
  /** The issue's labels (standalone) or the parent epic's labels (epic unit) — used by the
   *  hide-blocked display filter (isBlocked in issues-panel.ts). */
  labels: string[];
  /** Forge label name → source color. Optional/partial; labels without a color render neutral. */
  labelColors?: Record<string, string>;
  epicParent?: { number: number; title: string };
  issueRef: { number: number; url: string; title: string };
  /** The repo is a fork; its issues are the upstream's (#3017). */
  fromFork?: boolean;
  /** Assigned to or authored by the viewer. With fromFork: FORK (mine) or UPSTREAM (not mine). */
  mine?: boolean;
  /** The issue author's login. Standalone rows only — an epic child's comes from the body read. */
  author?: string;
  /** The repo is cold (#2837): the row comes from its cached issues, fetched at this time. */
  asOf?: number;
}
// Default issue filter (#3007/#3017). Mirrors src/issue-filter.ts.
export type IssueFilterScope = "all" | "mine_unassigned" | "mine";
export type IssueFilterForks = "all" | "own" | "hide";
/** Per-repo exception (#3020): replaces scope + forks for that repo. */
export type IssueFilterRepoOverride = "all" | "mine_unassigned" | "mine" | "hide";
export interface IssueFilterSettings {
  scope: IssueFilterScope;
  forks: IssueFilterForks;
  hiddenLabels: string[];
  hideActive: boolean;
  hideSubIssues: boolean;
  hideBlocked: boolean;
  /** realpath repo key → override; an absent repo follows scope/forks. Optional: an older
   *  server doesn't send it. */
  repoOverrides?: Record<string, IssueFilterRepoOverride>;
}
/** What the issue filter hides from Up Next (server: UpNextFilterStats). */
export interface UpNextFilterStats {
  hiddenCount: number;
  /** Each hidden item counted once, under the first rule that drops it. */
  hiddenBy: { scope: number; forks: number; labels: number; repo?: number };
  /** repoPath → hidden items in that repo; repos with none are omitted. */
  hiddenByRepo: Record<string, number>;
  /** The visible count were that option picked, the other settings unchanged. */
  optionCounts: {
    scope: Record<IssueFilterScope, number>;
    forks: Record<IssueFilterForks, number>;
  };
}
export interface UpNextSection {
  kind: "priority" | "repo";
  repoPath: string | null;
  repoSlug: string | null;
  repoLabel: string | null;
  items: UpNextItem[];
  totalCount: number;
}
// PRs in Up Next — classified server-side (src/up-next-prs.ts); the UI renders band and action
// as given and never re-derives them.
export type UpNextPrBand = "ready" | "review" | "blocked" | "dependabot";
export type UpNextPrAction = "merge" | "review" | "fix" | "dependabot_rebase" | "approve_on_forge";
export type UpNextPrBlockReason = "conflict" | "behind" | "ci_failed" | "workflow_approval";
/** One open PR waiting on the operator (server: UpNextPr). */
export interface UpNextPr {
  repoPath: string;
  repoSlug: string | null;
  repoLabel: string;
  number: number;
  title: string;
  url: string;
  author: string;
  kind: PrKind;
  createdAt: number;
  checks: ChecksState;
  /** null = the forge is still computing it. */
  mergeable: boolean | null;
  mergeStateStatus?: MergeStateStatus;
  latestReview?: PullRequest["latestReview"];
  awaitingWorkflowApproval?: boolean;
  baseRefName?: string;
  /** The method a plain Merge lands it with (the forge's configured one). */
  mergeMethod?: MergeMethod;
  /** Every method the repo allows, for the Merge ▾ menu; absent when the host did not say. */
  allowedMergeMethods?: MergeMethod[];
  /** The lowest-numbered issue this PR would close. */
  closesIssue?: number;
  band: UpNextPrBand;
  /** null = CI still running or mergeability still computing: the button is disabled. */
  action: UpNextPrAction | null;
  blockReason?: UpNextPrBlockReason;
  headRefName?: string;
  /** The head commit the merge confirmation binds to. */
  headSha?: string;
  jobs?: WorkflowJob[];
}
export interface UpNextSnapshot {
  generatedAt: number;
  sections: UpNextSection[];
  repoCount: number;
  fallback: string | null;
  /** Repos whose issue fetch failed this refresh; >0 + empty queue = surface a load error,
   *  not "all caught up". */
  failedRepoCount: number;
  /** What the operator's issue filter hides (#3017). Absent from servers before it. */
  filter?: UpNextFilterStats;
  /** Open PRs waiting on the operator, in display order. Absent from servers before it. */
  pullRequests?: UpNextPr[];
  /** Cold repos left out because nothing of theirs is cached (#2837); a manual refresh reads
   *  them. Omitted when zero. */
  coldSkippedCount?: number;
}

/** One measured section of an in-flight spawn (server: src/spawn-progress.ts). */
export type SpawnPhase = "base" | "worktree" | "prompt" | "launch" | "agent";

/** Live progress of one `POST /api/sessions` the New Task dialog is waiting on: the phase now
 *  running, plus every phase already done with its duration. Keyed by the spawn id the dialog
 *  itself generated, so a second tab's spawn is ignored rather than mistaken for its own. */
export interface SpawnProgress {
  spawnId: string;
  phase: SpawnPhase;
  startedAt: number;
  completed: { phase: SpawnPhase; ms: number }[];
  /** Final frame of a successful create only — the session now exists (sent after session:new). */
  sessionId?: string;
}

export interface TerminalClientInfo {
  kind: "mac-app" | "pwa" | "browser" | "unknown";
  platform: "macos" | "ios" | "ipados" | "android" | "windows" | "linux" | "chromeos" | "unknown";
}

export type WsEvent =
  | { event: "terminal:owners"; data: { owners: Record<string, TerminalClientInfo> } }
  | { event: "session:new"; data: Session }
  | { event: "spawn:progress"; data: SpawnProgress }
  | {
      event: "session:status";
      data: { id: string; status: SessionStatus; hasScratchpadFiles?: boolean } & Partial<Session>;
    }
  | {
      event: "session:codex-speed";
      data: { id: string } & Pick<
        Session,
        "codexSpeed" | "codexSpeedLaunch" | "codexSpeedObserved" | "codexStandardBlocked"
      >;
    }
  | { event: "session:ready"; data: { id: string; ready: boolean } }
  /** #2863: a background CI restart failed — at the cancel (CI unchanged) or after it (the run is
   *  cancelled but not re-run). */
  | { event: "session:ci-restart-failed"; data: { id: string; reason: "cancel" | "rerun" } }
  | { event: "session:usage-pause"; data: { id: string; usagePause: UsagePause | null } }
  | { event: "session:shelved"; data: { id: string; shelved: boolean } }
  | {
      event: "session:merging";
      data: { id: string; since: number | null; trainId: string | null };
    }
  | {
      event: "session:autopilot";
      data: {
        id: string;
        paused: boolean;
        complete: boolean;
        question: string | null;
        enabled: boolean | null;
      };
    }
  | { event: "session:archived"; data: { id: string } }
  /** Replaces every session mirrored from one machine (#2762): after each snapshot, on a
   *  connection change, and with `[]` when the machine is removed. */
  | { event: "remote:sessions"; data: { instanceId: string; sessions: Session[] } }
  /** Replaces every epic one machine's drain leads; `[]` when none or the machine is removed. */
  | { event: "remote:epics"; data: { instanceId: string; epics: RemoteEpic[] } }
  /** A task sent to a machine that no machine had confirmed changed state (#2774). */
  | { event: "remote:dispatch"; data: RemoteDispatch }
  /** Every connected machine's self-update, sent whenever the list changes. */
  | { event: "remote:updates"; data: { machines: MachineUpdate[] } }
  | {
      event: "session:experiment";
      data: { id: string; experimentId: string | null; experimentRole: ExperimentRole | null };
    }
  | { event: "session:renamed"; data: { id: string; name: string; branch: string | null } }
  | { event: "usage:limits"; data: UsageLimits }
  | { event: "heavyslot:status"; data: HeavySlotSnapshot }
  | { event: "session:block"; data: { id: string; block: BlockReason | null } }
  | { event: "session:hold"; data: { id: string; hold: HoldReason | null } }
  | { event: "session:login-request"; data: { id: string; request: LoginRequest | null } }
  | { event: "session:action-request"; data: { id: string; request: ActionRequest | null } }
  | {
      event: "session:gh-permission-request";
      data: { id: string; request: GhPermissionRequest | null };
    }
  | { event: "session:gh-grants"; data: { id: string; ghGrants: GhGrant[] } }
  | {
      event: "session:shared-repo-request";
      data: { id: string; request: SharedRepoRequest | null };
    }
  | {
      event: "session:shared-repo-grants";
      data: { id: string; sharedRepoGrants: SharedRepoGrant[] };
    }
  | { event: "session:postgres"; data: { id: string; postgresDb: boolean } }
  | {
      event: "session:halt";
      data: { id: string; haltReason: Session["haltReason"]; haltedAt: number | null };
    }
  | { event: "session:git"; data: { id: string; git: GitState } }
  | {
      event: "session:manual-steps";
      data: { id: string; manualSteps: ManualStep[]; manualStepsAckedAt?: number | null };
    }
  | { event: "session:activity"; data: { id: string; activity: SessionActivity } }
  | { event: "session:subagents"; data: { id: string; subagents: SubagentEntry[] } }
  | { event: "session:artifacts"; data: { id: string; artifacts: SessionArtifact[] } }
  | {
      event: "session:claude-alive";
      // Additive (#1630): `claudeAlive` (raw /proc bit) retained for compat; `liveness` (folded
      // 3-state) added — absent from an old server, so the client falls back to the boolean.
      data: { id: string; claudeAlive: boolean; liveness?: LivenessState };
    }
  | { event: "session:working-blocked"; data: { id: string; working: boolean } }
  | { event: "session:background-busy"; data: { id: string; busy: boolean } }
  | { event: "app:sessions-stranded"; data: { count: number } }
  | { event: "app:auto-revived"; data: { revived: number; failed: number } }
  | { event: "session:preview"; data: { id: string; previewPort: number | null } }
  | { event: "session:preview-serve"; data: { id: string; serve: "ok" | "failed" | null } }
  | { event: "update:status"; data: UpdateStatus }
  | { event: "herdr-update:status"; data: HerdrUpdateStatus }
  | { event: "diagnostics:status"; data: DiagnosticsSnapshot }
  | { event: "star-prompt:status"; data: StarPromptStatus }
  | { event: "herdr-update:log"; data: { line: string } }
  | {
      event: "herdr-update:done";
      data: HerdrUpdateResult;
    }
  | { event: "codex-update:status"; data: CodexUpdateStatus }
  | { event: "codex-update:log"; data: { line: string } }
  | { event: "codex-update:done"; data: CodexUpdateResult }
  | { event: "plugin-update:status"; data: PluginUpdatesStatus }
  | { event: "project-icons:update"; data: ProjectIcons }
  | { event: "steers:update"; data: Steer[] }
  | { event: "settings-source:update"; data: SettingsSource | null }
  | { event: "repo-bootstrap:update"; data: { repoPath: string } }
  | { event: "schedules:changed"; data: { repoPath: string } }
  | { event: "session:recap"; data: { id: string; recap: Recap | null } }
  /** #4175: a steering-report run started (`running: true`) or finished. A status signal only:
   *  the report body is GET-only (full scope), so the client re-fetches it on finish. */
  | {
      event: "steering:report";
      data: { running: true } | { running: false; id: string; status: SteeringReport["status"] };
    }
  /** #4600: a stuck-report run started or finished; a status signal only (body is GET-only). */
  | {
      event: "stuck:report";
      data: { running: true } | { running: false; id: string; status: StuckReport["status"] };
    }
  | { event: "session:amendments"; data: { id: string; amendments: TaskAmendment[] } }
  /** #4126: the session's FULL pending review-feedback list, so `[]` is a genuine all-clear. */
  | {
      event: "session:review-feedback";
      data: { id: string; pending: ReviewFeedbackItem[]; autoPaused: boolean };
    }
  | { event: "upnext:changed"; data: { version: string; computedAt: number } }
  | { event: "upnext:snapshot"; data: { snapshot: UpNextSnapshot } }
  | { event: "settings:issue-filter"; data: { issueFilter: IssueFilterSettings } }
  | {
      event: "settings:egress";
      data: {
        egressStandardHosts: string[];
        egressStandardDefault: boolean;
        egressMutedHosts: string[];
      };
    }
  | { event: "session:review"; data: { id: string; review: ReviewVerdict | null } }
  | {
      event: "session:reviewing";
      data: { id: string; reviewing: boolean; env?: ReviewerEnv };
    }
  | { event: "session:critic-activity"; data: { id: string; summary: string } }
  | {
      event: "session:review-held";
      data: { id: string; kind: "critic" | "plangate"; held: boolean };
    }
  | {
      event: "session:plangate";
      // Emitted two ways: a fresh verdict carries `gate`; a phase flip carries `planPhase`.
      data: { id: string; gate?: PlanGate; planPhase?: "planning" | "executing" };
    }
  | {
      event: "session:plangate-reviewing";
      // `env` carries the reviewer CLI/model/effort on the start (reviewing:true) signal; absent on end.
      data: { id: string; reviewing: boolean; env?: ReviewerEnv };
    }
  | { event: "session:plangate-activity"; data: { id: string; summary: string } }
  | {
      event: "session:goal";
      // #2596: both null = no goal; `held` only while the plan gate is planning.
      data: { id: string; goalCondition: string | null; goalState: GoalState | null };
    }
  // #1944: the session's FULL spawn-notice list; an empty array is a genuine all-clear.
  | { event: "session:spawn-notices"; data: { id: string; notices: SpawnNotice[] } }
  | { event: "session:agent-reports"; data: { id: string; reports: AgentReport[] } }
  | {
      event: "plugin:status";
      data: { id: string; health: PluginInfo["health"]; status: unknown };
    }
  | { event: "plugin:ui"; data: { id: string; ui: PluginUIView | null } }
  | { event: "plugin:gear"; data: { id: string; gearItem: PluginGearItem | null } }
  | { event: "backlog:update"; data: BacklogPayload }
  | {
      event: "repo:leitrechner";
      data: { repoPath: string; leitrechnerStatus: import("./api").RepoLeitrechnerStatus };
    }
  | { event: "drain:status"; data: DrainStatus }
  | { event: "automerge:status"; data: AutoMergeStatus }
  | { event: "session:automerge"; data: { id: string; enabled: boolean | null } }
  | { event: "queue:update"; data: BuildQueue }
  | { event: "session:epic-draft"; data: EpicDraft }
  | { event: "halt:done"; data: { halted: number } }
  | { event: "mergetrain:landed"; data: { repoPath: string } }
  | { event: "draftreconcile:status"; data: DraftReconcileStatus }
  | { event: "epic:update"; data: Epic }
  | { event: "epic:completed"; data: CompletedEpic }
  | { event: "epic:landing-gate"; data: CompletedEpic }
  | { event: "epic:completed-cleared"; data: { repoPath: string; parentIssueNumber: number } }
  | { event: "session:egress-drop"; data: { id: string; host: string } }
  | { event: "session:uploads-dropped"; data: { id: string; count: number } }
  | {
      event: "session:injection-detected";
      data: { id: string; count: number; labels: string[] };
    }
  | { event: "held:changed"; data: { count: number } }
  | { event: "post-merge-steps:changed"; data: Record<string, never> }
  | {
      event: "doc-agent:done";
      data: { repoPath: string; url: string | null; outcome: DocAgentOutcome };
    }
  | { event: "repo:untrusted-author"; data: { repoPath: string; issue: number } }
  | {
      event: "repo:target-repo-unregistered";
      data: { repoPath: string; issue: number; slug: string };
    }
  | {
      event: "operator-assistant:update";
      /** `session` is always the global assistant (older clients read only it); `sessions` every
       *  live assistant, global first (absent from an older server). */
      data: {
        session: Session | null;
        sessions?: Session[];
        permissions?: AssistantPermissions;
        assistantRuntime?: AssistantRuntimeSettings;
        switches?: Record<string, AssistantSwitchState>;
        runtimes?: Record<string, AssistantSwitchState["target"]>;
      };
    };

/** Why the Operator Assistant can't run: no `claude` on the node, or herdr is down. */
export type OperatorAssistantUnavailableReason =
  | "claude_missing"
  | "codex_missing"
  | "herdr_unreachable"
  | "disabled"
  | "capacity"
  | "runtime_unsupported"
  | "model_unsupported";

/** Settings → Assistant: the shell row's levels (off · every command asks · read-only commands
 *  run, the rest asks · everything runs). Mirrors src/operator-assistant-permissions.ts. */
export const ASSISTANT_SHELL_LEVELS = ["off", "ask", "read", "all"] as const;
export type AssistantShellLevel = (typeof ASSISTANT_SHELL_LEVELS)[number];
/** Settings → Assistant: an action group's levels. */
export const ASSISTANT_ACTION_LEVELS = ["off", "ask", "allow"] as const;
export type AssistantActionLevel = (typeof ASSISTANT_ACTION_LEVELS)[number];
export const ASSISTANT_ACTION_GROUPS = [
  "steer",
  "start",
  "sessions",
  "approve",
  "automation",
] as const;
export type AssistantActionGroup = (typeof ASSISTANT_ACTION_GROUPS)[number];
/** What the Operator Assistant may do (Settings → Assistant). */
export type AssistantPermissions = { shell: AssistantShellLevel } & Record<
  AssistantActionGroup,
  AssistantActionLevel
>;

/** `GET /api/operator-assistant`: whether the assistant can run, why not, its live row, and what
 *  the operator lets it do (absent from an older server). */
export interface OperatorAssistantState {
  available: boolean;
  reason: OperatorAssistantUnavailableReason | null;
  /** The global assistant's live row. */
  session: Session | null;
  /** Every live assistant, global first, then the repo assistants (absent from an older server). */
  sessions?: Session[];
  permissions?: AssistantPermissions;
  assistantRuntime?: AssistantRuntimeSettings;
  switches?: Record<string, AssistantSwitchState>;
  runtimes?: Record<string, AssistantSwitchState["target"]>;
}

/** Optional override bag for relaunch; absent fields inherit the original session. */
export interface RelaunchOverrides {
  repoPath?: string;
  baseBranch?: string;
  prompt?: string;
  /** Agent CLI override; absent → keep the original's provider. */
  agentProvider?: AgentProvider;
  model?: string | null;
  effort?: string | null;
  /** Plan-gated execution effort (#3434); absent → keep the original's. */
  executionEffort?: string | null;
  planGateEnabled?: boolean | null;
  /** Per-task Autopilot override; null → inherit the destination repo default. */
  autopilotEnabled?: boolean | null;
  /** Sandbox profile; absent → the original's submitted choice, null → the repo's profile. */
  sandboxProfile?: SandboxProfile | null;
  images?: string[];
  attachmentNames?: string[];
  launchUiState?: LaunchUiState;
}

export interface LaunchUiState {
  researchChecked: boolean;
  planGateChecked: boolean;
  autopilotChecked: boolean;
  epicAuthoringChecked?: boolean;
  plainChecked?: boolean;
  bootstrapChecked?: boolean;
}

export interface LaunchAttachmentMetadata {
  submittedName: string;
  launchedName: string | null;
  dropped: boolean;
  storedName?: string | null;
}

export interface SessionLaunchMetadata {
  /** `scheduled` = spawned by an operator schedule firing (#3469). */
  sourceKind: "user" | "generated" | "scheduled";
  prompt: string;
  issue: { number: number; title: string; url: string } | null;
  attachments: LaunchAttachmentMetadata[];
  branch: { baseBranch: string; workBranch: string | null; sharedCheckout: boolean };
  uiState: LaunchUiState | null;
  submittedChoices: {
    planGateOverride: boolean | null;
    autopilotOverride: boolean | null;
    sandboxProfile: SandboxProfile | null;
    model: string | null;
    effort: string | null;
  };
  resolvedLaunch: {
    research: boolean;
    planGateOptIn: boolean;
    autopilotOptIn: boolean;
    storedModel: string | null;
    effort: string | null;
    sandboxApplied: SandboxProfile | null;
    sandboxDegraded: boolean;
    egressApplied: boolean;
    egressDegraded: boolean;
  };
  agent: { provider: AgentProvider; model: string | null; effort: string | null };
  /** Where the task was placed and why (#2772); absent when no machine choice was made. */
  placement?: Placement;
}

/** Create input mirrors the server's discriminated union (src/types.ts): the terminal arm has
 *  no prompt/baseBranch members at all, the standard arm is the pre-union shape unchanged. */
export type CreateInput = StandardCreateInput | TerminalCreateInput;

/** A clean-terminal create: bare operator shell in the repo's main checkout. Nothing else. */
export interface TerminalCreateInput {
  terminal: true;
  repoPath: string;
}

export interface StandardCreateInput {
  /** Discriminant: absent/false = a normal agent session. */
  terminal?: false;
  repoPath: string;
  baseBranch: string;
  prompt: string;
  agentProvider?: AgentProvider;
  model: string | null;
  effort?: string | null; // reasoning-effort tier; null/absent → provider default (no effort flag)
  executionEffort?: string | null; // plan-gated execution tier (#3434); null/absent → same as planning
  images?: string[]; // absolute staged upload paths from /api/uploads
  attachmentNames?: string[];
  issueRef?: IssueRef; // optional attached issue; body appended server-side
  launchUiState?: LaunchUiState;
  planGateEnabled?: boolean | null; // per-task plan-gate override; absent → inherit repo default
  autopilotEnabled?: boolean | null; // per-task autopilot override; absent/null → inherit repo default
  sandboxProfile?: SandboxProfile | null; // per-spawn sandbox override; absent → inherit repo default
  research?: boolean; // research task kind; absent → false
  epicAuthoring?: boolean; // epic-authoring task kind; absent → false (guided EPIC-draft shaping)
  plain?: boolean; // plain task kind; absent → false (agent without guards)
  bootstrap?: boolean; // bootstrap task kind (#3109); absent → false (scaffold + guardrails PR)
  mergeTrainPrs?: number[]; // merge-train participant PR numbers; server marks them "merging" on create
  /** The machine to run on (#2763), overriding the automatic choice (#2772); absent → chosen by
   *  the server while a machine is connected, else this machine. */
  target?: { instanceId: string };
  /** Capabilities the machine that runs it must have (#2770); the choice honours them (#2772). */
  requirements?: string[];
  /** Start only while fewer agents are working than the queue limit; excludes `afterSession`. */
  queue?: boolean;
  /** Start once this session's PR has merged (#2589): its id or designation. */
  afterSession?: string;
}

/** A task that was held (not immediately spawned) for the reason in `reason`.
 *  Returned by GET /api/held and the POST /api/sessions held-path. */
export interface HeldTask {
  id: string;
  repoPath: string;
  input: StandardCreateInput;
  createdAt: number;
  /** `after` = waiting for a predecessor's PR to land (#2589); `memory` = waiting for the
   *  heavy-slot pressure brake to let go, then starting in order; `queued` = the operator queued
   *  it, waiting until fewer agents are working. */
  reason?: HeldReason;
  /** The predecessor's designation for an `after` hold; null once it is gone. */
  afterDesig?: string | null;
}

/** Why a task is held. Mirrors `HeldReason` in contracts/openapi.yaml. */
export type HeldReason = "usage" | "capacity" | "after" | "memory" | "queued";

/** Returned by POST /api/sessions when the task is held instead of spawned immediately. */
export interface HeldResult {
  held: true;
  id: string;
  count: number;
  reason?: HeldReason;
  /** Set when the task was held on a connected machine (#2763) — `id`/`count` are that machine's. */
  host?: SessionHost;
  /** The task waits here for `host`, which is out of reach (#2775); `dispatch` is that wait. */
  waiting?: true;
  dispatch?: RemoteDispatch;
}

/** Selectable Claude model aliases; null = Claude's own default.
 *  The "[1m]" suffix enables Claude Code's 1M-context window and passes straight
 *  through to --model; each 1M variant sits next to its 200K base.
 *  Floating aliases ("opus") track the latest model of their tier; pinned full
 *  names ("claude-opus-5-6") lock an exact version. Mirrors src/types.ts
 *  CLAUDE_MODELS — keep both lists identical (see the note there).
 *  The `claude-mythos-*` ids are account-gated: pickers list Claude models through
 *  `pickerModels` (provider-models.ts), which hides them unless the account has Mythos.
 *  The 5.1 pins are retired from the pickers (see RETIRED_PICKER_MODELS) but stay valid values. */
const CLAUDE_MODELS = [
  "claude-mythos-5-2",
  "claude-mythos-5-1",
  "fable",
  "claude-fable-5-2",
  "claude-fable-5-1",
  "opus",
  "opus[1m]",
  "claude-opus-5-6",
  "claude-opus-5-6[1m]",
  "claude-opus-5-5",
  "claude-opus-5-5[1m]",
  "claude-opus-5",
  "claude-opus-5[1m]",
  "sonnet",
  "sonnet[1m]",
  "claude-sonnet-5-6",
  "claude-sonnet-5-6[1m]",
  "claude-sonnet-5-5",
  "claude-sonnet-5-5[1m]",
  "haiku",
] as const;

/** Back-compat alias used throughout the existing Claude default-model settings. */
export const MODELS = CLAUDE_MODELS;

/** Pinned Claude models a newer pin replaced (5.1 → 5.2). They stay in MODELS — a saved default,
 *  repo override or task on one keeps validating and spawning — but pickers no longer offer them,
 *  except as the current value so a saved choice stays visible instead of blanking the select. */
export const RETIRED_PICKER_MODELS: readonly string[] = ["claude-mythos-5-1", "claude-fable-5-1"];

/** Known reasoning-effort tiers across the coding CLIs, ordered least→most effort.
 *  Provider/model pickers offer the supported subset; explicit spawn values pass through.
 *  "default" (settings) / null (session) = no flag. Keep the server and UI mirrors aligned. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;

/** Curated Codex CLI model aliases shown in the task dialog. */
export const CODEX_FAMILY_MODELS = [
  "codex-latest-sol",
  "codex-latest-astra",
  "codex-latest-terra",
  "codex-latest-luna",
] as const;

export function isCodexFamilyModel(model: string | null | undefined): boolean {
  return typeof model === "string" && (CODEX_FAMILY_MODELS as readonly string[]).includes(model);
}

export const CODEX_MODELS = [
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-5.6-sol",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.3-codex",
  "gpt-5.1-codex",
  "gpt-5-codex",
  "gpt-5.1",
  "gpt-5",
  "o3",
] as const;

/** Model alias list per agent provider — the source of truth the per-role environment picker reads
 *  to populate the model dropdown for the chosen CLI. Mirrors src/types.ts MODELS_BY_PROVIDER. */
export const MODELS_BY_PROVIDER: Record<AgentProvider, readonly string[]> = {
  claude: CLAUDE_MODELS,
  codex: CODEX_MODELS,
};

/** The premium-priced tiers among MODELS. Selecting one as the default makes every
 *  autonomous auto-spawn run that tier, so the Settings picker surfaces a cost warning.
 *  Kept next to MODELS so adding a new premium model classifies it in one place.
 *  Every 1M variant is premium: the >200K long-context regime is the unattended-default
 *  cost case the warning exists for, so sonnet[1m] is premium even though plain sonnet is not. */
export const PREMIUM_MODELS: readonly string[] = [
  "claude-mythos-5-2",
  "claude-mythos-5-1",
  "fable",
  "claude-fable-5-2",
  "claude-fable-5-1",
  "opus",
  "opus[1m]",
  "claude-opus-5-6",
  "claude-opus-5-6[1m]",
  "claude-opus-5-5",
  "claude-opus-5-5[1m]",
  "claude-opus-5",
  "claude-opus-5[1m]",
  "sonnet[1m]",
  "claude-sonnet-5-6[1m]",
  "claude-sonnet-5-5[1m]",
];

export interface Steer {
  id: string;
  label: string;
  text: string;
  /** Optional emoji shown on the chip/button; lets tight layouts collapse to icon-only. */
  emoji?: string;
  /** Surface as a chip in the session steer bar. */
  inSteerBar: boolean;
  /** Surface as a quick-action button on backlog issues (spawns a session with this prompt + the issue). */
  onIssues: boolean;
  /** Allowlist of repo NAMES this steer is bound to (the dir name listRepos enumerates
   *  under repoRoot). Empty/absent = universal (shows on every repo). */
  repos?: string[];
  /** Optional provider allowlist. Empty/absent = universal. */
  agentProviders?: AgentProvider[];
}

// ── git diff review panel ──────────────────────────────────────────────────
export type DiffLineKind = "add" | "del" | "ctx";

export interface DiffLine {
  kind: DiffLineKind;
  content: string; // line text WITHOUT the leading +/-/space marker
  oldNo?: number; // 1-based line number on the old side (absent for adds)
  newNo?: number; // 1-based line number on the new side (absent for dels)
}

export interface DiffHunk {
  header: string; // the raw "@@ -a,b +c,d @@ …" line
  lines: DiffLine[];
}

export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffFile {
  path: string; // new path ("/dev/null" side resolved away)
  oldPath?: string; // set only when renamed
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  truncated?: boolean; // hunks dropped because the file exceeded the line cap
  hunks?: DiffHunk[]; // empty when binary or truncated; omitted on the session wire (patch sent instead)
  patch?: string; // raw git patch block for this file; session-endpoint only, omitted for binary/truncated
}

export interface DiffResult {
  base: string; // logical base branch, e.g. "main"
  baseRef: string; // ref actually diffed against, e.g. "origin/main" or "main"
  head: string | null; // session branch; null for non-isolated sessions
  fetchFailed: boolean; // true when `git fetch` failed and we fell back to local base
  truncated: boolean; // true when any file was truncated
  files: DiffFile[];
}

/** One Diff-tab annotation (#1699). Mirrors the server `DiffNote`. `kind:"agent"` carries a line
 *  anchor (`side`+`lineNumber`) + the tool; `kind:"review"` is file-level (`path`) or panel-level
 *  (`path:""`), no anchor. `text` is VERBATIM agent/critic content — the client renders it as text
 *  only (never HTML). (Named `DiffNote`, not `DiffAnnotation` — the latter is a visual-block type.) */
export interface DiffNote {
  path: string;
  kind: "agent" | "review";
  text: string;
  side?: "additions" | "deletions";
  lineNumber?: number;
  tool?: string;
}

export interface DiffAnnotationsResult {
  notes: DiffNote[];
}

/** An agent annotation in the shape `@pierre/diffs`' `DiffLineAnnotation<{text,tool}>` expects,
 *  derived from a `DiffNote`. Kept as a structural match so the diff components need not import
 *  Pierre's types (PierreDiff's `Annotation` type is assignable from this). */
export interface DiffAgentAnnotation {
  side: "additions" | "deletions";
  lineNumber: number;
  metadata: { text: string; tool: string };
}

// ── leftover subprocesses surfaced at session close ─────────────────────────
export type LeftoverKind = "process" | "system";

export interface Leftover {
  kind: LeftoverKind;
  name: string; // "vite", "tailscale serve"
  port: number | null;
  key: string; // stable selection key echoed back to the server
  pid?: number;
  // Server-side pid-recycle fingerprint (/proc/<pid>/stat starttime). Present for kind "process";
  // serialized but not consumed here — only `key` is echoed back.
  startTicks?: number;
  command?: { bin: string; args: string[] };
}

/** One CLI's quick-start preset (#3507) — mirrors `UpNextQuickStart` in src/upnext-quick-starts.ts.
 *  `model` / `effort` null = the CLI's own default. */
export interface UpNextQuickStart {
  enabled: boolean;
  model: string | null;
  effort: string | null;
}
/** A missing CLI = never set up; `enabled: false` = set up but hidden. */
export type UpNextQuickStarts = Partial<Record<AgentProvider, UpNextQuickStart>>;

/** House Stack setting (#3108) — mirrors `HouseStack` in src/house-stack.ts. */
export interface HouseStack {
  npm: string[];
  crates: string[];
  rustToolchain: boolean;
  /** Swift packages on github.com, as `owner/repo`. */
  swift: string[];
  swiftToolchain: boolean;
  /** PyPI package names. */
  pypi: string[];
  pythonToolchain: boolean;
}

/** GET /api/house-stack/resolve — all-or-nothing: versions for every entry, or per-entry errors. */
export type HouseStackResolution =
  | {
      ok: true;
      resolvedAt: string;
      npm: { name: string; version: string }[];
      crates: { name: string; version: string }[];
      rustToolchain: string | null;
      swift: { name: string; version: string }[];
      swiftToolchain: string | null;
      pypi: { name: string; version: string }[];
      pythonToolchain: string | null;
    }
  | {
      ok: false;
      errors: {
        ecosystem:
          "npm" | "crates" | "rust" | "swift" | "swift-toolchain" | "pypi" | "python-toolchain";
        name: string;
        reason: string;
      }[];
    };

// ── Operator schedules (#3469) — mirrors src/schedules-core.ts ──

/** New Task launch options a schedule carries; null = default / inherit at fire time. */
export interface ScheduleLaunch {
  agentProvider: AgentProvider | null;
  model: string | null;
  effort: string | null;
  autopilotEnabled: boolean | null;
  planGateEnabled: boolean | null;
  research: boolean;
  sandboxProfile: SandboxProfile | null;
  baseBranch: string | null;
}

export type ScheduleUsageLimit = (
  | { kind: "upTo"; stopPct: number }
  | { kind: "from"; startPct: number; startWindow: "week" | "5h"; stopPct: number }
) & { pauseAtStop?: boolean; onMismatch?: "skip" | "wait" | "otherProvider" };
export interface ScheduleUsage {
  provider: AgentProvider;
  window: "week" | "5h" | "max";
  usedPct: number | null;
  thresholdPct: number;
}

export type ScheduleOutcome =
  | "stopped:budget"
  | "paused"
  | "claimed"
  | "spawned"
  | "spawned:failover"
  | "waiting:limit"
  | "skipped:limit-expired"
  | "held"
  | "skipped:overlap"
  | "skipped:stale"
  | "skipped:limit"
  | "error"
  | "noop";

export interface ScheduleRun {
  id: number;
  scheduleId: string;
  slotKey: string;
  outcome: ScheduleOutcome;
  sessionId: string | null;
  reason: string | null;
  usage?: ScheduleUsage | null;
  pausedUntil?: number | null;
  tokensUsed?: number | null;
  budgetNotApplied?: "codex" | null;
  at: number;
}

export interface ScheduleInterval {
  everyMinutes: 5 | 10 | 15 | 30 | 60;
  from: string | null;
  until: string | null;
}

/** A schedule as GET /api/schedules returns it. `days`: bit 0 = Monday … bit 6 = Sunday. */
export interface Schedule {
  id: string;
  repoPath: string;
  name: string;
  prompt: string;
  days: number;
  times: string[];
  interval?: ScheduleInterval | null;
  usageLimit?: ScheduleUsageLimit | null;
  tokenBudget?: number | null;
  enabled: boolean;
  launch: ScheduleLaunch;
  createdAt: number;
  updatedAt: number;
  lastRun: ScheduleRun | null;
  nextAt: number | null;
}

/** The editable fields sent on create (all) or PATCH (any subset, never repoPath). */
export interface ScheduleInput {
  repoPath: string;
  name: string;
  prompt: string;
  days: number;
  times: string[];
  interval?: ScheduleInterval | null;
  usageLimit?: ScheduleUsageLimit | null;
  tokenBudget?: number | null;
  enabled?: boolean;
  launch?: Partial<ScheduleLaunch>;
}

/** Shared HUD preferences, independent of coding defaults. */
export interface AssistantRuntimeSettings {
  enabled: boolean;
  preferredProvider: AgentProvider;
  automaticFallback: boolean;
  claude: { model: string | null; effort: string | null };
  codex: { model: string | null; effort: string | null };
}

export interface AssistantSwitchState {
  sourceId: string;
  status: "pending" | "switching" | "failed";
  target: {
    provider: AgentProvider | null;
    model: string | null;
    effort: string | null;
    reason: string | null;
    fallback: string | null;
  };
  error?: string;
}

/** The host-wide heavy-check slot (#3181) as the overview renders it. `enabled: false` is the master
 *  switch off: no chip, no strip. Mirrors `HeavySlotSnapshot` in contracts/openapi.yaml. */
export interface HeavySlotSnapshot {
  enabled: boolean;
  capacity: number;
  holders: {
    sessionId: string;
    command: string;
    startedAt: number;
    rssBytes: number | null;
    /** `lingering`: the command finished but processes it started still hold the slot. Absent
     *  from older servers — read it through `holderState`. */
    state?: "offered" | "running" | "lingering";
  }[];
  waiters: { sessionId: string; position: number; reason: "slot" | "pressure" }[];
  brake: {
    active: boolean;
    reason: "memory" | null;
    /** The limit that engaged it; absent from older servers. */
    cause?: "memory_available" | "memory_pressure" | null;
    /** Readings are back under both limits: the brake lets go at this time if they stay there.
     *  Null while off or while a reading is over a limit; absent from older servers. */
    releaseAt?: number | null;
    /** How long readings must stay under the limits; absent from older servers. */
    releaseHoldMs?: number | null;
  };
  pressure: {
    ramAvailableBytes: number | null;
    ramTotalBytes: number | null;
    /** The brake engages below this much available RAM; absent from older servers. */
    ramMinAvailableBytes?: number | null;
    swapUsedBytes: number | null;
    swapTotalBytes: number | null;
    memFullAvg10: number | null;
    memBrakeThreshold: number | null;
    cpuSomeAvg10: number | null;
  };
  memoryBySource: {
    agentsBytes: number | null;
    foreignBytes: number | null;
    foreignTop: { name: string; bytes: number }[];
  };
  /** Each session's latest finished slot job, bound to the revision it ran on (#3554). */
  lastResults: HeavySlotLastResult[];
  /** New sessions waiting for the brake to let go, in start order; absent from older servers. */
  startQueue?: HeavySlotStartWaiter[];
}

/** A new session (a held task or a repo's auto-drain) waiting to start under memory pressure. */
export interface HeavySlotStartWaiter {
  kind: "task" | "drain";
  repoPath: string;
  issueNumber: number | null;
  /** An issue title or the prompt's first line, verbatim. */
  label: string | null;
  since: number;
  position: number;
}

/** `stale`: the worktree no longer matches `head` + `treeHash` — never shown as a pass. */
export interface HeavySlotLastResult {
  sessionId: string;
  command: string;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  result: "passed" | "failed" | "aborted";
  head: string | null;
  treeHash: string;
  stale: boolean;
}

/** A protected-path proposal from merged-PR history (#4599): a file of the riskiest tier the repo's
 *  list doesn't cover yet, with the merged PRs it came from. Mirrors the server's
 *  ProtectedPathProposal (src/protected-path-proposals-core.ts). */
export interface ProtectedPathProposal {
  path: string;
  tier: "docs" | "ordinary" | "riskiest";
  prs: { number: number; title: string }[];
}

/** POST /api/protected-path-proposals (#4599). Malformed classifier output is `ok` with no
 *  proposals; `failed` means the classifier could not start or never answered. */
export type ProtectedPathProposals =
  | { status: "ok"; scanned: number; proposals: ProtectedPathProposal[] }
  | { status: "failed"; cause: "unavailable" | "timeout" };

// ── Shepherd Wrapped (mirror of src/wrapped.ts) ──

/** Inclusive calendar days (`YYYY-MM-DD`) in the server's timezone. `full` when they are the whole year. */
export interface WrappedPeriod {
  from: string;
  to: string;
  full: boolean;
}

export type ShepherdType =
  "insomram" | "marathon" | "critic" | "sprinter" | "stampede" | "shepherd";

export interface Wrapped {
  year: number;
  /** `byMonth` has 12 entries, January first; `repos` and `activeDays` had at least one task. */
  tasks: {
    period: WrappedPeriod;
    total: number;
    byMonth: number[];
    repos: number;
    activeDays: number;
  } | null;
  tokens: { period: WrappedPeriod; total: number; cacheReadShare: number } | null;
  /** `merged` is null when the merge rollup doesn't cover that day. */
  busiest: { period: WrappedPeriod; day: string; sessions: number; merged: number | null } | null;
  /** Sessions started 00:00–04:59; `byHour` has 24 entries over all sessions. */
  night: {
    period: WrappedPeriod;
    sessions: number;
    byHour: number[];
    peakHour: number;
  } | null;
  /** `sentBack` is over runs that reached a verdict (errored runs have none), null when too few. */
  reviews: {
    period: WrappedPeriod;
    pr: number;
    plan: number;
    sentBack: { period: WrappedPeriod; share: number } | null;
  } | null;
  /** The median is only known as a histogram bucket; `toMinutes` is null in the open-ended last. */
  speed: {
    period: WrappedPeriod;
    merged: number;
    median: { fromMinutes: number; toMinutes: number | null };
    firstTry: { period: WrappedPeriod; share: number } | null;
  } | null;
  /** `thanks` is counted from the same replies as the words, so a zero is a measured one. */
  bleat: {
    period: WrappedPeriod;
    top: { word: string; count: number };
    runnersUp: { word: string; count: number }[];
    thanks: number;
  } | null;
  blackSheep: { period: WrappedPeriod; desig: string; reviews: number } | null;
  streak: { period: WrappedPeriod; days: number; from: string; to: string } | null;
  epics: { period: WrappedPeriod; landed: number } | null;
  type: ShepherdType | null;
}

// ── recover old daily stats from backups (GET /api/stats-import, src/stats-import.ts) ──

export interface StatsImportOffer {
  /** False when only a preview can tell whether the backups hold missing days. */
  certain: boolean;
  backupsFrom: string;
  statsFrom: string | null;
}

export type StatsImportKind = "preview" | "import";

export interface StatsImportReport {
  /** Totals the snapshots raise. */
  months: { month: string; metric: string; before: number; after: number; entries: number }[];
  /** Day entries the snapshots raise; 0 = nothing to add. */
  recovered: number;
  /** Metric families first recorded after `firstDay`. */
  lateMetrics: { family: string; from: string }[];
  firstDay: string | null;
  gaps: { table: string; from: string; to: string }[];
  /** Paths without activity in the live DB: renamed or deleted repos. */
  unknownRepos: {
    repoPath: string;
    rows: number;
    from: string;
    to: string;
    /** Already has stored counts, so it can't be mapped any more. */
    counted: boolean;
  }[];
  knownRepos: string[];
}

export type StatsImportResult = { id: string; kind: StatsImportKind } & (
  | { status: "done"; report: StatsImportReport }
  | {
      status: "failed";
      reason: "timeout" | "killed" | "changed" | "failed";
      detail: string | null;
    }
);

export interface StatsImportSnapshot {
  offer: StatsImportOffer | null;
  running: StatsImportKind | null;
  last: StatsImportResult | null;
}
