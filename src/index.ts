import { hasPlanDeliveryReceipt } from "./agent-messages";
import { RepoLeitrechnerService } from "./repo-leitrechner";
import { codexAssistantSupported } from "./operator-assistant-codex";
import {
  assistantRuntimeBlocks,
  normalizeStoredAssistantRuntime,
} from "./operator-assistant-settings";
import {
  drainSpawnEffort,
  engineDefaultEffortSetting,
  resolveProviderDefaultEffortSetting,
} from "./default-effort";
import { recapSummary } from "./recap-core";
import { SessionActivityPublisher } from "./activity-publisher";
import { enablePowerPaneJournal } from "./power-panes";
import { watchBatteryPauseNotice } from "./battery-pause-notice";
import { spawn } from "node:child_process";
import { CodexAccountClient } from "./codex-account";
import { SharedBrowserManager, reapOrphanBrowsers } from "./shared-browser";
import { LoginRequestService } from "./login-request";
import { GhGrantService, GhPermissionRequestService } from "./gh-grant";
import { SharedRepoGrantService, SharedRepoRequestService } from "./shared-repo-grant";
import {
  effectiveSharedRepos,
  MAX_SHARED_REPOS,
  sameRepo,
  sharedRepoSlug,
  SharedRepoSync,
} from "./shared-repos";
import { agentGhAppTokenFromEnv, githubOriginRepo } from "./agent-gh-app";
import { parseGithubSlug } from "./forge/remote";
import { agentGhAppConfigured } from "./agent-gh-env";
import { BrowserTokenSigner, loadOrCreateBrowserBrokerKey } from "./browser-token";
import { ActionRequestService } from "./action-request";
import { CodexResetCoordinator } from "./codex-reset";
import {
  CodexCapacityGate,
  codexCapacityInterrupted,
  heldCodexCapacity,
  type CapacityInterruptionCheck,
  type CapacityCheck,
  type CapacityIntent,
} from "./codex-capacity";
import { mkdirSync, existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { scrubAgentShellEnv } from "./agent-shell-env";
import {
  config,
  SESSION_RETENTION_MS,
  SESSION_RETENTION_KEEP,
  REVIEWER_SPAWN_RETENTION_MS,
  USAGE_HISTORY_RETENTION_MS,
  clampCap,
  PR_REVIEW_CYCLES_MIN,
  PR_REVIEW_CYCLES_MAX,
  PLAN_REVIEW_CYCLES_MIN,
  PLAN_REVIEW_CYCLES_MAX,
  DIAGNOSTICS_INTERVAL_MS,
  DIAGNOSTICS_RECHECK_INTERVAL_MS,
  findServedPort,
  validatePreviewPortRange,
  validateAgentIngressPort,
  addOwnHostToAllowlist,
  addServedHostsToAllowlist,
} from "./config";
import { defaultSandboxProfile } from "./sandbox-default";
import { SessionStore } from "./store";
import { openPrivateStore } from "./state-perms";
import {
  isBlockJudgeMode,
  type Session,
  type SessionPreviewEvent,
  type SessionPreviewServeEvent,
} from "./types";
import { WorktreeMgr } from "./worktree";
import { ComposeCleanup } from "./compose-cleanup";
import { POSTGRES_SESSION_EVENT, PostgresService } from "./postgres";
import { postgresInstanceNames } from "./postgres-core";
import { matchAgentLive, type IHerdrDriver } from "./herdr";
import { selectHerdrDriver, SocketHerdrDriver } from "./herdr-socket-driver";
import { startTerminalTransportSelfCheck } from "./terminal-transport-metrics";
import { generateName } from "./namer";
import { llmName } from "./namer-llm";
import { EventHub } from "./events";
import { SessionService } from "./service";
import { RepoConfigService } from "./repo-config-service";
import { AccessTokenService } from "./access-tokens";
import { CapabilityService } from "./remote-instances/capability-probe";
import { RemoteInstanceService } from "./remote-instances/service";
import { RemoteSessionMirror } from "./remote-instances/sessions";
import { SettingsSourceService, localRepoIndex } from "./settings-source";
import { loadSteers } from "./steers";
import { loadIcons } from "./project-icons";
import { attachMirrorPush } from "./remote-instances/push-relay";
import { startRemoteDispatcher, waitingAttachments } from "./remote-instances/dispatch";
import { safeRepoDir } from "./validate";
import { AgentSecretStore, sweepOrphanSecretDirs } from "./agent-secrets";
import { refreshRepoConfigsAtStartup, repoConfigFetchFailure } from "./repo-config-file";
import { instanceIdentity, instancePlatform } from "./remote-instances/identity";
import { hostLoadReport, readHostLoad } from "./remote-instances/load";
import { drainMachinePort } from "./drain-machines";
import { localMachine } from "./remote-instances/placement";
import { StatusPoller } from "./poller";
import { PrPoller, withIssueUrl } from "./pr-poller";
import { resolveDiffBase } from "./diff-base";
import { BranchPruner } from "./branch-pruner";
import { SessionArchiver } from "./session-archiver";
import { reconcile } from "./reconcile";
import { MembraneWatch, MEMBRANE_WATCH_INTERVAL_MS } from "./membrane-watch";
import { WorktreeAdmin } from "./worktree-admin";
import {
  EMPTY_SESSION_TAB_SCOPE,
  createOrphanTabSweeper,
  reapOrphanTabs,
  reapStaleReviewWorktrees,
  sessionTabScope,
} from "./tab-reaper";
import { reapTransientByLabel } from "./transient-tab-reaper";
import { ensureHelperTmpRootTrusted } from "./transient-helper-lifecycle";
import { scanClaudeAliveByWorktree } from "./process-reaper";
import {
  serve,
  serveAgentIngress,
  buildBacklogPayload,
  launchTask,
  reconcileRepoConfig,
  transcriptPathFor,
  type AppDeps,
} from "./server";
import { sessionMessages } from "./agent-messages";
import { ScheduleService, SCHEDULE_TICK_MS } from "./schedules";
import { SchedulePauseService, isUsagePaused } from "./schedule-pause";
import { resolveDefaultBranch } from "./pull";
import { PluginRegistry } from "./plugins/loader";
import { makeProductionForgeResolver } from "./forge/resolve";
import { EmptyDiffError, type GitState } from "./forge/types";
import { refreshManualSteps, type ManualStepsRefreshDeps } from "./manual-steps-refresh";
import { annotateHandoff } from "./repo-roles";
import { AccountUsageIndex, SessionUsageRollup } from "./usage";
import { UsageLimitsService } from "./usage-limits";
import { CodexUsageProvider, latestCodexStateDb, readCodexModelUsage } from "./codex-usage";
import { UsageCalibrationCoordinator } from "./usage-calibration";
import { HerdrUsageProbe } from "./usage-probe";
import { sweepStaging, sweepAssistantUploads, STAGING_TTL_MS } from "./uploads";
import { validateRoot } from "./dirs";
import { bootstrapAuth } from "./operator-auth";
import { backupConfiguredMarker, lastSuccessMarker, resolveBackupDir } from "./backup-paths";
import {
  onboardingLastRunMarker,
  onboardingRunAgeMs,
  onboardingTimerUnit,
} from "./onboarding-paths";
import { UpdateService } from "./update";
import { ingestUpdateJournal } from "./update-call";
import { HerdrUpdateService } from "./herdr-update";
import { CodexUpdateService, parseCodexUpdateChannel } from "./codex-update";
import { refreshMiseClaude } from "./mise-claude";
import { refreshAgentScope, stopAgentScopes } from "./agent-scope";
import { reapHeavyScopes, refreshHeavyScope } from "./heavy-scope";
import { PluginUpdateService } from "./plugin-update";
import { RestartService } from "./restart";
import {
  DIAGNOSTICS_ACCEPTED_SETTING,
  DiagnosticsService,
  defaultReadHerdrFleet,
  nextDiagnosticsDelay,
  parseAcceptedChecks,
} from "./diagnostics";
import { homedir } from "node:os";
import { detectBackend, resolveProfile, safeRealpath } from "./sandbox";
import { readMembraneLaunchFacts } from "./membrane-launch";
import { StarPromptService } from "./star-prompt";
import {
  PushService,
  attachPush,
  attachBadgePush,
  attachReviewPush,
  attachGitPush,
  attachMergePush,
  attachAutoMergeHoldPush,
  attachUsagePush,
  attachCreditsPush,
  notifySessionDone,
} from "./push";
import { attachCiSteer } from "./ci-steer";
import { stewardDefers } from "./forge/claude-ship";
import { ReviewFeedbackService } from "./review-feedback";
import { attachMergeSteer } from "./merge-steer";
import { CiRestartHolds } from "./ci-restart-hold";
import { CiStartupFailureService } from "./ci-startup-failure";
import { createRateLimitSteer } from "./rate-limit-steer";
import { StopGateService } from "./stop-gate";
import { HeavySlotService } from "./heavy-slot";
import { recordHeavyPeak, resolveHeavySlotConfig, writeHeavyListFile } from "./heavy-slot-apply";
import { HEAVY_SLOT_SETTING, storedHeavySlotSettings } from "./heavy-slot-settings";
import { effectiveAutopilot } from "./effective-autopilot";
import { ReadyNotifier } from "./ready-notify";
import { Presence } from "./presence";
import { ApnsSender } from "./apns";
import { ApnsSettings } from "./apns-settings";
import { ReviewService, isTerminalPr } from "./review";
import { StandalonePrCriticService } from "./standalone-critic";
import { createIssueLogger } from "./issue-log";
import { PlanGateService, shouldConsiderOnSettle, shouldCheckPlanDrift } from "./plan-gate";
import { backfillCodexSpawnUsage, createCodexRolloutResolver } from "./codex-activity";
import { backfillCodexProviderSessionIds } from "./codex-session-id";
import { backfillRuntimeIdentity } from "./runtime-identity";
import { AutopilotService, AUTOPILOT_LABEL } from "./autopilot";
import { NAMER_LABEL } from "./namer";
import { DrainService } from "./drain";
import { SessionRouter, type SessionConsumer } from "./session-router";
import { AutoMergeService } from "./automerge";
import { DraftReconcileService } from "./draft-reconcile";
import { isFullAuto } from "./full-auto";
import { isOperatorAssistant } from "./operator-assistant-core";
import { renderAssistantView, AssistantViewRegistry } from "./operator-assistant-view";
import { classifyStop } from "./autopilot-llm";
import { createTypeSafeJudge, probeTypeSafeKey } from "./judge-typesafe";
import { JudgeSettings } from "./judge-settings";
import { JudgeSpendLedger, dayKeyBefore } from "./judge-spend";
import { rollupThenPrune } from "./daily-stats";
import { BlockBackstop } from "./block-backstop";
import { tailLines } from "./blocked";
import { recommendPrompt, RECOMMEND_LABEL } from "./prompt-recommend";
import { shapeTask, SHAPE_LABEL } from "./task-shape";
import { STEERING_LABEL, SteeringReportService } from "./steering";
import { STUCK_REPORT_LABEL, StuckReportService } from "./stuck-report";
import { StatsImportService } from "./stats-import";
import { latestSteeringFindings, steeringHeadline } from "./steering-core";
import { shouldHold } from "./usage-hold";
import { promptHintViaJudge } from "./prompt-coach";
import {
  deriveRequirementsViaAgent,
  deriveRequirementsViaJudge,
  REQUIREMENTS_LABEL,
} from "./requirements-llm";
import { classifyMergedPrsViaAgent, PROTECT_PROPOSE_LABEL } from "./protected-path-proposals";
import { CountsService } from "./backlog";
import { OpenPrSnapshotService } from "./open-pr-snapshot";
import { GithubReadCache } from "./github-read-cache";
import { BacklogPoller, createBacklogBroadcast } from "./backlog-poller";
import { UpNextService, buildUpNextRepos, upNextChangePublisher } from "./up-next";
import { prsHeldBySessions } from "./up-next-prs";
import { ISSUE_FILTER_SETTING, storedIssueFilter } from "./issue-filter";
import { ReadinessScorer } from "./up-next-readiness";
import { GreenfieldService } from "./greenfield";
import { onBootstrapRepoMerge, reconcileBootstrapPhases } from "./bootstrap-phases";
import {
  ProcessReaper,
  reapDeletedWorktreeOrphans,
  reapMarkedOrphans,
  liveClaudeConfigDirs,
  liveProcCwds,
  SESSION_MARKER_ENV,
} from "./process-reaper";
import {
  sweepClaudeTmp,
  compileCacheDir,
  reapFallowCaches,
  pruneRepoWorktrees,
  reapAbandonedWorktrees,
  reclaimForkedPnpmStore,
  scratchpadHasFiles,
  sandboxScratchpadBind,
  agentTmpDir,
  agentClaudeTmpRoot,
  sweepOrphanedScratch,
  readLiveClaudeSessionIds,
} from "./tmp-sweep";
import { runSessionUsageBackfill } from "./usage-backfill";
import { PreviewService } from "./preview";
import { listRepos, listReposPathForReal, reconcileRealPathsToRaw } from "./repos";
import { DocAgentService, SERVER_INSTALL_ROOT } from "./doc-agent";
import { MaintainService } from "./maintain";
import { PluginAgentService } from "./plugin-agents";
import { FIRST_PASS_RANGE } from "./maintain-core";
import { buildDeliveryMetrics } from "./delivery-metrics";
import { claudeConfigPath, ensureRepoRootTrusted } from "./claude-trust";
import {
  GhHostsRefresher,
  prepareMembraneClaudeState,
  type MembraneStateInputs,
  prepareMembraneGhHosts,
  prepareMembraneMiseConfig,
  resolveMembraneGhBin,
} from "./membrane-state";
import { CredentialMirror } from "./credential-mirror";
import { EntireConnection } from "./entire-connection";
import { EntireGitAuth, entireGitDir } from "./entire-git-auth";
import { EntireForge } from "./forge/entire";
import { GitignoreAdopter } from "./gitignore-adopt";
import { attachSignalCapture, HOST_SIGNAL_REPO } from "./signals";
import { HookIngest, toolUseSince, type HookEvent } from "./hooks-ingest";
import { AskAnswerService } from "./ask-answer-service";
import { PromptAnswerService } from "./prompt-answer-service";
import { CodexQuestionTracker } from "./codex-questions";
import { codexQuestionHint, readCodexQuestionScreen } from "./codex-question-screen";
import { CodexQuestionAnswerService } from "./codex-question-answer";
import { maintenance } from "./maintenance";
import { startLoopLagSampler, logRemainingOnLoopBlockers, execFileSync } from "./instrument";
import { startLoopWatchdog, opStart } from "./loop-watchdog";
import { firstRun } from "./first-run";
import { preflightHerdr } from "./preflight";
import {
  HERDR_LAST_SUPPORTED_VERSION,
  herdrUsesExternalRegistrationSpawn,
  isHerdrVersionSupported,
  parseHerdrVersion,
  setDetectedHerdrVersion,
} from "./herdr-capabilities";
import {
  readServeStatus,
  resolveNodeHost,
  retryTailnetDiscovery,
  TailscaleServeService,
} from "./tailscale";
import {
  drainSpawnModel,
  resolveProviderDefaultModelSetting,
  modelForProviderOrDefault,
  resolvePersistedDefaultCodexModel,
  normalizeDefaultModelSetting,
  normalizeRoleCli,
  normalizeRoleModelToken,
  resolveRoleEnvWithAuth,
  CHATGPT_INCOMPATIBLE_CODEX_MODELS,
  type RoleEnvironment,
} from "./default-model";
import { readCodexAuthMode } from "./codex-auth";
import { accountMythosAvailable } from "./claude-account-models";
import {
  normalizeDefaultEffortSetting,
  normalizeProviderDefaultEffortSetting,
} from "./default-effort";
import { shouldDowngrade } from "./usage-downgrade";
import { normalizeAgentProvider, resolveSpawnAgentProvider } from "./agent-provider";
import { normalizeAuthModeSetting } from "./auth-mode";
import { normalizeOperatorLanguage } from "./operator-language";
import { normalizeStoredAssistantPermissions } from "./operator-assistant-permissions";
import { isEgressMuted, readEgressGlobals } from "./egress-settings";
import { resolveAndroidToolchain, seededGradleCache } from "./android-sdk";
import { ANDROID_SWEEP_INTERVAL_MS, AndroidState, androidSessionStatus } from "./android-state";
import { hostAdbGuardStatus, hostAdbPorts, startHostAdbGuard } from "./host-adb-guard";
import { EgressWatcher } from "./egress-watch";
import { NetnsDevForwarder } from "./netns-dev-forward";
import { detectEgressHostLoopback, refreshEgressBackend } from "./egress";
import { RecapService, type LandedWorkEvidence } from "./recap";
import { PostMergeStepsService } from "./post-merge-steps";
import { IntegratedChildSettler } from "./integrated-child-settle";
import { materializeLandingManualSteps, materializeLandingOnClear } from "./epic-landing-steps";
import { buildLandingPrTitle } from "./epic-landing";
import type { CompletedEpic } from "./completed-epic";
import { landingPrCache } from "./landing-pr-cache";
import { DeliveryFactsService } from "./delivery";
import { BuildQueueReminderService } from "./build-queue-reminder";
import { ConnectorRestartService } from "./connector-restart";
import { TurnEndBackstopService } from "./turn-end-backstop";
import { PlanStopTrigger } from "./plan-stop-trigger";
import { jsonlPathFor } from "./usage";
import { detectPendingAuthUrl, detectLoginAuthUrl } from "./auth-url";
import { readTranscriptTail, readTranscriptTailAsync } from "./activity";
import { ApiErrorRetry } from "./api-error-retry";
import { verifyApiKey, VERIFY_KEY_LABEL } from "./verify-key";
import { releaseHeldTasks } from "./held-release";
import { hasStartRoom, isQueueMaxWorking } from "./start-room";
import { BASE_DRIFT_INTERVAL_MS, BaseDriftService } from "./base-drift";
import {
  PROVIDER_FAILOVER_FROM_KEY,
  releaseProviderFailover,
  readyAgentProviders,
} from "./provider-failover";
import { snapshotSessionUsage } from "./usage-snapshot";
import { hasCommittedChanges } from "./diff";
import { HoldReasonService } from "./hold-service";
import { graphRateLimit, restRateLimit, restWriteRateLimit } from "./forge/rate-limit";
import { fetchGithubRateLimit } from "./forge/github-rate-limit";
import { fetchGithubActionsBilling } from "./forge/github-actions-billing";
import { labelGhCalls, UNATTRIBUTED, withGhCaller } from "./forge/gh-caller";
import { GithubForge, sharedGhRunner } from "./forge/github";
import { SHEPHERD_REPO_SLUG } from "./version";
import { fetchRepoFingerprints } from "./forge/github-fingerprint";
import { graphqlSpend } from "./forge/github-spend";
import { setIssuesFreshness } from "./forge/repo-freshness";
import {
  countsPlan,
  RepoFingerprintService,
  type FingerprintObservation,
  type FingerprintTarget,
} from "./repo-fingerprint";
import {
  completedEpicScopeRepos,
  reconcileCompletedEpicsForRepo,
} from "./completed-epics-reconcile";
import {
  RepoWarmthService,
  WARM_REPO_DAYS_SETTING,
  clampWarmRepoDays,
  inLiveColdRead,
} from "./repo-warmth";
import { MIN_BUN_VERSION, bunTooOld } from "./runtime-guard";

if (bunTooOld(Bun.version)) {
  console.warn(
    `[shepherd] Bun ${Bun.version} is older than ${MIN_BUN_VERSION}: autonomous sessions can't start, and versions before 1.3.2 also drop connections and crash — run \`bun upgrade\` and restart`,
  );
}

// Scrub any INHERITED session marker before anything can spawn (issue #1144).
//
// The marker means "an agent of session <id> spawned this process". If Shepherd itself is launched
// from inside an agent session (an agent restarting the server, a dev run from a session shell), it
// inherits that id in its own process.env — and hands it, by plain env inheritance, to every child
// it spawns. The aux/satellite agents (critic, doc-agent, plan-gate) pass no marker of
// their own precisely so that they stay unmarked and are ALWAYS spared; a stale inherited one would
// silently mark them with a real session id, and once that session archived the reaper would treat
// a live critic's background work as a runaway. Delete it once, here, at the top of boot: the
// server is not an agent's child in any sense the reaper should honour.
delete process.env[SESSION_MARKER_ENV];
// Same reasoning for the parent agent CLI's own markers (and its NO_COLOR): a herdr server this
// process starts would pass them into every session pane.
scrubAgentShellEnv(process.env);

// Event-loop watchdog (loop-watchdog.ts): heartbeat + off-thread stall report + systemd ping.
// Started here, before anything spawns, for the same reason as the scrub above — it also claims
// systemd's NOTIFY_SOCKET out of process.env so no child can inherit it and vouch for a frozen loop.
startLoopWatchdog();

startLoopLagSampler(); // no-op unless SHEPHERD_PROFILE_LOOP=1
logRemainingOnLoopBlockers(); // one-time operator map of intentionally-sync calls

// Fail fast with one actionable banner (and exit 78) when the `herdr` binary is not
// resolvable — nothing in Shepherd works without it. Runs BEFORE the store/auth and any
// herdr call. Present-but-broken fails open (see preflight.ts). Injected deps keep it testable.
const herdrVersionRaw = preflightHerdr({
  runVersion: () =>
    execFileSync(config.herdrBin, ["--version"], { encoding: "utf8", timeout: 10_000 }),
  log: (m) => console.error(m),
  exit: process.exit,
});
// Record the installed herdr version and warn LOUDLY (but keep running) when it is newer than
// Shepherd supports. A herdr past the supported ceiling has an untested protocol Shepherd cannot
// drive; the driver refuses spawns with a clear error and the in-app herdr-update is blocked.
// Operators should pin herdr to a supported release.
const herdrVersion = parseHerdrVersion(herdrVersionRaw ?? "");
setDetectedHerdrVersion(herdrVersion);
if (herdrVersion && !isHerdrVersionSupported(herdrVersion)) {
  console.error(
    `\n⚠  UNSUPPORTED herdr version ${herdrVersion} detected.\n` +
      `   Shepherd supports herdr <= ${HERDR_LAST_SUPPORTED_VERSION}; this version is newer than ` +
      `Shepherd can drive, so agent spawning WILL fail.\n` +
      `   Pin herdr to ${HERDR_LAST_SUPPORTED_VERSION} or earlier (https://herdr.dev).\n`,
  );
}

const store = openPrivateStore(config.dbPath, config.shepherdLogPath, (p) => new SessionStore(p));
if (process.platform === "darwin") enablePowerPaneJournal(config.dbPath);
// The warm repo set (#2837): the only repos background loops read from GitHub. Thunks resolve
// lazily — resolveForge and prPoller are defined further down, and none is read before boot ends.
const githubSlugOf = (path: string): string | null => {
  const forge = resolveForge(path);
  return forge?.kind === "github" && forge.slug ? forge.slug : null;
};
const repoWarmth: RepoWarmthService = new RepoWarmthService({
  windowDays: () => config.warmRepoDays,
  listRepos: () => listRepos(config.repoRoot),
  slugOf: githubSlugOf,
  canonical: (p) => realpathSync(p),
  lastActivityByRepo: () => store.lastActivityByRepo(),
  repoOpenedSince: (since) => store.repoOpenedSince(since),
  markRepoOpened: (p, at) => store.markRepoOpened(p, at),
  automationRepos: () =>
    store.warmAutomationRepoPaths(listRepos(config.repoRoot).map((r) => r.realPath)),
  activeEpicRepos: () =>
    store
      .listEpicRuns()
      .filter((r) => r.status === "running" || r.status === "paused")
      .map((r) => r.repoPath),
  epicCompletedRepos: () => store.listEpicCompleted().map((r) => r.repoPath),
  openPrRepos: (): string[] => {
    const git = prPoller.snapshot();
    return store
      .list({ activeOnly: true })
      .filter((s) => git[s.id]?.state === "open")
      .map((s) => s.repoPath);
  },
});
const githubReadCache: GithubReadCache = new GithubReadCache(store, {
  canRefresh: () => fingerprint.backgroundReady(),
  // A cold repo serves its cached reads and refreshes nothing (#2837), except inside the manual
  // Up Next refresh's live scope.
  frozen: (slug) => !repoWarmth.isWarmSlug(slug) && !inLiveColdRead(),
});
const fingerprint = new RepoFingerprintService({
  cache: githubReadCache,
  listTargets: fingerprintTargets,
  fetch: (slugs) => fetchRepoFingerprints(sharedGhRunner, slugs),
  rateLimit: () => graphRateLimit.snapshot(),
  // The foreign rate counts toward the reserve once 10 min of readings back it (#2840).
  foreignPerHour: () => graphqlSpend.foreignPerHour(10 * 60_000),
  onObserved: onFingerprintObserved,
  isWarm: (slug) => repoWarmth.isWarmSlug(slug),
});
setIssuesFreshness((slug) => fingerprint.issuesKey(slug));
// One ProcessReaper for the service (detect/reap/stop), the poller refresh, the
// tmp-sweep refresh, and the Diagnose `preview_probes` health read.
//
// What actually shares the snapshot cell is the PROBES object, not this instance:
// a reaper constructed WITHOUT explicit probes falls back to the module-private
// `defaultProbes` singleton, so every such reaper reads and writes the same cell.
// `src/preview-launch.ts` relies on exactly that — its own probe-less reaper
// refreshes the cell these consumers then read. A single instance here is for
// clarity, not correctness; what WOULD carry an independent, always-cold cell is a
// reaper constructed with its own `makeDarwinProbes()` (as the tests do).
// `agentTmpDir()` arms the scratchpad provenance fallback: a dev server an agent started
// from its scratchpad instead of the worktree is still this session's, and must be
// stoppable and offerable as a leftover.
const reaper = new ProcessReaper(undefined, agentTmpDir());
// a repo root chosen in the UI (persisted) overrides the env var / default — but
// only if it still sits within the immutable ceiling; a stale/escaping value is
// ignored so the active root can never climb above the ceiling across restarts.
const savedRoot = store.getSetting("repoRoot");
if (savedRoot) {
  const clamped = validateRoot(savedRoot, config.rootCeiling);
  if (clamped) config.repoRoot = clamped;
}
// An env-configured install (SHEPHERD_REPO_ROOT set at boot) is established by definition — stamp
// the gate resolved once so it can NEVER re-show the onboarding pick. Without this, an install
// that only ever supplied its root via the env var on a fresh DB is never marked resolved (the
// run-once migration sees no pre-existing markers, and the env root isn't persisted); a later
// boot that drops the env var would flip `firstRun.pending` true again and re-block an already
// established install. Idempotent — skipped once the flag exists.
if (process.env.SHEPHERD_REPO_ROOT && !store.getSetting("firstRunResolved")) {
  store.setSetting("firstRunResolved", "1");
}
// First-run gate (#): a fresh install with no repo root yet must serve the onboarding UI but
// start NOTHING that polls/reaps/prunes/spawns until a root is picked. The run-once store
// migration (SessionStore#migrateFirstRunMarker) already stamped `firstRunResolved` for any
// pre-existing install (and the env-root stamp just above covers SHEPHERD_REPO_ROOT installs), so
// this is a pure settings read. server.ts flips it via firstRun.resolve() on the first root-pick,
// which runs the deferred background starter registered below.
firstRun.pending =
  !process.env.SHEPHERD_REPO_ROOT &&
  !store.getSetting("repoRoot") &&
  !store.getSetting("firstRunResolved");
// a UI-chosen Remote Control auto-start preference (persisted) overrides the
// env default; absent → keep the config default. Stored as "1"/"0".
const savedRc = store.getSetting("remoteControlAtStartup");
if (savedRc !== null) config.remoteControlAtStartup = savedRc === "1";
const savedRpm = store.getSetting("reducedPushMode");
if (savedRpm !== null) config.reducedPushMode = savedRpm === "1";
// a UI-chosen session-housekeeping preference (persisted) overrides the env default;
// absent → keep the config default (on). Stored as "1"/"0".
const savedHk = store.getSetting("sessionHousekeepingEnabled");
if (savedHk !== null) config.sessionHousekeepingEnabled = savedHk === "1";
// Auto-archive of settled sessions (#1156): a persisted `sessionAutoArchiveEnabled` row overrides
// the env seed. There is no UI for it — the row is the operator's manual escape hatch alongside
// SHEPHERD_SESSION_AUTO_ARCHIVE=0. Stored as "1"/"0".
const savedAa = store.getSetting("sessionAutoArchiveEnabled");
if (savedAa !== null) config.sessionAutoArchiveEnabled = savedAa === "1";
// Auto-revive toggle (#1630): a UI-chosen value (persisted) overrides the env seed.
const savedAr = store.getSetting("autoReviveEnabled");
if (savedAr !== null) config.autoReviveEnabled = savedAr === "1";
// a UI-chosen PR-review cap (persisted) overrides the env seed; absent → keep the config
// default. Clamped on read so a hand-edited/out-of-range DB value can't escape. Falls
// back to the legacy single-cap key `reviewCyclesCap` for migration: an existing install
// keeps its prior value as the PR cap. Only override when a value is actually persisted —
// clamping an absent (untuned) cap would snap it to MIN and discard the env/default seed.
const savedPr = store.getSetting("prReviewCyclesCap") ?? store.getSetting("reviewCyclesCap");
if (savedPr !== null)
  config.prReviewCyclesCap = clampCap(
    Number(savedPr),
    PR_REVIEW_CYCLES_MIN,
    PR_REVIEW_CYCLES_MAX,
    config.prReviewCyclesCap,
  );
// The warm window (#2837); clamped on read so a hand-edited value can't escape.
const savedWarmDays = store.getSetting(WARM_REPO_DAYS_SETTING);
if (savedWarmDays !== null) config.warmRepoDays = clampWarmRepoDays(savedWarmDays);
// a UI-chosen plan-review cap (persisted) overrides the env seed; absent → keep the
// config default. Clamped on read; same presence guard as above.
const savedPlan = store.getSetting("planReviewCyclesCap");
if (savedPlan !== null)
  config.planReviewCyclesCap = clampCap(
    Number(savedPlan),
    PLAN_REVIEW_CYCLES_MIN,
    PLAN_REVIEW_CYCLES_MAX,
    config.planReviewCyclesCap,
  );
// a UI-chosen default model (persisted) overrides the env seed; absent → keep the
// config default. Corrupt/unknown values are ignored (keep the seed rather than clobber).
const savedDm = store.getSetting("defaultModel");
if (savedDm !== null) {
  const v = normalizeDefaultModelSetting(savedDm);
  if (v !== null) config.defaultModel = v;
}
config.defaultCodexSpeed = store.getSetting("defaultCodexSpeed") === "fast" ? "fast" : "codex";
const savedDcm = store.getSetting("defaultCodexModel");
config.defaultCodexModel = resolvePersistedDefaultCodexModel(savedDcm, config.defaultCodexModel);
const savedDe = store.getSetting("defaultEffort");
if (savedDe !== null) {
  const v = normalizeDefaultEffortSetting(savedDe);
  if (v !== null) config.defaultEffort = v;
}
const savedDee = normalizeDefaultEffortSetting(store.getSetting("defaultExecutionEffort"));
if (savedDee !== null) config.defaultExecutionEffort = savedDee;
for (const [key, provider] of [
  ["defaultClaudeEffort", "claude"],
  ["defaultCodexEffort", "codex"],
] as const) {
  const v = normalizeProviderDefaultEffortSetting(provider, store.getSetting(key));
  if (v !== null) config[key] = v;
}
// Per-role ENVIRONMENT settings (persisted) override the env/seed defaults; corrupt/unknown values
// are ignored (keep the seed rather than clobber). Each role is a PAIR: a `<role>Cli`
// ("inherit"|<provider>) + a `<role>Model` ("default"|<alias>), resolved to a spawn environment via
// resolveRoleEnvironment at wiring/spawn time.
for (const role of ["critic", "planner", "recap", "docAgent", "namer", "autopilot"] as const) {
  const savedCli = store.getSetting(`${role}Cli`);
  if (savedCli !== null) {
    const v = normalizeRoleCli(savedCli);
    if (v !== null) config[`${role}Cli`] = v;
  }
  const savedModel = store.getSetting(`${role}Model`);
  if (savedModel !== null) {
    const v = normalizeRoleModelToken(savedModel);
    if (v !== null) config[`${role}Model`] = v;
  }
  const savedEffort = store.getSetting(`${role}Effort`);
  if (savedEffort !== null) {
    const v = normalizeDefaultEffortSetting(savedEffort);
    if (v !== null) config[`${role}Effort`] = v;
  }
}
const savedProvider = store.getSetting("defaultAgentProvider");
if (savedProvider !== null) {
  const v = normalizeAgentProvider(savedProvider);
  if (v !== null) config.defaultAgentProvider = v;
}
// An in-flight capacity failover outlives a restart — otherwise the temporary substitution above
// would silently become the operator's permanent default. "" (the cleared marker, since the
// settings store has no delete) normalizes to null, i.e. no failover.
config.providerFailoverFrom = normalizeAgentProvider(store.getSetting(PROVIDER_FAILOVER_FROM_KEY));
// a UI-chosen fullscreen-renderer opt-in (persisted) overrides the env default; absent → keep
// the config default (off). Stored as "1"/"0".
const savedTuiFs = store.getSetting("tuiFullscreen");
if (savedTuiFs !== null) config.tuiFullscreen = savedTuiFs === "1";
const savedAttendedSuperpowers = store.getSetting("attendedSuperpowers");
if (savedAttendedSuperpowers !== null)
  config.attendedSuperpowers = savedAttendedSuperpowers === "1";
// Judge (#2369): a UI-set enable flag and daily ceiling (persisted) override the env seed. The env
// var seeds a FRESH DB only, matching every other persisted role knob — so flipping the toggle off
// in Settings stays off across restarts even with SHEPHERD_JUDGE=1 still exported.
const savedJudge = store.getSetting("judgeEnabled");
if (savedJudge !== null) config.judgeEnabled = savedJudge === "1";
// Blocked-pane backstop (#2375): same persisted-overrides-env rule as the judge's own knobs.
const savedBlockJudge = store.getSetting("blockJudgeMode");
if (isBlockJudgeMode(savedBlockJudge)) config.blockJudgeMode = savedBlockJudge;
const savedJudgeUsd = store.getSetting("judgeDailyUsd");
// Blank is guarded explicitly: `Number("")` is 0, and 0 is a meaningful ceiling here ("spend
// nothing"), so a set-but-empty row must not read as a deliberate disarm. Bounds mirror the PUT
// handler's, so a hand-edited row cannot widen the runaway guard past what the UI allows.
if (savedJudgeUsd !== null && savedJudgeUsd.trim() !== "" && Number.isFinite(Number(savedJudgeUsd)))
  config.judgeDailyUsd = Math.min(1000, Math.max(0, Number(savedJudgeUsd)));
// Up Next readiness rerank (#2535): same persisted-overrides-env rule.
const savedUpNextReadiness = store.getSetting("upNextReadiness");
if (savedUpNextReadiness !== null) config.upNextReadiness = savedUpNextReadiness === "1";
// a UI-chosen auth mode (persisted) overrides the env seed; absent or unrecognised → keep default.
const savedAm = store.getSetting("authMode");
if (savedAm !== null) {
  const v = normalizeAuthModeSetting(savedAm);
  if (v !== null) config.authMode = v;
}
// a UI-chosen operator language (persisted) overrides the env seed; absent or unrecognised → keep default.
const savedOl = store.getSetting("operatorLanguage");
if (savedOl !== null) {
  const v = normalizeOperatorLanguage(savedOl);
  if (v !== null) config.operatorLanguage = v;
}
// The Operator Assistant's permissions (Settings → Assistant); absent or corrupt fields keep their
// defaults one by one.
config.assistantRuntime = normalizeStoredAssistantRuntime(store.getSetting("assistantRuntime"), {
  model: drainSpawnModel(config.defaultModel),
  effort: drainSpawnEffort(engineDefaultEffortSetting("claude", config)),
});
store.setSetting("assistantRuntime", JSON.stringify(config.assistantRuntime));
config.assistantPermissions = normalizeStoredAssistantPermissions(
  store.getSetting("assistantPermissions"),
);
// restore the apiKeyHelper path if the file still exists on disk; self-heal if it was deleted.
const savedHelperPath = store.getSetting("authApiKeyHelperPath");
if (savedHelperPath !== null && savedHelperPath !== "") {
  if (existsSync(savedHelperPath)) {
    config.authApiKeyHelperPath = savedHelperPath;
  }
  // if the file is gone, leave config null — dangling path self-heals silently
}

// A UI-set extra-credit drain ceiling (persisted) overrides the env seed; a missing
// or invalid row keeps the seeded default. Parsed to a non-negative number.
const savedEcc = store.getSetting("extra_credits_drain_ceiling");
if (savedEcc !== null) {
  const n = Number(savedEcc);
  if (Number.isFinite(n) && n >= 0) config.extraCreditsDrainCeiling = n;
}

// Usage-aware task holding: restore persisted operator overrides on restart.
const savedUhe = store.getSetting("usageHoldEnabled");
if (savedUhe !== null) config.usageHoldEnabled = savedUhe === "1";
// Up Next picker skip: restore persisted operator override on restart.
const savedUscp = store.getSetting("upnextSkipCliPicker");
if (savedUscp !== null) config.upnextSkipCliPicker = savedUscp === "1";
const savedUhp = store.getSetting("usageHoldPct");
if (savedUhp !== null) {
  const n = Number(savedUhp);
  if (Number.isFinite(n)) config.usageHoldPct = Math.min(100, Math.max(0, Math.floor(n)));
}
const savedUhar = store.getSetting("usageHoldAutoRelease");
if (savedUhar !== null) config.usageHoldAutoRelease = savedUhar === "1";
const savedQmw = Number(store.getSetting("queueMaxWorking"));
if (isQueueMaxWorking(savedQmw)) config.queueMaxWorking = savedQmw;

// Usage-aware model downgrade: restore persisted operator overrides on restart.
const savedUde = store.getSetting("usageDowngradeEnabled");
if (savedUde !== null) config.usageDowngradeEnabled = savedUde === "1";
const savedUdp = store.getSetting("usageDowngradePct");
if (savedUdp !== null) {
  const n = Number(savedUdp);
  if (Number.isFinite(n)) config.usageDowngradePct = Math.min(100, Math.max(0, Math.floor(n)));
}
const savedUdm = normalizeDefaultModelSetting(store.getSetting("usageDowngradeModel"));
if (savedUdm !== null) config.usageDowngradeModel = savedUdm;

// ── single-operator auth (issue #1079): fail-closed bootstrap ───────────────
// Resolve the argon2id password hash + HMAC cookie-signing secret before serving, so the gate
// (checkAuth) is never silently open. SHEPHERD_PASSWORD wins (re-seeds the hash each boot); else
// the persisted hash is reused; else a strong password is generated, hashed, persisted, and
// printed ONCE with a CHANGE-THIS banner. No agent token is provisioned — spawned agents reach
// the server through the loopback ingress listener (serveAgentIngress), which is exempt from this
// gate; config.token stays an optional operator CLI/curl bearer.
// Hoisted so the consolidated CHANGE-THIS credentials banner can fire LAST (after serve() is
// listening), not mid-boot. bootstrapAuth formats the banner (box + the one-time password) and
// hands it over through its `log` callback, which we buffer here; null when no password was
// generated. Routing the secret through the callback — instead of interpolating the returned
// `generatedPassword` straight into console.log below — keeps it off the clear-text-logging taint
// path CodeQL flags (js/clear-text-logging): the callback boundary launders it, exactly as
// bootstrapAuth's own internal `log(...)` stays clean today.
let credentialBanner: string | null = null;
{
  const auth = await bootstrapAuth({
    store,
    envPassword: config.password,
    envCookieSecret: config.cookieSecret,
    generatedPasswordFile:
      process.env.SHEPHERD_LOCAL_SUPERVISION === "1"
        ? process.env.SHEPHERD_LOCAL_PASSWORD_FILE
        : undefined,
    log: (m) => {
      credentialBanner = m;
    },
  });
  config.passwordHash = auth.passwordHash;
  config.cookieSecret = auth.cookieSecret;
  if (auth.sessionsRevoked)
    console.log(
      "[auth] SHEPHERD_PASSWORD changed: rotated the cookie secret, all sessions signed out",
    );
  if (auth.staleSessionsKept)
    console.warn(
      "[auth] SHEPHERD_PASSWORD changed but SHEPHERD_COOKIE_SECRET is pinned: existing sessions stay valid until it is rotated",
    );
}

// ── preview port range startup validation (hard-fail) ──────────────────────
// Discover the public served port AND every served host front from a single
// `tailscale serve status --json` call; default to 443 / no extra hosts when
// tailscale is unavailable or no mapping is found. The parsers are pure and
// injected here so they're testable without tailscale.
// Also resolve this node's tailnet hostname for split-front preview URL construction.
{
  let servedPort = 443;
  // best-effort: "" when tailscale is not available or not set up — default to 443, no served hosts
  const stdout = await readServeStatus();
  const parsedPort = stdout ? findServedPort(stdout, config.port) : null;
  if (parsedPort !== null) servedPort = parsedPort;
  // Resolve the node's own tailnet hostname (null when tailscale is absent).
  config.previewHost = await resolveNodeHost();
  // Fold the node's own tailnet host into the CSRF origin allowlist so a same-node HUD
  // (direct `tailscale serve`, served front host == this node's DNSName) is trusted out of
  // the box — no manual SHEPHERD_ALLOWED_HOSTS. Preview-port origins stay rejected (the
  // guard's preview-range check runs first, independent of hostname) and foreign origins
  // stay blocked. Issue #1645 Fix 2.
  addOwnHostToAllowlist(config.allowedOriginHosts, config.previewHost);
  // Fold every Tailscale-served host front for this HUD's port — including a Service
  // front (e.g. `svc:shepherd` → `shepherd.ts.net`), served under a DIFFERENT DNS name
  // than the node's own — into the allowlist too. Only a non-Tailscale reverse proxy /
  // custom-DNS front still needs a manual SHEPHERD_ALLOWED_HOSTS entry (see
  // deploy/shepherd.service). Issue #1645 Fix 2/3.
  addServedHostsToAllowlist(config.allowedOriginHosts, stdout, config.port);
  validatePreviewPortRange({
    previewPortBase: config.previewPortBase,
    previewPortCount: config.previewPortCount,
    localPort: config.port,
    servedPort,
  });
  // The pinned agent-ingress port (issue #1083) must not collide with the main port,
  // the served origin, or the preview range. Reuse the servedPort resolved above.
  validateAgentIngressPort({
    agentIngressPort: config.agentIngressPort,
    mainPort: config.port,
    previewPortBase: config.previewPortBase,
    previewPortCount: config.previewPortCount,
    servedPort,
  });
  // tailscaled not ready yet (reboot race, issue #4216): keep retrying discovery in the
  // background so the ts.net front self-heals instead of 403ing every login until a restart.
  // Allowlist only — previewHost / auto-serve stay as resolved at boot.
  if (!config.previewHost && Bun.which("tailscale")) {
    console.warn(
      "[tailscale] tailnet host unresolved at boot (tailscaled not ready?); retrying in background — requests via the ts.net front get 403 until it resolves",
    );
    retryTailnetDiscovery({
      resolveNodeHost: () => resolveNodeHost(),
      readServeStatus: () => readServeStatus(),
      onResolved: (host, json) => {
        addOwnHostToAllowlist(config.allowedOriginHosts, host);
        addServedHostsToAllowlist(config.allowedOriginHosts, json, config.port);
        console.log(`[tailscale] tailnet host ${host} resolved; added to origin allowlist`);
      },
    });
  }
  if (config.previewAutoServe && !config.previewHost) {
    console.warn(
      "[preview] dynamic tailscale serve registration is enabled but the node's tailnet host could not be resolved (is tailscale running?); previews won't be tailnet-reachable.",
    );
  }
}

// Background subsystems are collected here and only started once a repo root is picked
// (first-run gate). Nothing in this list runs while firstRun.pending — each site below wraps its
// original statement in `deferredStarts.push(() => { … })`; the closure captures the same variables
// by reference and runs later, so registration order = original order and every referenced const
// exists by the time startBackground() runs. On an already-onboarded boot startBackground() runs at
// the end of boot; on a first-run boot it's registered via firstRun.onResolve and fires on root-pick.
const deferredStarts: Array<() => void> = [];
async function startBackground(): Promise<void> {
  await refreshRepoConfigsAtStartup(
    listRepos(config.repoRoot)
      .map((repo) => safeRepoDir(repo.path, config.repoRoot))
      .filter(
        (path): path is string =>
          !!path && store.getLocalRepoConfig(path).repoMode !== "lightweight",
      ),
    (dir) =>
      console.warn(`[repo-config] startup refresh failed for ${dir}; using last fetched rules`),
  );
  // Each in its own caller scope, so a start's `labelGhCalls` covers only its own timers.
  for (const start of deferredStarts) withGhCaller(UNATTRIBUTED, start);
  // Proposal discovery must not delay unrelated background subsystems.
  void refreshRepoConfigsAtStartup(
    listRepos(config.repoRoot)
      .map((repo) => safeRepoDir(repo.path, config.repoRoot))
      .filter((dir): dir is string => !!dir),
    () => console.warn("[repo-config] proposal discovery failed; using last verified rules"),
    (dir) => reconcileRepoConfig(appDeps, dir),
  );
}

// drop abandoned staged uploads (New-Task or relaunch carry, never submitted) past the TTL — not
// the attachments of a task still waiting for its machine (#2775), uploaded only once it is sent
deferredStarts.push(() => {
  sweepStaging(config.repoRoot, STAGING_TTL_MS, Date.now(), waitingAttachments(store));
  sweepAssistantUploads(config.operatorAssistantDir, Date.now());
});
const herdr: IHerdrDriver = await selectHerdrDriver();
const herdrSocketActive = herdr instanceof SocketHerdrDriver;
/** Whether session `id` has a live herdr agent — the shared `paneAlive` seam. `matchAgentLive`
 *  reads tab labels only for a contended cwd (#2029: on herdr 0.7.5 a session's name survives only
 *  on its TAB label), so the ordinary lookup costs exactly one `agent list`. Rejects when herdr
 *  cannot be listed. */
async function sessionPaneAlive(id: string): Promise<boolean> {
  const s = store.get(id);
  return !!s && (await matchAgentLive(s, herdr)) !== null;
}
deferredStarts.push(() => {
  startTerminalTransportSelfCheck(herdrSocketActive);
});
const composeCleanup = new ComposeCleanup();
const worktree = new WorktreeMgr(undefined, (path) => composeCleanup.cleanupWorktree(path));
const events = new EventHub();
const attentionChanged = (id: string) => events.emit("session:attention-changed", { id });
// The Mac app announces a battery pause here before it suspends this server; peers that have
// this Mac connected learn it from their /events socket instead of seeing a bare timeout.
if (process.platform === "darwin" && config.localSupervision && config.appUpdateDir)
  watchBatteryPauseNotice(config.appUpdateDir, (event, data) => events.emit(event, data));
const onSessionGit = (listener: (input: { id: string; git: GitState }) => void): void => {
  events.subscribe((event, data) => {
    if (event !== "session:git") return;
    listener(data as { id: string; git: GitState });
  });
};
const previewService = new PreviewService({
  base: config.previewPortBase,
  count: config.previewPortCount,
  // Live thunk: `agentIngressState` is declared below; this only runs at ensure-time, after init.
  reservedPorts: () => [config.port, agentIngressState.port ?? config.agentIngressPort],
  allowedHosts: () => [...config.allowedOriginHosts, config.previewHost],
  loopbackV6: true,
  onChange: (id, previewPort) =>
    events.emit("session:preview", { id, previewPort } satisfies SessionPreviewEvent),
});
// Confined Browser Attach → an autonomous session's in-netns dev server (#2889).
const netnsDevForward = new NetnsDevForwarder({ store });
const egressWatcher: EgressWatcher = new EgressWatcher({
  addSignal: (input) => store.addSignal(input),
  emit: (event, data) => events.emit(event, data),
  // Steer-channel blocked-host notes (#3921). `service` is declared below; this only runs on a
  // drop, long after init.
  steer: (id, text) => service.reply(id, text, { automatic: true }),
  // Muted hosts stay blocked but are never reported; read live so a mute applies at once.
  isMuted: (host) => isEgressMuted(host, readEgressGlobals(store).mutedHosts),
});

const autoMergedRecapEvidence = new Map<string, { prNumber: number; headSha: string | null }>();

// Session recap (#XXX): generates a plain-language summary of each settled-idle session
// so the operator can skim what happened without reading the transcript. Mirrors planGate's
// deps/onChange wiring; model defaults to "sonnet" inside the service. Constructed BEFORE
// SessionService so its pre-teardown hook (beforeArchive) can be wired into the service.
// Explicit type annotation breaks the type-inference cycle the resolveBase closure introduces
// (recapService → prPoller/resolveForge → service → recapService via beforeArchive). The closure
// only runs at recap time (well after init), so the forward references are safe at runtime.
const recapService: RecapService = new RecapService({
  store,
  herdr,
  // Per-role model thunk (read per spawn so a settings change applies without restart).
  env: () => roleEnv(config.recapCli, config.recapModel, config.recapEffort),
  // Live operator-language setting, read per spawn (#1586).
  operatorLanguage: () => config.operatorLanguage,
  onChange: (id, recap) =>
    events.emit("session:recap", { id, recap: recap ? recapSummary(recap) : null }),
  // Resolve the PR's real base so the recap diff matches the PR. prPoller + resolveForge are
  // declared below; this closure only runs at recap time (well after init), like refreshPr above.
  resolveBase: (s) => resolveDiffBase(s, prPoller, resolveForge),
  landedWorkEvidence: (s, head): LandedWorkEvidence | null => {
    const autoMerged = autoMergedRecapEvidence.get(s.id);
    if (autoMerged && (autoMerged.headSha == null || autoMerged.headSha === head)) {
      return {
        kind: "merged_pr",
        summary: `automerge merged PR #${autoMerged.prNumber}`,
        pr: autoMerged.prNumber,
      };
    }
    const git = prPoller.snapshot()[s.id];
    if (git?.state === "merged" && (git.headSha == null || git.headSha === head)) {
      return {
        kind: "merged_pr",
        summary: `merged PR${git.number ? ` #${git.number}` : ""}`,
        ...(git.number ? { pr: git.number } : {}),
      };
    }
    const review = store.getReview(s.id);
    if (review?.headSha === head) {
      return { kind: "review", summary: "PR review recorded for this head" };
    }
    const recap = store.getRecap(s.id);
    if (recap?.headSha === head && recap.changedFiles.length > 0) {
      return { kind: "existing_recap", summary: "existing recap recorded changed files" };
    }
    return null;
  },
});

// Steering report (#4175): on-demand prompt/steer retro over the last 7 days of archived sessions.
// Reuses the recap role environment. Transcripts are read through the same per-provider path
// ladder as the message routes; appDeps is declared below, and this closure only runs per run.
const steeringReports = new SteeringReportService({
  store,
  herdr,
  env: () => roleEnv(config.recapCli, config.recapModel, config.recapEffort),
  operatorLanguage: () => config.operatorLanguage,
  readMessages: (s) =>
    sessionMessages(s, transcriptPathFor(s, appDeps), {
      limit: 100,
      includeUser: true,
      includeTools: false,
    }),
  emit: (event) => events.emit("steering:report", event),
  // Weekly digest (#4176): defer under the usage hold (same rule as held tasks and drain; unknown
  // usage reads 0, never held), push the headline once a weekly report is worth reading.
  usageHeld: () => {
    const lim = usageLimits.limits(Date.now());
    return shouldHold({
      enabled: config.usageHoldEnabled,
      holdPct: config.usageHoldPct,
      session5hPct: lim.session5h?.pct ?? 0,
      weekPct: lim.week?.pct ?? 0,
      force: false,
    });
  },
  onWeeklyReady: (report) =>
    void push
      .notify({
        kind: "steering_report",
        sessionId: "",
        tag: "steering_report",
        name: "steering",
        headline: steeringHeadline(report) ?? undefined,
        sessionsReviewed: report.sample?.considered ?? 0,
        cooldownKey: "steering_report",
      })
      .catch((err) => console.warn("[push] steering_report notify failed:", err)),
});

// Stuck report (#4600): where sessions still need the operator, over the last
// SHEPHERD_STUCK_REPORT_DAYS. Reuses the recap role environment for the steer-grouping helper and
// the steering report's usage-hold rule for the periodic run.
const stuckReports = new StuckReportService({
  store,
  herdr,
  env: () => roleEnv(config.recapCli, config.recapModel, config.recapEffort),
  intervalDays: () => config.stuckReportIntervalDays,
  operatorLanguage: () => config.operatorLanguage,
  emit: (event) => events.emit("stuck:report", event),
  usageHeld: () => {
    const lim = usageLimits.limits(Date.now());
    return shouldHold({
      enabled: config.usageHoldEnabled,
      holdPct: config.usageHoldPct,
      session5hPct: lim.session5h?.pct ?? 0,
      weekPct: lim.week?.pct ?? 0,
      force: false,
    });
  },
});

// Lazy holder for the restricted agent-ingress listener's ephemeral port. The listener is started
// AFTER SessionService is constructed (it needs the same AppDeps), so the port is unknown here;
// spawns only happen after startup completes, so the accessor returns the real port by the time
// resolveSpawnBaseUrl/prepareSpawn read it. A holder object (mutated, not reassigned) avoids the
// forward-reference `let`.
const agentIngressState: { port: number | undefined } = { port: undefined };

// Mode-aware forge resolution: lightweight repos get a LocalForge; forge repos
// get the memoized detectForge result (git shell-out). repoMode is read per call
// (cheap PK lookup) so a runtime toggle takes effect without a restart. Defined before
// the service so create() can pull an attached issue's comments at spawn (composePromptArg).
const resolveForge = makeProductionForgeResolver(store, config.forges, {
  githubCache: githubReadCache,
});

// Server-side plugin registry (issue #1124). Constructed before SessionService so the
// spawn path can call its hook runner; plugins are actually loaded (register(ctx)) later,
// after ALL core services exist and just before serve() — runSpawnHooks is a safe no-op
// until then (no spawn can be requested over HTTP before the server boots).
// `runAgent` backs ctx.agents.runReadonly; `pluginAgents` is declared further down, and this closure
// only runs once a plugin calls it — after loadAll(), long after that const exists.
const pluginRegistry = new PluginRegistry({
  pluginsDir: config.pluginsDir,
  bundledPluginsDir: join(import.meta.dir, "plugins/bundled"),
  repos: () =>
    listRepos(config.repoRoot).map((r) => {
      const cfg = store.getRepoConfig(r.path);
      return {
        path: r.path,
        name: r.name,
        slug: resolveForge(r.path)?.slug ?? undefined,
        autoLabel: cfg.autoLabel,
        lightweight: cfg.repoMode === "lightweight",
      };
    }),
  store,
  events,
  issues: { repoRoot: config.repoRoot, resolveForge },
  forge: { repoRoot: config.repoRoot, resolveForge },
  // ctx.judge (#2541): thunks — the judge client and its ledger are declared further down.
  judge: {
    judge: () => armedJudge(),
    spend: () => judgeSpend,
    warn: (message, err) => console.warn(message, err),
  },
  runAgent: (pluginId, opts): Promise<unknown> => pluginAgents.run(pluginId, opts),
  // ctx.schedule ticks pause while herdr is mid-update, like every core periodic loop.
  maintenanceActive: () => maintenance.active,
  secretsPath: config.pluginSecretsPath,
});

/** Pre-accept Claude Code's workspace-trust dialog for a reviewer-style spawn's cwd (#2112). Each
 *  aux role runs in a fresh detached worktree, so without this Claude asks "do you trust this
 *  folder?" on a pane no one is watching and the role hangs to its timeout. `spawn-membrane`
 *  resolves which config file the spawn will actually read and passes it as `cfg`. NOT wired for
 *  SessionService: an operator-facing session pane can answer the dialog, and does not raise it. */
const trustAuxDir = (dir: string, cfg: string) => ensureRepoRootTrusted(cfg, dir);

// Usage-aware model downgrade: the cheap model to force on a spawn when live usage has crossed the
// downgrade threshold, or null (leave the configured model). Hoisted so both the main-session path
// (service.usageDowngrade) and the role path (roleEnv) share one definition; reads usageLimits
// (declared below) + live config at call time, never at module load.
function usageDowngradeModel(): string | null {
  if (!config.usageDowngradeEnabled) return null;
  const lim = usageLimits.limits(Date.now());
  if (
    !shouldDowngrade({
      enabled: config.usageDowngradeEnabled,
      downgradePct: config.usageDowngradePct,
      session5hPct: lim.session5h?.pct ?? 0,
      weekPct: lim.week?.pct ?? 0,
    })
  )
    return null;
  return drainSpawnModel(config.usageDowngradeModel);
}

// Resolve a per-role spawn ENVIRONMENT (CLI + model) from its persisted cli/model pair, then fold
// in the usage-downgrade so role agents are covered too (they bypass service.create/pushModelFlag).
// The downgrade target is a Claude model setting, so it only overrides a Claude-resolved role.
function roleEnv(cli: string, model: string, effort: string): RoleEnvironment {
  const globalModelSetting =
    config.defaultAgentProvider === "codex" ? config.defaultCodexModel : config.defaultModel;
  // resolveRoleEnvWithAuth reads the live Codex auth mode per spawn (auth can change at runtime) and
  // clamps a ChatGPT-account-incompatible codex model to the account default before it can be spawned.
  const env = resolveRoleEnvWithAuth(
    {
      roleCli: cli,
      roleModel: model,
      globalProvider: config.defaultAgentProvider,
      globalModelSetting,
      roleEffort: effort,
    },
    readCodexAuthMode,
  );
  // Observability: the clamp is otherwise silent. Warn exactly when it dropped a pinned codex model.
  if (
    env.provider === "codex" &&
    env.model === null &&
    CHATGPT_INCOMPATIBLE_CODEX_MODELS.has(model)
  )
    console.warn(
      `[role-env] codex model "${model}" unsupported by ChatGPT-account auth — using account default`,
    );
  const dg = usageDowngradeModel();
  if (dg !== null && env.provider === "claude")
    return { provider: "claude", model: dg, effort: env.effort };
  return env;
}

config.codexResetAutoEnabled = store.getSetting("codexResetAutoEnabled") === "true";
const codexAccount = new CodexAccountClient();
// Shared Browser (ADR 0001): per-repo Chromium launched on demand; stopped sync on exit below.
const sharedBrowser = new SharedBrowserManager({
  profileRoot: config.browserProfileRoot,
  chromiumBin: config.chromiumBin,
});
// Login Requests (#2882): an agent's ask for a Handoff Login, held until the operator answers.
const loginRequests = new LoginRequestService({ events });
// Other repos a sandboxed session may read: the project's list plus the session's own grants.
const sharedRepoSync = new SharedRepoSync({
  source: agentGhAppTokenFromEnv,
  ownRepo: async (repoPath) => {
    const own = await githubOriginRepo(repoPath);
    return own && sharedRepoSlug(own);
  },
  // `sharedRepoRequests` is declared below; syncs only run once sessions do, long after init.
  onReady: (sessionId, repos) => sharedRepoRequests.settleReady(sessionId, repos),
  onRemoved: (sessionId, repos) => sharedRepoRequests.dropGranted(sessionId, repos),
  entries: ({ sessionId, repoPath }, own) => {
    const configured = store.getRepoConfig(repoPath).sharedRepos ?? [];
    // `create_issues` grants give no read access: Shepherd creates those issues itself.
    const granted = (store.get(sessionId)?.sharedRepoGrants ?? [])
      .filter((g) => g.access === "read")
      .map((g) => g.repo);
    return effectiveSharedRepos(own, configured, granted);
  },
});
// #4758: git credentials for Entire repos; idle without an `entire` entry in forges.json.
const entireGitAuth = new EntireGitAuth({
  dir: entireGitDir(config.dbPath),
  forges: config.forges,
});
void entireGitAuth
  .start()
  .catch((err: unknown) => console.warn("[entire] git credentials unavailable:", err));
// #4763: Settings → Workspace → Entire. Edits forges.json; `config.forges` stays as loaded.
const entireConnection = new EntireConnection({
  forgesPath: config.forgesPath,
  running: config.forges,
  gitDir: entireGitAuth.dir,
  forget: (host) => entireGitAuth.forget(host),
});

// #4119: opt-in gh permission grants. The refresher mints each live membrane's App token widened
// by that session's grants; the grant service shares the same token source (minter + caches).
const ghHostsRefresher = new GhHostsRefresher({
  sharedRepos: sharedRepoSync,
  grants: (id) => store.get(id)?.ghGrants?.map((g) => g.permission) ?? [],
});
// `service` is declared below; the steers only run on an operator answer, long after init.
const ghPermissionRequests = new GhPermissionRequestService({
  events,
  steer: (id: string, text: string): Promise<boolean> =>
    service.reply(id, text, { automatic: true }),
});
const resyncSharedRepos = async (repoPath: string): Promise<void> => {
  const sessions = store.list({ activeOnly: true }).filter((s) => s.repoPath === repoPath);
  await Promise.all(sessions.map((s) => ghHostsRefresher.refreshNow(s.id)));
};
const sharedRepoSteer = (id: string, text: string): Promise<boolean> =>
  service.reply(id, text, { automatic: true });
const sharedRepoRequests = new SharedRepoRequestService({ events, steer: sharedRepoSteer });
const sharedRepoGrants = new SharedRepoGrantService({
  store,
  events,
  requests: sharedRepoRequests,
  source: agentGhAppTokenFromEnv,
  sync: sharedRepoSync,
  refresher: ghHostsRefresher,
  appModeConfigured: () => agentGhAppConfigured(),
  isClosing: (id): boolean => service.isClosing(id),
  addToProject: async (repoPath, repo) => {
    const current = store.getLocalRepoConfig(repoPath).sharedRepos ?? [];
    if (current.some((r) => sameRepo(r, repo))) return null;
    if (current.length >= MAX_SHARED_REPOS)
      return `The project already shares ${MAX_SHARED_REPOS} repositories, the maximum.`;
    store.addSharedRepo(repoPath, repo);
    void resyncSharedRepos(repoPath);
    return null;
  },
  steer: sharedRepoSteer,
});
// #4260: membrane spawns bind a synced mirror of the OAuth credential instead of the host file,
// whose inode host Claude replaces on every refresh. Boot resumes syncing mirrors live sandboxes
// still bind; every wrapped spawn creates/syncs its claudeDir's mirror before bwrap starts.
const credentialMirror = new CredentialMirror();
void credentialMirror.start();
const prepareMembraneState = async (i: MembraneStateInputs): Promise<string | null> => {
  await credentialMirror.ensure(i.claudeDir); // never throws; no mirror ⇒ host-file bind
  return prepareMembraneClaudeState(i);
};
const ghGrants = new GhGrantService({
  store,
  events,
  requests: ghPermissionRequests,
  source: agentGhAppTokenFromEnv,
  refresher: ghHostsRefresher,
  appModeConfigured: () => agentGhAppConfigured(),
  steer: (id: string, text: string): Promise<boolean> =>
    service.reply(id, text, { automatic: true }),
});
// Action Requests (audit F08): the assistant's `ask` actions, held until the operator approves.
const actionRequests = new ActionRequestService({ events });
// Browser Attach token signer. A broken key file disables Browser Attach (no env injected, every
// attach refused) instead of failing boot — regenerating it would revoke live agents' URLs.
const browserToken = await loadOrCreateBrowserBrokerKey(config.browserBrokerKeyPath).then(
  (key) => new BrowserTokenSigner(key),
  (err: unknown) => {
    console.error("[shared-browser] broker key unavailable; Browser Attach disabled:", err);
    return undefined;
  },
);
// Operator Assistant ingress key (audit F08). A broken key file leaves the assistant without its
// tools (the ingress refuses every keyless call) instead of failing boot.
const assistantIngress = await loadOrCreateBrowserBrokerKey(config.assistantIngressKeyPath).then(
  (key) => new BrowserTokenSigner(key),
  (err: unknown) => {
    console.error("[operator-assistant] ingress key unavailable; assistant tools refused:", err);
    return undefined;
  },
);
const codexReset = new CodexResetCoordinator({
  store,
  enabled: () => config.codexResetAutoEnabled,
  client: {
    readLimits: () => {
      if (readCodexAuthMode() !== "chatgpt")
        return Promise.reject(new Error("ChatGPT sign-in required"));
      return codexAccount.readLimits();
    },
    consumeReset: (request) => {
      if (readCodexAuthMode() !== "chatgpt")
        return Promise.reject(new Error("ChatGPT sign-in required"));
      return codexAccount.consumeReset(request);
    },
  },
});
const codexCapacity = new CodexCapacityGate({
  store,
  reset: codexReset,
  onPlanReleaseChanged: attentionChanged,
});
const codexReady = async (taskId?: string): Promise<boolean> => {
  if (readCodexAuthMode() === "apikey")
    return !taskId || !store.getSetting(`codexHeldAccount:${taskId}`);
  return heldCodexCapacity(store, codexReset, taskId);
};
const capacityCheck: CapacityCheck = (intent) =>
  readCodexAuthMode() === "apikey" ? Promise.resolve(true) : codexCapacity.admit(intent);
const sessionCapacity = (owner: CapacityIntent["owner"], s: Session) =>
  capacityCheck({
    owner,
    key: `${owner}:${s.id}`,
    target: s.id,
    provider: s.agentProvider ?? "claude",
    model: s.model,
  });

const capacityRollouts = createCodexRolloutResolver();
const capacityInterrupted: CapacityInterruptionCheck = async (intent, worktreePath, trackingId) => {
  if (intent.provider !== "codex" || readCodexAuthMode() === "apikey") return false;
  try {
    const hit = capacityRollouts.resolve(
      { trackingId, worktreePath, source: "exec" },
      { bypassBackoff: true },
    );
    if (!hit || !codexCapacityInterrupted(readTranscriptTail(hit.path))) return false;
    await codexReset.refresh();
    codexCapacity.defer(intent);
    return true;
  } finally {
    capacityRollouts.reset(trackingId);
  }
};

// Per-repo agent secrets (#4122): loaded once, before anything can spawn a task agent (load also
// registers the values with the redaction set).
const agentSecrets = new AgentSecretStore(config.agentSecretsPath);
await agentSecrets.load();

// On-demand Postgres (#4232): one shared, Shepherd-managed container; idle unless asked for.
// State lives beside this instance's DB, and a non-default state dir gets its own container, so two
// instances on one host never reconcile each other's clones.
const postgresRoot = dirname(config.dbPath);
const postgres = new PostgresService({
  store,
  stateDir: join(postgresRoot, "postgres"),
  names: postgresInstanceNames(postgresRoot, join(homedir(), ".shepherd")),
  // #4240: the card menu's promote item follows the session's database.
  onLease: (id, postgresDb) => events.emit(POSTGRES_SESSION_EVENT, { id, postgresDb }),
});

const assistantView = new AssistantViewRegistry();
// Git admin dir records of isolated worktrees: beside the db, in no membrane.
// Before anything spawns, so every spawn waits for the result.
startHostAdbGuard();
// Beside the DB, so a second instance never sweeps this one's sessions.
const androidState: AndroidState = new AndroidState({
  root: join(dirname(config.dbPath), "android"),
  status: (id) => androidSessionStatus(store.get(id), service.isRestoring(id)),
  reservedPorts: hostAdbPorts(),
});
const gradleRoCache = () => seededGradleCache(join(dirname(config.dbPath), "gradle-ro-cache"));
const worktreeAdmin = new WorktreeAdmin({ dir: join(dirname(config.dbPath), "worktree-admin") });
const service = new SessionService({
  worktreeAdmin,
  probeCodexFamily: async (context, family, configOnly) => {
    const client = new CodexAccountClient({
      spawn: () =>
        spawn(context.binary, [...context.configArgs, "app-server", "--stdio"], {
          cwd: context.cwd,
          env: context.env,
          stdio: "pipe",
        }),
    });
    try {
      return configOnly
        ? { fingerprint: await client.readFamilyConfig(context.cwd, family) }
        : await client.readLatestModel(context.cwd, family);
    } finally {
      client.close();
    }
  },
  probeCodexFast: async (binary, target) => {
    const client = new CodexAccountClient({
      spawn: () =>
        spawn(binary, [...(target.configArgs ?? []), "app-server", "--stdio"], {
          cwd: target.cwd,
          env: target.env,
          stdio: "pipe",
        }),
    });
    try {
      return await client.readFastTier(target);
    } finally {
      client.close();
    }
  },
  capacity: (s) => (s.agentProvider !== "codex" ? Promise.resolve(true) : codexReady()),
  store,
  prepareMembraneState,
  // #4329: pre-trust exactly the `--add-dir` agent-skills dir (never the install repo root).
  trustAgentSkillsDir: ensureRepoRootTrusted,
  prepareMembraneMiseConfig,
  prepareMembraneGhHosts,
  ghHostsRefresh: ghHostsRefresher,
  ghGrants,
  sharedRepoGrants,
  prepareSharedRepos: (t) =>
    agentGhAppConfigured() ? sharedRepoSync.prepare(t) : Promise.resolve(null),
  entireGitPathsFor: (repoPath) => {
    const forge = resolveForge(repoPath);
    return forge instanceof EntireForge ? entireGitAuth.sandboxPaths(forge.originHost) : [];
  },
  agentSecrets,
  postgres,
  prepareScratchpadBind: sandboxScratchpadBind,
  resolveMembraneGhBin: () => resolveMembraneGhBin(),
  android: { state: androidState, toolchain: () => resolveAndroidToolchain(), gradleRoCache },
  readCodexAuthMode,
  worktree,
  herdr,
  resolveForge,
  // App-mode agents author issues/comments as the App's bot user (#4305): trusted by id.
  agentAppBotUserId: () => agentGhAppTokenFromEnv.botUserId(),
  // Plugin onSpawn hooks fire from prepareSpawn (create + resume); no-op until loadAll.
  runSpawnHooks: (d) => pluginRegistry.runSpawnHooks(d),
  agentIngressPort: () => agentIngressState.port,
  browserToken,
  assistantIngress,
  assistantRuntimeBlocked: async () => {
    const blocks = assistantRuntimeBlocks({
      checks: (await diagnostics.current(Date.now())).checks,
      limits: usageLimits.limits(Date.now()),
      settings: config.assistantRuntime,
      now: Date.now(),
      codexAuthMode: readCodexAuthMode(),
    });
    if (!blocks.codex && !(await codexAssistantSupported())) blocks.codex = "runtime_unsupported";
    return blocks;
  },
  assistantHasApproval: (id) => !!actionRequests.snapshot()[id],
  assistantViewContext: (id) =>
    renderAssistantView(assistantView.get(id) ?? null, (sid) => store.get(sid)),
  // Usage-aware model downgrade (#825 companion): once live usage crosses the (lower) downgrade
  // threshold, every spawn that flows through pushModelFlag — Claude main task agents (here) and the
  // role agents (via roleEnv) — runs on the cheap usageDowngradeModel instead of its configured
  // model, so work keeps flowing before the higher hold threshold pauses it. Codex main sessions
  // build their own argv and bypass pushModelFlag, so they are not downgraded. See pushModelFlag in
  // service.ts + roleEnv below.
  usageDowngrade: () => usageDowngradeModel(),
  mythosAvailable: accountMythosAvailable,
  detectEgressHostLoopback,
  namer: generateName,
  refineName: config.llmNaming
    ? ({ taskText, label }) => {
        const env = roleEnv(config.namerCli, config.namerModel, config.namerEffort);
        return llmName(
          taskText,
          { herdr, provider: env.provider, model: env.model, effort: env.effort },
          label,
        );
      }
    : undefined,
  events,
  reaper,
  // #1144: reap what the agent left burning, for the ids just archived. Defined below.
  reapRunaway: (ids) => sweepRunawayOrphans(ids),
  // #4039: stop the archived session's agent scope (and any whose agent is gone).
  stopAgentScopes: (id) => sweepAgentScopes(id),
  preview: previewService,
  // Fast-poll a queue member to surface its merge promptly when the train session
  // archives before the 120s PR sweep credits it (the merge-train completion race).
  // prPoller is defined below; this closure is only invoked at runtime, after init.
  refreshPr: (id) => prPoller.pollSession(id),
  // Live PR snapshot for server-derived merge-train participant marking; lazy (prPoller
  // defined below). reconcileTrainMarks reads this to mark sessions whose PR is open.
  prSnapshot: (): Record<string, import("./forge/types").GitState> => prPoller.snapshot(),
  prHead: (id): string | null => prPoller.get(id)?.headSha ?? null,
  egressWatcher,
  netnsDevForward,
  // Best-effort pre-teardown recap: generate a durable recap while the worktree still
  // exists (the generator reads it to build its prompt). Bounded + swallowed inside
  // archive() so it can never block teardown / the merge train.
  beforeArchive: (s, reason) => {
    codexCapacity.forget(s.id);
    capacityRollouts.reset(s.id);
    store.setSetting(`codexCapacityResume:${s.id}`, "");
    // A scheduled no-op run's paper trail is its run-history summary (#3469): no recap spawn.
    const recap = reason === "noop" ? null : recapService.considerForArchive(s);
    const report =
      s.research && s.isolated && !store.getResearchResultState(s.id)?.url
        ? prPoller.pollNow(s.id, { forceResearchReport: true })
        : null;
    return Promise.allSettled([recap, report, snapshotSessionUsage(s, store)]).then(() => {});
  },
});
// A live assistant spawned by an older build re-reads this file mid-session: bring its rules up to
// date before any of its tool calls reach this server.
service.syncOperatorAssistantPermissions();

// Minted machine bearer tokens (#2082). Constructed here so its hot-path hash map is seeded from
// SQLite BEFORE the first request reaches checkAuth, and so the auth gate and the management
// routes share one instance — a revocation through the routes must invalidate the gate's map.
const accessTokenSvc = new AccessTokenService(store);
// Connected machines (#2759): the periodic probe is a background subsystem, so it waits for the
// first-run gate like the others. No machine connected ⇒ every round is a no-op without a request.
const remoteInstances = new RemoteInstanceService({ store });
deferredStarts.push(() => remoteInstances.start());
const repoLeitrechner = new RepoLeitrechnerService({
  config: (repo) => store.getRepoConfig(repo),
  self: () => instanceIdentity(store),
  remote: (id) => remoteInstances.get(id),
  emit: (repoPath, leitrechnerStatus) =>
    events.emit("repo:leitrechner", { repoPath, leitrechnerStatus }),
});
// Deep modules for the repo-config route seam (#1092). A singleton so every
// route + every background onChange below emit through the SAME instance; the server's
// total accessors return these when injected via appDeps.
const repoConfigSvc = new RepoConfigService(store, undefined, repoLeitrechner, (dir) =>
  resolveForge(dir),
);
remoteInstances.onChange(() => {
  for (const repo of listRepos(config.repoRoot)) repoLeitrechner.publish(repo.path);
});
// Their sessions (#2762) follow each machine's probe: a connected probe opens (or re-snapshots) the
// mirror, anything else marks its sessions disconnected. Held apart from `store`, never on `events`.
// One of them may be this Shepherd's settings source (#3967): its steers and repo emojis are used
// instead of this Shepherd's own, read and written through to it; its live edits arrive through
// its mirror socket below.
const settingsSource = new SettingsSourceService({
  store,
  instances: remoteInstances,
  emit: (event, data) => events.emit(event, data),
  localRepos: () => localRepoIndex(config.repoRoot, resolveForge),
  localSteers: () => loadSteers(store, config.standardCommand),
  localIcons: () => loadIcons(store),
});
// Each mirror names this Shepherd to its machine, which lists who mirrors it (#3056).
const remoteSessions = new RemoteSessionMirror({
  store,
  instances: remoteInstances,
  self: () => instanceIdentity(store),
  onMachineEvent: (instanceId, event) => settingsSource.onMachineEvent(instanceId, event),
});
remoteInstances.onChange((instanceId) => remoteSessions.sync(instanceId));
// Their self-updates: the update window lists every machine behind its branch beside this one.
// Sent only when the list changes, so a probe round that found nothing new wakes no client.
let machineUpdates = "";
remoteInstances.onChange(() => {
  const machines = remoteInstances.updates();
  const next = JSON.stringify(machines);
  if (next === machineUpdates) return;
  machineUpdates = next;
  events.emit("remote:updates", { machines });
});
// Tasks sent to them (#2763). A dispatch whose start is unknown (#2774) is reconciled after every
// probe that finds its machine connected — on reconnect, after this restart, and each round; a task
// waiting for its machine (#2775) is sent then, and one held there is followed up. `here` is this
// Shepherd as the machine choice sees it: what a waiting task could run on instead.
const remoteDispatch = startRemoteDispatcher({
  store,
  instances: remoteInstances,
  events,
  here: () => localMachine(instanceIdentity(store), capabilities.report()),
});
// Verified capabilities (#2770): local probes only (no outbound connection), every 5 minutes once
// the first-run gate opens. GET /api/instance serves the result; creates with requirements re-probe.
const capabilities = new CapabilityService();
deferredStarts.push(() => capabilities.start());

// Build-queue reconciliation nudge: settled-idle backstop to the forward-fill cascade in
// store.setBuildStepStatus. Steers a drifted, settled-idle session to post its progress.
const buildQueueReminder = new BuildQueueReminderService({
  store,
  steer: async (id, text) => {
    const s = store.get(id);
    return (
      !!s &&
      (await sessionCapacity("buildQueue", s)) &&
      (await service.reply(id, text, { automatic: true }))
    );
  },
});

// Restart a repo's live Claude sessions, once each is settled, when its claude.ai-connector switch
// no longer matches what they were spawned with, or they lack the current ingress key (#3341).
// Kicked by the repo-config PUT; the 15s tick below covers sessions still mid-turn at that moment
// and a mismatch left over from before a restart.
const connectorRestart = new ConnectorRestartService({
  store,
  livenessOf: (id) => poller.livenessOf(id),
  // #3341: also restart sessions spawned without the current ingress key (e.g. across a deploy).
  ingressStale: (s) => service.ingressStale(s),
  resume: (id) => service.resume(id, { force: true, automatic: true }),
});

const accountIndex = new AccountUsageIndex();
const usageRollup = new SessionUsageRollup();
const usageLimits = new UsageLimitsService(
  accountIndex,
  store,
  new HerdrUsageProbe(herdr),
  store,
  store,
  [new CodexUsageProvider(undefined, undefined, () => codexReset.snapshot())],
);

const schedulePause = new SchedulePauseService({
  store,
  limits: () => usageLimits.limits(Date.now()),
  stop: (id, text, since) => service.usagePauseSteer(id, text, since, "stop"),
  resume: (id, text, since) => service.usagePauseSteer(id, text, since, "resume"),
  isBackgroundBusy: (id) => poller.isBackgroundBusy(id),
  events,
});
events.subscribe((event, data) => {
  if (event === "usage:limits")
    void schedulePause.tick().catch((err) => console.warn("[schedule-pause] tick:", err));
  else if (event === "session:halt") {
    const { id, haltReason } = data as { id: string; haltReason: string | null };
    schedulePause.onHalt(id, haltReason);
  }
});
deferredStarts.push(() => {
  void schedulePause.tick().catch((err) => console.warn("[schedule-pause] startup:", err));
});

deferredStarts.push(() => {
  void reconcile(store, herdr);
});

// Reconcile orphaned per-session egress temp dirs (config + dns.log) from sessions
// whose teardown removal was missed across a crash/restart. Live sessions' dirs are
// preserved. Best-effort — never throws.
deferredStarts.push(() => {
  try {
    service.sweepEgressTmp();
  } catch (err) {
    console.warn("[egress] startup temp-dir sweep failed:", err);
  }
});

// Android SDK switch: state of archived sessions, and AVDs of ones whose membrane ended.
const sweepAndroidState = () =>
  void androidState
    .sweep()
    .catch((err: unknown) => console.warn("[android] sweep removed nothing or not all:", err));
deferredStarts.push(() => {
  sweepAndroidState();
  setInterval(sweepAndroidState, ANDROID_SWEEP_INTERVAL_MS);
});

// Remove per-repo agent secret dirs of sessions that no longer exist or are archived (a teardown
// removal missed across a crash/restart). Best-effort, async.
deferredStarts.push(() => {
  // Checked per dir at sweep time (not a snapshot). A create still in prepareSpawn has a dir but no
  // row yet — sweepOrphanSecretDirs' mtime grace period keeps it.
  const live = (id: string) => {
    const s = store.get(id);
    return !!s && s.status !== "archived";
  };
  sweepOrphanSecretDirs(config.agentSpawnDir, live).catch((err: unknown) =>
    console.warn("[agent-secrets] startup secret-dir sweep failed:", err),
  );
  // #4238: the preview launch's Postgres env dirs, same keep rule.
  sweepOrphanSecretDirs(join(config.agentSpawnDir, "preview"), live).catch((err: unknown) =>
    console.warn("[agent-secrets] startup preview secret-dir sweep failed:", err),
  );
});

// GitHub App mode: resume the gh token refresh of membranes that outlived the restart (after the
// sweep above, so only live sessions' state remains). Best-effort.
deferredStarts.push(() => {
  try {
    service.resumeGhHostsRefresh();
  } catch (err) {
    console.warn("[sandbox] startup gh token refresh resume failed:", err);
  }
});

// Ensure the disk-backed compile-cache dir exists so spawns can point NODE_COMPILE_CACHE
// at it (keeps the V8 compile cache off the /tmp tmpfs).
try {
  mkdirSync(compileCacheDir(), { recursive: true });
} catch (err) {
  console.warn("[tmp-sweep] could not create compile-cache dir:", err);
}

// Point spawned (trusted) agents at a disk-backed TMPDIR (#1875), and mirror it into the server's
// OWN env so claudeTmpRoot() — and thus every scratch/sweep consumer — follows the agents to disk.
// We set CLAUDE_CODE_TMPDIR (NOT TMPDIR) so os.tmpdir() is untouched and readTmpInodeUsePct() keeps
// monitoring the real tmpfs. The value carries the claude-$uid suffix (claudeTmpRoot() treats
// CLAUDE_CODE_TMPDIR as the FINAL root); the spawn shim strips it from agents (env -u) so they
// re-derive the SAME root from TMPDIR without double-suffixing. Runs before any spawn or scratchpad
// read. Null = disabled (SHEPHERD_AGENT_TMPDIR="") → tmpfs rollback, leave the env untouched.
const agentTmp = agentTmpDir();
const agentClaudeRoot = agentClaudeTmpRoot();
if (agentTmp && agentClaudeRoot) {
  try {
    mkdirSync(agentTmp, { recursive: true, mode: 0o700 });
  } catch (err) {
    console.warn("[tmp-sweep] could not create agent tmp dir:", err);
  }
  process.env.CLAUDE_CODE_TMPDIR = agentClaudeRoot;
}

// Transient helpers (namer, autopilot classifier, verify-key, …) spawn in fresh mkdtemp dirs under
// agentTmpDir() and would otherwise wedge on Claude's trust dialog. Seeded every boot so a reset
// `.claude.json` heals on the next restart. Fire-and-forget: a failed seed must not block boot.
void ensureHelperTmpRootTrusted(claudeConfigPath(process.env.HOME ?? "", config.claudeDir))
  .then((seeded) => {
    if (!seeded)
      console.warn("[trust] helper tmp root not trusted (agent tmpdir disabled or not private)");
  })
  .catch((err) => console.warn("[trust] could not seed helper tmp root trust:", err));

/**
 * Reader for the ids of every Claude session that may be running: those registered by running Claude
 * processes plus Shepherd's active sessions (a sandboxed one can't register on the host). `null` when
 * unknown. The sweep calls it before every removal, so the synchronous process scan behind the
 * config dirs is reused for 10 s; the registries themselves are read each time.
 */
function liveSessionIdReader(): () => Promise<string[] | null> {
  let configDirs: string[] | null = null;
  let scannedAt = -Infinity;
  return async () => {
    if (Date.now() - scannedAt > 10_000) {
      configDirs = liveClaudeConfigDirs();
      scannedAt = Date.now();
    }
    if (configDirs === null) return null;
    const registered = await readLiveClaudeSessionIds([
      ...new Set([config.claudeDir, ...configDirs]),
    ]);
    if (registered === null) return null;
    const active = store.list({ activeOnly: true }).map((s) => s.claudeSessionId);
    return [...registered, ...active.filter(Boolean)];
  };
}

// Inode-guard sweep: drops the compile cache + stale scratch once /tmp inode pressure
// crosses the threshold. Also unconditionally reaps stale fallow caches and prunes
// orphaned git worktree records. Fire-and-forget — none of these ever reject;
// runDailySweep is synchronous, so the daily caller must not await them either.
const fireTmpSweep = (phase: "boot" | "daily") => {
  void sweepClaudeTmp()
    .then((r) => {
      if (r.swept)
        console.warn(
          `[tmp-sweep] ${phase}: ${r.reason}, removed ${r.removed} entr${r.removed === 1 ? "y" : "ies"}`,
        );
    })
    .catch((err) => console.warn(`[tmp-sweep] ${phase} sweep failed:`, err));

  void reapFallowCaches()
    .then(({ removed }) =>
      pruneRepoWorktrees(listRepos(config.repoRoot).map((r) => r.path)).then(
        ({ pruned, failed }) => {
          console.warn(
            `[tmp-sweep] ${phase}: fallow reap removed ${removed}, worktree prune ran on ${pruned} repo(s)${failed ? `, failed ${failed}` : ""}`,
          );
        },
      ),
    )
    .catch((err) => console.warn(`[tmp-sweep] ${phase} fallow/prune failed:`, err));

  // Safety net for #1133: reap detached PPID-1 orphans (leaked `yes`/load-gen busy-loops)
  // whose cwd is an already-deleted shepherd worktree — leaks the teardown sweep missed
  // (pre-fix, or a removal path that didn't run it). Deferred off the synchronous boot
  // path; never throws onto the loop.
  void Promise.resolve()
    .then(() => {
      const { reaped } = reapDeletedWorktreeOrphans();
      if (reaped > 0)
        console.warn(`[tmp-sweep] ${phase}: reaped ${reaped} deleted-worktree orphan(s)`);
    })
    .catch((err) => console.warn(`[tmp-sweep] ${phase} orphan reap failed:`, err));

  // #1874/#1880: reap abandoned agent worktrees under /tmp, THEN partially reclaim the forked
  // pnpm store they pinned. Order is load-bearing — reaping a truly-abandoned worktree drops the
  // store files it linked from nlink=2 to nlink=1, making them reclaimable by the store pass.
  // Partial reclaim (#1880) frees the nlink=1 fraction regardless of `retained`: a surviving
  // worktree's still-linked (nlink>1) content is kept, not a blocker. A single microtask-
  // deferred liveProcCwds() snapshot keeps that synchronous /proc scan off the event loop and
  // out of the all-async tmp-sweep module.
  void Promise.resolve()
    .then(async () => {
      // Refresh the probe snapshot so liveProcCwds() reflects request-time state
      // (darwin; no-op otherwise) before its FAIL-OPEN consumer reads it.
      await reaper.refresh({ force: true });
      const cwds = liveProcCwds();
      // `null` = live cwds unknown (darwin, stale/none cell). reapAbandonedWorktrees'
      // live-cwd guard is FAIL-OPEN — an empty array refuses nothing — so on unknown
      // data we SKIP the worktree reap entirely and only run the store reclaim
      // (which does not depend on cwds).
      let reapLine = "worktree reap skipped (live cwds unknown)";
      if (cwds !== null) {
        const liveWorktreePaths = store
          .list({ activeOnly: true })
          .map((s) => s.worktreePath)
          .filter(Boolean);
        const reap = await reapAbandonedWorktrees({
          repoPaths: listRepos(config.repoRoot).map((r) => r.path),
          liveWorktreePaths,
          liveCwds: cwds,
        });
        reapLine = `worktree reap removed ${reap.reaped} (retained ${reap.retained})`;
      }
      const storeResult = await reclaimForkedPnpmStore({});
      console.warn(
        `[tmp-sweep] ${phase}: ${reapLine}, ` +
          `pnpm store freed ${storeResult.freedFiles} file(s)/${storeResult.freedDirs} dir(s) ` +
          `(${storeResult.reason})`,
      );

      // #2304: reconcile scratch orphaned under the claude tmp roots by teardowns that never ran
      // (crash/restart, pre-fix removal paths, retired helper prefixes). Reuses the `cwds`
      // snapshot and live-session set already gathered above rather than re-scanning /proc.
      // `cwds === null` (live cwds unknown) is forwarded verbatim: the helper half is then
      // SKIPPED, matching the fail-closed stance of the worktree reap right above.
      const scratch = await sweepOrphanedScratch({
        worktreesRoots: listRepos(config.repoRoot).map((r) =>
          join(dirname(r.path), ".shepherd-worktrees"),
        ),
        liveWorktreePaths: store
          .list({ activeOnly: true })
          .map((s) => s.worktreePath)
          .filter(Boolean),
        liveCwds: cwds,
        liveSessionIds: liveSessionIdReader(),
      });
      console.warn(
        `[tmp-sweep] ${phase}: scratch reconcile removed ${scratch.worktrees} worktree ` +
          `scratch dir(s), ${scratch.helpers} helper scratch dir(s), ` +
          `${scratch.helperCwds} helper cwd(s), ${scratch.shorts} short scratch dir(s)` +
          `${scratch.helpersSkipped ? " (helper halves skipped: live cwds unknown)" : ""}` +
          `${scratch.shortsSkipped ? " (short scratch skipped: running sessions unknown)" : ""}`,
      );
    })
    .catch((err) => console.warn(`[tmp-sweep] ${phase} worktree/store reclaim failed:`, err));
};

deferredStarts.push(() => {
  fireTmpSweep("boot");
});

/**
 * #1144: SIGKILL processes an agent left burning a core after its session was archived.
 *
 * Attribution is by ENV MARKER, not cwd: every agent spawn carries SHEPHERD_SESSION_ID, every
 * descendant inherits it, and /proc/<pid>/environ survives `cd`, backgrounding, PID-1 reparenting
 * and worktree deletion. So this catches the two leaks #1143's cwd sweeps structurally cannot —
 * an orphan that chdir'd out of the worktree, and a NON-isolated session's orphan (whose "worktree"
 * IS the shared repo root, which we must never sweep by cwd). An operator's own hot processes never
 * carry the marker, so they can never be candidates.
 *
 * Runs at teardown (via SessionService.reapRunaway), on boot, and hourly as the safety net for a
 * leak that was still under the age floor when its session was archived.
 */
const sweepRunawayOrphans = (ids?: Set<string>) => {
  if (maintenance.active) return; // a sync /proc sweep must not run mid-update
  try {
    const { reaped, observed, killed } = reapMarkedOrphans({
      ids,
      mode: config.reapRunaway,
      minCpu: config.reapRunawayMinCpu,
      minAgeS: config.reapRunawayMinAgeS,
      // MUST throw rather than report "absent" if the store is ever unreadable: "absent" is a
      // positive claim that no such session exists HERE (which is how a second Shepherd instance's
      // live sessions are spared), so a failed read must never be mistaken for one.
      sessionStatus: (id) => {
        const s = store.get(id);
        if (!s) return "absent";
        return s.status === "archived" ? "archived" : "live";
      },
    });
    // Log per candidate from what ACTUALLY happened, never from `observed` alone: an armed sweep
    // can still skip a kill (pid recycled between scan and kill, or the process already exited),
    // and claiming "killed" for those would contradict the `reaped` total below.
    const killedPids = new Set(killed.map((c) => c.pid));
    for (const c of observed) {
      const verb =
        config.reapRunaway !== "armed"
          ? "would kill"
          : killedPids.has(c.pid)
            ? "killed"
            : "skipped";
      const pct = Math.round(c.cpuFraction * 100);
      const mins = Math.round(c.ageSeconds / 60);
      console.warn(
        `[reap-runaway] ${verb} pid ${c.pid} (${c.comm}) session=${c.sessionId} ` +
          `cpu=${pct}% age=${mins}m ppid=${c.ppid} cwd=${c.cwd}`,
      );
    }
    if (reaped > 0) console.warn(`[reap-runaway] reaped ${reaped} runaway orphan(s)`);
  } catch (err) {
    console.warn("[reap-runaway] sweep failed:", err);
  }
};

/**
 * #4039: stop agent scopes whose agent (the scope's main process) is gone — with `sessionId`, also
 * that session's live ones. herdr's ExecStopPost stops the slice only when herdr stops, so without
 * this an ended agent's dev servers and browsers live on in its scope. Runs at archive, on boot and
 * hourly. Never rejects.
 */
const sweepAgentScopes = async (sessionId?: string): Promise<void> => {
  if (maintenance.active) return;
  const stopped = await stopAgentScopes({ sessionId });
  if (stopped.length > 0)
    console.warn(
      `[agent-scope] stopping ${stopped.length} scope(s)${sessionId ? ` for ${sessionId}` : ""}: ${stopped.join(" ")}`,
    );
};

deferredStarts.push(() => {
  // Shared Browser orphans: Chromium a crashed/SIGKILLed server left on one of our profiles.
  void reapOrphanBrowsers(config.browserProfileRoot)
    .then((n) => {
      if (n > 0) console.warn(`[shared-browser] reaped ${n} orphaned browser(s)`);
    })
    .catch((err) => console.warn("[shared-browser] orphan reap failed:", err));
  // Deferred off the synchronous boot path (same as the #1133 orphan reap above): the sweep is a
  // host-wide /proc enumeration — a readdir plus a comm + stat read per pid, and an fd-table walk
  // for every hot, old survivor — and it runs on Bun's single loop. Nothing about it is urgent at
  // boot (it is the safety net; teardown already swept these), so it must not sit inline ahead of
  // the server accepting connections.
  void Promise.resolve()
    .then(() => sweepRunawayOrphans())
    .catch((err) => console.warn("[reap-runaway] boot sweep failed:", err));
  setInterval(() => sweepRunawayOrphans(), 60 * 60 * 1000);
  void sweepAgentScopes();
  setInterval(() => void sweepAgentScopes(), 60 * 60 * 1000);
});

// Reap orphaned helper tabs (usage-probe / review husks no live agent backs). The
// teardown paths close these at the source; this sweep is the safety net for husks
// they miss — agents that crashed out of `agent list`, or anything left over after a
// shepherd restart cleared the in-memory review tracking. Passes are serialized,
// coalesced, and self-confirming via `createOrphanTabSweeper` (#1852): the debounce set
// is threaded through the serialized chain (never raced by an overlapping boot pass),
// and any pass that sights NEW shell-only candidates schedules its own confirming pass
// 30s later — so convergence survives restarts and skipped boot sweeps without
// persisting anything. A `panes()` failure surfaces as a warning instead of reading as
// "nothing to do".
const orphanTabSweeper = createOrphanTabSweeper({
  // Archived-session tabs join the helper husks in scope (#1156). Recomputed per sweep (the set
  // changes as sessions archive) from the store plus the tab ids herdr reports for LIVE agents,
  // which is what keeps a live session's tab out of scope by identity rather than by name.
  //
  // A failed agent read drops session tabs from this sweep entirely rather than proceeding with an
  // empty live set: without that reading we cannot tell a live session's tab from an archived
  // one's, and helper husks — whose scope needs no session evidence — are still swept.
  reap: async (prev) => {
    let scope = EMPTY_SESSION_TAB_SCOPE;
    try {
      const liveTerminalIds = new Set(
        store
          .list({ activeOnly: true })
          .flatMap((s) => [s.herdrAgentId, s.spawnTerminalId].filter((id): id is string => !!id)),
      );
      const liveAgentTabIds = new Set(
        (await herdr.listAsync())
          .filter((a) => liveTerminalIds.has(a.terminalId))
          .map((a) => a.tabId)
          .filter((id): id is string => !!id),
      );
      scope = sessionTabScope(store, liveAgentTabIds);
    } catch (err) {
      console.warn("[tabs] live-agent read failed; sweeping helper tabs only:", err);
    }
    return reapOrphanTabs(herdr, prev, scope);
  },
  schedule: (fn, ms) => void setTimeout(fn, ms),
  maintenanceActive: () => maintenance.active,
  confirmDelayMs: 30_000,
  onResult: (r) => {
    if (r.tabsFailed) {
      console.warn(
        "[tabs] orphan sweep: tab list unavailable — reaped nothing, debounce preserved",
      );
      return;
    }
    if (r.panesFailed) {
      console.warn("[tabs] orphan sweep: panes() unavailable — reaped nothing, debounce preserved");
      return;
    }
    // One line per sweep that had anything in scope (#2029). The old rule logged only when a tab
    // was closed or spared-undetermined, so a reaper whose scope filter had silently collapsed to
    // the empty set was indistinguishable in the journal from one with nothing to do — seven days,
    // zero output, while 321 husks accumulated. Reporting the SCOPE makes the two states different
    // lines. A genuinely empty scope stays silent: it now reads the same `tab list` an operator
    // would check by hand, so "no helper tabs" is a fact, not an artifact of the filter.
    if (r.helperTabs > 0)
      console.warn(
        `[tabs] sweep: ${r.helperTabs} tab(s) in scope (${r.sessionTabs} archived-session) — ` +
          `reaped ${r.closed.length}, spared ${r.sparedLive} live, ${r.sparedError} undetermined`,
      );
  },
  onError: (err) => console.warn("[tabs] orphan sweep failed:", err),
});
// Boot + a confirming pass @45s so pre-existing husks clear despite the two-sweep debounce,
// then hourly. (The self-confirming pass makes the 45s trigger redundant in the common case;
// it stays as a cheap belt-and-suspenders for a boot pass that sighted nothing yet.)
deferredStarts.push(() => {
  setTimeout(orphanTabSweeper.trigger, 5_000);
  setTimeout(orphanTabSweeper.trigger, 45_000);
  setInterval(orphanTabSweeper.trigger, 60 * 60 * 1000);
});

const tailscaleServe = new TailscaleServeService({
  base: config.previewPortBase,
  count: config.previewPortCount,
  enabled: config.previewAutoServe && config.previewHost != null,
  onChange: (id, _previewPort, serve) =>
    events.emit("session:preview-serve", { id, serve } satisfies SessionPreviewServeEvent),
});

// Phase-0 push-hook ingest (issue #704), constructed BEFORE the poller so the poller's
// `pruneHooks` callback can drop dead sessions' ring buffers. Observe-only until the
// Phase-1 sink is wired below (only when `config.hooksSignals` is on).
const hookIngest = new HookIngest();

const activityPublisher = new SessionActivityPublisher(
  (id, activity) => events.emit("session:activity", { id, activity }),
  (id) => {
    const session = store.get(id);
    return session != null && session.status !== "archived";
  },
);
events.subscribe((event, data) => {
  if (event === "session:archived") activityPublisher.forget((data as { id: string }).id);
});

// Assistant switches use the existing status/halt stream, not another timer.
events.subscribe((event, data) => {
  const payload = data as { id?: string; status?: string; haltReason?: string };
  if (!payload.id || !store.get(payload.id)?.operatorAssistant) return;
  if (event === "session:halt" && payload.haltReason === "usage_limit") {
    void service
      .failoverOperatorAssistant(payload.id)
      .catch((err) => console.warn("[assistant] failover failed", err));
  } else if (
    event === "session:status" ||
    event === "session:action-request" ||
    event === "session:activity"
  ) {
    void service
      .processAssistantSwitches()
      .catch((err) => console.warn("[assistant] switch failed", err));
  }
});
setInterval(() => {
  void service
    .processProviderHandoffs()
    .catch((err) => console.warn("[handoff] reconciliation failed", err));
}, 2000);
const poller = new StatusPoller(
  store,
  herdr,
  (id, status) => {
    schedulePause.onStatus(id, status);
    // On turn-end transitions (idle/done — when the agent has finished writing files), fold a
    // fresh scratchpad-non-empty flag into the status push so the UI's Files tab appears/hides
    // without a second poll (#1164). Computed only here, not on every running↔idle flap, to keep
    // a readdir off the hot poll path. Other transitions emit the bare {id, status}; the UI merge
    // guards against undefined so a status-only push never clobbers the live flag.
    if (status === "idle" || status === "done") {
      const s = store.get(id);
      if (s) {
        void scratchpadHasFiles(s.worktreePath, s.claudeSessionId)
          .then((hasScratchpadFiles) =>
            events.emit("session:status", { id, status, hasScratchpadFiles }),
          )
          .catch(() => events.emit("session:status", { id, status }));
        return;
      }
    }
    events.emit("session:status", { id, status });
  },
  (id, block) => events.emit("session:block", { id, block }),
  undefined, // intervalMs
  undefined, // reclassifyMs
  undefined, // classify
  undefined, // now
  undefined, // probe
  undefined, // stallCfg
  undefined, // probeCheckMs
  (id, ready) => events.emit("session:ready", { id, ready }),
  (id, activity) => activityPublisher.publish(id, activity),
  {
    service: previewService,
    sweepMs: config.previewSweepMs,
    // Drives the probe-snapshot refresh for BOTH sweeps through the shared reaper.
    refresh: (opts) => reaper.refresh(opts),
    // Egress-confined sessions: in-netns dev server, relayed via the slirp forward (#2902).
    netns: netnsDevForward,
    idleStop: {
      idleMs: config.previewIdleStopMs,
      // Returns the stop outcome so the escalation ladder can refuse to advance on
      // `"unsupported"` (darwin: no signal was sent).
      stop: (id, signal) => service.stopPreview(id, signal),
    },
  }, // preview sweep wiring
  // claude-liveness sweep wiring: lets the UI gate its Resume affordance on the
  // claude process actually being gone instead of offering it on every idle/done.
  // Additive payload (#1630): retains `claudeAlive` (old clients across an update keep working) and
  // adds the folded 3-state `liveness` (alive/husk/stranded) the new UI consumes.
  {
    onChange: (id, claudeAlive, liveness) =>
      events.emit("session:claude-alive", { id, claudeAlive, liveness }),
  },
  // working-while-blocked display flag: herdr latched "blocked" but the TUI shows a
  // live turn spinner — the UI keeps working chrome instead of a false "needs you".
  (id, working) => events.emit("session:working-blocked", { id, working }),
  // Phase-1 (issue #704): prune dead sessions' hook ring buffers from the poller's
  // pruneInactive (so they don't grow unbounded by session count).
  (ids) => {
    hookIngest.prune(ids);
    activityPublisher.prune(ids);
  },
  undefined, // onStopWindow — use default logger
  // onHalt: a session's halt flag changed (usage-limit detected, or cleared on resume)
  // → push live so the UI updates the RetryDialog/chip/badge without a full refresh.
  (id: string, haltReason: string | null, haltedAt: number | null) =>
    events.emit("session:halt", { id, haltReason, haltedAt }),
  // usageLimits: corroborates the transcript-tail match against measured pct windows.
  usageLimits,
  undefined, // detectAuth — use default
  // Clean-terminal auto-archive: the pane sweep confirmed the shell exited (2 consecutive
  // gone sweeps) — archive so focus-existing never lands on a dead terminal. Fire-and-forget;
  // archive() already tolerates a concurrently-archived row.
  (id) => void service.archive(id).catch((err) => console.warn("[poller] terminal archive:", err)),
  undefined, // codexTranscripts — use default
  undefined, // readResumeSignal — use default
  // background-shell busy flag: a resting claude still runs a non-server background shell
  // (e.g. `git push` with pre-push gates) — the UI and ready/steer gates keep it out of Ready.
  { onChange: (id, busy) => events.emit("session:background-busy", { id, busy }) },
);

const codexQuestions = new CodexQuestionTracker();
poller.codexQuestions = codexQuestions;
poller.onNativeAttentionChanged = (id) => {
  const session = store.get(id);
  if (session && !isOperatorAssistant(session)) attentionChanged(id);
};
const codexAnswers = new CodexQuestionAnswerService({
  tracker: codexQuestions,
  session: (id) => store.get(id),
  withTerminal: (id, thread, run) => service.withQuestionTerminal(id, thread, run),
});

// Answer provider-native dialogs through the real PTY.
const askAnswers = new AskAnswerService({
  codex: {
    isSession: (id) => store.get(id)?.agentProvider === "codex",
    answer: (id, toolUseId, answers) => codexAnswers.answer(id, toolUseId, answers),
  },
  currentAsk: (id) => poller.currentAsk(id),
  askStillOpen: (id, toolUseId) => poller.askStillOpen(id, toolUseId),
  holdAsk: (id, toolUseId) => poller.holdAsk(id, toolUseId),
  typeKeys: (id, writes, gapMs, stillValid) => service.typeKeys(id, writes, gapMs, stillValid),
});

const promptAnswers = new PromptAnswerService({
  currentPrompt: (id) => poller.currentPrompt(id),
  promptOpen: (id, promptId) => poller.promptOpen(id, promptId),
  promptAsked: (id, text) => poller.promptAsked(id, text),
  settlePrompt: (id, promptId, gone) => poller.settlePrompt(id, promptId, gone),
  typeKeys: (id, writes, gapMs, stillValid) => service.typeKeys(id, writes, gapMs, stillValid),
});

// Proactively re-drive a herdr-restored plugin/account pane (herdr's bare `claude --resume` lost the
// account's CLAUDE_CONFIG_DIR). Fire-and-forget; reDriveAccount is per-session guarded + bounded.
// Swallow rejections so an unexpected internal throw can't surface as an unhandled rejection off the
// 1s poll path (the expected refusals already resolve to "refused", never reject).
poller.reDrive = (id) =>
  void service.reDriveAccount(id).catch((err) => {
    console.warn(`[poller] account re-drive failed for ${id}:`, err);
  });

// Running membranes vs. the git store layout: stop-and-resume, replace after an update, check after
// the last one ended (membrane-watch.ts).
const membraneWatch = new MembraneWatch({
  admin: worktreeAdmin,
  paused: () => maintenance.active,
  sessions: () =>
    store
      .list({ activeOnly: true })
      .filter((s) => !s.terminal && !isOperatorAssistant(s))
      .map((s) => ({
        id: s.id,
        repoPath: s.repoPath,
        worktreePath: s.worktreePath,
        isolated: s.isolated,
        sandboxed: (s.sandboxApplied ?? "trusted") !== "trusted" && !s.sandboxDegraded,
        working: s.status === "running",
        resting: (s.status === "idle" || s.status === "done") && !poller.isBackgroundBusy(s.id),
      })),
  resume: (id, continueTurn) => service.resumeStopped(id, continueTurn),
  replace: async (id) => (await service.resume(id, { force: true, automatic: true })) !== null,
});
deferredStarts.push(() => {
  void membraneWatch.tick();
  setInterval(() => void membraneWatch.tick(), MEMBRANE_WATCH_INTERVAL_MS);
});

// Autonomous auto-revive of a stranded default-account session after a herdr restart (#1630),
// gated by config.autoReviveEnabled. Resolves "revived" on success, "failed" for a retryable
// attempt, or "gaveup" once the service's bounded cap is reached (the poller then stops dispatching).
poller.revive = (id) => service.reviveStranded(id);
// Coalesced daemon-restart toast: the stranded set grew → tell every open dashboard once.
poller.onStrandedGrew = (count) => events.emit("app:sessions-stranded", { count });
// Auto-revive outcome: running default-account revived/failed tally for the current restart episode.
poller.onAutoRevived = (revived, failed) => events.emit("app:auto-revived", { revived, failed });

// Best-effort: seed a running isolated Codex session's provider-native id from its rollout header, so
// restore (and #1087/#1160) has the id available. Synchronous + internally guarded/never-throws.
poller.captureCodexSessionId = (s) => service.captureCodexSessionId(s);

// Phase-1 push-hook signal wiring (issue #704): feed received hook events into the
// poller (the single owner of per-session signal dedup + state). Only when
// `config.hooksSignals` is on AND ingest is too — with ingest off no events ever
// arrive, so signals-without-ingest is meaningless (warn once, behave as off). When
// off, the sink stays unset → pure observe-only (Phase-0 behaviour), poller untouched.
// Wire the push-hook sink when the operator opted in OR the 0.7.5 external-registration path needs
// it: there herdr never latches `blocked`, so the `Notification(permission_prompt)` hook is the only
// awaiting-input signal (issue #1891). Evaluated at boot from the detected version; a mid-session
// herdr up/downgrade doesn't re-wire (the per-call guards still gate correctly).
const hookSignalsWanted = config.hooksSignals || herdrUsesExternalRegistrationSpawn();
if (hookSignalsWanted && !config.hooksIngest) {
  console.warn(
    "[hooks] hook signals are needed (opt-in or herdr 0.7.5 external-registration) but " +
      "SHEPHERD_HOOKS_INGEST is off — no events will arrive to feed the poller; treating as off. " +
      "Enable ingest first.",
  );
} else if (hookSignalsWanted) {
  // #3165: the AskUserQuestion dialog's lifecycle — PreToolUse opens the native panel, the matching
  // PostToolUse closes + verifies it, and Stop / SessionEnd close it after a local Esc cancel
  // (which sends no PostToolUse). #2779: ExitPlanMode's plan rides the same lifecycle (a rejected
  // plan sends no PostToolUse either), and either PreToolUse arms the block edge early.
  const routeDialogOpen = (id: string, ev: HookEvent): void => {
    poller.ingestDialogOpen(id, ev.toolUseId);
    if (!ev.toolUseId) return;
    if (ev.ask) poller.ingestAsk(id, { toolUseId: ev.toolUseId, questions: ev.ask });
    if (ev.toolName === "ExitPlanMode") poller.ingestPlan(id, ev.toolUseId, ev.plan);
  };
  const routeDialogHook = (id: string, ev: HookEvent): void => {
    if (ev.event === "PreToolUse") {
      routeDialogOpen(id, ev);
    } else if ((ev.event === "PostToolUse" || ev.event === "PostToolUseFailure") && ev.toolUseId) {
      if (ev.toolName === "AskUserQuestion" || ev.toolName === "ExitPlanMode") {
        poller.ingestDialogClosed(id, ev.toolUseId);
      }
      poller.resolveAsk(id, ev.toolUseId, ev.event === "PostToolUse" ? ev.askAnswers : null);
      if (ev.toolName === "ExitPlanMode")
        poller.resolvePlan(id, ev.toolUseId, ev.event === "PostToolUse" && ev.status === "ok");
      askAnswers.onPostToolUse(id, ev.toolUseId, ev.askAnswers ?? null);
    } else if (ev.event === "Stop" || ev.event === "SessionEnd") {
      poller.ingestDialogClosed(id);
      poller.resolveAsk(id);
      poller.resolvePlan(id);
    }
  };
  // `planStopTrigger` is declared further down and only read when a hook arrives, long after boot.
  hookIngest.setSink((id, ev) => {
    routeDialogHook(id, ev);
    if (ev.event === "PostToolUse" || ev.event === "PostToolUseFailure") {
      planStopTrigger.cancel(id);
      poller.ingestActivity(id, { toolName: ev.toolName, status: ev.status, ts: ev.receivedAt });
    } else if (ev.event === "Notification") {
      if (ev.notificationType === "permission_prompt") planStopTrigger.cancel(id);
      poller.ingestNotification(id, ev.notificationType ?? "");
    } else if (ev.event === "SessionStart") {
      planStopTrigger.cancel(id);
      poller.ingestSessionStart(id);
    } else if (ev.event === "Stop") {
      poller.ingestStopMeasure(id, ev.receivedAt);
      planStopTrigger.onStop(id);
    }
    // Stop now feeds an observe-only window MEASUREMENT (no status mutation): the offset
    // between the Stop hook and herdr's done flip (issue #713). SessionEnd stays observe-only
    // (measured: reason always `other`, n=6, validator retained). record() ring-buffers +
    // logs both regardless of the sink, so they remain measurable.
  });
}
// Phase-3 sub-agent fan-out push (issue #710): every roster mutation pushes the session's
// updated roster over the WS as `session:subagents`. Gated only by `config.hooksIngest`
// (independent of `hooksSignals`) — the roster is its own state, maintained by record()
// whenever Subagent* events arrive, so the fan-out lives wherever ingest does.
if (config.hooksIngest) {
  hookIngest.setSubagentSink((id, roster) =>
    events.emit("session:subagents", { id, subagents: roster }),
  );
}
// Clear stale mappings left by a crashed prior run. Fire void, NOT await: the service's
// single FIFO queue already guarantees this op completes before any register/unregister
// enqueued after poller.start(), so awaiting only risks stalling boot up to count×5s
// (16 ports × 5s timeout ≈ 80s) when tailscaled is unresponsive. Reconcile swallows its
// own per-port failures; the .catch is a belt-and-suspenders guard on the queue chain.
deferredStarts.push(() => {
  void tailscaleServe
    .reconcileStartup()
    .catch((err) => console.warn("[tailscale-serve] startup reconcile failed:", err));
  poller.start();
});

// background Web Push: turn F3 state events into notifications for subscribed devices.
// Suppress while any window is actively in use — clients report focus/visibility
// over /events into `presence`, and the push gate reads it.
// When the first dashboard connects after a quiet spell, kick one immediate
// catch-up sweep so it doesn't sit a full interval behind reality. Debounced
// (~1.5s) so connect/disconnect flapping coalesces into a single catch-up. The
// closure references `prPoller`/`backlogPoller`/`upNext` declared further down — fine, it
// only runs at runtime when a socket actually opens, never during module init.
let presenceCatchUp: ReturnType<typeof setTimeout> | null = null;
const presence = new Presence(() => {
  if (presenceCatchUp) clearTimeout(presenceCatchUp);
  presenceCatchUp = setTimeout(() => {
    presenceCatchUp = null;
    if (firstRun.pending) return; // no background ticks until a root is picked
    void withGhCaller("pr-poller:fast", () => prPoller.fastTick());
    void withGhCaller("backlog", () => backlogPoller.tick());
    withGhCaller("up-next", () => upNext.catchUp());
  }, 1_500);
});
// Native iOS push (#2665): credentials from Settings → Notifications, each field overridable by
// SHEPHERD_APNS_* (#2696). The settings reload the sender in place, so a save needs no restart.
const apnsSender = new ApnsSender({ key: null, keyId: null, teamId: null, topic: "" });
const apnsSettings = new ApnsSettings(
  config.apnsStorePath,
  {
    key: config.apnsKey,
    keyId: config.apnsKeyId,
    teamId: config.apnsTeamId,
    topic: config.apnsTopic,
  },
  apnsSender,
);
apnsSettings.load();
const push = new PushService(
  store,
  undefined,
  undefined,
  undefined,
  () => presence.isActive(),
  apnsSender,
);
// attachPush(): wired below, once the heavy-check slot exists (its done push skips slot waiters).
// Connected machines' sessions: their frames bypass `events`, so they get their own bridge (#3058).
attachMirrorPush(remoteSessions, push);
attachBadgePush(events, store, push);

// poll PR status for active sessions every 120s; push session:git on change so
// the list overview badges stay current without opening each session's detail.
// reject a merged/closed PR that `gh pr list --head <name>` matched only by a
// reused branch name — its head commit won't be reachable from this branch's tip.
// Shared by the background poller and the on-demand git endpoint so they agree.
const ownsPr = (s: Session, headSha: string) =>
  worktree.containsCommit(s.worktreePath, headSha, s.repoPath);

// ── Poller cadence gate (#1230) ───────────────────────────────────────────────
// The background pollers + critic sweep run at full cadence only while *warm*;
// when truly idle they throttle/pause to spare the GraphQL bucket. Warmth is:
//   warm() = a dashboard is open  ||  autonomous merge work is in flight
// The second disjunct keeps a headless full-auto merge train moving even when
// nobody is watching, so reducing polling never stalls autonomous work.
//
// `autonomousWorkInFlight` is a *hoisted function declaration* on purpose: it
// references `service`, `mergeErrorSessions` (defined ~700 lines below) and
// `store`, but only reads them when CALLED at runtime (a timer firing), never
// during module init — so the forward reference is safe.
function autonomousWorkInFlight(): boolean {
  if (service.liveTrainPrs().length > 0) return true; // a live merge train
  if (mergeErrorSessions.size > 0) return true; // train blocked/retrying — still working
  // any non-archived full-auto session: the train may act on it without a watcher
  return store
    .list()
    .some((s) => s.status !== "archived" && isFullAuto(s, store.getRepoConfig(s.repoPath)));
}
const warm = (): boolean => presence.hasClients() || autonomousWorkInFlight();

const openPrSnapshot = new OpenPrSnapshotService(undefined, undefined, githubReadCache);
// A repo's PR fingerprint key (+ own-write revision), or null without fingerprint coverage. The
// pr-poller and the drain's landing-PR reads (#2873) re-read a settled PR only when it moves.
const prFreshness = (path: string): string | null => {
  const forge = resolveForge(path);
  if (forge?.kind !== "github" || !forge.slug) return null;
  const key = githubReadCache.contentKey("prs", forge.slug);
  return key === null ? null : `${key}|${githubReadCache.revision(forge.slug)}`;
};
// #3831: shared by the poller and the on-demand /git read, so a PR is re-run at most once.
const ciStartupFailure = new CiStartupFailureService();
const prPoller: PrPoller = new PrPoller(
  store,
  resolveForge,
  (id, git) => events.emit("session:git", { id, git }),
  undefined,
  undefined,
  // on a "no PR" miss, adopt the agent's renamed worktree branch so its open PR
  // is recognized instead of staying invisible against the stale stored branch
  (s) => service.syncWorktreeBranch(s.id),
  undefined,
  ownsPr,
  warm, // full cadence only while warm; cold → fast sweep pauses, full sweep throttles
  () => graphRateLimit.blocked(), // GraphQL exhausted: fast sweep skips, full sweep goes per-session REST
  undefined, // idleIntervalMs (default 300s coarse full-sweep cadence while cold)
  undefined, // transientMaxMs (default)
  undefined, // batchOpenRatio (default)
  undefined, // noneRecheckMs (default)
  openPrSnapshot, // shared per-repo open-PR snapshot cache (PRs tab reuses the poller's fetch)
  prFreshness,
  githubReadCache,
  undefined, // terminalPollMs (default)
  () => fingerprint.belowReserve(), // below the GraphQL reserve: background PR polling pauses
  (repoPath) => repoWarmth.isWarmPath(repoPath), // full sweep skips sessions in cold repos (#2837)
  ciStartupFailure, // #3831: a CI run that failed before any job is re-run once, then reads red
  worktree,
);
prPoller.onResearchResult = attentionChanged;
deferredStarts.push(() => {
  labelGhCalls("pr-poller:full");
  setTimeout(() => void prPoller.tick(), 3_000); // warm the cache shortly after boot
  prPoller.start();
});
// when an agent settles (finished a turn / paused) it has most likely just run
// `gh pr create`; poll that one session right away so the badge shows the PR
// number within seconds instead of on the next full sweep.
events.subscribe((event, data) => {
  if (event !== "session:status") return;
  const { id, status } = data as { id: string; status: string };
  if (status !== "running") prPoller.pollSession(id);
});

// Build-queue reconcile backstop (#1617): arm the reminder's evidence gate from the poller's 1 Hz
// `running` transitions, not the reminder's own coarse 15s sweep. A herdr-`working` burst that
// starts and finishes between two sweeps would otherwise never set `sawRunning` (status is a
// point-in-time level, not a "recently-active" latch), so a bursty agent's drift would never nudge.
// Gate to a running transition on an approved, non-empty queue OUTSIDE the plan gate — mirroring the
// sweep's own guards; arming only on observed-running keeps the worked-vs-never-started discriminator.
events.subscribe((event, data) => {
  if (event !== "session:status") return;
  const { id, status } = data as { id: string; status: string };
  if (status !== "running") return;
  const s = store.get(id);
  if (!s || s.planPhase === "planning") return;
  const q = store.getBuildQueue(id);
  if (!q.approved || q.steps.length === 0) return;
  buildQueueReminder.markRan(id);
});

// Manual operator steps (#1059): until the merge the PR body is their source, so re-read it whenever
// the PR moves and persist the steps it leaves open; the backlog chip, the auto-merge gate and the
// Done recap read them from the session. Keyed on the PR's `updatedAt` as well as the head, because
// `gh pr edit` changes the body without a push. `session:git` also fires on every CI transition,
// which moves neither, so those cost no `gh pr view`. A failed read is not marked as seen.
const manualStepsRefreshDeps: ManualStepsRefreshDeps = {
  store,
  resolveForge,
  emitSteps: (e) => events.emit("session:manual-steps", e),
};
const manualStepsSeen = new Map<string, string>();
onSessionGit(({ id, git }) => {
  if (git.number == null || (git.state !== "open" && git.state !== "merged")) return;
  const key = `${git.number}:${git.headSha ?? ""}:${git.updatedAt ?? ""}`;
  if (manualStepsSeen.get(id) === key) return; // PR unchanged — skip the fetch
  const s = store.get(id);
  if (!s) return;
  manualStepsSeen.set(id, key);
  void refreshManualSteps(manualStepsRefreshDeps, s, git.number).then((r) => {
    if (r === "failed" && manualStepsSeen.get(id) === key) manualStepsSeen.delete(id);
  });
});

// Drive tailscale serve mappings: register when a preview port binds, unregister
// on teardown. Listens on session:preview (NOT session:preview-serve to avoid
// feedback loops). No-op when previewAutoServe disabled or previewHost unresolved.
events.subscribe((event, data) => {
  if (event !== "session:preview") return;
  const { id, previewPort } = data as SessionPreviewEvent;
  const op =
    previewPort != null ? tailscaleServe.register(id, previewPort) : tailscaleServe.unregister(id);
  void op.catch((err) => console.warn("[tailscale-serve] (un)register failed:", err));
});

// A PR in a merge train just landed (or was closed) → drop its "Merging" mark
// so the row resolves out of the Merging group one-by-one as the train works.
// session:git fires on any git change; resolveMerging clears the mark and
// credits the train tracker, no-opping when the session isn't marked / untracked.
onSessionGit(({ id, git }) => {
  if (git.state === "merged" || git.state === "closed")
    service.resolveMerging(id, git.state === "merged");
  // A participant's PR may flip to "open" only after the train launched (cold poller
  // cache at create time). Re-reconcile all live trains on every git change so it gets
  // marked. Cheap no-op when no train is live (#liveTrains empty).
  service.reconcileTrainMarks();
});

// Startup rebuild: repopulate #liveTrains from persisted train sessions so their marks
// survive a restart. Must run BEFORE the first sweepStaleMerging (below) — an empty
// #liveTrains would otherwise sweep all persisted marks. Safe with a cold snapshot:
// registerTrain just seeds the map; reconcile re-marks as the poller warms up.
for (const s of store.list({ activeOnly: true })) {
  if (s.mergeTrainPrs && s.mergeTrainPrs.length > 0)
    service.registerTrain(s.id, s.repoPath, s.mergeTrainPrs);
}

// The train session itself was archived → clear any of its PRs still marked
// (e.g. ones it held back / rejected and never merged). Keyed on archive (a
// terminal state), NOT done/idle — a Claude pane reports done at the train's
// approval gate, where clearing would wipe the marks mid-train.
events.subscribe((event, data) => {
  if (event !== "session:archived") return;
  service.clearMergingForTrain((data as { id: string }).id);
});

// Backstop sweep: release a mark once its train is no longer live and reclaim
// stale tracker entries. A PR the train holds back (never merged, train not yet
// archived) keeps the amber MERGING badge for the LIFE of the train session — it
// clears when the operator archives the train (clearMergingForTrain), or, for a
// train that died without ever emitting session:archived, at the
// TRAIN_TRACKER_MAX_MS liveness ceiling. There is no per-PR "rejected" signal —
// an accepted cosmetic trade-off, fine while held-back PRs are rare.
deferredStarts.push(() => {
  setInterval(() => service.sweepStaleMerging(), 60_000);
});

// Hourly: delete local shepherd/* branches whose PR has merged. The merge train
// squash-merges, so the at-archive ancestry prune (worktree.ts) never catches
// them and they pile up — and at merge time the session still holds the worktree
// so they can't be cleaned then anyway. Orphan branches only: never a checked-out
// or active-session branch. Disable with setting branchPruneEnabled="0".
// Pass the configured repo root as a durable repo source so housekeeping-pruned
// idle repos still get their leftover shepherd/* branches swept. Boundary: a repo
// whose archived sessions lived OUTSIDE repoRoot isn't covered here — once
// housekeeping prunes its last row it leaves branch-pruner scope (acceptable; such
// repos are outside the configured working area anyway).
const branchPruner = new BranchPruner(
  store,
  resolveForge,
  () => listRepos(config.repoRoot).map((r) => r.path),
  undefined,
  undefined,
  () => fingerprint.backgroundReady(),
  (repo) => repoWarmth.isWarmPath(repo),
);
deferredStarts.push(() => {
  labelGhCalls("branch-pruner");
  setTimeout(() => void branchPruner.tick(), 5 * 60_000); // leave the warm-restart window to the fingerprint
  branchPruner.start();
});

// PR-gated AI doc agent (issue #882, epic #875 Phase 3). Opt-in, default-off
// (config.docAgentEnabled / SHEPHERD_DOC_AGENT). Manual trigger only; the boot orphan-sweep +
// 15s finalize tick below are gated on the flag so the feature is fully inert when off.
const docAgent = new DocAgentService({
  capacity: capacityCheck,
  capacityInterrupted,
  herdr,
  worktree,
  resolveForge,
  openPrSnapshot,
  // Plugin onSpawn hooks fire for the doc-agent spawn too (issue #1205); no-op until loadAll.
  runSpawnHooks: (d) => pluginRegistry.runSpawnHooks(d),
  trustDir: trustAuxDir,
  worktreeAdmin,
  prepareClaudeState: prepareMembraneState,
  repos: () => listRepos(config.repoRoot).map((r) => r.path),
  store,
  gitState: (id) => prPoller.get(id),
  nightlyHour: config.docAgentNightlyHour,
  // Per-role model thunk (read per spawn so a settings change applies without restart).
  env: () => roleEnv(config.docAgentCli, config.docAgentModel, config.docAgentEffort),
  act: config.docAgentAct,
  onChange: (f) => events.emit("doc-agent:done", f),
});
if (config.maintainLoopEnabled) {
  // Boot reconcile: a diagnosis run in flight when the process died has a durable row, a worktree
  // on disk and no owner. Settle the row and reclaim the checkout so the band's cooldown restarts
  // from now — the breach is re-diagnosed on the next cadence, never immediately re-spawned.
  // MUST run before the boot sweepStaleReviewWorktrees below (same ordering the doc agent needs):
  // a settled row releases its path, and a live one is held by inflightWorktrees().
  deferredStarts.push(() => {
    void maintainService.reapOrphans().catch((err) => console.warn("[maintain] reapOrphans:", err));
  });
}
// Boot reconcile for plugin diagnosis runs (#2463): a run cut off by the restart has no promise left
// to resolve — close its pane, settle its cost row, reclaim its worktree. Same ordering constraint
// as the maintain loop: before the boot sweepStaleReviewWorktrees below.
deferredStarts.push(() => {
  void pluginAgents.reapOrphans().catch((err) => console.warn("[plugin-agent] reapOrphans:", err));
});
if (config.docAgentEnabled) {
  // Boot reconcile: re-adopt a finished/in-progress interrupted run (its SENTINEL edits are the
  // deliverable), prune dead ones + husk tabs + dangling cost rows, and reap orphan remote
  // docs-update-* branches with no PR. Best-effort (not awaited): the per-repo `starting` claim is
  // the load-bearing double-spawn guard, and a merged trigger lost during this brief reconcile
  // window is recovered by the nightly catch-all. Works even if the herdr daemon also restarted.
  deferredStarts.push(() => {
    void docAgent.reapOrphans().catch((err) => console.warn("[doc-agent] reapOrphans:", err));
  });
}

const reviewService = new ReviewService({
  // #4172: no critic starts until recoverAtBoot() (deferredStarts below) has finished.
  bootRecovery: true,
  capacity: capacityCheck,
  capacityInterrupted,
  store,
  herdr,
  worktree,
  resolveForge,
  // Plugin onSpawn hooks fire for reviewer-style aux spawns too (issue #1205); no-op until loadAll.
  runSpawnHooks: (d) => pluginRegistry.runSpawnHooks(d),
  trustDir: trustAuxDir,
  prepareClaudeState: prepareMembraneState,
  // Per-role critic environment thunk (read per spawn so a settings change applies without restart).
  env: () => roleEnv(config.criticCli, config.criticModel, config.criticEffort),
  onChange: (id, verdict) => events.emit("session:review", { id, review: verdict }),
  // Hold the critic on a behind PR only when a rebase actor will steer it (autopilot is built
  // below; this is only called at runtime).
  // #4146: under PR Steward no Shepherd rebase comes, so the critic keeps reviewing a behind PR.
  rebasesWhenBehind: (s): boolean => autopilot.holdsCriticWhenBehind(s),
  // #1944: clamp/refusal sidecar. A SEPARATE channel from `onChange` on purpose — those carry a
  // verdict, and a clamped or refused spawn must never synthesize one.
  onSpawnNotice: (id) =>
    events.emit("session:spawn-notices", { id, notices: store.listSpawnNotices(id) }),
  onReviewing: (id, reviewing, env) => events.emit("session:reviewing", { id, reviewing, env }),
  onHeld: (id, held) => events.emit("session:review-held", { id, kind: "critic", held }),
  onActivity: (id, summary) => events.emit("session:critic-activity", { id, summary }),
  // #3426: a pending-CI head is reviewed once the agent rests — not while a background shell
  // (e.g. `git push` running pre-push gates) still runs.
  isBackgroundBusy: (id) => poller.isBackgroundBusy(id),
  // #3426: the findings steer carried the head's CI failure — both CI steerers count it delivered.
  // autopilot / ciSteer are declared below; this only runs at finalize, long after boot.
  onCiSteered: (id, headSha): void => {
    autopilot.noteCiSteered(id, headSha);
    ciSteer.noteCriticSteered(id, headSha);
  },
  refreshPr: (id) => prPoller.pollNow(id),
  // auto-address: steer critic findings straight into the task agent's PTY (same path
  // as a human "send review to agent"). Gated per-repo by autoAddressEnabled; the
  // round cap below stops it ping-ponging forever.
  // Defer while a herdr-restored account pane still needs a re-drive: return false (round holds,
  // retries next cycle) rather than steer findings into the wrong-account husk. The poller heals it
  // within ~1 tick (Locus A); shouldDeferSteer goes false once healed or bounded-out (degraded).
  autoAddress: async (id, text) =>
    (await service.shouldDeferSteer(id))
      ? false
      : await service.resumeAndReply(id, text, { automatic: true }),
  // global, UI-configurable max auto-address rounds before escalating to the human.
  // A thunk so a settings change takes effect on the next critic run, no restart.
  cap: () => config.prReviewCyclesCap,
  // Hard per-run deadline (SHEPHERD_REVIEW_TIMEOUT_MS). A plain number, not a thunk: it is read
  // once at construction because it is env-seeded, not a live UI setting.
  timeoutMs: config.reviewTimeoutMs,
});

// Standalone repo-level PR critic (#596): the session-LESS twin of reviewService.
// Where reviewService reacts to a managed session's PR, this enumerates EVERY open,
// CI-green PR in a `criticAllPrs` repo (human PRs, other agents', forks) on a timer and
// posts comment-only reviews. Shares reviewService's primitives, the same per-role
// `criticModel` setting, and the same hard per-run deadline (one critic role, one deadline —
// leaving this twin at the service default would half-apply an operator's raise); concurrency
// stays at the service default.
const standaloneCritic = new StandalonePrCriticService({
  leitrechner: repoLeitrechner,
  capacity: capacityCheck,
  capacityInterrupted,
  store,
  herdr,
  worktree,
  resolveForge,
  openPrSnapshot,
  // Plugin onSpawn hooks fire for reviewer-style aux spawns too (issue #1205); no-op until loadAll.
  runSpawnHooks: (d) => pluginRegistry.runSpawnHooks(d),
  trustDir: trustAuxDir,
  prepareClaudeState: prepareMembraneState,
  // Same per-role critic environment as reviewService (read per spawn → live settings).
  env: () => roleEnv(config.criticCli, config.criticModel, config.criticEffort),
  timeoutMs: config.reviewTimeoutMs,
  repos: () => listRepos(config.repoRoot).map((r) => r.path),
  // Fresh per-sweep thunk (the service calls it each sweep, never caches) — branches
  // owned by a LIVE session, so a session-critic-owned PR is skipped when criticEnabled.
  managedBranches: (repoPath) =>
    new Set(
      store
        .list({ activeOnly: true })
        .filter((s) => s.repoPath === repoPath && s.branch)
        .map((s) => s.branch!),
    ),
  // #3957: the drain's remote epic-child PRs that wait for a verdict here. `drain` is declared
  // below and only read by a sweep, which starts long after construction.
  remoteEpicChildPrs: (repoPath) => drain.remoteChildReviewPrs(repoPath),
});
deferredStarts.push(() => {
  standaloneCritic.reapOrphans(); // issue #1136: close orphaned pr-critic tabs left by a prior lifetime
});

// Pre-execution plan gate (#348): the planning-phase twin of the PR critic. An
// adversarial reviewer reads the agent's `.shepherd-plan.md` BEFORE it writes code;
// request-changes steers findings back into the planning PTY (same auto-address loop
// as the critic), approve clears the gate (auto sessions release straight into
// execution; interactive ones wait for the operator's explicit Go). Mirrors
// reviewService's deps, cap thunk, and model source.
const planGate = new PlanGateService({
  formReply: (id, text) => service.reply(id, text),
  decisionTransport: {
    deliver: (id, thread, text, callbacks) =>
      service.deliverPlanDecision(id, thread, text, callbacks),
    prepareText: (id, text) => service.planDecisionText(id, text),
    ended: (id, thread) => service.planDecisionPlannerEnded(id, thread),
    received: async (session, thread, text, since) => {
      const path = transcriptPathFor(
        session.agentProvider === "codex"
          ? { ...session, providerSessionId: thread }
          : { ...session, claudeSessionId: thread },
        appDeps,
      );
      return !!path && hasPlanDeliveryReceipt(path, session.agentProvider ?? "claude", text, since);
    },
  },
  transcriptPath: (session) => transcriptPathFor(session, appDeps),
  // #4161: no plan review starts until recoverAtBoot() (deferredStarts below) has finished.
  bootRecovery: true,
  capacity: capacityCheck,
  capacityInterrupted,
  store,
  herdr,
  worktree,
  resolveForge,
  // Plugin onSpawn hooks fire for reviewer-style aux spawns too (issue #1205); no-op until loadAll.
  runSpawnHooks: (d) => pluginRegistry.runSpawnHooks(d),
  trustDir: trustAuxDir,
  prepareClaudeState: prepareMembraneState,
  // Raw steer, delivered THROUGH resumeThenSteer (paneAlive/resume/deferSteer below): findings now
  // revive an exited planner before landing rather than holding the round on a dead pane. This is
  // what makes a Codex planner (which exits after its turn) actually receive the findings and revise.
  reply: (id, text) => service.resumeAndReply(id, text, { automatic: true }),
  // Whether the planning session is still a live agent (mirrors autopilot.paneAlive).
  paneAlive: sessionPaneAlive,
  // SessionService resolves the exact conversation or refuses without steering.
  resume: (id) => service.resume(id, { automatic: true }),
  hasConversation: (s) => service.hasConversation(s),
  // Defer + re-drive a herdr-restored account pane first (Locus A) so the steer lands on the healed
  // pane, not the wrong-account husk; resumeThenSteer resumes it rather than dropping the round.
  deferSteer: (id) => service.shouldDeferSteer(id),
  // Discards releasePlanGate's boolean: the plan-gate DI contract is "release it", not "was it
  // releasable" — a no-op release (not planning / not approved) is not an error here.
  release: async (id, approval) => {
    await service.releasePlanGate(id, { automatic: true, approval });
  },
  // Mirror of `release` for the re-gate direction (#2224): discards the boolean for the same reason
  // — the contract is "re-gate it", not "was it re-gatable".
  regate: async (id) => {
    await service.regatePlanGate(id);
  },
  // Per-role plan-reviewer model thunk (read per spawn → live settings).
  env: () => roleEnv(config.plannerCli, config.plannerModel, config.plannerEffort),
  operatorLanguage: () => config.operatorLanguage,
  onChange: (id, gate) => events.emit("session:plangate", { id, gate }),
  onAttentionChanged: attentionChanged,
  onSpawnNotice: (id) =>
    events.emit("session:spawn-notices", { id, notices: store.listSpawnNotices(id) }),
  onReviewing: (id, reviewing, env) =>
    events.emit("session:plangate-reviewing", { id, reviewing, env }),
  onHeld: (id, held) => events.emit("session:review-held", { id, kind: "plangate", held }),
  onActivity: (id, summary) => events.emit("session:plangate-activity", { id, summary }),
  cap: () => config.planReviewCyclesCap,
});
// Maintain loop (#2157, from #2151 R5). Opt-in and three-phase like the doc agent
// (maintainLoopEnabled arms it, maintainLoopAct files issues, maintainLoopPr opens tier-3 PRs).
// Constructed unconditionally and ABOVE
// sweepStaleReviewWorktrees — its `inflightWorktrees()` is unioned into that sweep's
// protectedPaths below, and the const must exist before the sweep closure runs.
const maintainService = new MaintainService({
  capacity: capacityCheck,
  capacityInterrupted,
  herdr,
  worktree,
  store,
  // Shepherd's OWN checkout: the diagnosis reads it and the drafted issue is filed against it.
  // Deliberately never a managed repo — no auto-filed issues land in someone else's backlog.
  selfRepoPath: SERVER_INSTALL_ROOT,
  resolveForge,
  // Per-repo first-pass rates over the 30d window. Fresh per sweep (never cached) so a repo that
  // appeared or went quiet between sweeps is reflected immediately.
  repoDelivery: () =>
    buildDeliveryMetrics({ store, range: FIRST_PASS_RANGE, now: Date.now() }).repos,
  act: config.maintainLoopAct,
  // Tier 3 (#2171): armed separately from `act`, so filing issues never implies opening PRs.
  pr: config.maintainLoopPr,
  sweepHour: config.maintainLoopHour,
  isPresent: () => presence.isActive(),
  env: () => roleEnv(config.maintainCli, config.maintainModel, config.maintainEffort),
  thresholds: config.maintainThresholds,
  // Plugin onSpawn hooks + the membrane + the workspace-trust pre-accept, same as every aux spawn.
  runSpawnHooks: (d) => pluginRegistry.runSpawnHooks(d),
  trustDir: trustAuxDir,
  prepareClaudeState: prepareMembraneState,
});

function realpathOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

// `ctx.agents.runReadonly` (#2463): read-only plugin diagnosis runs. Constructed ABOVE
// sweepStaleReviewWorktrees for the same reason as the maintain loop — its `-review-`-shaped
// checkouts are unioned into that sweep's protectedPaths.
const pluginAgents = new PluginAgentService({
  herdr,
  worktree,
  store,
  resolveForge,
  // Managed repos + Shepherd's own checkout, compared by real path.
  isKnownRepo: (p) => {
    const real = realpathOrNull(p);
    if (real === null) return false;
    if (realpathOrNull(SERVER_INSTALL_ROOT) === real) return true;
    return listRepos(config.repoRoot).some((r) => r.realPath === real);
  },
  runSpawnHooks: (d) => pluginRegistry.runSpawnHooks(d),
  trustDir: trustAuxDir,
  worktreeAdmin,
  prepareClaudeState: prepareMembraneState,
});

// Grace window for a recent uncompleted reviewer_spawns row: spares a plan-gate reviewer during
// its durable pre-launch/pre-inflight window and any recent restart-orphan before re-adoption.
// The directory-age guard in reapStaleReviewWorktrees reuses this threshold as an independent
// safety net for reviewer services that have not persisted a row yet.
const REVIEW_WORKTREE_GRACE_MS = 15 * 60 * 1000;

// Disk-driven stale reviewer-worktree sweep (#721): reaps `*-review-*` checkouts under each
// `.shepherd-worktrees` dir whose teardown was missed (crash / restart / foreign-era basename).
// COMPLEMENTS planGate.gcStaleReviewWorktrees (store-driven) — see tab-reaper.ts. Spares any
// path a reviewer service currently holds (protectedPaths, the #631 guard — load-bearing that
// adoptOrphans has repopulated `inflight` before the boot call), any live session path, any
// recent uncompleted spawn, and any worktree hosting a live `claude`.
const sweepStaleReviewWorktrees = async () => {
  if (maintenance.active) return; // a sync /proc+git sweep must not run mid-update
  try {
    // Refresh the probe snapshot (darwin; no-op otherwise) so `scanAlive` reflects
    // request-time state before its FAIL-OPEN consumer reads it.
    await reaper.refresh({ force: true });
    // Re-check AFTER the awaited refresh: an update may have begun during it, and a
    // /proc+git sweep must not run mid-update.
    if (maintenance.active) return;
    const protectedPaths = new Set([
      ...planGate.inflightWorktrees(),
      ...reviewService.inflightWorktrees(),
      ...standaloneCritic.inflightWorktrees(),
      // The maintain loop's diagnosis checkout is `-review-`-shaped too (createDetached hardcodes
      // the tag), so this sweep sees it as a candidate. Its reviewer_spawns row earns the
      // recent-uncompleted-spawn spare for REVIEW_WORKTREE_GRACE_MS — but the role's hard timeout
      // is that same 15 minutes, so a diagnosis running to its deadline outlives the spare, and
      // scanClaudeAliveByWorktree cannot see a Codex spawn holding it. Without this union such a
      // run has its worktree deleted underneath it (#2157).
      ...maintainService.inflightWorktrees(),
      // Plugin diagnosis runs (#2463): same `-review-` shape, timeouts up to 30 minutes.
      ...pluginAgents.inflightWorktrees(),
    ]);
    const sessions = store.list();
    const sessionWorktreePaths = new Set(sessions.map((s) => s.worktreePath));
    const parents = new Set<string>();
    // The Operator Assistant's repoPath is its own dir, not a repo with review worktrees (#1446).
    for (const s of sessions)
      if (!isOperatorAssistant(s)) parents.add(join(dirname(s.repoPath), ".shepherd-worktrees"));
    for (const row of store.listReviewerSpawns()) parents.add(dirname(row.worktreePath));
    const r = reapStaleReviewWorktrees({
      parents: [...parents],
      listDir: (parent) => {
        try {
          return readdirSync(parent);
        } catch {
          return [];
        }
      },
      protectedPaths,
      sessionWorktreePaths,
      scanAlive: scanClaudeAliveByWorktree,
      listReviewerSpawns: () => store.listReviewerSpawns(),
      now: Date.now,
      graceMs: REVIEW_WORKTREE_GRACE_MS,
      dirMtime: (p) => {
        try {
          return statSync(p).mtimeMs;
        } catch {
          return null;
        }
      },
      remove: (p) => worktree.remove(p),
    });
    if (r.skipped === "liveness-unknown") {
      // Mirrors the tmp-sweep's "live cwds unknown" line: without it, a darwin host
      // whose snapshot cell never goes fresh would skip this hourly sweep forever
      // with no operator signal at all.
      console.warn("[worktrees] review-worktree sweep skipped (claude liveness unknown)");
    } else if (r.reaped.length)
      console.warn(
        `[worktrees] reaped ${r.reaped.length} stale review worktree(s); spared ${r.sparedOwned} owned, ${r.sparedLive} live`,
      );
  } catch (err) {
    console.warn("[worktrees] sweep failed:", err);
  }
};

// Re-adopt plan reviews left in flight by the previous run (the `inflight` map is in-memory):
// without this a restart mid-review orphans the reviewer forever — its verdict goes unread, the
// gate never advances, and the planning agent sits idle awaiting a re-review that never comes.
// The next tick() then finalizes each re-adopted run from the verdict it already wrote.
// recoverAtBoot runs adoptOrphans then gcStaleReviewWorktrees (AFTER `inflight` is repopulated, so
// gc only reaps truly ownerless review worktrees, e.g. the older of two #631 same-session orphans),
// and holds every plan-gate consider() until both are done, replaying them after (#4161).
// reviewService.recoverAtBoot() runs reapOrphans and holds every critic consider() until it is done,
// replaying them after (#4172): a critic started mid-reap would be taken for the orphan's squatter
// (same "review TASK-<n>" name) and closed. It runs even if plan-gate recovery throws, so that hold
// always lifts. reapOrphans() runs BEFORE sweepStaleReviewWorktrees: for a dead-process orphan whose claude
// already exited but finalize never ran the worktree survives — the disk sweep would delete it
// first, erasing the orphan signal before reapOrphans can see it. Running reap first drops the
// sticky error verdict and returns the task session ids to re-kick with a force-consider so the
// critic re-runs; the disk-sweep then runs last, with `inflight` populated so protectedPaths hold.
const reKickReapedReview = (id: string) => {
  const s = store.get(id);
  if (!s) return;
  const git = prPoller.get(id);
  if (git) {
    // Have a fresh cached GitState → re-review directly. NOT forced, and that is deliberate:
    // for an error orphan reapOrphans charged the interrupted attempt to the head's error budget,
    // so a plain consider() stays head-deduped until that retry is due (the auto-retry sweep then
    // re-runs it); for a non-error orphan, normal rules re-review on a moved head and correctly
    // skip a redundant same-head re-review, keeping the spawn-ceiling cost guard intact. This also
    // matches the cold-cache branch below, which can only run a non-force consider via the
    // subscription — so both paths have identical semantics (consider itself no-ops if the PR
    // isn't open or the head isn't due yet, so a stale kick is safe).
    void reviewService
      .consider(s, git)
      .catch((err) => console.warn("[review] reap re-kick consider failed:", err));
  } else {
    // No cached GitState yet (the 3s boot warm-tick hasn't run): drop+pollSession so the next
    // refresh() emits session:git with no prior `prev`, firing the same non-force consider() via
    // the subscription below.
    prPoller.drop(id);
    prPoller.pollSession(id);
  }
};

// #1790: the critic-retirement path hangs off consider(), which is driven by `session:git` — and
// the poller emits that only when the state CHANGES. A PR that reached merged/closed while the
// server was down (or before this retirement existed) is already in the poller's PERSISTED cache
// at boot, so it will never emit again and its stranded REVIEW ERR / running critic would sit
// there until archive. Walk the hydrated cache once so those settle at startup. In-memory only —
// no `gh` calls — and per-session guarded so one bad row can't abort the reconcile chain.
const settleTerminalPrs = async () => {
  for (const s of store.list({ activeOnly: true })) {
    const git = prPoller.get(s.id);
    if (!git || !isTerminalPr(git)) continue;
    try {
      await reviewService.settleTerminalPr(s);
    } catch (err) {
      console.warn(`[review] terminal-PR settle failed for ${s.id}:`, err);
    }
  }
};

deferredStarts.push(() => {
  // Label-driven: also finds deleted worktrees whose sessions were already pruned from the DB.
  // Independent of the review reconciliation below and its process-liveness gates.
  if (!maintenance.active) void composeCleanup.sweepOrphans();
  void postgres.reconcile();
  void planGate
    .recoverAtBoot()
    .catch((err) => console.warn("[boot] plan-gate orphan reconcile:", err))
    .then(() => reviewService.recoverAtBoot())
    .then((ids) => {
      for (const id of ids) reKickReapedReview(id);
    })
    // After the orphan reap (so a row it just closed isn't settled twice) and before the disk
    // sweep (so anything this cancels is gone from `inflight` when protectedPaths is computed).
    .then(() => settleTerminalPrs())
    .then(() => sweepStaleReviewWorktrees())
    // Last: fill token totals for completed Codex reviewer rows whose rollout hadn't resolved at
    // finalize (they book NULL = unknown). Runs after the reaps so rows just closed by them are
    // included. One shared tree walk, bounded by the store's row cap. (#1816)
    .then(() => backfillCodexSpawnUsage(store))
    // Capture the native id of Codex task rows whose launch marker never resolved live, so their
    // transcript, export and resume work. Before the runtime-identity fill below, which reads
    // Codex rows by that id. Same shape: one shared walk, row-capped, never throws. (#1267)
    .then(() => backfillCodexProviderSessionIds(store))
    // Then fill the OBSERVED runtime identity (what each agent actually ran) for rows that never
    // got one persisted — sessions that concluded before the feature existed, and rows whose live
    // write only caught one of the two fields. Same shape: one shared tree walk, row-capped,
    // never throws. (#1823)
    .then(() => backfillRuntimeIdentity(store))
    .catch((err) => console.warn("[boot] review/plan-gate orphan reconcile:", err));
  setInterval(
    () => {
      // Floating promise: the sweep is async now (it awaits a probe-snapshot refresh),
      // so `void`+`catch` keeps a rejection from escaping the bare interval callback.
      void sweepStaleReviewWorktrees().catch((err) =>
        console.warn("[worktrees] hourly sweep failed:", err),
      );
      if (!maintenance.active) void composeCleanup.sweepOrphans();
      void postgres.reconcile();
      // Also hourly, not boot-only: a Shepherd instance stays up for weeks, so a row that finalized
      // moments before its rollout appeared would otherwise stay unknown until the next restart.
      // Cheap to repeat — no tree walk at all when no row is missing totals. (#1816)
      backfillCodexSpawnUsage(store);
    },
    60 * 60 * 1000,
  );
});

attachReviewPush(events, store, push);
attachGitPush(events, store, push);
// #2863: an operator CI restart holds both red-CI steer sources while the cancelled run reads red.
const ciRestartHolds = new CiRestartHolds();
ciRestartHolds.attach(events);
// #2852: tell the task agent when its PR's checks finish, so it never polls CI itself.
const ciSteer = attachCiSteer(events, store, {
  reply: (id, text) => service.reply(id, text, { automatic: true }),
  autopilotOn: (s) => effectiveAutopilot(s, store.getRepoConfig(s.repoPath).autopilotEnabled),
  seed: prPoller.snapshot(),
  // #3426: hold a red result while the critic reviews its head.
  criticReviewing: (id, headSha) => reviewService.ciSteerHeld(id, headSha),
  ciRestartHeld: (id) => ciRestartHolds.held(id),
  onRestartRelease: (cb) => ciRestartHolds.onRelease(cb),
  // #4146: PR Steward fixes CI itself on a PR it watches.
  stewardDefers: (s, git) => stewardDefers(store.getRepoConfig(s.repoPath), git),
});
// #4126: steer PR review feedback from people with write access / allowlisted bots to the agent.
const reviewFeedback = new ReviewFeedbackService({
  store,
  resolveForge,
  reply: (id, text) => service.reply(id, text, { automatic: true }),
  lastSteerAt: (id) => service.lastSteerAt(id),
  autopilotOn: (s) => effectiveAutopilot(s, store.getRepoConfig(s.repoPath).autopilotEnabled),
  criticHeld: (id, headSha) => reviewService.ciSteerHeld(id, headSha),
  emit: (payload) => events.emit("session:review-feedback", payload),
  // #4139: the resolve gate reads the PR fresh (undebounced, serialized behind in-flight polls).
  freshGit: async (id) => {
    await prPoller.pollNow(id);
    return prPoller.get(id);
  },
  seed: prPoller.snapshot(),
});
reviewFeedback.attach(events);
// Tell a live attended agent once when its PR merges, so it stops pushing to a landed branch.
attachMergeSteer(events, store, {
  reply: (id, text) => service.reply(id, text, { automatic: true }),
  seed: prPoller.snapshot(),
});
// #2946: tell working agents once per GraphQL backoff episode when the budget resets. Local only.
const rateLimitSteer = createRateLimitSteer({
  backoff: () => ({
    graphql: graphRateLimit.snapshot(),
    restRead: restRateLimit.snapshot(),
    restWrite: restWriteRateLimit.snapshot(),
  }),
  sessions: () => store.list({ activeOnly: true }),
  reply: (id, text) => service.reply(id, text, { automatic: true }),
  now: () => Date.now(),
});
setInterval(() => {
  if (!maintenance.active) rateLimitSteer.tick();
}, 15_000);
attachMergePush(events, push);
attachAutoMergeHoldPush(events, store, push);
// #3181: the host-wide heavy-check slot. Local only (no outbound call), so it starts at once: its
// persisted jobs load synchronously, before the agent ingress can ask for a slot.
const heavySlot = new HeavySlotService({
  store,
  events,
  steer: (id, text) => service.reply(id, text, { automatic: true }),
  ...resolveHeavySlotConfig(store),
  onPeak: (command, bytes) => recordHeavyPeak(store, command, bytes),
});
writeHeavyListFile(storedHeavySlotSettings(store.getSetting(HEAVY_SLOT_SETTING)));
void heavySlot.start();
// "Finished" push on the done edge; a session waiting for the slot keeps working (#3551).
attachPush(events, store, push, (id) => heavySlot.waiting(id));
// #4583: the stop gate's per-session decision state (the hook runs the check in the membrane).
const stopGate = new StopGateService({ store });

// Reduced-push "ready-after-5s" evaluator (#896): while reducedPushMode is on, fire the
// `ready` push once a session holds the ready set for ≥5s (with warm-up + seed-on-arm guard).
const readyNotifier = new ReadyNotifier({
  listSessions: () => store.list({ activeOnly: true }),
  workingBlocked: () => poller.workingBlockedSnapshot(),
  backgroundBusy: () => poller.backgroundBusySnapshot(),
  gitSnapshot: () => prPoller.snapshot(),
  reviewingIds: () => [...reviewService.reviewingIds(), ...planGate.reviewingIds()],
  slotWaiting: (id) => heavySlot.waiting(id),
  notify: (input) => push.notify(input),
  reducedMode: () => config.reducedPushMode,
});
deferredStarts.push(() => {
  readyNotifier.start();
});
// drive the critic off PR-state changes: open + unreviewed head + (agent resting or CI cleared)
// → review (#3426: in parallel with CI, not after it).
onSessionGit(({ id, git }) => {
  const s = store.get(id);
  // consider() is async (it may fetch PR notes); swallow rejections so a throw in the
  // review path can't become an unhandled rejection that takes down the process.
  if (s)
    void reviewService
      .consider(s, git)
      .catch((err) => console.warn("[review] consider failed:", err));
});
// #3426: …and off the agent coming to rest (turn end, or its background shell exiting), when a
// pushed head the poller already holds was skipped because the agent was still working.
events.subscribe((event, data) => {
  const rested =
    (event === "session:status" &&
      ["idle", "done"].includes((data as { status: string }).status)) ||
    (event === "session:background-busy" && !(data as { busy: boolean }).busy);
  if (!rested) return;
  const { id } = data as { id: string };
  const s = store.get(id);
  const git = prPoller.get(id);
  if (s && s.status !== "archived" && git)
    void reviewService
      .consider(s, git)
      .catch((err) => console.warn("[review] rest-edge consider failed:", err));
});

// When a PR appears for a session that is still in the planning phase, auto-advance it to
// "executing" so the plan-gate badge unlatches and autopilot stops standing down. This covers
// the case where the operator reviewed the plan then steered the agent manually (without
// clicking Go), so the agent wrote code and opened a PR while planPhase was still "planning".
// PR-present = state !== "none" (open/merged/closed), mirroring autopilot's hasPr non-"none"
// semantics — using "open"-only would leave a merged/closed-PR planning session latched.
onSessionGit(({ id, git }) => {
  if (git.state === "none") return;
  const advanced = service.advanceToExecutionOnPr(id);
  // Only reap the plan reviewer when a real transition happened — avoids redundant
  // work and log spam on every subsequent poll tick (mirrors how session:archived
  // gates forget() on the id being present before calling it).
  // The gate row is intentionally retained for the life of the session (dropped at
  // archive via forget()) so the UI can re-open the signed-off plan read-only.
  if (advanced) planGate.reapReviewer(id);
});

// Workflow protocol on the session's backlog issue: one comment when the PR enters
// the waiting-on-handoff state (open + green + foreign reviewer/merger), one when it
// merges. Stamped per PR in issue_log so each fires once, across restarts and CI
// flaps; best-effort — a failed comment is retried on the next git event.
const logIssueWorkflow = createIssueLogger({ resolveForge, store });
onSessionGit(({ id, git }) => {
  const s = store.get(id);
  if (!s || s.issueNumber == null) return;
  void logIssueWorkflow(s, git).catch((err) =>
    console.warn(`[issue-log] comment on #${s.issueNumber} failed:`, err),
  );
});
// Merge-triggered doc-agent consideration (issue #904). On a managed session's PR merging to the
// default branch, consider a doc-sync run when the merge subject is doc-relevant (feat/config). Flag-
// gated; idempotent across the 3s boot warm-tick replay via onMergedPr's per-PR persisted key. The
// merge fast path only sees managed-session PRs — human/non-session/non-conventional merges (e.g.
// epic-landing PRs) are caught by the nightly catch-all instead.
events.subscribe((event, data) => {
  if (!config.docAgentEnabled) return;
  if (event !== "session:git") return;
  const { id, git } = data as { id: string; git: import("./forge/types").GitState };
  if (git.state !== "merged") return;
  const s = store.get(id);
  if (!s) return;
  // onMergedPr gates on s.baseBranch === the repo default — a feat/config PR that merged into a
  // non-default (epic/stacked) base must not trigger a run grounded on the default tip.
  void docAgent
    .onMergedPr(s.repoPath, git.number, git.title, s.baseBranch)
    .catch((err) => console.warn("[doc-agent] onMergedPr failed:", err));
});
// Manual operator steps — durable post-merge materialization (#1061, epic #1056 P3). On a managed
// session's PR merging, freeze its manual steps into the archive-decoupled post_merge_steps table
// (so the Owed lens + recap keep them after teardown) and, behind a per-repo opt-in, open a GitHub
// tracking issue linked back to the PR. onMerged is internally defensive (re-reads the PR body,
// falls back to the stored steps, never throws); this subscriber's .catch is the backstop so a failure can
// never strand the independent archive flow, and every failure mode recovers on the merged-event
// warm-tick replay (idempotent on the sessionId PK + the tracking-issue null-URL guard).
const postMergeSteps = new PostMergeStepsService({
  ...manualStepsRefreshDeps,
  store,
  emitChange: () => events.emit("post-merge-steps:changed", {}),
});
onSessionGit(({ id, git }) => {
  if (git.state !== "merged") return;
  const s = store.get(id);
  if (!s) return;
  void postMergeSteps
    .onMerged(s, git.number ?? null, git.title ?? "")
    .catch((err) => console.warn("[post-merge-steps] onMerged failed:", err));
});
// #3133: the merge train and the local-merge route settle via settleMergedSession with no
// session:git merged event, so they call this directly. Idempotent with the hook above.
const materializeManualSteps = (s: Session, prNumber: number, prTitle: string): void => {
  void postMergeSteps
    .onMerged(s, prNumber, prTitle)
    .catch((err) => console.warn("[post-merge-steps] onMerged failed:", err));
};
// Epic landing (#3103): the landing PR is session-less, so the session:git hook above never sees
// it. When it lands (merged emit, or the parent-close clear), freeze the children's manual steps it carries into one Owed record for the
// epic and dismiss the child records it covers. `epic:completed` is emitted by BOTH landing writers
// (drain resolveLanding + the "Land epic" route); idempotent on the record id, never throws.
events.subscribe((event, data) => {
  if (event === "epic:completed-cleared") {
    // A landing PR merged straight on GitHub (auto-merge off / migration-bearing epic) never flips
    // the row to merged; its parent-close dismissal is the only edge. Verifies the merge first.
    const k = data as { repoPath: string; parentIssueNumber: number };
    const forge = resolveForge(k.repoPath);
    if (!forge) return;
    void materializeLandingOnClear({
      forge,
      store,
      repoPath: k.repoPath,
      parentIssueNumber: k.parentIssueNumber,
      emitChange: () => events.emit("post-merge-steps:changed", {}),
    });
    return;
  }
  if (event !== "epic:completed") return;
  const e = data as CompletedEpic;
  if (e.landingState !== "merged" || e.landingPrNumber == null) return;
  const forge = resolveForge(e.repoPath);
  if (!forge) return;
  void materializeLandingManualSteps({
    forge,
    store,
    repoPath: e.repoPath,
    parentIssueNumber: e.parentIssueNumber,
    landingPrNumber: e.landingPrNumber,
    landingPrTitle: buildLandingPrTitle(e.parentIssueNumber, e.parentTitle),
    children: e.children,
    emitChange: () => events.emit("post-merge-steps:changed", {}),
  });
});
// Delivery metrics (#2151 R1): record the PR-opened timestamp (and an out-of-band observed merge)
// for every PR-bearing session. `mergedAt` for a train/drain/manual merge is stamped by
// store.archive(id, "merged") instead — that path emits no session:git at all. Internally guarded
// and write-free in the steady state, so it can ride this per-poll event.
const deliveryFacts = new DeliveryFactsService({ store });
onSessionGit(({ id, git }) => deliveryFacts.onGit(id, git));
// Turn-end backstop: herdr's `done` is a "finished and unseen" notification state that VIEWING the
// pane clears back to `idle`, so an operator watching a session as it finishes destroys the only
// edge the plan gate's first review, autopilot's onDone and the "agent finished its turn" push
// (#2267) key on — and nothing re-checks. This recovers that edge from a settled-idle sweep.
// `autopilot` is declared below and referenced lazily (the closure runs long after boot); all
// targets are idempotent/self-guarding, and the `delivered` mark from the real `done` edge keeps a
// healthy session off this path entirely — which is also what stops a duplicate finish push.
const turnEndBackstop = new TurnEndBackstopService({
  store,
  onResting: (id, status) => {
    schedulePause.onStatus(id, status);
    return isUsagePaused(store.get(id));
  },
  considerPlan: (s) => planGate.consider(s),
  // Through the API-error retry first: a recovered edge never reached the router's consumer, and
  // autopilot.onDone stands down while the retry it arms is pending.
  autopilotDone: async (id) => {
    const s = store.get(id);
    if (s) await apiErrorRetry.onTurnEnd(s);
    await autopilot.onDone(id);
  },
  // Same helper attachPush() uses on the real edge, so the recovered push is the one the operator
  // missed (same kind/tag/cooldown key) rather than a second, separate notification.
  notifyDone: (id) => notifySessionDone(push, store, id, (sid) => heavySlot.waiting(sid)),
  isBackgroundBusy: (id) => poller.isBackgroundBusy(id),
});
// Fast path for the plan gate's first review: herdr's `done` edge no longer arrives in practice (every
// review was waiting on the backstop above), but Claude's `Stop` hook does. A short quiet dwell,
// cancelled by any later hook activity or running/blocked status, guards a Stop hook that keeps
// the turn going.
const planStopTrigger = new PlanStopTrigger({
  store,
  considerPlan: (s) => planGate.consider(s),
});
deferredStarts.push(() => {
  labelGhCalls("review");
  setInterval(() => {
    if (maintenance.active) return;
    void reviewService.tick().catch((err) => console.warn("[review] tick failed:", err));
    // planGate.tick() has a `finally` but no `catch`, and neither does its finalize(): since #1567
    // a rejected applyApproved → release → releasePlanGate → reply → herdr.send propagates straight
    // out of the timer callback as an unhandled rejection.
    void planGate.tick().catch((err) => console.warn("[plan-gate] tick failed:", err));
    void planGate
      .tickDeliveries()
      .catch((err) => console.warn("[plan-gate] delivery tick failed:", err));
    void planGate
      .sweepCompletedCodexPlans()
      .catch((err) => console.warn("[plan-gate] Codex completion sweep failed:", err));
    void standaloneCritic.tick().catch((err) => console.warn("[critic] tick failed:", err));
    void recapService.tick().catch((err) => console.warn("[recap] tick failed:", err)); // finalize in-flight recaps (restart-safe)
    void recapService.sweep().catch((err) => console.warn("[recap] sweep failed:", err)); // settled-idle auto-fire
    if (config.maintainLoopEnabled) {
      void maintainService.tick().catch((err) => console.warn("[maintain] tick failed:", err)); // finalize: parse the draft, file (or log) the issue
      // The band sweep's own hour/presence/day gates make this cheap to call every tick; the daily
      // key is what actually bounds it to one evaluation (and one diagnosis spawn) per day.
      void maintainService.sweep().catch((err) => console.warn("[maintain] sweep failed:", err));
    }
    if (config.docAgentEnabled) {
      void docAgent.tick().catch((err) => console.warn("[doc-agent] tick failed:", err)); // finalize: server stages/commits/pushes/opens PR
      void docAgent
        .sweepNightly()
        .catch((err) => console.warn("[doc-agent] nightly sweep failed:", err)); // cadence: once/day/repo, spawn only when base advanced
      void docAgent
        .sweepReadyPrs()
        .catch((err) => console.warn("[doc-agent] sweepReadyPrs failed:", err)); // pre-merge: re-target docs onto an open code PR (settled-idle)
    }
    // settled-idle nudge for a drifted build queue; async since its steer is (#1567), so a
    // rejection needs a .catch — a try/catch around the call would no longer see it.
    void buildQueueReminder
      .sweep()
      .catch((err) => console.warn("[build-queue] reminder sweep failed:", err));
    // settled-idle recovery for a turn end herdr never reported as `done`
    void turnEndBackstop
      .sweep()
      .catch((err) => console.warn("[turn-end-backstop] sweep failed:", err));
    // settled restart of sessions spawned with a stale claude.ai-connector setting
    void connectorRestart
      .sweep()
      .catch((err) => console.warn("[connector-restart] sweep failed:", err));
  }, 15_000);
  // Re-run critics whose TECHNICAL failure on the current head is due for its scheduled retry
  // (ReviewService.retryErroredReviews). `session:git` only fires on a change, so a quiet PR whose
  // critic failed would otherwise never be re-considered and its drain would stay paused for good.
  setInterval(() => {
    if (maintenance.active) return;
    const candidates = store.list({ activeOnly: true }).flatMap((session) => {
      const git = prPoller.get(session.id);
      return git ? [{ session, git }] : [];
    });
    void reviewService
      .retryErroredReviews(candidates)
      .catch((err) => console.warn("[review] auto-retry sweep failed:", err));
    void reviewService
      .clearStaleCriticBlocks(candidates)
      .catch((err) => console.warn("[review] critic-block sweep failed:", err));
  }, 60_000);
});
// The standalone critic's enumeration runs on its OWN 60s timer, separate from the 15s
// finalize tick above: a sweep lists every open PR per repo (a forge round-trip), far
// heavier than reading verdict files, so it polls coarsely while verdicts still finalize
// promptly on the shared 15s tick.
let lastCriticSweepAt = 0;
const criticIdleIntervalMs = 300_000;
deferredStarts.push(() => {
  labelGhCalls("critic");
  setInterval(() => {
    if (maintenance.active) return;
    if (graphRateLimit.blocked()) return;
    const now = Date.now();
    // Cold path: no dashboard + no autonomous work → throttle the per-repo PR
    // enumeration to the coarse idle cadence (the cheap 15s verdict-finalize tick
    // above is untouched, so verdicts still settle promptly).
    if (!warm() && now - lastCriticSweepAt < criticIdleIntervalMs) return;
    lastCriticSweepAt = now;
    void standaloneCritic.sweep().catch((err) => console.warn("[critic] sweep failed:", err));
  }, 60_000);
});
// archived sessions: reap any in-flight critic + drop the verdict, and reap any
// in-flight plan reviewer + drop its gate (forget() does both).
events.subscribe((event, data) => {
  if (event === "session:archived") {
    const id = (data as { id: string }).id;
    deliveryFacts.forget(id);
    reviewService.forget(id);
    planGate.forget(id);
    recapService.onArchived(id);
    autoMergedRecapEvidence.delete(id);
    buildQueueReminder.forget(id);
    turnEndBackstop.forget(id);
    apiErrorRetry.forget(id);
    planStopTrigger.forget(id);
    docAgent.onArchived(id);
  }
});

/** A session's live PTY visible buffer via its matched herdr agent, or null (no session / no live
 *  agent / herdr down). Shared by the `readTail` and `pendingAuthUrl` autopilot seams. */
async function readVisibleBuffer(id: string): Promise<string | null> {
  const s = store.get(id);
  if (!s) return null;
  try {
    const live = await matchAgentLive(s, herdr);
    return live ? await herdr.readAsync(live.terminalId, "visible") : null;
  } catch {
    return null;
  }
}

// Judge (#2369): the decision-model seam behind the stop classifier. Armed only when the operator
// BOTH turns the setting on and supplies a key — the key alone is also the eval harness's
// credential, so its presence must not arm a billed production path.
//
// The connection — key, model, base URL, timeout — comes from the environment or from Settings →
// Decision model (#3071), and `judgeSettings` rebuilds the client whenever it changes. Every
// consumer therefore reads `judgeSettings.client()` (or `armedJudge()`) per use and never keeps
// one: a key saved from Settings takes effect on the next call, with no restart. The SETTING is
// read per call too, so the toggle lands on the next classification.
const judgeSettings = new JudgeSettings(
  config.judgeStorePath,
  {
    key: config.judgeApiKey,
    model: config.judgeModel,
    baseUrl: config.judgeBaseUrl,
    timeoutMs: config.judgeDeadlineMs,
  },
  { probe: probeTypeSafeKey, createJudge: createTypeSafeJudge },
);
judgeSettings.load();
/** The judge to use right now, or null when the operator has it switched off or there is no key. */
const armedJudge = () => (config.judgeEnabled ? judgeSettings.client() : null);
// Built unconditionally: it is only a view over the store, and a key can arrive at any moment.
const judgeSpend = new JudgeSpendLedger({
  store,
  // Read live: the operator can move the ceiling from Settings without a restart.
  ceilingUsd: () => config.judgeDailyUsd,
  onCeilingReached: (spentUsd, ceilingUsd) => {
    console.warn(
      `[judge] daily ceiling reached ($${spentUsd.toFixed(4)} of $${ceilingUsd.toFixed(4)}) — ` +
        `falling back to the classifier spawn for the rest of the day.`,
    );
    void push
      .notify({
        kind: "judge_ceiling",
        sessionId: "",
        tag: "judge-ceiling",
        name: "judge",
        judgeSpentUsd: spentUsd,
        judgeCeilingUsd: ceilingUsd,
        cooldownKey: "judge_ceiling",
      })
      .catch((err) => console.warn("[push] judge_ceiling notify failed:", err));
  },
});
{
  const { keySource } = judgeSettings.status();
  const { model, deadlineMs } = judgeSettings.effective();
  if (keySource !== "none") {
    console.log(
      `[judge] key from ${keySource === "env" ? "JEV_API_KEY" : "Settings"}, setting ` +
        `${config.judgeEnabled ? "ON" : "OFF"} — model ${model}, ` +
        `daily ceiling $${config.judgeDailyUsd.toFixed(2)}, deadline ${deadlineMs}ms`,
    );
  } else if (config.judgeEnabled) {
    console.warn(
      "[judge] the stop classifier is on but there is no JEV key (JEV_API_KEY or Settings → " +
        "Decision model) — the judge stays unarmed.",
    );
  }
}

// The judge BEHIND blocked.ts's regexes (#2375). Gated on its own mode, read live per block:
// deliberately independent of `judgeEnabled`, since coupling the two would force an operator who
// only wants the shadow measurement to also change what `classifyStop` does. Shares the judge's
// client and its daily ceiling — one vendor, one bill. Without a key it behaves exactly as `off`,
// so block emission is byte-identical to before this feature landed; wired post-construction
// because the poller is built long before the judge.
poller.blockBackstop = new BlockBackstop({
  judge: () => judgeSettings.client(),
  spend: judgeSpend,
  mode: () => config.blockJudgeMode,
  // Best-effort by contract: the caller swallows a throw rather than lose a block emit.
  log: (row) => store.addBlockJudgeLog(row),
  deadlineMs: () => judgeSettings.effective().deadlineMs,
});
if (config.blockJudgeMode !== "off") {
  console.log(
    `[block-judge] mode ${config.blockJudgeMode}` +
      (judgeSettings.hasKey() ? "" : " — inert until a JEV key is set"),
  );
}

// A Claude turn that died on a transient API error (stream cut / 529 / 5xx) idles with no Stop hook.
// Re-drive it with a backed-off "continue" steer, every Claude session; exhausted → halted on an
// error. Routed ahead of autopilot, which stands down while a retry is armed.
const apiErrorRetry = new ApiErrorRetry({
  getSession: (id) => store.get(id),
  readTranscript: (s) =>
    readTranscriptTailAsync(
      jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir),
    ).catch(() => null), // best-effort: unreadable transcript ⇒ no retry decision this tick
  steer: (id, text) => service.resumeAndReply(id, text, { automatic: true }),
  setHalt: (id, haltedAt) => {
    store.setHaltReason(id, "error", haltedAt);
    events.emit("session:halt", { id, haltReason: "error", haltedAt });
  },
  handBack: (id): Promise<void> => autopilot.onDone(id),
  schedule: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  now: () => Date.now(),
});

