import { replaceRequestId, settleReplaceRequest } from "./provider-handoff";
import {
  isVersionedPlanQuestionId,
  type AssistantRuntimeSettings,
  type AssistantSwitchState,
  type ExecutionHold,
} from "./types";
import type {
  AutonomyProbe,
  EgressBlock,
  EgressSuggestion,
  RepoSecret,
  EpicLanding,
  SandboxProfile,
  AssistantPermissions,
  Session,
  CodexSpeed,
  CodexSpeedOptions,
  SessionArtifact,
  ClearMergedPreview,
  ClearMergedResult,
  CreateInput,
  HeldTask,
  HeldReason,
  HeldResult,
  RepoEntry,
  Issue,
  IssueFetchAttempt,
  PullRequest,
  SessionMessages,
  SteerLogEntry,
  SessionUsage,
  UsageLimits,
  HeavySlotSnapshot,
  UsageLimitsResponse,
  UsageBreakdown,
  UsageTimeline,
  DeliveryMetrics,
  UsageRange,
  PromptBudgetRecord,
  SteeringReportSnapshot,
  StatsImportSnapshot,
  Wrapped,
  StuckReportSnapshot,
  GithubRateLimit,
  GithubActionsBilling,
  GitState,
  PrStatus,
  MergeMethod,
  Settings,
  HouseStack,
  IssueFilterSettings,
  HouseStackResolution,
  DirListing,
  ScratchListing,
  FileTarget,
  HostFileText,
  UpdateStatus,
  UpdateCallRecord,
  DeployState,
  DirtyStatus,
  HerdrUpdateStatus,
  HerdrRuntimeStatus,
  CodexUpdateStatus,
  CodexReleaseNotesResult,
  DiagnosticsSnapshot,
  PluginInfo,
  InstalledPlugin,
  PluginUpdatesStatus,
  StarPromptStatus,
  ProviderFailoverStatus,
  Steer,
  DiffResult,
  DiffAnnotationsResult,
  ProjectIcons,
  ReviewVerdict,
  PlanGate,
  PlanSnapshot,
  SpawnNotice,
  AgentReport,
  SpawnNoticeKind,
  ReviewerEnv,
  RepoConfig,
  PostMergeSteps,
  RepoMergeSettings,
  RepoRoles,
  RepoRolesPending,
  RepoRolesResult,
  GuardrailId,
  ReadinessFileResult,
  ReadinessOverview,
  ReadinessReport,
  RepoReadinessIssues,
  ForgeCheckId,
  ForgeReadiness,
  RepoAgentConfig,
  FrameworkDrift,
  UpgradeStoryResult,
  GreenfieldReport,
  DrainStatus,
  AutoMergeStatus,
  QueuedItem,
  BacklogPayload,
  SlashCommand,
  Leftover,
  ForgeKind,
  WorkflowRun,
  WorkflowJob,
  SessionActivity,
  BlockReason,
  SubagentEntry,
  BuildQueue,
  BuildStepStatus,
  EpicDraft,
  PullResult,
  RelaunchOverrides,
  Epic,
  EpicRun,
  EpicSummary,
  EpicDiagnosis,
  EpicAutoBlockers,
  EpicAutoFixCauseCode,
  EpicAutoFixOptionId,
  EpicAutoFixResult,
  EpicAutoFixState,
  Recap,
  TaskAmendment,
  LastingConstraint,
  ReviewFeedbackPending,
  ReviewFeedbackSendRefusal,
  CompletedEpic,
  RawAnswer,
  AnswerAskResult,
  ShapeRound,
  DocAgentRun,
  HoldReason,
  LoginRequest,
  GhPermissionRequest,
  RepoAccess,
  SharedRepoRequest,
  GhOptInPermission,
  ActionRequest,
  OperatorAssistantState,
  OperatorAssistantUnavailableReason,
  AgentProvider,
  UpNextQuickStart,
  UpNextQuickStarts,
  UpNextSnapshot,
  UpNextItem,
  UpNextPr,
  AccessToken,
  InstanceIdentity,
  RemoteDispatch,
  RemoteEpic,
  PlacementPreview,
  RequirementsDerivation,
  ProtectedPathProposals,
  PlacementRefusal,
  IncomingMirror,
  RemoteInstance,
  SettingsSource,
  MachineUpdate,
  ApnsConfigError,
  ApnsField,
  ApnsStatus,
  EntireDisconnected,
  EntireError,
  EntireStatus,
  EntireTestResult,
  JudgeConnectionError,
  JudgeConnectionStatus,
  PushDevice,
  PushTestResult,
  TokenScope,
  PreviewReach,
  Schedule,
  ScheduleInput,
  ScheduleRun,
  RepoAgentProviderSetting,
  PostgresMode,
} from "./types";
import type { MergeConfirmPayload } from "#lib/components/merge-confirm.js";
import { m } from "#lib/paraglide/messages.js";
import { getLocale } from "#lib/paraglide/runtime.js";
import { auth } from "#lib/auth.svelte.js";
import { accountModels } from "#lib/account-models.svelte.js";

const JSON_HEADERS = { "content-type": "application/json" };

/** 401 interceptor (issue #1079): any gated call rejected with 401 flips the shared auth flag so
 *  the root layout swaps to the login view. Mirrors the 403 → PreviewBlockedError pattern below.
 *  Returns `status === 401` so callers can short-circuit. */
function flagIfUnauthorized(status: number): boolean {
  if (status === 401) {
    auth.unauthenticated = true;
    return true;
  }
  return false;
}

/** Server's CSRF preview-origin rejection string. The HUD origin guard
 *  (`src/validate.ts` `classifyOrigin` → `checkOrigin`) returns
 *  `403 {error:"forbidden: origin not allowed"}` for any mutation from the live-preview
 *  port range — kept in sync here so the matched string stays discoverable. */
const ORIGIN_BLOCK = "forbidden: origin not allowed";

/** Server's CSRF host-not-allowlisted rejection string. `checkOrigin` returns
 *  `403 {error:"forbidden: origin host not allowed"}` when the HUD is reached on a host
 *  absent from `SHEPHERD_ALLOWED_HOSTS` (NOT a preview port). Distinct from {@link ORIGIN_BLOCK}
 *  so the copy can point the operator at the allowlist instead of blaming the preview (#1645). */
const ORIGIN_HOST_BLOCK = "forbidden: origin host not allowed";

/** Thrown when a mutation is rejected because it originated from the read-only live
 *  preview (CSRF origin guard). Detect via `isPreviewBlocked`/`instanceof`. */
class PreviewBlockedError extends Error {}

/** True when `e` is a preview-origin rejection (see {@link PreviewBlockedError}). */
export function isPreviewBlocked(e: unknown): boolean {
  return e instanceof PreviewBlockedError;
}

/** Build an Error from a failed response body. A `403` carrying the server's
 *  preview-origin rejection becomes a translated {@link PreviewBlockedError}; every
 *  other failure becomes an {@link ApiError} preferring the server `{error}` over `fallback`.
 *
 *  `serverAuthored` records the PROVENANCE of the message: true when it came from the response
 *  body (or is one of the translated 403s), false when `fallback` — the bare
 *  `"<label> failed: <status>"` plumbing string — was used because the response carried no body.
 *  A caller that surfaces `e.message` to a human MUST gate on it: a proxy 502/504 (or any severed
 *  upstream) yields a bodyless response, and rendering that fallback verbatim shows the operator
 *  "epic-draft approve failed: 502" instead of a real cause. Status alone can't stand in for this —
 *  a 500 from a handler that catches and reports (`{error: e.message}`) is genuinely informative.
 *
 *  An EMPTY `{error: ""}` counts as no message, not as an empty server-authored one: a handler that
 *  forwards `e.message` verbatim (e.g. approve's 500, src/server.ts) can emit one, and honouring it
 *  would render a BLANK toast instead of the generic failure. Hence the truthiness check. */
function apiError(
  status: number,
  body: { error?: string; code?: string } | null | undefined,
  fallback: string,
): Error {
  flagIfUnauthorized(status);
  if (status === 403 && body?.error === ORIGIN_BLOCK) {
    return new PreviewBlockedError(m.error_preview_readonly());
  }
  if (status === 403 && body?.error === ORIGIN_HOST_BLOCK) {
    return new ApiError(status, m.error_origin_host_not_allowed(), undefined, true);
  }
  return new ApiError(status, body?.error || fallback, body?.code, !!body?.error);
}

/** A failed API call that carries the HTTP `status` and the server's stable `code`
 *  discriminator (when present), so callers can branch on the failure mode without
 *  brittle message-matching (e.g. relaunch's `in_progress` / `issue_unresolved`). */
export class ApiError extends Error {
  status: number;
  code?: string;
  /** Whether `message` came from the server (a `{error}` body) rather than the bare
   *  `"<label> failed: <status>"` fallback. Gate on this before showing `message` to a human —
   *  see {@link apiError}. */
  serverAuthored: boolean;
  constructor(status: number, message: string, code?: string, serverAuthored = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.serverAuthored = serverAuthored;
  }
}

/** Provenance of an error built by {@link apiError}, for the re-wrap sites that rebuild an
 *  {@link ApiError} to attach a `code`. Read it off the built error rather than re-deriving it from
 *  the body, so "server authored" has exactly one definition and cannot drift between call sites. */
const serverAuthored = (e: Error): boolean => e instanceof ApiError && e.serverAuthored;

/** A merge the server would not run because the repo's roles put someone else on the hook, or
 *  because what the operator confirmed no longer holds (#2299). Carries the server's freshly
 *  derived verdict so the dialog can RE-STATE the responsibility rather than guess at it from an
 *  error string. `forge.merge` was not called. */
export class MergeRefusedError extends ApiError {
  constructor(
    status: number,
    message: string,
    code: "merge_confirm_required" | "merge_confirm_stale",
    readonly gate: {
      handoff?: "reviewer" | "merger" | null;
      handoffWho?: string | null;
      reviewBlockBy?: string | null;
    },
    /** The PR as the server just read it — what a re-confirmation must be built against. */
    readonly pr: { headSha?: string | null; baseRefName?: string | null },
    serverAuthoredMessage = true,
  ) {
    super(status, message, code, serverAuthoredMessage);
  }
}

/** A create the machine choice refused (#2772): no machine fits, or the named machine lacks a
 *  requirement. Carries the refusal so the dialog can say what is missing in words. Nothing was
 *  stored, sent or started. (A machine out of reach is waited for, #2775 — no refusal.) */
export class PlacementRefusedError extends ApiError {
  constructor(
    base: ApiError,
    readonly refusal: PlacementRefusal,
  ) {
    super(base.status, base.message, base.code, base.serverAuthored);
  }
}

const PLACEMENT_REFUSALS = new Set(["no_suitable_machine", "missing_capabilities"]);

/** The error for a failed create: a {@link PlacementRefusedError} for the machine choice's own
 *  refusals, otherwise what {@link failed} builds. */
async function createRefusal(r: Response): Promise<Error> {
  const body = (await r.json().catch(() => null)) as (PlacementRefusal & { code?: string }) | null;
  const base = apiError(r.status, body, `create failed: ${r.status}`);
  if (base instanceof ApiError && body && PLACEMENT_REFUSALS.has(base.code ?? "")) {
    return new PlacementRefusedError(base, body);
  }
  return base;
}

/** Build the error for a failed merge response. Returns a {@link MergeRefusedError} for the two
 *  confirmation refusals and an ordinary {@link ApiError} (code preserved) for everything else. */
async function mergeRefusal(r: Response): Promise<Error> {
  const msg = (await r.json().catch(() => ({ error: `${r.status}` }))) as {
    error?: string;
    code?: string;
    gate?: MergeRefusedError["gate"];
    headSha?: string | null;
    baseRefName?: string | null;
  };
  const base = apiError(r.status, msg, `error ${r.status}`);
  if (isPreviewBlocked(base)) return base;
  if (msg.code === "merge_confirm_required" || msg.code === "merge_confirm_stale")
    return new MergeRefusedError(
      r.status,
      base.message,
      msg.code,
      msg.gate ?? {},
      { headSha: msg.headSha ?? null, baseRefName: msg.baseRefName ?? null },
      serverAuthored(base),
    );
  return new ApiError(r.status, base.message, msg.code, serverAuthored(base));
}

/** Build an Error from a failed response, preferring the server's `{error}` body
 *  (e.g. "no active workspace") over the bare status code so the UI shows the real
 *  cause. Falls back to "<label> failed: <status>" when the body carries no message;
 *  a preview-origin 403 is remapped to a {@link PreviewBlockedError} via `apiError`. */
async function failed(r: Response, label: string): Promise<Error> {
  return apiError(r.status, await r.json().catch(() => null), `${label} failed: ${r.status}`);
}

/** {@link failed} for routes whose body names the failure mode in `reason` rather than `code`:
 *  the {@link ApiError}'s `code` is that reason, so callers branch without message-matching. */
async function reasonFailed(r: Response, label: string): Promise<Error> {
  const body = (await r.json().catch(() => null)) as { error?: string; reason?: string } | null;
  return apiError(
    r.status,
    body ? { error: body.error, code: body.reason } : null,
    `${label} failed: ${r.status}`,
  );
}

/** GET a JSON resource, throwing `<label> failed: <status>` on a non-2xx response. */
async function getJson<T>(url: string, label: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) {
    flagIfUnauthorized(r.status);
    throw new Error(`${label} failed: ${r.status}`);
  }
  return r.json() as Promise<T>;
}

// ── single-operator auth (issue #1079) ──────────────────────────────────────

/** Boot probe: true when the current session cookie authenticates, false on 401. Never throws —
 *  a network error is treated as "unknown / not authenticated" so the layout shows the login view. */
export async function getMe(): Promise<boolean> {
  try {
    const r = await fetch("/api/me");
    return r.ok;
  } catch {
    return false;
  }
}

/** POST the operator password; on success the server sets the session cookie (HttpOnly, so JS never
 *  sees it). Returns "ok" on 200, "invalid" on a 401 (wrong password), "rate_limited" on a 429
 *  (per-peer attempt budget spent, #2105). Throws on other failures. */
export async function login(password: string): Promise<"ok" | "invalid" | "rate_limited"> {
  const r = await fetch("/api/login", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ password }),
  });
  if (r.ok) {
    auth.unauthenticated = false;
    return "ok";
  }
  if (r.status === 401) return "invalid";
  if (r.status === 429) return "rate_limited";
  throw await failed(r, "login");
}

/** Clear the session cookie server-side and flip the UI to the login view. */
export async function logout(): Promise<void> {
  try {
    await fetch("/api/logout", { method: "POST", headers: JSON_HEADERS });
  } finally {
    auth.unauthenticated = true;
  }
}

export async function listSessions(): Promise<Session[]> {
  const r = await fetch("/api/sessions");
  if (!r.ok) throw await failed(r, "list");
  return r.json();
}

/** Header that opts a create into live phase progress + cancellation. A header, not a body field:
 *  the create body is what a usage-hold persists as a held task, and a spawn id replayed from
 *  there would be stale. Server side: SPAWN_ID_HEADER in src/server.ts. */
const SPAWN_ID_HEADER = "X-Shepherd-Spawn-Id";

export async function createSession(
  input: CreateInput & { force?: boolean },
  spawnId?: string,
  /** Names this submission so a retry never starts it twice (#2761) — the composer sends one for a
   *  task it runs on a connected machine (#2763), and reuses it to retry an unanswered send. */
  idempotencyKey?: string,
): Promise<Session | HeldResult> {
  const headers: Record<string, string> = { ...JSON_HEADERS };
  if (spawnId) headers[SPAWN_ID_HEADER] = spawnId;
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const r = await fetch("/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });
  if (!r.ok) {
    throw await createRefusal(r);
  }
  return r.json();
}

/** Ask the server to abandon an in-flight spawn. Returns whether it actually stopped: `false`
 *  means the agent came up first, so the session is being created after all. Never throws — a
 *  cancel that cannot be delivered leaves the dialog waiting, which is the honest fallback. */
export async function cancelSpawn(spawnId: string): Promise<boolean> {
  try {
    const r = await fetch(`/api/spawns/${encodeURIComponent(spawnId)}/cancel`, { method: "POST" });
    if (!r.ok) return false;
    const body = (await r.json()) as { canceled?: boolean };
    return body.canceled === true;
  } catch {
    return false;
  }
}

/** List tasks that are currently held (waiting for usage to reset). */
export async function listHeld(): Promise<HeldTask[]> {
  const r = await fetch("/api/held");
  if (!r.ok) throw await failed(r, "list held");
  return r.json();
}

/** Spawn a held task now (bypasses the usage hold). */
export async function spawnHeld(id: string, agentProvider?: AgentProvider): Promise<Session> {
  const r = await fetch(`/api/held/${id}/spawn`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(agentProvider ? { agentProvider } : {}),
  });
  if (!r.ok) throw await failed(r, "spawn held");
  return r.json();
}

/** Discard a held task without spawning it. */
export async function discardHeld(id: string): Promise<void> {
  const r = await fetch(`/api/held/${id}`, { method: "DELETE" });
  if (!r.ok) throw await failed(r, "discard held");
}

/** Replace a held task's input (operator edited it while it stays held). */
export async function updateHeld(id: string, input: CreateInput): Promise<HeldTask> {
  const r = await fetch(`/api/held/${id}`, {
    method: "PATCH",
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  });
  if (!r.ok) throw await failed(r, "update held");
  return r.json();
}

// Toggle usage-aware task holding (pause new tasks when usage is high and a session is running).
export const putUsageHoldEnabled = (enabled: boolean): Promise<{ usageHoldEnabled: boolean }> =>
  patchSettings({ usageHoldEnabled: enabled });

// Persist the usage-hold threshold percentage (0–100). New tasks are held when
// the primary usage window is at or above this percentage.
export const putUsageHoldPct = (pct: number): Promise<{ usageHoldPct: number }> =>
  patchSettings({ usageHoldPct: pct });

// Toggle whether held tasks auto-start when usage drops below the threshold. When false,
// held tasks stay queued until the operator starts or discards each one manually.
export const putUsageHoldAutoRelease = (
  enabled: boolean,
): Promise<{ usageHoldAutoRelease: boolean }> => patchSettings({ usageHoldAutoRelease: enabled });

// How many agents may be working before a queued start waits; null = the hardware default.
export const putQueueMaxWorking = (
  limit: number | null,
): Promise<{ queueMaxWorking: number | null }> => patchSettings({ queueMaxWorking: limit });

// Toggle usage-aware model downgrade (spawn every agent on the cheap model once usage is high).
export const putUsageDowngradeEnabled = (
  enabled: boolean,
): Promise<{ usageDowngradeEnabled: boolean }> => patchSettings({ usageDowngradeEnabled: enabled });

// Persist the downgrade threshold percentage (0–100). At/above it, spawns use the downgrade model.
export const putUsageDowngradePct = (pct: number): Promise<{ usageDowngradePct: number }> =>
  patchSettings({ usageDowngradePct: pct });

// Persist the model spawns downgrade to when usage is high (a default-model setting alias).
export const putUsageDowngradeModel = (model: string): Promise<{ usageDowngradeModel: string }> =>
  patchSettings({ usageDowngradeModel: model });

// Arm/disarm the judge (#2369). Inert without a configured credential; takes effect on the next
// stop classification, and turning it off puts the classifier back on the agent spawn.
export const putJudgeEnabled = (enabled: boolean): Promise<{ judgeEnabled: boolean }> =>
  patchSettings({ judgeEnabled: enabled });

// Persist the judge's daily USD ceiling. A runaway guard, not a budget — on breach the classifier
// silently falls back to the agent spawn for the rest of the day.
export const putJudgeDailyUsd = (usd: number): Promise<{ judgeDailyUsd: number }> =>
  patchSettings({ judgeDailyUsd: usd });

// Arm the blocked-pane backstop: the judge behind the block regexes. Takes effect on the next
// block, not the next restart.
export const putBlockJudgeMode = (
  mode: "off" | "shadow" | "armed",
): Promise<{ blockJudgeMode: "off" | "shadow" | "armed" }> =>
  patchSettings({ blockJudgeMode: mode });

// Toggle the Up Next readiness rerank (#2535): reorders within each Up Next group by whether an
// agent could finish the issue unattended in one PR. Inert unless the judge is armed.
export const putUpNextReadiness = (enabled: boolean): Promise<{ upNextReadiness: boolean }> =>
  patchSettings({ upNextReadiness: enabled });

// Toggle the global reduced-notifications mode (only ready-after-5s + cost alerts when on).
export const putReducedPushMode = (enabled: boolean): Promise<{ reducedPushMode: boolean }> =>
  patchSettings({ reducedPushMode: enabled });

// Opt the main session into Claude Code's fullscreen renderer (applies to new/resumed sessions).
export const putTuiFullscreen = (value: boolean): Promise<{ tuiFullscreen: boolean }> =>
  patchSettings<{ tuiFullscreen: boolean }>({ tuiFullscreen: value });

// Keep superpowers on in Claude sessions drain didn't start (applies to new/resumed sessions).
export const putAttendedSuperpowers = (value: boolean): Promise<{ attendedSuperpowers: boolean }> =>
  patchSettings({ attendedSuperpowers: value });

// Toggle whether Up Next quick-start skips the "Choose coding CLI" picker and launches
// directly with the operator's default coding CLI.
export const putUpnextSkipCliPicker = (value: boolean): Promise<{ upnextSkipCliPicker: boolean }> =>
  patchSettings<{ upnextSkipCliPicker: boolean }>({ upnextSkipCliPicker: value });

// Replace one CLI's quick-start preset (#3507); the server keeps the other CLIs' presets and
// answers with the full merged map.
export const putUpnextQuickStart = (
  provider: AgentProvider,
  entry: UpNextQuickStart,
): Promise<{ upnextQuickStarts: UpNextQuickStarts }> =>
  patchSettings<{ upnextQuickStarts: UpNextQuickStarts }>({
    upnextQuickStarts: { [provider]: entry },
  });

/** Upload one file; returns its absolute server path. Pass sessionId to store it
 *  inside that session's worktree (live terminal); omit for New Task staging. */
export interface UploadProgress {
  loaded: number;
  total: number;
  lengthComputable: boolean;
}

function uploadFileWithProgress(
  file: File,
  sessionId: string | undefined,
  onProgress: (progress: UploadProgress) => void,
): Promise<string> {
  const fd = new FormData();
  fd.append("file", file);
  const q = sessionId ? `?session=${encodeURIComponent(sessionId)}` : "";

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    xhr.upload.addEventListener("progress", (event) => {
      onProgress({
        loaded: event.loaded,
        total: event.total,
        lengthComputable: event.lengthComputable,
      });
    });
    xhr.addEventListener("load", () => {
      let body: { error?: string; path?: string } | null = null;
      try {
        body = JSON.parse(xhr.responseText) as { error?: string; path?: string };
      } catch {
        // Keep null: apiError() will use the same fallback as failed().
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        finish(() =>
          reject(apiError(xhr.status, body, m.api_upload_http_error({ status: xhr.status }))),
        );
        return;
      }
      if (typeof body?.path !== "string") {
        finish(() => reject(new Error(m.api_upload_invalid_response())));
        return;
      }
      finish(() => resolve(body.path!));
    });
    xhr.addEventListener("error", () =>
      finish(() => reject(new Error(m.api_upload_network_error()))),
    );
    xhr.addEventListener("abort", () => finish(() => reject(new Error(m.api_upload_aborted()))));
    xhr.addEventListener("timeout", () => finish(() => reject(new Error(m.api_upload_timeout()))));
    xhr.open("POST", `/api/uploads${q}`);
    xhr.send(fd);
  });
}

export async function uploadFile(
  file: File,
  sessionId?: string,
  onProgress?: (progress: UploadProgress) => void,
): Promise<string> {
  if (onProgress) return uploadFileWithProgress(file, sessionId, onProgress);

  const fd = new FormData();
  fd.append("file", file);
  const q = sessionId ? `?session=${encodeURIComponent(sessionId)}` : "";
  // no content-type header: the browser sets the multipart boundary
  const r = await fetch(`/api/uploads${q}`, { method: "POST", body: fd });
  if (!r.ok) throw await failed(r, "upload");
  return (await r.json()).path as string;
}

