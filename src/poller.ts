import { codexCapacityInterrupted } from "./codex-capacity";
import { assistantCodexHome } from "./operator-assistant-codex";
import { findCodexRolloutById } from "./codex-session-id";
import type { SessionStore } from "./store";
import type { LivenessState, Session } from "./types";
import {
  classifyLiveness,
  deriveHerdrState,
  isAutoRevivable,
  mapState,
  matchAgents,
  needsAccountRedrive,
  sanitizeHerdrAgentName,
  tabLabelMap,
  type HerdrDriver,
  type HerdrAgent,
  type IHerdrDriver,
  type PositionedPaneHistory,
  type PushableAgentState,
} from "./herdr";
import type { SandboxProfile } from "./sandbox";
import { herdrUsesExternalRegistrationSpawn } from "./herdr-capabilities";
import {
  classifyBlocked,
  hasActiveSpinner,
  hasClaudeNormalPrompt,
  hasClaudePlanDeparture,
  hasQueuedInput,
  matchesClaudeAskMenu,
  matchesClaudeAskReceipt,
  matchesClaudeAskReview,
  matchesClaudePlanMenu,
  promoteDemotedMenu,
  promptAnswerable,
  promptFingerprint,
  promptText,
  quotaBlockReason,
  tailLines,
  type BlockPrompt,
  type BlockReason,
  type UnidentifiedBlock,
} from "./blocked";
import { BACKSTOP_GATED_SHAPES, type BlockBackstop } from "./block-backstop";
import { DEFAULT_STALL } from "./stall";
import { jsonlPathFor, resumeSignalFrom, type ResumeSignal } from "./usage";
import {
  claudeRuntimeIdentity,
  readTranscriptSignals,
  STRIP_WINDOW_MS,
  type SessionActivity,
} from "./activity-signal";
import { readTranscriptTail } from "./activity";
import type { PendingAsk } from "./ask-user-question";
import { projectNativeQuestions, type NativeAskDetail } from "./session-attention";
import type { CodexQuestionTracker } from "./codex-questions";
import type { PendingPlan } from "./plan-approval";
import { detectAuthUrl, detectPendingAuthUrl, detectLoginAuthUrl } from "./auth-url";
import { MAIN_SESSION_CACHE_TTL } from "./pricing";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { classifyHalt, assistantSideText } from "./usage-halt";
import type { UsageLimits } from "./usage-limits";
import { maintenance } from "./maintenance";
import {
  scanListeningPortsByWorktree,
  scanClaudeAliveByWorktree,
  scanBackgroundShellsByWorktree,
  type ListenerScanTarget,
  type WorktreeListeners,
} from "./process-reaper";
import { resolveDevPort } from "./preview";
import { agentTmpDir } from "./tmp-sweep";
import { config } from "./config";
import { SessionLiveness, type LivenessOutcome, type TranscriptSignals } from "./session-liveness";
import { CodexTranscriptLocator, readCodexTranscriptSignals } from "./codex-activity";
import { isOperatorAssistant } from "./operator-assistant-core";
import { isShelved } from "./shelve";
import type { NetnsDevForwarder } from "./netns-dev-forward";
import { backoffDelay } from "./async";

const STALL_SIG = "stall"; // fixed signature → a stall fires once per episode
const AUTH_SIG = "auth"; // fixed signature → a resting MCP-auth block fires once per episode
const QUOTA_SIG = "quota"; // fixed signature → a quota block fires once per episode

type ClaudeAskObservation = {
  ask: PendingAsk;
  terminal: string;
  history?: Omit<PositionedPaneHistory, "previous">;
  answers?: Record<string, string>;
  departed?: boolean;
};

type ClaudePlanObservation = {
  toolUseId: string;
  terminal: string;
  history?: PositionedPaneHistory | null;
  visible: boolean;
  departed: boolean;
  succeeded?: boolean;
};

function appendedPaneHistory(
  prior: Omit<PositionedPaneHistory, "previous"> | null | undefined,
  history: PositionedPaneHistory | null | undefined,
): string | null {
  return prior &&
    history?.previous &&
    history.paneId === prior.paneId &&
    history.terminalId === prior.terminalId &&
    history.width === prior.width &&
    history.origin === prior.origin &&
    history.boundary > prior.boundary &&
    history.previous.preceding === prior.preceding
    ? history.previous.appended
    : null;
}

/**
 * Notification `notification_type`s that assert an awaiting-input edge (Phase 1,
 * issue #704). Deliberately a small, named constant because under
 * `--dangerously-skip-permissions` (how Shepherd spawns every agent) tool-permission
 * prompts are suppressed, so it was unclear whether the real pausing cases emit a
 * usable edge. CONFIRMED by the Phase-0 live spike (2026-06-15): BOTH interactive-pause
 * cases — an `AskUserQuestion` pause AND an `ExitPlanMode`/plan-approval prompt — fire
 * `Notification(permission_prompt)` even under skip-permissions, so this single type
 * covers them. If some future pausing case emitted a different type, the block trigger
 * would simply stay dormant for it and detection would cleanly degrade to the
 * existing `herdr-blocked → classifyBlocked` fallback — the intended no-regression
 * path. `idle_prompt` is deliberately NOT here (idle is handled
 * by herdr mapping).
 */
const BLOCK_NOTIFICATION_TYPES = new Set(["permission_prompt"]);

/** #2779: how long after a PreToolUse(AskUserQuestion|ExitPlanMode) an `awaiting-input` reading is
 *  withheld while the dialog paints. The hook lands ~6 s before the Notification
 *  (docs/research/claude-code-pretooluse-dialogs.md), possibly before the dialog is on screen, and an
 *  announced `awaiting-input` is steerable — autopilot's Enter would answer the dialog painting
 *  under it. Past this, classification is back to normal, so a dialog that never reads as a menu (or
 *  was cancelled with no PostToolUse) cannot hold the session's blocks back. */
const DIALOG_PAINT_GRACE_MS = 10_000;

/** Pairing horizon for the observe-only Stop↔herdr-done window (issue #713): a Stop and a
 *  done-flip more than this apart are treated as unrelated turns and never paired. */
const STOP_WINDOW_MAX_MS = 30_000;
/** A Claude agent reaped within this long of its spawn with no transcript died at launch. */
const LAUNCH_FAIL_WINDOW_MS = 120_000;
/** A Shepherd-owned session never observed working reads `working` for this long after its
 *  creation: a fresh spawn boots before its first spinner or hook lands. Past it, an unobserved
 *  session (one found at rest after a Shepherd restart) gets the normal idle confirm. */
const SPAWN_WORKING_GRACE_MS = 60_000;

/** Clean-terminal pane sweep cadence: `pane list` costs a herdr round-trip, and shell-exit
 *  detection tolerates seconds of latency (archive needs 2 confirmed-gone sweeps anyway). */
const TERMINAL_PANE_SWEEP_MS = 5_000;

/** Codex session-id capture back-off: after a missed rescan, wait `BASE << misses` (capped) before the
 *  next scan. A rollout normally appears within seconds of spawn, so early retries stay quick; a
 *  never-matching session widens to one scan per ~2 min instead of every 1 s tick. */
const CODEX_CAPTURE_BACKOFF_BASE_MS = 2_000;
const CODEX_CAPTURE_BACKOFF_MAX_MS = 120_000;

/**
 * Injectable preview wiring: service + throttle cadence + scan/pick overrides.
 * Defaults to the real implementations; tests inject fakes to avoid /proc + network.
 */
export interface PreviewWiring {
  service: {
    ensure(sessionId: string, devPort: number): number | null;
    release(sessionId: string): void;
    converge(active: Array<{ sessionId: string; devPort: number; upstreamPort?: number }>): void;
    snapshot(): Record<string, { previewPort: number | null }>;
    /** Ms since last proxy activity for a bound session, null if unbound.
     *  Optional so existing fake `service` literals in tests still compile. */
    idleSince?(sessionId: string, now: number): number | null;
    /** True for ports the preview proxy must never target (own listeners, slot range). */
    isReservedPort?(port: number): boolean;
  };
  sweepMs: number;
  /** Refresh the probe snapshot cell before a sweep reads it (darwin; no-op on
   *  Linux/fakes). Drives BOTH sweeps: called (coalesced) from `tick()` on the
   *  union filter, so the liveness sweep — which has no wiring of its own — is
   *  covered too. Defaults to `deps.reaper`-backed refresh in index.ts. */
  refresh?: (opts?: { force?: boolean }) => Promise<void>;
  /** Batched /proc scan: builds the inode→port map ONCE and resolves all sessions.
   *  Defaults to the real `scanListeningPortsByWorktree`. Returns `null` when the
   *  snapshot backend cannot support a negative verdict (darwin, stale/none cell) —
   *  the sweep must then leave bound listeners untouched, not tear them down. */
  scan: (targets: ListenerScanTarget[]) => Map<string, WorktreeListeners> | null;
  /** Pick the primary dev port from a set of listening ports for a given worktree.
   *  Defaults to `resolveDevPort`, which honors the agent-declared `.shepherd-preview`
   *  hint (if listening + HTTP-live) and otherwise falls back to the primary-port heuristic.
   *  `hintDirs` is worktree-root-first; see `resolveDevPort`. */
  pick: (ports: number[], hintDirs: string[]) => Promise<number | null>;
  /** An egress-confined session's dev server lives in its netns, invisible to `scan` (#2902):
   *  its dev port comes from the netns probe and the listener relays to the slirp host forward.
   *  Absent = such sessions get no preview (never a relay to a same-numbered host port). */
  netns?: Pick<NetnsDevForwarder, "devPort" | "forward">;
  /** Opt-in idle-stop. idleMs > 0 enables it; `stop` signals a session's dev-server
   *  process (wired to SessionService.stopPreview in index.ts). Returns the stop
   *  outcome. The two that signalled NOTHING must NOT advance the escalation ladder:
   *  `"unsupported"` (this host can never signal — `nullProbes`/Windows) and
   *  `"refused"` (a snapshot backend that could not do so safely this time — darwin
   *  past its kill-age bound, or a candidate that failed live re-verification). Since
   *  #1922 darwin returns the latter, never the former. Absent = disabled. */
  idleStop?: {
    idleMs: number;
    stop: (sessionId: string, signal: NodeJS.Signals) => StopPreviewOutcome | void;
  };
}

/** Outcome of a preview-stop attempt, folded from `SessionService.stopPreview`. The
 *  poller only distinguishes the two outcomes that signalled NOTHING — `"unsupported"`
 *  (this host can never signal) and `"refused"` (it could not do so safely this time) —
 *  from everything else. Neither may advance the ladder. */
export type StopPreviewOutcome = {
  result: "stopped" | "not_bound" | "not_found" | "unsupported" | "refused";
  killed: number;
} | void;

/**
 * Injectable claude-liveness wiring: emits when a session's worktree gains/loses
 * a live `claude` process. Defaults to the real /proc scan; tests inject fakes.
 */
export interface LivenessWiring {
  /** Single /proc pass answering "does a claude process live in this worktree?".
   *  Returns `null` when the snapshot backend cannot support a negative verdict
   *  (darwin, stale/none cell): a false here DRIVES husk/stranded + auto-revive, so
   *  `null` means "unknown", and the sweep must skip rather than coerce to false. */
  scan: (worktrees: string[]) => Map<string, boolean> | null;
  sweepMs: number;
  /** Emitted on a liveness change. `alive` is the raw /proc bit (retained for old clients across an
   *  update); `liveness` is the folded 3-state (alive/husk/stranded) the new UI consumes. */
  onChange: (id: string, alive: boolean, liveness: LivenessState) => void;
}

/** How long one rest episode may stay background-busy before the flag gives up and the
 *  session becomes Ready anyway (a never-exiting watcher must not hide it forever). */
export const BACKGROUND_BUSY_CAP_MS = 30 * 60_000;

export interface BackgroundBusyWiring {
  /** Commands of non-listening Claude background Bash shells per worktree. `null` = the probe
   *  can't tell (non-linux, stale snapshot) → state is left untouched, never coerced to "none". */
  scan: (worktrees: string[]) => Map<string, string[]> | null;
  sweepMs: number;
  /** Emitted when a resting session's background-busy flag flips. */
  onChange: (id: string, busy: boolean) => void;
}

/** The push-hook signal pipeline (activity / notification / session-start) must be active whenever
 *  herdr can't advance `agent_status` for us. On the 0.7.5 external-registration path it never does
 *  (sandboxed agents it can't observe; trusted agents defer to the client-pinned state), AND claude's
 *  real session id is unknown there (#1889) so the transcript-based activity probe can't run either.
 *  The hooks are then the ONLY source of working/idle/blocked edges Shepherd pushes back, so the
 *  `hooksSignals` kill switch cannot turn them off there. ≤0.7.4 keeps herdr's own detection + the
 *  transcript probe, so the flag still governs on those versions — it just defaults ON now (#740).
 *
 *  THE single gate for every push-signal consumer in this file. Read it rather than
 *  `config.hooksSignals` directly: the raw flag misses the ≥0.7.5 override, which used to leave the
 *  feature half-on (events ingested, but the #713 stop-window measurement and the probe's
 *  redundant-emit suppression silently inert). */
/** Fill a partial background-shell wiring with the real defaults (/proc scan, preview cadence). */
function resolveBackgroundBusyWiring(
  partial: Partial<BackgroundBusyWiring> | undefined,
): BackgroundBusyWiring {
  return {
    scan: partial?.scan ?? ((worktrees) => scanBackgroundShellsByWorktree(worktrees)),
    sweepMs: partial?.sweepMs ?? config.previewSweepMs,
    onChange: partial?.onChange ?? (() => {}),
  };
}

/** Merge supplied preview overrides with real defaults. When preview is omitted entirely
 *  this is a no-op wiring so tick() never throws on undefined access. */
function resolvePreviewWiring(preview: Partial<PreviewWiring> | undefined): PreviewWiring {
  return {
    service: preview?.service ?? {
      ensure: () => null,
      release: () => {},
      converge: () => {},
      snapshot: () => ({}),
      idleSince: () => null,
    },
    sweepMs: preview?.sweepMs ?? config.previewSweepMs,
    refresh: preview?.refresh,
    scan:
      preview?.scan ??
      ((targets) => scanListeningPortsByWorktree(targets, undefined, agentTmpDir())),
    pick: preview?.pick ?? ((ports, hintDirs) => resolveDevPort(ports, hintDirs)),
    netns: preview?.netns,
    idleStop: preview?.idleStop,
  };
}

function hookSignalsActive(): boolean {
  return config.hooksSignals || herdrUsesExternalRegistrationSpawn();
}

/** A genuinely sandboxed session — a non-`trusted` profile actually applied AND not degraded to
 *  unconfined. Never push state for any other session: a push claims authority and freezes herdr's
 *  own detection. See docs/adr/0002-shepherd-owns-status-only-for-sandboxed-sessions.md. */
function isSandboxedSession(s: {
  sandboxApplied: SandboxProfile | null;
  sandboxDegraded: boolean;
}): boolean {
  return s.sandboxApplied != null && s.sandboxApplied !== "trusted" && !s.sandboxDegraded;
}

/** Bounded tail read + auth-URL detection for a session's transcript; the default
 *  `detectAuth` wiring. Missing/unreadable transcript (or no claude session yet) ⇒ null. */
function readAuthUrl(s: Session): string | null {
  if (!s.claudeSessionId) return null;
  try {
    return detectAuthUrl(
      readTranscriptTail(jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir)),
    );
  } catch {
    return null;
  }
}

/**
 * Price a resume of a session that has just parked (default `readResumeSignal` seam, #2042).
 *
 * Claude-only: a Codex rollout carries no cache-write premium to model, so there is nothing to
 * warn about. One bounded tail read serves both the model and the reading — only the LAST
 * main-thread record matters and it is always at the end of the file, so the tail is not a
 * compromise here.
 *
 * The model is the one the transcript last named, which is what a resume will actually run on —
 * not the session's historically dominant model, and not the configured `model` (null whenever the
 * operator left the picker on default). Falls back to the persisted observed identity.
 *
 * TTL is the main session's in both auth modes (MAIN_SESSION_CACHE_TTL: a subscription gets the
 * hour by default, api-key mode asks for it in the spawn overlay). It under-warns rather than
 * over-warns if the real TTL is shorter (plan overage, or an operator's own TTL override), which is
 * the safe direction.
 */
function readParkedResumeSignal(s: Session): ResumeSignal | null {
  if ((s.agentProvider ?? "claude") === "codex" || !s.claudeSessionId) return null;
  let text: string;
  try {
    text = readTranscriptTail(jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir));
  } catch {
    return null; // transcript absent/unreadable — nothing to price
  }
  const model = claudeRuntimeIdentity(text).runtimeModel ?? s.runtimeModel ?? null;
  return resumeSignalFrom(text.split("\n"), model, MAIN_SESSION_CACHE_TTL);
}

/** Transcript mtime for the resting-auth probe (default `authMtime` seam). Missing/unreadable
 *  transcript (or no claude session yet) ⇒ null. Used to gate the (bounded) resting read to
 *  ticks where the transcript actually changed. */
function readRestingAuthMtime(s: Session): number | null {
  if (!s.claudeSessionId) return null;
  try {
    return statSync(jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir)).mtimeMs;
  } catch {
    return null;
  }
}

/** Single bounded tail read → freshness-gated auth URL + context tail (default `detectRestingAuth`
 *  seam). One read serves both the URL and the block's tail lines. */
function readRestingAuth(s: Session): { url: string | null; tail: string[] } {
  if (!s.claudeSessionId) return { url: null, tail: [] };
  try {
    const raw = readTranscriptTail(
      jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir),
    );
    return { url: detectPendingAuthUrl(raw), tail: tailLines(assistantSideText(raw)) };
  } catch {
    return { url: null, tail: [] };
  }
}

export class StatusPoller {
  /** Fire-and-forget re-drive of a herdr-restored account pane (wired to service.reDriveAccount in
   *  index.ts). Left undefined in tests that don't exercise it. */
  reDrive?: (id: string) => void;

  /** Fire-and-forget autonomous auto-revive of a STRANDED default-account session (wired to
   *  service.reviveStranded in index.ts). Resolves "revived" on success, "failed" for a retryable
   *  attempt, "gaveup" once the service's bounded cap is reached (the poller then stops dispatching +
   *  counting that id). Left undefined in tests that don't exercise it; a no-op when
   *  `config.autoReviveEnabled` is off. */
  revive?: (id: string) => Promise<"revived" | "failed" | "gaveup">;
  /** Coalesced daemon-restart signal — fired with the current stranded count when the stranded set
   *  grows (a session newly enters it). Wired in index.ts to emit `app:sessions-stranded`. */
  onStrandedGrew?: (count: number) => void;
  /** Fired after each autonomous auto-revive completes, carrying the running default-account
   *  revived/failed totals for the current restart episode. Wired to emit `app:auto-revived`. */
  onAutoRevived?: (revived: number, failed: number) => void;

  /**
   * The decision-model backstop behind the block regexes (#2375), wired in index.ts when a judge key
   * is configured. Unset ⇒ the judge path does not exist and block emission is byte-identical to
   * before it landed — which is what the default (`blockJudgeMode = "off"`) and every existing
   * poller test get.
   */
  blockBackstop?: BlockBackstop;

  /** Fire-and-forget best-effort seed of a running Codex session's provider-native id (wired to
   *  service.captureCodexSessionId in index.ts). No-op for non-Codex / legacy unmarked / already-seeded
   *  sessions. Returns `true` when it was an applicable attempt that still missed (used to back off the
   *  per-session rescan cadence below). Left undefined in tests that don't exercise it. */
  captureCodexSessionId?: (s: Session) => boolean;

  /**
   * Resting-session (done/idle) MCP-auth detection seams, public + assignable (mirrors `reDrive`)
   * so tests can drive the mtime/URL sequence deterministically without touching disk:
   *  - `authMtime`: the transcript's current mtime — a change gates the bounded read below.
   *  - `detectRestingAuth`: one bounded tail read → freshness-gated URL + context tail.
   * Production leaves the real-file defaults.
   */
  authMtime: (s: Session) => number | null = readRestingAuthMtime;
  detectRestingAuth: (s: Session) => { url: string | null; tail: string[] } = readRestingAuth;