// Autopilot: the pre-PR twin of the critic's auto-address loop. When an autopilot-enabled
// session (per-repo default + per-session override) stalls on a procedural gate with no PR
// yet, a transient classifier decides gate (auto-proceed) / question (surface) / finished
// (drive to a PR). Genuine questions pause the session loudly (distinct state + push).
const autopilot = new AutopilotService({
  capacity: (s) => sessionCapacity("autopilot", s),
  store,
  heavySlotWaiting: (id) => heavySlot.waiting(id),
  hasConversation: (s) => service.hasConversation(s),
  forgeKind: (repoPath) => resolveForge(repoPath)?.kind ?? null,
  classify: (tail, taskPrompt, label, taskSessionId) => {
    const env = roleEnv(config.autopilotCli, config.autopilotModel, config.autopilotEffort);
    return classifyStop(
      tail,
      taskPrompt,
      {
        herdr,
        store,
        taskSessionId,
        capacity: capacityCheck,
        capacityInterrupted,
        provider: env.provider,
        model: env.model,
        effort: env.effort,
        operatorLanguage: config.operatorLanguage,
        // #2225: an amendment can change what "on task" and "finished" mean for this session.
        amendments: store.listActiveTaskAmendments(taskSessionId),
        // #2369: null unless the operator armed the judge; read per call so the Settings toggle
        // takes effect on the next classification. On any judge failure classifyStop falls back to
        // the spawn configured above.
        judge: armedJudge(),
        judgeSpend,
      },
      label,
    );
  },
  steer: (id, text) => service.resumeAndReply(id, text, { automatic: true }),
  resume: (id) => service.resume(id, { automatic: true }),
  paneAlive: sessionPaneAlive,
  deferSteer: (id) => service.shouldDeferSteer(id),
  readTail: async (id) => {
    const v = await readVisibleBuffer(id);
    return v === null ? [] : tailLines(v);
  },
  // Pending human-only OAuth authorize URL — autopilot stands down until the operator completes
  // it. A fresh read (not off an event) so onDone/consider re-checks are deterministic. TWO
  // independent sources, first hit wins: the swap-account-aware transcript (MCP OAuth,
  // freshness-gated) and, failing that, a fresh PTY visible read reconstructing a `/login`
  // account-re-login URL (PTY-only — never in the transcript). The `claudeSessionId` precondition
  // gates ONLY the transcript branch, so a `/login` session still reaches the PTY fallback.
  pendingQuestions: async (id) => {
    const s = store.get(id);
    if (!s) return false;
    if (s.agentProvider !== "codex") return poller.currentAsk(id) !== null;
    if (poller.blockSnapshot()[id]?.asks?.length) return true;
    await codexQuestions.refresh(s);
    const visible = await readVisibleBuffer(id);
    if (visible === null) return codexQuestions.pending(id).length > 0;
    return (
      codexQuestions.observe(s, visible).length > 0 ||
      codexQuestionHint(visible) !== null ||
      readCodexQuestionScreen(visible) !== null
    );
  },
  pendingAuthUrl: async (id) => {
    const s = store.get(id);
    if (!s) return null;
    if (s.claudeSessionId) {
      try {
        const u = detectPendingAuthUrl(
          readTranscriptTail(jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir)),
        );
        if (u) return u;
      } catch {
        // best-effort: transcript missing/unreadable → fall through to the PTY source
      }
    }
    const v = await readVisibleBuffer(id); // PTY-only `/login` URL (guarded → null when herdr is down)
    return v === null ? null : detectLoginAuthUrl(v);
  },
  // Any PR (open/merged/closed) stands autopilot down — only a session with NO PR yet is its
  // territory. `state` is "none" when no PR exists; anything else means one does.
  hasPr: (id) => {
    const st = prPoller.snapshot()[id]?.state;
    return st !== undefined && st !== "none";
  },
  // Lightweight completion barrier (#807): mirror forgeOpenPr server-side (no Request) so an
  // agent with no `gh` still registers its pseudo-PR. Self-guarding: an EmptyDiff is a clean
  // "nothing to open" no-op and any other failure is logged, never rejected — so the awaiting
  // autopilot tick can't crash (house rule: no unguarded await on a fallible async).
  openLocalPr: async (id) => {
    try {
      const s = store.get(id);
      if (!s || !s.branch) return;
      const forge = resolveForge(s.repoPath);
      if (!forge || forge.kind !== "local") return; // defensive: only the local forge has no host
      const status = await forge.openPr({
        head: s.branch,
        base: s.baseBranch,
        title: s.name,
        body: s.prompt,
      });
      const me = (await forge.currentUser?.()) ?? null;
      const git: GitState = withIssueUrl(
        annotateHandoff({ kind: forge.kind, ...status }, s.repoPath, me, prPoller.get(s.id)),
        forge,
        s,
      );
      prPoller.set(s.id, git);
      events.emit("session:git", { id: s.id, git });
    } catch (err) {
      if (err instanceof EmptyDiffError) return; // nothing to open — clean no-op
      console.warn("[autopilot] openLocalPr:", err);
    }
  },
  // Deterministic completion verifier (#1009): true when the session's branch has a committed diff
  // vs base. Fails OPEN (returns true) on any git error so a systemic failure can't false-route a
  // genuinely-complete session to needs-human — but logs, so the bypass is observable, not silent.
  hasDiff: async (id) => {
    const s = store.get(id);
    if (!s) return true;
    try {
      return await hasCommittedChanges(s.worktreePath, s.baseBranch, s.branch, s.repoPath);
    } catch (err) {
      console.warn("[autopilot] hasDiff:", err);
      return true;
    }
  },
  // #4584: a recorded stop-gate pass on the current head (fails open on a lookup error, logged).
  checkPass: (id) => stopGate.completionCheck(id),
  prGit: (id) => prPoller.snapshot()[id] ?? null,
  fullAuto: (id) => {
    const s = store.get(id);
    return !!s && isFullAuto(s, store.getRepoConfig(s.repoPath));
  },
  getReview: (id) => store.getReview(id),
  isBackgroundBusy: (id) => poller.isBackgroundBusy(id),
  apiRetryPending: (id) => apiErrorRetry.pending(id),
  authHalted: (id) => apiErrorRetry.authHalted(id),
  // #3426: a critic reviewing the red head holds the CI-fix steer (its findings steer carries it).
  criticReviewing: (id, headSha): boolean => reviewService.ciSteerHeld(id, headSha),
  ciRestartHeld: (id) => ciRestartHolds.held(id),
  refreshPr: (id) => prPoller.pollSession(id),
  pollPrNow: (id) => prPoller.pollNow(id),
  onPause: (id, question) => {
    const s = store.get(id);
    if (!s) return;
    void push.notify({
      kind: "autopilot",
      sessionId: id,
      tag: id,
      name: s.name,
      summary: question,
    });
  },
  onComplete: (id, summary) => {
    const s = store.get(id);
    if (!s) return;
    void push.notify({
      kind: "autopilot-done",
      sessionId: id,
      tag: id,
      name: s.name,
      summary,
    });
  },
  onState: (id) => {
    const s = store.get(id);
    if (s)
      events.emit("session:autopilot", {
        id,
        paused: s.autopilotPaused,
        complete: s.autopilotComplete,
        question: s.autopilotQuestion,
        enabled: s.autopilotEnabled,
      });
  },
  stepCap: config.autopilotStepCap,
  toolUseSince: (id, since) => toolUseSince(hookIngest.snapshot(id), since),
  rebaseCap: config.autoMergeRebaseCap,
});