/** Detection status of the optional `voice-whisper` plugin (local Whisper transcription). */
export interface VoiceStatus {
  available: boolean;
  engine: string | null;
  model: string | null;
  ffmpeg: boolean;
  language: string;
  /** When true, the mic should prefer local whisper even where Web Speech is supported. */
  preferLocal: boolean;
  hint: string;
}

const VOICE_ABSENT: VoiceStatus = {
  available: false,
  engine: null,
  model: null,
  ffmpeg: false,
  language: "auto",
  preferLocal: false,
  hint: "",
};

let voiceStatusPromise: Promise<VoiceStatus> | null = null;

/** Detection status of the voice-whisper plugin, memoized once per page load. The status
 *  route is probed only when `/api/plugins` lists the plugin, so an instance without it logs
 *  no 404. Absent, a non-ok status or any error resolves to an "unavailable" status and is
 *  cached — the compose-bar mic then keeps the browser's Web Speech engine (or stays hidden). */
export function getVoiceStatus(): Promise<VoiceStatus> {
  if (!voiceStatusPromise) {
    voiceStatusPromise = getPlugins()
      .then(async (plugins) => {
        if (!plugins.some((p) => p.id === "voice-whisper")) return VOICE_ABSENT;
        const r = await fetch("/api/plugins/voice-whisper/status");
        return r.ok ? ((await r.json()) as VoiceStatus) : VOICE_ABSENT;
      })
      .catch(() => VOICE_ABSENT);
  }
  return voiceStatusPromise;
}

/** Transcribe a recorded audio clip via the voice-whisper plugin; returns the text. `lang`
 *  (`"de"`/`"en"`) pins the transcription language when the plugin isn't configured to force one.
 *  `opts.mode: "partial"` marks a disposable live-preview request — the plugin reserves a
 *  concurrency slot for non-partial (final) clips so previews can never 429-starve the one
 *  transcription the user actually keeps. The final clip must send no `mode` at all. */
export async function transcribeAudio(
  blob: Blob,
  lang?: string,
  opts?: { mode?: "partial" },
): Promise<string> {
  const fd = new FormData();
  fd.append("file", blob, "clip.webm");
  if (lang) fd.append("lang", lang);
  if (opts?.mode) fd.append("mode", opts.mode);
  // no content-type header: the browser sets the multipart boundary
  const r = await fetch("/api/plugins/voice-whisper/transcribe", { method: "POST", body: fd });
  if (!r.ok) throw await failed(r, "transcribe");
  return (await r.json()).text as string;
}

/** Leftover subprocesses/proxies that would survive this session's close; `[]` when none.
 *  `probesUnavailable` distinguishes that `[]` from "this host can't detect running
 *  processes at all" (#1923) — without it a broken host reads as a clean one and the close
 *  silently orphans every dev server the session started. */
export async function getLeftovers(
  id: string,
): Promise<{ leftovers: Leftover[]; probesUnavailable: boolean }> {
  const r = await fetch(`/api/sessions/${id}/leftovers`);
  if (!r.ok) throw await failed(r, "leftovers");
  return r.json();
}

/** Archive a session; pass leftover keys to also terminate those subprocesses. */
export async function archiveSession(id: string, reap?: string[]): Promise<void> {
  const init: RequestInit = { method: "DELETE" };
  if (reap?.length) {
    init.headers = JSON_HEADERS;
    init.body = JSON.stringify({ reap });
  }
  const r = await fetch(`/api/sessions/${id}`, init);
  if (!r.ok) throw await failed(r, "archive");
}

/** Merged-branch session ids + aggregate leftover count, for the clear-all confirm modal.
 *  `probesUnavailable` ⇒ that count is "unknown", not "zero" (see `getLeftovers`). The ids include
 *  connected machines' merged sessions; `machines` says which machines answered (#2765). */
export async function getMergedClearable(): Promise<ClearMergedPreview> {
  const r = await fetch("/api/sessions/clear-merged");
  if (!r.ok) throw await failed(r, "merged clearable");
  return r.json();
}

/** Archive every merged-branch session (the given ids), terminating their leftover
 *  subprocesses. The server re-validates each id is merged before archiving; ids of sessions on a
 *  connected machine are cleared there, with one outcome per machine (#2765). */
export async function clearMerged(ids: string[]): Promise<ClearMergedResult> {
  const r = await fetch("/api/sessions/clear-merged", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ ids }),
  });
  if (!r.ok) throw await failed(r, "clear merged");
  return r.json();
}

/** `rescan`: the server re-probes repos whose forge lookup last missed — for discovering a
 *  checkout whose `origin` was added since. */
export async function listRepos(
  opts: { rescan?: boolean } = {},
): Promise<{ repos: RepoEntry[]; recentWindowDays: number }> {
  const r = await fetch(opts.rescan ? "/api/repos?rescan=1" : "/api/repos");
  if (!r.ok) throw await failed(r, "repos");
  return r.json();
}

/** POST JSON to `url`, throw a `failed` error on non-2xx, return the parsed response. */
async function postJson<T>(url: string, body: unknown, label: string): Promise<T> {
  const r = await fetch(url, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await failed(r, label);
  return r.json() as Promise<T>;
}

/** A refused clone. `message` is the server's `clonerepo_failed_*` code (same contract as
 *  before); `detail` is git's own redacted, single-line stderr for the dialog's technical
 *  details, when git produced any. */
export class CloneFailedError extends ApiError {
  constructor(
    status: number,
    message: string,
    readonly detail: string | undefined,
    serverAuthoredMessage: boolean,
  ) {
    super(status, message, undefined, serverAuthoredMessage);
  }
}

export async function cloneRepo(url: string): Promise<RepoEntry> {
  const r = await fetch("/api/repos", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ url }),
  });
  if (r.ok) return r.json() as Promise<RepoEntry>;
  const body = (await r.json().catch(() => null)) as { error?: string; detail?: string } | null;
  const base = apiError(r.status, body, `clone failed: ${r.status}`);
  if (isPreviewBlocked(base)) throw base;
  throw new CloneFailedError(r.status, base.message, body?.detail, serverAuthored(base));
}

/** Which credential helper git uses for github.com — a closed set; the server never sends
 *  the helper's text (it can be an inline script holding a secret). */
export type GitHelperKind =
  "gh" | "store" | "cache" | "osxkeychain" | "manager" | "libsecret" | "wincred" | "other" | "none";
export type GitHelperInfo = { kind: GitHelperKind; usesGh: boolean };

/** Whether `gh` is installed, signed in, and may pull/push the repo in question. */
export type GhAccess =
  | { state: "ok"; login: string; pull: boolean; push: boolean }
  | { state: "missing" }
  | { state: "logged_out" }
  | { state: "error"; detail: string };

/** Both credentials behind one refused GitHub clone. `protocol` is the clone URL's: pointing
 *  git at gh only helps an https clone. */
export type GithubAccess = {
  repo: string;
  protocol: "https" | "ssh";
  git: GitHelperInfo;
  gh: GhAccess;
};

/** Diagnose a refused clone of a github.com URL. Throws on a non-GitHub URL (400). */
export async function getGithubAccess(cloneUrl: string): Promise<GithubAccess> {
  return getJson<GithubAccess>(
    `/api/github/access?url=${encodeURIComponent(cloneUrl)}`,
    "github_access",
  );
}

/** Run `gh auth setup-git` on the server (the operator confirmed it). Resolves to git's new
 *  helper; throws with `message` = `gitcreds_failed_missing|logged_out|setup`. */
export async function setupGitViaGh(): Promise<GitHelperInfo> {
  const r = await postJson<{ ok: true; git: GitHelperInfo }>(
    "/api/github/git-credentials",
    {},
    "git_credentials",
  );
  return r.git;
}

/** Fork a GitHub repo under the user's account and clone it locally.
 *  `target` is `owner/repo` or a GitHub URL. On a hard failure throws with
 *  `err.message` set to the server's `error` field (a `forkrepo_failed_*` code),
 *  so the modal can strip the prefix and map to its `msg(code)` switch — same
 *  contract as `cloneRepo`. */
export async function forkRepo(target: string): Promise<RepoEntry> {
  return postJson<RepoEntry>("/api/repos/fork", { target }, "fork");
}

/** Sync a fork's default branch with its upstream (`gh repo sync`) and fast-forward
 *  the local clone. Fork repos only. Resolves to the synced default branch name on
 *  success; on failure throws with `err.message` set to the server's `error` field
 *  (a `syncfork_failed_*` code) so the caller can map it to a toast message. */
export async function syncFork(repoPath: string): Promise<{ branch?: string }> {
  const r = await fetch("/api/repos/sync-fork", JSON_POST({ repo: repoPath }));
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
  return (await r.json().catch(() => ({}))) as { branch?: string };
}

/** A refused project create. `message` is the server's `newproject_failed_*` code (or the
 *  `newproject failed: <status>` fallback when the response carried none); `detail` is the
 *  server's redacted, single-line cause for the dialog's technical details, when it sent one. */
export class ProjectFailedError extends ApiError {
  constructor(
    status: number,
    message: string,
    readonly detail: string | undefined,
    serverAuthoredMessage: boolean,
  ) {
    super(status, message, undefined, serverAuthoredMessage);
  }
}

/** Create a new local git project (optionally with a GitHub remote).
 *  On success returns a `RepoEntry` plus an optional `warning` when the local repo
 *  was created but the GitHub step failed (partial success — the modal treats this as
 *  success with a non-blocking hint, not a blocking error).
 *  On a refused create throws a {@link ProjectFailedError} whose `message` is the server's
 *  `error` field (a `newproject_failed_*` code) so the modal can strip the `newproject_failed_`
 *  prefix and map to its `msg(code)` switch — the same contract as `cloneRepo`. A request that
 *  never got an answer rejects with fetch's own `TypeError`. */
export async function createProject(
  input: {
    name: string;
    idea: string;
    createRemote: boolean;
    visibility: "private" | "public";
    owner?: string;
  },
  docs?: ProjectDocFiles,
): Promise<RepoEntry & { warning?: string }> {
  const r = await fetch("/api/projects", projectRequest(input, docs));
  if (r.ok) return r.json() as Promise<RepoEntry & { warning?: string }>;
  const body = (await r.json().catch(() => null)) as { error?: string; detail?: string } | null;
  const base = apiError(r.status, body, `newproject failed: ${r.status}`);
  if (isPreviewBlocked(base)) throw base;
  throw new ProjectFailedError(r.status, base.message, body?.detail, serverAuthored(base));
}

/** JSON without imported files; otherwise (#3112) the PRD + design import rides as multipart,
 *  each file's name its path under docs/<area>/ (the server re-validates every one). */
function projectRequest(input: unknown, docs?: ProjectDocFiles): RequestInit {
  if (!docs || (docs.prd.length === 0 && docs.design.length === 0))
    return { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(input) };
  const fd = new FormData();
  fd.append("project", JSON.stringify(input));
  for (const area of ["prd", "design"] as const)
    for (const d of docs[area]) fd.append(area, d.file, d.path);
  // no content-type header: the browser sets the multipart boundary
  return { method: "POST", body: fd };
}

/** Files to import into a new project (#3112), each with its path relative to `docs/<area>/`. */
export interface ProjectDocFiles {
  prd: { file: File; path: string }[];
  design: { file: File; path: string }[];
}

/** GitHub owners a new repo can be created under: the authenticated login plus the
 *  user's orgs. `login` is null when gh is unavailable/unauthed — callers then offer
 *  the personal account only (no owner picker). Never throws (degrades to no owners). */
export async function getGithubOwners(): Promise<{ login: string | null; orgs: string[] }> {
  try {
    return await getJson<{ login: string | null; orgs: string[] }>(
      "/api/github/owners",
      "github_owners",
    );
  } catch {
    return { login: null, orgs: [] };
  }
}

/** A GitHub repo the user can clone, as returned by GET /api/github/repos. */
export interface GithubRepo {
  nameWithOwner: string;
  owner: string;
  name: string;
  url: string;
  isPrivate: boolean;
  isFork: boolean;
  isArchived: boolean;
  pushedAt: string | null;
  /** True when a local repo already tracks this one (hidden from the clone picker). */
  cloned: boolean;
}

/** List the GitHub repos the user can clone — their own account plus any team/org
 *  repos they reach. `available` is false when gh is unavailable/unauthed, in which
 *  case the clone dialog falls back to the URL field. Never throws (degrades). */
export type GithubReposResult = {
  repos: GithubRepo[];
  login: string | null;
  available: boolean;
  /** git's credential helper for github.com; present only when the listing is available. */
  git?: GitHelperInfo;
};

export async function getGithubRepos(): Promise<GithubReposResult> {
  try {
    return await getJson<GithubReposResult>("/api/github/repos", "github_repos");
  } catch {
    return { repos: [], login: null, available: false };
  }
}

export async function getSettings(): Promise<Settings> {
  const r = await fetch("/api/settings");
  if (!r.ok) throw await failed(r, "settings");
  const settings: Settings = await r.json();
  // Every settings read refreshes which account-gated models the pickers may offer.
  accountModels.mythosAvailable = settings.mythosAvailable === true;
  return settings;
}

// Standalone settings patch: PUT exactly the given fields to /api/settings, throw the
// server's error message on failure, and return the parsed response. The server routes
// by which field is present — a bare {repoRoot} is the repo-root change; any other single
// field is its own validating patch.
async function patchSettings<T>(
  patch: Record<string, unknown>,
  method: "PUT" | "PATCH" = "PUT",
): Promise<T> {
  const r = await fetch("/api/settings", {
    method,
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
  return r.json();
}

export const putSettings = (repoRoot: string): Promise<Settings> =>
  patchSettings<Settings>({ repoRoot });

// Toggle Claude Code Remote Control auto-start for Shepherd-spawned sessions.
export const putRemoteControl = (enabled: boolean): Promise<{ remoteControlAtStartup: boolean }> =>
  patchSettings({ remoteControlAtStartup: enabled });

// Toggle the daily session-housekeeping sweep (prune of old archived sessions).
export const putSessionHousekeeping = (
  enabled: boolean,
): Promise<{ sessionHousekeepingEnabled: boolean }> =>
  patchSettings({ sessionHousekeepingEnabled: enabled });

// Toggle auto-revive of stranded default-account sessions after a herdr daemon restart (#1630).
export const putAutoRevive = (enabled: boolean): Promise<{ autoReviveEnabled: boolean }> =>
  patchSettings({ autoReviveEnabled: enabled });

/** The global egress settings: standard allowed hosts, their repo default, muted hosts. */
export type EgressSettings = Pick<
  Settings,
  "egressStandardHosts" | "egressStandardDefault" | "egressMutedHosts"
>;

export const putEgressStandardHosts = (hosts: string[]): Promise<Required<EgressSettings>> =>
  patchSettings({ egressStandardHosts: hosts });

export const putEgressStandardDefault = (on: boolean): Promise<Required<EgressSettings>> =>
  patchSettings({ egressStandardDefault: on });

export const putEgressMutedHosts = (hosts: string[]): Promise<Required<EgressSettings>> =>
  patchSettings({ egressMutedHosts: hosts });

// ── access tokens (#2082) ───────────────────────────────────────────────────
// Named machine bearer tokens. All three routes need the session cookie, which the browser
// attaches automatically — a bearer is deliberately refused (403) on this surface.

export async function createPairingCode(): Promise<{ code: string; expiresAt: number }> {
  const response = await fetch("/api/pairing-codes", { method: "POST" });
  if (!response.ok) throw await failed(response, "create pairing invitation");
  return response.json();
}

export const listAccessTokens = (): Promise<{ tokens: AccessToken[] }> =>
  getJson("/api/access-tokens", "access tokens");

/** Mint a token. The returned `token` is the only time the plaintext is ever available. `scope`
 *  is always sent explicitly (#2083) — the server would default an absent one to `full`, and the
 *  form's least-privilege default must win over that back-compat default. */
export async function createAccessToken(
  name: string,
  expiresInDays: number | null,
  scope: TokenScope,
  repoPaths: string[] | null,
): Promise<{ token: string; entry: AccessToken }> {
  const r = await fetch("/api/access-tokens", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ name, expiresInDays, scope, repoPaths }),
  });
  if (!r.ok) throw await failed(r, "create access token");
  return r.json();
}

export async function updateAccessTokenRepositories(
  id: string,
  repoPaths: string[] | null,
): Promise<{ entry: AccessToken }> {
  const r = await fetch(`/api/access-tokens/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: JSON_HEADERS,
    body: JSON.stringify({ repoPaths }),
  });
  if (!r.ok) throw await failed(r, "update token repositories");
  return r.json();
}

/** Revoke a token. Effective on the next request the client makes — no restart. */
export async function revokeAccessToken(id: string): Promise<void> {
  const r = await fetch(`/api/access-tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!r.ok) throw await failed(r, "revoke access token");
}

// ── machines (#2759) ───────────────────────────────────────────────────────
// Settings → Machines. Every route but `GET /api/instance` needs the session cookie.

export const getInstance = (): Promise<InstanceIdentity> => getJson("/api/instance", "instance");

export async function renameInstance(name: string | null): Promise<InstanceIdentity> {
  const r = await fetch("/api/instance", {
    method: "PATCH",
    headers: JSON_HEADERS,
    body: JSON.stringify({ name }),
  });
  if (!r.ok) throw await failed(r, "rename instance");
  return r.json();
}

/** Re-probe this Shepherd's capabilities now (#2770); answers the identity with the fresh report. */
export async function checkInstanceCapabilities(): Promise<InstanceIdentity> {
  const r = await fetch("/api/instance/capabilities", { method: "POST" });
  if (!r.ok) throw await failed(r, "check capabilities");
  return r.json();
}

export const listRemoteInstances = (): Promise<{
  instances: RemoteInstance[];
  incoming: IncomingMirror[];
}> => getJson("/api/remote-instances", "machines");

/** Every connected machine's self-update, for the update window. */
export const listMachineUpdates = (): Promise<{ machines: MachineUpdate[] }> =>
  getJson("/api/remote-instances/updates", "machine updates");

/** A connected machine's deploy, as its own GET /api/update/log reports it. */
export const getMachineUpdateLog = (id: string): Promise<DeployState> =>
  getJson(`/api/remote-instances/${encodeURIComponent(id)}/update/log`, "machine update log");

/** A connected machine's dirty tree, fresh — what discarding before its update would reset. */
export const getMachineUpdateDirty = (id: string): Promise<DirtyStatus> =>
  getJson(`/api/remote-instances/${encodeURIComponent(id)}/update/dirty`, "machine dirty status");

/** Where a new task would run and why (#2772) — the same choice the create makes for the same
 *  inputs. `active: false` while no connected machine could take a task. */
export async function previewPlacement(body: {
  useRepoDefault?: boolean;
  repoPath: string;
  requirements?: string[];
  target?: { instanceId: string };
}): Promise<PlacementPreview> {
  const r = await fetch("/api/placement", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await failed(r, "preview placement");
  return r.json();
}

/** Read a new task's requirements from its prompt and attached issue (#2773). `signal` aborts it
 *  when the task text changes; the server then tears its helper down. */
export async function deriveRequirements(
  body: {
    repoPath: string;
    prompt: string;
    issue?: { title: string; body?: string };
    /** Staged upload paths; the server looks at the images among them. */
    images?: string[];
  },
  signal?: AbortSignal,
): Promise<RequirementsDerivation> {
  const r = await fetch("/api/requirements/derive", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
    signal,
  });
  if (!r.ok) throw await failed(r, "derive requirements");
  return r.json();
}

/** This instance's platform order for the machine choice (#2772). */
export const putMachinePlatformOrder = (
  order: string[],
): Promise<{ machinePlatformOrder: string[] }> => patchSettings({ machinePlatformOrder: order });

/** Partial default issue filter (#3017), merged onto the stored value server-side. */
export const putIssueFilter = (
  issueFilter: Partial<IssueFilterSettings>,
): Promise<{ issueFilter: IssueFilterSettings }> => patchSettings({ issueFilter });

/** The operator's House Stack (#3108); the server validates and normalizes it. */
export const putHouseStack = (houseStack: HouseStack): Promise<{ houseStack: HouseStack }> =>
  patchSettings({ houseStack });

/** Resolve the saved House Stack against the registries. A 502 carries per-package errors. */
export async function resolveHouseStack(): Promise<HouseStackResolution> {
  const r = await fetch("/api/house-stack/resolve");
  if (r.ok || r.status === 502) return r.json();
  throw await failed(r, "resolve house stack");
}

/** A refused connection keeps the server's machine codes so the form can say what to fix. */
export type ConnectMachineResult =
  { ok: true; instance: RemoteInstance } | { ok: false; error: string; reason: string | null };

