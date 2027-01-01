import { PlanDeliveries } from "./plan-delivery";
import { CodexFamilyModelError } from "./codex-account";
import {
  POSTGRES_MODES,
  POSTGRES_SETTING,
  isPostgresMode,
  parsePostgresPatch,
  postgresRepoOn,
  storedPostgresSettings,
  type PostgresMode,
} from "./postgres-core";
import { PostgresError, type PostgresService } from "./postgres";
import { handoffPage, providerHandoffStatus, ProviderHandoffError } from "./provider-handoff";
import { RepoLeitrechnerService } from "./repo-leitrechner";
import {
  AgentSecretError,
  type AgentSecretStore,
  MAX_SECRET_VALUE_BYTES,
  validateSecretName,
} from "./agent-secrets";
import {
  assistantRuntimeBlocks,
  resolveAssistantRuntime,
  parseAssistantRuntimePatch,
} from "./operator-assistant-settings";
import { createHash } from "node:crypto";
import {
  DISABLED_HEAVY_SLOT,
  type HeavySlotSource,
  OPERATOR_HOLDER,
  readLastResults,
} from "./heavy-slot-snapshot";
import { type HostLoadSnapshot, hostLoadReport, readHostLoad } from "./remote-instances/load";
import { jsonResponse as json, compressJsonResponse } from "./json-response";
import { recapSummary } from "./recap-core";
import { PairingCodeService } from "./pairing-codes";
import {
  hasProxyHeaders,
  PeerThrottle,
  throttleKey,
  type ProxyTrust,
  type ThrottleKey,
} from "./attempt-budget";
import { routeCaller, withGhCaller } from "./forge/gh-caller";
import { ACCESS_TOKEN_NAME_MAX } from "./access-tokens";
import { localHealthIdentity } from "./local-health";
import { clampBlock } from "./prompt-fit";
import { isHerdrProtocolMismatch } from "./herdr-runtime";
import type { PushRelayPrefs, RepoConfig, SessionStore, StoredPushSub } from "./store";
import {
  defaultProtectedPaths,
  effectiveProtectedPaths,
  PROTECTED_PATHS_MAX,
  protectedPathError,
} from "./protected-paths";
import {
  PROPOSAL_LIMIT_DEFAULT,
  PROPOSAL_LIMIT_MAX,
  PROPOSAL_LIMIT_MIN,
  buildProposals,
} from "./protected-path-proposals-core";
import type { TierClassification } from "./protected-path-proposals";
import {
  parseReviewFeedbackBots,
  parseReviewFeedbackMode,
  type ReviewFeedbackMode,
} from "./review-feedback-core";
import type { PluginRegistry } from "./plugins/loader";
import type { PluginInfo } from "./plugins/types";
import type { SessionService } from "./service";
import {
  artifactTrimmed,
  emitSessionAmendments,
  OperatorAssistantNotFoundError,
  OperatorAssistantSessionError,
  PREVIEW_SETUP_STEER,
  readEnabledPluginIds,
  readSkillNames,
  ProbeRunningError,
  ReplyPastedNotSubmittedError,
  RestoreError,
  TerminalExistsError,
  TerminalSessionError,
  TerminalUnsupportedError,
} from "./service";
import {
  ContinuationBranchError,
  WorktreeMissingBaseError,
  WorktreeOccupiedError,
  WorktreeRestoreError,
} from "./worktree";
import { SHEPHERD_VERSION } from "./version";
import {
  SpawnCanceled,
  SpawnPhaseTracker,
  cancelSpawn,
  isValidSpawnId,
  registerSpawn,
  releaseSpawn,
} from "./spawn-progress";
import {
  IDEMPOTENCY_KEY_HEADER,
  cancelDispatch,
  dispatchView,
  isValidDispatchId,
  payloadHash,
  readDispatchKey,
  runDispatch,
} from "./dispatch";
import {
  parseQuestionAnswerRequest,
  questionAnswerReceipt,
  runQuestionAnswer,
} from "./question-answer";
import { RepoConfigService } from "./repo-config-service";
import { GithubAppConfigError, githubOriginRepo } from "./agent-gh-app";
import { isRepoAccess, type RepoAccess } from "./shared-repo-grant";
import { normalizeSharedRepo, sameRepo, sharedRepoSlug } from "./shared-repos";
import {
  isLeitrechner,
  isRepoRuleKey,
  repoConfigGitContext,
  refreshRepoConfigFile,
  repoRulesFromConfig,
} from "./repo-config-file";
import { RepoConfigCoordinator, isRulePatch } from "./remote-instances/repo-config";
import { UUID_RE } from "./remote-instances/client";
import {
  BOOTSTRAP_LAST_PHASE,
  bootstrapExitReached,
  bootstrapMissing,
  isBootstrapPhase,
} from "./bootstrap";
import { advanceAfterEpicApproved, buildRepoBootstrapView } from "./bootstrap-phases";
import { parseProjectDocs, type ProjectDoc } from "./project-docs";
import { planExecutionHold } from "./execution-hold";
import {
  AGENT_PROVIDERS,
  BLOCK_JUDGE_MODES,
  EFFORTS,
  isBlockJudgeMode,
  type CreateSessionInput,
  type EgressSuggestion,
  type ExecutionHold,
  type MaintainBlock,
  type HeldReason,
  type HeldTask,
  type StandardCreateInput,
  type UsageJudgeSpend,
} from "./types";
import type { EventHub } from "./events";
import type { EgressWatcher } from "./egress-watch";
import { PtyBridge } from "./pty-bridge";
import { SocketPtyBridge } from "./socket-pty-bridge";
import { CleanTerminalControl } from "./clean-terminal-control";
import { HerdrSocketClient } from "./herdr-socket-client";
import { CLEAN_TERMINAL_PREFIX } from "../shared/clean-terminal";
import {
  config,
  DONE_LENS_WINDOW_MS,
  SESSION_RETENTION_DAYS,
  SESSION_RETENTION_KEEP,
  clampCap,
  PR_REVIEW_CYCLES_MIN,
  PR_REVIEW_CYCLES_MAX,
  PLAN_REVIEW_CYCLES_MIN,
  PLAN_REVIEW_CYCLES_MAX,
  USAGE_HISTORY_RETENTION_MS,
} from "./config";
import {
  validateCreate,
  validatePlacementPreview,
  validateRequirementsDerive,
  validateRelaunchOverrides,
  relaunchKinds,
  taskKindConflict,
  validateModelChoice,
  validateReplaceAgentChoice,
  validateSessionMove,
  validateCloneUrl,
  validateForkTarget,
  validateNewProject,
  isAuthorized,
  originAllowed,
  classifyOrigin,
  safeRepoDir,
  expandHome,
  parseTermDims,
  validateSteers,
  validateBroadcast,
  validateRetry,
  validateIconPatch,
  validateEpicRunPatch,
  validateEpicAutoFixRequest,
  parseEpicLanding,
  type EpicRunPatch,
  validateEgressExtraHosts,
  validateSharedRepos,
  validateEgressMutedHosts,
  validateEgressStandardHosts,
  validateBrowserAllowedHosts,
  validateNameAllowlist,
} from "./validate";
import {
  verifySessionCookie,
  signCookie,
  serializeCookie,
  clearCookie,
  shouldRestamp,
  isSecureRequest,
  isLoopbackPeer,
  verifyPassword,
  SESSION_COOKIE,
} from "./operator-auth";
import { loopbackPeerSessionId, loopbackPeerUid } from "./peer-uid";
import {
  lastUpdateCall,
  recordUpdateCall,
  resolveUpdateCaller,
  resolveUpdateSession,
  type UpdateCallOutcome,
  type UpdateCallReason,
  type UpdateCallRecord,
  type UpdateCallSession,
  type UpdateCaller,
} from "./update-call";
import {
  normalizeRepositoryPaths,
  repositoryAllows,
  repositoryRoutePolicy,
  filterRepositoryEvent,
  type RepositoryRoute,
} from "./token-repositories";
import {
  AccessTokenService,
  looksLikeAccessToken,
  parseMintRequest,
  type VerifiedToken,
} from "./access-tokens";
import { isGhOptInPermission } from "./agent-gh-env";
import {
  instanceIdentity,
  instancePlatform,
  isSingleKeyBody,
  parseInstanceNamePatch,
  readBackendIdentity,
  setInstanceName,
} from "./remote-instances/identity";
import { type Capability, describeMissing } from "./remote-instances/capabilities";
import {
  HOUSE_STACK_SETTING,
  type HouseStackResolver,
  HouseStackUnresolvedError,
  parseHouseStack,
  sharedHouseStackResolver,
  storedHouseStack,
} from "./house-stack";
import {
  UPNEXT_QUICK_STARTS_SETTING,
  parseUpNextQuickStartsPatch,
  storedUpNextQuickStarts,
} from "./upnext-quick-starts";
import { ensureSlotShims } from "./slot-shims";
import {
  heavySlotSettingsView,
  resolveHeavySlotConfig,
  writeHeavyListFile,
} from "./heavy-slot-apply";
import {
  HEAVY_SLOT_SETTING,
  parseHeavySlotPatch,
  storedHeavySlotSettings,
} from "./heavy-slot-settings";
import { ISSUE_FILTER_SETTING, parseIssueFilterPatch, storedIssueFilter } from "./issue-filter";
import {
  type MachineView,
  type Placement,
  type PlacementDecision,
  type PlacementRefusal,
  PLATFORM_ORDER_SETTING,
  choiceDependsOn,
  loadDecision,
  describeRefusal,
  localMachine,
  parsePlatformOrder,
  placementActive,
  placementRecord,
  remoteMachineViews,
  storedPlatformOrder,
} from "./remote-instances/placement";
import { CapabilityService } from "./remote-instances/capability-probe";
import {
  type DecideDeps,
  type PlaceInput,
  decide as decideOver,
  localMachineView as localMachineViewOf,
} from "./remote-instances/decide";
import {
  DERIVABLE_CAPABILITIES,
  type AnsweredDerivation,
  type RequirementsDerivation,
  type TaskText,
} from "./requirements-classify-core";
import {
  RemoteInstanceService,
  parseConnectRequest,
  parseLabelPatch,
  type ConnectError,
  type RemoteInstanceRow,
  type SelfUpdateCall,
  type SelfUpdateRelay,
} from "./remote-instances/service";
import {
  type MachineRoute,
  type RemoteSessionMirror,
  type RemoteTerminal,
  type SessionHost,
} from "./remote-instances/sessions";
import {
  REMOTE_CLONE_FAILED,
  RemoteDispatcher,
  type RemoteDispatchRow,
  type RemoteDispatchView,
  type RemoteOutcome,
  type RemoteRefusalCode,
  placementOf,
} from "./remote-instances/dispatch";
import {
  isRecord,
  lostReach,
  postRemoteJson,
  requestRemote,
  type RemoteTarget,
} from "./remote-instances/client";
import {
  type HandoffPrepared,
  type MoveReply,
  type MoveSourcePort,
  type MoveTargetPort,
  type TargetOutcome,
  runMove,
} from "./remote-instances/move";
import {
  HandoffGitError,
  HandoffRefusedError,
  copyHandoffFile,
  isUploadName,
  type HandoffSource,
} from "./session-handoff";
import { IncomingMirrors, type MirrorClaim, parseMirrorClaim } from "./remote-instances/incoming";
import {
  clearMergedAcross,
  clearMergedSummaryAcross,
  forwardSessionRequest,
  forwardSessionUpload,
  MACHINE_READS,
  forwardMachineRead,
} from "./remote-instances/forward";
import { scopeAllows, scopeEventData } from "./token-scopes";
import {
  resolvePlanAnswers,
  parsePlanEditsRequest,
  checkPlanEdits,
  planEditSteerText,
  planHashOf,
  readPlanFile,
  PLAN_FILE,
  type PlanEditsRequest,
  type RawAnswer,
} from "./plan-gate";
import { operatorEditsBetween, standingOperatorEdits } from "./plan-provenance";
import type { AnswerAskOutcome } from "./ask-answer-service";
import type { PromptAnswerOutcome } from "./prompt-answer-service";
import { slugifyManual } from "./namer";
import {
  listRepos,
  reconcileRealPathsToRaw,
  readTodo,
  writeTodo,
  cloneRepo,
  createProject,
  listGithubOwners,
  listGithubRepos,
  forkRepo,
  type GhRunner,
  type GhOutRunner,
  realpathOrRaw,
} from "./repos";
import {
  diagnoseGithubAccess,
  githubSlugFromUrl,
  gitCredentialHelper,
  setupGitViaGh,
  type GithubAccessRunners,
} from "./github-access";
import { resolveDefaultBranch, fastForwardDefaultBranch } from "./pull";
import {
  nextSlot,
  scheduleCreateInput,
  validateScheduleInput,
  type Schedule,
} from "./schedules-core";
import { hasLocalWork } from "./schedule-noop";
import { analyzeReadiness, isGuardrailId } from "./readiness";
import { isOperatorOnly } from "./readiness-overview-core";
import {
  fileReadinessIssues,
  openReadinessIssues,
  readinessOverview,
  type OverviewDeps,
  type OverviewRepoInput,
} from "./readiness-overview";
import {
  isStaleSource,
  resolveScanSource,
  withSourceFiles,
  type ScanSource,
} from "./readiness-source";
import type { RepoFiles } from "./repo-files";
import { hardenPrompt } from "./harden";
import { applyForgeCheck, ForgeCheckNotApplicableError, forgeReadiness } from "./readiness-forge";
import type { GreenfieldService } from "./greenfield";
import { isForgeCheckId } from "./readiness-forge-core";
import {
  createUpgradeStory,
  frameworkDrift,
  UpgradeStoryNotApplicableError,
  type DriftDeps,
} from "./readiness-drift";
import { composeTaskBrief } from "./intent-shape";
import { normalizeRound } from "./task-shape";
import { HINT_MIN_CHARS } from "./prompt-coach-core";
import { listCommands, readCodexExtensions } from "./commands";
import { codexHome } from "./codex-usage";
import { listDirs, validateRoot, collapseHome } from "./dirs";
import {
  buildEgressAllowlist,
  connectorEgressHosts,
  egressEntryCovered,
  hostMatchesAllowlist,
  normalizeHost,
} from "./egress";
import {
  EGRESS_INCLUDE_STANDARD_VALUES,
  EGRESS_MUTED_HOSTS_SETTING,
  EGRESS_STANDARD_DEFAULT_SETTING,
  EGRESS_STANDARD_HOSTS_SETTING,
  isEgressIncludeStandard,
  androidHostsFor,
  isEgressMuted,
  readEgressGlobals,
  standardHostsFor,
  type EgressIncludeStandard,
} from "./egress-settings";
import { suggestLockfileHosts } from "./egress-lockfiles";
import { existingScratchpadDir, scratchpadHasFiles } from "./tmp-sweep";
import {
  listScratchpadMerged,
  resolveScratchpadOrAttachmentFile,
  attachmentDisposition,
  resolveScratchpadUploadDir,
  placeScratchpadUpload,
} from "./scratchpad";
import { buildTaskExport, resolveTranscript } from "./task-export";
import { readSubagentDescription } from "./subagent-meta";
import {
  recordArtifactPublish,
  setSessionArtifactsHidden,
  type ArtifactsHiddenRequest,
} from "./session-artifacts";
import { listWorktree, resolveWorktreeFile } from "./worktree-files";
import { locateSessionFile } from "./file-locate";
import { readHostFile, resolveHostFile, type HostLookup } from "./host-file";
import { loadSteers, saveSteers } from "./steers";
import { AMENDMENT_MAX_CHARS, amendmentSteerText } from "./task-amendments";
import { LASTING_MAX_CHARS, LASTING_MAX_ITEMS, renderLastingContext } from "./lasting-constraints";
import { loadIcons, setIcon } from "./project-icons";
import {
  SETTINGS_RELAY_HEADER,
  SETTINGS_SOURCE_ERRORS,
  SettingsSourceService,
  type SettingsSourceWrite,
  localRepoIndex,
  parseSettingsSourceBody,
} from "./settings-source";
import { listBranches } from "./branches";
import { computeDiff, toSessionDiff } from "./diff";
import { buildDiffNotes } from "./diff-annotations";
import { resolveDiffBase } from "./diff-base";
import { computeWorktreeStatus } from "./worktree-status";
import { readSessionUsage, jsonlPathFor, type SessionUsageRollup } from "./usage";
import { CodexTranscriptLocator, codexSessionActivity } from "./codex-activity";
import { buildUsageBreakdown } from "./usage-breakdown";
import { buildDeliveryMetrics } from "./delivery-metrics";
import { buildUsageTimeline } from "./usage-timeline";
import { isApiKeyMode } from "./spawn-auth";
import {
  detectDevCommand,
  loopbackV6Available,
  needsLoopbackV6,
  previewReach,
  serveLoopbackV6,
} from "./preview";
import { SharedBrowserError } from "./shared-browser";
import { isShelved } from "./shelve";
import { gateBrowserView, openBrowserView, type BrowserViewSession } from "./browser-view";
import {
  gateBrowserAttach,
  isBrowserAttachPath,
  makeBrowserBrokerHandlers,
  type BrowserWsData,
} from "./browser-broker";
import {
  ensurePreviewStartScript,
  findPreviewDevPort,
  previewScriptExists,
  resolvePreviewStartScriptPath,
  startPreviewScript,
  type PreviewLaunch,
} from "./preview-launch";
import { sessionActivity } from "./activity";
import { steerLog } from "./steer-log";
import type { SteeringReportService } from "./steering";
import type { StuckReportService } from "./stuck-report";
import type { StatsImportService } from "./stats-import";
import {
  restartCiRun,
  runIdFromJobUrl,
  type CiRestartForge,
  type CiRestartHolds,
  type RestartedJob,
} from "./ci-restart-hold";
import { sessionMessages } from "./agent-messages";
import { SessionPhaseService } from "./session-phase";
import { GoalTracker, PLAN_GATE_STOP_REASON } from "./goal";
import { firstRun } from "./first-run";
import {
  handleUpload,
  parseUploadFile,
  MAX_UPLOAD_BYTES,
  MAX_REQUEST_BODY_BYTES,
  stagingDir,
  uploadExtensionFromName,
  uploadFilename,
} from "./uploads";
import type { UsageLimits, UsageLimitsService } from "./usage-limits";
import type { UpdateRefusal, UpdateService } from "./update";
import type { HerdrUpdateService } from "./herdr-update";
import type { CodexUpdateService } from "./codex-update";
import type { PluginUpdateService } from "./plugin-update";
import type { RestartService } from "./restart";
import type { EntireConnection, EntireError, EntireErrorCode } from "./entire-connection";
import { DiagnosticsAcceptError, type DiagnosticsService } from "./diagnostics";
import type { VerifyKeyResult } from "./verify-key";
import type { StarPromptStatus } from "./star-prompt";
import type {
  PostMergeSteps,
  Session,
  AgentProvider,
  SessionPreviewState,
  PreviewReach,
  IssueRef,
  RelaunchOverrides,
  PlanGate,
  SessionArchiveReason,
} from "./types";
import type { HerdrDriver } from "./herdr";
import { matchAgent } from "./herdr";
import { herdrUsesExternalRegistrationSpawn } from "./herdr-capabilities";
import {
  terminalTransportMetrics,
  recordSocketAttach,
  recordFallback,
} from "./terminal-transport-metrics";
import type {
  GitForge,
  GitState,
  Issue,
  LinkedPr,
  MergedPr,
  MergeMethod,
  OpenPrSnapshot,
  PrStatus,
  PullRequest,
  RepoMergeSettings,
  WorkflowRun,
} from "./forge/types";
import {
  DEPENDABOT_REBASE_COMMAND,
  dependabotCommandText,
  EmptyDiffError,
  MergeEnqueuedError,
  MergeNotCompletedError,
  DraftsUnsupportedError,
  MergeNotReadyError,
  StackUntestedError,
} from "./forge/types";
import { buildIssueUrl, buildPrUrl, remoteUrl } from "./forge";
import { parseRemote } from "./forge/remote";
import { MERGE_ASYNC_MAX_WAIT_MS } from "./forge/github";
import { attemptsOf } from "./forge/gh-attempt";
import type { GithubRateLimitPayload } from "./forge/github-rate-limit";
import type { GithubActionsBillingPayload } from "./forge/github-actions-billing";
import { BaseCheckoutBusyError, MergeConflictError } from "./forge/local";
import { recordEpicIntegrationIfChild, settleMergedSession } from "./merge-teardown";
import { OWED_HANDOFF_LABEL, owedHandoffPrompt } from "./owed-handoff";
import type { IntegratedChildSettler } from "./integrated-child-settle";
import { deadBaseSession } from "./dead-base";
import { predecessorLanded, resolvePredecessor } from "./task-deps";
import {
  type PrCache,
  gitStateChanged,
  guardStaleTerminal,
  trustsTerminal,
  withIssueUrl,
} from "./pr-poller";
import {
  readRepoRoles,
  saveRepoRoles,
  readPendingRoles,
  readMergeSettings,
  closeRolesPr,
  enableRolesAutoMerge,
  annotateHandoff,
  normalizeLogin,
  type PendingRoles,
  type RepoRoles,
} from "./repo-roles";
import {
  evaluateMergeGate,
  mergeResponsibility,
  parseMergeConfirm,
  validateMergeConfirm,
  type MergeConfirm,
} from "./merge-gate";
import { pushDeviceId, type PushService } from "./push";
import type { Presence } from "./presence";
import type { StatusPoller } from "./poller";
import {
  parsePeerAttention,
  parsePeerQuestions,
  projectNativeQuestionDetails,
  projectNativeQuestions,
  projectPlanApproval,
  projectResearchResult,
  selectQuestions,
  unavailableAttention,
} from "./session-attention";
import { hasTaskConversation, effectiveAutopilot } from "./effective-autopilot";
import { planReleaseFingerprint } from "./plan-approval";
import type { CapacityIntent } from "./codex-capacity";
import type { SessionActivity } from "./activity-signal";
import type { DrainStatus, QueuedItem } from "./drain";
import { ACTIVE_LABEL, PRIORITY_LABEL } from "./drain-core";
import { logClaim } from "./drain-claims";
import { defaultQueueMaxWorking, hasStartRoom, isQueueMaxWorking } from "./start-room";
import {
  applyIssueDrainLabels,
  issueDrainState,
  LOW_PRIORITY_LABEL,
  parseIssueDrainOperation,
  type IssueDrainOperation,
} from "./issue-drain";
import type { Epic, EpicLanding, EpicRun, EpicSource } from "./epic-core";
import type { EpicDraft, EpicDraftProgress } from "./types";
import {
  providerSwitchSettings,
  type AutoBlockers,
  type AutoFixCauseCode,
  type AutoFixOption,
  type AutoFixOptionId,
  type EpicAutoFixState,
} from "./auto-blockers";
import {
  computeEpicOthersFlags,
  effectiveEpicLanding,
  queuedEpicRun,
  readEpicLandingLocked,
} from "./epic-core";
import type { EpicDiagnosis } from "./epic-diagnosis";
import { importEpicLinks, type ImportResult } from "./epic-import";
import { validateEpicDraft, materializeEpicDraft, forgeSupportsIssueCreation } from "./epic-author";
import {
  applyEpicDraft,
  applyQueueStep,
  applyQueueWrite,
  handleMcpRequest,
  type AgentControlDeps,
  AGENT_REPORTS_EVENT,
  toAgentReports,
  type ApplyResult,
  type GithubBackoff,
} from "./agent-control";
import { CiDownloads } from "./ci-download";
import { isOperatorAssistant } from "./operator-assistant-core";
import { ASSISTANT_INGRESS_HEADER } from "./assistant-ingress";
import { playwrightMirrorTokenSubject, relayPlaywrightBuild } from "./playwright-mirror";
import {
  parseAssistantViewFrame,
  renderAssistantView,
  type AssistantViewRegistry,
} from "./operator-assistant-view";
import { terminalClientKinds, terminalClientPlatforms } from "./terminal-client";
import type { OperatorDiagDeps } from "./operator-assistant-tools";
import type { OperatorActionDeps } from "./operator-assistant-actions";
import { parseAssistantPermissionsPatch } from "./operator-assistant-permissions";
import {
  completedEpicRows,
  computeLandingReady,
  enrichLandingEpics,
  epicHistoryRows,
  overlayPushedGate,
  publicCompletedEpic,
  storeEnrichDeps,
  type CompletedEpic,
} from "./completed-epic";
import {
  completedEpicScopeRepos,
  reconcileCompletedEpicsForRepo,
} from "./completed-epics-reconcile";
import { noPrCiHold, repoHasNoCiCached } from "./checks-gate";
import { parseEpicBody } from "./epic-parse";
import { countDefinedWorkflows, type CountsService, type RepoCounts } from "./backlog";
import { invalidateIssuePeek, peekIssue } from "./issue-peek";
import { createIssueWithLabels, issueForgeGap } from "./issue-create";
import { publishResearchReportIssue } from "./research-report-issue";
import {
  parseProbeReport,
  probeView,
  type ProbePublished,
  type ProbeView,
  type StoredProbeReport,
} from "./autonomy-probe";
import { branchOnRemote, probeGitFacts } from "./autonomy-probe-git";
import type { ResolveForge } from "./forge/resolve";
import { redactSecretText } from "./redact";
import { SNAPSHOT_TTL_MS, type OpenPrSnapshotService } from "./open-pr-snapshot";
import { landingPrCache } from "./landing-pr-cache";
import type { CiStartupFailureService } from "./ci-startup-failure";
import { dirname, join, normalize, basename, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import type { BunFile, Server, ServerWebSocket } from "bun";
import {
  ENCODING_SUFFIX,
  cacheControlFor,
  etagFor,
  etagMatches,
  isAssetPath,
  isCompressible,
  pickEncodings,
  type Encoding,
} from "./static-assets";
import { markPtyEvent } from "./instrument";
import { execGitSync } from "./safe-git";
import { opStart, withOp } from "./loop-watchdog";
import { startLoopLagMonitor, withServerTiming } from "./server-timing";
import { withSecurityHeaders } from "./security-headers";
import { isOperatorKeystroke, stampOperatorKeystroke } from "./operator-activity";
import {
  normalizeDefaultCodexModelSetting,
  clampCodexModelForAuth,
  normalizeDefaultModelSetting,
  normalizeRepoDefaultModelSetting,
  drainSpawnModel,
  resolveProviderDefaultModelSetting,
  normalizeRoleCli,
  normalizeRoleModelToken,
  modelCompatibleWithProvider,
  type CodexAuthMode,
} from "./default-model";
import { readCodexAuthMode } from "./codex-auth";
import { CODEX_STANDARD_UNAVAILABLE, isCodexSpeed } from "./codex-speed";
import { isMythosModel, ModelUnavailableError } from "./claude-account-models";
import {
  normalizeDefaultEffortSetting,
  normalizeProviderDefaultEffortSetting,
  normalizeRepoDefaultEffortSetting,
  drainSpawnEffort,
  resolveProviderDefaultEffortSetting,
  effortBelowHigh,
} from "./default-effort";
import { startSerially } from "./up-next";
import { parseTargetRepo, resolveTargetRepo, sessionIssue } from "./target-repo";
import { issueSpawnPrompt } from "./issue-spawn-prompt";
import { linkPromptIssue, sessionWorksIssue } from "./prompt-issue";
import { excludeHiddenSections } from "./up-next-core";
import type { UpNextSnapshot } from "./up-next-core";
import { prFixPrompt, prsHeldBySessions, type UpNextPr } from "./up-next-prs";
import {
  normalizeAgentProvider,
  normalizeRepoAgentProviderSetting,
  resolveSpawnAgentProvider,
  type RepoAgentProviderSetting,
} from "./agent-provider";
import { normalizeAuthModeSetting, writeApiKeyHelper, clearApiKeyHelper } from "./auth-mode";
import { normalizeOperatorLanguage } from "./operator-language";
import {
  PROFILE_RANK,
  SANDBOX_PROFILES,
  isRepoSandboxSetting,
  resolveProfile,
  type RepoSandboxSetting,
  SandboxAutoRefused,
} from "./sandbox";
import { cachedDefaultSandboxProfile, sandboxBackendWorks } from "./sandbox-default";
import { scanRepoAgentConfig } from "./repo-agent-config";
import {
  validateHookEvent,
  type HookEvent,
  type RawHookEvent,
  type SubagentEntry,
} from "./hooks-ingest";
import { quotaBlockReason, type BlockReason } from "./blocked";
import { upstreamStatus } from "./upstream-status";
import { shouldHold } from "./usage-hold";
import { taskStartEntry } from "./start-queue-core";
import {
  clearProviderFailover,
  providerFailoverOffer,
  providerFailoverStatus,
  readyAgentProviders,
  writeProviderFailover,
} from "./provider-failover";
import { PluginSpawnAborted } from "./plugins/types";
import { signedOff, type SignoffView } from "./signoff";
import { scanInstalled, installPlugin, uninstallPlugin } from "./plugins/manage";
import { isPublicHttpsUrl, type LookupFn } from "./browser-origin-policy";
import { randomUUID } from "node:crypto";
import { apnsEndpoint, isApnsToken, parseApnsEndpoint } from "./apns";
import { WARM_REPO_DAYS_SETTING, clampWarmRepoDays, type RepoWarmthService } from "./repo-warmth";
import { APNS_FIELDS, type ApnsSaveInput, type ApnsSettings } from "./apns-settings";
import {
  JUDGE_FIELDS,
  type JudgeSaveErrorCode,
  type JudgeSaveInput,
  type JudgeSettings,
} from "./judge-settings";
import { withTimeout } from "./async";

const UI_DIR = join(import.meta.dir, "..", "ui", "build");

/** The precompressed sibling the client can take, else the file itself (see static-assets.ts). */
async function negotiateFile(
  resolved: string,
  rel: string,
  acceptEncoding: string | null,
): Promise<{ file: BunFile; encoding: Encoding | null }> {
  if (isCompressible(rel)) {
    for (const encoding of pickEncodings(acceptEncoding)) {
      const sibling = Bun.file(resolved + ENCODING_SUFFIX[encoding]);
      if (await sibling.exists()) return { file: sibling, encoding };
    }
  }
  return { file: Bun.file(resolved), encoding: null };
}

async function serveFile(req: Request, resolved: string, rel: string): Promise<Response> {
  const original = Bun.file(resolved);
  const { file, encoding } = await negotiateFile(resolved, rel, req.headers.get("accept-encoding"));
  const etag = etagFor(file.size, file.lastModified, encoding);
  const headers: Record<string, string> = {
    "content-type": rel.endsWith(".webmanifest")
      ? "application/manifest+json"
      : original.type || "application/octet-stream",
    "cache-control": cacheControlFor(rel),
    etag,
  };
  if (isCompressible(rel)) headers.vary = "Accept-Encoding";
  if (encoding) headers["content-encoding"] = encoding;
  if (etagMatches(req.headers.get("if-none-match"), etag))
    return new Response(null, { status: 304, headers });
  return new Response(file, { headers });
}

async function serveStatic(req: Request, pathname: string): Promise<Response> {
  // strip leading traversal, normalize
  const rel = normalize(pathname)
    .replace(/^(\.\.(\/|\\|$))+/, "")
    .replace(/^\/+/, "");
  const target = rel === "" ? "index.html" : rel;
  const resolved = join(UI_DIR, target);
  // extra traversal guard: resolved path must stay within UI_DIR
  if (!resolved.startsWith(UI_DIR + "/") && resolved !== UI_DIR) {
    return serveFile(req, join(UI_DIR, "index.html"), "index.html");
  }
  if (await Bun.file(resolved).exists()) return serveFile(req, resolved, target);
  // A missing hashed chunk must fail as a chunk (→ the client's bounded reload), not parse the
  // SPA fallback as a JS module.
  if (isAssetPath(target)) return new Response("not found", { status: 404 });
  return serveFile(req, join(UI_DIR, "index.html"), "index.html");
}

export interface AppDeps {
  /** Test seam: does this host's bwrap self-test pass (#4586)? Default the real cached probe. */
  sandboxBackendWorks?: () => boolean;
  codexReset?: import("./codex-reset").CodexResetCoordinator;
  codexCapacity?: () => Promise<boolean>;
  codexAccountId?: () => string | null;
  store: SessionStore;
  service: SessionService;
  events: EventHub;
  /** Test seam: overrides MAX_UPLOAD_BYTES for the scratchpad upload route so the 413
   *  path is testable without allocating limit-sized fixtures. Production never sets it. */
  maxUploadBytes?: number;
  /** Live Codex auth mode; optional for tests and read on demand in production. */
  readCodexAuthMode?: () => CodexAuthMode;
  /** Without `model`: whether the logged-in Claude account has any Claude Mythos (the picker
   *  switch). With `model`: whether it can spawn that exact Mythos id (claude-account-models.ts).
   *  Absent → unavailable: Mythos is hidden and refused. */
  mythosAvailable?: (model?: string) => boolean;
  /** Memo slot (#1092) for the repo-config deep module. Optional so the
   *  many test `makeDeps()` builders need no change; routes never read it directly —
   *  they go through the total `repoConfig(deps)` accessor below,
   *  which lazily build-and-cache an instance from `store`(+`events`) on first use.
   *  `index.ts` injects explicit singletons so production shares one instance. */
  repoConfig?: RepoConfigService;
  repoLeitrechner?: RepoLeitrechnerService;
  /** Minted machine bearer tokens (#2082). Same memo-slot contract as the two above — the
   *  `accessTokens(deps)` accessor lazily builds one from `store`, so `checkAuth` always has an
   *  instance no matter which dispatch entry point the request arrived through. */
  accessTokens?: AccessTokenService;
  pairingCodes?: PairingCodeService;
  /** Per-peer `POST /api/login` budget (#2105); lazily built like `pairingCodes`. */
  loginAttempts?: PeerThrottle;
  /** Is this loopback connection the trusted proxy (#3368)? Absent ⇒ {@link defaultProxyTrust}
   *  (kernel socket owner vs `config.trustedProxyUid`). Test seam. */
  proxyTrust?: (sock: RequestSocket) => Promise<ProxyTrust>;
  /** Test seam: the agent session behind a request's connection (#3623). */
  peerSessionId?: (req: Request) => Promise<string | null>;
  /** Test seam (#3780): the operator's enabled plugins + personal skills the repo allowlist
   *  picker offers. Absent ⇒ {@link readAgentExtensions} (fresh reads under `~/.claude`, the Codex
   *  home and `~/.agents/skills`). */
  agentExtensions?: () => Promise<AgentExtensions>;
  /** Connected machines (#2759). Same memo-slot contract as `accessTokens`: the
   *  `remoteInstances(deps)` accessor lazily builds an unstarted one from `store`; `index.ts`
   *  injects the started singleton that runs the periodic probe. */
  remoteInstances?: RemoteInstanceService;
  /** The connected machine whose steers and repo emojis this Shepherd uses (#3967). Same memo-slot
   *  contract as `remoteInstances`: `settingsSource(deps)` lazily builds one over it; `index.ts`
   *  injects the one its session mirror feeds the machine's live edits to. */
  settingsSource?: SettingsSourceService;
  /** The Shepherds mirroring this one right now (#3056), one entry per open `?host=local` socket.
   *  Same memo-slot contract: `incomingMirrors(deps)` builds it on first use. */
  incomingMirrors?: IncomingMirrors;
  /** Sessions mirrored from connected machines (#2762) — read-only references held apart from
   *  `store` — their terminals, bridged to the machine at `/pty/:id` (#2764), and the routes their
   *  forwarded actions take (#2765). Absent ⇒ `GET /api/sessions`, `/events`, `/pty/:id` and the
   *  session routes carry local sessions only. */
  remoteSessions?: Pick<
    RemoteSessionMirror,
    "list" | "subscribe" | "has" | "terminalOwners" | "openTerminal" | "route" | "machines"
  > &
    Partial<Pick<RemoteSessionMirror, "acceptSession" | "epics">>;
  /** Sends new tasks to connected machines (#2763), lists the ones no machine has confirmed and
   *  cancels them (#2774), keeps the ones waiting for their machine and redirects them (#2775).
   *  Same memo-slot contract as `remoteInstances`: the `remoteDispatcher(deps)` accessor lazily
   *  builds one over it; `index.ts` injects the one its probe reconciles. */
  remoteDispatch?: RemoteDispatchPort;
  /** This instance's verified capabilities (#2770). Same memo-slot contract: the
   *  `capabilities(deps)` accessor lazily builds an unstarted one (no probe until asked);
   *  `index.ts` injects the started singleton that re-probes every 5 minutes. */
  capabilities?: CapabilityService;
  /** This host's platform as `GET /api/instance` reports it and the machine choice (#2772) ranks
   *  it. Absent ⇒ the real one; tests stand in for another platform. */
  hostPlatform?: string;
  /** Host telemetry seam: tests supply fixed observations instead of developer-machine load. */
  hostLoad?: () => HostLoadSnapshot | null;
  /** Locates a Codex session's rollout for the transcript reads (issue #1992), with the TTL cache
   *  + miss backoff that keeps the Activity tab's 5s poll off the `$CODEX_HOME` tree. Optional for
   *  the same reason as the two above — the `codexTranscripts(deps)` accessor lazily builds one. */
  codexTranscripts?: CodexTranscriptLocator;
  /** Derives each session's `phase` (#2586) for the session reads; the `sessionPhases(deps)`
   *  accessor lazily builds one. */
  sessionPhases?: SessionPhaseService;
  /** Mirrors each Claude session's `/goal` from its transcript and decides the plan-gate Stop
   *  pause (#2596); the `goalTracker(deps)` accessor lazily builds one. */
  goals?: Pick<GoalTracker, "onStop">;
  /** Server-side plugin registry (issue #1124); absent → `/api/plugins/*` 404s and the
   *  Settings → Plugins panel stays hidden (the zero-plugin invariant). */
  pluginRegistry?: PluginRegistry;
  /** Plugins dir on disk (`config.pluginsDir`), for the install/uninstall/scan management
   *  routes. Absent in tests that don't wire it → `/api/plugins/manage/*` falls through. */
  pluginsDir?: string;
  usageLimits: Pick<UsageLimitsService, "limits" | "projections">;
  /** On-demand Postgres (#4232): `postgres_request` over the agent ingress, and re-applied after
   *  a `postgres` settings change (turning it off stops the server). Absent ⇒ off. */
  postgres?: Pick<
    PostgresService,
    "applySettings" | "request" | "reset" | "sessionStatus" | "settings" | "promote"
  >;
  /** Stop gate (#4583): the Stop hook's `begin`/`report`; absent → the hook fails open. */
  stopGate?: Pick<import("./stop-gate").StopGateService, "begin" | "report">;
  /** Host-wide heavy-check slot (#3181); absent → `/api/heavy-slot` reports it switched off. */
  heavySlot?: HeavySlotSource &
    Partial<
      Pick<
        import("./heavy-slot").HeavySlotService,
        | "acquire"
        | "acquireOperator"
        | "started"
        | "finish"
        | "bind"
        | "oomNote"
        | "applyConfig"
        | "refreshPressure"
        | "admitStart"
        | "forgetStart"
      >
    >;
  /** Force a `/usage` re-scrape (calibration) and return fresh limits plus whether the probe
   *  actually returned a usable frame this run; absent in tests that don't wire the live
   *  calibrator (the route then falls back to the current snapshot, treated as scraped). */
  refreshUsage?: () => Promise<{ limits: UsageLimits; scraped: boolean }>;
  /** Today's judge spend for the usage lens (#2369); absent in tests that skip it. */
  judgeSpend?: { today: () => UsageJudgeSpend };
  /** The decision model's connection behind Settings → Decision model (#3071); absent in tests
   *  that skip it. */
  judgeSettings?: Pick<JudgeSettings, "hasKey" | "status" | "save" | "verify" | "remove">;
  /** The Entire hosts behind Settings → Workspace (#4763); absent in tests that skip it. */
  entireConnection?: Pick<
    EntireConnection,
    "status" | "test" | "save" | "disconnect" | "addGitInclude"
  >;
  /** Incremental per-session rollup; absent in tests → breakdown falls back to re-parsing JSONL. */
  usageRollup?: SessionUsageRollup;
  /** Range-filtered Codex raw tokens by model; absent in tests → empty Codex model block. */
  codexModelUsage?: (cutoff: number) => import("./codex-usage").CodexModelUsage;
  /** Live GitHub REST + GraphQL rate-limit buckets (via `gh api rate_limit`, which is
   *  itself quota-exempt); absent in tests → `/api/usage/github` 503s. */
  githubRateLimit?: () => Promise<GithubRateLimitPayload>;
  /** This month's GitHub Actions allowance per account (personal + orgs); absent in tests →
   *  `/api/usage/github-actions` 503s. */
  githubActionsBilling?: () => Promise<GithubActionsBillingPayload>;
  /** Shepherd's GitHub backoff trackers, read live for `self_status` (#2860); absent in tests →
   *  its `github` block reads null. */
  githubBackoff?: () => GithubBackoff;
  /** Resolve the git forge for a repo dir; null when none is configured. */
  resolveForge?: ResolveForge;
  /** Override the Research publication credential source in integration tests. */
  researchIssueToken?: (session: Session) => Promise<string | null>;
  /** Forge for Shepherd's own repo (SHEPHERD_REPO_SLUG), filed into without a registered clone
   *  (#4003); absent → POST /api/feedback/issues 503s. */
  resolveShepherdForge?: () => GitForge | null;
  /** Self-update tracker; absent in environments where it isn't wired. */
  updates?: Pick<UpdateService, "current" | "apply"> &
    Partial<Pick<UpdateService, "applyState" | "dirtyStatus">>;
  /** herdr-version tracker + applier; absent in environments where it isn't wired. */
  herdrUpdates?: Pick<
    HerdrUpdateService,
    "current" | "status" | "apply" | "downgrade" | "restartServer"
  >;
  /** codex-version tracker + applier; absent in environments where it isn't wired. */
  codexUpdates?: Pick<CodexUpdateService, "current" | "apply" | "releaseNotes">;
  /** installed-plugin update tracker: `current()` for the badge/status, `check()` for
   *  an on-demand re-scan, `apply()` to fetch-and-swap a plugin's new version on disk
   *  (issue #1124); absent when unwired. */
  pluginUpdates?: Pick<PluginUpdateService, "current" | "apply" | "check">;
  /** DNS seam for the Web Push endpoint check (#3338); defaults to the system resolver. */
  pushLookup?: LookupFn;
  /** one-click shepherd restart (optionally with a herdr live-handoff first);
   *  absent in environments where it isn't wired (tests). */
  restart?: Pick<RestartService, "apply">;
  /** environment-readiness diagnostics (issue #623); absent in tests that don't wire it. */
  diagnostics?: Pick<DiagnosticsService, "current" | "check" | "fix" | "accept" | "unaccept">;
  /** Restarts live Claude sessions after a repo's claude.ai-connector switch flips; absent → the
   *  15s tick never runs either (tests), so a flip applies at each session's next resume. */
  connectorRestart?: Pick<
    import("./connector-restart").ConnectorRestartService,
    "sweep" | "pending"
  >;
  /** Shared Browser lifecycle (ADR 0001); absent in tests that don't exercise Browser Attach. */
  sharedBrowser?: Pick<
    import("./shared-browser").SharedBrowserManager,
    "attach" | "open" | "stop" | "sessionTab"
  >;
  /** In-netns dev server forwards for confined Browser Attach (#2889); absent → none. */
  netnsDevForward?: Pick<import("./netns-dev-forward").NetnsDevForwarder, "devPort" | "forward">;
  /** Login Requests (#2882); absent → `browser_request_login` answers "unavailable". */
  loginRequests?: Pick<
    import("./login-request").LoginRequestService,
    "request" | "wait" | "wouldCreate" | "resolve" | "snapshot"
  >;
  /** Test seam: one `browser_request_login` call's wait window (ms); default LOGIN_WAIT_MS. */
  loginWaitMs?: number;
  /** gh permission requests (#4119); absent → `gh_request_permission` answers "unavailable". */
  ghPermissionRequests?: Pick<
    import("./gh-grant").GhPermissionRequestService,
    "request" | "wait" | "acknowledge" | "resolve" | "snapshot" | "get"
  >;
  /** Opt-in gh grants (#4119); absent → the grant/revoke routes answer 503. */
  ghGrants?: Pick<import("./gh-grant").GhGrantService, "grant" | "revoke">;
  /** Shared-repo requests; absent → `gh_request_repo_access` answers "unavailable". */
  sharedRepoRequests?: Pick<
    import("./shared-repo-grant").SharedRepoRequestService,
    | "settleReady"
    | "dropGranted"
    | "request"
    | "wait"
    | "acknowledge"
    | "resolve"
    | "snapshot"
    | "get"
  >;
  /** Shared-repo grants; absent → the answer/revoke routes answer 503. */
  sharedRepoGrants?: Pick<import("./shared-repo-grant").SharedRepoGrantService, "grant" | "revoke">;
  /** Creates issues in another repo; absent → `gh_create_issue` answers "unavailable". */
  createCrossRepoIssue?: import("./shared-repo-grant").SharedRepoGrantService["createIssue"];
  /** What a session may read beyond its own repo, and whether each token is in place. */
  sharedRepoStatus?: import("./shared-repos").SharedRepoSync["status"];
  /** Throws when the GitHub App can't reach `owner/name`; absent ⇒ unchecked. */
  checkSharedRepo?: (repo: string) => Promise<void>;
  /** Bring a repo's live sessions in line with its changed shared repos. */
  resyncSharedRepos?: (repoPath: string) => Promise<void>;
  /** Per-repo agent secrets (#4122); absent → the repo-secrets routes answer 503. */
  agentSecrets?: AgentSecretStore;
  /** Operator approvals for the assistant's `ask` actions (audit F08); absent ⇒ those refuse. */
  actionRequests?: Pick<
    import("./action-request").ActionRequestService,
    "request" | "wait" | "resolve" | "snapshot"
  >;
  /** Test seam: one `ask` action call's wait window (ms); default ACTION_WAIT_MS. */
  actionWaitMs?: number;
  /** Browser Attach token signer (ADR 0001); absent → the broker refuses every attach. */
  browserToken?: Pick<import("./browser-token").BrowserTokenSigner, "verify">;
  /** Agent-ingress key verifier (audit F08, every session since #3337); absent → the agent
   *  ingress refuses every call except the token-gated `browser` route. */
  assistantIngress?: Pick<import("./browser-token").BrowserTokenSigner, "verify">;
  /** Test seam: the Playwright download relay's upstream fetch; default global `fetch`. */
  playwrightMirrorFetch?: typeof fetch;
  /** GitHub-star nudge: tracks first-use + the operator's choice, stars the repo
   *  via gh. Absent in tests that don't exercise it. */
  starPrompt?: {
    status(): StarPromptStatus;
    dismiss(): StarPromptStatus;
    snooze(): StarPromptStatus;
    star(): Promise<StarPromptStatus>;
  };
  /** Herdr driver (for liveness checks). Absent in some tests; gate fails open. */
  herdr?: Pick<HerdrDriver, "listAsync">;
  /** True when the herdr socket driver is active (flag on + protocol probe ok). Gates the socket terminal path; absent/false → node-pty. */
  herdrSocketActive?: boolean;
  /** In-memory PR-status cache surfaced in the list overview; absent in tests
   *  that don't exercise it. */
  prCache?: PrCache;
  /** #3831: the PR poller's start-failure overlay, applied to the on-demand `/git` read too so
   *  its write-through never reverts it. Absent ⇒ the raw forge state. */
  ciStartupFailure?: Pick<CiStartupFailureService, "stamp">;
  /** #2863: operator CI restart (POST /api/sessions/:id/ci/restart) — the shared hold that keeps
   *  red-CI steers off the cancelled run, a PR re-poll, and the background flow (injectable for
   *  tests). Absent → 503. */
  ciRestart?: {
    holds: CiRestartHolds;
    refreshPr: (id: string) => void;
    run?: typeof restartCiRun;
  };
  /** #3133: freeze a merged session's manual steps into the Owed lens. The local-merge route
   *  settles in-tree with no session:git merged event, so it calls this directly. */
  materializeManualSteps?: (s: Session, prNumber: number, prTitle: string) => void;
  /** Carry a ticked / un-ticked Owed step over to its PR's checkbox, in the background. */
  mirrorManualStepTick?: (sessionId: string, stepId: string) => void;
  /** #3016: settles an epic child this machine ran once the epic's leading machine merged it
   *  (`POST /api/sessions/:id/settle-integrated`). Absent in tests that don't exercise it. */
  integratedChildSettler?: Pick<IntegratedChildSettler, "settle">;
  /** Whether a name-matched terminal PR's head commit belongs to the session's
   *  branch — same guard the poller injects, so the on-demand git endpoint can't
   *  flip GitRail to a false MERGED on a reused-name collision. Absent → unguarded
   *  (tests). */
  ownsPr?: (s: Session, headSha: string) => boolean | null;
  /** Last-emitted activity signal per running session, for client bootstrap; absent in tests that skip it. */
  activity?: { snapshot(): Record<string, SessionActivity> };
  /** Last-swept claude-process liveness per session (does a `claude` process still
   *  live in the worktree?), for client bootstrap; updates flow via the
   *  `session:claude-alive` event. Absent in tests that skip it. */
  claudeAlive?: { snapshot(): Record<string, boolean> };
  /** Ids of sessions currently classified `stranded` (herdr-restored husk needing revival), for the
   *  batch "revive all" endpoint (#1630). Absent in tests that skip it. */
  stranded?: { ids(): string[] };
  /** Sessions herdr reports blocked whose TUI shows a live turn spinner
   *  (working-while-blocked display flag), for client bootstrap; updates flow via
   *  the `session:working-blocked` event. Absent in tests that skip it. */
  workingBlocked?: { snapshot(): Record<string, boolean> };
  /** Resting sessions whose claude still runs a non-server background shell, for client bootstrap
   *  of the `session:background-busy` event. Absent in tests that skip it. */
  backgroundBusy?: { snapshot(): Record<string, boolean> };
  /** Last-emitted block reason per session, for client bootstrap; updates flow via the
   *  `session:block` event. Lets a fresh page load / push-then-open surface a live block
   *  (incl. an MCP-auth `authUrl`) that was edge-emitted before the client connected. */
  blocks?: { snapshot(): Record<string, BlockReason> };
  codexQuestions?: Pick<import("./codex-questions").CodexQuestionTracker, "answered">;
  /** Live preview port per session, for client bootstrap; absent until PreviewService is wired (Task 2+).
   *  `session:preview` events are emitted via PreviewService.onChange in index.ts. */
  preview?: {
    snapshot(): Record<string, SessionPreviewState>;
    ensure?(sessionId: string, devPort: number, upstreamPort?: number): number | null;
    /** The session's live dev-server port, or null when no preview listener is bound. */
    devPortFor?(sessionId: string): number | null;
  };
  /** Local preview launcher. Defaults to `.git/shepherd/preview-start.sh` scripts;
   *  injectable so route tests never spawn real dev servers. */
  previewLauncher?: {
    findDevPort(worktreePath: string, sessionId: string): Promise<number | null>;
    scriptExists(path: string | null | undefined): Promise<boolean>;
    scriptPath(worktreePath: string): Promise<string | null>;
    ensureScript(worktreePath: string, command: string): Promise<string | null>;
    startScript(
      scriptPath: string,
      worktreePath: string,
      launch?: PreviewLaunch | null,
    ): Promise<void>;
  };
  /** Tailscale serve registration status per session slot; absent when auto-serve is
   *  disabled or tailscale is unavailable. Merged into /api/preview responses. `permissionDenied`
   *  is the serve service's refused-serve-config latch, read by `GET /api/sessions/:id/preview`. */
  previewServe?: { snapshot(): Record<string, "ok" | "failed">; permissionDenied?(): boolean };
  /** Web Push delivery; absent in tests that don't exercise notifications. */
  push?: Pick<PushService, "publicKey" | "subscribe" | "unsubscribe" | "apnsEnabled" | "testSend">;
  /** APNs credentials behind Settings → Notifications (#2696); absent in tests that skip them. */
  apnsSettings?: Pick<ApnsSettings, "status" | "save" | "remove">;
  /** Active-window tracker fed by /events presence frames; gates push suppression. */
  presence?: Pick<Presence, "set" | "drop" | "connect">;
  /** Status poller; used to manually dismiss a stall flag (`acknowledgeStall`) and, when
   *  `hooksSignals` is on, as the Phase-1 signal sink the index.ts onSignal closure feeds
   *  push events to (`ingestActivity` / `ingestNotification` — issue #704). The route
   *  itself never calls the ingest methods; the onSignal closure in index.ts does. */
  poller?: Pick<
    StatusPoller,
    | "acknowledgeStall"
    | "ingestActivity"
    | "ingestNotification"
    | "currentNativeAsks"
    | "currentNativeAskDetails"
    | "currentNativePlanApproval"
  >;
  /** Phase-0 hook ingest ring buffer (issue #704); absent in tests/envs that skip it.
   *  `record` is observe-only here — it forwards to signals only when Task 3 wires
   *  `onSignal` (the `hooksSignals` flag). */
  hooks?: {
    record(id: string, ev: HookEvent): void;
    snapshot(id: string): HookEvent[];
    /** Every tracked session's sub-agent roster, keyed by sessionId (Phase 3, #710);
     *  served at `GET /api/subagents` for a global bootstrap, mirror of `activity`. */
    allSubagentsSnapshot(): Record<string, SubagentEntry[]>;
    /** Sub-agent task names: does the roster entry still lack one / attach one (and push). */
    subagentNeedsDescription(id: string, agentId: string): boolean;
    setSubagentDescription(id: string, agentId: string, description: string): void;
  };
  /** Egress drop-watcher (#3921): the hooks route hands its queued blocked-host notes to the agent
   *  and `self_status` lists the blocks. Absent ⇒ no notes, `egressBlocked` reads null. */
  egress?: Pick<EgressWatcher, "flush" | "takeNotes" | "blockedHosts">;
  /** The Operator Assistant's view reports (#3161): written by `serve()` from the `\x00view:`
   *  frames of the client owning the assistant's terminal, read by its `UserPromptSubmit` hook
   *  route. Absent → no view is kept and the hook answers the "unknown" block. */
  assistantView?: AssistantViewRegistry;
  /** #3165: types an operator's panel answer into an open AskUserQuestion dialog and verifies it.
   *  Absent in tests/envs that skip it → `answer-ask` answers 409. */
  askAnswers?: {
    answer(
      id: string,
      toolUseId: string,
      answers: RawAnswer[],
      requestId?: string,
      onKeys?: (keys: { sent: number; total: number }) => void,
    ): Promise<AnswerAskOutcome>;
  };
  /** #4782: types one offered option into an open menu or (y/n) prompt. Absent in tests/envs that
   *  skip it → `answer-prompt` answers 409. */
  promptAnswers?: {
    answer(id: string, promptId: string, optionIndex: number): Promise<PromptAnswerOutcome>;
  };
  /** Snapshot of critic verdicts keyed by session id (+ in-flight run ids); absent in tests that skip it. */
  reviewCache?: {
    snapshot(): Record<string, import("./types").ReviewVerdict>;
    reviewing?(): Array<{ id: string } & import("./types").ReviewerEnv>;
  };
  /** #1944: clamp/refusal notices keyed by session id, plus the Retry that clears one. A
   *  DISPLAY sidecar — never a gating row — so it has its own route rather than riding on
   *  /api/plan-gates or /api/reviews. Absent in tests that skip it. */
  spawnNotices?: {
    snapshot(): Record<string, import("./types").SpawnNotice[]>;
    /** Clear one notice (and its suppression key), so the next consider() re-attempts.
     *  Returns true when a row was actually removed. */
    retry(sessionId: string, kind: import("./types").SpawnNoticeKind): boolean;
  };
  /** Snapshot of plan-gate verdicts keyed by session id (+ in-flight reviewer ids); absent in
   *  tests that skip it. The parallel of reviewCache for the pre-execution plan gate. */
  planGateCache?: {
    snapshot(): Record<string, import("./types").PlanGate>;
    /** In-flight plan reviews with their reviewer env (CLI + model + effort), so a reload
     *  mid-review restores which coding CLI/model is doing the review — not just that one runs. */
    reviewing?(): Array<{
      id: string;
      provider: import("./types").AgentProvider | null;
      model: string | null;
      effort: string | null;
    }>;
  };
  /** Trigger an adversarial plan review for a session on demand (the /review-plan route).
   *  Wired to PlanGateService.consider in index.ts; absent in tests that don't exercise it. */
  planGate?: {
    answerQuestions?: import("./plan-gate").PlanGateService["answerQuestions"];
    resolveDelivery?: import("./plan-gate").PlanGateService["resolveDelivery"];
    consider: import("./plan-gate").PlanGateService["consider"];
    isReviewing?: import("./plan-gate").PlanGateService["isReviewing"];
    isRetryingRelease?: import("./plan-gate").PlanGateService["isRetryingRelease"];
    /** Reset the plan-gate round so the quota block clears, re-delivering findings to the agent.
     *  Async since #1567 — resolves true when the re-delivered steer reached the live pane. */
    resume?(session: Session): Promise<boolean>;
    /** Reset the plan-gate round WITHOUT re-delivering findings (dismiss the quota block). */
    dismiss?(session: Session): void;
    /** Cancel the session's in-flight plan review — never the PR critic. An operator plan edit
     *  (#3514) supersedes the text under review. */
    cancel?(sessionId: string): Promise<"cancelled" | "skipped" | "none">;
  };
  planReleaseIntents?: () => readonly CapacityIntent[];
  /** Operator hold / cancel of whichever review (critic or plan gate) is in flight for a session
   *  (the POST /review-hold and /review-cancel routes). Wired in index.ts; absent in tests that
   *  don't exercise it. `hold` returns the kind it acted on, or null when nothing is in flight. */
  reviewControl?: {
    hold(sessionId: string, held: boolean): "critic" | "plangate" | null;
    cancel(
      sessionId: string,
    ): Promise<{ kind: "critic" | "plangate"; status: "cancelled" | "skipped" | "none" }>;
  };
  /** Operator-initiated critic review (the POST /review-pr route). Wired to
   *  ReviewService.forceReview in index.ts; absent in tests that don't exercise it. */
  reviewTrigger?: {
    force(session: Session, git: GitState): Promise<import("./review").ReviewOutcome>;
    /** Reset escalation counters WITHOUT re-triggering a review (dismiss the quota block). */
    clearStallState?(session: Session): void;
  };
  /** Snapshot of session recaps keyed by session id; absent in tests that skip it. */
  recapCache?: { snapshot(): Record<string, import("./types").Recap> };
  /** Force-regenerate a session recap on demand (the /recap/regenerate route). */
  recap?: { regenerate(session: Session): Promise<"started" | "empty" | "error"> };
  /** Steering report (#4175/#4176): latest stored report + trend/unread, single-flight manual run,
   *  mark-seen. Absent in tests that skip it; the routes then answer 503. */
  steering?: Pick<SteeringReportService, "snapshot" | "start" | "markSeen">;
  /** Stuck report (#4600): latest stored report + single-flight manual run. Absent in tests that
   *  skip it; the routes then answer 503. */
  stuck?: Pick<StuckReportService, "snapshot" | "start">;
  /** Recover old daily stats from backup snapshots (src/stats-import.ts). */
  statsImport?: Pick<StatsImportService, "snapshot" | "startPreview" | "startImport">;
  /** Live hold-reason snapshot keyed by session id; absent in tests that skip it. */
  holds?: { snapshot(): Record<string, import("./types").HoldReason> };
  /** Up Next (#1169) cross-repo ranked queue of un-started work. `snapshot` is the cached
   *  in-memory snapshot (null until the first compute); `refresh` forces a single-flight
   *  recompute. Absent in tests/environments that don't wire it. */
  upNext?: {
    snapshot(): UpNextSnapshot | null;
    refresh(): Promise<UpNextSnapshot>;
    /** The manual refresh: recompute reading cold repos live too (#2837). */
    refreshLive?(): Promise<UpNextSnapshot>;
    /** Lens-open recompute, skipped while the snapshot is younger than `maxAgeMs` (#2658). */
    refreshIfStale(maxAgeMs: number): void;
    /** Recompute (guaranteed-fresh, verify-and-retry) until the just-started items drop from
     *  the lens — i.e. their `shepherd:active` claim labels have landed. Backgrounded by the
     *  caller so it never blocks the start response. */
    recomputeUntilCleared(
      started: readonly { repoPath: string; issueNumber: number }[],
    ): Promise<void>;
    /** Raw-path-space hidden set (reconciled), applied at read time for instant freshness. */
    hiddenRepoPathsRaw(): Set<string>;
    /** Re-apply the issue filter to the cached input, without a forge refetch (#3017). */
    refilter(): void;
    /** Re-read one PR live and republish (the PR preview's sync). False when the repo can't read
     *  single PRs right now; a failing read rejects. */
    syncPr(repoPath: string, number: number): Promise<boolean>;
  };
  /** Verify the configured api-key authenticates end-to-end (the /settings/verify-key route);
   *  absent in environments where it isn't wired. Returns only {ok,reason?,detail?} — no key/path. */
  verifyKey?: () => Promise<VerifyKeyResult>;
  /** House Stack version resolver (#3108); defaults to the process-wide registry-backed one. */
  houseStackResolver?: Pick<HouseStackResolver, "resolve">;
  /** Backlog counts service; absent in tests that don't exercise it. */
  backlog?: Pick<CountsService, "counts"> & Partial<Pick<CountsService, "peekAt">>;
  /** Read a repo's committed `.shepherd/roles.json` (#2299). Seam over `readRepoRoles` so the
   *  manual-merge gate is testable without a real repo whose default branch carries the file.
   *  Absent ⇒ the real reader. */
  readRoles?: (repoPath: string) => RepoRoles;
  /** Shared per-repo open-PR snapshot cache (read by the PRs tab; warmed by the pr-poller).
   *  `invalidate` is evicted after an interactive merge so the panel's refetch misses the
   *  stale snapshot; `peek` serves the completed-epics landing state without a fetch. Both are
   *  optional so `get`-only test stubs keep compiling.
   *  Absent in tests that don't exercise it — the PRs route then fetches fresh. */
  openPrSnapshot?: Pick<OpenPrSnapshotService, "get"> &
    Partial<Pick<OpenPrSnapshotService, "invalidate" | "peek">>;
  /** Repo fingerprint (#2756). `ensureFresh(slug, demand)` runs before a view reads that repo's
   *  issues, fingerprinting just that repo — `demand` (the client sent `fresh=1`: an operator
   *  opening the view) allows a shorter gap than a timed re-request (#2869); `coversRepo` says
   *  the repo's issue changes are observed (so the completed-epics GET leaves its reconcile to
   *  the fingerprint). Absent in tests that don't exercise it. */
  fingerprint?: {
    ensureFresh(slug: string, demand?: boolean): Promise<void>;
    coversRepo(repoDir: string): boolean;
  };
  /** The warm repo set (#2837): `isWarmPath` gates background reads; `touch` records the operator
   *  opening a repo (true when that promoted a cold one). Absent ⇒ every repo is warm. */
  warmth?: Pick<RepoWarmthService, "isWarmPath" | "touch">;
  /** Force-refresh one repo's backlog counts (bypassing the read-TTL) and push the
   *  rebuilt overview to every client. Fired after a mutation that changes a repo's
   *  open issue/PR counts (e.g. a merge) so the counters + headline drop the item
   *  immediately instead of lingering until the next warm poll. Absent in tests. */
  refreshBacklog?: (repoDir: string) => Promise<void>;
  /** PR-gated AI doc agent (issue #882). Optional + flag-gated (config.docAgentEnabled); the route
   *  404s when the flag is off or the service is unwired. Wired to DocAgentService in index.ts. */
  docAgent?: {
    consider: (repoPath: string) => Promise<import("./doc-agent").DocAgentResult>;
    isRunning: (repoPath: string) => boolean;
  };
  /** Maintain loop (#2157). Optional + flag-gated (config.maintainLoopEnabled): the manual sweep
   *  route 404s when the flag is off or the service is unwired, and the `maintain` block on the
   *  delivery payload reports `enabled: false`. Wired to MaintainService in index.ts. */
  maintain?: {
    sweep: (opts?: { force?: boolean }) => Promise<void>;
    snapshot: () => {
      readings: import("./types").BandReading[];
      recentRuns: import("./types").MaintainRun[];
    };
  };
  /** Operator schedules (#3469): run-now for `POST /api/schedules/:id/run`. Absent → that route
   *  503s; CRUD works off the store alone. Wired to ScheduleService in index.ts. */
  schedules?: {
    runNow: (id: string) => Promise<import("./schedules-core").ScheduleRun | null>;
  };
  /** Open a PR adding Shepherd's managed `.shepherd-*` ignore block to a repo's `.gitignore`. */
  gitignoreAdopter?: {
    adopt: (repoPath: string) => Promise<import("./gitignore-adopt").AdoptResult>;
  };
  /** Readiness greenfield profile + bootstrap must-haves (#3107); absent → no must-haves gate. */
  greenfield?: Pick<GreenfieldService, "refresh" | "mustHavesMissing" | "ciHold">;
  /** #3112: a bootstrap repo's phase moved forward (`phase` = the new one) because of `sessionId`'s
   *  work — proposes the next attended session to the operator (push). Absent in tests. */
  onBootstrapAdvance?: (repoPath: string, phase: number, sessionId: string) => void;
  /** Self-draining work queue snapshot; absent in tests that don't exercise it. */
  drain?: {
    snapshot(): Promise<DrainStatus[]>;
    /** #2858: the landing row last pushed as epic:landing-gate, or null. */
    pushedLandingGate?(repoPath: string, parentIssueNumber: number): CompletedEpic | null;
    resolveClaim?(
      repoPath: string,
      number: number,
      action: "release" | "close",
    ): Promise<
      { ok: true } | { ok: false; error: "changed" | "unverified" | "unsupported" | "failed" }
    >;
    queue(repoPath: string): Promise<QueuedItem[]>;
    /** One-shot: keep ACTIVE_LABEL on the next `session:archived` for this id (a
     *  relaunch is not a retire — the actively-worked issue stays claimed). */
    retainClaim(id: string): void;
    /** Assemble the live Epic for a repo's running epic (server routes + pump). */
    buildEpic(repoPath: string, run: EpicRun): Promise<Epic | null>;
    /** True while the repo's open-issue listing is failing — buildEpic then yields no epic. */
    issueListingFailed?(repoPath: string): boolean;
    /** On-demand structural diagnosis for one epic parent (GET /api/epic/diagnose). */
    diagnoseEpic(repoPath: string, run: EpicRun): Promise<EpicDiagnosis | null>;
    /** #3453: what keeps an epic's children from starting unattended and the fixes that start
     *  them (GET|POST /api/epic/auto-fix). Optional — absent in tests that don't need it. */
    autoBlockers?(repoPath: string, run: EpicRun): AutoBlockers;
    /** Operator approves the next epic-attended spawn for the given repo. */
    approveEpicNext(repoPath: string): void;
    /** #2973: start the repo's epic-queue head with its stored settings (the operator stopped the
     *  leader); null when the queue is empty. */
    promoteQueuedEpic(repoPath: string): import("./epic-core").EpicQueueEntry | null;
    /** Drive one pump cycle across all drain-enabled repos. */
    tick(): Promise<void>;
    /** #1841: operator-triggered conflict rework for a conflicting epic landing PR
     *  (POST /api/epics/completed/resolve-conflicts). Optional — absent in tests that don't need it. */
    resolveLandingConflict?(
      repoPath: string,
      parent: number,
    ): Promise<import("./drain").ResolveLandingConflictResult>;
    /** #3101: operator "continue anyway" for a running epic's base hold
     *  (POST /api/epic/base-override). Optional — absent in tests that don't need it. */
    overrideEpicBaseHold?(
      repoPath: string,
      parent: number,
      kind: "base" | "predecessor",
    ): Promise<{ ok: true } | { ok: false; error: "no-epic" | "transient" }>;
    /** #3101: operator-triggered base rework for a conflict-held running epic
     *  (POST /api/epic/base-rework). Optional — absent in tests that don't need it. */
    resolveEpicBaseConflict?(
      repoPath: string,
      parent: number,
    ): Promise<
      { ok: true } | { ok: false; error: "no-epic" | "not-conflicting" | "busy" | "spawn-failed" }
    >;
    /** #2872: operator-triggered CI repair for a red epic landing PR
     *  (POST /api/epics/completed/repair-ci). Optional — absent in tests that don't need it. */
    repairLandingCi?(
      repoPath: string,
      parent: number,
    ): Promise<import("./drain").RepairLandingCiResult>;
  };
  /** #4126: pending PR review feedback per session, the operator's send / dismiss, and the agent's
   *  addressed declaration (#4139, `review_feedback_addressed`). Absent in tests that don't
   *  exercise it. */
  reviewFeedback?: Pick<
    import("./review-feedback").ReviewFeedbackService,
    "pendingAll" | "sendNow" | "dismiss" | "markAddressed"
  >;
  /** Full-auto merge train snapshot; absent in tests that don't exercise it. */
  autoMerge?: {
    snapshot(): Promise<import("./automerge").AutoMergeStatus[]>;
    /** Re-pump the session's repo train (#4587: after a protected-path sign-off). */
    onStatus?(id: string): Promise<void>;
  };
  /** Injectable `gh` CLI runner for the POST /api/projects remote step. Absent in
   *  production (createProject falls back to the real `gh` runner); tests inject a
   *  fake so the route's partial-success mapping can be exercised WITHOUT creating
   *  real GitHub repos. */
  newProjectGhRunner?: GhRunner;
  /** Injectable stdout `gh` runner for GET /api/github/owners. Absent in production
   *  (listGithubOwners falls back to the real `gh` runner); tests inject a fake so the
   *  owner-enumeration route can be exercised without hitting GitHub. */
  githubOwnersRunner?: GhOutRunner;
  /** Injectable stdout `gh` runner for GET /api/github/repos. Absent in production
   *  (listGithubRepos falls back to the real `gh` runner); tests inject a fake so the
   *  repo-enumeration route can be exercised without hitting GitHub. */
  githubReposRunner?: GhOutRunner;
  /** Injectable `gh`/`git` runners behind the clone dialog's access diagnosis
   *  (GET /api/github/access, POST /api/github/git-credentials, and the `git` field of
   *  GET /api/github/repos). Absent in production (the real binaries run); tests inject
   *  fakes so nothing touches GitHub or the operator's git config. */
  githubAccessRunners?: GithubAccessRunners;
  /** Analyze a session's recent terminal history via a transient second agent and return a
   *  recommended next prompt (the task-id menu's "Promptempfehlung"). Wired to
   *  recommendPrompt in index.ts; absent in tests that don't exercise it → route 503s. */
  recommend?: (
    id: string,
    provider: AgentProvider,
    model: string,
  ) => Promise<import("./prompt-recommend").RecommendResult>;
  /** Run one New Task "shape this" round via a transient agent (issue #2158). `repoPath` is already
   *  containment-checked by the route. Wired to shapeTask in index.ts; absent in tests that don't
   *  exercise it → route 503s. */
  shapeTask?: (
    repoPath: string,
    prompt: string,
    provider: AgentProvider,
    /** `null` = inherit the spawn default (the New Task picker's "default" arrives as null). */
    model: string | null,
  ) => Promise<import("./task-shape").ShapeResult>;
  /** The New Task prompt-coaching hint (#4177): does the typed prompt name a fix before the
   *  problem? Wired to the judge in index.ts — null when it is unarmed or fails; never throws.
   *  Absent ⇒ the route answers `{hint: null}`. */
  promptHint?: (prompt: string) => Promise<import("./prompt-coach-core").PromptHint | null>;
  /** Read a task's requirements with a transient helper (#2773); never throws. Wired to
   *  deriveRequirementsViaAgent in index.ts; absent in tests that don't exercise it → `failed`
   *  (`unavailable`). `signal` aborts when the client goes away. */
  deriveTaskRequirements?: (task: TaskText, signal: AbortSignal) => Promise<AnsweredDerivation>;
  /** Sort merged PRs into risk tiers with a transient helper (#4599); never throws. Wired to
   *  classifyMergedPrsViaAgent in index.ts; absent → `failed` (`unavailable`). */
  classifyMergedPrs?: (prs: MergedPr[], signal: AbortSignal) => Promise<TierClassification>;
}

/** Wire DTO for GET /api/sessions/:id/usage (mirrored by ui/src/lib/types.ts SessionUsage —
 *  the two trees don't share a build, so the shape is deliberately not exported/imported).
 *  `available: false` is reserved for genuinely absent data — a readable-but-empty transcript
 *  is `available: true, total: 0`. Splits/messageCount/byModel are null when the resolved
 *  source doesn't carry them; `byModel` is always RAW tokens per model, never weighted units. */
export interface SessionUsageDto {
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

const UNAVAILABLE_USAGE: SessionUsageDto = {
  available: false,
  source: "none",
  total: 0,
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  messageCount: null,
  byModel: null,
};

/** Resolve a session's token usage through the source ladder:
 *  1. archived → the archive-time session_usage snapshot (usage-snapshot.ts; #965 backfill);
 *  2. snapshot-less archive → fall through to the live source (writer skips operational
 *     archetypes / empty transcripts, and the backfill can miss);
 *  3. Claude → live JSONL, spawn-account-aware (a swap/pool session's JSONL lives under
 *     <spawnAccountDir>/projects — same rule as sessionDiffAnnotationsRead);
 *  4. Codex → unavailable: per-session state-DB totals are deliberately NOT read here (thread
 *     overlap semantics across resumes are unproven and a rollout-tree scan has no place in the
 *     UI's 5s polling path); tracked by the Codex-totals follow-up issue. */
async function sessionUsageDto(s: Session, store: SessionStore): Promise<SessionUsageDto> {
  // Snapshot rung applies only to Claude sessions: the writer never snapshots Codex, so any
  // row under a now-Codex session is by definition from a previous (pre-replacement) cycle.
  if (s.status === "archived" && (s.agentProvider ?? "claude") === "claude") {
    const snap = store.getSessionUsage(s.id);
    // Provenance guard (restore → replace → re-archive): a replaced session keeps its id but
    // gets a NEW claudeSessionId, and its re-archive may skip snapshotting (empty/missing
    // transcript) — the leftover row would then report the previous agent's tokens as
    // current. Serve only a snapshot from the same agent lineage; '' = legacy row from
    // before the provenance column, tolerated (it predates restore-with-replace staleness
    // being reachable for it in practice, and new snapshots always stamp the id).
    if (snap && (!snap.claudeSessionId || snap.claudeSessionId === s.claudeSessionId)) {
      return {
        available: true,
        source: "snapshot",
        total: snap.total,
        input: snap.input,
        output: snap.output,
        cacheRead: snap.cacheRead,
        cacheWrite: snap.cacheWrite,
        messageCount: snap.messageCount,
        // The snapshot's byModel holds WEIGHTED UNITS per model (SessionUsageSnapshot), which
        // must never be served in this raw-token field.
        byModel: null,
      };
    }
  }
  if ((s.agentProvider ?? "claude") === "codex") return UNAVAILABLE_USAGE;
  if (!s.claudeSessionId) return UNAVAILABLE_USAGE; // pre-feature session: no pinned id
  const u = await readSessionUsage(s.worktreePath, s.claudeSessionId, s.spawnAccountDir);
  if (!u) return UNAVAILABLE_USAGE;
  return {
    available: true,
    source: "live",
    total: u.total,
    input: u.input,
    output: u.output,
    cacheRead: u.cacheRead,
    cacheWrite: u.cacheWrite,
    messageCount: u.messageCount,
    byModel: u.byModel,
  };
}

/** 409 while the first-run gate is pending — nothing may spawn or scaffold until a repo root
 *  is picked. Returns null (proceed) once resolved. */
function firstRunBlock(): Response | null {
  return firstRun.pending ? json({ error: "first_run_pending" }, 409) : null;
}

/**
 * Total accessors (#1092) for the deep modules. They lazily
 * build-and-memoize an instance onto the `deps` object from the always-present
 * `store`(+`events`), so a handler reached via ANY dispatch entry point (both
 * `makeApp.fetch` and `serve().fetch`) always gets a defined instance — no `deps.x!`
 * non-null assertion, no makeApp-only fallback to drift. `index.ts` injects explicit
 * singletons, so in production these return that shared instance.
 */
function repoConfigSvc(deps: AppDeps): RepoConfigService {
  return (deps.repoConfig ??= new RepoConfigService(
    deps.store,
    undefined,
    repoLeitrechner(deps),
    (dir) => deps.resolveForge?.(dir) ?? null,
  ));
}
function repoLeitrechner(deps: AppDeps): RepoLeitrechnerService {
  if (deps.repoLeitrechner) return deps.repoLeitrechner;
  const svc = new RepoLeitrechnerService({
    config: (repo) => deps.store.getRepoConfig(repo),
    self: () => instanceIdentity(deps.store),
    remote: (id) => remoteInstances(deps).get(id),
    emit: (repoPath, leitrechnerStatus) =>
      deps.events?.emit("repo:leitrechner", { repoPath, leitrechnerStatus }),
  });
  deps.repoLeitrechner = svc;
  remoteInstances(deps).onChange(() => {
    for (const repo of listRepos(config.repoRoot)) svc.publish(repo.realPath);
  });
  return svc;
}
function codexTranscripts(deps: AppDeps): CodexTranscriptLocator {
  return (deps.codexTranscripts ??= new CodexTranscriptLocator());
}
function sessionPhases(deps: AppDeps): SessionPhaseService {
  return (deps.sessionPhases ??= new SessionPhaseService({
    store: deps.store,
    // Read through `deps` on each call: both are wired (and swapped in tests) after construction.
    prCache: { get: (id) => deps.prCache?.get(id) },
    blocks: { snapshot: () => deps.blocks?.snapshot() ?? {} },
    transcriptPath: (s) => transcriptPathFor(s, deps),
  }));
}
function goalTracker(deps: AppDeps): Pick<GoalTracker, "onStop"> {
  return (deps.goals ??= new GoalTracker({
    store: deps.store,
    events: deps.events,
    transcriptPath: (s) => transcriptPathFor(s, deps),
  }));
}
/** The transcript the message reads parse: a Codex session has a rollout, not JSONL. */
export function transcriptPathFor(s: Session, deps: AppDeps): string | null {
  return (s.agentProvider ?? "claude") === "codex"
    ? codexTranscripts(deps).pathFor(s)
    : resolveTranscript(s).path;
}
function accessTokens(deps: AppDeps): AccessTokenService {
  return (deps.accessTokens ??= new AccessTokenService(deps.store));
}
function remoteInstances(deps: AppDeps): RemoteInstanceService {
  return (deps.remoteInstances ??= new RemoteInstanceService({ store: deps.store }));
}
function settingsSource(deps: AppDeps): SettingsSourceService {
  return (deps.settingsSource ??= new SettingsSourceService({
    store: deps.store,
    instances: remoteInstances(deps),
    emit: (event, data) => deps.events.emit(event, data),
    localRepos: () => localRepoIndex(config.repoRoot, deps.resolveForge),
    localSteers: () => loadSteers(deps.store, config.standardCommand),
    localIcons: () => loadIcons(deps.store),
  }));
}
function incomingMirrors(deps: AppDeps): IncomingMirrors {
  return (deps.incomingMirrors ??= new IncomingMirrors());
}
type RemoteDispatchPort = Pick<
  RemoteDispatcher,
  "submit" | "wait" | "list" | "get" | "cancel" | "redirect" | "claimForHere" | "announceRedirected"
>;

function remoteDispatcher(deps: AppDeps): RemoteDispatchPort {
  return (deps.remoteDispatch ??= new RemoteDispatcher({
    store: deps.store,
    instances: remoteInstances(deps),
    events: deps.events,
    here: () =>
      localMachine(instanceIdentity(deps.store, hostPlatform(deps)), capabilities(deps).report()),
  }));
}
function capabilities(deps: AppDeps): CapabilityService {
  return (deps.capabilities ??= new CapabilityService());
}
function hostPlatform(deps: AppDeps): string {
  return deps.hostPlatform ?? instancePlatform();
}

/**
 * Requests that pass the gate UN-credentialed (issue #1079). Scoped deliberately tight:
 *  - `POST /api/login` — the only unauthenticated mutation (it's how you GET a cookie);
 *  - static-shell GET/HEAD — the SPA bundle must load so the login view can render. This is
 *    NOT a blanket "any non-/api GET": `/events` and `/pty/:id` are GET WebSocket upgrades that
 *    MUST stay gated (they're the live-PTY hole this feature closes), so they're excluded here.
 */
function isPublicRequest(req: Request): boolean {
  // Match the dispatcher before exempting static assets from authentication.
  const path = "/" + new URL(req.url).pathname.split("/").filter(Boolean).join("/");
  if (req.method === "POST" && ["/api/login", "/api/pair"].includes(path)) return true;
  if (req.method === "GET" || req.method === "HEAD") {
    // Public liveness (handleHealth): an un-credentialed probe deploy/update.sh + the
    // onboarding harness can hit BEFORE login. Exempt it ahead of the /api reject below.
    if (path === "/api/health") return true;
    if (path.startsWith("/api")) return false;
    if (path === "/events" || path.startsWith("/pty/") || path.startsWith("/browser-view/"))
      return false;
    return true; // static SPA shell
  }
  return false;
}

/**
 * The single auth seam (issue #1079). Pass when the request is public (above), carries a valid
 * signed session cookie (humans), or carries a valid operator bearer token (CLI/curl — when the
 * operator set `config.token`). Spawned agents do NOT pass here — they reach the server via the
 * loopback ingress listener, which builds its app with `skipAuth` (see makeAgentIngressApp).
 * Called by BOTH makeApp.fetch and serve().fetch, so HTTP routes and the WS upgrades inherit the
 * gate from this one function.
 *
 * Fail-closed in production: the boot bootstrap (bootstrapAuth, src/index.ts) ALWAYS provisions a
 * cookie-signing secret + password hash before the server serves, so a deployed instance is always
 * gated. When NO auth is configured at all (no cookie secret AND no token — only ever the case in
 * an un-bootstrapped unit-test app) the gate is open — a contract the test suite relies on.
 *
 * The third credential (#2082) is a minted access token — named, individually revocable and
 * optionally expiring. It is checked LAST so the two cheaper paths (one HMAC, one length-guarded
 * compare) short-circuit first, and its verification is a hash + in-memory map lookup, so this
 * stays a no-DB-read gate.
 *
 * A minted token is additionally SCOPED (#2083): unlike the two credentials above it, passing
 * authentication does not mean reaching every route. The scope check sits here rather than in a
 * seam of its own precisely because BOTH entry points already call this function, so the HTTP
 * chain and the `/events` + `/pty/:id` upgrades are covered by one edit with nothing to forget.
 * The policy is deny-by-default (src/token-scopes.ts): an unlisted route requires `full`.
 */
function checkAuth(req: Request, deps: AppDeps): Response | VerifiedToken | null {
  if (config.cookieSecret === null && config.token === null) return null; // un-bootstrapped (tests)
  if (isPublicRequest(req)) return null;
  if (
    config.cookieSecret &&
    verifySessionCookie(config.cookieSecret, req.headers.get("cookie")).ok
  ) {
    return null;
  }
  if (config.token !== null && isAuthorized(req.headers.get("Authorization"), config.token)) {
    return null;
  }
  const authHeader = req.headers.get("Authorization");
  // Shape-check on the public `shp_` prefix first, so a request carrying no credential (or a
  // cookie, or the env token) never even builds the service.
  if (looksLikeAccessToken(authHeader)) {
    const svc = accessTokens(deps);
    const verified = svc.verify(authHeader);
    if (verified !== null) {
      // Stamped even when the scope check below refuses: the credential DID authenticate, only the
      // route was out of its reach. A misconfigured client hammering a forbidden route should read
      // as active in the token list — that is the attribution #2082 shipped this stamp for.
      svc.stampUsed(verified.id); // throttled to one write per token per minute
      if (!scopeAllows(verified.scope, req.method, new URL(req.url).pathname, verified.id)) {
        // 403, not 401: the token is valid and known — it simply does not carry this route. The
        // body is a fixed string rather than the required level, so it diagnoses without
        // enumerating the policy table.
        return json({ error: "insufficient_scope" }, 403);
      }
      return verified;
    }
  }
  return json({ error: "unauthorized" }, 401);
}

/**
 * Stricter gate for the token-management routes (#2082): they require an INTERACTIVE operator
 * session (a valid signed cookie), not merely any accepted credential. So a leaked machine token
 * can neither mint itself successors nor revoke the operator's other tokens — the one privilege
 * a bearer deliberately does not carry.
 *
 * Mirrors checkAuth's un-bootstrapped escape hatch, so unit-test apps that configure no auth at
 * all keep reaching these routes.
 *
 * The one carve-out to "interactive session required" is self-revocation — see `revokesItself`
 * below, which `handleAccessTokens` consults instead of this gate for exactly that one call.
 */
function requireOperatorSession(req: Request): Response | null {
  if (config.cookieSecret === null && config.token === null) return null; // un-bootstrapped (tests)
  if (
    config.cookieSecret &&
    verifySessionCookie(config.cookieSecret, req.headers.get("cookie")).ok
  ) {
    return null;
  }
  return json({ error: "operator_session_required" }, 403);
}

/**
 * Sliding-window re-stamp (issue #1079). When a cookie-authed request is past its half-life and
 * the response is a success, attach a fresh `Set-Cookie` so an active operator effectively never
 * re-logs-in. Attached at exactly ONE seam — the makeApp wrapper — so it can't double-apply; WS
 * upgrades return before this seam, so they never carry a cookie. Re-verifying here is a cheap
 * HMAC. Token-authed (no cookie) requests and failures are left untouched.
 *
 * CRITICAL: never re-stamp a response that ALREADY sets the session cookie. The handler owns the
 * cookie in those cases — `POST /api/logout` clears it (Max-Age=0) and `POST /api/login` mints a
 * fresh one — and the incoming request still carries the OLD cookie. Appending a second, valid
 * `Set-Cookie` would re-authenticate the operator on logout (stateless: no server-side revocation),
 * silently defeating it; on login it would just duplicate. So the handler's own cookie always wins.
 */
function responseSetsSessionCookie(res: Response): boolean {
  const cookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  return cookies.some((c) => c.includes(`${SESSION_COOKIE}=`));
}

function maybeRestamp(req: Request, res: Response): Response {
  if (res.status >= 400) return res;
  if (responseSetsSessionCookie(res)) return res; // handler owns the cookie (login/logout)
  const secret = config.cookieSecret;
  if (!secret) return res;
  const v = verifySessionCookie(secret, req.headers.get("cookie"));
  if (!v.ok || !shouldRestamp(v.iat)) return res;
  const headers = new Headers(res.headers);
  headers.append(
    "Set-Cookie",
    serializeCookie(signCookie(secret), { secure: isSecureRequest(req, requestPeers.get(req)) }),
  );
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function checkOrigin(req: Request): Response | null {
  const method = req.method;
  if (method !== "POST" && method !== "DELETE" && method !== "PUT" && method !== "PATCH")
    return null;
  const previewRange = { base: config.previewPortBase, count: config.previewPortCount };
  const verdict = classifyOrigin(
    req.headers.get("Origin"),
    config.allowedOriginHosts,
    previewRange,
    requestHosts(req),
  );
  // Distinct bodies so the client can show accurate copy (issue #1645 Fix 3): a preview-port
  // origin genuinely IS read-only; an un-allowlisted host should be pointed at
  // SHEPHERD_ALLOWED_HOSTS, not told to "open Shepherd directly" (it already is).
  if (verdict === "preview-port") return json({ error: "forbidden: origin not allowed" }, 403);
  if (verdict === "host-not-allowed") {
    noteOriginHostRejection(req.headers.get("Origin"));
    return json({ error: "forbidden: origin host not allowed" }, 403);
  }
  return null;
}

/** Origin hostnames already logged by {@link noteOriginHostRejection}; capped so a stream of
 *  forged Origins can't grow it (or the log) without bound. */
const loggedRejectedOriginHosts = new Set<string>();

/** Log an "origin host not allowed" rejection once per hostname (issue #4216: a missing tailnet
 *  host 403'd every login silently for days). Origin is attacker-controlled — only the parsed,
 *  length-capped hostname is logged. */
function noteOriginHostRejection(origin: string | null): void {
  if (loggedRejectedOriginHosts.size >= 32) return;
  let host = "<malformed>";
  try {
    host = new URL(origin ?? "").hostname.slice(0, 253) || host;
  } catch {
    // best-effort: malformed Origin — log the placeholder
  }
  if (loggedRejectedOriginHosts.has(host)) return;
  loggedRejectedOriginHosts.add(host);
  console.warn(
    `[origin] rejected mutation from origin host ${host}: not allowlisted (SHEPHERD_ALLOWED_HOSTS / tailnet discovery) or not the request's Host`,
  );
}

/** The host[:port] values a request was addressed to: `Host`, plus a fronting proxy's
 *  `X-Forwarded-Host` (first hop). A browser cannot set either on a simple cross-origin request. */
function requestHosts(req: Request): string[] {
  const forwarded = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  return [req.headers.get("host") ?? new URL(req.url).host, ...(forwarded ? [forwarded] : [])];
}

// Shared `Content-Type: application/json` guard. Returns the 415 Response when
// the header is absent/wrong, or null to proceed — same message everywhere.
function requireJsonContentType(req: Request): Response | null {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    return json({ error: "Content-Type must be application/json" }, 415);
  }
  return null;
}

// ── per-resource route handlers ────────────────────────────────────────────
// Each handler matches its own resource group and returns a Response when it
// owns the request, or `null` to fall through to the next handler — mirroring
// the original sequential `if`-guard chain exactly. Ordering is significant:
// some groups share a `parts[1]` prefix (e.g. `sessions`), and a handler must
// return `null` (not a 404) for sub-routes it doesn't own so a later handler
// can claim them.

type Ctx = {
  req: Request;
  parts: string[];
  url: URL;
  deps: AppDeps;
  token?: VerifiedToken | null;
  /** The request came through the loopback agent ingress (`makeAgentIngressApp`), not the gate. */
  agentIngress?: boolean;
};

/** A token cannot promote a path, body or an unrelated id into repository authority. */
function tokenRepoAllowed(token: VerifiedToken | null | undefined, path: string): boolean {
  return !token || repositoryAllows(token.repoPaths, path, config.repoRoot);
}

function tokenSessionAllowed(
  token: VerifiedToken | null | undefined,
  deps: AppDeps,
  id: string,
): boolean {
  const session = deps.store.get(id);
  return !!session && tokenRepoAllowed(token, session.repoPath);
}

function tokenMap<T>(
  token: VerifiedToken | null | undefined,
  deps: AppDeps,
  map: Record<string, T>,
): Record<string, T> {
  if (!token || token.repoPaths === null) return map;
  return Object.fromEntries(
    Object.entries(map).filter(([id]) => tokenSessionAllowed(token, deps, id)),
  );
}

function repositoryRequestError({ req, url, deps, token }: Ctx): Response | null {
  if (!token || token.repoPaths === null) return null;
  const policy = repositoryRoutePolicy(req.method, url);
  if (!policy) return json({ error: "insufficient_scope" }, 403);
  if (policy.kind === "repo")
    return tokenRepoAllowed(token, policy.path)
      ? null
      : json({ error: "repository_not_allowed" }, 403);
  if (policy.kind === "upload")
    return token.repoPaths.length ? null : json({ error: "repository_not_allowed" }, 403);
  return resourceRepositoryError(token, deps, policy);
}

/** An id-addressed resource must live in a granted repo, or it reads as absent (404). */
function resourceRepositoryError(
  token: VerifiedToken,
  deps: AppDeps,
  policy: RepositoryRoute,
): Response | null {
  let path: string | null | undefined;
  if (policy.kind === "session") path = deps.store.get(policy.id)?.repoPath;
  else if (policy.kind === "held") path = deps.store.getHeldTask(policy.id)?.input.repoPath;
  else if (policy.kind === "task") path = sessionByTaskKey(policy.id, deps)?.repoPath;
  else if (policy.kind === "dispatch") {
    // A dispatch that never arrived (unknown, or cancelled before it did) carries no repository —
    // GET answers 404 on its own and DELETE only reserves the key — so it needs no authority.
    path = deps.store.getDispatch(policy.id)?.repoPath;
    if (!path) return null;
  } else return null;
  return path && tokenRepoAllowed(token, path) ? null : json({ error: "not found" }, 404);
}

/** Routes whose cookie-authenticated mutations may carry `multipart/form-data`: the file uploads,
 *  the project create with imported docs, and plugin routes (voice transcription). Never plugin
 *  management (`/api/plugins/manage/*`). */
function multipartAllowed(parts: string[]): boolean {
  if (parts[0] !== "api") return false;
  if (parts[1] === "uploads" || parts[1] === "projects") return parts.length === 2;
  if (parts[1] === "sessions") return parts[3] === "scratchpad" && parts[4] === "upload";
  return parts[1] === "plugins" && !!parts[2] && parts[2] !== "manage";
}

/**
 * A cookie-carrying mutation with a body must be `application/json` (or multipart on the routes
 * above). The three CORS-safelisted types (text/plain, form-urlencoded, multipart) are what a
 * page can send cross-origin WITHOUT a preflight, so refusing them keeps a forged request off the
 * handlers even if it gets past the origin check (audit F13). Bearer-authenticated callers (CLI,
 * extension, native) cannot be forged by a page, and the agent ingress carries no cookie.
 */
function cookieContentTypeError({ req, parts, agentIngress }: Ctx): Response | null {
  const m = req.method;
  if (m !== "POST" && m !== "PUT" && m !== "PATCH" && m !== "DELETE") return null;
  if (agentIngress || !req.headers.get("cookie") || req.headers.get("authorization")) return null;
  if (req.body === null || req.headers.get("content-length") === "0") return null;
  const type = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type === "multipart/form-data" && multipartAllowed(parts)) return null;
  return requireJsonContentType(req);
}

/** Shared HTTP/WebSocket boundary after authentication, before dispatch or upgrade. */
function requestBoundaryError(ctx: Ctx): Response | null {
  return checkOrigin(ctx.req) ?? cookieContentTypeError(ctx) ?? repositoryRequestError(ctx);
}

/** Called on validated inputs BEFORE holds, spawns, forge calls or file writes. */
function repositoryInputError(
  token: VerifiedToken | null | undefined,
  { repoPath, images = [] }: { repoPath: string; images?: readonly string[] },
): Response | null {
  if (!token || token.repoPaths === null) return null;
  if (!tokenRepoAllowed(token, repoPath)) return json({ error: "repository_not_allowed" }, 403);
  // validateImages has already resolved symlinks and confined these paths to staging.
  if (images.some((file) => !basename(file).startsWith(`${token.id}-`))) {
    return json({ error: "attachment_not_allowed" }, 403);
  }
  return null;
}

/** Below `full`, a token may only tighten the profile a spawn runs under (audit run-2 R2-F07):
 *  a per-spawn override, an explicit Codex provider (always trusted) or an open-egress kind's
 *  downgrade must not leave it weaker than the repo's own. Called on validated inputs before
 *  holds and spawns. */
function tokenProfileError(
  token: VerifiedToken | null | undefined,
  value: CreateSessionInput,
  deps: AppDeps,
): Response | null {
  if (!token || token.scope === "full" || value.terminal === true) return null;
  const spawn = deps.service.spawnProfile(value);
  const repo = deps.service.repoEffectiveProfile(value.repoPath);
  return PROFILE_RANK[spawn] < PROFILE_RANK[repo] ? sandboxOverrideRefused() : null;
}

/** A create sent to another machine: its repo profile is unknown here, so below `full` only what
 *  can never loosen one passes — no override but `autonomous`, no Codex, no open-egress kind. */
function tokenRemoteProfileError(
  token: VerifiedToken | null | undefined,
  value: CreateSessionInput,
): Response | null {
  if (!token || token.scope === "full" || value.terminal === true) return null;
  const tightest = value.sandboxProfile == null || value.sandboxProfile === "autonomous";
  const loosens =
    value.agentProvider === "codex" || value.research || value.epicAuthoring || value.bootstrap;
  return tightest && !loosens ? null : sandboxOverrideRefused();
}

function sandboxOverrideRefused(): Response {
  return json({ error: "sandbox_override_not_allowed" }, 403);
}

// Peer identity comes from Bun, never spoofable request headers. Pure dispatch tests share
// an "unknown" bucket; a reverse proxy also shares its upstream bucket deliberately.
// Used for the /api/pair + /api/login budgets and isSecureRequest's proxy trust.
const requestPeers = new WeakMap<Request, string>();
/** The connection's client address+port and our listener port, for the proxy-trust UID lookup
 *  (#3368). */
type RequestSocket = { address: string; port: number; serverPort: number };
const requestSockets = new WeakMap<Request, RequestSocket>();

async function defaultProxyTrust({
  address,
  port,
  serverPort,
}: RequestSocket): Promise<ProxyTrust> {
  const uid = await loopbackPeerUid(address, port, serverPort);
  if (uid === "unavailable") return "unavailable";
  return uid === config.trustedProxyUid ? "trusted" : "untrusted";
}

/** Throttle key for `/api/login` + `/api/pair`. Proxy headers from a loopback peer count only once
 *  the kernel says the socket is the proxy's (#3368); headerless or non-loopback requests do no I/O. */
async function resolveThrottleKey(req: Request, deps: AppDeps): Promise<ThrottleKey> {
  const peer = requestPeers.get(req);
  const sock = requestSockets.get(req);
  if (!isLoopbackPeer(peer) || !hasProxyHeaders(req)) return throttleKey(req, peer, "untrusted");
  const trust = sock ? await (deps.proxyTrust ?? defaultProxyTrust)(sock) : "untrusted";
  return throttleKey(req, peer, trust);
}

// ── single-operator auth routes (issue #1079) ──────────────────────────────
// login is the only unauthenticated mutation (isPublicRequest); logout + me sit behind the gate.

/** A login body is a single short password; the listener-wide cap is sized for uploads. */
const LOGIN_MAX_BODY_BYTES = 4096;

/** Read `req`'s body as UTF-8, or null once it exceeds `max` bytes — checked against the declared
 *  Content-Length first, then while streaming, so a chunked body is never buffered past the cap. */
async function readCappedText(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? 0) > max) return null;
  if (!req.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => {}); // best-effort: the 413 is already decided
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** All proxied `/api/login` attempts together per minute: their keys are header-derived (#3368). */
const PROXIED_LOGIN_GLOBAL = 30;

async function handleLogin({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "login" || parts[2]) return null;
  // Admission control before any body buffering or argon2id work (#2105), mirroring /api/pair.
  const attempts = (deps.loginAttempts ??= new PeerThrottle(
    Date.now,
    undefined,
    PROXIED_LOGIN_GLOBAL,
  ));
  if (!attempts.allowAttempt(await resolveThrottleKey(req, deps))) {
    return json({ error: "login_rate_limited" }, 429, { "Retry-After": "60" });
  }
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const text = await readCappedText(req, LOGIN_MAX_BODY_BYTES);
  if (text === null) return json({ error: "payload too large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const password =
    typeof body === "object" &&
    body !== null &&
    typeof (body as { password?: unknown }).password === "string"
      ? (body as { password: string }).password
      : "";
  const hash = config.passwordHash;
  if (!hash || !config.cookieSecret || !(await verifyPassword(password, hash))) {
    return json({ error: "invalid password" }, 401);
  }
  const headers = new Headers({ "content-type": "application/json" });
  headers.append(
    "Set-Cookie",
    serializeCookie(signCookie(config.cookieSecret), {
      secure: isSecureRequest(req, requestPeers.get(req)),
    }),
  );
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

/** Close hooks of every live `serve()` listener, run on logout (#3338). The cookie is stateless,
 *  so logout closes every cookie-authed socket; other devices reconnect with their own cookie. */
const logoutListeners = new Set<() => void>();

function handleLogout({ req, parts }: Ctx): Response | null {
  if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "logout" || parts[2]) return null;
  for (const close of logoutListeners) close();
  const headers = new Headers({ "content-type": "application/json" });
  headers.append(
    "Set-Cookie",
    clearCookie({ secure: isSecureRequest(req, requestPeers.get(req)) }),
  );
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

function handleMe({ req, parts, deps, token }: Ctx): Response | null {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "me" || parts[2]) return null;
  // Only reachable when checkAuth already passed — an unauthed /api/me 401s at the gate.
  return json(
    {
      authenticated: true,
      backend: readBackendIdentity(deps.store),
      ...(token
        ? {
            access: {
              tokenId: token.id,
              scope: token.scope,
              repoPaths: token.repoPaths,
              expiresAt: token.expiresAt,
            },
          }
        : {}),
    },
    200,
    NO_STORE,
  );
}

const NO_STORE = { "Cache-Control": "no-store" };

/** A pairing body is a 48-char code plus a ≤64-char deviceName; even fully `\uXXXX`-escaped that
 *  stays near 500 bytes, and the listener-wide cap is sized for uploads. */
const PAIR_MAX_BODY_BYTES = 1024;

/** `/api/pair` body → the token name to mint, or the 400/413 to answer. */
async function readPairBody(req: Request): Promise<{ code: unknown; name: string } | Response> {
  const text = await readCappedText(req, PAIR_MAX_BODY_BYTES);
  if (text === null) return json({ error: "payload too large" }, 413);
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // best-effort: malformed JSON falls through to the invalid-body 400 below
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "invalid body" }, 400);
  }
  const { code, deviceName, platform = "ios" } = body as Record<string, unknown>;
  if (deviceName !== undefined && (typeof deviceName !== "string" || deviceName.length > 64)) {
    return json({ error: "deviceName must be at most 64 characters" }, 400);
  }
  if (platform !== "ios" && platform !== "android") {
    return json({ error: "platform must be ios or android" }, 400);
  }
  const [app, fallback] = platform === "android" ? ["Android", "Android"] : ["iOS", "iPhone"];
  const device =
    String(deviceName ?? "")
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .trim() || fallback;
  return { code, name: `Shepherd for ${app} (${device})`.slice(0, ACCESS_TOKEN_NAME_MAX) };
}

async function handlePairing({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "POST" || parts[0] !== "api" || parts[2]) return null;
  if (parts[1] !== "pairing-codes" && parts[1] !== "pair") return null;
  const svc = (deps.pairingCodes ??= new PairingCodeService());
  if (parts[1] === "pairing-codes") {
    return requireOperatorSession(req) ?? json(svc.mint(), 201, NO_STORE);
  }
  if (!svc.allowAttempt(await resolveThrottleKey(req, deps))) {
    return json({ error: "pairing_rate_limited" }, 429, { "Retry-After": "60" });
  }
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const parsed = await readPairBody(req);
  if (parsed instanceof Response) return parsed;
  const outcome = svc.consume(parsed.code);
  if (outcome !== "ok") return json({ error: `pairing_code_${outcome}` }, 401);
  return json(accessTokens(deps).mint(parsed.name, null, "full"), 201, NO_STORE);
}

// ── access tokens (issue #2082) ────────────────────────────────────────────
// Named machine bearer tokens: minted here, verified in checkAuth. Management routes additionally
// require an INTERACTIVE operator session, so a bearer cannot manage the token set it belongs to —
// with exactly one exception, SELF-revocation (`revokesItself` below).
// Scope stays fixed at mint. Only the operator may update the repository grant set.

async function mintAccessToken(req: Request, deps: AppDeps): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const parsed = parseMintRequest(body);
  if ("error" in parsed) return json({ error: parsed.error }, 400);
  // The ONLY response that ever carries the plaintext — it is not recoverable afterwards.
  const repos = normalizeRepositoryPaths(parsed.repoPaths, config.repoRoot);
  if ("error" in repos) return json(repos, 400);
  return json(
    accessTokens(deps).mint(parsed.name, parsed.expiresInDays, parsed.scope, repos.repoPaths),
    201,
  );
}

/**
 * The one token-management call a bearer may make without an operator session: destroying ITSELF.
 *
 * True only when the request's `Authorization` header verifies to a minted token whose id IS `id`.
 * A different id, an unknown/expired/revoked token, a cookie-only request and the env-provisioned
 * `SHEPHERD_TOKEN` (which is not a minted row and therefore has no id to match) are all false, so
 * the caller falls back to the 403. Because a mismatch answers the same 403 whether or not `id`
 * names a real token, this is not an existence oracle either.
 *
 * Why this is safe to allow: the authority granted is strictly "delete the credential you already
 * hold" — it cannot read the token list, cannot mint a successor, and cannot touch another row. A
 * client that can present the token can already do everything the token reaches, so handing it
 * back subtracts privilege and never adds any. Without it a logged-out (or lost) machine has no
 * way to invalidate its own credential; it stays live until an operator opens the web UI.
 *
 * Deliberately SCOPE-BLIND: a token of any scope may kill itself. Scope answers "how far does this
 * credential reach", and self-destruction reaches nothing. (The seam's scope gate agrees — see
 * SELF_REVOKE_PATTERN in src/token-scopes.ts.) Nothing about the token is logged here.
 *
 * This re-verifies the bearer and re-derives its id from the header rather than trusting a value
 * `checkAuth` already computed — a second, independent source of truth for "whose token is this"
 * sitting right next to the operator-session check it may override. That duplication is acceptable
 * (rather than a smell) precisely because the two verifications can only ever agree or both fail:
 * `svc.verify` is a pure hash + map lookup with no side effect that could make the two calls diverge
 * within one request, and the authority this grants is bounded to "delete the credential you just
 * proved you hold" either way.
 */
function revokesItself(req: Request, deps: AppDeps, id: string): boolean {
  const authHeader = req.headers.get("Authorization");
  // Same cheap public-prefix shape check checkAuth uses, so a cookie-only or env-token request
  // never even builds the service.
  if (!looksLikeAccessToken(authHeader)) return false;
  return accessTokens(deps).verify(authHeader)?.id === id;
}

async function patchAccessToken(req: Request, deps: AppDeps, id: string): Promise<Response> {
  const shape = "body must be {repoPaths: string[] | null}";
  const body = await readJsonObject(req, shape);
  if (body instanceof Response) return body;
  if (Object.keys(body).length !== 1 || !("repoPaths" in body)) return json({ error: shape }, 400);
  const entry = accessTokens(deps)
    .list()
    .find((t) => t.id === id);
  if (!entry) return json({ error: "not found" }, 404);
  const repos = normalizeRepositoryPaths(body.repoPaths, config.repoRoot, entry.repoPaths ?? []);
  if ("error" in repos) return json(repos, 400);
  return json({ entry: accessTokens(deps).updateRepositories(id, repos.repoPaths) });
}

async function handleAccessTokens({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "access-tokens" || parts[3]) return null;
  const id = parts[2];
  const method = req.method;
  // List and mint are collection routes (no id); revoke needs one. Every other shape falls
  // through to the dispatch tail's 404 — it must NOT reach the session guard and answer 403,
  // which would tell an unauthenticated caller that this route group exists.
  const matched = id ? ["DELETE", "PATCH"].includes(method) : ["GET", "POST"].includes(method);
  if (!matched) return null;

  const sessErr = requireOperatorSession(req);
  // Listing, minting, updating and revoking ANY OTHER id keep the operator-session requirement. The single
  // exception is a bearer handing its own token back — see `revokesItself`.
  if (sessErr && !(method === "DELETE" && id && revokesItself(req, deps, id))) return sessErr;

  if (method === "GET") return json({ tokens: accessTokens(deps).list() });
  if (method === "POST") return mintAccessToken(req, deps);
  if (method === "PATCH" && id) return patchAccessToken(req, deps, id);
  if (method === "DELETE" && id) {
    if (!accessTokens(deps).revoke(id)) return json({ error: "not found" }, 404);
    return json({ ok: true });
  }
  return null; // unreachable given `matched`, but keeps the handler total
}

// ── instance identity (issue #2759) ────────────────────────────────────────
// GET is what a coordinator reads when it connects this Shepherd as a machine; the token-scope
// policy leaves it `full`-only (deny-by-default). Renaming this instance is operator-only.
// It carries the last capability report (#2770): null before the first probe, and
// `POST /api/instance/capabilities` re-probes on demand (also `full`-only by default).

function localLoad(deps: AppDeps) {
  const snapshot = deps.hostLoad
    ? deps.hostLoad()
    : readHostLoad(deps.store.countRunningSessions());
  return snapshot ? hostLoadReport(snapshot, Date.now()) : null;
}

function instanceBody(deps: AppDeps) {
  return {
    ...instanceIdentity(deps.store, hostPlatform(deps)),
    // Push registrations here take coveredInstances/relayRemote (#3058).
    pushRelay: true,
    load: localLoad(deps),
    capabilities: capabilities(deps).report(),
  };
}

async function handleInstance({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "instance") return null;
  if (req.method === "POST" && parts[2] === "capabilities" && !parts[3]) {
    await capabilities(deps).refresh();
    return json(instanceBody(deps));
  }
  if (parts[2]) return null;
  if (req.method === "GET") return json(instanceBody(deps));
  if (req.method !== "PATCH") return null;
  const sessErr = requireOperatorSession(req);
  if (sessErr) return sessErr;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const parsed = parseInstanceNamePatch(await readJsonBody(req));
  if ("error" in parsed) return json(parsed, 400);
  setInstanceName(deps.store, parsed.name);
  for (const repo of listRepos(config.repoRoot)) repoLeitrechner(deps).publish(repo.realPath);
  return json(instanceBody(deps));
}

// ── connected machines (issue #2759) ───────────────────────────────────────
// Every route needs an INTERACTIVE operator session, like token management: a bearer can neither
// plant a credential for another machine here nor read which machines this one trusts. Responses
// never carry the stored token (RemoteInstanceService builds them field by field).

const CONNECT_ERROR_STATUS: Record<ConnectError, number> = {
  remote_unreachable: 502,
  remote_unauthorized: 422,
  remote_incompatible: 422,
  self_connection: 409,
  already_connected: 409,
};

const instanceOr404 = (instance: unknown) =>
  instance ? json({ instance }) : json({ error: "not found" }, 404);

async function connectRemoteInstance(req: Request, svc: RemoteInstanceService): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const parsed = parseConnectRequest(await readJsonBody(req));
  if ("error" in parsed) return json(parsed, 400);
  const result = await svc.connect(parsed);
  if (result.ok) return json({ instance: result.instance }, 201);
  return json(
    { error: result.error, reason: result.reason ?? null },
    CONNECT_ERROR_STATUS[result.error],
  );
}

async function patchRemoteInstance(
  req: Request,
  svc: RemoteInstanceService,
  id: string,
): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const parsed = parseLabelPatch(await readJsonBody(req));
  if ("error" in parsed) return json(parsed, 400);
  return instanceOr404(svc.rename(id, parsed.label));
}

type RemoteInstanceRoute =
  | "list"
  | "connect"
  | "patch"
  | "delete"
  | "check"
  | "updates"
  | "codex-status"
  | "codex-notes"
  | "codex-apply"
  | "update"
  | "update-log"
  | "update-dirty";

/** `METHOD shape` → route; anything else falls through to the dispatch tail's 404 rather than
 *  answering 403 here, which would advertise the route group to an unauthenticated caller. */
const REMOTE_INSTANCE_ROUTES: Record<string, RemoteInstanceRoute> = {
  "GET ": "list",
  "POST ": "connect",
  "GET updates": "updates",
  "PATCH :id": "patch",
  "DELETE :id": "delete",
  "POST :id/check": "check",
  "GET :id/codex-update": "codex-status",
  "GET :id/codex-update/notes": "codex-notes",
  "POST :id/codex-update": "codex-apply",
  "POST :id/update": "update",
  "GET :id/update/log": "update-log",
  "GET :id/update/dirty": "update-dirty",
};

function remoteInstanceRoute(method: string, parts: string[]): RemoteInstanceRoute | null {
  if (parts[0] !== "api" || parts[1] !== "remote-instances" || parts[5]) return null;
  // Instance IDs are UUIDs, so the one literal segment cannot shadow a machine.
  const head = parts[2] === "updates" ? "updates" : ":id";
  const shape = parts[2] ? [head, ...parts.slice(3)].join("/") : "";
  return REMOTE_INSTANCE_ROUTES[`${method} ${shape}`] ?? null;
}

async function handleRemoteInstances(ctx: Ctx): Promise<Response | null> {
  const { req, parts, deps } = ctx;
  const route = remoteInstanceRoute(req.method, parts);
  if (!route) return null;
  const sessErr = requireOperatorSession(req);
  if (sessErr) return sessErr;
  const svc = remoteInstances(deps);
  const id = parts[2] ?? "";
  switch (route) {
    case "list":
      return json({ instances: svc.list(), incoming: incomingMirrorList(deps, svc) });
    case "connect":
      return connectRemoteInstance(req, svc);
    case "patch":
      return patchRemoteInstance(req, svc, id);
    case "delete":
      return svc.remove(id) ? json({ ok: true }) : json({ error: "not found" }, 404);
    case "check":
      return instanceOr404(await svc.check(id));
    case "updates":
      return json({ machines: svc.updates() });
    case "codex-status":
    case "codex-notes":
      return machineUpdateResponse(
        await svc.relayCodexUpdate(id, route === "codex-notes" ? "notes" : "status"),
      );
    case "codex-apply": {
      const ctErr = requireJsonContentType(req);
      if (ctErr) return ctErr;
      return machineUpdateResponse(await svc.relayCodexUpdate(id, "apply"));
    }
    case "update":
      return recordedMachineUpdate(ctx, svc, id);
    case "update-log":
      return relayMachineUpdate(svc, id, { kind: "log" });
    case "update-dirty":
      return relayMachineUpdate(svc, id, { kind: "dirty" });
  }
}

/** A relayed update's record on THIS machine (#3623): the caller here and what the machine answered.
 *  The machine keeps its own record, naming the token this Shepherd holds for it. */
async function recordedMachineUpdate(
  { req, deps, token }: Ctx,
  svc: RemoteInstanceService,
  id: string,
): Promise<Response> {
  const session = await updateCallSession(req, deps);
  const caller = callerOfUpdate(req, token, deps);
  const discard = await req
    .clone()
    .json()
    .then((b: { discard?: unknown } | null) => b?.discard === true)
    .catch(() => false); // best-effort: absent/malformed body = no discard (plain update)
  const { res, outcome, reason } = await guardedUpdate(async () => {
    const res = await applyMachineUpdate(req, svc, id);
    return { res, ...(await relayOutcome(res)) };
  });
  const machine = svc.get(id);
  noteUpdateCall(deps, {
    v: 1,
    requestId: randomUUID(),
    at: Date.now(),
    outcome,
    reason,
    from: null,
    to: null,
    discard,
    caller,
    session,
    machine: { id, name: machine ? (machine.label ?? machine.reportedName) : null },
  });
  return res;
}

/** How a relay answered, read off the response it serves. */
async function relayOutcome(
  res: Response,
): Promise<{ outcome: UpdateCallOutcome; reason: UpdateCallReason | null }> {
  if (res.status === 202) return { outcome: "started", reason: null };
  if (res.status === 404) return { outcome: "rejected", reason: "not_found" };
  if (res.status === 400 || res.status === 415)
    return { outcome: "rejected", reason: "bad_request" };
  const body = (await res
    .clone()
    .json()
    // best-effort: a non-JSON relay body just carries no error code
    .catch(() => null)) as { error?: unknown } | null;
  const error = body?.error;
  if (res.status === 409 && error === "no update available")
    return { outcome: "nothing_to_do", reason: "no_update" };
  // Only the relay's own codes pass through; a machine's error text never enters a record.
  const reason: UpdateCallReason =
    res.status === 502 && typeof error === "string" && /^remote_[a-z_]+$/.test(error)
      ? (error as UpdateCallReason)
      : `remote_${res.status}`;
  return { outcome: "rejected", reason };
}

/** A machine's self-update, started from here: the same body `POST /api/update` takes locally,
 *  validated here and rebuilt for the machine, which answers for itself — 202, a 409 with its
 *  reason (nothing to update, a deploy already running, a stale discard) or a 503. */
async function applyMachineUpdate(
  req: Request,
  svc: RemoteInstanceService,
  id: string,
): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { discard?: unknown; sig?: unknown } | null;
  if (!isRecord(body)) return json({ error: "invalid_body" }, 400);
  if (body.discard !== undefined && typeof body.discard !== "boolean")
    return json({ error: "body.discard must be a boolean" }, 400);
  if (body.sig !== undefined && typeof body.sig !== "string")
    return json({ error: "body.sig must be a string" }, 400);
  return relayMachineUpdate(svc, id, {
    kind: "apply",
    discard: body.discard === true,
    sig: body.sig as string | undefined,
  });
}

/** What the machine's own update routes answer; anything else is not an answer to pass on. */
const MACHINE_UPDATE_STATUSES = new Set([200, 202, 400, 409, 503]);

/** The machine's answer served from here, or why there was none: 404 for a machine not connected
 *  here, 502 `remote_<status>` with its reason for one that gave no usable answer. */
async function relayMachineUpdate(
  svc: RemoteInstanceService,
  id: string,
  call: SelfUpdateCall,
): Promise<Response> {
  return machineUpdateResponse(await svc.relaySelfUpdate(id, call));
}

function machineUpdateResponse(res: SelfUpdateRelay | null): Response {
  if (!res) return json({ error: "not found" }, 404);
  if (!res.ok)
    return json({ error: `remote_${res.failure.status}`, reason: res.failure.reason }, 502);
  return isRecord(res.body) && MACHINE_UPDATE_STATUSES.has(res.status)
    ? json(res.body, res.status)
    : json({ error: "remote_unreachable", reason: "bad_response" }, 502);
}

/** Who mirrors this Shepherd (#3056). "Both directions" rests on this Shepherd's own probe of the
 *  claimed ID, never on the claim; the token is named by the name its owner gave it here. */
function incomingMirrorList(deps: AppDeps, svc: RemoteInstanceService) {
  const tokenNames = new Map(
    accessTokens(deps)
      .list()
      .map((t) => [t.id, t.name]),
  );
  return incomingMirrors(deps).list({
    confirmed: (instanceId) => svc.get(instanceId)?.status === "connected",
    tokenName: (tokenId) => tokenNames.get(tokenId) ?? null,
  });
}

function handleGitSnapshot({ req, parts, deps, token }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "git" && !parts[2]) {
    return json(tokenMap(token, deps, deps.prCache?.snapshot() ?? {}));
  }
  return null;
}

function handleActivitySnapshot({ req, parts, deps }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "activity" && !parts[2]) {
    return json(deps.activity?.snapshot() ?? {});
  }
  return null;
}

function handleClaudeAliveSnapshot({ req, parts, deps }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "claude-alive" && !parts[2]) {
    return json(deps.claudeAlive?.snapshot() ?? {});
  }
  return null;
}

// GET /api/stranded → the currently-stranded session ids, for client bootstrap (#1630). The
// `/api/claude-alive` snapshot is only the raw boolean, which folds a stranded session to `husk`;
// and `session:claude-alive` re-emits on flips only, so a client reloading mid-strand would otherwise
// lose the 3-state until the strand next changes. Fetching these ids lets it reconstruct `stranded`.
function handleStrandedSnapshot({ req, parts, deps }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "stranded" && !parts[2]) {
    return json(deps.stranded?.ids() ?? []);
  }
  return null;
}

function handleWorkingBlockedSnapshot({ req, parts, deps }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "working-blocked" && !parts[2]) {
    return json(deps.workingBlocked?.snapshot() ?? {});
  }
  return null;
}

function handleBackgroundBusySnapshot({ req, parts, deps }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "background-busy" && !parts[2]) {
    return json(deps.backgroundBusy?.snapshot() ?? {});
  }
  return null;
}

/**
 * `/api/sessions/:id…` for a session mirrored from a connected machine (#2765): forwarded to that
 * machine (allowlisted routes) or refused with an explanation (all others) — never run here. Reached
 * only past `checkAuth` (scope) and `requestBoundaryError` (origin, repository boundary), so the
 * caller's reach is exactly what it is for a local session. A local session with the same id wins.
 */
async function handleRemoteSessionRoute(ctx: Ctx): Promise<Response | null> {
  const { req, parts, url, deps } = ctx;
  if (parts[0] !== "api" || parts[1] !== "sessions") return null;
  const id = parts[2] ?? "";
  // A confirmation belongs to the machine that displayed the plan. Never let a
  // stale request fall through to a newly local session with the same id.
  const expected = req.headers.get("x-shepherd-expected-host");
  const changed = () => json({ error: "session owner changed", code: "remote_owner_changed" }, 409);
  if (!isMirroredSession(deps, id)) return expected === null ? null : changed();
  const route = mirroredSessionRoute(ctx, id);
  if (route instanceof Response) return route;
  if (
    expected !== null &&
    (!expected || expected.includes(",") || expected !== route.host.instanceId)
  )
    return changed();
  return forwardSessionRequest(req, url, parts, route, {
    annotateSession: deps.remoteSessions?.acceptSession
      ? (session) => deps.remoteSessions!.acceptSession!(route.host.instanceId, session, id)
      : undefined,
  });
}

/** A session a connected machine reports and this server does not have — a local session with the
 *  same id wins. Session IDs only: a literal segment (`clear-merged`, `done`, `archived`) is this
 *  server's own route, whatever a machine reports (the mirror holds UUIDs alone; a second fence). */
function isMirroredSession(deps: AppDeps, id: string): boolean {
  return SESSION_ID_RE.test(id) && !!deps.remoteSessions?.has(id) && !deps.store.get(id);
}

/** The machine a mirrored session's request goes to, or why it goes nowhere. An agent acts on its
 *  own session, which is never another machine's; and a repository grant names local paths only,
 *  so a restricted token reaches no mirrored session (as in its listing). */
function mirroredSessionRoute(
  { deps, token, agentIngress }: Ctx,
  id: string,
): MachineRoute | Response {
  if (agentIngress || (token && token.repoPaths !== null)) return json({ error: "not found" }, 404);
  const route = deps.remoteSessions?.route(id);
  if (route) return route;
  return json(
    { error: "more than one connected machine reports this session", code: "remote_ambiguous" },
    409,
  );
}

async function handleMachineRead({
  req,
  url,
  deps,
  token,
  agentIngress,
}: Ctx): Promise<Response | null> {
  const host = url.searchParams.get("host");
  if (!host || host === "local" || !MACHINE_READS.has(url.pathname)) return null;
  if (req.method !== "GET" || agentIngress || (token && token.repoPaths !== null))
    return json({ error: "not found" }, 404);
  const route = deps.remoteSessions?.machines().find((machine) => machine.host.instanceId === host);
  if (!route) return json({ error: "not found" }, 404);
  return forwardMachineRead(url, route);
}

async function handleSessionTerminal({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (
    req.method !== "POST" ||
    parts.length !== 4 ||
    parts[0] !== "api" ||
    parts[1] !== "sessions" ||
    parts[3] !== "terminal"
  )
    return null;
  const session = deps.store.get(parts[2]!);
  if (!session) return json({ error: "not found" }, 404);
  const value = { repoPath: session.repoPath, terminal: true as const };
  return createValidatedSession(req, value, value, deps);
}

// POST /api/revive-stranded → operator-initiated "revive all": force-resume every currently-stranded
// session (#1630). Returns { revived, failed }.
async function handleReviveStranded({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "revive-stranded" || parts[2]) {
    return null;
  }
  const ids = deps.stranded?.ids() ?? [];
  const result = await deps.service.reviveAll(ids);
  return json(result);
}

function handleBlocksSnapshot({ req, parts, deps }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "blocks" && !parts[2]) {
    return json(deps.blocks?.snapshot() ?? {});
  }
  return null;
}

function handleHoldsSnapshot({ req, parts, deps, token }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "holds" && !parts[2]) {
    return json(tokenMap(token, deps, deps.holds?.snapshot() ?? {}));
  }
  return null;
}

const ATTENTION_MAX_SESSIONS = 32;

function isAttentionBatch(body: unknown): body is { sessionIds: string[] } {
  return (
    isSingleKeyBody(body, "sessionIds") &&
    Array.isArray(body.sessionIds) &&
    body.sessionIds.length > 0 &&
    body.sessionIds.length <= ATTENTION_MAX_SESSIONS &&
    body.sessionIds.every(
      (id: unknown) => typeof id === "string" && id.length === 36 && SESSION_ID_RE.test(id),
    )
  );
}

function hasDeferredPlanRelease(
  deps: AppDeps,
  id: string,
  repoPath: string,
  session: NonNullable<ReturnType<AppDeps["store"]["getSessionAttention"]>>,
  approval: NonNullable<ReturnType<AppDeps["store"]["getPlanGateApproval"]>>,
): boolean {
  if (
    approval.dismissed ||
    session.autopilotPaused ||
    session.usagePauseJson ||
    (approval.livePlanHash && approval.livePlanHash !== approval.planHash)
  )
    return false;
  const fingerprint = planReleaseFingerprint(approval);
  const provider = session.agentProvider ?? "claude";
  const deferred = deps
    .planReleaseIntents?.()
    .some(
      (intent) =>
        intent.owner === "planRelease" &&
        intent.target === id &&
        intent.provider === provider &&
        intent.model === session.model &&
        intent.fingerprint === fingerprint,
    );
  if (!deferred || (deps.readCodexAuthMode ?? readCodexAuthMode)() === "apikey") return false;
  if (deps.service.isProviderHandoffHeld(id) || deps.store.providerHandoffAutomationHeld(id))
    return false;
  return (
    Boolean(session.auto) ||
    effectiveAutopilot(
      {
        autopilotEnabled:
          session.autopilotEnabled === null ? null : Boolean(session.autopilotEnabled),
      },
      deps.store.getRepoConfig(repoPath).autopilotEnabled,
    )
  );
}

function waitingShepherdApproval(
  deps: AppDeps,
  id: string,
  repoPath: string,
  session: NonNullable<ReturnType<AppDeps["store"]["getSessionAttention"]>>,
): string | null {
  if (session.planPhase !== "planning" || !hasTaskConversation(session)) return null;
  const approval = deps.store.getPlanGateApproval(id);
  if (
    !approval ||
    deps.planGate?.isReviewing?.(id) ||
    deps.planGate?.isRetryingRelease?.(id, approval) ||
    deps.service.isPlanReleaseInFlight(id, approval) ||
    hasDeferredPlanRelease(deps, id, repoPath, session, approval)
  )
    return null;
  return approval.occurrence;
}

function localSessionAttention(
  deps: AppDeps,
  token: Ctx["token"],
  id: string,
  repoPath: string,
  backend: { instanceId: string; name: string },
  observedAt: number,
) {
  if (!tokenRepoAllowed(token, repoPath)) return unavailableAttention(id);
  const session = deps.store.getSessionAttention(id, repoPath);
  if (!session) return unavailableAttention(id);
  const identity = {
    id,
    title: session.name,
    repoPath,
    machine: backend.name,
    machineInstanceId: backend.instanceId,
    observedAt,
  };
  const result = session.researchResultUrl
    ? projectResearchResult(backend.instanceId, id, session.researchResultUrl)
    : undefined;
  if (session.status === "archived")
    return result ? { ...identity, availability: "archived", result } : unavailableAttention(id);

  const { haltReason } = session;
  const native = deps.poller?.currentNativeAsks(id);
  const nativeQuestions = native
    ? projectNativeQuestions(backend.instanceId, id, native.provider, native.asks)
    : [];
  const nativePlan = deps.poller?.currentNativePlanApproval(id);
  const shepherdPlan = waitingShepherdApproval(deps, id, repoPath, session);
  const planApprovals = [];
  if (nativePlan)
    planApprovals.push(projectPlanApproval(backend.instanceId, id, "native", nativePlan));
  if (shepherdPlan)
    planApprovals.push(projectPlanApproval(backend.instanceId, id, "shepherd", shepherdPlan));
  const current = {
    ...identity,
    availability: "current",
    ...(result ? { result } : {}),
    ...(nativeQuestions.length ? { nativeQuestions } : {}),
    ...(planApprovals.length ? { planApprovals } : {}),
  };
  return haltReason && haltReason !== "completed"
    ? { ...current, attention: "halted", haltReason }
    : { ...current, attention: "none" };
}

function attentionHostAllowed(deps: AppDeps, instanceId: string): boolean {
  const host = remoteInstances(deps).get(instanceId);
  return !!host && host.status !== "unauthorized" && host.status !== "identity_mismatch";
}

function attentionHostError(
  id: string,
  host: SessionHost,
  reason: "disconnected" | "query_failed",
) {
  return {
    id,
    availability: "host_error",
    machine: host.name,
    machineInstanceId: host.instanceId,
    reason,
  };
}

type PeerReply =
  { kind: "ok"; body: Record<string, unknown> } | { kind: "refused" } | { kind: "failed" };

/** One federation read. `refused`: the host rejected our credential or reported another identity. */
async function postPeerQuery(
  instances: RemoteInstanceService,
  registration: RemoteInstanceRow,
  path: string,
  payload: object,
): Promise<PeerReply> {
  const answer = await postRemoteJson(registration, path, JSON.stringify(payload));
  if (answer.kind === "no_answer") return { kind: "failed" };
  const failure = lostReach(answer.status);
  if (failure?.status === "unauthorized") {
    instances.noteTrustLoss(registration, failure);
    return { kind: "refused" };
  }
  const { body } = answer;
  if (answer.status !== 200 || !isRecord(body) || !isRecord(body.backend))
    return { kind: "failed" };
  const peerId = body.backend.instanceId;
  if (typeof peerId === "string" && peerId !== registration.instanceId) {
    instances.noteTrustLoss(registration, { status: "identity_mismatch" });
    return { kind: "refused" };
  }
  return peerId === registration.instanceId ? { kind: "ok", body } : { kind: "failed" };
}

/** Absence means the known host failed to answer. A refusal is an explicit unavailable row. */
async function fetchPeerAttention(
  instances: RemoteInstanceService,
  registration: RemoteInstanceRow,
  ids: string[],
): Promise<Map<string, object>> {
  const rows = new Map<string, object>();
  const reply = await postPeerQuery(instances, registration, "/api/attention?host=local", {
    sessionIds: ids,
  });
  if (reply.kind === "refused") return new Map(ids.map((id) => [id, unavailableAttention(id)]));
  if (reply.kind === "failed") return rows;
  const { body } = reply;
  const { instanceId } = registration;
  if (!Array.isArray(body.sessions) || body.sessions.length !== ids.length) return rows;
  for (const [index, id] of ids.entries()) {
    const row: unknown = body.sessions[index];
    if (!isRecord(row) || row.id !== id) return new Map();
    const parsed = parsePeerAttention(row, id, instanceId);
    if (parsed) rows.set(id, parsed);
  }
  return rows;
}

interface AttentionPeer {
  route: MachineRoute;
  ids: string[];
}

function assignAttentionRequests(
  { deps, token, url, agentIngress }: Ctx,
  ids: string[],
  backend: { instanceId: string; name: string },
) {
  const observedAt = Date.now();
  const rows = new Map<string, object>();
  const peers = new Map<string, AttentionPeer>();
  const relay = !agentIngress && reachesMachines(url, token);
  for (const id of new Set(ids)) {
    const repoPath = deps.store.getSessionRepoPath(id);
    if (repoPath !== null) {
      rows.set(id, localSessionAttention(deps, token, id, repoPath, backend, observedAt));
      continue;
    }
    const route = relay ? deps.remoteSessions?.route(id) : null;
    if (!route || !attentionHostAllowed(deps, route.host.instanceId)) continue;
    const peer = peers.get(route.host.instanceId);
    if (peer) peer.ids.push(id);
    else peers.set(route.host.instanceId, { route, ids: [id] });
  }
  return { rows, peers };
}

/** The registration a peer answer came through is still the one on file, and still trusted. */
function peerRegistrationCurrent(deps: AppDeps, registration: RemoteInstanceRow): boolean {
  const current = deps.store.getRemoteInstance(registration.instanceId);
  return (
    !!current &&
    current.createdAt === registration.createdAt &&
    current.url === registration.url &&
    current.token === registration.token &&
    attentionHostAllowed(deps, registration.instanceId)
  );
}

async function collectPeerAttention(
  deps: AppDeps,
  peers: Iterable<AttentionPeer>,
  rows: Map<string, object>,
) {
  const answers = await Promise.all(
    [...peers].map(async ({ route, ids: peerIds }) => {
      const registration = deps.store.getRemoteInstance(route.host.instanceId);
      const observed =
        route.target && registration
          ? await fetchPeerAttention(remoteInstances(deps), registration, peerIds)
          : undefined;
      return { route, peerIds, registration, observed };
    }),
  );
  for (const { route, peerIds, registration, observed } of answers) {
    const peerId = route.host.instanceId;
    if (!registration || !peerRegistrationCurrent(deps, registration)) continue;
    for (const id of peerIds) {
      if (deps.remoteSessions?.route(id)?.host.instanceId !== peerId) continue;
      rows.set(
        id,
        observed?.get(id) ??
          attentionHostError(id, route.host, observed ? "query_failed" : "disconnected"),
      );
    }
  }
}

function allowsPeerAttention({ req, deps, token }: Ctx): boolean {
  if (!token)
    return config.token !== null && isAuthorized(req.headers.get("authorization"), config.token);
  const grant = accessTokens(deps).current(token.id);
  return grant?.scope === "full" && grant.repoPaths === null;
}

/** The bounded JSON body shared by the attention reads, or the error response. */
async function readAttentionBody(req: Request): Promise<{ body: unknown } | Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const text = await readCappedText(req, 4096);
  if (text === null) return json({ error: "payload too large" }, 413);
  try {
    return { body: JSON.parse(text) as unknown };
  } catch {
    return json({ error: "invalid json" }, 400);
  }
}

async function handleSessionAttention(ctx: Ctx): Promise<Response | null> {
  const { req, url, deps } = ctx;
  if (req.method !== "POST" || url.pathname !== "/api/attention") return null;
  const read = await readAttentionBody(req);
  if (read instanceof Response) return read;
  const { body } = read;
  if (!isAttentionBatch(body))
    return json({ error: `sessionIds must contain 1–${ATTENTION_MAX_SESSIONS} UUIDs` }, 400);
  if (url.searchParams.get("host") === "local" && !allowsPeerAttention(ctx))
    return json({ error: "insufficient_scope" }, 403);

  const { instanceId, name } = instanceIdentity(deps.store);
  const backend = { instanceId, name };
  const ids = body.sessionIds.map((uuid) => uuid.toLowerCase());
  const { rows, peers } = assignAttentionRequests(ctx, ids, backend);
  await collectPeerAttention(deps, peers.values(), rows);
  const sessions = ids.map((id) => rows.get(id) ?? unavailableAttention(id));
  return json({ backend, sessions }, 200, { "Cache-Control": "no-store" });
}

const DECISION_REF_RE = /^[0-9a-f]{64}$/;

function isQuestionRequest(body: unknown): body is { sessionId: string; decisionRef?: string } {
  if (!isRecord(body)) return false;
  const { sessionId, decisionRef, ...rest } = body;
  return (
    Object.keys(rest).length === 0 &&
    typeof sessionId === "string" &&
    sessionId.length === 36 &&
    SESSION_ID_RE.test(sessionId) &&
    (decisionRef === undefined ||
      (typeof decisionRef === "string" && DECISION_REF_RE.test(decisionRef)))
  );
}

/** Confirmed open native questions only: never recheck candidates, plans or adjacent chat text. */
function localSessionQuestions(
  deps: AppDeps,
  token: Ctx["token"],
  id: string,
  repoPath: string,
  backend: { instanceId: string; name: string },
  decisionRef: string | undefined,
) {
  if (!tokenRepoAllowed(token, repoPath)) return unavailableAttention(id);
  const session = deps.store.getSessionAttention(id, repoPath);
  if (!session || session.status === "archived") return unavailableAttention(id);
  const native = deps.poller?.currentNativeAskDetails(id);
  const all = native
    ? projectNativeQuestionDetails(backend.instanceId, id, native.provider, native.asks)
    : [];
  return {
    id,
    availability: "current",
    title: session.name,
    repoPath,
    machine: backend.name,
    machineInstanceId: backend.instanceId,
    observedAt: Date.now(),
    ...selectQuestions(all, decisionRef),
  };
}

/** The peer's projected row, an explicit unavailable row on refusal, or null when it failed. */
async function fetchPeerQuestions(
  instances: RemoteInstanceService,
  registration: RemoteInstanceRow,
  id: string,
  decisionRef: string | undefined,
): Promise<object | null> {
  const reply = await postPeerQuery(
    instances,
    registration,
    "/api/attention/question?host=local",
    decisionRef === undefined ? { sessionId: id } : { sessionId: id, decisionRef },
  );
  if (reply.kind === "refused") return unavailableAttention(id);
  const row = reply.kind === "ok" ? reply.body.session : undefined;
  if (!isRecord(row) || row.id !== id) return null;
  return parsePeerQuestions(row, id, registration.instanceId, decisionRef);
}

async function sessionQuestions(
  { deps, token, url, agentIngress }: Ctx,
  id: string,
  decisionRef: string | undefined,
  backend: { instanceId: string; name: string },
): Promise<object> {
  const repoPath = deps.store.getSessionRepoPath(id);
  if (repoPath !== null)
    return localSessionQuestions(deps, token, id, repoPath, backend, decisionRef);
  const route =
    !agentIngress && reachesMachines(url, token) ? deps.remoteSessions?.route(id) : null;
  if (!route || !attentionHostAllowed(deps, route.host.instanceId)) return unavailableAttention(id);
  const peerId = route.host.instanceId;
  const registration = deps.store.getRemoteInstance(peerId);
  if (!registration) return unavailableAttention(id);
  const observed = route.target
    ? await fetchPeerQuestions(remoteInstances(deps), registration, id, decisionRef)
    : undefined;
  if (
    !peerRegistrationCurrent(deps, registration) ||
    deps.remoteSessions?.route(id)?.host.instanceId !== peerId
  )
    return unavailableAttention(id);
  if (observed === undefined) return attentionHostError(id, route.host, "disconnected");
  return observed ?? attentionHostError(id, route.host, "query_failed");
}

async function handleSessionQuestion(ctx: Ctx): Promise<Response | null> {
  const { req, url, deps } = ctx;
  if (req.method !== "POST" || url.pathname !== "/api/attention/question") return null;
  const read = await readAttentionBody(req);
  if (read instanceof Response) return read;
  const { body } = read;
  if (!isQuestionRequest(body))
    return json({ error: "sessionId must be a UUID and decisionRef a 64-hex reference" }, 400);
  if (url.searchParams.get("host") === "local" && !allowsPeerAttention(ctx))
    return json({ error: "insufficient_scope" }, 403);

  const { instanceId, name } = instanceIdentity(deps.store);
  const backend = { instanceId, name };
  const session = await sessionQuestions(
    ctx,
    body.sessionId.toLowerCase(),
    body.decisionRef,
    backend,
  );
  return json({ backend, session }, 200, { "Cache-Control": "no-store" });
}

function handleSubagentsSnapshot({ req, parts, deps }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "subagents" && !parts[2]) {
    return json(deps.hooks?.allSubagentsSnapshot() ?? {});
  }
  return null;
}

function handleQueuesSnapshot({ req, parts, deps, token }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "queues" && !parts[2]) {
    const queues = deps.store.listBuildQueues();
    const map: Record<string, (typeof queues)[number]> = {};
    for (const q of queues) map[q.sessionId] = q;
    return json(tokenMap(token, deps, map));
  }
  return null;
}

function handlePreviewSnapshot({ req, parts, deps }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "preview" && !parts[2]) {
    const preview = deps.preview?.snapshot() ?? {};
    const serve = deps.previewServe?.snapshot() ?? {};
    const merged: Record<string, SessionPreviewState> = {};
    for (const [id, st] of Object.entries(preview)) {
      merged[id] = serve[id] ? { ...st, serve: serve[id] } : st;
    }
    return json(merged);
  }
  return null;
}

function handleReviews({ req, parts, deps, token }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "reviews") {
    if (!parts[2]) return json(tokenMap(token, deps, deps.reviewCache?.snapshot() ?? {}));
    // in-flight run ids so a client loading mid-review still shows the indicator
    if (parts[2] === "inflight")
      return json(
        (deps.reviewCache?.reviewing?.() ?? []).filter(
          (run) => !token || token.repoPaths === null || tokenSessionAllowed(token, deps, run.id),
        ),
      );
  }
  return null;
}

// GET  /api/spawn-notices                     — bootstrap snapshot, keyed by session id
// POST /api/spawn-notices/:sessionId/:kind/retry — clear one notice + its suppression key
//
// #1944. Deliberately its own route: these are DISPLAY records about a spawn that was clamped or
// refused, never verdicts, and folding them into /api/plan-gates or /api/reviews would invite
// exactly the gating-row confusion the sidecar exists to avoid.
function handleSpawnNotices({ req, parts, deps }: Ctx): Response | null {
  if (parts[0] !== "api" || parts[1] !== "spawn-notices") return null;
  if (req.method === "GET" && !parts[2]) return json(deps.spawnNotices?.snapshot() ?? {});
  if (req.method === "POST" && parts[2] && parts[4] === "retry") {
    const kind = parts[3];
    if (kind !== "plan" && kind !== "review") return json({ error: "bad kind" }, 400);
    const cleared = deps.spawnNotices?.retry(parts[2], kind) ?? false;
    return json({ cleared });
  }
  return null;
}

// GET  /api/agent-reports                     — undismissed agent problem reports, by session id
// POST /api/agent-reports/:sessionId/dismiss   — hide that session's current reports in the HUD
//
// Reports are `agent_report` signals an agent filed through the `report_problem` MCP tool. Dismiss
// moves a per-session watermark; the signal rows stay as history.
function handleAgentReports({ req, parts, deps, token }: Ctx): Response | null {
  if (parts[0] !== "api" || parts[1] !== "agent-reports") return null;
  if (req.method === "GET" && !parts[2]) {
    const snap = Object.fromEntries(
      Object.entries(deps.store.snapshotAgentReports()).map(([id, rows]) => [
        id,
        toAgentReports(rows),
      ]),
    );
    return json(tokenMap(token, deps, snap));
  }
  if (req.method === "POST" && parts[2] && parts[3] === "dismiss" && !parts[4]) {
    const id = parts[2];
    if (!tokenSessionAllowed(token, deps, id) || !deps.store.dismissAgentReports(id, Date.now()))
      return json({ error: "session not found" }, 404);
    deps.events.emit(AGENT_REPORTS_EVENT, { id, reports: [] });
    return json({ dismissed: true });
  }
  return null;
}

// GET /api/plan-gates[/inflight] — the pre-execution plan gate's bootstrap snapshot,
// the parallel of /api/reviews. `/plan-gates` → verdicts keyed by session id;
// `/plan-gates/inflight` → session ids whose plan reviewer is mid-flight.
function handlePlanGates({ req, parts, deps, token }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "plan-gates") {
    if (!parts[2]) return json(tokenMap(token, deps, deps.planGateCache?.snapshot() ?? {}));
    if (parts[2] === "inflight")
      return json(
        (deps.planGateCache?.reviewing?.() ?? []).filter(
          (run) => !token || token.repoPaths === null || tokenSessionAllowed(token, deps, run.id),
        ),
      );
  }
  return null;
}

/** Conditional snapshots hash the final, authorized representation, independent of compression. */
function conditionalSnapshot(req: Request, value: unknown): Response {
  const etag = `W/"${createHash("sha256").update(JSON.stringify(value)).digest("hex")}"`;
  const headers = { etag, "cache-control": "private, no-cache", vary: "Accept-Encoding" };
  if (etagMatches(req.headers.get("if-none-match"), etag))
    return new Response(null, { status: 304, headers });
  return json(value, 200, headers);
}

// GET /api/recaps — bootstrap snapshot of session recaps keyed by session id.
// Mirrors handleReviews / handlePlanGates; absent dep returns {}.
function handleRecaps({ req, parts, deps }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "recaps") {
    if (!parts[2])
      return conditionalSnapshot(
        req,
        Object.fromEntries(
          Object.entries(deps.recapCache?.snapshot() ?? {}).map(([id, recap]) => [
            id,
            recapSummary(recap),
          ]),
        ),
      );
  }
  return null;
}

// Steering report (#4175/#4176), operator-only (full scope; not in the token read/repo allowlists):
//   GET  /api/steering/report      → 200 {running, report|null, trend, unread}
//   POST /api/steering/report/run  → 202 {running:true}; 409 while a run is in flight
//   POST /api/steering/report/seen → 200 {unread:false} (the newest weekly digest was opened)
// A `steering:report` frame signals start/finish ({running, id, status}); the body is GET-only. 503 when the service is unwired.
function handleSteeringReport({ req, parts, deps }: Ctx): Response | null {
  if (parts[0] !== "api" || parts[1] !== "steering" || parts[2] !== "report") return null;
  const action = parts[4] ? null : (parts[3] ?? "");
  const allowed = action === "" ? req.method === "GET" : action === "run" || action === "seen";
  if (!allowed || (action !== "" && req.method !== "POST")) return null;
  if (!deps.steering) return json({ error: "steering report unavailable" }, 503);
  if (action === "") return json(deps.steering.snapshot());
  if (action === "seen") {
    deps.steering.markSeen();
    return json({ unread: false });
  }
  if (!deps.steering.start("manual")) return json({ error: "already running", running: true }, 409);
  return json({ running: true }, 202);
}

// Stuck report (#4600), operator-only (full scope; not in the token read/repo allowlists):
//   GET  /api/stuck/report      → 200 {running, report|null}
//   POST /api/stuck/report/run  → 202 {running:true}; 409 while a run is in flight
// A `stuck:report` frame signals start/finish ({running, id, status}); the body is GET-only. 503 when
// the service is unwired.
function handleStuckReport({ req, parts, deps }: Ctx): Response | null {
  if (parts[0] !== "api" || parts[1] !== "stuck" || parts[2] !== "report" || parts[4]) return null;
  const run = parts[3] === "run";
  if (!(run ? req.method === "POST" : parts[3] === undefined && req.method === "GET")) return null;
  if (!deps.stuck) return json({ error: "stuck report unavailable" }, 503);
  if (!run) return json(deps.stuck.snapshot());
  if (!deps.stuck.start("manual")) return json({ error: "already running", running: true }, 409);
  return json({ running: true }, 202);
}

// Recover old daily stats from backups (src/stats-import.ts), operator-only like the stuck report
// (full scope, never on the agent ingress):
//   GET  /api/stats-import          → 200 {offer|null, running|null, last|null}
//   POST /api/stats-import/preview  → 202 {running}; 409 while a run is in flight
//   POST /api/stats-import/import   {previewId, repos: {path: newPath|null}} → 202 {running};
//        400 bad body or a repo without an answer; 409 run in flight or not the latest preview
// 503 when the service is unwired. Clients poll the GET while a run is in flight.
async function handleStatsImport({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "stats-import" || parts[3]) return null;
  const action = parts[2];
  if (action === undefined ? req.method !== "GET" : req.method !== "POST") return null;
  if (action !== undefined && action !== "preview" && action !== "import") return null;
  if (!deps.statsImport) return json({ error: "stats import unavailable" }, 503);
  if (action === undefined) return readStatsImport(deps.statsImport);
  if (action === "preview")
    return deps.statsImport.startPreview()
      ? json({ running: "preview" }, 202)
      : json({ error: "a run is in flight" }, 409);
  return startStatsImport(req, deps.statsImport);
}

async function readStatsImport(service: Pick<StatsImportService, "snapshot">): Promise<Response> {
  try {
    return json(await service.snapshot());
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return json({ error: `could not check the backups: ${reason}` }, 500);
  }
}

async function startStatsImport(
  req: Request,
  service: Pick<StatsImportService, "startImport">,
): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { previewId?: unknown; repos?: unknown } | null;
  const repos = body?.repos;
  if (
    typeof body?.previewId !== "string" ||
    typeof repos !== "object" ||
    repos === null ||
    Array.isArray(repos) ||
    !Object.values(repos).every((to) => to === null || typeof to === "string")
  )
    return json({ error: "expected {previewId, repos}" }, 400);
  switch (service.startImport(body.previewId, repos as Record<string, string | null>)) {
    case null:
      return json({ running: "import" }, 202);
    case "busy":
      return json({ error: "a run is in flight" }, 409);
    case "stale":
      return json({ error: "this preview is no longer current; preview again" }, 409);
    case "invalid":
      return json({ error: "every listed repo needs one answer: a known repo, or null" }, 400);
  }
}

// GET /api/amendments — bootstrap snapshot of operator task amendments keyed by session id
// (issue #2225), the parallel of /api/recaps. Read straight from the store rather than through a
// cache: amendments are few, small, and written by hand.
function handleAmendments({ req, parts, deps, token }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "amendments" && !parts[2]) {
    return json(tokenMap(token, deps, deps.store.snapshotTaskAmendments()));
  }
  return null;
}

// Manual operator steps — durable post-merge materialization (#1061, epic #1056 P3).
//   GET  /api/manual-steps/outstanding                     → records still owing steps (Owed lens)
//   POST /api/manual-steps/:sessionId/steps/:stepId {done} → tick / un-tick one step
//   POST /api/manual-steps/:sessionId/dismiss              → clear the whole record
//   GET  /api/manual-steps/:sessionId/prompt               → {prompt} for a new task on the open steps
//   POST /api/manual-steps/:sessionId/handoff              → send that prompt to the live session
// Records carry `sessionExists`: false once the session row is gone (or never was: an epic's
// record), so the card knows whether there is a session to open. They also carry `prUrl`, the merged
// PR's web page, left out when the repo has no web forge. The last two routes are operator-only
// (absent from AGENT_LEAF_ROUTES). Ticking and dismissing emit `post-merge-steps:changed` so every
// client's Owed lens refreshes. A tick is also carried over to the merged PR's checkbox, in the
// background; a dismissal is not, since dismissed steps were not done.
function owedRecord(deps: Ctx["deps"], rec: PostMergeSteps) {
  const prUrl = buildPrUrl(deps.resolveForge?.(rec.repoPath), rec.prNumber);
  return {
    ...rec,
    sessionExists: deps.store.get(rec.sessionId) != null,
    ...(prUrl ? { prUrl } : {}),
  };
}

async function manualStepDone(
  req: Request,
  deps: Ctx["deps"],
  sessionId: string,
  stepId: string,
): Promise<Response> {
  const body = (await readJsonBody(req)) as { done?: unknown } | null;
  if (!body || typeof body.done !== "boolean")
    return json({ error: "body.done must be a boolean" }, 400);
  const updated = deps.store.setPostMergeStepDone(sessionId, stepId, body.done);
  if (!updated) return json({ error: "post-merge steps not found" }, 404);
  deps.events?.emit("post-merge-steps:changed", {});
  deps.mirrorManualStepTick?.(sessionId, stepId);
  return json(owedRecord(deps, updated));
}

function manualStepsDismiss(deps: Ctx["deps"], sessionId: string): Response {
  const updated = deps.store.dismissPostMergeSteps(sessionId);
  if (!updated) return json({ error: "post-merge steps not found" }, 404);
  deps.events?.emit("post-merge-steps:changed", {});
  return json(owedRecord(deps, updated));
}

/** The hand-off prompt of a record's open steps, or the refusal to answer with. */
function owedPrompt(deps: Ctx["deps"], sessionId: string): string | Response {
  const rec = deps.store.getPostMergeSteps(sessionId);
  if (!rec) return json({ error: "post-merge steps not found" }, 404);
  return (
    owedHandoffPrompt(rec) ??
    json({ error: "no post-merge step is open", code: "nothing_open" }, 409)
  );
}

function manualStepsPrompt(deps: Ctx["deps"], sessionId: string): Response {
  const prompt = owedPrompt(deps, sessionId);
  return typeof prompt === "string" ? json({ prompt }) : prompt;
}

async function manualStepsHandoff(deps: Ctx["deps"], sessionId: string): Promise<Response> {
  const prompt = owedPrompt(deps, sessionId);
  if (typeof prompt !== "string") return prompt;
  const s = deps.store.get(sessionId);
  if (!s || s.status === "archived" || deps.service.isClosing?.(sessionId))
    return json({ error: "the session is not live", code: "session_not_live" }, 409);
  // Autopilot answers an agent's questions for the operator, and the prompt relies on the operator
  // answering before a risky step.
  setSessionAutopilotEnabled(deps, sessionId, false);
  try {
    const delivered = await deps.service.operatorReply(sessionId, prompt, OWED_HANDOFF_LABEL, {
      resume: true,
      awaitComposer: true,
    });
    if (!delivered)
      return json({ error: "the steps did not reach the agent", code: "not_delivered" }, 409);
  } catch (error) {
    if (error instanceof ReplyPastedNotSubmittedError)
      return json({ error: error.message, code: "reply_pasted_not_submitted" }, 409);
    throw error;
  }
  return json({ ok: true });
}

async function handleManualSteps({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "manual-steps")) return null;
  if (req.method === "GET" && parts[2] === "outstanding" && !parts[3])
    return json(deps.store.listOutstandingPostMergeSteps().map((r) => owedRecord(deps, r)));

  const sessionId = parts[2];
  if (!sessionId) return null;
  if (req.method === "POST" && parts[3] === "steps" && parts[4] && !parts[5])
    return manualStepDone(req, deps, sessionId, parts[4]);
  if (parts[4]) return null;
  switch (`${req.method} ${parts[3]}`) {
    case "GET prompt":
      return manualStepsPrompt(deps, sessionId);
    case "POST dismiss":
      return manualStepsDismiss(deps, sessionId);
    case "POST handoff":
      return manualStepsHandoff(deps, sessionId);
    default:
      return null;
  }
}

// GET  /api/up-next          — cached Up Next snapshot; kicks a single-flight recompute (unless
//                              the snapshot is <60s old) so an open lens updates in place.
// POST /api/up-next/refresh  — force a recompute (the manual refresh button); 202.
// POST /api/up-next/start    — start one or many items; spawns are SERIALIZED server-side
//                              because WorktreeMgr.create() (sync `git worktree add`) is not
//                              parallel-safe per repo.
/** Lens opens within this window of the last compute reuse it instead of recomputing (#2658). */
const UP_NEXT_OPEN_MIN_AGE_MS = 60_000;

/** GET /api/up-next — paint the cached snapshot. The default (lens-open) path also kicks a
 *  single-flight recompute announced via upnext:changed, unless the snapshot is younger than
 *  {@link UP_NEXT_OPEN_MIN_AGE_MS}; `?peek` (invalidation/read-only) reads cached only so a session that never
 *  opens the lens costs zero cross-repo `gh` fan-out (the presence-gated 15-min loop + lens-open
 *  keep it fresh). */
function handleUpNextGet(req: Request, url: URL, deps: AppDeps): Response {
  const cached = deps.upNext?.snapshot() ?? null;
  // Apply a read-time hidden filter so a repo hidden after the last background compute is
  // excluded on the very next GET without waiting for the next recompute cycle (≤15 min).
  const snap =
    cached && deps.upNext
      ? excludeHiddenSections(cached, deps.upNext.hiddenRepoPathsRaw())
      : cached;
  if (!url.searchParams.has("peek") && deps.upNext)
    deps.upNext.refreshIfStale(UP_NEXT_OPEN_MIN_AGE_MS);
  const etag = `W/"${createHash("sha256").update(JSON.stringify(snap)).digest("hex")}"`;
  const headers = { etag, "cache-control": "private, no-cache", vary: "Accept-Encoding" };
  if (etagMatches(req.headers.get("if-none-match"), etag))
    return new Response(null, { status: 304, headers });
  return json(snap, 200, headers);
}

/** Full issue text for an intentional read or a metadata-only start. */
async function loadUpNextBody(
  forge: GitForge | null,
  number: number,
): Promise<{ body: string; author?: string } | { error: string; status: number }> {
  if (!forge?.getIssue) return { error: "issue reads unavailable for repo", status: 503 };
  try {
    const issue = await forge.getIssue(number);
    if (!issue) return { error: "issue not found or unreadable", status: 404 };
    return issue.author ? { body: issue.body, author: issue.author } : { body: issue.body };
  } catch {
    return { error: "issue read failed", status: 502 };
  }
}

/** The `repo` + `number` an Up Next body read names, or the 400 refusing them. */
function upNextReadTarget(url: URL, what: string): { dir: string; number: number } | Response {
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const number = url.searchParams.get("number") ?? "";
  if (!/^[1-9][0-9]{0,8}$/.test(number)) return json({ error: `invalid ${what} number` }, 400);
  return { dir, number: Number(number) };
}

async function handleUpNextBody(url: URL, deps: AppDeps): Promise<Response> {
  const target = upNextReadTarget(url, "issue");
  if (target instanceof Response) return target;
  const result = await loadUpNextBody(deps.resolveForge?.(target.dir) ?? null, target.number);
  return "error" in result ? json({ error: result.error }, result.status) : json(result);
}

/** GET /api/up-next/pr-body — a waiting PR's full description for the PR preview. */
async function handleUpNextPrBody(url: URL, deps: AppDeps): Promise<Response> {
  const target = upNextReadTarget(url, "pull request");
  if (target instanceof Response) return target;
  const forge = deps.resolveForge?.(target.dir) ?? null;
  if (!forge?.prReviewMeta) return json({ error: "pull request reads unavailable for repo" }, 503);
  try {
    const meta = await forge.prReviewMeta(target.number);
    return meta
      ? json({ body: meta.body })
      : json({ error: "pull request not found or unreadable" }, 404);
  } catch {
    return json({ error: "pull request read failed" }, 502);
  }
}

/** The steer text a fix may lead with — a Settings › Steers prompt, so bounded like one. */
const MAX_FIX_STEER_CHARS = 20_000;

/** The waiting PR a fix request names — it must be in the current Up Next snapshot with `fix` as
 *  its action and no live session on it — or the response refusing the request. */
async function resolveFixablePr(
  req: Request,
  deps: AppDeps,
): Promise<{ dir: string; pr: UpNextPr & { headRefName: string }; steer?: string } | Response> {
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  const dir = typeof body.repo === "string" ? safeRepoDir(body.repo, config.repoRoot) : null;
  const { number, steer } = body;
  if (!dir || !Number.isSafeInteger(number) || (number as number) <= 0)
    return json({ error: "repo and a positive pull request number are required" }, 400);
  if (steer !== undefined && (typeof steer !== "string" || steer.length > MAX_FIX_STEER_CHARS))
    return json({ error: "steer must be a string" }, 400);
  const pr = (deps.upNext?.snapshot()?.pullRequests ?? []).find(
    (p) => p.number === number && safeRepoDir(p.repoPath, config.repoRoot) === dir,
  );
  if (!pr || pr.action !== "fix" || !pr.headRefName)
    return json({ error: "this pull request is not waiting on a fix", code: "not_fixable" }, 404);
  // A session started since the snapshot was built may already hold it.
  const held = prsHeldBySessions(deps.store.list({ activeOnly: true })).get(dir);
  if (held && (held.heads.has(pr.headRefName) || held.numbers.has(pr.number)))
    return json(
      { error: "a session already works on this pull request", code: "pr_in_flight" },
      409,
    );
  return { dir, pr: { ...pr, headRefName: pr.headRefName }, steer: steer as string | undefined };
}

/** The CLI a new task in a repo starts on (#3441): `explicit` (the task's own pick or a held row's
 *  frozen CLI) → the repo's coding CLI → the global default, read live. */
function spawnProvider(
  rc: Pick<RepoConfig, "agentProvider">,
  explicit?: AgentProvider | null,
): AgentProvider {
  return resolveSpawnAgentProvider(explicit, rc.agentProvider, config.defaultAgentProvider);
}

/** The fix session's create input: repo default model and effort, as an Up Next start uses. */
function prFixInput(
  dir: string,
  pr: UpNextPr & { headRefName: string },
  base: string,
  steer: string | undefined,
  deps: AppDeps,
): StandardCreateInput {
  const rc = deps.store.getRepoConfig(dir);
  const provider = spawnProvider(rc);
  return {
    repoPath: dir,
    baseBranch: pr.headRefName,
    prompt: prFixPrompt(pr, base, steer),
    model: drainSpawnModel(
      resolveProviderDefaultModelSetting(
        rc.defaultModel,
        provider,
        config.defaultModel,
        config.defaultCodexModel,
      ),
    ),
    effort: drainSpawnEffort(
      resolveProviderDefaultEffortSetting(rc.defaultEffort, provider, config),
    ),
    images: [],
    auto: false,
    landingRepair: true,
  };
}

/** POST /api/up-next/pr-fix — start a push-only repair session for a waiting PR whose next action
 *  is `fix`: a scratch branch cut from the PR's head that publishes by pushing back to it and opens
 *  no PR of its own (the `landingRepair` kind, src/service.ts). The PR must be in the current Up
 *  Next snapshot, so the server — not the client — decides that it needs a fix and what it is. */
async function handleUpNextPrFix(req: Request, deps: AppDeps): Promise<Response> {
  const blocked = firstRunBlock();
  if (blocked) return blocked;
  const target = await resolveFixablePr(req, deps);
  if (target instanceof Response) return target;
  const { dir, pr, steer } = target;
  try {
    const base = pr.baseRefName ?? (await deps.resolveForge?.(dir)?.defaultBranch());
    if (!base) return json({ error: "the pull request's base branch is unknown" }, 502);
    const session = await deps.service.create(prFixInput(dir, pr, base, steer, deps));
    deps.events.emit("session:new", session);
    deps.upNext?.refilter(); // the new session holds the PR: drop its row without a forge read
    return json({ session }, 201);
  } catch (e) {
    if (e instanceof WorktreeMissingBaseError)
      return json(
        {
          error: `branch "${pr.headRefName}" is not in this repository (a fork's pull request?)`,
          code: "head_not_in_repo",
        },
        422,
      );
    return json({ error: e instanceof Error ? e.message : "create failed" }, 502);
  }
}

/** POST /api/up-next/pr-sync — re-read one waiting PR live from the forge as its preview opens,
 *  so the operator acts on its current state, and answer with its republished row (null: it no
 *  longer waits on the operator). */
async function handleUpNextPrSync(req: Request, deps: AppDeps): Promise<Response> {
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  const dir = typeof body.repo === "string" ? safeRepoDir(body.repo, config.repoRoot) : null;
  const { number } = body;
  if (!dir || !Number.isSafeInteger(number) || (number as number) <= 0)
    return json({ error: "repo and a positive pull request number are required" }, 400);
  if (!deps.upNext) return json({ error: "up-next unavailable" }, 503);
  try {
    if (!(await deps.upNext.syncPr(dir, number as number)))
      return json({ error: "pull request reads unavailable for repo" }, 503);
  } catch {
    return json({ error: "pull request read failed" }, 502);
  }
  const pr = (deps.upNext.snapshot()?.pullRequests ?? []).find(
    (p) => p.number === number && safeRepoDir(p.repoPath, config.repoRoot) === dir,
  );
  return json({ pr: pr ?? null });
}

/** The Up Next PR routes: the PR preview's body read and live sync, and the fix action. */
async function handleUpNextPrs({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "up-next" || parts[3]) return null;
  if (req.method === "GET" && parts[2] === "pr-body") return handleUpNextPrBody(url, deps);
  if (req.method === "POST" && parts[2] === "pr-sync") return handleUpNextPrSync(req, deps);
  if (req.method === "POST" && parts[2] === "pr-fix") return handleUpNextPrFix(req, deps);
  return null;
}

async function handleUpNext(ctx: Ctx): Promise<Response | null> {
  const { req, parts, url, deps } = ctx;
  if (!(parts[0] === "api" && parts[1] === "up-next")) return null;

  if (req.method === "GET" && !parts[2]) return handleUpNextGet(req, url, deps);

  if (req.method === "GET" && parts[2] === "body" && !parts[3]) return handleUpNextBody(url, deps);

  if (req.method === "POST" && parts[2] === "refresh") {
    if (!deps.upNext) return json({ error: "up-next unavailable" }, 503);
    // The manual refresh is the one read of cold repos (#2837); older stubs only refresh.
    const manual = deps.upNext.refreshLive?.() ?? deps.upNext.refresh();
    void manual.catch((err) => console.warn("[up-next] manual refresh:", err));
    return json({ ok: true }, 202);
  }

  if (req.method === "POST" && parts[2] === "start") {
    const ctErr = requireJsonContentType(req);
    if (ctErr) return ctErr;
    return handleUpNextStart(req, deps);
  }
  return null;
}

interface UpNextStartItem {
  dir: string;
  issueRef: { number: number; url: string; title: string; body?: string };
}

interface UpNextStartChoice {
  agentProvider: AgentProvider;
  model?: string | null;
  effort?: string | null;
}

interface UpNextStartPayload {
  items: UpNextStartItem[];
  choice: UpNextStartChoice | null;
  /** Wait for room (src/start-room.ts) instead of starting now. */
  queue: boolean;
}

/** Cap on how long the backgrounded post-start recompute waits for the claim label writes
 *  to settle before recomputing anyway — a hung `gh` must not stall it (verify-and-retry and
 *  the 15-min interval loop still backstop). */
const CLAIM_SETTLE_TIMEOUT_MS = 8_000;

function parseUpNextStartItem(raw: unknown): UpNextStartItem | null {
  const it = raw as { repoPath?: unknown; issueRef?: Record<string, unknown> };
  const dir = safeRepoDir(typeof it?.repoPath === "string" ? it.repoPath : "", config.repoRoot);
  const ir = it?.issueRef;
  if (
    !dir ||
    !ir ||
    typeof ir.number !== "number" ||
    typeof ir.url !== "string" ||
    typeof ir.title !== "string" ||
    (ir.body !== undefined && typeof ir.body !== "string")
  )
    return null;
  return {
    dir,
    issueRef: {
      number: ir.number,
      url: ir.url,
      title: ir.title,
      body: typeof ir.body === "string" ? ir.body : undefined,
    },
  };
}

function parseUpNextStartChoice(obj: Record<string, unknown>): UpNextStartChoice | Response | null {
  const hasChoice = "agentProvider" in obj || "model" in obj || "effort" in obj;
  if (!hasChoice) return null;

  const choice = validateModelChoice(obj);
  if (!choice.ok) return json({ error: choice.error }, 400);
  if (!choice.value.agentProvider)
    return json({ error: "agentProvider required when model or effort is supplied" }, 400);
  const parsed: UpNextStartChoice = { agentProvider: choice.value.agentProvider };
  if ("model" in obj) parsed.model = choice.value.model;
  if ("effort" in obj) parsed.effort = choice.value.effort;
  return parsed;
}

/** Validate the POST /api/up-next/start body into safe, repo-scoped start items + optional
 * provider/model/effort choice. */
function parseUpNextStartPayload(body: unknown): UpNextStartPayload | Response {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return json({ error: "items required" }, 400);
  const itemsRaw = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(itemsRaw) || itemsRaw.length === 0)
    return json({ error: "items required" }, 400);
  const items = itemsRaw.map(parseUpNextStartItem);
  if (items.some((it) => it === null)) return json({ error: "items required" }, 400);
  const { queue = false } = body as { queue?: unknown };
  if (typeof queue !== "boolean") return json({ error: "queue must be a boolean or absent" }, 400);
  const choice = parseUpNextStartChoice(body as Record<string, unknown>);
  if (choice instanceof Response) return choice;
  return {
    items: items as UpNextStartItem[],
    choice,
    queue,
  };
}

// ── /api/dispatches/:id — outcome of a keyed POST /api/sessions (#2761, src/dispatch.ts) ──
//   GET    → the dispatch (pending | started | held | failed); 404 = the key never arrived
//   DELETE → make sure the key can never start: 200 when that holds, 409 once it has arrived
async function handleDispatches({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "dispatches" || !parts[2] || parts[3]) return null;
  if (req.method !== "GET" && req.method !== "DELETE") return null;
  if (!isValidDispatchId(parts[2])) return json({ error: "invalid dispatch id" }, 400);
  if (req.method === "GET") {
    const view = dispatchView(deps.store, parts[2]);
    return view ? json(view) : json({ error: "not found" }, 404);
  }
  const { canceled, dispatch } = cancelDispatch(deps.store, parts[2]);
  if (canceled) return json(dispatch);
  return json({ error: "dispatch already arrived", code: "dispatch_arrived", dispatch }, 409);
}

// ── /api/remote-dispatches — tasks for connected machines that are not settled (#2774, #2775) ──
//   GET                  → {dispatches}: start status unknown, a cancel on its way, waiting here
//                          for its machine, or held there
//   DELETE /{id}         → cancel one: 200 done, 202 delivered once its machine answers, 409 not
//                          possible
//   POST /{id}/redirect  → run a waiting one on another fitting machine, or this one (#2775)
// `full` scope only, and not classified for repository-restricted tokens (deny by default there).
/** `GET /api/remote-epics`: the epics connected machines lead, for the herd to group their
 *  children under. Same reach as the mirrored sessions (`reachesMachines`). */
async function handleRemoteEpics({ req, parts, url, deps, token }: Ctx): Promise<Response | null> {
  if (!(req.method === "GET" && parts[0] === "api" && parts[1] === "remote-epics" && !parts[2]))
    return null;
  return json({ epics: reachesMachines(url, token) ? (deps.remoteSessions?.epics?.() ?? []) : [] });
}

async function handleRemoteDispatches(ctx: Ctx): Promise<Response | null> {
  const { req, parts, deps } = ctx;
  if (parts[0] !== "api" || parts[1] !== "remote-dispatches") return null;
  if (req.method === "POST" && parts[2] && parts[3] === "redirect" && !parts[4]) {
    return redirectWaitingTask(ctx, parts[2]);
  }
  if (parts[3]) return null;
  if (req.method === "GET" && !parts[2]) return json({ dispatches: remoteDispatcher(deps).list() });
  if (req.method !== "DELETE" || !parts[2]) return null;
  const result = await remoteDispatcher(deps).cancel(parts[2]);
  if (result.kind === "not_found") return json({ error: "not found" }, 404);
  if (result.kind === "canceled") return json(result.dispatch);
  if (result.kind === "canceling") return json(result.dispatch, 202);
  return json(
    {
      error: `this task can no longer be canceled: its state on ${result.dispatch.host.name} is ${result.dispatch.state}`,
      code: "remote_dispatch_not_cancelable",
      dispatch: result.dispatch,
    },
    409,
  );
}

function notRedirectable(dispatch: RemoteDispatchView): Response {
  return json(
    {
      error: `only a task that waits for its machine can be redirected; its state on ${dispatch.host.name} is ${dispatch.state}`,
      code: "remote_dispatch_not_redirectable",
      dispatch,
    },
    409,
  );
}

/** A redirect body: exactly `{target: {instanceId}}`. */
function parseRedirectTarget(body: unknown): string | null {
  if (!isRecord(body) || Object.keys(body).length !== 1 || !isRecord(body.target)) return null;
  const { target } = body;
  const id = target.instanceId;
  return Object.keys(target).length === 1 && typeof id === "string" && id ? id : null;
}

/**
 * POST /api/remote-dispatches/{id}/redirect (#2775): run a task that waits for its machine on
 * another one now. The machine must fit as a manual choice does — connected, released, every
 * requirement verified; without a checkout it clones the project first — or the refusal is
 * answered and the task keeps waiting.
 * Another machine gets it under the same dispatch ID (it was never sent) and answers like a
 * create; this machine starts it under the task's own client key, so a retry of the original
 * create replays this start.
 */
async function redirectWaitingTask(ctx: Ctx, id: string): Promise<Response> {
  const { req, deps } = ctx;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const instanceId = parseRedirectTarget(await readJsonBody(req));
  if (!instanceId) return json({ error: "body must be {target: {instanceId: string}}" }, 400);
  const current = remoteDispatcher(deps).get(id);
  if (!current) return json({ error: "not found" }, 404);
  if (current.state !== "waiting") return notRedirectable(current);
  const row = deps.store.getRemoteDispatch(id)!;
  const requirements = placementOf(row.wireBody)?.requirements ?? [];
  const decision = await decide(deps, {
    requirements,
    project: row.project ?? undefined,
    override: instanceId,
  });
  if (!decision.ok) {
    const { status, body } = placementRefusal(decision.refusal);
    return json(body, status);
  }
  const { placement } = decision;
  if (placement.target.instanceId === instanceIdentity(deps.store).instanceId) {
    return redirectHere(ctx, row, placement);
  }
  const result = await remoteDispatcher(deps).redirect(id, { instanceId, placement });
  if (result.kind === "not_found") return json({ error: "not found" }, 404);
  if (result.kind === "not_redirectable") return notRedirectable(result.dispatch);
  return remoteOutcomeResponse(result.outcome);
}

/** A waiting task redirected to this machine: checked here as a create is — its input and, on a
 *  fresh probe, its requirements — BEFORE it leaves its machine's queue, then started under its
 *  own client key. */
async function redirectHere(
  { req, deps, token }: Ctx,
  row: RemoteDispatchRow,
  placement: Placement,
): Promise<Response> {
  const body = JSON.parse(row.wireBody) as Record<string, unknown>;
  const result = validateCreate(body, config.repoRoot);
  if (!result.ok) return json({ error: result.error }, 400);
  // Never stored as waiting: a clean terminal is never placed (#2772).
  if (result.value.terminal === true) return json({ error: "not a task" }, 400);
  // The record of this choice replaces the one that meant it for its machine.
  const value: CreateSessionInput = { ...result.value, placement };
  const refused = await refuseMissingCapabilities(value, deps);
  if (refused) return refused;
  const claim = await remoteDispatcher(deps).claimForHere(row.id);
  if (claim.kind === "not_found") return json({ error: "not found" }, 404);
  if (claim.kind === "not_redirectable") return notRedirectable(claim.dispatch);
  const create = () => createValidatedSession(req, body, value, deps, token);
  const claimKey = { id: row.clientKey, payloadHash: row.payloadHash, repoPath: value.repoPath };
  const res = await runDispatch(deps.store, claimKey, create);
  remoteDispatcher(deps).announceRedirected(claim.row, placement.target);
  return res;
}

async function usageHoldApplies(value: StandardCreateInput, deps: AppDeps): Promise<boolean> {
  const provider = spawnProvider(deps.store.getRepoConfig(value.repoPath), value.agentProvider);
  if (provider === "codex") return deps.codexCapacity ? !(await deps.codexCapacity()) : false;
  const lim = deps.usageLimits.limits(Date.now());
  return shouldHold({
    enabled: config.usageHoldEnabled,
    holdPct: config.usageHoldPct,
    session5hPct: lim.session5h?.pct ?? 0,
    weekPct: lim.week?.pct ?? 0,
    force: false,
  });
}

/** The held task for an issue, by the issue's own tracker: tasks from two trackers can be routed to
 *  one repo with the same number. */
function findHeldIssue(deps: AppDeps, issue: { repoPath: string; number: number }) {
  return deps.store
    .listHeldTasks()
    .find(
      ({ input }) =>
        (input.issueRepoPath ?? input.repoPath) === issue.repoPath &&
        input.issueRef?.number === issue.number,
    );
}

/** Whether a queued start has to wait: too many agents are working, or an older queued task is
 *  still ahead of it. Always false for a start that wasn't queued. */
function queuedMustWait(value: StandardCreateInput, deps: AppDeps): boolean {
  if (!value.queue) return false;
  return deps.store.listHeldTasks().some((h) => h.reason === "queued") || !hasStartRoom(deps);
}

/** Hold an Up Next start for `reason`; a memory hold brings its `pressureId` from
 *  {@link startHeldByPressure} and is held under it. An issue already held keeps its row; the new
 *  waiter is withdrawn. The caller stamps the issue's claim, recorded here for a discard. */
function holdUpNextIssue(
  deps: AppDeps,
  input: StandardCreateInput,
  reason: HeldReason,
  pressureId: string | null = null,
): { id: string; repoPath: string; number: number; reason: HeldReason; reused?: boolean } {
  const number = input.issueRef?.number;
  if (number == null) throw new Error("held Up Next item missing issueRef");
  const heldClaim = { repoPath: input.issueRepoPath ?? input.repoPath, number };
  const existing = findHeldIssue(deps, heldClaim);
  if (existing) {
    // Held from New Task, the row has no claim yet; the caller stamps one now.
    deps.store.updateHeldTask(existing.id, { ...existing.input, heldClaim });
    if (pressureId) deps.heavySlot?.forgetStart?.(`task:${pressureId}`);
    return {
      id: existing.id,
      repoPath: input.repoPath,
      number,
      reason: existing.reason,
      reused: true,
    };
  }
  const id = pressureId ?? randomUUID();
  deps.store.addHeldTask({
    id,
    repoPath: input.repoPath,
    input: {
      ...input,
      heldClaim,
      agentProvider: spawnProvider(deps.store.getRepoConfig(input.repoPath), input.agentProvider),
    },
    createdAt: Date.now(),
    reason,
  });
  bindHeldCodexAccount(deps, id, input);
  deps.events.emit("held:changed", { count: deps.store.countHeldTasks() });
  return { id, repoPath: input.repoPath, number, reason };
}

/** Up Next's hold gates — room for a queued start, usage, then memory pressure: the held item, or null to start now. */
async function holdUpNextIfDue(
  deps: AppDeps,
  input: StandardCreateInput,
): Promise<ReturnType<typeof holdUpNextIssue> | null> {
  if (queuedMustWait(input, deps)) return holdUpNextIssue(deps, input, "queued");
  if (await usageHoldApplies(input, deps)) return holdUpNextIssue(deps, input, "usage");
  const pressureId = await startHeldByPressure(input, deps);
  return pressureId ? holdUpNextIssue(deps, input, "memory", pressureId) : null;
}

/** #3245: route a create whose linked issue names another `Target repo:` to that registered repo,
 *  on its default branch. The issue — and its claim — stays in `value.repoPath`'s tracker. A
 *  Response refuses the create: the marker names no registered repo. */
async function routeIssueCreate<T extends StandardCreateInput>(
  value: T,
  deps: Pick<AppDeps, "resolveForge">,
): Promise<T | Response> {
  const slug = value.issueRepoPath ? null : parseTargetRepo(value.issueRef?.body);
  if (!slug) return value;
  const resolveForge = (p: string) => deps.resolveForge?.(p) ?? null;
  const target = resolveTargetRepo(slug, value.repoPath, {
    listRepoPaths: () => listRepos(config.repoRoot).map((r) => r.path),
    resolveForge,
  });
  if (target.kind === "self") return value;
  if (target.kind === "unregistered") {
    return json(
      {
        error: `issue #${value.issueRef?.number} targets ${slug}, which is not a registered repo — clone it into the repo root to start it there`,
        code: "target_repo_unregistered",
      },
      422,
    );
  }
  const repoPath = safeRepoDir(target.repoPath, config.repoRoot) ?? target.repoPath;
  const baseBranch = (await resolveForge(repoPath)?.defaultBranch()) ?? value.baseBranch;
  return { ...value, repoPath, baseBranch, issueRepoPath: value.repoPath };
}

interface UpNextStartError {
  number: number;
  error: string;
  /** Set when the issue was skipped, not failed: a live session (`desig`) already works on it. */
  code?: "already_in_progress";
  desig?: string;
}

/** The skip for an issue a live session already works on, or null to start it. */
function workedIssueError(
  deps: AppDeps,
  it: UpNextStartItem,
  slug: string | null,
): UpNextStartError | null {
  const { number } = it.issueRef;
  const issue = { repoPath: it.dir, number };
  const busy = deps.store.list().find((s) => sessionWorksIssue(s, issue, slug));
  if (!busy) return null;
  return {
    number,
    error: `${busy.desig} already works on this issue`,
    code: "already_in_progress",
    desig: busy.desig,
  };
}

/** 201 when anything started, 200 when the rest was held or skipped as already in progress, 502
 *  when every item failed. */
function upNextStartStatus(created: number, held: number, errors: UpNextStartError[]): number {
  if (created > 0) return 201;
  return held > 0 || errors.some((e) => e.code === "already_in_progress") ? 200 : 502;
}

async function handleUpNextStart(req: Request, deps: AppDeps): Promise<Response> {
  const b = firstRunBlock();
  if (b) return b;
  const payload = parseUpNextStartPayload(await readJsonBody(req));
  if (payload instanceof Response) return payload;
  const { items, choice, queue } = payload;
  const queued = queue ? { queue } : {};

  const created: Session[] = [];
  const held: {
    id: string;
    repoPath: string;
    number: number;
    reason: HeldReason;
    reused?: boolean;
  }[] = [];
  const errors: UpNextStartError[] = [];
  const claims: Promise<void>[] = [];
  const startedRefs: { repoPath: string; issueNumber: number }[] = [];
  // Strictly serial — concurrent `git worktree add` on the same repo would contend.
  await startSerially(items, async (it) => {
    const forge = deps.resolveForge?.(it.dir) ?? null;
    if (!forge) {
      errors.push({ number: it.issueRef.number, error: "no forge for repo" });
      return;
    }
    // #4697: the list may be older than the session (or that session holds no claim).
    const busy = workedIssueError(deps, it, forge.slug);
    if (busy) {
      errors.push(busy);
      return;
    }
    try {
      const loaded =
        it.issueRef.body === undefined
          ? await loadUpNextBody(forge, it.issueRef.number)
          : { body: it.issueRef.body };
      if ("error" in loaded) {
        errors.push({ number: it.issueRef.number, error: loaded.error });
        return;
      }
      const issueRef = { ...it.issueRef, body: loaded.body };
      // Base + prompt = the drain auto-prompt for a plain issue (issue title on the default
      // branch, via the same issueSpawnPrompt guard). Manual epic-child starts also base on
      // default here; integration-branch orchestration stays the auto epic-runner's job
      // (documented v1 scoping, #1169).
      const base = await forge.defaultBranch();
      const rc = deps.store.getRepoConfig(it.dir);
      const provider = spawnProvider(rc, choice?.agentProvider);
      const draft: StandardCreateInput = {
        repoPath: it.dir,
        baseBranch: base,
        prompt: issueSpawnPrompt(it.issueRef.number, it.issueRef.title),
        // Operator default model (repo override wins; "auto"/"inherit" → no --model flag).
        // The Fable promo is client-only and never applied here, matching drain spawns.
        agentProvider: choice?.agentProvider,
        model:
          choice && "model" in choice
            ? (choice.model ?? null)
            : drainSpawnModel(
                resolveProviderDefaultModelSetting(
                  rc.defaultModel,
                  provider,
                  config.defaultModel,
                  config.defaultCodexModel,
                ),
              ),
        effort:
          choice && "effort" in choice
            ? choice.effort
            : drainSpawnEffort(
                resolveProviderDefaultEffortSetting(rc.defaultEffort, provider, config),
              ),
        images: [],
        auto: false,
        issueRef,
        ...queued,
      };
      const input = await routeIssueCreate(draft, deps);
      if (input instanceof Response) {
        errors.push({ number: it.issueRef.number, error: "target repo not registered" });
        return;
      }
      const heldItem = await holdUpNextIfDue(deps, input);
      if (heldItem) {
        held.push(heldItem);
        claims.push(claimLinkedIssue(forge, it.issueRef.number, { repoPath: it.dir, via: "held" }));
        startedRefs.push({ repoPath: it.dir, issueNumber: it.issueRef.number });
        return;
      }
      const s = await deps.service.create(input);
      created.push(s);
      deps.events.emit("session:new", s);
      // Stamp the drain claim so the board reflects it's being worked (mirrors New Task).
      // Keep the handle so the post-start recompute can wait for the label write to land
      // before re-reading issues — an immediate refresh re-surfaces the just-started item.
      claims.push(
        claimLinkedIssue(forge, it.issueRef.number, {
          repoPath: it.dir,
          via: "bulk-start",
          desig: s.desig,
        }),
      );
      startedRefs.push({ repoPath: it.dir, issueNumber: it.issueRef.number });
    } catch (e) {
      errors.push({
        number: it.issueRef.number,
        error: e instanceof Error ? e.message : "create failed",
      });
    }
  });

  // Drop the just-started items from the lens promptly. Backgrounded (never blocks this
  // response, which already paid for the serial worktree creates): wait for the claim label
  // writes to return — behind a timeout guard so a hung `gh` can't stall it — then
  // verify-and-retry recompute until the items clear (handles read-after-write lag).
  if (deps.upNext && startedRefs.length > 0) {
    const up = deps.upNext;
    void (async () => {
      await withTimeout(Promise.allSettled(claims), CLAIM_SETTLE_TIMEOUT_MS, () => undefined);
      await up.recomputeUntilCleared(startedRefs);
    })().catch((err) => console.warn("[up-next] post-start:", err));
  }
  return json({ created, held, errors }, upNextStartStatus(created.length, held.length, errors));
}

async function handleDrainClaimResolve({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "POST" &&
    parts[0] === "api" &&
    parts[1] === "drain" &&
    parts[2] === "claims" &&
    parts[3] === "resolve" &&
    !parts[4]
  ))
    return null;
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  const dir =
    typeof body.repoPath === "string" ? safeRepoDir(body.repoPath, config.repoRoot) : null;
  if (
    !dir ||
    !Number.isSafeInteger(body.issueNumber) ||
    (body.issueNumber as number) <= 0 ||
    !["release", "close"].includes(body.action as string) ||
    body.confirmUnknownOwnership !== true
  )
    return json({ error: "invalid claim resolution or missing ownership confirmation" }, 400);
  if (!deps.drain?.resolveClaim) return json({ error: "drain unavailable" }, 503);
  const result = await deps.drain.resolveClaim(
    dir,
    body.issueNumber as number,
    body.action as "release" | "close",
  );
  if (!result.ok)
    return json(
      { error: result.error },
      result.error === "changed" ? 409 : result.error === "unsupported" ? 501 : 502,
    );
  return json(result);
}

async function handleDrain({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "GET" && parts[0] === "api" && parts[1] === "drain")) return null;
  // GET /api/drain/queue?repo= — the backlog issues behind a repo's `queued` count
  if (parts[2] === "queue") {
    const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
    if (!dir) return json({ error: "invalid repo" }, 400);
    return json((await deps.drain?.queue(dir)) ?? []);
  }
  // GET /api/drain — a status per drain-enabled repo
  if (!parts[2]) return json((await deps.drain?.snapshot()) ?? []);
  return null;
}

// GET /api/automerge — a status per auto-merge-enabled repo (client bootstrap).
async function handleAutoMerge({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "GET" && parts[0] === "api" && parts[1] === "automerge" && !parts[2])) {
    return null;
  }
  return json((await deps.autoMerge?.snapshot()) ?? []);
}

// maxAuto: finite integer ≥ 1; clamp > 20 to 20
function parseMaxAuto(v: unknown): number | { error: string } {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 1 || !Number.isInteger(v)) {
    return { error: "maxAuto must be an integer >= 1" };
  }
  return Math.min(v, 20);
}

// autoLabel: non-empty string after trim
function parseAutoLabel(v: unknown): string | { error: string } {
  if (typeof v !== "string" || v.trim() === "") {
    return { error: "autoLabel must be a non-empty string" };
  }
  return v.trim();
}

function parsePriorityLabels(v: unknown): string[] | { error: string } {
  if (!Array.isArray(v) || v.some((label) => typeof label !== "string" || !label.trim())) {
    return { error: "priorityLabels must be an array of non-empty strings" };
  }
  return [...new Set(v.map((label: string) => label.trim()))];
}

// usageCeilingPct: finite number; clamp to [0, 100], floor
function parseUsageCeiling(v: unknown): number | { error: string } {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    return { error: "usageCeilingPct must be a number" };
  }
  return Math.floor(Math.min(100, Math.max(0, v)));
}

// signoffAuthority: one of the three valid enum values
const SIGNOFF_AUTHORITY_VALUES = ["human", "critic", "either"] as const;
function parseSignoffAuthority(v: unknown): "human" | "critic" | "either" | { error: string } {
  if (!SIGNOFF_AUTHORITY_VALUES.includes(v as (typeof SIGNOFF_AUTHORITY_VALUES)[number])) {
    return { error: `signoffAuthority must be one of: ${SIGNOFF_AUTHORITY_VALUES.join(", ")}` };
  }
  return v as "human" | "critic" | "either";
}

// repoMode: "forge" | "lightweight"
const REPO_MODE_VALUES = ["forge", "lightweight"] as const;
function parseRepoMode(v: unknown): "forge" | "lightweight" | { error: string } {
  if (!REPO_MODE_VALUES.includes(v as (typeof REPO_MODE_VALUES)[number])) {
    return { error: `repoMode must be one of: ${REPO_MODE_VALUES.join(", ")}` };
  }
  return v as "forge" | "lightweight";
}

// sandboxProfile: one of the three valid profile values, or "inherit" (= the global default, #2100)
function parseSandboxProfile(v: unknown): RepoSandboxSetting | { error: string } {
  if (!isRepoSandboxSetting(v)) {
    return { error: `sandboxProfile must be one of: ${SANDBOX_PROFILES.join(", ")}, inherit` };
  }
  return v;
}

// agentProvider (#3441): the repo's coding CLI ("inherit" | <AgentProvider>)
function parseRepoAgentProvider(v: unknown): RepoAgentProviderSetting | { error: string } {
  const r = normalizeRepoAgentProviderSetting(v);
  if (r === null)
    return { error: `agentProvider must be one of: inherit, ${AGENT_PROVIDERS.join(", ")}` };
  return r;
}

// defaultModel: a per-repo override SETTING ("inherit" | "auto" | "default" | <model alias>)
function parseRepoDefaultModel(v: unknown): string | { error: string } {
  const r = normalizeRepoDefaultModelSetting(v);
  if (r === null)
    return { error: "defaultModel must be one of: inherit, auto, default, or a model alias" };
  return r;
}

// defaultEffort: a per-repo override SETTING ("inherit" | "default" | <effort tier>)
function parseRepoDefaultEffort(v: unknown): string | { error: string } {
  const r = normalizeRepoDefaultEffortSetting(v);
  if (r === null)
    return {
      error: `defaultEffort must be one of: inherit, default, ${EFFORTS.join(", ")}`,
    };
  return r;
}

// defaultExecutionEffort (#3434): same per-repo space as defaultEffort; "default" = no switch at Go.
function parseRepoDefaultExecutionEffort(v: unknown): string | { error: string } {
  const r = normalizeRepoDefaultEffortSetting(v);
  if (r === null)
    return {
      error: `defaultExecutionEffort must be one of: inherit, default, ${EFFORTS.join(", ")}`,
    };
  return r;
}

function parsePreviewOpenMode(v: unknown): "ask" | "inline" | "tab" | { error: string } {
  if (v === "ask" || v === "inline" || v === "tab") return v;
  return { error: "previewOpenMode must be one of: ask, inline, tab" };
}

// the optional boolean fields of a repo-config patch body
const REPO_CFG_BOOL_FIELDS = [
  "criticEnabled",
  "criticAllPrs",
  "criticSmellLensEnabled",
  "claudeReviewSkipsCritic",
  "autoAddressEnabled",
  "autopilotEnabled",
  "planGateEnabled",
  "autoDrainEnabled",
  "autoMergeEnabled",
  "buildQueueEnabled",
  "draftMode",
  "manualStepsIssueEnabled",
  "preWarmEpicLandingCi",
  "epicClaimAutoRelease",
  "claudeShipStewardDefer",
  "mergeWithoutCi",
  "epicStacksEnabled",
  "labelDrainAlongsideEpics",
  "sharedBrowserEnabled",
  "claudeAiConnectorsEnabled",
  "androidSdkEnabled",
  "hidden",
  "pinned",
  "reviewFeedbackResolve",
  "postgresBypassRls",
  "protectedPathsEnabled",
] as const;

type RepoCfgBody = {
  criticEnabled?: unknown;
  criticAllPrs?: unknown;
  criticSmellLensEnabled?: unknown;
  claudeReviewSkipsCritic?: unknown;
  autoAddressEnabled?: unknown;
  autopilotEnabled?: unknown;
  planGateEnabled?: unknown;
  autoDrainEnabled?: unknown;
  autoMergeEnabled?: unknown;
  buildQueueEnabled?: unknown;
  draftMode?: unknown;
  manualStepsIssueEnabled?: unknown;
  preWarmEpicLandingCi?: unknown;
  epicClaimAutoRelease?: unknown;
  claudeShipStewardDefer?: unknown;
  mergeWithoutCi?: unknown;
  epicStacksEnabled?: unknown;
  labelDrainAlongsideEpics?: unknown;
  sharedBrowserEnabled?: unknown;
  claudeAiConnectorsEnabled?: unknown;
  androidSdkEnabled?: unknown;
  hidden?: unknown;
  pinned?: unknown;
  signoffAuthority?: unknown;
  sandboxProfile?: unknown;
  agentProvider?: unknown;
  defaultModel?: unknown;
  defaultEffort?: unknown;
  defaultExecutionEffort?: unknown;
  egressExtraHosts?: unknown;
  sharedRepos?: unknown;
  egressIncludeStandard?: unknown;
  browserAllowedHosts?: unknown;
  pluginAllowlist?: unknown;
  skillAllowlist?: unknown;
  maxAuto?: unknown;
  autoLabel?: unknown;
  priorityLabels?: unknown;
  usageCeilingPct?: unknown;
  repoMode?: unknown;
  previewStartScript?: unknown;
  previewStartCommand?: unknown;
  checkCommand?: unknown;
  protectedPathsEnabled?: unknown;
  protectedPaths?: unknown;
  previewOpenMode?: unknown;
  defaultTaskInstanceId?: unknown;
  reviewFeedbackMode?: unknown;
  reviewFeedbackBots?: unknown;
  reviewFeedbackResolve?: unknown;
  postgresMode?: unknown;
  postgresBypassRls?: unknown;
  automationConfirmed?: unknown;
  leitrechner?: unknown;
};

// true when any present boolean field is not actually a boolean
function hasBadBoolField(body: RepoCfgBody): boolean {
  return REPO_CFG_BOOL_FIELDS.some((k) => {
    const v = body[k];
    return v !== undefined && typeof v !== "boolean";
  });
}

type RepoCfgScalars = {
  leitrechner?: string | null;
  maxAuto?: number;
  autoLabel?: string;
  priorityLabels?: string[];
  usageCeilingPct?: number;
  signoffAuthority?: "human" | "critic" | "either";
  sandboxProfile?: RepoSandboxSetting;
  agentProvider?: RepoAgentProviderSetting;
  defaultModel?: string;
  defaultEffort?: string;
  defaultExecutionEffort?: string;
  egressExtraHosts?: string[];
  sharedRepos?: string[];
  egressIncludeStandard?: EgressIncludeStandard;
  browserAllowedHosts?: string[];
  pluginAllowlist?: string[] | null;
  skillAllowlist?: string[] | null;
  repoMode?: "forge" | "lightweight";
  previewStartScript?: string | null;
  previewStartCommand?: string | null;
  checkCommand?: string | null;
  protectedPaths?: string[] | null;
  previewOpenMode?: "ask" | "inline" | "tab";
  defaultTaskInstanceId?: string | null;
  reviewFeedbackMode?: ReviewFeedbackMode;
  reviewFeedbackBots?: string[];
  postgresMode?: PostgresMode;
};

/** Adapt validateEgressExtraHosts (a Field result) to the scalar-parser contract:
 *  return the validated host array, or a { error } object the loop turns into a 400. */
function parseRepoEgressExtraHosts(v: unknown): unknown {
  const r = validateEgressExtraHosts(v);
  return r.ok ? r.value : { error: r.error };
}

function parseRepoSharedRepos(v: unknown): unknown {
  const r = validateSharedRepos(v);
  return r.ok ? r.value : { error: r.error };
}

function parseRepoEgressIncludeStandard(v: unknown): unknown {
  if (isEgressIncludeStandard(v)) return v;
  return {
    error: `egressIncludeStandard must be one of: ${EGRESS_INCLUDE_STANDARD_VALUES.join(", ")}`,
  };
}

function parseRepoBrowserAllowedHosts(v: unknown): unknown {
  const r = validateBrowserAllowedHosts(v);
  return r.ok ? r.value : { error: r.error };
}

function parseRepoPluginAllowlist(v: unknown): unknown {
  const r = validateNameAllowlist("pluginAllowlist", v);
  return r.ok ? r.value : { error: r.error };
}

function parseRepoSkillAllowlist(v: unknown): unknown {
  const r = validateNameAllowlist("skillAllowlist", v);
  return r.ok ? r.value : { error: r.error };
}

/** Longest stop-gate check command (#4583) a repo may store. */
const CHECK_COMMAND_MAX = 2000;

/** The stop-gate `checkCommand` (#4583): trimmed, empty → null (falls back to scripts/check.sh). */
function parseCheckCommand(v: unknown): string | null | { error: string } {
  const out = parseNullableString(v);
  if (typeof out === "string" && (out.length > CHECK_COMMAND_MAX || out.includes("\0")))
    return { error: `checkCommand must be at most ${CHECK_COMMAND_MAX} characters` };
  return out;
}

/** #4587: the protected-path globs — null resets to the default list; entries trimmed, deduped. */
function parseProtectedPaths(v: unknown): string[] | null | { error: string } {
  if (v === null) return null;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string"))
    return { error: "protectedPaths must be an array of strings or null" };
  const out = [...new Set(v.map((x: string) => x.trim()))];
  if (out.length > PROTECTED_PATHS_MAX)
    return { error: `protectedPaths takes at most ${PROTECTED_PATHS_MAX} entries` };
  const bad = out.map(protectedPathError).find((e) => e !== null);
  return bad ? { error: bad } : out;
}

function parseNullableString(v: unknown): string | null | { error: string } {
  if (v === null) return null;
  if (typeof v !== "string") return { error: "field must be a string or null" };
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Each non-boolean field paired with its validator. A validator returns the
// validated value, or a { error } object that becomes a 400 Response.
const REPO_CFG_SCALAR_PARSERS: readonly [keyof RepoCfgScalars, (v: unknown) => unknown][] = [
  [
    "leitrechner",
    (v) => (isLeitrechner(v) ? v : { error: "leitrechner must be an instance UUID or null" }),
  ],
  ["maxAuto", parseMaxAuto],
  ["autoLabel", parseAutoLabel],
  ["priorityLabels", parsePriorityLabels],
  ["usageCeilingPct", parseUsageCeiling],
  ["signoffAuthority", parseSignoffAuthority],
  ["sandboxProfile", parseSandboxProfile],
  ["agentProvider", parseRepoAgentProvider],
  ["defaultModel", parseRepoDefaultModel],
  ["defaultEffort", parseRepoDefaultEffort],
  ["defaultExecutionEffort", parseRepoDefaultExecutionEffort],
  ["egressExtraHosts", parseRepoEgressExtraHosts],
  ["sharedRepos", parseRepoSharedRepos],
  ["egressIncludeStandard", parseRepoEgressIncludeStandard],
  ["browserAllowedHosts", parseRepoBrowserAllowedHosts],
  ["pluginAllowlist", parseRepoPluginAllowlist],
  ["skillAllowlist", parseRepoSkillAllowlist],
  ["repoMode", parseRepoMode],
  ["previewStartScript", parseNullableString],
  ["previewStartCommand", parseNullableString],
  ["checkCommand", parseCheckCommand],
  ["protectedPaths", parseProtectedPaths],
  ["previewOpenMode", parsePreviewOpenMode],
  [
    "defaultTaskInstanceId",
    (v) =>
      isLeitrechner(v) ? v : { error: "defaultTaskInstanceId must be an instance UUID or null" },
  ],
  ["reviewFeedbackMode", parseReviewFeedbackMode],
  ["reviewFeedbackBots", parseReviewFeedbackBots],
  [
    "postgresMode",
    (v) =>
      isPostgresMode(v)
        ? v
        : { error: `postgresMode must be one of: ${POSTGRES_MODES.join(", ")}` },
  ],
];

/** Validate the non-boolean (scalar/enum) repo-config fields, or the 400 Response to
 *  send. Each present field must pass its validator; absent fields are skipped. */
function parseRepoCfgScalars(body: RepoCfgBody): RepoCfgScalars | Response {
  const out: Record<string, unknown> = {};
  for (const [field, parse] of REPO_CFG_SCALAR_PARSERS) {
    const raw = body[field];
    if (raw === undefined) continue;
    const r = parse(raw);
    if (r !== null && typeof r === "object" && "error" in r) return json(r, 400);
    out[field] = r;
  }
  return out as RepoCfgScalars;
}

async function parseRepoConfigPatch(req: Request): Promise<
  | {
      leitrechner?: string | null;
      criticEnabled?: boolean;
      criticAllPrs?: boolean;
      criticSmellLensEnabled?: boolean;
      claudeReviewSkipsCritic?: boolean;
      autoAddressEnabled?: boolean;
      autopilotEnabled?: boolean;
      planGateEnabled?: boolean;
      autoDrainEnabled?: boolean;
      autoMergeEnabled?: boolean;
      buildQueueEnabled?: boolean;
      draftMode?: boolean;
      manualStepsIssueEnabled?: boolean;
      preWarmEpicLandingCi?: boolean;
      epicClaimAutoRelease?: boolean;
      claudeShipStewardDefer?: boolean;
      mergeWithoutCi?: boolean;
      epicStacksEnabled?: boolean;
      labelDrainAlongsideEpics?: boolean;
      sharedBrowserEnabled?: boolean;
      claudeAiConnectorsEnabled?: boolean;
      androidSdkEnabled?: boolean;
      hidden?: boolean;
      pinned?: boolean;
      signoffAuthority?: "human" | "critic" | "either";
      sandboxProfile?: RepoSandboxSetting;
      agentProvider?: RepoAgentProviderSetting;
      defaultModel?: string;
      defaultEffort?: string;
      defaultExecutionEffort?: string;
      egressExtraHosts?: string[];
      sharedRepos?: string[];
      egressIncludeStandard?: EgressIncludeStandard;
      browserAllowedHosts?: string[];
      pluginAllowlist?: string[] | null;
      skillAllowlist?: string[] | null;
      maxAuto?: number;
      autoLabel?: string;
      priorityLabels?: string[];
      usageCeilingPct?: number;
      repoMode?: "forge" | "lightweight";
      previewStartScript?: string | null;
      previewStartCommand?: string | null;
      checkCommand?: string | null;
      protectedPathsEnabled?: boolean;
      protectedPaths?: string[] | null;
      previewOpenMode?: "ask" | "inline" | "tab";
      defaultTaskInstanceId?: string | null;
      reviewFeedbackMode?: ReviewFeedbackMode;
      reviewFeedbackBots?: string[];
      reviewFeedbackResolve?: boolean;
      postgresMode?: PostgresMode;
      postgresBypassRls?: boolean;
      automationConfirmed?: boolean;
    }
  | Response
> {
  const body = (await readJsonBody(req)) as RepoCfgBody | null;
  if (!body || hasBadBoolField(body)) {
    return json(
      {
        error:
          "boolean fields (criticEnabled/autoAddressEnabled/autopilotEnabled/autoDrainEnabled/autoMergeEnabled/buildQueueEnabled/draftMode/sharedBrowserEnabled/hidden/pinned) must be booleans",
      },
      400,
    );
  }
  if (body.automationConfirmed !== undefined && typeof body.automationConfirmed !== "boolean")
    return json({ error: "automationConfirmed must be a boolean" }, 400);
  const scalars = parseRepoCfgScalars(body);
  if (scalars instanceof Response) return scalars;
  const {
    leitrechner,
    maxAuto,
    autoLabel,
    priorityLabels,
    usageCeilingPct,
    signoffAuthority,
    sandboxProfile,
    agentProvider,
    defaultModel,
    defaultEffort,
    defaultExecutionEffort,
    egressExtraHosts,
    sharedRepos,
    egressIncludeStandard,
    browserAllowedHosts,
    pluginAllowlist,
    skillAllowlist,
    repoMode,
    previewStartScript,
    previewStartCommand,
    checkCommand,
    protectedPaths,
    previewOpenMode,
    defaultTaskInstanceId,
    reviewFeedbackMode,
    reviewFeedbackBots,
    postgresMode,
  } = scalars;
  const present =
    REPO_CFG_BOOL_FIELDS.some((k) => body[k] !== undefined) ||
    Object.values(scalars).some((v) => v !== undefined) ||
    body.automationConfirmed !== undefined ||
    body.leitrechner !== undefined;
  if (!present) {
    return json(
      {
        error:
          "body must set at least one of: criticEnabled, autoAddressEnabled, autopilotEnabled, autoDrainEnabled, autoMergeEnabled, buildQueueEnabled, draftMode, sharedBrowserEnabled, claudeAiConnectorsEnabled, androidSdkEnabled, hidden, pinned, signoffAuthority, sandboxProfile, agentProvider, defaultModel, defaultEffort, defaultExecutionEffort, egressExtraHosts, sharedRepos, egressIncludeStandard, browserAllowedHosts, pluginAllowlist, skillAllowlist, maxAuto, autoLabel, priorityLabels, usageCeilingPct, repoMode, previewStartScript, previewStartCommand, checkCommand, protectedPathsEnabled, protectedPaths, previewOpenMode, defaultTaskInstanceId, reviewFeedbackMode, reviewFeedbackBots, reviewFeedbackResolve, postgresMode, postgresBypassRls, automationConfirmed, leitrechner",
      },
      400,
    );
  }
  return {
    leitrechner,
    criticEnabled: body.criticEnabled as boolean | undefined,
    criticAllPrs: body.criticAllPrs as boolean | undefined,
    criticSmellLensEnabled: body.criticSmellLensEnabled as boolean | undefined,
    claudeReviewSkipsCritic: body.claudeReviewSkipsCritic as boolean | undefined,
    autoAddressEnabled: body.autoAddressEnabled as boolean | undefined,
    autopilotEnabled: body.autopilotEnabled as boolean | undefined,
    planGateEnabled: body.planGateEnabled as boolean | undefined,
    autoDrainEnabled: body.autoDrainEnabled as boolean | undefined,
    autoMergeEnabled: body.autoMergeEnabled as boolean | undefined,
    buildQueueEnabled: body.buildQueueEnabled as boolean | undefined,
    draftMode: body.draftMode as boolean | undefined,
    manualStepsIssueEnabled: body.manualStepsIssueEnabled as boolean | undefined,
    preWarmEpicLandingCi: body.preWarmEpicLandingCi as boolean | undefined,
    epicClaimAutoRelease: body.epicClaimAutoRelease as boolean | undefined,
    claudeShipStewardDefer: body.claudeShipStewardDefer as boolean | undefined,
    mergeWithoutCi: body.mergeWithoutCi as boolean | undefined,
    epicStacksEnabled: body.epicStacksEnabled as boolean | undefined,
    labelDrainAlongsideEpics: body.labelDrainAlongsideEpics as boolean | undefined,
    sharedBrowserEnabled: body.sharedBrowserEnabled as boolean | undefined,
    claudeAiConnectorsEnabled: body.claudeAiConnectorsEnabled as boolean | undefined,
    androidSdkEnabled: body.androidSdkEnabled as boolean | undefined,
    hidden: body.hidden as boolean | undefined,
    pinned: body.pinned as boolean | undefined,
    signoffAuthority,
    sandboxProfile,
    agentProvider,
    defaultModel,
    defaultEffort,
    defaultExecutionEffort,
    egressExtraHosts,
    sharedRepos,
    egressIncludeStandard,
    browserAllowedHosts,
    pluginAllowlist,
    skillAllowlist,
    maxAuto,
    autoLabel,
    priorityLabels,
    usageCeilingPct,
    repoMode,
    previewStartScript,
    previewStartCommand,
    checkCommand,
    protectedPathsEnabled: body.protectedPathsEnabled as boolean | undefined,
    protectedPaths,
    previewOpenMode,
    defaultTaskInstanceId,
    reviewFeedbackMode,
    reviewFeedbackBots,
    reviewFeedbackResolve: body.reviewFeedbackResolve as boolean | undefined,
    postgresMode,
    postgresBypassRls: body.postgresBypassRls as boolean | undefined,
    automationConfirmed: body.automationConfirmed as boolean | undefined,
  };
}

/** {@link parseRepoConfigPatch}, plus the account gate on a repo default model (a 422 Response). */
async function parseGatedRepoConfigPatch(
  req: Request,
  deps: Ctx["deps"],
): ReturnType<typeof parseRepoConfigPatch> {
  const patch = await parseRepoConfigPatch(req);
  if (patch instanceof Response) return patch;
  if (patch.defaultTaskInstanceId) {
    const machine = remoteInstances(deps).get(patch.defaultTaskInstanceId);
    if (!machine || (machine.info && !machine.released))
      return json({ error: "defaultTaskInstanceId must name a configured task machine" }, 400);
  }
  if (patch.defaultModel === undefined) return patch;
  return modelSettingUnavailable(patch.defaultModel, deps) ?? patch;
}

/** Merge a validated patch onto the current repo config, returning the new full config.
 *  Patch fields are only ever undefined (absent) or a valid value, so every defined
 *  field overrides and absent fields keep the current value. */
async function handleRepoConfig(ctx: Ctx): Promise<Response | null> {
  const { req, parts, url, deps } = ctx;
  if (!(parts[0] === "api" && parts[1] === "repo-config" && !parts[2])) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (req.method === "GET") {
    await reconcileRepoConfig(deps, dir);
    return json(withNoPrCi(deps, dir, repoConfigSvc(deps).read(dir)));
  }
  if (req.method !== "PUT") return null;
  return putLocalRepoConfig(ctx, dir);
}

/** PUT body cap for `/api/repo-secrets`: the largest value JSON-escaped (≤6 bytes per byte as
 *  `\uXXXX`) plus room for the name and framing. */
const REPO_SECRET_MAX_BODY_BYTES = MAX_SECRET_VALUE_BYTES * 6 + 1024;

/** `/api/repo-secrets?repo=` (#4122): the operator's per-repo task-agent secrets. GET lists names +
 *  timestamps (never values), PUT `{ name, value }` sets one, DELETE `&name=` removes one.
 *  Operator-only and machine-local: refused for the agent ingress and repo-scoped tokens. */
async function handleRepoSecrets(ctx: Ctx): Promise<Response | null> {
  const { req, parts, url, deps } = ctx;
  if (!(parts[0] === "api" && parts[1] === "repo-secrets" && !parts[2])) return null;
  if (!["GET", "PUT", "DELETE"].includes(req.method)) return null;
  const target = repoSecretsTarget(ctx);
  if (target instanceof Response) return target;
  const { store, dir } = target;
  try {
    if (req.method === "GET") return listRepoSecrets(deps, store, dir);
    if (req.method === "PUT") return await putRepoSecret(req, store, dir);
    return await deleteRepoSecret(store, dir, url.searchParams.get("name") ?? "");
  } catch (e) {
    return agentSecretErrorResponse(e);
  }
}

/** The operator-only guard + repo/store resolution shared by every `/api/repo-secrets` verb. */
function repoSecretsTarget({
  url,
  deps,
  token,
  agentIngress,
}: Ctx): { store: AgentSecretStore; dir: string } | Response {
  if (agentIngress || (token && token.repoPaths !== null))
    return json({ error: "insufficient_scope" }, 403);
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const store = deps.agentSecrets;
  if (!store) return json({ error: "agent secrets unavailable" }, 503);
  return { store, dir };
}

/** A store refusal as `{ error: code }`: validation 400, unavailable 503, store failure 500. */
function agentSecretErrorResponse(e: unknown): Response {
  if (!(e instanceof AgentSecretError)) throw e;
  const status = e.code === "store-error" ? 500 : e.code === "unavailable" ? 503 : 400;
  return json({ error: e.code }, status);
}

async function deleteRepoSecret(
  store: AgentSecretStore,
  dir: string,
  name: string,
): Promise<Response> {
  const invalid = validateSecretName(name);
  if (invalid) return json({ error: invalid }, 400);
  return json({ deleted: await store.delete(dir, name) });
}

function listRepoSecrets(deps: AppDeps, store: AgentSecretStore, dir: string): Response {
  const injected = deps.store.agentSecretLastInjected(dir);
  const secrets = store.list(dir).map(({ name, updatedAt }) => ({
    name,
    updatedAt,
    lastInjectedAt: Object.hasOwn(injected, name) ? injected[name]! : null,
  }));
  return json({ secrets });
}

async function putRepoSecret(
  req: Request,
  store: AgentSecretStore,
  dir: string,
): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const text = await readCappedText(req, REPO_SECRET_MAX_BODY_BYTES);
  if (text === null) return json({ error: "invalid-value" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!isRecord(body) || typeof body.name !== "string" || typeof body.value !== "string")
    return json({ error: "body must be { name: string, value: string }" }, 400);
  return json(await store.set(dir, body.name, body.value));
}

async function parseRepoLeader(req: Request): Promise<{ leitrechner?: string | null } | Response> {
  const raw: unknown = await readJsonBody(req.clone());
  if (!isRecord(raw) || raw.leitrechner === undefined) return {};
  if (!isLeitrechner(raw.leitrechner)) return json({ error: "invalid leitrechner" }, 400);
  return { leitrechner: raw.leitrechner };
}

/** Why `next` can't become `dir`'s shared repos, or null: only the operator (never a token bound to
 *  some repos) may open another repo to its sessions, and the GitHub App must reach every repo that
 *  is new to the list. A transient GitHub failure doesn't block the save; the sync retries. */
async function sharedReposRefusal(
  { deps, token }: Pick<Ctx, "deps" | "token">,
  dir: string,
  next: string[] | undefined,
): Promise<Response | null> {
  if (next === undefined) return null;
  if (token && token.repoPaths !== null) return json({ error: "insufficient_scope" }, 403);
  const current = deps.store.getLocalRepoConfig(dir).sharedRepos ?? [];
  const added = next.filter((repo) => !current.some((c) => sameRepo(c, repo)));
  const unreachable = await Promise.all(
    added.map(async (repo) => {
      try {
        await deps.checkSharedRepo?.(repo);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof GithubAppConfigError) return message;
        console.warn(`[shared-repos] could not check ${repo}: ${message}`);
      }
      return null;
    }),
  );
  const error = unreachable.find((message) => message !== null);
  return error ? json({ error, code: "repo-unreachable" }, 400) : null;
}

/** Why a valid patch still can't be saved for `dir` (paths and repos it names), or null. */
async function repoConfigPatchRefusal(
  ctx: Pick<Ctx, "deps" | "token">,
  dir: string,
  { previewStartScript, sharedRepos }: Pick<RepoCfgScalars, "previewStartScript" | "sharedRepos">,
): Promise<Response | null> {
  if (
    previewStartScript != null &&
    previewStartScript !== (await resolvePreviewStartScriptPath(dir))
  )
    return json({ error: "previewStartScript must use the canonical repo-local path" }, 400);
  return sharedReposRefusal(ctx, dir, sharedRepos);
}

async function putLocalRepoConfig({ req, url, deps, token }: Ctx, dir: string): Promise<Response> {
  const leader = await parseRepoLeader(req);
  if (leader instanceof Response) return leader;
  const patch = await parseGatedRepoConfigPatch(req, deps);
  if (patch instanceof Response) return patch;
  // Load-bearing destructure: the automationConfirmed metadata is applied separately
  // by the service, never merged into the RepoConfig row.
  const { automationConfirmed, ...cfgPatch } = patch;
  const refused = await repoConfigPatchRefusal({ deps, token }, dir, cfgPatch);
  if (refused) return refused;
  const beforeAllowlist = repoEgressAllowlist(deps.store, dir);
  const r = await repoConfigSvc(deps).patch(dir, cfgPatch, {
    automationConfirmed,
    ...leader,
    defaultAgentProvider: config.defaultAgentProvider,
  });
  if (!r.ok) return json({ error: r.error, code: r.code }, r.code ? 502 : 400);
  const before = r.previousLocal;
  // Turning the Shared Browser off revokes it now: stop the repo's Chromium, which closes every
  // attached agent socket. Later attaches are refused by the broker's opt-in check.
  if (before.sharedBrowserEnabled && !r.config.sharedBrowserEnabled) deps.sharedBrowser?.stop(dir);
  kickEgressReapply(deps, dir, beforeAllowlist, repoEgressAllowlist(deps.store, dir));
  if (cfgPatch.sharedRepos !== undefined) kickSharedReposResync(deps, dir);
  const connectorRestart =
    before.claudeAiConnectorsEnabled === r.config.claudeAiConnectorsEnabled
      ? undefined
      : kickConnectorRestart(deps, dir);
  const slug = repoRemoteSlug(deps.resolveForge?.(dir));
  const notifications =
    (r.rulesCommitted || r.effectiveRulesChanged) &&
    slug &&
    url.searchParams.get("host") !== "local"
      ? await repoConfigCoordinator(deps).notify(slug)
      : undefined;
  const view = { ...withNoPrCi(deps, dir, r.config), ...(notifications ? { notifications } : {}) };
  return json({ ...view, ...(connectorRestart ? { connectorRestart } : {}) });
}

function repoConfigMachineView(deps: AppDeps, dir: string) {
  const rc = repoConfigSvc(deps).read(dir);
  const provider = spawnProvider(rc);
  return {
    ...withNoPrCi(deps, dir, rc),
    inheritedRunDefaults: {
      agentProvider: provider,
      model: resolveProviderDefaultModelSetting(
        "inherit",
        provider,
        config.defaultModel,
        config.defaultCodexModel,
      ),
      effort: resolveProviderDefaultEffortSetting("inherit", provider, config),
    },
    resolvedRunDefaults: {
      agentProvider: provider,
      model: resolveProviderDefaultModelSetting(
        rc.defaultModel,
        provider,
        config.defaultModel,
        config.defaultCodexModel,
      ),
      effort: resolveProviderDefaultEffortSetting(rc.defaultEffort, provider, config),
    },
  };
}

function repoConfigCoordinator(deps: AppDeps): RepoConfigCoordinator {
  return new RepoConfigCoordinator({
    self: instanceIdentity(deps.store, hostPlatform(deps)),
    peers: (slug) =>
      remoteInstances(deps)
        .list()
        .sort((a, b) => a.instanceId.localeCompare(b.instanceId))
        .map((machine) => {
          const row = deps.store.getRemoteInstance(machine.instanceId);
          return {
            instanceId: machine.instanceId,
            name: machine.name,
            membership:
              machine.projects === null
                ? "unknown"
                : machine.projects.includes(slug)
                  ? "present"
                  : "absent",
            target:
              row && machine.status === "connected" ? { url: row.url, token: row.token } : null,
          };
        }),
    refreshLocal: (slug) => refreshLocalRepoConfig(deps, slug),
    local: async (slug) => {
      const path = localRepoForProject(deps, slug);
      const dir = path && safeRepoDir(path, config.repoRoot);
      if (dir) await reconcileRepoConfig(deps, dir);
      return dir ? repoConfigMachineView(deps, dir) : null;
    },
  });
}

/** Shared by HTTP reads and the bounded pending-proposal poller. */
export async function reconcileRepoConfig(
  deps: AppDeps,
  dir: string,
  force = false,
): Promise<void> {
  if (await repoConfigSvc(deps).refreshPending(dir, force)) {
    repoLeitrechner(deps).invalidate(dir);
    const slug = repoRemoteSlug(deps.resolveForge?.(dir));
    if (slug) await repoConfigCoordinator(deps).notify(slug);
  }
}

async function refreshLocalRepoConfig(deps: AppDeps, slug: string): Promise<void> {
  const paths = listRepos(config.repoRoot)
    .filter((repo) => repoRemoteSlug(deps.resolveForge?.(repo.path)) === slug)
    .map((repo) => safeRepoDir(repo.path, config.repoRoot))
    .filter(
      (path): path is string =>
        !!path && deps.store.getLocalRepoConfig(path).repoMode !== "lightweight",
    );
  // Populate contexts for every alias before refresh invalidates all aliases sharing Git storage.
  const repos = new Map(paths.map((path) => [repoConfigGitContext(path)?.key ?? path, path]));
  for (const path of repos.values()) {
    await refreshRepoConfigFile(path);
    repoLeitrechner(deps).invalidate(path);
  }
}

type RepoConfigLeaf = "machine" | "project" | "roles";

/** Slug-addressed settings terminate locally when host=local; peers never fan out. */
async function handleRepoConfigProject(ctx: Ctx): Promise<Response | null> {
  const { req, parts, url, token, agentIngress } = ctx;
  if (parts[0] !== "api" || parts[1] !== "repo-config" || parts.length !== 3) return null;
  const leaf = parts[2];
  if (!["project", "machine", "refresh", "roles"].includes(leaf!)) return null;
  if (agentIngress || (token && token.repoPaths !== null))
    return json({ error: "insufficient_scope" }, 403);
  const slug = url.searchParams.get("remoteSlug");
  if (
    !slug ||
    slug.length > 512 ||
    /\s/.test(slug) ||
    [...slug].some((char) => char.charCodeAt(0) < 32)
  )
    return json({ error: "invalid remoteSlug" }, 400);
  if (leaf === "refresh") return refreshRepoConfigRequest(ctx, slug);
  if (leaf === "project" && req.method === "GET") return readRepoProject(ctx, slug);
  return targetedRepoConfigRequest(ctx, slug, leaf as RepoConfigLeaf);
}

async function readRepoProject({ url, deps }: Ctx, slug: string): Promise<Response> {
  if (url.searchParams.get("host") === "local")
    return json({ error: "use the local machine endpoint" }, 400);
  const result = await repoConfigCoordinator(deps).read(slug);
  if (result.machines.every((machine) => machine.membership === "absent"))
    return json({ error: "repository not found", code: "repo_not_found" }, 404);
  return json(result);
}

async function refreshRepoConfigRequest(
  { req, deps }: Ctx,
  slug: string,
): Promise<Response | null> {
  if (req.method !== "POST") return null;
  if (!localRepoForProject(deps, slug))
    return json({ error: "repository not found", code: "repo_not_found" }, 404);
  try {
    await refreshLocalRepoConfig(deps, slug);
    return json({ ok: true, remoteSlug: slug });
  } catch {
    return json({ error: "repository fetch failed", reason: "fetch_failed" }, 502);
  }
}

function projectRepoPatchError(value: Record<string, unknown>): Response | null {
  const rules = value.rules === undefined ? {} : value.rules;
  if (
    Object.keys(value).some((key) => !["rules", "leitrechner"].includes(key)) ||
    !isRulePatch(rules)
  )
    return json({ error: "invalid rule patch" }, 400);
  if (value.leitrechner !== undefined && !isLeitrechner(value.leitrechner))
    return json({ error: "invalid leitrechner" }, 400);
  if (!Object.keys(rules).length && value.leitrechner === undefined)
    return json({ error: "empty rule patch" }, 400);
  return null;
}

async function parseTargetedRepoPatch(
  req: Request,
  deps: AppDeps,
  leaf: RepoConfigLeaf,
): Promise<Record<string, unknown> | Response> {
  const value: unknown = await readJsonBody(req.clone());
  if (!isRecord(value)) return json({ error: "body must be an object" }, 400);
  if (leaf === "project") return projectRepoPatchError(value) ?? value;
  if (leaf === "roles") {
    if (
      !Object.keys(value).length ||
      Object.entries(value).some(
        ([key, v]) =>
          !["reviewer", "merger"].includes(key) || (v !== null && typeof v !== "string"),
      )
    )
      return json({ error: "invalid roles patch" }, 400);
    return value;
  }
  const keys = deps.store.getLocalRepoConfig("");
  if (
    !Object.keys(value).length ||
    Object.keys(value).some(
      (key) => isRepoRuleKey(key) || (key !== "automationConfirmed" && !Object.hasOwn(keys, key)),
    )
  )
    return json({ error: "machine patch must contain only machine fields" }, 400);
  return value;
}

async function targetedRepoConfigRequest(
  ctx: Ctx,
  slug: string,
  leaf: RepoConfigLeaf,
): Promise<Response | null> {
  const { req, url, deps } = ctx;
  if (req.method !== "PUT" && (leaf === "project" || req.method !== "GET")) return null;
  const instanceId = url.searchParams.get("instanceId");
  if (!instanceId || !UUID_RE.test(instanceId))
    return json({ error: "instanceId is required" }, 400);
  const self = instanceIdentity(deps.store, hostPlatform(deps));
  if (url.searchParams.get("host") === "local" && instanceId !== self.instanceId)
    return json({ error: "local target mismatch" }, 400);
  const body = req.method === "PUT" ? await parseTargetedRepoPatch(req, deps, leaf) : undefined;
  if (body instanceof Response) return body;
  if (instanceId === self.instanceId) return localTargetedRepoConfig(ctx, slug, leaf, body);
  return forwardTargetedRepoConfig(ctx, slug, leaf, instanceId, body);
}

async function forwardTargetedRepoConfig(
  { req, deps }: Ctx,
  slug: string,
  leaf: RepoConfigLeaf,
  instanceId: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  const machine = remoteInstances(deps).get(instanceId);
  const row = deps.store.getRemoteInstance(instanceId);
  if (!machine || !row) return json({ error: "machine not found" }, 404);
  const coordinator = repoConfigCoordinator(deps);
  const response = await coordinator.forward(
    {
      instanceId,
      name: machine.name,
      membership: "unknown",
      target: machine.status === "connected" ? { url: row.url, token: row.token } : null,
    },
    req.method,
    leaf,
    slug,
    body ? JSON.stringify(body) : undefined,
  );
  if (leaf === "machine" || !response.ok) return response;
  const written = (await response.json()) as Record<string, unknown>;
  if (req.method === "GET") return json(written);
  return json({
    ...written,
    notifications:
      written.pendingRepoConfig || written.pending
        ? []
        : await coordinator.notify(slug, instanceId),
  });
}

async function localTargetedRepoRoles(
  ctx: Ctx,
  slug: string,
  dir: string,
  body?: Record<string, unknown>,
): Promise<Response | null> {
  const { req, url, deps } = ctx;
  const localUrl = new URL(req.url);
  localUrl.pathname = "/api/repo-roles";
  localUrl.search = new URLSearchParams({ repo: dir }).toString();
  const response = await handleRepoRoles({
    ...ctx,
    url: localUrl,
    parts: ["api", "repo-roles"],
    req: new Request(localUrl, {
      method: req.method,
      headers: req.headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  });
  if (response?.status === 502) {
    const result = (await response.json()) as { pushError?: string };
    return json(
      { error: result.pushError ?? "roles push failed", code: "repo_roles_write_failed" },
      502,
    );
  }
  if (response?.ok && req.method === "PUT" && url.searchParams.get("host") !== "local") {
    const result = (await response.json()) as Record<string, unknown>;
    if (!result.pending) await repoConfigCoordinator(deps).notify(slug);
    return json(result);
  }
  return response;
}

async function localTargetedRepoConfig(
  ctx: Ctx,
  slug: string,
  leaf: RepoConfigLeaf,
  body?: Record<string, unknown>,
): Promise<Response | null> {
  const { req, url, deps } = ctx;
  const rawPath = localRepoForProject(deps, slug);
  const dir = rawPath && safeRepoDir(rawPath, config.repoRoot);
  if (!dir) return json({ error: "repository not found", code: "repo_not_found" }, 404);
  if (
    leaf === "project" &&
    (deps.store.getLocalRepoConfig(dir).repoMode === "lightweight" || !repoConfigGitContext(dir))
  )
    return json({ error: "shared rules require a forge repository" }, 400);
  if (leaf === "roles") return localTargetedRepoRoles(ctx, slug, dir, body);
  const localUrl = new URL(req.url);
  localUrl.pathname = "/api/repo-config";
  localUrl.search = new URLSearchParams({ repo: dir, host: "local" }).toString();
  const patch =
    leaf === "project"
      ? {
          ...(body?.rules as object),
          ...(body?.leitrechner === undefined ? {} : { leitrechner: body.leitrechner }),
        }
      : body;
  const localReq = new Request(localUrl, {
    method: req.method,
    headers: req.headers,
    ...(patch ? { body: JSON.stringify(patch) } : {}),
  });
  const response = await handleRepoConfig({
    ...ctx,
    req: localReq,
    url: localUrl,
    parts: ["api", "repo-config"],
  });
  if (!response || !response.ok) return response;
  const view = (await response.json()) as Record<string, unknown>;
  if (leaf === "machine") return json({ ...view, ...repoConfigMachineView(deps, dir) });
  return json({
    rules: repoRulesFromConfig(repoConfigSvc(deps).read(dir)),
    repoConfigCommit: view.repoConfigCommit,
    pendingRepoConfig: view.pendingRepoConfig,
    leitrechner: view.leitrechner,
    notifications:
      url.searchParams.get("host") === "local" || view.pendingRepoConfig
        ? []
        : await repoConfigCoordinator(deps).notify(slug),
  });
}

/** A changed repo egress allowlist (Extra allowed hosts, standard hosts toggle) reaches the repo's
 *  running Autonomous sessions live (fire-and-forget). Order alone is no change. */
function kickEgressReapply(
  deps: Ctx["deps"],
  dir: string,
  before: string[],
  after: string[],
): void {
  const sorted = (l: string[]) => [...l].sort().join("\n");
  if (sorted(before) === sorted(after)) return;
  void Promise.resolve()
    .then(() => deps.service.reapplyEgressAllowlist(dir))
    .catch((err: unknown) => console.warn("[egress] reapply failed:", err));
}

/** Changed shared repositories reach the repo's running sessions live (fire-and-forget). */
function kickSharedReposResync(deps: Ctx["deps"], dir: string): void {
  void deps
    .resyncSharedRepos?.(dir)
    .catch((err: unknown) => console.warn("[shared-repos] resync failed:", err));
}

/** One allowlist choice (#3780): a plugin id or personal skill name, and the CLIs that have it. */
type AgentExtensionEntry = { name: string; clis: AgentProvider[] };

/** What a repo's plugin/skill allowlists (#3780) can pick from. The lists are shared by every CLI,
 *  so each catalog merges all CLIs' entries by name. */
type AgentExtensions = { plugins: AgentExtensionEntry[]; skills: AgentExtensionEntry[] };

type CliCatalog = { plugins: string[]; skills: string[] };

/** One entry per plugin id / skill name across the CLIs' catalogs, sorted by name, each listing the
 *  CLIs that have it in {@link AGENT_PROVIDERS} order. */
export function mergeAgentExtensions(
  byCli: Partial<Record<AgentProvider, CliCatalog>>,
): AgentExtensions {
  const merge = (key: keyof CliCatalog): AgentExtensionEntry[] => {
    const clis = new Map<string, AgentProvider[]>();
    for (const cli of AGENT_PROVIDERS) {
      for (const name of new Set(byCli[cli]?.[key] ?? [])) {
        clis.set(name, [...(clis.get(name) ?? []), cli]);
      }
    }
    return [...clis.keys()].sort().map((name) => ({ name, clis: clis.get(name)! }));
  };
  return { plugins: merge("plugins"), skills: merge("skills") };
}

/** Fresh reads (not the spawn path's memoized ones), so a plugin or skill installed since the
 *  server started shows up in the picker. An unreadable skills root lists nothing. */
async function readAgentExtensions(): Promise<AgentExtensions> {
  const [plugins, skills] = await Promise.all([
    readEnabledPluginIds(),
    readSkillNames(join(homedir(), ".claude", "skills")),
  ]);
  const codex = readCodexExtensions();
  return mergeAgentExtensions({
    claude: { plugins, skills: skills ?? [] },
    codex: { plugins: codex.plugins, skills: codex.skills.map((skill) => skill.name) },
  });
}

/** GET /api/agent-extensions (#3780): the repo allowlist picker's choices. */
async function handleAgentExtensions({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "agent-extensions" && !parts[2])) return null;
  if (req.method !== "GET") return null;
  return json(await (deps.agentExtensions ?? readAgentExtensions)());
}

/** GET /api/repo-run-defaults (#3447): the repos under the repo root whose coding CLI, default
 *  model, effort or execution effort is their own (stored values), for Settings › Coding CLI. */
async function handleRepoRunDefaults({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "repo-run-defaults" && !parts[2])) return null;
  if (req.method !== "GET") return null;
  // repo_config keys are realpath-resolved; rows for a repo no longer under the root drop out.
  const names = new Map(listRepos(config.repoRoot).map((r) => [r.realPath, r.name]));
  const repos = deps.store
    .reposWithOwnRunDefaults(names.keys())
    .flatMap((d) => {
      const name = names.get(d.repoPath);
      return name === undefined ? [] : [{ ...d, name }];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return json({ repos });
}

/** GET /api/postgres/repos (#4232): the repos under the repo root with on-demand Postgres
 *  switched on (stored postgresMode on-request or auto, #4238) and their mode, for Settings ›
 *  Resources › Postgres. */
async function handlePostgresRepos({ req, parts, deps, token }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "postgres" && parts[2] === "repos" && !parts[3]))
    return null;
  if (req.method !== "GET") return null;
  // repo_config keys are realpath-resolved; rows for a repo no longer under the root drop out.
  const names = new Map(
    listRepos(config.repoRoot)
      .filter((r) => tokenRepoAllowed(token, r.path))
      .map((r) => [r.realPath, r.name]),
  );
  const repos = [...deps.store.postgresRepoModes()]
    .flatMap(([repoPath, mode]) => {
      const name = names.get(repoPath);
      return name === undefined ? [] : [{ repoPath, name, mode }];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return json({ repos });
}

/** Explicit-`trusted` repos the move-to-standard nudge offers (#4586): under the repo root, in the
 *  token's grant, not dismissed. Repos with drain or auto-merge on (local flags) come first, then
 *  by name. One batch DB read: no per-repo repo-file git reads on the loop. */
function trustedSandboxRepos(deps: AppDeps, token: Ctx["token"]) {
  const names = new Map(
    listRepos(config.repoRoot)
      .filter((r) => tokenRepoAllowed(token, r.path))
      .map((r) => [r.realPath, r.name]),
  );
  const dismissed = deps.store.sandboxNudgeDismissed();
  return deps.store
    .trustedSandboxRepos()
    .flatMap((r) => {
      const name = names.get(r.repoPath);
      return name === undefined || dismissed.has(r.repoPath) ? [] : [{ ...r, name }];
    })
    .sort(
      (a, b) =>
        Number(b.autoDrainEnabled || b.autoMergeEnabled) -
          Number(a.autoDrainEnabled || a.autoMergeEnabled) || a.name.localeCompare(b.name),
    );
}

/** GET /api/sandbox/trusted-repos + POST /api/sandbox/trusted-repos/dismiss (#4586): the
 *  Settings › Session nudge to move unconfined repos to `standard`. Only offered where this
 *  host's bwrap self-test passes; the move itself is a plain repo-config PUT. */
async function handleSandboxTrustedRepos({
  req,
  parts,
  deps,
  token,
}: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sandbox" && parts[2] === "trusted-repos")) return null;
  if (!parts[3] && req.method === "GET") {
    const available = (deps.sandboxBackendWorks ?? sandboxBackendWorks)();
    return json({ available, repos: available ? trustedSandboxRepos(deps, token) : [] });
  }
  if (parts[3] !== "dismiss" || parts[4] || req.method !== "POST") return null;
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  const repoPath = body.repoPath;
  if (
    typeof repoPath !== "string" ||
    !trustedSandboxRepos(deps, token).some((r) => r.repoPath === repoPath)
  )
    return json({ error: "repoPath must be a listed trusted repo" }, 400);
  deps.store.dismissSandboxNudge(repoPath);
  return json({ ok: true });
}

/** #3221: derived, read-only — the repo is on GitHub (the only host where that can be told per
 *  repo) and no workflow runs on a PR head, so its
 *  PRs carry no checks. The automation pane warns next to `mergeWithoutCi`. Also #4587's derived
 *  `protectedPathsDefault`: the list the protected-path hold uses while none is stored. */
function withNoPrCi<T extends Pick<RepoConfig, "checkCommand">>(
  deps: AppDeps,
  dir: string,
  view: T,
): T & { noPrCi: boolean; protectedPathsDefault: string[] } {
  const forge = deps.resolveForge?.(dir) ?? null;
  return {
    ...view,
    noPrCi: forge?.kind === "github" && repoHasNoCiCached(forge.kind, dir),
    protectedPathsDefault: defaultProtectedPaths(view.checkCommand),
  };
}

/**
 * A flipped claude.ai-connector switch restarts the repo's settled live sessions now rather than on
 * the next 15s tick; sessions mid-turn are picked up by that tick once they settle. The counts are
 * read before the sweep starts, so they say what is about to restart (the UI's toast). Undefined
 * (key dropped from the response) when the restart service is not wired.
 */
function kickConnectorRestart(
  deps: AppDeps,
  dir: string,
): { now: number; later: number } | undefined {
  if (!deps.connectorRestart) return undefined;
  const pending = deps.connectorRestart.pending(dir);
  void deps.connectorRestart
    .sweep()
    .catch((err) => console.warn("[connector-restart] sweep failed:", err));
  return pending;
}

// ── project bootstrap (#3105) ─────────────────────────────────────────────────────────────────
// GET  /api/repo-bootstrap?repo=           → RepoBootstrapView
// PUT  /api/repo-bootstrap?repo=           body { state?: "off"|"active", phase?: 1..5 }
// POST /api/repo-bootstrap/override?repo=  body { on: boolean } — logged operator override
// `done` is never set directly: only the exit predicate (P1–P4 complete + must-haves green) gets
// there. Every mutation kicks the drain so the bootstrap_incomplete hold appears/clears at once.

/** The red must-haves of `dir` (#3107) — none when the greenfield service isn't wired. */
function bootstrapMustHaves(deps: AppDeps, dir: string): string[] {
  return deps.greenfield?.mustHavesMissing(dir) ?? [];
}

function repoBootstrapView(deps: AppDeps, dir: string) {
  return buildRepoBootstrapView(
    deps.store,
    dir,
    bootstrapMustHaves(deps, dir),
    deps.greenfield?.ciHold(dir) ?? null,
  );
}

function parseRepoBootstrapPut(
  body: unknown,
): { state?: "off" | "active"; phase?: number } | string {
  if (!body || typeof body !== "object") return "body must be an object";
  const { state, phase } = body as { state?: unknown; phase?: unknown };
  if (state !== undefined && state !== "off" && state !== "active")
    return 'state must be "off" or "active"';
  if (phase !== undefined && !isBootstrapPhase(phase)) return "phase must be an integer 1–5";
  if (state === undefined && phase === undefined) return "body must set state and/or phase";
  return { state, phase };
}

function applyRepoBootstrapPut(
  deps: AppDeps,
  dir: string,
  patch: { state?: "off" | "active"; phase?: number },
): string | null {
  const { store } = deps;
  const cur = store.getRepoBootstrap(dir);
  if (patch.state === "off") {
    store.setRepoBootstrap(dir, { state: "off", phase: 1 });
    return null;
  }
  // Entering active restarts at P1 unless a phase is given; a phase alone needs a bootstrap run.
  const entering = patch.state === "active" && cur.state !== "active";
  if (!entering && cur.state !== "active") return "repo is not bootstrapping";
  const phase = patch.phase ?? (entering ? 1 : cur.phase);
  store.setRepoBootstrap(dir, { state: "active", phase });
  // #3107: entering active scans the greenfield profile at once (its exit check runs on landing).
  if (entering) {
    void deps.greenfield
      ?.refresh(dir)
      .catch((err: unknown) => console.warn(`[greenfield] scan failed repo=${dir}:`, err));
  }
  const next = store.getRepoBootstrap(dir);
  if (bootstrapExitReached(next, bootstrapMustHaves(deps, dir)))
    store.setRepoBootstrap(dir, { state: "done", phase: BOOTSTRAP_LAST_PHASE });
  return null;
}

// ── /api/schedules — operator schedules (#3469) ──────────────────────────────
//
// GET ?repo= (list) · POST (create) · PATCH/DELETE /:id · POST /:id/run (run now, still
// overlap-skipped) · GET /:id/runs. Full-scope only (not in token-scopes' allowlists); a
// repo-scoped token is refused by `repositoryRequestError` (no route policy), and agents never
// reach it (not on the agent-ingress allowlist).
const SCHEDULE_RUNS_LIMIT = 50;

function scheduleDto(s: Schedule, deps: AppDeps, now = Date.now()) {
  return {
    ...s,
    lastRun: deps.store.listScheduleRuns(s.id, 1)[0] ?? null,
    nextAt: s.enabled ? (nextSlot(s.days, s.times, now, s.interval)?.at ?? null) : null,
  };
}

async function handleSchedules({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "schedules" || parts.length > 4) return null;
  const id = parts[2] ?? "";
  const route = `${req.method} ${id ? ":id" : ""}${parts[3] ? `/${parts[3]}` : ""}`;
  switch (route) {
    case "GET ":
      return listSchedules(url, deps);
    case "POST ":
      return createSchedule(req, deps);
    case "GET :id/runs":
      return scheduleRuns(id, deps);
    case "POST :id/run":
      return runScheduleNow(id, deps);
    case "PATCH :id":
      return patchSchedule(req, deps.store.getSchedule(id), deps);
    case "DELETE :id":
      return removeSchedule(id, deps);
    default:
      return null;
  }
}

function scheduleRuns(id: string, deps: AppDeps): Response {
  if (!deps.store.getSchedule(id)) return json({ error: "not found" }, 404);
  return json({ runs: deps.store.listScheduleRuns(id, SCHEDULE_RUNS_LIMIT) });
}

function removeSchedule(id: string, deps: AppDeps): Response {
  const s = deps.store.getSchedule(id);
  if (!s || !deps.store.deleteSchedule(id)) return json({ error: "not found" }, 404);
  deps.events.emit("schedules:changed", { repoPath: s.repoPath });
  return json({ ok: true });
}

function listSchedules(url: URL, deps: AppDeps): Response {
  const repo = url.searchParams.get("repo");
  const repoPath = repo ? resolve(expandHome(repo)) : undefined;
  return json({ schedules: deps.store.listSchedules(repoPath).map((s) => scheduleDto(s, deps)) });
}

async function createSchedule(req: Request, deps: AppDeps): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const parsed = validateScheduleInput(await readJsonBody(req), config.repoRoot);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const s = deps.store.insertSchedule(parsed.value, Date.now());
  deps.events.emit("schedules:changed", { repoPath: s.repoPath });
  return json(scheduleDto(s, deps), 201);
}

/** PATCH merges over the stored schedule; `repoPath` cannot move. Enabling or changing the cadence
 *  re-baselines, so slots already past never fire. */
async function patchSchedule(req: Request, s: Schedule | null, deps: AppDeps): Promise<Response> {
  if (!s) return json({ error: "not found" }, 404);
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body: unknown = await readJsonBody(req);
  if (!isRecord(body)) return json({ error: "body must be a non-null object" }, 400);
  if ("repoPath" in body) return json({ error: "repoPath cannot change" }, 400);
  const current = {
    repoPath: s.repoPath,
    name: s.name,
    prompt: s.prompt,
    days: s.days,
    times: s.times,
    interval: s.interval,
    usageLimit: s.usageLimit,
    tokenBudget: s.tokenBudget ?? null,
    enabled: s.enabled,
  };
  const launch = isRecord(body.launch) ? { ...s.launch, ...body.launch } : body.launch;
  const merged = {
    ...current,
    launch: s.launch,
    ...body,
    ...(body.launch !== undefined && { launch }),
  };
  const parsed = validateScheduleInput(merged, config.repoRoot);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const v = parsed.value;
  const rebaseline =
    (v.enabled && !s.enabled) ||
    v.days !== s.days ||
    v.times.join() !== s.times.join() ||
    JSON.stringify(v.interval) !== JSON.stringify(s.interval);
  const now = Date.now();
  deps.store.updateSchedule(s.id, v, now, rebaseline);
  deps.events.emit("schedules:changed", { repoPath: s.repoPath });
  return json(scheduleDto(deps.store.getSchedule(s.id)!, deps, now));
}

async function runScheduleNow(id: string, deps: AppDeps): Promise<Response> {
  if (!deps.schedules) return json({ error: "schedules unavailable" }, 503);
  const run = await deps.schedules.runNow(id);
  return run ? json(run) : json({ error: "not found" }, 404);
}

async function handleRepoBootstrap({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "repo-bootstrap")) return null;
  const leaf = parts[2] ?? "";
  if (parts[3] || (leaf !== "" && leaf !== "override")) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const route = `${req.method} ${leaf}`;
  if (route === "GET ") return json(await repoBootstrapView(deps, dir));
  if (route !== "PUT " && route !== "POST override") return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as unknown;
  const err =
    route === "PUT " ? putRepoBootstrap(deps, dir, body) : overrideRepoBootstrap(deps, dir, body);
  if (err) return err;
  if (deps.drain) kickDrain(deps.drain, "bootstrap");
  deps.events?.emit("repo-bootstrap:update", { repoPath: dir });
  return json(await repoBootstrapView(deps, dir));
}

function putRepoBootstrap(deps: AppDeps, dir: string, body: unknown): Response | null {
  const patch = parseRepoBootstrapPut(body);
  if (typeof patch === "string") return json({ error: patch }, 400);
  const conflict = applyRepoBootstrapPut(deps, dir, patch);
  return conflict ? json({ error: conflict }, 409) : null;
}

function overrideRepoBootstrap(deps: AppDeps, dir: string, body: unknown): Response | null {
  const on = (body as { on?: unknown } | null)?.on;
  if (typeof on !== "boolean") return json({ error: "on must be a boolean" }, 400);
  const missing = bootstrapMissing(
    { ...deps.store.getRepoBootstrap(dir), overrideAt: null },
    bootstrapMustHaves(deps, dir),
  );
  if (!deps.store.setRepoBootstrapOverride(dir, on))
    return json({ error: "repo is not bootstrapping" }, 409);
  // The override is deliberately loud: it lets the drain run on an unfinished bootstrap.
  console.warn(
    `[bootstrap] operator override ${on ? "ON" : "OFF"} repo=${dir} missing=${(missing ?? []).join(",") || "-"}`,
  );
  return null;
}

/** The tab URL for the operator "Open": the session's real dev origin when it has a dev server
 *  (never the preview slot — cookies must be set for the origin agents drive), else about:blank. */
async function sharedBrowserOpenUrl(
  deps: AppDeps,
  dir: string,
  sessionId: unknown,
): Promise<string | Response> {
  if (sessionId === undefined || sessionId === null) return "about:blank";
  if (typeof sessionId !== "string") return json({ error: "sessionId must be a string" }, 400);
  const s = deps.store.get(sessionId);
  if (!s) return json({ error: "session not found" }, 404);
  if (safeRepoDir(s.repoPath, config.repoRoot) !== dir)
    return json({ error: "session belongs to another repo" }, 400);
  const devPort =
    deps.preview?.devPortFor?.(s.id) ??
    (await previewLauncher(deps).findDevPort(s.worktreePath, s.id));
  return devPort === null ? "about:blank" : `http://localhost:${devPort}`;
}

// POST /api/repo-browser/open {repo, sessionId?} — operator "Open shared browser" (ADR 0001):
// launch the repo's Shared Browser if needed and open a tab, so the operator can log in there.
// Operator-auth app only; never on the agent ingress.
async function handleRepoBrowserOpen({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "repo-browser" && parts[2] === "open" && !parts[3]))
    return null;
  if (req.method !== "POST") return null;
  const body = ((await readJsonBody(req)) ?? {}) as { repo?: unknown; sessionId?: unknown };
  const dir = safeRepoDir(typeof body.repo === "string" ? body.repo : "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (!deps.store.getRepoConfig(dir).sharedBrowserEnabled)
    return json({ error: "shared browser disabled for this repo" }, 409);
  if (!deps.sharedBrowser) return json({ error: "launch-failed", code: "launch-failed" }, 503);
  const url = await sharedBrowserOpenUrl(deps, dir, body.sessionId);
  if (url instanceof Response) return url;
  try {
    await deps.sharedBrowser.open(
      dir,
      url,
      typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {},
    );
  } catch (e) {
    if (e instanceof SharedBrowserError) return json({ error: e.code, code: e.code }, 503);
    throw e;
  }
  return json({ ok: true, url });
}

// /api/repo-roles?repo=<path> — read (GET) / set (PUT) the committed reviewer +
// merger logins for a repo. PUT commits & pushes .shepherd/roles.json to the
// default branch and immediately re-pushes the affected sessions' waiting-state;
// a default branch that refuses the push gets the change as a PR instead (`pending`).
// Both carry the host's merge settings so the panel can say how a change lands.
async function handleRepoRoles({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "repo-roles" && !parts[2])) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  const me = (await forge?.currentUser?.()) ?? null;
  if (req.method === "GET") {
    const { pending, settings } = await readRolesHostState(dir, forge);
    return json(rolesBody(readRepoRoles(dir), me, pending, settings));
  }
  if (req.method !== "PUT") return null;
  return setRepoRoles(req, dir, forge, me, deps);
}

/** The open roles PR and the host's merge settings, both best-effort (null when unknown). */
async function readRolesHostState(
  dir: string,
  forge: GitForge | null,
): Promise<{ pending: PendingRoles | null; settings: RepoMergeSettings | null }> {
  if (!forge) return { pending: null, settings: null };
  const [pending, settings] = await Promise.all([
    readPendingRoles(dir, forge),
    readMergeSettings(forge),
  ]);
  return { pending, settings };
}

function rolesBody(
  roles: RepoRoles,
  me: string | null,
  pending: PendingRoles | null,
  settings: RepoMergeSettings | null,
) {
  return {
    roles,
    me,
    ...(pending ? { pending } : {}),
    ...(settings ? { mergeSettings: settings } : {}),
  };
}

async function setRepoRoles(
  req: Request,
  dir: string,
  forge: GitForge | null,
  me: string | null,
  deps: AppDeps,
): Promise<Response> {
  const body = (await readJsonBody(req)) as Partial<RepoRoles> | null;
  if (!body) return json({ error: "invalid body" }, 400);
  // Host state first: finding the roles PR merged refreshes the committed roles read below.
  const { pending, settings } = await readRolesHostState(dir, forge);
  const cur = readRepoRoles(dir);
  // What the panel shows: an open roles PR's value wins over the committed one.
  const effective = pending?.roles ?? cur;
  const next: RepoRoles = {
    reviewer: "reviewer" in body ? normalizeLogin(body.reviewer) : effective.reviewer,
    merger: "merger" in body ? normalizeLogin(body.merger) : effective.merger,
  };
  // No change → don't author a redundant commit (and CI run) on the default branch.
  // Fold case to match handoff: a casing-only edit is a no-op (logins are
  // case-insensitive). Return the persisted `cur` so the response keeps on-disk casing.
  const sameLogin = (a: string | null, b: string | null) =>
    (a?.toLowerCase() ?? null) === (b?.toLowerCase() ?? null);
  const sameRoles = (a: RepoRoles, b: RepoRoles) =>
    sameLogin(a.reviewer, b.reviewer) && sameLogin(a.merger, b.merger);
  if (sameRoles(next, effective)) return json(rolesBody(cur, me, pending, settings));
  if (pending && forge && sameRoles(next, cur)) {
    // Back to what the default branch already says: the open PR would only undo that.
    if (await closeRolesPr(dir, forge, pending.number)) {
      return json(rolesBody(cur, me, null, settings));
    }
    return json({ ...rolesBody(cur, me, pending, settings), pushError: "push rejected" }, 502);
  }
  let saved: Awaited<ReturnType<typeof saveRepoRoles>>;
  try {
    if (!forge) throw new Error("no forge configured for repo");
    saved = await saveRepoRoles(dir, next, forge, { pending, settings });
  } catch (e) {
    // Push failed (no-ff / auth / offline, or the PR fallback failed too) or no forge. Log the
    // detail server-side; return a generic, non-error-derived message so raw error/stack text
    // never reaches the client (CodeQL js/stack-trace-exposure #14). The dialog still
    // shows its localized "roles push failed" message alongside this.
    console.error("[repo-roles] role push failed:", e);
    return json(
      { ...rolesBody(readRepoRoles(dir), me, pending, settings), pushError: "push rejected" },
      502,
    );
  }
  // A PR changes nothing yet: the herd keeps reading the committed roles until it merges.
  if (saved.kind === "pr") return json(rolesBody(cur, me, saved.pending, settings));
  repushHandoff(deps, dir, me);
  return json(rolesBody(next, me, null, settings));
}

// /api/repo-roles/auto-merge?repo=<path> — POST turns the host's auto-merge setting on for the
// repo (the roles panel's button; needs repo admin) and arms it on an open roles PR.
async function handleRepoRolesAutoMerge({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "repo-roles" && parts[2] === "auto-merge")) return null;
  if (parts[3] || req.method !== "POST") return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge || forge.isFork || !forge.enableRepoAutoMerge) {
    return json({ error: "unsupported" }, 409);
  }
  try {
    const { settings, pending } = await enableRolesAutoMerge(dir, forge);
    return json({
      ...(settings ? { mergeSettings: settings } : {}),
      ...(pending ? { pending } : {}),
    });
  } catch (e) {
    // Same no-raw-error rule as the roles PUT above.
    console.error("[repo-roles] enabling auto-merge failed:", e);
    return json({ error: "auto_merge_enable_failed" }, 502);
  }
}

/** Recompute + re-push the waiting-state for every session in `dir` so the herd
 *  reflects a role change at once, rather than lagging until an unrelated PR flip. */
function repushHandoff(deps: AppDeps, dir: string, me: string | null): void {
  if (!deps.prCache) return;
  const snap = deps.prCache.snapshot();
  for (const s of deps.store.list({ activeOnly: true })) {
    if (s.repoPath !== dir) continue;
    const prev = snap[s.id];
    if (!prev) continue;
    const updated = annotateHandoff(prev, dir, me, prev);
    if (
      updated.handoff !== prev.handoff ||
      updated.handoffWho !== prev.handoffWho ||
      updated.handoffInferred !== prev.handoffInferred ||
      JSON.stringify(updated.reviewBlock ?? null) !== JSON.stringify(prev.reviewBlock ?? null) ||
      JSON.stringify(updated.mergeGate ?? null) !== JSON.stringify(prev.mergeGate ?? null)
    ) {
      deps.prCache.set(s.id, updated);
      deps.events.emit("session:git", { id: s.id, git: updated });
    }
  }
}

// /api/repo-collaborators?repo=<path> — logins for the roles dialog's people
// picker, plus the operator's own login. `collaboratorsUnavailable` lets the
// dialog explain unavailable suggestions when neither source can be read.
async function handleRepoCollaborators({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "repo-collaborators" && !parts[2])) return null;
  if (req.method !== "GET") return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  const me = (await forge?.currentUser?.()) ?? null;
  const list = (await forge?.listCollaborators?.()) ?? { logins: [], unavailable: true };
  return json({
    logins: list.logins,
    source: list.source,
    me,
    collaboratorsUnavailable: list.unavailable,
    repoSlug: forge?.slug ?? null,
    isFork: forge?.isFork ?? false,
  });
}

// A repo's effective egress allowlist, composed like the spawn path in service.ts: forge +
// Anthropic hosts, global and repo extras, the standard hosts it includes, the connector proxy
// (#3922, #3927).
function repoEgressAllowlist(store: SessionStore, dir: string): string[] {
  const repo = store.getRepoConfig(dir);
  return buildEgressAllowlist({
    forges: config.forges,
    extraHosts: [
      ...config.sandboxEgressExtraHosts,
      ...standardHostsFor(repo.egressIncludeStandard, readEgressGlobals(store)),
      ...androidHostsFor(repo.androidSdkEnabled),
      ...repo.egressExtraHosts,
      ...connectorEgressHosts(repo.claudeAiConnectorsEnabled, {}),
    ],
  });
}

// GET /api/repo-egress-blocks?repo=<path> (#3922) — the hosts the Autonomous egress firewall
// blocked for this repo, minus those its effective allowlist now covers and the muted hosts.
// Names no allowlist entry can hold (an underscore SRV/TXT name, a single label) are left out:
// the watcher records any queried name, but Allow would be refused by validateHostList.
async function handleRepoEgressBlocks({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "repo-egress-blocks" && !parts[2])) return null;
  if (req.method !== "GET") return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const allowlist = repoEgressAllowlist(deps.store, dir);
  const { mutedHosts } = readEgressGlobals(deps.store);
  const hosts = deps.store
    .listEgressBlocks(dir)
    .filter(
      (b) =>
        normalizeHost(b.host) !== null &&
        !hostMatchesAllowlist(b.host, allowlist) &&
        !isEgressMuted(b.host, mutedHosts),
    );
  return json({ hosts });
}

// /api/repo-autonomy-probe?repo=<path> (#4598) — the autonomous-tier dry run. POST starts a probe
// session (one per repo at a time); GET reads the latest one as the Settings report renders it.
// Neither ever writes the repo's config: a blocked host reaches `egressExtraHosts` only through
// the operator's click on the report (the ordinary repo-config write).
async function handleRepoAutonomyProbe({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "repo-autonomy-probe" && !parts[2])) return null;
  if (req.method !== "GET" && req.method !== "POST") return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (req.method === "GET") return json({ probe: await autonomyProbeView(deps, dir) });
  let session: Session;
  try {
    session = await deps.service.startAutonomyProbe(dir);
  } catch (e) {
    if (e instanceof ProbeRunningError)
      return json({ error: e.message, code: "probe-running", sessionId: e.sessionId }, 409);
    return createErrorResponse(e);
  }
  deps.events.emit("session:new", session);
  return json({ sessionId: session.id }, 202);
}

/** Whether the probe published anything: its branch on the remote, or a PR the poller found. */
async function probePublished(deps: AppDeps, s: Session): Promise<ProbePublished> {
  const pr = deps.prCache?.get(s.id);
  return {
    branchOnRemote: await branchOnRemote(s.repoPath, s.branch),
    pr:
      pr && pr.state !== "none" && pr.number !== undefined
        ? { number: pr.number, url: pr.url ?? "" }
        : null,
  };
}

async function autonomyProbeView(deps: AppDeps, dir: string): Promise<ProbeView | null> {
  const row = deps.store.latestAutonomyProbe(dir);
  if (!row) return null;
  const s = deps.store.get(row.sessionId) ?? null;
  // Re-asked on every read once the probe stopped running: a push can land after the report.
  const running = row.reportJson === null && s !== null && s.status !== "archived";
  const published = s && !running ? await probePublished(deps, s) : null;
  return probeView(
    row,
    s,
    deps.store.listEgressBlocksForSession(row.sessionId),
    repoEgressAllowlist(deps.store, dir),
    published,
  );
}

// GET /api/repo-egress-suggestions?repo=<path> (#3927) — the registry hosts the repo's tracked
// lockfiles name, minus those its effective allowlist covers (host AND port) and those the blocked
// list already offers. Allowlist entries (`host`, or `host:port` off 443); the UI's trust tiers
// decide how Allow asks.
async function handleRepoEgressSuggestions({
  req,
  parts,
  url,
  deps,
}: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "repo-egress-suggestions" && !parts[2])) return null;
  if (req.method !== "GET") return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const allowlist = repoEgressAllowlist(deps.store, dir);
  const blocked = new Set(deps.store.listEgressBlocks(dir).map((b) => b.host));
  const hosts: EgressSuggestion[] = (await suggestLockfileHosts(dir)).filter(
    (s) => !blocked.has(s.host) && !egressEntryCovered(s.host, allowlist),
  );
  return json({ hosts });
}

// POST /api/doc-agent?repo= — manually trigger the PR-gated AI doc agent (issue #882).
// Opt-in + flag-gated: when SHEPHERD_DOC_AGENT is off (or the service is unwired) the endpoint
// 404s deliberately, so a disabled feature is unadvertised (a chosen divergence from the 403/null
// precedent — see configuration.md). On success the server (never the agent) commits/pushes/opens a
// PR for human review; this just kicks the run off.
async function handleDocAgent({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "doc-agent" && !parts[2])) return null;
  if (req.method !== "POST") return null;
  if (!config.docAgentEnabled || !deps.docAgent) return json({ error: "not found" }, 404);
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const res = await deps.docAgent.consider(dir);
  if (res.status === "started") return json({ ok: true }, 202);
  if (res.status === "skipped") return json({ ok: false, reason: res.reason }, 409);
  return json({ error: res.reason ?? "doc agent failed" }, 400);
}

// GET /api/doc-agent/runs?repo= — per-repo run history + live running flag (issue #906).
// Same unadvertised 404 contract as POST /api/doc-agent when the feature is disabled or unwired.
function handleDocAgentRuns({ req, parts, url, deps }: Ctx): Response | null {
  if (!(parts[0] === "api" && parts[1] === "doc-agent" && parts[2] === "runs" && !parts[3]))
    return null;
  if (req.method !== "GET") return null;
  if (!config.docAgentEnabled || !deps.docAgent) return json({ error: "not found" }, 404);
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  return json({
    running: deps.docAgent.isRunning(dir),
    runs: deps.store.listDocAgentRuns(dir),
  });
}

/** Upper bounds for `coveredInstances`: one entry per server a device is registered with. */
const COVERED_INSTANCES_MAX = 64;
const INSTANCE_ID_MAX = 64;

/**
 * The relay fields of a push registration (#3058): `undefined` when the client sent neither — an
 * older client, which gets no relayed notifications — else the device's preferences, `relayRemote`
 * defaulting to true. `"invalid"` when a field is present but malformed.
 */
function parsePushRelay(body: {
  coveredInstances?: unknown;
  relayRemote?: unknown;
}): PushRelayPrefs | undefined | "invalid" {
  const { coveredInstances: covered, relayRemote: relay } = body;
  if (covered === undefined && relay === undefined) return undefined;
  if (relay !== undefined && typeof relay !== "boolean") return "invalid";
  if (
    covered !== undefined &&
    !(
      Array.isArray(covered) &&
      covered.length <= COVERED_INSTANCES_MAX &&
      covered.every((id) => typeof id === "string" && id.length > 0 && id.length <= INSTANCE_ID_MAX)
    )
  ) {
    return "invalid";
  }
  return { coveredInstances: (covered as string[] | undefined) ?? [], relayRemote: relay ?? true };
}

async function pushSubscribe(req: Request, deps: AppDeps): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as {
    endpoint?: unknown;
    keys?: { p256dh?: unknown; auth?: unknown };
    locale?: unknown;
    coveredInstances?: unknown;
    relayRemote?: unknown;
  } | null;
  const relay = body ? parsePushRelay(body) : "invalid";
  if (
    !body ||
    typeof body.endpoint !== "string" ||
    typeof body.keys?.p256dh !== "string" ||
    typeof body.keys?.auth !== "string" ||
    relay === "invalid"
  ) {
    return json({ error: "body must be a PushSubscription" }, 400);
  }
  // The server POSTs to this URL on every notification: never to plain http or a non-public host.
  if (!(await isPublicHttpsUrl(body.endpoint, deps.pushLookup))) {
    return json({ error: "endpoint must be a public https URL" }, 400);
  }
  deps.push?.subscribe(
    {
      endpoint: body.endpoint,
      keys: { p256dh: body.keys.p256dh, auth: body.keys.auth },
      locale: typeof body.locale === "string" ? body.locale : undefined,
      relay,
    },
    req.headers.get("User-Agent") ?? "",
  );
  return json({ ok: true });
}

/** POST /api/push/apns {token, environment, locale?, coveredInstances?, relayRemote?} — register a
 *  native iOS device. Stored as a push subscription with an `apns:` endpoint, so prefs/unsubscribe
 *  take that endpoint too. */
async function pushApnsRegister(req: Request, deps: AppDeps): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as {
    token?: unknown;
    environment?: unknown;
    locale?: unknown;
    coveredInstances?: unknown;
    relayRemote?: unknown;
  } | null;
  const relay = body ? parsePushRelay(body) : "invalid";
  if (
    !body ||
    typeof body.token !== "string" ||
    !isApnsToken(body.token) ||
    (body.environment !== "sandbox" && body.environment !== "production") ||
    relay === "invalid"
  ) {
    return json(
      {
        error:
          "body must be {token: hex device token, environment: sandbox|production, " +
          "coveredInstances?: instance IDs, relayRemote?: boolean}",
      },
      400,
    );
  }
  if (!deps.push?.apnsEnabled()) return json({ error: "native iOS push is not configured" }, 503);
  const endpoint = apnsEndpoint(body.environment, body.token);
  deps.push.subscribe(
    {
      endpoint,
      keys: { p256dh: "", auth: "" },
      locale: typeof body.locale === "string" ? body.locale : undefined,
      relay,
    },
    req.headers.get("User-Agent") ?? "",
  );
  return json({ endpoint });
}

async function pushUnsubscribe(req: Request, deps: AppDeps): Promise<Response> {
  const body = (await readJsonBody(req)) as { endpoint?: unknown } | null;
  if (!body || typeof body.endpoint !== "string") {
    return json({ error: "body must be {endpoint: string}" }, 400);
  }
  deps.push?.unsubscribe(body.endpoint);
  return json({ ok: true });
}

/** GET /api/push/prefs?endpoint=… — the device's category selection (all-on if unknown). */
function pushPrefsRead(url: URL, deps: AppDeps): Response {
  const endpoint = url.searchParams.get("endpoint");
  if (!endpoint) return json({ error: "endpoint query param required" }, 400);
  const prefs = deps.store.getPushPrefs(endpoint) ?? { agent: true, reviews: true, ci: true };
  return json({ categories: prefs });
}

/** POST /api/push/prefs {endpoint, categories} — update a device's category selection. */
async function pushPrefsWrite(req: Request, deps: AppDeps): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as {
    endpoint?: unknown;
    categories?: { agent?: unknown; reviews?: unknown; ci?: unknown };
  } | null;
  const c = body?.categories;
  if (
    !body ||
    typeof body.endpoint !== "string" ||
    !c ||
    typeof c.agent !== "boolean" ||
    typeof c.reviews !== "boolean" ||
    typeof c.ci !== "boolean"
  ) {
    return json({ error: "body must be {endpoint, categories:{agent,reviews,ci}}" }, 400);
  }
  const ok = deps.store.setPushPrefs(body.endpoint, {
    agent: c.agent,
    reviews: c.reviews,
    ci: c.ci,
  });
  // No row means the client thinks it's subscribed but the server has no record
  // (pruned/raced) — report it so the UI can revert rather than silently no-op.
  return ok ? json({ ok: true }) : json({ error: "no subscription for endpoint" }, 404);
}

// ── push administration: Settings → Notifications (#2696) ─────────────────
// APNs setup and the device list. Every route requires an INTERACTIVE operator session, like the
// access-token routes: a bearer token neither installs the push key nor reads who gets pushes.

/** How the Android app's User-Agent starts (android/…/ShepherdApp.kt). */
const ANDROID_APP_UA = "ShepherdAndroid/";

/** One registered device as the settings list shows it — never its endpoint or keys. */
function pushDeviceView(row: StoredPushSub) {
  const apns = parseApnsEndpoint(row.endpoint);
  return {
    id: pushDeviceId(row.endpoint),
    // Released Mac apps know only these two; the Android app is told apart by `platform`.
    kind: apns ? ("ios" as const) : ("web" as const),
    ...(!apns && row.ua.startsWith(ANDROID_APP_UA) ? { platform: "android" as const } : {}),
    environment: apns?.environment ?? null,
    userAgent: row.ua,
    locale: row.locale,
    createdAt: row.createdAt,
    registeredAt: row.registeredAt,
    categories: row.cats,
  };
}

function findPushDevice(deps: AppDeps, id: string): StoredPushSub | null {
  return deps.store.listPushSubs().find((row) => pushDeviceId(row.endpoint) === id) ?? null;
}

/** An inbound request's JSON body, or null when it is absent or malformed — callers validate it
 *  (answering 400) or treat a missing body as "no options". */
async function readJsonBody(req: Request): Promise<unknown> {
  return req.json().catch(() => null); // best-effort: malformed body → null; every caller validates it
}

/** The JSON-object body of a write, or the response refusing it (415 / 400 with `error`). */
async function readJsonObject(
  req: Request,
  error = "body must be an object",
): Promise<Record<string, unknown> | Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body: unknown = await readJsonBody(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error }, 400);
  return body as Record<string, unknown>;
}

/** PUT /api/push/apns/config — store APNs credentials. Each field is an optional string; a field
 *  left out keeps its stored value, `key` is the `.p8` PEM text. */
async function putApnsConfig(req: Request, settings: Pick<ApnsSettings, "save">) {
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  const input: ApnsSaveInput = {};
  for (const field of APNS_FIELDS) {
    const value = body[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return json({ error: `${field} must be a string` }, 400);
    input[field] = value;
  }
  const result = await settings.save(input);
  if ("error" in result) return json(result, result.error === "env_locked" ? 409 : 422);
  return json(result);
}

async function pushDevicePatch(req: Request, deps: AppDeps, row: StoredPushSub) {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as {
    categories?: { agent?: unknown; reviews?: unknown; ci?: unknown };
  } | null;
  const c = body?.categories;
  if (
    !c ||
    typeof c.agent !== "boolean" ||
    typeof c.reviews !== "boolean" ||
    typeof c.ci !== "boolean"
  ) {
    return json({ error: "body must be {categories:{agent,reviews,ci}}" }, 400);
  }
  const cats = { agent: c.agent, reviews: c.reviews, ci: c.ci };
  deps.store.setPushPrefs(row.endpoint, cats);
  return json(pushDeviceView({ ...row, cats }));
}

type PushAdminRoute = "config" | "devices" | "device" | "deviceTest";

// Table-driven like PUSH_ROUTES below; `match` sees the path after `/api/push/`.
const PUSH_ADMIN_ROUTES: {
  route: PushAdminRoute;
  methods: string[];
  match: (rest: string[]) => boolean;
}[] = [
  {
    route: "config",
    methods: ["GET", "PUT", "DELETE"],
    match: ([a, b, c]) => a === "apns" && b === "config" && !c,
  },
  { route: "devices", methods: ["GET"], match: ([a, b]) => a === "devices" && !b },
  {
    route: "device",
    methods: ["PATCH", "DELETE"],
    match: ([a, b, c]) => a === "devices" && !!b && !c,
  },
  {
    route: "deviceTest",
    methods: ["POST"],
    match: ([a, b, c, d]) => a === "devices" && !!b && c === "test" && !d,
  },
];

/** Which push-admin route a request names, or null to fall through (an unmatched method included,
 *  so it 404s at the tail instead of revealing the route with a 403). */
function pushAdminRoute(method: string, parts: string[]): PushAdminRoute | null {
  if (parts[0] !== "api" || parts[1] !== "push") return null;
  const rest = parts.slice(2);
  return PUSH_ADMIN_ROUTES.find((r) => r.methods.includes(method) && r.match(rest))?.route ?? null;
}

async function apnsConfigRoute({ req, deps }: Ctx): Promise<Response> {
  const settings = deps.apnsSettings;
  if (!settings) return json({ error: "native iOS push is not available" }, 503);
  if (req.method === "GET") return json(settings.status());
  if (req.method === "PUT") return putApnsConfig(req, settings);
  return json(await settings.remove());
}

async function pushDeviceRoute(
  { req, parts, deps }: Ctx,
  route: "device" | "deviceTest",
): Promise<Response> {
  const row = findPushDevice(deps, parts[3]!);
  if (!row) return json({ error: "not found" }, 404);
  if (route === "deviceTest") {
    if (!deps.push) return json({ error: "push is not available" }, 503);
    return json(await deps.push.testSend(row));
  }
  if (req.method === "PATCH") return pushDevicePatch(req, deps, row);
  deps.store.deletePushSub(row.endpoint);
  return json({ ok: true });
}

async function handlePushAdmin(ctx: Ctx): Promise<Response | null> {
  const route = pushAdminRoute(ctx.req.method, ctx.parts);
  if (!route) return null;
  const sessErr = requireOperatorSession(ctx.req);
  if (sessErr) return sessErr;
  if (route === "config") return apnsConfigRoute(ctx);
  if (route === "devices")
    return json({ devices: ctx.deps.store.listPushSubs().map(pushDeviceView) });
  return pushDeviceRoute(ctx, route);
}

// ── decision-model connection: Settings → Decision model (#3071) ─────────────
// The JEV key plus model, base URL and timeout. Every route requires an INTERACTIVE operator
// session, like push administration: a bearer token neither installs a billed credential nor
// learns where it is sent. No response ever carries the key.

/** The status Settings renders: the connection plus today's spend against the ceiling. */
function judgeConnectionView(deps: AppDeps, settings: Pick<JudgeSettings, "status">) {
  return { ...settings.status(), today: deps.judgeSpend?.today() ?? null };
}

/** The PUT body as save input — `timeoutMs` a number, every other field a string — or the 400
 *  naming the first field of the wrong type. */
function judgeSaveInput(body: Record<string, unknown>): JudgeSaveInput | Response {
  const input: Record<string, unknown> = {};
  for (const field of JUDGE_FIELDS) {
    const value = body[field];
    if (value === undefined) continue;
    const type = field === "timeoutMs" ? "number" : "string";
    if (typeof value !== type) return json({ error: `${field} must be a ${type}` }, 400);
    input[field] = value;
  }
  return input as JudgeSaveInput;
}

/** A refused save's status: the environment's field 409, an unreachable backend 502, else 422. */
const JUDGE_SAVE_ERROR_STATUS: Partial<Record<JudgeSaveErrorCode, number>> = {
  env_locked: 409,
  unreachable: 502,
};

/** PUT /api/judge/connection — every field optional. */
async function putJudgeConnection(
  req: Request,
  deps: AppDeps,
  settings: Pick<JudgeSettings, "save" | "status">,
): Promise<Response> {
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  const input = judgeSaveInput(body);
  if (input instanceof Response) return input;
  const result = await settings.save(input);
  if ("error" in result) return json(result, JUDGE_SAVE_ERROR_STATUS[result.error] ?? 422);
  return json(judgeConnectionView(deps, settings));
}

async function handleJudgeConnection({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "judge" || parts[2] !== "connection") return null;
  const verify = parts[3] === "verify" && parts.length === 4;
  if (!verify && parts.length !== 3) return null;
  // An unmatched method falls through so it 404s at the tail instead of revealing the route.
  if (verify ? req.method !== "POST" : !["GET", "PUT", "DELETE"].includes(req.method)) return null;
  const sessErr = requireOperatorSession(req);
  if (sessErr) return sessErr;
  const settings = deps.judgeSettings;
  if (!settings) return json({ error: "the decision model is not available" }, 503);
  if (verify) {
    const status = await settings.verify();
    if (!status) return json({ error: "no_key" }, 409);
    return json(judgeConnectionView(deps, settings));
  }
  if (req.method === "GET") return json(judgeConnectionView(deps, settings));
  if (req.method === "PUT") return putJudgeConnection(req, deps, settings);
  await settings.remove();
  return json(judgeConnectionView(deps, settings));
}

// ── Entire hosts: Settings → Workspace → Entire (#4763) ──────────────────────
// Like the decision model, every route requires an INTERACTIVE operator session: an agent or a
// bearer token must not store a credential or change the global git config. No response carries
// the secret.

type EntireSettings = NonNullable<AppDeps["entireConnection"]>;

const ENTIRE_ERROR_STATUS: Record<EntireErrorCode, number> = {
  host_invalid: 422,
  secret_invalid: 422,
  validity_invalid: 422,
  login_refused: 422,
  unreachable: 502,
  repos_failed: 502,
  forges_unreadable: 409,
  write_failed: 500,
  git_config_failed: 500,
  not_found: 404,
};

const entireReply = (r: object | EntireError): Response =>
  json(r, "error" in r ? ENTIRE_ERROR_STATUS[r.error] : 200);

/** The expiry row follows a change at once instead of at the next 6 h run. Not awaited: the save
 *  is done, and the probes take seconds. */
function recheckDiagnostics(deps: AppDeps): void {
  void deps.diagnostics
    ?.check(Date.now())
    .then((snapshot) => deps.events.emit("diagnostics:status", snapshot))
    .catch((err: unknown) => console.warn("[diagnostics] re-check failed:", err));
}

/** `{host, secret}`, plus `validDays` for a save; or the 400 naming the first wrong field. */
async function entireInput(
  req: Request,
  withDays: boolean,
): Promise<{ host: string; secret: string; validDays: number } | Response> {
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  const { host, secret, validDays } = body;
  if (typeof host !== "string") return json({ error: "host must be a string" }, 400);
  if (typeof secret !== "string") return json({ error: "secret must be a string" }, 400);
  if (withDays && typeof validDays !== "number")
    return json({ error: "validDays must be a number" }, 400);
  return { host, secret, validDays: validDays as number };
}

async function testEntire({ req }: Ctx, settings: EntireSettings): Promise<Response> {
  const input = await entireInput(req, false);
  return input instanceof Response ? input : entireReply(await settings.test(input));
}

async function saveEntire({ req, deps }: Ctx, settings: EntireSettings): Promise<Response> {
  const input = await entireInput(req, true);
  if (input instanceof Response) return input;
  const result = await settings.save(input);
  if (!("error" in result)) recheckDiagnostics(deps);
  return entireReply(result);
}

async function disconnectEntire({ parts, deps }: Ctx, settings: EntireSettings): Promise<Response> {
  const result = await settings.disconnect(parts[3]!);
  if (!("error" in result)) recheckDiagnostics(deps);
  return entireReply(result);
}

/** `METHOD path-below-/api/entire` → handler; `{host}` stands for one path segment. */
const ENTIRE_ROUTES: Record<string, (ctx: Ctx, settings: EntireSettings) => Promise<Response>> = {
  "GET connections": async (_ctx, settings) => entireReply(await settings.status()),
  "PUT connections": saveEntire,
  "POST connections/test": testEntire,
  "DELETE connections/{host}": disconnectEntire,
  "POST git-include": async (_ctx, settings) => entireReply(await settings.addGitInclude()),
};

async function handleEntireConnection(ctx: Ctx): Promise<Response | null> {
  const { req, parts, deps } = ctx;
  if (parts[0] !== "api" || parts[1] !== "entire") return null;
  const rest = parts.slice(2);
  if (req.method === "DELETE" && rest.length === 2) rest[1] = "{host}";
  // An unmatched method falls through so it 404s at the tail instead of revealing the route.
  const route = ENTIRE_ROUTES[`${req.method} ${rest.join("/")}`];
  if (!route) return null;
  const sessErr = requireOperatorSession(req);
  if (sessErr) return sessErr;
  if (!deps.entireConnection) return json({ error: "Entire settings are not available" }, 503);
  return route(ctx, deps.entireConnection);
}

// Table-driven so adding a push route doesn't grow handlePush's branch count.
const PUSH_ROUTES: {
  method: string;
  seg: string;
  run: (ctx: Ctx) => Response | Promise<Response>;
}[] = [
  {
    method: "GET",
    seg: "vapid",
    run: ({ deps }) => json({ publicKey: deps.push?.publicKey() ?? null }),
  },
  { method: "POST", seg: "subscribe", run: ({ req, deps }) => pushSubscribe(req, deps) },
  { method: "POST", seg: "unsubscribe", run: ({ req, deps }) => pushUnsubscribe(req, deps) },
  { method: "POST", seg: "apns", run: ({ req, deps }) => pushApnsRegister(req, deps) },
  { method: "GET", seg: "prefs", run: ({ url, deps }) => pushPrefsRead(url, deps) },
  { method: "POST", seg: "prefs", run: ({ req, deps }) => pushPrefsWrite(req, deps) },
];

async function handlePush(ctx: Ctx): Promise<Response | null> {
  const { req, parts } = ctx;
  if (parts[0] !== "api" || parts[1] !== "push") return null;
  if (parts[3]) return null; // every route here is one segment; deeper paths are someone else's
  const route = PUSH_ROUTES.find((r) => r.method === req.method && r.seg === parts[2]);
  return route ? route.run(ctx) : null;
}

/** Best-effort: stamp the drain claim label on a manually-linked issue so the board shows it's
 *  being worked and the drain won't double-spawn it. Fire-and-forget — failures must never affect
 *  the create response. Mirrors doSpawn's best-effort claim for the auto path. */
export async function claimLinkedIssue(
  forge: GitForge | null,
  issueNumber: number,
  log: { repoPath: string; via: string; desig?: string | null },
): Promise<void> {
  try {
    if (!forge?.addIssueLabel) return;
    await forge.addIssueLabel(issueNumber, ACTIVE_LABEL);
    logClaim("claim", log.repoPath, issueNumber, log); // #4025
  } catch (err) {
    console.warn(`[create] claim label for issue #${issueNumber} failed:`, err);
  }
}

/** 409 mappings for the clean-terminal fences (TerminalExistsError & friends, service.ts) and the
 *  Operator Assistant's verb fence, which mirrors them. `existingId` rides the singleton conflict
 *  so the UI can focus the already-open terminal. */
function terminalErrorResponse(e: unknown): Response | null {
  if (e instanceof ProviderHandoffError) return json({ error: e.message, code: e.code }, 409);
  if (e instanceof TerminalExistsError)
    return json({ error: "terminal_exists", existingId: e.existingId }, 409);
  if (e instanceof TerminalUnsupportedError) return json({ error: "terminal_unsupported" }, 409);
  if (e instanceof TerminalSessionError) return json({ error: "terminal_session" }, 409);
  if (e instanceof OperatorAssistantSessionError)
    return json({ error: "operator_assistant_session" }, 409);
  return null;
}

/** 422 for a model the logged-in Claude account is not entitled to (Mythos). */
function modelUnavailableJson(e: ModelUnavailableError): Response {
  return json({ error: e.message, code: "model_unavailable" }, 422);
}

/** Whether the logged-in Claude account has Mythos — any Mythos id, or exactly `model` when given;
 *  an unwired dep reads as unavailable. */
function mythosAvailable(deps: Ctx["deps"], model?: string): boolean {
  return deps.mythosAvailable?.(model) ?? false;
}

/** The 422 for saving a model setting the logged-in Claude account cannot spawn, else null.
 *  Setting values that are not a model ("auto", "default", "inherit") pass. */
function modelSettingUnavailable(value: string, deps: Ctx["deps"]): Response | null {
  if (!isMythosModel(value) || mythosAvailable(deps, value)) return null;
  return modelUnavailableJson(new ModelUnavailableError(value));
}

function codexFamilyErrorJson(e: CodexFamilyModelError): Response {
  return json(
    {
      error: e.message,
      code: `codex_family_${e.reason}`,
    },
    e.reason === "catalog" ? 502 : 422,
  );
}

/** The response for a failed relaunch/replace/variant spawn: 422 for a model the account lacks,
 *  otherwise a 502 carrying the real cause (or `fallback` when the throw had no message). */
function spawnFailureJson(e: unknown, fallback: string): Response {
  if (e instanceof CodexFamilyModelError) return codexFamilyErrorJson(e);
  if (e instanceof ModelUnavailableError) return modelUnavailableJson(e);
  return json({ error: e instanceof Error ? e.message : fallback }, 502);
}

/** Map a service.create() error to the appropriate Response.
 *  SandboxAutoRefused → 403; missing base ref → 422; agent_name_taken → 409;
 *  anything else → 502. */
function createErrorResponse(e: unknown): Response {
  if (isHerdrProtocolMismatch(e)) {
    console.warn("[herdr] task creation requires a server restart");
    return json({ error: "herdr_restart_required", code: "herdr_restart_required" }, 409);
  }
  const t = terminalErrorResponse(e);
  if (t) return t;
  // The operator cancelled a slow start. Not a failure: the worktree is already rolled back and
  // the dialog reopens with the prompt intact, so it carries a code rather than an error banner.
  if (e instanceof SpawnCanceled) return json({ error: e.message, code: "spawn_canceled" }, 409);
  if (e instanceof SandboxAutoRefused) return json({ error: e.holdReason }, 403);
  if (e instanceof WorktreeMissingBaseError) return json({ error: e.message }, 422);
  if (e instanceof CodexFamilyModelError) return codexFamilyErrorJson(e);
  if (e instanceof ModelUnavailableError) return modelUnavailableJson(e);
  // Another session is checked out at the path this name resolves to. Name selection normally
  // steps around that, so this is a conflict the operator resolves by retrying (which re-runs
  // selection), not a server fault — hence 409 rather than the 502 below.
  if (e instanceof WorktreeOccupiedError) return json({ error: e.message }, 409);
  // A moved session's branch could not be checked out here (stale push, diverged or in use).
  if (e instanceof ContinuationBranchError) return json({ error: e.message, code: e.code }, 409);
  // A bootstrap spawn whose House Stack did not resolve (#3109): the UI names the packages.
  if (e instanceof HouseStackUnresolvedError)
    return json({ error: e.message, code: "house_stack_unresolved", errors: e.errors }, 502);
  const msg = e instanceof Error ? e.message : "create failed";
  const taken = /agent_name_taken/.test(msg);
  return json({ error: taken ? "task name already in use, retry" : msg }, taken ? 409 : 502);
}

/** `afterSession` (#2589): resolve the predecessor (id or desig) to its session id. Not landed yet
 *  → park as an `after` hold (the 30s release tick spawns it once the PR lands). Already landed →
 *  create normally, without the field. Archived without landing would wait forever → 409. */
function afterGate(
  value: StandardCreateInput,
  deps: AppDeps,
  token?: VerifiedToken | null,
): StandardCreateInput | Response {
  const ref = value.afterSessionId;
  if (!ref) return value;
  const found = deps.store.get(ref) ?? deps.store.getByDesig(ref);
  // A repo-scoped token must not learn about tasks outside its grant: same answer as unknown.
  const pred = found && tokenRepoAllowed(token, found.repoPath) ? found : null;
  if (!pred) return json({ error: `no task ${ref}`, code: "after_not_found" }, 404);
  const prGit = (id: string) => deps.prCache?.get(id);
  if (predecessorLanded(deps.store, prGit, pred)) {
    return { ...value, afterSessionId: undefined };
  }
  if (pred.status === "archived")
    return json(
      { error: `${pred.desig} was archived without its PR landing`, code: "after_not_landed" },
      409,
    );
  return persistHeldTask({ ...value, afterSessionId: pred.id }, deps, "after");
}

function bindHeldCodexAccount(deps: AppDeps, id: string, input: StandardCreateInput): void {
  if (spawnProvider(deps.store.getRepoConfig(input.repoPath), input.agentProvider) !== "codex")
    return;
  const account = deps.codexAccountId?.();
  if (account) deps.store.setSetting(`codexHeldAccount:${id}`, account);
}

interface HeldTaskRef {
  id: string;
  count: number;
  reason: HeldReason;
}

function heldResponse(h: HeldTaskRef): Response {
  return json({ held: true, ...h }, 200);
}

/** Persist a held task and return the 200 response. */
function persistHeldTask(value: StandardCreateInput, deps: AppDeps, reason: HeldReason): Response {
  return heldResponse(holdTask(value, deps, reason));
}

/** Park `value` in held_tasks under `reason`. */
function holdTask(
  value: StandardCreateInput,
  deps: AppDeps,
  reason: HeldReason,
  id: string = randomUUID(),
): HeldTaskRef {
  const createdAt = Date.now();
  deps.store.addHeldTask({
    id,
    repoPath: value.repoPath,
    input: {
      ...value,
      agentProvider: spawnProvider(deps.store.getRepoConfig(value.repoPath), value.agentProvider),
    },
    createdAt,
    reason,
  });
  bindHeldCodexAccount(deps, id, value);
  const count = deps.store.countHeldTasks();
  deps.events.emit("held:changed", { count });
  return { id, count, reason };
}

/**
 * The pressure brake's start gate: while the host is short on memory a new task waits in the start
 * queue (src/start-queue-core.ts). Returns the id to hold it under, or null to start now.
 */
async function startHeldByPressure(
  value: StandardCreateInput,
  deps: AppDeps,
): Promise<string | null> {
  const id = randomUUID();
  const admitted = (await deps.heavySlot?.admitStart?.(taskStartEntry(id, value))) ?? true;
  return admitted ? null : id;
}

/** Queue/usage/capacity/memory hold gate: parks the task and returns its ref, or null to proceed. */
async function tryHoldNewTask(
  force: boolean,
  value: StandardCreateInput,
  deps: AppDeps,
  skipUsageHold = false,
): Promise<HeldTaskRef | null> {
  if (!force && queuedMustWait(value, deps)) return holdTask(value, deps, "queued");
  const provider = spawnProvider(deps.store.getRepoConfig(value.repoPath), value.agentProvider);
  if (provider === "codex") {
    if (deps.codexCapacity && !(await deps.codexCapacity()))
      return holdTask(value, deps, "capacity");
  } else if (!skipUsageHold) {
    const lim = deps.usageLimits.limits(Date.now());
    const s5h = lim.session5h?.pct ?? 0;
    const week = lim.week?.pct ?? 0;
    if (
      shouldHold({
        enabled: config.usageHoldEnabled,
        holdPct: config.usageHoldPct,
        session5hPct: s5h,
        weekPct: week,
        force,
      })
    )
      return holdTask(value, deps, "usage");
  }
  if (force) return null;
  const pressureId = await startHeldByPressure(value, deps);
  return pressureId ? holdTask(value, deps, "memory", pressureId) : null;
}

/** How {@link launchTask} ended: a session, a held task, or a create failure (`error`). */
export type LaunchOutcome =
  | { kind: "spawned"; session: Session }
  | { kind: "held"; held: HeldTaskRef }
  | { kind: "error"; error: unknown };

/**
 * The New Task launch tail shared by `POST /api/sessions` and the scheduler (#3469): the
 * usage-aware hold gate, the spawn, and plugin-refusal parking — so a scheduled run is held or
 * parked exactly like a manual one. Emits `session:new` on a spawn. Request-only concerns (auth,
 * issue routing, `--after`, the issue claim) stay with the caller.
 */
export async function launchTask(
  value: StandardCreateInput,
  deps: AppDeps,
  opts: { force?: boolean; skipUsageHold?: boolean; tracker?: () => SpawnPhaseTracker } = {},
): Promise<LaunchOutcome> {
  const held = await tryHoldNewTask(opts.force === true, value, deps, opts.skipUsageHold === true);
  if (held) return { kind: "held", held };
  // Built only now, so the spawn's measured phases start after the hold gate.
  const tracker = opts.tracker?.();
  if (tracker) registerSpawn(tracker);
  let session: Session;
  try {
    session = await deps.service.create(value, tracker);
  } catch (e) {
    // Plugin-refused create: park in held_tasks as a capacity hold for retry.
    if (e instanceof SandboxAutoRefused && e.cause instanceof PluginSpawnAborted) {
      return { kind: "held", held: holdTask(value, deps, "capacity") };
    }
    return { kind: "error", error: e };
  } finally {
    if (tracker) releaseSpawn(tracker.spawnId);
  }
  deps.events.emit("session:new", session);
  tracker?.complete(session.id);
  return { kind: "spawned", session };
}

/**
 * Header a client sends to watch (and cancel) its own spawn. Deliberately a header rather than a
 * body field: `validateCreate`'s value is what a usage-hold PERSISTS as a held task, so a spawn id
 * living in the body would be replayed — stale — whenever that task is finally spawned.
 */
const SPAWN_ID_HEADER = "x-shepherd-spawn-id";

/** Phase tracker for one create. With a valid spawn id the caller gets live `spawn:progress` events
 *  and can cancel; without one the spawn is still measured and still logs its phase line. */
function spawnTrackerFor(req: Request, deps: AppDeps): SpawnPhaseTracker {
  const raw = req.headers.get(SPAWN_ID_HEADER) ?? "";
  const spawnId = isValidSpawnId(raw) ? raw : undefined;
  return new SpawnPhaseTracker({
    spawnId,
    emit: spawnId ? (progress) => deps.events.emit("spawn:progress", progress) : undefined,
  });
}

// ── POST /api/placement — where a task would run and why (#2772) ──
//
// The form shows this before a task is submitted. It decides through the same `decide` as the
// create, so with the same readiness the create lands where the preview said. Nothing is stored or
// sent. `{active:false}` while no machine could take a task: then the form stays as it always was.
async function handlePlacementPreview(ctx: Ctx): Promise<Response | null> {
  const { req, parts, deps, token } = ctx;
  if (parts[0] !== "api" || parts[1] !== "placement" || parts[2] || req.method !== "POST") {
    return null;
  }
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const target = splitTarget(await readJsonBody(req), deps.store);
  if ("error" in target) return json({ error: target.error }, 400);
  const parsed = validatePlacementPreview(target.body, config.repoRoot);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const { repoPath, requirements } = parsed.value;
  const repoErr = repositoryInputError(token, { repoPath });
  if (repoErr) return repoErr;
  const named = target.instanceId !== null && !target.self;
  if (!named && !placementActive(remoteInstances(deps).list())) return json({ active: false });
  const project = repoRemoteSlug(deps.resolveForge?.(repoPath));
  const { machines, withoutCheckout } = await runOnMachines(deps, project);
  const listed = { machines, withoutCheckout };
  if (named && !project) return json({ active: true, refusal: PROJECT_UNKNOWN, ...listed });
  // Whether the task's requirements can change the choice (#2773) — New Task waits on the read only
  // then. A named machine is the operator's pick.
  const deriveRequirements = target.instanceId === null && (await derivationMatters(deps, project));
  const preferredId = parsed.value.useRepoDefault
    ? deps.store.getLocalRepoConfig(repoPath).defaultTaskInstanceId
    : null;
  const decision = await decide(deps, {
    requirements,
    project,
    override: target.instanceId,
    preferredId,
  });
  if (decision.ok) {
    const { placement, wait } = decision;
    return json({ active: true, placement, ...(wait && { wait }), deriveRequirements, ...listed });
  }
  return json({
    active: true,
    refusal: placementRefusal(decision.refusal).body,
    deriveRequirements,
    ...listed,
  });
}

/** The machines a create may name for this project (#2776): this instance first, then every
 *  connected machine whose platform is released — what the web form lists from
 *  GET /api/remote-instances, which a native app's token cannot read. `withoutCheckout` names those
 *  without a checkout of the project: a task sent there clones it first. Without a forge slug the
 *  project can be neither matched nor cloned elsewhere, so only this instance is listed. */
async function runOnMachines(
  deps: AppDeps,
  project: string | undefined,
): Promise<{ machines: SessionHost[]; withoutCheckout: string[] }> {
  const local = await localMachineView(deps, false);
  const remote = remoteMachineViews(remoteInstances(deps).list(), project).filter(
    (m) => m.connected && m.released && (m.hasProject || m.cloneable),
  );
  return {
    machines: [local.host, ...remote.map((m) => m.host)],
    withoutCheckout: remote.filter((m) => !m.hasProject).map((m) => m.host.instanceId),
  };
}

// ── POST /api/requirements/derive — what a task calls for, read from its description (#2773) ──
//
// New Task asks this while the operator is still writing, so the helper's seconds pass before the
// task is submitted. It reads whenever a machine is connected — even while every machine verifies
// the same, so the chips always say what the task needs; with none connected the answer is
// `skipped` and nothing is spawned. The answer is data from the capability vocabulary —
// or the alternatives to ask the operator about — never model prose; a failure derives nothing.
// `POST /api/sessions` never derives: explicit requirements win, and a create never waits on this.
async function handleRequirementsDerive(ctx: Ctx): Promise<Response | null> {
  const { req, parts, deps, token } = ctx;
  if (parts[0] !== "api" || parts[1] !== "requirements" || parts[2] !== "derive" || parts[3]) {
    return null;
  }
  if (req.method !== "POST") return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const parsed = validateRequirementsDerive(await readJsonBody(req), config.repoRoot);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const { repoPath, task } = parsed.value;
  const repoErr = repositoryInputError(token, { repoPath });
  if (repoErr) return repoErr;
  const skipped: RequirementsDerivation = { status: "skipped" };
  if (!placementActive(remoteInstances(deps).list())) return json(skipped);
  if (!deps.deriveTaskRequirements) return json({ status: "failed", cause: "unavailable" });
  return json(await deps.deriveTaskRequirements(task, req.signal));
}

// ── POST /api/protected-path-proposals {repo, limit?} — seed the protected list (#4599) ──
//
// Lists the repo's last `limit` merged PRs, has a transient helper sort them into risk tiers and
// answers the riskiest tier's files the repo's list doesn't already cover. Suggestions only:
// nothing is written — the operator accepts each path through the repo-config PUT. Malformed
// helper output is no proposals (`ok`), not an error; a helper that can't start or never answers
// is `failed`. One run per repo at a time.
const proposalRunsInFlight = new Set<string>();

function parseProposalLimit(v: unknown): number | null {
  if (v === undefined || v === null) return PROPOSAL_LIMIT_DEFAULT;
  if (typeof v !== "number" || !Number.isInteger(v)) return null;
  return v >= PROPOSAL_LIMIT_MIN && v <= PROPOSAL_LIMIT_MAX ? v : null;
}

/** The proposals request's repo dir and PR count, or the 400 refusing it. */
function proposalTarget(body: Record<string, unknown>): { dir: string; limit: number } | Response {
  const dir = safeRepoDir(typeof body.repo === "string" ? body.repo : "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const limit = parseProposalLimit(body.limit);
  if (limit === null) {
    return json(
      { error: `limit must be an integer ${PROPOSAL_LIMIT_MIN}–${PROPOSAL_LIMIT_MAX}` },
      400,
    );
  }
  return { dir, limit };
}

/** List, classify, propose — the run itself, once the request is validated and claimed. */
async function runProposals(
  deps: AppDeps,
  forge: Required<Pick<GitForge, "listMergedPrs">>,
  dir: string,
  limit: number,
  signal: AbortSignal,
): Promise<Response> {
  let prs: MergedPr[];
  try {
    prs = await forge.listMergedPrs(limit);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return json({ error: `could not list merged pull requests: ${why}` }, 502);
  }
  if (prs.length === 0) return json({ status: "ok", scanned: 0, proposals: [] });
  if (!deps.classifyMergedPrs) return json({ status: "failed", cause: "unavailable" });
  const result = await deps.classifyMergedPrs(prs, signal);
  if (result.status === "failed") return json(result);
  const globs = effectiveProtectedPaths(repoConfigSvc(deps).read(dir));
  return json({
    status: "ok",
    scanned: prs.length,
    proposals: buildProposals(prs, result.tiers, globs),
  });
}

async function handleProtectedPathProposals(ctx: Ctx): Promise<Response | null> {
  const { req, parts, deps, token } = ctx;
  if (parts[0] !== "api" || parts[1] !== "protected-path-proposals" || parts[2]) return null;
  if (req.method !== "POST") return null;
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  const target = proposalTarget(body);
  if (target instanceof Response) return target;
  const { dir, limit } = target;
  const repoErr = repositoryInputError(token, { repoPath: dir });
  if (repoErr) return repoErr;
  const forge = deps.resolveForge?.(dir) ?? null;
  const listMergedPrs = forge?.listMergedPrs?.bind(forge);
  if (!listMergedPrs) {
    return json({ error: "this repo's forge cannot list merged pull requests" }, 409);
  }
  if (proposalRunsInFlight.has(dir)) return json({ error: "proposals already running" }, 409);
  proposalRunsInFlight.add(dir);
  try {
    return await runProposals(deps, { listMergedPrs }, dir, limit, req.signal);
  } finally {
    proposalRunsInFlight.delete(dir);
  }
}

// ── cancel an in-flight spawn: POST /api/spawns/:spawnId/cancel ──
//
// Separate from the create request on purpose — that request is the thing being cancelled, and it
// is still open. Answers 200 either way: `canceled: false` means the agent came up first, which is
// an outcome, not an error.
async function handleSpawnCancel({ req, parts }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "spawns") return null;
  if (req.method !== "POST" || !parts[2] || parts[3] !== "cancel" || parts[4]) return null;
  if (!isValidSpawnId(parts[2])) return json({ error: "invalid spawn id" }, 400);
  const outcome = cancelSpawn(parts[2]);
  if (outcome === "unknown") return json({ error: "no such spawn in flight" }, 404);
  return json({ canceled: outcome === "canceled" });
}

/** Readiness at acceptance (#2770): a create that names requirements is checked against a fresh
 *  probe of this instance. Any unmet one is refused by name (422) — nothing is held or started. */
async function refuseMissingCapabilities(
  value: CreateSessionInput,
  deps: AppDeps,
): Promise<Response | null> {
  const requirements = "requirements" in value ? value.requirements : undefined;
  if (!requirements) return null;
  const missing = await capabilities(deps).verify(requirements);
  if (missing.length === 0) return null;
  return json({ error: describeMissing(missing), code: "missing_capabilities", missing }, 422);
}

// POST /api/sessions — create a session.
async function handleSessionCreate(ctx: Ctx): Promise<Response | null> {
  const { req, parts, deps } = ctx;
  if (!(req.method === "POST" && !parts[2])) return null;
  const b = firstRunBlock();
  if (b) return b;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const dispatchId = readDispatchKey(req.headers.get(IDEMPOTENCY_KEY_HEADER));
  if (dispatchId === null) return json({ error: "invalid Idempotency-Key" }, 400);
  const raw: unknown = await readJsonBody(req);
  // The machine is chosen BEFORE any local check (#2763): a task for a connected machine never
  // reaches this machine's path validation, hold gate or spawn.
  const target = splitTarget(raw, deps.store);
  if ("error" in target) return json({ error: target.error }, 400);
  return onePerKey(deps.store, dispatchId, () => routeCreate(ctx, raw, target, dispatchId));
}

/** Keyed creates running in this process, per store and Idempotency-Key (#2772). The next one
 *  under the same key waits for it and then follows it wherever it went, so a machine choice that
 *  changes in between can never send one key here AND to a machine. */
const keyedCreates = new WeakMap<object, Map<string, Promise<unknown>>>();

async function onePerKey<T>(
  store: object,
  key: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (key === undefined) return run();
  let running = keyedCreates.get(store);
  if (!running) keyedCreates.set(store, (running = new Map()));
  const mine = (running.get(key) ?? Promise.resolve()).then(run, run);
  running.set(key, mine);
  try {
    return await mine;
  } finally {
    if (running.get(key) === mine) running.delete(key);
  }
}

/** A parsed create, from here on: a keyed retry follows its first submission, a named machine gets
 *  it, anything else is validated here and placed (#2772). */
async function routeCreate(
  ctx: Ctx,
  raw: unknown,
  target: CreateTarget,
  dispatchId: string | undefined,
): Promise<Response> {
  const { req, deps, token } = ctx;
  const chosen = routeChosenMachine(ctx, raw, target, dispatchId);
  if (chosen) return chosen;
  const body = target.body;
  const result = validateCreate(body, config.repoRoot);
  if (!result.ok) return json({ error: result.error }, 400);
  const repoErr = repositoryInputError(token, result.value);
  if (repoErr) return repoErr;
  const value = await routeDependent(ctx, result.value, {
    body: isRecord(body) ? body : {},
    raw,
    dispatchId,
    here: target.self,
  });
  if (value instanceof Response) return value;
  // A dependent task (#2589) whose predecessor runs here stays here and waits on it locally.
  const self = target.self || (value.terminal !== true && !!value.afterSessionId);
  const placed = await placeCreate(ctx, value, { self, raw, dispatchId });
  if (placed instanceof Response) return placed;
  const create = () => createValidatedSession(req, body, placed, deps, token);
  if (dispatchId === undefined) return create();
  // Keyed (#2761): reserved now — after validation and the repo grant, before the hold gate and
  // the spawn — so a retry or a concurrent duplicate replays this outcome instead of running again.
  const claim = { id: dispatchId, payloadHash: payloadHash(raw), repoPath: result.value.repoPath };
  return runDispatch(deps.store, claim, create);
}

/** A create whose machine is already chosen: a keyed retry goes where its first submission went
 *  (#2772) — whatever a choice would say now — and a named machine gets it. Null otherwise. */
function routeChosenMachine(
  ctx: Ctx,
  raw: unknown,
  target: CreateTarget,
  dispatchId: string | undefined,
): Promise<Response> | null {
  const sentTo = dispatchId && ctx.deps.store.getRemoteDispatchByKey(dispatchId)?.instanceId;
  const named = target.instanceId !== null && !target.self ? target.instanceId : null;
  const instanceId = sentTo || named;
  if (!instanceId) return null;
  // A dependent task (#2589) runs where its predecessor runs, so naming a machine is refused. A
  // keyed retry follows its first submission, which may have gone to the predecessor's machine.
  if (!sentTo && isRecord(target.body) && target.body.afterSession != null)
    return Promise.resolve(
      json(
        {
          error: "afterSession tasks run on their predecessor's machine; drop target",
          code: "after_remote",
        },
        400,
      ),
    );
  return createOnMachine(ctx, {
    body: target.body as Record<string, unknown>,
    instanceId,
    raw,
    clientKey: dispatchId,
  });
}

/** `afterSession` (#2589) for a create no machine was named for: the predecessor here or on a
 *  connected machine (#3633). One here comes back as its session id, so the task stays and waits
 *  here. One on a machine takes the task there, waiting on it by session id — that machine numbers
 *  its own tasks. A create naming this machine (`here`, as every forwarded one does) is never
 *  placed again, so it resolves here only. A repo-scoped token sees no machines' sessions, as in
 *  `GET /api/sessions`. */
async function routeDependent(
  ctx: Ctx,
  value: CreateSessionInput,
  req: {
    body: Record<string, unknown>;
    raw: unknown;
    dispatchId: string | undefined;
    here: boolean;
  },
): Promise<CreateSessionInput | Response> {
  if (value.terminal === true || !value.afterSessionId) return value;
  const { deps, token } = ctx;
  const ref = value.afterSessionId;
  // A repo-scoped token must not learn about tasks outside its grant: same answer as unknown.
  const granted = (s: Session | null) => (s && tokenRepoAllowed(token, s.repoPath) ? s : null);
  const local = {
    byId: granted(deps.store.get(ref)),
    byDesig: granted(deps.store.getByDesig(ref)),
  };
  const seesMachines = !req.here && (!token || token.repoPaths === null);
  const mirrored = seesMachines ? (deps.remoteSessions?.list() ?? []) : [];
  const match = resolvePredecessor(ref, local, mirrored);
  switch (match.kind) {
    case "none":
      return json({ error: `no task ${ref}`, code: "after_not_found" }, 404);
    case "local":
      return { ...value, afterSessionId: match.session.id };
    case "ambiguous": {
      const where = [...(match.local ? ["this machine"] : []), ...match.hosts].join(", ");
      return json(
        {
          error: `${ref} names more than one task (${where}); pass its session id`,
          code: "after_ambiguous",
        },
        409,
      );
    }
    case "remote":
      return createOnMachine(ctx, {
        body: { ...req.body, afterSession: match.session.id },
        instanceId: match.session.host.instanceId,
        raw: req.raw,
        clientKey: req.dispatchId,
      });
  }
}

type CreateTarget =
  | { body: unknown; instanceId: null; self: false }
  | { body: Record<string, unknown>; instanceId: string; self: boolean };

/** A create body's `target` (#2763): the machine the submitter named — this instance (`self`) or a
 *  connected one — or none (`instanceId` null): then the task is placed automatically (#2772). The
 *  body comes back without it, so `target` never reaches the local validator, a held task or the
 *  spawn. */
function splitTarget(raw: unknown, store: AppDeps["store"]): CreateTarget | { error: string } {
  if (!isRecord(raw) || !("target" in raw)) return { body: raw, instanceId: null, self: false };
  const { target, ...body } = raw;
  if (
    !isRecord(target) ||
    Object.keys(target).length !== 1 ||
    typeof target.instanceId !== "string" ||
    !target.instanceId
  ) {
    return { error: "target must be {instanceId: string}" };
  }
  const self = target.instanceId === instanceIdentity(store).instanceId;
  return { body, instanceId: target.instanceId, self };
}

// ── automatic machine choice (#2772) ───────────────────────────────────────
// The create route and `POST /api/placement` decide through the same `decide`, so the form's
// preview and the create agree on the same readiness. See `remote-instances/decide.ts` (shared
// with the drain) and `remote-instances/placement.ts`.

/** What `remote-instances/decide.ts` reads, from this server's deps. */
function decideDeps(deps: AppDeps): DecideDeps {
  return {
    store: deps.store,
    capabilities: capabilities(deps),
    instances: remoteInstances(deps),
    platform: hostPlatform(deps),
    load: () => localLoad(deps),
  };
}

function localMachineView(deps: AppDeps, refresh: boolean): Promise<MachineView> {
  return localMachineViewOf(decideDeps(deps), refresh);
}

/** Whether reading a task's requirements can change where it runs (#2773), over the same views the
 *  choice decides over. */
async function derivationMatters(deps: AppDeps, project: string | undefined): Promise<boolean> {
  const local = await localMachineView(deps, true);
  const machines = remoteMachineViews(remoteInstances(deps).list(), project);
  return choiceDependsOn([local, ...machines], DERIVABLE_CAPABILITIES);
}

function decide(deps: AppDeps, input: PlaceInput): Promise<PlacementDecision> {
  return decideOver(decideDeps(deps), input);
}

const REMOTE_UNFIT_CODES = new Set<string>([
  "remote_target_unknown",
  "remote_target_unavailable",
  "remote_target_unreleased",
  "remote_project_missing",
]);

/** A refused choice as the create answers it and the preview shows it: status and body. The codes
 *  the dispatcher shares keep its wording; the others name what is missing or out of reach. */
function placementRefusal(refusal: PlacementRefusal): {
  status: number;
  body: Record<string, unknown>;
} {
  if (REMOTE_UNFIT_CODES.has(refusal.code)) {
    const r = refusal as Extract<PlacementRefusal, { reason: string | null }>;
    const { status, error } = REMOTE_REFUSAL[r.code];
    return {
      status,
      body: {
        error,
        code: r.code,
        ...(r.reason && { reason: r.reason }),
        ...(r.host && { host: r.host }),
      },
    };
  }
  const own = refusal as Exclude<PlacementRefusal, { reason: string | null }>;
  return { status: 422, body: { error: describeRefusal(own), ...own } };
}

const PROJECT_UNKNOWN = {
  error: "this project has no forge identity another machine could match it by",
  code: "remote_project_unknown",
};

/**
 * Where a validated local create runs (#2772). Unplaced — exactly as before — for a clean terminal,
 * a keyed submission already made here, or while no machine could take a task. Named this machine:
 * runs here, keeping a coordinator's record of the choice (or recording the operator's). Otherwise
 * placed: here (the input then carries its record), on a connected machine (sent there, the
 * outcome answered), or refused with the reason.
 */
async function placeCreate(
  ctx: Ctx,
  value: CreateSessionInput,
  req: { self: boolean; raw: unknown; dispatchId: string | undefined },
): Promise<CreateSessionInput | Response> {
  const { deps } = ctx;
  if (value.terminal === true) return value;
  const { placement: sent, ...input } = value;
  if (req.dispatchId && deps.store.getDispatch(req.dispatchId)) return input;
  const active = placementActive(remoteInstances(deps).list());
  if (req.self) {
    // A coordinator's record names this machine as its target; anything else is not one.
    const own = instanceIdentity(deps.store).instanceId;
    const record = sent?.target.instanceId === own ? sent : undefined;
    return record || active
      ? { ...input, placement: record ?? (await manualHere(deps, input)) }
      : input;
  }
  if (!active) return input;
  const project = repoRemoteSlug(deps.resolveForge?.(input.repoPath));
  const decision = await decide(deps, {
    requirements: input.requirements ?? [],
    project,
    override: null,
  });
  if (!decision.ok) {
    const { status, body } = placementRefusal(decision.refusal);
    return json(body, status);
  }
  const { placement, wait } = decision;
  if (placement.target.instanceId === instanceIdentity(deps.store).instanceId) {
    return { ...input, placement };
  }
  // Out of reach (#2775): stored here, sent once that machine can take it — never elsewhere.
  return createOnMachine(ctx, {
    body: isRecord(req.raw) ? req.raw : {},
    instanceId: placement.target.instanceId,
    raw: req.raw,
    clientKey: req.dispatchId,
    placement,
    wait: wait !== undefined,
  });
}

/** The record of the operator naming this machine. */
async function manualHere(
  deps: AppDeps,
  input: { requirements?: Capability[] },
): Promise<Placement> {
  const here = await localMachineView(deps, false);
  return placementRecord(
    here,
    {
      requirements: input.requirements ?? [],
      by: { instanceId: here.host.instanceId, name: here.host.name },
      now: Date.now(),
    },
    {
      mode: "manual",
      basis: "manual",
      preferred: null,
      load: loadDecision(here, here, Date.now()),
    },
  );
}

/** A repo's identity across machines: its forge slug — for a fork the clone origin, since a fork's
 *  `slug` is its upstream. */
function repoRemoteSlug(forge: GitForge | null | undefined): string | undefined {
  return forge?.originSlug ?? forge?.slug ?? undefined;
}

/** The lower-case host of the `origin` that names a repo's project — `repoRemoteSlug`'s, or a
 *  lightweight checkout's parsed `origin` (its `originSlug`). With the slug it identifies the
 *  repository across machines, so one owner/repo on github.com and on an Enterprise host stay
 *  apart. Undefined without a project. */
function repoRemoteHost(
  forge: GitForge | null | undefined,
  lightweightOrigin: ReturnType<typeof parseRemote>,
): string | undefined {
  if (lightweightOrigin) return lightweightOrigin.host.toLowerCase();
  return repoRemoteSlug(forge) ? (forge?.originHost ?? undefined) : undefined;
}

const REMOTE_REFUSAL: Record<RemoteRefusalCode, { status: number; error: string }> = {
  remote_target_unknown: { status: 422, error: "no connected machine has this instance ID" },
  remote_target_unavailable: {
    status: 409,
    error: "the machine is not reachable right now; nothing was started",
  },
  remote_target_unreleased: {
    status: 422,
    error: "the machine's platform is not released for tasks yet; nothing was started",
  },
  remote_project_missing: { status: 422, error: "the machine has no checkout of this project" },
  dispatch_payload_mismatch: {
    status: 409,
    error: "this Idempotency-Key was already used with a different request body",
  },
};

function keyReusedResponse(): Response {
  const { status, error } = REMOTE_REFUSAL.dispatch_payload_mismatch;
  return json({ error, code: "dispatch_payload_mismatch" }, status);
}

/** The record a task for a machine goes out with (#2772): the automatic choice's, none for a keyed
 *  retry (it goes out as it was first sent), else the manual choice of the machine named in
 *  `target` — or the response refusing it, when that machine does not fit. */
async function machinePlacement(
  deps: AppDeps,
  value: CreateSessionInput,
  req: { instanceId: string; placement?: Placement; retry: boolean; project: string },
): Promise<Placement | undefined | Response> {
  if (req.placement || req.retry) return req.placement;
  const requirements = "requirements" in value ? (value.requirements ?? []) : [];
  const { instanceId: override, project } = req;
  const decision = await decide(deps, { requirements, project, override });
  if (decision.ok) return decision.placement;
  const { status, body } = placementRefusal(decision.refusal);
  return json(body, status);
}

/**
 * POST /api/sessions for a connected machine (#2763): named in `target`, chosen automatically
 * (#2772, `placement` given) or a keyed retry of a dispatch already sent. The WHOLE session starts
 * there. General inputs are validated here exactly like a local create and need the same grant; a
 * named machine must fit (#2772) — connected, released, the requirements verified; one without a
 * checkout clones the project first — and paths, holds and the sandbox are the machine's to check. Nothing starts here and
 * no local event is emitted — the session reaches this Shepherd's herd through the machine's mirror
 * (#2762).
 */
async function createOnMachine(
  { deps, token }: Ctx,
  req: {
    raw: unknown;
    body: Record<string, unknown>;
    instanceId: string;
    clientKey: string | undefined;
    placement?: Placement;
    /** The machine is out of reach (#2775): store the task to wait for it, send nothing. */
    wait?: boolean;
  },
): Promise<Response> {
  const result = validateCreate(req.body, config.repoRoot, { remote: true });
  if (!result.ok) return json({ error: result.error }, 400);
  const repoErr =
    repositoryInputError(token, result.value) ?? tokenRemoteProfileError(token, result.value);
  if (repoErr) return repoErr;
  if (req.clientKey && deps.store.getDispatch(req.clientKey)) return keyReusedResponse();
  const project = repoRemoteSlug(deps.resolveForge?.(result.value.repoPath));
  if (!project) return json(PROJECT_UNKNOWN, 422);
  const retry = req.clientKey !== undefined && !!deps.store.getRemoteDispatchByKey(req.clientKey);
  const placement = await machinePlacement(deps, result.value, { ...req, retry, project });
  if (placement instanceof Response) return placement;
  // Attachments go as the files validated above (#2766); the dispatcher uploads them there.
  const images = result.value.terminal === true ? [] : result.value.images;
  const dispatcher = remoteDispatcher(deps);
  const outcome = await (req.wait ? dispatcher.wait : dispatcher.submit).call(dispatcher, {
    clientKey: req.clientKey,
    instanceId: req.instanceId,
    project,
    // This Shepherd's record of the choice replaces anything the submitter sent as one.
    body: { ...req.body, ...(images.length > 0 && { images }), placement },
    payloadHash: payloadHash(req.raw),
  });
  return remoteOutcomeResponse(outcome);
}

/** What a client sees of a remote dispatch: the machine's session or hold annotated with `host`,
 *  its refusal with the reason, attachments that did not get there (nothing was sent), "no
 *  answer" with the key to send it again under, that it was canceled — for good, or with the
 *  cancel still on its way to the machine — or that it waits here for its machine (#2775). A wait
 *  answers like a hold, `waiting: true` and the dispatch added: queued, not started, wherever a
 *  client does not know the difference yet. */
function remoteOutcomeResponse(o: RemoteOutcome): Response {
  switch (o.kind) {
    case "started":
      return json(o.session, 201);
    case "held":
      return json(
        {
          held: true,
          id: o.id,
          count: o.count,
          ...(o.reason && { reason: o.reason }),
          host: o.host,
        },
        200,
      );
    case "waiting":
      return json(
        {
          held: true,
          waiting: true,
          id: o.dispatch.id,
          count: o.count,
          host: o.dispatch.host,
          dispatch: o.dispatch,
        },
        200,
      );
    case "rejected":
      return json(
        {
          error: o.reason,
          code: "remote_rejected",
          remoteStatus: o.remoteStatus,
          ...(o.remoteCode && { remoteCode: o.remoteCode }),
          host: o.host,
        },
        422,
      );
    case "unknown":
      return json(
        {
          error: `no answer from ${o.host.name} after sending; the task may have started there. This Shepherd keeps asking ${o.host.name} and shows the outcome; sending it again with the same Idempotency-Key is safe — it never starts twice.`,
          code: "remote_dispatch_unknown",
          dispatchId: o.dispatchKey,
          host: o.host,
        },
        504,
      );
    case "upload_failed":
      return json({ error: o.reason, code: "remote_upload_failed", host: o.host }, 502);
    case "clone_failed":
      // `error` is the machine's clone error code (`clonerepo_failed_auth`, …); nothing was sent.
      return json({ error: o.error, code: REMOTE_CLONE_FAILED, host: o.host }, 502);
    case "canceled":
      return json(
        {
          error: `this task was canceled before ${o.host.name} confirmed it; it never starts under this Idempotency-Key`,
          code: "remote_dispatch_canceled",
          host: o.host,
        },
        409,
      );
    case "cancel_pending":
      return json(
        {
          error: `this task was canceled here, but ${o.host.name} has not confirmed the cancel yet: if the task reached it first, it may be running there. It is not sent again; GET /api/remote-dispatches shows how it ends`,
          code: "remote_dispatch_cancel_pending",
          host: o.host,
        },
        409,
      );
    case "refused": {
      const { status, error } = REMOTE_REFUSAL[o.code];
      return json({ error, code: o.code, ...(o.reason && { reason: o.reason }) }, status);
    }
  }
}

/** The create itself, once the request is validated and authorized: terminal, held or spawned. */
async function createValidatedSession(
  req: Request,
  body: unknown,
  value: CreateSessionInput,
  deps: AppDeps,
  token?: VerifiedToken | null,
): Promise<Response> {
  // Readiness (#2770) first, inside a keyed dispatch: a refusal settles the key like any failed
  // start, so a retry replays it (error and code intact) rather than re-checking a used key.
  const refused = await refuseMissingCapabilities(value, deps);
  if (refused) return refused;

  // Clean-terminal union arm: no usage-hold gate (a bare shell spends no agent budget) and no
  // issue claim — straight to create. Singleton/preflight conflicts map to 409 in
  // createErrorResponse (terminal_exists carries existingId so the UI can focus it).
  if (value.terminal === true) {
    try {
      const t = await deps.service.create(value);
      deps.events.emit("session:new", t);
      return json(t, 201);
    } catch (e) {
      return createErrorResponse(e);
    }
  }

  // #4697: a prompt that says "work issue #N" links that issue, so it is claimed below.
  value = await linkPromptIssue(value, deps);

  // #3245: a linked issue naming another `Target repo:` starts there (claim stays here).
  const routed = await routeIssueCreate(value, deps);
  if (routed instanceof Response) return routed;
  // The routed repo needs the token's grant too — routing must not promote a body into authority.
  const routedErr = repositoryInputError(token, routed);
  if (routedErr) return routedErr;
  const profileErr = tokenProfileError(token, routed, deps);
  if (profileErr) return profileErr;
  value = routed;

  // ── --after dependency gate (#2589) ────────────────────────────────────────
  const after = afterGate(value, deps, token);
  if (after instanceof Response) return after;
  value = after;

  // ── usage-aware hold gate → spawn (shared with the scheduler, #3469) ────────
  const force = isRecord(body) && body.force === true;
  const launched = await launchTask(value, deps, {
    force,
    tracker: () => spawnTrackerFor(req, deps),
  });
  if (launched.kind === "held") return heldResponse(launched.held);
  // create shells out to herdr (and git); surface the real reason instead of a
  // bare 500 so the New Task dialog can show it.
  if (launched.kind === "error") return createErrorResponse(launched.error);
  const s = launched.session;
  // A human linked an issue: stamp the drain claim so the board reflects it's being
  // worked and the drain won't double-spawn it. Deferred (macrotask) + best-effort:
  // addIssueLabel shells out synchronously via execFileSync, so merely not awaiting
  // would still block this tick — setTimeout(0) lets json(s, 201) flush first.
  if (value.issueRef) {
    const repoPath = value.issueRepoPath ?? value.repoPath; // #3245: the issue's tracker
    const { issueRef } = value;
    const log = { repoPath, via: "create", desig: s.desig };
    setTimeout(
      () => void claimLinkedIssue(deps.resolveForge?.(repoPath) ?? null, issueRef.number, log),
      0,
    );
  }
  return json(s, 201);
}

async function sessionUsageRead(id: string, deps: AppDeps): Promise<Response> {
  const s = deps.store.get(id);
  return s ? json(await sessionUsageDto(s, deps.store)) : json({ error: "not found" }, 404);
}

async function sessionActivityRead(id: string, deps: AppDeps): Promise<Response> {
  const s = deps.store.get(id);
  if (!s) return json({ error: "not found" }, 404);
  // Provider dispatch (#1992): a Codex session writes no ~/.claude/projects JSONL at all, so
  // resolving one would yield a path that never exists — which degrades to [] and leaves the
  // Activity tab silently empty. Its transcript is a rollout under $CODEX_HOME, located by the
  // session's native id in either checkout mode (none captured yet → [], never a cwd guess; see
  // the locator).
  if ((s.agentProvider ?? "claude") === "codex") {
    const rollout = codexTranscripts(deps).pathFor(s);
    return json(rollout ? await codexSessionActivity(rollout) : []);
  }
  // pre-feature session (no pinned id) → no transcript to read.
  // spawnAccountDir MUST be passed (#1990): a spawn-account session writes its JSONL under
  // <account>/projects (see src/usage.ts) — omitting it resolves a nonexistent path, which
  // sessionActivity() degrades to [], so the Activity tab silently shows nothing.
  const path = s.claudeSessionId
    ? jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir)
    : "";
  return json(path ? await sessionActivity(path) : []);
}

/** Default and ceiling for `?limit` on GET /api/sessions/:id/messages. */
const MESSAGES_DEFAULT_LIMIT = 5;
const MESSAGES_MAX_LIMIT = 100;

// An agent's last text messages and whether its turn ended on a question (#2585) — what an
// orchestrator steering sessions over the CLI needs instead of SSHing in for the transcript.
// Agent prose, so NOT in any token-scope allowlist: `full` only (src/token-scopes.ts).
async function sessionMessagesRead(id: string, url: URL, deps: AppDeps): Promise<Response> {
  const s = deps.store.get(id);
  if (!s) return json({ error: "not found" }, 404);
  // Same per-provider path ladder as the Activity read: a Codex session has a rollout, not JSONL.
  const path = transcriptPathFor(s, deps);
  const raw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = Number.isNaN(raw)
    ? MESSAGES_DEFAULT_LIMIT
    : Math.min(Math.max(raw, 0), MESSAGES_MAX_LIMIT);
  const flag = (name: string) => ["1", "true"].includes(url.searchParams.get(name) ?? "");
  const q = { limit, includeUser: flag("includeUser"), includeTools: flag("includeTools") };
  const block = deps.blocks?.snapshot()[id];
  const tracker = deps.codexQuestions;
  const loadAnswers =
    path && tracker && s.operatorAssistant && s.agentProvider === "codex"
      ? () => tracker.answered(s, path)
      : undefined;
  return json(
    await sessionMessages(s, path, q, block?.asks ?? (block?.ask ? [block.ask] : []), loadAnswers),
  );
}

async function sessionDiffRead(id: string, url: URL, deps: AppDeps): Promise<Response> {
  const s = deps.store.get(id);
  if (!s) return json({ error: "not found" }, 404);
  try {
    // Diff against the PR's actual base (so it matches the PR's "Files changed" even when
    // the PR targets a non-default branch), falling back to the session's stored baseBranch.
    const { base } = await resolveDiffBase(s, deps.prCache, deps.resolveForge);
    const worktree = ["1", "true"].includes(url.searchParams.get("worktree") ?? "");
    return json(
      toSessionDiff(await computeDiff(s.worktreePath, base, s.branch, s.repoPath, { worktree })),
    );
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "diff failed" }, 500);
  }
}

// Per-line Diff-tab annotations (#1699): agent reasoning anchored to changed lines (from the
// transcript) + Critic findings routed to per-file / panel banners. Best-effort chrome — a
// sibling of /diff so its heavier computation (transcript parse + anchoring) can never block or
// break the diff itself. The client fetches it on diff-load + manual refresh, NOT on the 15s poll.
// Uses the SAME base the tab renders; findings are already scope-filtered at critic time, so the
// builder re-routes (never re-drops). Any failure degrades to an empty list, never a tab error.
async function sessionDiffAnnotationsRead(id: string, deps: AppDeps): Promise<Response> {
  const s = deps.store.get(id);
  if (!s) return json({ error: "not found" }, 404);
  try {
    const { base } = await resolveDiffBase(s, deps.prCache, deps.resolveForge);
    const diff = await computeDiff(s.worktreePath, base, s.branch, s.repoPath); // structured hunks (not toSessionDiff)
    // spawnAccountDir MUST be passed: a spawn-account session writes its JSONL under
    // <account>/projects (see src/usage.ts) — omitting it resolves a nonexistent path and
    // silently yields no agent notes. Matches poller/recap/reaper.
    const transcriptPath = s.claudeSessionId
      ? jsonlPathFor(s.worktreePath, s.claudeSessionId, s.spawnAccountDir)
      : "";
    const findings = deps.store.getReview(id)?.findings ?? [];
    return json({
      notes: buildDiffNotes({
        files: diff.files,
        worktreePath: s.worktreePath,
        transcriptPath,
        findings,
      }),
    });
  } catch {
    return json({ notes: [] });
  }
}

function withProviderHandoff(s: Session, deps: AppDeps): Session {
  const record = deps.store.getProviderHandoff?.(s.id);
  return record
    ? {
        ...s,
        providerHandoff: providerHandoffStatus(record),
      }
    : s;
}

async function sessionRead(key: string, deps: AppDeps): Promise<Response> {
  // By id or designation, archived included: `TASK-1490` is what an operator or the CLI holds (#2590).
  let s = sessionByTaskKey(key, deps);
  if (!s) return json({ error: "not found" }, 404);
  await deps.service.observeProviderHandoff?.(s.id);
  s = withProviderHandoff(s, deps);
  const phase = await sessionPhases(deps).phaseOf(s);
  if (s.status === "archived") return json({ ...s, phase });
  return json({
    ...s,
    hasScratchpadFiles: await scratchpadHasFiles(s.worktreePath, s.claudeSessionId),
    postgresDb: hasPostgresDb(deps, s.id),
    phase,
  });
}

// Attach the transient, derived `hasScratchpadFiles` flag (#1164) to each ACTIVE session in
// parallel — the cheap signal the UI's Files tab is gated on. Archived sessions keep their bare
// row (the scratchpad is out of scope post-archive). Not persisted: computed at serialize time.
async function withScratchpadFlags(
  sessions: Session[],
  deps: AppDeps,
): Promise<Array<Session & { hasScratchpadFiles?: boolean; postgresDb?: boolean }>> {
  return Promise.all(
    sessions.map(async (s) =>
      s.status === "archived"
        ? s
        : {
            ...s,
            hasScratchpadFiles: await scratchpadHasFiles(s.worktreePath, s.claudeSessionId),
            postgresDb: hasPostgresDb(deps, s.id),
          },
    ),
  );
}

/** Transient `postgresDb` (#4240): the session holds an active clone DB — gates the card menu's
 *  promote item. Live updates ride `session:postgres`. */
function hasPostgresDb(deps: AppDeps, id: string): boolean {
  return deps.store.getPostgresLease(id)?.state === "active";
}

// Recently-archived sessions for the Done lens, each enriched with the web URL of its
// linked forge issue (when derivable). The archived session row carries `issueNumber` but
// no URL, and the live GitState.issueUrl is keyed by *active* session id — gone once
// archived — so we derive it here. Forge `webUrl` is resolved once per unique repoPath
// (not per session): the window can hold many sessions across a few repos, and the first
// resolveForge() call per dir shells out to git on a cold cache. Warm cache → no shell-out.
// The PR the session had when it was archived (#3892) rides along as `prNumber` / `prUrl`.
function doneSessionsWithForgeLinks(
  deps: AppDeps,
): Array<Session & { issueUrl?: string; prNumber?: number; prUrl?: string }> {
  const sessions = deps.store
    .listDoneSessions(Date.now() - DONE_LENS_WINDOW_MS)
    .filter((s) => !isOperatorAssistant(s));
  const repoWebUrl = new Map<string, string | null>();
  for (const path of new Set(sessions.map((s) => s.repoPath)))
    repoWebUrl.set(path, deps.resolveForge?.(path)?.webUrl ?? null);
  const prs = deps.store.archivedPrs(sessions.map((s) => s.id));
  return sessions.map((s) => {
    const issueUrl = buildIssueUrl(repoWebUrl.get(s.repoPath), s.issueNumber);
    const pr = prs.get(s.id);
    return {
      ...s,
      ...(issueUrl ? { issueUrl } : {}),
      ...(pr ? { prNumber: pr.number } : {}),
      ...(pr?.url ? { prUrl: pr.url } : {}),
    };
  });
}

// GET reads on /api/sessions[/:id[/usage|/activity|/messages|/diff|/leftovers]].
/** Literal `GET /api/sessions/<name>` lists. Neither is in the read-scope allowlist (`full`-only). */
const SESSION_LISTS = new Map<string, (ctx: Ctx) => Response>([
  // "Done" lens: sessions archived within the last DONE_LENS_WINDOW_MS or still owing post-merge
  // steps, newest-first.
  ["done", ({ req, deps }) => conditionalSnapshot(req, doneSessionsWithForgeLinks(deps))],
  // Every archived session, newest-first (`shepherd sessions list --all`, #2590).
  [
    "archived",
    ({ deps }) => json(deps.store.listArchivedSessions().filter((s) => !isOperatorAssistant(s))),
  ],
]);

/** GET /api/sessions/:id/steer-log — who typed into the session and when (Shepherd's steers vs
 *  the operator), as channel kinds only, never the text. */
async function handleSessionSteerLog({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[3] !== "steer-log" || parts[4] !== undefined) return null;
  if (!deps.store.get(parts[2]!)) return json({ error: "not found" }, 404);
  return json(steerLog(deps.store.listSessionSteers(parts[2]!)));
}

/**
 * Sessions of connected machines (#2762), appended after the local ones. Left out for
 * `?host=local` — another Shepherd mirroring this one asks for its own sessions only, so two
 * machines connected to each other never pass references back and forth — and for a token
 * restricted to repositories, whose grants name local paths only.
 */
function mirroredSessions(url: URL, deps: AppDeps, token: VerifiedToken | null | undefined) {
  return reachesMachines(url, token) ? (deps.remoteSessions?.list() ?? []) : [];
}

/** Whether a request reaches the sessions of connected machines — see `mirroredSessions`. */
function reachesMachines(url: URL, token: VerifiedToken | null | undefined): boolean {
  return url.searchParams.get("host") !== "local" && (!token || token.repoPaths === null);
}

/** `GET /api/sessions`: the active local sessions the caller may see, then mirrored ones. A
 *  mirroring Shepherd's snapshot (`?host=local`) also refreshes the name it is listed under (#3056). */
async function sessionListRead({ req, url, deps, token }: Ctx): Promise<Response> {
  if (url.searchParams.get("host") === "local")
    incomingMirrors(deps).refresh(token?.id ?? null, parseMirrorClaim(req.headers));
  const local = await sessionPhases(deps).withPhases(
    await withScratchpadFlags(
      deps.store
        .list({ activeOnly: true })
        .map((s) => withProviderHandoff(s, deps))
        // The Operator Assistant is not herd work: its own route serves it (#1446).
        .filter(
          (session) => !isOperatorAssistant(session) && tokenRepoAllowed(token, session.repoPath),
        ),
      deps,
    ),
  );
  const remote = mirroredSessions(url, deps, token);
  return conditionalSnapshot(req, remote.length > 0 ? [...local, ...remote] : local);
}

async function handleProviderHandoffRead({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET") return null;
  if (parts[2] && parts[3] === "provider-handoffs" && parts[4] && !parts[5]) {
    const record = deps.store.getProviderHandoff?.(parts[2], parts[4]);
    if (!record) return json({ error: "not found" }, 404);
    try {
      return json(handoffPage(record.packet, url.searchParams.get("cursor")));
    } catch {
      return json({ error: "invalid cursor" }, 400);
    }
  }
  return null;
}

async function handleSessionReads(ctx: Ctx): Promise<Response | null> {
  const { req, parts, url, deps } = ctx;
  if (req.method !== "GET") return null;
  if (!parts[2]) return sessionListRead(ctx);
  // Must precede the bare sessionRead fall-through so "done"/"archived" aren't read as session ids.
  const list = parts[3] ? undefined : SESSION_LISTS.get(parts[2]);
  if (list) return list(ctx);
  if (parts[3] === "usage") return sessionUsageRead(parts[2], deps);
  if (parts[3] === "activity") return sessionActivityRead(parts[2], deps);
  if (parts[3] === "messages") return sessionMessagesRead(parts[2], url, deps);
  // What this spawn's assembled system prompt cost, block by block (issue #1999). 404 when the
  // session predates the instrument or its spawn recorded nothing.
  if (parts[3] === "prompt-budget") {
    const record = deps.store.getSessionPromptBudget(parts[2]);
    return record ? json(record) : json({ error: "not found" }, 404);
  }
  // annotations must precede the bare `diff` check (which matches parts[3]==="diff" regardless).
  if (parts[3] === "diff" && parts[4] === "annotations")
    return sessionDiffAnnotationsRead(parts[2], deps);
  if (parts[3] === "diff") return sessionDiffRead(parts[2], url, deps);
  // Leftover subprocesses/proxies that would survive this session's close. An OBJECT, not
  // the bare array it used to be: on a host where detection is dead the array is `[]`,
  // indistinguishable from "nothing is running", and the close-confirm would tell the
  // operator the session is clean while it leaks its dev server (#1923). The flag is what
  // lets the client say "cannot tell" instead.
  if (parts[3] === "leftovers")
    return json({
      leftovers: deps.service.leftovers(parts[2]),
      probesUnavailable: deps.service.leftoverProbesUnavailable(),
    });
  if (!parts[3]) return sessionRead(parts[2], deps);
  return null;
}

// ── whole-session export, keyed on the Task-ID (issue #1268) ───────────────────────────────────
//   GET /api/tasks/:key/export      → { meta, transcript, diff } in ONE call
//   GET /api/tasks/:key/transcript  → the untruncated raw JSONL as a download
// `:key` is whatever identifier the caller happens to hold: `TASK-435`, the bare `435`, or the
// session UUID. Archived sessions included — post-hoc analysis is the point of the endpoint.
//
// Auth: registered in the main app ONLY, so it inherits the same cookie/bearer gate as the
// /api/sessions/:id/* reads. It is deliberately NOT in `isAgentIngressRoute`: that loopback
// ingress is auth-EXEMPT by design, and a full transcript is the most sensitive read in the API —
// exposing it there would let any spawned agent dump another session's whole history.

/** Resolve the `:key` path segment to a session: UUID first (exact primary key), then designation. */
function sessionByTaskKey(key: string, deps: AppDeps): Session | null {
  return deps.store.get(key) ?? deps.store.getByDesig(key);
}

/** Stream the full JSONL — what a `truncated` bundle points the caller at. */
async function taskTranscriptDownload(s: Session): Promise<Response> {
  const { path, unavailable } = resolveTranscript(s);
  if (!path) return json({ error: "not found", reason: unavailable }, 404);
  const f = Bun.file(path);
  // Probe before streaming: a Response over a missing BunFile fails at consume time, which would
  // surface as a broken download rather than the honest reason the bundle reports.
  if (!(await f.exists())) return json({ error: "not found", reason: "file-missing" }, 404);
  return new Response(f, {
    headers: {
      "content-type": "application/x-ndjson",
      "content-disposition": attachmentDisposition(`${s.desig}.jsonl`),
    },
  });
}

async function handleTaskExport({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "tasks") return null;
  const key = parts[2];
  if (!key || parts[4]) return null;
  if (parts[3] !== "export" && parts[3] !== "transcript") return null;

  const s = sessionByTaskKey(key, deps);
  // The Operator Assistant is not a task, so it has no task export (#1446).
  if (!s || isOperatorAssistant(s)) return json({ error: "not found" }, 404);
  if (parts[3] === "transcript") return taskTranscriptDownload(s);
  return json(
    await buildTaskExport(s, {
      usage: await sessionUsageDto(s, deps.store),
      prCache: deps.prCache,
      resolveForge: deps.resolveForge,
    }),
  );
}

// ── scratchpad file browser: GET /api/sessions/:id/scratchpad[?path=] (list)
//                            GET /api/sessions/:id/scratchpad/download?path= (file) ──
// Read-only browse + single-file download, rooted at and realpath-contained to the session's
// OWN scratchpad dir (#1164), with the session's operator attachments overlaid as a synthetic
// `attachments/` subtree that resolves against `<worktree>/.shepherd-uploads` (#1717). Live
// sessions only: 404 on a missing/archived session. `path` is relative to the merged root;
// containment (per root) is enforced in src/scratchpad.ts.
// Stream one contained scratchpad file as an attachment download.
async function scratchpadDownload(s: Session, rel: string): Promise<Response> {
  const file = await resolveScratchpadOrAttachmentFile(s.worktreePath, s.claudeSessionId, rel);
  if (!file) return json({ error: "not found" }, 404);
  const f = Bun.file(file);
  return new Response(f, {
    headers: {
      "content-type": f.type || "application/octet-stream",
      "content-disposition": attachmentDisposition(basename(file)),
    },
  });
}

// List one scratchpad directory. A missing ROOT for a started session (agent hasn't written
// yet) returns a synthetic empty listing so the Files tab doesn't error before the first
// upload/write; a missing non-root path still 404s.
async function scratchpadList(s: Session, rel: string): Promise<Response> {
  const listing = await listScratchpadMerged(s.worktreePath, s.claudeSessionId, rel);
  if (listing) return json(listing);
  if (rel === "" && s.claudeSessionId) return json({ path: "", parent: null, entries: [] });
  return json({ error: "not found" }, 404);
}

// Host path of the session's scratchpad root, for the task-id menu's "Copy scratchpad path". The
// dir may not exist yet (agent hasn't written); never created here. 404 without a claude session id.
async function scratchpadRoot(s: Session): Promise<Response> {
  if (!s.claudeSessionId) return json({ error: "not found" }, 404);
  return json({ path: await existingScratchpadDir(s.worktreePath, s.claudeSessionId) });
}

async function handleSessionScratchpad({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[3] !== "scratchpad") return null;
  const s = deps.store.get(parts[2] ?? "");
  if (!s || s.status === "archived") return json({ error: "not found" }, 404);
  const rel = url.searchParams.get("path") ?? "";
  if (parts[4] === "download") return scratchpadDownload(s, rel);
  if (parts[4] === "root") return scratchpadRoot(s);
  if (!parts[4]) return scratchpadList(s, rel);
  return null;
}

// ── worktree file browser: GET /api/sessions/:id/worktree[?path=] (list)
//                           GET /api/sessions/:id/worktree/download?path= (file) ──
// Read-only browse + single-file download, rooted at and realpath-contained to the session's
// worktree. `.git` is hidden; out-of-root symlinks are surfaced disabled. Live sessions only:
// 404 on a missing/archived session. Containment is enforced in src/worktree-files.ts.
async function worktreeDownload(s: Session, rel: string): Promise<Response> {
  const file = await resolveWorktreeFile(s.worktreePath, rel);
  if (!file) return json({ error: "not found" }, 404);
  // Always octet-stream: it is an attachment, and the contract promises one media type whatever
  // the extension (Bun.file().type would say text/markdown for a plan file).
  return new Response(Bun.file(file), {
    headers: {
      "content-type": "application/octet-stream",
      "content-disposition": attachmentDisposition(basename(file)),
    },
  });
}

async function worktreeList(s: Session, rel: string): Promise<Response> {
  const listing = await listWorktree(s.worktreePath, rel);
  if (listing) return json(listing);
  return json({ error: "not found" }, 404);
}

// Live git state of the worktree against its base (#2587): fork point, behind/ahead, unpushed
// commits, dirty. Base resolution matches /diff. git failure → 500, like /diff.
async function worktreeStatusRead(s: Session, deps: AppDeps): Promise<Response> {
  try {
    const { base } = await resolveDiffBase(s, deps.prCache, deps.resolveForge);
    return json(await computeWorktreeStatus(s.worktreePath, base, s.branch, s.repoPath));
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "worktree status failed" }, 500);
  }
}

// ── host-path locate: GET /api/sessions/:id/files/locate?path= (#3997) ──
// Maps an absolute host path (or `~/…`) an agent linked in chat to the session's scratchpad or
// worktree, so the chat can open it in the Files tab. Returns a location, never bytes. A path
// outside both roots is a read-only `host` target only when the session itself reported it and
// it passes src/host-file.ts's guards (#4017); otherwise 404. Web-UI-only: deliberately not in
// contracts/openapi.yaml. Live sessions only.
//
// ── reported host file: GET /api/sessions/:id/files/host?path= (#4017) ──
// The text of such a `host` target, `{ path, size, text }`. Every refusal is the same 404.
// Not in any token-scope allowlist, so `full` only (src/token-scopes.ts).
function hostLookup(s: Session, deps: AppDeps): HostLookup {
  return { transcriptPath: transcriptPathFor(s, deps), provider: s.agentProvider ?? "claude" };
}

async function sessionHostFileRead(s: Session, deps: AppDeps, path: string): Promise<Response> {
  const hit = await resolveHostFile(path, hostLookup(s, deps));
  const text = hit ? await readHostFile(hit) : null;
  if (!hit || text === null) return json({ error: "not found" }, 404);
  return json({ path: hit.path, size: hit.size, text });
}

async function handleSessionFileLocate({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  const op = parts[4];
  if (req.method !== "GET" || parts[3] !== "files" || parts[5]) return null;
  if (op !== "locate" && op !== "host") return null;
  const s = deps.store.get(parts[2] ?? "");
  if (!s || s.status === "archived") return json({ error: "not found" }, 404);
  const path = url.searchParams.get("path") ?? "";
  if (op === "host") return sessionHostFileRead(s, deps, path);
  const hit = await locateSessionFile(s.worktreePath, s.claudeSessionId, path, hostLookup(s, deps));
  return hit ? json(hit) : json({ error: "not found" }, 404);
}

async function handleSessionWorktree({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[3] !== "worktree") return null;
  const s = deps.store.get(parts[2] ?? "");
  if (!s || s.status === "archived") return json({ error: "not found" }, 404);
  const rel = url.searchParams.get("path") ?? "";
  if (parts[4] === "download") return worktreeDownload(s, rel);
  if (parts[4] === "status" && !parts[5]) return worktreeStatusRead(s, deps);
  if (!parts[4]) return worktreeList(s, rel);
  return null;
}

// ── scratchpad upload: POST /api/sessions/:id/scratchpad/upload[?path=] ──
// Accepts any binary file (no MIME restriction) up to MAX_UPLOAD_BYTES. The `?path` param
// is a relative subdir within the scratchpad root (default: root). The scratchpad root is
// created on demand (start-of-session path). Live sessions only; 404 on archived/unknown.
async function handleSessionScratchpadUpload({
  req,
  parts,
  url,
  deps,
}: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[3] === "scratchpad" && parts[4] === "upload")) return null;
  const s = deps.store.get(parts[2] ?? "");
  if (!s || s.status === "archived") return json({ error: "not found" }, 404);

  const file = await parseUploadFile(req);
  if (file instanceof Response) return file;

  if (file.size > (deps.maxUploadBytes ?? MAX_UPLOAD_BYTES))
    return json({ error: "file too large" }, 413);

  const rel = url.searchParams.get("path") ?? "";
  const dir = await resolveScratchpadUploadDir(s.worktreePath, s.claudeSessionId, rel);
  if (!dir) return json({ error: "not found" }, 404);

  const placed = await placeScratchpadUpload(dir.rootReal, dir.dirReal, file.name);
  if (!placed) return json({ error: "not found" }, 404);

  // Write through the descriptor the exclusive, no-follow create returned — never by path.
  try {
    await Bun.write(Bun.file(placed.handle.fd), file);
  } finally {
    await placed.handle.close();
  }
  return json({ path: placed.rel });
}

// Active sessions whose cached PR state is "merged" — the set "clear all merged"
// operates on. Reads the same prCache snapshot the UI partitions on, so server and
// client agree on what "merged" means without extra `gh` calls. Shelved sessions are left out:
// shelving promises the session stays until unshelved (the herd shows them in Shelved, not Merged).
function mergedSessionIds(deps: AppDeps): string[] {
  const git = deps.prCache?.snapshot() ?? {};
  return deps.store
    .list({ activeOnly: true })
    .filter((s) => git[s.id]?.state === "merged" && !isShelved(s))
    .map((s) => s.id);
}

// /api/sessions/clear-merged — bulk-close every merged-branch session.
//   GET  → { ids, leftovers, leftoversById, probesUnavailable } summary feeding the confirm
//     modal. `leftoversById` lets the modal total just the subset it is about to clear (the
//     herd's repo filter vs every repo). The flag says the leftover count is "unknown" rather
//     than "zero" (#1923) — without it a broken host reads as a clean one and the batch clear
//     leaks every dev server.
//   POST {ids} → archive the merged subset, terminating each one's leftover
//     subprocesses. The client ids are intersected with the server's merged set
//     (re-validation) so a stale snapshot can never archive a still-live session;
//     an absent or non-array `ids` falls back to the full merged set (an explicit
//     empty array clears nothing). Returns what was actually cleared. Registered
//     before the generic :id handlers so the literal "clear-merged" segment is never
//     mistaken for a session id — including a 405 on DELETE/PUT so it can't fall
//     through to handleSessionDelete and emit a spurious archived event.
// Across machines (#2765): both verbs also ask every connected machine for its own part
// (`?host=local` there, so mutually connected machines never loop) and answer `machines` — one
// outcome per machine. GET's ids include the reachable machines' merged sessions; POST hands each
// machine the requested ids that are its sessions (all of its merged set when `ids` is absent),
// and `partial` is true when a machine gave no usable answer. GET's `probesUnavailable` is true when
// any part can't detect leftovers; `localProbesUnavailable` and `machines[].probesUnavailable` say
// which (#3694).
async function handleSessionsClearMerged({
  req,
  parts,
  url,
  deps,
  token,
}: Ctx): Promise<Response | null> {
  if (parts[2] !== "clear-merged" || parts[3]) return null;
  const merged = new Set(mergedSessionIds(deps));
  const machines = reachesMachines(url, token) ? (deps.remoteSessions?.machines() ?? []) : [];
  if (req.method === "GET") {
    const ids = [...merged];
    const leftoversById = Object.fromEntries(
      ids.map((id) => [id, deps.service.leftovers(id).length]),
    );
    const leftovers = ids.reduce((n, id) => n + leftoversById[id]!, 0);
    const probesUnavailable = deps.service.leftoverProbesUnavailable();
    return json(
      await clearMergedSummaryAcross(
        { ids, leftovers, leftoversById, probesUnavailable },
        machines,
      ),
    );
  }
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  const body = (await readJsonBody(req)) as { ids?: unknown } | null;
  const explicit = Array.isArray(body?.ids)
    ? (body!.ids as unknown[]).filter((x): x is string => typeof x === "string")
    : null;
  const requested = explicit ?? [...merged];
  const target = requested.filter((id) => merged.has(id)); // merged-only, no matter what was sent
  const { cleared, leftovers } = await deps.service.archiveMany(target, "merged");
  for (const id of cleared) {
    deps.prCache?.drop(id);
    deps.events.emit("session:archived", { id });
  }
  // `machines` is empty when this request may not reach them (`?host=local`, a restricted token):
  // then no id is handed to a machine either.
  const groups =
    explicit === null
      ? machines.map((route) => ({ route, ids: null }))
      : machines.length > 0
        ? idsByMachine(explicit, deps)
        : [];
  return json(await clearMergedAcross({ cleared, leftovers }, groups));
}

/** The ids that name a session mirrored from a machine, grouped per machine. A local session
 *  with the same id wins, as on every session route. */
function idsByMachine(ids: string[], deps: AppDeps): { route: MachineRoute; ids: string[] }[] {
  const groups = new Map<string, { route: MachineRoute; ids: string[] }>();
  for (const id of ids) {
    const route = deps.store.get(id) ? null : deps.remoteSessions?.route(id);
    if (!route) continue;
    const group = groups.get(route.host.instanceId);
    if (group) group.ids.push(id);
    else groups.set(route.host.instanceId, { route, ids: [id] });
  }
  return [...groups.values()];
}

// DELETE /api/sessions/:id — archive. An optional `{reap: string[]}` body lists the
// leftover keys (from GET …/leftovers) the operator chose to terminate alongside.
async function handleSessionDelete({ req, parts, deps }: Ctx): Promise<Response | null> {
  // `!parts[3]`: archive owns `DELETE /api/sessions/:id` and NOTHING below it. Without the guard
  // this claims every DELETE under the session — so a sub-resource delete (e.g. retracting one
  // amendment) would silently archive the whole session instead.
  if (!(req.method === "DELETE" && parts[2] && !parts[3])) return null;
  const body = (await readJsonBody(req)) as { reap?: unknown } | null;
  const reap = Array.isArray(body?.reap)
    ? (body!.reap as unknown[]).filter((x): x is string => typeof x === "string")
    : undefined;
  await archiveAndAnnounce(deps, parts[2], reap);
  return json({ ok: true });
}

/** Archive a session and fan the teardown out: drop its PR-cache entry and emit
 *  `session:archived`, which the UI and every live-session consumer listen for. Shared by the
 *  operator's archive route and a scheduled run closing itself as a no-op. Throws (after logging)
 *  when the archive fails, without the fan-out. */
async function archiveAndAnnounce(
  deps: Pick<AppDeps, "service" | "prCache" | "events">,
  id: string,
  reap?: string[],
  reason?: SessionArchiveReason,
): Promise<void> {
  try {
    // Omit an absent reason so the service applies its own default.
    await (reason ? deps.service.archive(id, reap, reason) : deps.service.archive(id, reap));
  } catch (err) {
    // The dispatch seam still answers the JSON 500; this line is what survives the toast.
    console.warn(
      `[archive] session ${id} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
  deps.prCache?.drop(id);
  deps.events.emit("session:archived", { id });
}

/** #3016: 409 for a state-changing action on a session whose archive is running
 *  (`SessionService.isClosing`) — a reply, resume, relaunch or shelve would act on a session being
 *  torn down. Reads pass; archiving it again (DELETE) joins the running archive; a settle request
 *  answers for itself. */
function closingRefusal({ req, parts, deps }: Ctx): Response | null {
  const id = parts[2];
  if (!id || !parts[3] || parts[3] === "settle-integrated") return null;
  if (req.method === "GET" || req.method === "HEAD" || req.method === "DELETE") return null;
  // Optional: route tests stand in a partial service, or none.
  if (!deps.service?.isClosing?.(id)) return null;
  return json({ error: "this session is being archived", code: "session_closing" }, 409);
}

// POST /api/sessions/:id/settle-integrated {prNumber?} — #3016: the leading machine of an epic asks
// this one to settle a child it ran here, whose PR the leader merged into the epic branch. This
// machine checks everything itself (src/integrated-child-settle.ts). 200 {settled: true} (with
// `already: true` when it was archived before),
// 404 {code: "session_not_found"}, 409 {code} with what speaks against it now.
async function handleSessionSettleIntegrated({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "settle-integrated" && !parts[4]))
    return null;
  const settler = deps.integratedChildSettler;
  if (!settler) return json({ error: "not found" }, 404);
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { prNumber?: unknown } | null;
  const pr = body?.prNumber;
  if (
    body === null ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    (pr !== undefined && !(typeof pr === "number" && Number.isInteger(pr) && pr > 0))
  )
    return json({ error: "body must be {prNumber?: positive integer}" }, 400);
  const out = await settler.settle(parts[2], pr as number | undefined);
  switch (out.kind) {
    case "settled":
      return json({ settled: true });
    case "already":
      return json({ settled: true, already: true });
    case "not_found":
      return json({ error: "not found", code: "session_not_found" }, 404);
    case "refused":
      return json({ error: `not settled: ${out.code}`, code: out.code }, 409);
  }
}

// POST /api/sessions/:id/reply — steer a running session.
async function handleSessionReply({
  req,
  parts,
  deps,
  agentIngress,
}: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "reply")) return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = await readJsonBody(req);
  if (!body || typeof (body as { text?: unknown }).text !== "string") {
    return json({ error: "body must be {text: string}" }, 400);
  }
  // operatorReply() is the human free-text boundary: unknown ids, unreachable herdr, dead Claude,
  // and dead non-isolated Codex panes return false (→ 404 here). A dead isolated Codex pane resumes
  // first because Codex exits after each turn; `resume: true` (the PR row's Rebase / Fix CI) asks
  // for that resume-first delivery for any provider. The boundary also injects the epic-authoring
  // notice once per session when the message signals epic intent (#1405). Internal steers keep
  // calling service.reply() directly, so they never trip that path.
  const { text, resume, lasting } = body as { text: string; resume?: unknown; lasting?: unknown };
  const refused = lasting === true ? lastingRefusal(deps, parts[2], text, agentIngress) : null;
  if (refused) return refused;
  try {
    const delivered =
      resume === true
        ? await deps.service.operatorReply(parts[2], text, text, { resume: true })
        : await deps.service.operatorReply(parts[2], text);
    if (!delivered) return json({ error: "not found" }, 404);
  } catch (error) {
    if (error instanceof ReplyPastedNotSubmittedError)
      return json({ error: error.message, code: "reply_pasted_not_submitted" }, 409);
    throw error;
  }
  // A reply to an approved planning session is the go-ahead given in chat (#2586) — from the
  // operator only. A skip-auth caller (the agent ingress, the Operator Assistant's in-process
  // session_steer) may steer but never release: plan_release and queue_approve are gated apart.
  if (!agentIngress) deps.service.releasePlanOnOperatorReply(parts[2]);
  // #4590: a lasting steer is stored only once it was delivered. False only when a concurrent
  // lasting steer took the last slot after the check above.
  const stored = lasting === true ? !!deps.store.addLastingConstraint(parts[2], text.trim()) : null;
  // Delivered is not "may build": say whether the plan gate still holds it, and why (#4311).
  return json({
    ok: true,
    hold: sessionExecutionHold(deps, parts[2]),
    ...(stored === null ? {} : { lasting: stored }),
  });
}

/** Why a steer marked lasting (#4590) must not go out, checked BEFORE delivery so a refusal never
 *  leaves a delivered-but-unstored steer: operator only, bounded text, bounded count. */
function lastingRefusal(
  deps: AppDeps,
  id: string,
  text: string,
  agentIngress: boolean | undefined,
): Response | null {
  if (agentIngress)
    return json(
      { error: "only the operator can mark a steer lasting", code: "lasting_operator_only" },
      403,
    );
  if (text.trim().length > LASTING_MAX_CHARS)
    return json(
      {
        error: `a lasting steer is at most ${LASTING_MAX_CHARS} characters`,
        code: "lasting_too_long",
      },
      400,
    );
  if (deps.store.listLastingConstraints(id).length >= LASTING_MAX_ITEMS)
    return json(
      {
        error: `this session already keeps ${LASTING_MAX_ITEMS} lasting steers`,
        code: "lasting_full",
      },
      409,
    );
  return null;
}

// ── lasting steer constraints (issue #4590) ─────────────────────────────────
//   GET    /api/sessions/:id/lasting-constraints        → {constraints}
//   DELETE /api/sessions/:id/lasting-constraints/:cid   → {ok}
// Operator-only: both are absent from AGENT_LEAF_ROUTES. The compact hook reads the rendered
// block from `lasting-context` instead (handleLastingContext).
async function handleSessionLastingConstraints({
  req,
  parts,
  deps,
}: Ctx): Promise<Response | null> {
  if (!(
    parts[0] === "api" &&
    parts[1] === "sessions" &&
    parts[2] &&
    parts[3] === "lasting-constraints"
  ))
    return null;
  if (parts[5]) return null;
  const id = parts[2];
  if (req.method === "GET" && !parts[4]) {
    if (!deps.store.get(id)) return json({ error: "not found" }, 404);
    return json({ constraints: deps.store.listLastingConstraints(id) });
  }
  if (req.method === "DELETE" && parts[4]) {
    if (!deps.store.removeLastingConstraint(id, parts[4])) return json({ error: "not found" }, 404);
    return json({ ok: true });
  }
  return null;
}

// GET /api/sessions/:id/lasting-context — the `SessionStart(compact)` command hook's read
// (scripts/compact-context.mjs, #4590): the session's lasting constraints rendered as the context
// Claude gets back after a compaction, or null when it keeps none (then the hook adds nothing).
async function handleLastingContext({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(
    parts[0] === "api" &&
    parts[1] === "sessions" &&
    parts[2] &&
    parts[3] === "lasting-context"
  ))
    return null;
  if (parts[4] || req.method !== "GET") return null;
  if (!deps.store.get(parts[2])) return json({ error: "not found" }, 404);
  return json({
    additionalContext: renderLastingContext(deps.store.listLastingConstraints(parts[2])),
  });
}

/** The plan gate's hold on one session right now (#4311) — read after any release above. */
function sessionExecutionHold(deps: AppDeps, id: string): ExecutionHold | null {
  return planExecutionHold(
    deps.store.get(id),
    deps.store.getPlanGate(id),
    deps.planGate?.isReviewing?.(id) ?? false,
  );
}

// ── operator task amendments (issue #2225) ──────────────────────────────────
//   POST   /api/sessions/:id/amendments                 {text, steer?} → 201 {amendment, steered}
//   DELETE /api/sessions/:id/amendments/:amendmentId                   → 200 {amendment}
//
// The ONE channel that carries a genuine operator scope decision to the critic. Both mutations are
// deliberately ABSENT from AGENT_LEAF_ROUTES, so `isAgentIngressRoute` denies them and an agent can
// never amend its own task — the property that stops this being a scope-laundering vector. Do not
// "tidy" them into that allowlist; test/agent-ingress.test.ts fails if anyone does.

/** Broadcast a session's FULL current amendment list. Delegates to the one definition in
 *  service.ts, which `relaunch` also uses — the payload contract (always the complete list, so an
 *  empty array is a genuine all-clear) must not have two implementations to drift between. */
function emitAmendments(deps: AppDeps, id: string): void {
  emitSessionAmendments(deps.events, deps.store, id);
}

/** Deliver one amendment to the session's agent. NO gate of its own: `operatorReply` already owns
 *  the whole decision (it resolves the live pane, ACCEPTS a target whose agentStatus is `working`,
 *  force-resumes a dead isolated Codex pane, rejects a dead or uninspectable one) and returns false
 *  rather than throwing for every "didn't land" case. Its one throw is the terminal-session guard,
 *  caught here — an amendment on a clean-terminal session is still recorded, it just has no agent
 *  to tell. A working agent is the PRIMARY case: the scenario this feature exists for is the
 *  operator saying "actually, go ahead and build it" to an agent that is mid-task.
 *  The raw operator text rides as the `reply` signal payload; the wrapper is PTY-only. */
async function deliverAmendment(deps: AppDeps, id: string, text: string): Promise<boolean> {
  try {
    return await deps.service.operatorReply(id, amendmentSteerText(text), text);
  } catch {
    return false;
  }
}

async function handleSessionAmendmentCreate({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "amendments" && !parts[4])) return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { text?: unknown; steer?: unknown } | null;
  if (!body || typeof body.text !== "string") {
    return json({ error: "body must be {text: string, steer?: boolean}" }, 400);
  }
  const text = body.text.trim();
  if (!text) return json({ error: "text must not be empty" }, 400);
  if (text.length > AMENDMENT_MAX_CHARS) {
    return json({ error: `text must be at most ${AMENDMENT_MAX_CHARS} characters` }, 400);
  }
  const id = parts[2];
  if (!deps.store.get(id)) return json({ error: "not found" }, 404);
  // PERSIST FIRST, steer second: the amendment is the durable authorization the reviewer reads, so
  // it must not depend on a pane being reachable. `steered` then reports what actually happened —
  // a delivery that did not land must never read as one that did.
  const amendment = deps.store.addTaskAmendment(id, text);
  emitAmendments(deps, id);
  const steered = body.steer === true ? await deliverAmendment(deps, id, text) : false;
  return json({ amendment, steered }, 201);
}

async function handleSessionAmendmentRetract({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "DELETE" && parts[2] && parts[3] === "amendments" && parts[4] && !parts[5]))
    return null;
  // Scoped to the path session, so a caller cannot retract another session's amendment by id.
  const amendment = deps.store.retractTaskAmendment(parts[2], parts[4]);
  if (!amendment) return json({ error: "not found" }, 404);
  emitAmendments(deps, parts[2]);
  return json({ amendment });
}

// POST /api/sessions/:id/interrupt — interrupt ONE running session: a lone ESC to its pane and
// nothing else (#1993). The per-session counterpart to the fleet-wide /api/halt, and composable
// with /reply, so cancel-then-re-prompt is interrupt → reply rather than a combined endpoint.
async function handleSessionInterrupt({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "interrupt")) return null;
  // No body — the path id IS the target, so there is nothing to validate (mirrors handleHalt).
  // interrupt() is non-throwing: unknown id, dead/unlisted pane, unreachable herdr and a rejected
  // send all resolve false → 404 here, the same shape handleSessionReply uses.
  return (await deps.service.interrupt(parts[2]))
    ? json({ ok: true })
    : json({ error: "not found" }, 404);
}

// POST /api/sessions/:id/ci/restart — the status panel's "Re-run" on an overdue job (#2863). Body
// { job } names a running job of the session's open PR; its run id is read off the CACHED job URL,
// never taken from the client. 202 once the hold is set: cancel → wait → re-run runs in the
// background (a GitHub run can't be re-run while in progress, and the wait outlasts a request).
async function handleSessionCiRestart({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "ci" && parts[4] === "restart"))
    return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { job?: unknown } | null;
  if (typeof body?.job !== "string" || !body.job) return json({ error: "job required" }, 400);
  const s = deps.store.get(parts[2]);
  if (!s || s.status === "archived") return json({ error: "no session" }, 404);
  const ciRestart = deps.ciRestart;
  if (!ciRestart) return json({ error: "unavailable" }, 503);
  const target = ciRestartTarget(deps, s, body.job);
  if (target instanceof Response) return target;
  if (ciRestart.holds.held(s.id)) return json({ error: "restart in progress" }, 409);
  ciRestart.holds.hold(s.id, target.job);
  void (ciRestart.run ?? restartCiRun)({
    id: s.id,
    runId: target.runId,
    forge: target.forge,
    holds: ciRestart.holds,
    refreshPr: ciRestart.refreshPr,
    onFailed: (reason) => deps.events.emit("session:ci-restart-failed", { id: s.id, reason }),
  });
  return json({ ok: true }, 202);
}

/** The run to restart for a running job of the session's open PR, read off the CACHED job URL,
 *  with the forge calls that restart it; or the error response. */
function ciRestartTarget(
  deps: AppDeps,
  s: Session,
  jobName: string,
): { runId: number; forge: CiRestartForge; job: RestartedJob } | Response {
  const git = deps.prCache?.get(s.id);
  if (git?.state !== "open") return json({ error: "no open PR" }, 409);
  const job = (git.jobs ?? []).find((j) => j.name === jobName);
  if (job?.state !== "pending") return json({ error: "job not running" }, 409);
  const runId = runIdFromJobUrl(job.url);
  const forge = restartableForge(deps.resolveForge?.(s.repoPath) ?? null);
  if (runId === null || !forge) return json({ error: "unsupported" }, 400);
  return { runId, forge, job: { name: job.name, startedAt: job.startedAt } };
}

/** The forge's restart calls, or null when it lacks any (only GitHub has all three). */
function restartableForge(forge: GitForge | null): CiRestartForge | null {
  const { cancelWorkflowRun, rerunWorkflowRun, getRunDetail } = forge ?? {};
  if (!forge || !cancelWorkflowRun || !rerunWorkflowRun || !getRunDetail) return null;
  return {
    cancelWorkflowRun: (r) => cancelWorkflowRun.call(forge, r),
    rerunWorkflowRun: (r, o) => rerunWorkflowRun.call(forge, r, o),
    getRunDetail: (r) => getRunDetail.call(forge, r),
  };
}

// POST /api/sessions/:id/recommend-prompt — analyze the session's recent terminal history via a
// transient second agent (claude opus / codex gpt-5.5) and return a recommended next prompt.
// 200 {prompt} on success; 422 {error} on an analysis failure; 503 when unwired.
async function handleSessionRecommend({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "recommend-prompt")) return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = await readJsonBody(req);
  const provider = (body as { provider?: unknown } | null)?.provider;
  const model = (body as { model?: unknown } | null)?.model;
  if ((provider !== "claude" && provider !== "codex") || typeof model !== "string" || !model) {
    return json({ error: "body must be {provider: 'claude'|'codex', model: string}" }, 400);
  }
  if (!deps.recommend) return json({ error: "unavailable" }, 503);
  const result = await deps.recommend(parts[2], provider, model);
  return "prompt" in result ? json({ prompt: result.prompt }) : json({ error: result.error }, 422);
}

// POST /api/sessions/:id/go — release an APPROVED planning session into execution.
// 200 when the plan-gate transition fires (planning + approved); 409 otherwise. Optional body
// `{skipEffortSwitch: true}` (#3434) = "Go at planning effort". A withheld Go because the effort
// switch was busy/unconfirmed answers 409 with that `code`. `planHash` (#4785) names the plan the
// operator read: when it is no longer the plan the agent would carry out, 409 `plan_changed`.
async function handleSessionGo({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "go")) return null;
  const body = (await readJsonBody(req)) as {
    skipEffortSwitch?: unknown;
    planHash?: unknown;
  } | null;
  const skipEffortSwitch = body?.skipEffortSwitch === true;
  // No await between this check and the release: an edit in between would go out unread.
  if (body?.planHash !== undefined && body.planHash !== currentPlanHash(parts[2], deps.store))
    return json({ error: "the plan changed since it was read", code: "plan_changed" }, 409);
  if (await deps.service.releasePlanGate(parts[2], { skipEffortSwitch })) return json({ ok: true });
  const code = deps.store.getPlanGate(parts[2])?.effortSwitchError;
  if (code === "busy" || code === "unconfirmed")
    return json({ error: "effort switch not confirmed; Go withheld", code }, 409);
  return json({ error: "plan not approved or not in planning phase" }, 409);
}

// POST /api/sessions/:id/answer-ask {toolUseId, answers: RawAnswer[]} — type the operator's
// native-panel answer into the open AskUserQuestion dialog and verify it via PostToolUse (#3165).
// `questionId` is the question's index; answers resolve against the HOOKED questions, never the
// client's copy. 409 when the dialog is no longer open (answered locally first) or a sequence is
// already in flight for the session; `ask_interrupted` when typing stopped after some keys (#4219).
// Optional `requestId` is the client's correlation ref, logged only; a malformed one is ignored.
const ASK_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

async function handleSessionAnswerAsk({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "answer-ask" && !parts[4])) return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as {
    toolUseId?: unknown;
    answers?: unknown;
    requestId?: unknown;
  } | null;
  const answers = body?.answers;
  if (
    typeof body?.toolUseId !== "string" ||
    !Array.isArray(answers) ||
    !answers.every(
      (a) =>
        !!a &&
        typeof a === "object" &&
        typeof (a as RawAnswer).questionId === "string" &&
        ((a as RawAnswer).optionIndices === undefined ||
          Array.isArray((a as RawAnswer).optionIndices)) &&
        ((a as RawAnswer).text === undefined || typeof (a as RawAnswer).text === "string"),
    )
  ) {
    return json({ error: "body must be {toolUseId: string, answers: RawAnswer[]}" }, 400);
  }
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  if (!["claude", "codex"].includes(s.agentProvider ?? "claude") || !deps.askAnswers) {
    return json({ error: "ask_not_open", code: "ask_not_open" }, 409);
  }
  const requestId =
    typeof body.requestId === "string" && ASK_REQUEST_ID.test(body.requestId)
      ? body.requestId
      : "-";
  const out = await deps.askAnswers.answer(s.id, body.toolUseId, answers as RawAnswer[], requestId);
  return out.ok
    ? json({ result: out.result })
    : json({ error: out.error, code: out.error }, out.status);
}

// POST /api/sessions/:id/answer-prompt {promptId, optionIndex} — type one option of the open menu or
// (y/n) prompt (#4782). `promptId` is the announced `BlockReason.prompt.id`. 409 with nothing typed
// when that prompt is no longer open or an answer is already being typed. Full scope only, and never
// on the agent ingress: an agent must not approve its own prompt.
async function handleSessionAnswerPrompt({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "answer-prompt" && !parts[4]))
    return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { promptId?: unknown; optionIndex?: unknown } | null;
  if (
    typeof body?.promptId !== "string" ||
    typeof body.optionIndex !== "number" ||
    !Number.isInteger(body.optionIndex)
  )
    return json({ error: "body must be {promptId: string, optionIndex: integer}" }, 400);
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  if (!deps.promptAnswers) return json({ error: "prompt_not_open", code: "prompt_not_open" }, 409);
  const out = await deps.promptAnswers.answer(s.id, body.promptId, body.optionIndex);
  return out.ok
    ? json({ result: out.result })
    : json({ error: out.error, code: out.error }, out.status);
}

// POST /api/sessions/:id/question-answers {key, decisionRef, revision, optionIndex} — answer exactly
// one open single-select native question under a client-chosen key (#4352, src/question-answer.ts).
// The reference and revision come from the attention snapshot; anything that no longer matches is a
// `stale` receipt with nothing typed. 200 with the receipt for every settled or replayed key; 409
// `answer_key_conflict` when the key was used with a different answer. A replay carries
// `Idempotent-Replayed: true`.
async function handleSessionQuestionAnswer({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "question-answers" && !parts[4]))
    return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = parseQuestionAnswerRequest(await readJsonBody(req));
  if (!body)
    return json(
      {
        error: "body must be {key, decisionRef, revision, optionIndex}",
        code: "invalid",
      },
      400,
    );
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  const answerable = ["claude", "codex"].includes(s.agentProvider ?? "claude");
  const out = await runQuestionAnswer(
    {
      store: deps.store,
      instanceId: instanceIdentity(deps.store).instanceId,
      currentNativeAsks: (id) => deps.poller?.currentNativeAsks(id) ?? null,
      answer:
        answerable && deps.askAnswers
          ? (id, toolUseId, raw, key, onKeys) =>
              deps.askAnswers!.answer(id, toolUseId, raw, key, onKeys)
          : undefined,
    },
    { id: s.id, repoPath: s.repoPath },
    body,
  );
  if (out.status !== 200) return json({ error: out.error, code: out.code }, out.status);
  return out.replayed
    ? new Response(JSON.stringify(out.receipt), {
        status: 200,
        headers: { "content-type": "application/json", "Idempotent-Replayed": "true" },
      })
    : json(out.receipt);
}

// GET /api/sessions/:id/question-answers/:key — the receipt of a keyed answer (#4352). Read-only:
// the next operation after a lost answer. A key still being typed reads `in_progress`; one a
// restart cut off reads `unclear`. 404 for an unknown session or a key not sent to this session.
function handleSessionQuestionAnswerReceipt({ req, parts, deps }: Ctx): Response | null {
  if (!(req.method === "GET" && parts[2] && parts[3] === "question-answers" && parts[4]))
    return null;
  if (parts[5]) return null;
  if (!deps.store.get(parts[2])) return json({ error: "not found" }, 404);
  const receipt = questionAnswerReceipt(deps.store, parts[2], parts[4]);
  return receipt ? json(receipt) : json({ error: "not found", code: "unknown_key" }, 404);
}

// POST /api/sessions/:id/answer-plan-questions — steer the operator's answers to the gate's
// question-form blocks back into the live planning agent (#803). Planning-phase only: the gate +
// its questions persist past approval and AUTO sessions auto-release into execution, so without the
// guard an operator could steer "incorporate answers, stop" into an already-executing agent.
// Mirrors handleSessionReply's content-type + body-shape guards.
async function handleSessionAnswerPlanQuestions({
  req,
  parts,
  deps,
}: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "answer-plan-questions")) return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = await readJsonBody(req);
  const answers = (body as { answers?: unknown } | null)?.answers;
  if (
    !Array.isArray(answers) ||
    !answers.every(
      (a) =>
        !!a &&
        typeof a === "object" &&
        typeof (a as RawAnswer).blockId === "string" &&
        typeof (a as RawAnswer).questionId === "string",
    )
  ) {
    return json({ error: "body must be {answers: RawAnswer[]}" }, 400);
  }
  const id = parts[2];
  const s = deps.store.get(id);
  if (!s) return json({ error: "not found" }, 404);
  if (s.planPhase !== "planning") return json({ error: "not in planning phase" }, 409);
  const result = deps.planGate?.answerQuestions
    ? await deps.planGate.answerQuestions(s, answers as RawAnswer[])
    : await new PlanDeliveries(
        deps.store,
        undefined,
        (sid, text) => deps.service.reply(sid, text),
        (sid, gate) => deps.events.emit("session:plangate", { id: sid, gate }),
      ).answerQuestions(s, answers as RawAnswer[]);
  return json(result.body, result.status);
}

async function handlePlanDeliveryResolution({
  req,
  parts,
  deps,
  agentIngress,
}: Ctx): Promise<Response | null> {
  const action = parts[4];
  if (
    req.method !== "POST" ||
    parts.length !== 5 ||
    parts[3] !== "plan-delivery" ||
    (action !== "confirm" && action !== "retry")
  )
    return null;
  if (agentIngress) return json({ error: "operator required" }, 403);
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { id?: unknown } | null;
  if (typeof body?.id !== "string" || !body.id) return json({ error: "delivery id required" }, 400);
  const s = deps.store.get(parts[2]!);
  if (!s) return json({ error: "not found" }, 404);
  if (!(await deps.planGate?.resolveDelivery?.(s, body.id, action)))
    return json({ error: "delivery no longer actionable" }, 409);
  return json({ ok: true });
}

// ── Operator plan edits (#3514) ─────────────────────────────────────────────────────────────

/** A session's live `.shepherd-plan.md`: the file text, the hash an edit names as its `baseHash`
 *  (of the trimmed text — the same digest as `PlanGate.planHash`) and the revision that holds it,
 *  null when the agent changed the text since the last recorded revision. Null when no plan is
 *  written. Synchronous: the edit route re-reads it after its last await, right before writing. */
function livePlan(
  s: Session,
  store: AppDeps["store"],
): { plan: string; planHash: string; revision: number | null } | null {
  const plan = readPlanFile(s.worktreePath);
  if (!plan?.trim()) return null;
  const planHash = planHashOf(plan.trim());
  const latest = store.latestPlanRevision(s.id);
  return { plan, planHash, revision: latest?.planHash === planHash ? latest.revision : null };
}

/** The hash of the plan a Go would start: the live file's, or the gate's when no plan can be read. */
function currentPlanHash(id: string, store: AppDeps["store"]): string | null {
  const s = store.get(id);
  return (s && livePlan(s, store)?.planHash) ?? store.getPlanGate(id)?.planHash ?? null;
}

// GET /api/sessions/:id/plan — the live plan, its hash and revision (#3514): what a client edits and
// echoes back as `baseHash`. 404 for an unknown id, and code `no_plan` when none is written yet.
async function handleSessionPlan({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "GET" && parts[2] && parts[3] === "plan" && !parts[4])) return null;
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  const live = livePlan(s, deps.store);
  return live ? json(live) : json({ error: "no plan written yet", code: "no_plan" }, 404);
}

// GET /api/sessions/:id/plan/revisions — who wrote what (#3518): the plan revisions, and the operator
// edits that still stand, read against the live plan (the latest revision's text when no file is
// left to read). Empty lists for a session without revisions.
async function handleSessionPlanRevisions({ req, parts, deps }: Ctx): Promise<Response | null> {
  const route = req.method === "GET" && parts[3] === "plan" && parts[4] === "revisions";
  if (!(route && parts[2] && !parts[5])) return null;
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  const revisions = deps.store.listPlanRevisions(s.id);
  const plan = readPlanFile(s.worktreePath)?.trim() || (revisions.at(-1)?.plan ?? "");
  return json({ revisions, operatorEdits: standingOperatorEdits(revisions, plan) });
}

const plannerBusy = () =>
  json({ error: "the planning agent is working", code: "planner_busy" }, 409);

/** The live plan an edit may land on, or the 409 that says why not: the session has no plan to
 *  edit (plan gate off, archived, no plan file, or executing without an approved gate — the
 *  re-gate needs one), its agent is working or waiting on a prompt a steer would answer, or the
 *  plan is no longer the one the operator edited. Synchronous, for the same reason as livePlan. */
function planEditBase(
  s: Session,
  store: AppDeps["store"],
  baseHash: string,
): NonNullable<ReturnType<typeof livePlan>> | Response {
  const phaseOk =
    s.planPhase === "planning" ||
    (s.planPhase === "executing" && store.getPlanGate(s.id)?.approved === true);
  const live = phaseOk && s.status !== "archived" ? livePlan(s, store) : null;
  if (!live) return json({ error: "this session has no plan to edit", code: "not_editable" }, 409);
  if (s.status === "running" || s.status === "blocked") return plannerBusy();
  if (live.planHash !== baseHash)
    return json(
      { error: "the plan changed since it was read", code: "plan_changed", ...live },
      409,
    );
  return live;
}

/** Why `mode: "go"` may not release this plan (#3518), or null. The server-side Go rules, plus one
 *  Go does not need: the base must be the text a reviewer approved, or the agent's own edits since
 *  would be released as part of the operator's revision. */
function goRefusal(
  s: Session,
  deps: AppDeps,
  base: NonNullable<ReturnType<typeof livePlan>>,
): string | null {
  const gate = deps.store.getPlanGate(s.id);
  if (s.planPhase !== "planning") return "the session is not in the planning phase";
  if (!gate?.approved) return "the plan is not approved";
  if (!deps.service.hasConversation(s)) return "the agent has no conversation to continue";
  if (base.planHash !== gate.planHash) return "the agent edited the plan after it was approved";
  return null;
}

/** The live plan this request may land on, or the 409 that says why not. Synchronous, for the same
 *  reason as livePlan. A Go on its way to the agent refuses every mode: the agent would start on it
 *  without this edit. */
function planEditLanding(
  s: Session,
  deps: AppDeps,
  req: PlanEditsRequest,
): NonNullable<ReturnType<typeof livePlan>> | Response {
  if (deps.service.isPlanReleaseInFlight(s.id)) return plannerBusy();
  const base = planEditBase(s, deps.store, req.baseHash);
  if (base instanceof Response || req.mode !== "go") return base;
  const refusal = goRefusal(s, deps, base);
  return refusal ? json({ error: refusal, code: "not_releasable" }, 409) : base;
}

/** The gate after an edit, null when it stays as it is. `go` moves the approval onto the operator's
 *  revision and names who released it; `updatedAt` keeps dating the reviewer's verdict. `resubmit`
 *  withdraws an approval, keeping `approvedAt` (it holds advanceToExecutionOnPr off). */
function gateAfterPlanEdit(
  gate: PlanGate | null,
  mode: PlanEditsRequest["mode"],
  next: { plan: string; planHash: string; revision: number },
): PlanGate | null {
  if (!gate?.approved) return null;
  if (mode === "resubmit") return { ...gate, approved: false, operatorRelease: null };
  return {
    ...gate,
    plan: next.plan,
    planHash: next.planHash,
    livePlanHash: next.planHash,
    operatorRelease: {
      revision: next.revision,
      // Still set here means an earlier Go never reached the agent: its edits ride along.
      fromRevision: gate.operatorRelease?.fromRevision ?? next.revision,
      at: Date.now(),
    },
  };
}

/** Land an edit: write the file, record the revision and update the gate. No await — see
 *  handleSessionPlanEdits. Returns what the delivery and the response need. */
function applyPlanEdit(
  s: Session,
  deps: AppDeps,
  req: PlanEditsRequest,
  base: { plan: string; planHash: string },
): { fromRevision: number; revision: number; planHash: string } {
  writeFileSync(join(s.worktreePath, PLAN_FILE), req.plan);
  const plan = req.plan.trim();
  const planHash = planHashOf(plan);
  const { to } = deps.store.recordOperatorPlanRevision(
    s.id,
    { planHash: base.planHash, plan: base.plan.trim() },
    { planHash, plan },
    req.edits,
  );
  const prior = deps.store.getPlanGate(s.id);
  // Still planning with a release on the gate: that Go never reached the agent, so this delivery
  // carries its edits too. Once executing, it did.
  const pending = s.planPhase === "planning" ? prior?.operatorRelease?.fromRevision : undefined;
  const gate = gateAfterPlanEdit(prior, req.mode, {
    plan,
    planHash,
    revision: to,
  });
  if (gate) {
    deps.store.putPlanGate(gate);
    deps.events.emit("session:plangate", { id: s.id, gate });
  }
  return { fromRevision: pending ?? to, revision: to, planHash };
}

/** Hand a landed edit to the agent: `go` through the release, which carries the edits in its Go
 *  steer, otherwise as one steer that (on an executing session) also returns it to planning. */
function deliverPlanEdit(
  s: Session,
  deps: AppDeps,
  req: PlanEditsRequest,
  edit: { fromRevision: number; revision: number },
): Promise<boolean> {
  if (req.mode === "go") return deps.service.releasePlanGate(s.id);
  const executing = s.planPhase === "executing";
  const steer = planEditSteerText({
    from: edit.fromRevision - 1,
    to: edit.revision,
    edits: operatorEditsBetween(
      deps.store.listPlanRevisions(s.id),
      edit.fromRevision,
      edit.revision,
    ),
    executing,
  });
  return executing
    ? deps.service.regateForPlanEdit(s.id, steer)
    : deps.service.resumeAndReply(s.id, steer);
}

// POST /api/sessions/:id/plan-edits — the operator's edits to `.shepherd-plan.md` (#3514), handed to
// the planning agent (Claude or Codex alike) as binding decisions in ONE steer. `plan` is the new
// file and is authoritative; `edits` must describe the change (checkPlanEdits). The edit cancels a
// plan review in flight, withdraws an approval and — on an executing session — returns it to the
// planning phase; the normal review runs once the agent stops. `mode: "go"` (#3518) instead releases
// the plan with the edits, under the rules of Go and with no new review. Everything that can refuse
// runs before the first side effect, and again after the cancel's await, directly before the write: a
// concurrent edit on the same base then fails `plan_changed` instead of both landing.
async function handleSessionPlanEdits({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "plan-edits")) return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = parsePlanEditsRequest(await readJsonBody(req));
  if ("error" in body) return json({ error: body.error, code: "invalid_body" }, 400);
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  const before = planEditLanding(s, deps, body);
  if (before instanceof Response) return before;
  const mismatch = checkPlanEdits(before.plan, body.plan, body.edits);
  if (mismatch)
    return json({ error: mismatch.error, code: "edits_mismatch", editId: mismatch.editId }, 400);
  // A verdict already landing cannot be cancelled; the operator retries once it has.
  if ((await deps.planGate?.cancel?.(s.id)) === "skipped") return plannerBusy();
  const fresh = deps.store.get(s.id);
  if (!fresh) return json({ error: "not found" }, 404);
  const base = planEditLanding(fresh, deps, body);
  if (base instanceof Response) return base;
  const edit = applyPlanEdit(fresh, deps, body, base);
  // The edit has landed either way; a steer that could not reach the agent is reported, not thrown.
  const delivered = await deliverPlanEdit(fresh, deps, body, edit).catch((err: unknown) => {
    console.warn(`[plan-edits] steer to ${s.id} failed:`, err);
    return false;
  });
  return json({ ok: true, delivered, planHash: edit.planHash, revision: edit.revision });
}

function previewLauncher(deps: AppDeps): NonNullable<AppDeps["previewLauncher"]> {
  return {
    findDevPort: deps.previewLauncher?.findDevPort ?? findPreviewDevPort,
    scriptExists: deps.previewLauncher?.scriptExists ?? previewScriptExists,
    scriptPath: deps.previewLauncher?.scriptPath ?? resolvePreviewStartScriptPath,
    ensureScript: deps.previewLauncher?.ensureScript ?? ensurePreviewStartScript,
    startScript: deps.previewLauncher?.startScript ?? startPreviewScript,
  };
}

type PreviewLauncher = NonNullable<AppDeps["previewLauncher"]>;

async function parsePreviewStartCommand(req: Request): Promise<string | undefined> {
  const body = (await readJsonBody(req)) as { command?: unknown } | null;
  const rawCommand = body && typeof body.command === "string" ? body.command.trim() : undefined;
  return rawCommand || undefined;
}

/** The session's running dev server: its port and the loopback port the preview dials. An
 *  egress-confined session's server lives in its netns, invisible to the host scan, so it is
 *  found by the netns probe and dialled via the slirp host forward (#2902). */
async function existingDevTarget(
  s: Session,
  deps: AppDeps,
  launcher: PreviewLauncher,
): Promise<{ devPort: number; upstreamPort: number } | null> {
  if (!s.egressApplied) {
    const devPort = await launcher.findDevPort(s.worktreePath, s.id);
    return devPort === null ? null : { devPort, upstreamPort: devPort };
  }
  const fwd = deps.netnsDevForward;
  const devPort = fwd ? await fwd.devPort(s.id) : null;
  if (!fwd || devPort === null) return null;
  const upstreamPort = await fwd.forward(s.id, devPort);
  return upstreamPort === null ? null : { devPort, upstreamPort };
}

async function bindExistingPreviewServer(
  id: string,
  s: Session,
  deps: AppDeps,
  launcher: PreviewLauncher,
): Promise<Response | null> {
  const target = await existingDevTarget(s, deps, launcher);
  if (target === null) return null;
  const previewPort = deps.preview?.ensure?.(id, target.devPort, target.upstreamPort) ?? null;
  if (previewPort === null) return json({ error: "preview_slot_unavailable" }, 503);
  return json({
    ok: true,
    mode: "local",
    alreadyRunning: true,
    command: "existing dev server",
    previewPort,
  });
}

async function startStoredPreviewScript(
  s: Session,
  service: Pick<AppDeps["service"], "previewLaunch">,
  launcher: PreviewLauncher,
  storedScript: string | null,
  command: string | null,
  probesUnavailable: boolean,
): Promise<Response | null> {
  const canonicalScript = await launcher.scriptPath(s.worktreePath);
  if (storedScript === null || storedScript !== canonicalScript) return null;
  const scriptStillExists = await launcher.scriptExists(storedScript);
  if (!scriptStillExists) return null;
  try {
    // The script lives in agent-writable storage: a sandboxed repo/session runs it inside the
    // membrane with a cleared env, never on the host (audit F03).
    await launcher.startScript(
      storedScript,
      s.worktreePath,
      await service.previewLaunch(s, storedScript),
    );
    return json({
      ok: true,
      mode: "local",
      command: command ?? storedScript,
      script: storedScript,
      probesUnavailable,
    });
  } catch (err) {
    console.warn(`[preview] ${s.id}: stored script not started:`, err);
    return null;
  }
}

async function sendPreviewSetupSteer(
  id: string,
  s: Session,
  deps: AppDeps,
  launcher: PreviewLauncher,
  cfg: RepoConfig,
  command: string | null,
  probesUnavailable: boolean,
): Promise<Response | null> {
  // A confined agent sees `<git-common-dir>/shepherd/` read-only (src/sandbox.ts), so it can't
  // author the script: fall through to the legacy start steer instead.
  const confined = (s.sandboxApplied ?? "trusted") !== "trusted" && !s.sandboxDegraded;
  if (confined) return null;
  const canonicalScript = await launcher.scriptPath(s.worktreePath);
  const setupScriptPath =
    cfg.previewStartScript === canonicalScript ? cfg.previewStartScript : canonicalScript;
  if (setupScriptPath === null) return null;
  deps.store.setRepoConfig(s.repoPath, {
    ...deps.store.getLocalRepoConfig(s.repoPath),
    previewStartScript: setupScriptPath,
    previewStartCommand: command,
  });
  const ok = await deps.service.reply(
    id,
    PREVIEW_SETUP_STEER({
      scriptPath: setupScriptPath,
      worktreePath: s.worktreePath,
      command,
      agentProvider: s.agentProvider ?? "claude",
      postgres: (deps.postgres?.settings().enabled ?? false) && postgresRepoOn(cfg.postgresMode),
    }),
  );
  return ok
    ? json({
        ok: true,
        mode: "agent_setup",
        command: command ?? "setup local preview script",
        script: setupScriptPath,
        probesUnavailable,
      })
    : json({ error: "not found" }, 404);
}

async function sendLegacyPreviewStart(
  id: string,
  s: Session,
  deps: AppDeps,
  command: string | null,
  probesUnavailable: boolean,
): Promise<Response> {
  const resolved = command ?? (await detectDevCommand(s.worktreePath));
  if (!resolved) return json({ error: "command_unknown" }, 409);
  const ok = await deps.service.startPreview(id, resolved);
  return ok
    ? json({ ok: true, mode: "agent", command: resolved, probesUnavailable })
    : json({ error: "not found" }, 404);
}

// POST /api/sessions/:id/preview/start — start a dev-server preview.
// Flow: already_bound? → 409. If a dev server already listens in the worktree,
// bind the proxy immediately. Otherwise run the repo's stored local preview script
// (`.git/shepherd/preview-start.sh`, path stored in repo_config). When the script
// is missing, send a one-time setup steer so the agent can author repo-specific
// local start logic instead of Shepherd guessing a generic dev command.
async function handlePreviewStart({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "preview" && parts[4] === "start"))
    return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;

  const id = parts[2];

  // 1. Already-bound check FIRST, before any fs work.
  if (deps.preview?.snapshot()[id]?.previewPort != null) {
    return json({ error: "already_bound" }, 409);
  }

  const s = deps.store.get(id);
  if (!s) return json({ error: "not found" }, 404);

  const bodyCommand = await parsePreviewStartCommand(req);
  const launcher = previewLauncher(deps);

  // 2. If the server is already running in this worktree but the preview proxy
  // has not bound yet, bind it now instead of spawning anything.
  const existingServer = await bindExistingPreviewServer(id, s, deps, launcher);
  if (existingServer) return existingServer;

  // A successfully-bound existing server never reaches here, so a probes-unavailable
  // read below can't fire a spurious alert. The start proceeds either way (a dev
  // server has value on its own); this only decides whether the client shows the
  // "preview won't appear" alert instead of arming a pending guard. Pure cell read.
  //
  // Keyed on `"none"` — NEVER successfully refreshed — not on "not fresh". A
  // `"stale"` cell means detection HAS produced a snapshot on this host, so it
  // works and is merely lagging: `findPreviewDevPort`'s forced refresh is capped at
  // FORCE_WAIT_BUDGET_MS, so an `lsof` slower than that budget returns with the
  // cell still stale even though the background refresh is about to land and the
  // next poller sweep will bind the preview. Alerting there would tell the operator
  // the preview "won't appear" moments before it does. Genuinely degraded-but-
  // working hosts are surfaced by the `preview_probes` Diagnose row (driven +
  // stale ⇒ warning); this alert is reserved for "will not work at all", which is
  // also what an unsupported platform reports (`nullProbes` ⇒ `"none"`).
  const probesUnavailable = (deps.service.probeHealth?.().state ?? "fresh") === "none";

  // 3. Prefer an existing local repo script. It lives under the repo's git common
  // dir and is recorded in repo_config, so it is shared by sessions for this repo
  // without entering the git-tracked working tree.
  const cfg = deps.store.getRepoConfig(s.repoPath);
  const storedScript = cfg.previewStartScript ?? null;
  const storedCommand = cfg.previewStartCommand ?? null;
  const detectedCommand = bodyCommand ?? storedCommand ?? (await detectDevCommand(s.worktreePath));

  const localStart = await startStoredPreviewScript(
    s,
    deps.service,
    launcher,
    storedScript,
    detectedCommand,
    probesUnavailable,
  );
  if (localStart) return localStart;

  // 4. No script yet: ask the session agent once to create a repo-specific local
  // script at the canonical path and remember that path in repo_config. Later
  // sessions for this repo can then start the script directly without LLM work.
  const setupStart = await sendPreviewSetupSteer(
    id,
    s,
    deps,
    launcher,
    cfg,
    detectedCommand,
    probesUnavailable,
  );
  if (setupStart) return setupStart;

  // 5. Legacy fallback: if local script setup is not possible (for example no git
  // common dir), steer the agent exactly like previous versions did.
  return sendLegacyPreviewStart(id, s, deps, detectedCommand, probesUnavailable);
}

// GET /api/sessions/:id/preview — where this session's preview opens from another device, or why
// it does not (#2767): `PreviewReach`, built from THIS instance's tailnet host and slot. A
// coordinator forwards it for a session mirrored from a connected machine, so a machine's slot only
// ever reaches another Shepherd's client inside a URL naming that machine.
//   unknown id → 404 { error: "not found" }
function handlePreviewReach({ req, parts, deps }: Ctx): Response | null {
  if (!(req.method === "GET" && parts[2] && parts[3] === "preview" && parts[4] === undefined))
    return null;
  const id = parts[2];
  if (!deps.store.get(id)) return json({ error: "not found" }, 404);
  return json(sessionPreviewReach(deps, id));
}

/** Session `id`'s `PreviewReach` on this instance — shared by the route above and the agent's
 *  `self_status.preview`, so the URL an agent hands the operator is the one the HUD opens. */
function sessionPreviewReach(deps: AppDeps, id: string): PreviewReach {
  return previewReach({
    previewPort: deps.preview?.snapshot()[id]?.previewPort ?? null,
    host: config.previewHost,
    autoServe: config.previewAutoServe,
    serve: deps.previewServe?.snapshot()[id],
    denied: deps.previewServe?.permissionDenied?.() ?? false,
  });
}

// POST /api/sessions/:id/preview/stop — force-stop the previewed dev server.
// Signals the worktree dev-server process (SIGKILL) to terminate and reclaim RAM.
// The preview clears via the poller sweep once the port stops listening (that
// port-gone event is the real confirmation) — this endpoint only dispatches the
// signal and reports how many processes it signalled.
//   unknown id   → 404 { error: "not found" }
//   not bound    → 409 { error: "not_bound" }
//   unsupported  → 409 { error: "unsupported" }  (this host can never signal)
//   refused      → 409 { error: "refused" }      (probe data could not authorize it)
//   stopped      → 200 { killed: <n> }   (killed is a signals-SENT count)
//
// The two 409s exist because both signalled NOTHING while a 200 { killed: 0 } would
// have been rendered as "no dev-server process was found to stop" — telling the
// operator their server is already gone when it is in fact still running (#1922).
async function handlePreviewStop({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "preview" && parts[4] === "stop"))
    return null;
  const id = parts[2];
  // Reject an unknown id BEFORE the refresh below, so a stale client can't make the
  // server pay a full-host `lsof` per bogus request. `stopPreview` re-checks anyway
  // (and owns the other not_found cases: an unwired reaper/preview).
  if (!deps.store.get(id)) return json({ error: "not found" }, 404);
  // Force-refresh FIRST: on a snapshot backend (darwin) the poller only drives
  // refreshes while sessions have worktrees, so an operator clicking Stop on an
  // otherwise-idle host would otherwise always meet an out-of-window cell and be
  // refused. A no-op on Linux, and internally budget-capped so it cannot hang here.
  await deps.service.refreshForStop();
  const { result, killed } = deps.service.stopPreview(id, "SIGKILL");
  if (result === "not_found") return json({ error: "not found" }, 404);
  if (result === "not_bound") return json({ error: "not_bound" }, 409);
  if (result === "unsupported" || result === "refused") return json({ error: result }, 409);
  return json({ killed });
}

// POST /api/sessions/:id/review-plan — operator-initiated (re)start of the adversarial plan
// review. 404 for an unknown id; 202 once the review is kicked off (consider() is fire-and-go).
// Mirrors /review-pr → reviewTrigger.force: this is a manual click, so it passes `force: true`
// to bypass the unchanged-plan dedupe (an operator re-clicking on an identical plan should still
// re-review). `status` tells the caller what happened: a reviewer actually spawned ("started"),
// the plan artifact is unavailable ("plan-unavailable"), a spawn attempt failed with a specific
// cause ("error-spawn" | "error-worktree" | "error-auth"), or
// nothing happened ("skipped" — a review is already in flight, the gate is already approved, or
// the session has left the plan phase; the route can't distinguish which), so the UI can explain
// the outcome without mislabelling a failure as a no-op. "started-at-cap" is also a real run, but
// one whose findings won't be re-steered if it requests changes (the rework streak is already at the
// cap — the operator needs Resume); relayed verbatim so the UI can say so instead of letting an
// inert re-review read as a landed round (#1759).
async function handleSessionReviewPlan({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "review-plan")) return null;
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  const status = (await deps.planGate?.consider(s, { force: true })) ?? "skipped";
  return json({ ok: true, status }, 202);
}

// POST /api/sessions/:id/review-hold {held} — hold (or release) the in-flight review: while held
// the reviewer keeps running but its result is neither settled nor pasted. 400 bad body; 409 when
// no review is in flight (an unknown id answers the same).
async function handleSessionReviewHold({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "review-hold")) return null;
  const body = (await readJsonBody(req)) as { held?: unknown } | null;
  if (typeof body?.held !== "boolean") return json({ error: "body must be {held: boolean}" }, 400);
  const kind = deps.reviewControl?.hold(parts[2], body.held) ?? null;
  if (!kind) return json({ error: "no review in flight" }, 409);
  return json({ ok: true, held: body.held, kind });
}

// #4126 review feedback on a session's PR:
//   GET  /api/review-feedback/pending               → {[sessionId]: {items, autoPaused}}
//   POST /api/sessions/:id/review-feedback/send     {ids?} → 200 {sent:true} | 409 {sent:false, reason}
//   POST /api/sessions/:id/review-feedback/dismiss  {ids}  → 200 {ok:true}
// 404 for an unknown session; 400 for a malformed `ids`.
const REVIEW_FEEDBACK_IDS_MAX = 200;
const REVIEW_FEEDBACK_ID_MAX_CHARS = 64;

function handleReviewFeedbackPending({ req, parts, deps, token }: Ctx): Response | null {
  if (!(req.method === "GET" && parts[0] === "api" && parts[1] === "review-feedback")) return null;
  if (parts[2] !== "pending" || parts[3]) return null;
  return json(tokenMap(token, deps, deps.reviewFeedback?.pendingAll() ?? {}));
}

/** `ids` as a bounded list of item ids, undefined when absent, or null when malformed. */
function reviewFeedbackIds(raw: unknown): string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > REVIEW_FEEDBACK_IDS_MAX) return null;
  const ok = raw.every((v) => typeof v === "string" && v.length <= REVIEW_FEEDBACK_ID_MAX_CHARS);
  return ok ? (raw as string[]) : null;
}

const REVIEW_FEEDBACK_IDS_ERROR = `ids must be an array of at most ${REVIEW_FEEDBACK_IDS_MAX} strings of at most ${REVIEW_FEEDBACK_ID_MAX_CHARS} chars`;

async function handleSessionReviewFeedback({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[1] === "sessions" && parts[3] === "review-feedback"))
    return null;
  const action = parts[4];
  if ((action !== "send" && action !== "dismiss") || parts[5]) return null;
  const id = parts[2]!;
  if (!deps.store.get(id)) return json({ error: "not found" }, 404);
  const body = (await readJsonBody(req)) as { ids?: unknown } | null;
  const ids = reviewFeedbackIds(body?.ids);
  if (ids === null) return json({ error: REVIEW_FEEDBACK_IDS_ERROR }, 400);
  if (action === "dismiss") {
    if (!ids?.length) return json({ error: "ids must be a non-empty array" }, 400);
    deps.reviewFeedback?.dismiss(id, ids);
    return json({ ok: true });
  }
  const outcome = (await deps.reviewFeedback?.sendNow(id, ids)) ?? "not_running";
  if (outcome === "sent") return json({ sent: true });
  return json({ sent: false, reason: outcome }, 409);
}

// POST /api/sessions/:id/review-cancel — kill the in-flight review and discard its work: no
// verdict, no paste, and no automatic re-run until the head / plan changes. 409 when nothing is in
// flight, or when the review is already finalizing (its result is landing — nothing to cancel).
async function handleSessionReviewCancel({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "review-cancel")) return null;
  const r = await deps.reviewControl?.cancel(parts[2]);
  if (!r || r.status === "none") return json({ error: "no review in flight" }, 409);
  if (r.status === "skipped") return json({ error: "review is finalizing" }, 409);
  return json({ ok: true, status: r.status, kind: r.kind });
}

// POST /api/sessions/:id/review-pr — operator-initiated (re)start of the critic review.
// 404 unknown id; 404 when the repo has no forge; 502 on a forge error; 202 with
// {status} = "started" | "skipped" | "error" so the UI can explain the outcome (fail-closed:
// "skipped"/"error" must never read as success). forceReview itself enforces the open /
// critic-enabled / not-already-running preconditions and returns "skipped" when unmet.
async function handleSessionReviewPr({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "review-pr")) return null;
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  const forge = deps.resolveForge?.(s.repoPath) ?? null;
  if (!forge) return json({ error: "no forge for this repo" }, 404);
  try {
    const git = await resolveGitState(forge, s, deps);
    const status = (await deps.reviewTrigger?.force(s, git)) ?? "skipped";
    return json({ ok: true, status }, 202);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "forge error" }, 502);
  }
}

// GET /api/sessions/:id/recap — full persisted recap, including grounded blocks.
function handleSessionRecap({ req, parts, deps }: Ctx): Response | null {
  if (req.method !== "GET" || !parts[2] || parts[3] !== "recap" || parts[4]) return null;
  if (!deps.store.get(parts[2])) return json({ error: "not found" }, 404);
  const recap = deps.store.getRecap(parts[2]);
  return recap ? json(recap) : json({ error: "not found" }, 404);
}

// POST /api/sessions/:id/recap/regenerate — force-regenerate the session recap on demand.
// 404 unknown id; 202 with {status} = "started" | "empty" | "error" so the UI can explain the outcome.
// NOTE: unlike the auto-fire sweep (which skips drain sessions), on-demand regenerate is
// intentionally allowed for ANY session — an operator may want a summary of a drain run.
async function handleSessionRecapRegenerate({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "recap" && parts[4] === "regenerate"))
    return null;
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  const status = (await deps.recap?.regenerate(s)) ?? "error";
  return json({ ok: true, status }, 202);
}

// Validate the rename body, returning the typed name or the error Response to send.
async function parseRenameName(req: Request): Promise<string | Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = await readJsonBody(req);
  const raw = (body as { name?: unknown })?.name;
  if (typeof raw !== "string" || raw.trim() === "") {
    return json({ error: "body must be {name: string}" }, 400);
  }
  return raw;
}

/**
 * Is a PR open on `s.branch` right now? Trusts the poller cache only when it says
 * "open" — that's the conservative answer and needs no network. Every other cached
 * value (missing, or a `none` the poller hasn't re-read since the agent opened the PR)
 * is re-confirmed against the forge, because the caller is about to move the branch on
 * the strength of it. No forge ⇒ no PR. A failed lookup answers "open": keeping the
 * branch is always recoverable, detaching a live PR from its session isn't (#1927).
 */
async function sessionHasOpenPr(deps: AppDeps, s: Session): Promise<boolean> {
  if (!s.branch) return false;
  if (deps.prCache?.snapshot()[s.id]?.state === "open") return true;
  const forge = deps.resolveForge?.(s.repoPath) ?? null;
  if (!forge) return false;
  try {
    return (await forge.prStatus(s.branch)).state === "open";
  } catch (e) {
    // Silent degradation would be untraceable: the rename still succeeds, just display-only.
    console.warn(`[rename] PR lookup failed for ${s.branch}; keeping the branch:`, e);
    return true;
  }
}

// Decide whether the local branch moves. An OPEN PR pins it: no forge can carry a PR
// onto a renamed head branch. GitHub's branch-rename API retargets PRs that use the
// branch as their *base* and explicitly CLOSES any PR that uses it as its *head* — which
// is every session PR — so renaming there is destructive, not a retarget (#1927). A PR's
// head is immutable once open, so the only correct answer is a display-only rename.
async function resolveRenameBranch(deps: AppDeps, s: Session): Promise<boolean> {
  if (!s.isolated || !s.branch) return false;
  return !(await sessionHasOpenPr(deps, s));
}

/** A non-empty string of at most `max` characters, or null. */
function boundedString(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length > 0 && v.length <= max ? v : null;
}

/** The runner's optional `waitMs` (#4583): an integer in 0–600000, anything else → 0. */
function heavyWaitMs(v: unknown): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 600_000 ? v : 0;
}

type HeavySlotDeps = Pick<
  import("./heavy-slot").HeavySlotService,
  "acquire" | "acquireOperator" | "started" | "finish"
> &
  Partial<Pick<import("./heavy-slot").HeavySlotService, "bind" | "oomNote">>;

/** The runner's reports, keyed by `op`. Each validates its own body. */
const HEAVY_SLOT_OPS: Record<
  string,
  (slot: HeavySlotDeps, id: string, body: Record<string, unknown>) => Promise<Response>
> = {
  async acquire(slot, id, body) {
    const command = boundedString(body.command, 20_000);
    if (!command) return json({ error: "command must be a non-empty string" }, 400);
    const cwd = boundedString(body.cwd, 4096);
    const out =
      id === OPERATOR_HOLDER
        ? await slot.acquireOperator(command, cwd)
        : await slot.acquire(id, command, cwd, body.canWait === true, heavyWaitMs(body.waitMs));
    return out ? json(out) : json({ error: "not found" }, 404);
  },
  async started(slot, id, body) {
    const jobId = boundedString(body.jobId, 200);
    const pgid = body.pgid;
    if (!jobId || typeof pgid !== "number" || !Number.isInteger(pgid) || pgid <= 0)
      return json({ error: "jobId and a positive integer pgid are required" }, 400);
    return json({ ok: await slot.started(id, jobId, pgid) });
  },
  // Linux, #3555: the gated command asks for its own memory-limited scope before it execs. The
  // operator's `shepherd slot run` binds too (#3784); bind() checks the job belongs to `id`.
  async bind(slot, id, body) {
    const jobId = boundedString(body.jobId, 200);
    if (!jobId) return json({ error: "jobId must be a non-empty string" }, 400);
    if (!slot.bind) return json({ ok: false, scoped: false });
    return json(await slot.bind(id, jobId));
  },
  async finished(slot, id, body) {
    const jobId = boundedString(body.jobId, 200);
    if (!jobId) return json({ error: "jobId must be a non-empty string" }, 400);
    const code = body.exitCode;
    const exitCode = typeof code === "number" && Number.isInteger(code) ? code : null;
    const ok = await slot.finish(id, jobId, exitCode);
    // Regardless of `ok`: an OOM stop kills every marker process, so a sweep can settle the job
    // before this report lands — the note (and the unit's reset) must not depend on winning that
    // race. oomNote checks the session owns the scoped job itself.
    const message = slot.oomNote ? await slot.oomNote(id, jobId) : null;
    return json(message ? { ok, oom: true, message } : { ok });
  },
};

// POST /api/sessions/:id/heavy-slot — the heavy-check runner (scripts/heavy-slot.mjs, #3181).
// `op: "acquire"` asks for the host-wide slot before the command starts; `started` (macOS: the
// process group), `bind` (Linux: start the run's own scope, #3555) and `finished` report on a job
// of THIS session only. Reached through the agent
// ingress (allowlisted, per-session key); no service → 503, which the runner treats as fail-open.
async function handleSessionHeavySlot({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "heavy-slot" && !parts[4])) return null;
  if (!deps.heavySlot?.acquire || !deps.heavySlot.started || !deps.heavySlot.finish)
    return json({ error: "heavy-check slot unavailable" }, 503);
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  // The operator holder id is reserved: a session id in the URL can never reach the operator path.
  if (parts[2] === OPERATOR_HOLDER) return json({ error: "not found" }, 404);
  return runHeavySlotOp(deps.heavySlot as HeavySlotDeps, parts[2], body);
}

function runHeavySlotOp(
  slot: HeavySlotDeps,
  id: string,
  body: Record<string, unknown>,
): Promise<Response> | Response {
  const op = typeof body.op === "string" && Object.hasOwn(HEAVY_SLOT_OPS, body.op) ? body.op : null;
  if (!op) return json({ error: "op must be acquire, started, bind or finished" }, 400);
  return HEAVY_SLOT_OPS[op]!(slot, id, body);
}

// POST /api/sessions/:id/stop-gate — the Stop hook (scripts/stop-gate.mjs, #4583). `op: "begin"`
// asks whether to run the repo's check now; `op: "report"` hands back the result of a run `begin`
// started. Reached through the agent ingress (allowlisted, per-session key); no service → 503,
// which the hook treats as fail-open (Stop allowed).
async function handleSessionStopGate({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "stop-gate" && !parts[4])) return null;
  if (!deps.stopGate) return json({ error: "stop gate unavailable" }, 503);
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  const id = parts[2];
  if (body.op === "begin") {
    const out = await deps.stopGate.begin(id);
    return out ? json(out) : json({ error: "not found" }, 404);
  }
  if (body.op === "report") {
    const outcome = boundedString(body.outcome, 200);
    const tail = typeof body.tail === "string" ? body.tail.slice(-20_000) : "";
    if (typeof body.passed !== "boolean" || !outcome)
      return json({ error: "report needs a boolean passed and an outcome" }, 400);
    const out = deps.stopGate.report(id, { passed: body.passed, outcome, tail });
    return out ? json(out) : json({ error: "no run pending" }, 409);
  }
  return json({ error: "op must be begin or report" }, 400);
}

async function handleResearchReportIssue({ req, parts, deps, agentIngress }: Ctx) {
  const [, , id, leaf, extra] = parts;
  if (req.method !== "POST" || leaf !== "research-report-issue" || !id || extra) return null;
  if (!agentIngress || !SESSION_ID_RE.test(id)) return json({ error: "not found" }, 404);
  if (!ingressKeyAllowed(deps, id, leaf, req)) return json({ error: "unauthorized" }, 401);
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const text = await readCappedText(req, 100_000);
  if (text === null) return json({ error: "payload too large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  if (!isRecord(body) || Object.keys(body).length !== 2)
    return json({ error: "expected title and body" }, 400);
  const inputErr = issueCreateInputError(body.title, body.body);
  if (
    inputErr ||
    typeof body.title !== "string" ||
    typeof body.body !== "string" ||
    !body.body.trim()
  )
    return json({ error: inputErr ?? "report body must be non-empty" }, 400);
  const outcome = await publishResearchReportIssue(deps, id, {
    title: body.title.trim(),
    body: body.body,
  });
  return json(outcome.body, outcome.status);
}

// POST /api/sessions/:id/probe-report (agent ingress, #4598) — a dry-run probe's report. The server
// adds what it observed itself (git facts, published check, blocked hosts) and stores it. Never
// touches repo config.
async function handleProbeReport({ req, parts, deps, agentIngress }: Ctx) {
  const [, , id, leaf, extra] = parts;
  if (req.method !== "POST" || leaf !== "probe-report" || !id || extra) return null;
  if (!agentIngress || !SESSION_ID_RE.test(id)) return json({ error: "not found" }, 404);
  if (!ingressKeyAllowed(deps, id, leaf, req)) return json({ error: "unauthorized" }, 401);
  const s = deps.store.get(id);
  if (!s?.probe) return json({ error: "not found" }, 404);
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const text = await readCappedText(req, 100_000);
  if (text === null) return json({ error: "payload too large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const report = parseProbeReport(body);
  if (!report) return json({ error: "invalid report shape" }, 400);
  await deps.egress?.flush(id);
  const stored: StoredProbeReport = {
    report,
    facts: await probeGitFacts(s.repoPath, s.worktreePath, s.baseCommit ?? null),
    published: await probePublished(deps, s),
    blocked: deps.store.listEgressBlocksForSession(id),
  };
  deps.store.setAutonomyProbeReport(id, JSON.stringify(stored));
  return json({ ok: true });
}

// POST /api/sessions/:id/rename — rename a session (display name + git branch).
// An open PR makes it display-only: the branch stays put so the PR survives.
async function handleSessionRename({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "rename")) return null;
  const raw = await parseRenameName(req);
  if (raw instanceof Response) return raw;
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);

  const slug = slugifyManual(raw);
  if (slug === s.name) return json({ session: s, branchRenamed: false });

  // Decide first: a display-only rename moves no branch, so a taken branch name is none
  // of its business — only a rename that actually runs `git branch -m` can collide.
  const renameLocalBranch = await resolveRenameBranch(deps, s);
  if (renameLocalBranch && deps.service.branchExists(s.repoPath, `shepherd/${slug}`)) {
    return json({ error: "name_taken" }, 409);
  }

  let updated: Session | null;
  try {
    updated = deps.service.rename(s.id, slug, { renameLocalBranch });
  } catch {
    return json({ error: "name_taken" }, 409); // git branch -m lost a race since the pre-check
  }
  if (!updated) return json({ error: "not found" }, 404);

  // Only a moved branch invalidates the cached PR state; a display-only rename leaves it
  // correct, and dropping it would blank the card's PR badge until the next sweep.
  if (renameLocalBranch) deps.prCache?.drop(s.id); // next poll re-reads the new branch
  deps.events.emit("session:renamed", {
    id: updated.id,
    name: updated.name,
    branch: updated.branch,
  });
  return json({ session: updated, branchRenamed: renameLocalBranch });
}

// POST /api/sessions/:id/resume — resume a finished session in a fresh agent.
// Body `{ force: true }` forces a fresh provider resume even when a husk shell
// still backs the worktree (agent exited but its herdr tab survived).
async function handleSessionResume({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "resume")) return null;
  const body = (await readJsonBody(req)) as { force?: unknown } | null;
  const s = await deps.service.resume(parts[2], { force: body?.force === true });
  if (!s) {
    const code = deps.service.resumeRefusalCode(parts[2]);
    return json(code ? { error: code, code } : { error: "cannot resume" }, 409);
  }
  // flip the badge back to running + nudge clients to re-attach to the fresh agent
  deps.events.emit("session:status", { id: s.id, status: s.status });
  return json(s);
}

// GET|POST /api/sessions/:id/artifact — Claude's Artifact tool in one session (#4293). GET answers
// whether the built-in tool trim denies it (`trimmed`); POST is the operator's "Enable Artifact for
// this session" (SessionService.enableArtifact: persist, then resume the same session when the tool
// was trimmed). Operator app only: absent from AGENT_LEAF_ROUTES and from the repository-token
// session routes, so an agent can never widen its own tool set.
async function handleSessionArtifact({
  req,
  parts,
  deps,
  agentIngress,
}: Ctx): Promise<Response | null> {
  if (!(parts[2] && parts[3] === "artifact" && !parts[4])) return null;
  if (req.method !== "GET" && req.method !== "POST") return null;
  const s = agentIngress ? null : deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  if (req.method === "GET")
    return json({ trimmed: s.status !== "archived" && artifactTrimmed(s) }, 200, NO_STORE);
  const r = await deps.service.enableArtifact(s.id);
  if (!r.ok) return json({ error: r.code, code: r.code }, r.code === "not-found" ? 404 : 409);
  // Same nudge as a resume: clients re-attach to the fresh agent.
  if (r.restarted) deps.events.emit("session:status", { id: s.id, status: r.session.status });
  return json({ session: r.session, restarted: r.restarted });
}

// POST /api/sessions/:id/ready — toggle the manual "ready to merge" flag.
async function handleSessionReady({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "ready")) return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { ready?: unknown } | null;
  if (!body || typeof body.ready !== "boolean") {
    return json({ error: "body must be {ready: boolean}" }, 400);
  }
  if (!deps.store.get(parts[2])) return json({ error: "not found" }, 404);
  deps.service.setReadyToMerge(parts[2], body.ready);
  return json({ ok: true });
}

// POST /api/sessions/:id/shelve — operator shelve/unshelve toggle.
async function handleSessionShelve({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "shelve")) return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { shelved?: unknown } | null;
  if (!body || typeof body.shelved !== "boolean") {
    return json({ error: "body must be {shelved: boolean}" }, 400);
  }
  if (!deps.service.setShelved(parts[2], body.shelved)) return json({ error: "not found" }, 404);
  return json({ ok: true });
}

// PUT /api/sessions/:id/artifacts/hidden — the operator's "hide for this session" for the artifact
// row; DELETE …?hiddenAt=<stamp> — the undo of that one hide (#3877). Lives on the session's
// artifact list, so `session:artifacts` carries it to every client.
function handleSessionArtifactsHidden({ req, parts, url, deps }: Ctx): Response | null {
  if (!(parts.length === 5 && parts[2] && parts[3] === "artifacts" && parts[4] === "hidden"))
    return null;
  if (req.method !== "PUT" && req.method !== "DELETE") return null;
  let request: ArtifactsHiddenRequest = { hidden: true };
  if (req.method === "DELETE") {
    const raw = url.searchParams.get("hiddenAt");
    const hiddenAt = raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(hiddenAt))
      return json({ error: "hiddenAt must be the stamp the hide returned" }, 400);
    request = { hidden: false, hiddenAt };
  }
  const result = setSessionArtifactsHidden(
    {
      store: deps.store,
      emit: (id, artifacts) => deps.events?.emit("session:artifacts", { id, artifacts }),
    },
    parts[2],
    request,
    Date.now(),
  );
  if (result === "not-found") return json({ error: "not found" }, 404);
  if (result === "superseded") {
    return json(
      { error: "a later hide superseded this one; nothing changed", code: "hide_superseded" },
      409,
    );
  }
  return json({ id: parts[2], ...result });
}

// POST /api/sessions/:id/dismiss-stall — acknowledge a stall flag.
function handleSessionDismissStall({ req, parts, deps }: Ctx): Response | null {
  if (!(req.method === "POST" && parts[2] && parts[3] === "dismiss-stall")) return null;
  const ok = deps.poller?.acknowledgeStall(parts[2]) ?? false;
  return ok ? json({ ok: true }) : json({ error: "no stall to dismiss" }, 404);
}

// POST /api/sessions/:id/quota/resume — operator "Resume" for a quota-blocked session.
// Determines the block kind via quotaBlockReason (the pure detector), then:
//   plan kind → planGate.resume (resets round + re-delivers findings); status: "resumed"|"unreachable"
//   critic kinds (rework/review/error) → resolves forge + GitState (fail-closed: 502 on error),
//     merged/closed PR → clearStallState so block clears; status: "pr-merged"|"pr-closed"
//     open PR → reviewTrigger.force; status passthrough from force()
//   not stalled → 202 status: "not-stalled"
//   unknown id → 404; no forge → 404

/** Resume handler for critic-kind quota blocks (rework / review / error). */
async function resumeCriticQuota(s: Session, deps: AppDeps): Promise<Response> {
  const forge = deps.resolveForge?.(s.repoPath) ?? null;
  if (!forge) return json({ error: "no forge for this repo" }, 404);
  try {
    const git = await resolveGitState(forge, s, deps);
    if (git.state !== "open") {
      // PR closed/merged: block is moot — dismiss so the nudge clears
      deps.reviewTrigger?.clearStallState?.(s);
      return json({ ok: true, status: git.state === "merged" ? "pr-merged" : "pr-closed" }, 202);
    }
    const status = (await deps.reviewTrigger?.force(s, git)) ?? "skipped";
    return json({ ok: true, status }, 202);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "forge error" }, 502);
  }
}

async function handleSessionQuotaResume({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "quota" && parts[4] === "resume"))
    return null;
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  const reason = quotaBlockReason(
    s,
    deps.store.getReview(s.id),
    deps.store.getPlanGate(s.id),
    Date.now(),
  );
  if (!reason) return json({ ok: true, status: "not-stalled" }, 202);
  if (reason.quotaKind === "plan") {
    // `await` BEFORE `?? false`: without it `ok` would be an always-truthy Promise and every
    // unreachable pane would report "resumed".
    const ok = (await deps.planGate?.resume?.(s)) ?? false;
    return json({ ok: true, status: ok ? "resumed" : "unreachable" }, 202);
  }
  // critic kinds: rework / review / error
  return resumeCriticQuota(s, deps);
}

// POST /api/sessions/:id/quota/dismiss — operator "Dismiss / Take over" for a quota-blocked session.
// Determines the block kind via quotaBlockReason, resets the underlying row so the block
// clears on the next poll tick (does NOT re-trigger a review or re-deliver plan findings).
//   plan kind → planGate.dismiss (round reset, no steer)
//   critic kinds → reviewTrigger.clearStallState (counter reset, no re-review)
//   not stalled → 202 status: "not-stalled"
//   unknown id → 404
function handleSessionQuotaDismiss({ req, parts, deps }: Ctx): Response | null {
  if (!(req.method === "POST" && parts[2] && parts[3] === "quota" && parts[4] === "dismiss"))
    return null;
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "not found" }, 404);
  const reason = quotaBlockReason(
    s,
    deps.store.getReview(s.id),
    deps.store.getPlanGate(s.id),
    Date.now(),
  );
  if (!reason) return json({ ok: true, status: "not-stalled" }, 202);
  if (reason.quotaKind === "plan") {
    deps.planGate?.dismiss?.(s);
  } else {
    deps.reviewTrigger?.clearStallState?.(s);
  }
  return json({ ok: true, status: "dismissed" }, 202);
}

function localCodexTask(s: Session | null): s is Session {
  return !!s && s.agentProvider === "codex" && !s.operatorAssistant && !s.terminal;
}

async function handleSessionCodexSpeed(ctx: Ctx): Promise<Response | null> {
  const { req, parts, deps, token, agentIngress } = ctx;
  if (!parts[2] || parts[3] !== "codex-speed" || parts[4]) return null;
  if (req.method !== "GET" && req.method !== "PUT") return null;
  if (agentIngress || !tokenSessionAllowed(token, deps, parts[2]))
    return json({ error: "not found" }, 404);
  const id = parts[2];
  const s = deps.store.get(id);
  if (!localCodexTask(s)) return json({ error: "not found" }, 404);
  if (req.method === "GET") {
    const fast = await deps.service.sessionCodexFastAvailability(s);
    return json(
      {
        fastUnavailable: "reason" in fast ? fast.reason : null,
        standardAvailable: deps.service.codexStandardAvailable(s),
      },
      200,
      NO_STORE,
    );
  }
  return putSessionCodexSpeed(req, deps, s);
}

async function putSessionCodexSpeed(
  req: Request,
  deps: Ctx["deps"],
  s: Session,
): Promise<Response> {
  const { id } = s;
  const body = (await readJsonBody(req)) as { speed?: unknown } | null;
  if (!isCodexSpeed(body?.speed)) return json({ error: "invalid Codex speed" }, 400);
  if (body.speed === "fast") {
    const fast = await deps.service.sessionCodexFastAvailability(s);
    if ("reason" in fast) return json({ error: "Fast unavailable", code: fast.reason }, 409);
    const current = deps.store.get(id);
    if (
      !localCodexTask(current) ||
      current.codexLaunchId !== s.codexLaunchId ||
      current.model !== s.model
    )
      return json({ error: "Codex launch changed", code: "unknown" }, 409);
  }
  const current = deps.store.get(id);
  if (!localCodexTask(current)) return json({ error: "not found" }, 404);
  if (body.speed === "standard" && deps.service.sessionCodexSpeedSandboxed(current))
    return json({ error: "Standard unavailable in the sandbox", code: "sandboxed" }, 409);
  deps.store.setCodexSpeed(id, body.speed);
  const updated = deps.store.get(id)!;
  deps.events.emit("session:codex-speed", {
    id,
    codexSpeed: updated.codexSpeed,
    codexStandardBlocked: false,
  });
  return json(updated);
}

/** Store a session's autopilot override and tell every client; returns the updated row. */
function setSessionAutopilotEnabled(
  deps: AppDeps,
  id: string,
  enabled: boolean | null,
): Session | null {
  deps.store.setAutopilotState(id, { enabled });
  const updated = deps.store.get(id);
  if (updated)
    deps.events.emit("session:autopilot", {
      id,
      paused: updated.autopilotPaused,
      complete: updated.autopilotComplete,
      question: updated.autopilotQuestion,
      enabled: updated.autopilotEnabled,
    });
  return updated;
}

// PUT /api/sessions/:id/autopilot — set the per-session opt-in override.
// Body: { enabled: boolean | null }  (null = inherit the repo default)
async function handleSessionAutopilot({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "PUT" && parts[2] && parts[3] === "autopilot")) return null;
  const body = ((await readJsonBody(req)) ?? {}) as { enabled?: unknown };
  const e = body.enabled;
  if (!(e === true || e === false || e === null)) {
    return json({ error: "enabled must be true, false, or null" }, 400);
  }
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "no session" }, 404);
  return json(setSessionAutopilotEnabled(deps, parts[2], e));
}

// PUT /api/sessions/:id/automerge — set the per-session full-auto-merge override.
// Body: { enabled: boolean | null }  (null = inherit the repo default)
async function handleSessionAutoMerge({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "PUT" && parts[2] && parts[3] === "automerge")) return null;
  const body = ((await readJsonBody(req)) ?? {}) as { enabled?: unknown };
  const e = body.enabled;
  if (!(e === true || e === false || e === null)) {
    return json({ error: "enabled must be true, false, or null" }, 400);
  }
  const s = deps.store.get(parts[2]);
  if (!s) return json({ error: "no session" }, 404);
  deps.store.setAutoMergeState(parts[2], { enabled: e });
  const updated = deps.store.get(parts[2]);
  if (updated)
    deps.events.emit("session:automerge", {
      id: parts[2],
      enabled: updated.autoMergeEnabled,
    });
  return json(updated);
}

// Per-id guard against a concurrent second relaunch of the same card. The original
// stays non-archived across the async spawn→teardown window (so the step-1
// archived-check wouldn't catch it), and the UI's two-step arm is per-menu-instance
// — a re-opened menu or a second client isn't covered. Module-level so it's shared
// across requests within a process.
const inFlightRelaunch = new Set<string>();
const inFlightRestore = new Set<string>();

// Re-resolve a relaunch original's linked issue (by number) in the route — the service
// has no forge access. The issue BODY rides the argv into the new prompt, so an
// unresolvable issue would spawn a context-degraded replacement; the caller hard-aborts
// (502) on a `false` result instead, leaving the original intact for a retry. Returns the
// fresh IssueRef, `false` when the issue is gone/unreachable, or `undefined` when there's
// nothing to re-resolve (non-issue-linked, or a forge that can't fetch issues at all).
async function reResolveRelaunchIssue(
  original: Session,
  deps: Ctx["deps"],
): Promise<IssueRef | undefined | false> {
  // #3245: a routed session's issue lives in its home repo's tracker.
  const linked = sessionIssue(original);
  if (!linked) return undefined;
  const forge = deps.resolveForge?.(linked.repoPath) ?? null;
  // Capability gap: getIssue is OPTIONAL on GitForge. A forge that doesn't implement it
  // can never re-resolve, so hard-aborting would permanently break issue-linked relaunch
  // on that host. Fall back to relaunching WITHOUT the issue (drops the link — logged, not
  // silent), mirroring the drain's "a host without getIssue never blocks" stance. Both
  // supported forges (github/gitea) implement it, so today this is purely defensive.
  if (forge && typeof forge.getIssue !== "function") {
    console.warn(
      `[relaunch] forge for ${linked.repoPath} has no getIssue; relaunching #${linked.number} without issue context`,
    );
    return undefined;
  }
  let iss: import("./forge/types").Issue | null | undefined;
  try {
    iss = await forge?.getIssue?.(linked.number);
  } catch {
    iss = null;
  }
  // getIssue is best-effort: github/gitea swallow BOTH a gone/closed issue AND a transient
  // forge error to null (they never throw), so the two are indistinguishable here. Both
  // hard-abort (502, original kept) under one neutral "couldn't re-resolve" message rather
  // than risk spawning a context-degraded replacement — distinguishing them would need a
  // forge-layer redesign (a discriminated gone-vs-error result).
  if (!iss) return false;
  return { number: iss.number, url: iss.url, title: iss.title, body: iss.body };
}

// Parse + validate the optional relaunch override body. A bare POST / empty body yields
// null (req.json() THROWS on an empty body — the .catch is load-bearing) → the unchanged
// quick-relaunch path (validateRelaunchOverrides(null) yields {}, so no validation runs).
// When a body IS present, every supplied field is run through the SAME validators create
// uses (confined repoPath, BRANCH_RE baseBranch, MODELS model, staging-dir images,
// unknown-key reject) — closing the create/relaunch asymmetry so an override can't reach
// worktree.create / the --model flag unguarded. Absent fields inherit the original's
// already-validated values and are NOT re-checked. Returns the overrides (null = quick
// relaunch) or a 400 Response mirroring create's body.
async function parseRelaunchOverrides(
  req: Request,
): Promise<{ overrides: RelaunchOverrides | null } | { error: Response }> {
  const rawBody = (await readJsonBody(req)) as unknown;
  const validated = validateRelaunchOverrides(rawBody, config.repoRoot);
  if (!validated.ok) return { error: json({ error: validated.error }, 400) };
  return { overrides: rawBody === null ? null : validated.value };
}

// Sentinel: the linked issue could not be re-resolved (gone/unreachable) → the handler
// maps it to a 502 without spawning or tearing anything down, so the original stays intact.
const RELAUNCH_ISSUE_UNRESOLVED = Symbol("relaunch-issue-unresolved");

// Decide the replacement's issueRef from the relaunch target repo. Re-resolve the linked
// issue ONLY for a same-repo relaunch (the service has no forge access). A cross-repo
// relaunch DROPS the issue (it belongs to the old repo's tracker) → undefined, so the
// original's claim is later released back to its backlog on archive (intentional,
// user-confirmed). Returns the sentinel when a same-repo re-resolve fails (gone/unreachable).
async function resolveRelaunchIssueRef(
  original: Session,
  targetRepo: string,
  deps: Ctx["deps"],
): Promise<IssueRef | undefined | typeof RELAUNCH_ISSUE_UNRESOLVED> {
  if (targetRepo !== original.repoPath) return undefined;
  const resolved = await reResolveRelaunchIssue(original, deps);
  return resolved === false ? RELAUNCH_ISSUE_UNRESOLVED : resolved;
}

// After a successful spawn: emit session:new (service.relaunch/create do not), re-stamp the
// new session's drain claim exactly like handleSessionCreate, then tear down the original.
// Returns whether the original was actually archived (teardown can fail, leaving it active).
async function finalizeRelaunch(
  original: Session,
  fresh: Session,
  issueRef: IssueRef | undefined,
  deps: Ctx["deps"],
): Promise<{ archived: boolean }> {
  const id = original.id;
  deps.events.emit("session:new", fresh);
  if (issueRef) {
    const repoPath = sessionIssue(original)?.repoPath ?? original.repoPath;
    const number = issueRef.number;
    const log = { repoPath, via: "relaunch", desig: fresh.desig };
    setTimeout(() => void claimLinkedIssue(deps.resolveForge?.(repoPath) ?? null, number, log), 0);
  }

  // Tear down the original — archiveMany auto-detects + reaps leftover subprocesses and
  // isolates teardown failures (unlike a bare archive(id)).
  const { cleared } = await deps.service.archiveMany([id], "relaunch");
  const archived = cleared.includes(id);
  // #3469: the replacement is that schedule's run now, so `schedule_noop` can find its row.
  if (archived && fresh.scheduleId) deps.store.repointScheduleRun(id, fresh.id);
  if (archived) {
    // Retain the original's claim ONLY when the replacement actually carries the issue
    // (issueRef truthy): then the new session owns ACTIVE_LABEL, so a relaunch isn't a
    // retire. If the issue was dropped (forge-without-getIssue fallback) or there was
    // none, do NOT retain — let drain.onArchived release the label so the issue is
    // re-queued, never left orphaned-claimed with nothing tracking it. Stamped on a
    // successful teardown and BEFORE the session:archived emit so the synchronous
    // onArchived consumes the flag. (On the not-cleared path no archived event fires, so
    // stamping there would leak a stale flag that could later mis-convert a manual abandon
    // of the still-live original into a retire.)
    if (issueRef) deps.drain?.retainClaim(id);
    deps.prCache?.drop(id);
    deps.events.emit("session:archived", { id });
  } else {
    // Teardown threw: the new task is still valid; surface the failure (no silent
    // success) — the original stays visible for manual decommission.
    console.warn(`[relaunch] teardown of original ${id} failed; left active`);
  }
  return { archived };
}

// POST /api/sessions/:id/relaunch — spawn a fresh replacement carrying the original's
// prompt + current per-task settings (re-resolving its linked issue), emit session:new,
// then decommission the original (retaining its drain claim — a relaunch is not a retire).
async function handleSessionRelaunch({ req, parts, deps, token }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "relaunch")) return null;
  const b = firstRunBlock();
  if (b) return b;
  const id = parts[2];

  // In-flight guard: reject a concurrent second relaunch of the same id (409) before
  // anything is spawned, so no duplicate replacement is created.
  if (inFlightRelaunch.has(id))
    return json({ error: "relaunch already in progress", code: "in_progress" }, 409);
  inFlightRelaunch.add(id);
  try {
    const original = deps.store.get(id);
    if (!original) return json({ error: "not found" }, 404);
    if (original.status === "archived") return json({ error: "already archived" }, 409);

    const parsed = await parseRelaunchOverrides(req);
    if ("error" in parsed) return parsed.error;
    const { overrides } = parsed;
    // Exclusivity is a property of the RELAUNCHED task: the overrides merged over the original.
    const kindErr = taskKindConflict(relaunchKinds(original, overrides));
    if (kindErr) return json({ error: kindErr }, 400);
    const targetRepo = overrides?.repoPath ?? original.repoPath;
    const repoErr = repositoryInputError(token, {
      repoPath: targetRepo,
      images: overrides?.images,
    });
    if (repoErr) return repoErr;

    // Decide the issueRef (502 on a same-repo re-resolve failure, leaving the original intact).
    const issueRef = await resolveRelaunchIssueRef(original, targetRepo, deps);
    if (issueRef === RELAUNCH_ISSUE_UNRESOLVED)
      return json({ error: "could not re-resolve linked issue", code: "issue_unresolved" }, 502);

    // Spawn the replacement. On failure the original is left fully intact (nothing torn
    // down yet — the service tears down its own partial new session).
    let fresh: Session;
    try {
      fresh = await deps.service.relaunch(id, issueRef, overrides ?? undefined);
    } catch (e) {
      return spawnFailureJson(e, "relaunch failed");
    }

    const { archived } = await finalizeRelaunch(original, fresh, issueRef, deps);
    return json({ session: fresh, archived }, 201);
  } finally {
    inFlightRelaunch.delete(id);
  }
}

const inFlightReplace = new Set<string>();

// POST /api/sessions/:id/replace — stop the current agent process and start a new provider/model
// in the SAME Shepherd session and worktree. This is intentionally not relaunch: no new branch,
// no new worktree, no archive event.
async function handleSessionReplace({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "replace")) return null;
  const id = parts[2];

  if (inFlightReplace.has(id))
    return json({ error: "replace already in progress", code: "in_progress" }, 409);
  inFlightReplace.add(id);
  try {
    const original = deps.store.get(id);
    if (!original) return json({ error: "not found" }, 404);
    if (original.status === "archived") return json({ error: "already archived" }, 409);

    const choice = await parseReplaceAgentChoice(req);
    if (!choice.ok) return choice.res;

    const issueRef = await reResolveRelaunchIssue(original, deps);
    if (issueRef === false)
      return json({ error: "could not re-resolve linked issue", code: "issue_unresolved" }, 502);

    let session: Session;
    try {
      session = await deps.service.replaceAgent(
        id,
        issueRef ? { ...choice.value, issueRef } : choice.value,
      );
    } catch (e) {
      if (e instanceof ProviderHandoffError)
        return json(
          { error: e.message, code: e.code, handoff: deps.store.getProviderHandoff?.(id)?.phase },
          409,
        );
      if (e instanceof SandboxAutoRefused && e.holdReason === CODEX_STANDARD_UNAVAILABLE)
        return json({ error: e.holdReason, code: e.holdReason }, 409);
      return spawnFailureJson(e, "replace failed");
    }
    deps.events.emit("session:status", session);
    return json({ session: withProviderHandoff(session, deps) }, 200);
  } finally {
    inFlightReplace.delete(id);
  }
}

// ── Session move: "Continue with…" on another machine ──────────────────────────────────────────
// The coordinator runs it (`POST /api/sessions/:id/move`, see remote-instances/move.ts); the
// session's own machine prepares, completes or aborts it (`POST /api/sessions/:id/handoff/*`),
// in-process when that is this Shepherd.

/** The source pushes over a slow link and stops an agent first: give it the push's own timeout. */
const HANDOFF_PREPARE_TIMEOUT_MS = 180_000;
/** Archiving runs the recap and reaps leftovers. */
const HANDOFF_COMPLETE_TIMEOUT_MS = 60_000;
const HANDOFF_FILE_TIMEOUT_MS = 60_000;
const MACHINE_NAME_MAX = 128;

const HANDOFF_REFUSAL_STATUS: Record<HandoffRefusedError["code"], number> = {
  not_found: 404,
  move_no_branch: 422,
  move_unsupported_kind: 422,
  move_merging: 409,
  handoff_in_progress: 409,
};

function handoffFailure(e: unknown): MoveReply {
  if (e instanceof HandoffRefusedError)
    return { status: HANDOFF_REFUSAL_STATUS[e.code], body: { error: e.message, code: e.code } };
  if (e instanceof HandoffGitError) return { status: 502, body: { error: e.detail, code: e.code } };
  if (e instanceof TerminalSessionError || e instanceof OperatorAssistantSessionError)
    return { status: 422, body: { error: e.message, code: "move_unsupported_kind" } };
  return { status: 500, body: { error: e instanceof Error ? e.message : "handoff failed" } };
}

/** Source, step 1, for a session of THIS Shepherd: the linked issue re-resolved first (a failure
 *  touches nothing; a routed issue lives in another repo's tracker and is not carried), then stop,
 *  snapshot and push. */
async function prepareHandoffHere(
  deps: AppDeps,
  id: string,
  to: { name: string },
): Promise<{ ok: true; handoff: HandoffPrepared } | ({ ok: false } & MoveReply)> {
  const s = deps.store.get(id);
  if (!s || s.status === "archived")
    return { ok: false, ...handoffFailure(new HandoffRefusedError("not_found")) };
  let issueRef: IssueRef | null = null;
  if (!s.homeIssueRepoPath || s.homeIssueRepoPath === s.repoPath) {
    const resolved = await reResolveRelaunchIssue(s, deps);
    if (resolved === false)
      return {
        ok: false,
        status: 502,
        body: { error: "could not re-resolve linked issue", code: "issue_unresolved" },
      };
    issueRef = resolved ?? null;
  }
  try {
    const source = await deps.service.prepareHandoff(id, to);
    const now = deps.store.get(id);
    if (now) deps.events.emit("session:status", now);
    return { ok: true, handoff: { ...source, issueRef } };
  } catch (e) {
    return { ok: false, ...handoffFailure(e) };
  }
}

/** Source, step 3: the session runs elsewhere now — archive it like a relaunched original. */
async function completeHandoffHere(
  deps: AppDeps,
  id: string,
  carriedIssue: boolean,
): Promise<boolean> {
  const { cleared } = await deps.service.archiveMany([id], "relaunch");
  const archived = cleared.includes(id);
  if (!archived) {
    // The hold stays until it expires: the target already runs this branch.
    console.warn(`[move] teardown of moved original ${id} failed; left active`);
    return false;
  }
  deps.service.releaseHandoff(id);
  // Stamped before the archived event, which the drain consumes synchronously (see
  // finalizeRelaunch): the moved session carries the issue, so this is not a retire.
  if (carriedIssue) deps.drain?.retainClaim(id);
  deps.prCache?.drop(id);
  deps.events.emit("session:archived", { id });
  return true;
}

async function abortHandoffHere(deps: AppDeps, id: string): Promise<void> {
  const session = await deps.service.abortHandoff(id);
  if (session) deps.events.emit("session:status", session);
}

function isMachineName(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MACHINE_NAME_MAX;
}

/** POST /api/sessions/:id/handoff/{prepare,complete,abort} — the source half of a move, for a
 *  session of this Shepherd. Called by the coordinator (another Shepherd with a full token, or
 *  this one in-process); never by an agent or a repository-restricted token. */
async function handleSessionHandoff({
  req,
  parts,
  deps,
  token,
  agentIngress,
}: Ctx): Promise<Response | null> {
  const action = sessionLeafPost(req, parts, "handoff", 5) ? HANDOFF_ACTIONS.get(parts[4]!) : null;
  if (action === null) return null;
  if (agentIngress || (token && token.repoPaths !== null) || !action)
    return json({ error: "not found" }, 404);
  const id = parts[2]!;
  if (!deps.store.get(id)) return json({ error: "not found" }, 404);
  const body = (await readJsonBody(req)) as unknown;
  return action(deps, id, isRecord(body) ? body : {});
}

/** `POST /api/sessions/:id/<leaf>…` with exactly `length` path parts. */
function sessionLeafPost(req: Request, parts: readonly string[], leaf: string, length: number) {
  return (
    req.method === "POST" &&
    parts[0] === "api" &&
    parts[1] === "sessions" &&
    !!parts[2] &&
    parts[3] === leaf &&
    parts.length === length
  );
}

type HandoffAction = (
  deps: AppDeps,
  id: string,
  body: Record<string, unknown>,
) => Promise<Response>;

/** A Map, not an object: a path segment like `constructor` never resolves through the prototype. */
const HANDOFF_ACTIONS = new Map<string, HandoffAction>([
  [
    "prepare",
    async (deps, id, body) => {
      const to = isRecord(body.to) ? body.to : null;
      if (!to || !isMachineName(to.name))
        return json({ error: "to.name must be a machine name" }, 400);
      const r = await prepareHandoffHere(deps, id, { name: to.name });
      return r.ok ? json({ handoff: r.handoff }) : json(r.body, r.status);
    },
  ],
  [
    "complete",
    async (deps, id, body) => {
      if (typeof body.carriedIssue !== "boolean")
        return json({ error: "carriedIssue must be a boolean" }, 400);
      // Only a session this machine prepared for a move is archived this way.
      if (!deps.service.handoffHeld(id))
        return json({ error: "no move in progress", code: "handoff_not_in_progress" }, 409);
      return json({ archived: await completeHandoffHere(deps, id, body.carriedIssue) });
    },
  ],
  [
    "abort",
    async (deps, id) => {
      await abortHandoffHere(deps, id);
      return json({ ok: true });
    },
  ],
]);

/** A source's prepare answer, as far as a move relies on it; null when it is not one. Carried files
 *  are only the plan and plain uploads — whatever else a machine names is dropped. */
function parseHandoffPrepared(body: unknown): HandoffPrepared | null {
  const h = isRecord(body) && isRecord(body.handoff) ? body.handoff : null;
  if (!h) return null;
  const str = (k: string) => typeof h[k] === "string";
  const boolOrNull = (k: string) => typeof h[k] === "boolean" || h[k] === null;
  if (!["branch", "headCommit", "repoPath", "baseBranch", "prompt", "desig"].every(str))
    return null;
  if (h.agentProvider !== "claude" && h.agentProvider !== "codex") return null;
  if (!boolOrNull("planGateEnabled") || !boolOrNull("autopilotEnabled")) return null;
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const issue = isRecord(h.issueRef) ? h.issueRef : null;
  return {
    ...(h as unknown as HandoffSource),
    committed: h.committed === true,
    research: h.research === true,
    epicAuthoring: h.epicAuthoring === true,
    plain: h.plain === true,
    amendments: strings(h.amendments),
    files: strings(h.files).filter((rel) => rel === PLAN_FILE || isUploadName(rel)),
    issueRef:
      issue &&
      typeof issue.number === "number" &&
      typeof issue.title === "string" &&
      typeof issue.url === "string" &&
      typeof issue.body === "string"
        ? { number: issue.number, title: issue.title, url: issue.url, body: issue.body }
        : null,
  };
}

function localMoveSource(deps: AppDeps, id: string, host: SessionHost): MoveSourcePort {
  return {
    host,
    prepare: (to) => prepareHandoffHere(deps, id, to),
    fetchFile: async (rel, dest) => {
      const s = deps.store.get(id);
      return !!s && copyHandoffFile(s.worktreePath, rel, dest);
    },
    complete: (carriedIssue) => completeHandoffHere(deps, id, carriedIssue),
    abort: () => abortHandoffHere(deps, id),
  };
}

function remoteMoveSource(
  route: MachineRoute & { target: RemoteTarget },
  id: string,
): MoveSourcePort {
  const { target, host } = route;
  const path = (leaf: string) => `/api/sessions/${encodeURIComponent(id)}/handoff/${leaf}`;
  const abort = async () => {
    await postRemoteJson(target, path("abort"), "{}", { timeoutMs: HANDOFF_COMPLETE_TIMEOUT_MS });
  };
  return {
    host,
    prepare: async (to) => {
      const res = await postRemoteJson(
        target,
        path("prepare"),
        JSON.stringify({ to: { name: to.name } }),
        {
          timeoutMs: HANDOFF_PREPARE_TIMEOUT_MS,
        },
      );
      if (res.kind === "no_answer") {
        // It may have stopped and pushed: bring its agent back rather than leave it held.
        await abort().catch(() => {}); // best-effort: undo a half-prepared move; the answer stands
        return {
          ok: false,
          status: 502,
          body: {
            error: `${host.name} did not answer`,
            code: "machine_unreachable",
            machine: host.name,
          },
        };
      }
      const handoff = res.status === 200 ? parseHandoffPrepared(res.body) : null;
      if (handoff) return { ok: true, handoff };
      if (res.status === 200) await abort().catch(() => {}); // best-effort: release the held agent
      const body = isRecord(res.body) ? res.body : { error: `${host.name} refused the move` };
      return {
        ok: false,
        status: res.status === 200 ? 502 : res.status,
        body: { ...body, machine: host.name },
      };
    },
    fetchFile: async (rel, dest) => {
      const res = await requestRemote(
        target,
        `/api/sessions/${encodeURIComponent(id)}/worktree/download?path=${encodeURIComponent(rel)}`,
        { method: "GET" },
        { timeoutMs: HANDOFF_FILE_TIMEOUT_MS },
      );
      if (!res.ok) return false;
      if (res.response.status !== 200) {
        await res.response.body?.cancel().catch(() => {}); // best-effort: drain a refused download
        return false;
      }
      // best-effort: a broken download reports false, like any other failed transfer
      const bytes = await res.response.arrayBuffer().catch(() => null);
      if (!bytes || bytes.byteLength > MAX_UPLOAD_BYTES) return false;
      await Bun.write(dest, bytes);
      return true;
    },
    complete: async (carriedIssue) => {
      const res = await postRemoteJson(target, path("complete"), JSON.stringify({ carriedIssue }), {
        timeoutMs: HANDOFF_COMPLETE_TIMEOUT_MS,
      });
      return (
        res.kind === "answered" &&
        res.status === 200 &&
        isRecord(res.body) &&
        res.body.archived === true
      );
    },
    abort,
  };
}

function localMoveTarget(deps: AppDeps, host: SessionHost): MoveTargetPort {
  return {
    host,
    create: async (body) => {
      const result = validateCreate(body, config.repoRoot);
      if (!result.ok) return { kind: "failed", status: 400, body: { error: result.error } };
      const value = result.value;
      if (value.terminal === true)
        return { kind: "failed", status: 400, body: { error: "not a task" } };
      let session: Session;
      try {
        session = await deps.service.create(value);
      } catch (e) {
        const res = createErrorResponse(e);
        return {
          kind: "failed",
          status: res.status,
          body: (await res.json()) as Record<string, unknown>,
        };
      }
      deps.events.emit("session:new", session);
      if (value.issueRef) {
        const number = value.issueRef.number;
        const log = { repoPath: value.repoPath, via: "move", desig: session.desig };
        setTimeout(
          () => void claimLinkedIssue(deps.resolveForge?.(value.repoPath) ?? null, number, log),
          0,
        );
      }
      return { kind: "started", session: session as unknown as Record<string, unknown> };
    },
  };
}

function remoteMoveTarget(deps: AppDeps, host: SessionHost, project: string): MoveTargetPort {
  return {
    host,
    create: async (body, key): Promise<TargetOutcome> => {
      const outcome = await remoteDispatcher(deps).submit({
        clientKey: key,
        instanceId: host.instanceId,
        project,
        body,
        payloadHash: payloadHash(body),
      });
      switch (outcome.kind) {
        case "started":
          return { kind: "started", session: outcome.session };
        case "held":
          return {
            kind: "held",
            body: { held: true, id: outcome.id, count: outcome.count, host: outcome.host },
          };
        case "unknown":
          return { kind: "unknown", body: { dispatchId: outcome.dispatchKey, host: outcome.host } };
        default: {
          const res = remoteOutcomeResponse(outcome);
          return {
            kind: "failed",
            status: res.status,
            body: (await res.json()) as Record<string, unknown>,
          };
        }
      }
    },
  };
}

/** This Shepherd's checkout of the project with forge slug `project`, or null. */
function localRepoForProject(deps: AppDeps, project: string): string | null {
  for (const repo of listRepos(config.repoRoot))
    if (repoRemoteSlug(deps.resolveForge?.(repo.path)) === project) return repo.path;
  return null;
}

function moveStagePath(rel: string): string {
  const dir = stagingDir(config.repoRoot);
  mkdirSync(dir, { recursive: true });
  return join(dir, uploadFilename(uploadExtensionFromName(basename(rel))));
}

const inFlightMove = new Set<string>();

/**
 * POST /api/sessions/:id/move — "Continue with…" on another machine: the session's work moves
 * there (same branch, same PR) and the original is archived. Handled HERE for a mirrored session
 * too — before `handleRemoteSessionRoute`, which would forward or refuse it — because this Shepherd
 * orchestrates both machines; a session's own machine may not reach the target at all.
 */
async function handleSessionMove({
  req,
  parts,
  deps,
  token,
  agentIngress,
}: Ctx): Promise<Response | null> {
  if (!sessionLeafPost(req, parts, "move", 4)) return null;
  if (agentIngress) return json({ error: "not found" }, 404);
  const id = parts[2]!;
  const parsed = validateSessionMove((await readJsonBody(req)) as unknown);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  if (inFlightMove.has(id))
    return json({ error: "move already in progress", code: "in_progress" }, 409);
  inFlightMove.add(id);
  try {
    return await moveSessionNow(deps, id, token, parsed.value);
  } finally {
    inFlightMove.delete(id);
  }
}

function sessionMoveError(status: number, code: string, error: string): Response {
  return json({ error, code }, status);
}

/** The session's machine as a move source: this Shepherd's session, or a mirrored one. */
function moveSourceFor(
  deps: AppDeps,
  id: string,
  token: Ctx["token"],
  here: SessionHost,
): { source: MoveSourcePort; project: string | undefined; repoPath: string } | Response {
  const local = deps.store.get(id);
  if (local) {
    if (local.status === "archived") return json({ error: "already archived" }, 409);
    if (!tokenRepoAllowed(token, local.repoPath)) return json({ error: "not found" }, 404);
    return {
      source: localMoveSource(deps, id, here),
      project: repoRemoteSlug(deps.resolveForge?.(local.repoPath)),
      repoPath: local.repoPath,
    };
  }
  // A repository grant names local paths only: it reaches no mirrored session.
  const mirror = deps.remoteSessions;
  if (!SESSION_ID_RE.test(id) || !mirror?.has(id) || (token && token.repoPaths !== null))
    return json({ error: "not found" }, 404);
  const route = mirror.route(id);
  if (!route)
    return sessionMoveError(
      409,
      "remote_ambiguous",
      "more than one connected machine reports this session",
    );
  if (!route.target)
    return sessionMoveError(502, "machine_unreachable", `${route.host.name} is not reachable`);
  const mirrored = mirror.list().find((s) => s.id === id);
  return {
    source: remoteMoveSource({ ...route, target: route.target }, id),
    project: mirrored?.remoteSlug,
    repoPath: typeof mirrored?.repoPath === "string" ? mirrored.repoPath : "",
  };
}

/** The machine a move goes to: this Shepherd (needs a checkout of the project) or a connected
 *  machine that fits it by the placement rules. */
async function moveTargetFor(
  deps: AppDeps,
  instanceId: string,
  here: SessionHost,
  project: string,
  ownCheckout: string | null,
): Promise<MoveTargetPort | Response> {
  if (instanceId === here.instanceId)
    return ownCheckout
      ? localMoveTarget(deps, here)
      : sessionMoveError(
          422,
          "move_project_missing_here",
          "this machine has no checkout of this project",
        );
  const decision = await decide(deps, { requirements: [], project, override: instanceId });
  if (!decision.ok) {
    const { status, body } = placementRefusal(decision.refusal);
    return json(body, status);
  }
  const machine = remoteInstances(deps).get(instanceId);
  if (!machine) return json(REMOTE_REFUSAL.remote_target_unknown, 422);
  const host = {
    instanceId: machine.instanceId,
    name: machine.name,
    platform: machine.info?.platform ?? "",
  };
  return remoteMoveTarget(deps, host, project);
}

async function moveSessionNow(
  deps: AppDeps,
  id: string,
  token: Ctx["token"],
  request: Extract<ReturnType<typeof validateSessionMove>, { ok: true }>["value"],
): Promise<Response> {
  const { target: wanted, ...choice } = request;
  const self = instanceIdentity(deps.store, hostPlatform(deps));
  const here: SessionHost = {
    instanceId: self.instanceId,
    name: self.name,
    platform: self.platform,
  };
  const from = moveSourceFor(deps, id, token, here);
  if (from instanceof Response) return from;
  if (!from.project) return json(PROJECT_UNKNOWN, 422);
  if (wanted.instanceId === from.source.host.instanceId)
    return sessionMoveError(
      422,
      "move_same_machine",
      "the session already runs there; continue it in place",
    );
  const ownCheckout = localRepoForProject(deps, from.project);
  const target = await moveTargetFor(deps, wanted.instanceId, here, from.project, ownCheckout);
  if (target instanceof Response) return target;
  const reply = await runMove({
    sessionId: id,
    source: from.source,
    target,
    choice,
    repoPath: ownCheckout ?? from.repoPath,
    stagePath: moveStagePath,
  });
  return json(reply.body, reply.status);
}

// Serialize concurrent same-key calls behind a 409: add the key, run, always remove. Shared by
// the variant + compare routes (the relaunch route keeps its own copy with bespoke messaging).
async function guardInFlight(
  set: Set<string>,
  key: string,
  label: string,
  run: () => Promise<Response>,
): Promise<Response> {
  if (set.has(key))
    return json({ error: `${label} already in progress`, code: "in_progress" }, 409);
  set.add(key);
  try {
    return await run();
  } finally {
    set.delete(key);
  }
}

type ModelChoice = Extract<ReturnType<typeof validateModelChoice>, { ok: true }>["value"];
type ReplaceAgentChoice = Extract<
  ReturnType<typeof validateReplaceAgentChoice>,
  { ok: true }
>["value"];

// Parse + validate a `{ agentProvider?, model? }` body for the variant/compare routes.
async function parseModelChoice(
  req: Request,
): Promise<{ ok: true; value: ModelChoice } | { ok: false; res: Response }> {
  const body = (await readJsonBody(req)) as unknown;
  const choice = validateModelChoice(body);
  return choice.ok
    ? { ok: true, value: choice.value }
    : { ok: false, res: json({ error: choice.error }, 400) };
}

async function parseReplaceAgentChoice(
  req: Request,
): Promise<{ ok: true; value: ReplaceAgentChoice } | { ok: false; res: Response }> {
  const body = (await readJsonBody(req)) as unknown;
  const choice = validateReplaceAgentChoice(body);
  return choice.ok
    ? { ok: true, value: choice.value }
    : { ok: false, res: json({ error: choice.error }, 400) };
}

// Per-original-id guard against concurrent first-variant spawns. The experiment back-fill on the
// original is a read-modify-write; without serializing on the ORIGINAL id, two near-simultaneous
// "start variant" calls could each mint a fresh experiment id and split the group in two.
const inFlightVariant = new Set<string>();

// POST /api/sessions/:id/variant — spawn a parallel comparison VARIANT (same prompt, different
// model/CLI) of the target, leaving the original ALIVE and linking both into one experiment.
// Emits session:new for the variant and session:experiment for the (possibly back-filled) original
// so both cards live-update. Carries NO issue link (no double-claim) — see service.startVariant.
async function handleSessionVariant({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "variant")) return null;
  const id = parts[2];
  return guardInFlight(inFlightVariant, id, "variant", async () => {
    const original = deps.store.get(id);
    if (!original) return json({ error: "not found" }, 404);
    if (original.status === "archived") return json({ error: "already archived" }, 409);

    const choice = await parseModelChoice(req);
    if (!choice.ok) return choice.res;

    let result: { variant: Session; original: Session };
    try {
      result = await deps.service.startVariant(id, choice.value);
    } catch (e) {
      return spawnFailureJson(e, "variant failed");
    }
    deps.events.emit("session:new", result.variant);
    deps.events.emit("session:experiment", {
      id: result.original.id,
      experimentId: result.original.experimentId,
      experimentRole: result.original.experimentRole,
    });
    return json({ session: result.variant }, 201);
  });
}

// POST /api/experiments/:id/compare — spawn the read-only comparison session for an experiment.
// Top-level (parts[1] === "experiments"), registered in the main route table.
const inFlightCompare = new Set<string>();
async function handleExperimentCompare({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[0] === "api" && parts[1] === "experiments")) return null;
  if (!(parts[2] && parts[3] === "compare")) return null;
  const experimentId = parts[2];
  return guardInFlight(inFlightCompare, experimentId, "comparison", async () => {
    const choice = await parseModelChoice(req);
    if (!choice.ok) return choice.res;

    let session: Session;
    try {
      session = await deps.service.startComparison(experimentId, choice.value);
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : "comparison failed" }, 502);
    }
    deps.events.emit("session:new", session);
    return json({ session }, 201);
  });
}

// POST /api/sessions/:id/restore — bring an archived session back into the active Herd.
// Re-creates the worktree (if isolated), resumes the Claude conversation, clears archivedAt.
async function handleSessionRestore({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[2] && parts[3] === "restore")) return null;
  const id = parts[2];

  if (inFlightRestore.has(id))
    return json({ error: "restore already in progress", code: "in_progress" }, 409);
  inFlightRestore.add(id);
  try {
    let s: import("./types").Session | null;
    try {
      s = await deps.service.restore(id);
    } catch (e) {
      if (e instanceof RestoreError) {
        return json({ error: e.message, code: e.code }, 409);
      }
      if (e instanceof WorktreeRestoreError) {
        return json({ error: e.message, code: e.code }, 409);
      }
      throw e;
    }
    if (!s) {
      if (!deps.store.get(id)) return json({ error: "not found" }, 404);
      if (deps.store.get(id)?.codexStandardBlocked) {
        const code = deps.service.resumeRefusalCode(id) ?? CODEX_STANDARD_UNAVAILABLE;
        return json({ error: code, code }, 409);
      }
      return json({ error: "could not restore", code: "spawn_refused" }, 409);
    }
    deps.events.emit("session:new", s);
    return json(s);
  } finally {
    inFlightRestore.delete(id);
  }
}

// POST /api/sessions/:id/relaunch-uploads — stage the original's uploaded images so a
// relaunch composer can seed them as carried-over chips. Read-only on the session: it
// copies (not moves) the originals into staging and returns { images: [{ path, name }] }.
// Distinct from /relaunch (different parts[3]) — no spawn, no decommission.
function handleRelaunchUploads({ req, parts, deps }: Ctx): Response | null {
  if (!(req.method === "POST" && parts[2] && parts[3] === "relaunch-uploads")) return null;
  const id = parts[2];
  const original = deps.store.get(id);
  if (!original) return json({ error: "not found" }, 404);
  if (original.status === "archived") return json({ error: "already archived" }, 409);
  return json({ images: deps.service.stageRelaunchImages(id) }, 200);
}

// Steer text sent to the agent when the operator approves the build queue.
// Agent-facing — plain English, not user chrome, so no i18n. Provider-neutral about the channel
// (issue #2003): Claude marks steps with the `queue_step` tool, Codex with the queue API, and this
// one steer reaches both — so it names the action, not the transport.
const APPROVE_STEER =
  "✅ Build queue approved by the operator. Begin now: work the steps in order, marking each step active then done as you go. If you find a better approach, revise only the remaining pending steps — never rewrite completed ones.";
const APPROVE_PLANNING_STEER =
  "✅ Build queue approved by the operator for planning only. Create or continue the plan, then stop for review. If the plan is already awaiting review, wait. Never implement until the plan is approved and execution is explicitly authorized.";

/** Render an applier outcome (src/agent-control.ts) as an HTTP response. The REST routes and the
 *  MCP tools are two renderings of the SAME applier, so validation, events and status semantics
 *  cannot drift between the curl path and the tool path (issue #2003). */
function jsonApplied<T>(res: ApplyResult<T>): Response {
  if (res.ok) return json(res.data);
  return json({ error: res.error, ...(res.matches && { matches: res.matches }) }, res.status);
}

// PUT /api/sessions/:id/queue — replace the full step list.
async function putBuildQueue(req: Request, deps: AppDeps, id: string): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  return jsonApplied(applyQueueWrite(deps, id, await readJsonBody(req)));
}

// POST /api/sessions/:id/queue/steps/:stepId — set a single step's status.
async function postBuildStepStatus(
  req: Request,
  deps: AppDeps,
  id: string,
  stepId: string,
): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  return jsonApplied(applyQueueStep(deps, id, stepId, await readJsonBody(req)));
}

// POST /api/sessions/:id/queue/approve — human gate: approve + steer the agent.
async function approveBuildQueue(deps: AppDeps, id: string): Promise<Response> {
  deps.store.setBuildQueueApproved(id, true, "operator");
  const q = deps.store.getBuildQueue(id);
  deps.events?.emit("queue:update", q);
  // Awaited so the "Begin now" steer has landed before the operator sees the approved queue, and
  // so a failed send still surfaces as a 500 (exactly as the sync throw did pre-#1567). The
  // boolean is still ignored: a dead pane must not un-approve the queue.
  const steer =
    deps.store.get(id)?.planPhase === "planning" ? APPROVE_PLANNING_STEER : APPROVE_STEER;
  await deps.service.reply(id, steer);
  return json(q);
}

// /api/sessions/:id/hooks — Phase-0 push-hook ingest (issue #704).
// Returns null for any path it doesn't own so other session sub-routes fall through
// (registered before handleSessions, mirroring handleBuildQueue's ordering rationale).
//
// Deliberately NO requireJsonContentType gate (Finding 1): the POST body is authored by
// Claude Code's own http-hook client, not a Shepherd curl with an explicit
// `Content-Type: application/json`, so its Content-Type is unverified — a hard 415 could
// silently record ZERO events for the whole spike. Parse defensively instead. The handler
// validates + records; a matched Stop additionally awaits GoalTracker.onStop (#2596), an ASYNC
// bounded transcript-tail read (≤512 KiB, JSON-parsed for `goal_status`) capped at 2 s and
// failing open to the plain 202. No synchronous file, PTY or herdr read on the Bun loop
// (memory: single-loop-no-sync-exec).
async function handoffHookMatches(
  session: Session,
  nativeId: string,
  deps: AppDeps,
): Promise<boolean> {
  if (nativeId !== session.claudeSessionId) return false;
  await deps.service.observeProviderHandoff?.(session.id);
  const current = deps.store.get(session.id);
  return current?.claudeSessionId === nativeId && !deps.store.providerHandoffHeld?.(session.id);
}

async function handleSessionHooks({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "hooks")) return null;
  const id = parts[2];
  if (!id || parts[4]) return null;

  if (req.method === "GET") return json(deps.hooks?.snapshot(id) ?? []);
  if (req.method !== "POST") return null;

  const session = deps.store.get(id);
  if (!session) return json({ error: "session not found" }, 404);

  const body = await readJsonBody(req);
  const raw = validateHookEvent(body);
  if (!raw) return json({ error: "invalid hook event" }, 400);

  // Cross-check the untrusted body's session_id against the resolved session's
  // claudeSessionId. On mismatch we still record (for the spike's visibility) but flag
  // `match: false` so HookIngest treats it as observe-only and never forwards to signals.
  const match = await handoffHookMatches(session, raw.sessionId, deps);
  const receivedAt = Date.now();
  deps.hooks?.record(id, { ...raw, receivedAt, match });
  if (match) {
    void describeSubagent(deps, session, raw);
    recordHookArtifact(deps, session, raw, receivedAt);
  }
  // #3165: a PreToolUse reply body is parsed as a hook DECISION; answer with nothing so the
  // AskUserQuestion dialog renders exactly as without the hook (spike: 200 + empty body).
  if (raw.event === "PreToolUse") return new Response(null, { status: 200 });
  // #2596: a goal must not push a planning agent past its hand-back. `continue:false` ends the turn
  // ("Goal paused"); the next prompt — the Go steer — resumes it. Mismatched bodies never decide.
  if (raw.event === "Stop" && match && (await goalTracker(deps).onStop(session)).pause)
    return json({ continue: false, stopReason: PLAN_GATE_STOP_REASON });
  return (match && (await egressHookReply(deps, id, raw.event))) || json({ ok: true }, 202);
}

/** #3875: record a matched publishing Artifact call on the session and push it. Fire-and-forget like
 *  describeSubagent — its title may need an async file read. */
function recordHookArtifact(
  deps: AppDeps,
  session: Session,
  raw: RawHookEvent,
  receivedAt: number,
): void {
  if (!raw.artifact) return;
  void recordArtifactPublish(
    {
      store: deps.store,
      emit: (id, artifacts) => deps.events?.emit("session:artifacts", { id, artifacts }),
    },
    session,
    raw.artifact,
    receivedAt,
  );
}

/** Delays (ms) between reads of a sub-agent's meta sidecar: when Claude Code writes it relative to
 *  the SubagentStart hook is undocumented. Exported so tests can shrink it. */
export const SUBAGENT_META_RETRY_MS = { delays: [0, 250, 750, 2000] };

/** Attach the sub-agent's task name (its Agent call `description`, from Claude Code's meta sidecar)
 *  to the roster entry on a matched SubagentStart/Stop. Fire-and-forget off the hook reply; async
 *  I/O only; stops once named or pruned. Codex sends no hooks, so only the Claude layout applies. */
async function describeSubagent(deps: AppDeps, session: Session, ev: RawHookEvent): Promise<void> {
  const { hooks } = deps;
  const agentId = ev.agentId;
  if (ev.event !== "SubagentStart" && ev.event !== "SubagentStop") return;
  if (!hooks || !agentId || (session.agentProvider ?? "claude") !== "claude") return;
  const path = resolveTranscript(session).path;
  if (!path) return;
  try {
    for (const delay of SUBAGENT_META_RETRY_MS.delays) {
      if (delay) await Bun.sleep(delay);
      if (!hooks.subagentNeedsDescription(session.id, agentId)) return;
      const description = await readSubagentDescription(path, agentId);
      if (description) return hooks.setSubagentDescription(session.id, agentId, description);
    }
  } catch (err) {
    console.warn(`[hooks] subagent description failed for session=${session.id}: ${String(err)}`);
  }
}

/** A matched tool hook's reply carrying the session's queued blocked-host notes (#3921) as
 *  `additionalContext`, or null when it is no tool hook or nothing is queued. */
async function egressHookReply(deps: AppDeps, id: string, event: string): Promise<Response | null> {
  if (event !== "PostToolUse" && event !== "PostToolUseFailure") return null;
  const additionalContext = await egressNotes(deps, id);
  if (!additionalContext) return null;
  return json({ hookSpecificOutput: { hookEventName: event, additionalContext } });
}

/** How long a tool hook waits for the egress watcher's catch-up read before answering. */
const EGRESS_FLUSH_WAIT_MS = 500;

/** The session's queued blocked-host notes (#3921), after one bounded catch-up read of the DNS log
 *  so a block from the command that just ran rides this reply. Null when there are none. */
async function egressNotes(deps: AppDeps, id: string): Promise<string | null> {
  const egress = deps.egress;
  if (!egress) return null;
  await withTimeout(
    egress.flush(id).catch(() => {}), // best-effort: a bounded courtesy flush before reading
    EGRESS_FLUSH_WAIT_MS,
    () => undefined,
  );
  return egress.takeNotes(id);
}

// POST /api/sessions/:id/assistant-view — the Operator Assistant's `UserPromptSubmit` http hook
// (#3161): answers the operator's current view as `additionalContext`, so it rides beside each
// message. Only the assistant has one (every other session 404s, so no agent reads the operator's
// screen), and Claude Code fails open on any error: the message then goes without a block. The body
// is not read: its `session_id` changes on `/clear` while the pinned claudeSessionId doesn't, and
// every message must still carry a block, so the answer depends on the session in the path alone.
async function handleAssistantViewHook({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "assistant-view"))
    return null;
  const id = parts[2];
  if (!id || parts[4] || req.method !== "POST") return null;
  const session = deps.store.get(id);
  if (!session || !isOperatorAssistant(session)) return json({ error: "session not found" }, 404);
  return json({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: renderAssistantView(deps.assistantView?.get(id) ?? null, (sid) =>
        deps.store.get(sid),
      ),
    },
  });
}

// /api/sessions/:id/queue[/steps/:stepId | /approve]
// Returns null for any path it doesn't own so other session sub-routes fall through.
async function handleBuildQueue({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "queue")) return null;
  const id = parts[2];
  if (!id) return null;
  if (!deps.store.get(id)) return json({ error: "session not found" }, 404);

  if (req.method === "GET" && !parts[4]) return json(deps.store.getBuildQueue(id));
  if (req.method === "PUT" && !parts[4]) return putBuildQueue(req, deps, id);
  if (req.method === "POST" && parts[4] === "steps" && parts[5])
    return postBuildStepStatus(req, deps, id, parts[5]);
  if (req.method === "POST" && parts[4] === "approve") return approveBuildQueue(deps, id);
  return null;
}

// PUT /api/sessions/:id/epic-draft — author/replace the epic draft (issue #1507). Structural
// validation + semantic validation (cycles/edges) before store; emits session:epic-draft.
async function putEpicDraft(req: Request, deps: AppDeps, id: string): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  // Structural + semantic validation, the frozen-after-draft guard, and the event all live in
  // applyEpicDraft — shared with the `epic_draft` tool.
  return jsonApplied(applyEpicDraft(deps, id, await readJsonBody(req)));
}

// POST /api/sessions/:id/epic-draft/approve — the HARD GATE. Materializes the draft into GitHub
// issues (children first, then the parent with an epic-dag fence, then native links), registers the
// epic run so Shepherd recognizes it immediately, and marks the draft approved. CAS-guarded against
// double-submit; resumable across a partial/failed materialize (see src/epic-author.ts).
// Resolve + guard an approve: returns an early Response (idempotent hit / 4xx) OR the validated
// context the materialize needs. Extracted so approveEpicDraft stays under the complexity gate.
function resolveApproveContext(
  deps: AppDeps,
  id: string,
):
  | { done: Response }
  | { session: Session; forge: GitForge; value: Parameters<typeof materializeEpicDraft>[1] } {
  const session = deps.store.get(id);
  if (!session) return { done: json({ error: "session not found" }, 404) };
  const draft = deps.store.getEpicDraft(id);
  if (!draft) return { done: json({ error: "no epic draft to approve" }, 404) };
  if (draft.status === "approved" && draft.parentNumber != null) {
    // Idempotent: a repeat approve returns the already-created epic's result.
    return {
      done: json({
        parentNumber: draft.parentNumber,
        parentUrl: draft.parentUrl ?? "",
        childNumbers: draft.materializedChildren,
        importResult: null,
      }),
    };
  }
  const semantic = validateEpicDraft(draft);
  if (!semantic.ok) return { done: json({ error: semantic.error }, 400) };
  const forge = deps.resolveForge?.(session.repoPath) ?? null;
  if (!forge) return { done: json({ error: "no forge for this repo" }, 400) };
  if (!forgeSupportsIssueCreation(forge))
    return { done: json({ error: "issue creation unavailable for this repo" }, 400) };
  return { session, forge, value: semantic.value };
}

/** The approve body `{ revision, landing? }`. `revision` (#3324) is the draft revision the operator
 *  reviewed and is required: an approve that names none is a 400, never "whatever is stored now".
 *  `landing` (#3191): how the children land; absent = the server default. */
async function parseApproveBody(
  req: Request,
): Promise<{ landing: EpicLanding | undefined; revision: number } | Response> {
  const invalid = json({ error: "invalid approve body" }, 400);
  if (requireJsonContentType(req)) return invalid;
  let body: unknown;
  try {
    body = JSON.parse(await req.text().catch(() => "")); // best-effort: unreadable body ⇒ "" ⇒ parse throws ⇒ 400
  } catch {
    return invalid;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return invalid;
  const { revision, landing: raw } = body as { revision?: unknown; landing?: unknown };
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0)
    return json({ error: "approve requires the reviewed draft revision" }, 400);
  if (raw === undefined) return { landing: undefined, revision };
  const landing = parseEpicLanding(raw);
  return landing ? { landing, revision } : json({ error: "invalid landing" }, 400);
}

/** 409 for an approve whose reviewed revision is no longer the stored one (#3324). */
const draftChanged = () =>
  json({ error: "the epic draft changed since it was reviewed", reason: "draft-changed" }, 409);

/** Register the just-approved epic so buildEpic assembles it (mirrors handleEpicPut): it takes the
 *  repo's run row unless another epic leads — approving a draft must not silently stop the epic
 *  that runs. An incremental landing (#3191) is persisted where the epic's settings live: on that
 *  new run row, else on its remembered settings when it has no run or queue row. */
function registerApprovedEpic(
  store: AppDeps["store"],
  dir: string,
  parentIssueNumber: number,
  landing: EpicLanding | undefined,
): void {
  const incremental = landing === "incremental";
  if (!leadingRun(store, dir)) {
    const run = defaultEpicRun(dir, parentIssueNumber);
    store.setEpicRun(incremental ? { ...run, landing } : run);
    return;
  }
  if (!incremental || epicSettingsPlace(store, dir, parentIssueNumber) !== "remembered") return;
  const { repoPath, mode, agentProvider, model, effort, machine } = runForParent(
    store,
    dir,
    parentIssueNumber,
  );
  store.setEpicSettings({
    repoPath,
    parentIssueNumber,
    mode,
    agentProvider,
    model,
    effort,
    landing,
    machine,
  });
}

/** Live materialize progress per session (transient — a crash reverts the row to `draft` anyway).
 *  Attached to every `session:epic-draft` emit and GET while the approve runs, so the UI can show
 *  a bar instead of a frozen button for the ~3 GitHub calls per child. */
const epicDraftProgress = new Map<string, EpicDraftProgress>();

/** The stored draft plus its live progress, if a materialize is running. */
function draftWithProgress(store: AppDeps["store"], id: string): EpicDraft | null {
  const draft = store.getEpicDraft(id);
  const progress = epicDraftProgress.get(id);
  return draft && progress ? { ...draft, progress } : draft;
}

function emitEpicDraft(deps: AppDeps, id: string): void {
  deps.events?.emit("session:epic-draft", draftWithProgress(deps.store, id));
}

async function approveEpicDraft(deps: AppDeps, id: string, req: Request): Promise<Response> {
  const parsed = await parseApproveBody(req);
  if (parsed instanceof Response) return parsed;
  const ctx = resolveApproveContext(deps, id);
  if ("done" in ctx) return ctx.done;
  const { session, forge, value } = ctx;
  const draft = deps.store.getEpicDraft(id)!;
  // #3324: publish only the revision the operator reviewed — first retry included.
  if (draft.revision !== parsed.revision) return draftChanged();

  // CAS draft → materializing (at the reviewed revision) BEFORE the first createIssue. Loser (a
  // concurrent approve / WS retry, or a PUT that landed in between) gets 409 — only the winner
  // proceeds, so no duplicate issues and no unreviewed content.
  if (!deps.store.beginEpicDraftMaterialize(id, parsed.revision)) {
    if (deps.store.getEpicDraft(id)?.revision !== parsed.revision) return draftChanged();
    return json({ error: "epic materialize already in progress" }, 409);
  }

  try {
    const result = await materializeEpicDraft(forge, value, {
      alreadyCreated: draft.materializedChildren,
      parentNumber: draft.parentNumber,
      parentUrl: draft.parentUrl,
      onChildCreated: (key, number) => deps.store.recordEpicDraftChild(id, key, number),
      onParentCreated: (number, url) => deps.store.recordEpicDraftParent(id, number, url),
      onProgress: (progress) => {
        epicDraftProgress.set(id, progress);
        emitEpicDraft(deps, id);
      },
    });
    // Recognition: a fence in a fresh parent body is not auto-discovered — register the epic run.
    let epic: Epic | null = null;
    if (deps.drain) {
      registerApprovedEpic(deps.store, session.repoPath, result.parentNumber, parsed.landing);
      epic = await deps.drain.buildEpic(
        session.repoPath,
        runForParent(deps.store, session.repoPath, result.parentNumber),
      );
      if (epic) deps.events?.emit("epic:update", epic);
    }
    epicDraftProgress.delete(id);
    deps.store.setEpicDraftApproved(id, result.parentNumber, result.parentUrl);
    emitEpicDraft(deps, id);
    advanceBootstrapAfterEpic(deps, session);
    return json({ ...result, epic });
  } catch (e) {
    // On error revert materializing → draft (retaining the persisted partial map) so an explicit
    // retry re-wins the CAS and resumes. Never leaves the row stuck at materializing.
    epicDraftProgress.delete(id);
    deps.store.revertEpicDraftToDraft(id);
    emitEpicDraft(deps, id);
    return json({ error: e instanceof Error ? e.message : "epic materialize failed" }, 500);
  }
}

/** #3112: the P4 epic just materialized — an active-bootstrap repo at P4 moves to P5, whose exit
 *  check runs on the re-scan. Same tick as the approve write, so no crash window between them
 *  (boot reconcile heals the rest). */
function advanceBootstrapAfterEpic(deps: AppDeps, session: Session): void {
  const dir = session.repoPath;
  if (!advanceAfterEpicApproved(deps.store, dir)) return;
  deps.onBootstrapAdvance?.(dir, BOOTSTRAP_LAST_PHASE, session.id);
  deps.events?.emit("repo-bootstrap:update", { repoPath: dir });
  void deps.greenfield
    ?.refresh(dir)
    .catch((err: unknown) => console.warn(`[greenfield] scan failed repo=${dir}:`, err));
  if (deps.drain) kickDrain(deps.drain, "bootstrap");
}

// /api/sessions/:id/epic-draft[/approve]
// Returns null for any path it doesn't own so other session sub-routes fall through.
async function handleEpicDraft({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "epic-draft")) return null;
  const id = parts[2];
  if (!id) return null;
  if (!deps.store.get(id)) return json({ error: "session not found" }, 404);

  if (req.method === "GET" && !parts[4]) return json(draftWithProgress(deps.store, id));
  if (req.method === "PUT" && !parts[4]) return putEpicDraft(req, deps, id);
  if (req.method === "POST" && parts[4] === "approve" && !parts[5])
    return approveEpicDraft(deps, id, req);
  return null;
}

// POST /api/sessions/:id/mcp — the session's MCP endpoint (issue #2003): the build-queue
// transitions and the epic-draft submission as TOOLS, so the spawn prompt no longer has to teach
// the HTTP calls in prose. Streamable HTTP with JSON responses only — no SSE stream and no
// `Mcp-Session-Id`, which is all Claude Code's client needs (verified against 2.1.220).
// Deliberately NO requireJsonContentType gate: the body is written by an MCP client, not a
// Shepherd curl, so its Content-Type is not ours to mandate — parse defensively instead (the same
// rationale as the hook-ingest route above).
async function handleSessionMcp({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "mcp")) return null;
  const id = parts[2];
  if (!id || parts[4]) return null;
  // No SSE stream: the streamable-HTTP spec answers the client's GET probe with 405, which Claude
  // Code reads as "none offered" — a 404 there logs a spurious CLIENT_HTTP_FAILED_TO_OPEN_STREAM.
  if (req.method === "GET") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (req.method !== "POST") return null;
  // A spawn in flight has no row yet, but its agent is already connecting (see spawningMcp).
  const row = deps.store.get(id);
  const spawning = row ? null : deps.service.spawningAgentCapabilities(id);
  if (!row && !spawning) return json({ error: "session not found" }, 404);

  const body = await readJsonBody(req);
  const outcome = await handleMcpRequest(mcpDeps(deps), id, body, spawning, req.signal);
  if (outcome.body === null) return new Response(null, { status: outcome.status });
  return json(outcome.body, outcome.status);
}

/** One `ci_download` broker per app (it holds the in-flight downloads across MCP requests). */
const ciDownloadBrokers = new WeakMap<AppDeps, CiDownloads>();
function ciDownloadsFor(deps: AppDeps): CiDownloads {
  let broker = ciDownloadBrokers.get(deps);
  if (!broker) {
    broker = new CiDownloads({ forgeFor: (dir) => deps.resolveForge?.(dir) ?? null });
    ciDownloadBrokers.set(deps, broker);
  }
  return broker;
}

/** The control plane's deps: AppDeps plus the Operator Assistant's diagnostic reads and actions,
 *  and the Shared Browser tab opener `browser_request_login` needs (a tab remembered as the
 *  session's, so Browser View preselects it). */
function mcpDeps(deps: AppDeps): AgentControlDeps {
  const browser = deps.sharedBrowser;
  const preview = deps.preview;
  return {
    ...deps,
    operatorDiag: operatorDiagDeps(deps),
    assistantViewText: (id) =>
      renderAssistantView(deps.assistantView?.get(id) ?? null, (sid) => deps.store.get(sid)),
    operatorActions: operatorActionDeps(deps),
    sessionPhase: (s) => sessionPhases(deps).phaseOf(s),
    egressBlocked: (id) => deps.egress?.blockedHosts(id) ?? null,
    postgresHost: (id) => deps.service.postgresHostFor(id),
    resourceLimits: {
      usage: () => deps.usageLimits.limits(Date.now()),
      holdPct: () => (config.usageHoldEnabled ? config.usageHoldPct : null),
      autopilotStepCap: () => config.autopilotStepCap,
    },
    ciDownloads: ciDownloadsFor(deps),
    ownGithubRepo: async (dir) => {
      const own = await githubOriginRepo(dir);
      return own && sharedRepoSlug(own);
    },
    forgeFor: (dir) => deps.resolveForge?.(dir) ?? null,
    openPr: async (session, pr) => {
      const forge = deps.resolveForge?.(session.repoPath);
      if (!forge) throw new Error("this repo has no git host");
      return openSessionPr(deps, forge, session, pr);
    },
    editPr: async (session, pr) => {
      const forge = deps.resolveForge?.(session.repoPath);
      if (!forge) throw new Error("this repo has no git host");
      return editSessionPr(deps, forge, session, pr);
    },
    scheduleNoop: {
      hasLocalWork,
      archive: (id) => archiveAndAnnounce(deps, id, undefined, "noop"),
    },
    ...(preview && {
      previewOf: (id: string) => ({
        ...sessionPreviewReach(deps, id),
        devPort: preview.devPortFor?.(id) ?? null,
      }),
    }),
    ...(browser && {
      openLoginTab: async (repoPath: string, url: string, sessionId: string) => {
        await browser.open(repoPath, url, { sessionId });
      },
    }),
  };
}

/** One full app per deps, for the assistant's in-process route calls. */
const internalApps = new WeakMap<AppDeps, ReturnType<typeof makeApp>>();

/**
 * The Operator Assistant's actions (Settings → Assistant): its current permissions, and each action
 * run as the operator's own route through the FULL app, in-process — the same guards, events and
 * error codes as the button, so the two cannot drift. Built like the agent ingress
 * (`skipAuth`: no cookie, token null = no repository restriction, operator-equivalent) but without
 * the ingress allowlist; the gate is the action catalog (src/operator-assistant-actions.ts), which
 * only the assistant's session is served. `agentIngress: true` in the route context only fences
 * other machines' sessions, which the actions never address. No Origin header, so checkOrigin
 * passes as it does for an agent.
 */
function operatorActionDeps(deps: AppDeps): OperatorActionDeps {
  return {
    permissions: () => config.assistantPermissions,
    // New Task's preselection: base = the repo's default branch (pickBaseBranch's order), and the
    // operator's default provider, model and effort (repo override wins) — as Up Next resolves them.
    taskDefaults(repoPath) {
      const b = listBranches(repoPath);
      const rc = deps.store.getRepoConfig(repoPath);
      const provider = spawnProvider(rc);
      return {
        baseBranch: b.default ?? b.current ?? b.branches[0] ?? "main",
        agentProvider: provider,
        model: drainSpawnModel(
          resolveProviderDefaultModelSetting(
            rc.defaultModel,
            provider,
            config.defaultModel,
            config.defaultCodexModel,
          ),
        ),
        effort: drainSpawnEffort(
          resolveProviderDefaultEffortSetting(rc.defaultEffort, provider, config),
        ),
      };
    },
    async dispatch({ method, path, body }) {
      let app = internalApps.get(deps);
      if (!app) {
        app = makeApp(deps, { skipAuth: true });
        internalApps.set(deps, app);
      }
      const res = await app.fetch(
        new Request(`http://shepherd.internal${path}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
      );
      // best-effort: a non-JSON reply keeps its status; callers read the body defensively
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    executionHold: (sessionId) => sessionExecutionHold(deps, sessionId),
    // What a firing would spawn under, through the validator a firing uses — and the repo's own.
    scheduleProfiles(s) {
      const input = scheduleCreateInput(s, s.launch.baseBranch ?? "main", config.repoRoot);
      if (!input.ok) return { error: input.error };
      return {
        spawn: deps.service.spawnProfile(input.value),
        repo: deps.service.repoEffectiveProfile(input.value.repoPath),
      };
    },
  };
}

/** The Operator Assistant's diagnostic reads (#1446): the same services the operator routes read.
 *  The epic diagnosis is what GET /api/epic/diagnose returns — the drain's diagnosis of the
 *  parent's run, which is the repo's stored run when it is this parent's (the diagnosis reads only
 *  the run's repo and parent). herdr's server log sits beside its socket. */
function operatorDiagDeps(deps: AppDeps): OperatorDiagDeps {
  const drain = deps.drain;
  return {
    repos: () => listRepos(config.repoRoot).map((r) => r.path),
    issue: async (repoPath, number) => {
      const dir = safeRepoDir(repoPath, config.repoRoot);
      const forge = dir ? deps.resolveForge?.(dir) : null;
      if (!forge?.getIssue) throw new Error("issue reads unavailable for repo");
      return forge.getIssue(number);
    },
    holds: deps.holds,
    drain,
    diagnoseEpic:
      drain &&
      ((repoPath, parent) => {
        const dir = safeRepoDir(repoPath, config.repoRoot);
        return dir
          ? drain.diagnoseEpic(dir, runForParent(deps.store, dir, parent))
          : Promise.resolve(null);
      }),
    diagnostics: deps.diagnostics,
    logPaths: {
      shepherd: config.shepherdLogPath,
      "herdr-server": join(dirname(config.herdrSocketPath), "herdr-server.log"),
      "herdr-update": config.herdrUpdateLogPath,
      "codex-update": config.codexUpdateLogPath,
    },
    herdrSocketPath: config.herdrSocketPath,
  };
}

/** Availability follows the pinned runtime for an existing conversation, and the saved
 * preference/fallback policy for a new one. Disabled assistants and unreachable herdr apply to both. */
async function operatorAssistantUnavailable(
  deps: AppDeps,
  existing?: Session | null,
): Promise<string | null> {
  if (!config.assistantRuntime.enabled) return "disabled";
  const checks = (await deps.diagnostics?.current(Date.now()))?.checks;
  if (checks?.some((c) => c.id === "herdr" && c.state === "error")) return "herdr_unreachable";
  if (
    existing &&
    (!checks ||
      checks.some((c) => c.id === (existing.agentProvider ?? "claude") && c.state === "ok"))
  )
    return null;
  const runtime = resolveAssistantRuntime(
    config.assistantRuntime,
    assistantRuntimeBlocks({
      checks,
      limits: deps.usageLimits?.limits(Date.now()),
      settings: config.assistantRuntime,
      now: Date.now(),
      codexAuthMode: (deps.readCodexAuthMode ?? readCodexAuthMode)(),
    }),
  );
  const effective = deps.service.assistantRuntimeResolution
    ? await deps.service.assistantRuntimeResolution()
    : runtime;
  if (effective.provider) return null;
  if (effective.reason && effective.reason !== "missing") return effective.reason;
  return runtime.reason === "missing"
    ? `${config.assistantRuntime.preferredProvider}_missing`
    : runtime.reason;
}

/** `operator-assistant:update`: the GLOBAL live row as `session` — older clients (the iOS app)
 *  replace their one assistant with it, so a repo assistant must never ride there — every live
 *  assistant as `sessions`, and the current permissions. */
function emitOperatorAssistantUpdate(deps: AppDeps): void {
  deps.events.emit("operator-assistant:update", operatorAssistantSnapshot(deps));
}

function operatorAssistantSnapshot(deps: AppDeps) {
  return {
    session: deps.store.getLiveOperatorAssistant(),
    sessions: deps.store.listLiveOperatorAssistants(),
    permissions: config.assistantPermissions,
    assistantRuntime: config.assistantRuntime,
    switches: deps.service.assistantSwitchStates?.() ?? {},
    ...(deps.service.assistantRuntimeStates
      ? { runtimes: deps.service.assistantRuntimeStates() }
      : {}),
  };
}

/** The `repo` of an Operator Assistant POST body (`{repo?: string}`): a missing or empty body, or
 *  an absent / null / "" repo, is null (the global assistant). A malformed body is a 400. */
async function operatorAssistantRepoArg(req: Request): Promise<string | null | Response> {
  const text = await req.text().catch(() => ""); // best-effort: unreadable (aborted) body reads as empty
  if (text.trim() === "") return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "body must be JSON: {repo?: string}" }, 400);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body))
    return json({ error: "body must be {repo?: string}" }, 400);
  const repo = (body as { repo?: unknown }).repo;
  if (repo === undefined || repo === null || repo === "") return null;
  return typeof repo === "string" ? repo : json({ error: "repo must be a string" }, 400);
}

/** A repo an assistant may be scoped to: one `listRepos` enumerates, named by its path or its
 *  realpath, answered in the path form sessions carry as `repoPath` (what the scope filters on).
 *  Null when unknown. */
function knownAssistantRepo(repo: string): string | null {
  return (
    listRepos(config.repoRoot).find((r) => r.path === repo || r.realPath === repo)?.path ?? null
  );
}

// POST /api/operator-assistant/close {repo} → archive that repo's assistant. A repo that left the
// repo root still closes while its assistant is live. Needs no availability: nothing spawns.
async function closeOperatorAssistantRoute(req: Request, deps: AppDeps): Promise<Response> {
  const repo = await operatorAssistantRepoArg(req);
  if (repo instanceof Response) return repo;
  if (repo === null) return json({ error: "repo is required" }, 400);
  // A repo that left the repo root is no longer listed, but its live assistant still closes.
  const scope =
    knownAssistantRepo(repo) ?? (deps.store.getLiveOperatorAssistant(repo) ? repo : null);
  if (!scope) return json({ error: `unknown repo: ${repo}` }, 400);
  try {
    await deps.service.closeOperatorAssistant(scope);
  } catch (e) {
    if (e instanceof OperatorAssistantNotFoundError) return json({ error: e.message }, 404);
    return createErrorResponse(e);
  }
  emitOperatorAssistantUpdate(deps);
  return json({ ok: true });
}

// GET /api/operator-assistant → {available, reason, session, sessions, permissions}; POST
// {repo?} → ensure that scope's assistant is live; POST /api/operator-assistant/reset {repo?} →
// New conversation; POST /api/operator-assistant/close {repo} → close a repo's assistant (#1446).
// No repo is the global assistant, exactly as before scopes. Operator app only: none of these sits
// under /api/sessions/<id>, so isAgentIngressRoute never admits them. Unavailable ⇒ 503
// {error, reason} and nothing spawns. A successful ensure/reset/close emits
// `operator-assistant:update`, deliberately not `session:new`, so no row joins another client's
// herd.
async function handleOperatorAssistant({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "operator-assistant") || parts[3]) return null;
  const verb = parts[2] ?? "";
  if (!["", "reset", "close", "switch"].includes(verb)) return null;
  if (req.method === "GET" && verb === "") {
    const reason = await operatorAssistantUnavailable(
      deps,
      deps.store.getLiveOperatorAssistant() ?? deps.store.listLiveOperatorAssistants()[0],
    );
    return json({
      available: reason === null,
      reason,
      ...operatorAssistantSnapshot(deps),
    });
  }
  if (req.method !== "POST") return null;
  if (verb === "switch") {
    return switchOperatorAssistantsRoute(deps);
  }
  if (verb === "close") return closeOperatorAssistantRoute(req, deps);
  return spawnOperatorAssistantRoute(req, deps, verb === "reset");
}

async function switchOperatorAssistantsRoute(deps: AppDeps): Promise<Response> {
  const switches = await deps.service.switchOperatorAssistants();
  emitOperatorAssistantUpdate(deps);
  return json(
    { switches },
    Object.values(switches).some((s) => s.status === "pending" || s.status === "switching")
      ? 202
      : 200,
  );
}

// POST /api/operator-assistant[/reset] {repo?} → ensure (or reset) that scope's assistant.
async function spawnOperatorAssistantRoute(
  req: Request,
  deps: AppDeps,
  reset: boolean,
): Promise<Response> {
  const raw = await operatorAssistantRepoArg(req);
  if (raw instanceof Response) return raw;
  const repo = raw === null ? null : knownAssistantRepo(raw);
  if (raw !== null && repo === null) return json({ error: `unknown repo: ${raw}` }, 400);
  const reason = await operatorAssistantUnavailable(
    deps,
    reset ? null : deps.store.getLiveOperatorAssistant(repo),
  );
  if (reason) return json({ error: "operator assistant unavailable", reason }, 503);
  try {
    const session = reset
      ? await deps.service.resetOperatorAssistant(repo)
      : await deps.service.ensureOperatorAssistant(repo);
    emitOperatorAssistantUpdate(deps);
    return json({ session });
  } catch (e) {
    return createErrorResponse(e);
  }
}

// GET /api/login-requests — every open Login Request (#2882), keyed by session id (bootstrap).
function handleLoginRequestsSnapshot({ req, parts, deps, token }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "login-requests" && !parts[2]) {
    return json(tokenMap(token, deps, deps.loginRequests?.snapshot() ?? {}));
  }
  return null;
}

// POST /api/sessions/:id/login-request {outcome: "done"|"cancelled"} — the operator answers a
// session's Login Request. Operator app only: deliberately NOT an AGENT_LEAF_ROUTES leaf, so an
// agent can never mark its own request done.
async function handleSessionLoginRequest({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "login-request")) return null;
  const id = parts[2];
  if (!id || parts[4] || req.method !== "POST") return null;
  const body = ((await readJsonBody(req)) ?? {}) as { outcome?: unknown };
  if (body.outcome !== "done" && body.outcome !== "cancelled")
    return json({ error: "outcome must be done or cancelled" }, 400);
  if (!deps.loginRequests?.resolve(id, body.outcome))
    return json({ error: "no open login request" }, 404);
  return json({ ok: true });
}

// GET /api/gh-permission-requests — every open gh permission request (#4119), keyed by session id
// (bootstrap).
function handleGhPermissionRequestsSnapshot({ req, parts, deps, token }: Ctx): Response | null {
  if (
    req.method === "GET" &&
    parts[0] === "api" &&
    parts[1] === "gh-permission-requests" &&
    !parts[2]
  ) {
    return json(tokenMap(token, deps, deps.ghPermissionRequests?.snapshot() ?? {}));
  }
  return null;
}

/** Who answered: the cookie operator, or the access token (by name) a client used. */
function grantActor(deps: AppDeps, token: VerifiedToken | null | undefined): string {
  if (!token) return "operator";
  const name = accessTokens(deps)
    .list()
    .find((t) => t.id === token.id)?.name;
  return `token:${name ?? token.id}`;
}

// POST /api/sessions/:id/gh-permission-request {outcome: "granted"|"denied"} — the operator answers
// a session's gh permission request (#4119). Operator app only: deliberately NOT an
// AGENT_LEAF_ROUTES leaf, so an agent can never grant itself. A grant that cannot be applied
// (the App installation lacks the permission, a mint failure) answers 409/502 with `code` and
// leaves the request open.
async function handleSessionGhPermissionRequest({
  req,
  parts,
  deps,
  token,
}: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "gh-permission-request"))
    return null;
  const id = parts[2];
  if (!id || parts[4] || req.method !== "POST") return null;
  const body = ((await readJsonBody(req)) ?? {}) as { outcome?: unknown };
  if (body.outcome !== "granted" && body.outcome !== "denied")
    return json({ error: "outcome must be granted or denied" }, 400);
  const request = deps.ghPermissionRequests?.get(id);
  if (!request || !deps.ghGrants) return json({ error: "no open gh permission request" }, 404);
  if (body.outcome === "denied") {
    deps.ghPermissionRequests?.resolve(id, "denied");
    return json({ ok: true });
  }
  const r = await deps.ghGrants.grant(id, request.permission, grantActor(deps, token));
  return r.ok ? json({ ok: true }) : json({ error: r.error, code: r.code }, r.status);
}

// POST /api/sessions/:id/postgres/promote — make the session's clone DB its repo's Postgres
// template (#4240). Operator-only (not a scoped-token route): it replaces a repo-wide template.
async function handleSessionPostgresPromote({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "postgres")) return null;
  const id = parts[2];
  if (!id || parts[4] !== "promote" || parts[5] || req.method !== "POST") return null;
  if (!deps.postgres) return json({ error: "postgres unavailable" }, 503);
  try {
    const { template } = await deps.postgres.promote(id);
    return json({ ok: true, template });
  } catch (e) {
    const missing =
      e instanceof PostgresError && (e.code === "no-session" || e.code === "no-database");
    const code = e instanceof PostgresError ? e.code : "failed";
    return json({ error: (e as Error).message, code }, missing ? 404 : 503);
  }
}

// DELETE /api/sessions/:id/gh-grants/:permission — revoke an opt-in gh grant (#4119). The session's
// membrane gets a default token back and its widened token is revoked at GitHub.
async function handleSessionGhGrantRevoke({
  req,
  parts,
  deps,
  token,
}: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "gh-grants")) return null;
  const id = parts[2];
  const permission = parts[4];
  if (!id || !permission || parts[5] || req.method !== "DELETE") return null;
  if (!isGhOptInPermission(permission)) return json({ error: "unknown permission" }, 400);
  if (!deps.ghGrants) return json({ error: "gh grants unavailable" }, 503);
  const r = await deps.ghGrants.revoke(id, permission, grantActor(deps, token));
  return r.ok ? json({ ok: true }) : json({ error: r.error, code: r.code }, r.status);
}

// GET /api/shared-repo-requests — every open shared-repo request, keyed by session id (bootstrap).
function handleSharedRepoRequestsSnapshot({ req, parts, deps, token }: Ctx): Response | null {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "shared-repo-requests" || parts[2])
    return null;
  return json(tokenMap(token, deps, deps.sharedRepoRequests?.snapshot() ?? {}));
}

interface SharedRepoAnswer {
  requestId: string;
  outcome: "granted" | "denied";
  remember: boolean;
  access: RepoAccess;
}

/** A validated answer, or what is wrong with it. A client that sends no `access` showed a `read`
 *  request. */
function sharedRepoAnswer(raw: unknown): SharedRepoAnswer | string {
  const body = (raw ?? {}) as Record<string, unknown>;
  const { requestId, outcome, remember = false, access = "read" } = body;
  if (typeof requestId !== "string" || !requestId) return "requestId is required";
  if (outcome !== "granted" && outcome !== "denied") return "outcome must be granted or denied";
  if (typeof remember !== "boolean") return "remember must be a boolean";
  if (!isRepoAccess(access)) return "access must be read or create_issues";
  if (remember && access !== "read") return "remember applies to read access only";
  return { requestId, outcome, remember, access };
}

// POST /api/sessions/:id/shared-repo-request {requestId, outcome, access?, remember?} — the operator
// answers exactly the request it was shown; any other id or access grants nothing. Operator app only: deliberately NOT
// an AGENT_LEAF_ROUTES leaf, and never for a token bound to some repos.
async function handleSessionSharedRepoRequest({
  req,
  parts,
  deps,
  token,
}: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "shared-repo-request"))
    return null;
  const id = parts[2];
  if (!id || parts[4] || req.method !== "POST") return null;
  if (token && token.repoPaths !== null) return json({ error: "insufficient_scope" }, 403);
  const answer = sharedRepoAnswer(await readJsonBody(req));
  if (typeof answer === "string") return json({ error: answer }, 400);
  const { requestId, outcome, remember, access } = answer;
  if (!deps.sharedRepoRequests || !deps.sharedRepoGrants)
    return json({ error: "shared repositories unavailable" }, 503);
  if (outcome === "denied") {
    return deps.sharedRepoRequests.resolve(id, requestId, "denied")
      ? json({ ok: true })
      : json({ error: "this request is no longer open", code: "stale-request" }, 409);
  }
  const actor = grantActor(deps, token);
  const r = await deps.sharedRepoGrants.grant(id, requestId, remember, actor, access);
  return r.ok ? json({ ok: true }) : json({ error: r.error, code: r.code }, r.status);
}

// DELETE /api/sessions/:id/shared-repo-grants?repo=owner/name&access=read|create_issues — take back
// this access (default `read`) from the session. The project's own list is edited through the repo config.
async function handleSessionSharedRepoRevoke({
  req,
  parts,
  url,
  deps,
  token,
}: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "shared-repo-grants"))
    return null;
  const id = parts[2];
  if (!id || parts[4] || req.method !== "DELETE") return null;
  const repo = normalizeSharedRepo(url.searchParams.get("repo") ?? "");
  if (!repo) return json({ error: "repo must be owner/name" }, 400);
  const access = url.searchParams.get("access") ?? "read";
  if (!isRepoAccess(access)) return json({ error: "access must be read or create_issues" }, 400);
  if (!deps.sharedRepoGrants) return json({ error: "shared repositories unavailable" }, 503);
  const r = await deps.sharedRepoGrants.revoke(id, repo, grantActor(deps, token), access);
  return r.ok ? json({ ok: true }) : json({ error: r.error, code: r.code }, r.status);
}

// GET /api/action-requests — every open Action Request (audit F08), keyed by assistant session id
// (bootstrap). A repo-restricted token sees none: no assistant lives in a repo.
function handleActionRequestsSnapshot({ req, parts, deps, token }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "action-requests" && !parts[2]) {
    return json(tokenMap(token, deps, deps.actionRequests?.snapshot() ?? {}));
  }
  return null;
}

// POST /api/sessions/:id/action-request {requestId, outcome: "approved"|"denied"} — the operator
// answers the assistant's Action Request. Operator app only: deliberately NOT an AGENT_LEAF_ROUTES
// leaf, so the assistant can never approve its own action.
async function handleSessionActionRequest({
  req,
  parts,
  deps,
  agentIngress,
}: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "action-request"))
    return null;
  const id = parts[2];
  if (!id || parts[4] || req.method !== "POST") return null;
  // The assistant's in-process route calls share this app; they must not answer for the operator.
  if (agentIngress) return json({ error: "not found" }, 404);
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = ((await readJsonBody(req)) ?? {}) as { requestId?: unknown; outcome?: unknown };
  if (body.outcome !== "approved" && body.outcome !== "denied")
    return json({ error: "outcome must be approved or denied" }, 400);
  if (typeof body.requestId !== "string") return json({ error: "requestId required" }, 400);
  if (!deps.actionRequests?.resolve(id, body.requestId, body.outcome))
    return json({ error: "no open action request" }, 404);
  return json({ ok: true });
}

// Sessions core: dispatch to the create / read / delete / reply sub-handlers,
// preserving the original inner guard order. Returns null for anything those
// don't claim (e.g. `…/git` sub-routes), so handleSessionGit can pick it up.
async function handleSessions(ctx: Ctx): Promise<Response | null> {
  const { parts } = ctx;
  if (parts[0] !== "api" || parts[1] !== "sessions") return null;
  const closing = closingRefusal(ctx);
  if (closing) return closing;
  for (const sub of [
    handleSessionsClearMerged,
    handleSessionSettleIntegrated,
    handleSessionCreate,
    handleSessionSteerLog,
    handleProviderHandoffRead,
    handleSessionReads,
    handleSessionScratchpad,
    handleSessionScratchpadUpload,
    handleSessionWorktree,
    handleSessionFileLocate,
    handleSessionDelete,
    handleSessionReply,
    handleSessionLastingConstraints,
    handleLastingContext,
    handleSessionAmendmentCreate,
    handleSessionAmendmentRetract,
    handleSessionInterrupt,
    handleSessionCiRestart,
    handleSessionRecommend,
    handleSessionGo,
    handleSessionAnswerPlanQuestions,
    handlePlanDeliveryResolution,
    handleSessionPlan,
    handleSessionPlanEdits,
    handleSessionPlanRevisions,
    handleSessionAnswerAsk,
    handleSessionAnswerPrompt,
    handleSessionQuestionAnswer,
    handleSessionQuestionAnswerReceipt,
    handleSessionReviewPlan,
    handleSessionReviewPr,
    handleSessionReviewHold,
    handleSessionReviewCancel,
    handleSessionReviewFeedback,
    handleSessionRecap,
    handleSessionRecapRegenerate,
    handlePreviewStart,
    handlePreviewStop,
    handlePreviewReach,
    handleSessionRename,
    handleResearchReportIssue,
    handleProbeReport,
    handleSessionHeavySlot,
    handleSessionStopGate,
    handleSessionResume,
    handleSessionArtifact,
    handleSessionReady,
    handleSessionShelve,
    handleSessionArtifactsHidden,
    handleSessionDismissStall,
    handleSessionQuotaResume,
    handleSessionQuotaDismiss,
    handleSessionAutopilot,
    handleSessionCodexSpeed,
    handleSessionAutoMerge,
    handleSessionRelaunch,
    handleSessionReplace,
    handleSessionVariant,
    handleSessionRestore,
    handleRelaunchUploads,
  ]) {
    const res = await sub(ctx);
    if (res) return res;
  }
  return null;
}

// ── git host (forge) actions: /api/sessions/:id/git[/pr|/merge|/redeploy] ──
/** Open the PR of `session`'s branch and publish its fresh git state: the operator's route and an
 *  agent's `open_pr` tool. Throws what `forge.openPr` throws. */
async function openSessionPr(
  deps: AppDeps,
  forge: GitForge,
  session: Session,
  pr: { title: string; body: string },
): Promise<PrStatus> {
  const status = await forge.openPr({
    head: session.branch ?? "",
    base: session.baseBranch,
    title: pr.title,
    body: pr.body,
    draft: deps.store.getRepoConfig(session.repoPath).draftMode,
  });
  await publishSessionPr(deps, forge, session, status);
  return status;
}

/** Edit the open PR of `session`'s branch and publish its fresh git state: an agent's `edit_pr`
 *  tool. Null when no PR is open; throws what `forge.editPr` throws. */
async function editSessionPr(
  deps: AppDeps,
  forge: GitForge,
  session: Session,
  edit: { title?: string; body?: string },
): Promise<PrStatus | null> {
  if (!forge.editPr) throw new Error("Shepherd can't edit pull requests on this git host");
  const head = session.branch ?? "";
  const current = await forge.prStatus(head);
  if (current.state !== "open" || !current.number) return null;
  await forge.editPr(current.number, edit);
  const status = await forge.prStatus(head);
  await publishSessionPr(deps, forge, session, status);
  return status;
}

/** Cache and broadcast a session's PR status as just read. */
async function publishSessionPr(
  deps: AppDeps,
  forge: GitForge,
  session: Session,
  status: PrStatus,
): Promise<void> {
  const me = (await forge.currentUser?.()) ?? null;
  const prev = deps.prCache?.get(session.id);
  const git: GitState = withIssueUrl(
    annotateHandoff({ kind: forge.kind, ...status }, session.repoPath, me, prev),
    forge,
    session,
  );
  deps.prCache?.set(session.id, git);
  deps.events.emit("session:git", { id: session.id, git });
}

async function forgeOpenPr(
  forge: GitForge,
  session: Session,
  req: Request,
  deps: AppDeps,
): Promise<Response> {
  const body = ((await readJsonBody(req)) ?? {}) as { title?: string; body?: string };
  const description = body.body ?? session.prompt;
  try {
    const status = await openSessionPr(deps, forge, session, {
      title: body.title?.trim() || session.name,
      // Also covers the UI's unchanged task prefill. Edited descriptions remain operator-authored.
      // Bound UTF-8 bytes below both host body and argv limits, including an elision marker.
      body:
        description === session.prompt ? clampBlock(description, 60_000, "head-tail") : description,
    });
    return json(status);
  } catch (err) {
    // Nothing to open a PR for (no net diff vs base) → a clean 409, not a 500.
    if (err instanceof EmptyDiffError) return json({ error: "no commits to merge" }, 409);
    throw err;
  }
}

/** The manual-merge responsibility gate (#2299), shared by the session and backlog endpoints.
 *
 *  Returns a 409 to hand straight back, or null when the merge may proceed. Every refusal happens
 *  BEFORE `forge.merge`, and carries the freshly-derived verdict so the dialog can re-state who is
 *  responsible instead of guessing from an error string.
 *
 *  Only these two operator-facing endpoints are gated. The merge train, the drain and epic landing
 *  call `forge.merge` directly: they are automation the operator switched on deliberately, and
 *  routing them through a confirmation nobody is present to give would simply wedge them.
 *
 *  `pr` is the PR as the server just read it. An unresolved field fails CLOSED — an unknown review
 *  state reads as "not approved", and an unknown head can never match a confirmed one. */
function mergeGateRefusal(
  repoPath: string,
  me: string | null,
  pr: Pick<PrStatus, "headSha" | "baseRefName" | "latestReview" | "reviewerStates">,
  confirm: MergeConfirm | null,
  deps: AppDeps,
): Response | null {
  const roles = (deps.readRoles ?? readRepoRoles)(repoPath);
  const gate = evaluateMergeGate({
    roles,
    me,
    latestReview: pr.latestReview,
    reviewerStates: pr.reviewerStates,
  });
  const check = validateMergeConfirm(gate, pr, confirm);
  if (check === "ok") return null;
  return json(
    {
      error:
        check === "confirm_required"
          ? "this merge is someone else's responsibility — confirm the takeover to proceed"
          : "the pull request or its responsibility changed — confirm again",
      code: check === "confirm_required" ? "merge_confirm_required" : "merge_confirm_stale",
      gate,
      headSha: pr.headSha ?? null,
      baseRefName: pr.baseRefName ?? null,
    },
    409,
  );
}

/** Map a failed manual merge to its response, or null when the failure is not one the merge paths
 *  classify (the caller rethrows). Shared by both manual endpoints so a merge that did NOT happen
 *  cannot be reported differently depending on which button ran it. */
function manualMergeFailure(err: unknown): Response | null {
  // #2059: refused (stacked — but both manual paths opt in, so it cannot occur), enqueued, or
  // still pending. None of them merged, so the caller must skip its post-merge work.
  // #3192: an untested stack is client-correctable (restack first), hence 409 not 502.
  // The host's merge gates refused: the operator clears those on the host or with a fix, hence 409.
  if (err instanceof StackUntestedError || err instanceof MergeNotReadyError)
    return json({ error: err.message, code: err.code }, 409);
  if (err instanceof MergeNotCompletedError)
    return json({ error: err.message, code: err.code }, 502);
  if (err instanceof MergeConflictError)
    return json({ error: "merge conflict — resolve manually before merging" }, 409);
  if (err instanceof BaseCheckoutBusyError)
    return json(
      { error: "base branch checkout has uncommitted changes or moved — commit/stash and retry" },
      409,
    );
  return null;
}

/** #3102: refuse a manual merge whose base branch already merged (a landed Shepherd session's
 *  head) — the work would land in a branch nothing will ever merge again. Shared by both manual
 *  endpoints; null ⇒ the base is alive. */
function deadBaseRefusal(
  repoPath: string,
  base: string | null | undefined,
  deps: AppDeps,
): Response | null {
  const dead = deadBaseSession(deps.store, repoPath, base);
  if (!dead) return null;
  return json(
    {
      error: `base \`${base}\` already merged into \`${dead.mergedInto}\` — re-target the PR onto \`${dead.mergedInto}\` first`,
      code: "base_already_merged",
      base,
      mergedInto: dead.mergedInto,
    },
    409,
  );
}

/** Why a merge/close found no open PR, as a stable `code`. A decommission retry reads it to tell
 *  "the step already took effect" (a merge that landed but answered an error) from "this PR can no
 *  longer land" — without it, the retry replays the merge into this 409 forever. */
function notOpenPrCode(state: PrStatus["state"]): string {
  if (state === "merged") return "pr_already_merged";
  if (state === "closed") return "pr_already_closed";
  return "pr_not_found";
}

/** A merge body's `method` names none of the three. GitHub's merge maps an unknown value to
 *  squash, which would land the PR under a method nobody chose — so both endpoints refuse it. */
function invalidMergeMethod(method: unknown): Response | null {
  if (method === undefined || method === "merge" || method === "squash" || method === "rebase")
    return null;
  return json({ error: "invalid merge method" }, 400);
}

/** {@link manualMergeFailure} for a session's PR, rethrowing an unclassified failure. A merge queue
 *  that took the PR stamps it queued now, so the session leaves "Your turn" (#3223). */
function sessionMergeFailure(
  err: unknown,
  sessionId: string,
  headSha: string | undefined,
  deps: AppDeps,
): Response {
  if (err instanceof MergeEnqueuedError) deps.prCache?.noteEnqueued?.(sessionId, headSha);
  const failure = manualMergeFailure(err);
  if (failure) return failure;
  throw err;
}

async function forgeMerge(
  forge: GitForge,
  session: Session,
  req: Request,
  deps: AppDeps,
): Promise<Response> {
  const head = session.branch ?? "";
  const body = ((await readJsonBody(req)) ?? {}) as {
    method?: MergeMethod;
    deleteBranch?: boolean;
    confirm?: unknown;
  };
  const badMethod = invalidMergeMethod(body.method);
  if (badMethod) return badMethod;
  const cur = await forge.prStatus(head);
  if (cur.state !== "open" || !cur.number) {
    return json({ error: "no open PR to merge", code: notOpenPrCode(cur.state) }, 409);
  }
  const dead = deadBaseRefusal(session.repoPath, cur.baseRefName, deps);
  if (dead) return dead;
  const confirm = parseMergeConfirm(body.confirm);
  const refusal = mergeGateRefusal(
    session.repoPath,
    (await forge.currentUser?.()) ?? null,
    cur,
    confirm,
    deps,
  );
  if (refusal) return refusal;
  try {
    await forge.merge(cur.number, {
      method: body.method ?? forge.mergeMethod,
      deleteBranch: body.deleteBranch ?? true,
      allowStacked: true, // operator-initiated, same as the Backlog Merge button (#2059)
      // The revision the operator confirmed, not the one we just read: the host refuses the merge
      // if the head moved since (#2299).
      expectedHeadSha: confirm?.headSha ?? undefined,
    });
  } catch (err) {
    // A classified failure means nothing merged — return WITHOUT the settle/teardown below.
    return sessionMergeFailure(err, session.id, cur.headSha, deps);
  }
  // Evict the repo's open-PR snapshot so the backlog PRs panel for this repo can't
  // re-list this merged PR from a still-TTL-fresh cache. No-op for incapable forges
  // (local / null slug), so it's safe on both the local and host branches below.
  deps.openPrSnapshot?.invalidate?.(forge);
  // Lightweight (local) merge happened in-tree — nobody else tears the session down (no host
  // poller path, no merge train), so the worktree/branch would leak. Settle it here, mirroring
  // AutoMergeService.doMerge's callbacks. Forge sessions keep the current behavior: a human
  // merges on the host and the poller-driven archive path handles teardown.
  if (forge.kind === "local") {
    const { number: prNumber, title: prTitle = "" } = cur;
    // #1401: record epic integration BEFORE settleMergedSession (the #1037 guard reads the
    // fresh row to archive-only). LocalForge reports no PR base, so the helper's
    // base-incapable carve-out trusts session.baseBranch — same as the retire path.
    await recordEpicIntegrationIfChild(
      session,
      { number: cur.number, url: cur.url, baseRefName: cur.baseRefName },
      { store: deps.store, forge },
    );
    await settleMergedSession(session, {
      resolveForge: (repoPath) => deps.resolveForge?.(repoPath) ?? null,
      archive: (id, reason) => deps.service.archive(id, undefined, reason),
      dropPrCache: (id) => deps.prCache?.drop(id),
      emitArchived: (id) => deps.events.emit("session:archived", { id }),
      retainClaim: (id) => deps.drain?.retainClaim(id),
      onMerged: (sess) => deps.materializeManualSteps?.(sess, prNumber, prTitle),
      // #1037: never close an integrated epic child out of band on the local-merge path either.
      isIntegratedEpicChild: (sess) =>
        sess.issueNumber != null &&
        deps.store.isEpicIntegratedChild(sess.repoPath, sess.issueNumber),
    });
    return json({ ...cur, state: "merged" as const });
  }
  const status = await forge.prStatus(head);
  const me = (await forge.currentUser?.()) ?? null;
  const prev = deps.prCache?.get(session.id);
  const git: GitState = withIssueUrl(
    annotateHandoff({ kind: forge.kind, ...status }, session.repoPath, me, prev),
    forge,
    session,
  );
  deps.prCache?.set(session.id, git);
  deps.events.emit("session:git", { id: session.id, git });
  return json(status);
}

async function forgeRedeploy(forge: GitForge, session: Session): Promise<Response> {
  if (!forge.deployWorkflow) {
    return json({ error: "no deploy workflow configured" }, 400);
  }
  await forge.redeploy({ workflow: forge.deployWorkflow, ref: session.baseBranch });
  return json({ ok: true });
}

async function refreshSessionGit(
  forge: GitForge,
  session: Session,
  deps: AppDeps,
): Promise<GitState> {
  const git = await resolveGitState(forge, session, deps);
  deps.prCache?.set(session.id, git);
  deps.events.emit("session:git", { id: session.id, git });
  return git;
}

function unsignedDraftModeReadyResponse(
  session: Session,
  cur: PrStatus,
  deps: AppDeps,
): Response | null {
  const cfg = deps.store.getRepoConfig(session.repoPath);
  if (!cfg.draftMode) return null;

  const review = deps.store.getReview(session.id);
  const view: SignoffView = {
    humanApproved: cur.latestReview?.state === "approved",
    reviewDecision: review?.decision ?? null,
    findings: review?.findings ?? [],
    reviewHeadSha: review?.headSha ?? null,
    headSha: cur.headSha ?? null,
  };
  if (signedOff(cfg.signoffAuthority, view)) return null;

  return json(
    {
      code: "draft_awaiting_signoff",
      error:
        "This repo is in draft mode and the PR is still awaiting sign-off; approve it or change the sign-off setting before marking it ready for review.",
    },
    409,
  );
}

async function forgeSetDraftState(
  forge: GitForge,
  session: Session,
  draft: boolean,
  deps: AppDeps,
): Promise<Response> {
  const cur = await forge.prStatus(session.branch ?? "");
  if (cur.state !== "open" || !cur.number) {
    return json({ error: "no open PR" }, 409);
  }
  if (!draft) {
    const blocked = unsignedDraftModeReadyResponse(session, cur, deps);
    if (blocked) return blocked;
  }
  if (!!cur.isDraft !== draft) {
    const action = draft ? forge.convertToDraft : forge.markReady;
    if (!action) {
      return json({ error: "forge does not support changing draft state" }, 400);
    }
    await action.call(forge, cur.number);
  }
  return json(await refreshSessionGit(forge, session, deps));
}

async function forgeClosePr(forge: GitForge, session: Session, deps: AppDeps): Promise<Response> {
  const cur = await forge.prStatus(session.branch ?? "");
  if (cur.state !== "open" || !cur.number) {
    return json({ error: "no open PR", code: notOpenPrCode(cur.state) }, 409);
  }
  if (!forge.closePr) {
    return json({ error: "forge does not support closing PRs" }, 400);
  }
  await forge.closePr(cur.number);
  return json(await refreshSessionGit(forge, session, deps));
}

function reviewRequestError(error: unknown): Response {
  const code = error instanceof Error ? error.message : "";
  const status =
    code === "review_request_forbidden"
      ? 403
      : code === "review_request_invalid_reviewer"
        ? 422
        : 502;
  return json({ code: status === 502 ? "review_request_failed" : code }, status);
}

async function forgeReviewers(forge: GitForge, session: Session, deps: AppDeps): Promise<Response> {
  if (forge.kind !== "github" || !forge.requestReview) {
    return json({ code: "review_request_unsupported" }, 400);
  }
  try {
    const cur = await resolveGitState(forge, session, deps);
    if (cur.state !== "open" || !cur.number) {
      return json({ code: "review_request_stale" }, 409);
    }
    const list = (await forge.listCollaborators?.()) ?? { logins: [], unavailable: true };
    return json({
      ...list,
      prNumber: cur.number,
      repoSlug: forge.slug,
      isFork: forge.isFork ?? false,
      requestedReviewers: cur.requestedReviewers ?? [],
      authorLogin: cur.authorLogin ?? null,
      defaultReviewer: readRepoRoles(session.repoPath).reviewer,
      isDraft: cur.isDraft ?? false,
    });
  } catch (error) {
    return reviewRequestError(error);
  }
}

async function forgeRequestReview(
  forge: GitForge,
  session: Session,
  req: Request,
  deps: AppDeps,
): Promise<Response> {
  if (forge.kind !== "github" || !forge.requestReview) {
    return json({ code: "review_request_unsupported" }, 400);
  }
  const body = (await readJsonBody(req)) as {
    prNumber?: unknown;
    reviewer?: unknown;
  } | null;
  const reviewer = body?.reviewer;
  if (
    typeof body?.prNumber !== "number" ||
    !Number.isSafeInteger(body.prNumber) ||
    body.prNumber < 1 ||
    typeof reviewer !== "string" ||
    !/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i.test(reviewer)
  ) {
    return json({ code: "review_request_invalid" }, 400);
  }
  try {
    const cur = await resolveGitState(forge, session, deps);
    if (cur.state !== "open" || !cur.number || cur.number !== body.prNumber) {
      return json({ code: "review_request_stale" }, 409);
    }
    if (cur.isDraft) return json({ code: "review_request_draft" }, 409);
    if (cur.authorLogin?.toLowerCase() === reviewer.toLowerCase()) {
      return json({ code: "review_request_invalid" }, 400);
    }
    if (cur.requestedReviewers?.some((login) => login.toLowerCase() === reviewer.toLowerCase())) {
      return json({ ok: true });
    }
    await forge.requestReview(cur.number, reviewer);
  } catch (error) {
    return reviewRequestError(error);
  }
  try {
    await refreshSessionGit(forge, session, deps);
    return json({ ok: true });
  } catch {
    // The notification succeeded. Do not turn a refresh failure into a retry of the write.
    return json({ ok: true, refreshPending: true });
  }
}

async function dispatchForgeAction(
  forge: GitForge,
  session: Session,
  ctx: Ctx,
): Promise<Response | null> {
  const { req, parts, deps } = ctx;
  if (req.method === "GET") {
    if (!parts[4]) return await forgeGitStateResponse(forge, session, deps);
    if (parts[4] === "reviewers" && !parts[5]) return forgeReviewers(forge, session, deps);
    return null;
  }
  if (req.method === "POST") {
    const actions = {
      pr: () => forgeOpenPr(forge, session, req, deps),
      merge: () => forgeMerge(forge, session, req, deps),
      close: () => forgeClosePr(forge, session, deps),
      redeploy: () => forgeRedeploy(forge, session),
      ready: () => forgeSetDraftState(forge, session, false, deps),
      draft: () => forgeSetDraftState(forge, session, true, deps),
      "request-review": () => (!parts[5] ? forgeRequestReview(forge, session, req, deps) : null),
    };
    const action = actions[parts[4] as keyof typeof actions];
    if (action) return action();
  }
  return null;
}

// Compute the session's live, trust-guarded PR GitState — the same trust logic the
// background poller uses (trustsTerminal): keep a genuinely-merged/closed PR when the
// session is merge-train-flagged, the cache already owned this PR, or the PR was opened
// no earlier than the session; else drop a reused-branch-name collision to "none". Shared
// by the GET /git route and the POST /review-pr route so both observe the identical value.
async function resolveGitState(
  forge: GitForge,
  session: Session,
  deps: AppDeps,
): Promise<GitState> {
  const me = (await forge.currentUser?.()) ?? null;
  const prev = deps.prCache?.get(session.id);
  const marked = session.mergingSince != null;
  const markedNumber = session.mergingPrNumber ?? null;
  // The same trust guard the poller applies to every status result: keep a genuinely
  // merged/closed PR when merge-train-flagged or already-owned, else drop a reused
  // branch-name collision to "none".
  const guard = (raw: GitState): GitState =>
    trustsTerminal(prev, raw, marked, markedNumber, session.createdAt)
      ? raw
      : guardStaleTerminal(raw, (headSha) => deps.ownsPr?.(session, headSha) ?? null);

  let result = guard(
    annotateHandoff(
      { kind: forge.kind, ...(await forge.prStatus(session.branch ?? "")) },
      session.repoPath,
      me,
      prev,
    ),
  );
  // No PR for the stored branch: the agent may have renamed the worktree branch out
  // from under us. Adopt the live branch and retry against it — mirrors the poller's
  // statusPerSession so GitRail recognizes a renamed-branch PR the same way, and so a
  // resolved "none" is authoritative (the caller can safely clear a stale cached PR).
  if (result.state === "none") {
    const live = (await deps.service.syncWorktreeBranch?.(session.id)) ?? null;
    if (live && live !== session.branch) {
      result = guard(
        annotateHandoff(
          { kind: forge.kind, ...(await forge.prStatus(live)) },
          session.repoPath,
          me,
          prev,
        ),
      );
    }
  }
  if (deps.ciStartupFailure) result = await deps.ciStartupFailure.stamp(session.id, result, forge);
  const issueUrl = buildIssueUrl(forge.webUrl, session.issueNumber);
  if (issueUrl) result.issueUrl = issueUrl;
  return result;
}

/**
 * GET /api/sessions/:id/git — the session's current PR status, with the same trust
 * logic as the background poller (trustsTerminal): keep a genuinely-merged/closed PR
 * when the session is merge-train-flagged or the cache already owned this PR, else
 * drop a reused-branch-name collision to "none" so GitRail and the list overview agree.
 */
async function forgeGitStateResponse(
  forge: GitForge,
  session: Session,
  deps: AppDeps,
): Promise<Response> {
  const result = await resolveGitState(forge, session, deps);
  // Write-through: the git-rail's live GET is otherwise a read-only side channel the
  // session card's cache (`prCache` + `session:git`) never sees, so a PR the poller
  // hasn't cached stays invisible on the card while the detail view shows it. Feed the
  // freshly-resolved state back into the shared cache and broadcast it — bounded to a
  // genuine change (the poller's own gate), and "meaningful" so we surface a PR or clear
  // one that was really there, but never emit a no-PR `none` for a session that never had
  // one. `resolveGitState` reconciles a renamed branch first, so a `none` here is
  // authoritative enough to clear a stale cached PR.
  const prev = deps.prCache?.get(session.id);
  const meaningful = result.state !== "none" || (prev != null && prev.state !== "none");
  if (deps.prCache && meaningful && gitStateChanged(prev, result)) {
    deps.prCache.set(session.id, result);
    deps.events.emit("session:git", { id: session.id, git: result });
  }
  return json(result);
}

async function handleSessionGit(ctx: Ctx): Promise<Response | null> {
  const { parts, deps } = ctx;
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[2] && parts[3] === "git")) {
    return null;
  }
  const session = deps.store.get(parts[2]);
  if (!session) return json({ error: "not found" }, 404);
  const forge = deps.resolveForge?.(session.repoPath) ?? null;
  if (!forge) return json({ error: "no forge for this repo" }, 404);
  try {
    return await dispatchForgeAction(forge, session, ctx);
  } catch (e) {
    if (e instanceof DraftsUnsupportedError) return json({ error: e.message, code: e.code }, 409);
    // Mutations only: a failed merge/close is an operator action worth tracing, while the GET
    // state reads fail routinely under a rate limit and would flood the log.
    if (ctx.req.method === "POST") {
      console.warn(
        `[git] ${parts[4]} for session ${session.id} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return json({ error: e instanceof Error ? e.message : "forge error" }, 502);
  }
}

/** GET /api/usage/github — live REST + GraphQL rate-limit buckets. Extracted so the
 *  unavailable/try-catch branches don't inflate handleUsageLimits's complexity. */
async function githubRateLimitResponse(deps: AppDeps): Promise<Response> {
  if (!deps.githubRateLimit) {
    return json({ error: "github rate limit unavailable" }, 503);
  }
  try {
    return json(await deps.githubRateLimit());
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "github rate limit error" }, 502);
  }
}

/** GET /api/usage/github-actions — the monthly Actions allowance per account. Never throws
 *  upstream: an unreadable account carries its own status. */
async function handleGithubActionsBilling({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "GET" &&
    parts[0] === "api" &&
    parts[1] === "usage" &&
    parts[2] === "github-actions"
  ))
    return null;
  if (!deps.githubActionsBilling) {
    return json({ error: "github actions billing unavailable" }, 503);
  }
  return json(await deps.githubActionsBilling());
}

// POST /api/usage/refresh — re-scrape usage and return the fresh limits. Extracted from
// handleUsageLimits so the multi-route dispatcher stays lean and this spawn-triggering path
// (blocked while first-run pending) is a single focused unit.
async function handleUsageRefresh(deps: Ctx["deps"]): Promise<Response> {
  const b = firstRunBlock();
  if (b) return b;
  // No live calibrator (tests): fall back to the current snapshot, treated as a successful read.
  const { limits, scraped } = deps.refreshUsage
    ? await deps.refreshUsage()
    : { limits: deps.usageLimits.limits(Date.now()), scraped: true };
  // Fail closed: a refresh that didn't actually re-scrape (probe failed, or skipped) must NOT
  // look like success — return non-OK so the client surfaces its retry state instead of silently
  // keeping the stale numbers. Subscription-only attempts no scrape, so it never trips.
  if (!scraped && !limits.subscriptionOnly) {
    return json({ error: "usage refresh did not re-scrape", code: "refresh_stale" }, 503);
  }
  return json(limits); // success: unwrapped bare UsageLimits (client contract unchanged)
}

async function handleCodexUsageAction(
  req: Request,
  action: string,
  deps: AppDeps,
): Promise<Response> {
  const blocked = firstRunBlock();
  if (blocked) return blocked;
  if (!deps.codexReset) return json({ error: "Codex account service unavailable" }, 503);
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body))
    return json({ error: "Invalid body" }, 400);
  if (action === "automation" && req.method === "PUT") {
    if (typeof body.enabled !== "boolean") return json({ error: "enabled must be boolean" }, 400);
    deps.store.setSetting("codexResetAutoEnabled", String(body.enabled));
    config.codexResetAutoEnabled = body.enabled;
  } else if (action === "reset" && req.method === "POST") {
    if (
      typeof body.requestId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.requestId)
    )
      return json({ error: "requestId must be a UUID v4" }, 400);
    await deps.codexReset.redeemManual(body.requestId);
  } else return json({ error: "Not found" }, 404);
  return codexUsageResponse(deps, action);
}

function codexUsageResponse(deps: AppDeps, action: string): Response {
  deps.events.emit("usage:limits", deps.usageLimits.limits(Date.now()));
  const status = deps.codexReset!.snapshot().resetStatus;
  const pending = status.state === "redeeming" || status.state === "verifying";
  return json(
    status,
    pending && action === "reset"
      ? 202
      : status.state === "unavailable" && action === "reset"
        ? 503
        : 200,
  );
}

// POST /api/heavy-slot/operator — `shepherd slot run` outside any session (#3550): the runner's
// acquire/started/bind/finished ops for the host operator (bind: own scope, #3784). Host-wide: a
// repo-scoped token gets 404.
async function handleHeavySlotOperator(
  req: Request,
  deps: AppDeps,
  token: Ctx["token"],
): Promise<Response> {
  if (token && token.repoPaths !== null) return json({ error: "not found" }, 404);
  if (!deps.heavySlot?.acquireOperator || !deps.heavySlot.started || !deps.heavySlot.finish)
    return json({ error: "heavy-check slot unavailable" }, 503);
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  return runHeavySlotOp(deps.heavySlot as HeavySlotDeps, OPERATOR_HOLDER, body);
}

async function handleHeavySlot({ req, parts, deps, token }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "heavy-slot") return null;
  if (req.method === "GET" && parts.length === 2) return heavySlotSnapshotResponse(deps);
  if (req.method !== "POST" || parts.length !== 3) return null;
  if (parts[2] === "operator") return handleHeavySlotOperator(req, deps, token);
  if (parts[2] !== "release") return null;
  const body = (await readJsonBody(req)) as { sessionId?: unknown } | null;
  if (typeof body?.sessionId !== "string") return json({ error: "invalid_session_id" }, 400);
  if (!(await deps.heavySlot?.release(body.sessionId))) return json({ error: "not_holding" }, 404);
  return json({ released: true });
}

async function heavySlotSnapshotResponse(deps: AppDeps): Promise<Response> {
  await deps.heavySlot?.refreshPressure?.();
  const snapshot = deps.heavySlot?.snapshot() ?? DISABLED_HEAVY_SLOT;
  // Staleness needs a git look at each worktree, so it is merged in here, not in the sync snapshot.
  const lastResults = deps.heavySlot && deps.store ? await readLastResults(deps.store) : [];
  return json({ ...snapshot, lastResults });
}

async function handleUsageLimits({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts.length === 4 && parts.slice(0, 3).join("/") === "api/usage/codex") {
    return handleCodexUsageAction(req, parts[3]!, deps);
  }
  if (
    req.method === "POST" &&
    parts[0] === "api" &&
    parts[1] === "usage" &&
    parts[2] === "refresh"
  ) {
    return handleUsageRefresh(deps);
  }
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "usage" && parts[2] === "limits") {
    const now = Date.now();
    return json({
      limits: deps.usageLimits.limits(now),
      projections: deps.usageLimits.projections(now),
    });
  }
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "usage" && parts[2] === "github") {
    return githubRateLimitResponse(deps);
  }
  if (
    req.method === "GET" &&
    parts[0] === "api" &&
    parts[1] === "usage" &&
    parts[2] === "history"
  ) {
    const now = Date.now();
    const since = now - USAGE_HISTORY_RETENTION_MS;
    const caps = deps.store.getCapsHistory(since);
    const credit = deps.store.getCreditHistory(since);
    const session5h = caps.filter((c) => c.window === "session5h");
    const week = caps.filter((c) => c.window === "week");
    return json({ caps: { session5h, week }, credit, since });
  }
  return null;
}

/**
 * Today's judge figures for the usage lens, or null to omit the block entirely.
 *
 * Shown while the judge is armed, and also while it is off but has already spent something today —
 * an operator who disarms it mid-day should still be able to see what it cost. Omitted rather than
 * rendered as a row of zeroes for the far commoner case of never having used it at all.
 */
function judgeSpendForLens(deps: Ctx["deps"]): UsageJudgeSpend | null {
  const today = deps.judgeSpend?.today();
  if (!today) return null;
  const armed = config.judgeEnabled && judgeHasKey(deps);
  return armed || today.calls > 0 ? today : null;
}

/** Whether a decision-model key is in force (#3071) — from the environment or Settings. */
function judgeHasKey(deps: Ctx["deps"]): boolean {
  return deps.judgeSettings?.hasKey() ?? false;
}

async function handleUsageBreakdown({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "GET" &&
    parts[0] === "api" &&
    parts[1] === "usage" &&
    parts[2] === "breakdown"
  ))
    return null;
  const raw = url.searchParams.get("range") ?? "7d";
  if (raw !== "24h" && raw !== "7d" && raw !== "30d" && raw !== "all")
    return json({ error: "invalid range" }, 400);
  const breakdown = await buildUsageBreakdown({
    store: deps.store,
    range: raw,
    now: Date.now(),
    apiKey: isApiKeyMode(),
    usageRollup: deps.usageRollup,
    codexModelUsage: deps.codexModelUsage,
    judge: judgeSpendForLens(deps),
  });
  return json(breakdown);
}

/** Delivery metrics (#2151 R1): GET /api/usage/delivery[?range=]. Read-only; the aggregation lives
 *  entirely in `buildDeliveryMetrics`, so this handler only validates the range. */
function handleUsageDelivery({ req, parts, url, deps }: Ctx): Response | null {
  if (!(
    req.method === "GET" &&
    parts[0] === "api" &&
    parts[1] === "usage" &&
    parts[2] === "delivery"
  ))
    return null;
  const raw = url.searchParams.get("range") ?? "7d";
  if (raw !== "24h" && raw !== "7d" && raw !== "30d" && raw !== "all")
    return json({ error: "invalid range" }, 400);
  const metrics = buildDeliveryMetrics({ store: deps.store, range: raw, now: Date.now() });
  // The maintain loop's band card rides this payload rather than a second endpoint: it is read on
  // the same lens, from the same numbers. Band readings are range-INDEPENDENT (each band has its
  // own fixed window), so they do not vary with `range`.
  const snap = deps.maintain?.snapshot();
  const maintain: MaintainBlock = {
    enabled: config.maintainLoopEnabled,
    act: config.maintainLoopAct,
    pr: config.maintainLoopPr,
    readings: snap?.readings ?? [],
    recentRuns: snap?.recentRuns ?? [],
  };
  return json({ ...metrics, maintain });
}

/** GET /api/wrapped?year=YYYY — the yearly recap's aggregates (src/wrapped.ts). Read-only. */
function handleWrapped({ req, parts, url, deps }: Ctx): Response | null {
  if (!(req.method === "GET" && parts[0] === "api" && parts[1] === "wrapped" && !parts[2]))
    return null;
  const raw = url.searchParams.get("year") ?? "";
  const year = Number(raw);
  const now = Date.now();
  if (!/^\d{4}$/.test(raw) || year < 2000 || year > new Date(now).getFullYear())
    return json({ error: "invalid year" }, 400);
  return json(deps.store.wrapped(year, now));
}

// POST /api/maintain/sweep — manually run a band evaluation (#2157). Same unadvertised-404 contract
// as POST /api/doc-agent when the feature is off. `force` skips the hour/presence/day-key cadence
// gates so the path is exercisable on demand; it does NOT skip suppression, which is the spend bound.
async function handleMaintainSweep({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "maintain" && parts[2] === "sweep" && !parts[3]))
    return null;
  if (req.method !== "POST") return null;
  if (!config.maintainLoopEnabled || !deps.maintain) return json({ error: "not found" }, 404);
  await deps.maintain.sweep({ force: true });
  return json({ ok: true, ...deps.maintain.snapshot() });
}

async function handleUsageTimeline({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "GET" &&
    parts[0] === "api" &&
    parts[1] === "usage" &&
    parts[2] === "timeline"
  ))
    return null;
  const raw = url.searchParams.get("range") ?? "7d";
  if (raw !== "24h" && raw !== "7d" && raw !== "30d" && raw !== "all")
    return json({ error: "invalid range" }, 400);
  const timeline = await buildUsageTimeline({
    store: deps.store,
    range: raw,
    now: Date.now(),
    usageRollup: deps.usageRollup,
  });
  return json(timeline);
}

/** Cap on the recent-spawns list. Each record carries ~20 small block measurements, so a runaway
 *  `?limit=` would be a needlessly fat response for a diagnostic read. */
const PROMPT_BUDGET_MAX_LIMIT = 200;
const PROMPT_BUDGET_DEFAULT_LIMIT = 50;

// Spawn-prompt budget (issue #1999): what the assembled `composeSystemPrompt` payload cost, block by
// block. GET /api/prompt-budget[?limit=] → recent spawns, newest first. The per-session read lives in
// handleSessionReads, beside the other /api/sessions/:id/* GETs.
function handlePromptBudget({ req, parts, url, deps }: Ctx): Response | null {
  if (!(req.method === "GET" && parts[0] === "api" && parts[1] === "prompt-budget" && !parts[2]))
    return null;
  const raw = Number(url.searchParams.get("limit") ?? PROMPT_BUDGET_DEFAULT_LIMIT);
  // NaN / ≤0 / over-cap all fall back to something sane rather than 400ing a read-only view.
  const limit = Number.isFinite(raw)
    ? Math.min(PROMPT_BUDGET_MAX_LIMIT, Math.max(1, Math.floor(raw)))
    : PROMPT_BUDGET_DEFAULT_LIMIT;
  return json({ records: deps.store.listSessionPromptBudgets(limit) });
}

// ── self-update: status + trigger ──────────────────────────────────────
function updateStatus(deps: AppDeps): Response {
  return json(
    deps.updates?.current() ?? {
      behind: 0,
      current: null,
      latest: null,
      commits: [],
      checkedAt: Date.now(),
    },
  );
}

/** Fresh dirty snapshot for the UI, with the server-internal raw pathspec buffers
 *  stripped (the UI only needs the display list + count + signature). */
async function updateDirty(deps: AppDeps): Promise<Response> {
  if (!deps.updates?.dirtyStatus) return json({ error: "updates not available" }, 503);
  const { dirty, dirtyFiles, dirtyCount, sig } = await deps.updates.dirtyStatus();
  return json({ dirty, dirtyFiles, dirtyCount, sig });
}

/** Validate the confirmed dirty signature, then launch a scoped discard+update.
 *  Writes the pathspecs symlink-safely (private 0700 dir + exclusive wx/0600 files)
 *  and cleans the dir up on any non-launch outcome (success leaves it for the
 *  detached update.sh trap). */
async function updateDiscardApply(
  updates: NonNullable<AppDeps["updates"]>,
  requestId: string,
  sig?: string,
): Promise<UpdateAttempt> {
  if (!updates.dirtyStatus)
    return refusedUpdate(json({ error: "updates not available" }, 503), "unavailable");
  const fresh = await updates.dirtyStatus();
  if (!fresh.dirty || fresh.sig == null || fresh.sig !== sig)
    return refusedUpdate(
      json(
        {
          error: "stale",
          dirty: {
            dirty: fresh.dirty,
            dirtyFiles: fresh.dirtyFiles,
            dirtyCount: fresh.dirtyCount,
            sig: fresh.sig,
          },
        },
        409,
      ),
      "stale",
    );
  const dir = mkdtempSync(join(tmpdir(), "shepherd-discard-"));
  try {
    const pathspecAllFile = join(dir, "all");
    const pathspecWtFile = join(dir, "worktree");
    writeFileSync(pathspecAllFile, fresh.pathspecAll, { flag: "wx", mode: 0o600 });
    writeFileSync(pathspecWtFile, fresh.pathspecWorktree, { flag: "wx", mode: 0o600 });
    const r = updates.apply({
      discard: true,
      requestId,
      sig: fresh.sig,
      dir,
      pathspecAllFile,
      pathspecWtFile,
    });
    if (r.started) return startedUpdate(); // update.sh's trap removes `dir`
    rmSync(dir, { recursive: true, force: true });
    return applyRefused(r);
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    return refusedUpdate(
      json({ error: e instanceof Error ? e.message : "could not start the update" }, 500),
      "launch_failed",
    );
  }
}

/** What one `POST /api/update` answers, and how the record of that call (#3623) reads it. */
type UpdateAttempt = {
  res: Response;
  outcome: UpdateCallOutcome;
  reason: UpdateCallReason | null;
};

const refusedUpdate = (res: Response, reason: UpdateCallReason): UpdateAttempt => ({
  res,
  outcome: "rejected",
  reason,
});

const startedUpdate = (): UpdateAttempt => ({
  res: json({ ok: true }, 202),
  outcome: "started",
  reason: null,
});

/** never a bare status: carry the real reason so the UI can show it */
function applyRefused(r: { error?: string; code?: UpdateRefusal }): UpdateAttempt {
  const res = json({ error: r.error ?? "could not start the update" }, 409);
  if (r.code === "already_running") return refusedUpdate(res, "already_running");
  return refusedUpdate(res, r.code === "unsupported_discard" ? "bad_request" : "launch_failed");
}

async function attemptUpdate(
  body: unknown,
  deps: AppDeps,
  requestId: string,
): Promise<UpdateAttempt> {
  if (!deps.updates)
    return refusedUpdate(json({ error: "updates not available" }, 503), "unavailable");
  if (!isRecord(body)) return refusedUpdate(json({ error: "invalid_body" }, 400), "bad_request");
  if (body.discard !== undefined && typeof body.discard !== "boolean")
    return refusedUpdate(json({ error: "body.discard must be a boolean" }, 400), "bad_request");
  if (body.sig !== undefined && typeof body.sig !== "string")
    return refusedUpdate(json({ error: "body.sig must be a string" }, 400), "bad_request");

  // Existing no-update guard runs FIRST — before any dirty probe, tempfile, or
  // apply — so a discard request with nothing to update has zero side effects.
  const status = deps.updates.current();
  if (!status || status.behind <= 0)
    return {
      res: json({ error: "no update available" }, 409),
      outcome: "nothing_to_do",
      reason: "no_update",
    };

  if (body.discard === true)
    return updateDiscardApply(deps.updates, requestId, body.sig as string | undefined);

  const r = deps.updates.apply({ requestId });
  return r.started ? startedUpdate() : applyRefused(r);
}

/** A call that throws still answers and stays on record, with a fixed reason. */
async function guardedUpdate(run: () => Promise<UpdateAttempt>): Promise<UpdateAttempt> {
  try {
    return await run();
  } catch (err) {
    console.warn("[update] call failed:", err);
    return refusedUpdate(json({ error: "could not start the update" }, 500), "internal_error");
  }
}

/** The session behind this connection, read before the update starts: the client still holds its
 *  socket then. Never fails the request it describes. */
async function updateCallSession(req: Request, deps: AppDeps): Promise<UpdateCallSession | null> {
  try {
    const id = await (deps.peerSessionId ?? defaultPeerSessionId)(req);
    return resolveUpdateSession(deps.store, id);
  } catch {
    return null;
  }
}

function defaultPeerSessionId(req: Request): Promise<string | null> {
  const sock = requestSockets.get(req);
  if (!sock) return Promise.resolve(null);
  return loopbackPeerSessionId(sock.address, sock.port, sock.serverPort);
}

function callerOfUpdate(req: Request, token: Ctx["token"], deps: AppDeps): UpdateCaller {
  return resolveUpdateCaller(req, token, (id) => {
    // A name that cannot be read leaves the token's id, not a failed update.
    try {
      return (
        accessTokens(deps)
          .list()
          .find((t) => t.id === id)?.name ?? null
      );
    } catch {
      return null;
    }
  });
}

/** A record that cannot be written must not stop the update it describes. */
function noteUpdateCall(deps: AppDeps, record: UpdateCallRecord): void {
  try {
    recordUpdateCall(deps.store, record);
  } catch (err) {
    console.warn("[update] could not record the call:", err);
  }
}

async function updateApply({ req, deps, token }: Ctx): Promise<Response> {
  const requestId = randomUUID();
  const session = await updateCallSession(req, deps);
  const caller = callerOfUpdate(req, token, deps);
  // No body at all stays what it always was: a plain update. A JSON `null` must reach
  // attemptUpdate (400), so no readJsonBody `?? {}` here.
  // best-effort: absent/unparseable body = plain update
  const body: unknown = await req.json().catch(() => ({}));
  const status = deps.updates?.current();
  const { res, outcome, reason } = await guardedUpdate(() => attemptUpdate(body, deps, requestId));
  noteUpdateCall(deps, {
    v: 1,
    requestId,
    at: Date.now(),
    outcome,
    reason,
    from: status?.current ?? null,
    to: status?.latest ?? null,
    discard: isRecord(body) && body.discard === true,
    caller,
    session,
    machine: null,
  });
  return res;
}

async function handleUpdate(ctx: Ctx): Promise<Response | null> {
  const { req, parts, deps } = ctx;
  if (parts[0] !== "api" || parts[1] !== "update" || parts[3]) return null;
  if (!parts[2] && req.method === "POST") return updateApply(ctx);
  if (req.method !== "GET") return null;
  switch (parts[2]) {
    case undefined:
      return updateStatus(deps);
    // fresh dirty snapshot of the running deployment (never cached)
    case "dirty":
      return updateDirty(deps);
    // live state of an in-flight/failed deploy so the modal can show why it failed
    case "log":
      return json(deps.updates?.applyState?.() ?? { phase: "idle", exitCode: null, log: "" });
    // who last updated this Shepherd (#3623)
    case "last":
      return json({ last: lastUpdateCall(deps.store) });
    default:
      return null;
  }
}

const HERDR_UPDATE_IDLE = {
  current: null,
  latest: null,
  updateAvailable: false,
  notes: null,
  checkedAt: 0,
} as const;

// ── herdr update: status + (destructive) apply ─────────────────────────
async function handleHerdrUpdate({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "herdr-update" && !parts[2])) return null;
  if (req.method === "GET") {
    return json(
      deps.herdrUpdates
        ? await deps.herdrUpdates.status()
        : { ...HERDR_UPDATE_IDLE, checkedAt: Date.now() },
    );
  }
  if (req.method !== "POST") return null;
  if (!deps.herdrUpdates) return json({ error: "herdr updates not available" }, 503);
  if (!deps.herdrUpdates.current()?.updateAvailable) {
    return json({ error: "no update available" }, 409);
  }
  const r = deps.herdrUpdates.apply();
  return json({ ok: r.started }, r.started ? 202 : 409);
}

async function handleHerdrRestart({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "herdr-update" && parts[2] === "restart" && !parts[3]))
    return null;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!deps.herdrUpdates) return json({ error: "herdr updates not available" }, 503);
  const body = (await readJsonBody(req)) as {
    confirmed?: unknown;
    installedVersion?: unknown;
    serverVersion?: unknown;
  } | null;
  if (
    !body ||
    body.confirmed !== true ||
    typeof body.installedVersion !== "string" ||
    !(typeof body.serverVersion === "string" || body.serverVersion === null)
  ) {
    return json({ error: "confirmation_required" }, 400);
  }
  const result = await deps.herdrUpdates.restartServer({
    installedVersion: body.installedVersion,
    serverVersion: body.serverVersion,
  });
  return json(
    { ok: result.started, error: result.error, code: result.error },
    result.started ? 202 : 409,
  );
}

// ── herdr downgrade: rescue an install stranded on an unsupported herdr ────
// POST /api/herdr-update/downgrade — rescue an install stranded on an unsupported herdr (0.7.5+,
//   #1898) by installing the highest supported version.
// POST /api/herdr-update/downgrade/sandbox — two-path opt-out (#1716): step BELOW the supported
//   ceiling to the last version with full sandboxed-agent status fidelity, for operators who run
//   sandboxed sessions and prefer no idle-status regression. The server picks the target from the
//   current status (never trusts a client version string). The service re-guards; this is the HTTP
//   backstop against a direct POST.
function handleHerdrDowngrade({ req, parts, deps }: Ctx): Response | null {
  const sandbox = parts[3] === "sandbox";
  if (!(parts[0] === "api" && parts[1] === "herdr-update" && parts[2] === "downgrade")) return null;
  if (parts[3] !== undefined && !sandbox) return null;
  if (req.method !== "POST") return null;
  if (!deps.herdrUpdates) return json({ error: "herdr updates not available" }, 503);
  const status = deps.herdrUpdates.current();
  if (sandbox) {
    if (!status?.sandboxIdleRegressed || !status.sandboxDowngradeTarget) {
      return json({ error: "no sandboxed-idle regression to downgrade for" }, 409);
    }
    const r = deps.herdrUpdates.downgrade(status.sandboxDowngradeTarget);
    return json({ ok: r.started }, r.started ? 202 : 409);
  }
  if (!status?.currentUnsupported) {
    return json({ error: "installed herdr is already supported" }, 409);
  }
  const r = deps.herdrUpdates.downgrade();
  return json({ ok: r.started }, r.started ? 202 : 409);
}

// ── codex update: status + (non-destructive) apply ─────────────────────
async function codexReleaseNotesResponse(deps: Ctx["deps"]): Promise<Response> {
  if (!deps.codexUpdates) {
    return json({ current: null, latest: null, notes: [], complete: true });
  }
  try {
    return json(await deps.codexUpdates.releaseNotes());
  } catch (error) {
    console.warn(
      `[codex-update] release notes unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
    const status = deps.codexUpdates.current();
    return json({
      current: status?.current ?? null,
      latest: status?.latest ?? null,
      notes: [],
      complete: false,
    });
  }
}

async function handleCodexUpdate({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "codex-update")) return null;
  if (req.method === "GET" && parts[2] === "notes" && !parts[3]) {
    return codexReleaseNotesResponse(deps);
  }
  if (parts[2]) return null;
  if (req.method === "GET") {
    return json(deps.codexUpdates?.current() ?? { ...HERDR_UPDATE_IDLE, checkedAt: Date.now() });
  }
  if (req.method !== "POST") return null;
  if (!deps.codexUpdates) return json({ error: "codex updates not available" }, 503);
  if (!deps.codexUpdates.current()?.updateAvailable) {
    return json({ error: "no update available" }, 409);
  }
  const r = deps.codexUpdates.apply();
  return json({ ok: r.started }, r.started ? 202 : 409);
}

// ── shepherd restart: relaunch the systemd unit on demand ──────────────
// POST /api/restart `{ herdr?: boolean }` → 202 once the detached restart is
// launched. `herdr: true` runs a graceful `herdr server live-handoff` first
// (panes survive). No GET: the UI detects completion by /api/health answering
// again after the restart. Errors carry a stable code (`not_systemd` when this
// process isn't the systemd unit — e.g. a dev worktree — so a dev UI can never
// bounce the production instance).
async function handleRestart({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "restart" && !parts[2])) return null;
  if (req.method !== "POST") return null;
  if (!deps.restart) return json({ started: false, error: "not_available" }, 503);
  let herdr = false;
  try {
    const body = (await req.json()) as { herdr?: unknown };
    herdr = body?.herdr === true;
  } catch {
    // best-effort: an empty/absent body is a plain shepherd-only restart
  }
  const r = deps.restart.apply({ herdr });
  if (r.started) return json({ started: true }, 202);
  return json({ started: false, error: r.error ?? "could not start the restart" }, 409);
}

// ── plugin update: status (informational) + on-demand check + in-place apply ──
//  - GET  /api/plugin-update        → PluginUpdatesStatus (cached snapshot; badge/list)
//  - POST /api/plugin-update/check  → force a fresh scan NOW, broadcast the snapshot on
//    `plugin-update:status` (like POST /api/diagnostics/fix), and return it. A POST —
//    never a side-effecting GET — because each scan runs git network work per plugin.
//  - POST /api/plugin-update/apply  `{ id }` → fetch-and-swap the new version on disk,
//    then bring it live in-process when possible (else signal a restart is owed).
async function handlePluginUpdate({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "plugin-update") return null;
  if (!parts[2] && req.method === "GET") {
    return json(
      deps.pluginUpdates?.current() ?? {
        plugins: [],
        updateAvailable: false,
        checkedAt: Date.now(),
      },
    );
  }
  if (parts[2] === "check" && !parts[3] && req.method === "POST") {
    if (!deps.pluginUpdates?.check) return json({ error: "not_available" }, 503);
    const status = await deps.pluginUpdates.check(Date.now());
    // Push to every client (badge, modal, other tabs) — the requester's own UI
    // re-renders from this same event; the response body is for the busy state.
    deps.events.emit("plugin-update:status", status);
    return json(status);
  }
  if (parts[2] === "apply" && !parts[3] && req.method === "POST") {
    return pluginUpdateApply(req, deps);
  }
  return null;
}

/** HTTP status for a failed plugin-update apply: 404 (no such plugin), 409 (nothing
 *  newer to apply), else 400 (a bad/failed apply the caller can act on). */
function pluginApplyStatus(error: string): number {
  if (error === "not_installed") return 404;
  if (error === "already_up_to_date") return 409;
  return 400;
}

/** After the new version is on disk, bring it into the live registry. A plugin that is
 *  ALREADY running can't be hot-swapped (its old module is cached) → a restart is owed;
 *  a not-yet-loaded one is activated now. `activateOne` returns `ok:true` even when the new
 *  code's `register()` throws (the record loads `errored`), so a non-`ok` health is NOT a
 *  live update — report the restart hint rather than falsely claim the plugin is running. */
async function activateAfterApply(
  registry: PluginRegistry | undefined,
  id: string,
  folder: string,
): Promise<{ restartRequired: boolean; plugin?: PluginInfo }> {
  const loaded = registry?.list().some((p) => p.id === id) ?? false;
  if (loaded || !registry) return { restartRequired: loaded };
  const act = await registry.activateOne(folder);
  if (!act.ok) return { restartRequired: true };
  return { restartRequired: act.plugin.health !== "ok", plugin: act.plugin };
}

/** POST /api/plugin-update/apply — apply an available update on disk, then re-activate
 *  the plugin in-process (or signal a restart when it was already running). */
async function pluginUpdateApply(req: Request, deps: AppDeps): Promise<Response> {
  const svc = deps.pluginUpdates;
  if (!svc?.apply) return json({ error: "not_available" }, 503);
  let body: { id?: unknown };
  try {
    body = (await req.json()) as { id?: unknown };
  } catch {
    return json({ error: "invalid_body" }, 400);
  }
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) return json({ error: "id_required" }, 400);

  const res = await svc.apply(id, Date.now());
  if (!res.ok) {
    // Leave a trace — a transient git/network failure is otherwise undiagnosable
    // after the fact (the UI only gets the stable code + detail).
    console.error(
      `[plugin-update] apply failed for "${id}": ${res.error}${res.detail ? ` — ${res.detail}` : ""}`,
    );
    const body = { error: res.error, ...(res.detail ? { detail: res.detail } : {}) };
    return json(body, pluginApplyStatus(res.error));
  }
  const { restartRequired, plugin } = await activateAfterApply(deps.pluginRegistry, id, res.folder);
  return json({
    ok: true,
    restartRequired,
    updatedTo: res.updatedTo,
    plugin,
    status: svc.current(),
  });
}

// Fallback snapshot when the diagnostics service isn't wired (e.g. in tests):
// an empty, all-ok payload so the UI renders a benign "nothing to flag" state.
const DIAGNOSTICS_IDLE = {
  checks: [],
  generatedAt: 0,
  overall: "ok",
} as const;

// ── environment-readiness diagnostics (issue #623) ──────────────────────────
// GET /api/diagnostics → the TTL-cached snapshot; ?refresh=1 bypasses the cache
// and forces a fresh probe run. Payload is the curated {checks,generatedAt,overall}
// — never raw stdout/tokens/identity (curated server-side in DiagnosticsService).
async function handleDiagnostics({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "diagnostics" && !parts[2])) return null;
  if (req.method !== "GET") return null;
  if (!deps.diagnostics) return json(DIAGNOSTICS_IDLE);
  const refresh = url.searchParams.get("refresh") === "1";
  const snapshot = refresh
    ? await deps.diagnostics.check(Date.now())
    : await deps.diagnostics.current(Date.now());
  return json(snapshot);
}

/** POST /api/diagnostics/fix {checkId} → run the verbatim remediation for that
 *  check server-side (operator's own user), re-probe, and return the fresh snapshot
 *  (also pushed on `diagnostics:status` so every client + the TopBar pip refresh).
 *  Fail-closed: an unknown / guidance-only check is 409; a failed/timed-out command
 *  is 502 — never a 2xx. CSRF/token already enforced by the global request guards. */
async function handleDiagnosticsFix({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "diagnostics" && parts[2] === "fix" && !parts[3])) {
    return null;
  }
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!deps.diagnostics) return json({ error: "diagnostics unavailable" }, 503);
  const body = (await readJsonBody(req)) as { checkId?: string } | null;
  const checkId = body?.checkId;
  if (!checkId) return json({ error: "missing checkId" }, 400);
  let snapshot;
  try {
    snapshot = await deps.diagnostics.fix(checkId, Date.now());
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    // unknown check / guidance-only ⇒ not fixable (409); anything else is a failed
    // or timed-out command (502). Never a 2xx on failure.
    if (msg.startsWith("unknown check ") || msg.startsWith("no remediation for ")) {
      return json({ error: msg }, 409);
    }
    return json({ error: "remediation failed" }, 502);
  }
  deps.events.emit("diagnostics:status", snapshot);
  return json(snapshot);
}

/** POST /api/diagnostics/accept|unaccept {checkId} (#4313) → mark a warning/error check as
 *  operator-accepted (or revoke that), return the re-derived snapshot and push it on
 *  `diagnostics:status` so the TopBar pip follows. Display-only: no probe, fix or config runs.
 *  Unknown check ⇒ 404, ok/optional check ⇒ 409; unaccept is idempotent. */
async function handleDiagnosticsAccept({ req, parts, deps }: Ctx): Promise<Response | null> {
  const action = parts[2];
  if (!(parts[0] === "api" && parts[1] === "diagnostics" && !parts[3])) return null;
  if (action !== "accept" && action !== "unaccept") return null;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!deps.diagnostics) return json({ error: "diagnostics unavailable" }, 503);
  const body = (await readJsonBody(req)) as { checkId?: unknown } | null;
  const checkId = body?.checkId;
  if (typeof checkId !== "string" || !checkId) return json({ error: "missing checkId" }, 400);
  let snapshot;
  try {
    snapshot =
      action === "accept"
        ? await deps.diagnostics.accept(checkId, Date.now())
        : await deps.diagnostics.unaccept(checkId, Date.now());
  } catch (err) {
    if (!(err instanceof DiagnosticsAcceptError)) throw err;
    return err.reason === "unknown"
      ? json({ error: "unknown check" }, 404)
      : json({ error: "check is not acceptable" }, 409);
  }
  deps.events.emit("diagnostics:status", snapshot);
  return json(snapshot);
}

/** GET → current "star us on GitHub?" nudge status (safe `{shouldPrompt:false}`
 *  default when the service isn't wired). POST {action} → dismiss / snooze / star. */
function handleStarPrompt({ req, parts, deps }: Ctx): Response | Promise<Response> | null {
  if (!(parts[0] === "api" && parts[1] === "star-prompt" && !parts[2])) return null;
  const sp = deps.starPrompt;
  if (req.method === "GET") return json(sp ? sp.status() : { shouldPrompt: false, starred: false });
  if (req.method !== "POST") return null;
  if (!sp) return json({ error: "star prompt not available" }, 503);
  return runStarPromptAction(req, sp);
}

async function runStarPromptAction(
  req: Request,
  sp: NonNullable<AppDeps["starPrompt"]>,
): Promise<Response> {
  const body = (await readJsonBody(req)) as { action?: string } | null;
  switch (body?.action) {
    case "dismiss":
      return json(sp.dismiss());
    case "snooze":
      return json(sp.snooze());
    case "star":
      try {
        return json(await sp.star());
      } catch (e) {
        // gh failed (e.g. not authenticated) — surface so the prompt can show it.
        return json({ error: e instanceof Error ? e.message : "could not star repo" }, 502);
      }
    default:
      return json({ error: "unknown action" }, 400);
  }
}

/** GET → the current capacity-failover state. POST {action} → engage / release.
 *
 *  `engage` re-derives the offer from THIS process's numbers rather than trusting the client:
 *  a HUD holding a stale snapshot must not be able to point the default CLI at a provider that
 *  has meanwhile run out too (409). `release` is idempotent — restoring an already-restored
 *  default is the same no-op either way. */
async function handleProviderFailover({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "provider-failover" && !parts[2])) return null;
  if (req.method === "GET") return json(providerFailoverStatus());
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  const body = (await readJsonBody(req)) as { action?: string } | null;
  if (body?.action === "release") {
    const from = config.providerFailoverFrom;
    if (from === null) return json(providerFailoverStatus());
    return json(writeProviderFailover(deps.store, { defaultProvider: from, from: null }));
  }
  if (body?.action !== "engage") return json({ error: "unknown action" }, 400);

  const offer = providerFailoverOffer({
    limits: deps.usageLimits.limits(Date.now()),
    defaultProvider: config.defaultAgentProvider,
    readyProviders: readyAgentProviders(
      deps.diagnostics ? await deps.diagnostics.current(Date.now()) : null,
    ),
  });
  if (!offer) return json({ error: "no failover offer" }, 409);
  return json(writeProviderFailover(deps.store, { defaultProvider: offer.to, from: offer.from }));
}

function handleUploads(ctx: Ctx): Promise<Response> | null {
  const { req, parts, url, deps, token } = ctx;
  if (parts[0] !== "api" || parts[1] !== "uploads" || parts[2] || req.method !== "POST")
    return null;
  const session = url.searchParams.get("session");
  if (session && isMirroredSession(deps, session)) return uploadToMachine(ctx, session);
  return handleUpload(req, {
    store: deps.store,
    stagingTokenId: token && token.repoPaths !== null ? token.id : undefined,
    repoRoot: config.repoRoot,
    maxUploadBytes: deps.maxUploadBytes,
  });
}

/** A chat attachment for a session mirrored from a connected machine is stored on that machine,
 *  where its agent reads it — behind the same fences as the session's own routes. */
async function uploadToMachine(ctx: Ctx, id: string): Promise<Response> {
  const route = mirroredSessionRoute(ctx, id);
  return route instanceof Response ? route : forwardSessionUpload(ctx.req, id, route);
}

// HTTP status per clone-failure code; anything unlisted falls back to 422.
const CLONE_ERROR_STATUS: Record<string, number> = {
  clonerepo_failed_exists: 409,
  clonerepo_failed_outside: 400,
  clonerepo_failed_timeout: 504,
};

async function cloneRepoFromRequest(req: Request): Promise<Response> {
  const b = firstRunBlock();
  if (b) return b;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { url?: unknown } | null;
  const parsed = validateCloneUrl(body?.url);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const r = await cloneRepo(parsed.value.url, parsed.value.name, config.repoRoot);
  if (!r.ok) {
    const body = r.detail ? { error: r.error, detail: r.detail } : { error: r.error };
    return json(body, CLONE_ERROR_STATUS[r.error] ?? 422);
  }
  return json(r.entry, 201);
}

// HTTP status per fork-failure code; anything unlisted falls back to 422.
const FORK_ERROR_STATUS: Record<string, number> = {
  forkrepo_failed_url: 400,
  forkrepo_failed_outside: 400,
  forkrepo_failed_exists: 409,
  forkrepo_failed_timeout: 504,
};

async function forkRepoFromRequest(req: Request, ghRunner?: GhRunner): Promise<Response> {
  const b = firstRunBlock();
  if (b) return b;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { target?: unknown } | null;
  const parsed = validateForkTarget(body?.target);
  if (!parsed.ok) return json({ error: parsed.error }, FORK_ERROR_STATUS[parsed.error] ?? 400);
  const r = await forkRepo(parsed.value, config.repoRoot, ghRunner);
  if (!r.ok) return json({ error: r.error }, FORK_ERROR_STATUS[r.error] ?? 422);
  return json(r.entry, 201);
}

// HTTP status per new-project-failure code; anything unlisted falls back to 422.
const PROJECT_ERROR_STATUS: Record<string, number> = {
  newproject_failed_slug: 400,
  newproject_failed_idea_too_long: 400,
  newproject_failed_outside: 400,
  newproject_failed_exists: 409,
  newproject_failed_identity: 422,
  newproject_failed_gh_missing: 422,
  newproject_failed_gh_auth: 422,
  newproject_failed_gh_exists: 409,
  newproject_failed_remote: 502,
  newproject_failed_git: 422,
  newproject_failed_timeout: 504,
  newproject_failed_generic: 422,
  newproject_failed_docs: 400,
  newproject_failed_docs_size: 413,
};

/** The create body: JSON, or (#3112) multipart with the JSON in `project` plus the imported
 *  `prd` / `design` files. */
async function readProjectRequest(
  req: Request,
): Promise<Response | { body: unknown; docs: ProjectDoc[] }> {
  const type = req.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== "multipart/form-data") {
    const ctErr = requireJsonContentType(req);
    if (ctErr) return ctErr;
    return { body: (await readJsonBody(req)) as unknown, docs: [] };
  }
  // best-effort: a malformed form leaves `project` missing, which validateNewProject rejects
  const form = await req.formData().catch(() => null);
  const project = form?.get("project");
  if (!form || typeof project !== "string")
    return json({ error: "newproject_failed_generic" }, 400);
  const docs = await parseProjectDocs(form);
  if (!docs.ok) return json({ error: docs.error }, PROJECT_ERROR_STATUS[docs.error] ?? 400);
  let body: unknown = null;
  try {
    body = JSON.parse(project);
  } catch {
    /* best-effort: malformed JSON stays null, which validateNewProject rejects */
  }
  return { body, docs: docs.docs };
}

async function createProjectFromRequest(
  req: Request,
  store: AppDeps["store"],
  ghRunner?: GhRunner,
  greenfield?: AppDeps["greenfield"],
): Promise<Response> {
  const b = firstRunBlock();
  if (b) return b;
  const read = await readProjectRequest(req);
  if (read instanceof Response) return read;
  const parsed = validateNewProject(read.body, config.repoRoot);
  if (!parsed.ok) return json({ error: parsed.error }, PROJECT_ERROR_STATUS[parsed.error] ?? 400);
  const r = await createProject(parsed.value, config.repoRoot, ghRunner, undefined, read.docs);
  if (!r.ok) {
    const body = r.detail ? { error: r.error, detail: r.detail } : { error: r.error };
    return json(body, PROJECT_ERROR_STATUS[r.error] ?? 422);
  }
  // #3105: a new project starts in project-bootstrap mode (P1), so no drain runs on it before its
  // scaffold exists. Keyed by the same resolved dir the drain and repo-config use. The local repo
  // exists even when the remote step only warned.
  const dir = safeRepoDir(r.entry.path, config.repoRoot);
  if (dir) {
    store.setRepoBootstrap(dir, { state: "active", phase: 1 });
    void greenfield
      ?.refresh(dir)
      .catch((err: unknown) => console.warn(`[greenfield] scan failed repo=${dir}:`, err));
  }
  return json(r.warning ? { ...r.entry, warning: r.warning } : r.entry, 201);
}

// Window for the "recently worked on" repo shortcut: agents run per repo over the
// last N days. Single source of truth — returned by GET /api/repos so the UI labels
// the count with the same window it was computed over (no duplicated literal).
const RECENT_WINDOW_DAYS = 3;

async function handleRepos({ req, parts, url, deps, token }: Ctx): Promise<Response | null> {
  if (parts[0] === "api" && parts[1] === "repos" && !parts[2]) {
    if (req.method === "GET") {
      const lastUsed = deps.store.lastUsedByRepo();
      const recentCounts = deps.store.recentSessionCountsByRepo(
        Date.now() - RECENT_WINDOW_DAYS * 24 * 60 * 60 * 1000,
      );
      const baseRepos = listRepos(config.repoRoot).filter((repo) =>
        tokenRepoAllowed(token, repo.path),
      );
      // repo_config keys are safeRepoDir/realpath-resolved while listRepos enumerates the
      // raw join(repoRoot, name) path; reconcile the hidden set into raw space (same as the
      // backlog payload) so a persisted hide matches its repo even under a symlinked root.
      // The picker (NewTask) hides these by default but reveals them on name search.
      const hiddenSet = reconcileRealPathsToRaw(deps.store.hiddenRepoPaths(), baseRepos);
      // `rescan=1` (a client discovering a checkout): re-probe repos whose forge lookup last
      // missed, so an `origin` added since then is seen now rather than after the miss's TTL.
      const resolveOpts = url.searchParams.get("rescan") === "1" ? { retryMiss: true } : undefined;
      const repos = baseRepos.map((r) => {
        // Only a checkout every repo route accepts carries a project identity, resolved by the
        // canonical path its repo mode is stored under: a symlink escaping the root names none.
        const dir = safeRepoDir(r.path, config.repoRoot);
        // Fork mode and remote identity are derived from one (memoized) forge resolution,
        // so the picker can offer "Sync fork" only on fork repos without repeating lookup.
        const forge = dir ? (deps.resolveForge?.(dir, resolveOpts) ?? null) : null;
        // A lightweight checkout's forge names no project; its origin still does, so other
        // machines' sessions of that project can be matched to it. Never dispatch identity.
        const origin =
          dir && forge?.isLightweight ? parseRemote(remoteUrl(dir, "origin") ?? "") : null;
        return {
          ...r,
          lastUsedAt: lastUsed[r.path],
          recentAgentCount: recentCounts[r.path],
          isFork: forge?.isFork ?? false,
          // A fork's `slug` is its upstream; use the clone origin so callers identify
          // the account that owns the fork. Undefined fields are omitted from JSON.
          remoteSlug: repoRemoteSlug(forge),
          // A fork's upstream, so a pasted upstream link still resolves to this clone.
          upstreamSlug: forge?.isFork ? forge.slug : undefined,
          originSlug: origin?.slug,
          remoteHost: repoRemoteHost(forge, origin),
          hidden: hiddenSet.has(r.path),
        };
      });
      // Return the window alongside the repos so the picker labels the count with
      // the exact day count it was computed over — single source of truth.
      return json({ repos, recentWindowDays: RECENT_WINDOW_DAYS });
    }
    if (req.method === "POST") return cloneRepoFromRequest(req);
  }
  // POST /api/repos/fork — fork a GitHub repo under the user's account + clone it.
  if (parts[0] === "api" && parts[1] === "repos" && parts[2] === "fork" && !parts[3]) {
    if (req.method === "POST") return forkRepoFromRequest(req, deps.newProjectGhRunner);
  }
  return null;
}

// POST /api/projects — bootstrap a new git project (git init + optional GitHub remote).
async function handleProjects({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] === "api" && parts[1] === "projects" && !parts[2]) {
    if (req.method === "POST")
      return createProjectFromRequest(req, deps.store, deps.newProjectGhRunner, deps.greenfield);
  }
  return null;
}

// GET /api/github/owners — list the owners a new repo can be created under (the
// authenticated user + their orgs). A gh failure (missing/not-authed) returns 200
// with `{ login: null, orgs: [] }` so the new-project dialog degrades to a personal
// repo without surfacing an error before the user has even opted into a remote.
async function handleGithubOwners({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "github" && parts[2] === "owners" && !parts[3])) {
    return null;
  }
  if (req.method !== "GET") return null;
  try {
    const owners = await listGithubOwners(deps.githubOwnersRunner);
    return json(owners);
  } catch {
    return json({ login: null, orgs: [] });
  }
}

// GET /api/github/repos — list every GitHub repo the user can clone (their own plus
// any reached as collaborator or org/team member), each flagged `cloned` when a local
// repo already tracks it. A gh failure (missing/not-authed) returns 200 with
// `{ repos: [], login: null, available: false }` so the clone dialog quietly degrades
// to the URL-only path.
async function handleGithubRepos({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "github" && parts[2] === "repos" && !parts[3])) {
    return null;
  }
  if (req.method !== "GET") return null;

  let listed: Awaited<ReturnType<typeof listGithubRepos>>;
  try {
    listed = await listGithubRepos(deps.githubReposRunner);
  } catch {
    return json({ repos: [], login: null, available: false });
  }
  const { login, repos } = listed;

  // Build the set of repos already cloned locally so the dialog can hide them, keyed by
  // forge slug ("owner/repo"). We deliberately do NOT fall back to the bare folder name:
  // local dir names carry no owner, so a name-only match is owner-blind and would hide a
  // not-yet-cloned repo (e.g. acme/widget) whenever any unrelated local repo happens to
  // share its name (someone-else/widget). A clone whose forge can't resolve a slug simply
  // stays listed — clicking it then fails cleanly with clonerepo_failed_exists.
  const local = listRepos(config.repoRoot);
  const clonedSlugs = new Set<string>();
  for (const r of local) {
    const slug = deps.resolveForge?.(r.path)?.slug;
    if (slug) clonedSlugs.add(slug.toLowerCase());
  }

  const withCloned = repos.map((r) => ({
    ...r,
    cloned: clonedSlugs.has(r.nameWithOwner.toLowerCase()),
  }));
  // Which helper `git clone` will authenticate with — the list above came from gh, so the
  // dialog warns up front when git is on a different (possibly narrower) credential.
  const git = await gitCredentialHelper(deps.githubAccessRunners?.git);
  return json({ repos: withCloned, login, available: true, git });
}

// GET /api/github/access?url=<clone url> — after a refused clone, name both credentials for
// that one repo: which helper git used, and whether gh is signed in and may pull/push it.
// `protocol` tells the dialog whether pointing git at gh can help at all (https only).
async function handleGithubAccess({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "github" && parts[2] === "access" && !parts[3])) {
    return null;
  }
  if (req.method !== "GET") return null;
  const target = githubSlugFromUrl(url.searchParams.get("url") ?? "");
  if (!target) return json({ error: "githubaccess_failed_url" }, 400);
  const access = await diagnoseGithubAccess(target.slug, deps.githubAccessRunners);
  return json({ ...access, protocol: target.protocol });
}

// POST /api/github/git-credentials — the operator confirmed "set up git access via gh":
// run `gh auth setup-git`, which points git's github.com credential helper at gh for every
// repo and session. Never automatic; the dialog shows exactly what changes before calling.
async function handleGitCredentials({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "github" && parts[2] === "git-credentials")) {
    return null;
  }
  if (parts[3] || req.method !== "POST") return null;
  const b = firstRunBlock();
  if (b) return b;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const r = await setupGitViaGh(deps.githubAccessRunners);
  if (!r.ok) return json({ error: `gitcreds_failed_${r.error}` }, 422);
  return json(r);
}

// ── settings: verify the configured api-key authenticates end-to-end ──
// POST /api/settings/verify-key → spawns a transient verify agent (via deps.verifyKey)
// and returns ONLY {ok,reason?,detail?} — never the key or its helper path, never logged.
async function handleSettingsVerifyKey({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(
    parts[0] === "api" &&
    parts[1] === "settings" &&
    parts[2] === "verify-key" &&
    !parts[3] &&
    req.method === "POST"
  ))
    return null;
  const b = firstRunBlock();
  if (b) return b;
  if (!deps.verifyKey) return json({ error: "verify not available" }, 503);
  const r = await deps.verifyKey();
  return json({ ok: r.ok, reason: r.reason, detail: r.detail });
}

// ── settings: read/update the repo root (persisted, applied at runtime) ──
async function handleSettings({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "settings" && !parts[2])) return null;
  if (req.method === "GET") {
    return json({
      repoRoot: config.repoRoot,
      repoRootDisplay: collapseHome(config.repoRoot),
      // blocking-onboarding-picker gate: true until a repo root has been picked/detected.
      firstRunPending: firstRun.pending,
      remoteControlAtStartup: config.remoteControlAtStartup,
      // display-only (#2082): WHETHER an env-provisioned bearer is configured, never its value.
      // Without it the Access panel's empty token list would read as "no machine access at all",
      // even on a deployment where SHEPHERD_TOKEN has been driving Hermes all along.
      envTokenActive: config.token !== null,
      // The platform order the machine choice ranks fitting machines by (#2772); Linux first.
      machinePlatformOrder: storedPlatformOrder(deps.store.getSetting(PLATFORM_ORDER_SETTING)),
      // the operator's House Stack (#3108); the default list when unset.
      houseStack: storedHouseStack(deps.store.getSetting(HOUSE_STACK_SETTING)),
      // the operator's default issue filter (#3017); defaults when unset.
      issueFilter: storedIssueFilter(deps.store.getSetting(ISSUE_FILTER_SETTING)),
      // Standard allowed hosts + muted hosts for the Autonomous egress firewall.
      ...egressSettingsPayload(deps),
      reducedPushMode: config.reducedPushMode,
      // What the Operator Assistant may do (Settings → Assistant).
      assistantRuntime: config.assistantRuntime,
      assistantPermissions: config.assistantPermissions,
      sessionHousekeepingEnabled: config.sessionHousekeepingEnabled,
      autoReviveEnabled: config.autoReviveEnabled,
      prReviewCyclesCap: config.prReviewCyclesCap,
      planReviewCyclesCap: config.planReviewCyclesCap,
      warmRepoDays: config.warmRepoDays,
      // display-only: each cap's valid bounds, so the UI steppers read min/max off the
      // payload instead of hardcoding a mirror of the server constants.
      prReviewCyclesMin: PR_REVIEW_CYCLES_MIN,
      prReviewCyclesMax: PR_REVIEW_CYCLES_MAX,
      planReviewCyclesMin: PLAN_REVIEW_CYCLES_MIN,
      planReviewCyclesMax: PLAN_REVIEW_CYCLES_MAX,
      // display-only: the real retention thresholds, so the UI shows the actual numbers
      // instead of hardcoding a mirror of the server constants.
      sessionRetentionDays: SESSION_RETENTION_DAYS,
      sessionRetentionKeep: SESSION_RETENTION_KEEP,
      // display-only: the agent node's own tailnet hostname; the UI builds preview iframe
      // URLs from it when the HUD is fronted on a different host than the agent node.
      // Null when tailscale is absent → UI falls back to the operator's connection host.
      previewHost: config.previewHost,
      // raw configured default model; "auto" = unset/seed; client resolves promo itself.
      defaultModel: config.defaultModel,
      defaultCodexModel: resolvedCodexSetting(config.defaultCodexModel, deps),
      defaultCodexSpeed: config.defaultCodexSpeed,
      defaultEffort: config.defaultEffort,
      // per-engine default effort ("inherit" follows defaultEffort).
      defaultClaudeEffort: config.defaultClaudeEffort,
      defaultCodexEffort: config.defaultCodexEffort,
      // plan-gated execution effort (#3434): "default" = no switch at Go.
      defaultExecutionEffort: config.defaultExecutionEffort,
      // per-role ENVIRONMENT SETTINGs, a pair per role: `<role>Cli` ("inherit" | "claude" | "codex";
      // "inherit" follows defaultAgentProvider + defaultModel) and `<role>Model` ("default" | <alias>
      // for that CLI). The UI shows each role's effective resolved CLI · model alongside the pickers.
      criticCli: config.criticCli,
      criticModel: config.criticModel,
      criticEffort: config.criticEffort,
      plannerCli: config.plannerCli,
      plannerModel: config.plannerModel,
      plannerEffort: config.plannerEffort,
      recapCli: config.recapCli,
      recapModel: config.recapModel,
      recapEffort: config.recapEffort,
      docAgentCli: config.docAgentCli,
      docAgentModel: config.docAgentModel,
      docAgentEffort: config.docAgentEffort,
      namerCli: config.namerCli,
      namerModel: config.namerModel,
      namerEffort: config.namerEffort,
      autopilotCli: config.autopilotCli,
      autopilotModel: config.autopilotModel,
      autopilotEffort: config.autopilotEffort,
      defaultAgentProvider: config.defaultAgentProvider,
      // capacity failover: while active, defaultAgentProvider above is a temporary substitution
      // and `from` names the exhausted provider it will be restored to.
      providerFailover: providerFailoverStatus(),
      // when true, Up Next quick-start skips the "Choose coding CLI" picker and launches
      // directly with the operator's default coding CLI.
      upnextSkipCliPicker: config.upnextSkipCliPicker,
      // per-CLI quick-start presets (#3507); {} until one is set up.
      upnextQuickStarts: storedUpNextQuickStarts(
        deps.store.getSetting(UPNEXT_QUICK_STARTS_SETTING),
      ),
      // Settings → Resources (#3552): the slot controls plus the defaults and peaks they explain.
      heavySlot: heavySlotSettingsView(deps.store),
      // Settings → Resources → Postgres (#4232): the shared on-demand server.
      postgres: storedPostgresSettings(deps.store.getSetting(POSTGRES_SETTING)),
      // account-wide extra-credit (paid overage) spend ceiling; drain pauses above it.
      // 0 = pause on ANY extra-credit spend.
      extraCreditsDrainCeiling: config.extraCreditsDrainCeiling,
      // auth footing for spawned agents; "subscription" (default) or "api-key".
      authMode: config.authMode,
      // language agents address the operator in; "en" (default) or "de".
      operatorLanguage: config.operatorLanguage,
      // whether an apiKeyHelper script is configured; NEVER expose the key or path.
      hasApiKey: config.authApiKeyHelperPath !== null,
      // usage-aware task holding
      usageHoldEnabled: config.usageHoldEnabled,
      usageHoldPct: config.usageHoldPct,
      usageHoldAutoRelease: config.usageHoldAutoRelease,
      // working agents before a queued start waits; null = the (read-only) hardware default.
      queueMaxWorking: config.queueMaxWorking,
      queueMaxWorkingDefault: defaultQueueMaxWorking(),
      // usage-aware model downgrade (companion to the hold): at/above downgradePct every spawn
      // runs on usageDowngradeModel instead of its configured model.
      usageDowngradeEnabled: config.usageDowngradeEnabled,
      usageDowngradePct: config.usageDowngradePct,
      usageDowngradeModel: config.usageDowngradeModel,
      // read-only: the logged-in Claude account can spawn Claude Mythos (pickers hide it otherwise).
      mythosAvailable: mythosAvailable(deps),
      // TUI renderer opt-in (research preview); applies to new/resumed sessions.
      tuiFullscreen: config.tuiFullscreen,
      attendedSuperpowers: config.attendedSuperpowers,
      // doc-agent soak flags (read-only; env-driven; no PUT patch).
      docAgentEnabled: config.docAgentEnabled,
      docAgentAct: config.docAgentAct,
      // judge (#2369): the enable flag and daily ceiling are operator-editable; `judgeHasKey` says
      // whether a credential is present WITHOUT exposing it, because the toggle is inert without
      // one and an operator needs to be able to tell those two states apart.
      judgeEnabled: config.judgeEnabled,
      judgeHasKey: judgeHasKey(deps),
      judgeDailyUsd: config.judgeDailyUsd,
      // #2375: the blocked-pane backstop's own mode. Shares `judgeHasKey` above — it rides the same
      // client and the same ceiling — but is armed separately.
      blockJudgeMode: config.blockJudgeMode,
      // Up Next readiness rerank (#2535). Same inertness rule as above.
      upNextReadiness: config.upNextReadiness,
    });
  }
  if (req.method === "PATCH") return patchSetting(req, deps);
  if (req.method === "PUT") {
    const body = (await readJsonBody(req)) as Record<string, unknown> | null;
    // A standalone field patch carries exactly one setting and no repoRoot; dispatch by
    // the first matching field. Anything else is a repo-root change. One row per setting.
    if (body && body.repoRoot === undefined) {
      for (const [field, handler] of SETTING_PATCHES) {
        if (field in body) return handler(body[field], deps, req);
      }
    }
    return putRepoRoot(body?.repoRoot, deps);
  }
  return null;
}

async function patchSetting(req: Request, deps: Ctx["deps"]): Promise<Response> {
  const body = (await readJsonBody(req)) as Record<string, unknown> | null;
  if (!body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).length !== 1) {
    return json({ error: "exactly one setting is required" }, 400);
  }
  const field = Object.keys(body)[0]!;
  const handler = SETTING_PATCHES.find(([key]) => key === field)?.[1];
  if (!handler) return json({ error: "unknown setting" }, 400);
  return handler(body[field], deps, req);
}

// Standalone settings patches: field name → its validating handler. Each handler
// validates the value, live-updates config, and persists to the store.
const SETTING_PATCHES: [
  string,
  (value: unknown, deps: Ctx["deps"], req: Request) => Response | Promise<Response>,
][] = [
  ["remoteControlAtStartup", putRemoteControl],
  ["reducedPushMode", putReducedPushMode],
  ["sessionHousekeepingEnabled", putSessionHousekeeping],
  ["autoReviveEnabled", putAutoRevive],
  ["prReviewCyclesCap", putPrReviewCyclesCap],
  ["planReviewCyclesCap", putPlanReviewCyclesCap],
  ["warmRepoDays", putWarmRepoDays],
  ["defaultModel", putDefaultModel],
  ["defaultCodexModel", putDefaultCodexModel],
  ["defaultCodexSpeed", putDefaultCodexSpeed],
  ["defaultEffort", putDefaultEffort],
  ["defaultExecutionEffort", putDefaultExecutionEffort],
  ["defaultClaudeEffort", makeEngineEffortPatch("claude")],
  ["defaultCodexEffort", makeEngineEffortPatch("codex")],
  ["criticCli", makeRoleCliPatch("critic")],
  ["criticModel", makeRoleModelPatch("critic")],
  ["criticEffort", makeRoleEffortPatch("critic")],
  ["plannerCli", makeRoleCliPatch("planner")],
  ["plannerModel", makeRoleModelPatch("planner")],
  ["plannerEffort", makeRoleEffortPatch("planner")],
  ["recapCli", makeRoleCliPatch("recap")],
  ["recapModel", makeRoleModelPatch("recap")],
  ["recapEffort", makeRoleEffortPatch("recap")],
  ["docAgentCli", makeRoleCliPatch("docAgent")],
  ["docAgentModel", makeRoleModelPatch("docAgent")],
  ["docAgentEffort", makeRoleEffortPatch("docAgent")],
  ["namerCli", makeRoleCliPatch("namer")],
  ["namerModel", makeRoleModelPatch("namer")],
  ["namerEffort", makeRoleEffortPatch("namer")],
  ["autopilotCli", makeRoleCliPatch("autopilot")],
  ["autopilotModel", makeRoleModelPatch("autopilot")],
  ["autopilotEffort", makeRoleEffortPatch("autopilot")],
  ["defaultAgentProvider", putDefaultAgentProvider],
  ["upnextSkipCliPicker", putUpnextSkipCliPicker],
  ["upnextQuickStarts", putUpnextQuickStarts],
  ["heavySlot", putHeavySlot],
  ["postgres", putPostgres],
  ["extraCreditsDrainCeiling", putExtraCreditsDrainCeiling],
  ["authMode", putAuthMode],
  ["operatorLanguage", putOperatorLanguage],
  ["assistantRuntime", putAssistantRuntime],
  ["assistantPermissions", putAssistantPermissions],
  ["anthropicApiKey", putAnthropicApiKey],
  ["usageHoldEnabled", putUsageHoldEnabled],
  ["usageHoldPct", putUsageHoldPct],
  ["usageHoldAutoRelease", putUsageHoldAutoRelease],
  ["queueMaxWorking", putQueueMaxWorking],
  ["usageDowngradeEnabled", putUsageDowngradeEnabled],
  ["usageDowngradePct", putUsageDowngradePct],
  ["usageDowngradeModel", putUsageDowngradeModel],
  ["judgeEnabled", putJudgeEnabled],
  ["judgeDailyUsd", putJudgeDailyUsd],
  ["blockJudgeMode", putBlockJudgeMode],
  ["upNextReadiness", putUpNextReadiness],
  ["tuiFullscreen", putTuiFullscreen],
  ["attendedSuperpowers", putAttendedSuperpowers],
  ["machinePlatformOrder", putMachinePlatformOrder],
  ["houseStack", putHouseStack],
  ["issueFilter", putIssueFilter],
  ["egressStandardHosts", putEgressStandardHosts],
  ["egressStandardDefault", putEgressStandardDefault],
  ["egressMutedHosts", putEgressMutedHosts],
];

function egressSettingsPayload(deps: Ctx["deps"]) {
  const g = readEgressGlobals(deps.store);
  return {
    egressStandardHosts: g.standardHosts,
    egressStandardDefault: g.standardDefault,
    egressMutedHosts: g.mutedHosts,
  };
}

/** Every client hears the new egress settings; a standard-hosts change also reaches the running
 *  Autonomous sessions of every repo with active sessions (each reapply no-ops when unchanged). */
function egressSettingsSaved(deps: Ctx["deps"], reapply: boolean): Response {
  const payload = egressSettingsPayload(deps);
  deps.events.emit("settings:egress", payload);
  if (reapply) {
    const repos = new Set(deps.store.list({ activeOnly: true }).map((s) => s.repoPath));
    for (const dir of repos) {
      void Promise.resolve()
        .then(() => deps.service.reapplyEgressAllowlist(dir))
        .catch((err: unknown) => console.warn("[egress] reapply failed:", err));
    }
  }
  return json(payload);
}

function putEgressStandardHosts(value: unknown, deps: Ctx["deps"]): Response {
  const r = validateEgressStandardHosts(value);
  if (!r.ok) return json({ error: r.error }, 400);
  deps.store.setSetting(EGRESS_STANDARD_HOSTS_SETTING, JSON.stringify([...new Set(r.value)]));
  return egressSettingsSaved(deps, true);
}

function putEgressStandardDefault(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean")
    return json({ error: "egressStandardDefault must be a boolean" }, 400);
  deps.store.setSetting(EGRESS_STANDARD_DEFAULT_SETTING, value ? "1" : "0");
  return egressSettingsSaved(deps, true);
}

function putEgressMutedHosts(value: unknown, deps: Ctx["deps"]): Response {
  const r = validateEgressMutedHosts(value);
  if (!r.ok) return json({ error: r.error }, 400);
  deps.store.setSetting(EGRESS_MUTED_HOSTS_SETTING, JSON.stringify([...new Set(r.value)]));
  return egressSettingsSaved(deps, false);
}

/** The default issue filter (#3017): a partial merged onto the stored value. Every client hears
 *  the new value, and Up Next re-applies it to its cached input — no forge refetch. */
function putIssueFilter(value: unknown, deps: Ctx["deps"]): Response {
  const current = storedIssueFilter(deps.store.getSetting(ISSUE_FILTER_SETTING));
  const parsed = parseIssueFilterPatch(value, current);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  if (value && typeof value === "object" && Object.hasOwn(value, "repoOverrides")) {
    parsed.value.repoOverrides = realpathRepoKeys(parsed.value.repoOverrides);
  }
  deps.store.setSetting(ISSUE_FILTER_SETTING, JSON.stringify(parsed.value));
  deps.events.emit("settings:issue-filter", { issueFilter: parsed.value });
  deps.upNext?.refilter();
  return json({ issueFilter: parsed.value });
}

/** Key repo overrides the way repo_config is keyed (safeRepoDir/realpath), so a raw path under a
 *  symlinked repoRoot lands on the same key. A key that doesn't resolve (repo gone for now) is
 *  kept verbatim. */
function realpathRepoKeys<V>(record: Record<string, V>): Record<string, V> {
  return Object.fromEntries(
    Object.entries(record).map(([k, v]) => [safeRepoDir(k, config.repoRoot) ?? k, v]),
  );
}

/** The operator's House Stack (#3108): packages whose current stable versions a bootstrap pins. */
function putHouseStack(value: unknown, deps: Ctx["deps"]): Response {
  const parsed = parseHouseStack(value);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  deps.store.setSetting(HOUSE_STACK_SETTING, JSON.stringify(parsed.value));
  return json({ houseStack: parsed.value });
}

// ── House Stack: resolve the current setting against the registries (#3108) ──
// GET /api/house-stack/resolve → 200 {ok:true,…versions} | 502 {ok:false,errors} (never partial).
async function handleHouseStackResolve({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "house-stack" && parts[2] === "resolve" && !parts[3]))
    return null;
  if (req.method !== "GET") return null;
  const stack = storedHouseStack(deps.store.getSetting(HOUSE_STACK_SETTING));
  const resolved = await (deps.houseStackResolver ?? sharedHouseStackResolver).resolve(stack);
  return json(resolved, resolved.ok ? 200 : 502);
}

/** The platform order of the machine choice (#2772): this instance's own. A task lands on the same
 *  machine wherever it is submitted only while every connected Shepherd uses the same order. */
function putMachinePlatformOrder(value: unknown, deps: Ctx["deps"]): Response {
  const order = parsePlatformOrder(value);
  if (!order)
    return json({ error: "machinePlatformOrder must list linux and macos, each once" }, 400);
  deps.store.setSetting(PLATFORM_ORDER_SETTING, JSON.stringify(order));
  return json({ machinePlatformOrder: order });
}

function putRemoteControl(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") {
    return json({ error: "remoteControlAtStartup must be a boolean" }, 400);
  }
  config.remoteControlAtStartup = value; // live: next spawn picks it up
  deps.store.setSetting("remoteControlAtStartup", value ? "1" : "0"); // persist
  return json({ remoteControlAtStartup: config.remoteControlAtStartup });
}

function putReducedPushMode(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") {
    return json({ error: "reducedPushMode must be a boolean" }, 400);
  }
  config.reducedPushMode = value; // live: the push gate reads it immediately
  deps.store.setSetting("reducedPushMode", value ? "1" : "0"); // persist
  return json({ reducedPushMode: config.reducedPushMode });
}

function putSessionHousekeeping(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") {
    return json({ error: "sessionHousekeepingEnabled must be a boolean" }, 400);
  }
  config.sessionHousekeepingEnabled = value; // live: the next daily sweep honors it
  deps.store.setSetting("sessionHousekeepingEnabled", value ? "1" : "0"); // persist
  return json({ sessionHousekeepingEnabled: config.sessionHousekeepingEnabled });
}

function putAutoRevive(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") {
    return json({ error: "autoReviveEnabled must be a boolean" }, 400);
  }
  config.autoReviveEnabled = value; // live: the poller's next sweep honors it (incl. sweep-on-arm)
  deps.store.setSetting("autoReviveEnabled", value ? "1" : "0"); // persist
  return json({ autoReviveEnabled: config.autoReviveEnabled });
}

function putPrReviewCyclesCap(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return json({ error: "prReviewCyclesCap must be a number" }, 400);
  }
  const cap = clampCap(value, PR_REVIEW_CYCLES_MIN, PR_REVIEW_CYCLES_MAX, config.prReviewCyclesCap); // snap into [MIN,MAX]
  config.prReviewCyclesCap = cap; // live: the next critic run reads it
  deps.store.setSetting("prReviewCyclesCap", String(cap)); // persist across restarts
  return json({ prReviewCyclesCap: config.prReviewCyclesCap });
}

function putWarmRepoDays(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return json({ error: "warmRepoDays must be a number" }, 400);
  }
  config.warmRepoDays = clampWarmRepoDays(value); // live: the warm set reads it per compute
  deps.store.setSetting(WARM_REPO_DAYS_SETTING, String(config.warmRepoDays));
  return json({ warmRepoDays: config.warmRepoDays });
}

function putPlanReviewCyclesCap(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return json({ error: "planReviewCyclesCap must be a number" }, 400);
  }
  const cap = clampCap(
    value,
    PLAN_REVIEW_CYCLES_MIN,
    PLAN_REVIEW_CYCLES_MAX,
    config.planReviewCyclesCap,
  ); // snap into [MIN,MAX]
  config.planReviewCyclesCap = cap; // live: the next plan-gate run reads it
  deps.store.setSetting("planReviewCyclesCap", String(cap)); // persist across restarts
  return json({ planReviewCyclesCap: config.planReviewCyclesCap });
}

// Validates via normalizeDefaultModelSetting; "auto" = unset/seed.
function putDefaultModel(value: unknown, deps: Ctx["deps"]): Response {
  const v = normalizeDefaultModelSetting(value);
  if (v === null) return json({ error: "unknown model" }, 400);
  const unavailable = modelSettingUnavailable(v, deps);
  if (unavailable) return unavailable;
  config.defaultModel = v; // live: next drain spawn picks it up
  deps.store.setSetting("defaultModel", v); // persist across restarts
  return json({ defaultModel: config.defaultModel });
}

function defaultCodexFastAvailability(deps: Ctx["deps"]) {
  // resolveCreateLaunch forces fresh Codex tasks to trusted, regardless of the repo default.
  const model = resolvedCodexSetting(config.defaultCodexModel, deps);
  return deps.service.codexFastAvailability(config.repoRoot, model === "default" ? null : model);
}

async function handleDefaultCodexSpeed({ req, parts, deps, agentIngress }: Ctx) {
  if (
    req.method !== "GET" ||
    parts[0] !== "api" ||
    parts[1] !== "settings" ||
    parts[2] !== "codex-speed" ||
    parts[3] ||
    agentIngress
  )
    return null;
  const fast = await defaultCodexFastAvailability(deps);
  return json({ fastUnavailable: "reason" in fast ? fast.reason : null }, 200, NO_STORE);
}

async function putDefaultCodexSpeed(value: unknown, deps: Ctx["deps"]): Promise<Response> {
  if (value !== "codex" && value !== "fast")
    return json({ error: "invalid Codex default speed" }, 400);
  if (value === "fast") {
    const fast = await defaultCodexFastAvailability(deps);
    if ("reason" in fast) return json({ error: "Fast unavailable", code: fast.reason }, 409);
  }
  config.defaultCodexSpeed = value;
  deps.store.setSetting("defaultCodexSpeed", value);
  return json({ defaultCodexSpeed: value });
}

function putDefaultCodexModel(value: unknown, deps: Ctx["deps"]): Response {
  const normalized = normalizeDefaultCodexModelSetting(value);
  if (normalized === null) return json({ error: "unknown Codex model" }, 400);
  const v = resolvedCodexSetting(normalized, deps);
  config.defaultCodexModel = v;
  deps.store.setSetting("defaultCodexModel", v);
  return json({ defaultCodexModel: config.defaultCodexModel });
}

function resolvedCodexSetting(value: string, deps: Ctx["deps"]): string {
  const model = value === "default" ? null : value;
  const authMode = (deps.readCodexAuthMode ?? readCodexAuthMode)();
  return clampCodexModelForAuth(model, "codex", authMode) ?? "default";
}

function putDefaultEffort(value: unknown, deps: Ctx["deps"]): Response {
  const v = normalizeDefaultEffortSetting(value);
  if (v === null) return json({ error: "unknown effort" }, 400);
  config.defaultEffort = v; // live: next drain spawn picks it up
  deps.store.setSetting("defaultEffort", v); // persist across restarts
  return json({ defaultEffort: config.defaultEffort });
}

function putDefaultExecutionEffort(value: unknown, deps: Ctx["deps"]): Response {
  const v = normalizeDefaultEffortSetting(value);
  if (v === null) return json({ error: "unknown effort" }, 400);
  config.defaultExecutionEffort = v; // live: next drain spawn picks it up
  deps.store.setSetting("defaultExecutionEffort", v);
  return json({ defaultExecutionEffort: config.defaultExecutionEffort });
}

// Per-engine default effort: "inherit" (follow defaultEffort) | "default" | a tier the engine offers.
function makeEngineEffortPatch(
  provider: AgentProvider,
): (value: unknown, deps: Ctx["deps"]) => Response {
  const key = provider === "codex" ? "defaultCodexEffort" : "defaultClaudeEffort";
  return (value, deps) => {
    const v = normalizeProviderDefaultEffortSetting(provider, value);
    if (v === null)
      return json(
        { error: `${key} must be "inherit", "default" or a ${provider} effort tier` },
        400,
      );
    config[key] = v; // live: next spawn picks it up
    deps.store.setSetting(key, v); // persist across restarts
    return json({ [key]: config[key] });
  };
}

// Per-role ENVIRONMENT patch handlers. Each role has `<role>Cli` ("inherit"|<provider>),
// `<role>Model` ("default"|<alias>), and `<role>Effort` ("default"|<tier>). All three
// live-update config (the spawn-time thunks read config per spawn, so no restart) and persist.
// cli/model are validated + stored independently; resolveRoleEnvironment clamps an incoherent pair.
type RoleKey = "critic" | "planner" | "recap" | "docAgent" | "namer" | "autopilot";

function makeRoleCliPatch(role: RoleKey): (value: unknown, deps: Ctx["deps"]) => Response {
  const key = `${role}Cli` as const;
  return (value, deps) => {
    const v = normalizeRoleCli(value);
    if (v === null) return json({ error: `${key} must be "inherit", "claude", or "codex"` }, 400);
    config[key] = v; // live: next spawn's role-env thunk picks it up
    deps.store.setSetting(key, v); // persist across restarts
    return json({ [key]: config[key] });
  };
}

function makeRoleModelPatch(role: RoleKey): (value: unknown, deps: Ctx["deps"]) => Response {
  const key = `${role}Model` as const;
  return (value, deps) => {
    const v = normalizeRoleModelToken(value);
    if (v === null) return json({ error: `${key} must be "default" or a known model alias` }, 400);
    const unavailable = modelSettingUnavailable(v, deps);
    if (unavailable) return unavailable;
    config[key] = v; // live: next spawn's role-env thunk picks it up
    deps.store.setSetting(key, v); // persist across restarts
    return json({ [key]: config[key] });
  };
}

function makeRoleEffortPatch(role: RoleKey): (value: unknown, deps: Ctx["deps"]) => Response {
  const key = `${role}Effort` as const;
  return (value, deps) => {
    const v = normalizeDefaultEffortSetting(value);
    if (v === null)
      return json({ error: `${key} must be "default" or a reasoning-effort tier` }, 400);
    config[key] = v; // live: next spawn's role-env thunk picks it up
    deps.store.setSetting(key, v); // persist across restarts
    // #1430 guardrail: the critic is a rigor role; warn when its effort resolves below `high`
    // (low/medium/default). Covers non-UI lowering paths (direct/external PATCH) — the Settings
    // UI shows an inline warning of its own. Critic-only so other roles keep the generic behavior.
    if (role === "critic" && effortBelowHigh(v)) {
      console.warn(
        `[critic-effort] critic reasoning effort set to '${v}' (resolves below 'high'); the critic is a rigor role — a reduced effort weakens PR review`,
      );
    }
    return json({ [key]: config[key] });
  };
}

function putDefaultAgentProvider(value: unknown, deps: Ctx["deps"]): Response {
  const v = normalizeAgentProvider(value);
  if (v === null) return json({ error: "unknown agent provider" }, 400);
  config.defaultAgentProvider = v;
  deps.store.setSetting("defaultAgentProvider", v);
  // A deliberate pick outranks an active capacity failover: forget the remembered origin so the
  // 30s sweeper never yanks this choice back when the exhausted provider frees up.
  clearProviderFailover(deps.store);
  return json({ defaultAgentProvider: config.defaultAgentProvider });
}

// Account-wide extra-credit (paid overage) spend ceiling. Requires a finite, non-negative
// number; persisted as the canonical "extra_credits_drain_ceiling" setting key and applied
// live so the next drain assembly reads it without a restart.
function putExtraCreditsDrainCeiling(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return json({ error: "extraCreditsDrainCeiling must be a non-negative number" }, 400);
  }
  config.extraCreditsDrainCeiling = value; // live: next drain assembly reads it
  deps.store.setSetting("extra_credits_drain_ceiling", String(value)); // persist across restarts
  return json({ extraCreditsDrainCeiling: config.extraCreditsDrainCeiling });
}

// Switching to api-key without a key configured is allowed; spawns fail closed until a key is supplied.
function putAuthMode(value: unknown, deps: Ctx["deps"]): Response {
  const v = normalizeAuthModeSetting(value);
  if (v === null) return json({ error: "authMode must be 'subscription' or 'api-key'" }, 400);
  config.authMode = v; // live: next spawn picks it up
  deps.store.setSetting("authMode", v); // persist across restarts
  return json({ authMode: config.authMode, hasApiKey: config.authApiKeyHelperPath !== null });
}

// Language agents address the operator in; "en" (default, no-op) or "de".
function putOperatorLanguage(value: unknown, deps: Ctx["deps"]): Response {
  const v = normalizeOperatorLanguage(typeof value === "string" ? value : undefined);
  if (v === null) return json({ error: "operatorLanguage must be 'en' or 'de'" }, 400);
  config.operatorLanguage = v; // live: next spawn picks it up
  deps.store.setSetting("operatorLanguage", v); // persist across restarts
  return json({ operatorLanguage: config.operatorLanguage });
}

// HUD runtime preferences are persisted independently of coding defaults.
function putAssistantRuntime(value: unknown, deps: Ctx["deps"]): Response {
  const parsed = parseAssistantRuntimePatch(value, config.assistantRuntime);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  deps.store.setSetting("assistantRuntime", JSON.stringify(parsed.value));
  config.assistantRuntime = parsed.value;
  if (!parsed.value.enabled) {
    void deps.service
      .switchOperatorAssistants()
      .catch((err: unknown) => console.warn("[assistant] switch after disable failed:", err));
  }
  emitOperatorAssistantUpdate(deps);
  return json({ assistantRuntime: config.assistantRuntime });
}

// What the Operator Assistant may do (Settings → Assistant): a partial patch, merged. Live: the
// assistant's .claude/settings.local.json is rewritten for the running conversation, the action
// tools read config per call, and `operator-assistant:update` carries the new set to every client
// (the panel chip). Must never reach the agent ingress: /api/settings is not an agent route.
function putAssistantPermissions(value: unknown, deps: Ctx["deps"]): Response {
  const parsed = parseAssistantPermissionsPatch(value);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  config.assistantPermissions = { ...config.assistantPermissions, ...parsed.patch };
  deps.store.setSetting("assistantPermissions", JSON.stringify(config.assistantPermissions));
  deps.service.syncOperatorAssistantPermissions();
  emitOperatorAssistantUpdate(deps);
  return json({ assistantPermissions: config.assistantPermissions });
}

function putAnthropicApiKey(value: unknown, deps: Ctx["deps"]): Response {
  if (value !== null && typeof value !== "string") {
    return json({ error: "anthropicApiKey must be a string or null" }, 400);
  }
  const dir = join(homedir(), ".shepherd");
  if (typeof value === "string" && value.trim().length > 0) {
    // SET — write helper, store path; NEVER echo key or path
    const path = writeApiKeyHelper(value.trim(), dir);
    config.authApiKeyHelperPath = path;
    deps.store.setSetting("authApiKeyHelperPath", path);
    return json({ hasApiKey: true });
  } else {
    // CLEAR (null or empty string)
    clearApiKeyHelper(dir);
    config.authApiKeyHelperPath = null;
    deps.store.setSetting("authApiKeyHelperPath", ""); // mark cleared
    return json({ hasApiKey: false });
  }
}

function putUsageHoldEnabled(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") {
    return json({ error: "usageHoldEnabled must be a boolean" }, 400);
  }
  config.usageHoldEnabled = value;
  deps.store.setSetting("usageHoldEnabled", value ? "1" : "0");
  return json({ usageHoldEnabled: config.usageHoldEnabled });
}

function putUpnextSkipCliPicker(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") {
    return json({ error: "upnextSkipCliPicker must be a boolean" }, 400);
  }
  config.upnextSkipCliPicker = value;
  deps.store.setSetting("upnextSkipCliPicker", value ? "1" : "0");
  return json({ upnextSkipCliPicker: config.upnextSkipCliPicker });
}

/** Per-CLI quick-start presets (#3507): a patch replaces each CLI it names, the others stay. */
function putUpnextQuickStarts(value: unknown, deps: Ctx["deps"]): Response {
  const current = storedUpNextQuickStarts(deps.store.getSetting(UPNEXT_QUICK_STARTS_SETTING));
  const parsed = parseUpNextQuickStartsPatch(value, current);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  deps.store.setSetting(UPNEXT_QUICK_STARTS_SETTING, JSON.stringify(parsed.value));
  return json({ upnextQuickStarts: parsed.value });
}

/** Settings → Resources → Postgres (#4232). Live: the next request uses the new values (a changed
 *  port or image recreates the container then, keeping its data volume); turning it off stops it. */
async function putPostgres(value: unknown, deps: Ctx["deps"]): Promise<Response> {
  const current = storedPostgresSettings(deps.store.getSetting(POSTGRES_SETTING));
  const parsed = parsePostgresPatch(value, current);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  deps.store.setSetting(POSTGRES_SETTING, JSON.stringify(parsed.value));
  await deps.postgres?.applySettings();
  return json({ postgres: parsed.value });
}

/** Settings → Resources (#3552). Takes effect at once for the next slot decision; running checks
 *  are untouched. The list edits are written where the tool guard and the Codex shims read them. */
async function putHeavySlot(value: unknown, deps: Ctx["deps"]): Promise<Response> {
  const current = storedHeavySlotSettings(deps.store.getSetting(HEAVY_SLOT_SETTING));
  const parsed = parseHeavySlotPatch(value, current);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  if (!writeHeavyListFile(parsed.value))
    return json({ error: "could not save heavy-command list" }, 500);
  deps.store.setSetting(HEAVY_SLOT_SETTING, JSON.stringify(parsed.value));
  await ensureSlotShims(config.slotShimDir, process.execPath, undefined, {
    tools: parsed.value.heavyList.custom
      .map((e) => e.command)
      .filter((c) => !["sh", "bash", "node", "env"].includes(c)),
    heavyList: config.heavyListPath,
  });
  await deps.heavySlot?.applyConfig?.(resolveHeavySlotConfig(deps.store));
  return json({ heavySlot: heavySlotSettingsView(deps.store) });
}

/** Arm/disarm the judge. Takes effect on the next classify — the client and ledger are built at
 *  boot, so turning it off here stops `classifyStop` consulting them rather than tearing them down. */
function putJudgeEnabled(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") return json({ error: "judgeEnabled must be a boolean" }, 400);
  config.judgeEnabled = value;
  deps.store.setSetting("judgeEnabled", value ? "1" : "0");
  return json({ judgeEnabled: config.judgeEnabled });
}

/** The daily USD ceiling. Floored at 0 (which disarms by spending nothing) and capped well above
 *  any plausible legitimate day, since this is a runaway guard rather than a budget. */
function putJudgeDailyUsd(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return json({ error: "judgeDailyUsd must be a number" }, 400);
  }
  const n = Math.min(1000, Math.max(0, value));
  config.judgeDailyUsd = n;
  deps.store.setSetting("judgeDailyUsd", String(n));
  return json({ judgeDailyUsd: config.judgeDailyUsd });
}

/** Arm the blocked-pane backstop (#2375). Takes effect on the next block — the mode is read live
 *  per decision, not captured at boot. Rejects anything off-enum rather than coercing: `armed` is
 *  the mode that can delay an operator-facing card, and a typo must never land there by accident. */
function putBlockJudgeMode(value: unknown, deps: Ctx["deps"]): Response {
  if (!isBlockJudgeMode(value)) {
    return json({ error: `blockJudgeMode must be one of ${BLOCK_JUDGE_MODES.join(", ")}` }, 400);
  }
  config.blockJudgeMode = value;
  deps.store.setSetting("blockJudgeMode", value);
  return json({ blockJudgeMode: config.blockJudgeMode });
}

/** Toggle the Up Next readiness rerank (#2535). Kicks a refresh so the reorder (or its removal) shows
 *  now rather than at the next 15-min tick; the refresh never waits on the judge. */
function putUpNextReadiness(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") return json({ error: "upNextReadiness must be a boolean" }, 400);
  config.upNextReadiness = value;
  deps.store.setSetting("upNextReadiness", value ? "1" : "0");
  void deps.upNext?.refresh().catch((err) => console.warn("[up-next] readiness toggle:", err));
  return json({ upNextReadiness: config.upNextReadiness });
}

function putUsageHoldPct(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return json({ error: "usageHoldPct must be a number" }, 400);
  }
  const n = Math.min(100, Math.max(0, Math.floor(value)));
  config.usageHoldPct = n;
  deps.store.setSetting("usageHoldPct", String(n));
  return json({ usageHoldPct: config.usageHoldPct });
}

function putUsageHoldAutoRelease(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") {
    return json({ error: "usageHoldAutoRelease must be a boolean" }, 400);
  }
  config.usageHoldAutoRelease = value;
  deps.store.setSetting("usageHoldAutoRelease", value ? "1" : "0");
  return json({ usageHoldAutoRelease: config.usageHoldAutoRelease });
}

function putQueueMaxWorking(value: unknown, deps: Ctx["deps"]): Response {
  if (value !== null && !isQueueMaxWorking(value)) {
    return json({ error: "queueMaxWorking must be an integer from 1 to 64, or null" }, 400);
  }
  config.queueMaxWorking = value;
  deps.store.setSetting("queueMaxWorking", value === null ? "" : String(value));
  return json({ queueMaxWorking: config.queueMaxWorking });
}

function putUsageDowngradeEnabled(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") {
    return json({ error: "usageDowngradeEnabled must be a boolean" }, 400);
  }
  config.usageDowngradeEnabled = value; // live: next spawn picks it up
  deps.store.setSetting("usageDowngradeEnabled", value ? "1" : "0");
  return json({ usageDowngradeEnabled: config.usageDowngradeEnabled });
}

function putUsageDowngradePct(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return json({ error: "usageDowngradePct must be a number" }, 400);
  }
  const n = Math.min(100, Math.max(0, Math.floor(value)));
  config.usageDowngradePct = n;
  deps.store.setSetting("usageDowngradePct", String(n));
  return json({ usageDowngradePct: config.usageDowngradePct });
}

// The downgrade target is a default-model SETTING ("auto"|"default"|<alias>); validated
// via normalizeDefaultModelSetting (no "inherit" — there is nothing for it to inherit from).
function putUsageDowngradeModel(value: unknown, deps: Ctx["deps"]): Response {
  const v = normalizeDefaultModelSetting(value);
  if (v === null) return json({ error: "usageDowngradeModel must be a valid model setting" }, 400);
  const unavailable = modelSettingUnavailable(v, deps);
  if (unavailable) return unavailable;
  config.usageDowngradeModel = v; // live: next spawn picks it up
  deps.store.setSetting("usageDowngradeModel", v);
  return json({ usageDowngradeModel: config.usageDowngradeModel });
}

function putTuiFullscreen(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") {
    return json({ error: "tuiFullscreen must be a boolean" }, 400);
  }
  config.tuiFullscreen = value; // live: next spawn/resume picks it up (renderer is fixed at process start)
  deps.store.setSetting("tuiFullscreen", value ? "1" : "0"); // persist
  return json({ tuiFullscreen: config.tuiFullscreen });
}

/** Keep superpowers on in attended Claude sessions; the next spawn/resume picks it up. */
function putAttendedSuperpowers(value: unknown, deps: Ctx["deps"]): Response {
  if (typeof value !== "boolean") {
    return json({ error: "attendedSuperpowers must be a boolean" }, 400);
  }
  config.attendedSuperpowers = value;
  deps.store.setSetting("attendedSuperpowers", value ? "1" : "0");
  return json({ attendedSuperpowers: config.attendedSuperpowers });
}

function putRepoRoot(value: unknown, deps: Ctx["deps"]): Response {
  const root = validateRoot(value, config.rootCeiling);
  if (!root) {
    return json({ error: "repoRoot must be an existing directory within the root" }, 400);
  }
  config.repoRoot = root; // live: every later read picks it up
  deps.store.setSetting("repoRoot", root); // persist across restarts
  // First-ever root pick: resolve the first-run gate so the deferred background herd
  // starts (startBackground() reads config.repoRoot, already assigned above).
  if (firstRun.pending) {
    deps.store.setSetting("firstRunResolved", "1");
    firstRun.resolve();
  }
  return json({ repoRoot: root, repoRootDisplay: collapseHome(root) });
}

// ── settings source (#3967): the machine whose steers and repo emojis this Shepherd uses ──

/** The settings source a steers/emoji request goes through, or null when this Shepherd answers
 *  from its own settings: no source is set, or the request is another Shepherd's relay — which
 *  always means this Shepherd's own, so a source is never chained and two never loop. */
function viaSettingsSource(req: Request, deps: AppDeps): SettingsSourceService | null {
  const source = settingsSource(deps);
  return source.active() && !req.headers.has(SETTINGS_RELAY_HEADER) ? source : null;
}

function settingsSourceResponse<T>(result: SettingsSourceWrite<T>): Response {
  return result.ok
    ? json(result.value)
    : json({ error: SETTINGS_SOURCE_ERRORS[result.code], code: result.code }, result.status);
}

/** A local steers/emoji write is announced only while this Shepherd's own settings are the
 *  effective ones; under a source, its clients show the source's and must not be told otherwise. */
function emitLocalSetting(deps: AppDeps, event: string, data: unknown): void {
  if (!settingsSource(deps).active()) deps.events.emit(event, data);
}

async function handleSettingsSource({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "settings-source" || parts[2]) return null;
  if (req.method === "GET") return json({ source: settingsSource(deps).view() });
  if (req.method !== "PUT") return null;
  // Choosing whose steers this Shepherd runs is the operator's call, not a token's.
  const denied = requireOperatorSession(req);
  if (denied) return denied;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const instanceId = parseSettingsSourceBody(await readJsonBody(req));
  if (instanceId === undefined) return json({ error: "invalid_body" }, 400);
  const result = settingsSource(deps).set(instanceId);
  return result.ok ? json({ source: result.view }) : json({ error: "not found" }, 404);
}

// ── saved steers (canned prompts): list / replace ──
async function handleSteers({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] === "api" && parts[1] === "steers" && !parts[2]) {
    const source = viaSettingsSource(req, deps);
    if (req.method === "GET") {
      return json(source ? await source.steers() : loadSteers(deps.store, config.standardCommand));
    }
    if (req.method === "PUT") return putSteers(req, deps, source);
  }
  return null;
}

async function putSteers(
  req: Request,
  deps: AppDeps,
  source: SettingsSourceService | null,
): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = await readJsonBody(req);
  const steers = validateSteers(body);
  if (!steers) return json({ error: "invalid steers payload" }, 400);
  if (source) return settingsSourceResponse(await source.putSteers(steers));
  saveSteers(deps.store, steers);
  emitLocalSetting(deps, "steers:update", steers);
  return json(steers);
}

// ── per-project icons: read full map / patch one entry ──
async function handleProjectIcons({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] === "api" && parts[1] === "project-icons" && !parts[2]) {
    const source = viaSettingsSource(req, deps);
    if (req.method === "GET") return json(source ? await source.icons() : loadIcons(deps.store));
    if (req.method === "PUT") return putProjectIcon(req, deps, source);
  }
  return null;
}

async function putProjectIcon(
  req: Request,
  deps: AppDeps,
  source: SettingsSourceService | null,
): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = await readJsonBody(req);
  const patch = validateIconPatch(body);
  if (!patch) return json({ error: "invalid project-icon payload" }, 400);
  if (source) return settingsSourceResponse(await source.putIcon(patch.path, patch.emoji));
  const map = setIcon(deps.store, patch.path, patch.emoji);
  emitLocalSetting(deps, "project-icons:update", map);
  return json(map);
}

// ── broadcast a steer to many sessions ──
async function handleBroadcast({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] === "api" && parts[1] === "broadcast" && !parts[2]) {
    if (req.method === "POST") {
      const ctErr = requireJsonContentType(req);
      if (ctErr) return ctErr;
      const body = await readJsonBody(req);
      const parsed = validateBroadcast(body);
      if (!parsed) return json({ error: "body must be {text: string, ids: string[]}" }, 400);
      return json(await deps.service.broadcast(parsed.ids, parsed.text));
    }
  }
  return null;
}

// ── /api/held — usage-hold queue management ──────────────────────────────────

function heldList(deps: AppDeps, token?: VerifiedToken | null): Response {
  const rows = deps.store.listHeldTasks().filter((h) => tokenRepoAllowed(token, h.input.repoPath));
  // An `after` hold names its predecessor by designation too (#2589), so a list reads "waiting on
  // TASK-07" without a second lookup. null once the predecessor row is gone.
  return json(
    rows.map((h) =>
      h.input.afterSessionId
        ? { ...h, afterDesig: deps.store.get(h.input.afterSessionId)?.desig ?? null }
        : h,
    ),
  );
}

function parseHeldSpawnProvider(body: unknown): { ok: true; value?: AgentProvider } | Response {
  if (body == null) return { ok: true };
  if (typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "body must be a non-null object" }, 400);
  }
  const obj = body as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "agentProvider") return json({ error: `unknown key: ${key}` }, 400);
  }
  if (!("agentProvider" in obj)) return { ok: true };
  const provider = normalizeAgentProvider(obj.agentProvider);
  if (provider === null) return json({ error: "agentProvider must be one of: claude, codex" }, 400);
  return { ok: true, value: provider };
}

async function heldSpawn(
  id: string,
  deps: AppDeps,
  body: unknown = null,
  token?: VerifiedToken | null,
): Promise<Response> {
  const h = deps.store.getHeldTask(id);
  if (!h) return json({ error: "not found" }, 404);
  const provider = parseHeldSpawnProvider(body);
  if (provider instanceof Response) return provider;
  const input = provider.value ? { ...h.input, agentProvider: provider.value } : h.input;
  const profileErr = tokenProfileError(token, input, deps);
  if (profileErr) return profileErr;
  let s;
  try {
    s = await deps.service.create(input);
  } catch (e) {
    return createErrorResponse(e);
  }
  deps.store.removeHeldTask(h.id);
  deps.store.markHeldDispatchStarted(h.id, s.id);
  deps.heavySlot?.forgetStart?.(`task:${h.id}`);
  // service.create does not emit session:new (see finalizeRelaunch) — emit it here so the
  // new session appears in the Herd live, then decrement the held badge.
  deps.events.emit("session:new", s);
  deps.events.emit("held:changed", { count: deps.store.countHeldTasks() });
  // A human linked an issue before the task was held: stamp the drain claim now that it's
  // spawning, matching handleSessionCreate — so the board reflects it's being worked and the
  // drain won't double-spawn it. Deferred (macrotask) + best-effort: addIssueLabel shells out
  // synchronously, so setTimeout(0) lets json(s, 201) flush first.
  if (h.input.issueRef) {
    const { issueRef } = h.input;
    const repoPath = h.input.issueRepoPath ?? h.input.repoPath; // #3245: the issue's tracker
    const log = { repoPath, via: "held", desig: s.desig };
    setTimeout(
      () => void claimLinkedIssue(deps.resolveForge?.(repoPath) ?? null, issueRef.number, log),
      0,
    );
  }
  return json(s, 201);
}

/** Take back the claim a hold stamped on its issue once it is discarded or edited off that issue, so Up Next offers it again — unless a
 *  live session or another held task works on it. Best-effort: a failure leaves the claim, logged. */
async function releaseHeldClaim(
  claim: HeldTask["input"]["heldClaim"],
  deps: AppDeps,
  token?: VerifiedToken | null,
) {
  if (!claim) return;
  const { repoPath, number } = claim;
  // The gate checked the task's repo; a routed issue's claim can sit in another one.
  if (!tokenRepoAllowed(token, repoPath)) {
    console.warn(`[held] claim on issue #${number} kept: token has no access to its repo`);
    return;
  }
  const forge = deps.resolveForge?.(repoPath) ?? null;
  if (!forge?.removeIssueLabel) return;
  const slug = forge.slug;
  const wanted =
    deps.store.list().some((s) => sessionWorksIssue(s, { repoPath, number }, slug)) ||
    deps.store
      .listHeldTasks()
      .some(
        ({ input }) =>
          input.issueRef?.number === number && (input.issueRepoPath ?? input.repoPath) === repoPath,
      );
  if (wanted) return;
  try {
    await forge.removeIssueLabel(number, ACTIVE_LABEL);
    logClaim("release", repoPath, number, { via: "held" });
    await deps.upNext?.refresh();
  } catch (err) {
    console.warn(`[held] releasing the claim on issue #${number} failed:`, err);
  }
}

function heldDiscard(id: string, deps: AppDeps, token?: VerifiedToken | null): Response {
  const claim = deps.store.getHeldTask(id)?.input.heldClaim;
  deps.store.removeHeldTask(id);
  deps.store.markHeldDispatchDiscarded(id);
  void releaseHeldClaim(claim, deps, token);
  deps.heavySlot?.forgetStart?.(`task:${id}`);
  deps.events.emit("held:changed", { count: deps.store.countHeldTasks() });
  return json({ ok: true });
}

/** Whether an edit leaves a held task on its issue: same number, same repo. Compared by real path —
 *  a routed task stores the repo as listed, an edit sends it resolved. */
function keepsHeldIssue(before: StandardCreateInput, after: StandardCreateInput): boolean {
  return (
    before.issueRef !== undefined &&
    before.issueRef.number === after.issueRef?.number &&
    realpathOrRaw(before.repoPath) === realpathOrRaw(after.repoPath)
  );
}

/** Whether a held input still works on the issue its hold claimed, wherever the task itself runs. */
function matchesHeldClaim(
  input: StandardCreateInput,
  claim: HeldTask["input"]["heldClaim"],
): boolean {
  return (
    claim !== undefined &&
    input.issueRef?.number === claim.number &&
    realpathOrRaw(input.issueRepoPath ?? input.repoPath) === realpathOrRaw(claim.repoPath)
  );
}

// PATCH /api/held/:id — replace a held task's input while it stays held. Reuses the
// New-Task create validation so an edit can't persist a malformed input that would
// later fail on spawn. Count is unchanged; held:changed still fires so any other client
// recomputing off the badge stays consistent.
async function heldUpdate(
  id: string,
  deps: AppDeps,
  body: unknown,
  token?: VerifiedToken | null,
): Promise<Response> {
  const existing = deps.store.getHeldTask(id);
  if (!existing) return json({ error: "not found" }, 404);
  const result = validateCreate(body, config.repoRoot);
  if (!result.ok) return json({ error: result.error }, 400);
  // Held tasks are parked agent creates; a clean terminal is never held and can't become one.
  if (result.value.terminal === true)
    return json({ error: "held tasks cannot be terminal creates" }, 400);
  const repoErr = repositoryInputError(token, result.value);
  if (repoErr) return repoErr;
  // The edit composer round-trips every field EXCEPT merge-train membership, which has no
  // UI — so carry mergeTrainPrs forward from the held row. Otherwise editing a held
  // merge-train task would strip its participant PRs and they'd never be marked "merging".
  const value = existing.input.mergeTrainPrs?.length
    ? { ...result.value, mergeTrainPrs: existing.input.mergeTrainPrs }
    : result.value;
  // Same for an explicit base commit (#2761): the composer has no field for it, and an edit must
  // never silently re-base a task that was pinned to a revision. An edit that names one wins.
  value.baseCommit ??= existing.input.baseCommit;
  // Nor for the predecessor (#2589): an edit keeps the dependency it was held on.
  value.afterSessionId = existing.input.afterSessionId;
  // Nor for the wait for room.
  value.queue = existing.input.queue;
  // Nor for the issue's own repo when the task was routed (#3245), or the claim the hold stamped
  // (both server-set only). The claim follows the issue, also when the task moves to the issue's
  // own repo; an edit that leaves the issue gives it back.
  if (keepsHeldIssue(existing.input, value)) value.issueRepoPath = existing.input.issueRepoPath;
  const claim = existing.input.heldClaim;
  const keepsClaim = matchesHeldClaim(value, claim);
  if (keepsClaim) value.heldClaim = claim;
  // The record of the machine choice (#2772) is the placer's, never an edit's: carried forward.
  value.placement = existing.input.placement;
  // Nor the schedule it fired for (#3469, server-set only): the overlap skip and link follow it.
  value.scheduleId = existing.input.scheduleId;
  value.scheduleRun = existing.input.scheduleRun;
  const profileErr = tokenProfileError(token, value, deps);
  if (profileErr) return profileErr;
  deps.store.updateHeldTask(id, value);
  if (!keepsClaim) void releaseHeldClaim(claim, deps, token);
  deps.events.emit("held:changed", { count: deps.store.countHeldTasks() });
  return json(deps.store.getHeldTask(id), 200);
}

async function handleHeld({ req, parts, deps, token }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "held") return null;

  // GET /api/held — list held tasks FIFO
  if (req.method === "GET" && !parts[2]) return heldList(deps, token);

  // POST /api/held/:id/spawn — release one held task immediately
  if (req.method === "POST" && parts[2] && parts[3] === "spawn" && !parts[4]) {
    const b = firstRunBlock();
    if (b) return b;
    const body = await readJsonBody(req);
    return heldSpawn(parts[2], deps, body, token);
  }

  // PATCH /api/held/:id — edit a held task's input while it stays held
  if (req.method === "PATCH" && parts[2] && !parts[3]) {
    const ctErr = requireJsonContentType(req);
    if (ctErr) return ctErr;
    const body = await readJsonBody(req);
    return heldUpdate(parts[2], deps, body, token);
  }

  // DELETE /api/held/:id — discard a held task
  if (req.method === "DELETE" && parts[2] && !parts[3]) return heldDiscard(parts[2], deps, token);

  return null;
}

// ── retry usage-halted sessions ──
async function handleRetry({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] === "api" && parts[1] === "retry" && !parts[2]) {
    if (req.method === "POST") {
      const ctErr = requireJsonContentType(req);
      if (ctErr) return ctErr;
      const body = await readJsonBody(req);
      const parsed = validateRetry(body);
      if (!parsed) return json({ error: "body must be {text: string, ids: string[]}" }, 400);
      return json(await deps.service.retryHalted(parsed.ids, parsed.text));
    }
  }
  return null;
}

// ── halt the herd: interrupt every live working agent at once ──
async function handleHalt({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "halt" || parts[2]) return null;
  // Explicit 405 (matching handleSessionsClearMerged) rather than falling through to a
  // generic 404 — the path exists, only the verb is wrong.
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  // No body: the server computes the target set (every live `working` pane) itself,
  // so there is nothing to validate. The shared auth/origin guards still apply.
  return json(await deps.service.haltAll());
}

// ── filesystem browser: list sub-directories for the root picker ──
function handleFsDirs({ req, parts, url }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "fs" && parts[2] === "dirs") {
    return json(listDirs(url.searchParams.get("path") ?? "", config.rootCeiling));
  }
  return null;
}

function handleBranches({ req, parts, url }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "branches" && !parts[2]) {
    const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
    if (!dir) return json({ error: "invalid repo" }, 400);
    return json(listBranches(dir));
  }
  return null;
}

// ── /api/branch-status ────────────────────────────────────────────────────────
// NOTE: Each call performs a bounded network git fetch (writes objects + the
// refs/remotes/origin/<branch> tracking ref). This is intended-non-idempotent,
// bounded, and rate-limited by the TTL cache below + client debounce (Task 5).

const BRANCH_STATUS_TTL_MS = 10_000;
// Single long-running server loop: bound the cache so it never grows without
// limit. On each write: prune expired entries first, then evict oldest (Map
// preserves insertion order) if the cap is still exceeded.
const BRANCH_STATUS_CACHE_MAX = 256;
type BranchStatusValue = {
  behind: number;
  ahead: number;
  diverged: boolean;
  hasUpstream: boolean;
  localExists: boolean;
};
const branchStatusCache = new Map<string, { at: number; value: BranchStatusValue }>();
// Coalesce concurrent cache misses for the same (repo, branch): each would otherwise
// spawn its own bounded git fetch against the same tracking ref. In-flight requests
// share ONE promise; the entry clears once it settles (success or failure).
const branchStatusInflight = new Map<string, Promise<BranchStatusValue>>();

function clearBranchStatusCache(): void {
  branchStatusCache.clear();
  branchStatusInflight.clear();
}

/** Clear the in-memory branch-status cache — for use in tests only. */
export function clearBranchStatusCacheForTests(): void {
  clearBranchStatusCache();
}

export async function branchStatusCached(
  repoPath: string,
  branch: string,
): Promise<BranchStatusValue> {
  const key = `${repoPath}\0${branch}`;
  const hit = branchStatusCache.get(key);
  if (hit && Date.now() - hit.at < BRANCH_STATUS_TTL_MS) return hit.value;
  // A miss already in flight for this key: join it instead of fetching again.
  const inflight = branchStatusInflight.get(key);
  if (inflight) return inflight;
  const p = (async () => {
    const st = await upstreamStatus(repoPath, branch);
    const value: BranchStatusValue = {
      behind: st.behind,
      ahead: st.ahead,
      diverged: st.diverged,
      hasUpstream: st.hasUpstream,
      localExists: st.localExists,
    };
    const now = Date.now();
    // Prune expired entries before writing, then cap by evicting oldest.
    for (const [k, v] of branchStatusCache) {
      if (now - v.at >= BRANCH_STATUS_TTL_MS) branchStatusCache.delete(k);
    }
    while (branchStatusCache.size >= BRANCH_STATUS_CACHE_MAX) {
      branchStatusCache.delete(branchStatusCache.keys().next().value!);
    }
    branchStatusCache.set(key, { at: now, value });
    return value;
  })().finally(() => branchStatusInflight.delete(key));
  branchStatusInflight.set(key, p);
  return p;
}

async function handleBranchStatus({ req, parts, url }: Ctx): Promise<Response | null> {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "branch-status" && !parts[2]) {
    const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
    if (!dir) return json({ error: "invalid repo" }, 400);
    const branch = url.searchParams.get("branch") ?? "";
    if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(branch))
      return json({ error: "invalid branch" }, 400);
    const st = await branchStatusCached(dir, branch);
    return json(st);
  }
  return null;
}

async function handleRepoWeb({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "repo-web" || parts[2])
    return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  return json({
    slug: forge?.slug ?? null,
    webUrl: forge?.webUrl ?? null,
    kind: forge?.kind ?? null,
  });
}

/** Fetch a repo's open issues and, best-effort, attach each one's still-open blockers
 *  (GitHub issue dependencies) as `blockedBy`. The blocked-map fetch fails open — a missing
 *  method (Gitea/local) or a forge error yields no annotations, never a failed request. */
async function listIssuesWithBlockers(forge: GitForge): Promise<Issue[]> {
  const [issues, blockedByOpen] = await Promise.all([
    forge.listIssues(),
    Promise.resolve(forge.listBlockedByOpen?.())
      // best-effort: blocked-by edges are optional enrichment; an empty map degrades gracefully
      .catch(() => null)
      .then((m) => m ?? new Map<number, number[]>()),
  ]);
  for (const i of issues) {
    const b = blockedByOpen.get(i.number);
    if (b && b.length > 0) i.blockedBy = b;
  }
  return issues;
}

function initEmptyCommit(dir: string, branch: string): { branch: string } {
  if (!/^(?!-)[A-Za-z0-9._/-]{1,200}$/.test(branch)) throw new Error("invalid branch");
  try {
    execGitSync(["rev-parse", "--verify", "--quiet", `${branch}^{commit}`], {
      cwd: dir,
      stdio: "pipe",
    });
    return { branch };
  } catch {
    // best-effort: no existing base commit; create the minimal root commit below
  }
  execGitSync(["checkout", "-B", branch], { cwd: dir, stdio: "pipe" });
  execGitSync(["commit", "--allow-empty", "-m", "Initial commit"], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "Shepherd",
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "shepherd@local",
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "Shepherd",
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "shepherd@local",
    },
    stdio: "pipe",
  });
  return { branch };
}

async function handleRepoInitEmptyCommit({ req, parts }: Ctx): Promise<Response | null> {
  if (
    req.method !== "POST" ||
    parts[0] !== "api" ||
    parts[1] !== "repos" ||
    parts[2] !== "init-empty-commit" ||
    parts[3]
  )
    return null;
  const body = ((await readJsonBody(req)) ?? {}) as { repo?: string; branch?: string };
  const dir = safeRepoDir(body.repo ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const branch = (body.branch ?? "main").trim() || "main";
  try {
    const result = initEmptyCommit(dir, branch);
    clearBranchStatusCache();
    return json(result);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "initial commit failed" }, 422);
  }
}

/** The GET /api/issues body for a resolved forge: the open listing, or an empty list
 *  flagged as a failure. Split out of the route so the handler stays a router. */
async function issuesResponse(forge: GitForge): Promise<Response> {
  // A lightweight repo answers with an empty list and a null slug BY DESIGN — the
  // operator turned the mode on themselves. Without this flag the UI can't tell that
  // apart from a forge repo missing an upstream, and sends them hunting on GitHub for
  // a state Shepherd is holding. Reported on the failure branch too: the mode is a
  // property of the repo, not of the request that just failed.
  const lightweight = forge.isLightweight === true;
  try {
    const issues = await listIssuesWithBlockers(forge);
    return json({
      slug: forge.slug,
      webUrl: forge.webUrl ?? null,
      issues,
      // The operator's own login, so the UI's "mine & unassigned" filter (#824)
      // knows who "me" is. Cached in the forge, so no per-request gh cost after
      // the first call. null when the host can't resolve it (fail open → show all).
      viewer: (await forge.currentUser?.()) ?? null,
      lightweight,
      forgeKind: forge.kind,
    });
  } catch (err) {
    // missing/un-authed CLI, network error, or a rate-limited forge (both gh
    // transports exhausted — listIssues already tries GraphQL and REST) → empty
    // list, but flag it as a fetch failure so the UI can say "couldn't load"
    // instead of the indistinguishable "no open issues".
    //
    // `attempts` names the gh transports that actually ran and how each one gave
    // up, so the retry state can say *which* path failed. Present only when the
    // error carries a trail (GithubForge listings) — a Gitea/local failure, or one
    // raised outside listIssues, keeps the response exactly as it was.
    const attempts = attemptsOf(err);
    return json({
      slug: forge.slug,
      webUrl: forge.webUrl ?? null,
      issues: [],
      viewer: null,
      error: "fetch_failed",
      lightweight,
      ...(attempts ? { attempts } : {}),
    });
  }
}

/** The operator opened `dir`'s view (#2837): it turns warm. A cold repo's counts are re-read and
 *  the overview re-broadcast, so REPOS drops its cold badge within seconds. */
function promoteRepo(deps: Ctx["deps"], dir: string): void {
  if (!deps.warmth?.touch(dir)) return;
  void deps.refreshBacklog?.(dir).catch((err: unknown) => {
    console.warn("[warmth] backlog refresh after promotion failed:", err);
  });
}

async function handleIssues({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "issues" && !parts[2]) {
    const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
    if (!dir) return json({ error: "invalid repo" }, 400);
    const forge = deps.resolveForge?.(dir) ?? null;
    if (!forge)
      return json({ slug: null, webUrl: null, issues: [], viewer: null, lightweight: false });
    // An operator opening the view: make sure this repo's fingerprint is recent, so the cached
    // list is current without a timed re-list (#2756). Just this repo — fingerprinting every
    // tracked repo here held the view for seconds. Only `fresh=1` (the operator opening the view)
    // gets the short gap; a client polling waits out the background cadence (#2869).
    const demand = url.searchParams.get("fresh") === "1";
    if (demand) promoteRepo(deps, dir);
    if (forge.kind === "github" && forge.slug)
      await deps.fingerprint?.ensureFresh(forge.slug, demand);
    return issuesResponse(forge);
  }
  return null;
}

// GET /api/issues/:number — ONE issue, for the session card's hover preview. Its own
// handler rather than a second branch inside handleIssues, which stays a router (the
// same split POST /api/issues takes on the shared path).
//
// Always through peekIssue (short TTL + in-flight coalescing), never the raw forge read:
// the trigger is a mouse crossing a chip, and `getIssue` is one `gh` subprocess a call.
// A repo without a forge (or without single-issue support) answers `{issue:null}` rather
// than an error — the preview falls back to what the session recorded at launch.
async function handleIssuePeek({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "issues") return null;
  const number = parts[2];
  if (!number || parts[3]) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (!/^[1-9][0-9]{0,8}$/.test(number)) return json({ error: "invalid issue number" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge) return json({ issue: null });
  return json({ issue: await peekIssue(forge, dir, Number(number)) });
}

/** The 400 message for a bad POST /api/issues title/body, or null when both are valid. */
function issueCreateInputError(title: unknown, body: unknown): string | null {
  if (typeof title !== "string" || !title.trim() || title.length > 200) {
    return "title must be a non-empty string ≤ 200 chars";
  }
  if (typeof body !== "string" || body.length > 16000) {
    return "body must be a string ≤ 16000 chars";
  }
  return null;
}

// POST /api/issues — open a new issue on a repo's forge (capture-extension
// delivery path). Coexists with handleIssues' GET on the same path.
async function handleIssueCreate({ req, parts, deps, token }: Ctx): Promise<Response | null> {
  if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "issues" || parts[2]) return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as {
    repo?: string;
    title?: string;
    body?: string;
  } | null;
  if (!body) return json({ error: "invalid json" }, 400);
  const dir = safeRepoDir(body.repo ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const repoErr = repositoryInputError(token, { repoPath: dir });
  if (repoErr) return repoErr;
  const { title, body: issueBody } = body;
  const inputErr = issueCreateInputError(title, issueBody);
  if (inputErr || typeof title !== "string" || typeof issueBody !== "string") {
    return json({ error: inputErr }, 400);
  }
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge || issueForgeGap(forge, "createIssue"))
    return json({ error: "issues unavailable for repo" }, 400);
  return createdIssueResponse(forge, { title: title.trim(), body: issueBody });
}

/** Create the issue and answer 201 `{number, url, slug}`, or 502 with the forge's message. */
async function createdIssueResponse(
  forge: GitForge,
  o: { title: string; body: string },
): Promise<Response> {
  try {
    const issue = await createIssueWithLabels(forge, o, (msg) => console.warn(`[issues] ${msg}`));
    return json({ ...issue, slug: forge.slug }, 201);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "issue create failed" }, 502);
  }
}

// POST /api/feedback/issues — file a bug or feature request into Shepherd's own repo (#4003),
// through the operator's forge auth and without a registered clone. The target is fixed; the
// content is secret-redacted (the repo is public) and stamped with the server version. A
// repo-restricted token never gets here: repositoryRequestError has no policy for this route.
async function handleShepherdIssueCreate({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "feedback") return null;
  if (parts[2] !== "issues" || parts[3]) return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { title?: unknown; body?: unknown } | null;
  if (!body) return json({ error: "invalid json" }, 400);
  const { title, body: issueBody } = body;
  const inputErr = issueCreateInputError(title, issueBody);
  if (inputErr || typeof title !== "string" || typeof issueBody !== "string") {
    return json({ error: inputErr }, 400);
  }
  const forge = deps.resolveShepherdForge?.() ?? null;
  if (!forge || issueForgeGap(forge, "createIssue"))
    return json({ error: "shepherd issue filing unavailable" }, 503);
  return createdIssueResponse(forge, {
    title: redactSecretText(title.trim()),
    body: `${redactSecretText(issueBody)}\n\n---\n- Shepherd: v${SHEPHERD_VERSION}`,
  });
}

/** A session on any known checkout of this forge repo still owns the claim. */
function issueHasSession(deps: AppDeps, dir: string, forge: GitForge, number: number): boolean {
  return deps.store.list({ activeOnly: true }).some((s) => {
    if (s.issueNumber !== number) return false;
    if (s.repoPath === dir) return true;
    const other = deps.resolveForge?.(s.repoPath);
    return (
      !!other &&
      other.kind === forge.kind &&
      !!forge.slug &&
      other.slug === forge.slug &&
      other.webUrl === forge.webUrl
    );
  });
}

/** Resolve and validate the mutation target before any forge read/write. */
async function issueDrainTarget({
  req,
  parts,
  url,
  deps,
  token,
}: Ctx): Promise<
  { dir: string; number: number; operation: IssueDrainOperation; forge: GitForge } | Response
> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const repoErr = repositoryInputError(token, { repoPath: dir });
  if (repoErr) return repoErr;
  const number = Number(parts[2]);
  if (!/^[1-9][0-9]*$/.test(parts[2] ?? "") || !Number.isSafeInteger(number))
    return json({ error: "invalid issue number" }, 400);
  const operation = parseIssueDrainOperation(await readJsonBody(req));
  if (!operation) return json({ error: "invalid drain operation or unexpected fields" }, 400);
  const forge = deps.resolveForge?.(dir);
  if (
    !forge?.getIssue ||
    !forge.removeIssueLabel ||
    (operation.operation !== "release" && !forge.addIssueLabel)
  )
    return json({ error: "issue label operations unavailable" }, 503);
  return { dir, number, operation, forge };
}

/** Refuse release unless both local ownership and the fresh PR query establish an orphan. */
async function issueDrainReleaseError(
  deps: AppDeps,
  dir: string,
  forge: GitForge,
  number: number,
): Promise<Response | null> {
  if (issueHasSession(deps, dir, forge, number))
    return json({ error: "issue still has a session" }, 409);
  // #3808: the claim of an integrated child is kept until its epic lands; releasing re-spawns it.
  const epicParent = deps.store.epicClaimHoldParent(dir, number);
  if (epicParent !== null)
    return json(
      { error: `issue is an integrated epic child held until epic #${epicParent} lands` },
      409,
    );
  if (!forge.hasOpenPrForIssue)
    return json({ error: "strict open PR verification unavailable" }, 503);
  if (await forge.hasOpenPrForIssue(number))
    return json({ error: "issue has an open linked PR" }, 409);
  if (issueHasSession(deps, dir, forge, number))
    return json({ error: "issue still has a session" }, 409);
  return null;
}

/** #4025: the issue-drain route's claim release, logged like every other claim path. */
function logIssueDrainRelease(dir: string, before: Issue, after: Issue): void {
  if (before.labels.includes(ACTIVE_LABEL) && !after.labels.includes(ACTIVE_LABEL))
    logClaim("release", dir, before.number, { via: "issue-drain" });
}

// POST /api/issues/:number/drain — the narrow, operator-only issue automation mutation.
async function handleIssueDrain(ctx: Ctx): Promise<Response | null> {
  const { req, parts, deps } = ctx;
  if (
    req.method !== "POST" ||
    parts[0] !== "api" ||
    parts[1] !== "issues" ||
    parts[3] !== "drain" ||
    parts[4]
  )
    return null;
  const target = await issueDrainTarget(ctx);
  if (target instanceof Response) return target;
  const { dir, number, operation, forge } = target;
  try {
    const issue = await forge.getIssue!(number);
    if (!issue) return json({ error: "issue not found or unreadable" }, 404);
    if (issue.state === "closed") return json({ error: "issue is closed" }, 409);
    if (issue.state !== "open") return json({ error: "issue state could not be verified" }, 502);
    const autoLabel = deps.store.getRepoConfig(dir).autoLabel;
    if (
      operation.operation !== "release" &&
      [ACTIVE_LABEL, PRIORITY_LABEL, LOW_PRIORITY_LABEL].includes(autoLabel)
    )
      return json({ error: "autoLabel conflicts with reserved claim or priority labels" }, 409);
    const releaseError =
      operation.operation === "release" && issue.labels.includes(ACTIVE_LABEL)
        ? await issueDrainReleaseError(deps, dir, forge, number)
        : null;
    if (releaseError) return releaseError;
    let updated: Awaited<ReturnType<typeof applyIssueDrainLabels>>;
    // A partial write is an error, but invalidation also runs for that partial change.
    try {
      updated = await applyIssueDrainLabels(forge, issue, autoLabel, operation);
      logIssueDrainRelease(dir, issue, updated);
    } finally {
      invalidateIssuePeek(dir, number);
      void deps.refreshBacklog?.(dir).catch(() => {}); // best-effort: the warm poller reconciles
    }
    if (deps.drain) kickDrain(deps.drain, "issue labels");
    return json({ ...operation, ...issueDrainState(updated, autoLabel) });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "issue drain operation failed" }, 502);
  }
}

/**
 * Collapse worktrees / multiple clones of the same repo: dedupe by forge identity
 * (kind + owner/repo slug) so each repo appears once, not once per directory.
 * Repos without a slug can't be matched, so each stays distinct (keyed by path).
 * For each group keep the most-recently-used directory; tie-break on shorter then
 * lexicographically smaller path, which favors the canonical checkout (e.g.
 * `epamano-shopify`) over a long-named worktree.
 */
function dedupeReposByForge<T extends { path: string; forge: GitForge }>(
  repos: T[],
  lastUsed: Record<string, number>,
): T[] {
  const key = (r: T) => (r.forge.slug ? `${r.forge.kind} ${r.forge.slug}` : `path ${r.path}`);
  const byRepo = new Map<string, T>();
  for (const r of repos) {
    const k = key(r);
    const cur = byRepo.get(k);
    if (!cur) {
      byRepo.set(k, r);
      continue;
    }
    const ru = lastUsed[r.path] ?? -1;
    const cu = lastUsed[cur.path] ?? -1;
    const better =
      ru !== cu
        ? ru > cu
        : r.path.length !== cur.path.length
          ? r.path.length < cur.path.length
          : r.path < cur.path;
    if (better) byRepo.set(k, r);
  }
  return [...byRepo.values()];
}

/** Every open PR's status in a snapshot, contributor PRs included. */
function snapshotStatuses(snap: OpenPrSnapshot | null | undefined): PrStatus[] {
  return snap ? [...snap.statuses.values(), ...(snap.foreign ?? [])] : [];
}

/** Stamp each backlog PR row with the repo's configured responsibility (#2299), so the merge
 *  confirmation can name whose turn it is without a second round-trip. Display-only: the merge
 *  endpoint re-derives the verdict itself and is the authority.
 *
 *  A repo with no `.shepherd/roles.json` returns the rows untouched — which is also the only case
 *  that avoids the `currentUser` call. Per-reviewer states ride the snapshot's PrStatus, matched by
 *  number (the rows themselves carry only the newest review), so a row without one simply reports
 *  no review block. */
async function annotatePrRoles(
  prs: PullRequest[],
  snap: OpenPrSnapshot | null,
  repoPath: string,
  forge: GitForge,
  deps: AppDeps,
): Promise<PullRequest[]> {
  const roles = (deps.readRoles ?? readRepoRoles)(repoPath);
  if (!roles.reviewer && !roles.merger) return prs;
  const me = (await forge.currentUser?.()) ?? null;
  const byNumber = new Map(snapshotStatuses(snap).map((st) => [st.number, st]));
  return prs.map((pr) => {
    const mergeGate = mergeResponsibility(
      evaluateMergeGate({
        roles,
        me,
        latestReview: pr.latestReview,
        reviewerStates: byNumber.get(pr.number)?.reviewerStates,
      }),
    );
    return mergeGate ? { ...pr, mergeGate } : pr;
  });
}

// GET /api/prs?repo= — open PRs for one repo (backlog PRs-tab detail pane).
async function handlePrsList({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "prs" || parts[2]) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge) return json({ slug: null, webUrl: null, prs: [] });
  promoteRepo(deps, dir); // the operator opened the repo's PRs tab (#2837)
  try {
    const snap = deps.openPrSnapshot ? await deps.openPrSnapshot.get(forge) : null;
    const prs = snap ? snap.prs : await forge.listPullRequests();
    return json({
      slug: forge.slug,
      webUrl: forge.webUrl ?? null,
      prs: await annotatePrRoles(prs, snap, dir, forge, deps),
    });
  } catch {
    // Keep a failed fetch distinct from a successful empty listing, as in the issues path.
    return json({
      slug: forge.slug,
      webUrl: forge.webUrl ?? null,
      prs: [],
      error: "fetch_failed",
    });
  }
}

/** Builds the uniform actions-endpoint payload; safe for all three branches. */
function actionsPayload(
  forge: GitForge | null,
  runs: WorkflowRun[],
  caps: { supportsActions: boolean; canRerun: boolean; canCancel: boolean },
) {
  return {
    slug: forge?.slug ?? null,
    webUrl: forge?.webUrl ?? null,
    kind: forge?.kind ?? null,
    runs,
    ...caps,
  };
}

// GET /api/actions?repo= — latest Actions run per workflow on the default branch
// (backlog Actions-tab detail pane). Alongside the runs it reports three capability
// flags (supportsActions / canRerun / canCancel) derived from which optional forge
// methods exist, so the UI can gate the empty-state and rerun/cancel buttons
// forge-agnostically rather than hardcoding `kind`. Forges without an Actions API
// (e.g. Gitea lacks rerun/cancel) report no runs / the relevant flag false.
async function handleActionsList({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "actions" || parts[2]) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  const caps = {
    supportsActions: Boolean(forge?.listWorkflowRuns),
    canRerun: Boolean(forge?.rerunWorkflowRun),
    canCancel: Boolean(forge?.cancelWorkflowRun),
  };
  if (!forge?.listWorkflowRuns) return json(actionsPayload(forge, [], caps));
  try {
    return json(actionsPayload(forge, await forge.listWorkflowRuns(), caps));
  } catch {
    // missing/un-authed CLI or network error → graceful empty (matches PRs path)
    return json(actionsPayload(forge, [], caps));
  }
}

// POST /api/actions/rerun — re-run a GitHub Actions run by repo + runId. When the
// run failed, `failedOnly` retries just the broken jobs; otherwise the whole run.
// GitHub only; other forges lack the method → 400 (the tab hides the button anyway).
async function handleActionsRerun({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "actions" || parts[2] !== "rerun")
    return null;
  const body = ((await readJsonBody(req)) ?? {}) as {
    repo?: string;
    runId?: number;
    failedOnly?: boolean;
  };
  const dir = safeRepoDir(body.repo ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (typeof body.runId !== "number") return json({ error: "runId required" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge?.rerunWorkflowRun) return json({ error: "no actions for repo" }, 400);
  try {
    await forge.rerunWorkflowRun(body.runId, { failedOnly: body.failedOnly ?? false });
    return json({ ok: true });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "rerun failed" }, 502);
  }
}

// POST /api/actions/retry-ci — one-click "Retry CI" for a ci-red hold. The hold carries only the
// PR number, so resolve the PR head's latest FAILED run here, then rerun its failed jobs. GitHub
// only. Expected outcomes return 200 with a typed reason (unsupported forge / no failed run); a
// genuine forge error is a 502 (the client throws on non-2xx and toasts generically).
async function handleActionsRetryCi({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (
    req.method !== "POST" ||
    parts[0] !== "api" ||
    parts[1] !== "actions" ||
    parts[2] !== "retry-ci"
  )
    return null;
  const body = ((await readJsonBody(req)) ?? {}) as { repo?: string; pr?: number };
  const dir = safeRepoDir(body.repo ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (typeof body.pr !== "number") return json({ error: "pr required" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge?.rerunWorkflowRun || !forge.latestFailedRunForPr)
    return json({ ok: false, reason: "unsupported" });
  try {
    const runId = await forge.latestFailedRunForPr(body.pr);
    if (runId == null) return json({ ok: false, reason: "no-run" });
    await forge.rerunWorkflowRun(runId, { failedOnly: true });
    return json({ ok: true });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "retry failed" }, 502);
  }
}

// POST /api/actions/cancel — cancel an in-progress GitHub Actions run by repo + runId.
async function handleActionsCancel({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (
    req.method !== "POST" ||
    parts[0] !== "api" ||
    parts[1] !== "actions" ||
    parts[2] !== "cancel"
  )
    return null;
  const body = ((await readJsonBody(req)) ?? {}) as { repo?: string; runId?: number };
  const dir = safeRepoDir(body.repo ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (typeof body.runId !== "number") return json({ error: "runId required" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge?.cancelWorkflowRun) return json({ error: "no actions for repo" }, 400);
  try {
    await forge.cancelWorkflowRun(body.runId);
    return json({ ok: true });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "cancel failed" }, 502);
  }
}

// GET /api/actions/history?repo=&workflowId=&limit= — prior runs of one workflow
// on the default branch (summary rows, jobs empty; lazy-loaded history). GitHub
// only; other forges lack the method → empty. limit defaults to 10, clamped 1..50.
async function handleActionsHistory({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (
    req.method !== "GET" ||
    parts[0] !== "api" ||
    parts[1] !== "actions" ||
    parts[2] !== "history"
  )
    return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const wfRaw = url.searchParams.get("workflowId");
  const workflowId = Number(wfRaw);
  if (!wfRaw || !Number.isFinite(workflowId)) return json({ error: "workflowId required" }, 400);
  const limit = Math.min(Math.max(1, Number(url.searchParams.get("limit")) || 10), 50);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge?.listWorkflowRunHistory) return json({ runs: [] });
  try {
    return json({ runs: await forge.listWorkflowRunHistory(workflowId, { limit }) });
  } catch {
    // missing/un-authed CLI or network error → graceful empty (matches list path)
    return json({ runs: [] });
  }
}

// GET /api/actions/run-jobs?repo=&runId= — per-job breakdown for a single run,
// lazy-loaded when a history row is expanded. GitHub only; others → empty.
async function handleActionsRunJobs({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (
    req.method !== "GET" ||
    parts[0] !== "api" ||
    parts[1] !== "actions" ||
    parts[2] !== "run-jobs"
  )
    return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const runRaw = url.searchParams.get("runId");
  const runId = Number(runRaw);
  if (!runRaw || !Number.isFinite(runId)) return json({ error: "runId required" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge?.listRunJobs) return json({ jobs: [] });
  try {
    return json({ jobs: await forge.listRunJobs(runId) });
  } catch {
    return json({ jobs: [] });
  }
}

/** One backlog PR's live status. Number-keyed, because a backlog row carries no session branch.
 *
 *  The repo's shared open-PR snapshot answers this for free on GitHub, but it cannot always:
 *  Gitea implements no `listOpenPrSnapshot` at all, and a snapshot can miss or predate the PR.
 *  That would otherwise leave the merge gate with no review data (failing closed on every merge)
 *  and no head to bind the confirmation to — so fall back to a direct read by number, which is one
 *  extra round-trip on an explicit operator action. A forge without that read is asked by the
 *  row's head branch, and its answer counts only when it is this PR.
 *
 *  Null only when the PR cannot be located or read at all; the gate treats that as "nothing
 *  known" and fails closed. */
async function manualMergePrStatus(
  forge: GitForge,
  number: number,
  deps: AppDeps,
): Promise<PrStatus | null> {
  // best-effort: a missing snapshot falls back to the direct reads below
  const snap = await deps.openPrSnapshot?.get(forge).catch(() => null);
  const known = snapshotStatuses(snap).find((status) => status.number === number);
  if (known) return known;
  const unreadable = (err: unknown): null => {
    console.warn(`[merge] PR #${number} status read failed:`, err);
    return null;
  };
  if (forge.prStatusByNumber) return await forge.prStatusByNumber(number).catch(unreadable);
  // best-effort: list failure ⇒ no head ⇒ null status ⇒ merge gate fails closed
  const rows = snap?.prs ?? (await forge.listPullRequests().catch(() => []));
  const head = rows.find((pr) => pr.number === number)?.headRefName;
  if (!head) return null;
  const status = await forge.prStatus(head).catch(unreadable);
  return status?.number === number ? status : null;
}

/** Resolve + validate a backlog merge request: repo, PR number, forge, and the operator's
 *  confirmation against the repo's roles (#2299). Returns the refusal to hand back, or the
 *  resolved handles the merge needs. */
async function resolveBacklogMerge(
  body: { repo?: string; number?: number; confirm?: unknown },
  deps: AppDeps,
): Promise<
  | { refusal: Response; ok?: undefined }
  | { ok: true; dir: string; forge: GitForge; number: number; confirm: MergeConfirm | null }
> {
  const dir = safeRepoDir(body.repo ?? "", config.repoRoot);
  if (!dir) return { refusal: json({ error: "invalid repo" }, 400) };
  if (typeof body.number !== "number") return { refusal: json({ error: "number required" }, 400) };
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge) return { refusal: json({ error: "no forge for repo" }, 400) };
  const confirm = parseMergeConfirm(body.confirm);
  // Same snapshot the PRs panel rendered the row from, so the operator's confirmation and this
  // check see one view of the PR. A miss (the snapshot moved on, or the fetch failed) leaves
  // every field unresolved, which fails closed rather than merging on no information.
  const status: Partial<PrStatus> = (await manualMergePrStatus(forge, body.number, deps)) ?? {};
  const dead = deadBaseRefusal(dir, status.baseRefName, deps);
  if (dead) return { refusal: dead };
  const refusal = mergeGateRefusal(
    dir,
    (await forge.currentUser?.()) ?? null,
    status,
    confirm,
    deps,
  );
  return refusal ? { refusal } : { ok: true, dir, forge, number: body.number, confirm };
}

// POST /api/prs/merge — merge a backlog PR by repo + number (no session involved).
async function handlePrMerge({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "prs" || parts[2] !== "merge")
    return null;
  const body = ((await readJsonBody(req)) ?? {}) as {
    repo?: string;
    number?: number;
    method?: MergeMethod;
    deleteBranch?: boolean;
    confirm?: unknown;
  };
  const badMethod = invalidMergeMethod(body.method);
  if (badMethod) return badMethod;
  const resolved = await resolveBacklogMerge(body, deps);
  if (!resolved.ok) return resolved.refusal;
  const { dir, forge, number, confirm } = resolved;
  try {
    await forge.merge(number, {
      method: body.method ?? forge.mergeMethod,
      deleteBranch: body.deleteBranch ?? true,
      // Operator-initiated: they clicked Merge on a PR whose stack is visible to them on the
      // host, so a stacked PR is landed (via merge-async) rather than refused (#2059).
      allowStacked: true,
      expectedHeadSha: confirm?.headSha ?? undefined,
    });
    // Evict the open-PR snapshot for this repo so the panel's silent refetch
    // (GET /api/prs, right after this 200) misses the cache and fetches fresh —
    // otherwise the still-TTL-fresh snapshot re-lists the just-merged PR. Sync,
    // before the response, so the refetch can't race a cache that still has it.
    deps.openPrSnapshot?.invalidate?.(forge);
    // Detached, best-effort: the merge already succeeded, so a refresh/broadcast
    // hiccup must not fail the response, and the GraphQL refetch must not delay the
    // "merged" feedback. Pushes the merged PR (and any auto-closed linked issue) out
    // of the backlog counters + headline now; the warm poller reconciles regardless.
    void deps.refreshBacklog?.(dir).catch(() => {}); // best-effort: the warm poller reconciles
    return json({ ok: true });
  } catch (e) {
    return (
      manualMergeFailure(e) ?? json({ error: e instanceof Error ? e.message : "merge failed" }, 502)
    );
  }
}

// POST /api/repos/pull — fast-forward the local default-branch checkout of a repo
// to its remote tip (e.g. after a PR merge), so the canonical clone doesn't drift.
// Resolves the default branch (validated client hint → local origin/HEAD → forge)
// then attempts a strict fail-closed fast-forward. 200 on success; 409 for the
// client-correctable fail-closed states (wrong_branch/dirty/diverged); 502 on a
// resolution/exec error.
async function handleRepoPull({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "repos" || parts[2] !== "pull")
    return null;
  const body = ((await readJsonBody(req)) ?? {}) as { repo?: string; branch?: string };
  const dir = safeRepoDir(body.repo ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  const branch = await resolveDefaultBranch(dir, {
    hint: body.branch,
    // best-effort: resolveDefaultBranch falls back to local git when the forge cannot answer
    forgeDefault: forge ? () => forge.defaultBranch().catch(() => null) : undefined,
  });
  if (!branch) return json({ ok: false, reason: "error" }, 502);
  const result = await fastForwardDefaultBranch(dir, branch);
  const status = result.ok ? 200 : result.reason === "error" ? 502 : 409;
  return json(result, status);
}

// Map a `gh repo sync` failure to a stable `syncfork_failed_*` code (mirrors the
// fork-create classifier). Diverged = the fork's default branch carries commits
// not on upstream, so gh refuses a non-fast-forward — client-correctable, hence 409.
function classifySyncForkError(e: unknown): { code: string; status: number } {
  const s = String(
    (e as { stderr?: string; message?: string }).stderr ?? (e as Error).message ?? "",
  ).toLowerCase();
  if (s.includes("command not found") || (e as { code?: string }).code === "ENOENT")
    return { code: "syncfork_failed_gh_missing", status: 502 };
  if (
    s.includes("not logged") ||
    s.includes("gh auth login") ||
    s.includes("authentication") ||
    s.includes("403")
  )
    return { code: "syncfork_failed_auth", status: 502 };
  if (s.includes("diverg") || s.includes("fast forward") || s.includes("fast-forward"))
    return { code: "syncfork_failed_diverged", status: 409 };
  return { code: "syncfork_failed_generic", status: 502 };
}

// POST /api/repos/sync-fork — bring a fork current with its upstream. Runs
// `gh repo sync` on the host (updates the fork's default branch from upstream),
// then fast-forwards the local default-branch checkout so the canonical clone
// matches. Fork repos only: a non-fork forge (no `syncFork`) 400s and the UI never
// offers the action. 200 on success; 4xx/502 with a `syncfork_failed_*` code on failure.
async function handleSyncFork({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (
    req.method !== "POST" ||
    parts[0] !== "api" ||
    parts[1] !== "repos" ||
    parts[2] !== "sync-fork"
  )
    return null;
  const body = ((await readJsonBody(req)) ?? {}) as { repo?: string };
  const dir = safeRepoDir(body.repo ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge?.syncFork || !forge.isFork) return json({ error: "syncfork_failed_not_fork" }, 400);
  try {
    await forge.syncFork();
  } catch (e) {
    const { code, status } = classifySyncForkError(e);
    return json({ error: code }, status);
  }
  // Best-effort: fast-forward the local default-branch checkout to the freshly
  // synced fork tip. A fail-closed FF state (dirty/diverged local tree) is NOT a
  // sync failure — the remote fork is already current — so we still report ok.
  const branch = await resolveDefaultBranch(dir, {
    forgeDefault: () => forge.defaultBranch().catch(() => null), // best-effort: local git fallback
  });
  // best-effort: the remote fork is already current, so a local sync failure still reports ok
  if (branch) await fastForwardDefaultBranch(dir, branch).catch(() => undefined);
  return json({ ok: true, branch: branch ?? undefined });
}

// POST /api/prs/dependabot-rebase — post the opt-in "@dependabot rebase" command on
// a stuck Dependabot PR by repo + number. The body is fixed server-side. GitHub
// only (forge must expose `comment`); other forges 400 and the UI never offers it.
async function handleDependabotRebase({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (
    req.method !== "POST" ||
    parts[0] !== "api" ||
    parts[1] !== "prs" ||
    parts[2] !== "dependabot-rebase"
  )
    return null;
  const body = ((await readJsonBody(req)) ?? {}) as { repo?: string; number?: number };
  const dir = safeRepoDir(body.repo ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (typeof body.number !== "number") return json({ error: "number required" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge?.comment) return json({ error: "no comment support" }, 400);
  try {
    await forge.comment(body.number, DEPENDABOT_REBASE_COMMAND);
    return json({ ok: true });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "comment failed" }, 502);
  }
}

// POST /api/prs/dependabot-command — post a Dependabot recreate / ignore-version command on a PR
// by repo + number. The comment is built server-side from the closed command list and a validated
// dependency name. GitHub only, like the rebase above.
async function handleDependabotCommand({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (
    req.method !== "POST" ||
    parts[0] !== "api" ||
    parts[1] !== "prs" ||
    parts[2] !== "dependabot-command"
  )
    return null;
  const body = ((await readJsonBody(req)) ?? {}) as {
    repo?: string;
    number?: number;
    command?: unknown;
    dependency?: unknown;
  };
  const dir = safeRepoDir(body.repo ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (typeof body.number !== "number") return json({ error: "number required" }, 400);
  const text = dependabotCommandText(body.command, body.dependency);
  if (!text) return json({ error: "invalid command" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge?.comment) return json({ error: "no comment support" }, 400);
  try {
    await forge.comment(body.number, text);
    return json({ ok: true });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "comment failed" }, 502);
  }
}

/** Per-repo row in the backlog overview. */
export interface BacklogProject {
  path: string;
  display: string;
  slug: string | null;
  kind: string;
  lastUsedAt: number | null;
  /** Agents run on this repo in the last {@link RECENT_WINDOW_DAYS} days — same
   *  metric the New Task repo picker pins its "recently worked on" group by. */
  recentAgentCount: number | null;
  openIssues: number | null;
  openPRs: number | null;
  /** Open-PR breakdown by kind for the repo-list row; null for non-GitHub forges. */
  prKinds: { release: number; dependabot: number; regular: number } | null;
  /** Workflows defined under .github/workflows; null for non-GitHub forges. */
  workflows: number | null;
  /** Default-branch CI rollup state for the Actions tab marker; null = unknown / non-GitHub. */
  ciStatus: "success" | "failure" | "pending" | null;
  /** Hidden from the repos panel (list-only declutter). The client filters on this. */
  hidden: boolean;
  /** Operator-pinned to the top of the repos panel (list-only ordering). */
  pinned: boolean;
  /** Local `origin/HEAD` branch name (no forge call); null when unset or unreadable. */
  defaultBranch: string | null;
  /** Repo mark image: the GitHub owner's avatar; null for other forges. */
  faviconUrl: string | null;
  /** Auto-merge holds this repo's PRs for lack of PR CI (#3305) — flagged on the repo's chip,
   *  tile and Automation tab until the operator adds CI or turns on "Merge without CI". */
  noPrCiHold: boolean;
  /** Background GitHub reads cover this repo (#2837); a cold repo shows last-known counts. */
  warm: boolean;
  /** When the shown counts were fetched; null when none are cached (or no forge). */
  countsAt: number | null;
}
export interface BacklogPayload {
  pinnedPath: string | null;
  projects: BacklogProject[];
  totals: { openIssues: number; openPRs: number };
}

/** The owner's avatar for a GitHub `owner/repo` slug — derived, so it costs no API call
 *  and survives a failed counts fetch. 40px = the 20px repo mark at 2x. */
function githubOwnerAvatarUrl(slug: string | null): string | null {
  const owner = slug?.split("/")[0];
  return owner ? `https://github.com/${encodeURIComponent(owner)}.png?size=40` : null;
}

/** What an empty/unconfigured backlog looks like — also the no-forge fast path. */
const EMPTY_BACKLOG: BacklogPayload = {
  pinnedPath: null,
  projects: [],
  totals: { openIssues: 0, openPRs: 0 },
};

/** Inputs for {@link buildBacklogPayload} — kept narrow so both the request path
 *  (AppDeps) and the background poller (index.ts locals) can supply them. */
export interface BacklogPayloadInputs {
  counts: (repoDir: string) => Promise<RepoCounts>;
  resolveForge: (repoDir: string) => GitForge | null;
  lastUsedByRepo: () => Record<string, number>;
  /** repoPath → agents run since `since` (ms epoch) — store.recentSessionCountsByRepo. */
  recentCountsByRepo: (since: number) => Record<string, number>;
  /** repoPaths flagged hidden from the repos panel — store.hiddenRepoPaths(). */
  hiddenRepoPaths: () => Set<string>;
  /** repoPaths pinned to the top of the repos panel — store.pinnedRepoPaths(). */
  pinnedRepoPaths: () => Set<string>;
  /** A repo's persisted config by its realpath — store.getRepoConfig. */
  repoConfig: (repoDir: string) => Pick<RepoConfig, "repoMode" | "mergeWithoutCi">;
  repoRoot: string;
  /** Warm repo gate (#2837); absent ⇒ every repo is warm. */
  isWarm?: (repoDir: string) => boolean;
  /** When a repo's cached counts were fetched (CountsService.peekAt); absent ⇒ null. */
  countsAt?: (repoDir: string) => number | null;
}

/** The repos the operator sees as one each: clones and worktrees of a forge repo collapsed, repos
 *  without a forge kept. Shared by the backlog payload and the Readiness overview. */
function dedupeRepos<T extends { path: string }>(
  repos: T[],
  resolveForge: (repoDir: string) => GitForge | null,
  lastUsed: Record<string, number>,
): (T & { forge: GitForge | null })[] {
  const resolved = repos.map((r) => ({ ...r, forge: resolveForge(r.path) }));

  // Forge-backed repos (incl. lightweight repos, which resolve to a LocalForge):
  // collapse worktrees/clones of the same repo so each appears once (see helper).
  const forgeRepos = dedupeReposByForge(
    resolved.filter((r): r is typeof r & { forge: GitForge } => r.forge !== null),
    lastUsed,
  );

  // Forge-less repos (no detectable remote, still in forge mode) are kept too, so
  // their per-repo settings stay reachable in the Backlog drill-down without
  // launching a task. They carry no slug to collapse by, so dedupe by path
  // (listRepos paths are already unique — the Map is belt-and-suspenders).
  const localRepos = [
    ...new Map(resolved.filter((r) => r.forge === null).map((r) => [r.path, r])).values(),
  ];

  return [...forgeRepos, ...localRepos];
}

/**
 * Build the backlog overview payload: every repo under `repoRoot`, deduped by
 * forge slug (forge-backed) or path (forge-less), with open issue/PR counts, a
 * pinned project, and totals. Forge-less repos (no detectable remote) and
 * lightweight repos (LocalForge) appear with `kind:"local"`, null slug, and
 * empty counts so their per-repo settings stay reachable without launching a
 * task. Shared by GET /api/backlog and the poller's `backlog:update` broadcast
 * so both emit byte-identical snapshots.
 */
export async function buildBacklogPayload(inputs: BacklogPayloadInputs): Promise<BacklogPayload> {
  const repos = listRepos(inputs.repoRoot);
  const lastUsed = inputs.lastUsedByRepo();
  // Same window the repo picker's "recently worked on" group is computed over,
  // so the backlog's recent-repos group ranks by identical criteria.
  const recentCounts = inputs.recentCountsByRepo(
    Date.now() - RECENT_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  );
  // repo_config keys are safeRepoDir/realpath-resolved, but listRepos enumerates the
  // raw join(repoRoot, name) path that each project's `r.path` carries. Under a
  // symlinked repoRoot/repo those diverge, so reconcile the hidden set back into
  // listRepos' raw space — else a persisted hide wouldn't match its project and would
  // silently reappear on reload. Reuses the `repos` enumeration above so the realpath
  // map is built once (not re-readdir'd per hidden repo).
  const hiddenSet = reconcileRealPathsToRaw(inputs.hiddenRepoPaths(), repos);
  // Pins live in the same realpath key space — same reconcile.
  const pinnedSet = reconcileRealPathsToRaw(inputs.pinnedRepoPaths(), repos);

  const uniqueRepos = dedupeRepos(repos, inputs.resolveForge, lastUsed);

  // Fetch counts + local default branch for the deduped repos in parallel. The branch
  // read is local git only (origin/HEAD, no forge call); any failure degrades to null.
  const [countsArr, defaultBranches] = await Promise.all([
    Promise.all(uniqueRepos.map((r) => inputs.counts(r.path))),
    // best-effort: a repo whose default branch cannot be resolved shows without one
    Promise.all(uniqueRepos.map((r) => resolveDefaultBranch(r.path, {}).catch(() => null))),
  ]);

  const projects: BacklogProject[] = uniqueRepos.map((r, i) => {
    const counts = countsArr[i]!;
    return {
      path: r.path,
      display: r.display,
      slug: r.forge?.slug ?? null,
      kind: r.forge?.kind ?? "local",
      lastUsedAt: lastUsed[r.path] ?? null,
      recentAgentCount: recentCounts[r.path] ?? null,
      openIssues: counts.openIssues,
      openPRs: counts.openPRs,
      prKinds: counts.prKinds,
      // GitHub-only: the Actions panel is github-gated, so other forges get null
      // (plain "Actions" label) rather than a count that has no panel behind it.
      workflows: r.forge?.kind === "github" ? countDefinedWorkflows(r.path) : null,
      ciStatus: counts.ciStatus,
      hidden: hiddenSet.has(r.path),
      pinned: pinnedSet.has(r.path),
      defaultBranch: defaultBranches[i] ?? null,
      faviconUrl: r.forge?.kind === "github" ? githubOwnerAvatarUrl(r.forge.slug) : null,
      // repo_config is realpath-keyed (see the hidden/pinned reconcile above).
      noPrCiHold: noPrCiHold(
        inputs.repoConfig(safeRepoDir(r.path, inputs.repoRoot) ?? r.path),
        r.forge?.kind,
        r.path,
      ),
      warm: inputs.isWarm?.(r.path) ?? true,
      countsAt: r.forge ? (inputs.countsAt?.(r.path) ?? null) : null,
    };
  });

  // Sort: descending openIssues (null → -1), tie-break path ascending
  projects.sort((a, b) => {
    const ai = a.openIssues ?? -1;
    const bi = b.openIssues ?? -1;
    if (bi !== ai) return bi - ai;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  // Pin: project with max lastUsedAt; tie-break lowest path; if none have lastUsedAt → first after sort
  let pinnedPath: string | null = null;
  if (projects.length > 0) {
    const withUsed = projects.filter((p) => p.lastUsedAt !== null);
    if (withUsed.length > 0) {
      const pinned = withUsed.reduce((best, cur) => {
        if (cur.lastUsedAt! > best.lastUsedAt!) return cur;
        if (cur.lastUsedAt! === best.lastUsedAt! && cur.path < best.path) return cur;
        return best;
      });
      pinnedPath = pinned.path;
    } else {
      pinnedPath = projects[0]!.path;
    }
  }

  // Totals: sum non-null values
  let totalIssues = 0;
  let totalPRs = 0;
  for (const p of projects) {
    if (p.openIssues !== null) totalIssues += p.openIssues;
    if (p.openPRs !== null) totalPRs += p.openPRs;
  }

  return { pinnedPath, projects, totals: { openIssues: totalIssues, openPRs: totalPRs } };
}

// POST /api/shape — run the New Task "shape this" round (issue #2158): a transient agent reads the
// operator's rough prompt plus the repo and returns a draft brief + clarifying questions. No session,
// worktree, or branch is created — the round runs BEFORE anything is spawned on the task.
// 200 {draft, block} on success; 422 {error} on an analysis failure; 503 when unwired.
/** Validate the shape request body, or null when malformed. `model` is optional: a null/absent one
 *  means "inherit the spawn default" — the New Task picker's "default" option is mapped to null
 *  client-side, exactly as the session-spawn path does. An empty string is malformed, not a
 *  default. */
function parseShapeBody(
  body: Record<string, unknown> | null,
): { prompt: string; provider: AgentProvider; model: string | null } | null {
  const { prompt, provider } = body ?? {};
  const model = body?.model ?? null;
  if (typeof prompt !== "string") return null;
  if (provider !== "claude" && provider !== "codex") return null;
  if (model !== null && (typeof model !== "string" || !model)) return null;
  return { prompt, provider, model };
}

async function handleShape({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "POST" && parts[0] === "api" && parts[1] === "shape" && !parts[2]))
    return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as Record<string, unknown> | null;
  const input = parseShapeBody(body);
  if (!input) {
    return json(
      { error: "body must be {repoPath, prompt, provider: 'claude'|'codex', model?: string}" },
      400,
    );
  }
  // The repo is handed to the agent as `--add-dir`, so it must be a real directory under the
  // configured root — never a caller-supplied path we grant an agent access to unchecked.
  const dir = safeRepoDir(typeof body?.repoPath === "string" ? body.repoPath : "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (!deps.shapeTask) return json({ error: "unavailable" }, 503);
  const result = await deps.shapeTask(dir, input.prompt, input.provider, input.model);
  return "error" in result ? json({ error: result.error }, 422) : json(result);
}

// POST /api/shape/hint — the passive New Task coaching hint (#4177). Contract operation: shapeHint.
// 200 {hint: "prescribing" | null}: null whenever the judge is unarmed, refuses, fails, or the prompt
// is too short to judge — the hint is optional coaching, never an error the card has to show.
async function handleShapeHint({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "POST" &&
    parts[0] === "api" &&
    parts[1] === "shape" &&
    parts[2] === "hint" &&
    !parts[3]
  ))
    return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as Record<string, unknown> | null;
  const prompt = body?.prompt;
  if (typeof prompt !== "string") return json({ error: "body must be {prompt: string}" }, 400);
  if (!deps.promptHint || prompt.trim().length < HINT_MIN_CHARS) return json({ hint: null });
  return json({ hint: await deps.promptHint(prompt) });
}

// POST /api/shape/brief — compose the intent-shaped brief from a round the operator answered.
// Pure: no spawn, no state. Answers are resolved fail-closed against the round's own questions
// (the plan gate's resolver), so an answer that matches no question is dropped rather than trusted.
async function handleShapeBrief({ req, parts }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "POST" &&
    parts[0] === "api" &&
    parts[1] === "shape" &&
    parts[2] === "brief"
  ))
    return null;
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as Record<string, unknown> | null;
  const block = body?.block as { questions?: unknown } | undefined;
  const round = normalizeRound({ draft: body?.draft, questions: block?.questions });
  if (!round) return json({ error: "invalid round" }, 400);
  const answers = Array.isArray(body?.answers) ? (body.answers as RawAnswer[]) : [];
  const resolved = resolvePlanAnswers([round.block], answers);
  return json({ brief: composeTaskBrief(round.draft, round.block.questions, resolved) });
}

/** Runs `fn` over the repo's freshly fetched remote default branch (`readiness-source.ts`). */
async function withScanSource<T>(
  dir: string,
  deps: Ctx["deps"],
  fn: (files: RepoFiles, source: ScanSource) => Promise<T>,
): Promise<T> {
  const source = await resolveScanSource(dir, deps.resolveForge?.(dir) ?? null);
  return withSourceFiles(dir, source, (files) => fn(files, source));
}

// AI-readiness scorecard for one repo (Backlog "Readiness" mode). Deterministic
// guardrail scan only — never executes the target repo's code. `source` says what was scored.
async function handleReadiness({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "readiness" || parts[2])
    return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  try {
    return json(
      await withScanSource(dir, deps, async (files, source) => ({
        ...(await analyzeReadiness(dir, deps.store.getRepoConfig(dir), files)),
        source,
      })),
    );
  } catch (e) {
    console.error("[readiness] scan failed:", e);
    return json({ error: "scan_failed" }, 500);
  }
}

// Readiness → greenfield profile (#3107). GET /api/readiness/greenfield?repo= re-scans now (tab open)
// and returns the checklist; 503 when the service isn't wired.
async function handleReadinessGreenfield({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "readiness") return null;
  if (parts[2] !== "greenfield" || parts[3]) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (!deps.greenfield) return json({ error: "greenfield unavailable" }, 503);
  try {
    return json(await deps.greenfield.refresh(dir));
  } catch (e) {
    console.error("[greenfield] scan failed:", e);
    return json({ error: "scan_failed" }, 500);
  }
}

// Readiness → repo-defined agent config (#4596). GET /api/readiness/agent-config?repo= lists the
// hooks, allow rules, sandbox overrides and MCP servers the repo configures for agents, plus the
// tier its sessions run under. Read-only scan; nothing in the files is executed.
async function handleReadinessAgentConfig({
  req,
  parts,
  url,
  deps,
}: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "readiness") return null;
  if (parts[2] !== "agent-config" || parts[3]) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const setting = deps.store.getRepoConfig(dir).sandboxProfile;
  const tier = resolveProfile(undefined, setting, cachedDefaultSandboxProfile);
  return json({ tier, files: await scanRepoAgentConfig(dir) });
}

// Readiness → "Harden for unattended" (#4597). GET /api/readiness/harden?repo= composes the
// hardening directive (table over the eight points + top risks) from the Readiness detectors.
async function handleReadinessHarden({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "readiness") return null;
  if (parts[2] !== "harden" || parts[3]) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  try {
    const prompt = await withScanSource(dir, deps, (files) =>
      hardenPrompt(dir, deps.store.getRepoConfig(dir), forge, cachedDefaultSandboxProfile, files),
    );
    return json({ prompt });
  } catch (e) {
    console.error("[harden] compose failed:", e);
    return json({ error: "harden_failed" }, 500);
  }
}

// Readiness → Forge settings (#3106). GET /api/readiness/forge?repo= lists the host-setting checks;
// POST /api/readiness/forge/apply?repo= {check} fixes one through the forge API and re-checks.
async function handleReadinessForge({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "readiness" || parts[2] !== "forge" || parts[4])
    return null;
  const apply = parts[3] === "apply";
  if ((parts[3] && !apply) || req.method !== (apply ? "POST" : "GET")) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  const autoLabel = deps.store.getRepoConfig(dir).autoLabel;
  if (!apply) return forgeRoute("read", () => forgeReadiness(dir, forge, autoLabel));
  const body = (await readJsonBody(req)) as { check?: unknown } | null;
  const check = body?.check;
  if (!isForgeCheckId(check)) return json({ error: "invalid check" }, 400);
  return forgeRoute("apply", () => applyForgeCheck(dir, forge, autoLabel, check));
}

// Readiness → Framework majors (#3113). GET /api/readiness/drift?repo= compares the pinned-stack
// packages the repo declares with the registries; POST /api/readiness/drift/story?repo= files the
// upgrade story (or returns the open one).
async function handleReadinessDrift({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  const route = driftRoute(req.method, parts);
  if (!route) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const story = route === "story";
  try {
    return json(
      await withScanSource<unknown>(dir, deps, (files, source) => {
        if (!story) return frameworkDrift(dir, driftDeps(dir, deps), files);
        // It could ask for upgrades that are already merged.
        if (isStaleSource(source)) throw new Error("the remote default branch could not be read");
        return createUpgradeStory(dir, driftDeps(dir, deps), files);
      }),
    );
  } catch (e) {
    if (e instanceof UpgradeStoryNotApplicableError) return json({ error: e.message }, 409);
    // Generic body — raw gh/stack text never reaches the client.
    console.error(`[readiness-drift] ${route} failed:`, e);
    return json({ error: `${route}_failed` }, 502);
  }
}

/** `read` for GET /api/readiness/drift, `story` for POST …/drift/story, else null. */
function driftRoute(method: string, parts: string[]): "read" | "story" | null {
  if (parts[0] !== "api" || parts[1] !== "readiness" || parts[2] !== "drift" || parts[4])
    return null;
  if (!parts[3]) return method === "GET" ? "read" : null;
  return parts[3] === "story" && method === "POST" ? "story" : null;
}

function driftDeps(dir: string, deps: Ctx["deps"]): DriftDeps {
  const epicRun = deps.store.getEpicRun(dir);
  return {
    resolver: deps.houseStackResolver ?? sharedHouseStackResolver,
    forge: deps.resolveForge?.(dir) ?? null,
    houseStack: storedHouseStack(deps.store.getSetting(HOUSE_STACK_SETTING)),
    autoLabel: deps.store.getRepoConfig(dir).autoLabel,
    runningEpic: epicRun?.status === "running" ? epicRun.parentIssueNumber : null,
  };
}

/** Run a Forge-settings read/apply; map failures to generic bodies — raw gh/stack text never
 *  reaches the client (CodeQL js/stack-trace-exposure). */
async function forgeRoute(op: "read" | "apply", fn: () => Promise<unknown>): Promise<Response> {
  try {
    return json(await fn());
  } catch (e) {
    if (e instanceof ForgeCheckNotApplicableError) return json({ error: "not_applicable" }, 409);
    console.error(`[readiness-forge] ${op} failed:`, e);
    return json({ error: `${op}_failed` }, 502);
  }
}

/** Most repos one filing request may name. */
const MAX_READINESS_REPOS = 200;

// Readiness overview. GET /api/readiness/overview scores every visible repo; GET …/overview/issues
// reads which readiness issues are open; POST …/overview/issues {repos, check?} files one per repo.
async function handleReadinessOverview({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "readiness" || parts[2] !== "overview" || parts[4])
    return null;
  if (parts[3] && parts[3] !== "issues") return null;
  if (req.method === "POST" && parts[3]) return fileReadinessRoute(req, deps);
  if (req.method !== "GET") return null;
  try {
    const repos = overviewRepos(deps);
    return parts[3]
      ? json({ repos: await openReadinessIssues(repos, overviewDeps(deps)) })
      : json(await readinessOverview(repos, overviewDeps(deps)));
  } catch (e) {
    console.error("[readiness-overview] read failed:", e);
    return json({ error: "read_failed" }, 500);
  }
}

/** The All-repos set: hidden repos left out, clones of one forge repo collapsed. */
function overviewRepos(deps: Ctx["deps"]): OverviewRepoInput[] {
  const repos = listRepos(config.repoRoot);
  const hidden = reconcileRealPathsToRaw(deps.store.hiddenRepoPaths(), repos);
  const resolveForge = (p: string) => deps.resolveForge?.(p) ?? null;
  return dedupeRepos(repos, resolveForge, deps.store.lastUsedByRepo())
    .filter((r) => !hidden.has(r.path))
    .map((r) => ({ path: r.path, name: r.name, dir: r.realPath }));
}

function overviewDeps(deps: Ctx["deps"]): OverviewDeps {
  return {
    version: SHEPHERD_VERSION,
    repoConfig: (dir) => deps.store.getRepoConfig(dir),
    resolveForge: (dir) => deps.resolveForge?.(dir) ?? null,
  };
}

async function fileReadinessRoute(req: Request, deps: Ctx["deps"]): Promise<Response> {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const body = (await readJsonBody(req)) as { repos?: unknown; check?: unknown } | null;
  const check = body?.check ?? null;
  if (check !== null && (!isGuardrailId(check) || isOperatorOnly(check)))
    return json({ error: "invalid check" }, 400);
  const paths: unknown[] = Array.isArray(body?.repos) ? [...new Set(body.repos)] : [];
  if (!paths.length || paths.length > MAX_READINESS_REPOS)
    return json({ error: `repos must name 1-${MAX_READINESS_REPOS} repos` }, 400);
  const repos: OverviewRepoInput[] = [];
  for (const path of paths) {
    const dir = typeof path === "string" ? safeRepoDir(path, config.repoRoot) : null;
    if (!dir) return json({ error: "invalid repo" }, 400);
    repos.push({ path: path as string, name: basename(dir), dir });
  }
  return json({ results: await fileReadinessIssues(repos, check, overviewDeps(deps)) });
}

// POST /api/adopt-gitignore?repo= — open a PR adding the managed .shepherd-* ignore
// block to the repo's committed .gitignore.
async function handleAdoptGitignore({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "adopt-gitignore" || parts[2]) return null;
  if (req.method !== "POST") return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (!deps.gitignoreAdopter) return json({ error: "adopt unavailable" }, 503);
  const res = await deps.gitignoreAdopter.adopt(dir);
  if (res.ok) {
    return res.status === "applied"
      ? json({ status: "applied", prUrl: res.url })
      : json({ status: "already" });
  }
  // Expected non-error outcomes (no-forge / no-access): a 200 status the UI maps
  // to an info toast, not a retryable error.
  if ("reason" in res) return json({ status: res.reason });
  return json({ error: res.error }, res.status);
}

async function handleBacklog({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "backlog" || parts[2]) return null;
  if (!deps.backlog) return json(EMPTY_BACKLOG);
  const backlog = deps.backlog;
  return json(
    await buildBacklogPayload({
      counts: (p) => backlog.counts(p),
      resolveForge: (p) => deps.resolveForge?.(p) ?? null,
      lastUsedByRepo: () => deps.store.lastUsedByRepo(),
      recentCountsByRepo: (since) => deps.store.recentSessionCountsByRepo(since),
      hiddenRepoPaths: () => deps.store.hiddenRepoPaths(),
      pinnedRepoPaths: () => deps.store.pinnedRepoPaths(),
      repoConfig: (p) => deps.store.getRepoConfig(p),
      repoRoot: config.repoRoot,
      isWarm: deps.warmth ? (p) => deps.warmth!.isWarmPath(p) : undefined,
      countsAt: backlog.peekAt ? (p) => backlog.peekAt!(p) : undefined,
    }),
  );
}

function todoRead(repoParam: string): Response {
  const r = readTodo(repoParam, config.repoRoot);
  if (!r.ok) return json({ error: "invalid repo path" }, 400);
  return json(r);
}

async function todoWrite(repoParam: string, req: Request): Promise<Response> {
  const body = await readJsonBody(req);
  if (
    body === null ||
    typeof body !== "object" ||
    typeof (body as { content?: unknown }).content !== "string"
  ) {
    return json({ error: "body must be {content: string}" }, 400);
  }
  const ok = writeTodo(repoParam, config.repoRoot, (body as { content: string }).content);
  if (!ok) return json({ error: "invalid repo path or content too large" }, 400);
  return json({ ok: true });
}

// ── installed slash commands: skills + command files for the New Task picker ──
function handleCommands({ req, parts, url }: Ctx): Response | null {
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "commands" && !parts[2]) {
    // invalid/absent repo → null dir → user-scope commands only (still useful)
    const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
    const provider = url.searchParams.get("provider") ?? "claude";
    if (provider === "claude" || provider === "codex")
      return json({
        commands: listCommands(dir, join(homedir(), ".claude"), {
          provider,
          userHome: homedir(),
          codexHome: codexHome(),
        }),
      });
    return json({ error: "invalid provider" }, 400);
  }
  return null;
}

async function handleTodo({ req, parts, url }: Ctx): Promise<Response | null> {
  if (parts[0] === "api" && parts[1] === "todo" && !parts[2]) {
    const repoParam = url.searchParams.get("repo") ?? "";
    if (req.method === "GET") return todoRead(repoParam);
    if (req.method === "PUT") return todoWrite(repoParam, req);
  }
  return null;
}

// ── reachability probe: lets the Capture extension verify connection (auth +
// origin-allowlist) before first capture. Pure no-op — rides the global
// checkAuth→checkOrigin guards, so a bad token 401s and a disallowed origin
// 403s exactly as a real capture POST would; only 200s when both pass. MUST be
// POST: checkOrigin skips GET/HEAD, so a GET ping couldn't reproduce the 403.
function handlePing({ req, parts }: Ctx): Response | null {
  if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "ping" || parts[2]) return null;
  return json({ ok: true });
}

/** POST /api/plugins/manage/install — validate + clone. Body errors → 400. */
async function pluginInstall(
  req: Request,
  pluginsDir: string,
  loadedIds: Set<string>,
): Promise<Response> {
  let body: { url?: unknown };
  try {
    body = (await req.json()) as { url?: unknown };
  } catch {
    return json({ error: "invalid_body" }, 400);
  }
  const url = typeof body.url === "string" ? body.url.trim() : "";
  if (!url) return json({ error: "url_required" }, 400);
  const result = await installPlugin(pluginsDir, url, loadedIds);
  return result.ok ? json({ plugin: result.plugin }) : json({ error: result.error }, 400);
}

/** DELETE /api/plugins/manage/installed/<folder> — remove a plugin folder. */
async function pluginUninstall(pluginsDir: string, folder: string): Promise<Response> {
  const result = await uninstallPlugin(pluginsDir, decodeURIComponent(folder));
  if (result.ok) return json({ ok: true });
  return json({ error: result.error }, result.error === "not_found" ? 404 : 400);
}

/** POST /api/plugins/manage/activate — load an installed folder in-process (no restart).
 *  Returns the resulting `PluginInfo` (health `ok` OR `errored` + lastError) so the UI can
 *  reflect a failed register()/deps activation instead of falsely claiming the plugin is live. */
async function pluginActivate(req: Request, registry: PluginRegistry): Promise<Response> {
  let body: { folder?: unknown };
  try {
    body = (await req.json()) as { folder?: unknown };
  } catch {
    return json({ error: "invalid_body" }, 400);
  }
  const folder = typeof body.folder === "string" ? body.folder.trim() : "";
  if (!folder) return json({ error: "folder_required" }, 400);
  const result = await registry.activateOne(folder);
  return result.ok ? json({ plugin: result.plugin }) : json({ error: result.error }, 400);
}

/** Changing which plugin code runs in-process — install, activate, uninstall, update check/apply
 *  — is operator-only, like token management (#3338): a paired device's `full` bearer may read
 *  the plugin lists but not change them. Registered ahead of both plugin handlers. */
function requireOperatorForPluginChanges({ req, parts }: Ctx): Response | null {
  if (req.method !== "POST" && req.method !== "DELETE") return null;
  const managed =
    parts[0] === "api" &&
    ((parts[1] === "plugins" && parts[2] === "manage") || parts[1] === "plugin-update");
  return managed ? requireOperatorSession(req) : null;
}

/** Plugin MANAGEMENT routes (install-from-URL / uninstall / on-disk scan) — the
 *  Settings → Plugins manager. Reserved segment `manage` under `/api/plugins`, matched
 *  BEFORE `handlePluginRoutes` (registered ahead of it) so it can never be shadowed by, nor
 *  shadow, a plugin's own `/api/plugins/<id>/*` routes. `manage` is a reserved plugin id
 *  (install rejects it). All behind operator auth + the CSRF origin check (both run before
 *  ROUTE_HANDLERS). Falls through (null) when `pluginsDir` isn't wired (tests).
 *  - `GET    /api/plugins/manage/installed`          → `{ installed: InstalledPlugin[] }`
 *  - `POST   /api/plugins/manage/install`  `{ url }` → `{ plugin }` | 400 `{ error }`
 *  - `POST   /api/plugins/manage/activate` `{ folder }` → `{ plugin }` | 400/409 `{ error }`
 *  - `DELETE /api/plugins/manage/installed/<folder>` → `{ ok:true }` | 400/404 `{ error }` */
async function handlePluginManagement({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "plugins" || parts[2] !== "manage") return null;
  const pluginsDir = deps.pluginsDir;
  if (!pluginsDir) return null;
  // Loaded ids for cross-referencing / collision checks; null-registry-safe (fresh clone).
  const loadedIds = new Set((deps.pluginRegistry?.list() ?? []).map((p) => p.id));
  const [seg, folder] = [parts[3], parts[4]];

  if (seg === "installed" && !folder && req.method === "GET") {
    return json({ installed: await scanInstalled(pluginsDir, loadedIds) });
  }
  if (seg === "install" && !folder && req.method === "POST") {
    return pluginInstall(req, pluginsDir, loadedIds);
  }
  if (seg === "activate" && !folder && req.method === "POST") {
    if (!deps.pluginRegistry) return json({ error: "no_registry" }, 409);
    return pluginActivate(req, deps.pluginRegistry);
  }
  if (seg === "installed" && folder && !parts[5] && req.method === "DELETE") {
    return pluginUninstall(pluginsDir, folder);
  }
  return null;
}

/** Server-side plugin routes (issue #1124):
 *  - `GET /api/plugins` → the status-panel listing (empty array when no registry / no
 *    plugins, so the UI hides the section; a fresh public clone behaves as today).
 *  - `/api/plugins/<id>/<sub…>` → a plugin-registered route (any method). Unknown
 *    plugin/route → null (falls through to the standard `/api` 404). All of these sit
 *    behind the operator auth gate in makeApp (checkAuth runs before ROUTE_HANDLERS). */
async function handlePluginRoutes({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (parts[0] !== "api" || parts[1] !== "plugins") return null;
  if (!parts[2]) {
    if (req.method !== "GET") return null;
    return json({ plugins: deps.pluginRegistry?.list() ?? [] });
  }
  const registry = deps.pluginRegistry;
  if (!registry) return null;
  const subPath = parts.slice(3).join("/");
  if (!subPath) return null; // /api/plugins/<id> with no sub-route → 404
  return registry.handleRoute(req.method, parts[2], subPath, req);
}

// Public liveness probe (issue #1112) — DISTINCT from handlePing on purpose. `handlePing`
// is a POST behind checkAuth + checkOrigin (CSRF): a probe for an already-logged-in client.
// This is the opposite: an un-credentialed GET/HEAD that answers BEFORE login, so deploy/update.sh's
// health check and the onboarding harness's boot poll can confirm the server serves HTTP
// without a cookie/token (isPublicRequest exempts exactly this method+path). Discloses nothing.
// Answers HEAD as well as GET — isPublicRequest exempts both, so a HEAD must not fall through
// to the /api 404 (a liveness monitor probing with HEAD expects a bodyless 200).
function handleHealth({ req, parts }: Ctx): Response | null {
  if (
    (req.method !== "GET" && req.method !== "HEAD") ||
    parts[0] !== "api" ||
    parts[1] !== "health" ||
    parts[2]
  ) {
    return null;
  }
  return req.method === "HEAD"
    ? new Response(null, { status: 200 })
    : json({
        ok: true,
        version: SHEPHERD_VERSION,
        ...localHealthIdentity(config, req.headers),
      });
}

/** Authenticated (unlike handleHealth) — reports the herdr socket terminal transport's flag
 *  state, live-active status, and per-boot attach/fallback counters. */
function handleTerminalTransport({ req, parts, deps }: Ctx): Response | null {
  if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "terminal-transport" || parts[2])
    return null;
  return json({
    flagActive: config.herdrSocket,
    socketActive: deps.herdrSocketActive ?? false,
    ...terminalTransportMetrics(),
  });
}

// ── Epic API routes ──────────────────────────────────────────────────────────

/** Build a default EpicRun from repo + parent when no stored run exists. */
function defaultEpicRun(repoPath: string, parentIssueNumber: number): EpicRun {
  return {
    repoPath,
    parentIssueNumber,
    mode: "auto",
    status: "idle",
    agentProvider: null,
    model: null,
    effort: null,
  };
}

/** The run an epic is assembled from: the repo's stored run when it is for this parent, else the
 *  parent's queue entry (#2624, its stored settings, idle), else its remembered settings (idle),
 *  else the idle auto default. */
function runForParent(store: AppDeps["store"], dir: string, parentIssueNumber: number): EpicRun {
  const stored = store.getEpicRun(dir);
  if (stored && stored.parentIssueNumber === parentIssueNumber) return stored;
  const queued = store.getEpicQueueEntry(dir, parentIssueNumber);
  if (queued) return queuedEpicRun(queued);
  const saved = store.getEpicSettings(dir, parentIssueNumber);
  return saved ? { ...saved, status: "idle" } : defaultEpicRun(dir, parentIssueNumber);
}

/** The repo's stored run while it leads (running or paused), else null. */
function leadingRun(store: AppDeps["store"], dir: string): EpicRun | null {
  const run = store.getEpicRun(dir);
  return run && (run.status === "running" || run.status === "paused") ? run : null;
}

function patchHas<K extends keyof EpicRunPatch>(patch: EpicRunPatch, key: K): boolean {
  return Object.prototype.hasOwnProperty.call(patch, key);
}

function mergedEpicRunAgentProvider(base: EpicRun, patch: EpicRunPatch): AgentProvider | null {
  return patchHas(patch, "agentProvider")
    ? (patch.agentProvider ?? null)
    : (base.agentProvider ?? null);
}

function incompatibleEpicModelForAuth(
  base: EpicRun,
  patch: EpicRunPatch,
  authMode: CodexAuthMode,
): string | null {
  if (!patchHas(patch, "model") || typeof patch.model !== "string") return null;
  const provider = mergedEpicRunAgentProvider(base, patch);
  return provider === "codex" && clampCodexModelForAuth(patch.model, provider, authMode) === null
    ? patch.model
    : null;
}

function inheritedEpicProviderSettings(
  patch: EpicRunPatch,
): Pick<EpicRun, "agentProvider" | "model" | "effort"> | null {
  const explicitModel = patchHas(patch, "model") && patch.model !== null;
  const explicitEffort = patchHas(patch, "effort") && patch.effort !== null;
  return explicitModel || explicitEffort
    ? null
    : { agentProvider: null, model: null, effort: null };
}

function normalizeEpicRunModel(
  agentProvider: AgentProvider,
  model: string | null,
  patch: EpicRunPatch,
): string | null | false {
  if (model === null || modelCompatibleWithProvider(model, agentProvider)) return model;
  return patchHas(patch, "agentProvider") && !patchHas(patch, "model") ? null : false;
}

function normalizeEpicRunProviderSettings(
  base: EpicRun,
  patch: EpicRunPatch,
): Pick<EpicRun, "agentProvider" | "model" | "effort"> | null {
  const agentProvider = mergedEpicRunAgentProvider(base, patch);
  const model = patchHas(patch, "model") ? (patch.model ?? null) : (base.model ?? null);
  const effort = patchHas(patch, "effort") ? (patch.effort ?? null) : (base.effort ?? null);

  if (agentProvider === null) return inheritedEpicProviderSettings(patch);
  const normalizedModel = normalizeEpicRunModel(agentProvider, model, patch);
  if (normalizedModel === false) return null;

  return { agentProvider, model: normalizedModel, effort };
}

function mergeEpicRunPatch(
  base: EpicRun,
  patch: NonNullable<ReturnType<typeof validateEpicRunPatch>>,
): EpicRun | null {
  const providerSettings = normalizeEpicRunProviderSettings(base, patch);
  if (providerSettings === null) return null;
  return {
    ...base,
    ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.ignoreUsageCeiling !== undefined
      ? { ignoreUsageCeiling: patch.ignoreUsageCeiling }
      : {}),
    ...(patch.landing !== undefined ? { landing: patch.landing } : {}),
    // null names no machine: the children run where their labels send them (automatic).
    ...(patchHas(patch, "machine") ? { machine: patch.machine ?? null } : {}),
    ...providerSettings,
  };
}

/** The patched run, or why it is refused: 400 for an invalid patch, 409 for lifting the usage
 *  ceiling on a run that is not running — the override lives on the run row and is cleared whenever
 *  the run leaves running, so lifting it for a paused, idle or queued epic would be a silent no-op.
 *  A patch that moves a lifted run off running (a pause) clears the override here too, so the
 *  answer and `epic:update` match what the store keeps. */
function patchedEpicRun(base: EpicRun, patch: EpicRunPatch): EpicRun | Response {
  const merged = mergeEpicRunPatch(base, patch);
  if (merged === null) return json({ error: "invalid epic run patch" }, 400);
  const running = merged.status === "running";
  if (patch.ignoreUsageCeiling === true && !running)
    return json({ error: "epic not running" }, 409);
  return { ...merged, ignoreUsageCeiling: running && merged.ignoreUsageCeiling === true };
}

// GET /api/epics?repo= — list epic parent issues for a repo.
// Pre-filters candidates cheaply (free string parse) before any network call:
// an issue is a candidate iff its body has a non-empty markdown member list OR
// it is the repo's stored epic_run parent. Counts are computed directly —
// no buildEpic (which would add per-child blocked_by calls).
// Probe strategy: when the open-issue list is complete (<200 items) and the
// candidate has markdown members, counts are derived from markdown alone —
// absent-from-open-set == closed, no cap risk, no network call. When the open
// list is truncated (>=200) OR the candidate has no markdown body, a native
// listSubIssues call is made to avoid undercounting capped issues.

// `assignees`/`author` ride along from the full `Issue` objects `listIssues()` already
// returns (this type just narrows them) — exposing them here is pure type-plumbing at zero
// network cost, so the epic-summary route can flag an epic as "someone else's": parent
// assigned to a non-viewer, or authored by a non-viewer (the tell for a freshly-created
// epic that has no child PRs yet). Both optional — candidates outside the open-issue window
// carry no hint and simply lack these signals.
type IssueHint = {
  body?: string;
  title?: string;
  number?: number;
  assignees?: string[];
  author?: string;
};

/** Collect epic-candidate map from open issues + any stored run parent.
 *  Keys are parent issue numbers; values are the issue hint (may be undefined
 *  when the stored-run parent isn't in the open list). */
function collectEpicCandidates(
  openIssues: IssueHint[],
  storedRunParent: number | null,
): Map<number, IssueHint | undefined> {
  const issueByNumber = new Map(openIssues.map((i) => [i.number!, i]));
  const candidates = new Map<number, IssueHint | undefined>();
  for (const issue of openIssues) {
    if (parseEpicBody(issue.body ?? "").members.length > 0) candidates.set(issue.number!, issue);
  }
  // Stored-run parent may be closed / beyond the page cap — include it anyway.
  if (storedRunParent !== null && !candidates.has(storedRunParent)) {
    candidates.set(storedRunParent, issueByNumber.get(storedRunParent));
  }
  return candidates;
}

/** Compute markdown-only counts for a candidate (fast, no network call). */
function markdownCounts(
  issueHint: IssueHint | undefined,
  openNumbers: Set<number>,
): { total: number; merged: number } {
  const members = parseEpicBody(issueHint?.body ?? "").members;
  return { total: members.length, merged: members.filter((m) => !openNumbers.has(m)).length };
}

/** Probe native sub_issues API for a candidate. Returns counts when non-empty,
 *  null when the API throws (caller should skip the candidate). */
async function probeNative(
  forge: GitForge,
  parentNumber: number,
): Promise<{ total: number; merged: number } | "empty" | null> {
  if (!forge.listSubIssues) return "empty";
  try {
    const subs = await forge.listSubIssues(parentNumber);
    if (subs.length === 0) return "empty";
    return { total: subs.length, merged: subs.filter((s) => s.closed).length };
  } catch {
    // one failure skips this candidate, not the whole route
    return null;
  }
}

/** Resolve total/merged counts for one epic candidate (the backlog badge summary only).
 *  Accepts pre-parsed `mdMembers` (from `parseEpicBody`) to avoid a redundant re-parse
 *  at the call site.
 *  When the open-issue list is complete (!openTruncated) and the candidate has
 *  markdown members, counts are derived from markdown alone — no network call.
 *  Otherwise a native listSubIssues probe is made; on empty result, markdown
 *  fallback is used.
 *  Returns null when the native probe throws (caller skips the candidate).
 *
 *  NOTE: in that fast path the markdown count takes precedence over the native
 *  sub-issue count, so this summary can diverge from `GET /api/epic`'s buildEpic
 *  (which is always native-first/authoritative) if a parent's markdown checklist
 *  and its native sub-issue links disagree (e.g. a stale checklist body). This is
 *  an intentional cost/accuracy trade for the list badge: it stays cap-safe (the
 *  fast path only runs when the open list is complete, so markdown==native counts
 *  for well-maintained bodies) and free, while the per-epic view shows the
 *  authoritative native state. */
async function summarizeEpicCandidate(
  forge: GitForge,
  mdMembers: number[],
  issueHint: IssueHint | undefined,
  parentNumber: number,
  openNumbers: Set<number>,
  openTruncated: boolean,
): Promise<{ total: number; merged: number } | null> {
  const hasMarkdown = mdMembers.length > 0;

  // Fast path: open list is complete + candidate has markdown — no network call needed.
  if (hasMarkdown && !openTruncated) {
    return { total: mdMembers.length, merged: mdMembers.filter((m) => !openNumbers.has(m)).length };
  }

  // Probe native: truncated list or no markdown body.
  const native = await probeNative(forge, parentNumber);
  if (native === null) return null; // forge threw — skip candidate
  if (native !== "empty") return native; // native counts available

  // Native returned nothing — fall back to markdown if available.
  return markdownCounts(issueHint, openNumbers);
}

/** Per-parent native sub-issue counts keyed by parent issue number (from listSubIssueSummaries). */
type NativeSummaryMap = Map<number, { total: number; completed: number }>;

/** Best-effort fetch of native sub-issue summaries (GitHub only; one bounded forge call that
 *  internally pages up to MAX_SUMMARY_PAGES GraphQL requests). Returns an empty map on any error
 *  so discovery degrades to markdown-only. Also surfaces native sub-issue child numbers. */
async function fetchNativeSummaries(forge: GitForge): Promise<{
  summaries: NativeSummaryMap;
  subIssueNumbers: number[];
  childrenByParent: Map<number, number[]>;
}> {
  try {
    // The method catches internally today; this guard keeps discovery alive if that changes.
    const r = await forge.listSubIssueSummaries?.();
    return {
      summaries: r?.summaries ?? new Map(),
      subIssueNumbers: r?.subIssueNumbers ?? [],
      childrenByParent: r?.childrenByParent ?? new Map(),
    };
  } catch {
    return { summaries: new Map(), subIssueNumbers: [], childrenByParent: new Map() };
  }
}

/** Resolve a candidate's badge source + merged/total counts (null when the markdown probe
 *  threw → skip the candidate).
 *
 *  Source is markdown-first BY DESIGN — the intentional INVERSE of assembleEpic's
 *  native-first Epic.source (src/epic-model.ts:126): a both-present parent reads
 *  source:"markdown" here (the list badge follows the declared-epic-first convention) but
 *  source:"native" on the assembled Epic (native structure is authoritative for execution).
 *  Native counts come straight from the summary map — no per-candidate listSubIssues probe;
 *  markdown counts go through summarizeEpicCandidate. */
async function resolveEpicSummary(
  forge: GitForge,
  parentNumber: number,
  issueHint: IssueHint | undefined,
  nativeSummaries: NativeSummaryMap,
  openNumbers: Set<number>,
  openTruncated: boolean,
): Promise<{ counts: { total: number; merged: number }; source: EpicSource } | null> {
  const mdMembers = parseEpicBody(issueHint?.body ?? "").members;
  // Native-only candidate: counts straight from the summary, no probe.
  if (mdMembers.length === 0) {
    const native = nativeSummaries.get(parentNumber);
    if (native)
      return { counts: { total: native.total, merged: native.completed }, source: "native" };
  }
  // Markdown candidate, both-present (markdown precedence), or stored-run-only fallback.
  const counts = await summarizeEpicCandidate(
    forge,
    mdMembers,
    issueHint,
    parentNumber,
    openNumbers,
    openTruncated,
  );
  return counts && { counts, source: "markdown" };
}

/** Build the epic-candidate map: markdown + stored-run candidates (from collectEpicCandidates),
 *  plus any *visible* open issue that has native sub-issues but no markdown body. Native parents
 *  are gated to the visible listIssues set on purpose: IssuesPanel renders an epic badge only by
 *  matching a summary to a rendered issue row (by number), so a native parent beyond the ≤200
 *  listIssues window could never be displayed — surfacing it would only emit an unused row. A
 *  visible native parent already carries its real IssueHint (title + body) from listIssues. */
function buildEpicCandidates(
  openIssues: IssueHint[],
  storedRunParent: number | null,
  nativeSummaries: NativeSummaryMap,
): Map<number, IssueHint | undefined> {
  const candidates = collectEpicCandidates(openIssues, storedRunParent);
  const openByNumber = new Map(openIssues.map((i) => [i.number!, i]));
  for (const n of nativeSummaries.keys()) {
    const hint = openByNumber.get(n);
    if (hint && !candidates.has(n)) candidates.set(n, hint);
  }
  return candidates;
}

/** Resolve every candidate into a backlog epic-summary row (skipping any whose markdown
 *  probe threw). */
async function buildEpicSummaries(
  forge: GitForge,
  candidates: Map<number, IssueHint | undefined>,
  nativeSummaries: NativeSummaryMap,
  storedRun: EpicRun | null,
  openNumbers: Set<number>,
  openTruncated: boolean,
  childrenByParent: Map<number, number[]>,
  linked: Map<number, LinkedPr[]>,
  viewer: string | null,
) {
  const result = [];
  for (const [parentNumber, issueHint] of candidates) {
    const resolved = await resolveEpicSummary(
      forge,
      parentNumber,
      issueHint,
      nativeSummaries,
      openNumbers,
      openTruncated,
    );
    if (!resolved) continue; // markdown probe threw — skip this candidate
    const status = storedRun?.parentIssueNumber === parentNumber ? storedRun.status : "idle";
    // "Someone else is working this" flags. Child numbers = markdown members ∪ native children
    // (either source may be empty); computeEpicOthersFlags excludes the viewer's own PRs.
    const childNumbers = [
      ...parseEpicBody(issueHint?.body ?? "").members,
      ...(childrenByParent.get(parentNumber) ?? []),
    ];
    const flags = computeEpicOthersFlags({
      childNumbers,
      linked,
      assignees: issueHint?.assignees ?? [],
      author: issueHint?.author ?? null,
      viewer,
    });
    result.push({
      parentIssueNumber: parentNumber,
      parentTitle: issueHint?.title ?? `#${parentNumber}`,
      ...resolved.counts,
      status,
      source: resolved.source,
      ...flags,
    });
  }
  return result;
}

/** Issue numbers the backlog "hide sub-issues" filter should hide: native sub-issues plus the
 *  open markdown (epic-dag) members of every candidate. Markdown epics have no GitHub-native
 *  parent links, so their children never appear in `nativeSubIssues` — fold them in here. A
 *  mid-level epic that is also a member stays visible (the UI guards hiding on epicParents). */
function collectSubIssueNumbers(
  candidates: Map<number, IssueHint | undefined>,
  nativeSubIssues: number[],
  openNumbers: Set<number>,
): number[] {
  const subIssues = new Set(nativeSubIssues);
  for (const hint of candidates.values()) {
    for (const m of parseEpicBody(hint?.body ?? "").members) {
      if (openNumbers.has(m)) subIssues.add(m);
    }
  }
  return [...subIssues];
}

async function handleEpicsList({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "GET" && parts[0] === "api" && parts[1] === "epics" && !parts[2]))
    return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  if (!deps.drain) return json({ epics: [], subIssues: [] });
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge) return json({ epics: [], subIssues: [] });
  const demand = url.searchParams.get("fresh") === "1";
  if (demand) promoteRepo(deps, dir);
  if (forge.kind === "github" && forge.slug)
    await deps.fingerprint?.ensureFresh(forge.slug, demand); // see handleIssues

  const storedRun = deps.store.getEpicRun(dir);
  let openIssues: Awaited<ReturnType<typeof forge.listIssues>>;
  try {
    openIssues = await forge.listIssues();
  } catch {
    // forge/network error → graceful empty (matches handleIssues/handlePrsList convention)
    return json({ epics: [], subIssues: [] });
  }

  // Fetch native sub-issue summaries cheaply (one bounded forge call, ≤2 GraphQL pages, GitHub only).
  const {
    summaries: nativeSummaries,
    subIssueNumbers,
    childrenByParent,
  } = await fetchNativeSummaries(forge);
  // Open-PR→author map (TTL-cached; +1 bounded call/repo) + the viewer, for the "someone else
  // is working this" pill. Both best-effort: an empty map / null viewer just softens the pill.
  const linked = await cachedLinkedPrs(dir, forge);
  const viewer = (await forge.currentUser?.()) ?? null;

  // openNumbers: a member absent from the open set is considered closed (markdown fallback).
  // openTruncated: listIssues caps at 200; when true the open set may be incomplete so
  // markdown-only counting could undercount, and native probes are needed.
  const openNumbers = new Set(openIssues.map((i) => i.number));
  const openTruncated = openIssues.length >= 200;
  const candidates = buildEpicCandidates(
    openIssues,
    storedRun?.parentIssueNumber ?? null,
    nativeSummaries,
  );
  const result = await buildEpicSummaries(
    forge,
    candidates,
    nativeSummaries,
    storedRun,
    openNumbers,
    openTruncated,
    childrenByParent,
    linked,
    viewer,
  );
  const subIssues = collectSubIssueNumbers(candidates, subIssueNumbers, openNumbers);
  return json({ epics: result, subIssues });
}

// GET /api/epic?repo=&parent= — assemble the Epic for a single parent issue.
async function handleEpicGet({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "GET" && parts[0] === "api" && parts[1] === "epic" && !parts[2]))
    return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const parentRaw = url.searchParams.get("parent");
  const parentNumber = parseInt(parentRaw ?? "", 10);
  if (!Number.isInteger(parentNumber) || parentNumber <= 0)
    return json({ error: "parent must be a positive integer" }, 400);
  if (!deps.drain) return json({ error: "drain unavailable" }, 503);
  const epic = await deps.drain.buildEpic(dir, runForParent(deps.store, dir, parentNumber));
  if (!epic && deps.drain.issueListingFailed?.(dir))
    return json(
      {
        error: "epic unreadable: the forge's issue listing failed; retrying",
        code: "epic_unreadable",
      },
      503,
    );
  if (!epic) return json({ error: "not found" }, 404);
  return json(epic);
}

// GET /api/epic/diagnose?repo=&parent= — structural diagnosis for one epic parent.
async function handleEpicDiagnose({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "GET" &&
    parts[0] === "api" &&
    parts[1] === "epic" &&
    parts[2] === "diagnose" &&
    !parts[3]
  ))
    return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const parentRaw = url.searchParams.get("parent");
  const parentNumber = parseInt(parentRaw ?? "", 10);
  if (!Number.isInteger(parentNumber) || parentNumber <= 0)
    return json({ error: "parent must be a positive integer" }, 400);
  if (!deps.drain) return json({ error: "drain unavailable" }, 503);
  // One epic per repo; ?parent selects/supersedes: use stored run only when it matches the requested parent.
  const stored = deps.store.getEpicRun(dir);
  const run =
    stored && stored.parentIssueNumber === parentNumber
      ? stored
      : defaultEpicRun(dir, parentNumber);
  const diagnosis = await deps.drain.diagnoseEpic(dir, run);
  if (!diagnosis) return json({ error: "not found" }, 404);
  return json(diagnosis);
}

// Kick the drain immediately when an epic's run changes. On Start the first sub-issue session
// spawns at once and surfaces live in the (push-only) Herd via doSpawn's session:new emit —
// without this it only appears on the next ~30s sweep. On End the tick re-emits the repo's run
// picture (drain:status), so the panel stops showing the epic as leading at once; on Pause it does
// while epic children still hold slots there (see DrainService.owesRunPicture).
// Fire-and-forget, DELIBERATELY unlike approve-next which `await`s tick(): the EpicPanel discards
// the PUT response and gets session:new + epic:update over the WS, so awaiting tick() (which pumps
// ALL repos with forge I/O) would only add latency with no payoff. The .catch keeps a
// throwing/slow tick from turning the PUT into a 500 — the periodic sweep remains the safety net.
function kickDrainOnEpicChange(
  drain: NonNullable<AppDeps["drain"]>,
  status: EpicRun["status"],
): void {
  kickDrain(drain, status === "running" ? "start" : status);
}

// Fire-and-forget tick (see kickDrainOnEpicChange): it also re-emits drain:status, so a changed
// epic queue (#2624) reaches runSummary.queued without waiting for the periodic sweep.
function kickDrain(drain: NonNullable<AppDeps["drain"]>, why: string): void {
  void drain.tick().catch((err) => console.warn(`[epic] ${why} tick:`, err));
}

// Where an epic's settings live (see EpicSettings): the run row while it holds it, its queue row
// while queued (#2624), else its remembered settings. Editing settings writes them in place and
// never supersedes the leader; only a status change takes over the run, as for any other epic.
type EpicSettingsPlace = "run" | "queue" | "remembered";

function epicSettingsPlace(
  store: AppDeps["store"],
  dir: string,
  parentIssueNumber: number,
): EpicSettingsPlace {
  if (store.getEpicRun(dir)?.parentIssueNumber === parentIssueNumber) return "run";
  return store.getEpicQueueEntry(dir, parentIssueNumber) ? "queue" : "remembered";
}

/** One epic leads per repo and only a start supersedes it: stopping or pausing an epic that does
 *  not lead would silently replace the leading run, so the PUT refuses it. With `noSupersede`
 *  (`noSupersede=1`, the context menu's start) a start is refused the same way, so a leader that
 *  appeared after the caller looked is never replaced. */
function stopsAnotherEpicsLead(
  store: AppDeps["store"],
  dir: string,
  parentIssueNumber: number,
  patch: EpicRunPatch,
  noSupersede: boolean,
): boolean {
  if (patch.status === undefined) return false;
  if (patch.status === "running" && !noSupersede) return false;
  const leader = leadingRun(store, dir);
  return !!leader && leader.parentIssueNumber !== parentIssueNumber;
}

/** #3191: the patch changes the epic's landing after it started (its clock exists). Setting
 *  the landing it already has is a no-op, never refused. */
function changesLockedLanding(
  store: AppDeps["store"],
  base: EpicRun,
  patch: EpicRunPatch,
): boolean {
  if (patch.landing === undefined || patch.landing === effectiveEpicLanding(base)) return false;
  return readEpicLandingLocked(store, base.repoPath, base.parentIssueNumber);
}

/** #3191: switching to incremental (only possible before the epic ran) drops the integration
 *  branch a view of it pinned, so nothing keyed on the pin acts for an incremental epic. */
function dropStaleIncrementalPin(store: AppDeps["store"], merged: EpicRun, patch: EpicRunPatch) {
  if (patch.landing !== "incremental") return;
  store.deleteEpicIntegrationBranch(merged.repoPath, merged.parentIssueNumber);
}

interface SavedEpicRunPatch {
  /** A start cleared the epic's stale completion (the band must drop it). */
  cleared: boolean;
  /** The queue head that started because this patch stopped the leader (#2973). */
  promoted: number | null;
}

/** A start over `leader` with requeueLeader: the superseded epic goes to the queue's head with its
 *  settings, so it resumes once the epic that took over completes or is stopped. */
function requeueSuperseded(store: AppDeps["store"], leader: EpicRun, started: EpicRun): void {
  if (started.status !== "running" || leader.parentIssueNumber === started.parentIssueNumber)
    return;
  const { repoPath, parentIssueNumber, mode, agentProvider, model, effort, landing, machine } =
    leader;
  store.enqueueEpic(
    { repoPath, parentIssueNumber, mode, agentProvider, model, effort, landing, machine },
    { head: true },
  );
  store.deleteEpicSettings(repoPath, parentIssueNumber);
}

/** The leader a start supersedes, when requeueLeader=1 asks to put it at the queue's head
 *  instead of dropping it. */
function requeuedLeader(url: URL, leader: EpicRun | null): EpicRun | null {
  return url.searchParams.get("requeueLeader") === "1" ? leader : null;
}

function saveEpicRunPatch(
  store: AppDeps["store"],
  drain: NonNullable<AppDeps["drain"]>,
  merged: EpicRun,
  patch: EpicRunPatch,
  place: EpicSettingsPlace,
  via: string | null,
  requeue: EpicRun | null,
): SavedEpicRunPatch {
  if (patch.status === undefined && place !== "run") {
    if (place === "queue") store.updateEpicQueueSettings(merged);
    else store.setEpicSettings(merged);
    return { cleared: false, promoted: null };
  }
  if (place === "queue") store.removeEpicQueueEntry(merged.repoPath, merged.parentIssueNumber);
  const endsLeader =
    place === "run" && merged.status === "idle" && !!leadingRun(store, merged.repoPath);
  store.setEpicRun(merged, { via });
  if (requeue) requeueSuperseded(store, requeue, merged);
  const cleared =
    merged.status === "running" &&
    store.clearEpicCompletedOnRestart(merged.repoPath, merged.parentIssueNumber);
  // #2973: stopping the leader hands the repo to the queue's head, as its completion does.
  const promoted = endsLeader ? drain.promoteQueuedEpic(merged.repoPath) : null;
  if (promoted) kickDrainOnEpicChange(drain, "running");
  else if (patch.status !== undefined || merged.status === "running")
    kickDrainOnEpicChange(drain, merged.status);
  return { cleared, promoted: promoted?.parentIssueNumber ?? null };
}

/** The name of the access token behind a request, recorded as who ended or superseded an epic;
 *  null for the UI (cookie / env token). */
function requestTokenName(
  store: AppDeps["store"],
  token: VerifiedToken | null | undefined,
): string | null {
  if (!token) return null;
  return store.listAccessTokens().find((t) => t.id === token.id)?.name ?? null;
}

function isEpicPutRequest(req: Request, parts: string[]): boolean {
  return req.method === "PUT" && parts[0] === "api" && parts[1] === "epic" && !parts[2];
}

/** Why the PUT refuses a valid patch against the epic's current run, else null: a landing change
 *  after the epic started (409), a machine that is neither this one nor a registered one (422), or
 *  a model the Codex ChatGPT login cannot run (400). */
function refusedEpicRunPatch(deps: AppDeps, base: EpicRun, patch: EpicRunPatch): Response | null {
  if (changesLockedLanding(deps.store, base, patch)) return json({ error: "landing locked" }, 409);
  if (patch.machine && !knownMachine(deps, patch.machine))
    return json(
      { error: "no registered machine has this instance ID", code: "unknown_machine" },
      422,
    );
  const incompatibleModel = incompatibleEpicModelForAuth(
    base,
    patch,
    deps.readCodexAuthMode?.() ?? readCodexAuthMode(),
  );
  if (!incompatibleModel) return null;
  return json(
    {
      error: `model "${incompatibleModel}" is not supported when using Codex with a ChatGPT account`,
    },
    400,
  );
}

/** `instanceId` is this Shepherd or a machine registered here (connected or not). */
function knownMachine(deps: AppDeps, instanceId: string): boolean {
  return (
    instanceId === instanceIdentity(deps.store).instanceId ||
    deps.store.getRemoteInstance(instanceId) !== null
  );
}

// PUT /api/epic?repo=&parent= — patch the EpicRun settings, re-assemble, emit.
async function handleEpicPut({ req, parts, url, deps, token }: Ctx): Promise<Response | null> {
  if (!isEpicPutRequest(req, parts)) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const parentRaw = url.searchParams.get("parent");
  const parentNumber = parseInt(parentRaw ?? "", 10);
  if (!Number.isInteger(parentNumber) || parentNumber <= 0)
    return json({ error: "parent must be a positive integer" }, 400);
  if (!deps.drain) return json({ error: "drain unavailable" }, 503);
  const body = await readJsonBody(req);
  const patch = validateEpicRunPatch(body);
  if (patch === null) return json({ error: "invalid epic run patch" }, 400);
  const noSupersede = url.searchParams.get("noSupersede") === "1";
  if (stopsAnotherEpicsLead(deps.store, dir, parentNumber, patch, noSupersede))
    return json({ error: "another epic leads" }, 409);
  const place = epicSettingsPlace(deps.store, dir, parentNumber);
  const base = runForParent(deps.store, dir, parentNumber);
  const refused = refusedEpicRunPatch(deps, base, patch);
  if (refused) return refused;
  const merged = patchedEpicRun(base, patch);
  if (merged instanceof Response) return merged;
  const leader = leadingRun(deps.store, dir);
  const via = requestTokenName(deps.store, token);
  const requeue = requeuedLeader(url, leader);
  const saved = saveEpicRunPatch(deps.store, deps.drain, merged, patch, place, via, requeue);
  dropStaleIncrementalPin(deps.store, merged, patch);
  if (saved.cleared)
    deps.events?.emit("epic:completed-cleared", { repoPath: dir, parentIssueNumber: parentNumber });
  const epic = await deps.drain.buildEpic(dir, merged);
  if (epic) deps.events?.emit("epic:update", epic);
  await emitSupersededLeader(deps, deps.drain, dir, leader, merged);
  await emitPromoted(deps, deps.drain, dir, saved.promoted);
  return json(epic ?? { ok: true });
}

/** Stopping the leader started the queue head `promoted` (#2973): announce it like a start. */
async function emitPromoted(
  deps: AppDeps,
  drain: NonNullable<AppDeps["drain"]>,
  dir: string,
  promoted: number | null,
): Promise<void> {
  if (promoted == null) return;
  const started = await drain.buildEpic(dir, runForParent(deps.store, dir, promoted));
  if (started) deps.events?.emit("epic:update", started);
}

/** A start over `leader` superseded it: re-emit it so an open view of it learns why it stopped. */
async function emitSupersededLeader(
  deps: AppDeps,
  drain: NonNullable<AppDeps["drain"]>,
  dir: string,
  leader: EpicRun | null,
  started: EpicRun,
): Promise<void> {
  if (!leader || started.status !== "running") return;
  if (leader.parentIssueNumber === started.parentIssueNumber) return;
  const superseded = await drain.buildEpic(
    dir,
    runForParent(deps.store, dir, leader.parentIssueNumber),
  );
  if (superseded) deps.events?.emit("epic:update", superseded);
}

/** Queue `parent` at the tail behind the repo's running/paused leader, with its remembered
 *  settings (else the defaults), which move onto the queue row; a 409 when there is no leader or
 *  `parent` is the leader. */
function enqueueBehindLeader(
  store: AppDeps["store"],
  dir: string,
  parentIssueNumber: number,
): Response | null {
  const leader = leadingRun(store, dir);
  if (!leader) return json({ error: "no leading epic" }, 409);
  if (leader.parentIssueNumber === parentIssueNumber)
    return json({ error: "epic already leads" }, 409);
  const { mode, agentProvider, model, effort, landing, machine } = runForParent(
    store,
    dir,
    parentIssueNumber,
  );
  store.enqueueEpic({
    repoPath: dir,
    parentIssueNumber,
    mode,
    agentProvider,
    model,
    effort,
    landing,
    machine,
  });
  store.deleteEpicSettings(dir, parentIssueNumber);
  return null;
}

/** Take `parent` out of the queue; its queued settings stay remembered. */
function unqueueEpic(store: AppDeps["store"], dir: string, parentIssueNumber: number): void {
  const entry = store.getEpicQueueEntry(dir, parentIssueNumber);
  if (!entry) return;
  store.setEpicSettings(entry);
  store.removeEpicQueueEntry(dir, parentIssueNumber);
}

function isEpicQueueRequest(req: Request, parts: string[]): boolean {
  return (
    (req.method === "POST" || req.method === "DELETE") &&
    parts[0] === "api" &&
    parts[1] === "epic" &&
    parts[2] === "queue" &&
    !parts[3]
  );
}

// ── #3453: what blocks an epic's unattended start, and the fix in one step ─────────────────────────

type AutoBlockersDrain = NonNullable<AppDeps["drain"]> & {
  autoBlockers(repoPath: string, run: EpicRun): AutoBlockers;
};

/** /api/epic/auto-fix's query: the repo dir, the parent and a drain that answers the model — or
 *  the 400/503 to send. */
function epicAutoFixTarget(
  url: URL,
  deps: AppDeps,
): { dir: string; parent: number; drain: AutoBlockersDrain } | Response {
  const target = epicRepoParent(url);
  if (target instanceof Response) return target;
  if (!deps.drain?.autoBlockers) return json({ error: "drain unavailable" }, 503);
  return { ...target, drain: deps.drain as AutoBlockersDrain };
}

/** The settings fix `id` writes while the model offers it enabled, else null. */
function autoFixOptionState(
  blockers: AutoBlockers,
  base: EpicRun,
  id: AutoFixOptionId,
): EpicAutoFixState | null {
  const option = blockers.options.find((o) => o.id === id && o.enabled);
  return option ? autoFixChangesState(option.changes, base) : null;
}

/** #3456: the settings cause `code`'s own fix writes while the model offers it enabled, else null. */
function autoFixCauseState(
  blockers: AutoBlockers,
  base: EpicRun,
  code: AutoFixCauseCode,
): EpicAutoFixState | null {
  const fix = blockers.causes.find((c) => c.code === code)?.fix;
  return fix?.enabled ? autoFixChangesState(fix.changes, base) : null;
}

/** A fix's changes as the state written. Switching the CLI drops a model/effort the new one
 *  doesn't offer, as the epic's CLI picker does. */
function autoFixChangesState(changes: AutoFixOption["changes"], base: EpicRun): EpicAutoFixState {
  const { sandboxProfile, agentProvider } = changes;
  return {
    ...(sandboxProfile ? { sandboxProfile } : {}),
    ...(agentProvider ? providerSwitchSettings(base, agentProvider) : {}),
  };
}

/** The epic's CLI fields of `state` as a PUT /api/epic patch; null when it sets none. */
function epicCliPatch(state: EpicAutoFixState): EpicRunPatch | null {
  const patch: EpicRunPatch = {
    ...(state.agentProvider !== undefined ? { agentProvider: state.agentProvider } : {}),
    ...(state.model !== undefined ? { model: state.model } : {}),
    ...(state.effort !== undefined ? { effort: state.effort } : {}),
  };
  return Object.keys(patch).length > 0 ? patch : null;
}

/** What the fields `state` writes hold now — the `previous` Undo writes back. The epic's CLI
 *  settings travel together, since a CLI change resets model and effort. */
function currentAutoFixState(
  store: AppDeps["store"],
  base: EpicRun,
  state: EpicAutoFixState,
): EpicAutoFixState {
  return {
    ...(state.sandboxProfile !== undefined
      ? { sandboxProfile: store.getRepoConfig(base.repoPath).sandboxProfile }
      : {}),
    ...(epicCliPatch(state)
      ? {
          agentProvider: base.agentProvider ?? null,
          model: base.model ?? null,
          effort: base.effort ?? null,
        }
      : {}),
  };
}

/** Save an epic's settings where they live (see EpicSettings) without touching its status — no
 *  supersession, no queue promotion. */
function saveEpicSettingsInPlace(
  store: AppDeps["store"],
  merged: EpicRun,
  place: EpicSettingsPlace,
  via: string | null,
): void {
  if (place === "run") store.setEpicRun(merged, { via });
  else if (place === "queue") store.updateEpicQueueSettings(merged);
  else store.setEpicSettings(merged);
}

/** Write `state` in one step — every refusal is decided before the first write, so it changes
 *  nothing — then kick the drain. Answers what the written fields held before. */
async function applyEpicAutoFixState(
  deps: AppDeps,
  drain: AutoBlockersDrain,
  base: EpicRun,
  state: EpicAutoFixState,
  via: string | null,
): Promise<EpicAutoFixState | Response> {
  const dir = base.repoPath;
  const cliPatch = epicCliPatch(state);
  const merged = cliPatch
    ? (refusedEpicRunPatch(deps, base, cliPatch) ?? patchedEpicRun(base, cliPatch))
    : null;
  if (merged instanceof Response) return merged;
  const previous = currentAutoFixState(deps.store, base, state);
  if (state.sandboxProfile !== undefined) {
    const r = await repoConfigSvc(deps).patch(dir, { sandboxProfile: state.sandboxProfile });
    if (!r.ok) return json({ error: r.error }, 400);
  }
  if (merged) {
    const place = epicSettingsPlace(deps.store, dir, base.parentIssueNumber);
    saveEpicSettingsInPlace(deps.store, merged, place, via);
  }
  kickDrain(drain, "auto-fix");
  if (merged) {
    const epic = await drain.buildEpic(dir, merged);
    if (epic) deps.events?.emit("epic:update", epic);
  }
  return previous;
}

// GET /api/epic/auto-fix?repo=&parent= — what keeps the epic's children from starting unattended
// and the fixes that would start them (#3453), alike for a leading, queued or not-started epic.
// POST {option} applies a fix the model offers enabled, in one step; POST {cause} applies one
// cause's own fix in its scope alone (#3456); POST {restore} writes back the `previous` a fix
// answered (Undo). All kick the drain and answer {previous, blockers}.
async function handleEpicAutoFix({ req, parts, url, deps, token }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "epic" && parts[2] === "auto-fix" && !parts[3]))
    return null;
  if (req.method !== "GET" && req.method !== "POST") return null;
  const target = epicAutoFixTarget(url, deps);
  if (target instanceof Response) return target;
  const { dir, parent, drain } = target;
  if (req.method === "GET")
    return json(drain.autoBlockers(dir, runForParent(deps.store, dir, parent)));
  const body = validateEpicAutoFixRequest(await readJsonBody(req));
  if (!body) return json({ error: "invalid auto-fix request" }, 400);
  // Read after the body's await, so the write builds on the settings as they are now.
  const base = runForParent(deps.store, dir, parent);
  const state =
    "restore" in body
      ? body.restore
      : "cause" in body
        ? autoFixCauseState(drain.autoBlockers(dir, base), base, body.cause)
        : autoFixOptionState(drain.autoBlockers(dir, base), base, body.option);
  if (!state) return json({ error: "option unavailable" }, 409);
  const via = requestTokenName(deps.store, token);
  const previous = await applyEpicAutoFixState(deps, drain, base, state, via);
  if (previous instanceof Response) return previous;
  return json({
    previous,
    blockers: drain.autoBlockers(dir, runForParent(deps.store, dir, parent)),
  });
}

// POST|DELETE /api/epic/queue?repo=&parent= — queue an epic behind the leading one (#2624), or
// take it out of the queue. The queue head starts on its own once the leader completes.
async function handleEpicQueue({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!isEpicQueueRequest(req, parts)) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const parentNumber = parseInt(url.searchParams.get("parent") ?? "", 10);
  if (!Number.isInteger(parentNumber) || parentNumber <= 0)
    return json({ error: "parent must be a positive integer" }, 400);
  if (!deps.drain) return json({ error: "drain unavailable" }, 503);
  if (req.method === "POST") {
    const refused = enqueueBehindLeader(deps.store, dir, parentNumber);
    if (refused) return refused;
  } else {
    unqueueEpic(deps.store, dir, parentNumber);
  }
  kickDrain(deps.drain, "queue");
  const epic = await deps.drain.buildEpic(dir, runForParent(deps.store, dir, parentNumber));
  if (epic) deps.events?.emit("epic:update", epic);
  return json(epic ?? { ok: true });
}

function parseQueueOrder(body: unknown): number[] | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const order = (body as { order?: unknown }).order;
  if (!Array.isArray(order) || order.length > 1000) return null;
  return order.every((n) => Number.isInteger(n) && (n as number) > 0) ? (order as number[]) : null;
}

// PUT /api/epic/queue?repo= {order} — put the repo's epic queue in a new order (#2973). `order`
// must name exactly the queued epics; a 409 tells a stale client to re-read the queue.
async function handleEpicQueueReorder({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(req.method === "PUT" && parts[0] === "api" && parts[1] === "epic" && parts[2] === "queue"))
    return null;
  if (parts[3]) return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const order = parseQueueOrder(await readJsonBody(req));
  if (!order) return json({ error: "order must be an array of positive integers" }, 400);
  if (!deps.drain) return json({ error: "drain unavailable" }, 503);
  if (!deps.store.reorderEpicQueue(dir, order)) return json({ error: "queue changed" }, 409);
  kickDrain(deps.drain, "queue reorder");
  return json({ queued: deps.store.listEpicQueue(dir).map((e) => e.parentIssueNumber) });
}

// POST /api/epic/approve-next?repo=&parent= — approve the next attended epic spawn.
async function handleEpicApproveNext({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "POST" &&
    parts[0] === "api" &&
    parts[1] === "epic" &&
    parts[2] === "approve-next"
  ))
    return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const parentRaw = url.searchParams.get("parent");
  const parentNumber = parseInt(parentRaw ?? "", 10);
  if (!Number.isInteger(parentNumber) || parentNumber <= 0)
    return json({ error: "parent must be a positive integer" }, 400);
  if (!deps.drain) return json({ error: "drain unavailable" }, 503);
  deps.drain.approveEpicNext(dir);
  await deps.drain.tick();
  // One epic per repo; ?parent selects/supersedes: use stored run only when it matches the requested parent.
  const storedAfterTick = deps.store.getEpicRun(dir);
  const run =
    storedAfterTick && storedAfterTick.parentIssueNumber === parentNumber
      ? storedAfterTick
      : defaultEpicRun(dir, parentNumber);
  const epic = await deps.drain.buildEpic(dir, run);
  if (epic) deps.events?.emit("epic:update", epic);
  return json(epic ?? { ok: true });
}

// #3101: shared validation of the running-epic base-hold actions — POST /api/epic/<action>
// ?repo=&parent=. Null when the request is not this route.
function epicBaseActionTarget(
  { req, parts, url }: Ctx,
  action: string,
): { dir: string; parent: number } | Response | null {
  if (!(req.method === "POST" && parts[0] === "api" && parts[1] === "epic" && parts[2] === action))
    return null;
  return epicRepoParent(url);
}

/** An epic route's `?repo=&parent=`: the validated repo dir and parent, or the 400 to send. */
function epicRepoParent(url: URL): { dir: string; parent: number } | Response {
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const parent = parseInt(url.searchParams.get("parent") ?? "", 10);
  if (!Number.isInteger(parent) || parent <= 0)
    return json({ error: "parent must be a positive integer" }, 400);
  return { dir, parent };
}

// #3101: result code → HTTP status + constant client message (no forge/spawn error text).
const EPIC_BASE_ERRORS = {
  "no-epic": { status: 404, message: "no running epic with that parent" },
  transient: { status: 502, message: "could not read the default branch, retry shortly" },
  "not-conflicting": { status: 409, message: "epic base is not conflicting" },
  busy: { status: 409, message: "epic base busy, retry shortly" },
  "spawn-failed": { status: 502, message: "base rework could not be started" },
} as const;

// POST /api/epic/base-override?repo=&parent=&kind=base|predecessor — #3101 "continue anyway": lift
// the running epic's stale/conflict hold until the default branch moves (`base`), or its
// unlanded-predecessor hold (`predecessor`). 200 · 400 bad input · 404 no such running epic ·
// 502 default branch unreadable · 503 no drain.
async function handleEpicBaseOverride(ctx: Ctx): Promise<Response | null> {
  const target = epicBaseActionTarget(ctx, "base-override");
  if (!target || target instanceof Response) return target;
  const kind = ctx.url.searchParams.get("kind");
  if (kind !== "base" && kind !== "predecessor")
    return json({ error: "kind must be base or predecessor" }, 400);
  if (!ctx.deps.drain?.overrideEpicBaseHold) return json({ error: "drain unavailable" }, 503);
  const r = await ctx.deps.drain.overrideEpicBaseHold(target.dir, target.parent, kind);
  if (r.ok) return json({ ok: true });
  const e = EPIC_BASE_ERRORS[r.error];
  return json({ error: e.message, reason: r.error }, e.status);
}

// POST /api/epic/base-rework?repo=&parent= — #3101: dispatch a base-rework session for a
// conflict-held running epic (rebase its integration branch onto the default branch, resolve,
// force-with-lease push). Manual: bypasses auto-drain + the per-episode cap; refused while a repair
// session is live. 202 · 400 · 404 · 409 not-conflicting/busy · 502 spawn failed · 503 no drain.
async function handleEpicBaseRework(ctx: Ctx): Promise<Response | null> {
  const target = epicBaseActionTarget(ctx, "base-rework");
  if (!target || target instanceof Response) return target;
  if (!ctx.deps.drain?.resolveEpicBaseConflict) return json({ error: "drain unavailable" }, 503);
  const r = await ctx.deps.drain.resolveEpicBaseConflict(target.dir, target.parent);
  if (r.ok) return json({ ok: true }, 202);
  const e = EPIC_BASE_ERRORS[r.error];
  return json({ error: e.message, reason: r.error }, e.status);
}

// POST /api/epic/import?repo=&parent= — import markdown epic links as native sub-issues.
async function handleEpicImport({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "POST" &&
    parts[0] === "api" &&
    parts[1] === "epic" &&
    parts[2] === "import"
  ))
    return null;
  const dir = safeRepoDir(url.searchParams.get("repo") ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const parentRaw = url.searchParams.get("parent");
  const parentNumber = parseInt(parentRaw ?? "", 10);
  if (!Number.isInteger(parentNumber) || parentNumber <= 0)
    return json({ error: "parent must be a positive integer" }, 400);
  const forge = deps.resolveForge?.(dir) ?? null;
  if (!forge) return json({ error: "no forge for this repo" }, 404);
  const issue = await forge.getIssue?.(parentNumber);
  if (!issue) return json({ error: "parent issue not found" }, 404);
  let result: ImportResult;
  try {
    result = await importEpicLinks(forge, parentNumber, issue.body);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "import failed" }, 400);
  }
  return json(result);
}

// Short TTL for the per-repo open-PR→{prNumber,author} map below.
const COMPLETED_EPICS_LIST_TTL_MS = 10_000;

// Short-TTL per-repo cache for the open-PR→{prNumber,author} map that feeds the epic-summary
// "in progress" pill. Unlike Up Next's 15-min amortized cycle, /api/epics is uncached and
// recomputed on every overview/backlog poll, so without this the extra GraphQL call would land
// on each poll; the TTL is COMPLETED_EPICS_LIST_TTL_MS. Best-effort — a forge without the
// method (Gitea/Local) or a failure caches an empty map and the pill degrades to the
// assignee/author signals.
const epicLinkedPrCache = new Map<string, { linked: Map<number, LinkedPr[]>; ts: number }>();

async function cachedLinkedPrs(repo: string, forge: GitForge): Promise<Map<number, LinkedPr[]>> {
  const hit = epicLinkedPrCache.get(repo);
  const now = Date.now();
  if (hit && now - hit.ts < COMPLETED_EPICS_LIST_TTL_MS) return hit.linked;
  // best-effort: a failure caches an empty map; the pill degrades to assignee/author signals
  const linked = (await forge.listOpenPrLinkedIssues?.().catch(() => null)) ?? new Map();
  epicLinkedPrCache.set(repo, { linked, ts: now });
  return linked;
}

// GET /api/epics/completed re-reads each open landing PR's state for the "Land epic" CTA, and
// every client reads it on load, wake and reconnect — so the read must not scale with tabs (#2756).
// Prefer the open-PR snapshot the pr-poller keeps warm; otherwise the shared per-minute read.
function landingPrStatus(deps: AppDeps, repoPath: string, branch: string): Promise<PrStatus> {
  const forge = deps.resolveForge?.(repoPath);
  if (!forge) return Promise.reject(new Error(`no forge for ${repoPath}`));
  const snap = deps.openPrSnapshot?.peek?.(forge, SNAPSHOT_TTL_MS)?.statuses.get(branch);
  if (snap) return Promise.resolve(snap);
  return landingPrCache.read(forge, repoPath, branch);
}

// GET /api/epics/completed[?repo=] — durable completed-epics band. Primarily pure-DB; for a repo
// no fingerprint covers it also runs a bounded, best-effort, fail-safe reconcile (settle
// confidently-closed parents + backfill an all-merged idle run that never got recorded). Always
// serves DB rows; never 500s on forge/network failure and never 503s just because drain is absent.
async function handleEpicsCompletedList({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "GET" &&
    parts[0] === "api" &&
    parts[1] === "epics" &&
    parts[2] === "completed" &&
    !parts[3]
  ))
    return null;

  const repoParam = url.searchParams.get("repo");
  let repoFilter: string | undefined;
  if (repoParam !== null) {
    const dir = safeRepoDir(repoParam, config.repoRoot);
    if (!dir) return json({ error: "invalid repo" }, 400);
    repoFilter = dir;
  }

  // scopeRepos: ?repo → just that repo; else the union of repos with a DB completed-epic row
  // and repos with an idle epic_run (the backfill source). One entry per repo — bounded.
  const scopeRepos: string[] = repoFilter ? [repoFilter] : completedEpicScopeRepos(deps.store);

  // A repo the fingerprint covers is reconciled when its issues change (#2756), so this GET
  // never lists its issues; only uncovered repos (no fingerprint, e.g. Gitea) reconcile here.
  // A cold repo (#2837) serves its stored rows; it reconciles once it turns warm.
  for (const repo of scopeRepos) {
    if (deps.fingerprint?.coversRepo(repo) || deps.warmth?.isWarmPath(repo) === false) continue;
    await reconcileCompletedEpicsForRepo(deps, repo);
  }

  // Re-query post-reconcile so the response reflects dismiss + backfill.
  const baseRows = completedEpicRows(deps.store, repoFilter);

  // #2858: an open row the drain already pushed as epic:landing-gate is served with exactly that
  // gate — clients then hold what later pushes build on. Only the rest are enriched here
  // (best-effort, fail-safe — forge/network errors must NOT 500 this route; just omit the live
  // fields for that row).
  const nowMs = Date.now();
  const unpushed = baseRows.filter(
    (r) =>
      !overlayPushedGate(
        r,
        deps.drain?.pushedLandingGate?.(r.repoPath, r.parentIssueNumber),
        nowMs,
      ),
  );
  await enrichLandingEpics(
    unpushed,
    storeEnrichDeps(
      deps.store,
      (repoPath) => deps.resolveForge?.(repoPath),
      (repoPath, branch) => landingPrStatus(deps, repoPath, branch),
      nowMs,
    ),
  );

  return json(baseRows.map(publicCompletedEpic));
}

/** POST /api/epics/completed/<action> with body { repo, parent }: the validated repo dir + parent,
 *  a 400 response for a bad body, or null when the request is not this route. */
async function completedEpicPost(
  { req, parts }: Ctx,
  action: string,
): Promise<{ dir: string; parent: number } | Response | null> {
  if (!(
    req.method === "POST" &&
    parts[0] === "api" &&
    parts[1] === "epics" &&
    parts[2] === "completed" &&
    parts[3] === action
  ))
    return null;
  const body = (await readJsonBody(req)) as { repo?: string; parent?: number } | null;
  const dir = safeRepoDir(body?.repo ?? "", config.repoRoot);
  if (!dir) return json({ error: "invalid repo" }, 400);
  const parent = body?.parent;
  if (typeof parent !== "number" || !Number.isInteger(parent) || parent <= 0)
    return json({ error: "parent must be a positive integer" }, 400);
  return { dir, parent };
}

// POST /api/epics/completed/dismiss — body { repo, parent }. Dismiss one completed epic + emit.
async function handleEpicsCompletedDismiss(ctx: Ctx): Promise<Response | null> {
  const target = await completedEpicPost(ctx, "dismiss");
  if (!target || target instanceof Response) return target;
  const { dir, parent } = target;
  const { deps } = ctx;
  deps.store.dismissEpicCompleted(dir, parent);
  deps.events?.emit("epic:completed-cleared", { repoPath: dir, parentIssueNumber: parent });
  return json({ ok: true });
}

// POST /api/epics/completed/acknowledge — body { repo, parent }. #3838: the operator confirms a
// succeeded epic, which then leaves the band (GET /api/epics/history keeps it). The only way a
// success leaves the band: viewing, reloading or archiving a session never acknowledges.
async function handleEpicsCompletedAcknowledge(ctx: Ctx): Promise<Response | null> {
  const target = await completedEpicPost(ctx, "acknowledge");
  if (!target || target instanceof Response) return target;
  const { dir, parent } = target;
  if (!ctx.deps.store.acknowledgeEpicCompleted(dir, parent))
    return json({ error: "not a succeeded epic" }, 409);
  ctx.deps.events?.emit("epic:completed-cleared", { repoPath: dir, parentIssueNumber: parent });
  return json({ ok: true });
}

// GET /api/epics/history[?repo=] — #3838: every epic whose run ended (succeeded, acknowledged or
// not, or closed without landing), newest first. Pure DB: no reconcile, no live landing signals.
async function handleEpicsHistory({ req, parts, url, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "GET" &&
    parts[0] === "api" &&
    parts[1] === "epics" &&
    parts[2] === "history" &&
    !parts[3]
  ))
    return null;
  const repoParam = url.searchParams.get("repo");
  let repoFilter: string | undefined;
  if (repoParam !== null) {
    const dir = safeRepoDir(repoParam, config.repoRoot);
    if (!dir) return json({ error: "invalid repo" }, 400);
    repoFilter = dir;
  }
  return json(epicHistoryRows(deps.store, repoFilter).map(publicCompletedEpic));
}

// POST /api/epics/completed/ack-migrations — body { repo, parent }. Acknowledge the landing PR's
// detected migrations (#645): stamps migrationsAckedAt + dismisses the row (one operator action,
// clears the band). Mirrors the dismiss handler's validation + clear emit.
async function handleEpicsCompletedAckMigrations(ctx: Ctx): Promise<Response | null> {
  const target = await completedEpicPost(ctx, "ack-migrations");
  if (!target || target instanceof Response) return target;
  const { dir, parent } = target;
  const { deps } = ctx;
  deps.store.ackEpicMigrations(dir, parent);
  deps.events?.emit("epic:completed-cleared", { repoPath: dir, parentIssueNumber: parent });
  return json({ ok: true });
}

// POST /api/sessions/:id/ack-manual-steps — acknowledge a session's manual operator steps (#1060):
// stamps manualStepsAckedAt, clearing the auto-merge gate. Ack = "operator owns these"
// (acknowledged-will-do, mirrors handleEpicsCompletedAckMigrations) — NOT an assertion the steps
// are done. Idempotent (store.ackManualSteps COALESCEs the first ack time). Emits
// session:manual-steps (with the fresh ackedAt) so the live hold + chip + CTA recompute on every
// client.
async function handleSessionsAckManualSteps({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "ack-manual-steps"))
    return null;
  const id = parts[2];
  if (!id || parts[4]) return null;
  if (req.method !== "POST") return null;
  const session = deps.store.get(id);
  if (!session) return json({ error: "session not found" }, 404);
  deps.store.ackManualSteps(id);
  const updated = deps.store.get(id);
  deps.events?.emit("session:manual-steps", {
    id,
    manualSteps: updated?.manualSteps ?? session.manualSteps,
    manualStepsAckedAt: updated?.manualStepsAckedAt ?? null,
  });
  return json({ ok: true });
}

// POST /api/sessions/:id/signoff-protected-paths {headSha} (#4587): the operator signs off the
// protected-path changes of the PR's CURRENT head — any other head is refused (409) so a sign-off
// never covers a push the operator didn't see; a later head re-holds. Operator-only (not an agent
// ingress leaf). Kicks the train so the PR lands on this pump.
async function handleSessionsSignoffProtectedPaths({
  req,
  parts,
  deps,
}: Ctx): Promise<Response | null> {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[3] === "signoff-protected-paths"))
    return null;
  const id = parts[2];
  if (!id || parts[4] || req.method !== "POST") return null;
  if (!deps.store.get(id)) return json({ error: "session not found" }, 404);
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  const headSha = boundedString(body.headSha, 64);
  if (!headSha) return json({ error: "headSha must be a non-empty string" }, 400);
  const git = deps.prCache?.snapshot()[id];
  if (git?.state !== "open" || git.headSha !== headSha)
    return json({ error: "headSha is not the PR's current head" }, 409);
  deps.store.signOffProtectedPaths(id, headSha);
  void deps.autoMerge
    ?.onStatus?.(id)
    .catch((err) => console.warn(`[automerge] pump after sign-off failed for ${id}:`, err));
  return json({ ok: true });
}

// Validate + resolve everything needed to perform a land merge. Returns { error: Response } on any
// failure (wrong body, missing row, wrong state, no forge, no branch, prStatus throw, not ready),
// or the resolved targets on success. Extracted to keep handleEpicsCompletedLand below the
// cyclomatic/cognitive thresholds.
type LandTarget = {
  dir: string;
  parent: number;
  row: ReturnType<AppDeps["store"]["listEpicCompleted"]>[number];
  forge: GitForge;
  branch: string;
  pr: PrStatus;
};
async function resolveLandTarget(
  deps: AppDeps,
  body: { repo?: string; parent?: number } | null,
): Promise<{ error: Response } | LandTarget> {
  const dir = safeRepoDir(body?.repo ?? "", config.repoRoot);
  if (!dir) return { error: json({ error: "invalid repo" }, 400) };
  const parent = body?.parent;
  if (typeof parent !== "number" || !Number.isInteger(parent) || parent <= 0)
    return { error: json({ error: "parent must be a positive integer" }, 400) };

  const row = deps.store.listEpicCompleted(dir).find((r) => r.parentIssueNumber === parent);
  if (!row) return { error: json({ error: "no completed epic" }, 409) };
  if (row.landingState !== "open" || row.landingPrNumber == null)
    return { error: json({ error: "landing not open" }, 409) };

  const forge = deps.resolveForge?.(dir);
  if (!forge) return { error: json({ error: "no forge" }, 409) };

  const branch = deps.store.getEpicIntegrationBranch(dir, parent);
  if (branch === null) return { error: json({ error: "no integration branch" }, 409) };

  let pr: PrStatus;
  try {
    pr = await forge.prStatus(branch);
  } catch (err) {
    // Log the forge error server-side; return a generic message so raw error/stack text
    // never reaches the client (CodeQL js/stack-trace-exposure #14).
    console.error("[epic-land] landing PR status check failed:", err);
    return { error: json({ error: "landing PR status check failed" }, 502) };
  }

  // No head to bind the merge to (F09) is as not-ready as red CI.
  if (!pr.headSha || !computeLandingReady(pr, repoHasNoCiCached(forge.kind, dir)))
    return { error: json({ error: "landing PR not ready" }, 409) };

  return { dir, parent, row, forge, branch, pr };
}

// POST /api/epics/completed/land — body { repo, parent }. Merge the open landing PR using the
// host-configured merge method (same as AutoMergeService + the other merge routes), so the feature
// works on squash-only repos too. Fail-closed: only merges when computeLandingReady confirms green.
async function handleEpicsCompletedLand({ req, parts, deps }: Ctx): Promise<Response | null> {
  if (!(
    req.method === "POST" &&
    parts[0] === "api" &&
    parts[1] === "epics" &&
    parts[2] === "completed" &&
    parts[3] === "land"
  ))
    return null;
  const body = (await readJsonBody(req)) as { repo?: string; parent?: number } | null;
  const r = await resolveLandTarget(deps, body);
  if ("error" in r) return r.error;
  const { dir, parent, row, forge, pr } = r;

  try {
    // Use the host-configured merge method (mirrors AutoMergeService + the other merge routes) so
    // the merge respects whatever the repo actually allows. Hardcoding "merge" would 405 on a
    // squash-only repo even though computeLandingReady reports ready (mergeStateStatus reflects
    // branch state, not method availability), making the CTA fire a doomed merge there.
    await forge.merge(row.landingPrNumber!, {
      method: forge.mergeMethod,
      deleteBranch: true,
      // Bound to the head just read as ready, so a push in between is never landed unchecked.
      expectedHeadSha: pr.headSha!,
    });
  } catch (err) {
    // Log the merge error server-side; return a generic message so raw error/stack text
    // never reaches the client (CodeQL js/stack-trace-exposure #14).
    console.error("[epic-land] landing merge failed:", err);
    return json({ error: "landing merge failed" }, 502);
  }

  deps.store.setEpicLandingPr(dir, parent, {
    state: "merged",
    prNumber: row.landingPrNumber!,
    prUrl: row.landingPrUrl,
    attempts: row.landingAttempts,
  });

  // Re-read the row and emit updated CompletedEpic (mirrors emitCompleted in drain.ts).
  const updatedRow = deps.store.listEpicCompleted(dir).find((r) => r.parentIssueNumber === parent);
  if (updatedRow) {
    try {
      const children = JSON.parse(updatedRow.childrenJson) as CompletedEpic["children"];
      const completed: CompletedEpic = {
        repoPath: dir,
        parentIssueNumber: parent,
        parentTitle: updatedRow.parentTitle,
        completedAt: updatedRow.completedAt,
        children,
        integrationBranch: deps.store.getEpicIntegrationBranch(dir, parent),
        landingPrNumber: updatedRow.landingPrNumber,
        landingPrUrl: updatedRow.landingPrUrl,
        landingState: updatedRow.landingState,
        migrationPaths: updatedRow.migrationPaths,
        migrationsAckedAt: updatedRow.migrationsAckedAt,
        landingRebasePauseReason: updatedRow.landingRebasePauseReason,
        landingRepairCount: updatedRow.landingRepairCount,
        landingRepairHead: updatedRow.landingRepairHead,
        landingConflictReworkCount: updatedRow.landingConflictReworkCount,
        outcome: updatedRow.outcome,
        succeededAt: updatedRow.succeededAt,
        acknowledgedAt: updatedRow.acknowledgedAt,
      };
      deps.events?.emit("epic:completed", completed);
    } catch {
      // best-effort: a bad childrenJson must not fail the land endpoint
    }
  }

  return json({ ok: true });
}

// Ordered dispatch chain — preserves the original guard sequence verbatim.
// #1841: result code → HTTP status + generic client message for resolve-conflicts. Constant
// strings only — no forge/spawn error text reaches the client (CodeQL js/stack-trace-exposure).
const RESOLVE_CONFLICT_ERRORS: Record<
  Extract<import("./drain").ResolveLandingConflictResult, { ok: false }>["error"],
  { status: number; message: string }
> = {
  "no-landing": { status: 404, message: "no open landing PR" },
  unsupported: { status: 409, message: "conflict rework unsupported for this forge" },
  busy: { status: 409, message: "landing busy, retry shortly" },
  repairing: { status: 409, message: "a repair session is already working this landing" },
  "not-conflicting": { status: 409, message: "landing PR is not conflicting" },
  "spawn-failed": { status: 502, message: "conflict rework could not be started" },
};

// POST /api/epics/completed/<action> — body { repo, parent }. Shared by the landing card's agent
// dispatches (resolve-conflicts, repair-ci): same validation, and the drain's stable result code maps
// to a status + constant message (no forge/spawn error text reaches the client). Null when the
// request is not this route.
async function dispatchLandingAction<E extends string>(
  ctx: Ctx,
  action: string,
  pick: (
    drain: NonNullable<Ctx["deps"]["drain"]>,
  ) =>
    | ((repoPath: string, parent: number) => Promise<{ ok: true } | { ok: false; error: E }>)
    | undefined,
  errors: Record<E, { status: number; message: string }>,
): Promise<Response | null> {
  const target = await completedEpicPost(ctx, action);
  if (!target || target instanceof Response) return target;
  const { dir, parent } = target;
  const { deps } = ctx;
  const run = deps.drain ? pick(deps.drain) : undefined;
  if (!run) return json({ error: "drain unavailable" }, 503);
  const r = await run.call(deps.drain, dir, parent);
  if (r.ok) return json({ ok: true }, 202);
  const e = errors[r.error];
  return json({ error: e.message, reason: r.error }, e.status);
}

// POST /api/epics/completed/resolve-conflicts — body { repo, parent }. #1841: dispatch a
// conflict-rework session (rebase onto the default branch, resolve, force-with-lease push) for a
// conflicting epic landing PR. Manual: bypasses auto-drain + the auto cap, still refused while a
// repair session is live. 202 dispatched · 404 no open landing · 409 repairing/not-conflicting/
// busy/unsupported · 502 spawn failed · 503 no drain.
function handleEpicsCompletedResolveConflicts(ctx: Ctx): Promise<Response | null> {
  return dispatchLandingAction(
    ctx,
    "resolve-conflicts",
    (d) => d.resolveLandingConflict,
    RESOLVE_CONFLICT_ERRORS,
  );
}

// #2872: result code → HTTP status + generic client message for repair-ci. Constant strings only —
// no forge/spawn error text reaches the client (CodeQL js/stack-trace-exposure).
const REPAIR_CI_ERRORS: Record<
  Extract<import("./drain").RepairLandingCiResult, { ok: false }>["error"],
  { status: number; message: string }
> = {
  "no-landing": { status: 404, message: "no open landing PR" },
  unsupported: { status: 409, message: "CI repair unsupported for this forge" },
  busy: { status: 409, message: "landing busy, retry shortly" },
  repairing: { status: 409, message: "a repair session is already working this landing" },
  "not-red": { status: 409, message: "landing PR CI is not failing" },
  "spawn-failed": { status: 502, message: "CI repair could not be started" },
};

// POST /api/epics/completed/repair-ci — body { repo, parent }. #2872: dispatch a CI-repair agent for
// a red epic landing PR (fix pushed straight to the integration branch, no new PR). Manual: bypasses
// auto-drain, the auto cap and the spawn back-off; still refused while a repair session is live.
// 202 dispatched · 404 no open landing · 409 repairing/not-red/busy/unsupported · 502 spawn failed ·
// 503 no drain.
function handleEpicsCompletedRepairCi(ctx: Ctx): Promise<Response | null> {
  return dispatchLandingAction(ctx, "repair-ci", (d) => d.repairLandingCi, REPAIR_CI_ERRORS);
}

const ROUTE_HANDLERS = [
  handoffMutationRefusal,
  handleLogin,
  handleLogout,
  handleMe,
  handleAccessTokens,
  handlePairing,
  handleInstance,
  handleRemoteInstances,
  // The coordinator's move runs here for a mirrored session too, so it comes first (see there).
  handleSessionMove,
  // Before every handler that matches `/api/sessions/:id…`: a mirrored session's id must never
  // reach a local handler, which would act on a session this instance does not have (#2765).
  handleRemoteSessionRoute,
  handleSessionHandoff,
  handleMachineRead,
  handleSessionTerminal,
  handlePing,
  handleHealth,
  handleTerminalTransport,
  requireOperatorForPluginChanges,
  handlePluginManagement,
  handlePluginRoutes,
  handleGitSnapshot,
  handleActivitySnapshot,
  handleClaudeAliveSnapshot,
  handleStrandedSnapshot,
  handleReviveStranded,
  handleWorkingBlockedSnapshot,
  handleBackgroundBusySnapshot,
  handleBlocksSnapshot,
  handleHoldsSnapshot,
  handleSessionAttention,
  handleSessionQuestion,
  handleSubagentsSnapshot,
  handlePreviewSnapshot,
  handleQueuesSnapshot,
  handleReviews,
  handlePlanGates,
  handleSpawnNotices,
  handleAgentReports,
  handleRecaps,
  handleSteeringReport,
  handleStuckReport,
  handleStatsImport,
  handleAmendments,
  handleReviewFeedbackPending,
  handleUpNextPrs,
  handleUpNext,
  handleDrainClaimResolve,
  handleDrain,
  handleAutoMerge,
  handleEpicsList,
  handleEpicsCompletedDismiss,
  handleEpicsCompletedAcknowledge,
  handleEpicsHistory,
  handleEpicsCompletedAckMigrations,
  handleSessionsAckManualSteps,
  handleSessionsSignoffProtectedPaths,
  handleManualSteps,
  handleEpicsCompletedLand,
  handleEpicsCompletedResolveConflicts,
  handleEpicsCompletedRepairCi,
  handleEpicsCompletedList,
  handleEpicApproveNext,
  handleEpicBaseOverride,
  handleEpicBaseRework,
  handleEpicImport,
  handleEpicGet,
  handleEpicDiagnose,
  handleEpicPut,
  handleEpicAutoFix,
  handleEpicQueue,
  handleEpicQueueReorder,
  handleRepoConfigProject,
  handleRepoConfig,
  handleRepoSecrets,
  handleAgentExtensions,
  handleRepoRunDefaults,
  handlePostgresRepos,
  handleSandboxTrustedRepos,
  handleRepoBootstrap,
  handleSchedules,
  handleRepoBrowserOpen,
  handleRepoRoles,
  handleRepoRolesAutoMerge,
  handleRepoCollaborators,
  handleRepoEgressBlocks,
  handleRepoAutonomyProbe,
  handleRepoEgressSuggestions,
  handleDocAgent,
  handleDocAgentRuns,
  handlePushAdmin,
  handleJudgeConnection,
  handleEntireConnection,
  handlePush,
  handleSessionHooks,
  handleAssistantViewHook,
  handleSessionMcp,
  handleSessionLoginRequest,
  handleSessionGhPermissionRequest,
  handleSessionGhGrantRevoke,
  handleSessionSharedRepoRequest,
  handleSessionSharedRepoRevoke,
  handleSessionPostgresPromote,
  handleSessionActionRequest,
  handleLoginRequestsSnapshot,
  handleGhPermissionRequestsSnapshot,
  handleSharedRepoRequestsSnapshot,
  handleActionRequestsSnapshot,
  handleOperatorAssistant,
  handleBuildQueue,
  handleEpicDraft,
  handleTaskExport,
  handleSessions,
  handleSpawnCancel,
  handleExperimentCompare,
  handleSessionGit,
  handleHeavySlot,
  handleUsageLimits,
  handleGithubActionsBilling,
  handleUsageBreakdown,
  handleUsageDelivery,
  handleWrapped,
  handleMaintainSweep,
  handleUsageTimeline,
  handlePromptBudget,
  handleUpdate,
  handleHerdrUpdate,
  handleHerdrRestart,
  handleHerdrDowngrade,
  handleCodexUpdate,
  handlePluginUpdate,
  handleRestart,
  handleDiagnostics,
  handleDiagnosticsFix,
  handleDiagnosticsAccept,
  handleStarPrompt,
  handleProviderFailover,
  handleUploads,
  handleRepos,
  handleProjects,
  handleGithubOwners,
  handleGithubRepos,
  handleGithubAccess,
  handleGitCredentials,
  handleSettingsVerifyKey,
  handleDefaultCodexSpeed,
  handleSettings,
  handleHouseStackResolve,
  handleSettingsSource,
  handleSteers,
  handleProjectIcons,
  handleBroadcast,
  handleHeld,
  handleDispatches,
  handleRemoteDispatches,
  handleRemoteEpics,
  handlePlacementPreview,
  handleRequirementsDerive,
  handleProtectedPathProposals,
  handleRetry,
  handleHalt,
  handleFsDirs,
  handleBranches,
  handleBranchStatus,
  handleRepoWeb,
  handleRepoInitEmptyCommit,
  handleIssues,
  handleIssuePeek,
  handleIssueCreate,
  handleShepherdIssueCreate,
  handleIssueDrain,
  handlePrsList,
  handleActionsList,
  handleActionsRerun,
  handleActionsRetryCi,
  handleActionsCancel,
  handleActionsHistory,
  handleActionsRunJobs,
  handlePrMerge,
  handleRepoPull,
  handleSyncFork,
  handleDependabotRebase,
  handleDependabotCommand,
  handleShape,
  handleShapeBrief,
  handleShapeHint,
  handleReadiness,
  handleReadinessGreenfield,
  handleReadinessForge,
  handleReadinessAgentConfig,
  handleReadinessHarden,
  handleReadinessDrift,
  handleReadinessOverview,
  handleAdoptGitignore,
  handleBacklog,
  handleTodo,
  handleCommands,
] as const;

function sessionHandoffHeld(deps: AppDeps, id: string): boolean {
  return !!(deps.service?.isProviderHandoffHeld?.(id) || deps.store?.providerHandoffHeld?.(id));
}

async function handoffMutationRefusal(ctx: Ctx): Promise<Response | null> {
  const { parts, req, deps } = ctx;
  if (
    parts[0] === "api" &&
    parts[1] === "sessions" &&
    parts[2] &&
    !["GET", "HEAD"].includes(req.method) &&
    !["replace", "hooks"].includes(parts[3] ?? "") &&
    sessionHandoffHeld(deps, parts[2])
  ) {
    await deps.service?.observeProviderHandoff?.(parts[2]);
    if (sessionHandoffHeld(deps, parts[2]))
      return json({ error: "provider handoff is held", code: "handoff_in_progress" }, 409);
  }
  return null;
}

/**
 * Returns an object with a `fetch(Request)` method — unit-testable without a port.
 *
 * `skipAuth` bypasses the human cookie/token gate (issue #1079) — used ONLY by the loopback
 * agent-ingress listener (makeAgentIngressApp), whose loopback bind + route allowlist + per-session
 * ingress key (#3337) IS the agent's auth. The `Origin` (CSRF) check still applies. The main server never sets it.
 */
export function makeApp(deps: AppDeps, opts: { skipAuth?: boolean } = {}) {
  const app = {
    async fetch(req: Request): Promise<Response> {
      const token = opts.skipAuth ? null : checkAuth(req, deps);
      if (token instanceof Response) return token;

      const url = new URL(req.url);
      const parts = url.pathname.split("/").filter(Boolean); // ["api","sessions",":id"]
      const ctx: Ctx = { req, parts, url, deps, token, agentIngress: !!opts.skipAuth };
      const boundaryErr = requestBoundaryError(ctx);
      if (boundaryErr) return boundaryErr;

      try {
        for (const handle of ROUTE_HANDLERS) {
          const res = await handle(ctx);
          if (res) return res;
        }
      } catch (e) {
        // Clean-terminal fence errors are business 409s, not 500s — mapped ONCE at the dispatch
        // seam so every verb route (reply, resume, relaunch, replace, restore, preview,
        // interrupt, …) surfaces them uniformly without per-route catches.
        const t = terminalErrorResponse(e);
        if (t) return t;
        throw e;
      }

      if (url.pathname.startsWith("/api")) return json({ error: "not found" }, 404);
      if (req.method === "GET" || req.method === "HEAD") {
        const res = await serveStatic(req, url.pathname);
        // HEAD: same status/headers as GET, but no body
        return req.method === "HEAD"
          ? new Response(null, { status: res.status, headers: res.headers })
          : res;
      }
      return json({ error: "not found" }, 404);
    },
  };
  // Any unhandled throw (e.g. `service.create` when herdr rejects a command) would
  // otherwise bubble out as Bun's HTML error page — which the UI can't parse, so it
  // only sees a bare status code. Convert it to a JSON 500 carrying the real message.
  return {
    fetch: (req: Request): Promise<Response> => {
      // Both listeners funnel through here (the agent ingress delegates to this seam), so every
      // HTTP request — hooks included — is visible to the loop watchdog's stall report. Path only:
      // the query string can carry anything and this label is what lands in the log.
      const pathname = new URL(req.url).pathname;
      const settled = opStart(`${req.method} ${pathname}`);
      // Server-Timing (server-timing.ts) on credentialed API responses only: the public probes
      // (health, login) keep disclosing nothing, and the agent ingress has no reader for it.
      const timed = !opts.skipAuth && pathname.startsWith("/api/") && !isPublicRequest(req);
      const started = timed ? performance.now() : 0;
      return (
        withGhCaller(routeCaller(req.method, pathname), () => app.fetch(req))
          .catch((e) => json({ error: e instanceof Error ? e.message : "internal error" }, 500))
          .then((res) => compressJsonResponse(req, res))
          .then((res) => (timed ? withServerTiming(res, performance.now() - started) : res))
          // Sliding re-stamp at this single HTTP seam (never on the skipAuth ingress app — agents
          // carry no cookie — and never on WS upgrades, which return before reaching makeApp).
          .then((res) => (opts.skipAuth ? res : maybeRestamp(req, res)))
          .catch((e) => json({ error: e instanceof Error ? e.message : "internal error" }, 500))
          // Last, so every response — the 500 fallback included — is unframeable (#2099).
          .then(withSecurityHeaders)
          .finally(settled)
      );
    },
  };
}

/** Methods allowed on each exact `/api/sessions/<id>/<sub>` agent route. A Map (not an object) so a
 *  hostile sub-segment like `constructor` can never resolve through the prototype chain.
 *   - `hooks`: the push-hook ingest (issue #704).
 *   - `assistant-view`: the Operator Assistant's `UserPromptSubmit` hook (#3161); 404 for every
 *     other session.
 *   - `mcp`: the session's MCP endpoint (issue #2003) — its tools mirror the routes beside it,
 *     gated by the session's own capabilities (see agentTools), and neither approve gate has a
 *     tool at all. The one tool without a REST twin, `browser_request_login` (#2882), only ASKS:
 *     its resolve route (`…/login-request`) is operator-only and absent from this map.
 *   - `queue`: PUT authors/replaces; GET is the "inspect the current queue" / re-GET-for-ids read.
 *   - `epic-draft`: PUT authors/replaces the draft; GET inspects it (issue #1507).
 *   - `rename`: the session's own retitle (issue #2053) — the write half of the coordinates the
 *     public `video-brief` skill uses to name a session after the recording it just watched. Like
 *     every route here except `browser` it needs the ingress key header (#3337), which a skill
 *     sends with curl's `-H @"$SHEPHERD_INGRESS_HEADER_FILE"` (#3370).
 *   - `heavy-slot`: the heavy-check runner (scripts/heavy-slot.mjs, #3181) asks for the host-wide
 *     slot before a test/build starts and reports its exit — on its own session's jobs only.
 *   - `stop-gate`: the Stop hook (scripts/stop-gate.mjs, #4583) asks whether to run the repo's check
 *     and reports the result.
 *   - `probe-report`: a dry-run probe (#4598) posts its report; 404 for every other session.
 *   - `lasting-context`: the `SessionStart(compact)` hook (scripts/compact-context.mjs, #4590) reads
 *     the session's lasting steers back after a compaction. */
const AGENT_LEAF_ROUTES = new Map<string, readonly string[]>([
  ["hooks", ["POST"]],
  ["assistant-view", ["POST"]],
  ["mcp", ["POST", "GET"]],
  ["queue", ["PUT", "GET"]],
  ["epic-draft", ["PUT", "GET"]],
  ["rename", ["POST"]],
  ["heavy-slot", ["POST"]],
  ["stop-gate", ["POST"]],
  ["probe-report", ["POST"]],
  ["lasting-context", ["GET"]],
  ["browser", ["GET"]],
]);

/**
 * Canonical session-id shape (`randomUUID()`, as minted by SessionService.create and
 * createTerminalSession). Gates the ONE agent route with no sub-segment — the bare self-read
 * `GET /api/sessions/<id>`.
 *
 * Load-bearing, not cosmetic: `/api/sessions/<seg>` with no further segment is also how the Done
 * lens is addressed (`GET /api/sessions/done` → every recently-archived session across every repo,
 * see handleSessionReads). A shape-only "no fourth segment ⇒ allow GET" rule would hand every
 * spawned agent that enumeration. Requiring a UUID excludes `done` — and any reserved literal added
 * later — structurally. The UUID is only the ADDRESS: since #3337 the capability is the per-session
 * ingress key checked in ingressKeyAllowed.
 */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Method+path allowlist for the restricted agent-ingress listener: EXACTLY the agent→server
 *  control-plane routes the spawn directives (and, since #2053, an agent skill) call. `parts` is
 *  url.pathname.split("/").filter(Boolean), e.g. ["api","sessions","<id>","hooks"]. The session id
 *  segment is a per-session UUID; the capability is the ingress key bound to it (#3337, see
 *  ingressKeyAllowed), and the listener exposes no enumeration route. NOTE: /queue/approve
 *  is deliberately EXCLUDED — it is the human/autopilot gate, not an agent action. */
export function isAgentIngressRoute(method: string, parts: string[]): boolean {
  if (!(parts[0] === "api" && parts[1] === "sessions" && parts[2])) return false;
  const sub = parts[3] ?? "";
  if (sub === "research-report-issue")
    return method === "POST" && !parts[4] && SESSION_ID_RE.test(parts[2]);
  // The bare self-read `GET /api/sessions/<uuid>` — GET-only, UUID-gated (see SESSION_ID_RE).
  if (!sub) return method === "GET" && SESSION_ID_RE.test(parts[2]);
  // Exact `…/<sub>` routes (nothing after the sub-segment).
  if (!parts[4]) return (AGENT_LEAF_ROUTES.get(sub) ?? []).includes(method);
  if (method === "GET" && sub === "provider-handoffs" && !!parts[4] && !parts[5]) return true;
  // The one deeper route: POST /api/sessions/<id>/queue/steps/<stepId>.
  return method === "POST" && sub === "queue" && parts[4] === "steps" && !!parts[5] && !parts[6];
}

/** Every session's ingress needs its key on top of the UUID (audit F08, all sessions since #3337):
 *  the UUID rides argv and env that any local user can read. The key is HMAC(key, sessionId), so a
 *  still-spawning session (no row yet) verifies the same way. `browser` is exempt — it carries its
 *  own HMAC `?token=` (ADR 0001), and a CDP WebSocket client cannot add a header. No signer (broken
 *  key file) → every call refused. An archived session's key is dead (#3370), so a leaked key
 *  cannot outlive its session — except while `restore()` respawns it (the row is unarchived only
 *  after the spawn). */
function ingressKeyAllowed(deps: AppDeps, id: string, sub: string, req: Request): boolean {
  if (sub === "browser") return true;
  if (!sessionIngressLive(deps, id)) return false;
  return deps.assistantIngress?.verify(id, req.headers.get(ASSISTANT_INGRESS_HEADER)) === true;
}

/** An archived session's ingress credentials are dead (#3370), except while `restore()` respawns it. */
function sessionIngressLive(deps: AppDeps, id: string): boolean {
  return deps.store.get(id)?.status !== "archived" || deps.service.isRestoring(id);
}

/** `GET /api/sessions/<id>/playwright/<token>/builds/…` — the Playwright download relay
 *  (src/playwright-mirror.ts). Playwright's downloader cannot send the ingress-key header, so the
 *  token rides the path: HMAC of a dedicated subject, granting nothing but public builds. */
function isPlaywrightMirrorPath(method: string, parts: string[]): boolean {
  return (
    method === "GET" &&
    parts[0] === "api" &&
    parts[1] === "sessions" &&
    !!parts[2] &&
    parts[3] === "playwright" &&
    !!parts[4] &&
    parts[5] === "builds"
  );
}

async function handlePlaywrightMirror(deps: AppDeps, url: URL, parts: string[]): Promise<Response> {
  const id = parts[2]!;
  const tokenOk =
    deps.assistantIngress?.verify(playwrightMirrorTokenSubject(id), parts[4]) === true;
  if (!tokenOk || !sessionIngressLive(deps, id)) return json({ error: "unauthorized" }, 401);
  if (url.search) return json({ error: "not found" }, 404);
  return relayPlaywrightBuild(parts.slice(5).join("/"), deps.playwrightMirrorFetch);
}

/** Restricted ingress app: 404 unless the request is an allowlisted agent→server route; otherwise
 *  DELEGATE to the full app. Built with `skipAuth` (issue #1079): spawned agents carry neither a
 *  human session cookie nor (by default) a bearer token — autonomous agents run under `--clearenv`
 *  which strips any env var — so the human gate must NOT apply here. The ingress's loopback-only
 *  bind + isAgentIngressRoute allowlist + the per-session ingress key (#3337) IS the agent's auth. The
 *  `checkOrigin` (CSRF) guard still applies (agents send no Origin → allowed). This preserves the
 *  pre-#1079 effective behaviour (token-null ⇒ checkAuth was already a no-op here). */
export function makeAgentIngressApp(deps: AppDeps) {
  const app = makeApp(deps, { skipAuth: true });
  return {
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const parts = url.pathname.split("/").filter(Boolean);
      if (isPlaywrightMirrorPath(req.method, parts))
        return handlePlaywrightMirror(deps, url, parts);
      if (!isAgentIngressRoute(req.method, parts)) return json({ error: "not found" }, 404);
      if (!ingressKeyAllowed(deps, parts[2]!, parts[3] ?? "", req))
        return json({ error: "unauthorized" }, 401);
      return app.fetch(req); // delegate — preserves checkOrigin (CSRF) + the real handlers
    },
  };
}

/** Start the agent-ingress listener bound to LOOPBACK ONLY (never config.host, which may be 0.0.0.0).
 *  slirp maps the netns's 10.0.2.2 to the host's 127.0.0.1, so loopback is the correct + safest bind.
 *  The `port` is PINNED (config.agentIngressPort) so the URL baked into a live agent's 0600 --settings file
 *  survives a restart/deploy (issue #1083); `0` falls back to an ephemeral port. We rely on Bun's
 *  default SO_REUSEADDR for clean-restart rebind and deliberately do NOT set reusePort (SO_REUSEPORT) —
 *  that is concurrent co-binding, which on this auth-exempt listener would let any same-UID local
 *  process co-bind the port and skim agent hook/queue traffic. A genuine bind conflict throws
 *  (fail-fast). Returns the Bun server (read `.port` — the actually-bound port). */
export function serveAgentIngress(deps: AppDeps, port = 0) {
  const app = makeAgentIngressApp(deps);
  return Bun.serve<BrowserWsData>({
    port,
    hostname: "127.0.0.1",
    fetch(req, server) {
      const url = new URL(req.url);
      const parts = url.pathname.split("/").filter(Boolean);
      if (req.method === "GET" && isBrowserAttachPath(parts)) {
        const gate = gateBrowserAttach(deps, parts[2]!, url.searchParams.get("token"));
        if (!gate.ok) return gate.response;
        if (req.headers.get("upgrade")?.toLowerCase() !== "websocket")
          return json({ error: "websocket upgrade required" }, 426);
        return server.upgrade(req, { data: gate.data })
          ? undefined
          : json({ error: "upgrade failed" }, 500);
      }
      // Agents reach the MCP endpoint HERE, so its long-poll needs the same lifted idle budget.
      const slowSec = slowRequestTimeoutSec(req, url);
      if (slowSec !== null) server.timeout(req, slowSec);
      return app.fetch(req);
    },
    websocket: makeBrowserBrokerHandlers(() => deps.sharedBrowser),
  });
}

function parseTerminalClient(params: URLSearchParams) {
  return {
    kind: terminalClientKinds.find((value) => value === params.get("clientKind")) ?? "unknown",
    platform:
      terminalClientPlatforms.find((value) => value === params.get("clientPlatform")) ?? "unknown",
  };
}

type WsData = (
  | {
      kind: "events";
      /** Opened with `?host=local` by another Shepherd that mirrors this one (#2762): it gets this
       *  instance's own frames only, and it is not a dashboard (no presence). */
      localOnly: boolean;
      /** What that Shepherd says about itself (#3056) — unverified, listed while the socket is open. */
      peer?: MirrorClaim;
      unsub?: () => void;
      unsubRemote?: () => void;
    }
  | { kind: "browser-view"; id: string; repoPath: string; view?: BrowserViewSession }
  | {
      kind: "pty";
      client: ReturnType<typeof parseTerminalClient>;
      id: string;
      terminalId: string;
      cols: number;
      rows: number;
      /** `?resume=1`: a client returning from a paused stream — attach only if nobody else owns
       *  the terminal now, instead of taking it over (#3035). */
      resume: boolean;
      bridge?: PtyBridge | SocketPtyBridge;
      pendingInput?: string[];
      awaitingFirstFrame?: boolean;
      cleanControl?: CleanTerminalControl;
      pendingCleanControl?: string;
    }
  | {
      /** The terminal of a session mirrored from a connected machine (#2764), bridged there. The
       *  machine owns attach and takeover, so none of the local terminal maps ever see it. */
      kind: "remote-pty";
      client: ReturnType<typeof parseTerminalClient>;
      id: string;
      cols: number;
      rows: number;
      /** `?resume=1`, forwarded so the machine applies the same yield as a local attach. */
      resume: boolean;
      terminal?: RemoteTerminal;
    }
) & {
  tokenId?: string;
  /** Expiry of the operator cookie a cookie-authed socket opened with (#3338). */
  cookieExp?: number;
  authUnsub?: () => void;
  expiryTimer?: ReturnType<typeof setTimeout>;
  authClosed?: boolean;
};

/** The token-scope path a socket is authorized against (one per WS kind). */
function wsAuthPath(data: WsData): string {
  if (data.kind === "events") return "/events";
  if (data.kind === "browser-view") return `/browser-view/${data.id}`;
  return `/pty/${data.id}`;
}

/** Browser View send-buffer cap; a client this far behind is closed with 1009. */
const BROWSER_VIEW_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/** Close code for a Browser View replaced by a newer one on the same session (#2896). */
const BROWSER_VIEW_TAKEN_OVER = 4000;

// A pty WS closed with this code means "a newer client took over this terminal".
// The client parks (shows a take-over prompt) instead of reconnecting — without
// it, two devices on the same session ping-pong herdr's --takeover forever.
// Keep in sync with PTY_SUPERSEDED_CODE in ui/src/lib/pty.ts.
export const PTY_SUPERSEDED_CODE = 4000;

// A pty WS closed with this code means "this session has ended" — its herdr
// agent is gone (the user quit claude / ctrl-c'd). The client stops reconnecting
// and shows an ended state instead of looping on herdr's agent_not_found.
// Keep in sync with PTY_GONE_CODE in ui/src/lib/pty.ts.
export const PTY_GONE_CODE = 4001;

export interface LivePtyAttach {
  terminalId: string;
  paneTarget?: string;
}

/**
 * Resolve a session to its live attach target, or null when the session's herdr agent is
 * truly gone (caller should close the socket). Resolves by STABLE key (cwd) so a herdr
 * restart that reassigned terminalIds doesn't strand the attach on the stored-at-upgrade id.
 * Preserves the old hiccup semantics: a herdr CLI hiccup (list throws) or no herdr at all
 * falls back to the stored id (node-pty attach, no paneTarget) rather than closing a live
 * session.
 */
export async function livePtyAttach(
  cur: Session,
  herdr: Pick<HerdrDriver, "listAsync"> | undefined,
): Promise<LivePtyAttach | null> {
  // Clean-terminal session (pane-direct): the attach target is the PERSISTED pane — there is
  // no herdr agent to match against. The stored ids are stable for the pane's lifetime; when
  // the pane is gone the socket bridge reports terminal.closed("not found") → PTY_GONE.
  if (cur.terminal)
    return { terminalId: cur.herdrAgentId, paneTarget: cur.terminalPaneId ?? undefined };
  if (!herdr) return { terminalId: cur.herdrAgentId };
  try {
    const a = matchAgent(cur, await herdr.listAsync());
    if (!a) return null; // truly gone → caller closes PTY_GONE
    const paneTarget = a.paneId.includes(":") ? a.paneId : `${a.workspaceId}:${a.paneId}`;
    return { terminalId: a.terminalId, paneTarget };
  } catch {
    return { terminalId: cur.herdrAgentId }; // herdr hiccup → optimistic node-pty attach, no paneTarget
  }
}

/** The id a `node-pty` `herdr agent attach` must target. On herdr 0.7.5 that's the pane_id — a
 *  terminal_id is rejected as agent_not_found (#1890), same as read/send/relabel; ≤0.7.4 keeps the
 *  terminal_id (byte-identical). paneTarget is absent only on a herdr hiccup, where we fall back to
 *  the terminal_id for an optimistic attach. */
function nodePtyAttachTarget(attach: LivePtyAttach, terminalId: string): string {
  return herdrUsesExternalRegistrationSpawn() && attach.paneTarget ? attach.paneTarget : terminalId;
}

const SOCKET_TERMINAL_FAILURE_TTL_MS = 30_000;

/** True when `id` had a socket-terminal failure recorded within the last `ttl` ms. */
export function recentlyFailed(
  m: Map<string, number>,
  id: string,
  now: number,
  ttl = SOCKET_TERMINAL_FAILURE_TTL_MS,
): boolean {
  const t = m.get(id);
  return t !== undefined && now - t < ttl;
}

/** Past-TTL sweep. KEEPS entries within ttl (incl. the current terminal's just-stamped one). */
export function pruneSocketTerminalFailures(
  m: Map<string, number>,
  now: number,
  ttl = SOCKET_TERMINAL_FAILURE_TTL_MS,
): void {
  for (const [id, t] of m) if (now - t >= ttl) m.delete(id);
}

/** Picks the socket bridge only when the terminal sub-flag is on (interim gate — see
 *  `config.herdrSocketTerminal`), the driver is active, a pane target resolved, and this terminal
 *  hasn't recently failed over the socket path. With the sub-flag off the terminal stays on
 *  node-pty (scrollable) even while the socket driver runs everything else. */
export function pickTerminalBridgeKind(opts: {
  herdrSocketTerminal?: boolean;
  herdrSocketActive?: boolean;
  paneTarget?: string;
  recentlyFailed: boolean;
  /** True for a clean-terminal session (agentless pane). */
  terminalSession?: boolean;
}): "socket" | "node-pty" {
  // A clean-terminal session has NO node-pty path — `herdr agent attach` refuses agentless
  // panes with agent_not_found (probe-verified) — so it rides the socket bridge whenever its
  // pane target exists, regardless of the interim sub-flag and the failure memo (falling back
  // would land in a guaranteed-broken transport). A missing pane target (corrupt legacy row)
  // keeps node-pty as the loud-failure path.
  if (opts.terminalSession) return opts.paneTarget ? "socket" : "node-pty";
  return opts.herdrSocketTerminal &&
    opts.herdrSocketActive &&
    opts.paneTarget &&
    !opts.recentlyFailed
    ? "socket"
    : "node-pty";
}

/** Per-route idle budget (seconds) for the handful of routes that legitimately outrun Bun's 10s
 *  default; `null` leaves a route on that default. Applied per-request via `server.timeout` in the
 *  fetch handler — deliberately NOT a global `idleTimeout`, which would make every route hold a
 *  stalled socket for the same window (and would cap /usage/refresh below its own budget).
 *
 *  - /usage/refresh drives an ephemeral `claude` scrape (~24s worst case: boot + week wait + credits
 *    grace); a reset connection there shows a false "Retry" on the gauge.
 *  - epic-draft/approve materializes the epic into GitHub: one createIssue per child + the parent +
 *    one native sub-issue link each + buildEpic — ~25 sequential round-trips for a 12-child epic,
 *    which blows past 10s. Bun then severs the socket while the handler keeps running to completion,
 *    so the operator saw a bogus failure for an approve that had actually succeeded. 255 is Bun's
 *    ceiling for both `idleTimeout` and `server.timeout`.
 *  - the upload routes carry attachments up to MAX_UPLOAD_BYTES (screen recordings) from phones
 *    over Tailscale/LTE; a network switch or backgrounded app can stall the stream past 10s and
 *    kill an otherwise-healthy upload, so they get a 120s idle budget.
 *  - the two merge routes can land a STACKED PR (#2059), which goes through GitHub's asynchronous
 *    merge API: the handler polls for up to MERGE_ASYNC_MAX_WAIT_MS plus a few `gh` round-trips
 *    either side. On the 10s default Bun severs the socket mid-merge and the browser reports a
 *    failure for a merge that is in flight — or has already landed — which is exactly the bogus
 *    failure described for epic approve above. */
const MERGE_ROUTE_TIMEOUT_SEC = Math.ceil(MERGE_ASYNC_MAX_WAIT_MS / 1000) + 60;

/** The Playwright download relay streams ~100 MB+ browser zips; an upstream stall past 10s must
 *  not sever an otherwise-healthy download. */
const slowGetTimeoutSec = (url: URL): number | null =>
  /^\/api\/sessions\/[^/]+\/playwright\//.test(url.pathname) ? 120 : null;

/** Readiness routes that fetch the repo's remote first (up to SCAN_FETCH_TIMEOUT_MS,
 *  plus FORGE_LOOKUP_TIMEOUT_MS when it doesn't answer) and may then
 *  read the forge or registries. The overview answers once every repo is refreshed (at most
 *  REFRESH_DEADLINE_MS plus one such wait) and scanned; its issue routes list open issues of every repo,
 *  or list + file + label for up to MAX_READINESS_REPOS. */
const READINESS_TIMEOUT_SEC: Record<string, number> = {
  "GET /api/readiness": 120,
  "GET /api/readiness/harden": 120,
  "GET /api/readiness/drift": 120,
  "POST /api/readiness/drift/story": 120,
  "GET /api/readiness/overview": 255,
  "GET /api/readiness/overview/issues": 255,
  "POST /api/readiness/overview/issues": 255,
};

/** Ending a session waits for the agent to stop, the recap hook (15 s) and the worktree removal;
 *  clearing the merged ones does that per session. Relaunch, replace and resume wait for an agent's
 *  boot, and a relaunch then ends the original. A move also pushes the branch first and waits for the
 *  other machine. All of them go on when the socket is cut, so on the 10s default the operator would
 *  see a failure for work that is done. 255 is Bun's maximum. */
const isSessionLifecycleRoute = (method: string, pathname: string): boolean =>
  method === "DELETE"
    ? /^\/api\/sessions\/[^/]+\/?$/.test(pathname)
    : method === "POST" &&
      /^\/api\/sessions\/(?:clear-merged|[^/]+\/(?:move|relaunch|replace|resume))\/?$/.test(
        pathname,
      );

const fixedTimeoutSec = (method: string, pathname: string): number | undefined =>
  READINESS_TIMEOUT_SEC[`${method} ${pathname}`] ??
  (isSessionLifecycleRoute(method, pathname) ? 255 : undefined);

export const slowRequestTimeoutSec = (req: Request, url: URL): number | null => {
  const fixedSec = fixedTimeoutSec(req.method, url.pathname);
  if (fixedSec) return fixedSec;
  if (req.method === "GET") return slowGetTimeoutSec(url);
  if (req.method !== "POST") return null;
  if (url.pathname === "/api/usage/refresh") return 60;
  // answer-ask (#3165) types up to ~4 questions × ~8 keys at ASK_KEY_GAP_MS each (plus a queued
  // steer ahead of it on the serializer), then waits up to 10 s for the verifying PostToolUse.
  // question-answers (#4352) types one single-select question under the same bound.
  // answer-prompt (#4782) types one key and watches the pane, behind the same steer queue.
  if (/^\/api\/sessions\/[^/]+\/(?:answer-ask|answer-prompt|question-answers)$/.test(url.pathname))
    return 60;
  // browser_request_login long-polls up to LOGIN_WAIT_MS (50s) inside one MCP call (#2882).
  // Research publication resolves a credential, creates the issue and verifies it in GitHub.
  if (/^\/api\/sessions\/[^/]+\/(?:mcp|research-report-issue\/?)$/.test(url.pathname)) return 60;
  if (/^\/api\/sessions\/[^/]+\/epic-draft\/approve$/.test(url.pathname)) return 255;
  // Shaping, recommendations and protected-path proposals (#4599) poll a transient agent for up
  // to 180s. Allow time for setup and, for mirrored recommendations, the machine relay.
  if (
    /^\/api\/(?:shape|protected-path-proposals|sessions\/[^/]+\/recommend-prompt)$/.test(
      url.pathname,
    )
  )
    return 255;
  // The requirements helper (#2773) answers within its own 30 s deadline; on the 10s default Bun
  // would cut a derivation that is still running.
  if (url.pathname === "/api/requirements/derive") return 60;
  // A create waits for the worktree and the agent's boot — and one sent to a connected machine
  // (#2763) for the upload of its attachments (#2766) and that machine's whole create, up to
  // REMOTE_CREATE_TIMEOUT_MS. Cut at 10s, the answer would be lost for a start that is still
  // running. Bun's maximum: a longer hand-off loses only the answer, never the dispatch.
  // A restore waits for a base fetch, a checkout and the boot too. An owed-steps hand-off waits for
  // the agent's input box twice (SessionService.composerWaitMs), with a resume in between; cut, it
  // would read as undelivered and the operator would send the steps again. A reply that resumes a
  // stopped session waits for the boot and the input box as well. Redirecting a waiting task (#2775)
  // is a create on the chosen machine, cloning the project there first if it has to.
  // An Up Next start creates its items one after the other; a batch takes minutes, and a cut would
  // lose what became of every one of them (#4836).
  if (
    /^\/api\/(?:sessions(?:\/[^/]+\/(?:restore|reply))?|manual-steps\/[^/]+\/handoff|up-next\/start|remote-dispatches\/[^/]+\/redirect)\/?$/.test(
      url.pathname,
    )
  )
    return 255;
  if (url.pathname === "/api/uploads") return 120;
  // A create may carry the PRD + design import (#3112) and waits on `gh repo create --push`.
  if (url.pathname === "/api/projects") return 120;
  if (/^\/api\/sessions\/[^/]+\/scratchpad\/upload$/.test(url.pathname)) return 120;
  if (url.pathname === "/api/prs/merge") return MERGE_ROUTE_TIMEOUT_SEC;
  if (/^\/api\/sessions\/[^/]+\/git\/merge$/.test(url.pathname)) return MERGE_ROUTE_TIMEOUT_SEC;
  return null;
};

export function serve(deps: AppDeps, port: number, opts: { loopbackV6?: boolean } = {}) {
  const app = makeApp(deps);
  // Feeds the `lag` metric of Server-Timing; one unref'd timer, production listener only.
  startLoopLagMonitor();
  // current owning socket per terminal — a single owner avoids the takeover war
  const ptyOwners = new Map<string, ServerWebSocket<WsData>>();
  // current Browser View socket per session (#2896): the newer view takes over, the older closes
  const browserViewOwners = new Map<string, ServerWebSocket<WsData>>();
  const terminalOwners = () => ({
    owners: Object.fromEntries(
      [...ptyOwners.values()].flatMap(({ data }) =>
        data.kind === "pty" ? [[data.id, data.client]] : [],
      ),
    ),
  });
  // A `\x00view:` frame (#3161) is never input: publish it while this socket owns an Operator
  // Assistant's terminal, and swallow it either way. False: not a view frame.
  const takeViewFrame = (ws: ServerWebSocket<WsData & { kind: "pty" }>, frame: string) => {
    const parsed = parseAssistantViewFrame(frame);
    if (!parsed) return false;
    if (ptyOwners.get(ws.data.terminalId) === ws && isOperatorAssistant(deps.store.get(ws.data.id)))
      deps.assistantView?.set(ws.data.id, parsed.report);
    return true;
  };
  // A dashboard also sees who holds the terminals of mirrored sessions, as their machines report
  // it (#2764). A peer's `?host=local` socket gets this instance's own owners only, so two machines
  // connected to each other never pass owners back and forth; `tokenMap` drops the remote ids for a
  // repository-restricted token, since they name no local session.
  const sendTerminalOwners = (ws: ServerWebSocket<WsData>) => {
    if (!socketAuthorized(ws)) return;
    const token = ws.data.tokenId ? accessTokens(deps).current(ws.data.tokenId) : null;
    const remote =
      ws.data.kind === "events" && !ws.data.localOnly ? deps.remoteSessions?.terminalOwners() : {};
    ws.send(
      JSON.stringify({
        event: "terminal:owners",
        data: {
          owners: tokenMap(token, deps, { ...remote, ...terminalOwners().owners }),
        },
      }),
      true,
    );
  };

  function closeTokenSocket(ws: ServerWebSocket<WsData>): void {
    ws.data.authClosed = true;
    ws.close(1008, "authorization changed");
  }

  function socketAuthorized(ws: ServerWebSocket<WsData>): boolean {
    if (ws.data.authClosed) return false;
    if (ws.data.cookieExp !== undefined && ws.data.cookieExp <= Date.now()) {
      closeTokenSocket(ws);
      return false;
    }
    if (!ws.data.tokenId) return true;
    const token = accessTokens(deps).current(ws.data.tokenId);
    const allowed =
      token &&
      scopeAllows(token.scope, "GET", wsAuthPath(ws.data)) &&
      (ws.data.kind === "events" ||
        // A mirrored session has no local repository to grant: like its listing, its terminal is
        // for unrestricted tokens only.
        (ws.data.kind === "remote-pty"
          ? token.repoPaths === null
          : tokenSessionAllowed(token, deps, ws.data.id)));
    if (!allowed) closeTokenSocket(ws);
    return !!allowed;
  }

  function armTokenExpiry(ws: ServerWebSocket<WsData>): void {
    if (!ws.data.tokenId || !socketAuthorized(ws)) return;
    const expiresAt = accessTokens(deps).current(ws.data.tokenId)?.expiresAt;
    if (expiresAt == null) return;
    // setTimeout overflows beyond ~24 days; long-lived tokens re-arm at that boundary.
    ws.data.expiryTimer = setTimeout(
      () => armTokenExpiry(ws),
      Math.min(2_147_483_647, Math.max(1, expiresAt - Date.now())),
    );
    ws.data.expiryTimer.unref();
  }

  // A cookie socket closes when the cookie it opened with expires (#3338).
  function armCookieExpiry(ws: ServerWebSocket<WsData>): void {
    const exp = ws.data.cookieExp;
    if (exp === undefined || !socketAuthorized(ws)) return;
    ws.data.expiryTimer = setTimeout(
      () => armCookieExpiry(ws),
      Math.min(2_147_483_647, Math.max(1, exp - Date.now())),
    );
    ws.data.expiryTimer.unref();
  }
  const cookieSockets = new Set<ServerWebSocket<WsData>>();
  const closeCookieSockets = () => {
    for (const ws of cookieSockets) closeTokenSocket(ws);
  };
  logoutListeners.add(closeCookieSockets);

  function sendTokenEvent(ws: ServerWebSocket<WsData>, event: string, data: unknown): void {
    // Local or a machine's (#2764): each socket gets the merged map its token and kind may see.
    if (event === "terminal:owners") return sendTerminalOwners(ws);
    if (!socketAuthorized(ws)) return;
    const token = ws.data.tokenId ? accessTokens(deps).current(ws.data.tokenId) : null;
    // Below `full`, status events only (src/token-scopes.ts).
    if (token && (data = scopeEventData(token.scope, event, data)) === undefined) return;
    if (token && token.repoPaths !== null) {
      if (event === "held:changed")
        data = {
          count: deps.store.listHeldTasks().filter((h) => tokenRepoAllowed(token, h.input.repoPath))
            .length,
        };
      else if (!filterRepositoryEvent(event, data, (id) => tokenSessionAllowed(token, deps, id)))
        return;
    }
    ws.send(JSON.stringify({ event, data }), true);
  }
  // ── WebSocket upgrades: /events, /pty/<id>, /browser-view/<id> ──────────────
  // Each returns the upgrade outcome (undefined = upgraded, a Response = refused); upgradeSocket
  // returns null for any other path, which falls through to the HTTP app.
  type Upgrader = Server<WsData>;
  const wsOriginRefusal = (req: Request): Response | null =>
    originAllowed(
      req.headers.get("Origin"),
      config.allowedOriginHosts,
      { base: config.previewPortBase, count: config.previewPortCount },
      requestHosts(req),
    )
      ? null
      : new Response("forbidden: origin not allowed", { status: 403 });
  const upgradeWith = (req: Request, server: Upgrader, data: WsData): Response | undefined => {
    if (!data.tokenId && config.cookieSecret) {
      const v = verifySessionCookie(config.cookieSecret, req.headers.get("cookie"));
      if (v.ok) data.cookieExp = v.exp;
    }
    return server.upgrade(req, { data })
      ? undefined
      : new Response("upgrade failed", { status: 500 });
  };
  function upgradePty(
    req: Request,
    url: URL,
    server: Upgrader,
    tokenId: string | undefined,
    id: string,
  ): Response | undefined {
    const s = deps.store.get(id);
    // attach at the client's actual terminal size so the very first paint
    // matches; otherwise herdr renders the pane at the default 100×30 and the
    // view stays mis-sized until a follow-up resize forces a TUI repaint.
    const { cols, rows } = parseTermDims(
      url.searchParams.get("cols"),
      url.searchParams.get("rows"),
    );
    const resume = url.searchParams.get("resume") === "1";
    // A session mirrored from a connected machine (#2764): its terminal is bridged there once the
    // socket opens. Reached only past checkAuth's `full` scope gate and the repository boundary.
    if (!s && deps.remoteSessions?.has(id)) {
      const client = parseTerminalClient(url.searchParams);
      return upgradeWith(req, server, {
        kind: "remote-pty",
        tokenId,
        id,
        cols,
        rows,
        resume,
        client,
      });
    }
    if (!s) return new Response("no session", { status: 404 });
    return upgradeWith(req, server, {
      kind: "pty",
      tokenId,
      id: s.id,
      terminalId: s.herdrAgentId,
      cols,
      rows,
      resume,
      client: parseTerminalClient(url.searchParams),
    });
  }
  function upgradeBrowserView(
    req: Request,
    server: Upgrader,
    tokenId: string | undefined,
    id: string,
  ): Response | undefined {
    const gate = gateBrowserView(deps, id);
    if (!gate.ok) return gate.response;
    return upgradeWith(req, server, { kind: "browser-view", tokenId, id, repoPath: gate.repoPath });
  }
  function upgradeSocket(
    req: Request,
    url: URL,
    server: Upgrader,
    tokenId: string | undefined,
  ): Response | undefined | null {
    const pty = url.pathname.match(/^\/pty\/([^/]+)$/);
    const view = url.pathname.match(/^\/browser-view\/([^/]+)$/);
    if (url.pathname !== "/events" && !pty && !view) return null;
    const refused = wsOriginRefusal(req);
    if (refused) return refused;
    if (pty) return upgradePty(req, url, server, tokenId, pty[1]!);
    if (view) return upgradeBrowserView(req, server, tokenId, view[1]!);
    const localOnly = url.searchParams.get("host") === "local";
    return upgradeWith(req, server, {
      kind: "events",
      tokenId,
      localOnly,
      peer: localOnly ? parseMirrorClaim(req.headers) : undefined,
    });
  }
  // Browser View (#2881): one CdpPipe client per operator socket, attached to the repo's browser.
  function openBrowserViewSocket(ws: ServerWebSocket<WsData & { kind: "browser-view" }>): void {
    const manager = deps.sharedBrowser;
    if (!manager) {
      ws.close(1011, "shared browser unavailable");
      return;
    }
    const prev = browserViewOwners.get(ws.data.id);
    browserViewOwners.set(ws.data.id, ws);
    if (prev && prev !== ws) prev.close(BROWSER_VIEW_TAKEN_OVER, "taken over");
    let closed = false;
    const sink = {
      send: (text: string) => {
        if (closed || !socketAuthorized(ws)) return;
        ws.send(text);
        // Frames are ack-paced, so a backlog means the client stopped reading.
        if (ws.getBufferedAmount() > BROWSER_VIEW_MAX_BUFFERED_BYTES)
          sink.close(1009, "client not reading");
      },
      close: (code?: number, reason?: string) => {
        if (closed) return;
        closed = true;
        ws.close(code, reason?.slice(0, 100));
      },
    };
    ws.data.view = openBrowserView(manager, ws.data.repoPath, ws.data.id, sink);
  }
  // last time the operator typed into each session's live PTY (issue #1022 seam).
  // In-memory + throttled; pruned in the pty close() handler. Consumed by nothing
  // yet — a future stage-and-apply guard reads it via getLastOperatorKeystrokeAt.
  const operatorKeystrokes = new Map<string, number>();
  // terminals that recently fell off the socket path — memo so a reconnect within the
  // TTL retries node-pty directly instead of re-attempting (and re-failing) the socket.
  const socketTerminalFailures = new Map<string, number>();
  async function openPtySocket(ws: ServerWebSocket<WsData & { kind: "pty" }>): Promise<void> {
    // Don't attach a terminal whose herdr agent is gone: attaching would make
    // herdr reply agent_not_found and the client would reconnect-loop on it.
    // A "done" status only means the agent finished its turn (idle at the
    // prompt) — its herdr pane may still be alive and attachable. So gate on
    // herdr LIVENESS, not on status: block only when the session is missing,
    // archived, or its herdr agent is no longer listed by `herdr agent list`.
    const cur = deps.store.get(ws.data.id);
    if (!cur || cur.status === "archived") {
      ws.close(PTY_GONE_CODE, "ended");
      return;
    }
    // Queue client frames while herdr is listed off-loop (#3127); flushed into whichever bridge
    // attaches below.
    ws.data.awaitingFirstFrame = true;
    ws.data.pendingInput = [];
    // Resolve the live agent by STABLE key (cwd), not the id captured at upgrade:
    // a herdr restart reassigns terminalIds, so the stored one can be briefly stale.
    const attach = await livePtyAttach(cur, deps.herdr);
    if (ws.readyState !== WebSocket.OPEN) return; // client left while herdr answered
    if (attach === null) {
      ws.close(PTY_GONE_CODE, "ended");
      return;
    }
    const tid = attach.terminalId;
    ws.data.terminalId = tid; // keep close()'s ptyOwners cleanup keyed on the same id
    const prev = ptyOwners.get(tid);
    // A client resuming a stream it paused while hidden (#3035) must not steal the terminal from
    // a device that attached meanwhile: refuse with "superseded" so it parks behind the owner,
    // exactly as if that device had bumped it. Unclaimed, so close() leaves ownership alone.
    if (ws.data.resume && prev && prev !== ws) {
      ws.close(PTY_SUPERSEDED_CODE, "superseded");
      return;
    }
    // single owner per terminal: claim it, then bump the previous owner
    // with a "superseded" close so it parks instead of fighting back.
    ptyOwners.set(tid, ws);
    deps.events.emit("terminal:owners", terminalOwners());
    if (prev && prev !== ws) prev.close(PTY_SUPERSEDED_CODE, "superseded");
    // The assistant's view is its owner's (#3161): a claim drops the previous owner's report. This
    // client's lands with its first `\x00view:` frame, which it sends on open — after this claim.
    if (isOperatorAssistant(cur)) deps.assistantView?.set(cur.id, null);
    const sock = {
      send: (d: string | Uint8Array) => (socketAuthorized(ws) ? ws.send(d, true) : 0),
      close: () => ws.close(),
    };
    const kind = pickTerminalBridgeKind({
      herdrSocketTerminal: config.herdrSocketTerminal,
      herdrSocketActive: deps.herdrSocketActive,
      paneTarget: attach.paneTarget,
      recentlyFailed: recentlyFailed(socketTerminalFailures, tid, Date.now()),
      terminalSession: !!cur.terminal,
    });
    // Narrowed alias: the hook closures below run asynchronously, after which TS can no
    // longer see that `ws.data.kind === "pty"` still holds (it never changes, but control
    // flow narrowing doesn't survive a closure boundary) — `data` keeps them type-checked.
    const data = ws.data as Extract<WsData, { kind: "pty" }>;
    // node-pty attach (and its socket→node-pty fallback) target the pane_id on 0.7.5; the
    // socket bridge already targets paneTarget. See nodePtyAttachTarget.
    if (cur.terminal && attach.paneTarget) {
      data.cleanControl = new CleanTerminalControl(
        attach.paneTarget,
        new HerdrSocketClient(),
        () => ws.readyState === WebSocket.OPEN && ptyOwners.get(tid) === ws && socketAuthorized(ws),
        (frame) => ws.send(frame),
      );
    }
    const ptyTarget = nodePtyAttachTarget(attach, tid);
    const flushPending = (b: PtyBridge | SocketPtyBridge) => {
      if (!socketAuthorized(ws)) {
        data.pendingInput = [];
        return;
      }
      for (const f of data.pendingInput ?? []) b.write(f);
      data.pendingInput = [];
      if (data.pendingCleanControl) {
        data.cleanControl?.handle(data.pendingCleanControl);
        data.pendingCleanControl = undefined;
      }
    };
    if (kind === "node-pty") {
      const b = new PtyBridge(ptyTarget, sock);
      data.bridge = b;
      b.open(data.cols, data.rows);
      data.awaitingFirstFrame = false;
      flushPending(b);
    } else {
      const sb = new SocketPtyBridge(attach.paneTarget!, sock, {
        onFirstFrame: () => {
          recordSocketAttach();
          console.info(`[herdr] socket terminal attached ${tid}`);
          data.awaitingFirstFrame = false;
          flushPending(data.bridge!);
        },
        onFallback: () => {
          if (!socketAuthorized(ws)) return;
          // A clean-terminal pane has no node-pty fallback (agent attach refuses it) —
          // surface "ended" instead of a guaranteed agent_not_found reconnect loop.
          if (cur.terminal) {
            ws.close(PTY_GONE_CODE, "ended");
            return;
          }
          recordFallback();
          console.info(`[herdr] socket terminal → node-pty fallback ${tid}`);
          socketTerminalFailures.set(tid, Date.now());
          const nb = new PtyBridge(ptyTarget, sock);
          data.bridge = nb;
          data.awaitingFirstFrame = false;
          nb.open(data.cols, data.rows);
          flushPending(nb);
        },
        onGone: () => {
          ws.close(PTY_GONE_CODE, "ended");
        },
        onAbnormalExit: () => {
          // The failure memo only exists to steer AGENT terminals back to node-pty; a
          // clean terminal has no such fallback, so don't stamp it.
          if (!cur.terminal) socketTerminalFailures.set(tid, Date.now());
        },
      });
      data.bridge = sb;
      sb.open(data.cols, data.rows);
    }
  }
  // A mirrored session's terminal (#2764): bridged to its machine, which attaches it, enforces the
  // single owner and reports gone — its close codes reach this socket unchanged. An unreachable
  // machine closes it with PTY_MACHINE_UNREACHABLE_CODE; nothing is ever attached locally instead.
  function openRemotePtySocket(ws: ServerWebSocket<WsData & { kind: "remote-pty" }>): void {
    const { id, cols, rows, resume, client } = ws.data;
    const sink = {
      send: (data: string | Uint8Array) => {
        if (socketAuthorized(ws)) ws.send(data, true);
      },
      close: (code?: number, reason?: string) => ws.close(code, reason),
    };
    const attach = { cols, rows, clientKind: client.kind, clientPlatform: client.platform, resume };
    ws.data.terminal = deps.remoteSessions?.openTerminal(id, sink, attach);
  }
  // Presence frame: the page reports focus+visibility so push delivery
  // can suppress OS banners while a window is actively in use.
  function onEventsMessage(ws: ServerWebSocket<WsData>, msg: string | Buffer): void {
    try {
      const m = JSON.parse(typeof msg === "string" ? msg : msg.toString());
      if (m?.type === "presence") {
        deps.presence?.set(ws, !!m.active);
        if (m.active === true) sendTerminalOwners(ws);
      }
    } catch {
      /* best-effort: a malformed client frame is dropped; the socket stays usable */
    }
  }
  function onBrowserViewMessage(
    ws: ServerWebSocket<WsData & { kind: "browser-view" }>,
    msg: string | Buffer,
  ): void {
    if (typeof msg !== "string") ws.close(1003, "binary frames not supported");
    else ws.data.view?.handle(msg);
  }
  function onSocketOpen(ws: ServerWebSocket<WsData>): void {
    if (!socketAuthorized(ws)) return;
    if (ws.data.tokenId) {
      ws.data.authUnsub = accessTokens(deps).onChange((id) => {
        if (id === ws.data.tokenId) closeTokenSocket(ws);
      });
      armTokenExpiry(ws);
    } else if (ws.data.cookieExp !== undefined) {
      cookieSockets.add(ws);
      armCookieExpiry(ws);
    }
    if (ws.data.kind === "events") {
      const unsub = deps.events.subscribe((event, data) => sendTokenEvent(ws, event, data));
      ws.data.unsub = unsub;
      sendTerminalOwners(ws);
      if (!ws.data.localOnly) {
        // Mirrored sessions travel on their own channel, never through `deps.events`, so no
        // server-side listener ever acts on them; only dashboards receive them.
        ws.data.unsubRemote = deps.remoteSessions?.subscribe((event, data) =>
          sendTokenEvent(ws, event, data),
        );
        // A live /events socket = a dashboard is open (regardless of focus), so
        // background pollers should run warm. `close` drops it again.
        deps.presence?.connect(ws);
      } else if (ws.data.peer) {
        // Another Shepherd mirroring this one: listed while this socket is open (#3056).
        incomingMirrors(deps).open(ws, {
          ...ws.data.peer,
          tokenId: ws.data.tokenId ?? null,
          since: Date.now(),
        });
      }
    } else if (ws.data.kind === "browser-view") {
      openBrowserViewSocket(ws as ServerWebSocket<WsData & { kind: "browser-view" }>);
    } else if (ws.data.kind === "remote-pty") {
      openRemotePtySocket(ws as ServerWebSocket<WsData & { kind: "remote-pty" }>);
    } else {
      const pty = ws as ServerWebSocket<WsData & { kind: "pty" }>;
      void openPtySocket(pty).catch((err) => {
        console.warn(`[pty] attach failed for ${pty.data.id}:`, err);
        pty.close(PTY_GONE_CODE, "ended");
      });
    }
  }
  function acceptAssistantKeystroke(id: string, frame: string): boolean {
    const assistant = deps.store.get(id);
    if (assistant?.operatorAssistant && isOperatorKeystroke(frame)) {
      if (
        !config.assistantRuntime.enabled ||
        deps.service.assistantSwitchStates?.()[assistant.id]?.status === "switching"
      )
        return false;
      if (frame.includes("\r")) {
        deps.store.deleteSetting(`assistantHandoff:${assistant.id}`);
        deps.store.deleteSetting(`assistantFailover:${assistant.id}`);
      }
      deps.store.setSetting(`assistantMarker:${assistant.id}`, "sent");
    }
    return true;
  }
  function onSocketMessage(ws: ServerWebSocket<WsData>, msg: string | Buffer): void {
    if (!socketAuthorized(ws)) return;
    if (ws.data.kind === "events") return onEventsMessage(ws, msg);
    if (ws.data.kind === "browser-view")
      return onBrowserViewMessage(ws as ServerWebSocket<WsData & { kind: "browser-view" }>, msg);
    // Verbatim, text or binary: the machine's own pty handler reads the frame.
    if (ws.data.kind === "remote-pty") {
      ws.data.terminal?.write(msg);
      return;
    }
    const frame = typeof msg === "string" ? msg : msg.toString();
    // Shell navigation is a private control channel, never input (even for agent sockets,
    // malformed messages, or a control sent while attach is still awaiting its first frame).
    if (frame.startsWith(CLEAN_TERMINAL_PREFIX)) {
      if (ws.data.awaitingFirstFrame) ws.data.pendingCleanControl = frame.slice(0, 2049);
      else ws.data.cleanControl?.handle(frame);
      return;
    }
    if (takeViewFrame(ws as ServerWebSocket<WsData & { kind: "pty" }>, frame)) return;
    if (!acceptAssistantKeystroke(ws.data.id, frame)) return;
    markPtyEvent("in");
    // Stamp the operator-activity seam only for genuine keystrokes — the same
    // stream carries \x00resize: control frames that storm on mobile (#1022).
    if (isOperatorKeystroke(frame))
      stampOperatorKeystroke(operatorKeystrokes, ws.data.id, Date.now());
    if (ws.data.awaitingFirstFrame) (ws.data.pendingInput ??= []).push(frame);
    else ws.data.bridge?.write(frame);
  }
  function onSocketClose(ws: ServerWebSocket<WsData>): void {
    cookieSockets.delete(ws);
    ws.data.authUnsub?.();
    if (ws.data.expiryTimer) clearTimeout(ws.data.expiryTimer);
    if (ws.data.kind === "events") {
      ws.data.unsub?.();
      ws.data.unsubRemote?.();
      deps.presence?.drop(ws);
      incomingMirrors(deps).close(ws);
    } else if (ws.data.kind === "browser-view") {
      // only drop ownership if still the owner (a newer view may have taken over)
      if (browserViewOwners.get(ws.data.id) === ws) browserViewOwners.delete(ws.data.id);
      ws.data.view?.close();
    } else if (ws.data.kind === "remote-pty") {
      ws.data.terminal?.close();
    } else {
      // only drop ownership if we're still the owner (a newer client may have
      // already claimed this terminal before our close fired)
      if (ptyOwners.get(ws.data.terminalId) === ws) {
        ptyOwners.delete(ws.data.terminalId);
        deps.events.emit("terminal:owners", terminalOwners());
        // No owner, no view (#3161): a message sent now didn't come from a Shepherd window.
        deps.assistantView?.set(ws.data.id, null);
      }
      operatorKeystrokes.delete(ws.data.id); // don't let the seam map grow unbounded
      pruneSocketTerminalFailures(socketTerminalFailures, Date.now());
      ws.data.cleanControl?.close();
      ws.data.bridge?.close();
    }
  }
  const options: Bun.Serve.Options<WsData> = {
    port,
    hostname: config.host,
    // Bun's 128 MiB default would reject screen-recording uploads at the transport
    // layer, before the app-level MAX_UPLOAD_BYTES check ever runs.
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    fetch(req, server) {
      const ip = server.requestIP(req);
      requestPeers.set(req, ip?.address ?? "unknown");
      if (ip)
        requestSockets.set(req, { address: ip.address, port: ip.port, serverPort: server.port! });
      const authErr = checkAuth(req, deps);
      if (authErr instanceof Response) return authErr;
      const tokenId = authErr?.id;

      const url = new URL(req.url);
      const boundaryErr = requestBoundaryError({
        req,
        url,
        parts: url.pathname.split("/").filter(Boolean),
        deps,
        token: authErr,
      });
      if (boundaryErr) return boundaryErr;
      const upgraded = upgradeSocket(req, url, server, tokenId);
      if (upgraded !== null) return upgraded;
      // Lift Bun's 10s idle timeout for the known-slow routes (see slowRequestTimeoutSec) so a long
      // handler can't have its connection reset out from under it. Other endpoints unchanged.
      const slowSec = slowRequestTimeoutSec(req, url);
      if (slowSec !== null) server.timeout(req, slowSec);
      return app.fetch(req);
    },
    // Each handler is registered with the loop watchdog, like HTTP requests and timer ticks, so a
    // stall report names socket work instead of "in flight: none" (#3170).
    websocket: {
      perMessageDeflate: true,
      open: (ws) => withOp(`WS open ${ws.data.kind}`, () => onSocketOpen(ws)),
      message: (ws, msg) => withOp(`WS message ${ws.data.kind}`, () => onSocketMessage(ws, msg)),
      close: (ws) => withOp(`WS close ${ws.data.kind}`, () => onSocketClose(ws)),
    },
  };
  const server = Bun.serve<WsData>(options);
  if (!opts.loopbackV6 || !needsLoopbackV6(config.host) || !loopbackV6Available()) return server;
  return withLoopbackV6(server, options);
}

/** Also serve `options` on `[::1]` at `server`'s port; stopping `server` stops that companion
 *  too. If the `[::1]` bind fails, `server` is stopped and an error naming `[::1]:<port>` is
 *  thrown (the bind error as its `cause`). */
function withLoopbackV6(server: Server<WsData>, options: Bun.Serve.Options<WsData>) {
  const port = server.port!;
  let companion: Server<WsData>;
  try {
    companion = serveLoopbackV6(options, port);
  } catch (err) {
    void server.stop(true).catch(() => {
      /* best-effort: server already gone */
    });
    throw new Error(`Failed to listen on [::1]:${port} alongside ${config.host}:${port}`, {
      cause: err,
    });
  }
  const stopPrimary = server.stop.bind(server);
  server.stop = async (closeActiveConnections?: boolean) => {
    await Promise.all([
      stopPrimary(closeActiveConnections),
      companion.stop(closeActiveConnections),
    ]);
  };
  return server;
}