// Drive autopilot's block handling off the poller events. `session:status`/`session:git`
// no longer fan out here — they flow through the ordered SessionRouter seam (built after
// `drain`) so drain (retire) is awaited before autopilot (steer). Only `session:block`
// stays an independent autopilot subscription.
events.subscribe((event, data) => {
  if (event !== "session:block") return;
  const { id, block } = data as { id: string; block: import("./blocked").BlockReason | null };
  void autopilot.onBlock(id, block).catch((err) => console.warn("[autopilot] onBlock:", err));
});

// Drop autopilot's per-session tracking (incl. the MCP-OAuth stand-down set) when a session is
// archived, so its maps don't leak — mirrors the poller's pruneInactive.
events.subscribe((event, data) => {
  if (event !== "session:archived") return;
  autopilot.forget((data as { id: string }).id);
});

// #4232: an archived session's Postgres clone is dropped (now if the server runs, else on its
// next start / reconcile).
events.subscribe((event, data) => {
  if (event !== "session:archived") return;
  void postgres.releaseSession((data as { id: string }).id);
});

// Readiness greenfield profile (#3107): scans an active-bootstrap repo's must-haves for the drain
// gate. A changed gate (or the exit to `done`) kicks a drain tick; `drain` is declared below and
// only read when a scan lands, long after construction.
const greenfield = new GreenfieldService({
  store,
  resolveForge,
  onChange: (dir) => {
    events.emit("repo-bootstrap:update", { repoPath: dir });
    void withGhCaller("drain", () => drain.tick()).catch((err) =>
      console.warn("[greenfield] tick:", err),
    );
  },
  onAdvance: (dir, phase, sessionId) => onBootstrapAdvance(dir, phase, sessionId),
});
// #3411: a held bootstrap advance waits on the default branch's CI, which moves without a merge.
setInterval(() => {
  void greenfield.refreshPending().catch((err) => console.warn("[greenfield] pending:", err));
}, 60_000);