export async function connectRemoteInstance(body: {
  url: string;
  token: string;
  label?: string;
}): Promise<ConnectMachineResult> {
  const r = await fetch("/api/remote-instances", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  const data = (await r.json().catch(() => null)) as {
    instance?: RemoteInstance;
    error?: string;
    reason?: string | null;
  } | null;
  if (r.ok && data?.instance) return { ok: true, instance: data.instance };
  return { ok: false, error: data?.error ?? `http_${r.status}`, reason: data?.reason ?? null };
}

export async function renameRemoteInstance(
  id: string,
  label: string | null,
): Promise<RemoteInstance> {
  const r = await fetch(`/api/remote-instances/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: JSON_HEADERS,
    body: JSON.stringify({ label }),
  });
  if (!r.ok) throw await failed(r, "rename machine");
  return ((await r.json()) as { instance: RemoteInstance }).instance;
}

export async function checkRemoteInstance(id: string): Promise<RemoteInstance> {
  const r = await fetch(`/api/remote-instances/${encodeURIComponent(id)}/check`, {
    method: "POST",
  });
  if (!r.ok) throw await failed(r, "check machine");
  return ((await r.json()) as { instance: RemoteInstance }).instance;
}

export async function removeRemoteInstance(id: string): Promise<void> {
  const r = await fetch(`/api/remote-instances/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!r.ok) throw await failed(r, "remove machine");
}

/** Tasks for connected machines that are not settled: unconfirmed (#2774), waiting here for their
 *  machine or held there (#2775). */
export const listRemoteDispatches = async (): Promise<RemoteDispatch[]> =>
  (await getJson<{ dispatches: RemoteDispatch[] }>("/api/remote-dispatches", "remote dispatches"))
    .dispatches;

/** The epics connected machines' drains lead, each with its machine. */
export const listRemoteEpics = async (): Promise<RemoteEpic[]> =>
  (await getJson<{ epics: RemoteEpic[] }>("/api/remote-epics", "remote epics")).epics;

/** Cancel an unconfirmed task: `canceled` once its machine confirms, `canceling` while the cancel
 *  waits for the machine to answer. A dispatch that can no longer be canceled throws an ApiError
 *  (`remote_dispatch_not_cancelable`). */
export async function cancelRemoteDispatch(id: string): Promise<RemoteDispatch> {
  const r = await fetch(`/api/remote-dispatches/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!r.ok) throw await failed(r, "cancel task");
  return r.json();
}

/** Run a task that waits for its machine on another one now (#2775) — a connected machine or this
 *  one. Answered like a create: the session, a hold, or a wait for the new machine. A machine that
 *  does not fit throws like a refused create ({@link PlacementRefusedError} for a missing
 *  capability, an ApiError with its code otherwise). */
export async function redirectRemoteDispatch(
  id: string,
  instanceId: string,
): Promise<Session | HeldResult> {
  const r = await fetch(`/api/remote-dispatches/${encodeURIComponent(id)}/redirect`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ target: { instanceId } }),
  });
  if (!r.ok) throw await createRefusal(r);
  return r.json();
}

// ── push administration (#2696) ────────────────────────────────────────────
// Settings → Notifications. Like the access tokens, every route needs the session cookie; a
// bearer token is refused with 403.

export async function getApnsConfig(): Promise<ApnsStatus> {
  const r = await fetch("/api/push/apns/config");
  if (!r.ok) throw await failed(r, "push config");
  return r.json();
}

/** Store APNs credentials. A refusal the operator can fix (409 env-locked, 422 invalid) comes
 *  back as a value naming the field, not as a throw. */
export async function putApnsConfig(
  body: Partial<Record<ApnsField, string>>,
): Promise<ApnsStatus | ApnsConfigError> {
  const r = await fetch("/api/push/apns/config", {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  if (r.status === 409 || r.status === 422) return (await r.json()) as ApnsConfigError;
  if (!r.ok) throw await failed(r, "save push config");
  return r.json();
}

export async function deleteApnsConfig(): Promise<ApnsStatus> {
  const r = await fetch("/api/push/apns/config", { method: "DELETE" });
  if (!r.ok) throw await failed(r, "remove push config");
  return r.json();
}

// ── decision-model connection (#3071) ──────────────────────────────────────
// Settings → Decision model. Session cookie only, like push administration.

export async function getJudgeConnection(): Promise<JudgeConnectionStatus> {
  const r = await fetch("/api/judge/connection");
  if (!r.ok) throw await failed(r, "decision model");
  return r.json();
}

/** Store the JEV key (verified first) and/or model, base URL, timeout. A refusal the operator can
 *  act on (409 env-locked, 422 invalid or rejected, 502 unreachable) comes back as a value naming
 *  the field, not as a throw. */
export async function putJudgeConnection(body: {
  key?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
}): Promise<JudgeConnectionStatus | JudgeConnectionError> {
  const r = await fetch("/api/judge/connection", {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  if (r.status === 409 || r.status === 422 || r.status === 502) {
    return (await r.json()) as JudgeConnectionError;
  }
  if (!r.ok) throw await failed(r, "save decision model");
  return r.json();
}

export async function deleteJudgeConnection(): Promise<JudgeConnectionStatus> {
  const r = await fetch("/api/judge/connection", { method: "DELETE" });
  if (!r.ok) throw await failed(r, "remove decision-model key");
  return r.json();
}

/** Re-check the key in force. A rejected key is a normal answer (`lastVerify.result`). */
export async function verifyJudgeConnection(): Promise<JudgeConnectionStatus> {
  const r = await fetch("/api/judge/connection/verify", { method: "POST" });
  if (!r.ok) throw await failed(r, "check decision-model key");
  return r.json();
}

// ── Entire hosts (#4763) ───────────────────────────────────────────────────
// Settings → Workspace. Session cookie only. A refusal the operator can act on comes back as a
// value with its `error` code; anything else throws.

async function entireRequest<T>(
  method: string,
  path: string,
  body?: object,
): Promise<T | EntireError> {
  const r = await fetch(path, {
    method,
    ...(body ? { headers: JSON_HEADERS, body: JSON.stringify(body) } : {}),
  });
  if (r.ok) return r.json();
  if ([404, 409, 422, 500, 502].includes(r.status)) {
    const refusal = (await r.json().catch(() => null)) as EntireError | null;
    if (refusal?.error && /^[a-z_]+$/.test(refusal.error)) return refusal;
  }
  throw apiError(r.status, null, `entire settings failed: ${r.status}`);
}

export const getEntireStatus = () => entireRequest<EntireStatus>("GET", "/api/entire/connections");

/** Log in with the secret and list the repos it reaches. Stores nothing. */
export const testEntireConnection = (body: { host: string; secret: string }) =>
  entireRequest<EntireTestResult>("POST", "/api/entire/connections/test", body);

/** Test the secret again on the server, then store it. `validDays`: the lifetime it was made with. */
export const putEntireConnection = (body: { host: string; secret: string; validDays: number }) =>
  entireRequest<EntireStatus>("PUT", "/api/entire/connections", body);

export const deleteEntireConnection = (host: string) =>
  entireRequest<EntireDisconnected>(
    "DELETE",
    `/api/entire/connections/${encodeURIComponent(host)}`,
  );

/** Add the include line to the operator's global git config; does nothing when it is there. */
export const addEntireGitInclude = () =>
  entireRequest<EntireStatus>("POST", "/api/entire/git-include");

export async function listPushDevices(): Promise<{ devices: PushDevice[] }> {
  const r = await fetch("/api/push/devices");
  if (!r.ok) throw await failed(r, "push devices");
  return r.json();
}

export async function updatePushDevice(
  id: string,
  categories: PushDevice["categories"],
): Promise<PushDevice> {
  const r = await fetch(`/api/push/devices/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: JSON_HEADERS,
    body: JSON.stringify({ categories }),
  });
  if (!r.ok) throw await failed(r, "update push device");
  return r.json();
}

export async function deletePushDevice(id: string): Promise<void> {
  const r = await fetch(`/api/push/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!r.ok) throw await failed(r, "remove push device");
}

/** Send one test push to a device, past presence, cooldown and categories. */
export const testPushDevice = (id: string): Promise<PushTestResult> =>
  postJson(`/api/push/devices/${encodeURIComponent(id)}/test`, {}, "test push");

// Force-resume every currently-stranded session ("revive all"). Returns per-batch counts.
export async function reviveStranded(): Promise<{ revived: number; failed: number }> {
  const r = await fetch("/api/revive-stranded", { method: "POST" });
  if (!r.ok) throw await failed(r, "revive stranded");
  return r.json();
}

// Persist the global PR review-cycles cap (max PR-critic auto-address rounds). The
// server clamps the value into its valid range and returns the stored value.
export const putPrReviewCyclesCap = (cap: number): Promise<{ prReviewCyclesCap: number }> =>
  patchSettings({ prReviewCyclesCap: cap });

// Persist the warm window (#2837): days without activity before a repo turns cold. The server
// clamps to 0–30 (0 = every repo polled) and returns the stored value.
export const putWarmRepoDays = (days: number): Promise<{ warmRepoDays: number }> =>
  patchSettings({ warmRepoDays: days });

// Persist the global plan review-cycles cap (max plan-gate revise rounds). The
// server clamps the value into its valid range and returns the stored value.
export const putPlanReviewCyclesCap = (cap: number): Promise<{ planReviewCyclesCap: number }> =>
  patchSettings({ planReviewCyclesCap: cap });

// Persist the operator's configured default model (drives the New Task picker
// preselect and autonomous drain/autopilot auto-spawns).
export const putDefaultModel = (model: string): Promise<{ defaultModel: string }> =>
  patchSettings<{ defaultModel: string }>({ defaultModel: model });

export const putDefaultCodexModel = (model: string): Promise<{ defaultCodexModel: string }> =>
  patchSettings<{ defaultCodexModel: string }>({ defaultCodexModel: model });

export function getCodexSpeedOptions(id?: string): Promise<CodexSpeedOptions> {
  return getJson(
    id ? `/api/sessions/${encodeURIComponent(id)}/codex-speed` : "/api/settings/codex-speed",
    "Codex speed",
  );
}

export const putDefaultCodexSpeed = (speed: Exclude<CodexSpeed, "standard">) =>
  patchSettings<{ defaultCodexSpeed: typeof speed }>({ defaultCodexSpeed: speed }, "PATCH");

export async function putSessionCodexSpeed(id: string, speed: CodexSpeed): Promise<Session> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/codex-speed`, {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify({ speed }),
  });
  if (!response.ok) throw await failed(response, "Codex speed");
  return response.json();
}

/** Whether the built-in tool trim denies Claude's Artifact tool to this session (#4293). */
export function getSessionArtifact(id: string): Promise<{ trimmed: boolean }> {
  return getJson(`/api/sessions/${encodeURIComponent(id)}/artifact`, "Artifact");
}

/** "Enable Artifact for this session" (#4293): `restarted` when Claude was resumed in the same
 *  session to pick the tool up. Throws an {@link ApiError}; code `resume-refused` means the opt-in
 *  is saved but applies only at the session's next resume. */
export async function enableSessionArtifact(
  id: string,
): Promise<{ session: Session; restarted: boolean }> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/artifact`, {
    method: "POST",
  });
  if (!response.ok) throw await failed(response, "Artifact");
  return response.json();
}

export const putDefaultEffort = (effort: string): Promise<{ defaultEffort: string }> =>
  patchSettings<{ defaultEffort: string }>({ defaultEffort: effort });

// Global default execution effort for plan-gated sessions ("default" = same as planning, #3434).
export const putDefaultExecutionEffort = (
  effort: string,
): Promise<{ defaultExecutionEffort: string }> =>
  patchSettings<{ defaultExecutionEffort: string }>({ defaultExecutionEffort: effort });

// Per-engine default effort ("inherit" follows the global default effort).
export type EngineEffortKey = "defaultClaudeEffort" | "defaultCodexEffort";
export const putEngineEffort = (
  key: EngineEffortKey,
  effort: string,
): Promise<Partial<Record<EngineEffortKey, string>>> =>
  patchSettings<Partial<Record<EngineEffortKey, string>>>({ [key]: effort });

// Persist the language spawned agents use to talk to the operator ("en" | "de").
export const putOperatorLanguage = (lang: string): Promise<{ operatorLanguage: string }> =>
  patchSettings<{ operatorLanguage: string }>({ operatorLanguage: lang });

/** Settings → Assistant: change one or more levels; the answer is the whole merged set. */
export const putAssistantPermissions = (
  patch: Partial<AssistantPermissions>,
): Promise<{ assistantPermissions: AssistantPermissions }> =>
  patchSettings<{ assistantPermissions: AssistantPermissions }>({ assistantPermissions: patch });

export const putDefaultAgentProvider = (
  provider: AgentProvider,
): Promise<{ defaultAgentProvider: AgentProvider }> =>
  patchSettings<{ defaultAgentProvider: AgentProvider }>({ defaultAgentProvider: provider });

// The per-role ENVIRONMENT settings the Settings UI can override: `<role>Cli`
// ("inherit" | "claude" | "codex"), `<role>Model` ("default" | <alias>), and `<role>Effort`.
// The server validates + persists each independently and echoes the stored value under the same key.
export type RoleBase = "critic" | "planner" | "recap" | "docAgent" | "namer" | "autopilot";
export type RoleCliKey = `${RoleBase}Cli`;
export type RoleModelKey = `${RoleBase}Model`;
export type RoleEffortKey = `${RoleBase}Effort`;

// Persist a single per-role CLI setting. The server echoes the stored value under the same key.
export const putRoleCli = (
  key: RoleCliKey,
  cli: string,
): Promise<Partial<Record<RoleCliKey, string>>> => patchSettings({ [key]: cli });

// Persist a single per-role model setting. The server echoes the stored value under the same key.
export const putRoleModel = (
  key: RoleModelKey,
  model: string,
): Promise<Partial<Record<RoleModelKey, string>>> => patchSettings({ [key]: model });

// Persist a single per-role effort setting. The server echoes the stored value under the same key.
export const putRoleEffort = (
  key: RoleEffortKey,
  effort: string,
): Promise<Partial<Record<RoleEffortKey, string>>> => patchSettings({ [key]: effort });

// Switch how spawned agents authenticate (subscription OAuth vs. metered API key).
export const putAuthMode = (mode: string): Promise<{ authMode: string; hasApiKey: boolean }> =>
  patchSettings({ authMode: mode });

// Set (or clear, with null) the Anthropic API key. The server stores only the path
// to a helper it writes; the raw key never round-trips back to the client.
export const putAnthropicApiKey = (key: string | null): Promise<{ hasApiKey: boolean }> =>
  patchSettings({ anthropicApiKey: key });

// Probe whether the stored API key actually authenticates a spawned agent. The server
// runs a short, throwaway claude auth check and returns only the verdict — never the key.
// `reason` codes a known failure (not-authenticated/timeout/not-configured/…); `detail`
// (present on not-authenticated) is a verbatim claude auth-error string surfaced as data.
export const verifyApiKey = (): Promise<{ ok: boolean; reason?: string; detail?: string }> =>
  postJson("/api/settings/verify-key", {}, "verify-key");

// Persist the account-wide extra-credit (paid overage) spend ceiling. Auto-drain/autopilot
// pauses when measured spend strictly exceeds it; 0 = pause on any spend. The server
// validates a non-negative number and returns the stored value.
export const putExtraCreditsDrainCeiling = (
  ceiling: number,
): Promise<{ extraCreditsDrainCeiling: number }> =>
  patchSettings({ extraCreditsDrainCeiling: ceiling });

export async function listDirs(path?: string): Promise<DirListing> {
  const q = path ? `?path=${encodeURIComponent(path)}` : "";
  const r = await fetch(`/api/fs/dirs${q}`);
  if (!r.ok) throw await failed(r, "dirs");
  return r.json();
}

/** List one directory of a session's read-only scratchpad subtree (#1164). `path` is relative
 *  to the scratchpad root ("" / undefined = root). */
export async function getScratchpadListing(id: string, path?: string): Promise<ScratchListing> {
  const q = path ? `?path=${encodeURIComponent(path)}` : "";
  const r = await fetch(`/api/sessions/${id}/scratchpad${q}`);
  if (!r.ok) throw await failed(r, "scratchpad");
  return r.json();
}

/** Absolute host path of a session's scratchpad root (task-id menu's "Copy scratchpad path"). */
export async function getSessionScratchpadRoot(id: string): Promise<string> {
  const r = await fetch(`/api/sessions/${id}/scratchpad/root`);
  if (!r.ok) throw await failed(r, "scratchpad");
  return ((await r.json()) as { path: string }).path;
}

/** Same-origin download URL for one scratchpad file (#1164). Used as a plain `<a href download>`
 *  target — the operator's HttpOnly auth cookie rides the GET automatically. */
export function scratchpadDownloadUrl(id: string, path: string): string {
  return `/api/sessions/${id}/scratchpad/download?path=${encodeURIComponent(path)}`;
}

/** Where a host path an agent linked lives in the session's Files tab (#3997); null when it is
 *  outside the scratchpad and worktree. */
export async function locateSessionFile(id: string, path: string): Promise<FileTarget | null> {
  const r = await fetch(`/api/sessions/${id}/files/locate?path=${encodeURIComponent(path)}`);
  if (r.status === 404) return null;
  if (!r.ok) throw await failed(r, "file locate");
  return r.json();
}

/** The text of a host file the session reported outside its roots (#4017); null when the server
 *  refuses it (gone, changed, too large, not text, or not permitted). */
export async function getHostFile(id: string, path: string): Promise<HostFileText | null> {
  const r = await fetch(`/api/sessions/${id}/files/host?path=${encodeURIComponent(path)}`);
  if (r.status === 404) return null;
  if (!r.ok) throw await failed(r, "host file");
  return r.json();
}

/** List one directory of a session's read-only worktree subtree. `path` is relative to the
 *  worktree root ("" / undefined = root). `.git` is hidden server-side. */
export async function getWorktreeListing(id: string, path?: string): Promise<ScratchListing> {
  const q = path ? `?path=${encodeURIComponent(path)}` : "";
  const r = await fetch(`/api/sessions/${id}/worktree${q}`);
  if (!r.ok) throw await failed(r, "worktree");
  return r.json();
}

/** Same-origin download URL for one worktree file. Used as a plain `<a href download>` target. */
export function worktreeDownloadUrl(id: string, path: string): string {
  return `/api/sessions/${id}/worktree/download?path=${encodeURIComponent(path)}`;
}

/** Bound when the mirrored view opens. Never infer the owner from a later selection. */
export interface PlanOwner {
  host: string;
  invalidate: (reason: "owner" | "unavailable") => void;
}

async function planRequest(owner: PlanOwner | undefined, url: string, init?: RequestInit) {
  if (!owner) return init ? fetch(url, init) : fetch(url);
  const headers = new Headers(init?.headers);
  headers.set("X-Shepherd-Expected-Host", owner.host);
  try {
    const response = await fetch(url, { ...init, headers });
    if (response.status === 409) {
      const body = await response
        .clone()
        .json()
        .catch(() => null);
      if (body?.code === "remote_owner_changed" || body?.code === "remote_ambiguous")
        owner.invalidate("owner");
    } else if (response.status >= 500 && init?.method) owner.invalidate("unavailable");
    return response;
  } catch (error) {
    if (init?.method) owner.invalidate("unavailable");
    throw error;
  }
}

/** The live plan file and its hash; null when none is written yet. A gate's stored snapshot remains
 *  what was reviewed. */
export async function getSessionPlan(id: string, owner?: PlanOwner): Promise<PlanSnapshot | null> {
  const response = await planRequest(owner, `/api/sessions/${encodeURIComponent(id)}/plan`);
  if (response.ok) return response.json();
  const error = await failed(response, "session plan");
  if (response.status === 404 && error instanceof ApiError && error.code === "no_plan") return null;
  throw error;
}

/** Upload one arbitrary file into a session's scratchpad dir (#1258). Returns the root-relative path.
 *  Throws an ApiError so callers can branch on status (e.g. 413 = too large, max 250 MB). */
export async function uploadScratchpadFile(
  id: string,
  file: File,
  dirPath?: string,
): Promise<string> {
  const fd = new FormData();
  fd.append("file", file);
  const q = dirPath ? `?path=${encodeURIComponent(dirPath)}` : "";
  const r = await fetch(`/api/sessions/${id}/scratchpad/upload${q}`, { method: "POST", body: fd });
  if (!r.ok) {
    const body = (await r.json().catch(() => null)) as { error?: string } | null;
    // No `code` to attach here, so `base` (already an ApiError, or a PreviewBlockedError) is exactly
    // what a re-wrap would produce.
    throw apiError(r.status, body, `upload failed: ${r.status}`);
  }
  return (await r.json()).path as string;
}

export interface BranchList {
  branches: string[];
  current: string | null;
  /** Repo default branch (`origin/HEAD`); null when unset. */
  default: string | null;
}

export async function listBranches(repoPath: string): Promise<BranchList> {
  const r = await fetch(`/api/branches?repo=${encodeURIComponent(repoPath)}`);
  if (!r.ok) throw await failed(r, "branches");
  return r.json();
}

/**
 * The base branch a new task should default to: the repo default branch (origin/HEAD),
 * falling back to the current checkout, then the most-recent branch, then "main".
 * Single source for every New Task / quick-launch / merge-train spawn site.
 */
export function pickBaseBranch(b: BranchList | null | undefined): string {
  return b?.default ?? b?.current ?? b?.branches?.[0] ?? "main";
}

export async function branchStatus(
  repoPath: string,
  branch: string,
): Promise<{
  behind: number;
  ahead: number;
  diverged: boolean;
  hasUpstream: boolean;
  localExists: boolean;
}> {
  const r = await fetch(
    `/api/branch-status?repo=${encodeURIComponent(repoPath)}&branch=${encodeURIComponent(branch)}`,
  );
  if (!r.ok) throw await failed(r, "branch status");
  return r.json();
}

export async function initEmptyCommit(
  repoPath: string,
  branch: string,
): Promise<{ branch: string }> {
  const r = await fetch("/api/repos/init-empty-commit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: repoPath, branch }),
  });
  if (!r.ok) throw await failed(r, "init empty commit");
  return r.json();
}

export async function getTodo(repoPath: string): Promise<{ exists: boolean; content: string }> {
  const r = await fetch(`/api/todo?repo=${encodeURIComponent(repoPath)}`);
  if (!r.ok) throw await failed(r, "todo get");
  return r.json();
}

export async function putTodo(repoPath: string, content: string): Promise<void> {
  const r = await fetch(`/api/todo?repo=${encodeURIComponent(repoPath)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content }),
  });
  if (!r.ok) throw await failed(r, "todo put");
}

export async function getSessionUsage(id: string): Promise<SessionUsage> {
  const r = await fetch(`/api/sessions/${id}/usage`);
  if (!r.ok) throw await failed(r, "usage");
  return r.json();
}

/** The session's newest `limit` transcript text messages, the operator's own included. */
export async function getSessionMessages(
  id: string,
  limit: number,
  opts: { tools?: boolean } = {},
): Promise<SessionMessages> {
  const tools = opts.tools ? "&includeTools=1" : "";
  const r = await fetch(`/api/sessions/${id}/messages?limit=${limit}&includeUser=1${tools}`);
  if (!r.ok) throw await failed(r, "messages");
  return r.json();
}

/** Who typed into the session and when — Shepherd's steers vs the operator, kinds only. */
export async function getSteerLog(id: string): Promise<SteerLogEntry[]> {
  const r = await fetch(`/api/sessions/${id}/steer-log`);
  if (!r.ok) throw await failed(r, "steer-log");
  return r.json();
}

export async function getDiff(id: string): Promise<DiffResult> {
  const r = await fetch(`/api/sessions/${id}/diff`);
  if (!r.ok) throw await failed(r, "diff");
  return r.json();
}

/** Per-line Diff-tab annotations (#1699). Best-effort chrome — the caller fetches it on diff-load
 *  + manual refresh (NOT on the 15s poll) and tolerates failure (renders the diff without notes).
 *  The server already degrades to `{ notes: [] }` on any internal error. */
export async function getDiffAnnotations(id: string): Promise<DiffAnnotationsResult> {
  const r = await fetch(`/api/sessions/${id}/diff/annotations`);
  if (!r.ok) throw await failed(r, "diff annotations");
  return r.json();
}

export async function getUsageLimits(): Promise<UsageLimitsResponse> {
  const r = await fetch("/api/usage/limits");
  if (!r.ok) throw await failed(r, "limits");
  return r.json();
}

export async function getHeavySlot(): Promise<HeavySlotSnapshot> {
  const r = await fetch("/api/heavy-slot");
  if (!r.ok) throw await failed(r, "heavy slot");
  return r.json();
}

/** Manually free the slot a session holds. */
export async function releaseHeavySlot(sessionId: string): Promise<void> {
  const r = await fetch("/api/heavy-slot/release", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId }),
  });
  if (!r.ok) throw await failed(r, "release heavy slot");
}

export async function getUsageBreakdown(range: UsageRange): Promise<UsageBreakdown> {
  const r = await fetch(`/api/usage/breakdown?range=${range}`);
  if (!r.ok) throw await failed(r, "breakdown");
  return r.json();
}

/** Recent recorded spawn-prompt breakdowns, newest first (issue #1999). */
export async function getPromptBudgets(): Promise<PromptBudgetRecord[]> {
  const r = await fetch("/api/prompt-budget");
  if (!r.ok) throw await failed(r, "prompt budget");
  const body = (await r.json()) as { records?: PromptBudgetRecord[] };
  return body.records ?? [];
}

/** Delivery metrics for a window (#2151 R1) — the Delivery lens's data. */
export async function getDeliveryMetrics(range: UsageRange): Promise<DeliveryMetrics> {
  const r = await fetch(`/api/usage/delivery?range=${range}`);
  if (!r.ok) throw await failed(r, "delivery");
  return r.json();
}

/** One year of aggregates for Shepherd Wrapped. `year` goes out as typed: the server rejects a bad one. */
export async function getWrapped(year: string): Promise<Wrapped> {
  const r = await fetch(`/api/wrapped?year=${encodeURIComponent(year)}`);
  if (!r.ok) throw await failed(r, "wrapped");
  return r.json();
}

/** The latest stored steering report and whether a run is in flight (#4175). */
export async function getSteeringReport(): Promise<SteeringReportSnapshot> {
  const r = await fetch("/api/steering/report");
  if (!r.ok) throw await failed(r, "steering report");
  return r.json();
}

/** Start a steering-report run. A 409 means one is already in flight — the same outcome for the
 *  caller (a run is going), so it resolves rather than throws. The result lands via the
 *  `steering:report` WS event. */
export async function runSteeringReport(): Promise<{ running: true }> {
  const r = await fetch("/api/steering/report/run", { method: "POST" });
  if (r.ok || r.status === 409) return { running: true };
  throw await failed(r, "steering report run");
}

/** The operator opened the steering report: clear the weekly digest's unread flag (#4176). */
export async function markSteeringReportSeen(): Promise<void> {
  const r = await fetch("/api/steering/report/seen", { method: "POST" });
  if (!r.ok) throw await failed(r, "steering report seen");
}

/** Whether backups may hold older daily stats, the run in flight and the last finished one. */
export async function getStatsImport(): Promise<StatsImportSnapshot> {
  const r = await fetch("/api/stats-import");
  if (!r.ok) throw await failed(r, "stats import");
  return r.json();
}

/** Start the dry run. A 409 means a run is already in flight, which is followed the same way. */
export async function previewStatsImport(): Promise<void> {
  const r = await fetch("/api/stats-import/preview", { method: "POST" });
  if (!r.ok && r.status !== 409) throw await failed(r, "stats import preview");
}

/** Import what the preview showed. `repos`: each asked repo's new path, or null when deleted. */
export async function runStatsImport(
  previewId: string,
  repos: Record<string, string | null>,
): Promise<void> {
  const r = await fetch("/api/stats-import/import", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ previewId, repos }),
  });
  if (!r.ok) throw await failed(r, "stats import");
}

