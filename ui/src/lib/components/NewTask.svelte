<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import { flushSync, onMount, tick, untrack } from "svelte";
  import { usesPromptFile } from "../../../../shared/prompt-delivery";
  import { MediaQuery } from "svelte/reactivity";
  import {
    listRepos,
    listBranches,
    pickBaseBranch,
    branchStatus,
    initEmptyCommit,
    getCommands,
    getEpics,
    uploadFile,
    isPreviewBlocked,
    syncFork,
    shapeTask as apiShapeTask,
    composeTaskBrief,
    cancelSpawn,
    getIssue,
    previewPlacement,
    deriveRequirements,
    promptHint,
    ApiError,
  } from "#lib/api.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { getLocale } from "#lib/i18n.js";
  import { handleImagePaste } from "#lib/clipboard.js";
  import {
    type Issue,
    type IssueRef,
    type AgentProvider,
    type ProviderTokenConstraint,
    type PlacementPreview,
    type RequirementsDerivation as Derivation,
    type RepoEntry,
    type SandboxProfile,
    type SlashCommand,
    type Steer,
    type RawAnswer,
    type ShapeRound as ShapeRoundData,
    type SpawnPhase,
    type SpawnProgress,
  } from "#lib/types.js";
  import {
    matchSlashTrigger,
    filterCommands,
    applyCommandPick,
    applyMentionPick,
    commandInvocation,
    commandInvocationName,
    commandProviders,
  } from "#lib/slash.js";
  import { matchIssueTrigger } from "#lib/issue-trigger.js";
  import { keyboardOccluded } from "#lib/keyboard-scroll.js";
  import { steers } from "#lib/steers.svelte.js";
  import { steerAppliesToRepo, steerRepoNames } from "#lib/steer-scope.js";
  import { settingsSource } from "#lib/settings-source.svelte.js";
  import { matchRepoForLinks } from "#lib/github-link.js";
  import RepoSelect from "./RepoSelect.svelte";
  import PromptSources from "./PromptSources.svelte";
  import SlashCommandMenu from "./SlashCommandMenu.svelte";
  import IssueSearchMenu from "./IssueSearchMenu.svelte";
  import MicButton from "./MicButton.svelte";
  import BaseRepairNotice from "./new-task/BaseRepairNotice.svelte";
  import AttachmentChip from "./new-task/AttachmentChip.svelte";
  import RunSettingsGroups from "./new-task/RunSettingsGroups.svelte";
  import MobileEngineSheet from "./new-task/MobileEngineSheet.svelte";
  import Keycap from "./new-task/Keycap.svelte";
  import KeymapSheet from "./new-task/KeymapSheet.svelte";
  import FirstTaskAutomationConfirm from "./FirstTaskAutomationConfirm.svelte";
  import PullIndicator from "./PullIndicator.svelte";
  import { pullToCommand, type PullToCommandOptions } from "#lib/actions/pullToCommand.js";
  import type { PullStage } from "#lib/pull-gesture.js";
  import { ariaKeyshortcuts, modLabel } from "#lib/keymap/chord.js";
  import { createHoldReveal } from "#lib/keymap/hold.svelte.js";
  import { scrimIn, scrimOut } from "#lib/keymap/motion.js";
  import { keymapEntry, matchKeymap } from "#lib/keymap/newTask.js";
  import type { ComposeMode, NewTaskKeymapCtx } from "#lib/keymap/types.js";
  import { dialog } from "#lib/a11yDialog.js";
  import { machines as machineStore } from "#lib/machines.svelte.js";
  import { repoConfig } from "#lib/reviews.svelte.js";
  import { repoPinnedProvider } from "#lib/repo-cli.js";
  import { repoBootstrap } from "#lib/repo-bootstrap.svelte.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import { m } from "#lib/paraglide/messages.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import type { TooltipExplanation } from "#lib/tooltips/content.js";
  import {
    epicModeExplanation,
    plainModeExplanation,
    bootstrapModeExplanation,
    researchModeExplanation,
    runOnExplanation,
  } from "#lib/tooltips/explanations.js";
  import { viewerCache } from "#lib/viewer-cache.svelte.js";
  import { assignedOthers } from "./issues-panel";
  import { projectIcons } from "#lib/projectIcons.svelte.js";
  import { modelOptionLabel } from "#lib/model-guidance.js";
  import { configuredModelLabel } from "#lib/model-label.js";
  import { selectedProviderCapacity } from "#lib/components/usage-gauges.js";
  import { elapsed } from "#lib/format.js";
  import { deriveReadiness } from "./new-task/readiness";
  import { predecessorOptions, type StartWhen } from "./new-task/start-when";
  import StartWhenField from "./new-task/StartWhen.svelte";
  import {
    hintApplies,
    shapeBlocker,
    shapeOffered,
    shapeErrorKey,
    HINT_DEBOUNCE_MS,
    type ShapeFailure,
  } from "./new-task/shape";
  import ShapeRound from "./ShapeRound.svelte";
  import {
    preselectModel,
    preselectEffort,
    reseedRunConfig,
    normalizeRunConfig,
    modelForManualProviderChange,
    modelSettingFor as resolveModelSetting,
    effortSettingFor as resolveEffortSetting,
    executionEffortSettingFor,
  } from "./new-task/run-config";
  import { effortAvailableForProvider } from "#lib/effort-guidance.js";
  import { IssueData } from "./new-task/issue-data.svelte";
  import VideoBriefNotice from "./new-task/VideoBriefNotice.svelte";
  import { hasVideoAttachment, VideoSkillInventory } from "./new-task/video-skill.svelte";
  import type { GitState, Session, UsageLimits } from "#lib/types.js";
  import { stashDraft, takeDraft } from "./new-task/draft-stash";
  import {
    configuredTaskMachines,
    keyedSend,
    machineLabel,
    needsClone,
    pendingAfter,
    placementFailureMessage,
    runOnFailureMessage,
    runOnMachines,
    type PendingSend,
  } from "./new-task/run-on";
  import PlacementStrip from "./new-task/PlacementStrip.svelte";

  type TaskAttachment = {
    path: string;
    name: string;
    previewFile?: File;
  };

  type QueuedUpload = {
    file: File;
  };

  let {
    onsubmit,
    onclose,
    onclone,
    onfork,
    onherdrrepair,
    suspended = false,
    onnewproject,
    initialPrompt,
    initialRepoPath,
    initialIssue,
    initialModel,
    initialEffort,
    initialExecutionEffort,
    defaultAgentProvider = "claude",
    defaultModel,
    defaultCodexModel,
    defaultEffort,
    defaultClaudeEffort,
    defaultCodexEffort,
    defaultExecutionEffort,
    relaunch = false,
    editHeld = false,
    initialBaseBranch,
    relaunchIssueNumber,
    initialImages,
    initialAgentProvider,
    initialPlanGate,
    initialAutopilot,
    initialSandboxProfile,
    initialResearch = false,
    initialEpicAuthoring = false,
    initialPlain = false,
    initialBootstrap = false,
    usageLimits = null,
    holdLikely = false,
    sessions = [],
    git = {},
    spawnProgress = null,
    restoreDraft = false,
    ondiscarddraft,
    autostart = false,
  }: {
    onsubmit: (input: {
      repoPath: string;
      baseBranch: string;
      prompt: string;
      agentProvider?: AgentProvider;
      model: string | null;
      effort: string | null;
      /** Plan-gated execution effort (#3434); null = same as planning, or no plan gate. */
      executionEffort: string | null;
      images: string[];
      attachmentNames?: string[];
      issueRef?: IssueRef;
      launchUiState?: {
        researchChecked: boolean;
        planGateChecked: boolean;
        autopilotChecked: boolean;
        epicAuthoringChecked?: boolean;
      };
      planGateEnabled: boolean | null;
      autopilotEnabled: boolean | null;
      sandboxProfile?: SandboxProfile;
      research: boolean;
      epicAuthoring: boolean;
      force?: boolean;
      /** Correlates this create with its `spawn:progress` events + the cancel route. */
      spawnId?: string;
      /** The machine to start on (#2763); absent = chosen by the server while a machine is
       *  connected (#2772), else this machine. */
      target?: { instanceId: string };
      /** Capabilities the machine that runs it must have (#2770, #2772). */
      requirements?: string[];
      /** Wait until fewer agents are working. */
      queue?: boolean;
      /** Wait until this session's PR has merged. */
      afterSession?: string;
      /** Transport, like `spawnId`: the Idempotency-Key of a create while machines are connected. */
      dispatchKey?: string;
    }) => Promise<void> | void;
    onclose?: () => void;
    onclone?: () => void;
    onfork?: () => void;
    onherdrrepair?: () => void;
    suspended?: boolean;
    onnewproject?: () => void;
    initialPrompt?: string;
    initialRepoPath?: string;
    initialIssue?: Issue;
    initialModel?: string;
    initialEffort?: string;
    /** Seed the execution-effort picker (relaunch / edit-held); "default" = same as planning. */
    initialExecutionEffort?: string;
    defaultAgentProvider?: AgentProvider;
    defaultModel?: string;
    defaultCodexModel?: string;
    defaultEffort?: string;
    /** Per-engine default effort ("inherit" follows `defaultEffort`). */
    defaultClaudeEffort?: string;
    defaultCodexEffort?: string;
    /** Global plan-gated execution effort ("default" = same as planning). */
    defaultExecutionEffort?: string;
    relaunch?: boolean;
    editHeld?: boolean;
    initialBaseBranch?: string;
    relaunchIssueNumber?: number | null;
    initialImages?: { path: string; name: string }[];
    initialAgentProvider?: AgentProvider;
    /** Seed the per-task plan-gate override (editing a held task). A concrete boolean
     *  pins it (explicit override); null/undefined leaves it inheriting the repo default. */
    initialPlanGate?: boolean | null;
    initialAutopilot?: boolean | null;
    initialSandboxProfile?: SandboxProfile | null;
    initialResearch?: boolean;
    initialEpicAuthoring?: boolean;
    initialPlain?: boolean;
    initialBootstrap?: boolean;
    usageLimits?: UsageLimits | null;
    holdLikely?: boolean;
    /** This machine's and connected machines' sessions with their PR state: the tasks a new one
     *  can wait for. */
    sessions?: readonly Session[];
    git?: Record<string, GitState>;
    /** Live phase of the spawn this dialog is waiting on, from the `spawn:progress` WS event.
     *  Passed in rather than read off the store so this component stays store-free. */
    spawnProgress?: SpawnProgress | null;
    /** A plain open (no seed of its own): reopen a draft dismissed within the grace window. */
    restoreDraft?: boolean;
    /** "Discard & new task" on a restored draft: the parent remounts a fresh composer. */
    ondiscarddraft?: () => void;
    /** Submit the seeded task without a click once the composer is ready (New Project's
     *  "Create & start"). Every gate a click passes still applies. */
    autostart?: boolean;
  } = $props();

  // One-shot: an accidentally dismissed composer comes back as the operator left it.
  // svelte-ignore state_referenced_locally
  const draft = restoreDraft ? takeDraft() : null;
  // The repo the composer opened on — the restored draft's, else the seeded one.
  // svelte-ignore state_referenced_locally
  const seedRepoPath = draft ? draft.repoPath : initialRepoPath;

  /** Short editable seed so the user only adds deltas; the body rides out-of-band. */
  function issueTemplate(issue: Issue): string {
    return m.newtask_issue_prompt_template({ number: issue.number, title: issue.title });
  }

  // intentional one-time seed; NewTask remounts per open
  // svelte-ignore state_referenced_locally
  let prompt = $state(
    draft?.prompt ?? initialPrompt ?? (initialIssue ? issueTemplate(initialIssue) : ""),
  );
  /** True when the prompt opens with the `/design` command itself — not a word that merely
   *  starts with "design" (`/designer …`). */
  function isDesignPrompt(text: string): boolean {
    return /^\/design(?:\s|$)/.test(text.trimStart());
  }
  // The attached issue: its body is sent separately, NOT dumped into the prompt.
  // svelte-ignore state_referenced_locally
  let issueRef = $state<Issue | null>(draft ? draft.issueRef : (initialIssue ?? null));
  // The repoPath in effect when issueRef was attached. Guards BOTH the "assigned to X"
  // notice (#1694) AND the activeIssue predicate below: an in-dialog repo switch doesn't
  // clear the attachment, and Issue carries no repoPath, so without this a repo-A issue
  // would satisfy readiness / ride the payload for a repo-B submission.
  // svelte-ignore state_referenced_locally
  let attachedRepoPath = $state<string | null>(
    draft ? draft.attachedRepoPath : initialIssue ? (initialRepoPath ?? "") : null,
  );
  // intentional one-time seed; NewTask remounts per open
  let repoPath = $state(seedRepoPath ?? "");
  // seeds once from initialBaseBranch; later branch loads / repo switches drive it
  // (see the seededBase one-shot below) — intentionally captures the initial value
  // svelte-ignore state_referenced_locally
  let baseBranch = $state(draft?.baseBranch ?? initialBaseBranch ?? "main");
  // One-shot: keep the seeded base on the initial repo's first branch load, then
  // let the repo's current branch win on every subsequent load / repo switch.
  // svelte-ignore state_referenced_locally
  let seededBase = $state(draft != null || initialBaseBranch != null);
  // Seeds once from the overlay-resolved default CLI. The overlay may route a fresh
  // task to a ready alternate provider when the configured default would hit a
  // usage hold; explicit relaunch/edit-held seeds still win and preserve the task.
  // svelte-ignore state_referenced_locally
  let agentProvider = $state<AgentProvider>(
    draft?.agentProvider ?? initialAgentProvider ?? defaultAgentProvider,
  );
  // #3441: the once-seeded global CLI an "inherit" repo falls back to on a repo switch — kept
  // non-reactive so a later capacity suggestion never flips an open composer.
  // svelte-ignore state_referenced_locally
  const seededGlobalProvider = defaultAgentProvider;
  // A hand-picked CLI (select, or a CLI-specific command) survives repo switches.
  let providerTouched = $state(draft?.providerTouched ?? false);

  // Model/effort preselect + reseed + validity correction all live HERE (run-config.ts),
  // never in the conditionally-mounted settings component — a mobile session that never
  // opens the engine sheet still submits normalized values.
  // seeds the model picker once; the reseed $effect below re-derives it from the
  // repo/global default until the user picks one (modelTouched)
  // svelte-ignore state_referenced_locally
  let model = $state(
    draft?.model ??
      initialModel ??
      preselectModel(
        agentProvider === "codex" ? (defaultCodexModel ?? "gpt-5.6-sol") : defaultModel,
        agentProvider,
      ),
  );
  let modelTouched = $state(draft?.modelTouched ?? false);

  // svelte-ignore state_referenced_locally
  let effort = $state(
    draft?.effort ?? preselectEffort(initialEffort ?? effortSettingFor(agentProvider, "inherit")),
  );
  let effortTouched = $state(draft?.effortTouched ?? false);
  // Plan-gated execution effort (#3434): "default" = same as planning (no switch at Go). Seeded
  // and reseeded like `effort` (repo override → global) until touched; shown only with Plan Gate on.
  // svelte-ignore state_referenced_locally
  let executionEffort = $state(
    draft?.executionEffort ??
      preselectEffort(
        initialExecutionEffort ?? executionEffortSettingFor("inherit", defaultExecutionEffort),
      ),
  );
  let executionEffortTouched = $state(draft?.executionEffortTouched ?? false);
  // Relaunch + edit-held reuse this composer with a distinct title.
  const heading = $derived(
    editHeld
      ? m.newtask_edit_held_title()
      : relaunch
        ? m.newtask_relaunch_title()
        : m.newtask_title(),
  );
  // Plan gate: defaults to the selected repo's stored flag until the user toggles
  // it. `planGateTouched` pins a manual choice so switching repos doesn't clobber it.
  // svelte-ignore state_referenced_locally
  let planGate = $state(draft?.planGate ?? initialPlanGate ?? false);
  // svelte-ignore state_referenced_locally
  let planGateTouched = $state(draft?.planGateTouched ?? initialPlanGate != null);
  // Autopilot override: same seed-from-repo-default pattern.
  // svelte-ignore state_referenced_locally
  let autopilot = $state(draft?.autopilot ?? initialAutopilot ?? false);
  // svelte-ignore state_referenced_locally
  let autopilotTouched = $state(draft?.autopilotTouched ?? initialAutopilot != null);
  // Research task kind: web research → report PR or issue; mutually exclusive w/ plan-gate.
  // svelte-ignore state_referenced_locally
  let research = $state(draft?.research ?? initialResearch);
  // Epic-authoring task kind (issue #1507): guided shaping → EPIC draft.
  // svelte-ignore state_referenced_locally
  let epicAuthoring = $state(draft?.epicAuthoring ?? initialEpicAuthoring);
  // Plain task kind: the agent without guards — worktree, branch and tab only.
  // svelte-ignore state_referenced_locally
  let plain = $state(draft?.plain ?? initialPlain);
  // Bootstrap task kind (#3109): pinned stack + scaffold + guardrails as one PR to main.
  // svelte-ignore state_referenced_locally
  let bootstrap = $state(draft?.bootstrap ?? initialBootstrap);
  // Per-spawn sandbox override; "default" → omit (inherit the repo's configured profile).
  // svelte-ignore state_referenced_locally
  let sandboxProfile = $state<"default" | SandboxProfile>(
    draft?.sandboxProfile ?? initialSandboxProfile ?? "default",
  );
  let submitting = $state(false);
  let error = $state<string | null>(null);
  let herdrRepairRequired = $state(false);
  // re-invokes whichever action last failed (upload or create) from an inline Retry
  let retry = $state<(() => void) | null>(null);
  const errorAction = $derived(
    herdrRepairRequired && onherdrrepair
      ? { run: onherdrrepair, label: m.diagnostics_herdr_repair() }
      : retry
        ? { run: retry, label: m.common_retry() }
        : null,
  );
  // True while the first-task confirm step is shown (unconfirmed repo intercept)
  let confirmStep = $state(false);
  // Carries the `force` flag across the confirm step so confirming a first-task repo
  // replays the original intent, not a downgraded force=false.
  let pendingForce = $state(false);

  /** Every dismissal (backdrop, Escape, ✕) parks the composer's contents for a quick reopen.
   *  Relaunch/edit-held are not new tasks — their source reseeds them on the next open. */
  function dismiss() {
    confirmStep = false;
    if (!relaunch && !editHeld) {
      stashDraft({
        prompt,
        repoPath,
        baseBranch,
        issueRef,
        attachedRepoPath,
        images: [...images],
        agentProvider,
        providerTouched,
        model,
        modelTouched,
        effort,
        effortTouched,
        executionEffort,
        executionEffortTouched,
        planGate,
        planGateTouched,
        autopilot,
        autopilotTouched,
        research,
        epicAuthoring,
        plain,
        bootstrap,
        modeTouched,
        designPreselected,
        sandboxProfile,
      });
    }
    onclose?.();
  }

  function reason(e: unknown, fallback: string): string {
    const msg = e instanceof Error ? e.message.trim() : "";
    return msg || fallback;
  }

  // ── spawn progress ──────────────────────────────────────────────────────────
  // The create request answers only once the agent is running, and the bulk of that is spent
  // waiting for the agent to boot (see src/spawn-progress.ts). Until it answers this dialog can
  // only say "starting…", so these track WHAT it is waiting on — and, past the threshold, offer a
  // way out. The threshold is deliberately generous: a healthy start finishes well inside it, so
  // the panel only ever appears when there is something to explain.
  const SPAWN_SLOW_MS = 10_000;
  /** Set for the lifetime of one in-flight create; the key both the events and the cancel use. */
  let spawnId = $state<string | null>(null);
  let spawnStartedAt = $state(0);
  let spawnNow = $state(0);
  let spawnCanceling = $state(false);
  /** A cancelled start is not a failure — this renders a neutral note, never the error banner. */
  let spawnCanceled = $state(false);

  /** Progress for OUR create only: the event is broadcast, so another tab's spawn arrives here too. */
  const spawn = $derived(spawnId && spawnProgress?.spawnId === spawnId ? spawnProgress : null);
  const spawnElapsedMs = $derived(spawnStartedAt ? Math.max(0, spawnNow - spawnStartedAt) : 0);
  const spawnSlow = $derived(submitting && spawnElapsedMs >= SPAWN_SLOW_MS);
  // Past the server's 30s agent bound plus margin, the server has almost certainly answered — the
  // answer is stuck in transit (or the WS is down too). Say so rather than keep counting silently.
  const SPAWN_STALE_MS = 45_000;
  const spawnStale = $derived(submitting && spawnElapsedMs >= SPAWN_STALE_MS);

  // Runs only while a create is in flight. 250ms so the seconds counter ticks over cleanly
  // without the display lagging a beat behind the real elapsed time.
  $effect(() => {
    if (!submitting) return;
    spawnNow = Date.now();
    const timer = setInterval(() => (spawnNow = Date.now()), 250);
    return () => clearInterval(timer);
  });

  function phaseLabel(phase: SpawnPhase): string {
    switch (phase) {
      case "base":
        return m.newtask_spawn_phase_base();
      case "worktree":
        return m.newtask_spawn_phase_worktree();
      case "prompt":
        return m.newtask_spawn_phase_prompt();
      case "launch":
        return m.newtask_spawn_phase_launch();
      case "agent":
        return m.newtask_spawn_phase_agent();
    }
  }

  /** Why this phase can take a while — the answer to "why is it still going?". */
  function phaseWhy(phase: SpawnPhase): string {
    switch (phase) {
      case "base":
        return m.newtask_spawn_why_base();
      case "worktree":
        return m.newtask_spawn_why_worktree();
      case "prompt":
        return m.newtask_spawn_why_prompt();
      case "launch":
        return m.newtask_spawn_why_launch();
      case "agent":
        return m.newtask_spawn_why_agent();
    }
  }

  /** One decimal, in the viewer's locale — "1,2 s" in German, "1.2 s" in English. */
  function phaseSeconds(ms: number): string {
    const n = new Intl.NumberFormat(getLocale(), {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(ms / 1000);
    return m.newtask_spawn_seconds({ seconds: n });
  }

  function clock(ms: number): string {
    const total = Math.floor(ms / 1000);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  }

  /** Footer line while submitting: the live phase when we have one, else the plain label —
   *  a dropped WS connection costs the phase name, never the elapsed counter. */
  const spawnStatusText = $derived(
    submitting
      ? `${spawn ? phaseLabel(spawn.phase) : spawningLabel()} · ${clock(spawnElapsedMs)}`
      : spawningLabel(),
  );

  /** "starting…", or which machine it is starting on (#2763) — that machine reports no phases here. */
  function spawningLabel(): string {
    if (!sendingTo) return m.newtask_spawning();
    return sendingTo.clones
      ? m.newtask_runon_cloning({ machine: sendingTo.name, project: selectedRepoName })
      : m.newtask_runon_starting({ machine: sendingTo.name });
  }

  /** Ask the server to abandon this start. A `false` answer means the agent came up first, so the
   *  spawn is completing after all — re-enable the button rather than pretend it stopped. */
  async function cancelCurrentSpawn() {
    const id = spawnId;
    if (!id || spawnCanceling) return;
    spawnCanceling = true;
    const stopped = await cancelSpawn(id);
    if (!stopped) spawnCanceling = false;
  }

  function isSpawnCanceled(err: unknown): boolean {
    return err instanceof ApiError && err.code === "spawn_canceled";
  }
  let repos = $state<RepoEntry[]>([]);
  // Day count the server computed recentAgentCount over; drives the picker's label.
  let recentRepoWindowDays = $state(0);
  const selectedRepo = $derived(repos.find((r) => r.path === repoPath));
  const selectedRepoName = $derived(selectedRepo?.name ?? "");
  // Issue steers offered in the compose action row (same set as PromptSources' row menu).
  // With a settings source (#3967) its steers name ITS repos: resolve the pick by slug there.
  const selectedSteerNames = $derived(
    selectedRepo
      ? steerRepoNames(
          {
            path: selectedRepo.path,
            localName: selectedRepo.name,
            slug: selectedRepo.remoteSlug ?? null,
          },
          settingsSource.source?.repos ?? null,
        )
      : null,
  );
  const composeSteers = $derived(
    steers.list.filter((s) => s.onIssues && steerAppliesToRepo(s, selectedSteerNames)),
  );

  // ── Run on (#2763) and the automatic machine choice (#2772) ──────────────
  const machines = $derived(machineStore.list);
  const self = $derived(machineStore.self);
  let machinesLoaded = $state(false);
  let reposLoaded = $state(false);
  // Undefined follows the repo. Null is an explicit choice of Automatic.
  let runOnId = $state<string | null | undefined>();
  $effect(() => {
    // A manual selection belongs to just the current repo.
    void repoPath;
    runOnId = undefined;
  });
  const preferred = $derived(
    !editHeld && !relaunch
      ? configuredTaskMachines(machines, selectedRepo?.remoteSlug ?? null).find(
          (x) => x.instanceId === repoConfig.defaultTaskInstanceId[repoPath],
        )
      : undefined,
  );
  const followsDefault = $derived(!!preferred && runOnId === undefined);
  /** The task's requirements (#2770), edited as chips. */
  let requirements = $state<string[]>([]);
  /** The server's last preview of the choice, with the inputs it answers (`key`). */
  let preview = $state<{ key: string; value: PlacementPreview } | null>(null);
  let previewFailed = $state(false);
  const runOnOptions = $derived(runOnMachines(machines, selectedRepo?.remoteSlug));
  const manualId = $derived(runOnId ?? null);
  const manualUnavailable = $derived(
    !!manualId &&
      manualId !== self?.instanceId &&
      !runOnOptions.some((x) => x.instanceId === manualId),
  );
  const preferredOnline = $derived(
    runOnOptions.find((x) => x.instanceId === preferred?.instanceId),
  );
  const taskChecked = $derived.by(
    () => requirementsTouched || currentDerivation?.status === "derived",
  );
  // Do not dispatch chips derived from an earlier version of the prompt on an early start.
  const taskRequirements = $derived(followsDefault && !taskChecked ? [] : requirements);
  const hasMachines = $derived(machines.length > 0);
  const candidatesKey = $derived(
    JSON.stringify(machines.map((x) => [x.instanceId, x.status, x.released])),
  );
  const previewKey = $derived(
    JSON.stringify([
      repoPath.trim(),
      taskRequirements,
      manualId,
      candidatesKey,
      followsDefault ? [preferred?.instanceId, taskChecked] : null,
    ]),
  );
  const answer = $derived(preview?.key === previewKey ? preview.value : null);
  // When the task starts. Not part of a dismissed draft: every open begins at "now".
  let startWhen = $state<StartWhen>("now");
  let afterId = $state<string | null>(null);
  const startWhenShown = $derived(!editHeld && !relaunch && !autostart);
  const predecessors = $derived(predecessorOptions(sessions, git, repoPath.trim()));
  // A picked task that merged or was archived meanwhile is no longer on offer.
  const predecessor = $derived(predecessors.find((p) => p.id === afterId)?.id ?? null);
  /** Waits for another task, so it runs on that task's machine: the machine choice doesn't apply. */
  const followsTask = $derived(startWhen === "after");
  const runOnAvailable = $derived(
    !editHeld && !relaunch && (manualId !== null || (hasMachines && answer?.active !== false)),
  );
  const runOnShown = $derived(runOnAvailable && !followsTask);
  // Before the task has been read, a generic ranking must not displace a live default.
  const currentPreview = $derived(
    followsDefault && preferredOnline && !taskChecked ? null : answer,
  );
  const pickedId = $derived(
    followsDefault
      ? (currentPreview?.placement?.target.instanceId ??
          preferredOnline?.instanceId ??
          self?.instanceId ??
          null)
      : manualId,
  );
  const defaultName = $derived(
    followsDefault && preferredOnline && pickedId === preferredOnline.instanceId
      ? preferredOnline.name
      : undefined,
  );
  /** The connected machine the operator named; null for Automatic or this machine. */
  const runOn = $derived(
    runOnAvailable ? (runOnOptions.find((x) => x.instanceId === pickedId) ?? null) : null,
  );
  /** Where the task goes when it does not start here: the named machine, or the one the current
   *  preview chose — elsewhere when it is not the Shepherd that decided (`by`). Null while it
   *  starts here, or while nothing is known yet. */
  const remoteTarget = $derived.by((): { instanceId: string; name: string } | null => {
    if (!runOnShown) return null;
    if (runOn) return runOn;
    const placement = pickedId === null ? currentPreview?.placement : undefined;
    return placement && placement.target.instanceId !== placement.by.instanceId
      ? placement.target
      : null;
  });
  /** The remote target has no checkout of the project yet: it is cloned there first. */
  const remoteTargetClones = $derived(
    !!remoteTarget &&
      needsClone(
        machines.find((x) => x.instanceId === remoteTarget.instanceId),
        selectedRepo?.remoteSlug,
      ),
  );
  /** The machine the in-flight create was sent to — the spawn panel names it, and whether the
   *  project is cloned there first. */
  let sendingTo = $state<{ name: string; clones: boolean } | null>(null);
  /** The last keyed send that went unanswered: retrying the same task reuses its key. */
  let pendingSend: PendingSend | null = null;

  // The preview follows the repo, the requirements and the pick, a beat after the last change. An
  // answer for inputs that changed meanwhile is dropped (`previewSeq`).
  let previewSeq = 0;
  $effect(() => {
    const key = previewKey;
    const repo = repoPath.trim();
    const reqs = [...taskRequirements];
    const pick = manualId;
    const useRepoDefault = followsDefault;
    const seq = ++previewSeq;
    previewFailed = false;
    if (editHeld || relaunch || (!hasMachines && !pick) || !repo) return;
    const timer = setTimeout(() => {
      previewPlacement({
        repoPath: repo,
        ...(reqs.length > 0 && { requirements: reqs }),
        ...(useRepoDefault && { useRepoDefault }),
        ...(pick !== null && { target: { instanceId: pick } }),
      })
        .then((value) => {
          if (seq !== previewSeq) return;
          preview = { key, value };
          previewFailed = false;
          // Only Automatic says whether the task's requirements can matter; a pick says false.
          if (pick === null) deriveMatters = { repo, value: value.deriveRequirements === true };
        })
        .catch(() => {
          if (seq !== previewSeq) return;
          previewFailed = true;
          // Unknown whether it matters: the start waits on the read, so it never goes unread.
          if (pick === null) deriveMatters = { repo, value: true };
        });
    }, 200);
    return () => clearTimeout(timer);
  });

  // ONE repo-aware seeded-issue predicate: feeds readiness, the submit guard, the
  // template materialization, and the issueRef payload — they can never disagree.
  const activeIssue = $derived(issueRef && repoPath === attachedRepoPath ? issueRef : null);

  // ── Requirements read from the task (#2773) ─────────────────────────────────
  // Under Automatic the server reads the requirements from the prompt, the attached issue and the
  // screenshots a second after the last edit — so its seconds pass while the operator is still
  // writing. The answer becomes the chips, correctable. While it can change where the task runs
  // (the Automatic preview says so), an unclear description asks first and nothing starts before
  // the answer. Once the operator sets the chips or answers, theirs win: the task is still read as
  // it changes, but an answer that differs is only offered.
  /** The attachments the server shows the reader — images; a video or a PDF it leaves out. */
  const SCREENSHOT_RE = /\.(png|jpe?g|gif|webp)$/i;
  /** The operator set the requirements (a chip, or the question answered). */
  let requirementsTouched = $state(false);
  /** Whether the answer can change where the task runs, for this repo — from its last Automatic
   *  preview. */
  let deriveMatters = $state<{ repo: string; value: boolean } | null>(null);
  /** The last answer, with the task it answers (`key`). */
  let derivation = $state<{ key: string; value: Derivation } | null>(null);
  const deriveApplies = $derived(runOnAvailable && manualId === null);
  /** The task as the create sends it: the prompt, the attached issue and its screenshots. */
  const deriveTask = $derived.by(() => {
    const shots = images.map((x) => x.path).filter((path) => SCREENSHOT_RE.test(path));
    return {
      // The derive route reads at most 8000 chars; a longer task still starts in full.
      prompt: prompt.trim().slice(0, 8000),
      ...(activeIssue && {
        issue: { title: activeIssue.title, ...(activeIssue.body && { body: activeIssue.body }) },
      }),
      ...(shots.length > 0 && { images: shots }),
    };
  });
  const deriveKey = $derived(JSON.stringify([repoPath.trim(), deriveTask]));
  const deriveHasTask = $derived(
    !!deriveTask.prompt || !!deriveTask.issue?.title.trim() || !!deriveTask.images,
  );
  /** The answer for the task as it is now; null while that one is still being read. */
  const currentDerivation = $derived(derivation?.key === deriveKey ? derivation.value : null);
  /** The start waits on the answer while it can change where the task runs — or while no Automatic
   *  preview has said yet for this repo (a repo switch asks again) — and only for untouched chips:
   *  the operator's own never wait. */
  const deriveBinding = $derived(
    deriveApplies &&
      !requirementsTouched &&
      (deriveMatters?.repo !== repoPath.trim() || deriveMatters.value),
  );
  const requirementsPending = $derived(
    deriveHasTask && deriveBinding && currentDerivation === null,
  );
  const requirementsUnclear = $derived(deriveBinding && currentDerivation?.status === "unclear");

  /** An answer for the current task: it replaces untouched chips — what was derived, else none, so
   *  a chip read from an older text never stays (nothing is guessed). */
  function applyDerivation(key: string, value: Derivation) {
    derivation = { key, value };
    if (requirementsTouched) return;
    requirements = value.status === "derived" ? [...(value.requirements ?? [])] : [];
  }

  /** The operator's own requirements — a chip changed, or the question answered. */
  function setRequirements(next: string[]) {
    requirements = [...next].sort();
    requirementsTouched = true;
  }

  /** The offered answer taken over: the chips follow the task again. */
  function adoptDerivation(next: string[]) {
    requirements = [...next].sort();
    requirementsTouched = false;
  }

  // One read per settled text: a change aborts the read in flight (the server tears its helper
  // down) and a stale answer is dropped (`deriveSeq`).
  let deriveSeq = 0;
  $effect(() => {
    const key = deriveKey;
    const repo = repoPath.trim();
    const task = deriveTask;
    if (!deriveApplies || !deriveHasTask) return;
    if (untrack(() => derivation?.key) === key) return;
    const seq = ++deriveSeq;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      deriveRequirements({ repoPath: repo, ...task }, controller.signal)
        .then((value) => {
          if (seq === deriveSeq) applyDerivation(key, value);
        })
        .catch(() => {
          if (seq === deriveSeq && !controller.signal.aborted) {
            applyDerivation(key, { status: "failed", cause: "error" });
          }
        });
    }, 1000);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });
  // Non-viewer assignees of the attached issue, for the soft "you can still start"
  // notice (#1694). Fail-closed via viewer-cache.
  const attachedOthers = $derived(
    activeIssue ? assignedOthers(activeIssue, viewerCache.get(repoPath)) : [],
  );
  // Open blockers of the attached issue (e.g. an epic child started out of order, #2622) —
  // a soft "it starts anyway" notice, like the assignee one.
  const attachedBlockers = $derived(activeIssue?.blockedBy ?? []);
  let branches = $state<string[]>([]);
  // The base selected by pickBaseBranch need not be a LOCAL branch — surface it as an
  // option so the dropdown's shown value matches the base actually submitted.
  let baseOptions = $derived(branches.includes(baseBranch) ? branches : [baseBranch, ...branches]);
  let upstream = $state<{
    behind: number;
    ahead: number;
    diverged: boolean;
    hasUpstream: boolean;
    localExists: boolean;
  } | null>(null);
  let upstreamLoading = $state(false);
  let repairingBase = $state(false);
  let branchStatusGeneration = 0;
  const baseMissing = $derived(
    upstream != null && branches.length === 0 && !upstream.localExists && !upstream.hasUpstream,
  );
  // intentional one-time seed; NewTask remounts per open
  // svelte-ignore state_referenced_locally
  let images = $state<TaskAttachment[]>(
    draft ? [...draft.images] : initialImages ? [...initialImages] : [],
  );
  let dragging = $state(false);
  let uploadQueue = $state<QueuedUpload[]>([]);
  let activeUpload = $state<QueuedUpload | null>(null);
  let uploadWorkerRunning = $state(false);
  let failedUploadQueue = $state<QueuedUpload[]>([]);
  let uploadQueueRevision = $state(0);
  let uploadTotalFiles = $state(0);
  let uploadCompletedFiles = $state(0);
  let uploadTotalBytes = $state(0);
  let uploadCompletedBytes = $state(0);
  let uploadCurrentBytes = $state(0);
  let uploadCurrentLengthComputable = $state<boolean | null>(null);
  let uploadEpochStartedAt = $state(0);
  const hasOutstandingUploads = $derived(
    uploadWorkerRunning || activeUpload !== null || uploadQueue.length > 0,
  );
  const uploadTransferredBytes = $derived(
    Math.min(uploadTotalBytes, uploadCompletedBytes + uploadCurrentBytes),
  );
  const uploadPercent = $derived(
    uploadTotalBytes > 0
      ? Math.min(
          uploadTransferredBytes < uploadTotalBytes ? 99 : 100,
          Math.round((uploadTransferredBytes / uploadTotalBytes) * 100),
        )
      : uploadTotalFiles > 0
        ? Math.round((uploadCompletedFiles / uploadTotalFiles) * 100)
        : 0,
  );
  const uploadFileIndex = $derived(
    Math.min(uploadTotalFiles, uploadCompletedFiles + (activeUpload ? 1 : 0)),
  );
  const uploadFinishing = $derived(
    hasOutstandingUploads && uploadTotalBytes > 0 && uploadTransferredBytes >= uploadTotalBytes,
  );
  const uploadEta = $derived.by(() => {
    const elapsedMs = Date.now() - uploadEpochStartedAt;
    if (
      !hasOutstandingUploads ||
      uploadFinishing ||
      uploadCurrentLengthComputable !== true ||
      uploadTransferredBytes <= 0 ||
      elapsedMs < 1_000
    ) {
      return null;
    }
    const rate = uploadTransferredBytes / elapsedMs;
    const remainingMs = (uploadTotalBytes - uploadTransferredBytes) / rate;
    return elapsed(0, Math.ceil(remainingMs / 1_000) * 1_000);
  });
  let fileInput = $state<HTMLInputElement>();
  let promptInput = $state<HTMLTextAreaElement>();
  // The modal backdrop. On mobile we mirror the visualViewport onto it so the card and
  // the fixed bottom sheets sit above the software keyboard (iOS Safari overlays the
  // keyboard WITHOUT shrinking the layout viewport — see the viewport effect below).
  let overlayEl = $state<HTMLElement | null>(null);
  let repoSelect: RepoSelect | undefined = $state();
  let mic: MicButton | undefined = $state();
  let isMac = $state(false);
  // Coarse pointer = touch-primary device: hide keyboard-combo hints it can't fulfil.
  const coarse = new MediaQuery("(pointer: coarse)");
  // Small-screen layout gate — drives the SINGLE mounted instance of RunSettingsGroups
  // (desktop rail vs. mobile engine sheet), the mobile-only chrome, and the
  // keyboard-aware viewport effect below. True when NARROW (portrait phones / narrow
  // windows) OR SHORT-AND-TOUCH (phone/tablet LANDSCAPE, e.g. 852×393, where the
  // keyboard eats the height). Gating the short branch on a coarse pointer keeps
  // ordinary short DESKTOP windows on the desktop layout — they have a hardware
  // keyboard, so the visualViewport mirror must never touch them. Keyed on the layout
  // viewport, which iOS keeps stable when the keyboard opens (no thrash). The matching
  // CSS media queries (NewTask/RepoSelect/RunSettingsGroups) mirror this exact logic.
  const narrowViewport = new MediaQuery("(max-width: 768px)");
  const shortViewport = new MediaQuery("(max-height: 480px)");
  const mobile = $derived(narrowViewport.current || (shortViewport.current && coarse.current));
  // Single active-sheet invariant: at most one mobile sheet is open, by construction.
  let activeSheet = $state<"engine" | "context" | "sources" | null>(null);
  let contextSheetEl = $state<HTMLElement | null>(null);
  // Leaving mobile while a sheet is open: the rail takes over; close the sheet.
  $effect(() => {
    if (!mobile && activeSheet !== null) activeSheet = null;
  });

  // The prompt textarea has a SINGLE mount point (it lives in `.left` on both layouts),
  // so it is not remounted when the breakpoint flips — which means an inline height that
  // `autogrow()` wrote on desktop would survive onto mobile and beat the mobile
  // `height: 100%`, recreating the unbounded field. So: clear the stale inline height
  // when entering mobile, and re-grow the persisting element when landing on desktop
  // (onMount's initial autogrow does not re-fire for an element that never remounted).
  $effect(() => {
    if (mobile) {
      if (promptInput) promptInput.style.height = "";
    } else {
      tick().then(autogrow);
    }
  });

  // ── 7A keyboard-compose state (touch only) ────────────────────────────────
  // While the soft keyboard is up, the modal collapses to the visible viewport:
  // everything already confirmed (mode, engine, footer CTA) folds away and a
  // pinned action row (attach · hide keyboard · Next →) rides above the keys.
  // Gated on the keyboard being REALLY open (visualViewport occlusion, computed
  // in syncViewport) — focus alone must not fold controls: the programmatic
  // focus() on open raises no keyboard on iOS, and hardware-keyboard tablets
  // never occlude the viewport.
  let promptFocused = $state(false);
  let keyboardOpen = $state(false);
  const composing = $derived(mobile && coarse.current && promptFocused && keyboardOpen);

  // ── inline slash-command autocomplete (reuses the /api/commands index) ──
  let allCommands = $state<SlashCommand[]>([]);
  let slashOpen = $state(false);
  let slashQuery = $state("");
  let slashTrigger = $state<"/" | "$" | "@">("/");
  let slashIndex = $state(0);
  const commandProvider = $derived(
    slashOpen ? (slashTrigger === "/" ? "claude" : "codex") : agentProvider,
  );
  const slashMatches = $derived(
    slashOpen ? filterCommands(allCommands, slashQuery, commandProvider) : [],
  );
  let providerTokenConstraints = $state<ProviderTokenConstraint[]>([]);
  const activeProviderConstraint = $derived(providerTokenConstraints[0] ?? null);

  // ── inline `#` issue search (issue-trigger.ts; distinct state from the command menu;
  //    same allowIssues = !relaunch restriction as the issue panel) ──
  let issueSearchOpen = $state(false);
  let issueQuery = $state("");
  let issueIndex = $state(0);
  const issueData = new IssueData();
  $effect(() => {
    issueData.load(repoPath);
  });
  const issueMatches = $derived.by(() => {
    if (!issueSearchOpen) return [];
    const q = issueQuery.trim().toLowerCase();
    const list = q
      ? issueData.issues.filter(
          (i) => String(i.number).startsWith(q) || i.title.toLowerCase().includes(q),
        )
      : issueData.issues;
    return list.slice(0, 20);
  });

  /** Default to the most-recently-used repo; fall back to the first in the list. */
  function defaultRepoPath(list: RepoEntry[]): string {
    let best: RepoEntry | undefined;
    for (const r of list) {
      if (r.lastUsedAt != null && (best?.lastUsedAt == null || r.lastUsedAt > best.lastUsedAt)) {
        best = r;
      }
    }
    return best?.path ?? list[0]?.path ?? "";
  }

  /** Map a `syncfork_failed_*` code to its toast message (default = generic). */
  function syncForkMsg(code: string): string {
    switch (code) {
      case "syncfork_failed_diverged":
        return m.syncfork_toast_diverged();
      case "syncfork_failed_auth":
        return m.syncfork_toast_auth();
      case "syncfork_failed_gh_missing":
        return m.syncfork_toast_gh_missing();
      default:
        return m.syncfork_toast_generic();
    }
  }

  /** Sync a fork row with its upstream. Awaited by RepoSelect so the row shows a
   *  busy state; result is surfaced as a toast. */
  async function handleSync(repo: RepoEntry) {
    try {
      await syncFork(repo.path);
      toasts.info(m.syncfork_toast_done({ name: repo.name }));
    } catch (e) {
      const code = e instanceof Error ? e.message : "syncfork_failed_generic";
      toasts.info(syncForkMsg(code), { alert: true });
    }
  }

  onMount(() => {
    isMac = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
    listRepos()
      .then(({ repos: r, recentWindowDays }) => {
        // The second `listRepos()` consumer, guarded the same way as `ReposStore.load()`
        // (#1800): a shapeless body would put a non-array in `repos`, and `selectedRepo`'s
        // `$derived` would then throw inside Svelte's flush — aborting the batch and freezing
        // every user `$effect` in the app (#1821). Bind it ONCE, because the three reads below
        // need the same normalised value; guarding only the assignment still throws on `.length`.
        const list = Array.isArray(r) ? r : [];
        repos = list;
        recentRepoWindowDays = recentWindowDays;
        // Prefer the most-recently-used NON-hidden repo; if every repo is hidden,
        // fall back to the full list so repoPath is never left empty.
        if (!repoPath && list.length > 0)
          repoPath = defaultRepoPath(list.filter((repo) => !repo.hidden)) || list[0]!.path;
      })
      .catch(() => {})
      .finally(() => (reposLoaded = true));
    if (!editHeld && !relaunch) {
      void machineStore.refresh().finally(() => (machinesLoaded = true));
    }
    // Focus the prompt so the user can type immediately when the dialog opens.
    promptInput?.focus();
    promptInput?.setSelectionRange(prompt.length, prompt.length);
    autogrow(); // size to a seeded initialPrompt on open
    // Paste anywhere in the modal (the textarea need not be focused first).
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  });

  // ── keyboard-aware viewport (mobile only) ─────────────────────────────────
  // iOS Safari overlays the soft keyboard WITHOUT shrinking the layout viewport
  // (dvh/vh don't react; interactive-widget isn't in WebKit). visualViewport reports
  // the region above the keyboard; mirror its height + offsetTop onto the overlay so
  // the card fills it and the fixed bottom sheet (contained by the overlay via that
  // transform) re-anchors above the keyboard. Same pattern as ComposeBar.
  // Keyboard detection (occlusion vs pinch zoom) is shared with the global
  // scroll restore in keyboard-scroll.ts.
  function syncViewport() {
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    if (!vv || !overlayEl) return;
    overlayEl.style.height = `${vv.height}px`;
    overlayEl.style.transform = `translateY(${vv.offsetTop}px)`;
    keyboardOpen = keyboardOccluded(window.innerHeight, vv);
  }
  function resetViewport() {
    keyboardOpen = false;
    if (!overlayEl) return;
    overlayEl.style.height = "";
    overlayEl.style.transform = "";
  }
  // Gated to the mobile layout: on desktop the overlay is never touched, so desktop
  // pinch-zoom can't move it. The effect re-runs when the breakpoint flips; its teardown
  // both detaches the listeners and clears the inline geometry left from the mobile
  // state (reset-on-breakpoint), so a stale height/transform never survives onto desktop.
  $effect(() => {
    if (!overlayEl || !mobile) return;
    syncViewport();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", syncViewport);
    vv?.addEventListener("scroll", syncViewport);
    return () => {
      vv?.removeEventListener("resize", syncViewport);
      vv?.removeEventListener("scroll", syncViewport);
      resetViewport();
    };
  });

  // load branches for the selected repo; reset base to the repo's current branch
  $effect(() => {
    const rp = repoPath;
    if (!rp) {
      branches = [];
      return;
    }
    listBranches(rp)
      .then((b) => {
        if (rp !== repoPath) return;
        branches = b.branches;
        // Preserve a relaunch-seeded base on the initial repo's first load;
        // once consumed (or on any other repo) prefer the repo's default branch.
        if (seededBase && rp === seedRepoPath) {
          seededBase = false;
        } else {
          baseBranch = pickBaseBranch(b);
        }
      })
      .catch(() => {
        branches = [];
      });
  });

  // Fetch upstream status for the selected base branch; debounced 300 ms with a
  // stale-request guard.
  $effect(() => {
    const rp = repoPath,
      b = baseBranch;
    const generation = branchStatusGeneration;
    upstream = null;
    if (!rp || !b) {
      upstreamLoading = false;
      return;
    }
    upstreamLoading = true;
    let cancelled = false;
    const t = setTimeout(() => {
      branchStatus(rp, b)
        .then((s) => {
          if (
            !cancelled &&
            generation === branchStatusGeneration &&
            rp === repoPath &&
            b === baseBranch
          ) {
            upstream = s;
            upstreamLoading = false;
          }
        })
        .catch(() => {
          if (
            !cancelled &&
            generation === branchStatusGeneration &&
            rp === repoPath &&
            b === baseBranch
          ) {
            upstream = null;
            upstreamLoading = false;
          }
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  });

  // Seed the plan-gate toggle from the selected repo's stored default.
  $effect(() => {
    if (repoPath) repoConfig.ensure(repoPath);
  });
  const planGateDefault = $derived(repoPath ? repoConfig.isPlanGateEnabled(repoPath) : false);
  const planGateLoading = $derived(
    !!repoPath && !planGateTouched && !repoConfig.isConfigSettled(repoPath),
  );
  $effect(() => {
    // mirror the repo default until the user makes a manual choice
    if (!planGateTouched) planGate = planGateDefault;
  });

  // Same seed-from-repo-default pattern for the autopilot override.
  const autopilotDefault = $derived(repoPath ? repoConfig.isAutopilotEnabled(repoPath) : false);
  const autopilotLoading = $derived(
    !!repoPath && !autopilotTouched && !repoConfig.isConfigSettled(repoPath),
  );
  $effect(() => {
    if (!autopilotTouched) autopilot = autopilotDefault;
  });

  // Repo-wide automation for the guard timeline's post-PR steps. Null until the config has
  // settled — those steps are omitted rather than rendered off unloaded defaults, which
  // would claim "full-auto merge is off" for a repo that has it on.
  const guardRepo = $derived.by(() => {
    if (!repoPath || !repoConfig.isConfigSettled(repoPath)) return null;
    const f = repoConfig.flags(repoPath);
    return {
      critic: f.critic,
      autoAddress: f.autoAddress,
      autoMerge: f.autoMerge,
      draftMode: f.draftMode,
    };
  });

  // Guards are a Code-mode concern: every non-code mode (research, epic authoring, plain)
  // replaces the plan-gate/autopilot toggles with a sentence saying why there are none.
  // Bootstrap is a code task, but attended: its own P1 questions replace the plan gate and
  // autopilot, so it locks them like the non-code modes.
  const modeLocked = $derived(research || epicAuthoring || plain || bootstrap);
  // The execution-effort picker only means something for a plan-gated code task.
  const executionEffortShown = $derived(planGate && !modeLocked);
  // Research, epic authoring and bootstrap need open web egress (bootstrap resolves package
  // registries), so they also lock the autonomous sandbox; a plain task has no such need.
  const sandboxLocked = $derived(research || epicAuthoring || bootstrap);
  const mode = $derived<ComposeMode>(
    research
      ? "research"
      : epicAuthoring
        ? "epic"
        : plain
          ? "plain"
          : bootstrap
            ? "bootstrap"
            : "code",
  );
  // The empty prompt says what THIS mode wants written — a research question is not a fix.
  const promptPlaceholder = $derived(
    {
      code: m.newtask_prompt_placeholder,
      research: m.newtask_prompt_placeholder_research,
      epic: m.newtask_prompt_placeholder_epic,
      plain: m.newtask_prompt_placeholder_plain,
      bootstrap: m.newtask_prompt_placeholder_bootstrap,
    }[mode](),
  );
  // Bootstrap mode is offered only where it fits (#3109): the server suggests it (bootstrap off,
  // no root manifest) or a bootstrap is running. An established repo — or one whose view hasn't
  // loaded — never shows the segment; a pre-selected bootstrap stays visible until the view says.
  $effect(() => {
    const repo = repoPath.trim();
    if (repo) void repoBootstrap.load(repo);
  });
  const bootstrapView = $derived(repoBootstrap.viewFor(repoPath.trim()));
  const bootstrapOffered = $derived(
    bootstrapView != null && (bootstrapView.suggested || bootstrapView.state === "active"),
  );
  // A bootstrap seeded from a draft or kept across a repo switch falls back to Code once the
  // repo turns out to be established.
  $effect(() => {
    if (bootstrap && bootstrapView != null && !bootstrapOffered) bootstrap = false;
  });
  // True once the operator picked a mode by hand — the `/design` pre-selection below then
  // never overrides their choice.
  let modeTouched = $state(draft?.modeTouched ?? false);
  /** Mode segmented control: exact checkbox-parity semantics — selecting a non-code mode
   *  forces the guards off and PINS them touched (so a later repo switch doesn't re-seed);
   *  returning to Code deliberately does NOT restore them (parity with unchecking). */
  function setMode(next: ComposeMode) {
    modeTouched = true;
    if (next === mode) return;
    research = next === "research";
    epicAuthoring = next === "epic";
    plain = next === "plain";
    bootstrap = next === "bootstrap";
    if (next !== "code") {
      planGate = false;
      planGateTouched = true;
      autopilot = false;
      autopilotTouched = true;
      if (sandboxLocked && sandboxProfile === "autonomous") sandboxProfile = "default";
    }
  }

  // `/design` (Claude's design-canvas skill) never yields planned code, so a prompt that
  // opens with it pre-selects Plain. The pre-selection follows the prompt (drop the command
  // and Code comes back — nothing sticks silently) and yields to any explicit mode choice.
  // Only the plain FLAG moves here, never the guard toggles: a pre-selection that pinned
  // them off would leave a prompt edited away from /design with silently disabled guards.
  let designPreselected = $state(draft?.designPreselected ?? false);
  $effect(() => {
    if (modeTouched) return;
    const wantsPlain = isDesignPrompt(prompt);
    if (wantsPlain && mode === "code") {
      plain = true;
      designPreselected = true;
    } else if (!wantsPlain && designPreselected) {
      plain = false;
      designPreselected = false;
    }
  });

  /** Effective model SETTING for a provider: repo override (when valid for it) → global. */
  function modelSettingFor(provider: AgentProvider): string {
    const override = repoPath ? repoConfig.defaultModelFor(repoPath) : "inherit";
    return resolveModelSetting(provider, override, defaultModel, defaultCodexModel);
  }
  const effectiveModelSetting = $derived(modelSettingFor(agentProvider));

  /** Effective effort SETTING for a provider: repo override → that engine's default → global. */
  function effortSettingFor(provider: AgentProvider, repoOverride: string): string {
    return resolveEffortSetting(provider, repoOverride, {
      effort: defaultEffort,
      claudeEffort: defaultClaudeEffort,
      codexEffort: defaultCodexEffort,
    });
  }
  const repoEffortOverride = $derived(repoPath ? repoConfig.defaultEffortFor(repoPath) : "inherit");
  const effectiveEffortSetting = $derived(effortSettingFor(agentProvider, repoEffortOverride));

  // #3441: the repo's own coding CLI preselects (marked "Repo default" in the settings); an
  // "inherit" repo takes the seeded global CLI. Re-derived on every repo change until the CLI is
  // pinned by hand or by an explicit relaunch/edit-held seed, and never against an active
  // CLI-specific command.
  const repoDefaultProvider = $derived(
    repoPath ? repoPinnedProvider(repoConfig.agentProviderFor(repoPath)) : null,
  );
  $effect(() => {
    if (providerTouched || initialAgentProvider != null) return;
    const want = repoDefaultProvider ?? seededGlobalProvider;
    if (activeProviderConstraint && !activeProviderConstraint.providers.includes(want)) return;
    if (want !== agentProvider) agentProvider = want;
  });

  // Untouched-reseed: repo/provider change re-derives model+effort until pinned.
  $effect(() => {
    const seeded = reseedRunConfig({
      provider: agentProvider,
      modelTouched,
      effortTouched,
      hasInitialModel: initialModel != null,
      hasInitialEffort: initialEffort != null,
      effectiveModelSetting,
      effectiveEffortSetting,
    });
    if (seeded.model !== undefined && seeded.model !== model) model = seeded.model;
    if (seeded.effort !== undefined && seeded.effort !== effort) effort = seeded.effort;
  });

  // Validity correction, applied always (touched or not): constraint-forced provider
  // flips, unavailable-model snaps, unsupported-effort snaps.
  $effect(() => {
    const norm = normalizeRunConfig({
      provider: agentProvider,
      model,
      effort,
      constraint: activeProviderConstraint,
      claudeModelSetting: modelSettingFor("claude"),
      codexModelSetting: modelSettingFor("codex"),
    });
    if (norm.provider !== agentProvider) agentProvider = norm.provider;
    if (norm.model !== model) model = norm.model;
    if (norm.effort !== effort) effort = norm.effort;
  });

  // Execution effort: the same untouched-reseed + validity correction as `effort` above.
  const effectiveExecutionEffortSetting = $derived(
    executionEffortSettingFor(
      repoPath ? repoConfig.defaultExecutionEffortFor(repoPath) : "inherit",
      defaultExecutionEffort,
    ),
  );
  $effect(() => {
    if (initialExecutionEffort != null || executionEffortTouched) return;
    const seeded = preselectEffort(effectiveExecutionEffortSetting);
    if (seeded !== executionEffort) executionEffort = seeded;
  });
  $effect(() => {
    if (!effortAvailableForProvider(agentProvider, executionEffort, model))
      executionEffort = "default";
  });

  /** Manual CLI-select change: model and effort reset to the new provider's defaults
   *  unconditionally (touched or not) — each engine has its own default effort. */
  function providerChanged(p: AgentProvider) {
    agentProvider = p;
    providerTouched = true;
    effort = preselectEffort(effortSettingFor(p, repoEffortOverride));
    executionEffort = preselectEffort(effectiveExecutionEffortSetting);
    model = modelForManualProviderChange(p, modelSettingFor(p));
  }

  // (re)load the slash-command list when the target repo changes.
  $effect(() => {
    const rp = repoPath;
    const provider = commandProvider;
    if (!rp) {
      allCommands = [];
      return;
    }
    getCommands(rp, { provider })
      .then((r) => {
        if (rp === repoPath && provider === commandProvider) allCommands = r.commands;
      })
      .catch(() => {
        if (rp === repoPath && provider === commandProvider) allCommands = [];
      });
  });

  // ── `video-brief` skill recommendation (issue #2053) ──
  // A screen recording an agent can't decode is worked from the operator's prose alone, silently.
  // While one is attached, read the SELECTED provider's skill inventory (its own read — see
  // video-skill.svelte.ts on why `commandProvider` is the wrong key) and, only when that read
  // PROVES the public skill is absent, point at it. Loading/failed show nothing.
  const videoAttached = $derived(hasVideoAttachment(images.map((i) => i.name)));
  const videoSkill = new VideoSkillInventory();
  $effect(() => {
    if (!videoAttached) {
      videoSkill.reset();
      return;
    }
    void videoSkill.load(repoPath, agentProvider);
  });
  // Refresh on return to the tab: the operator's likely next move after seeing this row is to
  // install the skill in another terminal, and coming back should clear it.
  $effect(() => {
    if (!videoAttached) return;
    const rp = repoPath;
    const provider = agentProvider;
    const onFocus = () => void videoSkill.load(rp, provider);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  });

  // Epic-parent tracking issues for the selected repo (issue picker shows them disabled).
  let epicParents = $state<Set<number>>(new Set());
  let nativeSubIssues = $state<Set<number>>(new Set());
  let epicsLoaded = $state(false);
  $effect(() => {
    const rp = repoPath;
    if (!rp) {
      epicParents = new Set();
      nativeSubIssues = new Set();
      epicsLoaded = false;
      return;
    }
    getEpics(rp)
      .then((r) => {
        if (rp !== repoPath) return;
        epicParents = new Set(r.epics.map((s) => s.parentIssueNumber));
        nativeSubIssues = new Set(r.subIssues);
        epicsLoaded = true;
      })
      .catch(() => {
        if (rp !== repoPath) return;
        epicParents = new Set();
        nativeSubIssues = new Set();
        epicsLoaded = false;
      });
  });

  /** Early starts use the repo default if available, otherwise this Shepherd. */
  const earlyMachine = $derived(followsDefault ? (runOn ?? self) : self);
  const earlyStart = $derived.by((): "pending" | "unclear" | null => {
    if (!earlyMachine) return null;
    return requirementsUnclear ? "unclear" : requirementsPending ? "pending" : null;
  });

  // ── readiness: the footer line + CTA disabled-state + submit guard all derive from
  //    this single presentation-layer model (new-task/readiness.ts) ──
  const choosingMachine = $derived(
    !followsTask &&
      !editHeld &&
      !relaunch &&
      !!repoPath &&
      ((hasMachines && !repoConfig.isConfigSettled(repoPath)) ||
        (!!repoConfig.defaultTaskInstanceId[repoPath] && (!machinesLoaded || !reposLoaded)) ||
        (followsDefault && (!pickedId || (taskChecked && !answer && !previewFailed)))),
  );
  const readiness = $derived(
    deriveReadiness({
      promptEmpty: !prompt.trim(),
      issueSeeded: activeIssue != null,
      repoResolved: !!repoPath.trim(),
      choosingMachine,
      noMachine:
        !followsTask && (manualUnavailable || (followsDefault && !!currentPreview?.refusal)),
      noPredecessor: followsTask && predecessor === null,
      baseMissing,
      repairing: repairingBase,
      uploading: hasOutstandingUploads,
      submitting,
      upstreamLoading,
      upstream: upstream ? { diverged: upstream.diverged, behind: upstream.behind } : null,
      // A machine judges its own usage hold (#2763); this one's forecast says nothing about it.
      holdLikely: holdLikely && remoteTarget === null,
      provider: agentProvider,
      requirementsPending: requirementsPending && earlyStart === null && !followsTask,
      requirementsUnclear: requirementsUnclear && earlyStart === null && !followsTask,
    }),
  );
  /** The start on offer is the early one: every other gate passed, only the read is open. */
  const startsEarly = $derived(readiness.blocker === null && !followsTask ? earlyStart : null);
  /** What the start button says: the action under way, a wait, or where the task starts. */
  const submitLabel = $derived.by(() => {
    if (submitting) return editHeld ? m.newtask_edit_held_saving() : m.newtask_spawning();
    if (startWhen !== "now") return m.newtask_submit_queue();
    if (startsEarly && earlyMachine) {
      const machine = earlyMachine.name;
      return startsEarly === "unclear"
        ? m.newtask_submit_here_anyway({ machine })
        : m.newtask_submit_here_now({ machine });
    }
    if (editHeld) return m.newtask_edit_held_submit();
    if (followsDefault && earlyMachine) return m.newtask_submit_on({ machine: earlyMachine.name });
    if (selectedRepoName && !mobile) return m.newtask_submit_in_repo({ repo: selectedRepoName });
    return m.newtask_submit();
  });
  const showDualCta = $derived(startWhen === "now" && readiness.advisories.includes("hold_likely"));

  // New Project's "Create & start": the seeded composer submits itself once the repo's branches
  // and base status are in and nothing blocks a submit. submit() keeps every gate a click passes,
  // the first-task automation confirm included; a likely usage hold leaves the choice between
  // holding and submitting anyway to the operator. Once only — a failed start stays on the dialog
  // with its Retry.
  let autostarted = false;
  $effect(() => {
    if (!autostart || autostarted) return;
    if (branches.length === 0 || upstreamLoading || upstream === null) return;
    // It starts where Automatic puts it, so it waits for the read rather than starting here early.
    if (!readiness.canSubmit || showDualCta || earlyStart !== null) return;
    autostarted = true;
    void submit(new Event("submit"));
  });

  // ── "shape this": an OPTIONAL clarifying round before anything is spawned (#2158) ──
  // A transient agent drafts a brief + the questions only the operator can settle; answering them
  // replaces the rough prompt with an intent-shaped brief. Nothing here runs unless Shape is
  // clicked — the freeform path is untouched.
  let shapeStatus = $state<"idle" | "running" | "ready" | "error">("idle");
  let shapeRound = $state<ShapeRoundData | null>(null);
  let shapeErr = $state<ShapeFailure>("timeout");
  // Monotonic round token: a round the operator dismissed (or superseded by starting another) must
  // not land its result minutes later on top of whatever the card shows by then.
  let shapeSeq = 0;
  const shapeDisabled = $derived(
    shapeBlocker({
      promptEmpty: !prompt.trim(),
      repoResolved: !!repoPath.trim(),
      mode,
      running: shapeStatus === "running",
    }) !== null,
  );

  // The round runs on the engine picked when it started, so its label is captured then: changing
  // the picker mid-round changes the NEXT round, and the chip must not claim otherwise.
  let shapeEngine = $state("");
  // The server reports nothing until the round is done, so the clock is what the card can show.
  let shapeStartedAt = $state(0);
  let shapeNow = $state(0);
  const shapeElapsedMs = $derived(Math.max(0, shapeNow - shapeStartedAt));
  $effect(() => {
    if (shapeStatus !== "running") return;
    const id = setInterval(() => (shapeNow = Date.now()), 1000);
    return () => clearInterval(id);
  });
  // "Show me the engine": the chip's click focuses the engine picker and lights its group up.
  let engineFlash = $state(false);
  let engineFlashTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => () => clearTimeout(engineFlashTimer));

  function showShapeEngine() {
    document.getElementById("nt-agent-provider")?.focus();
    clearTimeout(engineFlashTimer);
    engineFlash = true;
    engineFlashTimer = setTimeout(() => (engineFlash = false), 2400);
  }

  async function runShape() {
    if (shapeDisabled) return;
    const seq = ++shapeSeq;
    shapeStatus = "running";
    shapeRound = null;
    shapeEngine = `${agentProvider === "codex" ? m.agent_provider_codex() : m.agent_provider_claude()} · ${
      model === "default" ? m.newtask_model_default() : configuredModelLabel(model)
    }`;
    shapeStartedAt = shapeNow = Date.now();
    // `model` is the PICKER's value, which includes the literal "default" — normalise it the way
    // every other spawn path does (buildSpawnInput below) so the CLI never sees `--model default`.
    const res = await apiShapeTask(
      repoPath,
      prompt,
      agentProvider,
      model !== "default" ? model : null,
    );
    // Dismissed, or superseded by a later round, while the agent was thinking.
    if (seq !== shapeSeq) return;
    if ("round" in res) {
      shapeRound = res.round;
      shapeStatus = "ready";
    } else {
      shapeErr = shapeErrorKey(res.error);
      shapeStatus = "error";
    }
  }

  async function useBrief(answers: RawAnswer[]) {
    if (!shapeRound) return;
    const seq = shapeSeq;
    const brief = await composeTaskBrief(shapeRound, answers);
    if (seq !== shapeSeq) return; // dismissed mid-compose
    if (brief === null) {
      shapeErr = "compose";
      shapeStatus = "error";
      return;
    }
    prompt = brief;
    shapeSeq++;
    shapeStatus = "idle";
    shapeRound = null;
    // Deferred like every other prompt-replacing site (pickIssue, injectSteer, …): the textarea is
    // `bind:value={prompt}`, whose flush is a microtask, so measuring scrollHeight now would size
    // the field to the OLD value and a multi-line brief would never grow it.
    queueMicrotask(() => {
      autogrow();
      promptInput?.focus();
    });
  }

  function dismissShape() {
    shapeSeq++; // invalidate anything still in flight
    shapeStatus = "idle";
    shapeRound = null;
  }

  // ── Passive coaching hint (#4177): the judge reads the settled prompt; a prescribing one gets a
  // line in Shape's slot pointing at Shape. The server answers null without a judge, so nothing
  // shows there. One ask per settled text: a change aborts the one in flight, a stale answer drops.
  let coachHint = $state<{ key: string; value: "prescribing" | null } | null>(null);
  const coachKey = $derived(prompt.trim());
  const coachOn = $derived(
    hintApplies({
      prompt,
      repoResolved: !!repoPath.trim(),
      mode,
      shapeIdle: shapeStatus === "idle",
      mobile,
    }),
  );
  const showCoachHint = $derived(
    coachOn && coachHint?.key === coachKey && coachHint.value === "prescribing",
  );
  let coachSeq = 0;
  $effect(() => {
    const key = coachKey;
    if (!coachOn || untrack(() => coachHint?.key) === key) return;
    const seq = ++coachSeq;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void promptHint(key, controller.signal).then((value) => {
        if (seq === coachSeq && !controller.signal.aborted) coachHint = { key, value };
      });
    }, HINT_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });
  const coachTip = $derived<TooltipExplanation>({
    title: m.newtask_coach_tip_title(),
    summary: m.newtask_coach_tip_summary(),
    sections: [
      { label: m.newtask_coach_tip_why_label(), text: m.newtask_coach_tip_why() },
      { label: m.newtask_coach_tip_shape_label(), text: m.newtask_coach_tip_shape() },
      { label: m.newtask_coach_tip_cost_label(), text: m.newtask_coach_tip_cost() },
    ],
  });

  /** Drop the round and start with the rough prompt — through the normal submit path, so every
   *  readiness check and confirmation still applies. */
  function startWithoutShaping() {
    dismissShape();
    if (cardEl instanceof HTMLFormElement) cardEl.requestSubmit();
  }

  function blockerCopy(blocker: NonNullable<typeof readiness.blocker>): string {
    switch (blocker) {
      case "empty_prompt":
        return m.newtask_readiness_empty_prompt();
      case "no_predecessor":
        return m.newtask_readiness_no_predecessor();
      case "choosing_machine":
        return m.placement_choosing();
      case "no_machine":
        return manualUnavailable ? m.newtask_target_disconnected() : m.placement_route_none();
      case "no_repo":
        return m.newtask_readiness_no_repo();
      case "base_missing":
        return m.newtask_readiness_base_missing();
      case "repairing":
        return m.newtask_readiness_repairing();
      case "requirements_pending":
        return m.newtask_readiness_requirements_pending();
      case "requirements_unclear":
        return m.newtask_readiness_requirements_unclear();
      case "uploading":
        return m.newtask_uploading();
      case "submitting":
        return spawnStatusText;
    }
  }

  function uploadsSettledSince(revision: number): boolean {
    return uploadQueueRevision === revision && !hasOutstandingUploads;
  }

  function enqueueUploads(uploads: QueuedUpload[]) {
    if (uploads.length === 0) return;
    if (!uploadWorkerRunning) {
      uploadTotalFiles = uploads.length;
      uploadCompletedFiles = 0;
      uploadTotalBytes = uploads.reduce((sum, upload) => sum + upload.file.size, 0);
      uploadCompletedBytes = 0;
      uploadCurrentBytes = 0;
      uploadCurrentLengthComputable = null;
      uploadEpochStartedAt = Date.now();
    } else {
      uploadTotalFiles += uploads.length;
      uploadTotalBytes += uploads.reduce((sum, upload) => sum + upload.file.size, 0);
    }
    uploadQueueRevision += 1;
    uploadQueue.push(...uploads);
    error = null;
    retry = null;
    failedUploadQueue = [];
    if (!uploadWorkerRunning) {
      uploadWorkerRunning = true;
      void drainUploadQueue();
    }
  }

  async function drainUploadQueue() {
    while (uploadQueue.length > 0) {
      const upload = uploadQueue.shift()!;
      activeUpload = upload;
      uploadCurrentBytes = 0;
      uploadCurrentLengthComputable = null;
      try {
        const path = await uploadFile(upload.file, undefined, (progress) => {
          if (activeUpload !== upload) return;
          uploadCurrentLengthComputable = progress.lengthComputable && progress.total > 0;
          if (uploadCurrentLengthComputable !== true) return;
          const ratio = Math.min(1, Math.max(0, progress.loaded / progress.total));
          uploadCurrentBytes = upload.file.size * ratio;
        });
        images.push({
          path,
          name: upload.file.name,
          ...(upload.file.type.startsWith("image/") ? { previewFile: upload.file } : {}),
        });
        uploadCompletedFiles += 1;
        uploadCompletedBytes += upload.file.size;
        uploadCurrentBytes = 0;
      } catch (err) {
        failedUploadQueue = [upload, ...uploadQueue];
        uploadQueue = [];
        if (isPreviewBlocked(err)) {
          error = (err as Error).message;
        } else {
          error = m.newtask_upload_failed({
            reason: reason(err, m.newtask_upload_unknown_reason()),
          });
          retry = retryFailedUploads;
        }
        break;
      } finally {
        activeUpload = null;
      }
    }
    uploadWorkerRunning = false;
  }

  function retryFailedUploads() {
    const uploads = failedUploadQueue;
    failedUploadQueue = [];
    enqueueUploads(uploads);
  }

  function addFiles(files: FileList | File[]) {
    enqueueUploads(Array.from(files, (file) => ({ file })));
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    dragging = false;
    if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
  }

  // Cmd/Ctrl+V of a screenshot: upload any image on the clipboard.
  function onPaste(e: ClipboardEvent) {
    if (suspended) return;
    if (handleImagePaste(e, addFiles)) return;
    selectRepoFromLink(e.clipboardData?.getData("text/plain") ?? "");
  }

  // A pasted GitHub link names the repo the task is about: select it, and attach an
  // `/issues/<n>` link's issue. The link itself stays in the prompt as pasted.
  function selectRepoFromLink(text: string) {
    const hit = matchRepoForLinks(repos, text);
    if (!hit) return;
    const path = hit.repo.path;
    if (path !== repoPath) {
      repoPath = path;
      toasts.info(m.newtask_repo_from_link({ name: hit.repo.name }));
    }
    // A fork's issues live upstream, so only an upstream link names one of them.
    const issueNumber = hit.issue;
    if (issueNumber === null || relaunch || (hit.repo.isFork && !hit.viaUpstream)) return;
    getIssue(path, issueNumber)
      .then((issue) => {
        if (issue && repoPath === path) pickIssue(issue);
      })
      .catch(() => {});
  }

  function removeUpload(path: string) {
    images = images.filter((i) => i.path !== path);
  }

  // Attach an issue by reference: keep the body off the prompt (it rides out-of-band
  // to the agent), seed an editable template only when the user hasn't typed anything.
  function pickIssue(issue: Issue) {
    issueRef = issue;
    attachedRepoPath = repoPath;
    if (!prompt.trim()) {
      prompt = issueTemplate(issue);
      queueMicrotask(autogrow);
    }
  }

  // Inject an issue-scoped steer from PromptSources' per-row context menu.
  function injectSteer(issue: Issue, steer: Steer) {
    issueRef = issue;
    attachedRepoPath = repoPath;
    appendSteerText(steer);
  }

  // Compose-row steer: keeps an attached issue attached; without one it is just an
  // ad-hoc prompt (the operator's "skill" use), so nothing gets attached.
  function pickComposeSteer(steer: Steer) {
    if (activeIssue) injectSteer(activeIssue, steer);
    else appendSteerText(steer);
  }

  function appendSteerText(steer: Steer) {
    appendPromptText(steer.text);
  }

  // Epic mode's optional default prompt: draft the next epic from the PRD, closing gaps earlier
  // epics left. Inserted as editable text; offered once per prompt (no double insert).
  const epicNextPrompt = $derived(m.newtask_epic_next_prompt());
  const epicNextInserted = $derived(prompt.includes(epicNextPrompt));

  function appendPromptText(t: string) {
    prompt = prompt.trim() ? `${prompt}\n${t}` : t;
    queueMicrotask(() => {
      autogrow();
      promptInput?.focus();
      promptInput?.setSelectionRange(prompt.length, prompt.length);
    });
  }

  // Mobile sources sheet (issues + commands). Closing the sheet and moving focus race:
  // `MobileEngineSheet`'s `dialog` restores focus to the opener on destroy, so a pick
  // that seeds the prompt must close the sheet FIRST, await the destroy, THEN focus the
  // prompt — otherwise the restore wins and the Android keyboard stays down mid-compose.
  async function closeSheetFocusPrompt() {
    activeSheet = null;
    await tick();
    autogrow();
    promptInput?.focus();
    promptInput?.setSelectionRange(prompt.length, prompt.length);
  }
  // An issue pick (pickIssue) deliberately does NOT steal focus — same as the desktop
  // rail — so just close the sheet and let `dialog` restore focus to the trigger
  // button, leaving the keyboard down.
  function closeSheetKeepFocus() {
    activeSheet = null;
  }

  // Grow the prompt with its content (capped by CSS max-height, then it scrolls).
  // Inert on mobile: there the field is a flex-filled, full-height box (CSS
  // `height: 100%`) that scrolls internally, so writing an inline height would only
  // push the pinned toolbar/controls off-screen — the exact regression this fixes.
  function autogrow() {
    if (!promptInput || mobile) return;
    promptInput.style.height = "auto";
    promptInput.style.height = `${promptInput.scrollHeight}px`;
  }

  // Open/refresh the slash menu OR the issue-search menu from the caret position.
  // A token starts with exactly one of `/ $ @ #`, so the two menus are mutually
  // exclusive by construction; `#` obeys the panel's allowIssues = !relaunch rule.
  function refreshTriggers() {
    const caret = promptInput?.selectionStart ?? prompt.length;
    const trigger = matchSlashTrigger(prompt, caret);
    if (trigger) {
      slashOpen = true;
      slashQuery = trigger.query;
      slashTrigger = trigger.trigger;
      slashIndex = 0;
      issueSearchOpen = false;
      return;
    }
    slashOpen = false;
    const issueTrig = !relaunch ? matchIssueTrigger(prompt, caret) : null;
    if (issueTrig) {
      issueSearchOpen = true;
      issueQuery = issueTrig.query;
      issueIndex = 0;
    } else {
      issueSearchOpen = false;
    }
  }

  function onPromptInput() {
    autogrow();
    pruneProviderConstraints(prompt);
    refreshTriggers();
  }

  function pruneProviderConstraints(text: string) {
    providerTokenConstraints = providerTokenConstraints.filter((c) => text.includes(c.token));
  }

  function providerForPick(cmd: SlashCommand, trigger: "/" | "$" | "@"): AgentProvider {
    const providers = commandProviders(cmd);
    if ((trigger === "$" || trigger === "@") && providers.includes("codex")) return "codex";
    if (trigger === "/" && providers.includes("claude")) return "claude";
    return providers[0] ?? agentProvider;
  }

  // Replace the typed `/query` token with the chosen command and hoist it to the front.
  function pickCommand(cmd: SlashCommand) {
    const caret = promptInput?.selectionStart ?? prompt.length;
    const trigger = matchSlashTrigger(prompt, caret);
    const start = trigger?.start ?? 0;
    const providers = commandProviders(cmd);
    const pickedProvider = providerForPick(cmd, trigger?.trigger ?? "/");
    agentProvider = pickedProvider;
    providerTouched = true;
    const token = commandInvocation(cmd, pickedProvider);
    const next =
      pickedProvider === "codex"
        ? applyMentionPick(prompt, start, caret, commandInvocationName(cmd))
        : applyCommandPick(prompt, start, caret, commandInvocationName(cmd));
    prompt = next.value;
    providerTokenConstraints =
      providers.length === 1
        ? [
            {
              id: cmd.id ?? `${pickedProvider}:${cmd.name}`,
              commandId: cmd.id,
              token,
              providers,
              label: cmd.displayName ?? cmd.name,
            },
          ]
        : [];
    slashOpen = false;
    queueMicrotask(() => {
      autogrow();
      promptInput?.focus();
      promptInput?.setSelectionRange(next.caret, next.caret);
    });
  }

  function pickCommandFromSource(cmd: SlashCommand) {
    const providers = commandProviders(cmd);
    const provider = providers.includes(agentProvider)
      ? agentProvider
      : (providers[0] ?? agentProvider);
    agentProvider = provider;
    providerTouched = true;
    const token = commandInvocation(cmd, provider);
    prompt = `${token} `;
    providerTokenConstraints =
      providers.length === 1
        ? [
            {
              id: cmd.id ?? `${provider}:${cmd.name}`,
              commandId: cmd.id,
              token,
              providers,
              label: cmd.displayName ?? cmd.name,
            },
          ]
        : [];
    queueMicrotask(() => {
      autogrow();
      promptInput?.focus();
      promptInput?.setSelectionRange(prompt.length, prompt.length);
    });
  }

  // Pick from the inline `#` search: remove the typed token, then attach via the same
  // pickIssue path the panel uses (seeds the template when the prompt goes empty).
  function pickIssueFromSearch(issue: Issue) {
    const caret = promptInput?.selectionStart ?? prompt.length;
    const trig = matchIssueTrigger(prompt, caret);
    if (trig) prompt = prompt.slice(0, trig.start) + prompt.slice(caret);
    issueSearchOpen = false;
    pickIssue(issue);
    queueMicrotask(() => {
      autogrow();
      promptInput?.focus();
      promptInput?.setSelectionRange(prompt.length, prompt.length);
    });
  }

  function cycleIndex(index: number, len: number, dir: 1 | -1): number {
    return len === 0 ? 0 : (index + dir + len) % len;
  }

  function closeMenus(e: KeyboardEvent) {
    e.preventDefault();
    slashOpen = false;
    issueSearchOpen = false;
  }

  function onSlashMenuKey(e: KeyboardEvent) {
    if (slashMatches.length === 0) {
      if (e.key === "Escape") closeMenus(e);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      slashIndex = cycleIndex(slashIndex, slashMatches.length, e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      pickCommand(slashMatches[slashIndex]!);
    } else if (e.key === "Escape") {
      closeMenus(e);
    }
  }

  function onIssueMenuKey(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      issueIndex = cycleIndex(issueIndex, issueMatches.length, e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter" || e.key === "Tab") {
      const pickTarget = issueMatches[issueIndex];
      if (pickTarget && !epicParents.has(pickTarget.number)) {
        e.preventDefault();
        pickIssueFromSearch(pickTarget);
      }
    } else if (e.key === "Escape") {
      closeMenus(e);
    }
  }

  // While a menu is open it captures the navigation keys; plain Enter inserts a newline.
  // (⌘/Ctrl+Enter submits at the FORM level — see onFormKeydown — so it works from
  // anywhere in the modal, per the design.)
  function onPromptKeydown(e: KeyboardEvent) {
    if (slashOpen) onSlashMenuKey(e);
    else if (issueSearchOpen) onIssueMenuKey(e);
  }

  function selectRepo(path: string) {
    repoPath = path;
    if (activeSheet === "context") {
      // A repo pick is the whole point of opening this sheet, so it ends here: close
      // and put the caret straight back in the prompt. Synchronous throughout —
      // a soft keyboard only rises for a focus() inside the activating tap's own call
      // stack (same constraint as openRepoPicker), so flushSync, never `await tick()`.
      // Order is load-bearing: the flush runs the sheet's `dialog` destroy, which
      // restores focus to the opener — we must take it back AFTER, or that restore wins.
      activeSheet = null;
      flushSync();
      promptInput?.focus();
      promptInput?.setSelectionRange(prompt.length, prompt.length);
      return;
    }
    queueMicrotask(() => promptInput?.focus());
  }

  function cycleRepo(dir: 1 | -1) {
    // Cycle only the non-hidden subset so Alt+[/] can never surface a hidden repo.
    const list = repos.filter((r) => !r.hidden);
    const n = list.length;
    if (n === 0) return;
    const cur = list.findIndex((r) => r.path === repoPath);
    if (cur === -1) {
      repoPath = list[dir === 1 ? 0 : n - 1]!.path;
      return;
    }
    repoPath = list[(cur + dir + n) % n]!.path;
  }

  /** Shared entry point for the mobile repo chip AND ⌥R. On desktop the RepoSelect
   *  panel opens directly; on mobile RepoSelect lives inside the context sheet, so the
   *  sheet opens first (closing the engine sheet per the single-sheet invariant) and
   *  the panel once it's mounted.
   *
   *  flushSync, NOT `await tick()`: the chip is a touch gesture, and iOS Safari only
   *  raises the software keyboard for a focus() that happens inside the gesture's own
   *  synchronous call stack. flushSync drains the pending effects in-stack, so
   *  RepoSelect's `open && filterInput` effect focuses the filter before this handler
   *  returns. Never reintroduce an async hop here — it silently costs the keyboard.
   *  (The sheet's `dialog` focus microtask runs afterwards but no-ops: its guard sees
   *  focus already inside the sheet.) */
  function openRepoPicker() {
    if (mobile) {
      activeSheet = "context";
      flushSync(); // mount the sheet + its RepoSelect
    }
    repoSelect?.openPanel();
    flushSync(); // render the panel; RepoSelect's focus effect runs → filter focused
  }

  // Phone: pull down on the card (outside fields) opens the repo picker — no reload stage.
  // Gated on the card's own scroll (it scrolls when short: keyboard up, landscape), never the
  // window's — that belongs to the herd list behind the fixed overlay.
  // onsearch runs synchronously in touchend, keeping openRepoPicker's in-gesture focus.
  let pull = $state<{ stage: PullStage; distance: number }>({ stage: "idle", distance: 0 });
  const pullOptions: PullToCommandOptions = {
    enabled: () => mobile && activeSheet === null && !confirmStep && !submitting,
    scrollTop: () => cardEl?.scrollTop ?? 0,
    onstage: (stage, distance) => (pull = { stage, distance }),
    onsearch: openRepoPicker,
  };

  // ── keymap ──────────────────────────────────────────────────────────────
  // Every shortcut of this dialog lives in #lib/keymap/newTask.ts. This block
  // only supplies the context (what's possible right now, and how to do it) and
  // routes keydown into the registry. Do not add a chord branch here.
  //
  // NOTE: ⌥1/⌥2/⌥3 used to jump to recent repos. They now switch the MODE, per
  // the keymap handoff's inventory; ⌥[ / ⌥] still cycle repos and ⌥R still opens
  // the picker, so nothing about repo switching is lost but the digit tier.

  let cardEl = $state<HTMLElement | null>(null);
  let branchEl = $state<HTMLSelectElement | HTMLInputElement | null>(null);
  let sources = $state<PromptSources | undefined>();
  let sheetOpen = $state(false);

  // blur/pointerdown live on window (they describe events OUTSIDE the dialog),
  // so they must be removed when the card unmounts — $effect's cleanup does it.
  $effect(() => {
    if (!cardEl || suspended) return;
    return hold.attach(cardEl);
  });

  $effect(() => {
    if (!suspended && herdrRepairRequired) {
      void tick().then(() => cardEl?.querySelector<HTMLButtonElement>(".err button")?.focus());
    }
  });

  const hold = createHoldReveal({
    isMac: () => isMac,
    // The keyboard IS the gate: arming needs a real Meta/Control keydown, which
    // a touch-only device never produces. So this deliberately does NOT check
    // the layout — an iPad (or a phone) with a keyboard attached gets the
    // reveal, and gets it in whichever layout it is actually running. Keycaps
    // render at their anchors, so a layout that mounts fewer controls simply
    // shows fewer caps; nothing points at something that isn't there.
    // The only guard left is the key sheet, which owns the keyboard while open.
    active: () => !sheetOpen && !suspended,
  });

  /** True while the keycaps are showing — drives the scrim and every <Keycap>. */
  const held = $derived(hold.visible);

  function focusById(id: string) {
    cardEl?.querySelector<HTMLElement>(`#${id}`)?.focus();
  }

  const keymapCtx: NewTaskKeymapCtx = $derived({
    isMac,
    canSubmit: readiness.canSubmit,
    desktop: !mobile,
    modeLocked,
    bootstrapOffered,
    // Asked of the live component, not re-derived from props: `sources` is bound
    // only by the desktop rail's instance (the mobile sheet's is unbound), so an
    // absent panel answers `false` for free — and the tab-dependent rows can't
    // drift from the conditions that actually render their controls.
    sourcesTabReady: sources?.tabsReady() ?? false,
    issueFilterReady: sources?.filterReady() ?? false,
    issueListReady: sources?.listReady() ?? false,
    micAvailable: mic?.available() ?? false,
    uploading: hasOutstandingUploads,

    submit: () => submit(new Event("submit")),
    close: dismiss,
    openSheet: () => (sheetOpen = true),
    focusPrompt: () => promptInput?.focus(),
    insertToken: (token) => {
      promptInput?.focus();
      // Route through the normal input path so the inline menu opens exactly as
      // it does when the character is typed by hand.
      prompt = prompt + token;
      tick().then(() => {
        promptInput?.setSelectionRange(prompt.length, prompt.length);
        onPromptInput(); // same path a typed character takes — opens the menu
      });
    },
    attach: () => fileInput?.click(),
    dictate: () => mic?.toggle(),
    openRepoPicker,
    cycleRepo,
    focusBranch: () => branchEl?.focus(),
    openIssueFilter: () => sources?.openFilter(),
    toggleSourcesTab: () => sources?.toggleTab(),
    focusIssueList: () => sources?.focusList(),
    setMode,
    focusEngine: () => focusById("nt-agent-provider"),
    focusModel: () => focusById("nt-model"),
    togglePlanGate: () => {
      planGate = !planGate;
      planGateTouched = true;
    },
    toggleAutopilot: () => {
      autopilot = !autopilot;
      autopilotTouched = true;
    },
  });

  /** `aria-keyshortcuts` for a registry row — the semantic source of truth for
   *  assistive tech, present whether or not the keycaps are showing. */
  function shortcutAttr(id: string): string | undefined {
    const entry = keymapEntry(id);
    return entry.ariaKeys?.join(" ") ?? ariaKeyshortcuts(entry.chords, isMac);
  }

  /** `aria-keyshortcuts` for several rows on ONE control. The attribute is a
   *  space-separated list, and the prompt is the only control the `#`, `/` and
   *  paste rows can hang off — their keycaps sit on the label row, which is a
   *  <label>, not something assistive tech can land on. */
  function shortcutAttrAll(...ids: string[]): string | undefined {
    const keys = ids.flatMap((id) => shortcutAttr(id)?.split(" ") ?? []).filter(Boolean);
    return keys.length ? [...new Set(keys)].join(" ") : undefined;
  }

  // Form-level keydown: the single dispatch point for the whole dialog.
  function onFormKeydown(e: KeyboardEvent) {
    if (suspended) return;
    hold.onKeydown(e);
    if (e.repeat || e.isComposing) return;

    const entry = matchKeymap(e, isMac);
    if (!entry?.run) return;

    // `?` must not fight the prompt: in a text field it is a character, not a
    // command — with no exception for the reveal being up. The spec states the
    // rule absolutely (README → "Textfelder"), and `?` is reachable from a text
    // field anyway: Escape or a click leaves it, and the card is one key away.
    if (entry.id === "sheet" && isTextTarget(e.target)) return;

    // Swallow the chord even when the action is unavailable — letting a disabled
    // ⌘G fall through to the browser's "find again" would be worse than nothing.
    e.preventDefault();
    e.stopPropagation();
    if (!entry.enabled(keymapCtx)) return;

    hold.trigger(entry.id);
    entry.run(keymapCtx);
  }

  function isTextTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el) return false;
    const tag = el.tagName;
    return tag === "TEXTAREA" || tag === "INPUT" || el.isContentEditable;
  }

  // Per-task automation flags at submit: send the user's manual choice, or null to
  // inherit the repo default.
  function automationFlag(touched: boolean, value: boolean): boolean | null {
    return touched ? value : null;
  }

  function planGateFlag(touched: boolean, value: boolean): boolean | null {
    return touched ? value : null;
  }

  function buildSpawnInput(finalPrompt: string, force: boolean, id: string) {
    return {
      spawnId: id,
      repoPath: repoPath.trim(),
      baseBranch: baseBranch.trim() || "main",
      prompt: finalPrompt,
      agentProvider,
      model: model !== "default" ? model : null,
      effort: effort !== "default" ? effort : null,
      executionEffort:
        executionEffortShown && executionEffort !== "default" ? executionEffort : null,
      images: images.map((i) => i.path),
      attachmentNames: images.map((i) => i.name),
      issueRef: activeIssue
        ? {
            number: activeIssue.number,
            url: activeIssue.url,
            title: activeIssue.title,
            body: activeIssue.body,
          }
        : undefined,
      launchUiState: {
        researchChecked: research,
        planGateChecked: planGate,
        autopilotChecked: autopilot,
        epicAuthoringChecked: epicAuthoring,
        plainChecked: plain,
        bootstrapChecked: bootstrap,
      },
      planGateEnabled: planGateFlag(planGateTouched, planGate),
      autopilotEnabled: automationFlag(autopilotTouched, autopilot),
      sandboxProfile: sandboxProfile === "default" ? undefined : sandboxProfile,
      research,
      epicAuthoring,
      plain,
      bootstrap,
      force: force || undefined,
      queue: startWhen === "room" || undefined,
      afterSession: followsTask ? (predecessor ?? undefined) : undefined,
      target: runOnShown && pickedId !== null ? { instanceId: pickedId } : undefined,
      requirements: runOnAvailable && requirements.length > 0 ? [...requirements] : undefined,
    };
  }

  /** Localized message for a failed spawn/edit, per composer variant. */
  function spawnFailureMessage(err: unknown): string {
    if (editHeld) return reason(err, m.newtask_edit_held_failed());
    if (relaunch) return reason(err, m.relaunch_failed());
    return m.newtask_create_failed({ reason: reason(err, m.newtask_submit()) });
  }

  /** The active command constraint the final prompt violates, if any. */
  function violatedConstraint(finalPrompt: string): ProviderTokenConstraint | undefined {
    return providerTokenConstraints.find(
      (c) => finalPrompt.includes(c.token) && !c.providers.includes(agentProvider),
    );
  }

  async function doSpawn(force = false, expectedUploadRevision = uploadQueueRevision) {
    if (suspended || !uploadsSettledSince(expectedUploadRevision)) return;
    // A disconnect during confirmation or an unanswered send must never turn a retry into Automatic.
    if (manualUnavailable && !followsTask) {
      error = m.newtask_target_disconnected();
      return;
    }
    herdrRepairRequired = false;
    submitting = true;
    error = null;
    retry = null;
    // The one predicate: an empty prompt is only submittable with an active (same-repo)
    // issue, and then materializes as the issue template so the server contract holds.
    const typed = prompt.trim();
    const finalPrompt = typed || (activeIssue ? issueTemplate(activeIssue) : "");
    pruneProviderConstraints(finalPrompt);
    const incompatible = violatedConstraint(finalPrompt);
    if (incompatible) {
      submitting = false;
      error = m.newtask_provider_constraint_error({
        token: incompatible.token,
        provider:
          incompatible.providers[0] === "codex"
            ? m.agent_provider_codex()
            : m.agent_provider_claude(),
      });
      return;
    }
    // One id per attempt: it correlates the phase events and is what the cancel route addresses.
    const id = crypto.randomUUID();
    spawnId = id;
    spawnStartedAt = Date.now();
    spawnNow = spawnStartedAt;
    spawnCanceled = false;
    const input = buildSpawnInput(finalPrompt, force, id);
    // While machines are connected every create carries a key (#2763, #2772): wherever it lands,
    // an unanswered one is retried under the same key while the task is unchanged, so it never
    // starts twice.
    const send = keyedSend(runOnAvailable, pendingSend, input);
    sendingTo = remoteTarget && { name: remoteTarget.name, clones: remoteTargetClones };
    try {
      await onsubmit(send ? { ...input, dispatchKey: send.key } : input);
      pendingSend = null;
    } catch (err) {
      pendingSend = pendingAfter(send, err);
      showSpawnFailure(err, force, sendingTo?.name ?? null);
    } finally {
      // Clear submitting on every path (matters for the error path: the dialog stays
      // open showing the error and the buttons must re-enable for a retry).
      submitting = false;
      spawnId = null;
      spawnStartedAt = 0;
      spawnCanceling = false;
      sendingTo = null;
    }
  }

  /** What the dialog shows for a failed create. A start on a machine names it (#2763); a refused
   *  machine choice says what is missing or out of reach (#2772). */
  function showSpawnFailure(err: unknown, force: boolean, machine: string | null) {
    const machineError =
      placementFailureMessage(err) ?? (machine === null ? null : runOnFailureMessage(err, machine));
    if (machineError) {
      error = machineError;
      retry = () => doSpawn(force, uploadQueueRevision);
    } else if (isSpawnCanceled(err)) {
      // The operator's own doing, and the server already rolled the worktree back. Say so
      // plainly and leave the prompt standing rather than raising an error.
      spawnCanceled = true;
    } else if (err instanceof ApiError && err.code === "herdr_restart_required") {
      herdrRepairRequired = true;
      error = m.newtask_herdr_restart();
    } else if (err instanceof ApiError && err.code === "model_unavailable") {
      // The account lost (or never had) an account-gated model; retrying cannot help.
      error = m.newtask_model_unavailable();
    } else if (err instanceof ApiError && err.code === "house_stack_unresolved") {
      // Bootstrap (#3109): no pin is guessed, so the start was refused. The packages are data.
      error = m.newtask_house_stack_unresolved({
        detail: err.message.replace(/^house stack unresolved: /, ""),
      });
      retry = () => doSpawn(force, uploadQueueRevision);
    } else if (isPreviewBlocked(err)) {
      error = (err as Error).message;
    } else {
      error = spawnFailureMessage(err);
      retry = () => doSpawn(force, uploadQueueRevision);
    }
  }

  async function repairInitialCommit() {
    if (!repoPath.trim() || repairingBase) return;
    repairingBase = true;
    branchStatusGeneration += 1;
    error = null;
    retry = null;
    const repo = repoPath.trim();
    const branch = baseBranch.trim() || "main";
    try {
      const repaired = await initEmptyCommit(repo, branch);
      baseBranch = repaired.branch;
      upstream = { behind: 0, ahead: 0, diverged: false, hasUpstream: false, localExists: true };
      const b = await listBranches(repo).catch(() => null);
      if (repo !== repoPath.trim()) return;
      if (b) branches = b.branches;
      const s = await branchStatus(repo, repaired.branch).catch(() => null);
      if (s && repo === repoPath.trim() && repaired.branch === baseBranch) upstream = s;
    } catch (err) {
      error = m.newtask_init_commit_failed({
        reason: reason(err, m.newtask_init_commit_unknown_reason()),
      });
      retry = repairInitialCommit;
    } finally {
      repairingBase = false;
      upstreamLoading = false;
    }
  }

  async function submit(e: Event, force = false) {
    e.preventDefault();
    if (!readiness.canSubmit) return;
    // Freeze the displayed destination across confirmation and asynchronous dispatch.
    if (followsDefault && pickedId) {
      requirements = taskRequirements;
      runOnId = pickedId;
    } else if (earlyStart !== null && self) runOnId = self.instanceId;
    const expectedUploadRevision = uploadQueueRevision;
    // A mid-recording submit sends the prompt as it stands: stop the mic and discard
    // the clip so nothing is uploaded while (or after) the task spawns.
    mic?.teardown();
    const repo = repoPath.trim();
    // Settle the repo config BEFORE reading confirm/rowExists (see repoConfig.ensure).
    const configLoaded = await repoConfig.ensure(repo);
    if (repo !== repoPath.trim() || choosingMachine || !uploadsSettledSince(expectedUploadRevision))
      return;
    // Editing a held task isn't a create — skip the brand-new-repo automation-confirm
    // interstitial; just persist the edit.
    // A task for another machine (#2763) runs under THAT machine's repo settings, so this one's
    // first-task confirmation does not apply to it.
    if (
      !editHeld &&
      remoteTarget === null &&
      agentProvider === "claude" &&
      configLoaded &&
      !repoConfig.isAutomationConfirmed(repo)
    ) {
      // Brand-new repo (no row) → seed the raised default posture (see seedNewRepoDefaults).
      if (!repoConfig.automationRowExists(repo)) {
        await repoConfig.seedNewRepoDefaults(repo);
        if (!uploadsSettledSince(expectedUploadRevision)) return;
      }
      pendingForce = force; // replay the original force intent after confirmation
      confirmStep = true;
      return;
    }
    await doSpawn(force, expectedUploadRevision);
  }

  async function confirmAndSpawn() {
    if (submitting || hasOutstandingUploads) {
      confirmStep = false;
      return;
    }
    const expectedUploadRevision = uploadQueueRevision;
    submitting = true;
    error = null;
    const repo = repoPath.trim();
    try {
      await repoConfig.confirmAutomation(repo);
    } catch (err) {
      error = m.newtask_create_failed({ reason: reason(err, m.newtask_submit()) });
      submitting = false; // re-enable so the user can retry
      return; // stay on the step; do NOT spawn if the confirm PUT failed
    }
    if (!uploadsSettledSince(expectedUploadRevision)) {
      submitting = false;
      confirmStep = false;
      return;
    }
    confirmStep = false;
    await doSpawn(pendingForce, expectedUploadRevision); // replay the force captured when the step opened
  }

  /** Compact model display for the mobile engine summary row. */
  const modelSummary = $derived(
    model === "default" ? m.newtask_model_default() : modelOptionLabel(agentProvider, model),
  );

  // Mobile ready footer shows the selected engine's compact capacity (handoff:
  // "✓ ready · CX·WK 92% free"); desktop keeps the branch preview line.
  const footerCapacity = $derived(selectedProviderCapacity(usageLimits, agentProvider));

  // Mode-button explanations: a click switches the mode, so the tip neither pins nor
  // stops the (delegated) click.
  const modeTip = { still: true, stopClickPropagation: false, pinOnClick: false } as const;
</script>

{#if mobile}
  <!-- The overlay is sized to the region above the software keyboard, and iOS reports that
       edge a few px short of the keyboard's real top — leaving a sliver of app content that
       the overlay's scrim never reaches (undimmed AND unblurred, so the list behind reads
       through). This full-screen backdrop paints underneath it, so the sliver recedes like
       every other modal background; a tap on it closes, same as the overlay's own backdrop.
       Sibling rather than a restructured overlay: the mobile sheets are `position: fixed`
       and rely on `.overlay` being their containing block to stay above the keyboard. -->
  <div class="nt-backdrop scrim" role="presentation" onclick={dismiss}></div>
{/if}
<div
  class="overlay"
  bind:this={overlayEl}
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) dismiss();
  }}