// #3112: a bootstrap phase moved forward — propose the next attended session (never spawn it).
function onBootstrapAdvance(repoPath: string, phase: number, sessionId: string): void {
  void push.notify({
    kind: "bootstrap_next",
    sessionId,
    tag: `bootstrap:${repoPath}`,
    name: basename(repoPath),
    bootstrapPhase: phase,
    cooldownKey: `bootstrap_next:${repoPath}:${phase}`,
  });
}

// Self-draining work queue (#222): when an auto session's PR merges, archive it and
// spawn the next labeled backlog issue, bounded by the per-repo rails. Pure decision
// core (computeNext) with side effects here; driven off the same poller events.
const drain = new DrainService({
  leitrechner: repoLeitrechner,
  configFetchFailure: repoConfigFetchFailure,
  capacity: capacityCheck,
  startGate: heavySlot,
  bootstrapMustHaves: (repoPath) => greenfield.mustHavesMissing(repoPath),
  store,
  readCodexAuthMode,
  service,
  resolveForge,
  prCache: prPoller, // has snapshot()
  usage: usageLimits, // has limits(now)
  repos: () => listRepos(config.repoRoot).map((r) => r.path),
  frozen: (repoPath) => {
    const slug = githubSlugOf(repoPath);
    return slug !== null && githubReadCache.frozen(slug);
  },
  emitStatus: (status) => events.emit("drain:status", status),
  emitArchived: (id) => events.emit("session:archived", { id }),
  dropPrCache: (id) => prPoller.drop(id),
  emitEpic: (epic) => events.emit("epic:update", epic),
  emitEpicCompleted: (e) => events.emit("epic:completed", e),
  emitEpicCompletedCleared: (key) => events.emit("epic:completed-cleared", key),
  emitLandingGate: (e) => events.emit("epic:landing-gate", e),
  // #2858: a landing no pass read and no current snapshot holds (auto-merge/drain off, draft mode,
  // non-GitHub forge) — the GET's shared per-minute read, and only while a client is there to see it.
  landingPrFallback: (repoPath, forge, branch) =>
    presence.hasClients() ? landingPrCache.read(forge, repoPath, branch) : null,
  // A brand-new session's agent is only just starting — its scratchpad can't hold artifacts
  // yet, so seed hasScratchpadFiles=false (#1164). The live truth thereafter rides the
  // session:status (idle/done) push and the /api/sessions list enrichment.
  emitSessionNew: (s) => events.emit("session:new", { ...s, hasScratchpadFiles: false }),
  onTargetRepoUnregistered: ({ repoPath, issue, slug }) => {
    store.addSignal({
      repoPath,
      sessionId: null,
      kind: "target_repo_unregistered",
      payload: JSON.stringify({ issue, slug }),
    });
    events.emit("repo:target-repo-unregistered", { repoPath, issue, slug });
  },
  // #1071: wire rebase cap + real rebaseLandingBranch (mirrors autopilot/automerge wiring).
  rebaseCap: config.autoMergeRebaseCap,
  // #1838: surface a genuine-conflict landing pause to the operator via push.
  notify: (input) => push.notify(input),
  // #2805: periodic REST writes (landing CI re-run, stack composition) skip during a write backoff.
  restWritesBlocked: () => restWriteRateLimit.blocked(),
  // #2873: a settled landing PR is re-read only when the PR fingerprint moves (or every 15 min);
  // a current open-PR snapshot can answer it without a per-head lookup.
  prFreshness,
  openPrSnapshot,
  // A spawn whose labels call for a capability this machine lacks (`requires-macos`,
  // `requires-android-sdk`), or whose epic names another machine, goes to that machine
  // (src/drain-placement.ts).
  machines: drainMachinePort({
    store,
    decide: {
      store,
      capabilities,
      instances: remoteInstances,
      platform: instancePlatform(),
      load: () => {
        const snapshot = readHostLoad(store.countRunningSessions());
        return snapshot ? hostLoadReport(snapshot, Date.now()) : null;
      },
    },
    instances: remoteInstances,
    sessions: remoteSessions,
    dispatcher: remoteDispatch,
    resolveForge,
  }),
});