/** The latest stored stuck report and whether a run is in flight (#4600). */
export async function getStuckReport(): Promise<StuckReportSnapshot> {
  const r = await fetch("/api/stuck/report");
  if (!r.ok) throw await failed(r, "stuck report");
  return r.json();
}

/** Start a stuck-report run. A 409 means one is already in flight, which resolves like a start;
 *  the result lands via the `stuck:report` WS event. */
export async function runStuckReport(): Promise<{ running: true }> {
  const r = await fetch("/api/stuck/report/run", { method: "POST" });
  if (r.ok || r.status === 409) return { running: true };
  throw await failed(r, "stuck report run");
}

export async function getUsageTimeline(range: UsageRange): Promise<UsageTimeline> {
  const r = await fetch(`/api/usage/timeline?range=${range}`);
  if (!r.ok) throw await failed(r, "timeline");
  return r.json();
}

export async function redeemCodexReset(
  requestId: string,
): Promise<import("./types").CodexResetStatus> {
  const r = await fetch("/api/usage/codex/reset", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId }),
  });
  if (!r.ok) throw await failed(r, "codex-reset");
  return r.json();
}

export async function setCodexResetAutomation(
  enabled: boolean,
): Promise<import("./types").CodexResetStatus> {
  const r = await fetch("/api/usage/codex/automation", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!r.ok) throw await failed(r, "codex-reset-automation");
  return r.json();
}

export async function refreshUsage(): Promise<UsageLimits> {
  const r = await fetch("/api/usage/refresh", { method: "POST" });
  if (!r.ok) throw await failed(r, "refresh");
  return r.json();
}

export async function getGithubRateLimit(): Promise<GithubRateLimit> {
  const r = await fetch("/api/usage/github");
  if (!r.ok) throw await failed(r, "github");
  return r.json();
}

export async function getGithubActionsBilling(): Promise<GithubActionsBilling> {
  const r = await fetch("/api/usage/github-actions");
  if (!r.ok) throw await failed(r, "github-actions");
  return r.json();
}

/** Steer a session. Resolves once the text was delivered, with the plan gate's `hold` on the
 *  session (#4311): null when nothing keeps it from executing, or when an older server sent none.
 *  `resume` asks the server to resume a stopped session that has a conversation first. `lasting`
 *  keeps the steer as a lasting constraint (#4590); refusals throw an {@link ApiError} with code
 *  `lasting_too_long` or `lasting_full`. */
export async function replySession(
  id: string,
  text: string,
  opts?: { resume?: boolean; owner?: PlanOwner; lasting?: boolean },
): Promise<{ hold: ExecutionHold | null }> {
  const r = await planRequest(opts?.owner, `/api/sessions/${id}/reply`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      text,
      ...(opts?.resume ? { resume: true } : {}),
      ...(opts?.lasting ? { lasting: true } : {}),
    }),
  });
  if (!r.ok) throw await failed(r, "reply");
  const body = (await r.json().catch(() => null)) as { hold?: ExecutionHold | null } | null;
  return { hold: body?.hold ?? null };
}

/** Interrupt ONE session: a lone ESC to its pane, nothing else (#1993). No body — the
 *  id IS the target. The server answers 404 for an unknown id or a dead/unlisted pane,
 *  which is a NORMAL outcome here (the caller's card can be a tick stale), so callers
 *  must catch and surface it as a toast rather than let it crash. */
export async function interruptSession(id: string): Promise<void> {
  const r = await fetch(`/api/sessions/${id}/interrupt`, { method: "POST" });
  if (!r.ok) throw await failed(r, "interrupt");
}

/** Make the session's on-demand Postgres clone its repo's template (#4240). Throws an
 *  {@link ApiError}; `code` is `no-database`, `disabled`, `docker`, `start-failed` or `failed`. */
export async function promoteSessionPostgres(id: string): Promise<{ template: string }> {
  const r = await fetch(`/api/sessions/${id}/postgres/promote`, { method: "POST" });
  if (!r.ok) throw await failed(r, "postgres promote");
  return (await r.json()) as { template: string };
}

/** Re-run an overdue job of the session's open PR (#2863): the server cancels its run, waits for
 *  it to finish and re-runs the failed jobs in the background. Throws an {@link ApiError}; status
 *  400 means the forge can't restart this run. */
export async function restartCiJob(id: string, job: string): Promise<void> {
  const r = await fetch(`/api/sessions/${id}/ci/restart`, JSON_POST({ job }));
  if (!r.ok) throw await failed(r, "ci restart");
}

/** A next-prompt recommendation: the suggested prompt, or a stable error code the
 *  RecommendDialog maps to a localized message. Never throws — the dialog needs a
 *  distinct error state, not a crash. */
export type RecommendResult = { prompt: string } | { error: string };

/**
 * Ask the server to analyze a session's recent terminal history via a transient second
 * agent (claude `opus` / codex `gpt-5.5`) and return a recommended next prompt. Long-running
 * (the analysis spawns a real agent), so callers must show a loading state.
 */
export async function recommendPrompt(
  id: string,
  provider: AgentProvider,
  model: string,
): Promise<RecommendResult> {
  const r = await fetch(`/api/sessions/${id}/recommend-prompt`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ provider, model }),
  });
  const data = (await r.json().catch(() => null)) as {
    prompt?: unknown;
    error?: unknown;
  } | null;
  if (r.ok && data && typeof data.prompt === "string") return { prompt: data.prompt };
  return { error: data && typeof data.error === "string" ? data.error : "timeout" };
}

/** A shaped round, or a stable error slug the New Task card maps to a localized message.
 *  Never throws — the card needs a distinct error state, not a crash. */
export type ShapeResult = { round: ShapeRound } | { error: string };

/**
 * Run the New Task "shape this" round: a transient agent reads the rough prompt plus the repo and
 * returns a draft brief + clarifying questions. Long-running (it spawns a real agent), so callers
 * must show a loading state. No session is created — this runs before anything is spawned.
 */
export async function shapeTask(
  repoPath: string,
  prompt: string,
  provider: AgentProvider,
  /** `null` = let the spawn default apply. Callers must map the picker's literal "default" here. */
  model: string | null,
): Promise<ShapeResult> {
  const r = await fetch("/api/shape", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ repoPath, prompt, provider, model }),
  });
  const data = (await r.json().catch(() => null)) as
    (Partial<ShapeRound> & { error?: unknown }) | null;
  if (r.ok && data?.draft && data.block) {
    const { draft, block, verdict } = data;
    return { round: verdict ? { draft, block, verdict } : { draft, block } };
  }
  return { error: data && typeof data.error === "string" ? data.error : "timeout" };
}

/** The passive New Task coaching hint (#4177): "prescribing" when the judge reads the typed prompt
 *  as naming a fix before the problem, else null. Every failure is null — the hint is optional. */
export async function promptHint(
  prompt: string,
  signal?: AbortSignal,
): Promise<"prescribing" | null> {
  try {
    const r = await fetch("/api/shape/hint", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ prompt }),
      signal,
    });
    const data = (await r.json().catch(() => null)) as { hint?: unknown } | null;
    return r.ok && data?.hint === "prescribing" ? "prescribing" : null;
  } catch {
    return null;
  }
}

/** Compose the answered round into the intent-shaped brief that replaces the rough prompt. Pure
 *  server-side composition (one definition shared with the readiness issue template), so this is a
 *  cheap round-trip, not a second agent run. Returns null when composition fails. */
export async function composeTaskBrief(
  round: ShapeRound,
  answers: RawAnswer[],
): Promise<string | null> {
  const r = await fetch("/api/shape/brief", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ draft: round.draft, block: round.block, answers }),
  });
  const data = (await r.json().catch(() => null)) as { brief?: unknown } | null;
  return r.ok && data && typeof data.brief === "string" ? data.brief : null;
}

export function isMissingTranscriptError(error: unknown): boolean {
  return error instanceof ApiError && error.code === "transcript-missing";
}

/** Translate the stable resume refusal and point to the existing fresh-agent action. */
export function resumeFailureMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.code === "codex-standard-sandboxed")
    return m.codex_speed_sandboxed();
  if (error instanceof ApiError && error.code === "codex-standard-unavailable")
    return m.codex_speed_standard_refused();
  return isMissingTranscriptError(error)
    ? `${m.session_resume_transcript_missing()} ${m.session_resume_transcript_missing_next()}`
    : fallback;
}

/**
 * Bring a finished session back — re-spawns the provider's resume in its worktree.
 * `force` tears down a surviving husk shell first, for the case the provider exited but
 * its herdr tab is still alive (so the session lists as idle, not gone).
 */
export async function resumeSession(id: string, force = false): Promise<Session> {
  const init: RequestInit = { method: "POST" };
  if (force) {
    init.headers = JSON_HEADERS;
    init.body = JSON.stringify({ force: true });
  }
  const r = await fetch(`/api/sessions/${id}/resume`, init);
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `resume failed: ${r.status}`);
  }
  return r.json();
}

/**
 * Relaunch a task: spawn a fresh replacement carrying the original's prompt and
 * all per-task settings, then decommission the original. Returns the new session
 * plus `archived` (false when the new task spawned but the original's teardown
 * failed — surfaced so it isn't a silent success). On a non-ok response throws an
 * {@link ApiError} carrying the HTTP `status` and the server's stable `code`
 * (`in_progress` / `issue_unresolved`) so the caller can pick the right toast.
 */
export async function relaunchSession(
  id: string,
  overrides?: RelaunchOverrides,
): Promise<{ session: Session; archived: boolean }> {
  const init: RequestInit = { method: "POST" };
  // With overrides, POST a JSON body (server relaunches into the new repo/settings);
  // without, keep the bare POST so the quick-relaunch path is byte-for-byte unchanged.
  if (overrides) {
    init.headers = JSON_HEADERS;
    init.body = JSON.stringify(overrides);
  }
  const r = await fetch(`/api/sessions/${id}/relaunch`, init);
  if (r.ok) return r.json();
  const body = (await r.json().catch(() => null)) as { error?: string; code?: string } | null;
  // Keep the preview-origin 403 remap (and its translated message) consistent with
  // the rest of the API; for every other failure carry status + code to the caller.
  const base = apiError(r.status, body, `relaunch failed: ${r.status}`);
  if (isPreviewBlocked(base)) throw base;
  throw new ApiError(r.status, base.message, body?.code, serverAuthored(base));
}

export type HandoffMode = "resume" | "summarize";

/** Provider/model choice for variant, comparison, or in-place continuation actions. */
export interface VariantChoice {
  requestId?: string;
  agentProvider?: AgentProvider;
  model: string | null;
  effort?: string | null;
  handoffMode?: HandoffMode;
}

/** Continue the session with another agent CLI/model, keeping the same Shepherd session + worktree. */
export async function replaceSessionAgent(id: string, choice: VariantChoice): Promise<Session> {
  const requestId = replaceRequestId(id, choice);
  try {
    const { session } = await postJson<{ session: Session }>(
      `/api/sessions/${id}/replace`,
      { ...choice, requestId },
      "replace",
    );
    settleReplaceRequest(id, requestId);
    return session;
  } catch (error) {
    if (error instanceof ApiError) settleReplaceRequest(id, requestId);
    throw error;
  }
}

/** What moving a session to another machine came to: the moved session (it runs there), or the
 *  target holds it until it has room (`held`). `archived` = the original was archived. */
export interface SessionMoveResult {
  session?: Session;
  held?: boolean;
  archived: boolean;
}

/** "Continue with…" on another machine: the work moves there on the same branch, the original is
 *  archived. Errors carry the server's `code` (move_*, handoff_*, remote_*). */
export function moveSession(
  id: string,
  choice: VariantChoice & { target: { instanceId: string } },
): Promise<SessionMoveResult> {
  return postJson<SessionMoveResult>(`/api/sessions/${id}/move`, choice, "move");
}

/**
 * Start a parallel comparison VARIANT of a session: same task, different model/CLI. The original
 * stays alive; both are linked into one comparison experiment. Returns the new variant session.
 */
export async function startVariant(id: string, choice: VariantChoice): Promise<Session> {
  const { session } = await postJson<{ session: Session }>(
    `/api/sessions/${id}/variant`,
    choice,
    "variant",
  );
  return session;
}

/**
 * Start the read-only comparison session for an experiment: a fresh agent that reads every
 * variant's branch/diff/PR and writes a structured comparison. Returns the comparison session.
 */
export async function startComparison(
  experimentId: string,
  choice: VariantChoice,
): Promise<Session> {
  const { session } = await postJson<{ session: Session }>(
    `/api/experiments/${experimentId}/compare`,
    choice,
    "compare",
  );
  return session;
}

/**
 * Restore an archived session from the Done lens: re-creates the worktree on its
 * surviving branch and resumes the conversation. Returns the restored `Session` on
 * success. On a non-ok response throws an {@link ApiError} carrying the HTTP `status`
 * and the server's stable `code` so the caller can branch on the failure mode.
 */
export async function restoreSession(id: string): Promise<Session> {
  const r = await fetch(`/api/sessions/${id}/restore`, { method: "POST" });
  if (r.ok) return r.json();
  const body = (await r.json().catch(() => null)) as { error?: string; code?: string } | null;
  const base = apiError(r.status, body, `restore failed: ${r.status}`);
  if (isPreviewBlocked(base)) throw base; // else the 403 loses its PreviewBlockedError class
  throw new ApiError(r.status, base.message, body?.code, serverAuthored(base));
}

/**
 * Stage the original session's uploads for a relaunch-elsewhere so the composer
 * can seed them as removable chips. Returns the carried attachments (server path +
 * display name); throws a `failed` error on a non-2xx response.
 */
export async function stageRelaunchImages(
  id: string,
): Promise<{ path: string; name: string | null; nameRecorded: boolean }[]> {
  const r = await fetch(`/api/sessions/${id}/relaunch-uploads`, { method: "POST" });
  if (!r.ok) throw await failed(r, "relaunch-uploads");
  const body = (await r.json()) as {
    images?: { path: string; name: string | null; nameRecorded: boolean }[];
  };
  return body.images ?? [];
}

/** Toggle the operator "ready to merge" flag. Live state returns via the
 *  session:ready WS event, so callers fire-and-forget. */
export async function setReadyToMerge(id: string, ready: boolean): Promise<void> {
  const r = await fetch(`/api/sessions/${id}/ready`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ ready }),
  });
  if (!r.ok) throw await failed(r, "ready");
}

/** What a hide or its undo answers (#3877): the session's full list; the hide's stamp, or null. */
export type ArtifactsHiddenResult = {
  id: string;
  artifacts: SessionArtifact[];
  hiddenAt: number | null;
};

/** Hide the session's artifact row on every client (#3877). The list returns via
 *  `session:artifacts`; the answer's `hiddenAt` is what {@link undoArtifactsHide} names. */
export async function hideArtifacts(id: string): Promise<ArtifactsHiddenResult> {
  const r = await fetch(`/api/sessions/${id}/artifacts/hidden`, { method: "PUT" });
  if (!r.ok) throw await failed(r, "artifacts hide");
  return r.json();
}

/** Undo the hide stamped `hiddenAt` (#3877). Fails with an {@link ApiError} whose code is
 *  `hide_superseded` once a later hide overtook it. */
export async function undoArtifactsHide(
  id: string,
  hiddenAt: number,
): Promise<ArtifactsHiddenResult> {
  const r = await fetch(
    `/api/sessions/${id}/artifacts/hidden?hiddenAt=${encodeURIComponent(hiddenAt)}`,
    { method: "DELETE" },
  );
  if (!r.ok) throw await failed(r, "artifacts undo hide");
  return r.json();
}

/** Shelve / unshelve a session. Live state returns via the session:shelved WS event. */
export async function setShelved(id: string, shelved: boolean): Promise<void> {
  const r = await fetch(`/api/sessions/${id}/shelve`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ shelved }),
  });
  if (!r.ok) throw await failed(r, "shelve");
}

/** Open issues for one repo. Sends `fresh=1`: every caller is an operator opening or re-opening a
 *  view, which lets the server re-fingerprint the repo after a short gap (#2869). A timer-driven
 *  caller must not send it, or polling speeds up the fingerprint cadence. */
export async function listIssues(repoPath: string): Promise<{
  slug: string | null;
  webUrl: string | null;
  issues: Issue[];
  /** The operator's own login on the repo's forge, or null when it can't be
   *  resolved (offline/unauth/local forge). Drives the "mine & unassigned"
   *  filter (#824); null → fail open (show all). */
  viewer: string | null;
  /** Set when the forge listing threw (missing/un-authed CLI, network, or a
   *  rate-limited forge): the empty issues[] is a failure, not a genuine zero.
   *  Lets the UI distinguish "couldn't load" from "no open issues". */
  error?: string | null;
  /** True when the repo runs in lightweight (local-only) mode: the empty issues[]
   *  and null slug are DELIBERATE, not a missing upstream. Without it the UI blames
   *  GitHub for a mode the operator switched on in Shepherd. Optional to mirror
   *  `GitForge.isLightweight` — absent ⇒ falsy ⇒ not lightweight — so callers must
   *  test it as `=== true`. The server always sends an explicit boolean. */
  lightweight?: boolean;
  /** The repo's git host. Entire (#4758) has no issues Shepherd reads, so its empty list is by
   *  design. Absent from older servers. */
  forgeKind?: ForgeKind;
  /** The gh transports that ran and failed, in the order they ran — so the retry
   *  state can name the path that gave up instead of guessing at a rate limit.
   *  GitHub listings only, and only alongside `error`; absent everywhere else. */
  attempts?: IssueFetchAttempt[];
}> {
  const r = await fetch(`/api/issues?repo=${encodeURIComponent(repoPath)}&fresh=1`);
  if (!r.ok) throw await failed(r, "issues");
  return r.json();
}

/**
 * One issue, for the session card's hover preview. Null whenever the forge can't produce
 * it — a local repo, a host without single-issue reads, a deleted issue, an un-authed or
 * rate-limited `gh`. That is an EMPTY preview, not a failure: the card still has the
 * number and the title it recorded at launch, so callers render those and say the rest
 * couldn't be loaded. Only a non-2xx (a genuinely broken request) throws.
 */
export async function getIssue(repoPath: string, number: number): Promise<Issue | null> {
  const r = await fetch(`/api/issues/${number}?repo=${encodeURIComponent(repoPath)}`);
  if (!r.ok) throw await failed(r, "issue");
  // `issue` is absent rather than null on the demo router's permissive stub — treat both
  // as "nothing to show" instead of handing an undefined to the preview.
  const body = (await r.json()) as { issue?: Issue | null };
  return body.issue ?? null;
}

export async function getRepoWeb(repoPath: string): Promise<{
  slug: string | null;
  webUrl: string | null;
  kind: ForgeKind | null;
}> {
  const r = await fetch(`/api/repo-web?repo=${encodeURIComponent(repoPath)}`);
  if (!r.ok) throw await failed(r, "repo web");
  return r.json();
}

export async function listPullRequests(repoPath: string): Promise<{
  slug: string | null;
  webUrl: string | null;
  prs: PullRequest[];
  error?: "fetch_failed";
}> {
  const r = await fetch(`/api/prs?repo=${encodeURIComponent(repoPath)}`);
  if (!r.ok) throw await failed(r, "prs");
  return r.json();
}

/** Latest Actions run per workflow on a repo's default branch (any forge that
 *  supports Actions — GitHub + Gitea/Forgejo), with per-job breakdown where the
 *  forge exposes one. The caller gates UI on the capability flags:
 *  `supportsActions` (can list runs), `canRerun` / `canCancel` (REST controls). */
export async function listWorkflowRuns(repoPath: string): Promise<{
  slug: string | null;
  webUrl: string | null;
  kind: ForgeKind | null;
  runs: WorkflowRun[];
  supportsActions: boolean;
  canRerun: boolean;
  canCancel: boolean;
}> {
  const r = await fetch(`/api/actions?repo=${encodeURIComponent(repoPath)}`);
  if (!r.ok) throw await failed(r, "actions");
  return r.json();
}

/** Prior runs of one workflow on the default branch (summary rows; `jobs` empty).
 *  GitHub only — other forges return no runs. `limit` caps how many are fetched. */
export async function listWorkflowRunHistory(
  repoPath: string,
  workflowId: number,
  limit: number,
): Promise<{ runs: WorkflowRun[] }> {
  const r = await fetch(
    `/api/actions/history?repo=${encodeURIComponent(repoPath)}&workflowId=${workflowId}&limit=${limit}`,
  );
  if (!r.ok) throw await failed(r, "actions history");
  return r.json();
}

/** Per-job breakdown for a single run, lazy-loaded when a history row expands. */
export async function listRunJobs(
  repoPath: string,
  runId: number,
): Promise<{ jobs: WorkflowJob[] }> {
  const r = await fetch(
    `/api/actions/run-jobs?repo=${encodeURIComponent(repoPath)}&runId=${runId}`,
  );
  if (!r.ok) throw await failed(r, "run jobs");
  return r.json();
}

/** Merge a backlog PR by repo + number (no session). Resolves on success. */
export async function mergeBacklogPr(
  repoPath: string,
  number: number,
  body?: { method?: MergeMethod; deleteBranch?: boolean; confirm?: MergeConfirmPayload },
): Promise<void> {
  const r = await fetch("/api/prs/merge", JSON_POST({ repo: repoPath, number, ...body }));
  // Carry the server's `code` so the row can tell "still merging" (a stacked PR handed to
  // GitHub's async merge API, #2059) apart from an actual merge failure, and a refused/stale
  // confirmation (#2299) apart from both.
  if (!r.ok) throw await mergeRefusal(r);
}

/** Fast-forward a repo's local default-branch checkout after a merge. Returns the
 *  PullResult body regardless of HTTP status (fail-closed states are data, not throws);
 *  only a network/parse failure collapses to { ok:false, reason:"error" }. */
export async function pullRepo(repoPath: string, branch?: string): Promise<PullResult> {
  try {
    const r = await fetch("/api/repos/pull", JSON_POST({ repo: repoPath, branch }));
    return (await r.json()) as PullResult;
  } catch {
    return { ok: false, reason: "error" };
  }
}

/** Post the opt-in "@dependabot rebase" command on a stuck Dependabot backlog PR
 *  by repo + number. Resolves on success. */
export async function requestDependabotRebase(repoPath: string, number: number): Promise<void> {
  const r = await fetch("/api/prs/dependabot-rebase", JSON_POST({ repo: repoPath, number }));
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
}

/** A Dependabot command the server turns into a PR comment, besides the rebase above. */
export type DependabotCommand = "recreate" | "ignore_major" | "ignore_minor" | "ignore_patch";

/** Post a Dependabot command on its PR by repo + number. `dependency` names what an ignore applies
 *  to on a grouped PR. Resolves on success. */
export async function requestDependabotCommand(
  repoPath: string,
  number: number,
  command: DependabotCommand,
  dependency?: string,
): Promise<void> {
  const r = await fetch(
    "/api/prs/dependabot-command",
    JSON_POST({ repo: repoPath, number, command, dependency }),
  );
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
}

/** Re-run a GitHub Actions run by repo + runId. `failedOnly` retries just the
 *  failed jobs (set when the run failed); else the whole run. Resolves on success. */
export async function rerunWorkflowRun(
  repoPath: string,
  runId: number,
  failedOnly = false,
): Promise<void> {
  const r = await fetch("/api/actions/rerun", JSON_POST({ repo: repoPath, runId, failedOnly }));
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
}

/** One-click "Retry CI" for a `ci-red` hold: resolve the PR head's latest failed run server-side
 *  then rerun its failed jobs. `unsupported` (non-GitHub forge) / `no-run` (nothing to retry) are
 *  expected outcomes returned as `{ ok:false, reason }` on HTTP 200; a genuine forge/transport
 *  error throws (non-2xx), so the caller catches it as a generic failure. */
export async function retryCi(
  repoPath: string,
  pr: number,
): Promise<{ ok: boolean; reason?: "unsupported" | "no-run" }> {
  const r = await fetch("/api/actions/retry-ci", JSON_POST({ repo: repoPath, pr }));
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
  return (await r.json()) as { ok: boolean; reason?: "unsupported" | "no-run" };
}

/** Cancel an in-progress GitHub Actions run by repo + runId. Resolves on success. */
export async function cancelWorkflowRun(repoPath: string, runId: number): Promise<void> {
  const r = await fetch("/api/actions/cancel", JSON_POST({ repo: repoPath, runId }));
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
}