  private timer: ReturnType<typeof setInterval> | null = null;
  /** Re-entrancy guard for `tick()`: async since `listAsync()` goes over the socket,
   *  so a slow read could otherwise overlap the next 1s fire. */
  private ticking = false;
  private lastReadAt = new Map<string, number>();
  private lastSig = new Map<string, string>();
  /** Last-emitted block reason per session (parallel to `lastActivity`), for client
   *  bootstrap via `blockSnapshot()`. Maintained by `emitBlock`; blocks are otherwise
   *  edge-emitted and would be absent on a fresh page load / push-then-open. */
  private lastBlockReason = new Map<string, BlockReason>();
  /** #4782: the prompt each announced block asks. Its id lasts while the fingerprint does. */
  private prompts = new Map<string, { id: string; fingerprint: string }>();
  /** #3165: the AskUserQuestion dialog each session's agent is waiting on, from the PreToolUse
   *  hook. `emitBlock` attaches it to an announced `menu` block as `ask` until a PostToolUse with
   *  the same tool_use_id, the clear of the block that carried it, a Stop/SessionEnd or the next ask
   *  ends it. Hook-only: the transcript holds no tool_use while the dialog is open. */
  private pendingAsk = new Map<string, PendingAsk>();
  private confirmedClaudeAsks = new Map<string, string>();
  /** Keep the observed occurrence after it closes to disambiguate a matching successor menu. */
  private lastClaudeAsk = new Map<string, ClaudeAskObservation>();
  /** #4219: asks whose answer the server is typing right now (session → toolUseId). A block clear
   *  while held keeps the ask: the pane redrawing under our own keys is not the dialog ending. */
  private askHolds = new Map<string, string>();
  private codexQuestionsMissingSince = new Map<string, number>();
  private nativeAttention = new Map<string, string>();
  onNativeAttentionChanged?: (id: string) => void;
  codexQuestions?: Pick<
    CodexQuestionTracker,
    "refresh" | "observe" | "pending" | "pendingNative" | "recheck" | "prune"
  >;
  /** #2779: the ExitPlanMode approval dialog each session's agent is waiting on, from the
   *  PreToolUse hook — same lifecycle as `pendingAsk`, attached as `plan`. A rejected plan sends no
   *  PostToolUse, so it ends with the clear of the block that carried it or a Stop/SessionEnd. */
  private pendingPlan = new Map<string, { toolUseId: string; payload?: PendingPlan }>();
  private lastClaudePlan = new Map<string, ClaudePlanObservation>();
  /** #1891: last lifecycle state pushed to herdr per session, for push-on-change dedup. */
  private lastPushedState = new Map<string, PushableAgentState>();
  /** #1891: ms of the last detected active turn (an `emitActivity` this probe) — the terminal-scrape
   *  half of the working↔idle signal, so the boundary works on the frozen-`working` route where
   *  `maybeClassify` never runs and hooks may be off. */
  private lastActiveTurnAt = new Map<string, number>();
  /** #1891: sessions with an in-flight `reportAgentState` push — serialize per session so two pushes
   *  can't reorder on herdr; the push's `finally` re-evaluates to catch a state change mid-flight. */
  private pushInFlight = new Set<string>();
  /** Last visible buffer a turn check (`liveTurnOnScreen`) read per session — the frozen-screen
   *  baseline: a live spinner ticks between reads, a stale spinner-shaped line does not. */
  private lastTurnVisible = new Map<string, string>();
  /** Dispatch time of the last terminal read that showed NO live turn — the confirmation an `idle`
   *  push needs (see `idleConfirmed`). */
  private idleConfirmedAt = new Map<string, number>();
  /** Dispatch time of the last idle-confirm read, throttling it to one per `reclassifyMs`. */
  private lastIdleConfirmAt = new Map<string, number>();
  /** Sessions with an idle-confirm read in flight. */
  private idleConfirmInFlight = new Set<string>();
  /** Transcript mtime at the last resting-auth probe per session — gates `maybeAuthAtRest`'s
   *  bounded read to ticks where the transcript actually changed (see AUTH_SIG). */
  private lastAuthMtime = new Map<string, number | null>();
  /** Resting-auth (done/idle) caches — see `maybeAuthAtRest`. Two independent sources feed one
   *  AUTH_SIG banner; each keeps its own cost gate and neither cross-clears the other. All pruned
   *  in `pruneInactive`; the detection caches are additionally dropped on the leave-resting edge.
   *   - `restAuthTxn`: last transcript `{url,tail}` (MCP-at-rest), refreshed only on mtime change.
   *   - `restAuthPtyObserved`: last resolved PTY reconstruction url — the stability comparand.
   *   - `restAuthPtyConfirmed`: a PTY reconstruction confirmed by two consecutive equal reads
   *     (absent ⇒ none). The `/login` URL is PTY-only; the two-read gate stops a still-painting
   *     partial (that happens to pass isAuthUrl) from latching past the value-blind AUTH_SIG.
   *   - `lastAuthPtyAt`: throttle stamp for the async PTY visible-buffer probe.
   *   - `lastAuthUrlEmitted`: the authUrl currently shown, for value-aware AUTH re-emit (AUTH_SIG
   *     itself is value-blind, so a corrected URL would otherwise be suppressed). */
  private restAuthTxn = new Map<string, { url: string | null; tail: string[] }>();
  private restAuthPtyObserved = new Map<string, string | null>();
  private restAuthPtyConfirmed = new Map<string, { url: string; tail: string[] }>();
  private lastAuthPtyAt = new Map<string, number>();
  private lastAuthUrlEmitted = new Map<string, string>();
  private lastProbeAt = new Map<string, number>();
  /** Per-session Codex session-id capture back-off: earliest next-attempt time + consecutive misses.
   *  Bounds a never-matching running session (rollout GC'd / no `source=cli` header) to a widening
   *  rescan of `$CODEX_HOME/sessions` instead of a full scan every tick. Dropped on seed/prune. */
  private codexCaptureBackoff = new Map<string, { nextAt: number; misses: number }>();
  private lastActivitySig = new Map<string, string>();
  private lastActivity = new Map<string, SessionActivity>();
  /** Runtime identity already persisted for a session, as `model\u0000effort` — memoizes
   *  {@link persistRuntimeIdentity} so a steady session costs neither a read nor a write per probe
   *  tick. Process-local and safe to lose: an empty memo just re-reads the row once. */
  private persistedIdentity = new Map<string, string>();
  /** Per-session liveness state machine (transcript-vs-interim routing, both
   *  liveness diffs, the interim heat-strip) — see `src/session-liveness.ts`.
   *  Lazily constructed on first touch via `livenessFor`. */
  private liveness = new Map<string, SessionLiveness>();

  /** Timestamp of the last completed preview sweep start (0 = never). */
  private lastPreviewSweepAt = 0;
  /** True while an async preview sweep is in flight (re-entrancy guard). */
  private previewSweeping = false;
  /** Per-session idle-stop escalation state: which devPort we've signalled and how
   *  far we've escalated. Reset when the server dies, the session is viewed again,
   *  or the agent resumes. */
  private previewStopState = new Map<
    string,
    { devPort: number; level: "term" | "kill"; gaveUp: boolean }
  >();
  /** Sessions for which idle-stop has already logged a "signalled nothing" line this
   *  episode, so the warn fires once rather than every sweep. Pruned alongside
   *  `previewStopState`.
   *
   *  Keyed by REASON, not membership: a session whose refusal changes cause — say the
   *  probe cell ages out of the kill window on a host that was previously reporting
   *  `unsupported` — is a different fact about the host, and must re-log once rather
   *  than stay silent under a stale entry. */
  private idleStopSilentLogged = new Map<string, "unsupported" | "refused">();
  /** The resolved preview wiring (with real defaults filled in). */
  private readonly previewWiring: PreviewWiring;

  /** Sessions herdr reports "blocked" whose TUI shows a live turn spinner —
   *  the working-while-blocked suppression episode (herdr latches blocked after
   *  an answered dialog). Membership drives the `onWorkingBlocked` display flag:
   *  added (emit true) once per episode in `maybeClassify`'s suppression branch;
   *  removed with an emit (false) on re-arm — a spinner-free tail OR the
   *  freshness gate tripping on a frozen buffer (see `lastSuppressVisible`) —
   *  on leaving herdr-blocked (`reconcileAgent`), and on reap; dropped SILENTLY
   *  on prune (the session was archived — no client cares about its flag
   *  anymore). */
  private workingWhileBlocked = new Set<string>();
  /** Per-session previous classify-read visible buffer while in a spinner-
   *  suppression episode — the freshness gate. A spinner LINE match alone is
   *  necessary but not sufficient to keep suppressing: a live spinner ticks its
   *  elapsed/token counters, so the buffer always advances across the
   *  reclassify cadence, while a wedged turn or a static buffer quoting a
   *  spinner-like line (`* Done… (3s)` as a markdown bullet) stays frozen —
   *  those must re-arm the block, not be suppressed forever. Deliberately
   *  separate from the `SessionLiveness` module's own transcript/interim
   *  liveness diffs so the diffs never trample each other. Retained across a
   *  frozen re-arm (it IS the episode memory
   *  that stops the same static buffer from re-earning first-sighting grace);
   *  dropped when the suppression context ends (non-spinner classify, leaving
   *  herdr-blocked, `clearBlock`, reap, prune). */
  private lastSuppressVisible = new Map<string, string>();

  /** Phase-1/2 push-hook state (issue #704), all gated by `hookSignalsActive()`.
   *  Fed via HookIngest.onSignal → ingestActivity / ingestNotification / ingestSessionStart;
   *  the poller stays the single owner of per-session signal dedup + the working-while-blocked
   *  state machine, so push events funnel through `emitActivity`/`maybeClassify`
   *  rather than emitting directly (which would bypass dedup + oscillate with poll).
   *  Every map is pruned in `pruneInactive` and inert when the flag is off. */
  /** Per-session ms of the last PostToolUse(/Failure) push activity — the freshness
   *  baseline that lets `maybeProbe` suppress its now-redundant transcript activity
   *  emit while the (fresher, real-summary) push path is carrying the session. */
  private lastHookActivityAt = new Map<string, number>();
  /** Per-session windowed heat-strip ticks accrued from push activity (mirrors
   *  `interimTicks`, windowed to STRIP_WINDOW_MS). */
  private hookTicks = new Map<string, number[]>();
  /** Sessions for which a Notification reported an awaiting-input edge; consumed by
   *  `reconcileAgent` to trigger a classify THIS tick (≤ ~1 tick), independent of
   *  herdr's latchy `blocked` status. */
  private hookAwaitingInput = new Set<string>();
  /** #2779: when a PreToolUse(AskUserQuestion|ExitPlanMode) armed `hookAwaitingInput` — see
   *  `withheldWhilePainting`. Cleared when the marker is consumed or the dialog ends
   *  (`ingestDialogClosed`). */
  private hookDialogAt = new Map<string, { at: number; toolUseId?: string }>();

  /** Observe-only Stop↔herdr-done pairing markers (issue #713), flag-gated, NO behaviour
   *  change. They measure the offset between a Claude Code `Stop` hook and herdr's `done`
   *  flip per turn; polling stays authoritative. The two sides of the same pairing:
   *  `pendingStopAt` holds a Stop seen before its done-flip (stop-wins side); `pendingDoneAt`
   *  holds a done-flip seen before its Stop (herdr-wins side). Whichever arrives first parks
   *  here; the other side pairs it (emitting the signed window) or it expires unpaired. Both
   *  are reaped on gone/prune and inert when `hookSignalsActive()` is false. */
  private pendingStopAt = new Map<string, number>();
  private pendingDoneAt = new Map<string, number>();

  /** Timestamp of the last claude-liveness sweep ATTEMPT (0 = never) — the throttle stamp. Set
   *  before the scan runs, so it advances even when that scan fails. */
  private lastLivenessSweepAt = 0;
  /** Timestamp of the last SUCCESSFUL claude-liveness sweep (0 = never): one that actually produced
   *  verdicts. Distinct from {@link lastLivenessSweepAt} on purpose — a scan that throws, or that
   *  returns `null` (no negative verdict available), leaves the previous verdicts in place, and a
   *  consumer reading the attempt stamp would then treat an arbitrarily old verdict as current.
   *  Read via {@link livenessFreshAt} by callers that act destructively on a `husk` (#1156). */
  private lastLivenessSweepOkAt = 0;
  /** Throttle stamp for the clean-terminal pane sweep (`pane list` at most every
   *  TERMINAL_PANE_SWEEP_MS). */
  private lastTerminalSweepAt = 0;
  /** Consecutive confirmed-gone pane sweeps per clean-terminal session. Archive fires at 2
   *  (same debounce idea as strandedSweeps); a FAILED pane listing never touches this. */
  private terminalGoneSweeps = new Map<string, number>();
  /** Last-swept per-session claude liveness; onChange fires on flips only. */
  private lastClaudeAlive = new Map<string, boolean>();
  /** Session ids whose claude-liveness is UNKNOWN because the last sweep's scan
   *  returned `null` (darwin snapshot stale/none). While an id is in here,
   *  `updateLiveness` is fed `undefined` (goes silent) at both call sites — the
   *  throttled sweep and the per-tick `reconcileAgent` re-apply — so a retained
   *  `lastClaudeAlive` value can't manufacture a husk/stranded verdict. Cleared on
   *  the next successful (non-null) sweep. */
  private livenessUnknown = new Set<string>();
  /** Last-emitted folded 3-state liveness per session (alive/husk/stranded); the dedup baseline for
   *  `updateLiveness`. */
  private lastLiveness = new Map<string, LivenessState>();
  /** This tick's session→agent match result (`matchAgents`), stashed so the throttled liveness sweep
   *  — which has no agent in scope — can evaluate the stranded fingerprint. Rebuilt every tick. */
  private lastMatched = new Map<string, HerdrAgent | null>();
  /** Consecutive liveness sweeps a session has been observed `stranded` — the 2-sweep debounce for
   *  the AUTONOMOUS auto-revive path (blunts a transient /proc false-negative). Reset when not
   *  stranded. */
  private strandedSweeps = new Map<string, number>();
  /** Sessions with an auto-revive dispatch in flight — coalesces repeated sweep dispatches. */
  private reviveInFlight = new Set<string>();
  /** Sessions the service has permanently GIVEN UP auto-reviving (its bounded cap reached). A
   *  terminal per-session state: no further dispatch or outcome-tally re-emit for these while they
   *  stay stranded, so a permanently-failing session can't grow `reviveOutcome.failed` unbounded or
   *  re-fire the outcome toast every sweep. Cleared when the session leaves the stranded set (healed /
   *  concluded / archived), which also frees a fresh anchor for a later strand. */
  private reviveGaveUp = new Set<string>();
  /** `config.autoReviveEnabled` as of the last sweep — the rising-edge detector for sweep-on-arm. */
  private lastAutoReviveEnabled = config.autoReviveEnabled;
  /** Running default-account auto-revive tally for the current restart episode; reset when no
   *  stranded sessions remain and no revive is in flight. */
  private reviveOutcome = { revived: 0, failed: 0 };
  /** The resolved liveness wiring (with real defaults filled in). */
  private readonly livenessWiring: LivenessWiring;
  /** The resolved background-shell wiring (with real defaults filled in). */
  private readonly bgWiring: BackgroundBusyWiring;
  /** Resting (idle/done) sessions whose claude still runs a non-server background Bash shell
   *  (e.g. `git push` with pre-push gates) → epoch ms the flag was set this rest episode. Display +
   *  ready/steer gating only; `Session.status` is untouched. */
  private backgroundBusy = new Map<string, number>();
  /** Sessions whose background-busy flag hit {@link BACKGROUND_BUSY_CAP_MS} this rest episode:
   *  never re-flagged until the session goes running/blocked again. */
  private bgCapped = new Set<string>();
  /** Throttle stamp for the background-shell sweep (0 = never). */
  private lastBackgroundSweepAt = 0;
  /** Emitted when a session's halt state changes: a usage-limit halt is detected
   *  (non-null reason), or the flag is cleared when the session resumes work (null). */
  private readonly onHaltCb: (
    id: string,
    haltReason: Session["haltReason"],
    haltedAt: number | null,
  ) => void;
  /** Usage-limits service for corroboration in classifyHalt. */
  private readonly usageLimitsSvc: { limits(now: number): UsageLimits };
  private readonly probe: (s: Session) => TranscriptSignals;