// Drive the drain's archived/review handling off the poller events. `session:git`/`session:status`
// flow through the ordered SessionRouter seam below (drain before autopilot); only the
// archived/review side-effects stay independent drain subscriptions.
events.subscribe((event, data) => {
  if (event === "session:archived") {
    const { id } = data as { id: string };
    void drain.onArchived(id).catch((err) => console.warn("[drain] onArchived:", err));
    // #3107: a merged PR in an active-bootstrap repo re-scans its greenfield readiness; a bootstrap
    // session's merge also advances the repo's phase (#3110).
    const s = store.get(id);
    if (s?.archiveReason === "merged") onBootstrapRepoMerge(store, greenfield, s);
  } else if (event === "session:review") {
    const { id } = data as { id: string };
    void drain.onReview(id).catch((err) => console.warn("[drain] onReview:", err));
  } else if (event === "session:shelved") {
    const { id, shelved } = data as { id: string; shelved: boolean };
    if (!shelved)
      void drain.onUnshelved(id).catch((err) => console.warn("[drain] onUnshelved:", err));
  }
});
// An attended bootstrap session's forge merge archives as "operator" (only auto sessions are
// reaped as "merged"), so hold its phase advance on the merge itself. Idempotent with the above.
onSessionGit(({ id, git }) => {
  if (git.state !== "merged") return;
  const s = store.get(id);
  if (s?.bootstrap) onBootstrapRepoMerge(store, greenfield, s);
});