/** Installed slash commands (skills + command files) for the New Task picker. */
export async function getCommands(
  repoPath: string,
  opts: { provider?: AgentProvider; host?: string } = {},
): Promise<{ commands: SlashCommand[] }> {
  const params = new URLSearchParams();
  if (repoPath) params.set("repo", repoPath);
  if (opts.provider) params.set("provider", opts.provider);
  if (opts.host) params.set("host", opts.host);
  const qs = params.toString();
  const r = await fetch(`/api/commands${qs ? `?${qs}` : ""}`);
  if (!r.ok) throw await failed(r, "commands");
  return r.json();
}

const JSON_POST = (body?: unknown): RequestInit => ({
  method: "POST",
  headers: JSON_HEADERS,
  body: body === undefined ? undefined : JSON.stringify(body),
});

/** Read PR/CI/deploy state for a session's branch, or null when no forge is configured. */
export async function gitState(id: string): Promise<GitState | null> {
  const r = await fetch(`/api/sessions/${id}/git`);
  if (r.status === 404) return null;
  if (!r.ok) throw await failed(r, "git status");
  return r.json();
}

/** Flip an open session PR between draft and ready-for-review. The server emits
 *  `session:git` after the forge confirms the new state, so callers don't need to
 *  mutate the list snapshot optimistically. */
export async function setPrDraftState(id: string, draft: boolean): Promise<GitState> {
  const r = await fetch(`/api/sessions/${id}/git/${draft ? "draft" : "ready"}`, JSON_POST());
  if (!r.ok) {
    const body = (await r.json().catch(() => null)) as { code?: string; error?: string } | null;
    if (!draft && body?.code === "draft_awaiting_signoff") {
      throw new Error(m.prbadge_ready_needs_signoff());
    }
    if (body?.code === "drafts_unsupported")
      throw new Error(m.prbadge_drafts_need_approvals_gate());
    throw apiError(
      r.status,
      body,
      `${draft ? "mark PR draft" : "mark PR ready"} failed: ${r.status}`,
    );
  }
  return r.json();
}

/** Snapshot of every active session's PR state, keyed by session id (for the
 *  list overview). Empty object when no forge is configured anywhere. */
export async function gitStates(): Promise<Record<string, GitState>> {
  const r = await fetch("/api/git");
  if (!r.ok) throw await failed(r, "git states");
  return r.json();
}

/** Snapshot of the last-emitted activity signal per running session, keyed by
 *  session id (for client bootstrap). Empty object when nothing is running. */
export async function activityStates(): Promise<Record<string, SessionActivity>> {
  const r = await fetch("/api/activity");
  if (!r.ok) throw await failed(r, "activity states");
  return r.json();
}

/** Snapshot of per-session claude-process liveness, keyed by session id (for
 *  client bootstrap). `true` = a `claude` process still lives in the session's
 *  worktree; `false` = it exited (husk shell — Resume applies). A session absent
 *  from the map hasn't been swept yet. */
export async function claudeAliveStates(): Promise<Record<string, boolean>> {
  const r = await fetch("/api/claude-alive");
  if (!r.ok) throw await failed(r, "claude liveness");
  return r.json();
}

/** Currently-stranded session ids (herdr-restored husks), for client bootstrap. The boolean
 *  claude-alive snapshot folds these to `husk`; these ids let a reloading client reconstruct the
 *  `stranded` 3-state (the banner + "agent died — revive" framing) without waiting for a flip (#1630). */
export async function strandedStates(): Promise<string[]> {
  const r = await fetch("/api/stranded");
  if (!r.ok) throw await failed(r, "stranded sessions");
  return r.json();
}

/** Snapshot of the working-while-blocked display flags, keyed by session id (for
 *  client bootstrap; mirror of /api/claude-alive). `true` = herdr reports the
 *  session "blocked" but the server saw it resume mid-turn (herdr's blocked
 *  latch) — display-only, feeds `displayStatus` and nothing behavioral. */
export async function workingBlockedStates(): Promise<Record<string, boolean>> {
  const r = await fetch("/api/working-blocked");
  if (!r.ok) throw await failed(r, "working-blocked states");
  return r.json();
}

/** Snapshot of the background-busy display flags, keyed by session id (client bootstrap;
 *  mirror of /api/working-blocked). `true` = the session rests (idle/done) but its claude
 *  still runs a non-server background shell (e.g. `git push` running pre-push gates) —
 *  feeds `displayStatus`, which keeps it out of the Ready lens. Cleared after 30 min. */
export async function backgroundBusyStates(): Promise<Record<string, boolean>> {
  const r = await fetch("/api/background-busy");
  if (!r.ok) throw await failed(r, "background-busy states");
  return r.json();
}

/** Snapshot of the last-emitted block reason per session, keyed by session id (client
 *  bootstrap). Blocks are otherwise edge-emitted via `session:block`, so a fresh page load
 *  / push-then-open needs this to surface a live block (incl. an MCP-auth `authUrl`). With
 *  `host` (a machine's instance ID) it is that machine's snapshot, read through the coordinator. */
export async function blockStates(host?: string): Promise<Record<string, BlockReason>> {
  const r = await fetch(host ? `/api/blocks?host=${encodeURIComponent(host)}` : "/api/blocks");
  if (!r.ok) throw await failed(r, "block states");
  return r.json();
}

/** Snapshot of per-session hold reasons keyed by session id (client bootstrap). */
export async function holdStates(): Promise<Record<string, HoldReason>> {
  const r = await fetch("/api/holds");
  if (!r.ok) throw await failed(r, "hold reasons");
  return r.json();
}

/** Snapshot of the open Login Requests keyed by session id (client bootstrap, #2882). */
export async function loginRequestStates(): Promise<Record<string, LoginRequest>> {
  const r = await fetch("/api/login-requests");
  if (!r.ok) throw await failed(r, "login requests");
  return r.json();
}

/** Answer a session's Login Request; the waiting agent gets `outcome` back. */
export async function resolveLoginRequest(
  sessionId: string,
  outcome: "done" | "cancelled",
): Promise<void> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/login-request`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ outcome }),
  });
  if (!r.ok) {
    flagIfUnauthorized(r.status);
    throw await failed(r, "login request");
  }
}

/** Snapshot of the open gh permission requests keyed by session id (client bootstrap, #4119). */
export async function ghPermissionRequestStates(): Promise<Record<string, GhPermissionRequest>> {
  const r = await fetch("/api/gh-permission-requests");
  if (!r.ok) throw await failed(r, "gh permission requests");
  return r.json();
}

/** Answer a session's gh permission request. A grant the server can't apply (installation lacks
 *  the permission, mint failure) throws an {@link ApiError} with the server's `code`; the request
 *  stays open. */
export async function resolveGhPermissionRequest(
  sessionId: string,
  outcome: "granted" | "denied",
): Promise<void> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/gh-permission-request`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ outcome }),
  });
  if (!r.ok) throw await failed(r, "gh permission request");
}

/** Revoke a session's opt-in gh grant (#4119): a default token goes back, the widened one is
 *  revoked at GitHub. */
export async function revokeGhGrant(
  sessionId: string,
  permission: GhOptInPermission,
): Promise<void> {
  const r = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/gh-grants/${encodeURIComponent(permission)}`,
    { method: "DELETE" },
  );
  if (!r.ok) throw await failed(r, "gh grant revoke");
}

/** Snapshot of the open shared-repo requests keyed by session id (client bootstrap). */
export async function sharedRepoRequestStates(): Promise<Record<string, SharedRepoRequest>> {
  const r = await fetch("/api/shared-repo-requests");
  if (!r.ok) throw await failed(r, "shared repo requests");
  return r.json();
}

/** Answer shared-repo request `requestId`. A grant the server can't apply, or a request no longer
 *  open (`stale-request`), throws an {@link ApiError} with the server's `code`. */
export async function resolveSharedRepoRequest(
  sessionId: string,
  answer: {
    requestId: string;
    outcome: "granted" | "denied";
    access?: RepoAccess;
    remember?: boolean;
  },
): Promise<void> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/shared-repo-request`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(answer),
  });
  if (!r.ok) throw await failed(r, "shared repo request");
}

/** Take back a session's access to a repo; its token is revoked at GitHub. */
export async function revokeSharedRepo(
  sessionId: string,
  repo: string,
  access: RepoAccess,
): Promise<void> {
  const query = new URLSearchParams({ repo, access });
  const r = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/shared-repo-grants?${query}`,
    { method: "DELETE" },
  );
  if (!r.ok) throw await failed(r, "shared repo revoke");
}

/** Snapshot of the assistant's open Action Requests keyed by session id (client bootstrap). */
export async function actionRequestStates(): Promise<Record<string, ActionRequest>> {
  const r = await fetch("/api/action-requests");
  if (!r.ok) throw await failed(r, "action requests");
  return r.json();
}

/** Approve or deny the assistant's Action Request; its waiting tool call gets the answer. */
export async function resolveActionRequest(
  sessionId: string,
  requestId: string,
  outcome: "approved" | "denied",
): Promise<void> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/action-request`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ requestId, outcome }),
  });
  if (!r.ok) {
    flagIfUnauthorized(r.status);
    throw await failed(r, "action request");
  }
}

/** Snapshot of the per-session sub-agent roster, keyed by session id (for client
 *  bootstrap). Each value is the session's `SubagentEntry[]` (an entry with no
 *  `endedAt` is still live). Empty object when nothing is running. */
export async function subagentStates(): Promise<Record<string, SubagentEntry[]>> {
  const r = await fetch("/api/subagents");
  if (!r.ok) throw await failed(r, "subagent states");
  return r.json();
}

/** Where a session's preview opens (#2767). For a session on a connected machine the server
 *  forwards this to the machine, which answers with a URL on its OWN host and slot; a failure
 *  carries the server's `code` (`machine_unreachable`, …) for `remoteActionMessage`. */
export async function getPreviewReach(id: string): Promise<PreviewReach> {
  const r = await fetch(`/api/sessions/${id}/preview`);
  if (!r.ok) throw await failed(r, "preview");
  return r.json();
}

/** Snapshot of the bound preview-listener port per session, keyed by session id
 *  (for client bootstrap). `previewPort` is null when the server knows of no
 *  live dev-server listener. Empty object when nothing is bound. */
export async function previewStates(): Promise<
  Record<string, { previewPort: number | null; serve?: "ok" | "failed" }>
> {
  const r = await fetch("/api/preview");
  if (!r.ok) throw await failed(r, "preview states");
  return r.json();
}

async function gitJson<T = PrStatus>(res: Response): Promise<T> {
  if (!res.ok) {
    const msg = await res.json().catch(() => ({ error: `${res.status}` }));
    throw apiError(res.status, msg as { error?: string }, `error ${res.status}`);
  }
  return res.json();
}

/** Land a session's PR. `confirm` echoes back what the merge confirmation dialog showed the
 *  operator; the server re-derives it and refuses (409) when it no longer holds — see
 *  {@link MergeRefusedError}. */
export async function mergePr(
  id: string,
  body?: { method?: MergeMethod; deleteBranch?: boolean; confirm?: MergeConfirmPayload },
): Promise<PrStatus> {
  const res = await fetch(`/api/sessions/${id}/git/merge`, JSON_POST(body ?? {}));
  if (!res.ok) throw await mergeRefusal(res);
  return res.json();
}

export async function closePr(id: string): Promise<PrStatus> {
  return gitJson(await fetch(`/api/sessions/${id}/git/close`, JSON_POST()));
}

/** Rename a session. The server slugifies the name, renames the git branch, and
 *  broadcasts `session:renamed`. `branchRenamed` is false when an open PR pinned the
 *  branch (no host can carry a PR onto a renamed head branch), leaving a display-only
 *  rename. Rejects with `name_taken` when the target branch exists. */
export async function renameSession(
  id: string,
  name: string,
): Promise<{ session: Session; branchRenamed: boolean }> {
  return gitJson(await fetch(`/api/sessions/${id}/rename`, JSON_POST({ name })));
}

/** Current self-update status (how far the running checkout is behind main). */
export async function getUpdate(): Promise<UpdateStatus> {
  const r = await fetch("/api/update");
  if (!r.ok) throw await failed(r, "update status");
  return r.json();
}

/** Who last updated this Shepherd (#3623); null when nothing is on record. */
export async function getLastUpdate(): Promise<UpdateCallRecord | null> {
  const r = await fetch("/api/update/last");
  if (!r.ok) throw await failed(r, "last update");
  return ((await r.json()) as { last: UpdateCallRecord | null }).last;
}

/** Live state of the detached deploy (running / done / failed + captured log),
 *  so the UI can surface *why* an update failed instead of a bare status code. */
export async function getUpdateLog(): Promise<DeployState> {
  const r = await fetch("/api/update/log");
  if (!r.ok) throw await failed(r, "update log");
  return r.json();
}

/** Fresh dirty snapshot of the running deployment's repo (never cached), so the
 *  update modal can warn before a discard and re-check after a stale failure. */
export async function getUpdateDirty(): Promise<DirtyStatus> {
  const r = await fetch("/api/update/dirty");
  if (!r.ok) throw await failed(r, "update dirty status");
  return r.json();
}

/** Thrown by {@link applyUpdate} when the server rejects a discard because the
 *  tree drifted from what the operator confirmed (HTTP 409 `stale`). Carries the
 *  fresh {@link DirtyStatus} so the modal can re-render and ask for re-confirmation. */
export class StaleDirtyError extends Error {
  constructor(readonly dirty: DirtyStatus) {
    super("stale");
    this.name = "StaleDirtyError";
  }
}

/** Current herdr-version update status (whether a newer herdr exists). */
export async function getHerdrUpdate(): Promise<HerdrUpdateStatus> {
  const r = await fetch("/api/herdr-update");
  if (!r.ok) throw await failed(r, "herdr update status");
  return r.json();
}

function codexUpdatePath(instanceId?: string): string {
  return instanceId
    ? `/api/remote-instances/${encodeURIComponent(instanceId)}/codex-update`
    : "/api/codex-update";
}

/** Current codex-version update status (whether a newer @openai/codex exists). */
export async function getCodexUpdate(instanceId?: string): Promise<CodexUpdateStatus> {
  const r = await fetch(codexUpdatePath(instanceId));
  if (!r.ok) throw await failed(r, "codex update status");
  return r.json();
}

/** Original GitHub release bodies for the currently available Codex update range. */
export async function fetchCodexReleaseNotes(
  signal: AbortSignal,
  instanceId?: string,
): Promise<CodexReleaseNotesResult> {
  const path = instanceId
    ? `/api/remote-instances/${encodeURIComponent(instanceId)}/codex-update/notes`
    : "/api/codex-update/notes";
  const r = await fetch(path, { signal });
  if (!r.ok) throw await failed(r, "codex update release notes");
  return r.json();
}

/** Current installed-plugin update status (informational; which plugins have a
 *  newer released version and which can be checked at all). */
export async function getPluginUpdates(): Promise<PluginUpdatesStatus> {
  const r = await fetch("/api/plugin-update");
  if (!r.ok) throw await failed(r, "plugin update status");
  return r.json();
}

/** Force a fresh plugin-update scan NOW (each plugin hits its git remote, so this can
 *  take seconds). The server also broadcasts the snapshot on `plugin-update:status`,
 *  which is what re-renders the UI — callers await this mainly for a busy state. */
export async function checkPluginUpdates(): Promise<PluginUpdatesStatus> {
  const r = await fetch("/api/plugin-update/check", { method: "POST" });
  if (!r.ok) throw await failed(r, "plugin update check");
  return r.json();
}

/** Result of a successful in-place plugin update (mirror of the server's apply response).
 *  `restartRequired` is true when the plugin was already running and its new code can only
 *  load on the next restart; `plugin` is the freshly-activated PluginInfo otherwise. `status`
 *  is the recomputed update snapshot so the badge/list refresh without a second round-trip. */
export interface PluginUpdateApplied {
  ok: true;
  restartRequired: boolean;
  updatedTo: string;
  plugin?: PluginInfo;
  status: PluginUpdatesStatus;
}

/** Apply an available update to a plugin in place: the server fetches the new version, swaps
 *  it on disk, and re-activates it. Discriminated result — `error` is a stable server CODE
 *  the caller maps to a message (mirrors {@link installPlugin}); `detail` is the server's
 *  verbatim diagnostic (e.g. the git error) so a failure is diagnosable, not just generic. */
export async function applyPluginUpdate(
  id: string,
): Promise<
  { ok: true; result: PluginUpdateApplied } | { ok: false; error: string; detail?: string }
> {
  const r = await fetch("/api/plugin-update/apply", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id }),
  });
  const body = (await r.json().catch(() => ({}))) as Partial<PluginUpdateApplied> & {
    error?: string;
    detail?: string;
  };
  if (r.ok && body.ok) return { ok: true, result: body as PluginUpdateApplied };
  flagIfUnauthorized(r.status);
  return {
    ok: false,
    error: typeof body.error === "string" ? body.error : "update_failed",
    ...(typeof body.detail === "string" && body.detail ? { detail: body.detail } : {}),
  };
}

/** Current environment-readiness diagnostics; `refresh` forces a re-probe. */
export async function getDiagnostics(refresh = false): Promise<DiagnosticsSnapshot> {
  const r = await fetch(`/api/diagnostics${refresh ? "?refresh=1" : ""}`);
  if (!r.ok) throw await failed(r, "diagnostics");
  return r.json();
}

/** Loaded server-side plugins (issue #1124). Empty array when none — the UI hides the
 *  Settings → Plugins tab. 404-safe: a build without the registry returns `{plugins:[]}`. */
export async function getPlugins(): Promise<PluginInfo[]> {
  const r = await fetch("/api/plugins");
  if (!r.ok) throw await failed(r, "plugins");
  const body = (await r.json()) as { plugins: PluginInfo[] };
  return body.plugins ?? [];
}

/** All plugin FOLDERS on disk (the Settings → Plugins manager list), including
 *  pending-restart, soft-disabled, and broken folders — not just loaded plugins. */
export async function getInstalledPlugins(): Promise<InstalledPlugin[]> {
  const r = await fetch("/api/plugins/manage/installed");
  if (!r.ok) throw await failed(r, "installed plugins");
  const body = (await r.json()) as { installed: InstalledPlugin[] };
  return body.installed ?? [];
}

/** Install a plugin by GitHub URL. Returns a discriminated result — `error` is a stable
 *  server-side CODE (e.g. `url_not_github`, `id_collision`) the caller maps to a message,
 *  never raw text — so a bad URL surfaces inline rather than throwing. */
export async function installPlugin(
  url: string,
): Promise<
  | { ok: true; plugin: { id: string; name: string; version: string; folder: string } }
  | { ok: false; error: string }
> {
  const r = await fetch("/api/plugins/manage/install", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
  });
  const body = (await r.json().catch(() => ({}))) as {
    plugin?: { id: string; name: string; version: string; folder: string };
    error?: string;
  };
  if (r.ok && body.plugin) return { ok: true, plugin: body.plugin };
  flagIfUnauthorized(r.status);
  return { ok: false, error: typeof body.error === "string" ? body.error : "install_failed" };
}

/** Uninstall a plugin folder. Returns a discriminated result mirroring {@link installPlugin}. */
export async function uninstallPlugin(
  folder: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await fetch(`/api/plugins/manage/installed/${encodeURIComponent(folder)}`, {
    method: "DELETE",
  });
  if (r.ok) return { ok: true };
  flagIfUnauthorized(r.status);
  const body = (await r.json().catch(() => ({}))) as { error?: string };
  return { ok: false, error: typeof body.error === "string" ? body.error : "uninstall_failed" };
}

/** Activate an installed plugin folder in-process (no restart). On success returns the
 *  resulting {@link PluginInfo} — its `health` may be `errored`, so callers must inspect it
 *  rather than assume the plugin is live. Mirrors {@link installPlugin}'s discriminated result. */
export async function activatePlugin(
  folder: string,
): Promise<{ ok: true; plugin: PluginInfo } | { ok: false; error: string }> {
  const r = await fetch("/api/plugins/manage/activate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ folder }),
  });
  const body = (await r.json().catch(() => ({}))) as { plugin?: PluginInfo; error?: string };
  if (r.ok && body.plugin) return { ok: true, plugin: body.plugin };
  flagIfUnauthorized(r.status);
  return { ok: false, error: typeof body.error === "string" ? body.error : "activate_failed" };
}

/** Invoke a plugin-registered route at `/api/plugins/<id>/<path>` with the given method.
 *  On success, returns the trimmed response text (capped to 200 chars; longer responses are
 *  sliced to 199 chars with a trailing "…"). Strings are verbatim plugin-authored DATA.
 *
 *  `body` (issue #1209, the `action-button` node) is plugin-authored opaque JSON sent
 *  verbatim. It is attached ONLY for a POST — a GET fetch with a body throws TypeError, so
 *  even a mis-paired caller never reaches that footgun. No-body callers (gear routes) are
 *  unchanged: no Content-Type header, no request body. */
export async function invokePluginRoute(
  id: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<string> {
  // The app language, not the browser's: the plugin's reply is shown as a toast.
  const headers: Record<string, string> = { "accept-language": getLocale() };
  const init: RequestInit = { method, headers };
  if (method === "POST" && body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const r = await fetch(`/api/plugins/${id}/${path}`, init);
  if (!r.ok) {
    const plain = r.headers.get("content-type")?.startsWith("text/plain");
    const text = plain ? cappedText(await r.clone().text()) : "";
    const err = await failed(r, "plugin route");
    // A plugin's route replies in plain text, so a refusal's reason isn't a `{error}` body.
    const unclaimed = err instanceof ApiError && !err.serverAuthored;
    throw unclaimed && text ? new ApiError(r.status, text, undefined, true) : err;
  }
  return cappedText(await r.text());
}

function cappedText(raw: string): string {
  const text = raw.trim();
  return text.length > 200 ? text.slice(0, 199) + "…" : text;
}

/** Run the verbatim remediation for a diagnostics check, then return the re-probed
 *  snapshot. Throws (via failed/apiError) on a non-2xx — the caller surfaces it as an
 *  explicit failure, never a silent pass. */
export async function fixDiagnostic(checkId: string): Promise<DiagnosticsSnapshot> {
  const r = await fetch("/api/diagnostics/fix", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ checkId }),
  });
  if (!r.ok) throw await failed(r, "diagnostics fix");
  return r.json();
}

/** Accept (or revoke the acceptance of) a warning/error diagnostics check (#4313) and return the
 *  re-derived snapshot. Display-only on the server; throws on a non-2xx. */
export async function setDiagnosticAccepted(
  checkId: string,
  accepted: boolean,
): Promise<DiagnosticsSnapshot> {
  const r = await fetch(`/api/diagnostics/${accepted ? "accept" : "unaccept"}`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ checkId }),
  });
  if (!r.ok) throw await failed(r, "diagnostics accept");
  return r.json();
}

/** The explicit UI confirmation includes the exact local versions the operator saw. */
export async function restartHerdrServer(runtime: HerdrRuntimeStatus): Promise<void> {
  await postJson(
    "/api/herdr-update/restart",
    {
      confirmed: true,
      installedVersion: runtime.installedVersion,
      serverVersion: runtime.serverVersion,
    },
    "herdr repair",
  );
}

/** Trigger `herdr update` (restarts herdr → ends live sessions → restarts shepherd). */
export async function applyHerdrUpdate(): Promise<void> {
  const r = await fetch("/api/herdr-update", { method: "POST", headers: JSON_HEADERS });
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
}

/** Trigger the in-app herdr downgrade to the highest supported version — the rescue
 *  for installs stranded on an unsupported herdr (0.7.5+, #1898). Restarts the herdr
 *  server; Shepherd stays up. */
export async function applyHerdrDowngrade(): Promise<void> {
  const r = await fetch("/api/herdr-update/downgrade", { method: "POST", headers: JSON_HEADERS });
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
}

/** Two-path opt-out (#1716): downgrade BELOW the supported ceiling to the last herdr version with
 *  full sandboxed-agent status fidelity, for operators who'd rather avoid the sandboxed idle-status
 *  regression. The server picks the target from status; the client never sends a version. */
export async function applyHerdrSandboxDowngrade(): Promise<void> {
  const r = await fetch("/api/herdr-update/downgrade/sandbox", {
    method: "POST",
    headers: JSON_HEADERS,
  });
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
}