  constructor(
    private store: SessionStore,
    private herdr: Pick<HerdrDriver, "listAsync" | "readAsync" | "reportAgentState"> &
      Partial<Pick<HerdrDriver, "tabsAsync" | "panesAsync">> &
      Pick<IHerdrDriver, "readRecentHistory">,
    private onChange: (id: string, status: string) => void,
    private onBlock: (id: string, block: BlockReason | null) => void,
    private intervalMs = 1000,
    private reclassifyMs = 3000,
    private classify: (text: string) => BlockReason = classifyBlocked,
    private now: () => number = Date.now,
    /**
     * Both transcript-derived signals (stall snapshot + activity) for a running
     * session, from a SINGLE read+parse of its JSONL. Defaults to reading the file;
     * injectable in tests. One read feeds both the stall decision and the activity
     * emit, so the transcript is no longer parsed twice per running agent per tick.
     */
    probe: ((s: Session) => TranscriptSignals) | undefined = undefined,
    private stallCfg = DEFAULT_STALL,
    private probeCheckMs = 7000,
    /** Pushed when a session's manual readyToMerge flag is auto-cleared on resume. */
    private onReady: (id: string, ready: boolean) => void = () => {},
    /** Pushed when a running session's heartbeat or current activity changes. */
    private onActivity: (id: string, activity: SessionActivity) => void = () => {},
    /**
     * Preview wiring: injectable for tests; defaults to real PreviewService +
     * real scan/pick + config.previewSweepMs. Omit to leave preview disabled
     * (existing poller tests that don't pass this still work).
     */
    preview?: Partial<PreviewWiring>,
    /**
     * Claude-liveness wiring: injectable for tests; defaults to the real /proc scan
     * with a no-op onChange. Drives `session:claude-alive` so the UI only offers
     * Resume when the claude process is actually gone (husk shell).
     */
    liveness?: Partial<LivenessWiring>,
    /**
     * Pushed when a session enters/leaves the working-while-blocked display state
     * (herdr latched "blocked" but the TUI shows a live turn spinner). `true` fires
     * once per suppression episode, `false` when the episode ends — same tick as
     * (and before) any re-armed block emission.
     */
    private onWorkingBlocked: (id: string, working: boolean) => void = () => {},
    /**
     * Phase-1 (issue #704): prune the HookIngest ring buffers for sessions no longer
     * active, called from `pruneInactive` so dead sessions' buffers don't grow
     * unbounded by session count (Task-2 reviewer flag). Undefined ⇒ no-op (the
     * ingest module isn't wired, e.g. in tests / flag off).
     */
    private pruneHooks?: (activeIds: Set<string>) => void,
    /**
     * Observe-only Stop↔herdr-done window emitter (issue #713), flag-gated. Called once per
     * resolved pairing with the SIGNED offset between a `Stop` hook and herdr's `done` flip:
     * `windowMs > 0` ⇒ Stop arrived first (stop-wins); `windowMs <= 0` ⇒ herdr flipped first
     * (herdr-wins); `windowMs === null` ⇒ a done-flip never paired (no Stop within the
     * horizon). Pure measurement — never mutates status/routing. Defaults to a single
     * greppable `[hooks]` log line; tests inject a capturer.
     */
    private onStopWindow: ((id: string, windowMs: number | null) => void) | undefined = (
      id,
      windowMs,
    ) => {
      const kind = windowMs === null ? "no-stop" : windowMs > 0 ? "stop-wins" : "herdr-wins";
      console.log(`[hooks] stop-window session=${id} windowMs=${windowMs ?? "null"} case=${kind}`);
    },
    /**
     * Pushed when a session's transcript signals a usage-limit halt at the
     * done transition. Wired in src/index.ts to emit `session:halt`.
     * Defaults to a no-op so existing tests that omit it still compile.
     * Optional (undefined ⇒ no-op) so callers can skip it with a positional
     * `undefined` after `onStopWindow`.
     */
    onHalt?: (id: string, haltReason: Session["haltReason"], haltedAt: number | null) => void,
    /**
     * Usage-limits service — provides the latest window percentages for the
     * corroboration check in `classifyHalt`. Injectable for tests; defaults to
     * a stub that returns fully-null limits (uncalibrated fallback).
     * Optional (undefined ⇒ stub) so callers can skip it.
     */
    usageLimits?: { limits(now: number): UsageLimits },
    /**
     * Detects the pending OAuth authorization URL in a session's transcript, attached to
     * an awaiting-input block so the UI can offer a clickable "open in browser" affordance
     * (MCP auth flows print a URL Claude word-wraps un-clickably across terminal lines).
     * Injectable for tests; defaults to a bounded tail read + `detectAuthUrl`.
     */
    private detectAuth: (s: Session) => string | null = readAuthUrl,
    /**
     * Archive a clean-terminal session whose pane is confirmed gone (the shell exited) — a
     * dead terminal has no branch/PR and focus-existing must never land on it. Wired in
     * src/index.ts to `service.archive`; undefined (tests that don't care) ⇒ no auto-archive.
     */
    private archiveTerminal?: (id: string) => void,
    /** Resolves a Codex session's provider-native rollout for the default probe. */
    codexTranscripts: CodexTranscriptLocator = new CodexTranscriptLocator(),
    /**
     * Prices a resume of a session that has just parked (#2042), for the cold-resume marker.
     * Injectable for tests so the park/resume edges can be driven without touching disk; defaults
     * to a bounded tail read + `resumeSignalFrom`.
     */
    private readResumeSignal: (s: Session) => ResumeSignal | null = readParkedResumeSignal,
    /**
     * Background-shell wiring: injectable for tests; defaults to the real /proc scan on the
     * preview sweep cadence with a no-op onChange. Drives `session:background-busy`.
     */
    backgroundBusy?: Partial<BackgroundBusyWiring>,
  ) {
    this.probe =
      probe ??
      ((s) => {
        if (s.agentProvider === "codex") {
          const path = codexTranscripts.pathFor(s);
          if (!path) return { snapshot: null, activity: null };
          const speedTarget =
            s.providerSessionId && s.codexSpeedLaunch
              ? { threadId: s.providerSessionId, startedAt: s.codexSpeedLaunch.startedAt }
              : undefined;
          return readCodexTranscriptSignals(path, speedTarget);
        }
        return s.claudeSessionId
          ? readTranscriptSignals(
              jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir),
            )
          : { snapshot: null, activity: null };
      });
    this.previewWiring = resolvePreviewWiring(preview);
    this.livenessWiring = {
      scan: liveness?.scan ?? ((worktrees) => scanClaudeAliveByWorktree(worktrees)),
      sweepMs: liveness?.sweepMs ?? config.previewSweepMs,
      onChange: liveness?.onChange ?? (() => {}),
    };
    this.bgWiring = resolveBackgroundBusyWiring(backgroundBusy);
    this.onHaltCb = onHalt ?? (() => {});
    this.usageLimitsSvc = usageLimits ?? {
      limits: () => ({
        session5h: null,
        week: null,
        perModelWeek: [],
        credits: null,
        stale: false,
        calibratedAt: null,
        subscriptionOnly: false,
      }),
    };
  }

  /** Lazily construct (first-touch) a session's `SessionLiveness` instance, wired
   *  onto the poller's herdr port + stall config. Matches the prior per-map
   *  miss semantics: a fresh instance behaves as a fresh first sighting. */
  private livenessFor(id: string): SessionLiveness {
    let ep = this.liveness.get(id);
    if (!ep) {
      ep = new SessionLiveness({
        readAsync: (term) => this.herdr.readAsync(term, "visible"),
        stallCfg: () => this.stallCfg,
      });
      this.liveness.set(id, ep);
    }
    return ep;
  }

  /**
   * This tick's session→agent pairing. A cwd contended by 2+ unmatched sessions is the only case
   * `matchAgents` cannot settle on its own, and it must be settled WITHIN this tick: an unmatched
   * session is reaped to `done` by `reapGone` immediately and with no debounce, so a label read
   * deferred to the next tick would persist that terminal state first and heal nothing (#2029).
   * A failed read leaves the label-free pairing — the pre-existing behaviour, never a mis-pairing.
   */
  private async matchSessions(
    sessions: Session[],
    agents: HerdrAgent[],
  ): Promise<Map<string, HerdrAgent | null>> {
    const matched = matchAgents(sessions, agents);
    if (!this.needsTabLabels(sessions, matched)) return matched;
    const labels = await this.readTabLabels();
    return labels ? matchAgents(sessions, agents, () => labels) : matched;
  }

  /**
   * True when at least two still-unmatched sessions share a worktree — the ONE case `matchAgents`
   * cannot resolve without tab labels, since on 0.7.5 the tab label is the only surviving carrier
   * of a session's name (#2029). Mirrors `matchAgents`' own contention rule (unmatched sessions
   * grouped by `worktreePath`), and it is the gate that keeps `tab list` off the 1s hot path: an
   * ordinary tick, where every session matches by terminalId, never reaches the read.
   */
  private needsTabLabels(sessions: Session[], matched: Map<string, HerdrAgent | null>): boolean {
    const unmatchedPerCwd = new Map<string, number>();
    for (const s of sessions) {
      if (matched.get(s.id)) continue;
      const n = (unmatchedPerCwd.get(s.worktreePath) ?? 0) + 1;
      if (n > 1) return true;
      unmatchedPerCwd.set(s.worktreePath, n);
    }
    return false;
  }

  /** One best-effort `tab list` → `tab_id`→label. `undefined` on failure (or on a driver without
   *  the method), which leaves matching exactly as it would have been without labels. */
  private async readTabLabels(): Promise<ReadonlyMap<string, string> | undefined> {
    if (!this.herdr.tabsAsync) return undefined;
    try {
      return tabLabelMap(await this.herdr.tabsAsync());
    } catch (err) {
      // Consequential: without labels the contended sessions below stay unmatched and are reaped
      // as gone, so this must not be swallowed silently.
      console.warn("[poller] tab list failed; contended sessions cannot be disambiguated:", err);
      return undefined;
    }
  }

  async tick(): Promise<void> {
    // herdr is mid-update: don't poll — a list() here would resurrect the herdr
    // server and (seeing no agents) wrongly reap every live session.
    if (maintenance.active) return;
    // tick() is async (listAsync() goes over the socket) and fires every intervalMs
    // via setInterval, so a slow read could otherwise overlap the next fire. Skip
    // this fire entirely while a prior tick is still in flight.
    if (this.ticking) return;
    this.ticking = true;
    try {
      // `herdr list` now carries a hard timeout (HERDR_TIMEOUT_MS), so an
      // unresponsive herdr THROWS rather than blocking. This runs on a 1s interval
      // with no surrounding try/catch, so an unhandled throw would crash shepherd
      // (→ a restart-502, the very thing this design removes). Skip the tick on any
      // herdr failure and retry next cadence — same best-effort stance as the
      // read-based maybeProbe/maybeClassify paths below. Probe herdr before the
      // store so a failure bails without touching session state.
      let agents: HerdrAgent[];
      try {
        agents = await this.herdr.listAsync();
      } catch (err) {
        console.warn("[poller] herdr list failed; skipping tick:", err);
        return;
      }
      const sessions = this.store.list({ activeOnly: true });
      const matched = await this.matchSessions(sessions, agents);
      this.lastMatched = matched; // stash for the throttled liveness sweep (has no agent in scope)
      const activeIds = new Set<string>();
      for (const listed of sessions) {
        activeIds.add(listed.id);
        await this.tickSession(listed, matched);
      }
      this.pruneInactive(activeIds);
      // Observe-only Stop↔herdr-done window (issue #713): expire markers that never paired
      // within the horizon (no-stop emit / silent stale-Stop drop). Gated; no behaviour change.
      if (hookSignalsActive()) this.expireStaleStopWindows();
      // Refresh the probe snapshot cell (darwin; no-op on Linux/fakes) before the
      // sweeps read it. Driven here — not from a sweep — because the liveness sweep
      // has no wiring of its own and the preview sweep short-circuits when no
      // session is isolated; the union filter (any worktreePath) covers both.
      // Coalesced + fire-and-forget: never blocks tick, and this tick's sweeps read
      // whatever the cell holds (a prior refresh's data), which is the same
      // one-cadence-stale freshness the Linux inode map already gives.
      if (sessions.some((s) => s.worktreePath)) {
        void this.previewWiring.refresh?.().catch((err) => {
          console.warn("[poller] probe snapshot refresh failed:", err);
        });
      }
      // preview sweep: throttled + re-entrancy guarded; fire-and-forget (never blocks tick)
      this.maybeRunPreviewSweep(sessions);
      // claude-liveness sweep: throttled; synchronous (one cheap /proc pass)
      this.maybeRunLivenessSweep(sessions);
      // background-shell sweep: throttled; synchronous (children of resting claude pids only)
      this.maybeRunBackgroundSweep();
      // Clean-terminal pane liveness: throttled, async, fail-closed. Deliberately fire-and-
      // forget — awaiting it would extend tick()'s awaited critical section by a socket
      // round-trip and shift the microtask timing the classify paths' floating promises ride
      // on. Overlap is impossible: the throttle stamp is taken synchronously before the await.
      // best-effort: per-tick sweep is fail-closed and retries next throttle window
      void this.maybeSweepTerminalPanes(sessions).catch(() => {});
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Back-off wrapper around the injected `captureCodexSessionId`: skip the (tree-scanning) attempt while
   * a prior miss's cooldown is unelapsed, and widen the cooldown exponentially per consecutive miss so a
   * never-matching running Codex session can't rescan `$CODEX_HOME` every tick. A hit / non-applicable
   * session clears the entry (subsequent ticks are cheap no-ops guarded by `providerSessionId`).
   */
  private maybeCaptureCodexSessionId(s: Session): void {
    const bo = this.codexCaptureBackoff.get(s.id);
    const t = this.now();
    if (bo && t < bo.nextAt) return;
    let missed: boolean;
    try {
      missed = this.captureCodexSessionId!(s);
    } catch (err) {
      console.warn("[poller] codex session-id capture failed:", err);
      return;
    }
    if (missed) {
      const misses = (bo?.misses ?? 0) + 1;
      const delay = backoffDelay(misses, {
        baseMs: CODEX_CAPTURE_BACKOFF_BASE_MS,
        maxMs: CODEX_CAPTURE_BACKOFF_MAX_MS,
      });
      this.codexCaptureBackoff.set(s.id, { nextAt: t + delay, misses });
    } else {
      this.codexCaptureBackoff.delete(s.id);
    }
  }

  /**
   * Throttled sweep: does each session's worktree still host a live `claude`
   * process? Detects the husk case herdr's agent_status can't (claude exited to a
   * bare shell keeps the agent listed as idle). Emits onChange on flips only;
   * tracking for sessions no longer active is pruned in place.
   */
  /**
   * Clean-terminal pane liveness (pane-direct sessions have no herdr agent to reconcile).
   * Fail-closed state machine over `panesAsync`:
   *  - pane present in a SUCCESSFUL listing → live; gone-counter resets.
   *  - pane absent in a SUCCESSFUL listing → count; archive on the 2nd consecutive miss
   *    (debounce blunts a transient herdr hiccup, mirroring strandedSweeps).
   *  - listing THROWS → no state change at all: counter frozen, no archive, retry next sweep.
   *    Destructive action only ever follows positive evidence.
   */
  private async maybeSweepTerminalPanes(sessions: Session[]): Promise<void> {
    const terms = sessions.filter((s) => s.terminal);
    if (terms.length === 0) {
      this.terminalGoneSweeps.clear();
      return;
    }
    if (!this.herdr.panesAsync || !this.archiveTerminal) return;
    const t = this.now();
    if (t - this.lastTerminalSweepAt < TERMINAL_PANE_SWEEP_MS) return;
    this.lastTerminalSweepAt = t;
    let panes;
    try {
      panes = await this.herdr.panesAsync();
    } catch (err) {
      console.warn("[poller] terminal pane list failed; keeping state:", err);
      return; // fail closed — see contract above
    }
    const livePaneIds = new Set(panes.map((p) => p.paneId));
    for (const s of terms) {
      if (s.terminalPaneId && livePaneIds.has(s.terminalPaneId)) {
        this.terminalGoneSweeps.delete(s.id);
        continue;
      }
      const n = (this.terminalGoneSweeps.get(s.id) ?? 0) + 1;
      if (n < 2) {
        this.terminalGoneSweeps.set(s.id, n);
        continue;
      }
      this.terminalGoneSweeps.delete(s.id);
      try {
        this.archiveTerminal(s.id);
      } catch (err) {
        console.warn(`[poller] terminal auto-archive failed for ${s.id}:`, err);
      }
    }
  }

  private maybeRunLivenessSweep(sessions: Session[]): void {
    const t = this.now();
    if (t - this.lastLivenessSweepAt < this.livenessWiring.sweepMs) return;
    this.lastLivenessSweepAt = t;
    // Terminal sessions are exempt: scanClaudeAliveByWorktree matches agent comms only, so a
    // shell would read husk/stranded and auto-revive could re-spawn it. Pane existence is
    // their real signal (maybeSweepTerminalPanes). So is the Operator Assistant: only the operator
    // resumes it (opening its panel), never auto-revive or "revive all" (#1446).
    const candidates = sessions.filter(
      (s) => s.worktreePath && !s.terminal && !isOperatorAssistant(s),
    );
    let byWorktree: Map<string, boolean> | null;
    try {
      byWorktree = this.livenessWiring.scan(candidates.map((s) => s.worktreePath));
    } catch (err) {
      // tick() runs on a bare setInterval — a throw here would crash shepherd.
      // Skip the sweep and retry next cadence, same stance as the preview sweep.
      console.warn("[poller] claude-liveness sweep failed:", err);
      return;
    }
    // `null` = the snapshot backend can't support a negative verdict (darwin, no
    // recent lsof). A `false` here would DRIVE husk/stranded + auto-revive, so we
    // must NOT coerce to false. Mark every candidate unknown so the per-tick
    // `reconcileAgent` re-apply (which reads `lastClaudeAlive`) also stays silent,
    // and skip the sweep entirely. `lastClaudeAlive` is deliberately NOT cleared —
    // `restingPtyAuth` and `claudeAliveSnapshot` read the last-known values, the
    // former conservatively (a retained `false` suppresses a PTY read, never
    // manufactures one), the latter with the unknown ids filtered out.
    if (byWorktree === null) {
      this.livenessUnknown = new Set(candidates.map((s) => s.id));
      return;
    }
    this.livenessUnknown.clear();
    const known = byWorktree;
    // Sweep-on-arm: the operator just flipped auto-revive ON → dispatch for the CURRENT stranded set
    // this sweep (operator-initiated, so it bypasses the 2-sweep debounce, matching manual Resume).
    const armed = config.autoReviveEnabled && !this.lastAutoReviveEnabled;
    this.lastAutoReviveEnabled = config.autoReviveEnabled;
    const activeIds = new Set<string>();
    for (const s of candidates) {
      activeIds.add(s.id);
      const alive = known.get(s.worktreePath) ?? false;
      this.lastClaudeAlive.set(s.id, alive);
      this.updateLiveness(s, alive);
      this.maybeAutoRevive(s, armed);
    }
    for (const id of [...this.lastClaudeAlive.keys()]) {
      if (!activeIds.has(id)) {
        this.lastClaudeAlive.delete(id);
        this.lastLiveness.delete(id);
        this.strandedSweeps.delete(id);
        this.reviveGaveUp.delete(id);
      }
    }
    // Every verdict in `lastLiveness` is now this sweep's. Stamped HERE — after the loop, and on
    // neither early return above — so the freshness this publishes is the age of the verdicts, not
    // of the last attempt to refresh them.
    this.lastLivenessSweepOkAt = t;
    // Restart episode over (nothing stranded, nothing landing) → reset the outcome tally so the next
    // restart starts from zero.
    if (this.strandedCount() === 0 && this.reviveInFlight.size === 0)
      this.reviveOutcome = { revived: 0, failed: 0 };
  }

  /**
   * Autonomous auto-revive gate for one swept session. A default-account strand auto-revives once the
   * husk is stable across two consecutive sweeps (debounce) — OR immediately on `armed` (the operator
   * just flipped the toggle ON, an operator-initiated single-sweep action). Non-stranded/ineligible
   * sessions reset the debounce counter.
   */
  private maybeAutoRevive(s: Session, armed: boolean): void {
    if (s.terminal) return; // a clean terminal is never husk/stranded and must never be revived
    if (this.lastLiveness.get(s.id) !== "stranded" || !isAutoRevivable(s)) {
      this.strandedSweeps.delete(s.id);
      this.reviveGaveUp.delete(s.id); // left the stranded set → a later strand starts fresh
      return;
    }
    if (this.reviveGaveUp.has(s.id)) return; // service gave up → stop re-dispatching this husk
    const n = (this.strandedSweeps.get(s.id) ?? 0) + 1;
    this.strandedSweeps.set(s.id, n);
    if (config.autoReviveEnabled && (armed || n >= 2)) this.dispatchRevive(s.id);
  }

  /**
   * Fold this session's match result (`lastMatched`) + `/proc` bit into the 3-state liveness and emit
   * on change. Called from BOTH cadences — `reconcileAgent` each tick (agent just matched) and the
   * sweep after a `/proc` flip — so the value re-emits when either input changes. A still-unknown
   * `/proc` bit (pre-first-sweep) stays silent, matching the prior emit-nothing-until-swept behavior.
   */
  private updateLiveness(s: Session, alive: boolean | undefined): void {
    if (alive === undefined) return;
    const agent = this.lastMatched.get(s.id) ?? null;
    const state = classifyLiveness(s, agent, alive);
    const prev = this.lastLiveness.get(s.id);
    if (prev === state) return;
    this.lastLiveness.set(s.id, state);
    this.livenessWiring.onChange(s.id, alive, state);
    // The stranded set grew (this session newly entered it) → coalesced daemon-restart toast.
    if (state === "stranded" && prev !== "stranded") this.onStrandedGrew?.(this.strandedCount());
  }

  private strandedCount(): number {
    let n = 0;
    for (const v of this.lastLiveness.values()) if (v === "stranded") n++;
    return n;
  }

  /** Fire-and-forget one autonomous auto-revive, tallying the outcome PER SESSION (not per attempt):
   *  `revived` counts a healed session, `failed` counts a session the service permanently gave up on
   *  ("gaveup", also marked terminal in `reviveGaveUp` so `maybeAutoRevive` stops re-dispatching it).
   *  A plain "failed" is a retryable attempt — no tally, no emit; a later sweep re-dispatches (still
   *  capped by the service), so the counts stay aligned with distinct sessions and don't overcount. */
  private dispatchRevive(id: string): void {
    if (!this.revive || this.reviveInFlight.has(id)) return;
    this.reviveInFlight.add(id);
    this.revive(id)
      .then((result) => {
        if (result === "revived") this.reviveOutcome.revived++;
        else if (result === "gaveup") {
          this.reviveGaveUp.add(id);
          this.reviveOutcome.failed++;
        } else return; // "failed": retryable, no terminal outcome yet → don't tally or emit
        this.onAutoRevived?.(this.reviveOutcome.revived, this.reviveOutcome.failed);
      })
      .catch((err) => {
        // Unexpected throw (the service normally resolves a status, never rejects) → retryable, so it
        // is not tallied; a later sweep re-dispatches. Just surface it.
        console.warn(`[poller] auto-revive dispatch failed for ${id}:`, err);
      })
      .finally(() => this.reviveInFlight.delete(id));
  }

  /**
   * This session's folded claude-liveness verdict, or `undefined` when there is none to report —
   * the session was never swept, or its liveness is currently UNKNOWN (the darwin / stale-snapshot
   * case the sweep tracks in `livenessUnknown`, where a negative verdict cannot be supported).
   *
   * Never coerce the `undefined` to a verdict: `husk` is what authorizes teardown of a settled
   * session (#1156), and "we could not tell" must read as "do not touch", not as "no claude".
   * Pair it with {@link livenessFreshAt} — a verdict is only as good as the sweep that produced it.
   */
  livenessOf(id: string): LivenessState | undefined {
    if (this.livenessUnknown.has(id)) return undefined;
    return this.lastLiveness.get(id);
  }

  /** Epoch ms of the last sweep that actually produced verdicts (0 = never). The age bound for
   *  anything read out of {@link livenessOf}. */
  livenessFreshAt(): number {
    return this.lastLivenessSweepOkAt;
  }

  /** Ids currently classified `stranded` — the set the batch "revive all" endpoint acts on. */
  strandedIds(): string[] {
    const out: string[] = [];
    for (const [id, v] of this.lastLiveness) if (v === "stranded") out.push(id);
    return out;
  }

  /** Last-swept claude-process liveness per session, for client bootstrap. Kept as the raw boolean
   *  (`/api/claude-alive` wire-format is unchanged); the new client seeds its liveness map from this
   *  and self-heals to the precise 3-state on the next `session:claude-alive` emit. */
  claudeAliveSnapshot(): Record<string, boolean> {
    // Omit ids whose liveness is currently UNKNOWN (darwin, stale/none cell). A
    // reloading client would otherwise render every retained `false` as a husk
    // badge — a negative verdict served as fact. Omission matches what a
    // pre-first-sweep client already sees.
    const out: Record<string, boolean> = {};
    for (const [id, alive] of this.lastClaudeAlive) {
      if (!this.livenessUnknown.has(id)) out[id] = alive;
    }
    return out;
  }

  /** Sessions currently in the working-while-blocked display state, for client bootstrap. */
  workingBlockedSnapshot(): Record<string, boolean> {
    return Object.fromEntries([...this.workingWhileBlocked].map((id) => [id, true]));
  }

  /** Resting sessions still running a non-server background shell, for client bootstrap. */
  backgroundBusySnapshot(): Record<string, boolean> {
    return Object.fromEntries([...this.backgroundBusy.keys()].map((id) => [id, true]));
  }

  /** True while `id` rests (idle/done) with a non-server background shell still running. */
  isBackgroundBusy(id: string): boolean {
    return this.backgroundBusy.has(id);
  }

  /** Eligible for the background-shell probe: resting, non-terminal, not the Operator Assistant
   *  (#1446), has a worktree. */
  private bgEligible(s: Session, status: Session["status"] = s.status): boolean {
    return (
      (status === "idle" || status === "done") &&
      !s.terminal &&
      !isOperatorAssistant(s) &&
      !!s.worktreePath
    );
  }

  private setBackgroundBusy(id: string, t: number): void {
    if (this.backgroundBusy.has(id)) return;
    this.backgroundBusy.set(id, t);
    this.bgWiring.onChange(id, true);
  }

  private clearBackgroundBusy(id: string): void {
    if (this.backgroundBusy.delete(id)) this.bgWiring.onChange(id, false);
  }

  /** The injected scan, never throwing: tick() runs on a bare setInterval. A throw reads as
   *  `null` (unknown → leave state alone). */
  private scanBackground(worktrees: string[]): Map<string, string[]> | null {
    try {
      return this.bgWiring.scan(worktrees);
    } catch (err) {
      console.warn("[poller] background-shell scan failed:", err);
      return null;
    }
  }

  /** Fold one session's scan verdict into the flag: set on first sighting, clear when the shells
   *  are gone, and give up (cap) once the episode has been busy for {@link BACKGROUND_BUSY_CAP_MS}. */
  private applyBackgroundVerdict(id: string, commands: string[], t: number): void {
    if (this.bgCapped.has(id)) return;
    if (commands.length === 0) return this.clearBackgroundBusy(id);
    const since = this.backgroundBusy.get(id);
    if (since === undefined) return this.setBackgroundBusy(id, t);
    if (t - since < BACKGROUND_BUSY_CAP_MS) return;
    this.clearBackgroundBusy(id);
    this.bgCapped.add(id);
  }

  /**
   * Throttled sweep over resting sessions: does their claude still run a non-server background
   * shell? Reads the store afresh — this tick's `reconcileAgent` may have moved a session to
   * running, and a stale snapshot would re-flag it. Flags of sessions that left the eligible set
   * are cleared; a `null` scan leaves every flag as it is.
   */
  private maybeRunBackgroundSweep(): void {
    const t = this.now();
    if (t - this.lastBackgroundSweepAt < this.bgWiring.sweepMs) return;
    this.lastBackgroundSweepAt = t;
    const eligible = this.store.list({ activeOnly: true }).filter((s) => this.bgEligible(s));
    const eligibleIds = new Set(eligible.map((s) => s.id));
    for (const id of [...this.backgroundBusy.keys()]) {
      if (!eligibleIds.has(id)) this.clearBackgroundBusy(id);
    }
    if (eligible.length === 0) return;
    const byWorktree = this.scanBackground(eligible.map((s) => s.worktreePath));
    if (byWorktree === null) return;
    for (const s of eligible) {
      this.applyBackgroundVerdict(s.id, byWorktree.get(s.worktreePath) ?? [], t);
    }
  }

  /**
   * Background-shell flag at the status edge, called from `reconcileAgent` BEFORE the status
   * `onChange`. running/blocked → drop the flag and the cap. running/blocked → idle/done → probe
   * this one worktree synchronously, so the flag reaches clients (and autopilot) before the
   * resting status does — never a one-tick "ready" flash.
   */
  private reconcileBackgroundBusy(s: Session, status: Session["status"]): void {
    if (status === "running" || status === "blocked") {
      this.clearBackgroundBusy(s.id);
      this.bgCapped.delete(s.id);
      return;
    }
    const wasActive = s.status === "running" || s.status === "blocked";
    if (!wasActive || !this.bgEligible(s, status)) return;
    const byWorktree = this.scanBackground([s.worktreePath]);
    if (byWorktree === null) return;
    this.applyBackgroundVerdict(s.id, byWorktree.get(s.worktreePath) ?? [], this.now());
  }

  /**
   * The herdr agent is gone (claude exited / user ctrl-c'd the session).
   * Mirror reconcile()'s startup behavior, but live — otherwise the session
   * stays "running" forever and the pty client keeps re-attaching a dead
   * terminal (herdr replies agent_not_found in a tight reconnect loop).
   */
  private reapGone(s: Session): void {
    this.codexQuestions?.observe(s, "");
    this.confirmedClaudeAsks.delete(s.id);
    this.lastClaudeAsk.delete(s.id);
    if (this.workingWhileBlocked.delete(s.id)) this.onWorkingBlocked(s.id, false);
    this.clearBackgroundBusy(s.id);
    this.bgCapped.delete(s.id);
    this.clearBlock(s.id);
    this.lastClaudePlan.delete(s.id);
    this.pendingPlan.delete(s.id);
    // Observe-only Stop↔herdr-done markers (issue #713): the agent's gone — drop both
    // without an emit (a reap is not a measurable done-flip pairing).
    this.pendingStopAt.delete(s.id);
    this.pendingDoneAt.delete(s.id);
    if (s.status !== "done") {
      this.detectUsageHalt(s);
      this.detectLaunchFailure(s);
      this.store.update(s.id, { status: "done", lastState: "done" });
      this.onChange(s.id, "done");
    }
  }

  /** Sync a live agent's status into the store and route its block/stall handling. */
  /**
   * A herdr-restored account pane (its terminalId is not the one Shepherd spawned on the owning
   * account) → fire a proactive re-drive so onSpawn re-applies the account. reDriveAccount is guarded
   * (coalesces with any concurrent resume) and bounded (gives up after CAP). Non-blocking + swallows
   * throws: tick() runs on a bare setInterval and must never throw.
   */
  private maybeReDriveRestoredAccount(s: Session, agent: HerdrAgent): void {
    if (!needsAccountRedrive(s, agent) || !this.reDrive) return;
    try {
      this.reDrive(s.id);
    } catch (err) {
      console.warn(`[poller] account re-drive dispatch failed for ${s.id}:`, err);
    }
  }

  /** One session's share of `tick`. Extracted to keep tick's cognitive complexity in bound. */
  private async tickSession(
    listed: Session,
    matched: Map<string, HerdrAgent | null>,
  ): Promise<void> {
    // Re-read: an earlier session's awaited terminal read (reconcileAgent) yields the loop, so
    // this row may have been archived, resumed or respawned since the tick listed sessions. A
    // changed identity/status means `matched` (taken from the pre-await `agent list`) no longer
    // describes it — reaping or re-pointing it would undo that change. Next tick re-pairs it.
    const s = this.store.get(listed.id);
    if (!s || s.status === "archived") return;
    if (s.herdrAgentId !== listed.herdrAgentId || s.status !== listed.status) return;
    // Clean-terminal sessions (pane-direct) have NO herdr agent: reconciling would read
    // "gone" every tick. Their liveness is pane existence — maybeSweepTerminalPanes below.
    if (s.terminal) return;
    const agent = matched.get(s.id) ?? null;
    if (!agent) this.reapGone(s);
    else await this.reconcileAgent(s, agent);
    this.publishNativeAttention(s.id);
    // Best-effort seed of a live Codex session's provider-native id (no-op unless it's a
    // launch-marked Codex session that hasn't been seeded yet). Rescanning $CODEX_HOME every
    // tick for a session that never matches is wasteful, so an applicable miss backs off
    // exponentially (see below). tick() runs on a bare setInterval — never throw.
    if (agent && this.captureCodexSessionId) {
      this.maybeCaptureCodexSessionId(s);
    }
  }

  private async reconcileCodexQuestions(s: Session): Promise<boolean> {
    if (s.agentProvider !== "codex" || !this.codexQuestions) return false;
    await this.codexQuestions.refresh(s);
    // best-effort: an unreadable pane supplies no fresh evidence for the question.
    const visible = await this.herdr.readAsync(s.herdrAgentId, "visible").catch(() => null);
    const asks = visible === null ? [] : this.codexQuestions.observe(s, visible);
    if (asks.length) {
      this.codexQuestionsMissingSince.delete(s.id);
      this.publishCodexQuestions(s.id, asks, { ask: asks[0], asks });
      return true;
    }
    return this.reconcileUnseenCodexQuestions(s, visible === null);
  }

  private reconcileUnseenCodexQuestions(s: Session, paneUnreadable: boolean): boolean {
    const previous = this.lastBlockReason.get(s.id);
    if (!previous?.asks && !previous?.recheckAsks) return false;
    if (!s.operatorAssistant && paneUnreadable) return true;

    const recheck = s.operatorAssistant ? this.codexQuestions?.recheck(s) : null;
    const unchanged = recheck
      ? JSON.stringify(previous.asks) === JSON.stringify(recheck.asks)
      : !s.operatorAssistant;
    if (previous.asks && unchanged && this.inCodexQuestionGracePeriod(s.id)) return true;

    if (recheck?.asynchronous) {
      this.publishCodexQuestions(s.id, recheck.asks, { recheckAsks: recheck.asks });
      return true;
    }
    this.codexQuestionsMissingSince.delete(s.id);
    this.clearBlock(s.id);
    return false;
  }

  private inCodexQuestionGracePeriod(id: string): boolean {
    const since = this.codexQuestionsMissingSince.get(id);
    if (since !== undefined) return this.now() - since < 2000;
    this.codexQuestionsMissingSince.set(id, this.now());
    return true;
  }

  private publishCodexQuestions(
    id: string,
    questions: PendingAsk[],
    fields: Pick<BlockReason, "ask" | "asks" | "recheckAsks">,
  ): void {
    const sig = `codex-questions:${JSON.stringify(fields)}`;
    if (this.lastSig.get(id) === sig) return;
    this.lastSig.set(id, sig);
    this.emitBlock(id, {
      shape: "awaiting-input",
      options: [],
      tail: questions.flatMap((a) => a.questions.map((q) => q.question)),
      ...fields,
    });
  }

  private pushCodexQuestionState(s: Session, status: Session["status"]): void {
    if (status === "running" && this.codexQuestions?.pending(s.id).length) this.maybeProbe(s);
    this.maybePushAgentState(s.id);
  }

  private async reconcileAgent(s: Session, agent: HerdrAgent): Promise<void> {
    this.maybeReDriveRestoredAccount(s, agent);
    const hasCodexQuestions = await this.reconcileCodexQuestions({
      ...s,
      herdrAgentId: agent.terminalId,
    });
    // Re-fold liveness against this tick's fresh match (`lastMatched`) so a herdr-restored pane's
    // strand surfaces on the match change too, not only on the next throttled /proc sweep.
    // Feed `undefined` (silent) while liveness is unknown, so a retained
    // `lastClaudeAlive` value can't drive a husk/stranded verdict every tick.
    this.updateLiveness(
      s,
      this.livenessUnknown.has(s.id) ? undefined : this.lastClaudeAlive.get(s.id),
    );
    const status = mapState(agent.agentStatus);
    // Before the status write + onChange below: the edge probe's flag must lead the status.
    this.reconcileBackgroundBusy(s, status);
    const idChanged = agent.terminalId !== s.herdrAgentId;
    if (idChanged || status !== s.status || agent.agentStatus !== s.lastState) {
      this.store.update(s.id, {
        status,
        lastState: agent.agentStatus,
        ...(idChanged ? { herdrAgentId: agent.terminalId } : {}),
      });
      this.onChange(s.id, status); // nudge clients to re-attach the PTY to the fresh terminal
    }
    if (idChanged) {
      this.confirmedClaudeAsks.delete(s.id);
      this.lastClaudeAsk.delete(s.id);
      this.lastClaudePlan.delete(s.id);
      this.pendingPlan.delete(s.id);
      s = { ...s, herdrAgentId: agent.terminalId };
    }
    // Observe-only Stop↔herdr-done measurement + usage-halt detection on the done-EDGE.
    // Placed BEFORE the tryHookAwaitingBlock early-return below so a stale
    // `hookAwaitingInput` short-circuit can never swallow the measurement.
    this.handleStatusEdge(s, status);
    this.dropReadyToMergeIfActionable(s, status);
    // Left herdr-blocked (running/idle/done alike) → the working-while-blocked
    // display flag must drop in the SAME tick, not via the throttled probe paths.
    // The suppression-episode baseline goes with it (flag or not — a frozen
    // episode that already re-armed still holds one).
    if (status !== "blocked") {
      this.lastSuppressVisible.delete(s.id);
      if (this.workingWhileBlocked.delete(s.id)) this.onWorkingBlocked(s.id, false);
      // #2375: and the backstop episode — but only once its hold has expired. This branch runs on
      // EVERY tick of a non-`blocked` session, and a session HOLDING a gated block sits at exactly
      // such a status (the hook path below classifies precisely when herdr has not latched
      // `blocked`), so `release` refuses while the hold is live rather than deleting the episode
      // between cadences. What it does do is collect a spent episode, including one whose held
      // block cleared without ever being announced — the case `clearBlock` cannot reach, since it
      // early-returns when nothing was announced.
      this.blockBackstop?.release(s.id);
    }
    this.onLeaveResting(s.id, s.status, status);
    if (hasCodexQuestions) {
      return this.pushCodexQuestionState(s, status);
    }
    // Phase-1 push block-trigger (issue #704): a Notification awaiting-input edge
    // can classify THIS tick even before herdr latches "blocked". When it handles the
    // session (announced a block), short-circuit so the normal routing below doesn't
    // immediately wipe the just-emitted block. See tryHookAwaitingBlock.
    if (status !== "blocked" && (await this.tryHookAwaitingBlock(s))) return;

    await this.reconcileBlockStatus(s, status);
    // #1891: catch the working→idle timeout (a pure absence of activity — no emission sink fires for
    // it) and seed the state after a fresh match. Block/working EDGES already pushed via
    // emitBlock/emitActivity. Skipped on the tryHookAwaitingBlock early-return above — that path is a
    // blocked edge emitBlock already handled.
    this.maybePushAgentState(s.id);
  }

  private async reconcileBlockStatus(s: Session, status: Session["status"]): Promise<void> {
    if (status === "blocked") await this.maybeClassify(s, s.herdrAgentId);
    else if (status === "running") {
      if (!(await this.holdWorkingClaudeAsk(s)) && !(await this.holdWorkingClaudePlan(s)))
        this.maybeProbe(s);
    } else if (!(await this.holdHookedDialog(s))) this.maybeQuota(s, status);
  }

  /**
   * There's a next action again → drop the manual "ready to merge" parking so the row
   * rejoins the active group. Sticky otherwise (idle/done keep it).
   */
  private dropReadyToMergeIfActionable(s: Session, status: Session["status"]): void {
    if ((status === "running" || status === "blocked") && s.readyToMerge) {
      this.store.update(s.id, { readyToMerge: false });
      this.onReady(s.id, false);
    }
  }

  /**
   * On the done-EDGE (prior status ≠ "done", new status === "done") in reconcileAgent:
   * record the Stop↔herdr-done measurement window (when hooks are enabled) and detect
   * a usage-limit halt. Extracted to keep reconcileAgent under the complexity gate.
   */
  private handleDoneEdge(s: Session): void {
    if (hookSignalsActive()) this.measureStopWindow(s.id, this.now());
    this.detectUsageHalt(s);
  }

  /**
   * Halt-flag transitions at the status edge, dispatched from reconcileAgent (kept as one
   * call so that method stays under the complexity gate):
   *  - entering done  → detect a usage-limit halt (+ Stop-window measurement);
   *  - resuming work (running, by retry / resume() / drain / autopilot) → clear the flag,
   *    the single authoritative clear so a resumed session stops being badged "halted".
   */
  private handleStatusEdge(s: Session, status: Session["status"]): void {
    if (status === "done" && s.status !== "done") this.handleDoneEdge(s);
    else if (status === "running" && s.haltReason) this.clearHaltOnResume(s);
    // Separate statement, NOT chained onto the branches above: a running→done edge is both a done
    // edge and a park, and an `else if` here would let handleDoneEdge swallow the capture.
    this.trackResumeCost(s, status);
  }

  /** True when this row currently carries a cold-resume reading (#2042). All three move together,
   *  so any one being set means there is something to clear. */
  private hasResumeSignal(s: Session): boolean {
    return s.contextTokens != null || s.coldResumeAt != null || s.resumeCostUnits != null;
  }

  /**
   * Maintain the cold-resume reading across the running↔parked boundary (#2042).
   *
   * PARK (running → idle/done/blocked): measure what the next turn back will cost and store it. A
   * parked session's transcript cannot change, so this is measured ONCE rather than polled — and
   * `maybeProbe` only runs for RUNNING sessions, so a per-tick derivation would never see the
   * parked sessions this whole feature is about. Blocked counts as parked: a session waiting on the
   * operator goes cold exactly like an idle one.
   *
   * RESUME (→ running): clear it. That first turn back pays the cost the reading predicted and
   * every turn after it is warm, so leaving the row set would strand a `coldResumeAt` in the past —
   * permanently true against "now", pinning the HUD's warning across active, rewarmed work.
   *
   * Both directions skip the write when there is nothing to change, so a warm session is not
   * rewritten on every start and a Codex session is never written at all.
   */
  private trackResumeCost(s: Session, status: Session["status"]): void {
    const wasRunning = s.status === "running";
    const isRunning = status === "running";
    if (wasRunning === isRunning) return; // not a boundary crossing
    if (isRunning) {
      if (this.hasResumeSignal(s)) this.store.setResumeSignal(s.id, null);
      return;
    }
    let signal: ResumeSignal | null;
    try {
      signal = this.readResumeSignal(s);
    } catch (err) {
      console.warn(`[poller] cold-resume read failed for ${s.id}:`, err);
      return; // best-effort, same contract as maybeProbe: leave the row untouched, retry next park
    }
    if (signal || this.hasResumeSignal(s)) this.store.setResumeSignal(s.id, signal);
  }

  /**
   * Clear a session's usage-halt flag once it is working again. Persists null and emits
   * the clearing onHalt(null) so the delta-driven UI (the ⟳ chip, the "halted" badge,
   * RetryDialog preselect) drops it live. Gated by `s.haltReason` in the caller, so it
   * fires once — the next tick reads a null flag.
   */
  private clearHaltOnResume(s: Session): void {
    this.store.setHaltReason(s.id, null, null);
    this.onHaltCb(s.id, null, null);
  }

  /**
   * Detect a usage-limit halt at the done transition.
   *
   * Called at BOTH done-entry points (reapGone + reconcileAgent done-edge),
   * gated by `s.haltReason` being null so it only runs once per session.
   * Reads the transcript tail synchronously (bounded read — see readTranscriptTail),
   * wrapped in try/catch so a missing or unreadable file never throws into the
   * tick loop. On a confirmed halt: persists via setHaltReason and emits
   * onHalt so the UI can patch the live row.
   */
  private detectUsageHalt(s: Session): void {
    if (s.haltReason) return;
    if (s.operatorAssistant && s.agentProvider === "codex") {
      this.captureCodexSessionId?.(s);
      const current = this.store.get(s.id);
      const path =
        current?.providerSessionId &&
        findCodexRolloutById(current.providerSessionId, assistantCodexHome(s.worktreePath, s.id));
      if (!path) return;
      try {
        if (!codexCapacityInterrupted(readTranscriptTail(path))) return;
        const at = this.now();
        this.store.setHaltReason(s.id, "usage_limit", at);
        this.onHaltCb(s.id, "usage_limit", at);
      } catch {
        /* best-effort: unreadable rollout means no inferred capacity failure */
      }
      return;
    }
    try {
      const tail = readTranscriptTail(
        jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir),
      );
      // Match only NON-user transcript content: a user prompt mentioning usage-limit
      // phrasing must never be read as Claude's own halt notice (false positive on the
      // uncalibrated degrade path, where the usage corroboration is bypassed).
      const reason = classifyHalt(
        assistantSideText(tail),
        this.usageLimitsSvc.limits(this.now()),
        config.usageHoldPct,
      );
      if (reason) {
        const haltedAt = this.now();
        this.store.setHaltReason(s.id, reason, haltedAt);
        this.onHaltCb(s.id, reason, haltedAt);
      }
    } catch {
      // best-effort: file may not exist for a never-run session
    }
  }

  /**
   * A Claude agent that vanished shortly after its spawn without ever writing a transcript died at
   * launch (e.g. the egress runner handing claude a /dev/null stdin) — flag it `error` so the
   * session reads "halted on an error", not a healthy done. Called from reapGone only: the
   * done-edge of a still-alive idle pane is no launch failure. Cleared on resume as usual.
   */
  private detectLaunchFailure(s: Session): void {
    if (s.haltReason || s.terminal || isOperatorAssistant(s)) return;
    if ((s.agentProvider ?? "claude") !== "claude" || !s.claudeSessionId) return;
    if (this.now() - s.createdAt >= LAUNCH_FAIL_WINDOW_MS) return;
    if (existsSync(jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir))) return;
    console.warn(
      `[poller] ${s.id}: agent exited at launch (no transcript, sandbox=${s.sandboxApplied ?? "trusted"}) — halting as error`,
    );
    const haltedAt = this.now();
    this.store.setHaltReason(s.id, "error", haltedAt);
    this.onHaltCb(s.id, "error", haltedAt);
  }

  /**
   * Push block-trigger (#704): a Notification reported an awaiting-input
   * edge. Classify THIS tick even if herdr hasn't latched "blocked" yet, so the block
   * surfaces ≤ ~1 tick after the agent asks — independent of herdr's latchy status +
   * the PTY-regex *detection* heuristics. classifyBlocked still supplies the menu/yes-no
   * options + tail (the Notification payload has none). The PTY read stays on the TICK
   * (maybeClassify), never in the route (single-loop-no-sync-exec). Callers skip this
   * when status==="blocked" already (the normal branch classifies), to avoid a double
   * read. The marker is consumed only once a classify ACTUALLY runs (maybeClassify
   * returns true): if its reclassifyMs throttle skips this tick, we KEEP the marker and
   * retry next tick — still faster/more reliable than waiting on herdr's latchy
   * "blocked" fallback. When the type never arrives (the common skip-permissions case),
   * this is dormant and detection stays on the herdr-blocked fallback.
   *
   * Returns true when it announced an awaiting-input/menu/yes-no block (lastSig set to a
   * non-stall reason) → the caller must short-circuit: running the normal running/idle
   * routing this tick (`maybeProbe`→`applyOutcome`→`clearBlock`, or the idle-branch
   * `clearBlock`) would immediately wipe the just-emitted block. The next tick (no
   * marker) routes normally, so a resolved prompt clears via the usual path. A non-block
   * classify (e.g. a working spinner suppressed it) returns false → normal routing runs.
   */
  private async tryHookAwaitingBlock(s: Session): Promise<boolean> {
    if (!hookSignalsActive() || !this.hookAwaitingInput.has(s.id)) return false;
    const trigger = this.hookDialogAt.get(s.id);
    // Consume the marker only when the classify actually ran (throttle didn't skip);
    // a throttled tick keeps the marker so the next tick retries the surface.
    if (
      (await this.maybeClassify(s, s.herdrAgentId)) &&
      this.hookDialogAt.get(s.id) === trigger &&
      !this.waitingForClaudeAskPaint(s.id) &&
      !this.waitingForClaudePlanPaint(s.id)
    ) {
      this.hookAwaitingInput.delete(s.id);
      this.hookDialogAt.delete(s.id);
    }
    const sig = this.lastSig.get(s.id);
    return sig !== undefined && sig !== STALL_SIG;
  }

  private waitingForClaudeAskPaint(id: string): boolean {
    const at = this.hookDialogAt.get(id)?.at;
    return (
      at !== undefined &&
      this.now() - at < DIALOG_PAINT_GRACE_MS &&
      this.pendingAsk.has(id) &&
      !this.confirmedClaudeAsks.has(id)
    );
  }

  private waitingForClaudePlanPaint(id: string): boolean {
    const trigger = this.hookDialogAt.get(id);
    const pending = this.pendingPlan.get(id);
    if (
      !trigger ||
      !pending ||
      trigger.toolUseId !== pending.toolUseId ||
      this.confirmedClaudePlan(id)
    )
      return false;
    const previous = this.lastClaudePlan.get(id);
    return (
      this.now() - trigger.at < DIALOG_PAINT_GRACE_MS ||
      Boolean(previous?.visible && !previous.departed && previous.toolUseId !== pending.toolUseId)
    );
  }

  /** #2779: an `awaiting-input` read while a hooked dialog opened moments ago and no menu is
   *  announced yet — the dialog is still painting, so the reading is not announced. */
  private withheldWhilePainting(id: string, reason: UnidentifiedBlock): boolean {
    if (reason.shape !== "awaiting-input") return false;
    const at = this.hookDialogAt.get(id)?.at;
    if (at === undefined || this.now() - at >= DIALOG_PAINT_GRACE_MS) return false;
    return this.lastBlockReason.get(id)?.shape !== "menu";
  }

  /**
   * A resting tick (herdr done/idle) over an announced block that carries a hooked dialog's
   * `ask`/`plan`: herdr can read the open dialog as resting, and `maybeQuota`'s clear would drop the
   * ask for good — the re-announced menu then has none to answer with. Keep the block while the pane
   * still reads as a menu (re-emitting a repaint, e.g. the next question); any other read, or a
   * failed one, returns false so the caller clears it as before. A working tick holds only an
   * occurrence corroborated by the pane and rechecks that evidence at the same cadence.
   */
  private async holdHookedDialog(s: Session): Promise<boolean> {
    const id = s.id;
    const announced = this.lastBlockReason.get(id);
    if (!announced?.ask && !announced?.plan && !this.currentNativePlanApproval(id)) return false;
    const t = this.now();
    if (t - (this.lastReadAt.get(id) ?? 0) < this.reclassifyMs) return true;
    this.lastReadAt.set(id, t);
    let reason: UnidentifiedBlock;
    try {
      ({ reason } = await this.readClassifiedPane(id, s.herdrAgentId));
    } catch (err) {
      console.warn(`[poller] classify failed for ${id}:`, err);
      return false;
    }
    if (reason.shape !== "menu") return false;
    const sig = JSON.stringify(reason);
    if (sig !== this.lastSig.get(id)) {
      this.lastSig.set(id, sig);
      this.emitBlock(id, reason);
    }
    return true;
  }

  private async holdWorkingClaudeAsk(s: Session): Promise<boolean> {
    const confirmed = this.confirmedClaudeAsk(s.id);
    if (!confirmed) return false;
    const held = await this.holdHookedDialog(s);
    const current = this.pendingAsk.get(s.id);
    if (current && current.toolUseId !== confirmed.toolUseId) return true;
    if (held && this.confirmedClaudeAsk(s.id)) return true;
    if (current) this.clearBlock(s.id);
    return false;
  }

  private async holdWorkingClaudePlan(s: Session): Promise<boolean> {
    const confirmed = this.currentNativePlanApproval(s.id);
    if (!confirmed) return false;
    const held = await this.holdHookedDialog(s);
    const pending = this.pendingPlan.get(s.id);
    if (pending && pending.toolUseId !== confirmed) return true;
    if (held && this.currentNativePlanApproval(s.id) === confirmed) return true;
    if (pending) this.clearBlock(s.id);
    return false;
  }

  /** `classify`, plus #2779: a hooked dialog is the chrome a mid-paint menu is still missing, and
   *  the option run a dialog taller than the tail has lost. */
  private async readClassifiedPane(id: string, terminal: string) {
    const ask = this.pendingAsk.get(id);
    const plan = this.pendingPlan.get(id);
    let visible: string;
    try {
      visible = await this.herdr.readAsync(terminal, "visible");
    } catch (error) {
      if (this.pendingAsk.get(id) === ask) this.confirmedClaudeAsks.delete(id);
      const observed = this.lastClaudePlan.get(id);
      if (observed && this.pendingPlan.get(id) === plan) observed.visible = false;
      throw error;
    }
    const raw = this.classify(visible);
    if (this.pendingPlan.get(id) === plan)
      await this.observeClaudePlan(id, terminal, plan?.toolUseId, visible, raw);
    if (this.pendingAsk.get(id) === ask)
      await this.observeClaudeAsk(id, terminal, ask, visible, raw);
    return { visible, reason: this.withPromptText(id, visible, raw) };
  }

  private withPromptText(id: string, visible: string, raw: BlockReason): UnidentifiedBlock {
    const reason =
      this.pendingAsk.has(id) || this.pendingPlan.has(id) ? promoteDemotedMenu(raw) : raw;
    const prompt = promptText(visible, reason);
    return prompt ? { ...reason, prompt } : reason;
  }

  private async observeClaudePlan(
    id: string,
    terminal: string,
    toolUseId: string | undefined,
    visible: string,
    reason: BlockReason,
  ): Promise<void> {
    const observation = this.lastClaudePlan.get(id);
    const previous = observation?.terminal === terminal ? observation : undefined;
    const row = matchesClaudePlanMenu(visible, reason);
    if (row === undefined) {
      this.observeClaudePlanDeparture(id, toolUseId, previous, visible, reason);
      return;
    }
    if (!toolUseId) return;
    if (previous?.toolUseId === toolUseId) {
      previous.visible = !previous.departed;
      return;
    }
    const predecessor = previous && !previous.departed ? previous : undefined;
    const prior = predecessor?.history;
    const history = await this.herdr
      .readRecentHistory?.(terminal, visible, row, prior?.boundary)
      // best-effort: a raced or unsupported history read leaves the successor unconfirmed.
      .catch(() => null);
    if (this.pendingPlan.get(id)?.toolUseId !== toolUseId) return;
    if (predecessor) {
      predecessor.visible = true;
      const appended = appendedPaneHistory(prior, history);
      if (!appended || !hasClaudePlanDeparture(appended, predecessor.succeeded)) return;
    }
    this.lastClaudePlan.set(id, { toolUseId, terminal, history, visible: true, departed: false });
  }

  private observeClaudePlanDeparture(
    id: string,
    toolUseId: string | undefined,
    previous: ClaudePlanObservation | undefined,
    visible: string,
    reason: BlockReason,
  ): void {
    if (!previous) return;
    previous.visible = false;
    if (
      hasClaudeNormalPrompt(visible) ||
      tailLines(visible, 1)[0]?.trim() === "Interrupted · What should Claude do instead?" ||
      (reason.shape === "menu" && reason.options.length)
    ) {
      previous.departed = true;
      if (previous.toolUseId === toolUseId) this.pendingPlan.delete(id);
    }
  }

  private async observeClaudeAsk(
    id: string,
    terminal: string,
    ask: PendingAsk | undefined,
    visible: string,
    reason: BlockReason,
  ): Promise<void> {
    const previous = this.previousClaudeAsk(id, terminal, visible);
    if (!ask) return;
    const menuRow = matchesClaudeAskMenu(visible, reason, ask);
    if (menuRow === undefined) {
      if (
        this.confirmedClaudeAsks.get(id) !== ask.toolUseId ||
        !matchesClaudeAskReview(visible, ask)
      )
        this.confirmedClaudeAsks.delete(id);
      return;
    }
    if (previous?.ask.toolUseId === ask.toolUseId && previous.history) {
      this.confirmedClaudeAsks.set(id, ask.toolUseId);
      return;
    }
    const predecessor =
      previous &&
      !previous.departed &&
      previous.ask.toolUseId !== ask.toolUseId &&
      matchesClaudeAskMenu(visible, reason, previous.ask) !== undefined
        ? previous
        : undefined;
    const history = await this.herdr
      .readRecentHistory?.(terminal, visible, menuRow, predecessor?.history?.boundary)
      // best-effort: a raced or unsupported history read leaves identical successors unconfirmed.
      .catch(() => null);
    if (this.pendingAsk.get(id) !== ask) return;
    if (predecessor && !this.provesClaudeAskTransition(predecessor, history)) return;
    this.confirmedClaudeAsks.set(id, ask.toolUseId);
    this.rememberClaudeAsk(id, ask, terminal, history);
  }

  private previousClaudeAsk(id: string, terminal: string, visible: string) {
    const previous = this.lastClaudeAsk.get(id);
    if (!previous) return undefined;
    if (previous.terminal !== terminal) {
      this.lastClaudeAsk.delete(id);
      return undefined;
    }
    if (hasClaudeNormalPrompt(visible)) previous.departed = true;
    return previous;
  }

  private rememberClaudeAsk(
    id: string,
    ask: PendingAsk,
    terminal: string,
    history: PositionedPaneHistory | null | undefined,
  ): void {
    if (!history) {
      this.lastClaudeAsk.set(id, { ask, terminal });
      return;
    }
    const { paneId, terminalId, width, boundary, origin, preceding } = history;
    this.lastClaudeAsk.set(id, {
      ask,
      terminal,
      history: { paneId, terminalId, width, boundary, origin, preceding },
    });
  }

  private provesClaudeAskTransition(
    previous: ClaudeAskObservation,
    history: PositionedPaneHistory | null | undefined,
  ): boolean {
    const appended = appendedPaneHistory(previous.history, history);
    return !!(appended && previous.answers && matchesClaudeAskReceipt(appended, previous.answers));
  }

  /** Prune tracking state for sessions no longer active (archived/removed). */
  private pruneInactive(activeIds: Set<string>): void {
    this.codexQuestions?.prune(activeIds);
    for (const id of this.nativeAttention.keys())
      if (!activeIds.has(id)) this.nativeAttention.delete(id);
    for (const id of this.codexQuestionsMissingSince.keys())
      if (!activeIds.has(id)) this.codexQuestionsMissingSince.delete(id);
    const tracked = new Set([
      ...this.lastSig.keys(),
      ...this.lastClaudeAsk.keys(),
      ...this.lastClaudePlan.keys(),
      ...this.lastReadAt.keys(),
      ...this.lastAuthMtime.keys(),
      ...this.restAuthTxn.keys(),
      ...this.restAuthPtyObserved.keys(),
      ...this.restAuthPtyConfirmed.keys(),
      ...this.lastAuthPtyAt.keys(),
      ...this.lastAuthUrlEmitted.keys(),
      ...this.lastProbeAt.keys(),
      ...this.codexCaptureBackoff.keys(),
      ...this.lastActivitySig.keys(),
      ...this.lastActivity.keys(),
      ...this.lastPushedState.keys(),
      ...this.lastActiveTurnAt.keys(),
      ...this.pushInFlight,
      ...this.lastTurnVisible.keys(),
      ...this.idleConfirmedAt.keys(),
      ...this.lastIdleConfirmAt.keys(),
      ...this.idleConfirmInFlight,
      ...this.liveness.keys(),
      ...this.previewStopState.keys(),
      ...this.workingWhileBlocked,
      ...this.lastSuppressVisible.keys(),
      ...this.lastHookActivityAt.keys(),
      ...this.hookTicks.keys(),
      ...this.hookAwaitingInput,
      ...this.hookDialogAt.keys(),
      ...this.pendingStopAt.keys(),
      ...this.pendingDoneAt.keys(),
      ...this.lastClaudeAlive.keys(),
      ...this.lastLiveness.keys(),
      ...this.strandedSweeps.keys(),
      ...this.reviveInFlight,
      ...this.reviveGaveUp,
      ...this.backgroundBusy.keys(),
      ...this.bgCapped,
    ]);
    for (const id of tracked) {
      if (!activeIds.has(id)) {
        this.lastReadAt.delete(id);
        this.lastSig.delete(id);
        this.lastAuthMtime.delete(id);
        this.restAuthTxn.delete(id);
        this.restAuthPtyObserved.delete(id);
        this.restAuthPtyConfirmed.delete(id);
        this.lastAuthPtyAt.delete(id);
        this.lastAuthUrlEmitted.delete(id);
        this.lastBlockReason.delete(id);
        this.prompts.delete(id);
        this.confirmedClaudeAsks.delete(id);
        this.lastClaudeAsk.delete(id);
        this.lastClaudePlan.delete(id);
        this.pendingAsk.delete(id);
        this.pendingPlan.delete(id);
        this.lastProbeAt.delete(id);
        this.codexCaptureBackoff.delete(id);
        this.lastActivitySig.delete(id);
        this.lastActivity.delete(id);
        this.persistedIdentity.delete(id);
        // #1891: lifecycle-state push tracking
        this.lastPushedState.delete(id);
        this.lastActiveTurnAt.delete(id);
        this.pushInFlight.delete(id);
        this.lastTurnVisible.delete(id);
        this.idleConfirmedAt.delete(id);
        this.lastIdleConfirmAt.delete(id);
        this.idleConfirmInFlight.delete(id);
        this.liveness.delete(id);
        this.previewStopState.delete(id);
        this.idleStopSilentLogged.delete(id);
        this.livenessUnknown.delete(id);
        // archived/removed → no client cares anymore; drop without an emit
        this.workingWhileBlocked.delete(id);
        this.lastSuppressVisible.delete(id);
        // Phase-1 push-hook tracking (issue #704)
        this.lastHookActivityAt.delete(id);
        this.hookTicks.delete(id);
        this.hookAwaitingInput.delete(id);
        this.hookDialogAt.delete(id);
        // Observe-only Stop↔herdr-done markers (issue #713)
        this.pendingStopAt.delete(id);
        this.pendingDoneAt.delete(id);
        // Liveness / auto-revive tracking (#1630)
        this.lastClaudeAlive.delete(id);
        this.lastLiveness.delete(id);
        this.strandedSweeps.delete(id);
        this.reviveInFlight.delete(id);
        this.reviveGaveUp.delete(id);
        // Blocked-pane backstop (#2375): episode + re-ask stamp for a session nobody tracks.
        this.blockBackstop?.forget(id);
        // Background-shell flag: emit the clear so a client holding it doesn't keep it forever.
        this.clearBackgroundBusy(id);
        this.bgCapped.delete(id);
      }
    }
    // Phase-1 (issue #704): drop the HookIngest ring buffers for dead sessions too
    // (so they don't grow unbounded by session count). No-op when unwired.
    this.pruneHooks?.(activeIds);
  }

  /** Last-emitted activity signal per running session, for client bootstrap. */
  activitySnapshot(): Record<string, SessionActivity> {
    return Object.fromEntries(this.lastActivity);
  }

  /**
   * Phase-1 push activity (issue #704), fed by HookIngest.onSignal for both
   * `PostToolUse` (`status:"ok"`) and `PostToolUseFailure` (`status:"error"`). Builds
   * a `SessionActivity` from the tool name + a windowed heat-strip tick and routes it
   * through the existing dedup `emitActivity` — the SAME sink the poll path uses, so
   * push + poll never bypass the dedup or oscillate. A `PostToolUse` push carries a
   * REAL tool summary (vs. the interim heartbeat's `summary:null`), so it beats the
   * interim emit on the freshness guard below.
   *
   * No-op when `hookSignalsActive()` is false (the sink is never wired in that case, so
   * this is belt-and-suspenders for direct callers/tests). Records `lastHookActivityAt`
   * so `maybeProbe` knows the push path is fresh.
   */
  ingestActivity(
    id: string,
    ev: { toolName?: string; status?: "ok" | "error"; ts?: number },
  ): void {
    if (!hookSignalsActive()) return;
    const t = ev.ts ?? this.now();
    // heat-strip: append this tick, window to STRIP_WINDOW_MS (mirrors SessionLiveness's interim heat-strip).
    // Skip a duplicate same-ms tick so two events stamped identically dedupe through
    // `emitActivity` (the strip would otherwise differ → spurious re-emit).
    const ticks = this.hookTicks.get(id) ?? [];
    if (ticks[ticks.length - 1] !== t) ticks.push(t);
    const cutoff = t - STRIP_WINDOW_MS;
    const windowed = ticks.filter((ts) => ts >= cutoff);
    this.hookTicks.set(id, windowed);
    // recentErrTs: only the error ticks within the window (a failure feeds error heat
    // via the push path so the freshness guard below can safely suppress the probe's
    // redundant emit without dropping error signal — Finding 3). We don't retain a
    // separate error-tick list across calls (the strip is coarse + windowed), so a
    // single push contributes its own `t` to recentErrTs when it's an error.
    const recentErrTs = ev.status === "error" ? [t] : [];
    const previous = this.lastActivity.get(id);
    this.emitActivity(id, {
      lastActivityTs: t,
      // A real tool name — non-null so it beats the interim `summary:null` heartbeat.
      // We don't have rich tool_input here; the bare tool name is the available summary.
      summary: ev.toolName ?? null,
      recentTs: windowed,
      recentErrTs,
      ...(previous?.runtimeModel ? { runtimeModel: previous.runtimeModel } : {}),
      ...(previous?.runtimeEffort ? { runtimeEffort: previous.runtimeEffort } : {}),
      // #2863: only the transcript probe can read a CI-polling run; each poll is itself a hook
      // push, so keep the probe's last reading until the probe updates it.
      ...(previous?.ciPolling ? { ciPolling: previous.ciPolling } : {}),
    });
    this.lastHookActivityAt.set(id, t);
  }

  /**
   * Phase-1 push notification (issue #704), fed by HookIngest.onSignal for
   * `Notification` events. An awaiting-input type (see BLOCK_NOTIFICATION_TYPES) sets a
   * marker consumed by `reconcileAgent` to classify THIS tick — surfacing the block
   * ≤ ~1 tick after the agent asks, independent of herdr's latchy `blocked` status.
   * `idle_prompt` clears the marker (idle is handled by herdr mapping; never force a
   * block). Any other type is a no-op here — unknown types are already logged upstream,
   * and an awaiting-input edge we haven't confirmed simply stays on the existing
   * `herdr-blocked → classifyBlocked` fallback (no regression).
   *
   * No-op when `hookSignalsActive()` is false.
   */
  ingestNotification(id: string, type: string): void {
    if (!hookSignalsActive()) return;
    if (BLOCK_NOTIFICATION_TYPES.has(type)) this.hookAwaitingInput.add(id);
    else if (type === "idle_prompt") this.hookAwaitingInput.delete(id);
    // else: unknown/other type → no-op (dormant; fallback detection unchanged).
  }

  /**
   * Phase-2 push lifecycle (issue #709): a SessionStart hook confirms the agent booted.
   * Flips claude-liveness → true immediately (ahead of the throttled liveness sweep),
   * reusing the sweep's own map + flip-dedup so push + poll never double-emit. Boot
   * liveness is monotonic (true until exit), so this cannot oscillate with the sweep,
   * which will agree (the process is alive — the hook fired from inside it). No-op when
   * `hookSignalsActive()` is false.
   * (Stop/SessionEnd consumption is deferred to #713 — observe-only this phase.)
   */
  ingestSessionStart(id: string): void {
    if (!hookSignalsActive()) return;
    // A live SessionStart hook fired from inside the process → it's alive (liveness is always "alive"
    // when the /proc bit is true). Keep both maps in sync and emit the additive 3-arg signal.
    if (this.lastLiveness.get(id) !== "alive") {
      this.lastClaudeAlive.set(id, true);
      this.lastLiveness.set(id, "alive");
      this.livenessWiring.onChange(id, true, "alive");
    }
  }

  /**
   * Observe-only Stop measurement (issue #713), fed by HookIngest.onSignal for `Stop`
   * events. Records the Stop's receive time as one half of the Stop↔herdr-done pairing.
   * If a done-flip is already pending within the horizon, herdr won this turn's race —
   * emit the (≤0) window immediately and clear the pending done. Otherwise park the Stop
   * so the next done-flip in `measureStopWindow` can pair it (a stale prior pending stop
   * is silently overwritten — Stop is a per-turn edge, only the latest matters).
   *
   * Pure measurement: never touches status, routing, or any block/activity state — polling
   * stays authoritative. No-op when `hookSignalsActive()` is false.
   */
  ingestStopMeasure(id: string, stopAt: number): void {
    if (!hookSignalsActive()) return;
    const d = this.pendingDoneAt.get(id);
    if (d !== undefined && stopAt - d <= STOP_WINDOW_MAX_MS) {
      // herdr-wins: the done-flip preceded this Stop (window ≤ 0).
      this.onStopWindow?.(id, d - stopAt);
      this.pendingDoneAt.delete(id);
    } else {
      this.pendingStopAt.set(id, stopAt);
    }
  }

  /**
   * Observe-only done-edge half of the Stop↔herdr-done pairing (issue #713), called from
   * `reconcileAgent` on a done-flip. If a Stop is already pending within the horizon, Stop
   * won this turn's race — emit the (≥0) window and clear it. Otherwise park the done as
   * pending so a later `ingestStopMeasure` can pair it; if a prior pending done is being
   * superseded (it never paired) emit a `null` for it first, then record this one.
   *
   * Pure measurement: never touches status, onChange, or routing — emit + marker
   * bookkeeping only.
   */
  private measureStopWindow(id: string, doneAt: number): void {
    const st = this.pendingStopAt.get(id);
    if (st !== undefined && doneAt - st <= STOP_WINDOW_MAX_MS) {
      // stop-wins: the Stop preceded this done-flip (window ≥ 0).
      this.onStopWindow?.(id, doneAt - st);
      this.pendingStopAt.delete(id);
    } else {
      // No pairable Stop. A prior pending done is being superseded by this fresh one and
      // never paired → emit null for it before overwriting.
      if (this.pendingDoneAt.has(id)) this.onStopWindow?.(id, null);
      this.pendingDoneAt.set(id, doneAt);
    }
  }

  /**
   * Per-tick expiry sweep for the observe-only Stop↔done markers (issue #713). A pending
   * done that aged past the horizon never paired with a Stop → emit `null` (no-stop) and
   * drop it. A pending Stop that aged out is dropped SILENTLY — a Stop with no done-flip is
   * not a done-flip and emits nothing. Inert when `hookSignalsActive()` is false (callers gate).
   */
  private expireStaleStopWindows(): void {
    const now = this.now();
    for (const [id, doneAt] of this.pendingDoneAt) {
      if (now - doneAt > STOP_WINDOW_MAX_MS) {
        this.onStopWindow?.(id, null);
        this.pendingDoneAt.delete(id);
      }
    }
    for (const [id, stopAt] of this.pendingStopAt) {
      if (now - stopAt > STOP_WINDOW_MAX_MS) this.pendingStopAt.delete(id);
    }
  }

  /**
   * Unified per-tick probe for a *running* agent: a SINGLE read+parse of its
   * transcript feeds BOTH the activity signal and the stall decision. Throttled to
   * `probeCheckMs` per session via one `lastProbeAt` map; best-effort (a throwing
   * probe is logged and skipped until the next cadence).
   *
   * Delegates the transcript-vs-interim liveness routing + both liveness diffs +
   * the interim heat-strip to this session's `SessionLiveness` instance (see
   * `src/session-liveness.ts`) — the module returns a verdict (`step`), which
   * `applyOutcome` maps onto the poller's fire/clear emitters. The
   * transcript path resolves synchronously ({outcome}); the interim path returns
   * a module-owned Promise ({pending}) resolved fire-and-forget.
   *
   * Stall: a working agent whose transcript has gone silent past the stall
   * window (no new tool-use; a running tool is excluded until the hung-command
   * ceiling) is only a *candidate*, confirmed with a live-terminal liveness diff
   * (module-owned) — only a frozen buffer + a silent transcript is a real stall.
   * Surfaces as a "needs you" reason; fires once per episode (guarded by
   * `lastSig === STALL_SIG`, still owned by the poller) until the turn
   * progresses, then re-arms.
   */
  private maybeProbe(s: Session): void {
    const t = this.now();
    if (t - (this.lastProbeAt.get(s.id) ?? 0) < this.probeCheckMs) return;
    this.lastProbeAt.set(s.id, t);
    let signals: TranscriptSignals;
    try {
      signals = this.probe(s);
    } catch (err) {
      console.warn(`[poller] transcript probe failed for ${s.id}:`, err);
      return; // best-effort; retry next cadence
    }
    const hookFresh = this.hookActivityFresh(s.id, t);
    if (this.codexQuestions?.pending(s.id).length) {
      if (signals.activity) this.emitProbeActivity(s.id, signals.activity, hookFresh);
      return;
    }
    const step = this.livenessFor(s.id).step(s.herdrAgentId, signals, t, hookFresh);
    if (!("pending" in step)) {
      // transcript path: poller owns the transcript activity emit (unchanged gating), then
      // the verdict. Phase-1 freshness guard (issue #704, Finding 3): when push activity is
      // fresh, the push path already carries this session with a REAL tool summary (vs. the
      // transcript probe's), so skip the probe's redundant *non-error* activity emit. Error
      // heat is NEVER dropped: `PostToolUseFailure` feeds `recentErrTs` via the push path, so
      // suppression is safe — and as a belt-and-suspenders guard, if the probe carries error
      // heat the push hasn't emitted, we still emit it.
      if (signals.activity) this.emitProbeActivity(s.id, signals.activity, hookFresh);
      if ("outcome" in step) this.applyOutcome(s, step.outcome);
      else void step.transcriptPending.then((o) => this.applyOutcome(s, o));
    } else {
      void step.pending.then((o) => this.applyOutcome(s, o));
    }
  }

  /** Prefer a fresh hook summary while still folding in what only the probe learns: runtime
   *  identity, and the CI-polling reading (#2863), which the probe sets or clears. */
  private emitProbeActivity(id: string, activity: SessionActivity, hookFresh: boolean): void {
    if (!hookFresh || activity.recentErrTs.length > 0) {
      this.emitActivity(id, activity);
      return;
    }
    const previous = this.lastActivity.get(id);
    if (!previous) return;
    const runtimeModel = activity.runtimeModel ?? previous.runtimeModel;
    const runtimeEffort = activity.runtimeEffort ?? previous.runtimeEffort;
    const pollingSame = JSON.stringify(activity.ciPolling) === JSON.stringify(previous.ciPolling);
    if (
      runtimeModel === previous.runtimeModel &&
      runtimeEffort === previous.runtimeEffort &&
      pollingSame
    )
      return;
    const rest = { ...previous };
    delete rest.ciPolling;
    this.emitActivity(id, {
      ...rest,
      ...(runtimeModel ? { runtimeModel } : {}),
      ...(runtimeEffort ? { runtimeEffort } : {}),
      ...(activity.ciPolling ? { ciPolling: activity.ciPolling } : {}),
    });
  }

  /**
   * Map a `SessionLiveness` verdict onto the poller's unchanged fire/clear
   * emitters, preserving today's exact ordering (stale-sig guard → heartbeat →
   * stall). `clearStaleBlock` mirrors the old `probeTerminalInterim`'s guard: a
   * running agent must not carry a stale *non-stall* block sig left over from a
   * prior blocked state.
   */
  private applyOutcome(s: Session, o: LivenessOutcome): void {
    if (this.codexQuestions?.pending(s.id).length || this.confirmedClaudeAsk(s.id)) return;
    if (o.clearStaleBlock) {
      if (this.lastSig.has(s.id) && this.lastSig.get(s.id) !== STALL_SIG) this.clearBlock(s.id);
    }
    if (o.activity) this.emitActivity(s.id, o.activity);
    switch (o.verdict) {
      case "fire":
        this.fireStall(s.id, o.visible!);
        break;
      case "clearStall":
        this.clearStall(s.id);
        break;
      case "clearBroad":
        this.clearBlock(s.id);
        break;
      case "none":
        break;
    }
  }

  /**
   * Phase-1 (issue #704): is the push (PostToolUse) activity for this session fresh
   * enough that the transcript/interim probe should defer its redundant activity emit?
   * Fresh = a push landed within `2 × probeCheckMs` (two probe cadences — long enough
   * to bridge the gap between two pushes, short enough that a gone-quiet push hands the
   * active path back to the probe). Always false when `hookSignalsActive()` is false (the map
   * stays empty), so the probe emits exactly as today — the fallback.
   */
  private hookActivityFresh(id: string, now: number): boolean {
    if (!hookSignalsActive()) return false;
    const at = this.lastHookActivityAt.get(id);
    return at !== undefined && now - at < 2 * this.probeCheckMs;
  }

  /** Single sink for block emissions: keep the `lastBlockReason` snapshot map in step
   *  (set on a reason, delete on clear) and forward to the injected `onBlock`. All block
   *  fire/clear paths route through here so a fresh client can bootstrap current blocks. */
  private emitBlock(id: string, unidentified: UnidentifiedBlock | null): void {
    const ask = this.pendingAsk.get(id);
    const plan = this.pendingPlan.get(id);
    // Only a rendered dialog can be the AskUserQuestion / plan approval — never a stall, quota or a
    // bare prompt.
    if (unidentified?.shape === "menu" && ask) unidentified = { ...unidentified, ask };
    if (unidentified?.shape === "menu" && plan?.payload)
      unidentified = { ...unidentified, plan: plan.payload };
    const block = unidentified && this.withPrompt(id, unidentified);
    if (!block) this.dropClearedAsk(id, ask);
    if (!block && plan) this.clearPlanBlock(id, plan.toolUseId);
    if (block) this.lastBlockReason.set(id, block);
    else {
      this.lastBlockReason.delete(id);
      this.prompts.delete(id);
    }
    this.onBlock(id, block);
    this.publishNativeAttention(id);
    // #1891: mirror the block/unblock EDGE to herdr on the same tick. Driven from this sink (not a
    // post-routing call in reconcileAgent) so a hook-driven awaiting-input block that early-returns at
    // `tryHookAwaitingBlock` still pushes `blocked` immediately, not a tick late.
    this.maybePushAgentState(id);
  }

  // The block that carried the ask/plan cleared: the session left the dialog (answered,
  // Esc-cancelled, rejected, interrupted). Drop it so it can never ride a LATER unrelated menu (a
  // permission prompt) — a cancel or a plan rejection sends no PostToolUse and an interrupt no
  // Stop. One not yet announced survives an older block's clear: its dialog is still on its way.
  private dropClearedAsk(id: string, ask: PendingAsk | undefined): void {
    if (!this.lastBlockReason.get(id)?.ask) return;
    this.confirmedClaudeAsks.delete(id);
    if (ask && this.askHolds.get(id) === ask.toolUseId) {
      console.warn(`[ask] block cleared mid-answer session=${id} tool_use=${ask.toolUseId} (kept)`);
    } else if (!ask || !this.awaitingClaudeSuccessor(id, ask.toolUseId)) this.pendingAsk.delete(id);
  }

  /** `block` with its prompt's id: the known one while the prompt is unchanged, else a new one. */
  private withPrompt(id: string, block: UnidentifiedBlock): BlockReason {
    const { prompt, ...rest } = block;
    if (!prompt) {
      this.prompts.delete(id);
      return rest;
    }
    const fingerprint = promptFingerprint(block);
    let known = this.prompts.get(id);
    if (known?.fingerprint !== fingerprint) {
      known = { id: randomUUID(), fingerprint };
      this.prompts.set(id, known);
    }
    const { text, partial } = prompt;
    return {
      ...rest,
      prompt: { id: known.id, text, partial, answerable: promptAnswerable(block) },
    };
  }

  private clearPlanBlock(id: string, toolUseId: string): void {
    const observed = this.lastClaudePlan.get(id);
    if (observed?.toolUseId === toolUseId) {
      observed.visible = false;
      this.pendingPlan.delete(id);
    } else if (this.lastBlockReason.get(id)?.plan?.toolUseId === toolUseId) {
      this.pendingPlan.delete(id);
    }
  }

  /**
   * #3165: a PreToolUse(AskUserQuestion) hook arrived — remember the dialog (replacing any earlier
   * one) and, when a block is already announced, re-emit it carrying `ask` so clients open the
   * panel without waiting for the next reclassify.
   */
  ingestAsk(id: string, ask: PendingAsk): void {
    if (this.pendingAsk.get(id)?.toolUseId !== ask.toolUseId) this.confirmedClaudeAsks.delete(id);
    this.pendingAsk.set(id, ask);
    const announced = this.lastBlockReason.get(id);
    if (announced) this.emitBlock(id, announced);
    else this.publishNativeAttention(id);
  }

  /**
   * #3165: the dialog ended. With a `toolUseId` (PostToolUse) only that ask clears; without one
   * (Stop / SessionEnd) whatever is pending clears. An announced block is re-emitted without `ask`
   * so clients close the panel even before the poller reclassifies the pane.
   */
  resolveAsk(id: string, toolUseId?: string, answers?: Record<string, string> | null): void {
    const previous = this.lastClaudeAsk.get(id);
    if (
      previous &&
      previous.ask.toolUseId === toolUseId &&
      answers &&
      Object.keys(answers).length === previous.ask.questions.length &&
      previous.ask.questions.every(({ question }) => Object.hasOwn(answers, question))
    )
      previous.answers = answers;
    if (toolUseId === undefined || this.confirmedClaudeAsks.get(id) === toolUseId)
      this.confirmedClaudeAsks.delete(id);
    this.resolveHooked(this.pendingAsk, "ask", id, toolUseId);
    this.publishNativeAttention(id);
  }

  /**
   * #4219: hold the ask while its answer is typed, so a momentary block clear mid-sequence doesn't
   * end it (PostToolUse / Stop / a newer ask still do). The returned release drops the hold, and
   * drops the ask too when no announced block carries it any more — the dialog really left (e.g.
   * an Esc cancel during typing), exactly what the clear would have done without the hold.
   */
  holdAsk(id: string, toolUseId: string): () => void {
    this.askHolds.set(id, toolUseId);
    return () => {
      if (this.askHolds.get(id) !== toolUseId) return;
      this.askHolds.delete(id);
      if (this.pendingAsk.get(id)?.toolUseId === toolUseId && !this.lastBlockReason.get(id)?.ask)
        this.pendingAsk.delete(id);
    };
  }

  /**
   * #2779: a PreToolUse(ExitPlanMode) hook arrived — remember the plan and re-emit an announced
   * block carrying it, exactly like {@link ingestAsk}.
   */
  ingestPlan(id: string, toolUseId: string, plan?: Omit<PendingPlan, "toolUseId">): void {
    this.pendingPlan.set(id, { toolUseId, payload: plan && { ...plan, toolUseId } });
    const announced = this.lastBlockReason.get(id);
    if (announced) this.emitBlock(id, announced);
    else this.publishNativeAttention(id);
  }

  /** #2779: the plan dialog ended (approved → PostToolUse; Stop / SessionEnd). Same rules as
   *  {@link resolveAsk}. */
  resolvePlan(id: string, toolUseId?: string, succeeded = false): void {
    const observed = this.lastClaudePlan.get(id);
    if (observed && toolUseId === observed.toolUseId) observed.succeeded = succeeded;
    this.resolveHooked(this.pendingPlan, "plan", id, toolUseId);
    this.publishNativeAttention(id);
  }

  /** Shared end of a hooked dialog: forget it and re-emit an announced block without its field. */
  private resolveHooked(
    pending: Map<string, { toolUseId: string }>,
    field: "ask" | "plan",
    id: string,
    toolUseId?: string,
  ): void {
    const open = pending.get(id);
    if (!open || (toolUseId !== undefined && open.toolUseId !== toolUseId)) return;
    pending.delete(id);
    const announced = this.lastBlockReason.get(id);
    if (announced?.[field]) {
      const rest = { ...announced };
      delete rest[field];
      // Still the same prompt on screen: with a new id it would look like another one to answer, and
      // settling the answer that ended it would miss it.
      const known = this.prompts.get(id);
      if (known) known.fingerprint = promptFingerprint(rest);
      this.emitBlock(id, rest);
    }
  }

  /**
   * #2779: a PreToolUse(AskUserQuestion|ExitPlanMode) hook arrived — the agent is about to show a
   * dialog. Arms the same hook-driven classify a `Notification(permission_prompt)` does, ~6 s
   * sooner; until the dialog reads as a menu (bounded by DIALOG_PAINT_GRACE_MS) an `awaiting-input`
   * reading is withheld rather than announced (`withheldWhilePainting`).
   * No-op when `hookSignalsActive()` is false.
   */
  ingestDialogOpen(id: string, toolUseId?: string): void {
    if (!hookSignalsActive()) return;
    this.hookAwaitingInput.add(id);
    this.hookDialogAt.set(id, { at: this.now(), toolUseId });
  }

  /**
   * #2779: a hooked dialog ended (its own PostToolUse/Failure, or Stop / SessionEnd) — disarm what
   * {@link ingestDialogOpen} armed, whether or not its tool_input parsed into an ask/plan. A dialog
   * answered before any classify read it would otherwise leave the marker to drive a classify of
   * the now-working pane once the grace is gone. A marker a Notification armed (no dialog stamp)
   * is left alone.
   */
  ingestDialogClosed(id: string, toolUseId?: string): void {
    if (toolUseId !== undefined && toolUseId !== this.hookDialogAt.get(id)?.toolUseId) return;
    if (!this.hookDialogAt.delete(id)) return;
    this.hookAwaitingInput.delete(id);
  }

  /** #3165: the ask a client can answer right now — only one an ANNOUNCED block carries, i.e. the
   *  dialog is both hooked and on screen. */
  currentAsk(id: string): PendingAsk | null {
    return this.lastBlockReason.get(id)?.ask ?? null;
  }

  private awaitingClaudeSuccessor(id: string, toolUseId: string): boolean {
    const previous = this.lastClaudeAsk.get(id);
    // Keep a successor through a block clear only while its hook is still awaiting paint
    // and the last confirmed predecessor has not visibly departed.
    return (
      !!previous &&
      !previous.departed &&
      previous.ask.toolUseId !== toolUseId &&
      this.waitingForClaudeAskPaint(id)
    );
  }

  private confirmedClaudeAsk(id: string): PendingAsk | null {
    const ask = this.currentAsk(id);
    return ask && ask.toolUseId === this.confirmedClaudeAsks.get(id) ? ask : null;
  }

  currentNativeAsks(id: string): { provider: "claude" | "codex"; asks: PendingAsk[] } | null {
    if (this.lastBlockReason.get(id)?.asks) {
      const asks = this.codexQuestions?.pending(id);
      return asks?.length ? { provider: "codex", asks } : null;
    }
    const ask = this.confirmedClaudeAsk(id);
    return ask ? { provider: "claude", asks: [ask] } : null;
  }

  /** {@link currentNativeAsks} plus the native question IDs aligned to each ask's questions. */
  currentNativeAskDetails(
    id: string,
  ): { provider: "claude" | "codex"; asks: NativeAskDetail[] } | null {
    if (this.lastBlockReason.get(id)?.asks) {
      const asks = this.codexQuestions?.pendingNative(id);
      return asks?.length
        ? {
            provider: "codex",
            asks: asks.map(({ nativeIds, ...ask }) => ({ ...ask, questionIds: nativeIds })),
          }
        : null;
    }
    const ask = this.confirmedClaudeAsk(id);
    return ask
      ? {
          provider: "claude",
          asks: [{ ...ask, questionIds: ask.questions.map((_, index) => String(index)) }],
        }
      : null;
  }

  private confirmedClaudePlan(id: string): string | null {
    const observed = this.lastClaudePlan.get(id);
    return observed?.visible && observed.toolUseId === this.pendingPlan.get(id)?.toolUseId
      ? observed.toolUseId
      : null;
  }

  currentNativePlanApproval(id: string): string | null {
    return this.lastBlockReason.get(id)?.shape === "menu" ? this.confirmedClaudePlan(id) : null;
  }

  private publishNativeAttention(id: string): void {
    if (!this.onNativeAttentionChanged) return;
    const native = this.currentNativeAsks(id);
    // The local signature uses the same decision projection as the read snapshot.
    const asks = native ? projectNativeQuestions("", id, native.provider, native.asks) : [];
    const plan = this.currentNativePlanApproval(id);
    if (!asks.length && !plan) {
      if (this.nativeAttention.delete(id)) this.onNativeAttentionChanged(id);
      return;
    }
    const signature = JSON.stringify([asks, plan]);
    if (signature === this.nativeAttention.get(id)) return;
    this.nativeAttention.set(id, signature);
    this.onNativeAttentionChanged(id);
  }

  /** #3165: is this dialog still open per the hooks (no PostToolUse / Stop / newer ask yet)? The
   *  guard WHILE typing — unlike `currentAsk` it survives a momentary block clear mid-sequence,
   *  but only while the answer holds the ask ({@link holdAsk}); an unheld clear drops it. */
  askStillOpen(id: string, toolUseId: string): boolean {
    return this.pendingAsk.get(id)?.toolUseId === toolUseId;
  }

  /** #4782: the prompt an announced block asks, with its options. */
  currentPrompt(id: string): (BlockPrompt & Pick<BlockReason, "shape" | "options">) | null {
    const block = this.lastBlockReason.get(id);
    return block?.prompt ? { ...block.prompt, shape: block.shape, options: block.options } : null;
  }

  /** A fresh look at the pane, outside the classify cadence and without announcing anything.
   *  Rejects when the pane can't be read. */
  private async readPrompt(id: string): Promise<UnidentifiedBlock | null> {
    const s = this.store.get(id);
    if (!s) return null;
    const visible = await this.herdr.readAsync(s.herdrAgentId, "visible");
    const plan = this.pendingPlan.get(id)?.payload;
    const reason = this.withPromptText(id, visible, this.classify(visible));
    return reason.shape === "menu" && plan ? { ...reason, plan } : reason;
  }

  /** Whether the pane shows the announced prompt `promptId` right now, waiting for its answer. */
  async promptOpen(id: string, promptId: string): Promise<boolean> {
    const known = this.prompts.get(id);
    if (known?.id !== promptId) return false;
    const seen = await this.readPrompt(id);
    return (
      !!seen &&
      this.prompts.get(id) === known &&
      promptAnswerable(seen) &&
      promptFingerprint(seen) === known.fingerprint
    );
  }

  /** Whether the pane still asks `text`, even with other options (one of them may have opened a
   *  text field, or toggled). */
  async promptAsked(id: string, text: string[]): Promise<boolean> {
    const seen = await this.readPrompt(id);
    return JSON.stringify(seen?.prompt?.text) === JSON.stringify(text);
  }

  /**
   * An answer was typed into `promptId`, so that id is used up. When the prompt is gone its block
   * clears at once, and an identical next prompt is announced anew. Otherwise the block is announced
   * again under a new id. No-op when another prompt took its place meanwhile.
   */
  settlePrompt(id: string, promptId: string, gone: boolean): void {
    if (this.prompts.get(id)?.id !== promptId) return;
    const announced = this.lastBlockReason.get(id);
    if (gone) {
      // A block with a question takes no answer here, so this one came after the answer. Detach it, or
      // clearing the old block would drop it before its own dialog is announced.
      if (announced?.ask) {
        const rest = { ...announced };
        delete rest.ask;
        this.lastBlockReason.set(id, rest);
      }
      return this.clearBlock(id);
    }
    this.prompts.delete(id);
    if (announced) this.emitBlock(id, announced);
  }

  /** Last-emitted block reason per session, for client bootstrap. */
  blockSnapshot(): Record<string, BlockReason> {
    return Object.fromEntries(this.lastBlockReason);
  }

  /** Emit an activity signal, deduped by content so clients see only real changes. */
  private emitActivity(id: string, activity: SessionActivity): void {
    // #1891: any activity detected this probe refreshes the working-signal stamp — even a
    // content-deduped repeat, since the turn is still live (the client emit is deduped, the stamp
    // is not).
    this.lastActiveTurnAt.set(id, this.now());
    const sig = JSON.stringify(activity);
    if (sig !== this.lastActivitySig.get(id)) {
      this.lastActivitySig.set(id, sig);
      this.lastActivity.set(id, activity);
      this.onActivity(id, activity);
    }
    this.persistRuntimeIdentity(id, activity);
    this.maybePushAgentState(id);
  }

  /**
   * Persist the observed runtime identity onto the session row (#1823) so it survives the session
   * going idle and the server restarting — the SSE signal above only reaches clients while the
   * session is live, and this poller only probes active sessions.
   *
   * Compared per FIELD against what the row already holds, and only differing fields are passed on:
   * a signal that carries just a model must not drag a previously observed effort with it (the
   * store's `COALESCE` write is the other half of that guarantee). Nothing differing → no write at
   * all, so a steady session doesn't touch the DB once per probe tick.
   */
  private persistRuntimeIdentity(id: string, activity: SessionActivity): void {
    const { runtimeModel, runtimeEffort, codexSpeedObserved } = activity;
    if (!runtimeModel && !runtimeEffort && !codexSpeedObserved) return;
    // Memo first: an unchanged signal costs nothing, not even the row read below. NUL-joined so no
    // pair of field values can collide into one key.
    const seen = JSON.stringify([runtimeModel, runtimeEffort, codexSpeedObserved]);
    if (this.persistedIdentity.get(id) === seen) return;
    const stored = this.store.get(id);
    if (!stored) return;
    const patch: Parameters<typeof this.store.setRuntimeIdentity>[1] = {};
    if (runtimeModel && runtimeModel !== stored.runtimeModel) patch.runtimeModel = runtimeModel;
    if (runtimeEffort && runtimeEffort !== stored.runtimeEffort)
      patch.runtimeEffort = runtimeEffort;
    if (
      codexSpeedObserved &&
      codexSpeedObserved.at >= (stored.codexSpeedLaunch?.startedAt ?? Infinity) &&
      (codexSpeedObserved.at !== stored.codexSpeedObserved?.at ||
        codexSpeedObserved.tier !== stored.codexSpeedObserved?.tier)
    )
      patch.codexSpeedObserved = codexSpeedObserved;
    if (Object.keys(patch).length === 0) {
      this.persistedIdentity.set(id, seen); // already on the row — stop re-reading it for this value
      return;
    }
    try {
      this.store.setRuntimeIdentity(id, patch);
      // Memo only AFTER the write lands, so a failed one is retried next probe instead of being
      // remembered as done.
      this.persistedIdentity.set(id, seen);
    } catch (err) {
      // A display value must never take the poller tick down with it.
      console.warn(`[poller] persisting runtime identity failed for ${id}:`, err);
    }
  }

  /** True when the session shows a FRESH active turn — a hook activity OR a probe/transcript activity
   *  emit within the last two probe cadences. The `lastActiveTurnAt` half is set in `emitActivity`,
   *  which runs on the `maybeProbe` path that drives the frozen-`working` route, so this does not
   *  depend on hooks being on. A session we have NEVER observed a turn for reads working only within
   *  `SPAWN_WORKING_GRACE_MS` of its creation: it was just registered `working`, and a spawning agent
   *  works before it rests — so this avoids a spurious `working→idle→working` flap at startup. An
   *  older unobserved session (at rest when Shepherd restarted) reads idle, so the terminal confirm
   *  settles it instead of an assumed `working` sticking forever.
   *  A lapse alone does not push `idle`: `maybePushAgentState` first has the terminal confirm it. */
  private isActiveTurnFresh(s: Session, now: number): boolean {
    if (this.hookActivityFresh(s.id, now)) return true;
    const at = this.lastActiveTurnAt.get(s.id);
    if (at === undefined) return now - s.createdAt < SPAWN_WORKING_GRACE_MS;
    return now - at < 2 * this.probeCheckMs;
  }

  /**
   * Push Shepherd's own derived lifecycle state to herdr for an externally-registered SANDBOXED 0.7.5
   * session (issue #1891). herdr can't observe a `bwrap`'d agent, so it freezes `agent_status` at the
   * value the spawn pinned; Shepherd owns the lifecycle and reports it here. Idempotent + push-on-
   * change from the block + active-turn signals; best-effort + fire-and-forget (a report failure must
   * never throw in the 1s tick). The pane target comes from THIS tick's match.
   *
   * Gated to sandboxed only. A TRUSTED 0.7.5 agent is NOT registered — herdr auto-detects and owns
   * its status (≤0.7.4 parity), so a push here would claim authority and freeze herdr's detection.
   *
   * herdr ≥0.8 accepts the `idle` down-edge and reports it as `done` (docs/herdr-compat/*.md L7,
   * through 0.9.5), i.e. "the turn finished" for every turn-end consumer. A lapsed activity window alone is no proof
   * of that — a turn can think or run one tool for minutes with no hook and no transcript record — so
   * `idle` is pushed only after a terminal read dispatched after the last activity showed no live turn
   * (`confirmIdle`). Escalations (working/blocked) are pushed immediately.
   */
  private maybePushAgentState(id: string): void {
    if (!herdrUsesExternalRegistrationSpawn()) return;
    const agent = this.lastMatched.get(id);
    if (!agent || !agent.paneId) return;
    const s = this.store.get(id);
    if (!s || !this.ownsAgentState(s)) return;
    const state = deriveHerdrState({
      blocked: this.lastBlockReason.has(id),
      working: this.isActiveTurnFresh(s, this.now()),
    });
    if (this.lastPushedState.get(id) === state) return;
    if (state === "idle" && !this.idleConfirmed(id)) {
      void this.confirmIdle(id, agent.terminalId); // re-evaluates once the read settles
      return;
    }
    if (this.pushInFlight.has(id)) return; // a push is serializing; its resolution re-evaluates
    this.pushInFlight.add(id);
    this.lastPushedState.set(id, state);
    // herdr stores the registered label in its `agent` field; the list's `name` is null for
    // externally-registered agents, so `agent.name` was empty — every push failed on `--agent `
    // (issue #1891 was inert against real herdr). Report under the SAME label spawn registered
    // (`sanitizeHerdrAgentName(session.name)`), which `report-agent` matches to update the state.
    void this.herdr.reportAgentState(agent.paneId, sanitizeHerdrAgentName(s.name), state).then(
      () => {
        this.pushInFlight.delete(id);
        // Re-evaluate: the derived state may have changed while this push was in flight (pushes are
        // serialized so they can't reorder on herdr). Converges — a no-op once the state is stable.
        this.maybePushAgentState(id);
      },
      (err) => {
        // Roll back so a LATER tick retries rather than sticking on a value herdr never received. Do
        // NOT re-invoke here — a persistently failing report would otherwise spin as fast as each
        // call settles; the next 1s tick paces the retry.
        this.lastPushedState.delete(id);
        this.pushInFlight.delete(id);
        console.warn(`[poller] report-agent state push failed for ${id}:`, err);
      },
    );
  }

  /** Shepherd owns (and pushes) this session's herdr state: an externally-registered spawn of a
   *  genuinely sandboxed session. Trusted 0.7.5 agents are unregistered and herdr-detected — pushing
   *  would claim authority and freeze them (see isSandboxedSession). */
  private ownsAgentState(s: Session): boolean {
    return herdrUsesExternalRegistrationSpawn() && isSandboxedSession(s);
  }

  /** True when a terminal read dispatched AFTER the last activity showed no live turn. Strict, so
   *  activity stamped at the read's dispatch instant still wins. */
  private idleConfirmed(id: string): boolean {
    const at = this.idleConfirmedAt.get(id);
    return at !== undefined && at > (this.lastActiveTurnAt.get(id) ?? -Infinity);
  }

  /**
   * Read the pane before an `idle` push: a live turn on screen stamps the active-turn signal (the
   * session stays `working` for another freshness window, then is re-checked); a screen without one
   * confirms idle. One read per `reclassifyMs` per session, never two at once. A failed read stamps
   * nothing and does not re-invoke — the session stays as pushed and the next tick retries.
   */
  private async confirmIdle(id: string, term: string): Promise<void> {
    const t = this.now();
    if (this.idleConfirmInFlight.has(id)) return;
    if (t - (this.lastIdleConfirmAt.get(id) ?? 0) < this.reclassifyMs) return;
    this.idleConfirmInFlight.add(id);
    this.lastIdleConfirmAt.set(id, t);
    let visible: string;
    try {
      visible = await this.herdr.readAsync(term, "visible");
    } catch {
      return; // unreadable this cadence
    } finally {
      this.idleConfirmInFlight.delete(id);
    }
    if (this.liveTurnOnScreen(id, visible)) this.lastActiveTurnAt.set(id, t);
    else this.idleConfirmedAt.set(id, t);
    this.maybePushAgentState(id);
  }

  /**
   * True when `visible` shows a LIVE Claude Code turn: an active spinner (`hasActiveSpinner`) on a
   * buffer that moved since this session's previous turn-check read — a live spinner ticks its
   * counter, a stale spinner-shaped line does not. The first read counts as live (one-read grace).
   * Records `visible` as the next baseline either way.
   */
  private liveTurnOnScreen(id: string, visible: string): boolean {
    const prev = this.lastTurnVisible.get(id);
    this.lastTurnVisible.set(id, visible);
    return hasActiveSpinner(visible) && visible !== prev;
  }

  /** Clear a live stall flag (no-op if none); leaves the terminal baseline intact. */
  private clearStall(id: string): void {
    if (this.lastSig.get(id) !== STALL_SIG) return;
    this.lastSig.delete(id);
    this.lastReadAt.delete(id);
    this.emitBlock(id, null);
  }

  /** Emit a stall block once per episode (guarded by `lastSig === STALL_SIG`). */
  private fireStall(id: string, visible: string): void {
    if (this.lastSig.get(id) === STALL_SIG) return; // already announced this episode
    this.lastSig.set(id, STALL_SIG);
    this.emitBlock(id, { shape: "stall", options: [], tail: tailLines(visible) });
  }

  /**
   * Read + classify a blocked agent at most every `reclassifyMs`; emit only on change.
   * An `awaiting-input` fallback is suppressed (and any announced block cleared once)
   * while the TUI shows an active turn spinner — herdr can latch "blocked" after an
   * answered dialog even though the agent resumed working. Continued suppression
   * additionally requires FRESHNESS: a live spinner ticks its elapsed/token counters,
   * so the visible buffer advances between classify reads — an identical buffer means
   * a wedged turn (or a static tail merely quoting a spinner-like line) and falls
   * through to the normal emit, re-arming the block instead of suppressing forever.
   * The first sighting of an episode gets a one-cadence grace (nothing to compare
   * yet; the common case is a genuinely working spinner).
   *
   * A second, unconditional suppression covers the same herdr latch BEFORE the spinner
   * appears: a pane carrying QUEUED operator input (issue #2272). That one has no
   * freshness gate — queued input is an observed state, not a liveness inference — and is
   * vetoed by a detected `authUrl`, which can share the pane with it.
   *
   * Either suppression episode is surfaced as the working-while-blocked display flag:
   * `onWorkingBlocked(id, true)` once on entry; on re-arm (any block that will be
   * emitted) `onWorkingBlocked(id, false)` fires first, then `onBlock`, in the same
   * tick — clients see the flag drop and the block land together.
   */
  private async maybeClassify(s: Session, term: string): Promise<boolean> {
    const id = s.id;
    const t = this.now();
    // Throttled this tick → did NOT look (caller may keep an awaiting marker to retry).
    if (t - (this.lastReadAt.get(id) ?? 0) < this.reclassifyMs) return false;
    this.lastReadAt.set(id, t);
    let visible: string;
    let reason: UnidentifiedBlock;
    try {
      ({ visible, reason } = await this.readClassifiedPane(id, term));
    } catch (err) {
      console.warn(`[poller] classify failed for ${id}:`, err);
      return false; // best-effort; retry next cadence (didn't classify → didn't look)
    }
    // #2375: a shape the backstop does not gate ENDS its episode, whatever happens to the emit
    // below. Evaluated here rather than beside the `hold` consult because both paths below can
    // return early — a suppressed fallback, and an unchanged tail hitting the sig dedup — and a
    // pane that settles into an unchanged non-gated buffer would then never collect a spent
    // episode, leaving the one-ask rule to silence the session. `release` refuses while a hold is
    // still live, so this cannot cut one short.
    if (this.blockBackstop && !BACKSTOP_GATED_SHAPES.has(reason.shape)) {
      this.blockBackstop.release(id);
    }
    // #2779: the hook says a dialog is coming; a pre-paint `awaiting-input` would be steerable.
    // "Did not look" keeps a hook marker, so the next cadence reads the painted menu.
    if (this.withheldWhilePainting(id, reason)) return false;
    if (reason.shape === "awaiting-input") {
      if (this.suppressAwaitingInput(s, visible, reason)) return true; // looked, suppressed emit
    } else {
      // A genuine menu/y-n dialog ends any suppression context → drop the episode memory
      // so the next spinner sighting gets a fresh grace.
      this.lastSuppressVisible.delete(id);
    }
    const sig = JSON.stringify(reason);
    if (sig === this.lastSig.get(id)) return true; // looked this tick (dedup short-circuit)
    // #2375: the judge behind the regexes, consulted only for a shape that ASSERTS a rendered
    // dialog. Synchronous — it fires its request detached and parks the answer for a later cadence
    // to read, so the loop that also pumps the live web terminal never awaits it. Placed AFTER the
    // dedup so a repainting dialog is not re-decided every cadence, and BEFORE the emit so a hold
    // simply withholds an announcement: `lastSig` is untouched while holding, which is what makes
    // "a block already announced is never retracted" true by construction rather than by a guard.
    //
    // A hold returns FALSE ("did not look"), unlike the suppression path above, and the difference
    // is load-bearing: a suppressed block is one the agent is not actually waiting on, while a HELD
    // one is a block we still intend to announce. Returning false keeps `tryHookAwaitingBlock`'s
    // marker, so a session whose only awaiting-input signal is the hook (herdr 0.7.5 never latches
    // `blocked`) still surfaces it when the hold expires instead of losing it. The `lastReadAt`
    // stamp is already set, so the retry is throttled to the normal cadence.
    // Never for the Operator Assistant: the operator is looking at its panel, so its block is
    // announced at once rather than paying a judge call for patience (#1446).
    if (
      this.blockBackstop &&
      !isOperatorAssistant(s) &&
      !isShelved(s) && // push is muted anyway — don't pay a judge call
      BACKSTOP_GATED_SHAPES.has(reason.shape) &&
      this.blockBackstop.hold(id, reason)
    ) {
      return false; // announcement withheld
    }
    // Re-arm: a block is about to be emitted → end the suppression episode FIRST so
    // the flag-off and the block reach clients in the same tick, in that order.
    if (this.workingWhileBlocked.delete(id)) this.onWorkingBlocked(id, false);
    this.lastSig.set(id, sig);
    this.emitBlock(id, reason);
    return true; // looked + classified this tick
  }

  /**
   * The `awaiting-input` half of `maybeClassify`: attach an `authUrl` when one is pending
   * and decide whether this no-evidence fallback should be SUPPRESSED rather than emitted.
   * Returns true when suppressed (announced block cleared once, working-while-blocked flag
   * raised, nothing emitted); false to fall through to the normal emit. Mutates `reason`
   * only by setting `authUrl`. Never runs for a menu/y-n dialog — those always surface.
   */
  private suppressAwaitingInput(s: Session, visible: string, reason: UnidentifiedBlock): boolean {
    const id = s.id;
    // #2272: the pane carries QUEUED operator input — the agent has input it has not
    // consumed, so it cannot be waiting for more. Computed first (pure, no I/O) because it
    // also takes precedence over the spinner branch: a queued buffer must never be handed
    // to the freshness gate, which re-armed this exact false block every cadence.
    const queued = hasQueuedInput(visible);
    if (!queued && hasActiveSpinner(visible)) {
      // herdr can latch "blocked" after an answered dialog; a live spinner means the
      // agent resumed working — clear any announced block instead of emitting the
      // no-evidence fallback.
      if (this.trySuppressSpinner(id, visible)) return true;
      // Freshness gate tripped: the buffer did NOT advance since the last classify
      // read — a wedged turn or a static buffer quoting a spinner-like line, not a
      // live spinner. Fall through to the normal emit so the block re-arms (flag-off
      // before the block, in the caller). `lastSuppressVisible` is deliberately KEPT:
      // while the buffer stays frozen, every subsequent read lands here and dedupes on
      // `lastSig` — deleting it would re-grant first-sighting grace each cadence
      // (suppress/re-arm oscillation).
    } else {
      // Suppression context over (spinner gone), or the queued-input branch below owns
      // this read → drop the episode memory so the next spinner sighting gets a fresh
      // grace.
      this.lastSuppressVisible.delete(id);
    }
    // Awaiting-input blocks may be an MCP OAuth prompt: attach the full authorize URL from
    // the transcript (Claude word-wraps it un-clickably in the PTY). Gated to awaiting-input
    // so a menu/y-n block never triggers the read; the read is bounded + throttled by the
    // reclassifyMs gate in the caller. `authUrl` is part of `reason`, so it rides the lastSig
    // dedup and the block snapshot for free; null ⇒ field omitted (not an auth prompt).
    //
    // Transcript first (MCP OAuth). If none, fall back to reconstructing a `/login` account URL
    // from the visible buffer we already read — covers a login modal herdr happens to classify
    // as `blocked`. Run it through the SAME two-read stability gate as the resting path
    // (`confirmLoginUrl`) so a mid-paint truncated authorize URL never surfaces for a cadence.
    // Cache the REAL tail (`reason.tail`, i.e. `tailLines(visible)`), not a placeholder: the
    // confirmed cache is shared with the resting path, and a `blocked → idle` transition (not a
    // leave-resting edge, so caches persist) inherits this entry — an empty tail would surface a
    // context-less banner that the URL-keyed re-emit gate never corrects.
    const authUrl =
      this.detectAuth(s) ??
      this.confirmLoginUrl(id, { url: detectLoginAuthUrl(visible), tail: reason.tail })?.url;
    if (authUrl) reason.authUrl = authUrl;
    // #2272: suppress the no-evidence fallback over a queued-input pane. An auth prompt
    // VETOES it: the prompt renders above the at-rest input box and classifies as
    // awaiting-input, so it can share a pane with queued input, and `maybeAuthAtRest` only
    // covers idle/done — suppressing one would strand the operator with no re-arm path.
    // Unlike the spinner branch there is no freshness gate: queued input is an observed
    // state, not a liveness inference, so a frozen pane must keep suppressing.
    if (queued && !authUrl) {
      this.enterSuppression(id);
      return true;
    }
    return false;
  }

  /**
   * Freshness-gated spinner suppression for `suppressAwaitingInput`. Records `visible`
   * as the episode baseline and returns true when the buffer is FRESH — first
   * sighting (one-cadence grace; nothing to compare yet) or advanced since the
   * previous read (a live spinner ticking its counters) — having suppressed the
   * fallback: any announced block is cleared once and the working-while-blocked
   * flag turned on (a re-entry after a frozen re-arm lands here too). Returns
   * false when the buffer is FROZEN (identical to the previous read — a wedged
   * turn or a static tail quoting a spinner-like line): no suppression, the
   * caller falls through to the normal emit and re-arms the block.
   */
  private trySuppressSpinner(id: string, visible: string): boolean {
    const prev = this.lastSuppressVisible.get(id);
    this.lastSuppressVisible.set(id, visible);
    if (prev !== undefined && prev === visible) return false; // frozen → re-arm
    this.enterSuppression(id);
    return true;
  }

  /** Shared body of both suppression branches (spinner + queued input): clear any
   *  announced block exactly once and raise the working-while-blocked display flag once
   *  per episode, not per cadence. */
  private enterSuppression(id: string): void {
    if (this.lastSig.has(id)) {
      this.lastSig.delete(id);
      this.emitBlock(id, null);
    }
    if (!this.workingWhileBlocked.has(id)) {
      this.workingWhileBlocked.add(id);
      this.onWorkingBlocked(id, true);
    }
  }

  /**
   * Manually clear a *stall* flag without re-arming it: broadcasts the clear but
   * keeps `lastSig` so `maybeProbe`'s once-per-episode guard suppresses an
   * immediate re-fire. The episode re-arms on its own when activity resumes
   * (a `clearBroad`/`clearStall` verdict from `SessionLiveness` routes through
   * `applyOutcome` to `clearBlock`), so a later genuine stall still surfaces.
   * No-op (returns false) unless a stall is live.
   */
  acknowledgeStall(id: string): boolean {
    if (this.lastSig.get(id) !== STALL_SIG) return false;
    this.emitBlock(id, null);
    return true;
  }

  private clearBlock(id: string): void {
    this.liveness.get(id)?.clearTranscriptBaseline(); // reset the stall liveness baseline regardless of block state
    this.lastSuppressVisible.delete(id); // and the spinner-suppression episode baseline
    // The shown-auth-URL marker follows the block (not the detection caches, which the
    // leave-resting edge owns) — drop it so the next auth block re-emits cleanly.
    this.lastAuthUrlEmitted.delete(id);
    // #2375: ABOVE the early return, deliberately. A HELD block has no `lastSig` entry by
    // definition, so a release below the guard would never run for exactly the episodes the
    // backstop creates. `release` itself refuses while the hold is live — this runs on every tick
    // of an idle session via `maybeQuota` — so it collects a spent episode without ever cutting a
    // live hold short.
    this.blockBackstop?.release(id);
    if (!this.lastSig.has(id)) return;
    this.lastSig.delete(id);
    this.lastReadAt.delete(id);
    this.emitBlock(id, null);
  }

  /**
   * Idle/done branch: evaluate quota exhaustion. Emits a quota block once per episode
   * (deduped via QUOTA_SIG in lastSig) and clears it when the exhaustion resolves.
   * When a quota-carrying session transitions to running, the running-path
   * `clearStaleBlock` guard (applyOutcome, sourced from the interim path's stale-sig
   * check) clears the now-stale nudge (that guard is deliberately NOT exempted for
   * QUOTA_SIG — see brief for rationale).
   */
  private maybeQuota(s: Session, status: Session["status"]): void {
    const reason = quotaBlockReason(
      { ...s, status },
      this.store.getReview(s.id),
      this.store.getPlanGate(s.id),
      this.now(),
    );
    if (reason) {
      if (this.lastSig.get(s.id) !== QUOTA_SIG) {
        this.lastSig.set(s.id, QUOTA_SIG);
        this.emitBlock(s.id, reason);
      }
    } else if (!this.maybeAuthAtRest(s)) {
      this.clearBlock(s.id);
    }
  }

  /**
   * A resting (done/idle) session can be sitting on an MCP OAuth prompt: the agent printed an
   * `…/authorize?…` URL and ended its turn, so herdr reports `done`/`idle` (never `blocked`) and
   * the normal `maybeClassify` auth-detection path never runs. Surface it as an `awaiting-input`
   * block carrying `authUrl` so the banner + attention-lens row appear (feat #1436).
   *
   * Returns true when an auth block stands (freshly emitted or preserved) so `maybeQuota` skips
   * its `clearBlock`. Bounded + throttled: the (512 KB) tail read fires only when the transcript
   * mtime CHANGED since the last probe — a static parked transcript costs one `stat`, no read.
   *
   *  - transcript unchanged ⇒ preserve whatever stands (no read);
   *  - a fresh read with a pending URL ⇒ emit once (AUTH_SIG) and hold;
   *  - a fresh read with NO URL ⇒ return false so the caller clears (self-clears AT REST when the
   *    operator's paste appends a record and bumps mtime — no `running` transition required);
   *  - a first-tick miss (URL not flushed yet) does NOT latch: the next append re-probes.
   */
  private maybeAuthAtRest(s: Session): boolean {
    const id = s.id;
    // Transcript source (MCP-at-rest) takes precedence; the PTY source (`/login`) is consulted
    // only when the transcript has no URL. Each helper owns its own cost gate.
    const txn = this.restingTxnAuth(s);
    const src = txn.url ? txn : this.restingPtyAuth(id, s.herdrAgentId, this.ownsAgentState(s));
    if (!src.url) return false; // neither source pending → caller (maybeQuota) clears the block

    // Emit on first stand OR when the URL changed (AUTH_SIG is value-blind, so track the shown
    // URL and re-emit on a correction). A standing, unchanged URL dedupes to a no-op.
    if (this.lastSig.get(id) !== AUTH_SIG || this.lastAuthUrlEmitted.get(id) !== src.url) {
      this.lastSig.set(id, AUTH_SIG);
      this.lastAuthUrlEmitted.set(id, src.url);
      this.emitBlock(id, {
        shape: "awaiting-input",
        options: [],
        tail: src.tail,
        authUrl: src.url,
      });
    }
    return true;
  }

  /** Transcript (MCP-at-rest) auth source: re-read only on transcript-mtime change; cached. */
  private restingTxnAuth(s: Session): { url: string | null; tail: string[] } {
    const id = s.id;
    const mtime = this.authMtime(s);
    if (!this.lastAuthMtime.has(id) || mtime !== this.lastAuthMtime.get(id)) {
      this.lastAuthMtime.set(id, mtime);
      this.restAuthTxn.set(id, this.detectRestingAuth(s));
    }
    return this.restAuthTxn.get(id) ?? { url: null, tail: [] };
  }

  /**
   * PTY (`/login`) auth source: the URL is PTY-only and never bumps the transcript mtime, so probe
   * the visible buffer on its own throttle (`reclassifyMs`). The read is ASYNC (`readAsync` — the
   * poll-loop convention; a sync read under the resting-session fan-out would freeze the live web
   * terminal) and fire-and-forget: `probePtyAuth` resolves into the observed/confirmed caches, and
   * this returns the currently CONFIRMED reconstruction (two equal reads) for the tick to consume.
   * For a session whose herdr state Shepherd owns, the same read also detects a new turn starting at
   * rest (`ownsState`, see `probePtyAuth`).
   */
  private restingPtyAuth(
    id: string,
    term: string,
    ownsState: boolean,
  ): { url: string | null; tail: string[] } {
    // Cheap pre-guard: a `/login` modal requires a LIVE claude process, so skip the read (and drop
    // any stale confirmation) for a husk session whose claude has exited — bounds the added
    // per-cadence herdr reads to resting sessions that could actually be at a prompt. `undefined`
    // (not yet swept) is treated as maybe-alive so detection isn't missed before the first sweep.
    if (this.lastClaudeAlive.get(id) === false) {
      this.restAuthPtyObserved.delete(id);
      this.restAuthPtyConfirmed.delete(id);
      return { url: null, tail: [] };
    }
    const t = this.now();
    if (t - (this.lastAuthPtyAt.get(id) ?? 0) >= this.reclassifyMs) {
      this.lastAuthPtyAt.set(id, t);
      void this.probePtyAuth(id, term, ownsState);
    }
    return this.restAuthPtyConfirmed.get(id) ?? { url: null, tail: [] };
  }

  /**
   * Async PTY probe for `maybeAuthAtRest`'s login source: read the visible buffer, reconstruct a
   * word-wrapped `/login` authorize URL, and run it through the shared stability gate. Fire-and-
   * forget (mirrors `maybeProbe`'s interim `readAsync().then()`); `confirmLoginUrl` resolves it
   * into the observed/confirmed caches the tick consumes.
   *
   * `ownsState`: the resting session's herdr state is Shepherd's to push, and nothing else re-reads
   * it at rest (`maybeProbe` runs only while `running`). A live turn on this read — a chat message
   * the agent is thinking over, before any tool hook — stamps the active-turn signal and pushes
   * `working`.
   */
  private async probePtyAuth(id: string, term: string, ownsState: boolean): Promise<void> {
    const t = this.now();
    try {
      const v = await this.herdr.readAsync(term, "visible");
      this.confirmLoginUrl(id, { url: detectLoginAuthUrl(v), tail: tailLines(v) });
      if (ownsState && this.liveTurnOnScreen(id, v)) {
        this.lastActiveTurnAt.set(id, t);
        this.maybePushAgentState(id);
      }
    } catch {
      // best-effort: retry next cadence
    }
  }

  /**
   * Two-read stability gate for a reconstructed `/login` URL, shared by the resting (async) and
   * blocked (sync) paths so NEITHER surfaces a still-painting partial. Records `recon` as the
   * latest observation and returns/caches a confirmed URL only once it equals the immediately-
   * preceding reconstruction (two consecutive equal reads — a first, still-painting URL that
   * passes `isAuthUrl` while truncated never latches). A NULL reconstruction (panel gone) clears
   * the confirmation IMMEDIATELY (no second read): the real completion path, since a finished
   * `/login` commonly returns to idle/done without a running/blocked edge. While unstable it
   * returns any PRIOR confirmation (value-aware correction still lands once the new URL confirms).
   */
  private confirmLoginUrl(
    id: string,
    recon: { url: string | null; tail: string[] },
  ): { url: string; tail: string[] } | null {
    const prev = this.restAuthPtyObserved.get(id);
    this.restAuthPtyObserved.set(id, recon.url);
    if (recon.url === null) {
      this.restAuthPtyConfirmed.delete(id);
      return null;
    }
    if (prev === recon.url) {
      const confirmed = { url: recon.url, tail: recon.tail };
      this.restAuthPtyConfirmed.set(id, confirmed);
      return confirmed;
    }
    return this.restAuthPtyConfirmed.get(id) ?? null;
  }

  /**
   * Leave-resting edge (idle/done → running/blocked): drop the resting-auth DETECTION caches so a
   * resumed-then-re-rested session re-probes fresh and never re-emits a stale confirmed `/login`
   * URL. Hygiene only — the banner CLEAR itself is driven by a null PTY read (a completed `/login`
   * often returns to idle/done without ever flipping to running/blocked, so this edge would not
   * fire for it). Kept OUT of `clearBlock` on purpose: `maybeQuota` calls `clearBlock` every
   * resting tick with no auth, and resetting the throttle/stability there would defeat the
   * two-read gate (see `maybeAuthAtRest`).
   */
  private onLeaveResting(id: string, prev: Session["status"], next: Session["status"]): void {
    const leaving =
      (next === "running" || next === "blocked") && (prev === "idle" || prev === "done");
    if (leaving) this.clearRestingAuthState(id);
  }

  /** Drop the resting-auth DETECTION caches for a session (leave-resting edge + prune). Does NOT
   *  touch the standing block or `lastAuthUrlEmitted` — those follow the block via `clearBlock`. */
  private clearRestingAuthState(id: string): void {
    this.restAuthTxn.delete(id);
    this.restAuthPtyObserved.delete(id);
    this.restAuthPtyConfirmed.delete(id);
    this.lastAuthPtyAt.delete(id);
    this.lastAuthMtime.delete(id);
  }

  /**
   * Throttle + re-entrancy gate for the async preview sweep.
   * Called from tick() after the session loop with the already-fetched sessions list
   * (no second store.list()). Fire-and-forget — never awaited, never throws to the caller.
   */
  private maybeRunPreviewSweep(sessions: Session[]): void {
    const t = this.now();
    if (t - this.lastPreviewSweepAt < this.previewWiring.sweepMs) return;
    if (this.previewSweeping) return;

    // Isolated sessions with a worktreePath are the candidates.
    const isolated = sessions.filter((s) => s.isolated && s.worktreePath);

    if (isolated.length === 0) {
      // No candidates: converge([]) cheap-tears-down any stale listeners.
      // No /proc scan needed.
      this.lastPreviewSweepAt = t;
      this.previewWiring.service.converge([]);
      return;
    }

    this.lastPreviewSweepAt = t;
    this.previewSweeping = true;
    void this.runPreviewSweep(isolated)
      .catch((err) => {
        console.warn("[poller] preview sweep failed:", err);
      })
      .finally(() => {
        this.previewSweeping = false;
      });
  }

  /** This session's dev port from its scan result. The worktree root leads `hintDirs`:
   *  an agent-declared hint there outranks one found next to a scratchpad-rooted server. */
  private pickDevPort(
    s: Session,
    listeners: WorktreeListeners | undefined,
  ): Promise<number | null> {
    const isReserved = this.previewWiring.service.isReservedPort?.bind(this.previewWiring.service);
    const ports = listeners?.ports ?? [];
    return this.previewWiring.pick(isReserved ? ports.filter((p) => !isReserved(p)) : ports, [
      s.worktreePath,
      ...(listeners?.hintDirs ?? []),
    ]);
  }

  /**
   * Async core of the preview sweep. Builds the /proc map ONCE, picks a primary
   * port per session, then calls converge() on the full active set. The PreviewService
   * handles bind/teardown transitions and fires onChange on real changes — the poller
   * does NOT dedupe or emit directly.
   */
  private async runPreviewSweep(isolated: Session[]): Promise<void> {
    const now = this.now();
    // Egress-confined sessions' dev servers live in their netns: the host scan can't see them.
    const confined = isolated.filter((s) => s.egressApplied);
    const hosted = isolated.filter((s) => !s.egressApplied);
    // Single /proc scan for ALL host sessions — never once per session. Session ids ride along
    // so a scratchpad-rooted server can be attributed by its inherited marker.
    const portsMap =
      hosted.length === 0
        ? new Map<string, WorktreeListeners>()
        : this.previewWiring.scan(
            hosted.map((s) => ({ worktreePath: s.worktreePath, sessionId: s.id })),
          );

    // `null` = the snapshot backend can't support a negative verdict (darwin,
    // stale/none cell). An empty/partial map here would drive `converge` to tear
    // down bound previews, so return WITHOUT converging: leave every bound listener
    // in place until the cell is fresh again.
    if (portsMap === null) return;

    const active: Array<{ sessionId: string; devPort: number; upstreamPort?: number }> = [];
    for (const s of confined) {
      // No idle-stop here: the host reaper can't see in-netns sockets, so it would signal nothing.
      const target = await this.netnsPreviewTarget(s.id);
      if (target) active.push({ sessionId: s.id, ...target });
    }
    for (const s of hosted) {
      const devPort = await this.hostedPreviewDevPort(s, portsMap.get(s.worktreePath), now);
      if (devPort !== null) active.push({ sessionId: s.id, devPort });
    }

    // converge releases sessions absent from `active` and ensures those present.
    // onChange (wired in index.ts) emits session:preview on real transitions only.
    this.previewWiring.service.converge(active);
  }

  /** A host session's dev port from its scan result (null = none), driving idle-stop for it. */
  private async hostedPreviewDevPort(
    s: Session,
    listeners: WorktreeListeners | undefined,
    now: number,
  ): Promise<number | null> {
    const devPort = await this.pickDevPort(s, listeners);
    if (devPort === null) {
      // Server is gone — clear any escalation state and skip (converge will release it).
      this.previewStopState.delete(s.id);
      this.idleStopSilentLogged.delete(s.id);
      return null;
    }

    const idleMs = this.previewWiring.idleStop?.idleMs ?? 0;
    if (idleMs > 0) {
      // FRESH read from store — NOT s.status (stale: store.update doesn't mutate the hydrated object)
      const status = this.store.get(s.id)?.status;
      const idle = this.previewWiring.service.idleSince?.(s.id, now) ?? null;
      if ((status === "idle" || status === "done") && idle !== null && idle >= idleMs) {
        this.escalateIdleStop(s.id, devPort);
        // Keep the session in `active` so the next sweep can observe whether the port
        // died and escalate; the preview clears only when the port actually disappears.
      } else {
        this.previewStopState.delete(s.id); // recovered: viewed again / resumed / not stale → reset episode
        this.idleStopSilentLogged.delete(s.id);
      }
    }
    return devPort;
  }

  /** An egress-confined session's verified in-netns dev port and the host port slirp forwards it
   *  to, or null (no netns wiring, no verified dev server, forward failed). */
  private async netnsPreviewTarget(
    sessionId: string,
  ): Promise<{ devPort: number; upstreamPort: number } | null> {
    const netns = this.previewWiring.netns;
    if (!netns) return null;
    const devPort = await netns.devPort(sessionId);
    if (devPort === null) return null;
    const upstreamPort = await netns.forward(sessionId, devPort);
    return upstreamPort === null ? null : { devPort, upstreamPort };
  }

  /** Did this stop outcome signal NOTHING for a reason that must not advance the
   *  ladder? A type guard, so the narrowed value keys `idleStopSilentLogged`. */
  private isSilentStop(result: string): result is "unsupported" | "refused" {
    return result === "unsupported" || result === "refused";
  }

  /** Warn that a stop attempt signalled nothing — once per session per REASON, so a
   *  host whose cause changes re-logs rather than staying silent under a stale entry,
   *  while a steady state doesn't repeat every sweep. */
  private logSilentStop(
    sessionId: string,
    devPort: number,
    reason: "unsupported" | "refused",
  ): void {
    if (this.idleStopSilentLogged.get(sessionId) === reason) return;
    this.idleStopSilentLogged.set(sessionId, reason);
    console.warn(
      reason === "unsupported"
        ? `[preview] idle-stop unsupported on this host — cannot reclaim ${sessionId} on :${devPort}`
        : `[preview] idle-stop refused (probe data could not authorize a signal) — cannot reclaim ${sessionId} on :${devPort}`,
    );
  }

  /** Advance the SIGTERM→SIGKILL→give-up escalation for an idle, no-viewer preview.
   *  First sighting (or a changed devPort) → SIGTERM. Still up after SIGTERM → SIGKILL.
   *  Still up after SIGKILL → log once and stop signalling (leave it bound/viewable).
   *  `idleStop` is guaranteed present (caller checks idleMs > 0, which requires it).
   *
   *  GRACE WINDOW: one step advances per preview sweep, so the gap between SIGTERM
   *  and SIGKILL is ~one sweep cadence (`previewSweepMs`, default 4s) — the dev
   *  server's window to exit gracefully. That's ample for typical dev servers
   *  (Vite/Next/webpack exit promptly on SIGTERM; the SIGKILL is a safety net for
   *  ones that ignore it). The window is coupled to the sweep cadence by design —
   *  lowering `previewSweepMs` shrinks it; if a future caller needs a fixed grace
   *  independent of the cadence, stamp the SIGTERM time in `previewStopState` and
   *  gate the SIGKILL on elapsed-ms instead of next-sweep. */
  private escalateIdleStop(sessionId: string, devPort: number): void {
    const idleStop = this.previewWiring.idleStop!;
    const st = this.previewStopState.get(sessionId);
    const nextSignal: NodeJS.Signals =
      st && st.devPort === devPort && st.level === "term" ? "SIGKILL" : "SIGTERM";
    // The "give up" rung sends nothing; short-circuit before calling stop.
    if (st && st.devPort === devPort && st.level === "kill") {
      if (!st.gaveUp) {
        console.warn(
          `[preview] idle-stop could not reclaim ${sessionId} on :${devPort} after SIGKILL`,
        );
        st.gaveUp = true;
      }
      return;
    }
    const outcome = idleStop.stop(sessionId, nextSignal);
    // NOTHING was signalled — either this host can never signal (`unsupported`), or it
    // could not do so safely this time (`refused`: the probe snapshot is past its
    // kill-age bound, or every candidate failed live re-verification). Either way the
    // ladder must NOT advance; otherwise three sweeps would burn SIGTERM→SIGKILL→gaveUp
    // and log "could not reclaim" without a signal ever having been sent. Log the
    // reason once per episode and leave `previewStopState` untouched, so a later sweep
    // on a host that regains authority still starts the ladder cleanly.
    if (outcome && typeof outcome === "object" && this.isSilentStop(outcome.result)) {
      this.logSilentStop(sessionId, devPort, outcome.result);
      return;
    }
    this.idleStopSilentLogged.delete(sessionId);
    if (st && st.devPort === devPort && st.level === "term") {
      st.level = "kill";
    } else {
      this.previewStopState.set(sessionId, { devPort, level: "term", gaveUp: false });
    }
  }

  start(): void {
    this.timer = setInterval(() => {
      void this.tick().catch((err) => console.warn("[poller] tick failed:", err));
    }, this.intervalMs);
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