// #3112: heal every bootstrap phase advance a restart lost (a merge or epic approval persisted, the
// phase write not). Before the first drain tick reads the gate; the re-scan runs the exit check and
// resolves a held CI advance (#3411).
for (const { repoPath } of reconcileBootstrapPhases(store)) {
  events.emit("repo-bootstrap:update", { repoPath });
  void greenfield.refresh(repoPath).catch((err) => console.warn("[greenfield]:", err));
}

// #1094: one ordered "what happens next" seam. `session:status`/`session:git` used to fan out to
// two fire-and-forget subscriptions (drain retire + autopilot steer) that interleaved within a
// single poller tick and raced. The router builds the shared per-session snapshot once and dispatches
// consumers in order, AWAITING each — drain (retire) before autopilot (steer) — so a ready session is
// retired/handed off before autopilot spends a classify on it, and autopilot never steers a row drain
// is about to archive. autoMerge + every other session:git/status subscriber stay independent.
const sessionRouter = new SessionRouter(
  { getSession: (id) => store.get(id) },
  [
    { name: "drain", handle: (change) => drain.handle(change) },
    apiErrorRetry,
    { name: "autopilot", handle: (change) => autopilot.handle(change) },
  ] satisfies SessionConsumer[],
  {
    // Plan-gate is an independent status side-effect (not a [drain,autopilot] consumer): a
    // planning-phase session that just settled likely finished writing .shepherd-plan.md → kick the
    // adversarial review. Fires BEFORE the awaited consumer chain so a slow/hanging drain pump can
    // never starve it (#1193); consider() is self-contained and claims its slot synchronously.
    // Also re-fires on the idle settle edge for the revise loop (a session that reworks its plan
    // after `changes_requested` settles to idle, not done) — see shouldConsiderOnSettle (#1610).
    onStatusIndependent: (change) => {
      const sess = change.snapshot.session;
      const prior = store.getPlanGate(sess.id);
      if (shouldConsiderOnSettle(change.status, sess.planPhase, prior?.decision))
        void planGate.consider(sess).catch((err) => console.warn("[plan-gate] consider:", err));
      // #2224: an APPROVED gate's plan can still be rewritten — by the operator, or by an agent
      // replanning mid-execution. Re-hash it on the same settle edge (never per tick) so the UI can
      // say the live plan no longer matches what was signed off, and offer a re-review.
      if (shouldCheckPlanDrift(change.status, prior))
        void planGate
          .noteLivePlan(sess)
          .catch((err) => console.warn("[plan-gate] noteLivePlan:", err));
    },
  },
);
events.subscribe((event, data) => {
  if (event === "session:status") {
    const { id, status } = data as { id: string; status: string };
    // The real turn-end edge landed → stand the backstop down for this resting episode, so a
    // healthy session never pays a redundant autopilot classify 2 minutes later.
    if (status === "done") turnEndBackstop.markDelivered(id);
    // Arm the backstop's evidence gate + end its resting episode from the poller's 1 Hz transitions,
    // not just its own coarse 15s sweep sample: `status` is a point-in-time level, so a working
    // burst between two sweeps is invisible to the sample (the #1617 problem, same shape as
    // buildQueueReminder.markRan above). Without this a short turn never arms the gate, a stale
    // `delivered` suppresses the NEXT turn's genuinely lost edge, and a carried-over settle clock
    // fires the backstop mid-turn against a half-written plan.
    if (status === "running" || status === "blocked") {
      turnEndBackstop.markActive(id);
      planStopTrigger.cancel(id);
    }
    void sessionRouter
      .onStatus(id, status)
      .catch((err) => console.warn("[session-router] onStatus:", err));
  } else if (event === "session:git") {
    const { id, git } = data as { id: string; git: import("./forge/types").GitState };
    void sessionRouter.onGit(id, git).catch((err) => console.warn("[session-router] onGit:", err));
  }
});
// Slow sweep: catch newly-labeled issues and resumed-usage windows (~30s).
deferredStarts.push(() => {
  labelGhCalls("drain");
  setInterval(() => {
    if (maintenance.active) return;
    void drain.tick().catch((err) => console.warn("[drain] tick:", err));
  }, 30_000);
});

// Hourly: archive sessions that stopped working a week ago and have nothing left in flight —
// the only path that retires a settled session whose PR never merged (#1156). Constructed here,
// after `drain`, because it must claim through DrainService: without `retainClaim` this teardown
// would read to `onArchived` as an operator ABANDON and release the issue's claim label.
// Disable with SHEPHERD_SESSION_AUTO_ARCHIVE=0 or setting sessionAutoArchiveEnabled="0".
const sessionArchiver = new SessionArchiver({
  store,
  resolveForge,
  // The poller owns claude-process liveness; the archiver only reads its verdicts, and only
  // acts on a `husk` backed by a recent successful sweep.
  livenessOf: (id) => poller.livenessOf(id),
  livenessFreshAt: () => poller.livenessFreshAt(),
  // The same predicate restore() gates on, so the sweep can never archive a session the operator
  // would then be unable to bring back.
  canRespawnConversation: (s) => service.canRespawnConversation(s),
  retainClaim: (id) => drain.retainClaim(id),
  archive: (id, reason) => service.archive(id, undefined, reason, true),
  dropPrCache: (id) => prPoller.drop(id),
  emitArchived: (id) => events.emit("session:archived", { id }),
});
deferredStarts.push(() => {
  labelGhCalls("session-archiver");
  // First sweep a minute in: late enough for the liveness sweep to have produced verdicts (without
  // them every candidate fails the husk gate and the tick is wasted), early enough that a restart
  // loop can still make progress on a backlog.
  setTimeout(() => void sessionArchiver.tick(), 60_000);
  sessionArchiver.start();
});

const autoMerge = new AutoMergeService({
  capacity: (s) => sessionCapacity("automerge", s),
  store,
  service: {
    archive: (id, reapKeys, reason) => service.archive(id, reapKeys, reason, true),
    reply: (id, text) => service.reply(id, text, { automatic: true }),
    resume: (id) => service.resume(id, { automatic: true }),
    resolveMerging: (id, didMerge) => service.resolveMerging(id, didMerge),
  },
  resolveForge,
  worktree, // has behindBase
  prCache: prPoller,
  paneAlive: sessionPaneAlive,
  deferSteer: (id) => service.shouldDeferSteer(id),
  repos: () => listRepos(config.repoRoot).map((r) => r.path),
  emitStatus: (status) => events.emit("automerge:status", status),
  emitArchived: (id) => events.emit("session:archived", { id }),
  dropPrCache: (id) => prPoller.drop(id),
  noteMergedForRecap: ({ sessionId, prNumber, headSha }) => {
    autoMergedRecapEvidence.set(sessionId, { prNumber, headSha });
  },
  retainClaim: (id) => drain.retainClaim(id),
  refreshManualSteps: (s, prNumber) => refreshManualSteps(manualStepsRefreshDeps, s, prNumber),
  materializeManualSteps,
  rebaseCap: config.autoMergeRebaseCap,
});

// Per-session merge-train error flags, derived live from the automerge:status stream so a
// stuck train run is visible without a forge round-trip (AutoMergeService.snapshot() is
// async). A "merge_error"/"rebase_cap" status marks its session; any other state for that
// session clears it.
const mergeErrorSessions = new Set<string>();
events.subscribe((event, data) => {
  if (event !== "automerge:status") return;
  const s = data as { state: string | null; sessionId: string | null };
  if (!s.sessionId) return;
  if (s.state === "merge_error" || s.state === "rebase_cap") mergeErrorSessions.add(s.sessionId);
  else mergeErrorSessions.delete(s.sessionId);
});

// Drive the merge train off the same poller/critic events the rest of the system emits.
events.subscribe((event, data) => {
  if (event === "session:git") {
    const { id } = data as { id: string };
    void autoMerge.onGit(id).catch((err) => console.warn("[automerge] onGit:", err));
  } else if (event === "session:review") {
    const { id } = data as { id: string };
    void autoMerge.onReview(id).catch((err) => console.warn("[automerge] onReview:", err));
  } else if (event === "session:status") {
    const { id } = data as { id: string };
    void autoMerge.onStatus(id).catch((err) => console.warn("[automerge] onStatus:", err));
  }
});
deferredStarts.push(() => {
  labelGhCalls("auto-merge");
  setInterval(() => {
    if (maintenance.active) return;
    void autoMerge.tick().catch((err) => console.warn("[automerge] tick:", err));
  }, 30_000);
});
// Re-engage idle full-auto sessions stuck on an open+red PR. A timer is the one trigger that
// re-fires on an UNCHANGED red head (the PR poller emits no `session:git` without a state change),
// so this owns the sustained re-engagement that onGit/considerCi structurally cannot deliver.
deferredStarts.push(() => {
  labelGhCalls("autopilot");
  setInterval(() => {
    if (maintenance.active) return;
    void autopilot.tick().catch((err) => console.warn("[autopilot] tick:", err));
  }, 30_000);
});

const holdService = new HoldReasonService({
  store,
  events,
  gitSnapshot: () => prPoller.snapshot(),
  reviewSnapshot: () => reviewService.snapshot(),
  gateSnapshot: () => planGate.snapshot(),
  recapSnapshot: () => recapService.snapshot(),
  epicRetire: store,
  onChange: (id, hold) => events.emit("session:hold", { id, hold }),
});

const draftReconcile = new DraftReconcileService({
  store,
  resolveForge,
  prCache: prPoller,
  pollSession: (id) => prPoller.pollSession(id),
  emitStatus: (s) => events.emit("draftreconcile:status", s),
});