/** Trigger `codex update` (non-destructive: running panes keep their loaded
 *  build; only new codex sessions pick up the new version). */
export async function applyCodexUpdate(instanceId?: string): Promise<void> {
  const r = await fetch(codexUpdatePath(instanceId), {
    method: "POST",
    headers: JSON_HEADERS,
    ...(instanceId ? { body: "{}" } : {}),
  });
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
}

/** Restart the shepherd service in place (optionally preceded by a graceful
 *  `herdr server live-handoff` — agent panes survive the daemon swap). 202 means
 *  the detached restart launched; the caller detects completion by /api/health
 *  answering again. Discriminated result — `error` is a stable server CODE
 *  (`not_systemd`, `already_restarting`, …) the caller maps to a message. */
export async function triggerRestart(opts: {
  herdr: boolean;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await fetch("/api/restart", JSON_POST({ herdr: opts.herdr }));
  if (r.ok) return { ok: true };
  flagIfUnauthorized(r.status);
  const body = (await r.json().catch(() => ({}))) as { error?: string };
  return { ok: false, error: typeof body.error === "string" ? body.error : "restart_failed" };
}

/** Trigger the deploy script (pull → rebuild → restart). Server restarts on success.
 *  `discard` runs a scoped `git restore` of the confirmed dirty paths first; `sig`
 *  is the signature of the dirty state the operator confirmed. On a 409 `stale`
 *  response (tree drifted since confirmation) throws {@link StaleDirtyError} with
 *  the fresh dirty status so the modal can re-render + re-confirm. */
export function applyUpdate(discard = false, sig?: string): Promise<void> {
  return postUpdate("/api/update", discard, sig);
}

/** Start a connected machine's self-update; it answers like {@link applyUpdate}. */
export function applyMachineUpdate(id: string, discard = false, sig?: string): Promise<void> {
  return postUpdate(`/api/remote-instances/${encodeURIComponent(id)}/update`, discard, sig);
}

async function postUpdate(url: string, discard: boolean, sig?: string): Promise<void> {
  const r = await fetch(url, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(discard ? { discard, sig } : {}),
  });
  if (!r.ok) {
    const msg = (await r.json().catch(() => ({ error: `${r.status}` }))) as {
      error?: string;
      dirty?: DirtyStatus;
    };
    if (r.status === 409 && msg.error === "stale" && msg.dirty)
      throw new StaleDirtyError(msg.dirty);
    throw apiError(r.status, msg, `error ${r.status}`);
  }
}

export async function redeploy(id: string): Promise<void> {
  const r = await fetch(`/api/sessions/${id}/git/redeploy`, JSON_POST());
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
}

export async function getSteers(): Promise<Steer[]> {
  const r = await fetch("/api/steers");
  if (!r.ok) throw await failed(r, "steers");
  return r.json();
}

export async function putSteers(steers: Steer[]): Promise<Steer[]> {
  const r = await fetch("/api/steers", {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify(steers),
  });
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
  return r.json();
}

export async function broadcast(
  text: string,
  ids: string[],
): Promise<{
  delivered: number;
  queued: number;
  offline: number;
  /** Clean-terminal targets excluded from delivery (additive; absent on older servers). */
  skipped?: number;
  total: number;
}> {
  const r = await fetch("/api/broadcast", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ text, ids }),
  });
  if (!r.ok) throw await failed(r, "broadcast");
  return r.json();
}

/** Resume usage-halted sessions. Sends `text` as a steer to each selected session
 *  (resume) and steers them to continue. Returns counts of resumed/steered/total. */
export async function retryHalted(
  ids: string[],
  text: string,
): Promise<{ resumed: number; steered: number; total: number }> {
  const r = await fetch("/api/retry", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ ids, text }),
  });
  if (!r.ok) throw await failed(r, "retry");
  return r.json();
}

/** Fleet-wide emergency stop: interrupt every live working agent at once. No body —
 *  the server computes the target set. Returns how many panes were halted. */
export async function halt(): Promise<{ halted: number }> {
  const r = await fetch("/api/halt", { method: "POST" });
  if (!r.ok) throw await failed(r, "halt");
  return r.json();
}

export async function getProjectIcons(): Promise<ProjectIcons> {
  const r = await fetch("/api/project-icons");
  if (!r.ok) throw await failed(r, "project-icons");
  return r.json();
}

export async function putProjectIcon(path: string, emoji: string): Promise<ProjectIcons> {
  const r = await fetch("/api/project-icons", {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify({ path, emoji }),
  });
  if (!r.ok) {
    const msg = await r.json().catch(() => ({ error: `${r.status}` }));
    throw apiError(r.status, msg as { error?: string }, `error ${r.status}`);
  }
  return r.json();
}

/** The machine whose steers and repo emojis this Shepherd uses live (#3967); null = its own. */
export async function getSettingsSource(): Promise<SettingsSource | null> {
  const r = await fetch("/api/settings-source");
  if (!r.ok) throw await failed(r, "settings source");
  return ((await r.json()) as { source: SettingsSource | null }).source;
}

/** Pick a connected machine as the settings source, or `null` to go back to this Shepherd's own
 *  steers and emojis. Operator session only: an access token gets a 403. */
export async function putSettingsSource(instanceId: string | null): Promise<SettingsSource | null> {
  const r = await fetch("/api/settings-source", {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify({ instanceId }),
  });
  if (!r.ok) throw await failed(r, "settings source");
  return ((await r.json()) as { source: SettingsSource | null }).source;
}

export async function getReviews(): Promise<Record<string, ReviewVerdict>> {
  return getJson("/api/reviews", "reviews");
}

/** In-flight critic reviews with the environment used by each reviewer job. */
export async function getReviewingIds(): Promise<
  Array<{ id: string; held?: boolean } & ReviewerEnv>
> {
  return getJson("/api/reviews/inflight", "reviewing");
}

/** Snapshot of every session's spawn notices, keyed by session id (bootstrap). #1944. */
export async function getSpawnNotices(): Promise<Record<string, SpawnNotice[]>> {
  return getJson("/api/spawn-notices", "spawn-notices");
}

/** Clear one spawn notice and its suppression key, so the next sweep re-attempts the spawn. */
export async function retrySpawnNotice(
  sessionId: string,
  kind: SpawnNoticeKind,
): Promise<{ cleared: boolean }> {
  return postJson(
    `/api/spawn-notices/${encodeURIComponent(sessionId)}/${kind}/retry`,
    {},
    "spawn-notice retry",
  );
}

/** Every live session's undismissed agent problem reports, keyed by session id (bootstrap). */
export async function getAgentReports(): Promise<Record<string, AgentReport[]>> {
  return getJson("/api/agent-reports", "agent-reports");
}

/** Hide a session's current agent problem reports in the HUD; later reports show again. */
export async function dismissAgentReports(sessionId: string): Promise<{ dismissed: true }> {
  return postJson(
    `/api/agent-reports/${encodeURIComponent(sessionId)}/dismiss`,
    {},
    "agent-reports dismiss",
  );
}

/** Snapshot of every session's plan-gate verdict, keyed by session id (bootstrap). */
export async function getPlanGates(host?: string): Promise<Record<string, PlanGate>> {
  return getJson(`/api/plan-gates${host ? "?host=" + encodeURIComponent(host) : ""}`, "plan-gates");
}

/** In-flight plan reviews with their reviewer env (bootstrap for the reviewing indicator + the
 *  CLI/model identity shown on the in-flight button). */
export async function getPlanGatesInflight(
  host?: string,
): Promise<Array<{ id: string; held?: boolean } & ReviewerEnv>> {
  return getJson(
    `/api/plan-gates/inflight${host ? "?host=" + encodeURIComponent(host) : ""}`,
    "plan-gates inflight",
  );
}

/** Snapshot of every session's recap, keyed by session id (bootstrap; excludes empty rows). */
export async function getRecaps(): Promise<Record<string, Recap>> {
  return getJson("/api/recaps", "recaps");
}

/** Full persisted recap; only detail surfaces should call this. */
export async function getSessionRecap(id: string): Promise<Recap> {
  return getJson(`/api/sessions/${encodeURIComponent(id)}/recap`, "recap detail");
}

// ── operator task amendments (#2225) ────────────────────────────────────────

/** Snapshot of every active session's task amendments, keyed by session id (bootstrap). */
export async function getAmendments(): Promise<Record<string, TaskAmendment[]>> {
  return getJson("/api/amendments", "amendments");
}

/** Record an operator amendment to a session's task. `steer` additionally delivers it to the
 *  session's agent; the returned `steered` reports whether it actually landed — a pane that could
 *  not receive it is NOT an error, the amendment is recorded either way. */
export async function addAmendment(
  id: string,
  text: string,
  steer: boolean,
): Promise<{ amendment: TaskAmendment; steered: boolean }> {
  return postJson(`/api/sessions/${id}/amendments`, { text, steer }, "amendment");
}

/** Retract one amendment: it stops reaching every prompt but stays in the record. */
export async function retractAmendment(
  id: string,
  amendmentId: string,
): Promise<{ amendment: TaskAmendment }> {
  const r = await fetch(`/api/sessions/${id}/amendments/${encodeURIComponent(amendmentId)}`, {
    method: "DELETE",
  });
  if (!r.ok) throw await failed(r, "retract amendment");
  return r.json() as Promise<{ amendment: TaskAmendment }>;
}

/** A session's lasting steers (#4590), oldest first. */
export async function getLastingConstraints(id: string): Promise<LastingConstraint[]> {
  const r = await fetch(`/api/sessions/${id}/lasting-constraints`);
  if (!r.ok) throw await failed(r, "lasting constraints");
  return ((await r.json()) as { constraints: LastingConstraint[] }).constraints;
}

/** Remove one lasting steer (#4590); later compactions no longer re-inject it. */
export async function removeLastingConstraint(id: string, constraintId: string): Promise<void> {
  const r = await fetch(
    `/api/sessions/${id}/lasting-constraints/${encodeURIComponent(constraintId)}`,
    { method: "DELETE" },
  );
  if (!r.ok) throw await failed(r, "remove lasting constraint");
}

/** Every session's pending PR review feedback (#4126); sessions with nothing pending are absent.
 *  With `host` (a machine's instance ID) it is that machine's snapshot, read through the
 *  coordinator (#4139). */
export async function getPendingReviewFeedback(
  host?: string,
): Promise<Record<string, ReviewFeedbackPending>> {
  const query = host ? `?host=${encodeURIComponent(host)}` : "";
  return getJson(`/api/review-feedback/pending${query}`, "review feedback");
}

const REVIEW_FEEDBACK_REFUSALS: readonly ReviewFeedbackSendRefusal[] = [
  "not_running",
  "no_pr",
  "pr_closed",
  "nothing_pending",
  "busy",
  "failed",
];

/** Send a session's pending review feedback to its agent as one steer: the given items, or all
 *  when `ids` is absent. Null when delivered; on a 409 the server's reason (an unknown one reads
 *  as `failed`) — the items stay pending. */
export async function sendReviewFeedback(
  id: string,
  ids?: string[],
): Promise<ReviewFeedbackSendRefusal | null> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(id)}/review-feedback/send`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(ids ? { ids } : {}),
  });
  if (r.status === 409) {
    const body = (await r.json().catch(() => null)) as { reason?: unknown } | null;
    const reason = body?.reason as ReviewFeedbackSendRefusal;
    return REVIEW_FEEDBACK_REFUSALS.includes(reason) ? reason : "failed";
  }
  if (!r.ok) {
    flagIfUnauthorized(r.status);
    throw await failed(r, "send review feedback");
  }
  return null;
}

/** Dismiss pending review feedback items: they never reach the agent. */
export async function dismissReviewFeedback(id: string, ids: string[]): Promise<void> {
  await postJson(
    `/api/sessions/${encodeURIComponent(id)}/review-feedback/dismiss`,
    { ids },
    "dismiss review feedback",
  );
}

/** Sessions archived within the Done-lens window (last 48h) or still owing post-merge steps,
 *  newest-first. */
export async function getDoneSessions(): Promise<Session[]> {
  return getJson("/api/sessions/done", "done sessions");
}

/** Up Next snapshot. By default (lens-open) the server also kicks a background recompute;
 *  pass `peek` to paint the cached snapshot only (app-load), costing zero cross-repo `gh`. */
export type UpNextRead =
  { modified: false } | { modified: true; snapshot: UpNextSnapshot | null; etag: string | null };

export async function getUpNext(opts?: {
  peek?: boolean;
  etag?: string | null;
}): Promise<UpNextRead> {
  const response = await fetch(opts?.peek ? "/api/up-next?peek=1" : "/api/up-next", {
    headers: opts?.etag ? { "If-None-Match": opts.etag } : {},
    cache: "no-cache",
  });
  if (response.status === 304) return { modified: false };
  if (!response.ok) {
    flagIfUnauthorized(response.status);
    throw new Error(`up next failed: ${response.status}`);
  }
  return { modified: true, snapshot: await response.json(), etag: response.headers.get("etag") };
}

/** Load the full issue text only when it is needed. */
export async function getUpNextBody(
  repoPath: string,
  number: number,
): Promise<{ body: string; author?: string }> {
  return getJson(
    `/api/up-next/body?repo=${encodeURIComponent(repoPath)}&number=${number}`,
    "up next body",
  );
}

/** A waiting PR's full description, read on demand for the PR preview. */
export async function getUpNextPrBody(repoPath: string, number: number): Promise<{ body: string }> {
  return getJson(
    `/api/up-next/pr-body?repo=${encodeURIComponent(repoPath)}&number=${number}`,
    "up next pr body",
  );
}

/** Re-read a waiting PR live from the forge and republish Up Next (the PR preview opening it).
 *  Resolves with its new row, null once it no longer waits on the operator. */
export async function syncUpNextPr(
  repoPath: string,
  number: number,
): Promise<{ pr: UpNextPr | null }> {
  return postJson("/api/up-next/pr-sync", { repo: repoPath, number }, "sync pull request");
}

/** Start a push-only fix session for a waiting PR whose action is `fix`. A refusal throws an
 *  ApiError whose `code` names it: `not_fixable`, `pr_in_flight` or `head_not_in_repo`. */
export async function startUpNextPrFix(
  repoPath: string,
  number: number,
  steer?: string,
): Promise<{ session: Session }> {
  return postJson(
    "/api/up-next/pr-fix",
    { repo: repoPath, number, ...(steer !== undefined && { steer }) },
    "fix pull request",
  );
}

/** Force an Up Next recompute (the manual refresh button). */
export async function refreshUpNext(): Promise<{ ok: boolean }> {
  return postJson("/api/up-next/refresh", {}, "refresh up next");
}

/** Start one or many Up Next items. Spawns are serialized server-side. */
export type UpNextStartChoice = {
  agentProvider?: AgentProvider;
  model?: string | null;
  effort?: string | null;
};

export async function startUpNext(
  items: { repoPath: string; issueRef: UpNextItem["issueRef"] }[],
  choice?: UpNextStartChoice,
  /** Hold what there is no room for instead of starting everything now. */
  queue = false,
): Promise<{
  created: Session[];
  held: {
    id: string;
    repoPath: string;
    number: number;
    reason?: HeldReason;
    reused?: boolean;
  }[];
  /** `code: "already_in_progress"`: skipped, the live session `desig` already works on it. */
  errors: { number: number; error: string; code?: string; desig?: string }[];
}> {
  return postJson(
    "/api/up-next/start",
    { items, ...(choice ?? {}), ...(queue && { queue }) },
    "start up next",
  );
}

/** Trigger a recap regeneration for a session. Returns `{status}` from the server. */
export async function regenerateRecap(id: string): Promise<{ status: string }> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(id)}/recap/regenerate`, {
    method: "POST",
    headers: JSON_HEADERS,
  });
  if (!r.ok) throw await failed(r, "regenerate recap");
  return r.json();
}

/** Why Go did not start: the agent was busy or the execution-effort switch was not confirmed
 *  (#3434), or the live plan is not the one `planHash` names (#4814). */
const GO_REFUSALS = ["busy", "unconfirmed", "plan_changed"] as const;
export type PlanGoRefusal = (typeof GO_REFUSALS)[number];

/** Outcome of a Go: released, or refused; `code` is null for any other refusal (not approved). */
export type PlanGoResult = { ok: true } | { ok: false; code: PlanGoRefusal | null };

/** Release an approved plan gate so the agent executes. `planHash` names the plan the operator was
 *  shown; the server starts no other one. Never throws on a non-2xx (rejects only on a network
 *  error). `skipEffortSwitch` = "Go at planning effort": the server clears the session's execution
 *  effort, then runs a normal Go. */
export async function releasePlanGate(
  id: string,
  opts: { planHash: string; skipEffortSwitch?: boolean; owner?: PlanOwner },
): Promise<PlanGoResult> {
  const r = await planRequest(
    opts.owner,
    `/api/sessions/${id}/go`,
    JSON_POST({
      planHash: opts.planHash,
      ...(opts.skipEffortSwitch && { skipEffortSwitch: true }),
    }),
  );
  if (r.ok) return { ok: true };
  const body = (await r.json().catch(() => null)) as { code?: unknown } | null;
  return { ok: false, code: GO_REFUSALS.find((code) => code === body?.code) ?? null };
}

/** Outcome of an on-demand plan review trigger: a reviewer spawned, the request was a silent
 *  no-op (plan unchanged / already approved), the plan artifact is unavailable, or a spawn attempt
 *  failed with a specific cause. Mirrors the server's PlanReviewTrigger so the UI can distinguish a
 *  dedupe from a genuine error and name that error.
 *
 *  `"started-at-cap"` is a real run whose findings will NOT be re-steered to the planning agent if it
 *  requests changes — the rework streak is already at the cap, so the operator needs Resume (#1759).
 *  Everything that only asks "did a run start?" must go through `planReviewStarted`. */
export type PlanReviewError = "error-spawn" | "error-worktree" | "error-auth";
export type PlanReviewTrigger =
  "started" | "started-at-cap" | "skipped" | "plan-unavailable" | PlanReviewError;

/** True for every outcome in which a reviewer actually spawned. Use this instead of `=== "started"`:
 *  the plan-review consumers all narrow explicitly, so a raw comparison silently drops the at-cap case
 *  (no WS bridge, no note, no toast) and a real run reads as though nothing happened. */
export function planReviewStarted(s: PlanReviewTrigger): boolean {
  return s === "started" || s === "started-at-cap";
}

/** Type guard: true for any failed-spawn outcome. The compact entry points (rail, hold-row, badge
 *  menu) show one generic failure toast for all three causes; only PlanPanel narrows on the guard
 *  to name the specific cause. */
export function isPlanReviewError(s: PlanReviewTrigger): s is PlanReviewError {
  return s === "error-spawn" || s === "error-worktree" || s === "error-auth";
}

/** Trigger an on-demand plan review (202). Fire-and-forget; verdict returns via WS.
 *  Returns the trigger outcome so the caller can tell a real review from a silent dedupe
 *  ("skipped") and a genuine spawn failure (any `error-*` code, via `isPlanReviewError`). */
export async function reviewPlan(id: string, owner?: PlanOwner): Promise<PlanReviewTrigger> {
  const r = await planRequest(owner, `/api/sessions/${id}/review-plan`, JSON_POST());
  if (!r.ok) throw await failed(r, "review-plan");
  const body = (await r.json().catch(() => ({}))) as { status?: PlanReviewTrigger };
  return body.status ?? "skipped";
}

export type PlanQuotaResumeStatus = "resumed" | "unreachable" | "not-stalled" | (string & {});
export type PlanQuotaDismissStatus = "dismissed" | "not-stalled" | (string & {});

/** Resume a quota-stalled plan gate. Status decides whether the PTY was reached. */
export async function resumeQuota(
  id: string,
  owner?: PlanOwner,
): Promise<{ status: PlanQuotaResumeStatus }> {
  const r = await planRequest(owner, `/api/sessions/${id}/quota/resume`, JSON_POST());
  if (!r.ok) throw await failed(r, "quota resume");
  const body = (await r.json().catch(() => ({}))) as { status?: string };
  return { status: body.status ?? "not-stalled" };
}

/** Dismiss a quota-stalled plan gate without steering the findings back to the agent. */
export async function dismissQuota(
  id: string,
  owner?: PlanOwner,
): Promise<{ status: PlanQuotaDismissStatus }> {
  const r = await planRequest(owner, `/api/sessions/${id}/quota/dismiss`, JSON_POST());
  if (!r.ok) throw await failed(r, "quota dismiss");
  const body = (await r.json().catch(() => ({}))) as { status?: string };
  return { status: body.status ?? "not-stalled" };
}

/** Record answers to the displayed version of a planning form. Delivery may still be pending. */
export async function answerPlanQuestions(
  id: string,
  answers: RawAnswer[],
  owner?: PlanOwner,
): Promise<{ delivered: boolean; deliveryPending: boolean }> {
  if (!answers.every((answer) => isVersionedPlanQuestionId(answer.blockId))) {
    throw new Error("Unversioned plan question");
  }
  const r = await planRequest(
    owner,
    `/api/sessions/${id}/answer-plan-questions`,
    JSON_POST({ answers }),
  );
  if (!r.ok) throw await failed(r, "answer-plan-questions");
  const body = (await r.json().catch(() => ({}))) as {
    delivered?: boolean;
    deliveryPending?: boolean;
  };
  return { delivered: body.delivered === true, deliveryPending: body.deliveryPending === true };
}

/** Confirm a manual or uncertain delivery, or retry an uncertain start after checking the thread. */
export async function resolvePlanDelivery(
  sessionId: string,
  id: string,
  action: "confirm" | "retry",
  owner?: PlanOwner,
): Promise<void> {
  const response = await planRequest(
    owner,
    `/api/sessions/${encodeURIComponent(sessionId)}/plan-delivery/${action}`,
    JSON_POST({ id }),
  );
  if (!response.ok) throw await failed(response, "plan-delivery");
}

/** Answer the open AskUserQuestion dialog (#3165): the server types the answers into the pane and
 *  verifies them against PostToolUse (waits up to 10 s). Throws on 4xx/5xx — an {@link ApiError}
 *  whose `code` tells `ask_not_open` / `ask_in_flight` / `ask_interrupted` apart; classify with
 *  `classifyAskFailure`. `requestId` is a correlation ref for the server log (#4219). An unknown
 *  future verdict reads as "unverified". */
export async function answerAsk(
  id: string,
  toolUseId: string,
  answers: RawAnswer[],
  requestId?: string,
): Promise<AnswerAskResult> {
  const r = await fetch(
    `/api/sessions/${id}/answer-ask`,
    JSON_POST({ toolUseId, answers, ...(requestId ? { requestId } : {}) }),
  );
  if (!r.ok) throw await failed(r, "answer-ask");
  const body = (await r.json().catch(() => ({}))) as { result?: string };
  return body.result === "verified" || body.result === "mismatch" ? body.result : "unverified";
}

export type PrReviewTrigger = "started" | "skipped" | "error";

/** Trigger an on-demand critic PR review (202). Fire-and-forget; the REVIEWING state and
 *  verdict return via WS. Returns the trigger outcome so the caller can tell a real start
 *  ("started") from a server decline ("skipped") and a spawn failure ("error"). */
export async function reviewPr(id: string): Promise<PrReviewTrigger> {
  const r = await fetch(`/api/sessions/${id}/review-pr`, JSON_POST());
  if (!r.ok) throw await failed(r, "review-pr");
  const body = (await r.json().catch(() => ({}))) as { status?: PrReviewTrigger };
  return body.status ?? "skipped";
}

/** Hold (`held: true`) or release the in-flight critic / plan review. While held the reviewer keeps
 *  running but its result is neither settled nor pasted. Throws on non-2xx (409 = nothing in flight). */
export async function holdReview(id: string, held: boolean, owner?: PlanOwner): Promise<void> {
  const r = await planRequest(owner, `/api/sessions/${id}/review-hold`, JSON_POST({ held }));
  if (!r.ok) throw await failed(r, "review-hold");
}

/** Cancel the in-flight critic / plan review, discarding its work. Throws on non-2xx (409 = nothing
 *  in flight, or it is already finalizing). */
export async function cancelReview(id: string, owner?: PlanOwner): Promise<void> {
  const r = await planRequest(owner, `/api/sessions/${id}/review-cancel`, JSON_POST());
  if (!r.ok) throw await failed(r, "review-cancel");
}