>
  <!-- The modal card is a <form> so the prompt submits natively; role="dialog"
       on it is valid ARIA. -->
  <!-- svelte-ignore a11y_no_noninteractive_element_to_interactive_role -->
  <form
    bind:this={cardEl}
    class={["card bracket", { dragging, composing }]}
    role="dialog"
    aria-modal="true"
    aria-label={heading}
    {@attach fromAction(dialog, () => ({ onclose: dismiss }))}
    {@attach fromAction(pullToCommand, () => pullOptions)}
    onsubmit={submit}
    onkeydown={onFormKeydown}
    ondragover={(e) => {
      e.preventDefault();
      dragging = true;
    }}
    ondragleave={(e) => {
      if (e.target === e.currentTarget) dragging = false;
    }}
    ondrop={onDrop}
  >
    {#snippet runOnSelect(cls?: string, tip = false)}
      <select
        class={cls}
        aria-label={m.newtask_runon_label()}
        {@attach fromAction(statusTip, () =>
          tip ? { text: runOnExplanation(), wide: true, ...modeTip } : null,
        )}
        value={pickedId ?? ""}
        onchange={(e) => (runOnId = e.currentTarget.value || null)}
      >
        <option value="">{m.newtask_runon_auto()}</option>
        {#if self}
          <option value={self.instanceId}>{m.newtask_runon_here()}</option>
        {/if}
        {#if manualUnavailable && manualId}
          <option value={manualId} disabled>
            {m.epic_machine_offline({
              machine:
                machines.find((x) => x.instanceId === manualId)?.name ?? manualId.slice(0, 8),
            })}
          </option>
        {/if}
        {#each runOnOptions as machine (machine.instanceId)}
          <option value={machine.instanceId}>
            {machineLabel(machine, needsClone(machine, selectedRepo?.remoteSlug))}
          </option>
        {/each}
      </select>
    {/snippet}
    <!-- Desktop: the machine choice docks onto the placement route ("→ MacBook | AUTOMATIC ▾")
         instead of a fourth chip in the context row, which then outgrew the left column and
         scrolled it sideways. The select lies invisible over the segment, so a click opens the
         native list; the segment names Automatic, a pick is named by the route itself. -->
    {#snippet runOnPick()}
      <span class="runon-seg">
        {#if pickedId === null}
          <span aria-hidden="true">{m.newtask_runon_auto()}</span>
        {/if}
        <span class="chev" aria-hidden="true">▾</span>
        {@render runOnSelect("runon-overlay", true)}
      </span>
    {/snippet}
    {#snippet draftNotice()}
      <span class="draft-tag">{m.newtask_draft_restored()}</span>
      <button type="button" class="tool-btn" onclick={ondiscarddraft}>
        {m.newtask_draft_discard()}
      </button>
    {/snippet}
    <div class="chead">
      <span class="chead-title">{heading}</span>
      {#if draft && !mobile}
        {@render draftNotice()}
      {/if}
      {#if mobile && composing}
        <!-- Compose state: the chip compresses to one context line — repo · branch ·
             engine · gate — split into two buttons whose hit areas match what each
             segment names. Switching repo mid-compose is the single most common edit
             (it gates the repo's slash commands and issue list), so it must not cost a
             trip out of compose and back: both segments open their sheet directly.

             onpointerdown preventDefault, per `.compose-actions` below: without it the
             pointerdown blurs the textarea, the keyboard retracts, the vv-synced overlay
             re-inflates and the button slides out from under the finger before `click`
             fires. onclick stays the activation path so Enter/VoiceOver still work. -->
        <span class="ctx-line">
          <button
            type="button"
            class="ctx-seg ctx-seg-repo"
            aria-haspopup="dialog"
            aria-expanded={activeSheet === "context"}
            aria-label={m.newtask_context_chip_aria({
              repo: selectedRepoName || m.reposelect_placeholder(),
              branch: baseBranch,
            })}
            onpointerdown={(e) => e.preventDefault()}
            onclick={openRepoPicker}
          >
            <span aria-hidden="true">{projectIcons.iconFor(repoPath) ?? "▣"}</span>
            <b>{selectedRepoName || m.reposelect_placeholder()}</b>
            <span class="ctx-dim">· {baseBranch}</span>
            <span class="chev" aria-hidden="true">▾</span>
          </button>
          <!-- Named by its own content, exactly as `.engine-summary` is. -->
          <button
            type="button"
            class="ctx-seg ctx-seg-engine"
            aria-haspopup="dialog"
            aria-expanded={activeSheet === "engine"}
            onpointerdown={(e) => e.preventDefault()}
            onclick={() => (activeSheet = "engine")}
          >
            <span class="ctx-dim">
              {agentProvider === "codex"
                ? m.agent_provider_codex()
                : m.agent_provider_claude()}{modeLocked ? "" : " · "}
            </span>
            <!-- No gate readout in a mode that has no guards — see RunSettingsGroups. -->
            {#if !modeLocked}
              <span class={["es-gate", { on: planGate }]}>
                {planGate ? m.newtask_gate_on() : m.newtask_gate_off()}
              </span>
            {/if}
            <span class="chev" aria-hidden="true">▾</span>
          </button>
        </span>
      {:else if mobile}
        <!-- Combined repo·branch chip: one control naming both payload-critical values;
             opens the context sheet where each is independently editable. Changing the
             repo is far more common than changing the branch, so the tap goes straight
             through to the repo typeahead (sheet + panel + focused filter, one tap);
             the branch control is still reachable below it in the same sheet. -->
        <button
          type="button"
          class="ctx-chip"
          aria-haspopup="dialog"
          aria-expanded={activeSheet === "context"}
          aria-label={m.newtask_context_chip_aria({
            repo: selectedRepoName || m.reposelect_placeholder(),
            branch: baseBranch,
          })}
          onclick={openRepoPicker}
        >
          <span aria-hidden="true">{projectIcons.iconFor(repoPath) ?? "▣"}</span>
          <b>{selectedRepoName || m.reposelect_placeholder()}</b>
          <span class="ctx-branch">· {baseBranch}</span>
          <span class="chev" aria-hidden="true">▾</span>
        </button>
      {/if}
      {#if held}
        <Keycap id="close" ctx={keymapCtx} flash={hold.flash === "close"} />
      {/if}
      <button
        type="button"
        class="x"
        aria-keyshortcuts={shortcutAttr("close")}
        onclick={dismiss}
        aria-label={m.common_close()}
      >
        ✕
      </button>
    </div>
    {#if draft && mobile}
      <div class="draft-bar">{@render draftNotice()}</div>
    {/if}

    <FirstTaskAutomationConfirm
      active={confirmStep}
      repoPath={repoPath.trim()}
      {submitting}
      {error}
      onconfirm={confirmAndSpawn}
      oncancel={() => {
        confirmStep = false;
        error = null;
      }}
    />
    <div class={["composer", { hidden: confirmStep }]}>
      <div class="cbody">
        {#if held}
          <!-- Dim only. No blur: this is not a blocking backdrop (pointer-events
               are off and the dialog stays fully usable) — it just drops the
               luminance so the amber keycaps read. -->
          <div class="keymap-scrim" in:scrimIn out:scrimOut aria-hidden="true"></div>
        {/if}
        <div class="left">
          {#if !mobile}
            <!-- Context chips row: repo (existing RepoSelect, chip-styled) from branch. -->
            <div class="ctx-row" {@attach fromAction(coachTarget, () => "nt-repo")}>
              <div class="repo-chip">
                <RepoSelect
                  bind:this={repoSelect}
                  {repos}
                  windowDays={recentRepoWindowDays}
                  value={repoPath}
                  onchange={selectRepo}
                  {onclone}
                  {onfork}
                  {onnewproject}
                  onsync={handleSync}
                  onescape={() => promptInput?.focus()}
                  keycap={held ? repoCap : undefined}
                  shortcut={shortcutAttr("repo")}
                  hideHidden
                />
              </div>
              <span class="ctx-from">{m.newtask_chip_from()}</span>
              <span class="branch-chip">
                {#if branches.length > 0}
                  <select
                    id="nt-base"
                    aria-label={m.newtask_branch_label()}
                    aria-keyshortcuts={shortcutAttr("branch")}
                    bind:this={branchEl}
                    bind:value={baseBranch}
                  >
                    {#each baseOptions as b (b)}
                      <option value={b}>{b}</option>
                    {/each}
                  </select>
                {:else}
                  <input
                    id="nt-base"
                    aria-label={m.newtask_branch_label()}
                    aria-keyshortcuts={shortcutAttr("branch")}
                    bind:this={branchEl}
                    bind:value={baseBranch}
                    placeholder={m.newtask_branch_placeholder()}
                  />
                {/if}
                {#if held}
                  <Keycap id="branch" ctx={keymapCtx} flash={hold.flash === "branch"} />
                {:else}
                  <span class="chev" aria-hidden="true">▾</span>
                {/if}
              </span>
            </div>
          {/if}

          <!-- Notices column: the ONLY scrollable region on mobile (see the mobile
               media query). `.left` itself stops scrolling there so the prompt block,
               mode/engine controls and error stay pinned; only these informational
               notices scroll. On desktop `.nt-notices` is `display: contents`, so the
               notices participate in `.left`'s flow exactly as before. -->
          <div class="nt-notices">
            {#if upstreamLoading}
              <span class="nt-upstream">{m.newtask_upstream_checking()}</span>
            {:else if upstream?.diverged}
              <span class="nt-upstream nt-upstream-warn">
                {m.newtask_upstream_diverged({
                  behind: upstream.behind,
                  ahead: upstream.ahead,
                  base: baseBranch,
                })}
              </span>
            {:else if upstream && upstream.behind > 0}
              <span class="nt-upstream">
                {m.newtask_upstream_behind({ count: upstream.behind })}
              </span>
            {:else if baseMissing}
              <BaseRepairNotice repairing={repairingBase} onrepair={repairInitialCommit} />
            {/if}

            {#if preferred && !preferredOnline}
              <span class="nt-upstream" role="status">
                {m.newtask_machine_disconnected({ machine: preferred.name })}
              </span>
            {/if}
            {#if runOnShown}
              <!-- The machine choice (#2772): what the task needs, and where it will run and why. -->
              <PlacementStrip
                {requirements}
                onrequirements={setRequirements}
                derive={deriveApplies}
                derivePending={deriveHasTask && currentDerivation === null}
                derivation={currentDerivation}
                touched={requirementsTouched}
                onadopt={adoptDerivation}
                {defaultName}
                preview={currentPreview}
                {previewFailed}
                picker={mobile ? undefined : runOnPick}
              />
            {/if}
            {#if remoteTarget}
              <span class="nt-upstream">
                {m.newtask_runon_notice({ machine: remoteTarget.name, base: baseBranch })}
              </span>
              {#if remoteTargetClones}
                <span class="nt-upstream">
                  {m.newtask_runon_clone_notice({
                    machine: remoteTarget.name,
                    project: selectedRepoName,
                  })}
                </span>
              {/if}
            {/if}

            <!-- `agentProvider` is safe as the label: a provider flip re-runs the effect above in
                 the same flush, and load() drops to `loading` before awaiting — so `recommend` is
                 never true against a verdict read for a different engine. -->
            {#if videoSkill.recommend}
              <VideoBriefNotice provider={agentProvider} />
            {/if}

            {#if relaunch}
              <div class="relaunch-note">
                <span>{m.newtask_relaunch_note()}</span>
                {#if relaunchIssueNumber != null && repoPath !== initialRepoPath}
                  <span>{m.newtask_relaunch_issue_drop_note({ number: relaunchIssueNumber })}</span>
                {/if}
              </div>
            {/if}
          </div>

          <!-- Prompt hero: the single visual hero — the only field with a bright border. -->
          <div class="prompt-block">
            {#if !mobile}
              <div class="prompt-label-row">
                <label class="prompt-label" for="nt-prompt">{m.newtask_prompt_label()}</label>
                {#if shapeStatus === "running"}
                  <span class="prompt-reading">
                    <span class="live-dot" aria-hidden="true"></span>{m.newtask_prompt_reading()}
                  </span>
                {/if}
                {#if held}
                  <Keycap id="focus-prompt" ctx={keymapCtx} flash={hold.flash === "focus-prompt"} />
                  <span class="prompt-caps">
                    <Keycap id="issue-token" ctx={keymapCtx} flash={hold.flash === "issue-token"} />
                    <Keycap
                      id="command-token"
                      ctx={keymapCtx}
                      flash={hold.flash === "command-token"}
                    />
                    <Keycap id="paste-image" ctx={keymapCtx} />
                  </span>
                {:else if coarse.current}
                  <span class="syntax-hint">{m.newtask_syntax_hint_touch()}</span>
                {/if}
              </div>
            {/if}
            <div class="hero">
              <div class="prompt-wrap">
                <textarea
                  id="nt-prompt"
                  bind:this={promptInput}
                  bind:value={prompt}
                  data-1p-ignore
                  rows="3"
                  aria-label={m.newtask_prompt_label()}
                  aria-describedby={usesPromptFile(prompt.trim())
                    ? "nt-prompt-delivery"
                    : undefined}
                  aria-keyshortcuts={shortcutAttrAll(
                    "focus-prompt",
                    "issue-token",
                    "command-token",
                    "paste-image",
                  )}
                  placeholder={promptPlaceholder}
                  oninput={onPromptInput}
                  onkeydown={onPromptKeydown}
                  onfocus={() => (promptFocused = true)}
                  onblur={() => {
                    promptFocused = false;
                    slashOpen = false;
                    issueSearchOpen = false;
                  }}></textarea>
                {#if shapeStatus === "running"}
                  <!-- The shaping agent is reading this prompt: a slow line passes over it. -->
                  <span class="prompt-scan" aria-hidden="true"></span>
                {/if}
                {#if slashOpen}
                  <SlashCommandMenu
                    commands={slashMatches}
                    activeIndex={slashIndex}
                    provider={commandProvider}
                    onpick={pickCommand}
                    onhover={(i) => (slashIndex = i)}
                  />
                {:else if issueSearchOpen}
                  <IssueSearchMenu
                    issues={issueMatches}
                    activeIndex={issueIndex}
                    {epicParents}
                    onpick={pickIssueFromSearch}
                    onhover={(i) => (issueIndex = i)}
                  />
                {/if}
              </div>
              <!-- In-field toolbar: attach, dictate, attachment chips, char counter. -->
              <div class="toolbar">
                <button
                  type="button"
                  class="tool-btn"
                  aria-label={m.newtask_attach_aria()}
                  aria-keyshortcuts={shortcutAttr("attach")}
                  title={coarse.current
                    ? m.newtask_drop_hint()
                    : m.newtask_drop_hint_keyboard({ shortcut: isMac ? "⌘V" : "Ctrl+V" })}
                  onclick={() => fileInput?.click()}
                  disabled={hasOutstandingUploads}
                >
                  {#if hasOutstandingUploads}
                    …
                  {:else}
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path
                        d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
                      />
                    </svg>
                  {/if}
                  <span class="tool-label">{m.newtask_attach_label()}</span>
                  {#if held}
                    <Keycap id="attach" ctx={keymapCtx} absolute flash={hold.flash === "attach"} />
                  {/if}
                </button>
                <!-- Optional pre-spawn clarifying round (#2158). Sits with attach/dictate because
                     it acts on the prompt itself. Offered in the modes that take a brief (code,
                     epic — see shapeOffered) and hidden on the mobile layout: the in-field
                     toolbar's budget at 375px is one labelled control beside the attachment
                     chips, and a second control wraps the row (pinned by the mobile no-wrap
                     test). Shaping is optional by design, so mobile keeps the freeform path. -->
                {#if shapeOffered(mode) && !mobile}
                  <!-- While the round runs the button is visibly busy (turning glyph, amber,
                       the clock) rather than merely disabled. -->
                  <button
                    type="button"
                    class={["tool-btn", { shaping: shapeStatus === "running" }]}
                    {@attach fromAction(coachTarget, () => "nt-shape")}
                    aria-label={m.newtask_shape_aria()}
                    aria-busy={shapeStatus === "running"}
                    title={m.newtask_shape_hint()}
                    onclick={runShape}
                    disabled={shapeDisabled}
                  >
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path
                        d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M18 6l-2.5 2.5M8.5 15.5L6 18"
                      />
                    </svg>
                    {#if shapeStatus === "running"}
                      <span class="tool-label">{m.newtask_shape_running_label()}</span>
                      <span class="shape-btn-clock" aria-hidden="true">
                        {elapsed(0, shapeElapsedMs)}
                      </span>
                    {:else}
                      <span class="tool-label">{m.newtask_shape_label()}</span>
                    {/if}
                  </button>
                {/if}
                <!-- Epic mode's optional default prompt. Icon-only on mobile: the toolbar's
                     375px budget is one labelled control (see Shape above). -->
                {#if mode === "epic"}
                  <button
                    type="button"
                    class="tool-btn"
                    {@attach fromAction(coachTarget, () => "nt-epic-next")}
                    aria-label={m.newtask_epic_next_aria()}
                    title={m.newtask_epic_next_hint()}
                    onclick={() => appendPromptText(epicNextPrompt)}
                    disabled={epicNextInserted}
                  >
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M5 12h14M13 6l6 6-6 6" />
                    </svg>
                    {#if !mobile}
                      <span class="tool-label">{m.newtask_epic_next_label()}</span>
                    {/if}
                  </button>
                {/if}
                <span class="mic-slot">
                  <MicButton
                    bind:this={mic}
                    inline
                    shortcut={shortcutAttr("dictate")}
                    getText={() => prompt}
                    setText={(t) => (prompt = t)}
                    onTextRendered={autogrow}
                  />
                  {#if held && keymapCtx.micAvailable}
                    <Keycap
                      id="dictate"
                      ctx={keymapCtx}
                      absolute
                      flash={hold.flash === "dictate"}
                    />
                  {/if}
                </span>
                {#each images as img (img.path)}
                  <AttachmentChip
                    name={img.name}
                    previewFile={img.previewFile}
                    coarse={coarse.current}
                    onremove={() => removeUpload(img.path)}
                  />
                {/each}
                {#if !composing && usesPromptFile(prompt.trim())}
                  <span id="nt-prompt-delivery" class="prompt-delivery">
                    {m.newtask_prompt_file_delivery()}
                  </span>
                {/if}
                <span class="char-count">
                  {#if mobile}
                    {#if repoPath}
                      <!-- The hint becomes the sources-sheet trigger: browse/filter
                           issues + commands, the picker #1854 dropped on mobile. Icon-only
                           (`#`) so it never wraps the flex-wrap toolbar when attachment
                           chips are present; the accessible name carries the full label.
                           Inert text when no repo is selected (nothing to load). -->
                      <button
                        type="button"
                        class="sources-btn"
                        aria-haspopup="dialog"
                        aria-expanded={activeSheet === "sources"}
                        aria-label={m.newtask_sources_open()}
                        onclick={() => (activeSheet = "sources")}
                      >
                        <span aria-hidden="true">#</span>
                      </button>
                    {:else}
                      {m.newtask_syntax_hint_touch()}
                    {/if}
                  {:else}
                    {m.newtask_char_count({ count: prompt.length })}
                  {/if}
                </span>
              </div>
              {#if composing}
                <!-- Compose: the button toolbar is folded (attach moves to the pinned
                     action row); this slim meta line replaces it inside the field. The
                     attachment chips ride along because the folded toolbar is the only
                     place they render — without them a successful attach during compose
                     would land with no visible confirmation at all. -->
                <div class="compose-meta">
                  {#each images as img (img.path)}
                    <AttachmentChip
                      name={img.name}
                      previewFile={img.previewFile}
                      coarse={coarse.current}
                      onremove={() => removeUpload(img.path)}
                    />
                  {/each}
                  <span class="cm-count">{m.newtask_char_count({ count: prompt.length })}</span>
                  {#if usesPromptFile(prompt.trim())}
                    <span id="nt-prompt-delivery" class="prompt-delivery">
                      {m.newtask_prompt_file_delivery()}
                    </span>
                  {/if}
                  <span class="cm-hint">{m.newtask_syntax_hint_touch()}</span>
                </div>
              {/if}
            </div>
            {#if relaunch}
              <span class="field-note">{m.newtask_relaunch_image_note()}</span>
            {/if}
          </div>
          <input
            bind:this={fileInput}
            type="file"
            multiple
            hidden
            onchange={(e) => {
              const t = e.currentTarget;
              if (t.files) addFiles(t.files);
              t.value = "";
            }}
          />

          {#if shapeStatus !== "idle"}
            <ShapeRound
              status={shapeStatus}
              round={shapeRound ?? undefined}
              errorKey={shapeErr}
              elapsedMs={shapeElapsedMs}
              engineLabel={shapeEngine}
              onuse={useBrief}
              ondismiss={dismissShape}
              onshowengine={showShapeEngine}
              onretry={runShape}
              onstartplain={startWithoutShaping}
            />
          {:else if showCoachHint}
            <p class="coach-hint" role="status">
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <span
                tabindex="0"
                {@attach fromAction(statusTip, () => ({ text: coachTip, still: true }))}
              >
                {m.newtask_coach_hint()}
              </span>
            </p>
          {/if}

          {#if issueRef && !relaunch}
            <div class="issue-ref">
              <span class="issue-ref-label">{m.newtask_issue_attached_label()}</span>
              <!-- eslint-disable svelte/no-navigation-without-resolve -- external GitHub URL -->
              <a
                class="issue-ref-link"
                href={firstSafeHttpUrl(issueRef.url) ?? undefined}
                target="_blank"
                rel="noopener"
              >
                <span class="issue-ref-num">#{issueRef.number}</span>
                {issueRef.title}
              </a>
              <!-- eslint-enable svelte/no-navigation-without-resolve -->
              <button
                type="button"
                class="issue-ref-x"
                onclick={() => {
                  issueRef = null;
                  attachedRepoPath = null;
                }}
                aria-label={m.newtask_issue_remove_aria()}
              >
                ✕
              </button>
            </div>
            {#if attachedOthers.length > 0}
              <p class="issue-assigned-notice">
                <span class="glyph" aria-hidden="true">⚠</span>{m.issuerow_assigned_notice({
                  who: attachedOthers.join(", "),
                })}
              </p>
            {/if}
            {#if attachedBlockers.length > 0}
              <p class="issue-blocked-notice">
                <span class="glyph" aria-hidden="true">⚠</span>{m.newtask_issue_blocked_notice({
                  deps: attachedBlockers.map((n) => `#${n}`).join(", "),
                })}
              </p>
            {/if}
          {/if}

          {#if mobile}
            <!-- Mobile: Mode segments + the engine summary row (opens the sheet). -->
            {@render modeSeg()}
            <button
              type="button"
              class="engine-summary"
              aria-haspopup="dialog"
              aria-expanded={activeSheet === "engine"}
              onclick={() => (activeSheet = "engine")}
            >
              <span class="es-label">{m.newtask_group_engine()}</span>
              <span class="es-value">
                {agentProvider === "codex" ? m.agent_provider_codex() : m.agent_provider_claude()}
                · {modelSummary}{#if !modeLocked}
                  ·
                  <span class={["es-gate", { on: planGate }]}>
                    {planGate ? m.newtask_gate_on() : m.newtask_gate_off()}
                  </span>
                {/if}
              </span>
              <span class="chev" aria-hidden="true">▾</span>
            </button>
          {/if}

          {#if repoPath && !mobile}
            <!-- rowShortcut carries BOTH list keys: ↑↓ move between rows and ↵
                 picks the focused one, and a row is the control for each. -->
            <PromptSources
              bind:this={sources}
              filterKeycap={held ? filterCap : undefined}
              tabsKeycap={held ? tabsCap : undefined}
              rowKeycap={held ? rowCap : undefined}
              filterShortcut={shortcutAttr("issue-filter")}
              tabShortcut={shortcutAttr("sources-tab")}
              rowShortcut={shortcutAttrAll("list-nav", "list-pick")}
              {repoPath}
              {issueData}
              {epicParents}
              {nativeSubIssues}
              {epicsLoaded}
              {agentProvider}
              allowIssues={!relaunch}
              onpick={(p) => {
                prompt = p;
                queueMicrotask(() => {
                  autogrow();
                  promptInput?.focus();
                  promptInput?.setSelectionRange(prompt.length, prompt.length);
                });
              }}
              onpickcommand={pickCommandFromSource}
              onpickissue={pickIssue}
              onpicksteer={injectSteer}
            />
          {/if}

          {#if spawnSlow}
            <div class="spawn" role="status" aria-label={m.newtask_spawn_progress_aria()}>
              <span class="spawn-note">{m.newtask_spawn_slow()}</span>
              <div class="spawn-now">
                <span class="spawn-phase">{spawn ? phaseLabel(spawn.phase) : spawningLabel()}</span>
                <span class="spawn-clock">{clock(spawnElapsedMs)}</span>
              </div>
              {#if spawn}
                <p class="spawn-why">{phaseWhy(spawn.phase)}</p>
                {#if spawn.completed.length > 0}
                  <ul class="spawn-done">
                    {#each spawn.completed as done (done.phase)}
                      <li>
                        <span class="spawn-tick" aria-hidden="true">✓</span>
                        <span class="spawn-done-label">{phaseLabel(done.phase)}</span>
                        <span class="spawn-ms">{phaseSeconds(done.ms)}</span>
                      </li>
                    {/each}
                  </ul>
                {/if}
              {/if}
              <!-- A start on another machine (#2763) is that machine's: no cancel route here, and
                   its create may legitimately outlast the local "stuck in transit" mark. -->
              {#if !sendingTo}
                {#if spawnStale}
                  <p class="spawn-stale">{m.newtask_spawn_stale()}</p>
                {/if}
                <button
                  type="button"
                  class="spawn-cancel"
                  disabled={spawnCanceling}
                  onclick={cancelCurrentSpawn}
                >
                  {spawnCanceling ? m.newtask_spawn_canceling() : m.newtask_spawn_cancel()}
                </button>
              {/if}
            </div>
          {/if}
          {#if spawnCanceled}
            <div class="spawn-canceled" role="status">{m.newtask_spawn_canceled()}</div>
          {/if}
          {#if error}
            <div class="err" role="alert">
              <span>{error}</span>
              {#if errorAction}
                <button type="button" class="retry" onclick={errorAction.run}>
                  {errorAction.label}
                </button>
              {/if}
            </div>
          {/if}
        </div>

        {#if !mobile}
          <div class="rail">
            <span class="group-label">{m.newtask_group_mode()}</span>
            {@render modeSeg()}
            <div class="rule"></div>
            {@render settingsGroups()}
          </div>
        {/if}
      </div>

      {#if composing}
        <!-- 7A pinned action row: rides above the keys (the overlay is vv-synced).
             Actions run on pointerdown with preventDefault so the textarea never
             loses focus BEFORE the action lands — a blur would exit compose and
             unmount this row mid-tap. onclick duplicates the action for activation
             paths that send no pointerdown (VoiceOver, Enter). -->
        <div class="compose-actions">
          <button
            type="button"
            class="ca-btn"
            aria-label={m.newtask_attach_aria()}
            title={m.newtask_drop_hint()}
            onpointerdown={(e) => e.preventDefault()}
            onclick={() => fileInput?.click()}
            disabled={hasOutstandingUploads}
          >
            {#if hasOutstandingUploads}
              …
            {:else}
              <svg
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path
                  d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
                />
              </svg>
            {/if}
          </button>
          <button
            type="button"
            class="ca-btn"
            aria-label={m.newtask_compose_hide_keyboard_aria()}
            onpointerdown={(e) => {
              e.preventDefault();
              promptInput?.blur();
            }}
            onclick={() => promptInput?.blur()}
          >
            <svg
              width="26"
              height="26"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="3.5" width="18" height="11" rx="1"></rect>
              <path d="M6.5 7h.01M10 7h.01M13.5 7h.01M17 7h.01M6.5 10h.01M17 10h.01M9 11h6"></path>
              <path d="M8.5 17.5 12 21l3.5-3.5"></path>
            </svg>
          </button>
          {#if composeSteers.length > 0}
            <!-- Click-only: every swipe-to-scroll starts with a pointerdown on a chip, and
                 the browser suppresses the click after a pan — so pointerdown just guards
                 focus (keeping compose up) and never inserts. -->
            <div class="ca-steers">
              {#each composeSteers as s (s.id)}
                <button
                  type="button"
                  class="ca-steer"
                  aria-label={m.newtask_compose_steer_aria({ label: s.label })}
                  onpointerdown={(e) => e.preventDefault()}
                  onclick={() => pickComposeSteer(s)}
                >
                  <span aria-hidden="true">{s.emoji || "⇥"}</span>
                  {s.label}
                </button>
              {/each}
            </div>
          {/if}
          <button
            type="button"
            class="ca-next"
            onpointerdown={(e) => {
              e.preventDefault();
              promptInput?.blur();
            }}
            onclick={() => promptInput?.blur()}
          >
            {m.newtask_compose_next()}
          </button>
        </div>
      {/if}

      <!-- Footer: readiness line, when to start (desktop) + always-visible CTA. -->
      <div class="cfoot">
        {#if held}
          <!-- The reveal owns the status slot while it is up; the upload line
               and the readiness line both return the moment it is released. -->
          <span class="keymap-held">{m.keymap_footer_held({ mod: modLabel(isMac) })}</span>
        {:else if hasOutstandingUploads}
          <div class="upload-status" aria-live="polite">
            {#if uploadCurrentLengthComputable === false}
              <progress
                class="upload-progress"
                max="100"
                aria-label={m.newtask_upload_progress_aria()}
              ></progress>
            {:else}
              <progress
                class="upload-progress"
                max="100"
                value={uploadPercent}
                aria-label={m.newtask_upload_progress_aria()}
              ></progress>
            {/if}
            <span class="upload-summary">
              {m.newtask_upload_file_count({
                current: uploadFileIndex,
                total: uploadTotalFiles,
              })}
              {#if uploadCurrentLengthComputable === false}
                · {m.newtask_uploading()}
              {:else}
                · {m.newtask_upload_percent({ percent: uploadPercent })} ·
                {#if uploadFinishing}
                  {m.newtask_upload_finishing()}
                {:else if uploadEta}
                  {m.newtask_upload_eta({ time: uploadEta })}
                {:else}
                  {m.newtask_upload_eta_calculating()}
                {/if}
              {/if}
            </span>
            {#if mobile}
              <!-- A phone browser suspends a backgrounded tab, which stalls the upload. -->
              <span class="upload-keep-open">{m.newtask_upload_keep_tab_open()}</span>
            {/if}
          </div>
        {:else}
          <span class="readiness">
            {#if readiness.blocker}
              <span class="r-blocked" aria-hidden="true">·</span>
              {blockerCopy(readiness.blocker)}
            {:else if startsEarly && earlyMachine}
              <span class="r-wait" aria-hidden="true">·</span>
              {startsEarly === "unclear"
                ? m.newtask_readiness_requirements_unclear()
                : m.newtask_readiness_requirements_pending()}
              <span class="r-hint">
                {startsEarly === "unclear"
                  ? m.newtask_readiness_early_unclear_hint({ machine: earlyMachine.name })
                  : m.newtask_readiness_early_hint({ machine: earlyMachine.name })}
              </span>
            {:else}
              <span class="r-ok" aria-hidden="true">✓</span>
              {m.newtask_readiness_ready()} ·
              {#if mobile && footerCapacity}
                <span class="r-cap">
                  {footerCapacity.code}
                  {m.newtask_provider_capacity_free({ pct: footerCapacity.freePct })}
                </span>
              {:else}
                {m.newtask_readiness_branches({ base: baseBranch })}
              {/if}
            {/if}
          </span>
          {#if !coarse.current && !showDualCta && !followsTask}
            <span class="keymap-idle">{m.keymap_footer_idle({ mod: modLabel(isMac) })}</span>
          {/if}
        {/if}
        {#if !mobile}
          {@render startWhenField(true)}
        {/if}
        {#if hasOutstandingUploads}
          <button class="run" type="button" disabled>
            <span>
              {uploadFinishing
                ? m.newtask_upload_finishing()
                : uploadCurrentLengthComputable !== false
                  ? m.newtask_upload_cta({ percent: uploadPercent })
                  : m.newtask_uploading()}
            </span>
          </button>
        {:else if showDualCta}
          <div class="run-dual">
            <!-- ⌘↵ lands here, not on "submit anyway": the registry's `submit`
                 row calls submit() with force defaulting to false, which is
                 exactly this button. Only the button the key actually presses
                 may claim it — advertising it on both would be a lie on one. -->
            <button
              class="run run-hold"
              type="button"
              aria-keyshortcuts={shortcutAttr("submit")}
              disabled={!readiness.canSubmit}
              onclick={(e) => submit(e, false)}
            >
              <span>{submitting ? m.newtask_spawning() : m.newtask_hold_for_reset()}</span>
              {#if held}
                <Keycap id="submit" ctx={keymapCtx} flash={hold.flash === "submit"} />
              {/if}
            </button>
            <button
              class="run run-anyway"
              type="button"
              disabled={!readiness.canSubmit}
              onclick={(e) => submit(e, true)}
            >
              <span>{m.newtask_submit_anyway()}</span>
            </button>
          </div>
        {:else}
          <button
            class={[
              "run",
              { "run-early": startsEarly === "pending", "run-anyway": startsEarly === "unclear" },
            ]}
            type="submit"
            aria-keyshortcuts={shortcutAttr("submit")}
            disabled={!readiness.canSubmit}
            title={coarse.current ? undefined : isMac ? "⌘ + Enter" : "Ctrl + Enter"}
          >
            <span>
              {submitLabel}
            </span>
            {#if held}
              <Keycap id="submit" ctx={keymapCtx} flash={hold.flash === "submit"} />
            {:else if !submitting && !coarse.current}
              <kbd class="kbd">{isMac ? "⌘↵" : "Ctrl+↵"}</kbd>
            {/if}
          </button>
        {/if}
      </div>
    </div>

    {#if mobile && activeSheet === "engine"}
      <MobileEngineSheet
        label={m.newtask_engine_sheet_title()}
        title={m.newtask_engine_sheet_title()}
        onclose={() => (activeSheet = null)}
      >
        {@render settingsGroups()}
      </MobileEngineSheet>
    {:else if mobile && activeSheet === "context"}
      <MobileEngineSheet
        label={m.newtask_context_sheet_title()}
        title={m.newtask_context_sheet_title()}
        onclose={() => (activeSheet = null)}
      >
        <div class="ctx-sheet" bind:this={contextSheetEl}>
          <span class="field-label">{m.newtask_repo_label()}</span>
          <RepoSelect
            bind:this={repoSelect}
            {repos}
            windowDays={recentRepoWindowDays}
            value={repoPath}
            onchange={selectRepo}
            {onclone}
            {onfork}
            {onnewproject}
            onsync={handleSync}
            onescape={() => {
              // Keep focus INSIDE the sheet's trap: land it on the RepoSelect trigger
              // (desktop refocuses the prompt instead — that would escape this trap).
              contextSheetEl?.querySelector<HTMLElement>(".rs-trigger")?.focus();
            }}
            hideHidden
          />
          <span class="field-label">{m.newtask_branch_label()}</span>
          {#if branches.length > 0}
            <select
              class="ctx-branch-select"
              aria-label={m.newtask_branch_label()}
              bind:value={baseBranch}
            >
              {#each baseOptions as b (b)}
                <option value={b}>{b}</option>
              {/each}
            </select>
          {:else}
            <input
              class="ctx-branch-select"
              aria-label={m.newtask_branch_label()}
              bind:value={baseBranch}
              placeholder={m.newtask_branch_placeholder()}
            />
          {/if}
          {@render startWhenField(false)}
          {#if runOnShown}
            <span class="field-label">{m.newtask_runon_label()}</span>
            {@render runOnSelect("ctx-branch-select")}
          {/if}
        </div>
      </MobileEngineSheet>
    {:else if mobile && activeSheet === "sources"}
      <!-- Restores the issue/command picker #1854 dropped on mobile. Same PromptSources
           as the desktop rail; picks close the sheet under the focus contract above. -->
      <MobileEngineSheet
        label={m.newtask_sources_sheet_title()}
        title={m.newtask_sources_sheet_title()}
        onclose={() => (activeSheet = null)}
      >
        <PromptSources
          compactIssues={false}
          {repoPath}
          {issueData}
          {epicParents}
          {nativeSubIssues}
          {epicsLoaded}
          {agentProvider}
          allowIssues={!relaunch}
          onpick={(p) => {
            prompt = p;
            closeSheetFocusPrompt();
          }}
          onpickcommand={(c) => {
            pickCommandFromSource(c);
            closeSheetFocusPrompt();
          }}
          onpickissue={(i) => {
            pickIssue(i);
            closeSheetKeepFocus();
          }}
          onpicksteer={(i, s) => {
            injectSteer(i, s);
            closeSheetFocusPrompt();
          }}
        />
      </MobileEngineSheet>
    {/if}
  </form>

  <!-- The `?` card. Outside the form so its own focus trap and scrim are not
       nested inside the dialog's — it is a separate blocking surface. -->
  {#if sheetOpen}
    <KeymapSheet ctx={keymapCtx} onclose={() => (sheetOpen = false)} />
  {/if}
</div>
{#if mobile}
  <PullIndicator
    stage={pull.stage}
    distance={pull.distance}
    pullLabel={m.newtask_pull_repo()}
    releaseLabel={m.newtask_release_repo()}
  />
{/if}

{#snippet startWhenField(footer: boolean)}
  {#if startWhenShown}
    <StartWhenField
      when={startWhen}
      afterId={predecessor}
      tasks={predecessors}
      {footer}
      onwhen={(w) => (startWhen = w)}
      onafter={(id) => (afterId = id)}
    />
  {/if}
{/snippet}

{#snippet settingsGroups()}
  <!-- One prop/callback wiring for the single settings owner; rendered in exactly
       one place at a time (desktop rail or the mobile engine sheet). -->
  <RunSettingsGroups
    {agentProvider}
    shaping={shapeStatus === "running"}
    {engineFlash}
    {repoDefaultProvider}
    {model}
    {effort}
    {executionEffort}
    {sandboxProfile}
    {planGate}
    {autopilot}
    {modeLocked}
    {sandboxLocked}
    {planGateLoading}
    {autopilotLoading}
    {planGateDefault}
    {autopilotDefault}
    {baseBranch}
    {repoPath}
    {guardRepo}
    {usageLimits}
    {holdLikely}
    providerConstraint={activeProviderConstraint}
    {research}
    onProviderChange={providerChanged}
    onModelChange={(v) => {
      model = v;
      modelTouched = true;
    }}
    onEffortChange={(v) => {
      effort = v;
      effortTouched = true;
    }}
    onExecutionEffortChange={(v) => {
      executionEffort = v;
      executionEffortTouched = true;
    }}
    onSandboxChange={(v) => (sandboxProfile = v)}
    onPlanGateChange={(v) => {
      planGate = v;
      planGateTouched = true;
    }}
    onAutopilotChange={(v) => {
      autopilot = v;
      autopilotTouched = true;
    }}
    engineKeycap={held ? engineCap : undefined}
    modelKeycap={held ? modelCap : undefined}
    planGateKeycap={held ? planGateCap : undefined}
    autopilotKeycap={held ? autopilotCap : undefined}
    engineShortcut={shortcutAttr("engine")}
    modelShortcut={shortcutAttr("model")}
    planGateShortcut={shortcutAttr("plan-gate")}
    autopilotShortcut={shortcutAttr("autopilot")}
  />
{/snippet}

{#snippet modeSeg()}
  <div class="seg-row" role="group" aria-label={m.newtask_group_mode()}>
    <button
      type="button"
      class={["seg-btn", { "seg-active": mode === "code" }]}
      aria-pressed={mode === "code"}
      aria-keyshortcuts={shortcutAttr("mode-code")}
      onclick={() => setMode("code")}
    >
      {m.newtask_mode_code()}{#if held}<Keycap
          id="mode-code"
          ctx={keymapCtx}
          tight
          flash={hold.flash === "mode-code"}
        />{/if}
    </button>
    <button
      type="button"
      class={["seg-btn", { "seg-active": mode === "research" }]}
      aria-pressed={mode === "research"}
      {@attach fromAction(statusTip, () => ({ text: researchModeExplanation(), ...modeTip }))}
      aria-keyshortcuts={shortcutAttr("mode-research")}
      onclick={() => setMode("research")}
    >
      {held ? m.keymap_mode_research_short() : m.newtask_mode_research()}{#if held}<Keycap
          id="mode-research"
          ctx={keymapCtx}
          tight
          flash={hold.flash === "mode-research"}
        />{/if}
    </button>
    <button
      type="button"
      class={["seg-btn", { "seg-active": mode === "epic" }]}
      aria-pressed={mode === "epic"}
      {@attach fromAction(statusTip, () => ({ text: epicModeExplanation(), ...modeTip }))}
      aria-keyshortcuts={shortcutAttr("mode-epic")}
      onclick={() => setMode("epic")}
    >
      {m.newtask_mode_epic()}{#if held}<Keycap
          id="mode-epic"
          ctx={keymapCtx}
          tight
          flash={hold.flash === "mode-epic"}
        />{/if}
    </button>
    <button
      type="button"
      class={["seg-btn", { "seg-active": mode === "plain" }]}
      aria-pressed={mode === "plain"}
      {@attach fromAction(statusTip, () => ({ text: plainModeExplanation(), ...modeTip }))}
      aria-keyshortcuts={shortcutAttr("mode-plain")}
      onclick={() => setMode("plain")}
    >
      {m.newtask_mode_plain()}{#if held}<Keycap
          id="mode-plain"
          ctx={keymapCtx}
          tight
          flash={hold.flash === "mode-plain"}
        />{/if}
    </button>
    {#if bootstrapOffered || bootstrap}<button
        type="button"
        class={["seg-btn", { "seg-active": mode === "bootstrap" }]}
        aria-pressed={mode === "bootstrap"}
        {@attach fromAction(statusTip, () => ({ text: bootstrapModeExplanation(), ...modeTip }))}
        aria-keyshortcuts={shortcutAttr("mode-bootstrap")}
        onclick={() => setMode("bootstrap")}
      >
        {m.newtask_mode_bootstrap()}{#if held}<Keycap
            id="mode-bootstrap"
            ctx={keymapCtx}
            tight
            flash={hold.flash === "mode-bootstrap"}
          />{/if}
      </button>{/if}
  </div>
{/snippet}

{#snippet repoCap()}
  <Keycap id="repo" ctx={keymapCtx} flash={hold.flash === "repo"} />
{/snippet}

{#snippet engineCap()}
  <Keycap id="engine" ctx={keymapCtx} flash={hold.flash === "engine"} />
{/snippet}

{#snippet modelCap()}
  <Keycap id="model" ctx={keymapCtx} flash={hold.flash === "model"} />
{/snippet}

{#snippet planGateCap()}
  <Keycap id="plan-gate" ctx={keymapCtx} flash={hold.flash === "plan-gate"} />
{/snippet}

{#snippet autopilotCap()}
  <Keycap id="autopilot" ctx={keymapCtx} flash={hold.flash === "autopilot"} />
{/snippet}

{#snippet filterCap()}
  <Keycap id="issue-filter" ctx={keymapCtx} flash={hold.flash === "issue-filter"} />
{/snippet}

{#snippet tabsCap()}
  <Keycap id="sources-tab" ctx={keymapCtx} flash={hold.flash === "sources-tab"} />
{/snippet}

{#snippet rowCap()}
  <Keycap id="list-nav" ctx={keymapCtx} flash={hold.flash === "list-nav"} />
{/snippet}

<style>
  /* Boxless wrapper for the compose body — display:contents passes flex layout
     straight through to children so the card's column layout is undisturbed. */
  .composer {
    display: contents;
  }
  .composer.hidden {
    display: none;
  }
  /* Full-screen dim + blur (the canonical `.scrim` primitive supplies both) one layer
     below the overlay, so the strip the overlay's keyboard-fitted box leaves uncovered
     still reads as backdrop. Invisible everywhere else: on mobile the card fills the
     overlay, so the two scrims never stack in view. */
  .nt-backdrop {
    z-index: 19;
  }
  .overlay {
    position: fixed;
    inset: 0;
    background: var(--color-scrim);
    display: flex;
    /* Scroll (not center-clip) when the card outgrows the viewport. Centering is
       done by the card's `margin: auto` so an over-tall card can still scroll. */
    overflow-y: auto;
    padding: 24px;
    box-sizing: border-box;
    z-index: 20;
  }
  .card {
    position: relative;
    margin: auto;
    width: min(880px, 92vw);
    max-height: 92vh;
    box-sizing: border-box;
    border: 1px solid var(--color-line-bright);
    background: var(--color-panel);
    display: flex;
    flex-direction: column;
  }
  .bracket::before,
  .bracket::after {
    content: "";
    position: absolute;
    width: 10px;
    height: 10px;
    border: 1px solid var(--color-line-bright);
  }
  .bracket::before {
    top: -1px;
    left: -1px;
    border-right: 0;
    border-bottom: 0;
  }
  .bracket::after {
    bottom: -1px;
    right: -1px;
    border-left: 0;
    border-top: 0;
  }

  /* ── header ── */
  .chead {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 16px 10px;
    border-bottom: 1px solid var(--color-line);
  }
  .chead-title {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }
  .draft-tag {
    font-size: var(--fs-micro);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    padding: 1px 6px;
    border: 1px solid var(--color-amber);
    border-radius: 2px;
    color: var(--color-amber);
  }
  .draft-bar {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 16px;
    border-bottom: 1px solid var(--color-line);
  }
  .x {
    margin-left: auto;
    background: transparent;
    border: 0;
    color: var(--color-muted);
    cursor: pointer;
    font: inherit;
  }
  .x:hover {
    color: var(--color-ink);
  }

  /* ── body: two columns separated by a hairline; each column owns its scroll ── */
  .cbody {
    /* Positioning context for the reveal scrim below — .cbody IS exactly the
       region between the header and the footer, so the scrim needs no hand-
       measured insets and stays correct at any header height. */
    position: relative;
    display: grid;
    grid-template-columns: 1fr 300px;
    min-height: 0;
    flex: 1;
  }
  .left {
    min-width: 0;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    border-right: 1px solid var(--color-line);
    overflow-y: auto;
  }
  /* Never compress content to fit — the column scrolls instead (worst-case fixtures). */
  .left > :global(*) {
    flex-shrink: 0;
  }
  .rail {
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    background: var(--color-panel-2);
    overflow-y: auto;
  }
  /* Dims the CONTENT only; header and footer stay lit and keep reading normally
     (they are outside .cbody). pointer-events:none so the dialog is still fully
     operable while the keycaps are up — this is a reading aid, not a modal. */
  .keymap-scrim {
    position: absolute;
    inset: 0;
    z-index: 1;
    background: var(--color-scrim);
    pointer-events: none;
  }

  /* The one line of chrome the feature costs at rest. */
  .keymap-idle {
    /* First to go when the footer runs out of room, and whole: too narrow for its text, that text
       wraps below the ::before spacer, out of the one visible line. */
    display: flex;
    flex-wrap: wrap;
    flex: 0 1e9 auto;
    min-width: 0;
    height: 1lh;
    overflow: hidden;
    margin-left: 14px;
    font-size: var(--fs-micro);
    letter-spacing: 0.06em;
    color: var(--color-faint);
    white-space: nowrap;
  }
  .keymap-idle::before {
    content: "";
    width: 1px;
    height: 1lh;
  }
  .keymap-held {
    font-size: var(--fs-meta);
    letter-spacing: 0.06em;
    color: var(--color-amber);
  }

  /* Right-aligned cluster of prompt keycaps (# / ⌘V), mirroring where the old
     syntax hint sat. */
  .prompt-caps {
    margin-left: auto;
    display: flex;
    gap: 6px;
  }

  /* The mic is a component, so its absolutely-positioned keycap needs a
     relative host of its own. The left margin keeps it clear of the attach
     button's cap — two corner caps must never touch. */
  .mic-slot {
    position: relative;
    display: inline-flex;
    margin-left: 10px;
  }

  .group-label {
    font-size: var(--fs-micro);
    letter-spacing: 0.2em;
    text-transform: uppercase;
    color: var(--color-faint);
    padding-bottom: 6px;
  }
  .rule {
    flex-shrink: 0;
    height: 1px;
    background: var(--color-line);
    margin: 14px 0 12px;
  }

  /* ── context chips row ── */
  .ctx-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  /* Chip-style the existing RepoSelect trigger without touching its internals. */
  .repo-chip {
    position: relative;
    flex: 0 1 360px;
    max-width: 360px;
    min-width: 0;
  }
  .repo-chip :global(.rs-root) {
    width: 100%;
  }
  .repo-chip :global(.rs-trigger) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    border: 1px solid var(--color-line);
    background: var(--color-panel-2);
    border-radius: 2px;
    padding: 4px 10px;
    font-size: var(--fs-meta);
    color: var(--color-ink-bright);
  }
  .repo-chip :global(.rs-trigger b) {
    font-weight: 600;
    max-width: 22ch;
    flex-shrink: 0;
  }
  .repo-chip :global(.rs-trigger .rs-path) {
    min-width: 40px;
  }
  .repo-chip :global(.rs-panel) {
    min-width: 560px;
  }
  .ctx-from {
    flex-shrink: 0;
    font-size: var(--fs-meta);
    color: var(--color-faint);
  }
  .branch-chip {
    position: relative;
    display: inline-flex;
    align-items: center;
    min-width: 0;
  }
  .branch-chip select,
  .branch-chip input {
    appearance: none;
    /* Shrinks with its chip instead of sticking out of it over the next control. */
    min-width: 0;
    max-width: 22ch;
    border: 1px solid var(--color-line);
    background: var(--color-panel-2);
    border-radius: 2px;
    padding: 4px 22px 4px 10px;
    font: inherit;
    font-size: var(--fs-meta);
    color: var(--color-ink);
    cursor: pointer;
  }
  .branch-chip select:focus,
  .branch-chip input:focus {
    outline: none;
    border-color: var(--color-line-bright);
  }
  .branch-chip .chev {
    position: absolute;
    right: 8px;
    pointer-events: none;
  }
  /* The machine choice's segment of the placement route (see `runOnPick`). */
  .runon-seg {
    position: relative;
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border-left: 1px solid var(--color-line);
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-muted);
    white-space: nowrap;
  }
  .runon-seg:hover,
  .runon-seg:focus-within {
    color: var(--color-ink);
  }
  .runon-seg:has(.runon-overlay:focus-visible) {
    outline: 1px solid var(--color-line-bright);
    outline-offset: -1px;
  }
  .runon-overlay {
    /* statusTip sets an inline `position: relative` on its trigger; in flow, the invisible
       select would widen the segment by its longest option. */
    position: absolute !important;
    inset: 0;
    width: 100%;
    height: 100%;
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    border: 0;
    opacity: 0;
    cursor: pointer;
    font: inherit;
    font-size: var(--fs-meta);
  }
  .chev {
    color: var(--color-muted);
    font-size: var(--fs-micro);
  }

  /* Desktop: the notices wrapper is transparent to layout — its children flow in
     `.left` exactly as before. It becomes a real flex scroller only on mobile. */
  .nt-notices {
    display: contents;
  }
  .nt-upstream {
    font-size: var(--fs-micro);
    color: var(--color-muted);
  }
  .nt-upstream-warn {
    color: var(--status-warn);
  }

  /* ── prompt hero ── */
  .prompt-block {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-height: 0;
  }
  .prompt-label-row {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .prompt-label {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }
  .syntax-hint {
    margin-left: auto;
    font-size: var(--fs-micro);
    color: var(--color-faint);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* The hero is ONE bordered object — the only field with the bright border. */
  .hero {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    background: var(--color-inset);
  }
  .prompt-wrap {
    position: relative;
    display: flex;
    flex-direction: column;
  }
  /* A shape round is reading the prompt. The dot pulse encodes "work happening", so it keeps
     running under reduced motion (see the guard in app.css); the passing line is decoration. */
  .prompt-reading {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--fs-micro);
    color: var(--color-amber);
  }
  .live-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--color-amber);
    animation: dot-pulse 1.4s ease-in-out infinite !important;
  }
  .prompt-scan {
    position: absolute;
    left: 0;
    right: 0;
    top: 0;
    height: 1px;
    background: var(--color-amber);
    opacity: 0;
    pointer-events: none;
    animation: prompt-scan 3.6s ease-in-out infinite;
  }
  @keyframes prompt-scan {
    0% {
      top: 0;
      opacity: 0;
    }
    12%,
    70% {
      opacity: 0.6;
    }
    82%,
    100% {
      top: 100%;
      opacity: 0;
    }
  }
  textarea {
    background: transparent;
    border: 0;
    color: var(--color-ink-bright);
    font: inherit;
    font-size: var(--fs-base);
    line-height: 1.5;
    padding: 10px;
    min-height: 132px;
    width: 100%;
    box-sizing: border-box;
    resize: none;
    max-height: 40vh;
    overflow-y: auto;
  }
  textarea::placeholder {
    color: var(--color-faint);
  }
  textarea:focus {
    outline: none;
  }
  /* Focus brightens the hero border (no outer glow ring). */
  .hero:focus-within {
    border-color: var(--color-ink);
  }
  .toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 6px 8px;
    border-top: 1px solid var(--color-line);
  }
  /* Attach: icon + word, so the affordance is readable rather than inferred from a lone
     glyph. A labeled control follows the `.gbtn` recipe (see /design-system), not the
     square icon-button one — hence auto width and the meta type scale. */
  .tool-btn {
    /* Containing block for its absolutely-positioned keycap. */
    position: relative;
    flex-shrink: 0;
    height: 28px;
    padding: 0 8px;
    gap: 6px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    cursor: pointer;
  }
  .tool-btn svg {
    width: var(--icon-btn-glyph);
    height: var(--icon-btn-glyph);
    display: block;
  }
  .tool-label {
    white-space: nowrap;
  }
  .tool-btn:hover {
    background: var(--color-hover);
    border-color: var(--color-line-bright);
  }
  .tool-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .tool-btn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  /* A running shape round: busy, not dimmed like an unavailable control. */
  .tool-btn.shaping:disabled {
    opacity: 1;
    color: var(--color-amber);
    border-color: var(--color-amber);
  }
  .tool-btn.shaping svg {
    animation: shape-btn-turn 2.4s linear infinite;
  }
  /* The passive coaching hint (#4177): quiet text in Shape's slot, amber edge like Shape's. */
  .coach-hint {
    margin: 0;
    padding: 6px 10px;
    border-left: 2px solid var(--color-amber);
    color: var(--color-muted);
    font-size: var(--fs-meta);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .coach-hint span {
    cursor: help;
  }
  .coach-hint span:focus-visible {
    outline: none;
    box-shadow: 0 0 0 1px var(--color-amber);
  }
  .shape-btn-clock {
    font-family: var(--font-mono);
    letter-spacing: 0;
  }
  @keyframes shape-btn-turn {
    to {
      transform: rotate(360deg);
    }
  }
  /* Inline mic (MicButton's inline variant) matches the tool-btn footprint. */
  .toolbar :global(.micbtn-anchor.inline) {
    position: static;
    height: auto;
  }
  .toolbar :global(.micbtn.inline) {
    position: static;
    width: 28px;
    height: 28px;
    border-color: var(--color-line);
    background: transparent;
    color: var(--color-muted);
  }
  .toolbar :global(.micbtn.inline svg) {
    width: 14px;
    height: 14px;
  }
  .char-count {
    margin-left: auto;
    flex-shrink: 0;
    font-size: var(--fs-micro);
    color: var(--color-faint);
    font-variant-numeric: tabular-nums;
  }

  .prompt-delivery {
    font-size: var(--fs-micro);
    color: var(--color-muted);
    overflow-wrap: anywhere;
  }

  .field-note {
    font-size: var(--fs-micro);
    color: var(--color-muted);
  }
  .field-label {
    font-size: var(--fs-micro);
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--color-muted);
  }

  .spawn {
    display: flex;
    flex-direction: column;
    gap: 6px;
    align-items: flex-start;
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    padding: 8px 10px;
    font-size: var(--fs-meta);
  }
  .spawn-note {
    color: var(--color-amber);
    letter-spacing: 0.06em;
  }
  .spawn-now {
    display: flex;
    align-items: baseline;
    gap: 8px;
    width: 100%;
  }
  .spawn-phase {
    color: var(--color-ink-bright);
  }
  .spawn-clock {
    margin-left: auto;
    color: var(--color-muted);
    font-variant-numeric: tabular-nums;
  }
  .spawn-why {
    margin: 0;
    color: var(--color-muted);
  }
  .spawn-stale {
    margin: 0;
    color: var(--color-ink-bright);
  }
  .spawn-done {
    list-style: none;
    margin: 0;
    padding: 0;
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .spawn-done li {
    display: flex;
    align-items: baseline;
    gap: 6px;
    color: var(--color-faint);
  }
  .spawn-tick {
    color: var(--color-green);
  }
  .spawn-ms {
    margin-left: auto;
    font-variant-numeric: tabular-nums;
  }
  .spawn-cancel {
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-amber);
    font: inherit;
    font-size: var(--fs-meta);
    letter-spacing: 0.06em;
    padding: 3px 8px;
    cursor: pointer;
  }
  .spawn-cancel:hover:not(:disabled) {
    border-color: var(--color-amber);
  }
  .spawn-cancel:disabled {
    color: var(--color-faint);
    cursor: default;
  }
  .spawn-canceled {
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  .err {
    color: var(--color-red);
    font-size: var(--fs-meta);
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .retry {
    flex-shrink: 0;
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-amber);
    font: inherit;
    font-size: var(--fs-meta);
    letter-spacing: 0.06em;
    padding: 3px 8px;
    cursor: pointer;
  }
  .retry:hover {
    border-color: var(--color-amber);
  }

  /* ── mode segmented control (design-system seg recipe; amber active text) ── */
  .seg-row {
    display: flex;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    overflow: hidden;
  }
  .seg-btn {
    flex: 1;
    min-width: 0;
    border: 0;
    border-right: 1px solid var(--color-line);
    background: none;
    font-family: inherit;
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    cursor: pointer;
    padding: 6px 2px;
    color: var(--color-muted);
    text-align: center;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .seg-btn:last-child {
    border-right: 0;
  }
  .seg-btn:hover {
    color: var(--color-ink);
  }
  .seg-btn.seg-active {
    color: var(--color-amber);
    background: var(--color-sel);
  }
  .seg-btn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }

  /* ── footer ── */
  .cfoot {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 16px;
    border-top: 1px solid var(--color-line);
    background: var(--color-head);
  }
  .readiness {
    min-width: 0;
    font-size: var(--fs-meta);
    color: var(--color-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .readiness .r-ok {
    color: var(--color-green);
  }
  .readiness .r-blocked {
    color: var(--color-faint);
  }
  .readiness .r-wait {
    color: var(--color-amber);
  }
  .readiness .r-hint {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .readiness .r-cap {
    font-variant-numeric: tabular-nums;
  }
  .upload-status {
    min-width: 0;
    flex: 1;
    display: grid;
    gap: 5px;
  }
  .upload-progress {
    width: 100%;
    height: 4px;
    appearance: none;
    border: 0;
    background: var(--color-inset);
    color: var(--color-amber);
  }
  .upload-progress::-webkit-progress-bar {
    background: var(--color-inset);
  }
  .upload-progress::-webkit-progress-value {
    background: var(--color-amber);
  }
  .upload-progress::-moz-progress-bar {
    background: var(--color-amber);
  }
  .upload-summary {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    font-variant-numeric: tabular-nums;
  }
  .upload-keep-open {
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  .run {
    margin-left: auto;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    border: 1px solid var(--color-amber);
    color: var(--color-amber);
    background: transparent;
    padding: 9px 18px;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    font: inherit;
    font-size: var(--fs-meta);
    cursor: pointer;
    box-shadow: inset 0 0 18px -10px var(--color-amber);
  }
  .run span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .run:disabled {
    opacity: 0.6;
    cursor: not-allowed;
    color: var(--color-faint);
    border-color: var(--color-line);
    box-shadow: none;
  }
  /* The start is on offer while the requirements are still being read: the sweep says so. */
  .run-early {
    position: relative;
    overflow: hidden;
  }
  .run-early::after {
    content: "";
    position: absolute;
    left: 0;
    bottom: 0;
    width: 35%;
    height: 2px;
    background: var(--color-amber);
    animation: run-early-sweep 1.4s linear infinite;
  }
  @keyframes run-early-sweep {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(286%);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .run-early::after {
      animation: none;
      width: 100%;
      opacity: 0.5;
    }
  }
  .run-dual {
    margin-left: auto;
    display: flex;
    gap: 8px;
    min-width: 0;
  }
  .run-dual .run {
    margin-left: 0;
    flex-shrink: 1;
  }
  /* "When" sits right before the button it changes. Short of room, the readiness line gives way
     first, then a long repo name in the button. */
  .cfoot > :global(.start-when) {
    flex-shrink: 0;
    margin-left: auto;
  }
  .cfoot > :global(.start-when + .run),
  .cfoot > :global(.start-when + .run-dual) {
    flex-shrink: 1;
    min-width: 0;
    margin-left: 0;
  }
  .cfoot:has(> :global(.start-when)) > .readiness {
    /* Orders of magnitude apart, so the next in line loses not even a pixel before its turn. */
    flex-shrink: 1e5;
  }
  .run-anyway {
    border-color: var(--color-line-bright);
    color: var(--color-ink);
    box-shadow: none;
  }
  .run-anyway:not(:disabled):hover {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .kbd {
    flex-shrink: 0;
    font: inherit;
    font-size: var(--fs-micro);
    letter-spacing: 0.04em;
    text-transform: none;
    color: var(--color-amber);
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    padding: 1px 5px;
    opacity: 0.75;
  }

  .card.dragging {
    border-color: var(--color-amber);
    box-shadow: inset 0 0 30px -16px var(--color-amber);
  }

  .relaunch-note {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 6px 8px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    background: var(--color-inset);
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  .issue-ref {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    background: var(--color-inset);
    font-size: var(--fs-meta);
  }
  .issue-assigned-notice,
  .issue-blocked-notice {
    margin: -6px 0 0;
    display: flex;
    align-items: baseline;
    gap: 4px;
    font-size: var(--fs-micro);
    color: color-mix(in oklab, var(--color-warn) 80%, var(--color-muted));
  }
  .issue-assigned-notice .glyph,
  .issue-blocked-notice .glyph {
    flex-shrink: 0;
  }
  .issue-ref-label {
    flex-shrink: 0;
    font-size: var(--fs-micro);
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--color-faint);
  }
  .issue-ref-num {
    font-family: var(--font-mono);
  }
  .issue-ref-link {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-amber);
    text-decoration: none;
  }
  .issue-ref-link:hover {
    text-decoration: underline;
  }
  .issue-ref-x {
    flex-shrink: 0;
    background: transparent;
    border: 0;
    color: var(--color-muted);
    cursor: pointer;
    font: inherit;
    line-height: 1;
  }

  /* ── mobile: full-height sheet, fixed header/footer, single middle scroller ──
     Short-and-touch is OR'd in so phone LANDSCAPE gets this layout too, while a short
     DESKTOP window (fine pointer) stays on the rail — mirrors the `mobile` gate. */
  @media (max-width: 768px), (max-height: 480px) and (pointer: coarse) {
    .overlay {
      align-items: stretch;
      justify-content: stretch;
      padding: 0;
    }
    .card {
      width: 100%;
      max-width: none;
      /* Fill the overlay, which the viewport effect shrinks to the region above the
         keyboard — so the footer/CTA stay visible instead of hiding behind it. The
         100dvh is the no-keyboard fallback (overlay ≈ full viewport then). */
      max-height: 100%;
      height: 100dvh;
      /* clear the status bar / Dynamic Island in a standalone PWA (#3795) */
      padding-top: env(safe-area-inset-top);
      margin: 0;
      border: 0;
      /* Degenerate backstop: at a region so short that the pinned header/footer +
         controls exceed it, `.left`'s overflow:visible content contributes to the
         card's scroll height and the whole card scrolls, keeping the CTA reachable.
         The fixed sheets are unaffected — their containing block is `.overlay`, an
         ancestor of `.card`. */
      overflow-y: auto;
    }
    .bracket::before,
    .bracket::after {
      display: none;
    }
    .chead {
      min-height: 44px;
      box-sizing: border-box;
      /* No vertical padding: the chip / context segments are the header's tap targets
         and stretch to fill the full 44px row themselves (a11y touch floor). */
      padding: 0 6px 0 16px;
    }
    .chead-title {
      display: none;
    }
    .ctx-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-height: 44px;
      min-width: 0;
      max-width: 80vw;
      border: 1px solid var(--color-line);
      background: var(--color-panel-2);
      border-radius: 2px;
      padding: 6px 10px;
      font: inherit;
      font-size: var(--fs-base);
      color: var(--color-ink-bright);
      cursor: pointer;
    }
    .ctx-chip b {
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ctx-chip .ctx-branch {
      color: var(--color-faint);
      font-size: var(--fs-meta);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .x {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 44px;
      height: 44px;
      font-size: var(--fs-lg);
    }
    .cbody {
      display: flex;
      min-height: 0;
      /* Grow into free space but NEVER shrink below content: when the region is too
         short for the pinned header/footer + controls, `.card` scrolls instead of the
         field being squeezed into overlap. */
      flex: 1 0 auto;
    }
    .left {
      flex: 1;
      min-height: 0;
      border-right: 0;
      padding: 12px 16px;
      /* The column itself no longer scrolls — that is what let the controls scroll
         away. Only `.nt-notices` scrolls (below); the prompt block, mode/engine and
         error are pinned by the base `.left > * { flex-shrink: 0 }` rule. Overflow
         is visible so the degenerate case feeds `.card`'s scroll (see `.card`). */
      overflow: visible;
    }
    /* Notices are the ONLY scrollable region on mobile. Empty → 0 height, so no
       notice costs no space (no conditional wrapper needed). */
    .nt-notices {
      display: flex;
      flex-direction: column;
      gap: 12px;
      flex: 0 1 auto;
      min-height: 0;
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
    }
    /* The prompt hero is the flexible box: it grows into free space and, when the
       region is short, shrinks toward its content floor so the pinned controls below
       stay in view. That floor is the `flex-shrink: 0` toolbar plus the prompt-wrap's
       explicit min-height (~one line) — and it is TEXT-INDEPENDENT because the textarea
       is taken out of flow below, so a long prompt cannot re-inflate the block. Its
       own `overflow-y: auto` scrolls the text inside the field instead. */
    .prompt-block {
      flex: 1 1 0;
      display: flex;
      min-height: auto;
    }
    .hero {
      flex: 1;
      min-height: auto;
    }
    .prompt-wrap {
      flex: 1;
      /* One-line floor for the field; the toolbar (flex-shrink:0) adds the rest. */
      min-height: 3rem;
    }
    textarea {
      /* Absolutely positioned so the textarea contributes NOTHING to intrinsic sizing
         — that is what keeps a long prompt from inflating the block's min-content back
         to the unbounded height. It fills `.prompt-wrap` and scrolls its own content.
         16px font comes from the global iOS no-zoom guard in app.css. */
      position: absolute;
      inset: 0;
      height: auto;
      min-height: 0;
      max-height: none;
      font-size: var(--fs-lg);
      line-height: 1.45;
      -webkit-overflow-scrolling: touch;
    }
    .toolbar {
      padding: 8px;
    }
    .tool-btn {
      height: 44px;
      padding: 0 12px;
    }
    .toolbar :global(.micbtn.inline) {
      width: 44px;
      height: 44px;
    }
    .toolbar :global(.micbtn.inline svg) {
      width: var(--icon-btn-glyph);
      height: var(--icon-btn-glyph);
    }
    .char-count {
      font-size: var(--fs-meta);
    }
    /* Sources-sheet trigger: icon-only `#` at a 44×44 tap target (a11y floor), sized to
       never wrap the toolbar even beside attachment chips. */
    .sources-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      width: 44px;
      height: 44px;
      background: transparent;
      border: 0;
      font: inherit;
      font-size: var(--fs-lg);
      color: var(--color-muted);
      cursor: pointer;
    }
    .sources-btn:hover {
      color: var(--color-ink);
    }
    .seg-btn {
      min-height: 44px;
      font-size: var(--fs-meta);
      letter-spacing: 0.1em;
    }
    .engine-summary {
      display: flex;
      align-items: center;
      gap: 8px;
      min-height: 44px;
      box-sizing: border-box;
      padding: 12px;
      border: 1px solid var(--color-line);
      border-radius: 2px;
      background: var(--color-panel-2);
      font: inherit;
      cursor: pointer;
      text-align: left;
    }
    .es-label {
      flex-shrink: 0;
      font-size: var(--fs-micro);
      letter-spacing: 0.16em;
      text-transform: uppercase;
      color: var(--color-muted);
    }
    .es-value {
      min-width: 0;
      font-size: var(--fs-meta);
      color: var(--color-ink);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .es-gate {
      color: var(--color-faint);
    }
    .es-gate.on {
      color: var(--color-amber);
    }
    .engine-summary .chev {
      margin-left: auto;
    }
    /* ── 7A compose state: keyboard up on a touch device ──────────────────────
       Everything already confirmed folds away; the prompt owns the visible
       viewport. `.err` is intentionally KEPT — attach is usable during compose,
       so failure feedback must stay visible. */
    .card.composing .nt-upstream,
    .card.composing :global(.nt-strip),
    .card.composing :global(.nt-base-repair),
    .card.composing :global(.nt-video-brief),
    .card.composing .relaunch-note,
    .card.composing .field-note,
    .card.composing .issue-ref,
    .card.composing .issue-assigned-notice,
    .card.composing .issue-blocked-notice,
    .card.composing .seg-row,
    .card.composing .engine-summary,
    .card.composing .toolbar,
    .card.composing .cfoot {
      display: none;
    }
    .card.composing .hero,
    .card.composing .hero:focus-within {
      border-color: var(--color-amber);
    }
    /* Header context line (repo · branch · engine · gate) — two tap targets. */
    .ctx-line {
      display: flex;
      align-items: stretch;
      gap: 2px;
      min-width: 0;
      font-size: var(--fs-meta);
      color: var(--color-ink);
    }
    .ctx-seg {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      /* Fills `.chead`'s 44px row — the a11y touch floor. */
      min-height: 44px;
      border: 0;
      background: none;
      padding: 0 4px;
      font: inherit;
      font-size: var(--fs-meta);
      color: inherit;
      cursor: pointer;
    }
    /* The repo NAME absorbs all the shrink; the engine segment is short and fixed. */
    .ctx-seg-repo {
      min-width: 0;
    }
    /* Branch holds its ground so a long repo name can't squeeze `main` down to `m…`.
       Capped so an unusually long branch still can't crowd out the name. */
    .ctx-seg-repo .ctx-dim {
      flex-shrink: 0;
      max-width: 12ch;
    }
    .ctx-seg-engine {
      flex-shrink: 0;
    }
    .ctx-seg .chev {
      flex-shrink: 0;
      color: var(--color-faint);
      font-size: var(--fs-micro);
    }
    .ctx-line b {
      font-weight: 600;
      color: var(--color-ink-bright);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ctx-line .ctx-dim {
      min-width: 0;
      color: var(--color-faint);
      font-size: var(--fs-micro);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ctx-line .es-gate {
      flex-shrink: 0;
      font-size: var(--fs-micro);
    }
    /* Slim in-field meta line replacing the folded toolbar. */
    .compose-meta {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      padding: 4px 8px;
      font-size: var(--fs-micro);
      color: var(--color-faint);
    }
    .compose-meta .cm-count {
      font-variant-numeric: tabular-nums;
    }
    .compose-meta .cm-hint {
      margin-left: auto;
    }
    /* Pinned action row: attach · hide keyboard · issue steers · Next →. */
    .compose-actions {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
    }
    .ca-btn {
      flex-shrink: 0;
      width: 48px;
      height: 44px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      border: 1px solid var(--color-line);
      border-radius: 2px;
      color: var(--color-ink);
      font: inherit;
      font-size: var(--fs-lg);
      cursor: pointer;
    }
    .ca-btn:disabled {
      opacity: 0.6;
    }
    .ca-steers {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      gap: 8px;
      overflow-x: auto;
      overscroll-behavior-x: contain;
      scrollbar-width: none;
    }
    .ca-steers::-webkit-scrollbar {
      display: none;
    }
    .ca-steer {
      flex-shrink: 0;
      min-height: 44px;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 0 12px;
      background: transparent;
      border: 1px solid var(--color-line);
      border-radius: 2px;
      color: var(--color-ink);
      font: inherit;
      font-size: var(--fs-meta);
      white-space: nowrap;
      cursor: pointer;
    }
    .ca-next {
      flex-shrink: 0;
      margin-left: auto;
      min-height: 44px;
      display: flex;
      align-items: center;
      justify-content: center;
      border: 1px solid var(--color-amber);
      color: var(--color-amber);
      background: transparent;
      padding: 0 18px;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      font: inherit;
      font-size: var(--fs-meta);
      cursor: pointer;
      box-shadow: inset 0 0 18px -10px var(--color-amber);
    }
    .cfoot {
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
      padding: 10px 16px calc(10px + env(safe-area-inset-bottom));
    }
    .readiness {
      white-space: normal;
    }
    .upload-summary {
      white-space: normal;
    }
    .run,
    .run-dual .run {
      margin-left: 0;
      min-height: 44px;
      width: 100%;
      font-size: var(--fs-meta);
    }
    .run-dual {
      margin-left: 0;
      flex-direction: column;
    }
    .ctx-sheet {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    /* Repo dropdown inside the context sheet: make it an in-flow, single-scroll
       section with a sticky filter. The default RepoSelect panel is an absolute
       dropdown that opens DOWN from the trigger — in this short, bottom-anchored
       sheet that lands in the keyboard. In-flow, it instead grows the sheet-body
       (bounded to the keyboard-visible area), which is the sole scroller; the filter
       stays pinned so it — and what you type — never scrolls out of view. */
    .ctx-sheet :global(.rs-panel) {
      position: static;
      box-shadow: none;
    }
    .ctx-sheet :global(.rs-list) {
      max-height: none;
    }
    .ctx-sheet :global(.rs-filter) {
      position: sticky;
      top: 0;
      z-index: 1;
      min-height: 44px;
      box-sizing: border-box;
    }
    /* Rows scrolled into view (open, arrow keys, typing) land below the stuck filter:
       44px filter + .sheet-body's 12px top padding, which the sticky filter sits under. */
    .ctx-sheet :global(.rs-list > li) {
      scroll-margin-top: calc(44px + 12px);
    }
    .ctx-sheet .ctx-branch-select {
      background: var(--color-inset);
      border: 1px solid var(--color-line);
      color: var(--color-ink-bright);
      font: inherit;
      font-size: var(--fs-lg);
      padding: 8px 10px;
      border-radius: 2px;
      min-height: 44px;
      width: 100%;
      box-sizing: border-box;
    }

    /* Sources sheet: restore PromptSources' own flex scroll chain so `.ps-body` is the
       sole scroller — NOT `.sheet-body`. Otherwise `.ps-body`'s inner scroll never moves
       and `.ps-filter-bar` (sticky top:0) sticks to a box that never scrolls, so the
       Commands-tab search scrolls away with the sheet. Scoped by `:has(.ps-wrap)` so the
       engine and context sheets keep their own `.sheet-body` scroller untouched. */
    :global(.sheet:has(.ps-wrap) .sheet-body) {
      overflow: hidden;
      display: flex;
    }
    :global(.sheet:has(.ps-wrap) .ps-wrap) {
      flex: 1;
      min-height: 0;
      min-width: 0;
      display: flex;
      flex-direction: column;
    }
    :global(.sheet:has(.ps-wrap) .ps-head) {
      flex-shrink: 0;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
    }
    :global(.sheet:has(.ps-wrap) .open-count) {
      justify-self: end;
    }
    :global(.sheet:has(.ps-wrap) .tabs) {
      grid-column: 2;
    }
    :global(.sheet:has(.ps-wrap) .ps-body) {
      flex: 1;
      min-height: 0;
      max-height: none;
    }
    /* Meet the 44px tap-target floor for the sheet's primary controls in a touch sheet. */
    :global(.sheet:has(.ps-wrap) .tab),
    :global(.sheet:has(.ps-wrap) .issue-list-row),
    :global(.sheet:has(.ps-wrap) .filter-chip) {
      min-height: 44px;
    }
  }

  /* Landscape phone / short-and-touch (e.g. 852×393): height is the scarce axis but
     width is plentiful, so lay the dual CTA out in a row — two stacked 44px buttons
     would cost ~52px of height exactly where the region is tightest. Scoped to the
     short-and-touch branch only; narrow portrait keeps the stacked column above. */
  @media (max-height: 480px) and (pointer: coarse) {
    .run-dual {
      flex-direction: row;
    }
    .run-dual .run {
      flex: 1;
      width: auto;
    }
  }
</style>