// Drive draft-reconcile off the same poller/critic events automerge uses.
events.subscribe((event, data) => {
  if (event === "session:git") {
    const { id } = data as { id: string };
    void draftReconcile.onGit(id).catch((err) => console.warn("[draft-reconcile] onGit:", err));
  } else if (event === "session:review") {
    const { id } = data as { id: string };
    void draftReconcile
      .onReview(id)
      .catch((err) => console.warn("[draft-reconcile] onReview:", err));
  } else if (event === "session:status") {
    const { id } = data as { id: string };
    void draftReconcile
      .onStatus(id)
      .catch((err) => console.warn("[draft-reconcile] onStatus:", err));
  }
});
deferredStarts.push(() => {
  labelGhCalls("draft-reconcile");
  setInterval(() => {
    if (maintenance.active) return;
    void draftReconcile.tick().catch((err) => console.warn("[draft-reconcile] tick:", err));
  }, 30_000);
});
// Note: draftreconcile:status is forwarded to websocket clients automatically via
// the EventHub subscribe in server.ts (ws.data.kind === "events" path), just as
// automerge:status is — no additional forwarding needed.

// Capture block/stall signals (incident metrics, maintain loop, Operator Assistant).
attachSignalCapture(events, store);
// Issue #1136: the synchronous block-and-clean helpers (namer / autopilot / verify-key) stop their
// spawn in a `finally`, so they leave NO husk on a CLEAN exit — but a server restart mid-poll skips
// that finally, orphaning an interactive `claude` that idles at the prompt forever (the husk-only
// reaper spares it as a live non-shell proc). They track no inflight and none is running at this
// synchronous boot point, so an empty owned set is correct: close every prior-lifetime orphan by
// label prefix. Space-prefixed / multi-word labels can't collide with an `[a-z0-9-]` session slug.
deferredStarts.push(() => {
  // Fire-and-forget: `reapTransientByLabel` is async now (issue #1553) but internally guarded
  // (never rejects), and the thunk must stay `() => void` — `deferredStarts` is consumed
  // synchronously, so an async thunk would trip `no-misused-promises`. Boot need not block on
  // this best-effort orphan cleanup.
  void reapTransientByLabel(herdr, NAMER_LABEL, new Set(), "[namer]");
  void reapTransientByLabel(herdr, AUTOPILOT_LABEL, new Set(), "[autopilot]");
  void reapTransientByLabel(herdr, VERIFY_KEY_LABEL, new Set(), "[verify-key]");
  void reapTransientByLabel(herdr, RECOMMEND_LABEL, new Set(), "[recommend]");
  void reapTransientByLabel(herdr, SHAPE_LABEL, new Set(), "[shape]");
  void reapTransientByLabel(herdr, STEERING_LABEL, new Set(), "[steering]");
  void reapTransientByLabel(herdr, STUCK_REPORT_LABEL, new Set(), "[stuck-report]");
  void reapTransientByLabel(herdr, REQUIREMENTS_LABEL, new Set(), "[requirements]");
  void reapTransientByLabel(herdr, PROTECT_PROPOSE_LABEL, new Set(), "[protect-paths]");
  // Retired helpers (#3139): close any tab a pre-retirement lifetime left behind.
  for (const legacy of ["__distill__", "__optimize__", "__merge__"])
    void reapTransientByLabel(herdr, legacy, new Set(), "[retired-helper]");
});
const gitignoreAdopter = new GitignoreAdopter({ worktree, resolveForge });
// Daily: prune archived sessions, prune old signals.
// Backups (#1080) are considered stale once the newest successful snapshot is older than this.
// Tunable default — NOT load-bearing. Note: this is only SAMPLED once per daily sweep, so the
// worst-case detection latency is ~24h regardless of the threshold.
const BACKUP_STALENESS_MS = 3 * 60 * 60 * 1000;

/**
 * Read-only staleness probe for the external backup timer. Runs inside the daily sweep so no
 * snapshot I/O ever touches the event loop. A host is only checked if it's *expected* to back up:
 * provision/update writes a `.backup-configured` marker when it enables the timer, so a macOS /
 * core-only box (no marker) stays silent, while a Linux box whose backup is broken from its very
 * first run (marker present, no `.last-success`) IS flagged. Alerts via three channels: a
 * guaranteed log line (visible even with no push subscription), a durable `backup_stale` signal
 * row, and a best-effort web push.
 */
const checkBackupStaleness = async (): Promise<void> => {
  let markerAgeMs: number;
  try {
    const st = await stat(backupConfiguredMarker());
    markerAgeMs = Date.now() - st.mtimeMs;
  } catch {
    return; // no marker → backups never configured on this host → stay silent
  }
  // Grace window: a freshly-configured host (marker younger than the staleness threshold) hasn't had
  // a chance to run its first backup — the timer's first fire is at the next hour boundary while the
  // boot+10s sweep would otherwise see no `.last-success` and cry stale. Suppress until the window
  // passes (provision/update also kick one backup immediately, so this is the race-free backstop).
  if (markerAgeMs < BACKUP_STALENESS_MS) return;
  let ageMs: number | null = null;
  try {
    const iso = (await readFile(lastSuccessMarker(), "utf8")).trim();
    const ts = Date.parse(iso);
    if (!Number.isNaN(ts)) ageMs = Date.now() - ts;
  } catch {
    ageMs = null; // marker present but never a successful run
  }
  const stale = ageMs === null || ageMs > BACKUP_STALENESS_MS;
  if (!stale) return;
  const staleHours = ageMs === null ? null : Math.floor(ageMs / (60 * 60 * 1000));
  console.warn(
    `[backup] STALE: ${ageMs === null ? "no successful backup yet" : `newest snapshot ~${staleHours}h old`} — the backup timer may be failing.`,
  );
  store.addSignal({
    repoPath: HOST_SIGNAL_REPO,
    sessionId: null,
    kind: "backup_stale",
    payload: JSON.stringify({ ageMs, thresholdMs: BACKUP_STALENESS_MS }),
  });
  void push
    .notify({
      kind: "backup_stale",
      sessionId: "",
      tag: "backup-stale",
      name: "backup",
      staleHours: staleHours ?? undefined,
      cooldownKey: "backup_stale",
    })
    .catch((err) => console.warn("[push] backup_stale notify failed:", err));
};

/** One missed night trips it. Deliberately tighter than the release gate's 48h
 *  max-age, so the operator hears about a dead nightly BEFORE it blocks a release
 *  — the failure mode this exists to end is a gate discovering the problem weeks
 *  late. The daily sweep means worst-case detection latency is ~24h regardless. */
const ONBOARDING_STALENESS_MS = 30 * 60 * 60 * 1000;

/**
 * Read-only staleness probe for the nightly onboarding harness — the exact sibling of
 * `checkBackupStaleness`, and closing the same class of hole. In Aug 2026 the nightly
 * aborted on a leaked lock in under a second, every night for 21 nights, and nothing
 * anywhere said a word; a release gate finally noticed three weeks later.
 *
 * Only a host that is *expected* to run the harness is checked — the systemd timer unit
 * has to exist — so a laptop or a core-only box stays silent while the Incus host that
 * genuinely stopped gets flagged. A host with the timer but no marker at all IS flagged:
 * "it has never once completed a run" is precisely the state worth shouting about.
 *
 * The marker is liveness, not health: a red run still writes it, because a red run
 * already shouts through the rolling issue and a red commit status. Alerts on the same
 * three channels as the backup probe — a guaranteed log line, a durable signal row, and
 * a best-effort web push.
 */
const checkOnboardingStaleness = async (): Promise<void> => {
  try {
    await stat(onboardingTimerUnit());
  } catch {
    return; // no nightly timer on this host → nothing is expected → stay silent
  }
  let contents: string | null;
  try {
    contents = await readFile(onboardingLastRunMarker(), "utf8");
  } catch {
    contents = null; // timer installed but no run has ever completed
  }
  const ageMs = onboardingRunAgeMs(contents);
  if (ageMs !== null && ageMs <= ONBOARDING_STALENESS_MS) return;
  const staleHours = ageMs === null ? null : Math.floor(ageMs / (60 * 60 * 1000));
  console.warn(
    `[onboarding] STALE: ${ageMs === null ? "no harness run has ever completed" : `newest run ~${staleHours}h old`} — the nightly may not be running.`,
  );
  store.addSignal({
    repoPath: HOST_SIGNAL_REPO,
    sessionId: null,
    kind: "onboarding_stale",
    payload: JSON.stringify({ ageMs, thresholdMs: ONBOARDING_STALENESS_MS }),
  });
  void push
    .notify({
      kind: "onboarding_stale",
      sessionId: "",
      tag: "onboarding-stale",
      name: "onboarding",
      staleHours: staleHours ?? undefined,
      cooldownKey: "onboarding_stale",
    })
    .catch((err) => console.warn("[push] onboarding_stale notify failed:", err));
};

const runDailySweep = (opts?: { skipTmpSweep?: boolean }) => {
  if (maintenance.active) return;
  if (config.sessionHousekeepingEnabled)
    store.pruneArchivedSessions({
      maxAgeMs: SESSION_RETENTION_MS,
      keepNewest: SESSION_RETENTION_KEEP,
    });
  // Permanent daily counts, then the prune of the signals, reviewer_spawns and delivery_facts rows
  // they are taken from. A failed rollup skips that prune.
  rollupThenPrune(store, Date.now());
  // Maintain-loop diagnosis runs (#2157); same 90-day window. Only COMPLETED rows are eligible —
  // an in-flight row is the boot-adoption set, and dropping one would strand its worktree.
  store.pruneMaintainRuns(Date.now() - REVIEWER_SPAWN_RETENTION_MS);
  // Scrape timeline history; pruned on a 90-day window matching the caps/credit tables.
  store.pruneUsageHistory(Date.now() - USAGE_HISTORY_RETENTION_MS);
  // Judge spend (#2369): day-keyed rows have no parent to cascade from, so this is the only thing
  // that ever removes one.
  store.pruneJudgeSpend(dayKeyBefore(Date.now(), config.judgeSpendRetentionDays));
  // Backstop log (#2375): same reasoning, shorter window — these rows carry terminal tails.
  store.pruneBlockJudgeLog(Date.now() - config.blockJudgeLogRetentionDays * 24 * 60 * 60 * 1000);
  // Up Next readiness cache (#2535): content-addressed rows with no parent — same reasoning.
  store.pruneReadiness(Date.now() - config.upNextReadinessRetentionDays * 86_400_000);
  // Skip on the boot-time run: fireTmpSweep("boot") already ran the fallow/worktree
  // sweep seconds earlier, so re-running it here only duplicates the work (and the log).
  if (!opts?.skipTmpSweep) fireTmpSweep("daily");
  // Read-only backup-staleness probe (#1080); fire-and-forget so it never blocks the sweep.
  void checkBackupStaleness();
  // Same, for the nightly onboarding harness — the host-health probe that would have
  // caught the Aug 2026 outage on night two instead of week three.
  void checkOnboardingStaleness();
};
deferredStarts.push(() => {
  setTimeout(() => runDailySweep({ skipTmpSweep: true }), 10_000); // once shortly after boot
  setInterval(runDailySweep, 24 * 60 * 60 * 1000);
});

// recompute live limit % from local JSONL ~every 30s; push to clients
attachUsagePush(events, store, push);
attachCreditsPush(events, store, push);

/**
 * Wrap an async background task for a timer callback. `setTimeout`/`setInterval` expect
 * `() => void`, so handing them a bare async fn floats its promise: a rejection escapes as an
 * unhandled rejection instead of being logged. Every periodic tick below is best-effort — a
 * failed check must log and let the next tick retry, never take the process down.
 */
const timerTask = (label: string, fn: () => Promise<unknown>) => () => {
  // Registered with the loop watchdog so a stall report can name a background tick, not just the
  // HTTP requests that happened to be in flight around it.
  const settled = opStart(`timer ${label}`);
  void fn()
    .catch((err) => console.warn(`[${label}] tick failed:`, err))
    .finally(settled);
};

// Weekly steering digest (#4176): an hourly due-check (first one 10 min after boot, clear of the
// startup burst). Due-ness is read from the stored reports, so a restart loses nothing.
const steeringWeeklyTick = timerTask("steering-weekly", () => steeringReports.tickWeekly());
setTimeout(
  () => {
    steeringWeeklyTick();
    setInterval(steeringWeeklyTick, 60 * 60 * 1000);
  },
  10 * 60 * 1000,
);

// Periodic stuck report (#4600): the same hourly due-check, first one 15 min after boot so it never
// lands with the steering tick. Due-ness is read from the stored reports.
const stuckReportTick = timerTask("stuck-report-weekly", () => stuckReports.tickWeekly());
setTimeout(
  () => {
    stuckReportTick();
    setInterval(stuckReportTick, 60 * 60 * 1000);
  },
  15 * 60 * 1000,
);

// Base-moved notice (#2589): steer idle agents whose base branch gained commits they lack. The
// service drops a tick that lands while the previous pass is still fetching.
const baseDrift = new BaseDriftService({
  store,
  git: {
    baseTip: (repoPath, base) => worktree.baseTip(repoPath, base),
    missing: (s, tip, exclude, max) =>
      worktree.commitsMissingFromHead(s.repoPath, s.worktreePath, tip, exclude, max),
  },
  steer: (id, text) => service.reply(id, text, { automatic: true }),
  rebaseOwned: (s) =>
    s.mergingSince !== null ||
    (prPoller.get(s.id)?.state === "open" && autopilot.rebasesWhenBehind(s)),
  stewardDefers: (s) => stewardDefers(store.getRepoConfig(s.repoPath), prPoller.get(s.id)),
  prState: (id) => prPoller.get(id)?.state,
  refreshPr: (id) => prPoller.pollNow(id),
});
deferredStarts.push(() => {
  setInterval(
    timerTask("base-drift", () => baseDrift.sweep()),
    BASE_DRIFT_INTERVAL_MS,
  );
});

// Re-entrancy guard: a release can still be awaiting service.create() when the next
// 30s tick fires; without this a second tick re-reads the not-yet-removed head task and
// double-spawns it (or errors with agent_name_taken). Mirrors the `calibrating` flag below.
let releasingHeld = false;
deferredStarts.push(() => {
  setInterval(
    timerTask("usage", async () => {
      await accountIndex.refresh(Date.now());
      await pollCodexCapacity();
      events.emit("usage:limits", usageLimits.limits(Date.now()));
      // Restore the operator's default CLI once the provider a capacity failover switched away
      // from has weekly headroom again. Synchronous and self-guarding (no-op unless a failover
      // is active), so it needs no re-entrancy flag of its own.
      releaseProviderFailover({ store, usageLimits }, Date.now());
      if (releasingHeld) return; // prior release still draining — skip this tick's release
      releasingHeld = true;
      try {
        await releaseHeldTasks(
          {
            store,
            service,
            usageLimits,
            events,
            resolveForge,
            codexCapacity: codexReady,
            taskDeps: { store, prGit: (id) => prPoller.get(id) },
            startGate: heavySlot,
            hasRoom: () =>
              hasStartRoom({
                store,
                backgroundBusy: { snapshot: () => poller.backgroundBusySnapshot() },
                workingBlocked: { snapshot: () => poller.workingBlockedSnapshot() },
              }),
          },
          {
            enabled: config.usageHoldEnabled,
            holdPct: config.usageHoldPct,
            autoRelease: config.usageHoldAutoRelease,
          },
          Date.now(),
        );
      } catch (e) {
        console.warn("[held] release failed:", e);
      } finally {
        releasingHeld = false;
      }
    }),
    30_000,
  );
});

function interruptedSessionKey(s: Session): string | null {
  if (s.agentProvider !== "codex" || !s.providerSessionId) return null;
  const hit = capacityRollouts.resolve({
    trackingId: s.id,
    worktreePath: s.worktreePath,
    source: "cli",
    providerSessionId: s.providerSessionId,
  });
  if (!hit) return null;
  const tail = readTranscriptTail(hit.path);
  return codexCapacityInterrupted(tail) ? createHash("sha256").update(tail).digest("hex") : null;
}

function capacityHelperEnvironment(owner: CapacityIntent["owner"]): RoleEnvironment | null {
  switch (owner) {
    case "plan":
      return roleEnv(config.plannerCli, config.plannerModel, config.plannerEffort);
    case "review":
    case "standalone":
      return roleEnv(config.criticCli, config.criticModel, config.criticEffort);
    case "classifier":
      return roleEnv(config.autopilotCli, config.autopilotModel, config.autopilotEffort);
    case "docs":
    case "docsRetarget":
      return roleEnv(config.docAgentCli, config.docAgentModel, config.docAgentEffort);
    case "maintain":
      return roleEnv(config.maintainCli, config.maintainModel, config.maintainEffort);
    default:
      return null;
  }
}

function capacitySessionCurrent(intent: CapacityIntent, helper: boolean): boolean {
  const s = store.get(intent.target);
  if (!s || isUsagePaused(s) || s.status === "archived" || s.autopilotPaused) return false;
  if (!helper && ((s.agentProvider ?? "claude") !== intent.provider || s.model !== intent.model))
    return false;
  return true;
}

function capacityIntentCurrent(intent: CapacityIntent): boolean {
  const helper = capacityHelperEnvironment(intent.owner);
  if (helper && (helper.provider !== intent.provider || helper.model !== intent.model))
    return false;
  if (["docs", "docsRetarget"].includes(intent.owner) && !config.docAgentEnabled) return false;
  if (intent.owner === "maintain" && !config.maintainLoopEnabled) return false;
  if (
    [
      "session",
      "autopilot",
      "classifier",
      "plan",
      "planFindings",
      "planRelease",
      "review",
      "reviewFindings",
      "automerge",
      "buildQueue",
      "docsRetarget",
    ].includes(intent.owner)
  ) {
    return capacitySessionCurrent(intent, !!helper);
  }
  return true;
}

async function resumeInterruptedCapacitySession(
  s: Session,
  fingerprint?: string,
): Promise<boolean> {
  if (fingerprint !== interruptedSessionKey(s) || !service.hasConversation(s)) return true;
  if (
    !(await service.resumeAndReply(
      s.id,
      "Codex capacity is available again. Continue the interrupted task from its current state.",
      { automatic: true },
    ))
  )
    return false;
  store.setSetting(`codexCapacityResume:${s.id}`, fingerprint!);
  return true;
}

async function resumeCapacityOwner(intent: CapacityIntent, s: Session | null): Promise<boolean> {
  switch (intent.owner) {
    case "plan":
      await planGate.consider(s!);
      break;
    case "planFindings":
    case "planRelease":
      await planGate.resumeCapacity(s!, intent.fingerprint, intent.owner);
      break;
    case "review": {
      const git = prPoller.get(s!.id);
      if (!git) return false;
      await reviewService.consider(s!, git);
      break;
    }
    case "reviewFindings": {
      const git = prPoller.get(s!.id);
      if (!git) return false;
      await reviewService.resumeCapacity(s!, git, intent.fingerprint);
      break;
    }
    case "session":
      return resumeInterruptedCapacitySession(s!, intent.fingerprint);
    case "autopilot":
    case "classifier":
      await autopilot.onDone(s!.id);
      await autopilot.tick();
      break;
    case "buildQueue":
      await buildQueueReminder.sweep();
      break;
    case "automerge":
      await autoMerge.pump(s!.repoPath);
      break;
    case "drain":
      await drain.tick();
      break;
    default:
      return resumeCapacityHelper(intent);
  }
  return true;
}

async function resumeCapacityHelper(intent: CapacityIntent): Promise<boolean> {
  switch (intent.owner) {
    case "docsRetarget":
      if (config.docAgentEnabled) return docAgent.resumeCapacity(intent.target, intent.fingerprint);
      break;
    case "docs":
      if (config.docAgentEnabled) await docAgent.consider(intent.target);
      break;
    case "standalone":
      await standaloneCritic.sweep();
      break;
    case "maintain":
      if (config.maintainLoopEnabled)
        await maintainService.resumeCapacity(intent.fingerprint ?? "");
      break;
  }
  return true;
}

async function pollCodexCapacity(): Promise<void> {
  if (readCodexAuthMode() === "apikey") return;
  const live = await herdr.listAsync();
  await codexReset.refresh();
  for (const s of store.list({ activeOnly: true })) {
    if (
      s.agentProvider !== "codex" ||
      s.status === "running" ||
      isUsagePaused(s) ||
      s.autopilotPaused ||
      s.autopilotComplete ||
      !(s.auto || (s.autopilotEnabled ?? store.getRepoConfig(s.repoPath).autopilotEnabled))
    )
      continue;
    const fingerprint = interruptedSessionKey(s);
    if (fingerprint && store.getSetting(`codexCapacityResume:${s.id}`) !== fingerprint)
      codexCapacity.defer({
        owner: "session",
        key: `session:${s.id}`,
        target: s.id,
        provider: "codex",
        model: s.model,
        fingerprint,
      });
  }
  codexCapacity.prune(capacityIntentCurrent);
  const demand =
    codexCapacity
      .pending()
      .some((i) => !i.accountId || i.accountId === codexReset.currentAccountId()) ||
    store
      .listHeldTasks()
      .some(
        (t) =>
          t.input.agentProvider === "codex" &&
          (!store.getSetting(`codexHeldAccount:${t.id}`) ||
            store.getSetting(`codexHeldAccount:${t.id}`) === codexReset.currentAccountId()),
      ) ||
    store
      .list({ activeOnly: true })
      .some(
        (s) =>
          s.agentProvider === "codex" &&
          live.some((a) => a.terminalId === s.herdrAgentId && a.agentStatus === "working"),
      ) ||
    store
      .listReviewerSpawns()
      .some(
        (r) =>
          r.reviewerProvider === "codex" &&
          r.completedAt === null &&
          live.some((a) => a.cwd === r.worktreePath && a.agentStatus === "working"),
      );
  await codexReset.ensureCapacity(demand);
  await codexCapacity.reconcile(async (intent) => {
    const s = store.get(intent.target);
    if (
      [
        "session",
        "autopilot",
        "classifier",
        "plan",
        "planFindings",
        "planRelease",
        "review",
        "reviewFindings",
        "automerge",
        "buildQueue",
      ].includes(intent.owner)
    ) {
      if (!s || isUsagePaused(s) || s.status === "archived" || s.autopilotPaused) return true;
      if (s.status === "running") return false;
      const taskOwner = !["plan", "review", "classifier"].includes(intent.owner);
      if (
        taskOwner &&
        ((s.agentProvider ?? "claude") !== intent.provider || s.model !== intent.model)
      )
        return true;
    }
    return resumeCapacityOwner(intent, s);
  });
}
deferredStarts.push(() => {
  void pollCodexCapacity()
    .then(() => events.emit("usage:limits", usageLimits.limits(Date.now())))
    .catch((err) => console.warn("[codex-capacity] boot:", err));
});

// One coordinator owns the boot probe, reset-aware cadence, manual refreshes, and the sole timer.
// Account indexing runs inside UsageLimitsService.calibrate's refresh lifecycle so an index failure
// is published as a failed refresh just like a probe failure.
const usageCalibration = new UsageCalibrationCoordinator({
  usage: usageLimits,
  refreshIndex: (now) => accountIndex.refresh(now),
  publish: (limits) => events.emit("usage:limits", limits),
  maintenanceActive: () => maintenance.active,
});
deferredStarts.push(() => usageCalibration.start());
const refreshUsage = async () => {
  await codexReset.refresh();
  const result = await usageCalibration.refresh();
  events.emit("usage:limits", usageLimits.limits(Date.now()));
  return { ...result, limits: usageLimits.limits(Date.now()) };
};

// watch origin/main for new commits and push the result to clients; the badge in
// the UI keys off `behind > 0`, so it only appears when main has moved ahead.
const updates = new UpdateService();

// one-click restart of the shepherd unit (optionally herdr live-handoff first);
// self-guarded: refuses unless this process IS the systemd unit's activation.
const restart = new RestartService();
const checkUpdates = async () => {
  // Boot (first tick) and every round: a deploy that didn't restart us leaves its line waiting.
  await ingestUpdateJournal(store, config.updateJournalPath).catch((err: unknown) =>
    console.warn("[update] journal ingest failed:", err),
  );
  events.emit("update:status", await updates.check(Date.now()));
};
setTimeout(timerTask("update", checkUpdates), 3_000);
setInterval(timerTask("update", checkUpdates), 5 * 60 * 1000);

// watch herdr.dev for a newer herdr release and surface an informational badge;
// unlike the git self-update this never auto-applies. Applying ends live agent
// panes (herdr update is destructive) but shepherd stays up — no restart, no 502.
// releases are rare, so a 6h cadence is plenty.
const herdrUpdates = new HerdrUpdateService({
  onLog: (line) => events.emit("herdr-update:log", { line }),
  // shepherd stays up now — push the recomputed status (clears the badge) and a
  // terminal ✓/✗ result the modal renders instead of waiting for a page reload.
  onStatus: (status) => events.emit("herdr-update:status", status),
  onDone: (result) => {
    events.emit("herdr-update:done", result);
    void diagnostics
      .check(Date.now())
      .then((snapshot) => events.emit("diagnostics:status", snapshot))
      .catch((err) => console.warn("[herdr-update] diagnostics refresh failed:", err));
  },
  // Gate the sandboxed-idle advisory (#1716) on whether this operator actually runs sandboxed
  // sessions: the default profile is non-trusted, OR a live session is genuinely sandboxed. (A
  // repo configured sandboxed but with no live session isn't caught here — an accepted gap; the
  // advisory re-appears as soon as such a session runs.)
  sandboxedInUse: () =>
    defaultSandboxProfile() !== "trusted" ||
    store
      .list({ activeOnly: true })
      .some(
        (s) => s.sandboxApplied != null && s.sandboxApplied !== "trusted" && !s.sandboxDegraded,
      ),
});
const checkHerdrUpdate = async () =>
  events.emit("herdr-update:status", await herdrUpdates.check(Date.now()));
setTimeout(timerTask("herdr-update", checkHerdrUpdate), 4_000);
setInterval(timerTask("herdr-update", checkHerdrUpdate), 6 * 60 * 60 * 1000);

// watch npm for a newer @openai/codex and surface the same informational badge as
// herdr. Unlike `herdr update`, `codex update` is non-destructive (running codex
// panes keep their loaded build), so apply() never interrupts a session. Codex (the
// agent runtime) ships frequently, but a 6h cadence — the same as herdr — is plenty
// for a badge the operator applies manually.
const CODEX_UPDATE_CHANNEL_KEY = "codexUpdateChannel";
const codexUpdates = new CodexUpdateService({
  onLog: (line) => events.emit("codex-update:log", { line }),
  onStatus: (status) => events.emit("codex-update:status", status),
  onDone: (result) => events.emit("codex-update:done", result),
  // Channel memo: which installer last ADVANCED the on-PATH codex. `codex update`
  // self-selects its channel and can miss the install actually on PATH, so the
  // only way to know which one works is to have watched one work. Persisting it
  // makes the next update a single installer run instead of a try-fail-retry.
  readChannel: () => parseCodexUpdateChannel(store.getSetting(CODEX_UPDATE_CHANNEL_KEY)),
  writeChannel: (channel) => store.setSetting(CODEX_UPDATE_CHANNEL_KEY, channel),
});
const checkCodexUpdate = async () =>
  events.emit("codex-update:status", await codexUpdates.check(Date.now()));
setTimeout(timerTask("codex-update", checkCodexUpdate), 5_000);
setInterval(timerTask("codex-update", checkCodexUpdate), 6 * 60 * 60 * 1000);

// watch installed plugins for a newer released version and surface an
// informational badge — READ-ONLY, no apply (mirrors the codex badge). Each
// check hits `git ls-remote`/`git fetch` per plugin with a declared repository
// or git checkout, so a gentle 30-min cadence is plenty; plugin releases are rare.
const pluginUpdates = new PluginUpdateService();
const checkPluginUpdates = async () =>
  events.emit("plugin-update:status", await pluginUpdates.check(Date.now()));
setTimeout(timerTask("plugin-update", checkPluginUpdates), 6_000);
setInterval(timerTask("plugin-update", checkPluginUpdates), 30 * 60 * 1000);

// Is the `claude` we spawn the one mise manages (issue #2052)? Feeds BOTH the `claude_install`
// DIAGNOSE row and `buildWrappedArgv`'s `DISABLE_AUTOUPDATER=1` pin. ONE kick, at boot only: every
// later refresh rides the diagnostics tick below (which owns the cadence AND the force-refresh
// path), so a second timer here would just double-probe. This one exists because the pin is read
// SYNCHRONOUSLY on the spawn path and reads `false` while cold — warming it 3s ahead of the first
// diagnostics tick is what makes it effective for an early spawn.
setTimeout(
  timerTask("mise-claude", async () => void (await refreshMiseClaude())),
  1_000,
);

// Agent scopes (#3128): may spawns run under shepherd_agents.slice? Read SYNCHRONOUSLY by
// `buildWrappedArgv`, cold = unscoped. ONE kick at boot: the slice + herdr drop-in are installed by
// provision/update.sh, which restart Shepherd afterwards, so the host fact cannot change under a
// running server.
// Heavy-run scopes (#3555) ride on the same host fact, so they latch right after it; failed scopes
// a restart left behind are reset then (their outcome has no reader any more).
setTimeout(
  timerTask("agent-scope", async () => {
    await refreshAgentScope();
    if (await refreshHeavyScope()) await reapHeavyScopes();
  }),
  1_000,
);

// environment-readiness diagnostics (issue #623): fan 7 dependency probes behind
// a TTL cache and push the snapshot to clients. Like the herdr-update check, a
// delayed boot kick + a 6h background re-check keep the UI's health pip live with
// no client polling — the request path otherwise reads the TTL snapshot.
const diagnostics = new DiagnosticsService({
  // Operator-accepted checks (#4313), persisted so an acceptance survives a restart.
  readAccepted: () => parseAcceptedChecks(store.getSetting(DIAGNOSTICS_ACCEPTED_SETTING)),
  writeAccepted: (accepted) =>
    store.setSetting(DIAGNOSTICS_ACCEPTED_SETTING, JSON.stringify(accepted)),
  readComposeOrphans: () => composeCleanup.countOrphans(),
  readPostgres: () => postgres.status(),
  readEntireHosts: () => entireConnection.expiries(),
  readAndroidSdk: async () => ({
    repos: listRepos(config.repoRoot)
      .filter((r) => store.getRepoConfig(r.path).androidSdkEnabled)
      .map((r) => r.name),
    readiness: await resolveAndroidToolchain(),
    gradleCacheSeeded: (await gradleRoCache()) !== null,
  }),
  readHostAdbGuard: async () =>
    detectBackend({
      claudeDir: config.claudeDir,
      home: homedir(),
      nodeBinReal: safeRealpath(config.nodeBin),
    }) === null
      ? null
      : hostAdbGuardStatus(),
  // Live snapshot-cell health for `preview_probes` — the SHARED reaper, so the
  // Diagnose row reflects the same cell the sweeps read (a fresh ProcessReaper
  // would carry an always-cold cell). Pure read, no spawn.
  probeHealth: () => reaper.health(),
  // Lets the `tailscale` row report a host that refuses our serve-config writes, which the
  // HUD-port-only serve-status check cannot see. Re-verifies rather than reading the latch:
  // the latch clears only on a successful register, so without this a re-check kept showing
  // the denial after the operator ran `tailscale set --operator=$USER`. Costs one read-only
  // `tailscale debug prefs` and only while a denial actually stands.
  previewServeDenied: () => tailscaleServe.revalidatePermission(),
  anyForgeRepo: () =>
    listRepos(config.repoRoot).some((r) => store.getRepoConfig(r.path).repoMode === "forge"),
  anyLightweightRepo: () =>
    listRepos(config.repoRoot).some((r) => store.getRepoConfig(r.path).repoMode === "lightweight"),
  anySharedBrowserEnabled: () =>
    listRepos(config.repoRoot).some((r) => store.getRepoConfig(r.path).sharedBrowserEnabled),
  configuredCodexModels: () => [
    ...(config.defaultAgentProvider === "codex"
      ? listRepos(config.repoRoot).map((r) => {
          const setting = store.getRepoConfig(r.path).defaultModel;
          return drainSpawnModel(setting === "inherit" ? config.defaultModel : setting);
        })
      : []),
    ...store
      .listEpicRuns()
      .filter((run) => run.agentProvider === "codex")
      .map((run) => modelForProviderOrDefault(run.model ?? null, "codex")),
  ],
  // claude_model_cli: the Claude twin of the list above — repo default-model overrides and live
  // epic runs, the two places a Claude model is chosen outside role/global settings. `claude` is
  // the implicit provider for a run that names none, so an absent `agentProvider` counts here.
  configuredClaudeModels: () => [
    ...(config.defaultAgentProvider === "claude"
      ? listRepos(config.repoRoot).map((r) => {
          const setting = store.getRepoConfig(r.path).defaultModel;
          return drainSpawnModel(setting === "inherit" ? config.defaultModel : setting);
        })
      : []),
    ...store
      .listEpicRuns()
      .filter((run) => (run.agentProvider ?? "claude") === "claude")
      .map((run) => modelForProviderOrDefault(run.model ?? null, "claude")),
  ],
  // herdr_health (#1835): reconcile active sessions vs the herdr fleet. Wired here (not a ctor
  // default) because it needs the store + herdr driver the service doesn't hold.
  readHerdrFleet: () => defaultReadHerdrFleet(store, herdr),
  // sandbox_membrane (#2111): does each agent binary on PATH actually START inside the membrane?
  // Wired here (not a ctor default) so no test ever spawns bwrap against the real host. The read
  // forces a fresh probe (see readMembraneLaunchFacts) and refills the TTL cache the spawn-refusal
  // path reads, so the row and the refusal decision can never disagree. Same host env the wrapped
  // aux spawns resolve.
  readMembraneLaunch: () =>
    readMembraneLaunchFacts({
      claudeDir: config.claudeDir,
      home: homedir(),
      nodeBinReal: safeRealpath(config.nodeBin),
    }),
  // sandbox_egress (#3459): a FRESH async egress re-probe on every check — it refills the cache the
  // drain/spawn paths read, so installing the packages + Re-run un-blocks autonomous spawns without a
  // restart. Skipped (row omitted) without a bwrap backend. Same host env as the spawn paths.
  readSandboxEgress: async () => {
    const env = {
      claudeDir: config.claudeDir,
      home: homedir(),
      nodeBinReal: safeRealpath(config.nodeBin),
    };
    const sandboxBackend = detectBackend(env);
    if (sandboxBackend === null) return { sandboxBackend, egress: null, autonomousRepos: [] };
    const autonomousRepos = listRepos(config.repoRoot)
      .filter(
        (r) =>
          resolveProfile(
            undefined,
            store.getRepoConfig(r.path).sandboxProfile,
            defaultSandboxProfile,
          ) === "autonomous",
      )
      .map((r) => r.name);
    return { sandboxBackend, egress: await refreshEgressBackend(env), autonomousRepos };
  },
  // claude_install (#2052): the SHARED mise-vs-native probe, so the row and the spawn-env
  // auto-updater pin can never disagree — each read re-latches the pin from the state the row
  // renders. Wired here (not a ctor default) so no test ever spawns `mise which claude` against
  // the real host. Uncached on purpose: `check()` promises a forced fresh run, so an operator who
  // deletes the native tree and hits Re-run sees the row clear immediately.
  readMiseClaude: () => refreshMiseClaude(),
});
// Adaptive background re-check (NOT a fixed setInterval): each tick probes, pushes the
// snapshot, then re-arms itself with a delay chosen from that snapshot — 60s while the
// verdict is a hard `error` (so a transient herdr `offline` self-corrects within ~one
// recheck instead of staying pinned on the client, which only takes the push), else the
// 6h steady cadence. Bespoke wiring, not `timerTask`: that helper is fire-and-forget and
// discards the snapshot the delay depends on. CRITICAL: the next tick is armed in `finally`
// (on settle), never only on the success path — a thrown `check()` must not kill the loop
// and freeze diagnostics until restart. `check()` is designed never to reject (each probe
// resolves to its non-ok state), so the catch is defensive; on the off chance it throws we
// re-arm at the recheck cadence to retry soon rather than wait 6h.
const diagnosticsTick = async (): Promise<void> => {
  void service
    .processAssistantSwitches()
    .catch((err) => console.warn("[assistant] pending switch failed", err));
  let delay = DIAGNOSTICS_RECHECK_INTERVAL_MS;
  try {
    const snapshot = await diagnostics.check(Date.now());
    events.emit("diagnostics:status", snapshot);
    delay = nextDiagnosticsDelay(
      snapshot.checks,
      DIAGNOSTICS_INTERVAL_MS,
      DIAGNOSTICS_RECHECK_INTERVAL_MS,
    );
  } catch (err) {
    console.warn("[diagnostics] tick failed:", err);
  } finally {
    setTimeout(() => void diagnosticsTick(), delay);
  }
};
setTimeout(() => void diagnosticsTick(), 4_000);