export async function getBacklog(): Promise<BacklogPayload> {
  const r = await fetch("/api/backlog");
  if (!r.ok) throw await failed(r, "backlog");
  return r.json();
}

export async function getReadiness(repoPath: string): Promise<ReadinessReport> {
  return getJson(`/api/readiness?repo=${encodeURIComponent(repoPath)}`, "readiness");
}

/** Readiness overview: every visible repo scored in one response. */
export async function getReadinessOverview(): Promise<ReadinessOverview> {
  return getJson("/api/readiness/overview", "readiness-overview");
}

/** Open readiness issues per repo, read live from each forge. */
export async function getReadinessIssues(): Promise<{ repos: RepoReadinessIssues[] }> {
  return getJson("/api/readiness/overview/issues", "readiness-overview-issues");
}

/** File one issue per repo: for `check` only, or for everything missing. */
export async function fileReadinessIssues(
  repos: string[],
  check: GuardrailId | null,
): Promise<{ results: ReadinessFileResult[] }> {
  const r = await fetch("/api/readiness/overview/issues", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(check ? { repos, check } : { repos }),
  });
  if (!r.ok) throw await failed(r, "readiness-overview-file");
  return r.json();
}

/** Readiness → greenfield profile (#3107): re-scans the repo's bootstrap checklist. */
export async function getGreenfieldReadiness(repoPath: string): Promise<GreenfieldReport> {
  return getJson(
    `/api/readiness/greenfield?repo=${encodeURIComponent(repoPath)}`,
    "readiness-greenfield",
  );
}

/** Readiness → repo-defined agent config (#4596): hooks, allow rules, sandbox overrides and MCP
 *  servers the repo configures for agents, plus the tier its sessions run under. */
export async function getRepoAgentConfig(repoPath: string): Promise<RepoAgentConfig> {
  return getJson(
    `/api/readiness/agent-config?repo=${encodeURIComponent(repoPath)}`,
    "readiness-agent-config",
  );
}

/** Readiness → "Harden for unattended" (#4597): the hardening directive for an attended session. */
export async function getHardenPrompt(repoPath: string): Promise<{ prompt: string }> {
  return getJson(`/api/readiness/harden?repo=${encodeURIComponent(repoPath)}`, "readiness-harden");
}

/** Readiness → Forge settings checks (#3106); `{supported:false}` off GitHub. */
export async function getForgeReadiness(repoPath: string): Promise<ForgeReadiness> {
  return getJson(`/api/readiness/forge?repo=${encodeURIComponent(repoPath)}`, "readiness-forge");
}

/** Fix one Forge-settings check through the host API; resolves to the re-checked state. */
export async function applyForgeCheck(
  repoPath: string,
  check: ForgeCheckId,
): Promise<ForgeReadiness> {
  const r = await fetch(`/api/readiness/forge/apply?repo=${encodeURIComponent(repoPath)}`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ check }),
  });
  if (!r.ok) throw await failed(r, "readiness-forge-apply");
  return r.json();
}

/** Readiness "Framework majors" (#3113): pinned-stack packages vs the registries' stable lines. */
export async function getFrameworkDrift(repoPath: string): Promise<FrameworkDrift> {
  return getJson(`/api/readiness/drift?repo=${encodeURIComponent(repoPath)}`, "readiness-drift");
}

/** File the upgrade story (or get the open one back). */
export async function createUpgradeStory(repoPath: string): Promise<UpgradeStoryResult> {
  const r = await fetch(`/api/readiness/drift/story?repo=${encodeURIComponent(repoPath)}`, {
    method: "POST",
  });
  if (!r.ok) throw await failed(r, "readiness-drift-story");
  return r.json();
}

/** Open a PR adding Shepherd's `.shepherd-*` session artifacts to the repo's
 *  `.gitignore` (only for repos you can push to; otherwise they're already hidden
 *  locally via git exclude). Resolves to the server's outcome:
 *  - `applied` — a PR was opened (`prUrl` carries its link),
 *  - `already`  — the entries are already present in `.gitignore` (no-op),
 *  - `no-access` — a forge exists but no push access; hidden locally only,
 *  - `no-forge` — no git forge configured for the repo; hidden locally only.
 *  Throws the server's `{error}` body on a non-2xx response (see `failed`). */
export async function adoptGitignore(repoPath: string): Promise<{
  status: "applied" | "already" | "no-access" | "no-forge";
  prUrl?: string;
  error?: string;
}> {
  const r = await fetch(`/api/adopt-gitignore?repo=${encodeURIComponent(repoPath)}`, {
    method: "POST",
    headers: JSON_HEADERS,
  });
  if (!r.ok) throw await failed(r, "adopt-gitignore");
  return r.json();
}

/** A rule proposal is metadata; its values are not effective until merge. */
export type PendingRepoConfig = {
  number: number;
  url: string;
  changes: Partial<RepoConfig> & { leitrechner?: string | null };
};

export interface RepoLeitrechnerStatus {
  instanceId: string | null;
  name: string | null;
  role: "unassigned" | "local" | "remote" | "unknown";
  reachable: boolean | null;
  allowed: boolean;
  pauseReason: "remote_leitrechner" | "leitrechner_unreachable" | "config_refresh_failed" | null;
}

export type RepoConfigResponse = RepoConfig & {
  pendingRepoConfig?: PendingRepoConfig | null;
  /** Whether the save armed auto-merge on the pending PR; absent when unknown. */
  pendingRepoConfigAutoMerge?: "enabled" | "disallowed" | "failed" | "unsupported";
  fieldSources?: Partial<Record<keyof RepoConfig | "leitrechner", "repo" | "rechner">>;
  repoConfigCommit?: string | null;
  repoConfigBranch?: string | null;
  leitrechner?: string | null;
  leitrechnerStatus?: RepoLeitrechnerStatus;
  notifications?: { instanceId: string; name: string; ok: boolean; reason?: string }[];
  automationConfirmed?: boolean;
  automationRowExists?: boolean;
  /** The global default profile a `sandboxProfile: "inherit"` resolves to (#2100). */
  sandboxDefaultProfile?: SandboxProfile;
  /** What `egressIncludeStandard: "inherit"` resolves to, and the global standard hosts. */
  egressStandardDefault?: boolean;
  egressStandardHosts?: string[];
  /** Derived, read-only (#3221): GitHub repo where no workflow runs on pull requests. */
  noPrCi?: boolean;
  /** Only on a PUT that flipped `claudeAiConnectorsEnabled`: live Claude sessions restarting with
   *  the new setting now (settled) and after their current turn. */
  connectorRestart?: { now: number; later: number };
};

export interface RepoConfigProject {
  remoteSlug: string;
  machines: {
    instanceId: string;
    name: string;
    membership: "present" | "absent" | "unknown";
    reachable: boolean;
    config: RepoConfigResponse | null;
  }[];
}
export function getRepoConfigProject(remoteSlug: string): Promise<RepoConfigProject> {
  return getJson(
    `/api/repo-config/project?${new URLSearchParams({ remoteSlug })}`,
    "repo-config project",
  );
}

export async function getRepoConfig(repoPath: string): Promise<RepoConfigResponse> {
  return getJson(`/api/repo-config?repo=${encodeURIComponent(repoPath)}`, "repo-config");
}

/** Operator "Open shared browser" (ADR 0001): launch the repo's Shared Browser if needed and open
 *  a tab — at the session's dev origin when `sessionId` has a dev server, else about:blank. A
 *  refusal throws an {@link ApiError} whose `code` is `missing-binary`, `cap` or `launch-failed`
 *  (503); a disabled repo is a 409. */
export async function openRepoBrowser(
  repoPath: string,
  sessionId?: string,
): Promise<{ ok: true; url: string }> {
  const r = await fetch("/api/repo-browser/open", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ repo: repoPath, ...(sessionId ? { sessionId } : {}) }),
  });
  if (!r.ok) {
    flagIfUnauthorized(r.status);
    throw await failed(r, "repo-browser open");
  }
  return r.json();
}

/** Every field PUT /api/repo-config accepts (mirrors the server's parseRepoConfigPatch). The
 *  web client writes through RepoConfigStore.write() only — see reviews.svelte.ts. */
export type RepoConfigPatch = Partial<
  Pick<
    RepoConfig,
    | "criticEnabled"
    | "criticAllPrs"
    | "criticSmellLensEnabled"
    | "claudeReviewSkipsCritic"
    | "autoAddressEnabled"
    | "autopilotEnabled"
    | "autoDrainEnabled"
    | "autoMergeEnabled"
    | "buildQueueEnabled"
    | "planGateEnabled"
    | "draftMode"
    | "signoffAuthority"
    | "sandboxProfile"
    | "agentProvider"
    | "defaultModel"
    | "defaultEffort"
    | "defaultExecutionEffort"
    | "egressExtraHosts"
    | "sharedRepos"
    | "egressIncludeStandard"
    | "maxAuto"
    | "autoLabel"
    | "priorityLabels"
    | "usageCeilingPct"
    | "repoMode"
    | "manualStepsIssueEnabled"
    | "preWarmEpicLandingCi"
    | "epicClaimAutoRelease"
    | "claudeShipStewardDefer"
    | "mergeWithoutCi"
    | "epicStacksEnabled"
    | "labelDrainAlongsideEpics"
    | "sharedBrowserEnabled"
    | "browserAllowedHosts"
    | "claudeAiConnectorsEnabled"
    | "androidSdkEnabled"
    | "pluginAllowlist"
    | "skillAllowlist"
    | "hidden"
    | "pinned"
    | "previewStartScript"
    | "previewStartCommand"
    | "checkCommand"
    | "protectedPathsEnabled"
    | "protectedPaths"
    | "previewOpenMode"
    | "defaultTaskInstanceId"
    | "reviewFeedbackMode"
    | "reviewFeedbackBots"
    | "reviewFeedbackResolve"
    | "postgresMode"
    | "postgresBypassRls"
  >
> & { automationConfirmed?: boolean; leitrechner?: string | null };

export async function putRepoConfig(
  repoPath: string,
  patch: RepoConfigPatch,
): Promise<RepoConfigResponse> {
  const r = await fetch(`/api/repo-config?repo=${encodeURIComponent(repoPath)}`, {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
  if (!r.ok) throw await failed(r, "repo-config put");
  return r.json();
}

/** One allowlist choice (#3780): a plugin id or personal skill name, and the CLIs that have it. */
export interface AgentExtensionEntry {
  name: string;
  clis: AgentProvider[];
}

/** The operator's enabled plugins + personal skills a repo's allowlists pick from (#3780), merged
 *  across every CLI: the lists are shared, so one entry per name. */
export interface AgentExtensions {
  plugins: AgentExtensionEntry[];
  skills: AgentExtensionEntry[];
}

export async function getAgentExtensions(): Promise<AgentExtensions> {
  return getJson("/api/agent-extensions", "agent-extensions");
}

/** A repo's own coding CLI, default model, effort and execution effort as stored (#3447);
 *  "inherit" follows the global default. `repoPath` is the realpath the repo config keys on. */
export interface RepoRunDefaults {
  repoPath: string;
  name: string;
  agentProvider: RepoAgentProviderSetting;
  defaultModel: string;
  defaultEffort: string;
  defaultExecutionEffort: string;
}

/** The repos with at least one own value, sorted by name — Settings › Coding CLI's list. */
export async function getRepoRunDefaults(): Promise<{ repos: RepoRunDefaults[] }> {
  return getJson("/api/repo-run-defaults", "repo-run-defaults");
}

/** A repo with on-demand Postgres switched on (#4232). `repoPath` is the realpath the repo
 *  config keys on; `mode` is its stored mode (#4238, never off here). */
export interface PostgresRepo {
  repoPath: string;
  name: string;
  mode: Exclude<PostgresMode, "off">;
}

/** The repos with Postgres on (on-request or auto), sorted by name — Settings › Resources › Postgres's list. */
export async function getPostgresRepos(): Promise<{ repos: PostgresRepo[] }> {
  return getJson("/api/postgres/repos", "postgres-repos");
}

/** A repo explicitly on the unconfined `trusted` sandbox profile (#4586). */
export interface TrustedSandboxRepo {
  repoPath: string;
  name: string;
  autoDrainEnabled: boolean;
  autoMergeEnabled: boolean;
}

/** Settings › Session's move-to-standard nudge (#4586): `available` only where this host's bwrap
 *  self-test passes; repos exclude dismissed ones, drain/auto-merge first. */
export async function getTrustedSandboxRepos(): Promise<{
  available: boolean;
  repos: TrustedSandboxRepo[];
}> {
  return getJson("/api/sandbox/trusted-repos", "trusted-sandbox-repos");
}

/** Hide one repo from the move-to-standard nudge for good; its profile is unchanged. */
export async function dismissTrustedSandboxRepo(repoPath: string): Promise<void> {
  await postJson("/api/sandbox/trusted-repos/dismiss", { repoPath }, "trusted-sandbox-dismiss");
}

/** Project-bootstrap state of a repo (#3105) — mirrors the server's RepoBootstrapView. */
export interface RepoBootstrapView {
  state: "off" | "active" | "done";
  /** Current phase 1–5; every phase below it is complete. */
  phase: number;
  /** When the operator overrode the drain hold; null when no override is in force. */
  overrideAt: number | null;
  /** What still holds the drain (phases `P<n>`, then must-haves), even while overridden. */
  missing: string[];
  /** Off and the repo root has no package.json / Cargo.toml / Package.swift — offer bootstrap mode. */
  suggested: boolean;
  /** The proposed next attended step (#3112); null when off or done. Absent on old servers. */
  next?: RepoBootstrapNextStep | null;
  /** When the merge whose phase advance is held (#3411) was seen; null when nothing is held. */
  ciPendingAt?: number | null;
  /** A bootstrap merge's phase advance held until CI on the default branch is green (#3411):
   *  still waiting, or failed. null/absent when nothing is held. */
  ciHold?: "waiting" | "failed" | null;
}

/** What the operator starts next in a bootstrap (#3112): a bootstrap session (P1+P2 below phase
 *  3, else P3), the P4 epic authoring, or — phases done — the Readiness must-haves. */
export interface RepoBootstrapNextStep {
  kind: "bootstrap" | "epic" | "readiness";
  phase: number;
  /** A live session already on this step; the UI opens it instead of starting another. */
  sessionId: string | null;
}

export async function getRepoBootstrap(repoPath: string): Promise<RepoBootstrapView> {
  return getJson(`/api/repo-bootstrap?repo=${encodeURIComponent(repoPath)}`, "repo-bootstrap");
}

/** Switch bootstrap mode on/off (or move its phase). `done` is reached only via the exit check. */
export async function putRepoBootstrap(
  repoPath: string,
  patch: { state?: "off" | "active"; phase?: number },
): Promise<RepoBootstrapView> {
  const r = await fetch(`/api/repo-bootstrap?repo=${encodeURIComponent(repoPath)}`, {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
  if (!r.ok) throw await failed(r, "repo-bootstrap put");
  return r.json();
}

/** Grant (on) or revoke the logged operator override of the bootstrap drain hold. */
export async function overrideRepoBootstrap(
  repoPath: string,
  on: boolean,
): Promise<RepoBootstrapView> {
  const r = await fetch(`/api/repo-bootstrap/override?repo=${encodeURIComponent(repoPath)}`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ on }),
  });
  if (!r.ok) throw await failed(r, "repo-bootstrap override");
  return r.json();
}

export interface PrReviewerOptions {
  prNumber: number;
  repoSlug: string | null;
  isFork: boolean;
  logins: string[];
  source?: "collaborators" | "assignees";
  unavailable: boolean;
  requestedReviewers: string[];
  authorLogin: string | null;
  defaultReviewer: string | null;
  isDraft: boolean;
}

export async function getPrReviewers(id: string): Promise<PrReviewerOptions> {
  return getJson(`/api/sessions/${encodeURIComponent(id)}/git/reviewers`, "review-request");
}

export async function requestPrReview(
  id: string,
  prNumber: number,
  reviewer: string,
): Promise<{ ok: true; refreshPending?: boolean }> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(id)}/git/request-review`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ prNumber, reviewer }),
  });
  flagIfUnauthorized(res.status);
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.code ?? "review_request_failed");
  return data;
}

export async function getRepoRoles(repoPath: string): Promise<RepoRolesResult> {
  return getJson(`/api/repo-roles?repo=${encodeURIComponent(repoPath)}`, "repo-roles");
}

/** A default branch that refuses the direct push answers 200 with `pending` (the roles PR). */
export async function putRepoRoles(
  repoPath: string,
  patch: Partial<RepoRoles>,
): Promise<RepoRolesResult & { pushError?: string }> {
  const r = await fetch(`/api/repo-roles?repo=${encodeURIComponent(repoPath)}`, {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
  const data = (await r.json().catch(() => ({}))) as Partial<RepoRolesResult> & {
    pushError?: string;
  };
  // 502 carries a pushError (no auth / offline / the PR fallback failed) — return it so the
  // dialog can surface the failure rather than throwing an opaque error.
  if (!r.ok && !data.pushError) throw new Error(`repo-roles put failed: ${r.status}`);
  return {
    roles: data.roles ?? { reviewer: null, merger: null },
    me: data.me ?? null,
    pending: data.pending,
    mergeSettings: data.mergeSettings,
    pushError: data.pushError,
  };
}

/** Turn the repo's host auto-merge setting on (repo admin) and arm it on the open roles PR. */
export async function enableRepoRolesAutoMerge(
  repoPath: string,
): Promise<{ mergeSettings?: RepoMergeSettings; pending?: RepoRolesPending }> {
  const r = await fetch(`/api/repo-roles/auto-merge?repo=${encodeURIComponent(repoPath)}`, {
    method: "POST",
  });
  flagIfUnauthorized(r.status);
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(data?.error ?? `repo-roles auto-merge failed: ${r.status}`);
  return data ?? {};
}

/** The hosts the Autonomous egress firewall blocked for a repo, minus those it now allows (#3922). */
export async function getRepoEgressBlocks(repoPath: string): Promise<{ hosts: EgressBlock[] }> {
  return getJson(
    `/api/repo-egress-blocks?repo=${encodeURIComponent(repoPath)}`,
    "repo-egress-blocks",
  );
}

/** The repo's latest autonomous-tier dry run (#4598), or null before any. */
export async function getAutonomyProbe(repoPath: string): Promise<AutonomyProbe | null> {
  const r = await getJson<{ probe: AutonomyProbe | null }>(
    `/api/repo-autonomy-probe?repo=${encodeURIComponent(repoPath)}`,
    "repo-autonomy-probe",
  );
  return r.probe;
}

/** Start an autonomous-tier dry run (#4598). A running one rejects with code `probe-running`. */
export async function startAutonomyProbe(repoPath: string): Promise<{ sessionId: string }> {
  const r = await fetch(`/api/repo-autonomy-probe?repo=${encodeURIComponent(repoPath)}`, {
    method: "POST",
  });
  if (!r.ok) {
    flagIfUnauthorized(r.status);
    const body = (await r.json().catch(() => null)) as { error?: string; code?: string } | null;
    throw new ApiError(
      r.status,
      body?.error ?? `repo-autonomy-probe failed: ${r.status}`,
      body?.code,
    );
  }
  return r.json();
}

/** Registry hosts the repo's tracked lockfiles name, minus allowed and blocked-listed ones (#3927). */
export async function getRepoEgressSuggestions(
  repoPath: string,
): Promise<{ hosts: EgressSuggestion[] }> {
  return getJson(
    `/api/repo-egress-suggestions?repo=${encodeURIComponent(repoPath)}`,
    "repo-egress-suggestions",
  );
}

/** {@link failed} for the repo-secret routes, whose `{error}` IS the stable code
 *  (`invalid-name`, `reserved-name`, …): the {@link ApiError}'s `code` carries it. */
async function secretFailed(r: Response, label: string): Promise<Error> {
  const body = (await r.json().catch(() => null)) as { error?: string; code?: string } | null;
  return apiError(
    r.status,
    body ? { error: body.error, code: body.code ?? body.error } : null,
    `${label} failed: ${r.status}`,
  );
}

const repoSecretsUrl = (repoPath: string) =>
  `/api/repo-secrets?repo=${encodeURIComponent(repoPath)}`;

/** A repo's agent secrets (#4122): names and timestamps only, the server never returns a value. */
export async function listRepoSecrets(repoPath: string): Promise<RepoSecret[]> {
  const r = await fetch(repoSecretsUrl(repoPath));
  if (!r.ok) throw await secretFailed(r, "repo secrets");
  const body = (await r.json()) as { secrets?: RepoSecret[] };
  return body.secrets ?? [];
}

/** Save (add or replace) one agent secret. A refusal throws an {@link ApiError} whose `code` is
 *  the server's reason (`invalid-name`, `reserved-name`, `invalid-value`, `too-many`). */
export async function putRepoSecret(
  repoPath: string,
  name: string,
  value: string,
): Promise<{ name: string; updatedAt: number }> {
  const r = await fetch(repoSecretsUrl(repoPath), {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify({ name, value }),
  });
  if (!r.ok) throw await secretFailed(r, "repo secret save");
  return r.json();
}

/** Delete one agent secret; `deleted` is false when it was already gone. */
export async function deleteRepoSecret(
  repoPath: string,
  name: string,
): Promise<{ deleted: boolean }> {
  const r = await fetch(`${repoSecretsUrl(repoPath)}&name=${encodeURIComponent(name)}`, {
    method: "DELETE",
  });
  if (!r.ok) throw await secretFailed(r, "repo secret delete");
  return r.json();
}

export async function getRepoCollaborators(repoPath: string): Promise<{
  logins: string[];
  me: string | null;
  collaboratorsUnavailable: boolean;
  source?: "collaborators" | "assignees";
  repoSlug: string | null;
  isFork: boolean;
}> {
  return getJson(
    `/api/repo-collaborators?repo=${encodeURIComponent(repoPath)}`,
    "repo-collaborators",
  );
}

export async function getDrain(): Promise<DrainStatus[]> {
  return getJson("/api/drain", "drain");
}

export async function resolveDrainClaim(
  repoPath: string,
  issueNumber: number,
  action: "release" | "close",
): Promise<void> {
  const response = await fetch("/api/drain/claims/resolve", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repoPath, issueNumber, action, confirmUnknownOwnership: true }),
  });
  if (!response.ok) throw await failed(response, "claim resolution");
}

/** The backlog issues behind a repo's `queued` count — fetched lazily when the
 *  QueueStrip popover opens (the drain:status WS event stays count-only). */
export async function getDrainQueue(repoPath: string): Promise<QueuedItem[]> {
  return getJson(`/api/drain/queue?repo=${encodeURIComponent(repoPath)}`, "drain-queue");
}

export async function setSessionAutopilot(id: string, enabled: boolean | null): Promise<void> {
  const r = await fetch(`/api/sessions/${id}/autopilot`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!r.ok) throw new Error(`autopilot toggle failed: ${r.status}`);
}

/** Bootstrap: per-repo automerge status (mirrors GET /api/drain). */
export async function getAutoMerge(): Promise<AutoMergeStatus[]> {
  return getJson("/api/automerge", "automerge");
}

/** Snapshot of every session's build queue that has ≥1 step, keyed by session
 *  id (for the Herd list overview). Sessions with no steps are absent. */
export async function getBuildQueues(): Promise<Record<string, BuildQueue>> {
  const r = await fetch("/api/queues");
  if (!r.ok) throw await failed(r, "build queues");
  return r.json();
}

export async function getBuildQueue(sessionId: string, owner?: PlanOwner): Promise<BuildQueue> {
  const r = await planRequest(owner, `/api/sessions/${encodeURIComponent(sessionId)}/queue`);
  if (!r.ok) throw await failed(r, "build-queue");
  return r.json();
}

export async function putBuildQueue(
  sessionId: string,
  steps: { id?: string; title: string; detail?: string; status?: BuildStepStatus }[],
  owner?: PlanOwner,
): Promise<BuildQueue> {
  const r = await planRequest(owner, `/api/sessions/${encodeURIComponent(sessionId)}/queue`, {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify({ steps }),
  });
  if (!r.ok) throw await failed(r, "build-queue put");
  return r.json();
}

export async function approveBuildQueue(sessionId: string, owner?: PlanOwner): Promise<BuildQueue> {
  const r = await planRequest(
    owner,
    `/api/sessions/${encodeURIComponent(sessionId)}/queue/approve`,
    {
      method: "POST",
      headers: JSON_HEADERS,
    },
  );
  if (!r.ok) throw await failed(r, "build-queue approve");
  return r.json();
}

/** Read a session's epic draft (issue #1507), or null when none has been authored. */
export async function getEpicDraft(sessionId: string): Promise<EpicDraft | null> {
  return getJson(`/api/sessions/${encodeURIComponent(sessionId)}/epic-draft`, "epic-draft");
}

/** Approve an epic draft — the HARD GATE that materializes it into GitHub issues + links.
 *  `revision` is the draft revision the operator reviewed (#3324): the server refuses any other
 *  with a 409 whose {@link ApiError} `code` is `draft-changed`. Returns the created parent
 *  number/url + child numbers. */
export async function approveEpicDraft(
  sessionId: string,
  revision: number,
  landing?: EpicLanding,
): Promise<{ parentNumber: number; parentUrl: string; childNumbers: Record<string, number> }> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/epic-draft/approve`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(landing ? { revision, landing } : { revision }),
  });
  if (!r.ok) throw await reasonFailed(r, "epic-draft approve");
  return r.json();
}

/** Current "star us on GitHub?" nudge status. */
export async function getStarPrompt(): Promise<StarPromptStatus> {
  const r = await fetch("/api/star-prompt");
  if (!r.ok) throw await failed(r, "star prompt status");
  return r.json();
}

/** Resolve the star nudge: dismiss for good, snooze 3 days, or star the repo with
 *  the operator's gh account. Returns the fresh status (also pushed over the WS). */
export async function actStarPrompt(
  action: "dismiss" | "snooze" | "star",
): Promise<StarPromptStatus> {
  const r = await fetch("/api/star-prompt", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ action }),
  });
  if (!r.ok) throw await failed(r, "star prompt");
  return r.json();
}

/** Engage or undo the capacity failover of the default coding CLI. `engage` is refused with a
 *  409 when the server, on its own numbers, sees no offer — the popover's button was drawn from a
 *  snapshot that has since moved. */
export async function actProviderFailover(
  action: "engage" | "release",
): Promise<ProviderFailoverStatus> {
  const r = await fetch("/api/provider-failover", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ action }),
  });
  if (!r.ok) throw await failed(r, "provider failover");
  return r.json();
}

/** Start the session's dev-server preview.
 *  - `{ok, command, mode:"local"}` — Shepherd started the repo-local preview script.
 *  - `{ok, command, mode:"agent_setup"}` — directive sent; the agent will create the local script.
 *  - `{ok, command, mode:"agent"}` — legacy directive sent; the agent will start the server.
 *  - `{needCommand}` — no command auto-detected; caller must collect one and retry.
 *  - `{alreadyBound}` — a preview port is already live (benign race).
 *  Throws on 404 (unknown/dead session) or any other unexpected failure. */
export async function startPreview(
  id: string,
  command?: string,
): Promise<
  | { needCommand: true }
  | { alreadyBound: true }
  | {
      ok: true;
      command: string;
      mode?: "local" | "agent_setup" | "agent";
      alreadyRunning?: boolean;
      /** Process detection is dead/stale on this host (#1912): the start proceeds
       *  but the preview will never bind, so the caller should skip the pending
       *  guard and alert instead of showing a silently-expiring "started" toast. */
      probesUnavailable?: boolean;
    }
> {
  const r = await fetch(`/api/sessions/${id}/preview/start`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(command ? { command } : {}),
  });
  // Read the body exactly once — both 409 variants and ok all need it.
  const body = (await r.json().catch(() => ({}))) as {
    ok?: boolean;
    command?: string;
    error?: string;
    mode?: "local" | "agent_setup" | "agent";
    alreadyRunning?: boolean;
    probesUnavailable?: boolean;
  };
  if (r.ok) {
    const result: {
      ok: true;
      command: string;
      mode?: "local" | "agent_setup" | "agent";
      alreadyRunning?: boolean;
      probesUnavailable?: boolean;
    } = {
      ok: true,
      command: body.command ?? "",
    };
    if (body.mode !== undefined) result.mode = body.mode;
    if (body.alreadyRunning === true) result.alreadyRunning = true;
    if (body.probesUnavailable === true) result.probesUnavailable = true;
    return result;
  }
  if (r.status === 409 && body.error === "command_unknown") return { needCommand: true };
  if (r.status === 409 && body.error === "already_bound") return { alreadyBound: true };
  throw apiError(r.status, body, `startPreview failed: ${r.status}`);
}

/** Force-stop the previewed dev server (SIGKILL on the server side).
 *  - `{killed}` — signal dispatched to `killed` process(es) (signals-sent, NOT a death
 *    confirmation; the preview clears via the sweep when the port stops listening).
 *  - `{notBound:true}` — no live preview (benign race; already gone).
 *  - `{unsupported:true}` — this host can never signal a dev server (no process-probe
 *    backend with signal authority).
 *  - `{refused:true}` — it could signal, but not safely right now: the process snapshot
 *    was too old to authorize a kill, or the candidate could not be re-verified.
 *  The last two are deliberately NOT folded into `{killed:0}` — nothing was signalled
 *  and the server is still running, which is the opposite of what a zero kill count
 *  reads as.
 *  Throws on 404 (unknown session) or any other unexpected failure. */
export async function stopPreview(
  id: string,
): Promise<{ killed: number } | { notBound: true } | { unsupported: true } | { refused: true }> {
  const r = await fetch(`/api/sessions/${id}/preview/stop`, { method: "POST" });
  const body = (await r.json().catch(() => ({}))) as { killed?: number; error?: string };
  if (r.ok) return { killed: body.killed ?? 0 };
  if (r.status === 409 && body.error === "not_bound") return { notBound: true };
  if (r.status === 409 && body.error === "unsupported") return { unsupported: true };
  if (r.status === 409 && body.error === "refused") return { refused: true };
  throw apiError(r.status, body, `stopPreview failed: ${r.status}`);
}

// ── epics ──────────────────────────────────────────────────────────────────

/** Epic summaries for one repo. Sends `fresh=1` for the same reason as {@link listIssues}. */
export async function getEpics(
  repoPath: string,
): Promise<{ epics: EpicSummary[]; subIssues: number[] }> {
  return getJson(`/api/epics?repo=${encodeURIComponent(repoPath)}&fresh=1`, "get epics");
}

export async function getEpic(repoPath: string, parent: number): Promise<Epic> {
  return getJson(`/api/epic?repo=${encodeURIComponent(repoPath)}&parent=${parent}`, "get epic");
}

export async function diagnoseEpic(repoPath: string, parent: number): Promise<EpicDiagnosis> {
  return getJson(
    `/api/epic/diagnose?repo=${encodeURIComponent(repoPath)}&parent=${parent}`,
    "diagnose epic",
  );
}

/** #3453: what keeps the epic's children from starting unattended and the fixes that would. */
export async function getEpicAutoFix(repoPath: string, parent: number): Promise<EpicAutoBlockers> {
  return getJson(
    `/api/epic/auto-fix?repo=${encodeURIComponent(repoPath)}&parent=${parent}`,
    "get epic auto-fix",
  );
}

/** #3453: apply a fix the model offers enabled, one cause's own fix (#3456), or write back a fix's
 *  `previous` (Undo). Answers what the written fields held before and the model now. 409 = the
 *  fix is no longer offered. */
export async function applyEpicAutoFix(
  repoPath: string,
  parent: number,
  body:
    | { option: EpicAutoFixOptionId }
    | { cause: EpicAutoFixCauseCode }
    | { restore: EpicAutoFixState },
): Promise<EpicAutoFixResult> {
  const r = await fetch(
    `/api/epic/auto-fix?repo=${encodeURIComponent(repoPath)}&parent=${parent}`,
    { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) },
  );
  if (!r.ok) throw await failed(r, "apply epic auto-fix");
  return r.json();
}

export async function updateEpic(
  repoPath: string,
  parent: number,
  patch: Partial<
    Pick<
      EpicRun,
      | "mode"
      | "status"
      | "agentProvider"
      | "model"
      | "effort"
      | "ignoreUsageCeiling"
      | "landing"
      | "machine"
    >
  >,
  /** `requeueLeader`: a start that supersedes another epic puts it at the head of the epic queue.
   *  `noSupersede`: a start is refused (409) while another epic runs or is paused. */
  opts: { requeueLeader?: boolean; noSupersede?: boolean } = {},
): Promise<Epic> {
  const requeue = opts.requeueLeader ? "&requeueLeader=1" : "";
  const keep = opts.noSupersede ? "&noSupersede=1" : "";
  const r = await fetch(
    `/api/epic?repo=${encodeURIComponent(repoPath)}&parent=${parent}${requeue}${keep}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
  if (!r.ok) throw await failed(r, "update epic");
  return r.json();
}

/** Queue an epic behind the repo's leading one (#2624); it starts once the leader completes. */
export async function queueEpic(repoPath: string, parent: number): Promise<Epic> {
  const r = await fetch(`/api/epic/queue?repo=${encodeURIComponent(repoPath)}&parent=${parent}`, {
    method: "POST",
  });
  if (!r.ok) throw await failed(r, "queue epic");
  return r.json();
}

/** Take an epic out of the repo's epic queue. */
export async function unqueueEpic(repoPath: string, parent: number): Promise<Epic> {
  const r = await fetch(`/api/epic/queue?repo=${encodeURIComponent(repoPath)}&parent=${parent}`, {
    method: "DELETE",
  });
  if (!r.ok) throw await failed(r, "unqueue epic");
  return r.json();
}

/** Reorder the repo's epic queue (#2973): `order` holds every queued epic, new head first.
 *  409 when it isn't exactly the current queue (it changed meanwhile). */
export async function reorderEpicQueue(
  repoPath: string,
  order: number[],
): Promise<{ queued: number[] }> {
  const r = await fetch(`/api/epic/queue?repo=${encodeURIComponent(repoPath)}`, {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify({ order }),
  });
  if (!r.ok) throw await failed(r, "reorder epic queue");
  return r.json();
}

export async function approveEpicNext(repoPath: string, parent: number): Promise<Epic> {
  const r = await fetch(
    `/api/epic/approve-next?repo=${encodeURIComponent(repoPath)}&parent=${parent}`,
    { method: "POST" },
  );
  if (!r.ok) throw await failed(r, "approve next");
  return r.json();
}

/** #3101: "continue anyway" for the running epic's base hold — `base` lifts the stale/conflict
 *  hold until the default branch moves, `predecessor` the unlanded-predecessor hold. Non-2xx throws
 *  an {@link ApiError} whose `code` is the server's `reason` (`no-epic` · `transient`). */
export async function overrideEpicBaseHold(
  repoPath: string,
  parent: number,
  kind: "base" | "predecessor",
): Promise<void> {
  const r = await fetch(
    `/api/epic/base-override?repo=${encodeURIComponent(repoPath)}&parent=${parent}&kind=${kind}`,
    { method: "POST" },
  );
  if (!r.ok) throw await reasonFailed(r, "override epic base hold");
}

/** #3101: dispatch a base-rework agent for a conflict-held running epic. Non-2xx throws an
 *  {@link ApiError} whose `code` is the server's `reason` (`no-epic` · `not-conflicting` · `busy` ·
 *  `spawn-failed`). */
export async function reworkEpicBase(repoPath: string, parent: number): Promise<void> {
  const r = await fetch(
    `/api/epic/base-rework?repo=${encodeURIComponent(repoPath)}&parent=${parent}`,
    { method: "POST" },
  );
  if (!r.ok) throw await reasonFailed(r, "rework epic base");
}

export async function importEpic(
  repoPath: string,
  parent: number,
): Promise<{
  subIssuesAdded: number;
  dependenciesAdded: number;
  skipped: number;
  unresolved: number[];
}> {
  const r = await fetch(`/api/epic/import?repo=${encodeURIComponent(repoPath)}&parent=${parent}`, {
    method: "POST",
  });
  if (!r.ok) throw await failed(r, "import epic");
  return r.json();
}

export async function getCompletedEpics(repoPath?: string): Promise<CompletedEpic[]> {
  return getJson(
    `/api/epics/completed${repoPath ? `?repo=${encodeURIComponent(repoPath)}` : ""}`,
    "get completed epics",
  );
}

export async function dismissCompletedEpic(
  repoPath: string,
  parent: number,
): Promise<{ ok: boolean }> {
  return postJson(
    "/api/epics/completed/dismiss",
    { repo: repoPath, parent },
    "dismiss completed epic",
  );
}

/** #3838: confirm a succeeded epic. The server then clears it from the band (epic:completed-cleared);
 *  GET /api/epics/history keeps it. */
export async function acknowledgeCompletedEpic(
  repoPath: string,
  parent: number,
): Promise<{ ok: boolean }> {
  return postJson(
    "/api/epics/completed/acknowledge",
    { repo: repoPath, parent },
    "acknowledge completed epic",
  );
}

/** #3838: every epic whose run ended — succeeded (acknowledged or not) or closed without landing. */
export async function getEpicHistory(): Promise<CompletedEpic[]> {
  return getJson("/api/epics/history", "get epic history");
}

/** Acknowledge the migrations detected in a completed epic's landing PR (#645). Like dismiss,
 *  this clears the band row — one operator action both records the acknowledgement and dismisses. */
export async function ackEpicMigrations(
  repoPath: string,
  parent: number,
): Promise<{ ok: boolean }> {
  return postJson(
    "/api/epics/completed/ack-migrations",
    { repo: repoPath, parent },
    "acknowledge epic migrations",
  );
}

/** Acknowledge a session's manual operator steps (#1060), clearing the auto-merge gate. */
export async function ackManualSteps(sessionId: string): Promise<{ ok: boolean }> {
  return postJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/ack-manual-steps`,
    {},
    "acknowledge manual steps",
  );
}

/** Sign off the protected-path changes of the session PR's current head (#4587). The server
 *  answers 409 when `headSha` is no longer the PR's head. */
export async function signoffProtectedPaths(
  sessionId: string,
  headSha: string,
): Promise<{ ok: boolean }> {
  return postJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/signoff-protected-paths`,
    { headSha },
    "sign off protected paths",
  );
}

/** Propose protected paths from the repo's last `limit` merged PRs (#4599). Suggestions only —
 *  accepting one is a repo-config write. 409 when the forge can't list merged PRs or a run is
 *  already going. */
export async function proposeProtectedPaths(
  repo: string,
  limit: number,
): Promise<ProtectedPathProposals> {
  return postJson("/api/protected-path-proposals", { repo, limit }, "propose protected paths");
}

/** Durable post-merge steps (#1061): records still owing manual steps after merge (Owed lens). */
export async function getOutstandingManualSteps(): Promise<PostMergeSteps[]> {
  return getJson("/api/manual-steps/outstanding", "outstanding manual steps");
}

/** Tick or un-tick one materialized post-merge step; returns the updated record. */
export async function setManualStepDone(
  sessionId: string,
  stepId: string,
  done: boolean,
): Promise<PostMergeSteps> {
  return postJson(
    `/api/manual-steps/${encodeURIComponent(sessionId)}/steps/${encodeURIComponent(stepId)}`,
    { done },
    "update manual step",
  );
}

/** Dismiss a whole post-merge record (clear all its owed steps at once). */
export async function dismissManualSteps(sessionId: string): Promise<PostMergeSteps> {
  return postJson(
    `/api/manual-steps/${encodeURIComponent(sessionId)}/dismiss`,
    {},
    "dismiss manual steps",
  );
}

/** The server-built, fenced prompt for a new task on a record's open steps. */
export async function getOwedPrompt(sessionId: string): Promise<string> {
  const { prompt } = await getJson<{ prompt: string }>(
    `/api/manual-steps/${encodeURIComponent(sessionId)}/prompt`,
    "owed steps prompt",
  );
  return prompt;
}

/** Turn the live session's autopilot off and send it the record's open steps. */
export async function handOffOwedSteps(sessionId: string): Promise<void> {
  await postJson(
    `/api/manual-steps/${encodeURIComponent(sessionId)}/handoff`,
    {},
    "hand off owed steps",
  );
}

/** Merge the landing PR for a completed epic (#1039). Fails non-2xx on not-ready / not-open / no row
 *  (409), merge failure (502), or invalid input (400). On success the server emits an `epic:completed`
 *  WS event with the updated row (`landingState:"merged"`) so the band updates live. */
export async function landEpic(repoPath: string, parent: number): Promise<{ ok: boolean }> {
  return postJson("/api/epics/completed/land", { repo: repoPath, parent }, "land epic");
}

/** Dispatch a conflict-rework agent for a completed epic's conflicting landing PR (#1841): rebases
 *  the integration branch onto the default branch, resolves conflicts and force-with-lease pushes
 *  it (no PR). 202 → dispatched. Non-2xx throws an {@link ApiError} whose `code` is the server's
 *  `reason` (`no-landing` · `repairing` · `not-conflicting` · `busy` · `unsupported` ·
 *  `spawn-failed`), so callers can pick copy without message-matching. */
export async function resolveLandingConflicts(
  repoPath: string,
  parent: number,
): Promise<{ ok: boolean }> {
  const r = await fetch("/api/epics/completed/resolve-conflicts", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ repo: repoPath, parent }),
  });
  if (!r.ok) throw await reasonFailed(r, "resolve landing conflicts");
  return r.json();
}

/** Dispatch a CI-repair agent for a completed epic's red landing PR (#2872): it fixes the red checks
 *  and pushes straight to the integration branch (no new PR). 202 → dispatched. Non-2xx throws an
 *  {@link ApiError} whose `code` is the server's `reason` (`no-landing` · `repairing` · `not-red` ·
 *  `busy` · `unsupported` · `spawn-failed`). */
export async function repairLandingCi(repoPath: string, parent: number): Promise<{ ok: boolean }> {
  const r = await fetch("/api/epics/completed/repair-ci", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ repo: repoPath, parent }),
  });
  if (!r.ok) throw await reasonFailed(r, "repair landing CI");
  return r.json();
}

/** Manually trigger the PR-gated doc agent for a repo. 202 → started; 409 → skipped
 *  (with the server's reason); other non-2xx throws. */
export async function triggerDocAgent(
  repoPath: string,
): Promise<{ started: boolean; reason?: string }> {
  const r = await fetch(`/api/doc-agent?repo=${encodeURIComponent(repoPath)}`, {
    method: "POST",
    headers: JSON_HEADERS,
  });
  if (r.status === 202) return { started: true };
  if (r.status === 409) {
    const body = await r.json().catch(() => ({}) as Record<string, unknown>);
    return { started: false, reason: body.reason as string };
  }
  throw await failed(r, "doc agent");
}

export async function getDocAgentRuns(
  repoPath: string,
): Promise<{ running: boolean; runs: DocAgentRun[] }> {
  const r = await fetch(`/api/doc-agent/runs?repo=${encodeURIComponent(repoPath)}`);
  if (!r.ok) throw await failed(r, "doc agent runs");
  return r.json() as Promise<{ running: boolean; runs: DocAgentRun[] }>;
}

// ── Operator Assistant (#1446) ──────────────────────────────────────────────

/** Whether the Operator Assistant can run, why not, and its live row (client bootstrap). */
export async function getOperatorAssistant(): Promise<OperatorAssistantState> {
  const r = await fetch("/api/operator-assistant");
  if (!r.ok) throw await failed(r, "operator assistant");
  return r.json();
}

/** POST an Operator Assistant lifecycle route for one scope: a repo's assistant, or the global one
 *  (`repo` null — no body, as before repo assistants). A 503 (`claude` missing, herdr unreachable)
 *  throws an {@link ApiError} whose `code` is the server's `reason` — read it with
 *  {@link operatorAssistantUnavailableReason}. */
async function postOperatorAssistant<T = { session: Session }>(
  url: string,
  label: string,
  repo: string | null,
): Promise<T> {
  const body = repo === null ? undefined : JSON.stringify({ repo });
  const r = await fetch(url, { method: "POST", headers: JSON_HEADERS, body });
  if (!r.ok) throw await reasonFailed(r, label);
  return r.json();
}

/** Return the live assistant of a scope, spawning it on first use or resuming it when its agent is
 *  gone. `repo` null is the global assistant. */
export function ensureOperatorAssistant(repo: string | null = null): Promise<{ session: Session }> {
  return postOperatorAssistant("/api/operator-assistant", "operator assistant", repo);
}

/** New conversation: archive the scope's current assistant and spawn a fresh one. */
export function resetOperatorAssistant(repo: string | null = null): Promise<{ session: Session }> {
  return postOperatorAssistant("/api/operator-assistant/reset", "operator assistant reset", repo);
}

/** End a repo's assistant (archive it). The global assistant is never ended, only reset. */
export function closeOperatorAssistant(repo: string): Promise<{ ok: true }> {
  return postOperatorAssistant("/api/operator-assistant/close", "operator assistant close", repo);
}

/** The unavailable reason carried by a failed ensure/reset, or null for any other failure. */
export function operatorAssistantUnavailableReason(
  e: unknown,
): OperatorAssistantUnavailableReason | null {
  if (!(e instanceof ApiError) || e.status !== 503) return null;
  return [
    "claude_missing",
    "codex_missing",
    "herdr_unreachable",
    "disabled",
    "capacity",
    "runtime_unsupported",
    "model_unsupported",
  ].includes(e.code ?? "")
    ? (e.code as OperatorAssistantUnavailableReason)
    : null;
}

// ── Operator schedules (#3469) ──

/** One repo's schedules, or every repo's when `repoPath` is omitted (#3475). */
export async function listSchedules(repoPath?: string): Promise<Schedule[]> {
  const query = repoPath ? `?repo=${encodeURIComponent(repoPath)}` : "";
  const body = await getJson<{ schedules: Schedule[] }>(`/api/schedules${query}`, "schedules");
  return body.schedules;
}

/** A schedule's runs, newest first (the server keeps at most 50 in this response). */
export async function listScheduleRuns(id: string): Promise<ScheduleRun[]> {
  const body = await getJson<{ runs: ScheduleRun[] }>(
    `/api/schedules/${encodeURIComponent(id)}/runs`,
    "schedule history",
  );
  return body.runs;
}

async function scheduleWrite(
  method: string,
  path: string,
  label: string,
  body?: unknown,
): Promise<Response> {
  const r = await fetch(path, {
    method,
    ...(body !== undefined && { headers: JSON_HEADERS, body: JSON.stringify(body) }),
  });
  if (!r.ok) throw await failed(r, label);
  return r;
}

export async function createSchedule(input: ScheduleInput): Promise<Schedule> {
  return (await scheduleWrite("POST", "/api/schedules", "schedule create", input)).json();
}

export async function patchSchedule(
  id: string,
  patch: Partial<Omit<ScheduleInput, "repoPath">>,
): Promise<Schedule> {
  const path = `/api/schedules/${encodeURIComponent(id)}`;
  return (await scheduleWrite("PATCH", path, "schedule update", patch)).json();
}

export async function deleteSchedule(id: string): Promise<void> {
  await scheduleWrite("DELETE", `/api/schedules/${encodeURIComponent(id)}`, "schedule delete");
}

/** Fire a schedule now; the run can still come back `skipped:overlap`. */
export async function runScheduleNow(id: string): Promise<ScheduleRun> {
  const path = `/api/schedules/${encodeURIComponent(id)}/run`;
  return (await scheduleWrite("POST", path, "schedule run")).json();
}

export const putAssistantRuntime = (
  assistantRuntime: AssistantRuntimeSettings,
): Promise<{ assistantRuntime: AssistantRuntimeSettings }> => patchSettings({ assistantRuntime });

export const switchOperatorAssistants = (): Promise<{
  switches: Record<string, AssistantSwitchState>;
}> => postOperatorAssistant("/api/operator-assistant/switch", "assistant runtime switch", null);

/** Settings → Resources → Postgres (#4232): every field optional. */
export const putPostgresSettings = (
  postgres: Partial<import("./types").PostgresSettings>,
): Promise<{ postgres: import("./types").PostgresSettings }> => patchSettings({ postgres });

export const putHeavyResources = (
  heavySlot: Partial<
    Omit<import("./types").HeavyResourceSettings, "defaults" | "peaks" | "runScope">
  >,
): Promise<{ heavySlot: import("./types").HeavyResourceSettings }> => patchSettings({ heavySlot });