// forge resolution: detect a repo's GitHub/Gitea host from its `origin` remote.
// Per-host config (tokens, gitea base URLs) loads from config.forges (SHEPHERD_FORGES);
// github.com works through the operator's existing `gh` CLI auth, so an absent file is fine.
// async `gh` runner: lets CountsService fan out per-repo GraphQL counts in
// parallel (a blocking execFileSync would serialize them on the event loop,
// making the backlog load scale linearly with repo count). The forges' shared
// runner, so the counts share its concurrency cap and rate-limit tracking (#2656).
const ghRunnerAsync = sharedGhRunner;
const backlog = new CountsService(
  config.forges,
  ghRunnerAsync,
  fetch,
  undefined,
  (dir) => store.getRepoConfig(dir),
  undefined,
  githubReadCache,
);

// gentle "star us on GitHub?" nudge — surfaces once the operator has used Shepherd
// for a few days, stars erwins-enkel/shepherd through their existing gh auth. The
// onChange push closes the prompt on every connected client the moment it's resolved.
const starPrompt = new StarPromptService({
  store,
  gh: ghRunnerAsync,
  onChange: (status) => events.emit("star-prompt:status", status),
});
// keep the backlog counts cache warm so the overview's first paint is instant
// instead of blocking on per-repo gh/Gitea calls. Warm shortly after boot, then
// on a cadence below the cache's 60s TTL so the request path always hits warm.
// After each warm, push the freshly-built overview to every connected client so
// a long-open dashboard's issue/PR counts stay live instead of frozen at the
// fetch-once snapshot the page loaded with. `counts` reads the just-warmed cache
// (no extra gh round-trip), so this is the same payload GET /api/backlog returns.
const broadcastBacklog = createBacklogBroadcast(
  () =>
    buildBacklogPayload({
      counts: (p) => backlog.counts(p, "api-read"),
      resolveForge,
      lastUsedByRepo: () => store.lastUsedByRepo(),
      recentCountsByRepo: (since) => store.recentSessionCountsByRepo(since),
      hiddenRepoPaths: () => store.hiddenRepoPaths(),
      pinnedRepoPaths: () => store.pinnedRepoPaths(),
      repoConfig: (p) => store.getRepoConfig(p),
      repoRoot: config.repoRoot,
      isWarm: (p) => repoWarmth.isWarmPath(p),
      countsAt: (p) => backlog.peekAt(p),
    }),
  (payload) => events.emit("backlog:update", payload),
);

// Repo fingerprint (#2756): one ~1-point GraphQL query every 2 min says which GitHub repos
// changed. Issue lists (via the forge cache), backlog counts and the completed-epics reconcile
// refresh only for those, instead of every consumer re-fetching on its own timer.
function fingerprintTargets(): FingerprintTarget[] {
  const bySlug = new Map<string, string[]>();
  for (const r of listRepos(config.repoRoot)) {
    const forge = resolveForge(r.path);
    if (forge?.kind !== "github" || !forge.slug) continue; // lightweight → local forge, skipped
    bySlug.set(forge.slug, [...(bySlug.get(forge.slug) ?? []), r.path]);
  }
  return [...bySlug].map(([slug, paths]) => ({ slug, paths }));
}
async function applyFingerprintChanges(issueSlugs: Set<string>, refresh: string[]) {
  if (issueSlugs.size > 0) {
    const reconcileDeps = { store, events, drain, resolveForge };
    for (const repo of completedEpicScopeRepos(store)) {
      const slug = resolveForge(repo)?.slug;
      if (slug && issueSlugs.has(slug)) await reconcileCompletedEpicsForRepo(reconcileDeps, repo);
    }
  }
  if (refresh.length === 0) return;
  await Promise.all(refresh.map((path) => backlog.sync(path, "fingerprint-plan")));
  if (presence.hasClients()) await broadcastBacklog();
}
// The reconcile and count re-fetches run off the fingerprint's own run, so an operator view
// awaiting a fresh fingerprint never waits for them; chained so two runs never overlap.
let fingerprintFollowUp: Promise<void> = Promise.resolve();
const pendingIssueSlugs = new Set<string>();
const pendingCountRefresh = new Set<string>();
let bootReadsStarted = false;
function onFingerprintObserved(o: FingerprintObservation): void {
  const { refresh, touch } = countsPlan(o, (path) => backlog.peek(path) !== null);
  for (const path of touch) backlog.touch(path);
  for (const path of refresh) pendingCountRefresh.add(path);
  for (const c of o.changed) if (c.issues) pendingIssueSlugs.add(c.slug);
  fingerprintFollowUp = fingerprintFollowUp
    .then(async () => {
      if (!fingerprint.backgroundReady()) return; // keep pending changes until the reserve returns
      const refresh = [...pendingCountRefresh];
      const issueSlugs = new Set(pendingIssueSlugs);
      pendingCountRefresh.clear();
      pendingIssueSlugs.clear();
      await applyFingerprintChanges(issueSlugs, refresh);
      if (!bootReadsStarted && fingerprint.backgroundReady()) {
        bootReadsStarted = true;
        upNext.catchUp(); // presence-gated: with no dashboard, the first connect's catch-up runs it
        void backlogPoller.tick();
      }
    })
    .catch((err) => console.warn("[fingerprint] follow-up failed:", err));
}
const fingerprintCoversRepo = (repoPath: string): boolean => {
  const forge = resolveForge(repoPath);
  return forge?.kind === "github" && !!forge.slug && fingerprint.covered(forge.slug);
};
deferredStarts.push(() => {
  labelGhCalls("fingerprint");
  setTimeout(() => void fingerprint.tick(), 2_000);
  fingerprint.start();
});
// A PR opening, merging or closing usually moves issues too (a merge closes its linked issue):
// fingerprint soon rather than waiting out the cadence. Seeded from the rehydrated PR cache so a
// restart doesn't read every session's first push as a transition.
const prStateKey = (git: { state: string; number?: number }) => `${git.state}#${git.number ?? ""}`;
const lastPrState = new Map(
  Object.entries(prPoller.snapshot()).map(([id, git]) => [id, prStateKey(git)]),
);
events.subscribe((event, data) => {
  if (event !== "session:git") return;
  const { id, git } = data as { id: string; git: import("./forge/types").GitState };
  const key = prStateKey(git);
  const prev = lastPrState.get(id) ?? "none#";
  lastPrState.set(id, key);
  if (key !== prev) void fingerprint.refreshSoon();
});

const backlogPoller = new BacklogPoller(
  () => listRepos(config.repoRoot),
  resolveForge,
  (dir) => backlog.refresh(dir, "backlog-poller"),
  90_000,
  broadcastBacklog,
  // Broad scans wait for the first fingerprint and the reserve; rehydrated counts stay readable.
  () => presence.hasClients() && fingerprint.backgroundReady(),
  // Only warm repos (#2837); a cold repo keeps its last-known counts.
  (path) => repoWarmth.isWarmPath(path),
  // The fingerprint refreshes a covered repo's counts when they change (#2756).
  fingerprintCoversRepo,
);
deferredStarts.push(() => {
  labelGhCalls("backlog");
  setTimeout(() => void backlogPoller.tick(), 3_000);
  backlogPoller.start();
});

// Up Next (#1169): cross-repo ranked queue of un-started work. In-memory snapshot kept warm
// by a 15-min background loop while a dashboard is connected (#2658); reuses the drain's epic
// pipeline for ready-child gating and invalidates client caches over the WS (upnext:changed).
const upNext = new UpNextService({
  shouldBackgroundRefresh: () => presence.hasClients() && fingerprint.backgroundReady(),
  // Forge-backed, non-hidden repos only, one checkout per forge repo. buildUpNextRepos owns
  // forge-kind filtering, the realpath→raw reconcile, hidden-repo filtering, the duplicate-
  // checkout pick and the exact field mapping.
  listForgeRepos: () =>
    buildUpNextRepos({
      repos: listRepos(config.repoRoot),
      resolveForge,
      hiddenRealPaths: store.hiddenRepoPaths(),
      checkoutState: {
        hasEpicRun: (p) => store.getEpicRun(p) !== null,
        activePaths: new Set(store.list({ activeOnly: true }).map((session) => session.repoPath)),
        lastActivityByRepo: store.lastActivityByRepo(),
      },
    }),
  resolveForge,
  lastUsedByRepo: () => store.lastUsedByRepo(),
  // Cold repos come from their cache, marked with its age (#2837).
  isWarm: (path) => repoWarmth.isWarmPath(path),
  cachedIssuesAt: (slug) => githubReadCache.get("issues", slug)?.at ?? null,
  buildEpic: (repoPath, run) => drain.buildEpic(repoPath, run),
  getEpicRun: (repoPath) => store.getEpicRun(repoPath),
  onChange: upNextChangePublisher(events),
  // The operator's issue filter (#3017), read per build so a PATCH lands on the next refilter.
  issueFilter: () => storedIssueFilter(store.getSetting(ISSUE_FILTER_SETTING)),
  // PRs come from the snapshot the Backlog PRs tab and the pr-poller share; PRs a Herd session
  // holds are left out, read per build so a fix session's start drops its row on refilter.
  openPrSnapshot,
  prsInFlight: () => prsHeldBySessions(store.list({ activeOnly: true })),
  // Readiness rerank (#2535): effective only while BOTH the setting and the judge itself are on
  // (which needs a key) — read per compute, so either toggle, or a key saved in Settings, lands on
  // the next refresh.
  readiness: {
    enabled: () => config.upNextReadiness && armedJudge() !== null,
    scorer: new ReadinessScorer({
      judge: armedJudge,
      model: () => judgeSettings.effective().model,
      spend: judgeSpend,
      store,
    }),
  },
});
// A snapshot fetch or a PR preview's sync lands in Up Next's PR rows without a recompute.
openPrSnapshot.onUpdate((slug) => void upNext.prsUpdated(slug));
deferredStarts.push(() => {
  labelGhCalls("up-next");
  upNext.start();
});

// Operator schedules (#3469): fire due slots through the shared New Task launch path. `appDeps`
// is read lazily — the launch closure only runs from the tick, after it is defined.
const scheduleService = new ScheduleService({
  store,
  readyProviders: async () => readyAgentProviders(await diagnostics.current(Date.now())),
  providerDefaults: (provider) => ({
    model: drainSpawnModel(
      resolveProviderDefaultModelSetting(
        "inherit",
        provider,
        config.defaultModel,
        config.defaultCodexModel,
      ),
    ),
    effort: drainSpawnEffort(resolveProviderDefaultEffortSetting("inherit", provider, config)),
  }),
  launch: (input, opts) => launchTask(input, appDeps, opts),
  usageLimits,
  resolveProvider: (s) =>
    resolveSpawnAgentProvider(
      s.launch.agentProvider,
      store.getRepoConfig(s.repoPath).agentProvider,
      config.defaultAgentProvider,
    ),
  defaultBranch: (repoPath) => resolveDefaultBranch(repoPath, {}),
  repoRoot: () => config.repoRoot,
  maintenanceActive: () => maintenance.active,
  events,
});
deferredStarts.push(() => {
  setTimeout(
    timerTask("schedules", () => scheduleService.tick()),
    15_000,
  );
  setInterval(
    timerTask("schedules", () => scheduleService.tick()),
    SCHEDULE_TICK_MS,
  );
});

// Shepherd's own repo, for the assistant's shepherd_issue_create (#4003): filed through the
// operator's gh auth, no registered clone needed.
const shepherdForge = new GithubForge(SHEPHERD_REPO_SLUG, {}, ghRunnerAsync);
const appDeps: AppDeps = {
  store,
  schedules: scheduleService,
  connectorRestart,
  sharedBrowser,
  netnsDevForward,
  loginRequests,
  ghPermissionRequests,
  ghGrants,
  sharedRepoRequests,
  sharedRepoGrants,
  createCrossRepoIssue: (id, repo, issue) => sharedRepoGrants.createIssue(id, repo, issue),
  sharedRepoStatus: (t) => sharedRepoSync.status(t),
  checkSharedRepo: async (repo) => {
    const parsed = parseGithubSlug(repo);
    if (parsed) await agentGhAppTokenFromEnv.checkRepo(parsed);
  },
  resyncSharedRepos,
  agentSecrets,
  postgres,
  actionRequests,
  browserToken,
  assistantIngress,
  service,
  fingerprint: {
    ensureFresh: (slug, demand) => fingerprint.ensureFresh(slug, demand),
    coversRepo: fingerprintCoversRepo,
  },
  warmth: repoWarmth,
  readCodexAuthMode,
  mythosAvailable: accountMythosAvailable,
  repoConfig: repoConfigSvc,
  repoLeitrechner,
  accessTokens: accessTokenSvc,
  remoteInstances,
  settingsSource,
  remoteSessions,
  remoteDispatch,
  capabilities,
  events,
  pluginRegistry,
  pluginsDir: config.pluginsDir,
  usageLimits,
  usageRollup,
  codexModelUsage: (cutoff) => readCodexModelUsage(latestCodexStateDb(), cutoff),
  // #2369: the server decides whether the lens shows the block (see judgeSpendForLens).
  judgeSpend,
  judgeSettings,
  entireConnection,
  refreshUsage,
  codexReset,
  codexCapacity: codexReady,
  codexAccountId: () => codexReset.currentAccountId(),
  // Live GitHub REST + GraphQL buckets for the usage view, from response headers and in-query
  // readings — never `gh api rate_limit`, which misreports (#2743).
  githubRateLimit: () => fetchGithubRateLimit(ghRunnerAsync),
  // The monthly Actions allowance per account, from the enhanced billing API (cached 10 min).
  githubActionsBilling: () => fetchGithubActionsBilling(ghRunnerAsync),
  // #2860: the agents' truthful budget — `self_status` reads these, never `gh api rate_limit`.
  githubBackoff: () => ({
    graphql: graphRateLimit.snapshot(),
    restRead: restRateLimit.snapshot(),
    restWrite: restWriteRateLimit.snapshot(),
  }),
  updates,
  restart,
  herdrUpdates,
  codexUpdates,
  pluginUpdates,
  diagnostics,
  starPrompt,
  herdr,
  herdrSocketActive,
  resolveForge,
  resolveShepherdForge: () => shepherdForge,
  prCache: prPoller,
  ciStartupFailure,
  ciRestart: { holds: ciRestartHolds, refreshPr: (id) => prPoller.pollSession(id) },
  materializeManualSteps,
  mirrorManualStepTick: (sessionId, stepId) => void postMergeSteps.mirrorTick(sessionId, stepId),
  // #3016: the leading machine of an epic settles a child that ran here through this.
  integratedChildSettler: new IntegratedChildSettler({
    store,
    service,
    prOf: (id) => prPoller.get(id),
    resolveForge,
    materializeManualSteps,
    retainClaim: (id) => drain.retainClaim(id),
    dropPrCache: (id) => prPoller.drop(id),
    emitArchived: (id) => events.emit("session:archived", { id }),
  }),
  ownsPr,
  activity: { snapshot: () => poller.activitySnapshot() },
  blocks: { snapshot: () => poller.blockSnapshot() },
  codexQuestions,
  claudeAlive: { snapshot: () => poller.claudeAliveSnapshot() },
  stranded: { ids: () => poller.strandedIds() },
  workingBlocked: { snapshot: () => poller.workingBlockedSnapshot() },
  backgroundBusy: { snapshot: () => poller.backgroundBusySnapshot() },
  preview: {
    snapshot: () => previewService.snapshot(),
    devPortFor: (id) => previewService.devPortFor(id),
  },
  previewServe: {
    snapshot: () => tailscaleServe.snapshot(),
    permissionDenied: () => tailscaleServe.permissionDenied(),
  },
  push,
  apnsSettings,
  presence,
  poller,
  hooks: hookIngest,
  egress: egressWatcher,
  assistantView,
  askAnswers,
  promptAnswers,
  reviewCache: {
    snapshot: () => reviewService.snapshot(),
    reviewing: () => reviewService.reviewingInflight(),
  },
  planGateCache: {
    snapshot: () => planGate.snapshot(),
    reviewing: () => planGate.reviewingInflight(),
  },
  spawnNotices: {
    snapshot: () => store.snapshotSpawnNotices(),
    retry: (sessionId, kind) => {
      // Clearing the row clears its `inputKey` suppression with it, so the next consider()
      // re-attempts. Also resets the refusal-steer counter — deliberate: an operator who has just
      // hand-edited the plan should get the agent-facing steer again if it still doesn't fit.
      const cleared = store.clearSpawnNotice(sessionId, kind);
      if (cleared) {
        events.emit("session:spawn-notices", {
          id: sessionId,
          notices: store.listSpawnNotices(sessionId),
        });
      }
      return cleared;
    },
  },
  planGate: {
    isReviewing: (id) => planGate.isReviewing(id),
    isRetryingRelease: (id, approval) => planGate.isRetryingRelease(id, approval),
    consider: (s, opts) => planGate.consider(s, opts),
    answerQuestions: (s, raw) => planGate.answerQuestions(s, raw),
    resolveDelivery: (s, id, action) => planGate.resolveDelivery(s, id, action),
    resume: (s) => planGate.resume(s),
    dismiss: (s) => planGate.dismiss(s),
    cancel: (id) => planGate.cancel(id),
  },
  planReleaseIntents: () => codexCapacity.pending(),
  // Critic and plan review are never in flight together, so each action goes to whichever holds it.
  reviewControl: {
    hold: (id, held) =>
      reviewService.setHeld(id, held) ? "critic" : planGate.setHeld(id, held) ? "plangate" : null,
    cancel: async (id) => {
      const status = await reviewService.cancel(id);
      if (status !== "none") return { kind: "critic", status };
      return { kind: "plangate", status: await planGate.cancel(id) };
    },
  },
  reviewTrigger: {
    force: (s, g) => reviewService.forceReview(s, g),
    clearStallState: (s) => reviewService.clearStallState(s),
  },
  recapCache: { snapshot: () => recapService.snapshot() },
  recap: { regenerate: (s) => recapService.regenerate(s) },
  steering: steeringReports,
  stuck: stuckReports,
  statsImport: new StatsImportService({
    store,
    dbPath: config.dbPath,
    backupDir: resolveBackupDir(),
  }),
  upNext: {
    snapshot: () => upNext.snapshot(),
    refresh: () => upNext.refresh(),
    refreshLive: () => upNext.refreshLive(),
    refreshIfStale: (maxAgeMs) => upNext.refreshIfStale(maxAgeMs),
    recomputeUntilCleared: (started) => upNext.recomputeUntilCleared(started),
    refilter: () => upNext.refilter(),
    syncPr: (repoPath, number) => upNext.syncPr(repoPath, number),
    hiddenRepoPathsRaw: () =>
      reconcileRealPathsToRaw(store.hiddenRepoPaths(), listRepos(config.repoRoot)),
  },
  verifyKey: () => verifyApiKey({ herdr }),
  backlog,
  openPrSnapshot,
  // After a backlog merge, force-refresh the repo's counts past the read-TTL and
  // re-broadcast the overview so the merged PR (and any auto-closed linked issue)
  // leaves the counters + headline at once, not on the next ~45s warm tick.
  //
  // `dir` is safeRepoDir's realpath-resolved form, but the warmer +
  // buildBacklogPayload key the counts cache by listRepos' raw join(repoRoot,
  // name) path. Under a symlinked repoRoot/repo those diverge, so refreshing by
  // `dir` would write a phantom key and the broadcast would re-read stale counts.
  // Match the repo back to its listRepos entry by realpath and refresh that exact
  // key (falling back to `dir` for a repo not under the enumerated root).
  //
  // Opportunistic: CountsService.load single-flights, so this refresh can
  // piggyback on an in-flight pre-merge warm fetch and broadcast slightly stale
  // counts; the next warm tick reconciles. Acceptable for a freshness nudge.
  refreshBacklog: async (dir) => {
    await backlog.refresh(listReposPathForReal(dir, config.repoRoot), "refresh-backlog");
    await broadcastBacklog();
  },
  docAgent: {
    consider: (repoPath: string) => docAgent.consider(repoPath),
    isRunning: (repoPath: string) => docAgent.isRunning(repoPath),
  },
  maintain: {
    sweep: (opts) => maintainService.sweep(opts),
    snapshot: () => maintainService.snapshot(),
  },
  gitignoreAdopter,
  greenfield,
  onBootstrapAdvance,
  // Required<>: an optional drain method left unwired here 503s its route silently (#3101).
  drain: {
    snapshot: () => drain.snapshot(),
    queue: (repoPath) => drain.queue(repoPath),
    resolveClaim: (repoPath, number, action) => drain.resolveClaim(repoPath, number, action),
    retainClaim: (id) => drain.retainClaim(id),
    buildEpic: (repoPath, run) => drain.buildEpic(repoPath, run),
    issueListingFailed: (repoPath) => drain.issueListingFailed(repoPath),
    diagnoseEpic: (repoPath, run) => drain.diagnoseEpic(repoPath, run),
    autoBlockers: (repoPath, run) => drain.autoBlockers(repoPath, run),
    approveEpicNext: (repoPath) => drain.approveEpicNext(repoPath),
    promoteQueuedEpic: (repoPath) => drain.promoteQueuedEpic(repoPath),
    resolveLandingConflict: (repoPath, parent) => drain.resolveLandingConflict(repoPath, parent),
    repairLandingCi: (repoPath, parent) => drain.repairLandingCi(repoPath, parent),
    overrideEpicBaseHold: (repoPath, parent, kind) =>
      drain.overrideEpicBaseHold(repoPath, parent, kind),
    resolveEpicBaseConflict: (repoPath, parent) => drain.resolveEpicBaseConflict(repoPath, parent),
    tick: () => drain.tick(),
    pushedLandingGate: (repoPath, parent) => drain.pushedLandingGate(repoPath, parent),
  } satisfies Required<NonNullable<AppDeps["drain"]>>,
  autoMerge: { snapshot: () => autoMerge.snapshot(), onStatus: (id) => autoMerge.onStatus(id) },
  reviewFeedback,
  heavySlot,
  stopGate,
  holds: { snapshot: () => holdService.snapshot() },
  // Read the source session's recent terminal history off its live pane and hand it to a
  // transient second agent for a next-prompt recommendation. The menu offers this on every
  // session, so a dead/unknown pane (no live terminal to read) is expected here → "no-history",
  // which the RecommendDialog surfaces as a distinct error rather than a silent failure.
  recommend: async (id, provider, model) => {
    const s = store.get(id);
    if (!s) return { error: "no-history" as const };
    const live = await matchAgentLive(s, herdr);
    if (!live) return { error: "no-history" as const };
    let tail: string[];
    try {
      tail = tailLines(await herdr.readAsync(live.terminalId, "recent", 600), 600);
    } catch {
      return { error: "no-history" as const };
    }
    return recommendPrompt(
      {
        tail,
        taskPrompt: s.prompt,
        provider,
        model,
        label: `${RECOMMEND_LABEL}${s.desig}`,
        // Live per-call read at the composition root (#1586).
        operatorLanguage: config.operatorLanguage,
      },
      { herdr },
    );
  },
  // The New Task shaping round (#2158). No session exists yet — there is no desig to label with,
  // so the label carries a short random suffix (unique per round, and the tab reaper knows the
  // prefix). `repoPath` arrives containment-checked by the route; it reaches the agent as
  // `--add-dir`, which is the only thing that grants it repo access.
  shapeTask: (repoPath, prompt, provider, model) =>
    shapeTask(
      {
        prompt,
        repoPath,
        provider,
        model,
        label: `${SHAPE_LABEL}${randomUUID().slice(0, 8)}`,
        operatorLanguage: config.operatorLanguage,
        steeringFindings: latestSteeringFindings(store.latestSteeringReport()),
      },
      { herdr },
    ),
  // New Task's passive coaching hint (#4177): judge only — no judge, no hint (Shape's verdict
  // covers that case). Shares the judge's daily ceiling.
  promptHint: async (prompt) => {
    const judge = armedJudge();
    return judge ? promptHintViaJudge(prompt, judge, judgeSpend) : null;
  },
  // New Task reads a task's requirements from its description (#2773): the judge (JEV) first when
  // it is armed and the task has no screenshots — one HTTP request — else, and on any judge failure,
  // a helper on the autopilot classifier's role CLI and model. No session exists yet, so the
  // helper's label carries a random suffix (the tab reaper knows the prefix).
  deriveTaskRequirements: async (task, signal) => {
    const judge = armedJudge();
    if (judge && !task.images?.length) {
      const viaJudge = await deriveRequirementsViaJudge(task, judge, judgeSpend);
      if (viaJudge) return viaJudge;
    }
    if (signal.aborted) return { status: "failed", cause: "error" };
    const env = roleEnv(config.autopilotCli, config.autopilotModel, config.autopilotEffort);
    return deriveRequirementsViaAgent(
      task,
      { herdr, provider: env.provider, model: env.model, effort: env.effort, signal },
      `${REQUIREMENTS_LABEL}${randomUUID().slice(0, 8)}`,
    );
  },
  // Protected-path proposals (#4599): merged PRs sorted into risk tiers by a helper on the
  // autopilot classifier's role CLI and model, like the requirements reader above.
  classifyMergedPrs: (prs, signal) => {
    const env = roleEnv(config.autopilotCli, config.autopilotModel, config.autopilotEffort);
    return classifyMergedPrsViaAgent(
      prs,
      { herdr, provider: env.provider, model: env.model, effort: env.effort, signal },
      `${PROTECT_PROPOSE_LABEL}${randomUUID().slice(0, 8)}`,
    );
  },
};

// Load server-side plugins ONCE, now that every core service exists — and before the
// server accepts requests, so a spawn can never race an unfinished registry. A missing/
// empty plugins dir is a clean no-op (the zero-plugin invariant).
await pluginRegistry.loadAll();
const loadedPlugins = pluginRegistry.list();
if (loadedPlugins.length > 0) {
  // "loaded" counts only plugins that actually registered (health ok); apiVersion
  // mismatches / register() failures are recorded for the panel but reported separately.
  const ok = loadedPlugins.filter((p) => p.health === "ok").length;
  const failed = loadedPlugins.length - ok;
  console.log(`[plugins] ${ok} plugin(s) loaded${failed > 0 ? `, ${failed} failed/skipped` : ""}`);
}

const server = serve(appDeps, config.port, { loopbackV6: true });
console.log(`shepherd core on http://localhost:${server.port}`);

// One-time gap-fill of pre-existing archived sessions into session_usage (#965).
// Fire-and-forget: async JSONL reads yield the event loop; never awaited at boot.
deferredStarts.push(() => {
  void runSessionUsageBackfill(store);
});

// Restricted agent-ingress listener: the autonomous netns's ONLY reachable control-plane surface.
// Bound to loopback on an ephemeral port; slirp maps the netns's 10.0.2.2 → host 127.0.0.1. Started
// with the SAME AppDeps as the main listener so delegated routes hit the real handlers (auth + origin
// preserved). The lazy `agentIngressPort` accessor wired into SessionService reads `.port` below.
const agentIngress = serveAgentIngress(appDeps, config.agentIngressPort);
agentIngressState.port = agentIngress.port;
console.log(`shepherd agent-ingress on http://127.0.0.1:${agentIngress.port}`);

// First-run gate: on an already-onboarded boot, start every deferred background subsystem now.
// On a fresh install (firstRun.pending) stay inert — the server serves only the onboarding UI —
// and register startBackground to fire off-thread when server.ts resolves the first root-pick.
if (firstRun.pending)
  firstRun.onResolve(() => {
    void startBackground();
  });
else void startBackground();

// Poll only known proposals; discovery runs at startup and on settings reads.
let repoConfigTickRunning = false;
const repoConfigTimer = setInterval(() => {
  if (repoConfigTickRunning || firstRun.pending) return;
  repoConfigTickRunning = true;
  void (async () => {
    for (const dir of repoConfigSvc.pendingDirectories())
      await reconcileRepoConfig(appDeps, dir, true);
  })()
    .catch(() => console.warn("[repo-config] proposal refresh failed; retrying next tick"))
    .finally(() => {
      repoConfigTickRunning = false;
    });
}, 60_000);
repoConfigTimer.unref();

// Best-effort teardown of preview listeners and tailscale mappings on process exit / SIGTERM.
process.on("exit", () => {
  clearInterval(repoConfigTimer);
  codexAccount.close();
  sharedBrowser.stopAll();
  previewService.stopAll();
  tailscaleServe.stopAll();
  standaloneCritic.stopAll();
  credentialMirror.stopAll();
  activityPublisher.stop();
  pluginRegistry.teardown(); // best-effort plugin teardown (also covers the SIGTERM path)
});
// Registering ANY SIGTERM handler overrides Bun's default terminate-on-signal, so we
// must exit explicitly — otherwise `systemctl stop/restart shepherd` hangs until the
// stop-timeout SIGKILL. Tear down, then exit (the `exit` handler's second stopAll is a
// no-op since stopAll is idempotent).
process.on("SIGTERM", () => {
  sharedBrowser.stopAll();
  previewService.stopAll();
  tailscaleServe.stopAll();
  standaloneCritic.stopAll();
  credentialMirror.stopAll();
  process.exit(0);
});

// Consolidated operator-credentials banner — emitted LAST (after both listeners are up) so it's
// the final, prominent boot output instead of scrolling away mid-boot. bootstrapAuth already
// formatted it (box + the one-time password) and handed it over via the log callback above; we
// only print the buffered text plus the URL to reach it. Fires only when this boot GENERATED a
// password (no SHEPHERD_PASSWORD and no persisted hash); shows it exactly once.
if (credentialBanner) {
  console.log(credentialBanner);
  console.log(`  Open Shepherd at  http://127.0.0.1:${config.port}\n`);
}
