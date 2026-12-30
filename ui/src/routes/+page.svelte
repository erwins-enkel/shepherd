<script module lang="ts">
  import { relaunchFamilyModel, relaunchOverrides } from "./relaunch-payload";
  import { amendTargetState } from "./amend-target";
  import type { BacklogTarget } from "#lib/components/issues-panel.js";
  import { cleanTerminalCreateInput } from "#lib/format.js";
</script>

<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { BootstrapStepKind } from "#lib/components/bootstrap-checklist.js";
  import type { AdoptPreset } from "#lib/components/readiness-view.js";
  import { scopedClearIds, type ClearMergedProbes } from "#lib/components/clear-merged-scope.js";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import { onMount, tick, untrack } from "svelte";
  import { MediaQuery, SvelteSet } from "svelte/reactivity";
  import { HerdStore } from "#lib/store.svelte.js";
  import { RemotePlan } from "#lib/remote-plan.svelte.js";
  import { bootstrapBuildQueues } from "#lib/build-queue-bootstrap.js";
  import { raceSpawnCompletion } from "#lib/spawn-completion.js";
  import type { SettingsSectionId } from "#lib/settings-search.js";
  import { createTabSignal, deriveTabState } from "#lib/tab-signal.svelte.js";
  import { tabTicker } from "#lib/tab-ticker.svelte.js";
  import { appUpdated, checkForUpdate, offerUpdateReload } from "#lib/update-offer.js";
  import { clearOfflineNotice, showOfflineNotice } from "#lib/offline-notice.js";
  import {
    listSessions,
    listRemoteDispatches,
    listRemoteEpics,
    refreshUpNext,
    createSession,
    archiveSession,
    closePr,
    getLeftovers,
    relaunchSession,
    restoreSession,
    getOwedPrompt,
    handOffOwedSteps,
    stageRelaunchImages,
    ApiError,
    getUsageLimits,
    getHeavySlot,
    releaseHeavySlot,
    getUpdate,
    listMachineUpdates,
    getUpdateLog,
    getHerdrUpdate,
    getCodexUpdate,
    getPluginUpdates,
    getStarPrompt,
    gitStates,
    activityStates,
    claudeAliveStates,
    strandedStates,
    workingBlockedStates,
    backgroundBusyStates,
    blockStates,
    holdStates,
    loginRequestStates,
    ghPermissionRequestStates,
    sharedRepoRequestStates,
    actionRequestStates,
    getOperatorAssistant,
    subagentStates,
    previewStates,
    getBacklog,
    getSettings,
    listBranches,
    pickBaseBranch,
    getMergedClearable,
    clearMerged,
    getDrain,
    getAutoMerge,
    getCompletedEpics,
    dismissCompletedEpic,
    ackEpicMigrations,
    acknowledgeCompletedEpic,
    ackManualSteps,
    landEpic,
    resolveLandingConflicts,
    repairLandingCi,
    getEpic,
    getDiagnostics,
    getPlugins,
    halt as apiHalt,
    getBuildQueues,
    listHeld,
    updateHeld,
    invokePluginRoute,
    mergePr,
    setShelved,
  } from "#lib/api.js";
  import type {
    AgentProvider,
    CompletedEpic,
    CreateInput,
    DeployState,
    BacklogPayload,
    HeldTask,
    GitState,
    Issue,
    IssueRef,
    Leftover,
    OwedFocusSnapshot,
    PostMergeSteps,
    PluginUpdatesStatus,
    PullRequest,
    SandboxProfile,
    RelaunchOverrides,
    UpNextPr,
    Session,
    Settings as Settings_,
    Steer,
    TaskRunDefaults,
    TaskRunSeed,
  } from "#lib/types.js";
  import { sortBlocked } from "#lib/triage.js";
  import { pendingAskEntries } from "#lib/ask-center.js";
  import {
    byMachine,
    inRepoFilter,
    mirroredNeedsYou,
    projectKeySlug,
    remoteBlocksReadKey,
    repoResolver,
    connectedMachineReads,
    type MachineFilter,
  } from "#lib/remote-sessions.js";
  import { machines } from "#lib/machines.svelte.js";
  import { displayStatus } from "#lib/display-status.js";
  import { steers } from "#lib/steers.svelte.js";
  import { projectIcons } from "#lib/projectIcons.svelte.js";
  import { settingsSource } from "#lib/settings-source.svelte.js";
  import { repos } from "#lib/repos.svelte.js";
  import {
    reviews,
    planGates,
    spawnNotices,
    agentReports,
    repoConfig,
  } from "#lib/reviews.svelte.js";
  import { openPreviewInNewTab } from "#lib/previewOpen.js";
  import { recaps } from "#lib/recaps.svelte.js";
  import { amendments } from "#lib/amendments.svelte.js";
  import { reviewFeedback } from "#lib/review-feedback.svelte.js";
  import { upNext } from "#lib/up-next.svelte.js";
  import { upNextPrKey, upNextUi } from "#lib/up-next-ui.svelte.js";
  import { issueFilterSettings } from "#lib/issue-filter-settings.svelte.js";
  import { claudeUsageHoldLikely } from "#lib/provider-capacity.js";
  import { doneSessions } from "#lib/done.svelte.js";
  import {
    doneRailIds,
    doneSessionsForRepoFilter,
    nextDoneSelectedId,
    resolveDoneSelected,
  } from "#lib/done-filter.js";
  import {
    byOrigin,
    originCounts,
    originFilterOffered,
    type SessionOrigin,
  } from "#lib/session-origin.js";
  import {
    postMergeSteps as postMergeStepsStore,
    type OwedActions,
  } from "#lib/post-merge-steps.svelte.js";
  import TopBar from "#lib/components/TopBar.svelte";
  import { basename } from "#lib/basename.js";
  import Herd from "#lib/components/Herd.svelte";
  import { epicChildSessionMatcher, withRemoteEpics } from "#lib/components/epic-grouping.js";
  import {
    railOrder,
    railLocationsOf,
    isCommandBarChord,
    isAssistantChord,
    cycleId,
    nextBelow,
    nthId,
    altComboKey,
    isTypingTarget,
  } from "#lib/components/herd-keynav.js";
  import { createJumpHandlers } from "#lib/components/herd-jump.js";
  import { needsCentering, scrollParentOf } from "#lib/components/herd-reveal.js";
  import { normalizeEpicCollapse } from "#lib/components/herd-epic-collapse.js";
  import { isReworkRunning as isReworkRunningSession } from "#lib/components/rework-running.js";
  import {
    herdStatusOf,
    type HerdStatus,
    type HerdStatusCtx,
  } from "#lib/components/herd-status.js";
  import type { FlowCtx } from "#lib/components/herd-flow.js";
  import { herdLayout } from "#lib/herd-layout.svelte.js";
  import { buildCommands } from "#lib/command-registry.js";
  import {
    GROUP_KEY_BY_STAGE,
    shownMirrored,
    shownSessions,
    type HerdFilter,
  } from "#lib/components/herd-partition.js";
  import {
    collectReadyPrs,
    isMerging,
    mergeTrainCreateInput,
    pickTrainRepo,
  } from "#lib/components/merge-train.js";
  import Viewport from "#lib/components/Viewport.svelte";
  import OperatorAssistantPanel from "#lib/components/OperatorAssistantPanel.svelte";
  import OperatorAssistantDock from "#lib/components/OperatorAssistantDock.svelte";
  import TerminalStrip from "#lib/components/TerminalStrip.svelte";
  import { AssistantLifecycle, assistantEntries } from "#lib/operator-assistant.svelte.js";
  import {
    buildAssistantViewReport,
    scopeViewReport,
    type ViewTab,
  } from "#lib/operator-assistant-view.js";
  import { detectTerminalClient } from "#lib/terminal-client.js";
  import { summarizeClearMerged } from "#lib/clear-merged-result.js";
  import UpNextReader from "#lib/components/UpNextReader.svelte";
  import type { KickoffChoice } from "#lib/components/NewProject.svelte";
  import ActionBar from "#lib/components/ActionBar.svelte";
  import QueueStrip from "#lib/components/QueueStrip.svelte";
  import HeavySlotStrip from "#lib/components/heavy-slot/HeavySlotStrip.svelte";
  import MobileFabs from "#lib/components/MobileFabs.svelte";
  import { diagnosticsPip, withSteeringPip } from "#lib/components/top-bar/gear-pip.js";
  import HostPopover from "#lib/components/heavy-slot/HostPopover.svelte";
  import {
    needsResultRefresh,
    RESULT_REFRESH_MS,
    slotEnabled,
    slotWaitingIds,
  } from "#lib/components/heavy-slot/heavy-slot.js";
  import type DrainNoticeDialog from "#lib/components/repo-switcher/DrainNoticeDialog.svelte";
  import type { ClaimTarget } from "#lib/components/repo-switcher/drain-notice.js";
  import type { DrainStatus } from "#lib/types.js";
  import RepoSwitcher from "#lib/components/RepoSwitcher.svelte";
  import {
    nextRepoFilter,
    pickRepoSwitchTarget,
    repoChipKeyOf,
    repoChipRows,
    repoFilterScope,
    staleFilterRepos,
    successorChipKey,
    followRepoFilter,
    unplacedChipKeys,
  } from "#lib/components/queue-strip.js";
  import BacklogView from "#lib/components/BacklogView.svelte";
  import { routePageTabKey } from "#lib/components/backlog-view.js";
  import AppOverlays from "#lib/components/page/AppOverlays.svelte";
  import ExperimentPicker from "#lib/components/ExperimentPicker.svelte";
  import type { ExperimentPickerState } from "#lib/components/ExperimentPicker.svelte";
  import FeedbackDialog from "#lib/components/FeedbackDialog.svelte";
  import Toasts from "#lib/components/Toasts.svelte";
  import PullIndicator from "#lib/components/PullIndicator.svelte";
  import { pullToCommand, type PullToCommandOptions } from "#lib/actions/pullToCommand.js";
  import type { PullStage } from "#lib/pull-gesture.js";
  import LazyMount from "#lib/components/page/LazyMount.svelte";
  import type RemoteSessionDetailComponent from "#lib/components/RemoteSessionDetail.svelte";
  import {
    loadDoneRecapPanel,
    loadNewTask,
    loadRemoteSessionDetail,
    loadReposSheet,
    loadSettings as loadSettingsOverlay,
  } from "#lib/components/page/overlay-loaders.js";
  import { prefetchWhenIdle } from "#lib/lazy-component.js";
  import { registerSW, onSelectSession, onOpenUsage } from "#lib/push.js";
  import { steeringReport } from "#lib/steering-report.svelte.js";
  import { onLaunchLink, sessionIdFromLink } from "#lib/launch-link.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { clearDecommissioning, markDecommissioning } from "#lib/decommissioning.svelte.js";
  import { confirmBacklogQuickStart } from "#lib/backlog-quick-start.js";
  import { m } from "#lib/paraglide/messages.js";
  import type { FeatureAnnouncement } from "#lib/feature-announcements.js";
  import { featureAnnouncements, FABLE_FEATURE_ID } from "#lib/feature-announcements.js";
  import { resolveFableArrival } from "#lib/fable-arrival.js";
  import { featureDiscovery } from "#lib/featureDiscovery.svelte.js";
  import { computeNewEntries } from "#lib/feature-gate.js";
  import { version } from "#lib/build-info.js";
  import { sidebarCollapse, sidebarShouldCollapse } from "#lib/sidebar-collapse.svelte.js";
  import { herdWidth } from "#lib/herd-width.svelte.js";
  import { assistantLayout, assistantShareStyle } from "#lib/assistant-layout.svelte.js";
  import { createResizeDrag } from "#lib/resize-drag.js";
  import { backlogRefresh } from "#lib/backlog-refresh.svelte.js";
  // Side-effect-free (no top-level DOM/timer work) — tree-shakes out of non-demo
  // builds along with every other __DEMO__-guarded reference below.
  import { commandBarShowcase } from "#lib/demo/showcase.js";
  import { pairingSettingsOpen } from "./pairing-settings-open";
  import { steersSettingsOpen } from "./steers-settings-open";
  import {
    createDecommissionCommit,
    type DecommissionCommit,
    type DecommissionPrAction,
    type DecommissionRequest,
  } from "#lib/decommission-commit.js";
  import { describeDecommissionFailure } from "#lib/decommission-failure.js";
  import { PHONE_LAYOUT_QUERY } from "#lib/phone-layout.js";
  import {
    isMergeConfirmRefusal,
    mergeConfirmFromGit,
    mergeConfirmPayload,
    mergeRefusalResponsibility,
    type MergeTrainItem,
  } from "#lib/components/merge-confirm.js";

  const store = new HerdStore();

  // Ambient tab-state signaling (#1327): when THIS tab is backgrounded, mirror the
  // count of sessions needing the operator (blocked · ci-red · ready-to-merge) into
  // the tab title + a severity-dot favicon + the App Badge. Driven by one $effect off
  // the store here (where the HerdStore instance lives, not +layout); the aria-live
  // region below mirrors changes for screen readers. Disposed on unmount.
  const tabSignal = createTabSignal();
  $effect(() => {
    const st = deriveTabState(
      store.sessions,
      store.git,
      store.workingBlocked,
      planGates.map,
      store.backgroundBusy,
    );
    // Progress ring: selected session's build-queue completion, but ONLY when it is
    // running and nothing needs the operator (the severity dot always wins).
    const sel = selected;
    const q = sel ? store.buildQueues[sel.id] : undefined;
    let ringFraction: number | null = null;
    if (
      sel &&
      st.count === 0 &&
      displayStatus(sel, store.workingBlocked, store.backgroundBusy) === "running" &&
      q &&
      q.steps.length > 0
    ) {
      const done = q.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
      ringFraction = done / q.steps.length;
    }
    tabSignal.update({ ...st, attended: store.attended, ticker: tabTicker.enabled, ringFraction });
  });
  $effect(() => () => tabSignal.dispose());

  // PR identity keys (`${repoPath}#${number}`) currently owned by a running merge
  // train — a session that's flagged merging and has an open PR number. Threaded
  // down to the backlog PRs panel so each in-train row shows a badge + its manual
  // merge button is disabled (the train owns the merge).
  // NB: isMerging is called WITHOUT nowMs on purpose. Marks appear/disappear on
  // `session:merging` store events (not the clock), so this re-derives only when
  // the store changes — passing nowMs would rebuild the Set every 1s tick and
  // re-render every backlog PR row for a 24h-backstop boundary that never bites
  // in practice (cf. the partition's same nowMs-avoidance choice).
  const inTrainPrs = $derived(
    new Set(
      store.sessions
        .filter((s) => isMerging(s))
        .map((s) => {
          const n = store.git[s.id]?.number;
          return n != null ? `${s.repoPath}#${n}` : null;
        })
        .filter((k): k is string => k !== null),
    ),
  );
  let selectedId = $state<string | null>(null);
  // Monotonic tick bumped when a row's Preview badge is clicked; passed to the
  // Viewport so it switches to its Preview tab. A counter (not a boolean) so a
  // repeat click on the already-selected session still re-triggers the open.
  let openPreviewTick = $state(0);
  // A row's Login Request "Open browser" CTA (#2882) → that session's Browser tab. Carries the
  // target id (like renameRequest) so a later Viewport mount for another session ignores it.
  let browserRequest = $state<{ id: string; tick: number } | null>(null);
  let browserRequestSeq = 0;
  let renameRequest = $state<{ id: string; tick: number } | null>(null);
  let renameRequestSeq = 0;
  // Flatten the /api/preview snapshot ({ id: { previewPort, serve? } }) into the
  // store's flat sessionId → port|null map (unchanged shape; serve is separate).
  function flattenPreview(
    map: Record<string, { previewPort: number | null; serve?: "ok" | "failed" }>,
  ): Record<string, number | null> {
    return Object.fromEntries(Object.entries(map).map(([id, v]) => [id, v.previewPort]));
  }
  // Extract the tailscale-serve registration status from the /api/preview snapshot
  // into the store's sessionId → "ok"|"failed" map (absent = not managed / no mapping).
  function extractServe(
    map: Record<string, { previewPort: number | null; serve?: "ok" | "failed" }>,
  ): Record<string, "ok" | "failed"> {
    return Object.fromEntries(
      Object.entries(map).flatMap(([id, v]) => (v.serve ? [[id, v.serve]] : [])),
    );
  }
  // Keep Preview-chip behavior deterministic: rows only resolve their mode after
  // the repo config fetch has settled. Successful loads use the persisted repo
  // mode; failed loads fall back to ask so the chip never stays inert.
  $effect(() => {
    const reposWithPreview = new Set(
      store.sessions.filter((s) => store.preview[s.id] != null).map((s) => s.repoPath),
    );
    for (const repo of reposWithPreview) void repoConfig.ensure(repo);
  });
  // A row asked to open its live preview. Inline preserves the existing select +
  // Preview-tab tick path; tab uses the same URL helper as Viewport's iframe.
  function openPreview(id: string, target: "inline" | "tab" = "inline") {
    if (target === "tab") {
      const port = store.preview[id];
      if (port == null || typeof location === "undefined") return;
      openPreviewInNewTab(settings?.previewHost ?? null, location, port);
      return;
    }
    selectUnit(id);
    openPreviewTick++;
  }
  function openBrowser(id: string) {
    selectUnit(id);
    browserRequest = { id, tick: ++browserRequestSeq };
  }
  // #2225: select the row first (so the operator sees which task they are amending), then open.
  function openAmend(id: string) {
    selectUnit(id);
    if (mobile.current) mobileScreen = "detail";
    amendTargetId = id;
  }
  function openRename(id: string) {
    selectUnit(id, false, true);
    if (mobile.current) mobileScreen = "detail";
    renameRequest = { id, tick: ++renameRequestSeq };
  }
  let showNew = $state(false);
  let showSettings = $state(false);
  let showPairing = $state(false);
  onMount(() => {
    const target = pairingSettingsOpen(window.location.href);
    if (!target) return;
    settingsTab = target.settingsTab;
    settingsDeepLink = target.settingsDeepLink;
    showPairing = target.showPairing;
    showSettings = target.showSettings;
    history.replaceState(history.state, "", target.cleanUrl);
  });
  onMount(() => () => {
    upNext.reset();
    issueFilterSettings.clear();
  });
  // The lens tabs' ready-PR badge reads the cached Up Next snapshot even with the lens closed.
  onMount(() => upNext.watch());

  // Overlays are code-split off the first-boot bundle (#3233); warm the most-opened ones once
  // the boot settles so their first open doesn't wait on the network.
  onMount(() => prefetchWhenIdle([loadNewTask, loadSettingsOverlay]));
  let showUsage = $state(false);
  // Weekly steering push taps (#4176): each bump shows Usage → Steering, even when Usage is
  // already open on another lens. Reset on close.
  let usageSteeringRequest = $state(0);
  function openUsageSteering() {
    usageSteeringRequest++;
    showUsage = true;
  }
  // Phone only: the full-screen host panel (the bar chip's popover on desktop).
  let showHostPanel = $state(false);
  let settingsTab = $state<SettingsSectionId>("workspace");
  // Whether the pending Settings open is a deep link (diagnostics dot, plugin
  // focus, steer edit, workspace picker). On mobile a deep link drills straight
  // into the section detail; a plain gear open shows the section list.
  // Resolved to the view name here (not inline in the template) so the branch
  // stays out of the template's complexity budget.
  let settingsDeepLink = $state(false);
  const settingsMobileView = $derived(settingsDeepLink ? "detail" : "list");
  let focusPluginId = $state<string | null>(null);
  // Steer id to expand + focus in the steers editor when Settings opens (set from the
  // steer chip's right-click → "Edit" action; null when the editor is opened plainly).
  let focusSteerId = $state<string | null>(null);
  let focusWorkspace = $state<"repo-overrides" | null>(null);
  let showClone = $state(false);
  let showFork = $state(false);
  let showNewProject = $state(false);
  // Where a Clone/Fork/New-project modal was opened from. The three modals are
  // shared (mounted once), so their done/close handlers branch on this: "backlog"
  // keeps the user in the Backlog panel (refetch + auto-select), "newtask" reopens
  // New Task preselected. Set on EVERY open path, reset on every close/done so a
  // cancelled backlog open can't misroute a later New-Task completion.
  let repoAddOrigin = $state<"backlog" | "newtask" | null>(null);
  // Path of a repo just added from the Backlog panel, forwarded to BacklogView to
  // auto-select it. Sticky until the next backlog close (the view applies it once).
  let backlogSelectPath = $state<string | null>(null);
  let showBroadcast = $state(false);
  // Cmd/Ctrl+K quick-switcher over sessions/repos/lenses (#1334). Opened from
  // onShortcut before the modifier/typing bails so it fires even over the terminal.
  let showCommandBar = $state(false);
  // Demo-only scripted-showcase seed (see #lib/demo/showcase.ts) — forwarded to
  // CommandBar's `initialFilter`. Stays "" on the real ⌘K path.
  let demoCommandFilter = $state("");
  // Mirror the one-shot showcase store into local state — guarded so the whole
  // subscription dead-code-eliminates out of non-demo builds. The real ⌘K path
  // (onShortcut / oncommandbar* handlers below) never touches this store, so
  // demoCommandFilter stays "" and showCommandBar is unaffected outside the demo.
  $effect(() => {
    if (!__DEMO__) return;
    const unsub = commandBarShowcase.subscribe((s) => {
      showCommandBar = s.open;
      demoCommandFilter = s.filter;
    });
    return unsub;
  });
  let showRetry = $state(false);
  // #2225: the session whose amend-task dialog is open (null = closed). Resolved to the live row
  // here rather than inline in the template — the template sits at its complexity gate.
  let amendTargetId = $state<string | null>(null);
  const amendState = $derived(amendTargetState(amendTargetId, store.sessions));
  const amendTarget = $derived(amendState.target);
  // The row can leave the herd under an open dialog (archive / decommission / clear-merged), and
  // the dialog's own onamendclose is then unreachable — it has already unmounted. Drop the id
  // here instead: it gates nothing directly any more (anyOverlayOpen tests the TARGET), but a
  // `restore` brings a session back under the same id, and a stale id would re-open the dialog.
  $effect(() => {
    if (amendState.stale) amendTargetId = null;
  });
  // Epic-diagnosis entry (command bar → arbitrary parent #, #1657). Defaults its repo
  // picker to the in-focus repo when the herd is filtered to exactly one.
  let showEpicDiagnose = $state(false);
  // "clear all merged" confirm modal: the merged sessions to clear + their leftover
  // subprocess counts per id (both fetched server-side when the modal opens). Only the ids are
  // kept: the dialog reads each one's CURRENT row, so an identity change re-scopes it.
  let clearMergedIds = $state<string[] | null>(null);
  const clearMergedSessions = $derived(
    clearMergedIds?.map(sessionRow).filter((s): s is Session => s !== undefined) ?? null,
  );
  let clearMergedLeftovers = $state<Record<string, number>>({});
  // …and where that count can't be trusted: this host or a connected machine that can't detect
  // leftovers at all, so its sessions may leak every dev server (#1923, #3694).
  let clearMergedProbes = $state<ClearMergedProbes>({ here: false, machines: new Set() });
  // Pending merge-train awaiting operator confirmation. Setting it opens the
  // confirm modal; confirming runs `run` (the original launch); closing discards
  // with zero side effects. `run` carries the full launch closure for whichever
  // trigger armed it, so the modal stays uniform across both paths.
  let pendingTrain = $state<{
    repoLabel: string;
    items: MergeTrainItem[];
    handpicked: boolean;
    otherRepoCount: number;
    run: () => Promise<void>;
  } | null>(null);
  // Herd repo filter: set of full repo paths, toggled from RepoSwitcher chips (Shift+click
  // combines several) or a card's inline repo emoji; empty = all repos. Only narrows the herd
  // list views — selection and global counts stay whole. A SvelteSet is already reactive, so it
  // is a `const` mutated in place (never reassigned) via the helpers below.
  const repoFilter = new SvelteSet<string>();
  // The single active repo when exactly one is selected, else null. Drives the single-repo
  // behaviors (selection re-target, new-task follow, composer prefill) so a multi-selection
  // never yanks selection or prefills a repo.
  const activeRepo = $derived(repoFilter.size === 1 ? [...repoFilter][0]! : null);
  // activeRepo as one of this Shepherd's checkouts — null for a project only other machines have
  // (its `project:` key names no path here), so a composer or dialog never gets it as a repo.
  const activeLocalRepo = $derived(
    activeRepo !== null && projectKeySlug(activeRepo) === null ? activeRepo : null,
  );
  // Reconcile the filter set in place (mutation, not reassignment — SvelteSet is reactive).
  function replaceRepoFilter(paths: Iterable<string>) {
    const next = new Set(paths);
    for (const p of [...repoFilter]) if (!next.has(p)) repoFilter.delete(p);
    for (const p of next) repoFilter.add(p);
  }
  // Chip / inline-emoji click: additively toggle (Shift) or reset-to-single (plain click). A
  // session's emoji names its own checkout, which may be a chip's second one: toggle that chip.
  function applyRepoFilter(repoPath: string, additive: boolean) {
    replaceRepoFilter(nextRepoFilter(repoFilter, repoChipKeyOf(repoPath, repoChips), additive));
  }
  const PINNED_REPO_KEY = "shepherd:repo-switcher-pinned";
  // Local display preference for the herd repo switcher. A pinned repo keeps its
  // normal filter behavior but sorts to the first chip slot whenever it is live.
  let pinnedRepo = $state<string | null>(null);
  onMount(() => {
    try {
      pinnedRepo = localStorage.getItem(PINNED_REPO_KEY) || null;
    } catch {
      // private mode / blocked storage: pinning stays in-memory for this page
    }
  });
  function setPinnedRepo(repoPath: string | null) {
    pinnedRepo = repoPath;
    try {
      if (repoPath) localStorage.setItem(PINNED_REPO_KEY, repoPath);
      else localStorage.removeItem(PINNED_REPO_KEY);
    } catch {
      // ignore: best-effort local preference
    }
  }
  // Latches set by selectNewSession when the herd filter follows a just-started task
  // onto its repo. That session isn't in the store yet (it arrives via WS), so two
  // effects below need coordinating until it does. Both are plain `let` (NON-reactive):
  // reading/clearing them inside an effect must not feed back into reactivity.
  //   • followingRepo — the followed repo path; holds the prune effect off that
  //     repo until its chip appears (else staleFilterRepos, seeing no chip yet,
  //     would immediately drop the repo we just set). Released once the chip lands.
  //   • followingNewSession — one-shot; suppresses the repo-switch re-target for the
  //     single filter change selectNewSession makes (selection is already on the new task).
  let followingRepo: string | null = null;
  let followingNewSession = false;
  // Chips for the repo switcher: one per repo with a live session on any machine, computed from
  // the unfiltered herd (selection/global counts stay whole). Single source — passed to the
  // switcher. Mirrored sessions count by project, so a repo only other machines still run keeps
  // its chip (and the filter on it).
  // How mirrored sessions' repositories are read for this view: a reported host is kept, a missing
  // one takes its slug's only known host. One resolver for chips, filters and the bulk-clear
  // summary, so a chip, its count and its selection agree.
  const repoResolve = $derived(
    repoResolver(repos.entries, [...store.remoteSessions, ...store.remoteEpics]),
  );
  const repoChips = $derived(
    repoChipRows(store.sessions, store.drain, store.remoteSessions, repos.entries, repoResolve),
  );
  // What the herd shows for the filter: the selected chips' keys plus every checkout they cover.
  // Everything that matches local sessions by path filters by this; the chip state stays keyed.
  const repoScope = $derived(repoFilterScope(repoFilter, repoChips));
  // Prune only the selected repos whose last live session has ended (no chip) — a filter on a
  // vanished repo would strand it in the set. Removes exactly the stale members, keeping the rest.
  $effect(() => {
    // Release the follow latch once the just-started task's session has arrived (its
    // chip now exists). repoChips is reactive, so its WS-driven change re-runs this.
    const followed = followingRepo;
    if (
      followed !== null &&
      repoChips.some((c) => c.repoPath === followed || c.paths.includes(followed))
    ) {
      followingRepo = null;
    }
    // A just-followed repo has no chip until its session arrives — that gap is expected, not a
    // vanished repo, so don't prune the repo we just followed onto. Any OTHER stale member is
    // still pruned normally — except a project whose checkout turned up here: its chip re-keyed
    // to the checkout, and the filter follows it there.
    for (const stale of staleFilterRepos(repoFilter, repoChips)) {
      if (stale === followingRepo) continue;
      repoFilter.delete(stale);
      const moved = successorChipKey(stale, repoChips, repos.entries, repoResolve);
      if (moved) repoFilter.add(moved);
    }
  });
  // A pinned repo whose chip re-keyed (a project checked out here since, a pin saved before hosts,
  // a chip whose first checkout went idle): the pin follows it.
  $effect(() => {
    const pinned = pinnedRepo;
    if (!pinned) return;
    const moved = successorChipKey(pinned, repoChips, repos.entries, repoResolve);
    if (moved) setPinnedRepo(moved);
  });
  // A checkout made here after the repo list was read (clone, bootstrap, `git clone`) leaves its
  // project on a `project:` chip, and a session started in it on a path the list doesn't know:
  // re-read the list once per such key, so the chip re-keys to the checkout. The first run after
  // the boot load is the baseline — that load is current. Plain `let`: no reactive feedback.
  let unplacedSeen: Set<string> | null = null;
  $effect(() => {
    if (!repos.loaded) return;
    const unplaced = unplacedChipKeys(repoChips, repos.entries);
    if (unplacedSeen === null) {
      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- bookkeeping only, never read reactively
      unplacedSeen = new Set(unplaced);
      return;
    }
    const fresh = unplaced.filter((key) => !unplacedSeen!.has(key));
    if (fresh.length === 0) return;
    for (const key of fresh) unplacedSeen.add(key);
    void repos.load({ rescan: true });
  });
  /** A `project:` chip's menu re-reads this machine's repos; the chip that now stands for the
   *  project (a checkout of it made here since the list was read) takes over the menu. */
  async function resolveProjectChip(key: string): Promise<string | null> {
    await repos.load({ rescan: true });
    return successorChipKey(key, repoChips, repos.entries, repoResolve);
  }
  // Picking a repo chip narrows the herd list to that repo — but the terminal would
  // otherwise keep showing whatever session was selected before, which now lives in a
  // different repo than the visible list. Re-target selection onto the chosen repo
  // (waiting-on-you session first, then first active, then any — among the other machines'
  // sessions when only they still run the repo). Tracks ONLY activeRepo
  // (everything else is untracked) so it fires on a single-repo chip switch, never on a
  // later session/block update. Keyed on activeRepo (null unless exactly one repo is
  // selected) so shift-adding a 2nd repo to a multi-selection keeps the current selection.
  $effect(() => {
    const rf = activeRepo;
    // Consume the one-shot suppression FIRST — before any early return — so it can't
    // leak (if the prune effect emptied the filter this same flush, an early
    // `rf == null` return would otherwise strand the flag true and suppress the next
    // legitimate repo-chip re-target). selectNewSession already pointed selection at a
    // just-started session in `rf` (not in the store yet — it arrives via WS), so when
    // set this skips the one re-target that would grab a *different* existing session.
    const skipFollow = followingNewSession;
    followingNewSession = false;
    if (rf == null) return; // "all repos" or a multi-selection keeps selection whole
    if (skipFollow) return;
    untrack(() => {
      const target = pickRepoSwitchTarget(
        repoFilterScope(new Set([rf]), repoChips),
        store.sessions,
        store.blocks,
        store.workingBlocked,
        selected,
        store.backgroundBusy,
        {
          sessions: inRepoFilter(store.remoteSessions, new Set([rf]), repos.entries, repoResolve),
          selectedId,
        },
      );
      // toDetail=false lives in the handler: filtering the list must not fling a
      // phone user into a terminal. Routed through jumpHandlers so a target in a
      // collapsed (desktop) lifecycle group is revealed before selection.
      if (target) void jumpHandlers.retargetForRepoFilter(target);
    });
  });
  // Session-status filter toggled from the TopBar tallies; null = all statuses.
  // Independent of the repo filter — both compose into herdSessions below. Sticky
  // by design: statuses fluctuate (running ↔ idle), so an auto-clear on count-zero
  // would pop the filter off mid-observation; the filtered empty state + chip in
  // the herd head are the way out instead.
  let statusFilter = $state<HerdStatus | null>(null);
  // The global status split (herd-status.ts) the top-bar tallies count — so a filter lists
  // exactly what its tally counts: shelved only while running, Merge carved out of Idle.
  function herdStatusCtx(): HerdStatusCtx {
    return {
      git: store.git,
      isReviewing: (id) => reviews.isReviewing(id) || planGates.isReviewing(id),
      isReworkRunning: (session) =>
        isReworkRunningSession(
          session,
          { planGate: planGates.map[session.id], review: reviews.map[session.id] },
          store.workingBlocked,
          nowMs,
          store.backgroundBusy,
        ),
      workingBlocked: store.workingBlocked,
      backgroundBusy: store.backgroundBusy,
      operatorRequests: store.operatorRequestIds,
      now: nowMs,
    };
  }
  // Origin filter (#3999): scheduled / auto-drain / manual; null = every origin. It narrows the
  // list only — the lifecycle groups stay as they are. Also narrows the Done lens below.
  let originFilter = $state<SessionOrigin | null>(null);
  // repo + status scope, before the origin filter: the origin bar counts this set
  const herdScopedSessions = $derived.by(() => {
    const byRepo = repoScope.size
      ? store.sessions.filter((s) => repoScope.has(s.repoPath))
      : store.sessions;
    // display status, not raw: a working-while-blocked session belongs under the "running"
    // filter (the tallies count it there), never under "blocked".
    if (!statusFilter) return byRepo;
    const ctx = herdStatusCtx();
    return byRepo.filter((s) => herdStatusOf(s, ctx) === statusFilter);
  });
  // Mirrored sessions (#2762) follow the status filter; a repo filter names local checkouts, so
  // it keeps those of the same repository (slug and host).
  const herdScopedRemoteSessions = $derived.by(() => {
    const byRepo = inRepoFilter(store.remoteSessions, repoScope, repos.entries, repoResolve);
    if (!statusFilter) return byRepo;
    const ctx = herdStatusCtx();
    return byRepo.filter((s) => herdStatusOf(s, ctx) === statusFilter);
  });
  const hasChildSession = $derived(epicChildSessionMatcher(store.sessions, store.remoteSessions));
  const herdSessions = $derived(byOrigin(herdScopedSessions, originFilter));
  const herdRemoteSessions = $derived(byOrigin(herdScopedRemoteSessions, originFilter));
  // Tasks whose start on a machine is unknown (#2774) are no sessions: they show only unfiltered.
  const herdRemoteDispatches = $derived(
    repoFilter.size || statusFilter || originFilter ? [] : store.remoteDispatches,
  );
  // Display name of the active filter for the herd's empty-state copy: null when unfiltered,
  // the chip's label (or basename) for a single repo, "N repos" for a multi-selection.
  const repoFilterName = $derived.by(() => {
    if (repoFilter.size === 0) return null;
    if (repoFilter.size > 1) return m.repo_filter_multi_name({ count: repoFilter.size });
    const key = [...repoFilter][0]!;
    return repoChips.find((c) => c.repoPath === key)?.label ?? basename(key);
  });
  // completed epics scoped to the active repo filter (mirrors herdSessions' repo scope)
  const completedEpicsShown = $derived(
    repoScope.size
      ? store.completedEpics.filter((e) => repoScope.has(e.repoPath))
      : store.completedEpics,
  );

  // ── Epic grouping (page-owned, shared by the Herd render AND the keynav rail) ──
  // The live ACTIVE epics: one per repo whose drain carries an `epicParent`. Keyed
  // `${repoPath}#${parentIssueNumber}` (same shape as store.epics / activeEpicKeys
  // in groupSessionsByEpic). Derived from store.drain so it updates on the bootstrap
  // GET /api/drain AND on every `drain:status` WS push — an epic starting mid-session
  // enters this set at once, without waiting for a chance `epic:update`.
  const activeEpicKeys = $derived(
    new Set(
      Object.values(store.drain)
        .filter((d) => d.epicParent != null)
        .map((d) => `${d.repoPath}#${d.epicParent}`),
    ),
  );
  // Epics connected machines' drains lead (#3055 mirror): kept by a repo filter by project slug,
  // like their mirrored sessions. Merged with this Shepherd's own into ONE epics record + key set
  // that <Herd> (render) and railOrder / railLocationsOf (nav) all read, so a remote epic's
  // mirrored children nest the same in both. The seed effect below stays on the local keys.
  const herdRemoteEpics = $derived(
    inRepoFilter(store.remoteEpics, repoScope, repos.entries, repoResolve),
  );
  const herdEpics = $derived(withRemoteEpics(store.epics, activeEpicKeys, herdRemoteEpics));
  // Page-owned collapse state (group key → collapsed). SvelteSet so .has/.add/.delete
  // are reactive (a plain Set is not in Svelte 5); passed to both <Herd> (render) and
  // railOrder (nav) so the two read ONE source and can't drift.
  const collapsedEpics = new SvelteSet<string>();
  const touchedEpicCollapseKeys = new SvelteSet<string>();
  function replaceSet(target: SvelteSet<string>, next: ReadonlySet<string>) {
    for (const key of [...target]) {
      if (!next.has(key)) target.delete(key);
    }
    for (const key of next) {
      if (!target.has(key)) target.add(key);
    }
  }
  function normalizeRenderedEpicCollapse(keys: string[]) {
    const next = normalizeEpicCollapse(keys, collapsedEpics, touchedEpicCollapseKeys);
    replaceSet(collapsedEpics, next.collapsed);
    replaceSet(touchedEpicCollapseKeys, next.touched);
  }
  function markEpicCollapseTouched(key: string) {
    touchedEpicCollapseKeys.add(key);
  }
  function expandEpicGroup(key: string) {
    markEpicCollapseTouched(key);
    collapsedEpics.delete(key);
  }
  function collapseEpicGroup(key: string) {
    markEpicCollapseTouched(key);
    collapsedEpics.add(key);
  }
  function toggleEpicCollapse(key: string) {
    if (collapsedEpics.has(key)) expandEpicGroup(key);
    else collapseEpicGroup(key);
  }
  // Desktop lifecycle-group collapse (GROUP_KEY_BY_STAGE keys). Same page-owned
  // SvelteSet pattern as collapsedEpics — shared with <Herd> (render) and railOrder
  // (nav). In-memory by design: a reload reopens every group — except Shelved, which
  // starts folded and remembers an explicit open (SHELVED_OPEN_KEY). No normalization
  // needed: stage keys are stable (unlike epic keys, which come and go per epic).
  const SHELVED_OPEN_KEY = "shepherd:shelved-open";
  const collapsedStages = new SvelteSet<string>(
    readShelvedOpen() ? [] : [GROUP_KEY_BY_STAGE.shelved],
  );
  function readShelvedOpen(): boolean {
    try {
      return localStorage.getItem(SHELVED_OPEN_KEY) === "1";
    } catch {
      return false; // storage unavailable (private mode / SSR) → folded
    }
  }
  function toggleStageCollapse(key: string) {
    if (collapsedStages.has(key)) collapsedStages.delete(key);
    else collapsedStages.add(key);
    if (key !== GROUP_KEY_BY_STAGE.shelved) return;
    try {
      localStorage.setItem(SHELVED_OPEN_KEY, collapsedStages.has(key) ? "0" : "1");
    } catch {
      /* storage unavailable — fold state stays in-memory */
    }
  }
  // Seed store.epics for any active epic we don't have the full Epic for yet (header
  // needs title + X/Y + backlog link). Reactive on activeEpicKeys, deduped per key.
  // Fires on load (drain bootstrapped) and when an epic starts mid-session. The effect
  // re-runs when activeEpicKeys (drain:status) or store.epics (epic:update) change — not on
  // a timer — so on a transient getEpic failure we drop the guard and the next such update
  // re-runs this and retries. A persistently failing fetch leaves those children ungrouped
  // (they still render in the lifecycle sections) — acceptable fail-open degradation.
  // Deliberately a plain (non-reactive) Set: it's a fetch-dedup guard, NOT UI state —
  // a SvelteSet would make the seed $effect re-run on its own .add/.delete and churn.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const seededEpics = new Set<string>();
  $effect(() => {
    for (const k of activeEpicKeys) {
      if (store.epics[k] || seededEpics.has(k)) continue;
      seededEpics.add(k);
      const i = k.lastIndexOf("#"); // repoPath may contain no '#'; parent is after the last '#'
      const repoPath = k.slice(0, i);
      const parent = Number(k.slice(i + 1));
      getEpic(repoPath, parent)
        .then((e) => store.setEpic(e))
        .catch(() => seededEpics.delete(k));
    }
  });
  // sessionId → epic group key, from the SAME pure grouping the Herd render + rail use.
  // Drives every global jump's reveal-before-select: where a target renders (experiment
  // group / epic group / lifecycle stage of the rest) so the handler can expand exactly
  // the collapsed group hiding it — an experiment member expands nothing (its group never
  // collapses). Built off raw herdSessions (no rail ready/status filter): it only
  // resolves the group of a jump target (which always passes the filter) to remove a
  // collapsed key — never used for ordering — so the filter asymmetry with render/rail
  // is intentional and harmless.
  const railLocations = $derived.by(() => {
    const isReviewing = (id: string) => reviews.isReviewing(id) || planGates.isReviewing(id);
    const isReworkRunning = (session: Session) =>
      isReworkRunningSession(
        session,
        { planGate: planGates.map[session.id], review: reviews.map[session.id] },
        store.workingBlocked,
        nowMs,
        store.backgroundBusy,
      );
    return railLocationsOf(
      herdSessions,
      store.git,
      isReviewing,
      isReworkRunning,
      nowMs,
      herdEpics.epics,
      herdEpics.keys,
      herdRemoteSessions,
      herdRepoLayout,
    );
  });

  let showUpdate = $state(false);
  // live state of a launched deploy → modal tails its log + surfaces failures
  let deploy = $state<DeployState | null>(null);
  let deployPollTimer: ReturnType<typeof setTimeout> | null = null;
  let showHerdrUpdate = $state(false);
  let showCodexUpdate = $state(false);
  // set once the operator confirms the codex update; the install runs server-side
  // and the modal resolves itself via the codex-update:done event.
  let codexUpdating = $state(false);
  // Open the codex modal fresh: drop any prior terminal result + log so a *failed*
  // apply's "you can retry" state doesn't linger and hide the Update button (the
  // done event can land after the modal was closed, re-arming the stale result).
  function openCodexUpdate() {
    store.codexUpdateDone = null;
    store.codexUpdateLog = [];
    codexUpdating = false;
    showCodexUpdate = true;
  }
  // Installed-plugin update status + in-place apply.
  let showPluginUpdates = $state(false);
  function openPluginUpdates() {
    showPluginUpdates = true;
  }
  function closePluginUpdates() {
    showPluginUpdates = false;
  }
  /** After an in-place plugin update: adopt the recomputed snapshot (refreshes the badge)
   *  and reload the loaded-plugin list so a freshly-activated/newly-versioned plugin shows. */
  function onPluginUpdated(status: PluginUpdatesStatus) {
    store.pluginUpdates = status;
    loadPlugins();
  }
  let showWhatsNew = $state(false);
  let whatsNewEntries = $state<FeatureAnnouncement[]>([]);
  let whatsNewDotOn = $state(false);
  // One-time Fable 5 launch celebration (gated separately from the What's-New
  // drawer via the persisted seen-set, so it fires exactly once per upgrade).
  // fableArrivalEligible is set synchronously in onMount if the feature entry is
  // unseen; the actual showFableArrival flip is deferred to loadSettings().then()
  // — fails closed: no settings ⇒ no hero.
  let showFableArrival = $state(false);
  let fableArrivalEligible = false;
  // First-run onboarding: a one-screen environment checklist shown only on a
  // genuinely fresh install. The fresh-install branch seeds lastSeenVersion
  // immediately (so update-diffs work), which would flip the null gate false on
  // this same load — so we latch "was fresh" before seeding and gate on that +
  // the persisted seen-set (markSeen("onboarding") keeps it from reappearing).
  let showOnboarding = $state(false);
  // True only when the diagnostics seed fetch failed and no snapshot has arrived
  // yet (HTTP or the WS push) — lets the onboarding checklist show a retry instead
  // of a permanent "Loading…".
  let diagnosticsLoadFailed = $state(false);
  function loadDiagnostics() {
    getDiagnostics()
      .then((d) => {
        store.diagnostics = d;
        diagnosticsLoadFailed = false;
      })
      .catch(() => {
        if (!store.diagnostics) diagnosticsLoadFailed = true;
      });
  }
  // Bootstrap the Operator Assistant (#1446): its row is not in the herd list, and a missed
  // `operator-assistant:update` is gone for good, so mount and every resync re-read it. Best-effort:
  // a failure leaves the panel's availability unknown and never touches the herd load.
  function loadOperatorAssistant() {
    getOperatorAssistant()
      .then((s) => store.seedAssistant(s))
      .catch(() => {})
      .finally(() => (assistantBooted = true));
  }
  // Bootstrap the loaded-plugins list (issue #1124). Best-effort: a missing registry
  // returns an empty list, keeping the Settings → Plugins tab hidden. Live `plugin:status`
  // pushes update it thereafter via the store.
  function loadPlugins() {
    getPlugins()
      .then((list) => store.setPlugins(list))
      .catch(() => {});
  }
  const blockedEntries = $derived(sortBlocked(store.sessions, store.blocks, store.holds));
  let nowMs = $state(Date.now());
  let composeRepoPath = $state<string | null>(null);
  let composeIssue = $state<Issue | null>(null);
  // Seed prompt for the New Task dialog (PR review path); null = no seed.
  let composePrompt = $state<string | null>(null);
  // Seed model for the New Task dialog (Fable celebration "Try it" path); null = picker default.
  let composeModel = $state<string | null>(null);
  // Seed effort for the composer, mirroring composeModel. On relaunch/edit-held it carries the
  // original's effort so the picker shows it (and the submit forwards it); null = provider default.
  let composeEffort = $state<string | null>(null);
  // Same for the plan-gated execution effort (#3434); "default" = same as planning.
  let composeExecutionEffort = $state<string | null>(null);
  // Relaunch-elsewhere: when set, the New Task dialog runs in relaunch mode and its
  // submit routes to relaunchSession(originalId, …) instead of createSession.
  let relaunchOriginalId = $state<string | null>(null);
  // Seed base branch for the New Task dialog (preserved across a relaunch); null = repo default.
  let composeBaseBranch = $state<string | null>(null);
  // Relaunch source issue number (null = none); drives the relaunch note's cross-repo issue-drop line.
  let relaunchIssueNumber = $state<number | null>(null);
  // Carried images from the original session, staged on relaunch-elsewhere so the composer
  // seeds them as removable chips (its image list is the single source of truth on submit).
  let composeImages = $state<{ path: string; name: string }[]>([]);
  // Edit-held: when set, the New Task dialog runs in edit mode and its submit routes to
  // updateHeld(id, …) instead of createSession, keeping the task held with the new input.
  let editHeldId = $state<string | null>(null);
  // Run-config seeds carried into the composer when editing a held task, so a prompt-only
  // tweak round-trips the original agent/plan-gate/autopilot/sandbox/research choices.
  let composeAgentProvider = $state<AgentProvider | null>(null);
  let composePlanGate = $state<boolean | null>(null);
  let composeAutopilot = $state<boolean | null>(null);
  let composeSandbox = $state<SandboxProfile | null>(null);
  let composeResearch = $state(false);
  let composeEpicAuthoring = $state(false);
  let composePlain = $state(false);
  let composeBootstrap = $state(false);
  // New Project's "Create & start": the seeded composer submits itself (see onNewProjectDone).
  let composeAutostart = $state(false);
  // Re-entrancy guard so a double-invoke while staging is in flight doesn't double-seed.
  let relaunchStaging = $state(false);
  let backlog = $state<BacklogPayload | null>(null);
  // loaded once on mount (previewHost etc.); re-read on settings close.
  let settings = $state<Settings_ | null>(null);
  // Drives Onboarding's required-pick, non-dismissible mode: true exactly while the server still
  // reports first-run-pending (see loadSettings()). Once the pick persists, handleOnboardingPicked
  // re-loads settings and this flips false on its own.
  const onboardingBlocking = $derived(settings?.firstRunPending ?? false);
  // The blocking picker resolved server-side (putSettings persisted a root): close the gate and
  // re-pull settings so repoRoot/repoRootDisplay/firstRunPending are all fresh.
  function handleOnboardingPicked() {
    showOnboarding = false;
    featureDiscovery.markSeen("onboarding");
    loadSettings();
  }
  // Usage hold settings — extracted from the settings object for the holdLikely derived.
  let usageHoldEnabled = $state(false);
  let usageHoldPct = $state(80);
  // First-run nudge: backlog quick-launch buttons are invisible until at least one
  // issue-scoped steer exists. The steers store updates live on editor save, so a
  // just-added action dismisses the hint without a reload.
  const issueActionsUnset = $derived(steers.loaded && !steers.list.some((s) => s.onIssues));

  // Mirror of the server's shouldHold gate — predicts whether submitting a new task
  // will result in it being held, so NewTask can offer the dual "Hold for reset" /
  // "Submit anyway" buttons before the round-trip. usageLimits is null until the first
  // snapshot lands, so the prediction is conservatively false until data is available.
  // Gates on usage alone (no running-session term) — see src/usage-hold.ts.
  const holdLikely = $derived(
    claudeUsageHoldLikely(store.usageLimits, usageHoldEnabled, usageHoldPct),
  );
  // Held only when creating fresh (not a relaunch, not editing an already-held task).
  // Pre-computed here so the ternary lives in <script>, keeping it out of the
  // AppOverlays mount markup.
  const composeHoldLikely = $derived(
    relaunchOriginalId === null && editHeldId === null ? holdLikely : false,
  );
  // Start-page backlog (no sessions yet): the Issues task box pre-fills from these.
  const backlogTaskDefaults = $derived<TaskRunDefaults>({
    agentProvider: settings?.defaultAgentProvider ?? "claude",
    model: settings?.defaultModel,
    codexModel: settings?.defaultCodexModel,
    effort: settings?.defaultEffort,
    claudeEffort: settings?.defaultClaudeEffort,
    codexEffort: settings?.defaultCodexEffort,
  });
  const upNextLaunch = $derived({
    store,
    defaultAgentProvider: settings?.defaultAgentProvider ?? "claude",
    upnextSkipCliPicker: settings?.upnextSkipCliPicker ?? false,
    upnextQuickStarts: settings?.upnextQuickStarts ?? {},
    usageHoldEnabled,
    usageHoldPct,
    nowMs,
    onquick: onquickissue,
    onmanagesteers: () => openSteersEditor(),
    onmanagequickstarts: () => openCodingCliSettings(),
    onreviewpr: onpr,
    onlaunchtrain: onupnexttrain,
  });

  const selected = $derived(store.sessions.find((s) => s.id === selectedId) ?? null);
  // A session mirrored from a connected machine (#2762): it opens its read-only detail, never the
  // Viewport — `selected` stays null for it, so nothing keyed off the local selection acts on it.
  const selectedRemote = $derived(
    selected ? null : (store.remoteSessions.find((s) => s.id === selectedId) ?? null),
  );
  // Pending MCP OAuth authorize URL for the selected session's awaiting-input block, if any.
  const selectedAuthUrl = $derived(
    selected ? (store.blocks[selected.id]?.reason.authUrl ?? null) : null,
  );
  // The selected session's block reason: its Chat tab answers a menu or (y/n) prompt.
  const selectedBlock = $derived(selected ? (store.blocks[selected.id]?.reason ?? null) : null);
  // The selected session's open AskUserQuestion dialog (#3165), answered natively in the Viewport.
  const selectedAsk = $derived(selected ? (store.blocks[selected.id]?.reason.ask ?? null) : null);
  // The selected session's plan waiting for approval (#2779), shown above its terminal.
  const selectedPlan = $derived(selected ? (store.blocks[selected.id]?.reason.plan ?? null) : null);
  // A mirrored session's block reason and open AskUserQuestion, answered from its Chat tab.
  const selectedRemoteBlock = $derived(
    selectedRemote ? (store.remoteBlocks[selectedRemote.id]?.reason ?? null) : null,
  );
  const selectedRemoteAsk = $derived(
    selectedRemote ? (store.remoteBlocks[selectedRemote.id]?.reason.ask ?? null) : null,
  );
  // Its machine's block reasons are read once per machine connection and per reopened socket of
  // this page (later ones arrive as events); keyed on a string, so a status frame never re-reads.
  const remoteBlocksKey = $derived(remoteBlocksReadKey(selectedRemote, store.connectionEpoch));
  let planRetry = $state(0);
  async function retryPlan() {
    if (store.remotePlan?.invalid) {
      try {
        store.setAll(await listSessions());
      } catch {
        return;
      }
    }
    planRetry++;
  }
  const remotePlanId = $derived(selectedRemote?.id);
  const ambiguousPlan = $derived(
    !!remotePlanId && store.remoteSessions.filter((s) => s.id === remotePlanId).length > 1,
  );
  $effect(() => {
    void planRetry;
    if (!remoteBlocksKey || !remotePlanId || ambiguousPlan) return;
    const session = untrack(() => selectedRemote);
    if (!session?.host || session.terminal) return;
    const plan = new RemotePlan(session.host.instanceId, remotePlanId);
    store.remotePlan = plan;
    void plan.load(session.remoteSlug);
    return () => {
      store.remotePlan = undefined;
    };
  });
  $effect(() => {
    if (!remoteBlocksKey) return;
    const host = untrack(() => selectedRemote?.host?.instanceId);
    if (!host) return;
    // Another machine (or none) selected meanwhile: that answer is no longer wanted.
    let current = true;
    blockStates(host)
      .then((map) => {
        if (current) store.seedRemoteBlocks(host, map);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  });
  // Each connected machine's pending review feedback (#4139) is read once per machine connection
  // and per reopened socket of this page; later changes arrive as relayed frames.
  const remoteFeedbackReads = $derived(
    connectedMachineReads(store.remoteSessions, store.connectionEpoch),
  );
  $effect(() => {
    reviewFeedback.syncMachines(remoteFeedbackReads, (host) =>
      untrack(() =>
        store.remoteSessions.filter((s) => s.host?.instanceId === host).map((s) => s.id),
      ),
    );
  });
  // Every session's open question, listed beside the selected one's in that dialog.
  const pendingAsks = $derived(pendingAskEntries(store.sessions, store.blocks));

  // Select a freshly-started session and follow the herd's repo filter onto its repo.
  // A new task lands in `repoPath`; if the active filter does NOT include that repo the
  // task would be hidden behind the stale filter (the user just launched it but can't see
  // it). An empty filter = "all repos" already shows it, so leave that view whole. When a
  // multi-selection would hide the new task, collapse the filter to just its repo so the
  // task is visible and selection lands on it (matches the single-repo follow behavior).
  // Shared by every create/relaunch path so the behaviour can't drift between them.
  // Arms both follow latches (declared near repoFilter) so the prune and re-target
  // effects coordinate until the new session arrives via WS.
  // Follow the herd's repo filter onto `repoPath` when an active filter would otherwise hide a
  // session there, arming both follow latches so the prune + re-target effects don't fight it.
  // The single shared follow step behind selectNewSession (new task) AND the command-bar session
  // select, so the behaviour can't drift. followRepoFilter mutates repoFilter in place (collapse
  // to the single repo) and reports whether it changed; the latches arm only on a real change.
  function followFilterToRepo(repoPath: string) {
    // A checkout a chip already covers follows onto that chip's key, so a filter already showing
    // it stays put and a new task in a second checkout selects its repository's chip.
    const key = repoChipKeyOf(repoPath, repoChips);
    if (followRepoFilter(repoFilter, key)) {
      followingRepo = key;
      followingNewSession = true;
    }
  }
  function selectNewSession(id: string, repoPath: string) {
    followFilterToRepo(repoPath);
    selectedId = id;
  }

  // Retry-halted gate: how many sessions are usage-halted, and is usage back below the threshold?
  const haltedCount = $derived(store.sessions.filter((s) => s.haltReason === "usage_limit").length);
  const usageBelow = $derived(
    Math.max(store.usageLimits?.session5h?.pct ?? 0, store.usageLimits?.week?.pct ?? 0) <
      usageHoldPct,
  );
  const retryReady = $derived(haltedCount > 0 && usageBelow);

  // Open Settings on the steers editor. An optional steer id (from a steer chip's
  // right-click → "Edit") expands + focuses that row; omitted for the plain pencil.
  // Defined here, not inline, so the nullish branch stays out of the route template.
  /** Settings › Workspace from the Herd (#3019); "repo-overrides" lands on the per-repo
   *  exceptions (#3020). */
  function openWorkspaceSettings(focus?: "repo-overrides") {
    settingsTab = "workspace";
    focusWorkspace = focus ?? null;
    settingsDeepLink = true;
    showSettings = true;
  }
  function openCodingCliSettings() {
    settingsTab = "codingAgents";
    settingsDeepLink = true;
    showSettings = true;
  }
  function openSteersEditor(id?: string) {
    const target = steersSettingsOpen(id);
    settingsTab = target.settingsTab;
    focusSteerId = target.focusSteerId;
    settingsDeepLink = target.settingsMobileView === "detail";
    showSettings = target.showSettings;
  }

  function loadSettings() {
    getSettings()
      .then((s) => {
        settings = s;
        usageHoldEnabled = s.usageHoldEnabled;
        usageHoldPct = s.usageHoldPct;
        store.docAgentEnabled = s.docAgentEnabled;
        // Server-reported first run (settings.firstRunPending) is the source of truth for the
        // required-pick onboarding gate — force it open even if the localStorage feature-discovery
        // "seen" latch would otherwise keep the (non-blocking) checklist from reappearing.
        if (s.firstRunPending) showOnboarding = true;
        // One-shot: loadSettings() also re-fires on tab return, so the eligibility
        // flag is consumed and `seen` re-checked here — a dismissed (or already-seen)
        // arrival must never reappear. See resolveFableArrival.
        const arrival = resolveFableArrival(
          fableArrivalEligible,
          featureDiscovery.isSeen(FABLE_FEATURE_ID),
        );
        fableArrivalEligible = arrival.eligible;
        if (arrival.show) showFableArrival = true;
      })
      .catch(() => {});
  }

  // Re-pull the REST-loaded state on tab return. The live /events stream is
  // delta-only: while a mobile tab is frozen (locked phone / backgrounded app)
  // the socket drops and every missed event is gone for good, so sessions, git,
  // usage, backlog — and the critic/plan-gate verdicts plus their in-flight
  // `reviewing` latches — sit stale until a manual refresh. The reviewing latch
  // is the costly one: it only clears on a live `reviewing=false`/verdict event,
  // so a server restart mid-review (which boots with an empty in-flight map and
  // never re-emits the `false`) strands it `true`, pinning the card in the
  // reviewing group until a full reload. Resync the high-signal data when the tab
  // comes back so launching from a notification or unlocking shows current state
  // without one. Always fires — a half-open socket can read as connected, so we
  // can't gate on store.connected.
  //
  // The held-tasks badge counts off `store.heldCount`, seeded once in onMount and
  // otherwise kept live by `held:changed` events (each carries an absolute count).
  // Those events are push-on-change only — there's no snapshot on reconnect — so a
  // restart/deploy that auto-releases held tasks (usage reset) emits them while the
  // socket is down, leaving the badge stale until reload unless resync() re-pulls it.
  function refreshHeldCount() {
    listHeld()
      .then((arr) => (store.heldCount = arr.length))
      .catch(() => {});
  }

  /** Tasks whose start on a machine is unknown (#2774): `remote:dispatch` is push-on-change only,
   *  so a change while the socket was down is only seen by re-reading the list. */
  function refreshRemoteDispatches() {
    listRemoteDispatches()
      .then((list) => store.setRemoteDispatches(list))
      .catch(() => {});
  }

  /** Epics connected machines lead: `remote:epics` is push-on-change only, so a change while the
   *  socket was down is only seen by re-reading the list. */
  function refreshRemoteEpics() {
    listRemoteEpics()
      .then((list) => store.setRemoteEpics(list))
      .catch(() => {});
  }

  function refreshBuildQueues() {
    bootstrapBuildQueues({
      getBuildQueues,
      getBuildQueueRevision: () => store.getBuildQueueRevision(),
      setBuildQueues: (queues, revision) => store.setBuildQueues(queues, revision),
    }).catch(() => {});
  }

  // Wake + socket-reopen typically coincide (a frozen tab kills the socket), which
  // would fire resync() twice back-to-back. The guard swallows the duplicate on the
  // visibility/pageshow path only; the socket-open caller passes force:true and must
  // NEVER be suppressed — it is the only fetch that closes the loss window for
  // sig-deduped epic:update events emitted after a guarded wake-fetch but before the
  // replacement socket was open (the server never re-sends those deltas).
  let lastResyncAt = 0;

  function refreshResourceStatus() {
    getUsageLimits()
      .then((r) => store.setUsageLimits(r.limits))
      .catch(() => {});
    getHeavySlot()
      .then((r) => store.setHeavySlot(r))
      .catch(() => {});
  }

  function resync(opts?: { force?: boolean }) {
    const now = Date.now();
    if (!opts?.force && now - lastResyncAt < 2_000) return;
    lastResyncAt = now;
    refreshHeldCount();
    // Steers + repo emojis from a settings source (#3967) may have changed while offline.
    void settingsSource.resync();
    listSessions()
      .then((list) => store.setAll(list))
      .catch(() => {});
    loadOperatorAssistant();
    refreshRemoteDispatches();
    refreshRemoteEpics();
    void machines.refresh();
    refreshResourceStatus();
    gitStates()
      .then((m) => store.setGit(m))
      .catch(() => {});
    activityStates()
      .then((m) => store.setActivity(m))
      .catch(() => {});
    Promise.all([claudeAliveStates(), strandedStates().catch(() => [])])
      .then(([m, stranded]) => store.setClaudeAlive(m, stranded))
      .catch(() => {});
    workingBlockedStates()
      .then((m) => store.setWorkingBlocked(m))
      .catch(() => {});
    backgroundBusyStates()
      .then((m) => store.setBackgroundBusy(m))
      .catch(() => {});
    blockStates()
      .then((m) => store.setBlocks(m))
      .catch(() => {});
    holdStates()
      .then((m) => store.setHolds(m))
      .catch(() => {});
    loginRequestStates()
      .then((m) => store.setLoginRequests(m))
      .catch(() => {});
    ghPermissionRequestStates()
      .then((m) => store.setGhPermissionRequests(m))
      .catch(() => {});
    sharedRepoRequestStates()
      .then((m) => store.setSharedRepoRequests(m))
      .catch(() => {});
    actionRequestStates()
      .then((m) => store.setActionRequests(m))
      .catch(() => {});
    subagentStates()
      .then((m) => store.setSubagents(m))
      .catch(() => {});
    previewStates()
      .then((m) => {
        store.setPreview(flattenPreview(m));
        store.setPreviewServe(extractServe(m));
      })
      .catch(() => {});
    getBacklog()
      .then((p) => (backlog = p))
      .catch(() => {});
    refreshBuildQueues();
    // Re-seed completed epics: epic:completed / epic:landing-gate frames missed while the tab was
    // frozen are gone, and the server only re-pushes a landing gate when it next changes (#2858).
    getCompletedEpics()
      .then((l) => store.seedCompletedEpics(l))
      .catch(() => {});
    // Re-pull drain + live epics: both are delta-streams (drain:status / epic:update)
    // whose missed events are gone for good — the server dedupes epic emissions by
    // signature and only re-emits on the NEXT real change, so a badge that missed a
    // child-merge while the tab was frozen would otherwise sit stale indefinitely.
    // Refreshing store.drain also refreshes activeEpicKeys; an epic that STARTED
    // while away is then fetched by the seed $effect above, so here we only need to
    // re-pull epics the page already knows.
    getDrain()
      .then((l) => store.setDrain(l))
      .catch(() => {});
    for (const k of Object.keys(store.epics)) {
      const i = k.lastIndexOf("#"); // repoPath may contain no '#'; parent is after the last '#'
      getEpic(k.slice(0, i), Number(k.slice(i + 1)))
        .then((e) => store.setEpic(e))
        .catch(() => {});
    }
    // Nudge the backlog drawer's one-shot caches (issues, epic summaries, expanded
    // epic panels) — an open IssuesPanel has no other refresh path.
    backlogRefresh.bump();
    // Reconcile critic + plan-gate verdicts and their reviewing latches from the
    // server snapshot (both self-handle errors). load() re-fetches the /inflight
    // ids, so a `reviewing=false` missed across a disconnect/restart is corrected.
    reviews.load();
    planGates.load();
    spawnNotices.load();
    agentReports.load();
    recaps.load();
    amendments.load();
    reviewFeedback.load();
  }

  // Forced resync whenever a REPLACEMENT socket opens (epoch 1 is the initial
  // page-load connect — onMount's bootstrap already covers it). Anchored to
  // ws.onopen via connectionEpoch, not a `connected` false→true edge: a mobile
  // freeze kills the socket without ever firing onclose, so `connected` never goes
  // false there. force:true bypasses the 2s guard — deltas emitted between a
  // guarded wake-fetch and this socket opening are sig-deduped server-side and will
  // never be re-sent, so only this post-open pull can recover them. untrack keeps
  // the effect keyed on the epoch alone: resync() reads reactive state (e.g.
  // store.epics) and writes it back via setEpic, which would otherwise loop.
  $effect(() => {
    const epoch = store.connectionEpoch;
    if (epoch > 1) {
      untrack(() => resync({ force: true }));
      // A deploy restarts the server, so a replacement socket is the earliest sign of a new build.
      checkForUpdate();
      void getHerdrUpdate()
        .then((status) => store.setHerdrUpdate(status))
        .catch(() => {});
    }
  });

  // A newer build is live: offer a reload before a code-split panel fails to load.
  $effect(() => {
    if (appUpdated()) untrack(offerUpdateReload);
  });

  // Not live: say it is reconnecting, and only once that keeps failing that it can't reach the server.
  $effect(() => {
    const since = store.offlineSince;
    const phase = store.unreachable ? "unreachable" : "reconnecting";
    if (store.offline && since !== null)
      untrack(() => showOfflineNotice(phase, since, store.reconnectNow));
    else untrack(clearOfflineNotice);
  });

  // Fetch backlog when the overview is empty, or when the operator opens the
  // backlog overlay while agents are running. Reading store.sessions.length and
  // showBacklog inside the effect body makes Svelte track them; backlog is
  // written but never read here, so it cannot re-trigger the effect → no loop.
  $effect(() => {
    if (store.sessions.length === 0 || showBacklog) {
      getBacklog()
        .then((p) => (backlog = p))
        .catch(() => {
          backlog = { pinnedPath: null, projects: [], totals: { openIssues: 0, openPRs: 0 } };
        });
    }
  });
  // The fetch above is a one-shot for fast first paint; the server's warm poller
  // then pushes a backlog:update over the WS every ~45s. Mirror each push so a
  // long-open dashboard's counts stay live instead of frozen at load time.
  $effect(() => {
    if (store.backlog) backlog = store.backlog;
  });

  // `run` carries only the CLI / model / effort the operator changed in the Repos dialog's
  // task box (#2617); unset fields keep the composer's own defaults.
  function onissue(repoPath: string, issue: Issue, run?: TaskRunSeed) {
    composeRepoPath = repoPath;
    composeIssue = issue;
    if (run?.agentProvider) composeAgentProvider = run.agentProvider;
    if (run?.model) composeModel = run.model;
    if (run?.effort) composeEffort = run.effort;
    showNew = true;
    // composing from the backlog overlay → close it so the herd is behind the modal
    showBacklog = false;
  }

  // PRs tab → open a review task seeded with the PR reference. The PR rides in
  // the prompt (a tiny reference line), not the issue-attachment path, since
  // that path is issue-worded server-side.
  function onpr(repoPath: string, pr: Pick<PullRequest, "number" | "url">) {
    composeRepoPath = repoPath;
    composeIssue = null;
    composePrompt = m.newtask_pr_review_template({ number: pr.number, url: pr.url });
    showNew = true;
    showBacklog = false;
  }

  // Readiness tab → seed a New Task with the AI-readiness install prescription
  // (the generated CLAUDE.md rides along in the prompt). Mirrors onpr's seeding.
  // #4597: the attended preset ("Harden for unattended") starts it at once, plan gate + autopilot off.
  function onadopt(repoPath: string, prompt: string, preset?: AdoptPreset) {
    composeRepoPath = repoPath;
    composeIssue = null;
    composePrompt = prompt;
    if (preset?.attended) {
      composePlanGate = false;
      composeAutopilot = false;
      composeAutostart = true;
    }
    showNew = true;
    showBacklog = false;
  }

  // Issues overview → "Draft epic" (#2638): the composer with epic authoring preset.
  function ondraftepic(repoPath: string) {
    composeRepoPath = repoPath;
    composeIssue = null;
    composeEpicAuthoring = true;
    showNew = true;
    showBacklog = false;
  }

  // Backlog bootstrap checklist (#3112): the composer preset for the repo's next step — the
  // bootstrap kind (the server picks P1+P2 or P3 from the repo's phase; the seed matches it) or
  // the P4 epic, seeded with the M0 candidates P3 recorded. The checklist click starts it (#3421):
  // the seeded composer submits itself with every gate a click passes. "Adjust first" (`adjust`)
  // opens it without starting.
  function onbootstrapstep(repoPath: string, kind: BootstrapStepKind, adjust: boolean) {
    composeAutostart = !adjust;
    if (kind === "epic") {
      ondraftepic(repoPath);
      composePrompt = m.bootstrap_checklist_epic_seed();
      return;
    }
    composeRepoPath = repoPath;
    composeIssue = null;
    // #3411: fixing main's CI after a held bootstrap merge is a plain session — any green merge
    // releases the held advance.
    if (kind === "fix-ci") {
      composeBootstrap = false;
      composePrompt = m.bootstrap_checklist_fixci_seed();
      showNew = true;
      showBacklog = false;
      return;
    }
    composeBootstrap = true;
    composePrompt =
      kind === "gaps" ? m.bootstrap_checklist_gaps_seed() : m.bootstrap_checklist_scaffold_seed();
    showNew = true;
    showBacklog = false;
  }

  // Build the prompt seed for a new project's first agent run.
  // For a slash-command kickoff, prepend the command; for the default PRD path,
  // use the verbatim i18n seed template (authored as app chrome, EN+DE).
  function buildKickoffSeed(kickoff: KickoffChoice, idea: string): string {
    if (kickoff.kind === "command") {
      return `/${kickoff.name} ${idea}`.trim();
    }
    if (kickoff.kind === "bootstrap")
      return m.newproject_bootstrap_seed({ idea: idea || m.newproject_prd_seed_noidea() });
    if (kickoff.prdSupplied)
      return m.newproject_prd_seed_supplied({ idea: idea || m.newproject_prd_seed_noidea() });
    return m.newproject_prd_seed({ idea: idea || m.newproject_prd_seed_noidea() });
  }

  // Quick-launch: spawn a session straight from a backlog issue with the picked
  // issue action's prompt, skipping the New Task dialog. Resolve the repo's current
  // branch the same way NewTask does; on any spawn failure fall back to the normal
  // dialog so the click is never lost. Resolves how it ended (null = the dialog took over),
  // so Up Next — whose lens doesn't show the new session — can confirm with a toast.
  // `stay` (the Repos dialog): keep the backlog open and confirm with a toast instead of
  // jumping to the new session.
  async function onquickissue(
    repoPath: string,
    issue: Issue,
    action: Steer,
    stay = false,
  ): Promise<"created" | "held" | null> {
    const cmd = action.text.trim();
    if (!cmd) {
      onissue(repoPath, issue);
      return null;
    }
    const br = await listBranches(repoPath).catch(() => null);
    const baseBranch = pickBaseBranch(br);
    try {
      const r = await createSession({
        repoPath,
        baseBranch,
        prompt: cmd,
        agentProvider: action.agentProviders?.length === 1 ? action.agentProviders[0] : undefined,
        model: null,
        force: true,
        issueRef: {
          number: issue.number,
          url: issue.url,
          title: issue.title,
          body: issue.body,
        },
      });
      if (stay) confirmBacklogQuickStart(r, issue.number, openFromBacklog);
      if ("held" in r) return "held";
      if (stay) return "created";
      selectNewSession(r.id, repoPath);
      showBacklog = false;
      if (mobile.current) mobileScreen = "detail";
      return "created";
    } catch {
      // spawn failed → hand off to the dialog so the operator can retry manually
      onissue(repoPath, issue);
      return null;
    }
  }

  // Inject an issue steer from a backlog row's right-click / long-press menu: open the
  // New Task dialog pre-seeded with the steer's prompt + the issue attached. Unlike
  // onquickissue this does NOT spawn — the operator reviews and hits Run. Mirrors the
  // PR-review seed path (composePrompt + open the dialog).
  function oninjectissue(repoPath: string, issue: Issue, steer: Steer) {
    composeRepoPath = repoPath;
    composeIssue = issue;
    composePrompt = steer.text;
    showBacklog = false;
    showNew = true;
  }

  // Merge-train shortcut (Ready-to-merge group header): spawn a new session that
  // works through the PRs of every ready-to-merge session, suggesting a merge
  // order. A merge train is per-repo, so when ready PRs span repos we scope to
  // the repo with the most and surface a fail-loud notice for the rest rather
  // than silently folding them in. Mirrors onquickissue for branch + create.
  function onmergetrain() {
    const ready = collectReadyPrs(
      store.sessions,
      store.git,
      (id) => reviews.isReviewing(id) || planGates.isReviewing(id),
    );
    const { repoPath, prs, otherRepoCount } = pickTrainRepo(ready);
    if (!repoPath || prs.length === 0) {
      toasts.info(m.toast_merge_train_no_prs());
      return;
    }
    // Don't launch yet — open the confirm modal. The excluded-repo count is
    // surfaced as the modal's warn line, NOT a post-launch toast (no double-surfacing).
    pendingTrain = {
      repoLabel: basename(repoPath),
      items: prs.map((p) => ({ number: p.number, title: p.title, mergeGate: p.mergeGate })),
      handpicked: false,
      otherRepoCount,
      run: async () => {
        const br = await listBranches(repoPath).catch(() => null);
        const baseBranch = pickBaseBranch(br);
        try {
          const r = await createSession({
            ...mergeTrainCreateInput(repoPath, baseBranch, prs),
            force: true,
          });
          if ("held" in r) return;
          selectNewSession(r.id, repoPath);
          showBacklog = false;
          if (mobile.current) mobileScreen = "detail";
        } catch {
          toasts.info(m.toast_merge_train_failed());
        }
      },
    };
  }

  /** Launch a merge train scoped to a hand-picked set of PRs from the backlog
   *  PRs panel. Unlike onmergetrain (which auto-collects ready sessions), the
   *  operator chose these PRs directly, so the kickoff prompt uses the
   *  hand-picked framing. The server marks participant PRs "merging" from the
   *  passed mergeTrainPrs; backlog-only PRs still ride along in the prompt. */
  function onlaunchtrain(
    repoPath: string,
    prs: Pick<PullRequest, "number" | "title" | "url" | "mergeGate">[],
    opts: { otherRepoCount?: number; onlaunched?: () => void } = {},
  ) {
    if (prs.length === 0) return; // the surfaces gate at >=2 picked PRs; defensive guard
    // Don't launch yet — open the confirm modal (renders above the still-mounted
    // backlog overlay). The launch body runs on confirm; backlog stays open until then.
    pendingTrain = {
      repoLabel: basename(repoPath),
      items: prs.map((p) => ({ number: p.number, title: p.title, mergeGate: p.mergeGate })),
      handpicked: true,
      otherRepoCount: opts.otherRepoCount ?? 0,
      run: async () => {
        const br = await listBranches(repoPath).catch(() => null);
        const baseBranch = pickBaseBranch(br);
        try {
          const r = await createSession({
            ...mergeTrainCreateInput(repoPath, baseBranch, prs, true),
            force: true,
          });
          opts.onlaunched?.();
          if ("held" in r) return;
          selectNewSession(r.id, repoPath);
          showBacklog = false;
          if (mobile.current) mobileScreen = "detail";
        } catch {
          toasts.info(m.toast_merge_train_failed());
        }
      },
    };
  }

  /** Up Next's "Merge-Train starten": a train is per repo, so the PRs picked across repos are
   *  scoped to the repo with the most (the confirmation names how many were left out). Once it
   *  launches, the PRs leave the selection and the lens re-reads — the train now holds them. */
  function onupnexttrain(prs: UpNextPr[]) {
    const picked = pickTrainRepo(prs);
    if (!picked.repoPath) return;
    onlaunchtrain(picked.repoPath, picked.prs, {
      otherRepoCount: picked.otherRepoCount,
      onlaunched: () => {
        for (const pr of picked.prs) upNextUi.selected.delete(upNextPrKey(pr));
        void refreshUpNext().catch(() => {});
      },
    });
  }

  // Mobile layout fires when the viewport is narrow OR short (see PHONE_LAYOUT_QUERY).
  const mobile = new MediaQuery(PHONE_LAYOUT_QUERY);
  // touch-primary device (e.g. unfolded foldable wider than the mobile breakpoint):
  // gets the control-key bar even in desktop layout, since there's no hardware keyboard
  const touch = new MediaQuery("(pointer: coarse)");
  // Collapse the herd sidebar only on touch-primary wide devices (e.g. unfolded
  // foldable) that opted in — gives the terminal full width. Mouse desktops and
  // phones (handled by the mobile branch) never collapse.
  const canCollapse = $derived(touch.current && !mobile.current);
  // The repo rail rides in the top chrome on a mouse desktop only. Touch-wide moves it into the
  // sidebar column (above the lens strip) so the terminal starts right under the TopBar; the
  // phone keeps it in the REPOS sheet. Derived so the markup stays branch-light (see below).
  const railInChrome = $derived(!mobile.current && !touch.current);
  const sidebarCollapsed = $derived(
    sidebarShouldCollapse(touch.current, mobile.current, sidebarCollapse.collapsed),
  );

  // Toggling unmounts whichever control was clicked (Herd's collapse tab on collapse,
  // the reopen tab on expand), which would drop focus to <body>. After the DOM
  // settles, move focus to the counterpart control so keyboard/SR users keep place.
  async function toggleSidebar() {
    const wasCollapsed = sidebarCollapsed;
    sidebarCollapse.toggle();
    await tick();
    document.getElementById(wasCollapsed ? "herd-collapse-btn" : "herd-reopen-tab")?.focus();
  }

  // ── Herd sidebar resize (issue #1588, mouse-desktop only) ─────────────────
  // The splitter drives herdWidth; the .grid below applies it as `--herd-w`. A
  // ~3px threshold gates live resizing so a jittery click never moves the width,
  // and commit() only persists after an actual drag. Reset is a manual
  // double-click detector (two clicks <400ms apart) rather than native dblclick,
  // which setPointerCapture + preventDefault can suppress. Gated on
  // `!touch.current` (see herdResizable) so touch-wide + mobile are untouched.
  const herdResizable = $derived(!touch.current);
  // Derived (not inline in the template) to keep the .grid markup free of extra
  // branches — +page's synthetic <template> complexity sits just under the fallow
  // Tier-1 bar (see .fallowrc.jsonc), so conditionals live in <script>.
  const herdResized = $derived(herdResizable && herdWidth.width !== null);
  const herdWidthStyle = $derived(herdResized ? `--herd-w:${herdWidth.width}px` : undefined);
  let herdColEl = $state<HTMLElement>();
  let herdResizing = $state(false);
  const HERD_DRAG_THRESHOLD = 3;
  const HERD_DBLCLICK_MS = 400;
  let herdLastClickTs = 0;

  function startHerdResize(e: PointerEvent) {
    // The splitter stays in the DOM but is display:none on touch (see .inert);
    // guard anyway so a stray event can't resize when not resizable.
    if (!herdResizable || e.button !== 0 || !herdColEl) return;
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    const startX = e.clientX;
    const startW = herdColEl.getBoundingClientRect().width;
    let moved = false;
    handle.setPointerCapture(e.pointerId);

    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) < HERD_DRAG_THRESHOLD) return;
      if (!moved) {
        moved = true;
        herdResizing = true;
      }
      herdWidth.set(startW + (ev.clientX - startX));
    };
    const onUp = (ev: PointerEvent) => {
      handle.releasePointerCapture(e.pointerId);
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      if (moved) {
        herdResizing = false;
        herdWidth.commit();
        herdLastClickTs = 0; // a drag isn't a click
        return;
      }
      // No drag → treat as a click; two within the window reset to default.
      if (herdLastClickTs && ev.timeStamp - herdLastClickTs < HERD_DBLCLICK_MS) {
        herdWidth.reset();
        herdLastClickTs = 0;
      } else {
        herdLastClickTs = ev.timeStamp;
      }
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
  }

  // "assistant" is the Operator Assistant's full-screen phone screen (#1446).
  let mobileScreen = $state<"list" | "detail" | "assistant">("list");
  let chromeHidden = $state(false);
  // The phone's Menu sheet: owned by TopBar (it portals the sheet), opened from the
  // ActionBar's Menu tab — the gear left the top bar in variant E.
  let phoneMenuOpen = $state(false);

  // The fixed mobile ActionBar (+ MobileFabs) is rendered iff this is true (see its
  // render guard in the mobile list branch below). Single source for "is the action
  // bar present?", consumed by <Toasts aboveActionBar> so the toast banner insets
  // above the bar instead of covering it (issue #810). It is also the shell's `.list`
  // (document-scroll) mode.
  const mobileActionBarPresent = $derived(mobile.current && mobileScreen === "list");
  // The top chrome shows everywhere but on a phone's full-screen screens: the session console
  // merges it into its own header, the assistant screen carries a Back button instead.
  const showChrome = $derived(!mobile.current || mobileScreen === "list");

  // Phone herd list pull-down: a short pull opens the command bar (a phone's only way in — no
  // top-bar search, no ⌘K), a long one reloads. It replaces the browser's pull-to-refresh, so
  // html also gets overscroll containment while the list shows. The DOM probe catches sheets
  // this route has no flag for (the gear sheet's .scrim).
  let pull = $state<{ stage: PullStage; distance: number }>({ stage: "idle", distance: 0 });
  // Phone herd list: the origin bar shows only after a pull-down; scrolling down hides it again.
  let originBarRevealed = $state(false);
  // Drop the revealed origin bar without moving what is on screen: whatever follows it is kept
  // in place (measured, so it holds with or without the browser's own scroll anchoring).
  async function hideOriginBar() {
    const anchor = document.querySelector(".origin-bar")?.nextElementSibling;
    const before = anchor?.getBoundingClientRect().top;
    originBarRevealed = false;
    await tick();
    if (anchor && before != null) window.scrollBy(0, anchor.getBoundingClientRect().top - before);
  }
  const pullOptions: PullToCommandOptions = {
    enabled: () =>
      mobileActionBarPresent &&
      !anyOverlayOpen() &&
      !document.querySelector(".scrim, [aria-modal='true']"),
    onstage: (stage, distance) => {
      pull = { stage, distance };
      // any pull reveals the herd's origin bar (hidden on a phone to save space)
      if (distance > 0) originBarRevealed = true;
    },
    onsearch: () => (showCommandBar = true),
    onreload: () => location.reload(),
  };
  $effect(() => {
    if (!mobileActionBarPresent) return;
    const root = document.documentElement;
    root.classList.add("pull-contain");
    return () => root.classList.remove("pull-contain");
  });
  // Non-phone layouts are a fixed one-viewport shell: lock the document so trackpad scroll
  // chained out of a list never moves the page (#3794). Phones keep document scroll.
  $effect(() => {
    if (mobile.current) return;
    const root = document.documentElement;
    root.classList.add("fixed-shell");
    return () => root.classList.remove("fixed-shell");
  });

  // Scroll-compress the chrome header on mobile list: hide on scroll-down, restore
  // on scroll-up or at/near top. Window (document) scroll only — the mobile list
  // screen is a document-scroll app-shell; inner regions don't scroll.
  $effect(() => {
    const active = mobile.current && mobileScreen === "list";
    if (!active) {
      chromeHidden = false;
      originBarRevealed = false;
      return;
    }

    // Delta threshold to avoid jitter from sub-pixel bounces.
    const THRESHOLD = 7;
    // Always restore when within this many px of the top.
    const TOP_SNAP = 60;

    let lastY = window.scrollY;
    let rafId: ReturnType<typeof requestAnimationFrame> | null = null;

    function onScroll() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const y = window.scrollY;
        if (y < TOP_SNAP) {
          chromeHidden = false;
        } else {
          const delta = y - lastY;
          if (delta > THRESHOLD) {
            chromeHidden = true;
            if (originBarRevealed && originFilter == null)
              void hideOriginBar().then(() => (lastY = window.scrollY));
          } else if (delta < -THRESHOLD) {
            chromeHidden = false;
          }
        }
        lastY = y;
      });
    }

    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      chromeHidden = false;
    };
  });

  let showBacklog = $state(false);
  // The desktop ActionBar's and the REPOS sheet's way into the backlog: it only exists once there
  // are sessions (the same gate as the `r` shortcut). Resolved here, not inline in both tags, to
  // keep the template under its complexity cap.
  const openBacklog = $derived(store.sessions.length > 0 ? () => (showBacklog = true) : undefined);
  // The experimental Herd flow view (herd-flow/HerdFlowOverlay.svelte): same gate as the backlog.
  let showHerdFlow = $state(false);
  const openHerdFlow = $derived(
    store.sessions.length > 0 ? () => (showHerdFlow = true) : undefined,
  );
  const herdFlowCtx = $derived<FlowCtx>({
    ...herdStatusCtx(),
    verdicts: reviews.map,
    epics: store.epics,
  });
  function openFromHerdFlow(id: string) {
    showHerdFlow = false;
    jumpToSession(id);
  }
  // A shipped card that is already archived opens in the Done lens, selected. The flow ignores the
  // origin and repo filters, so drop the origin filter and a repo filter that would hide the row —
  // else the Done lens re-selects its first row instead.
  function openDoneFromHerdFlow(id: string) {
    showHerdFlow = false;
    showDoneSession(id);
  }
  /** Open a session listed in `doneSessions` in the Done lens, clearing the filters that hide it. */
  function showDoneSession(id: string) {
    statusFilter = null;
    originFilter = null;
    const repoPath = doneSessions.sessions.find((s) => s.id === id)?.repoPath;
    if (repoPath && repoScope.size > 0 && !repoScope.has(repoPath)) repoFilter.clear();
    herdFilter = "done";
    doneSelectedId = id;
    if (mobile.current) mobileScreen = "detail";
  }
  // Phone Menu sheet → Done / Owed. Clears the status filter, as the lens segments do: its chip
  // would otherwise stay on a list it doesn't apply to.
  function openLensFromMenu(lens: "done" | "owed") {
    statusFilter = null;
    herdFilter = lens;
  }
  // Phone-only repo surface (D14, docs/design/mobile-herd): the repo filter + the way into the
  // backlog, one tap from REPOS in the bottom navigation. Replaces the top-edge repo rail, which
  // is now desktop/tablet chrome only.
  let showRepos = $state(false);

  // EPIC badge → open the backlog targeted at that session's repo + epic issue
  // (Issues tab, row expanded + scrolled). Cleared on every backlog close so a
  // normal reopen never re-applies a stale target.
  let epicTarget = $state<BacklogTarget | null>(null);
  function openEpicInBacklog(repoPath: string, issueNumber: number) {
    epicTarget = { repoPath, issueNumber };
    showBacklog = true;
  }
  // A session menu's "Go to #N" (#3892): the backlog on that issue's own row, in its epic.
  function openIssueInBacklog(repoPath: string, issueNumber: number, epicParent: number | null) {
    epicTarget = { repoPath, issueNumber, row: { epicParent } };
    showBacklog = true;
  }
  $effect(() => {
    if (!showBacklog) epicTarget = null;
  });

  // Whether the *next* terminal remount should grab the keyboard. Deliberately a
  // plain (non-reactive) let, NOT $state: nothing renders it and the consumer
  // (Viewport's mount rAF) reads it imperatively, so reactivity buys nothing —
  // and keeping it out of $state guards against any future tracked read in
  // Viewport's terminal-rebuild $effect re-creating the terminal (and dropping
  // scrollback) whenever this flips. One-shot: Viewport's consume resets it to
  // true, so resumeEpoch-driven rebuilds (resume / re-attach, no selection
  // change) keep auto-focusing.
  let keynavFocusIntent = true;

  // One-shot consume of keynavFocusIntent — read it, reset it to true, return
  // it. Passed to both Viewport instances (focus + compact layouts) as their
  // consumeAutoFocusTerm prop.
  function consumeAutoFocusTerm(): boolean {
    const v = keynavFocusIntent;
    keynavFocusIntent = true;
    return v;
  }

  function assistantRuntimeProps(session: Session | null) {
    return {
      runtimeSwitch: session ? (store.assistantSwitches[session.id]?.status ?? null) : null,
      runtimePreference: store.assistantRuntime?.preferredProvider ?? null,
      fallbackReason: session ? (store.assistantRuntimes[session.id]?.fallback ?? null) : null,
    };
  }

  // bind:this on the desktop Viewport, so the Enter shortcut can hand the
  // keyboard back to the terminal that plain-key navigation kept it out of.
  let viewportRef: Viewport | undefined = $state();
  // …and on the desktop detail of a session on a connected machine, which stands in its place.
  let remoteDetailRef: RemoteSessionDetailComponent | undefined = $state();
  // That detail's compact layout, as the Viewport derives its own from mobile + touch.
  const remoteDetailProps = $derived({
    plan: store.remotePlan,
    ambiguousPlan,
    retryPlan,
    terminalOwners: store.terminalOwners,
    compact: mobile.current || touch.current,
    block: selectedRemoteBlock,
    ask: selectedRemoteAsk,
  });

  // toDetail=false re-targets the selection WITHOUT opening the mobile detail screen —
  // used when the switch is a side effect of another action (e.g. a repo-filter change)
  // rather than the user tapping a session row, so a list-level action doesn't fling a
  // phone user into a terminal.
  function selectUnit(id: string, focusTerm = true, toDetail = true) {
    // only a *real* switch remounts the terminal and consumes the intent; a
    // self-selection (e.g. plain j wrapping back to the only visible session)
    // must not park a stale `false` that would suppress a later
    // resumeEpoch-driven auto-focus.
    if (id !== selectedId) keynavFocusIntent = focusTerm;
    selectedId = id;
    if (toDetail && mobile.current) mobileScreen = "detail";
  }

  function selectHerdUnit(id: string, source?: "card") {
    selectUnit(id);
    if (source === "card") requestSessionFocus(id);
  }

  // The phone layout also serves short desktop windows. Only a coarse pointer
  // should suppress explicit focus, regardless of which detail is mounted.
  let compactViewport: Viewport | undefined = $state();
  let compactRemote: RemoteSessionDetailComponent | undefined = $state();
  let pendingFocus = $state<string | null>(null);

  function cancelSessionFocus() {
    pendingFocus = null;
  }

  function requestSessionFocus(id: string) {
    const target = selected ?? selectedRemote;
    if (touch.current || target?.id !== id || target.terminal) return;
    if (selectedRemote && selectedRemote.connection?.state !== "connected") return;
    if (sessionFolded) assistantLayout.unfold();
    pendingFocus = id;
  }

  $effect(() => {
    const id = pendingFocus;
    if (!id) return;
    if (
      touch.current ||
      (selected ?? selectedRemote)?.id !== id ||
      (selectedRemote && selectedRemote.connection?.state !== "connected") ||
      (mobile.current && mobileScreen !== "detail")
    ) {
      cancelSessionFocus();
      return;
    }
    const detail = selectedRemote
      ? mobile.current
        ? compactRemote
        : remoteDetailRef
      : mobile.current
        ? compactViewport
        : viewportRef;
    if (!detail) {
      // LazyMount may still be fetching the remote detail. Yield to newer input.
      window.addEventListener("pointerdown", cancelSessionFocus, true);
      window.addEventListener("keydown", cancelSessionFocus, true);
      return () => {
        window.removeEventListener("pointerdown", cancelSessionFocus, true);
        window.removeEventListener("keydown", cancelSessionFocus, true);
      };
    }
    // Let the session tab reset and the command dialog restore focus first.
    void tick().then(() => {
      if (pendingFocus !== id || selectedId !== id) return;
      cancelSessionFocus();
      void detail.focusSessionInput(id);
    });
  });

  // ── Operator Assistant (#1446) ───────────────────────────────────────────
  // Open/closed is remembered per device (localStorage). Desktop docks the panel as the grid's
  // third track; a phone shows it as its own screen, and Back returns to the screen it left.
  // Every open re-ensures the assistant (one request at a time): the server returns a live row as
  // is and resumes one whose pane died with herdr, so opening is also the way back after restarts.
  const ASSISTANT_OPEN_KEY = "shepherd:operator-assistant-open";
  // Which assistant the dock has open: a repo assistant's repo, or null for the global one. Per
  // device, like open/closed.
  const ASSISTANT_SCOPE_KEY = "shepherd:operator-assistant-scope";
  let showAssistant = $state(false);
  let assistantScopePick = $state<string | null>(null);
  onMount(() => {
    try {
      showAssistant = localStorage.getItem(ASSISTANT_OPEN_KEY) === "1";
      assistantScopePick = localStorage.getItem(ASSISTANT_SCOPE_KEY) || null;
    } catch {
      // private mode / blocked storage: the panel starts closed
    }
  });
  function pickAssistantScope(repo: string | null) {
    assistantScopePick = repo;
    try {
      if (repo) localStorage.setItem(ASSISTANT_SCOPE_KEY, repo);
      else localStorage.removeItem(ASSISTANT_SCOPE_KEY);
    } catch {
      // ignore: best-effort local preference
    }
  }
  function rememberAssistantOpen(open: boolean) {
    showAssistant = open;
    try {
      if (open) localStorage.setItem(ASSISTANT_OPEN_KEY, "1");
      else localStorage.removeItem(ASSISTANT_OPEN_KEY);
    } catch {
      // ignore: best-effort local preference
    }
  }
  const assistantLifecycle = new AssistantLifecycle(store);
  const assistantOpen = $derived(mobile.current ? mobileScreen === "assistant" : showAssistant);
  const assistantDocked = $derived(showAssistant && !mobile.current);
  // ── Docked panel resize (mouse-desktop only, like the herd splitter) ──────
  // The splitter on the panel's left edge drags its share of the width it shares with the session
  // column (assistant-layout.svelte.ts); dragging past the terminal's floor folds the session
  // column into a strip. Closing the panel unfolds it — the split only exists while docked — and
  // reopening restores the remembered width and fold.
  const assistantResizable = $derived(!touch.current);
  const assistantSplit = $derived(assistantDocked && assistantResizable);
  const sessionFolded = $derived(assistantSplit && assistantLayout.folded);
  const assistantShare = $derived(
    assistantSplit && !sessionFolded && assistantLayout.share !== null
      ? assistantShareStyle(assistantLayout.share)
      : undefined,
  );
  const gridStyle = $derived(
    [herdWidthStyle, assistantShare].filter(Boolean).join(";") || undefined,
  );
  let assistantColEl = $state<HTMLElement>();
  let assistantResizing = $state(false);
  const gridResizing = $derived(herdResizing || assistantResizing);
  // The drag reads the grid's resolved tracks (herd, session, panel) at pointer-down: the panel's
  // width and the width it shares with the session column, folded strip included.
  const startAssistantResize = createResizeDrag<{
    x: number;
    panel: number;
    shared: number;
    startShare: number | null;
  }>({
    axis: "x",
    onActive: (a) => (assistantResizing = a),
    onStart: (e) => {
      const grid = assistantColEl?.parentElement;
      if (!assistantResizable || !grid) return null;
      const [, session, panel] = getComputedStyle(grid)
        .gridTemplateColumns.split(" ")
        .map(parseFloat);
      if (!Number.isFinite(session) || !Number.isFinite(panel)) return null;
      return { x: e.clientX, panel, shared: session + panel, startShare: assistantLayout.share };
    },
    onDrag: (e, c) => assistantLayout.drag(c.panel - (e.clientX - c.x), c.shared, c.startShare),
    onCommit: () => assistantLayout.commit(),
    onReset: () => assistantLayout.reset(),
  });
  // Repo assistants the operator started that have no row yet: their entry shows at once (spawning,
  // or the error of a failed start) instead of waiting for the row.
  let requestedRepoAssistants = $state<string[]>([]);
  // The first bootstrap GET has settled: until then a restored pick of a repo assistant can't be
  // told from one that is gone, and ensuring the global one in its place would start it for nothing.
  let assistantBooted = $state(false);
  const assistantDockEntries = $derived(
    assistantEntries(store.assistants, requestedRepoAssistants),
  );
  function assistantBlock(session: Session | null) {
    return session ? (store.blocks[session.id]?.reason ?? null) : null;
  }
  function assistantAsk(session: Session | null) {
    const block = assistantBlock(session);
    return block?.ask ?? block?.recheckAsks?.[0] ?? null;
  }

  function assistantActionRequest(session: Session | null) {
    return session ? (store.actionRequests[session.id] ?? null) : null;
  }

  // The open assistant; a pick whose assistant is gone (ended elsewhere) falls back to the global.
  const assistantScope = $derived(
    assistantDockEntries.some((e) => e.repo === assistantScopePick) ? assistantScopePick : null,
  );
  const assistantRepos = $derived(
    new Set(store.assistants.flatMap((s) => (s.assistantRepo ? [s.assistantRepo] : []))),
  );
  // #3305: repos whose PRs auto-merge holds for lack of PR CI — their rail chip carries a mark.
  const noPrCiRepos = $derived(
    new Set(
      (backlog?.projects ?? [])
        .filter((p) => repoConfig.noPrCiHeld(p.path, p.noPrCiHold ?? false))
        .map((p) => p.path),
    ),
  );
  // A start is settled once its row lands: from then on the row is the entry, so ending it
  // elsewhere drops it here too instead of leaving a placeholder that would start it again.
  $effect(() => {
    const live = assistantRepos;
    if (requestedRepoAssistants.some((r) => live.has(r)))
      requestedRepoAssistants = requestedRepoAssistants.filter((r) => !live.has(r));
  });
  // The open assistant showing (re-)ensures it: opening the dock, or opening another assistant in
  // it. Untracked: only those transitions re-run this, never the request's own state writes.
  $effect(() => {
    if (!assistantOpen || !assistantBooted) return;
    const repo = assistantScope;
    // The demo runs no agents; its GET already reports the assistant unavailable.
    if (__DEMO__) return;
    untrack(() => void assistantLifecycle.ensure(repo));
  });
  // A prefill whose ensure failed or found the assistant unavailable is dropped, not typed into
  // whatever conversation a later Retry brings up.
  $effect(() => {
    if (assistantLifecycle.failed || store.assistantAvailable === false)
      assistantTypeRequest = null;
  });
  let assistantReturnScreen = $state<"list" | "detail">("list");
  // Like keynavFocusIntent, but for the assistant's terminal and defaulting to NO: it may take the
  // keyboard on mount only when the operator just opened the panel (not on a reload that restores
  // it open beside the session they are typing into).
  let assistantFocusIntent = false;
  function consumeAssistantFocus(): boolean {
    const v = assistantFocusIntent;
    assistantFocusIntent = false;
    return v;
  }
  let assistantPanelRef: OperatorAssistantPanel | undefined = $state();
  // An "Ask the assistant" prefill for the panel's terminal; cleared once typed, or on close.
  let assistantTypeRequest = $state<{ text: string; tick: number } | null>(null);
  let assistantTypeSeq = 0;
  function openAssistant() {
    // Only an opening hands the terminal the keyboard: an already-open panel mounts nothing to
    // consume the intent, which would then steal focus on some later remount.
    if (!assistantOpen) assistantFocusIntent = true;
    rememberAssistantOpen(true);
    if (mobile.current && mobileScreen !== "assistant") {
      assistantReturnScreen = mobileScreen;
      mobileScreen = "assistant";
    }
  }
  /** `refocus` says where the keyboard goes once the panel unmounts: the top-bar toggle (the
   *  panel's own close button went with it), the session terminal, or nowhere (focus stays put). */
  async function closeAssistant(refocus: "toggle" | "terminal" | "none" = "toggle") {
    rememberAssistantOpen(false);
    assistantTypeRequest = null;
    assistantFocusIntent = false;
    if (mobileScreen === "assistant") {
      mobileScreen = assistantReturnScreen;
      return;
    }
    if (refocus === "none") return;
    await tick();
    if (refocus === "toggle") {
      document.getElementById("topbar-assist")?.focus();
      return;
    }
    viewportRef?.focusTerminal();
    remoteDetailRef?.focusTerminal();
  }
  function toggleAssistant() {
    if (assistantOpen) void closeAssistant();
    else openAssistant();
  }
  // ⌘J / Ctrl+J: like the toggle, but closing never pulls the keyboard to the top bar — a chord
  // pressed in the session terminal leaves it there, and one pressed inside the closing panel
  // hands the keyboard to the session terminal.
  function toggleAssistantFromChord() {
    if (!assistantOpen) return openAssistant();
    const inPanel = document.activeElement?.closest("[data-assistant-dock]") != null;
    void closeAssistant(inPanel ? "terminal" : "none");
  }
  // ⌘K "Open Operator Assistant": opens it, or hands an already-open terminal the keyboard once
  // the command bar has closed and given focus back.
  function openAssistantFromCommand() {
    const wasOpen = assistantOpen;
    openAssistant();
    if (wasOpen) void tick().then(() => assistantPanelRef?.focusTerminal());
  }
  function askAssistant(text: string) {
    pickAssistantScope(null);
    openAssistant();
    assistantTypeRequest = { text, tick: ++assistantTypeSeq };
  }
  function askAboutSession(desig: string) {
    askAssistant(m.operator_assistant_ask_session({ desig }));
  }
  function askAboutDoneSession(desig: string) {
    askAssistant(m.operator_assistant_ask_done_session({ desig }));
  }
  function askAboutEpic(repoPath: string, number: number) {
    askAssistant(m.operator_assistant_ask_epic({ number, repo: basename(repoPath) }));
  }
  function askFromSettings(question: string) {
    showSettings = false;
    askAssistant(question);
  }
  /** An issue menu's "Ask the assistant" in the Repos dialog: close it as askFromSettings closes
   *  the settings, then type the question in (not sent). */
  function askFromBacklog(question: string) {
    showBacklog = false;
    backlogSelectPath = null;
    askAssistant(question);
  }
  function resetAssistant(repo: string | null) {
    assistantFocusIntent = true;
    void assistantLifecycle.reset(repo);
  }
  /** Open one of the dock's assistants. */
  function openAssistantScope(repo: string | null) {
    if (repo !== assistantScope) assistantFocusIntent = true;
    pickAssistantScope(repo);
    openAssistant();
  }
  /** A repo chip's menu or the dock's + Repo assistant: start that repo's assistant, or open the
   *  one that runs. */
  function openRepoAssistant(repo: string) {
    if (!requestedRepoAssistants.includes(repo))
      requestedRepoAssistants = [...requestedRepoAssistants, repo];
    openAssistantScope(repo);
  }
  /** The chip menu's repo-assistant item: none in the demo, which runs no agents. */
  const repoAssistantItem = __DEMO__ ? undefined : openRepoAssistant;
  /** An Ask prefill goes to the global assistant only. */
  const assistantPrefillFor = (repo: string | null) =>
    repo === null ? assistantTypeRequest : null;
  /** End is a repo assistant's alone: the global one is only ever reset. */
  const assistantEndFor = (repo: string | null) =>
    repo === null ? undefined : () => void endRepoAssistant(repo);
  /** End a repo assistant (its End, confirmed); the dock falls back to the global one. */
  async function endRepoAssistant(repo: string) {
    // A start that never landed has nothing to archive: dropping its entry is the whole of it.
    if (assistantRepos.has(repo)) {
      await assistantLifecycle.close(repo);
      if (assistantLifecycle.failedFor(repo)) return;
    } else {
      assistantLifecycle.forget(repo);
    }
    requestedRepoAssistants = requestedRepoAssistants.filter((r) => r !== repo);
    if (assistantScopePick === repo) pickAssistantScope(null);
  }
  let drainNotice = $state<DrainStatus | null>(null);
  let focusCredits = $state(false);
  let claimTarget = $state<ClaimTarget | null>(null);
  const drainDialog = $derived<Omit<
    import("svelte").ComponentProps<typeof DrainNoticeDialog>,
    "store"
  > | null>(
    drainNotice && {
      drain: drainNotice,
      onclose: () => (drainNotice = null),
      onbacklog: openDrainBacklog,
      onsession: jumpToSession,
      onclaims: (target) => {
        openDiagnose();
        claimTarget = target;
      },
      onsettings: (tab) => {
        focusCredits = tab === "session";
        settingsTab = tab;
        settingsDeepLink = true;
        showSettings = true;
      },
    },
  );

  function openDrainBacklog(payload: BacklogPayload, path: string, epic?: number) {
    backlog = payload;
    backlogSelectPath = path;
    if (epic) openEpicInBacklog(path, epic);
    else showBacklog = true;
  }

  $effect(() => {
    if (!showSettings) {
      claimTarget = null;
      focusCredits = false;
    }
  });

  function openDiagnose() {
    claimTarget = null;
    settingsTab = "diagnose";
    settingsDeepLink = true;
    showSettings = true;
  }
  /** Command bar → Schedules: every repo's scheduled prompts (#3475). */
  function openSchedulesSettings() {
    settingsTab = "schedules";
    settingsDeepLink = true;
    showSettings = true;
  }
  /** The assistant panel's mode chip: Settings at what the assistant may do. */
  function openAssistantSettings() {
    settingsTab = "assistant";
    settingsDeepLink = true;
    showSettings = true;
  }

  // A global session jump must leave the target visible in the herd, even when a lens or
  // repo/status filter currently hides it. Shared by the command bar and auto-merge strip.
  // Routed through jumpHandlers (herd-jump.ts) so a target in a collapsed group is
  // revealed before selection.
  // Last results ride on GET only: re-read when who holds the slot changes (a check ended).
  let slotHoldersSig = "";
  $effect(() => {
    const hs = store.heavySlot;
    const sig = hs?.enabled ? hs.holders.map((h) => h.sessionId).join(",") : "";
    if (sig === slotHoldersSig) return;
    slotHoldersSig = sig;
    getHeavySlot()
      .then((r) => store.setHeavySlot(r))
      .catch(() => {});
  });

  // A current result goes stale when the source moves on, which nothing announces: re-read while
  // one is shown and the tab is visible. The server caches the worktree look for a moment.
  const refreshResults = $derived(needsResultRefresh(store.heavySlot));
  $effect(() => {
    if (!refreshResults) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      getHeavySlot()
        .then((r) => store.setHeavySlot(r))
        .catch(() => {});
    }, RESULT_REFRESH_MS);
    return () => clearInterval(timer);
  });

  /** Free a holder's slot, then re-read the snapshot so chip, strip and popover agree. */
  async function releaseSlot(id: string) {
    await releaseHeavySlot(id);
    store.setHeavySlot(await getHeavySlot());
  }
  // Leaving the phone layout, the phone list screen (the sheet mounts inside the chrome, which a
  // deep link to a session's detail unmounts) or the slot switching off takes the sheet with it,
  // so a hidden sheet can't hold anyOverlayOpen() true or pop back later.
  $effect(() => {
    if (!mobile.current || !showChrome || !slotEnabled(store.heavySlot)) showHostPanel = false;
  });
  const hostSheetSlot = $derived(
    showHostPanel && mobile.current && showChrome && slotEnabled(store.heavySlot)
      ? store.heavySlot
      : null,
  );
  // Desktop: the strip closes off the Herd panel, so a check starting or ending never reflows
  // the herd list or the main area. A phone folds it into the TopBar status line + Menu sheet.
  const inlineSlot = $derived(mobile.current ? null : store.heavySlot);
  // Connected machines' slots join the desktop strip and chip, a lane each; mirrored sessions
  // name their holders and waiters.
  const inlineSlotMachines = $derived(mobile.current ? [] : machines.list);
  const slotSessions = $derived([...store.sessions, ...store.remoteSessions]);

  function jumpToSession(id: string) {
    void jumpHandlers.jumpToSession(id);
  }

  // Leave the Repos dialog for a session it points at (a running issue's "Open session").
  function openFromBacklog(id: string) {
    showBacklog = false;
    backlogSelectPath = null;
    jumpToSession(id);
  }

  // The rail's all/ready list filter, bound into <Herd> so keynav sees exactly
  // what the rail shows — with "ready" active, j/k/1-9 only walk visible rows.
  let herdFilter = $state<HerdFilter>("all");
  // The Repo layout (#4228) applies to the session-list lenses only, as Herd renders it.
  const herdRepoLayout = $derived(
    herdLayout.layout === "repo" && (herdFilter === "all" || herdFilter === "ready"),
  );
  // The machine bar's pick (#3055), bound into <Herd> for the same reason: keynav walks only the
  // picked machine's rows. A machine that is removed takes its pick with it.
  let machineFilter = $state<MachineFilter>("all");
  $effect(() => {
    if (machineFilter === "all" || machineFilter === "local") return;
    if (!machines.list.some((x) => x.instanceId === machineFilter)) machineFilter = "all";
  });
  // Owed-lens focus (#1275): set when a manual-steps chip is clicked, so the Owed panel can
  // scroll-to + highlight the target session's card (or render a frozen fallback). The nonce
  // pair lets the panel (which unmounts on lens switch) tell an unhandled click from one it
  // already resolved, surviving its own remounts.
  let owedFocusId = $state<string | null>(null);
  let owedFocusSnapshot = $state<OwedFocusSnapshot | null>(null);
  let owedFocusNonce = $state(0);
  let owedFocusHandledNonce = $state(0);
  // Panel-only lenses (owed, #1061 + up next): the rail swaps in a dedicated panel. The main
  // area shows Up Next's issue preview, or a neutral pointer for Owed.
  const panelOnlyLens = $derived(herdFilter === "owed" || herdFilter === "next");
  // The session a folded session column names on its strip: the one whose Viewport it holds.
  const foldedSession = $derived(
    panelOnlyLens || herdFilter === "done" || selectedRemote ? null : selected,
  );

  // Done lens: separate selection state. selectedId resolves against store.sessions
  // (the live list), which has EVICTED archived sessions — so reusing it for a done
  // (archived) id would break. doneSelectedId tracks the picked done row instead.
  let doneSelectedId = $state<string | null>(null);
  const scopedDoneSessions = $derived(doneSessionsForRepoFilter(doneSessions.sessions, repoScope));
  const shownDoneSessions = $derived(byOrigin(scopedDoneSessions, originFilter));
  // What the origin bar counts: the rows the current lens + machine pick list, before the origin
  // filter — the same lens Herd applies (an active status filter short-circuits all/ready).
  // Sessions waiting for a check slot, here or on a machine: the Ready lens drops them.
  const slotWaiting = $derived(slotWaitingIds(store.heavySlot, machines.list));
  const herdOriginCounts = $derived.by(() => {
    if (herdFilter === "done") return originCounts(scopedDoneSessions);
    const lens = statusFilter != null ? "all" : herdFilter;
    const inReview = (id: string) => reviews.isReviewing(id) || planGates.isReviewing(id);
    const local = shownSessions(
      herdScopedSessions,
      lens,
      inReview,
      store.workingBlocked,
      store.git,
      nowMs,
      store.backgroundBusy,
      slotWaiting,
      store.operatorRequestIds,
    );
    const remote = shownMirrored(herdScopedRemoteSessions, lens, inReview, nowMs, slotWaiting);
    return originCounts([...byMachine(local, machineFilter), ...byMachine(remote, machineFilter)]);
  });
  // The currently-selected done session (resolved against the filtered lazy done list).
  const doneSelected = $derived(resolveDoneSelected(shownDoneSessions, doneSelectedId));
  // What the assistant is told about this window with each message (#3161). sessionTab is the
  // session Viewport's open tab (ontab); on a phone it outlives the Viewport behind the assistant.
  let sessionTab = $state<ViewTab>("term");
  const terminalClient = detectTerminalClient();
  const assistantViewReport = $derived(
    buildAssistantViewReport({
      client: terminalClient,
      repoFilter,
      mobile: mobile.current,
      assistantReturnScreen,
      doneLens: herdFilter === "done",
      selected,
      doneSelected,
      selectedRemote,
      sessionTab,
    }),
  );
  // Entering the Done lens lazy-loads the archived session list + repopulates the
  // shared recaps store (archived recaps persist server-side; live events dropped the
  // session's recap, /api/recaps returns it). Both are best-effort / self-handling.
  // Re-selects the first done row whenever the current pick isn't in the (re)loaded list.
  $effect(() => {
    if (herdFilter !== "done") return;
    void doneSessions.load();
    void recaps.load();
  });
  // Owed lens count badge (#1257): eagerly load the durable post-merge steps on the DESKTOP layout
  // so the OWED lens badge reflects the outstanding count before the lens is ever opened. Gated on
  // `!mobile.current` because the mobile branch renders HerdSegRow, whose OWED segment (#1198)
  // carries no count badge to feed — and re-fires if the viewport later widens to desktop. Once-only via the
  // store's `loaded` guard; the store's in-flight guard stops a viewport toggle mid-load from
  // duplicating the GET. Live updates thereafter arrive via the `post-merge-steps:changed` WS event
  // (handled in store.svelte.ts), whose `refreshIfLoaded()` is a no-op until `loaded` is true.
  $effect(() => {
    if (mobile.current || postMergeStepsStore.loaded) return;
    void postMergeStepsStore.load();
  });
  // Failure-recovery fallback (#1257): if the eager load above failed (`loaded` still false), opening
  // the OWED lens retries — the operator's natural action when they suspect owed work. The `!loaded`
  // guard makes this a no-op on the happy path (eager load already populated it), so there is no
  // double-fetch when the lens opens normally.
  $effect(() => {
    if (herdFilter !== "owed" || postMergeStepsStore.loaded) return;
    void postMergeStepsStore.load();
  });
  $effect(() => {
    if (herdFilter !== "done") return;
    doneSelectedId = nextDoneSelectedId(shownDoneSessions, doneSelectedId);
  });

  // The herd rail's visible session order (same shown set + partition + group
  // order Herd.svelte renders) — the j/k/1-9 navigation space. Computed on demand
  // at keypress time, not $derived: re-partitioning on every nowMs tick would be
  // wasted work for a value only keystrokes read.
  function railIds(): string[] {
    // The Done lens is its own navigation space (archived rows, not live `sessions`),
    // so j/k/1-9 walk the done list and select via doneSelectedId — never the hidden
    // live partition.
    if (herdFilter === "done") return doneRailIds(shownDoneSessions);
    return railOrderFor(
      collapsedStages,
      byMachine(herdRemoteSessions, machineFilter),
      herdLayout.collapsed,
    );
  }

  function railOrderFor(
    collapsedStageKeys: ReadonlySet<string>,
    mirrored: Session[],
    collapsedRepoKeys: ReadonlySet<string>,
  ): string[] {
    return railOrder(
      byMachine(herdSessions, machineFilter),
      store.git,
      (id) => reviews.isReviewing(id) || planGates.isReviewing(id),
      (session) =>
        isReworkRunningSession(
          session,
          { planGate: planGates.map[session.id], review: reviews.map[session.id] },
          store.workingBlocked,
          nowMs,
          store.backgroundBusy,
        ),
      nowMs,
      // a page-level status filter short-circuits the rail's all/ready filter in
      // Herd's shown set (one filter at a time) — mirror that here so keynav walks
      // exactly the visible rows, never a "ready" subset of the status-filtered list
      statusFilter != null ? "all" : herdFilter,
      store.workingBlocked,
      herdEpics.epics,
      herdEpics.keys,
      collapsedEpics,
      collapsedStageKeys,
      store.backgroundBusy,
      mirrored,
      herdRepoLayout ? collapsedRepoKeys : null,
      slotWaiting,
      store.operatorRequestIds,
    );
  }

  // The phone's swipe-to-next space: the rail under the active lens + filters, computed on
  // demand like railIds. Every lifecycle group counts: collapsedStages is desktop state (Shelved
  // starts folded) and the phone accordion folds rows without taking them off the list — so does
  // a collapsed repo section. Mirrored sessions are out: their read-only detail has no swipe, so
  // paging into one is a dead end.
  function swipeOrder(): string[] {
    return railOrderFor(new Set(), [], new Set());
  }

  // The swipe order as of opening the session on a phone, so nextBelow can continue from where
  // the row was if it leaves the list while being viewed. Re-entering detail on the same row
  // refreshes it, which picks up a lens or filter changed in the list. An order without the row
  // is kept out: coming back from the assistant after the row left must not lose its position.
  let swipeOpenedOrder: string[] = [];
  $effect(() => {
    if (!mobile.current || mobileScreen !== "detail" || !selectedId) return;
    const order = untrack(swipeOrder);
    if (order.includes(selectedId)) swipeOpenedOrder = order;
  });
  function nextSessionBelow(): string | null {
    return nextBelow(swipeOrder(), selectedId, swipeOpenedOrder);
  }

  // Keyboard-driven selection: route through the same selectUnit a rail click
  // uses, then keep the now-selected row visible in the rail's scroll area.
  // focusTerm = whether the remounted terminal should grab the keyboard.
  // scroll = own the scroll (true for a j/k walk, which wants the minimal nudge).
  // selectNextNeedsYou passes false: it runs through the jump handlers, whose reveal
  // step centres an off-screen row — and a `block: "nearest"` here would get there
  // first and leave the row parked at a rail edge instead.
  function keyNavSelect(id: string | null, focusTerm = true, scroll = true) {
    if (!id) return;
    // Done lens: pick the archived row (its own selection state, no terminal to focus).
    if (herdFilter === "done") {
      doneSelectedId = id;
      if (mobile.current) mobileScreen = "detail";
    } else {
      selectUnit(id, focusTerm);
    }
    if (scroll) rowEl(id)?.scrollIntoView({ block: "nearest" });
  }

  function rowEl(id: string): HTMLElement | null {
    return document.querySelector(`[data-unit-id="${CSS.escape(id)}"]`);
  }

  // The rail half of a global jump (see herd-jump.ts): make the just-selected row
  // impossible to miss, so the list can never look like it disagrees with the terminal.
  // Scroll only when the row isn't fully visible — an operator who jumped to something
  // already on screen shouldn't have the list yanked under them — then flash it.
  let jumpFlashId = $state<string | null>(null);
  let jumpFlashTimer: ReturnType<typeof setTimeout> | null = null;
  const JUMP_FLASH_MS = 1500;

  function revealRow(id: string) {
    const el = rowEl(id);
    if (!el) return;
    const parent = scrollParentOf(el);
    // No scroll parent = the page itself scrolls (the rail's mobile flow mode drops
    // `.units` to overflow: visible), so the window is the viewport.
    const view = parent ? parent.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    if (needsCentering(el.getBoundingClientRect(), view)) el.scrollIntoView({ block: "center" });
    startJumpFlash(id);
  }

  // Jumping to the session that is ALREADY selected must still flash it — the operator
  // asked "which one is it?" and deserves an answer either way. It does: the id drives a
  // CSS class directly, so re-setting it either turns the class on (the previous flash had
  // expired) or restarts the timer under a flash still running. No null-then-reset dance
  // is needed for that, and a repeat within the window reads as one longer flash.
  function startJumpFlash(id: string) {
    if (jumpFlashTimer) clearTimeout(jumpFlashTimer);
    jumpFlashId = id;
    jumpFlashTimer = setTimeout(() => {
      jumpFlashId = null;
      jumpFlashTimer = null;
    }, JUMP_FLASH_MS);
  }

  // Herd keyboard navigation (the rail-selection half of onShortcut):
  // j/k (vim) + arrows cycle selection through the rail's visible order
  // (wrapping at the ends; preventDefault keeps arrows from also scrolling),
  // 1-9 select the Nth visible session in rail order. (Jump-to-next-needs-you
  // lives only in the command bar's `next-needs-you` verb now.) Returns true
  // when the key belonged to keynav.
  // focusTerm follows the keystroke's origin: plain keys pass false so focus
  // stays out of the terminal and the next plain key still chains; Alt combos
  // pass true only when fired from inside the terminal (focus follows origin).
  // The keynav cursor: the Done lens cycles from doneSelectedId, every other mode from
  // the live selectedId (the two selection spaces never mix).
  function navCursor(): string | null {
    return herdFilter === "done" ? doneSelectedId : selectedId;
  }

  function handleHerdKeyNav(key: string, e: KeyboardEvent, focusTerm: boolean): boolean {
    switch (key) {
      case "j":
      case "arrowdown":
        e.preventDefault();
        keyNavSelect(cycleId(railIds(), navCursor(), 1), focusTerm);
        return true;
      case "k":
      case "arrowup":
        e.preventDefault();
        keyNavSelect(cycleId(railIds(), navCursor(), -1), focusTerm);
        return true;
      default:
        if (key >= "1" && key <= "9") {
          const id = nthId(railIds(), Number(key));
          if (id) {
            e.preventDefault();
            keyNavSelect(id, focusTerm);
          }
          return true;
        }
        return false;
    }
  }

  // Every shortcut tier stands down while a modal/overlay is open, so a stray
  // key can't stack dialogs or switch sessions under one.
  //
  // The flag list covers the dialogs THIS route owns; the DOM probe covers the ones it doesn't —
  // a modal owned by a child (Viewport's EpicDraftModal, LeftoverDialog) is invisible to these
  // flags, so without it j/k/n/r keep firing behind an open dialog. It mirrors the probe
  // shouldForwardEscape already trusts (see Viewport.svelte), and rides behind the flag
  // short-circuit so the common path stays a plain boolean OR and never touches the DOM.
  // Non-blocking anchored popovers (.auto-pop, .ep) don't carry these classes, so they're
  // unaffected — .overlay/.drawer are reserved for surfaces that seize the app.
  function anyOverlayOpen(): boolean {
    return (
      showNew ||
      showSettings ||
      showUsage ||
      showHostPanel ||
      showBacklog ||
      showHerdFlow ||
      showRepos ||
      showBroadcast ||
      showRetry ||
      !!amendTarget ||
      showUpdate ||
      showHerdrUpdate ||
      showCodexUpdate ||
      showPluginUpdates ||
      showWhatsNew ||
      showCommandBar ||
      !!document.querySelector(".overlay, .drawer")
    );
  }

  // The Alt tier of onShortcut: Alt+J/K/1-9 are the work-everywhere
  // session switchers — they deliberately SKIP the typing guard so they fire
  // even while xterm holds focus (Viewport's attachCustomKeyEventHandler
  // suppresses the same combos — via the shared altComboKey map — from reaching
  // the PTY). Returns true when the key was consumed; false (Alt held but not a
  // combo key, or other modifier mixes) falls through to onShortcut's modifier
  // bail, untouched.
  function handleAltCombo(e: KeyboardEvent): boolean {
    if (!e.altKey || e.ctrlKey || e.metaKey) return false;
    const fromTerminal = e.target instanceof HTMLElement && e.target.closest(".xterm") !== null;
    // physical e.code, not e.key: macOS Option+J types "∆" (see altComboKey)
    const mapped = altComboKey(e.code, fromTerminal);
    if (mapped === null) return false;
    // focus follows origin: Alt from inside the terminal keeps the operator
    // in terminal flow (focus the new session's terminal); Alt from anywhere
    // else leaves focus out so plain-key navigation still chains after.
    // Session-cycle aliases, resolved to the shared next/prev (j/k) handlers:
    //   Alt+] / Alt+Tab        → next (j)
    //   Alt+[ / Alt+Shift+Tab  → prev (k)
    // Resolved HERE (not as handleHerdKeyNav cases) so the plain-key path never
    // navigates on a bare [, ] or Tab — plain Tab keeps native focus traversal.
    // Tab is the only combo whose direction depends on Shift; the rest is shift-
    // agnostic (Alt+Shift+J == Alt+J), and both Alt+Tab and Alt+Shift+Tab are kept
    // out of the PTY by Viewport (altComboKey returns "tab" for both).
    let navKey = mapped;
    if (mapped === "]") navKey = "j";
    else if (mapped === "[") navKey = "k";
    else if (mapped === "tab") navKey = e.shiftKey ? "k" : "j";
    handleHerdKeyNav(navKey, e, fromTerminal);
    return true;
  }

  // The desktop no-sessions BacklogView, when it is the page: `1`–`5` switch its tabs.
  let emptyBacklog = $state<ReturnType<typeof BacklogView>>();

  // Global shortcuts, two tiers: the Alt combos (handleAltCombo) and plain
  // single keys (n/b + keynav), which are suppressed while typing — they must
  // never eat a keystroke meant for an input or the terminal. Desktop only,
  // and suppressed under any open modal/overlay (anyOverlayOpen).
  function onShortcut(e: KeyboardEvent) {
    if (mobile.current) return;
    // no auto-repeat anywhere (plain or Alt) — held j must not machine-gun
    // through sessions; and stand down during IME composition.
    if (e.repeat || e.isComposing) return;
    if (anyOverlayOpen()) return;
    // Cmd/Ctrl+K → command bar. Handled BEFORE the modifier + isTyping bails so it
    // fires even while an input or the terminal owns the keyboard (Viewport's custom
    // key handler suppresses the same combo from reaching the PTY). Plain K falls
    // through to keynav untouched.
    if (isCommandBarChord(e)) {
      e.preventDefault();
      showCommandBar = true;
      return;
    }
    // Cmd/Ctrl+J → toggle the Operator Assistant; same any-focus rule as ⌘K above.
    if (isAssistantChord(e)) {
      e.preventDefault();
      toggleAssistantFromChord();
      return;
    }
    if (handleAltCombo(e)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    handlePlainKey(e);
  }

  // The plain-key tier of onShortcut.
  function handlePlainKey(e: KeyboardEvent) {
    if (isTypingTarget(e.target)) return;
    if (routePageTabKey(e, emptyBacklog, railIds)) return;
    const key = e.key.toLowerCase();
    switch (key) {
      case "n":
        e.preventDefault();
        showNew = true;
        break;
      case "r":
        // mirror the ActionBar gate: Repos only exists once there are sessions
        if (store.sessions.length > 0) {
          e.preventDefault();
          showBacklog = true;
        }
        break;
      case "enter":
        // hand the keyboard back to the terminal after chained plain-key
        // navigation. Deliberately narrow — body-focused only: a focused
        // rail-card button keeps native Enter→click activation.
        if (e.target === document.body) {
          e.preventDefault();
          viewportRef?.focusTerminal();
          remoteDetailRef?.focusTerminal();
        }
        break;
      default:
        // plain keynav keeps focus OUT of the new terminal so the next plain
        // key chains (j j j…) instead of vanishing into the PTY; Enter opts in.
        handleHerdKeyNav(key, e, false);
    }
  }

  // Every session waiting on the operator, oldest-first: the local triage, then the blocked
  // sessions of connected machines (#3055) — an answer there is forwarded (#2765).
  const needsYouIds = $derived([
    ...blockedEntries.map((entry) => entry.session.id),
    ...mirroredNeedsYou(store.remoteSessions),
  ]);
  // sessions waiting on the operator other than the one on screen — gates the
  // command bar's `next-needs-you` verb and tells the operator how many remain.
  const otherNeedsYou = $derived(needsYouIds.filter((id) => id !== selectedId));

  // Every global (outside-the-rail) session jump, built on herd-jump.ts's single
  // reveal-before-select core: a target hidden in a collapsed epic group or (desktop)
  // collapsed lifecycle group is expanded — after the path's filter/lens effects ran,
  // so an initially filter-hidden target resolves — then selected once its row mounted.
  // All mutable deps are live getters; the SvelteSets are live references.
  const jumpHandlers = createJumpHandlers(
    {
      locate: () => railLocations,
      selectedId: () => selectedId,
      // needsYouIds stays UNFILTERED (count + jump read the same full set)
      blockedIds: () => needsYouIds,
      isDesktop: () => !mobile.current,
      collapsedEpics,
      collapsedStages,
      collapsedRepos: herdLayout.collapsed,
      expandEpic: expandEpicGroup,
      expandStage: (key) => collapsedStages.delete(key),
      expandRepo: (key) => herdLayout.expandRepo(key),
      tick,
      select: selectUnit,
      keyNavSelect,
      revealRow,
    },
    {
      resetLensAndFilters: () => {
        showBacklog = false;
        herdFilter = "all";
        machineFilter = "all";
        statusFilter = null;
        originFilter = null;
      },
      followRepo: (id) => {
        const repoPath = store.sessions.find((s) => s.id === id)?.repoPath;
        if (repoPath) followFilterToRepo(repoPath);
      },
      beforeHerdrUpdateJump: () => {
        showHerdrUpdate = false;
        store.herdrUpdateDone = null;
      },
    },
  );

  // Jump to the next waiting session: walk blockedEntries (oldest-first, same set
  // as the NEEDS YOU badge) starting after the current one, wrapping around. Backs
  // the command bar's `next-needs-you` verb.
  function selectNextNeedsYou(focusTerm = true) {
    void jumpHandlers.selectNextNeedsYou(focusTerm);
  }

  // if the selected unit disappears while in mobile detail, fall back to the list
  $effect(() => {
    if (mobile.current && mobileScreen === "detail" && !selected && !selectedRemote) {
      mobileScreen = "list";
    }
  });

  onMount(() => {
    registerSW();
    const params = new URLSearchParams(location.search);
    // `?link=web+shepherd://session/<id>` = cold launch of the installed app (issue #2547).
    const deepLink = params.get("session") ?? sessionIdFromLink(params.get("link"));
    const disposeSelect = onSelectSession((id) => void jumpHandlers.selectFromDeepLink(id));
    // Weekly steering digest (#4176): unread dots from boot; its push opens Usage → Steering.
    void steeringReport.load();
    if (params.get("usage") === "steering") openUsageSteering();
    const disposeOpenUsage = onOpenUsage(openUsageSteering);
    // Warm launch: the open app window receives the link without a reload. Unknown ids are
    // dropped — before sessions load, the cold-launch deepLink above covers it.
    onLaunchLink((id) => {
      if (store.sessions.some((s) => s.id === id)) void jumpHandlers.selectFromDeepLink(id);
    });
    listSessions()
      .then((list) => {
        store.setAll(list);
        if (deepLink && list.some((s) => s.id === deepLink)) selectedId = deepLink;
        // First LOCAL session: a mirrored one (#2762) is never picked for you.
        else if (!selectedId && store.sessions[0]) selectedId = store.sessions[0].id;
      })
      .catch(() => {});
    loadOperatorAssistant();
    refreshRemoteDispatches();
    refreshRemoteEpics();
    void machines.refresh();
    refreshResourceStatus();
    getUpdate()
      .then((u) => store.setUpdate(u))
      .catch(() => {});
    listMachineUpdates()
      .then((r) => (store.machineUpdates = r.machines))
      .catch(() => {});
    getHerdrUpdate()
      .then((u) => store.setHerdrUpdate(u))
      .catch(() => {});
    getCodexUpdate()
      .then((u) => (store.codexUpdate = u))
      .catch(() => {});
    getPluginUpdates()
      .then((u) => (store.pluginUpdates = u))
      .catch(() => {});
    loadDiagnostics();
    loadPlugins();
    getStarPrompt()
      .then((s) => (store.starPrompt = s))
      .catch(() => {});
    gitStates()
      .then((m) => store.setGit(m))
      .catch(() => {});
    refreshBuildQueues();
    activityStates()
      .then((m) => store.setActivity(m))
      .catch(() => {});
    Promise.all([claudeAliveStates(), strandedStates().catch(() => [])])
      .then(([m, stranded]) => store.setClaudeAlive(m, stranded))
      .catch(() => {});
    workingBlockedStates()
      .then((m) => store.setWorkingBlocked(m))
      .catch(() => {});
    backgroundBusyStates()
      .then((m) => store.setBackgroundBusy(m))
      .catch(() => {});
    blockStates()
      .then((m) => store.setBlocks(m))
      .catch(() => {});
    holdStates()
      .then((m) => store.setHolds(m))
      .catch(() => {});
    loginRequestStates()
      .then((m) => store.setLoginRequests(m))
      .catch(() => {});
    ghPermissionRequestStates()
      .then((m) => store.setGhPermissionRequests(m))
      .catch(() => {});
    sharedRepoRequestStates()
      .then((m) => store.setSharedRepoRequests(m))
      .catch(() => {});
    actionRequestStates()
      .then((m) => store.setActionRequests(m))
      .catch(() => {});
    subagentStates()
      .then((m) => store.setSubagents(m))
      .catch(() => {});
    previewStates()
      .then((m) => {
        store.setPreview(flattenPreview(m));
        store.setPreviewServe(extractServe(m));
      })
      .catch(() => {});
    getDrain()
      .then((l) => store.setDrain(l))
      .catch(() => {});
    getAutoMerge()
      .then((l) => store.setAutoMerge(l))
      .catch(() => {});
    getCompletedEpics()
      .then((l) => store.seedCompletedEpics(l))
      .catch(() => {});
    steers.load();
    projectIcons.load();
    settingsSource.load();
    repos.load();
    reviews.load();
    planGates.load();
    spawnNotices.load();
    agentReports.load();
    recaps.load();
    amendments.load();
    reviewFeedback.load();
    refreshHeldCount();
    loadSettings();
    // Feature-discovery gate — synchronous, independent of loadSettings().
    // hydrate() reads localStorage; version + featureAnnouncements are compile-time constants.
    featureDiscovery.hydrate();
    {
      const lastSeen = featureDiscovery.lastSeenVersion;
      if (lastSeen === null) {
        // Fresh install: show the one-time onboarding checklist. Latch "was
        // fresh" (gated on the seen-set, not the version) BEFORE seeding, since
        // seeding lastSeenVersion below would otherwise make this gate false on
        // the same load. markSeen("onboarding") on dismiss keeps it from
        // reappearing on later loads (lastSeenVersion is no longer null then).
        // The demo is a hosted marketing build with no local environment, so the
        // "we checked your environment" onboarding checklist is meaningless there —
        // skip it so visitors land straight in the seeded herd.
        if (!__DEMO__ && !featureDiscovery.isSeen("onboarding")) showOnboarding = true;
        // Fresh install: seed baseline so future updates can diff against it.
        featureDiscovery.lastSeenVersion = version;
      } else {
        try {
          const entries = computeNewEntries(lastSeen, version, featureAnnouncements);
          if (entries.length > 0) {
            whatsNewEntries = entries;
            whatsNewDotOn = true;
            // Fable 5 gets a one-time hero celebration on top of the drawer line.
            // Fires only for upgraders (computeNewEntries returns [] on a fresh
            // install) and only once (seen-set keyed by the catalog id).
            if (
              entries.some((e) => e.id === FABLE_FEATURE_ID) &&
              !featureDiscovery.isSeen(FABLE_FEATURE_ID)
            ) {
              fableArrivalEligible = true;
            }
          }
        } catch {
          // should never throw, but guard defensively
        }
      }
    }
    const dispose = store.connect();
    // visibilitychange only fires on a real hidden→visible flip (tab switch,
    // app switch, unlock), so this isn't chatty on plain window focus.
    const onWake = () => {
      if (document.visibilityState === "visible") resync();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) resync();
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      dispose();
      disposeSelect();
      disposeOpenUsage();
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("pageshow", onPageShow);
    };
  });

  // elapsed-time tick: only run while there's at least one session — an empty
  // herd has no elapsed clocks to drive, so don't write nowMs every second.
  // Gate on a $derived boolean, not store.sessions.length directly: session:new
  // and session:archived reassign store.sessions, which would re-run an effect
  // that read it and recreate the interval mid-add/remove — under churn the 1s
  // tick could stutter, freezing every elapsed clock. A $derived only propagates
  // on the empty↔non-empty flip, so the interval is made once.
  const hasSessions = $derived(store.sessions.length > 0);

  // Command bar v2 verbs. Availability flags mirror the same gates the on-screen
  // affordances use (Broadcast needs sessions; Retry mirrors SteerBar's retryReady chip;
  // the needs-you jump needs another waiting session), so the bar never offers a verb the
  // UI itself would hide. buildCommands filters out the unavailable ones.
  const commandBarCommands = $derived(
    buildCommands({
      onNewTask: () => (showNew = true),
      onBroadcast: () => (showBroadcast = true),
      onSettings: () => {
        settingsDeepLink = false;
        showSettings = true;
      },
      onUsage: () => (showUsage = true),
      onHerdFlow: () => (showHerdFlow = true),
      onSchedules: openSchedulesSettings,
      onRetry: () => (showRetry = true),
      onNextNeedsYou: () => selectNextNeedsYou(),
      onDiagnoseEpic: () => (showEpicDiagnose = true),
      onOperatorAssistant: openAssistantFromCommand,
      onDecommission: () => {
        if (selectedId) commandDecommission(selectedId);
      },
      // Offered only where the operator can SEE the session it would destroy. The Done lens has
      // its own selection space (doneSelectedId), so selectedId there is a stale leftover from the
      // lens they came from; the panel-only lenses render no session list at all (shownSessions
      // returns [] — the rail shows a panel and the main area a hint), so the selected session is
      // invisible in both panes. Either way the verb would name a target that isn't on screen.
      decommissionDesig: herdFilter === "done" || panelOnlyLens ? null : (selected?.desig ?? null),
      onToggleShelve: () => {
        if (selected) commandToggleShelve(selected);
      },
      selectedShelved: !!selected?.shelved,
      hasSessions,
      retryReady,
      otherNeedsYouCount: otherNeedsYou.length,
    }),
  );

  $effect(() => {
    if (!hasSessions) return;
    nowMs = Date.now(); // refresh on the empty→non-empty flip so the first frame isn't up to 1s stale
    const t = setInterval(() => (nowMs = Date.now()), 1000);
    return () => clearInterval(t);
  });

  // Clear ALL compose + relaunch seed state. Called on every dialog dismissal and
  // after a successful submit so no seed (repo / issue / prompt / model / base branch /
  // relaunch origin + issue) leaks into the next New Task open.
  function resetCompose() {
    composeRepoPath = null;
    composeIssue = null;
    composePrompt = null;
    composeModel = null;
    composeEffort = null;
    composeExecutionEffort = null;
    composeBaseBranch = null;
    relaunchOriginalId = null;
    relaunchIssueNumber = null;
    composeImages = [];
    editHeldId = null;
    composeAgentProvider = null;
    composePlanGate = null;
    composeAutopilot = null;
    composeSandbox = null;
    composeResearch = false;
    composeEpicAuthoring = false;
    composePlain = false;
    composeBootstrap = false;
    composeAutostart = false;
  }

  // NewProject partial-success warning code → message map. A lookup (not a ternary
  // ladder) keeps onNewProjectDone under the function complexity bar; unknown codes
  // fall back to the generic GitHub warning.
  const NEW_PROJECT_WARNINGS: Record<string, () => string> = {
    newproject_failed_gh_missing: m.newproject_failed_gh_missing,
    newproject_failed_gh_auth: m.newproject_failed_gh_auth,
    newproject_failed_gh_exists: m.newproject_failed_gh_exists,
    newproject_failed_remote: m.newproject_failed_remote,
    newproject_failed_timeout: m.newproject_failed_timeout,
  };

  // A repo was just added from the Backlog panel: stay in the browse surface.
  // Refetch the backlog so the new repo appears, then hand BacklogView the path to
  // auto-select. The Backlog overlay stays mounted underneath the (now-closing)
  // modal — the three modals sit at z-index:30, above the overlay's 20 — so there
  // is no remount and the user's place is preserved. Origin is reset so a later
  // New-Task-origin completion isn't misrouted here.
  //
  // Order matters: set backlogSelectPath ONLY AFTER the refreshed payload is
  // assigned. The new repo (zero issues/PRs) isn't in the old payload, so selecting
  // against the stale list would let BacklogView's desktop "drop off-screen
  // selection" effect ($effect at BacklogView.svelte ~223) clear the selection
  // before the fresh payload lands — and the once-per-value select effect wouldn't
  // re-fire. Assigning payload first guarantees the repo is in `visibleProjects`
  // when the select effect runs. On refetch failure we skip selection (no phantom).
  function finishBacklogAdd(path: string) {
    getBacklog()
      .then((p) => {
        backlog = p;
        backlogSelectPath = path;
      })
      .catch(() => {});
    repoAddOrigin = null;
  }

  // "+ Add repo" menu actions from any Backlog repos panel (the overlay AND the
  // inline empty-herd panels). Mark the origin so the shared modal's done handler
  // stays in the browse surface, then open the already-mounted modal.
  function addRepoClone() {
    repoAddOrigin = "backlog";
    showClone = true;
  }
  function addRepoFork() {
    repoAddOrigin = "backlog";
    showFork = true;
  }
  function addRepoNewProject() {
    repoAddOrigin = "backlog";
    showNewProject = true;
  }

  // NewProject.ondone, from either origin (New Task or a Backlog repos panel): "Create & start"
  // starts the project's first session — the composer opens on the new repo with the kickoff seed
  // and submits itself, so the first-task automation confirm is the only stop left. "Adjust before
  // starting" (`customize`) opens the same seeded composer without submitting. A warning (partial
  // success: local ok, GitHub failed) surfaces as a non-blocking info toast either way. Named here
  // (not inline in the AppOverlays mount) so its branching stays out of the route template.
  function onNewProjectDone(
    entry: { path: string; warning?: string },
    kickoff: KickoffChoice,
    idea: string,
    customize: boolean,
  ) {
    showNewProject = false;
    if (entry.warning) {
      toasts.info((NEW_PROJECT_WARNINGS[entry.warning] ?? m.newproject_warning_github)());
    }
    composeRepoPath = entry.path;
    composePrompt = buildKickoffSeed(kickoff, idea);
    // #3112: the bootstrap kickoff opens the composer in the bootstrap kind (P1+P2).
    composeBootstrap = kickoff.kind === "bootstrap";
    composeAutostart = !customize;
    repoAddOrigin = null;
    showBacklog = false;
    showNew = true;
  }

  // Relaunch-elsewhere submit: route to relaunchSession(originalId, overrides) instead of
  // createSession. The server owns issue handling (cross-repo drops it + releases its claim),
  // so we never pass issueRef. Errors THROW so NewTask renders them inline (keeps the dialog
  // open with a Retry); success mirrors onrelaunch's toast semantics.
  async function submitRelaunch(
    id: string,
    input: {
      repoPath: string;
      baseBranch: string;
      prompt: string;
      model: string | null;
      effort: string | null;
      executionEffort?: string | null;
      images: string[];
      attachmentNames?: string[];
      launchUiState?: {
        researchChecked: boolean;
        planGateChecked: boolean;
        autopilotChecked: boolean;
      };
      planGateEnabled: boolean | null;
      autopilotEnabled: boolean | null;
      sandboxProfile?: SandboxProfile;
    },
  ) {
    let result: { session: Session; archived: boolean };
    try {
      result = await relaunchSession(id, relaunchOverrides(input));
    } catch (e) {
      if (e instanceof ApiError && e.code === "in_progress")
        throw new Error(m.relaunch_in_progress(), { cause: e });
      if (e instanceof ApiError && e.code === "issue_unresolved")
        throw new Error(m.relaunch_issue_unresolved(), { cause: e });
      throw e instanceof Error ? e : new Error(m.relaunch_failed(), { cause: e });
    }
    selectNewSession(result.session.id, input.repoPath);
    showNew = false;
    resetCompose();
    if (result.archived) toasts.info(m.relaunch_done({ desig: result.session.desig }));
    else
      // Same assertive 12s failure toast onrelaunch uses (deduped per id).
      toasts.info(m.relaunch_archive_failed(), {
        alert: true,
        key: `relaunch-fail:${id}`,
      });
  }

  // Persist an edited held task: replace its stored input via PATCH, keeping it held.
  // Errors THROW so NewTask renders them inline (dialog stays open with a Retry).
  async function submitEditHeld(
    id: string,
    input: {
      repoPath: string;
      baseBranch: string;
      prompt: string;
      agentProvider?: AgentProvider;
      model: string | null;
      effort: string | null;
      executionEffort?: string | null;
      images: string[];
      attachmentNames?: string[];
      issueRef?: IssueRef;
      launchUiState?: {
        researchChecked: boolean;
        planGateChecked: boolean;
        autopilotChecked: boolean;
      };
      planGateEnabled: boolean | null;
      autopilotEnabled: boolean | null;
      sandboxProfile?: SandboxProfile;
      research: boolean;
    },
  ) {
    await updateHeld(id, input);
    showNew = false;
    resetCompose();
    toasts.info(m.toast_held_edit_saved());
  }

  async function onsubmit(input: {
    repoPath: string;
    baseBranch: string;
    prompt: string;
    agentProvider?: AgentProvider;
    model: string | null;
    effort: string | null;
    executionEffort?: string | null;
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
    spawnId?: string;
    target?: { instanceId: string };
    requirements?: string[];
    dispatchKey?: string;
  }) {
    // The spawn id is TRANSPORT, not task data: it rides a header on create and must never reach
    // a request body. Stripped here, above the branches, because every one of them serializes
    // this object verbatim — and `validateCreate`'s key allowlist (which also guards the held
    // update PATCH) rejects an unknown key outright. Hence also why it isn't a body field to
    // begin with: the create body is what a usage-hold persists as a held task, and a replayed
    // id would address a spawn that is long gone.
    // The dispatch key is transport too: it rides the Idempotency-Key header (#2763).
    const { spawnId, dispatchKey, ...taskInput } = input;
    // Edit-held path persists the new input back onto the still-held task; relaunch-elsewhere
    // branches to submitRelaunch; otherwise the normal New Task create.
    if (editHeldId !== null) return submitEditHeld(editHeldId, taskInput);
    if (relaunchOriginalId !== null) return submitRelaunch(relaunchOriginalId, taskInput);
    // Keyed while machines are connected (#2772): the server may run it elsewhere.
    if (taskInput.target || dispatchKey) return submitPlaced(taskInput, spawnId, dispatchKey);
    // With a spawn id the WS completion frame can settle this before a slow 201 arrives.
    const request = createSession(taskInput, spawnId);
    const r = spawnId
      ? await raceSpawnCompletion(request, spawnId, () => store.spawnProgress)
      : await request;
    if ("held" in r) {
      // Held tasks are queued (visible via the TopBar badge); close the composer like a
      // normal submit so the populated prompt can't be re-clicked into a duplicate hold.
      const memory = "reason" in r && r.reason === "memory";
      toasts.info(memory ? m.toast_task_held_memory() : m.toast_task_held());
      showNew = false;
      resetCompose();
      return;
    }
    selectNewSession(r.id, input.repoPath);
    showNew = false;
    resetCompose();
  }

  /** A task named for a machine (#2763) or placed by the server while machines are connected
   *  (#2772). Started elsewhere, that machine reports no spawn phases here, so this waits for the
   *  answer itself: a hold waits in THAT machine's queue, a task for a machine out of reach waits
   *  here for it (#2775); a started session is shown right away,
   *  before the mirror relays the machine's own frame — and since its repo is that machine's
   *  checkout, the repo filter does not follow it. Started here, it is a local session as ever. */
  async function submitPlaced(
    taskInput: CreateInput,
    spawnId: string | undefined,
    dispatchKey: string | undefined,
  ) {
    // Sent, but no answer (#2774): this Shepherd follows it up, and the herd shows it as "start
    // status unknown" in that machine's group — the dialog has nothing left to do. A network error
    // on the way HERE stays with the dialog's Retry: the task may never have reached this Shepherd.
    // Started here, the WS completion frame can settle it before a slow 201 arrives.
    const request = createSession(taskInput, spawnId, dispatchKey);
    const raced = spawnId
      ? raceSpawnCompletion(request, spawnId, () => store.spawnProgress)
      : request;
    const r = await raced.catch((err: unknown) => {
      if (err instanceof ApiError && err.code === "remote_dispatch_unknown") return null;
      throw err;
    });
    if (r === null) {
      toasts.info(m.toast_dispatch_unknown());
    } else if ("held" in r && r.waiting && r.host) {
      // The machine it is meant for is out of reach (#2775): it waits in that machine's group.
      toasts.info(m.toast_task_waiting_for({ machine: r.host.name }));
    } else if ("held" in r) {
      toasts.info(
        r.host
          ? m.toast_task_held_on({ machine: r.host.name })
          : r.reason === "memory"
            ? m.toast_task_held_memory()
            : m.toast_task_held(),
      );
    } else if ("host" in r && r.host) {
      store.apply({ event: "session:new", data: r });
      selectedId = r.id;
    } else {
      selectNewSession(r.id, taskInput.repoPath);
    }
    showNew = false;
    resetCompose();
  }

  // Relaunch elsewhere: open the New Task composer pre-filled from this session so the
  // operator can pick a different repo / base branch / prompt before submitting. The
  // submit routes through onsubmit's relaunch branch (relaunchOriginalId set).
  // Clean terminal (right-click item on session rows + repo chips): ONE bare-shell session
  // per repo in its MAIN checkout — focus the live one when present, else create. On the 409
  // race (another tab/operator won the singleton) the new row arrives via the session:new
  // push, so a store re-lookup usually resolves it; otherwise surface the coded toast.
  async function openCleanTerminal(repoPath: string) {
    const live = store.sessions.find((s) => s.terminal && s.repoPath === repoPath);
    if (live) {
      selectNewSession(live.id, repoPath);
      return;
    }
    try {
      const r = await createSession(cleanTerminalCreateInput(repoPath));
      if (!("held" in r)) selectNewSession(r.id, repoPath);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const s = store.sessions.find((x) => x.terminal && x.repoPath === repoPath);
        if (s) {
          selectNewSession(s.id, repoPath);
          return;
        }
      }
      const slug = e instanceof ApiError && e.serverAuthored ? e.message : null;
      toasts.info(
        slug === "terminal_unsupported"
          ? m.toast_terminal_unsupported()
          : m.toast_terminal_failed(),
        { alert: true },
      );
    }
  }

  async function onrelaunchElsewhere(id: string) {
    const s = store.sessions.find((x) => x.id === id);
    if (!s) return;
    // Guard a double-invoke while a slow upload-stage is in flight (don't double-seed).
    if (relaunchStaging) return;
    relaunchStaging = true;
    // Stage the original's uploads FIRST and assign the relaunch/compose seed state only
    // AFTER it resolves: a bare New-Task opener (onnew) can fire during this await, and if
    // relaunchOriginalId were already set the composer would mount in a half-set relaunch
    // state (and submit would wrongly archive the original). On failure, seed empty + warn
    // so the operator knows to re-attach (never double-attach).
    let staged: { path: string; name: string }[] = [];
    try {
      staged = (await stageRelaunchImages(id)).map((img) => ({
        path: img.path,
        name: img.nameRecorded && img.name ? img.name : m.tasktip_not_recorded(),
      }));
    } catch {
      toasts.info(m.relaunch_images_carry_failed(), { alert: true });
    } finally {
      relaunchStaging = false;
    }
    // No await past this point: assign all seeds + open synchronously so nothing can
    // interleave a half-set state. NewTask's one-time initialImages seed reads composeImages
    // at mount, so it must be set before showNew flips true.
    composePrompt = s.prompt;
    composeRepoPath = s.repoPath;
    composeBaseBranch = s.baseBranch;
    // null model = "claude default": map to the literal "default" so the composer's
    // model select shows Default and submits null back (preserving the original's model
    // exactly). `?? undefined` would wrongly fall back to the operator default.
    const family = relaunchFamilyModel(s);
    composeModel = family ?? s.model ?? "default";
    if (family) composeAgentProvider = "codex";
    // Mirror the null-model handling: null effort → literal "default" so the picker shows Default
    // and submits it, preserving the original's effort exactly (server keeps it via pickOverride).
    composeEffort = s.effort ?? "default";
    composeExecutionEffort = s.executionEffort ?? "default";
    // Seed the original's submitted sandbox choice (null = it inherited the repo profile).
    composeSandbox = s.launchMetadata?.submittedChoices.sandboxProfile ?? null;
    composeIssue = null;
    relaunchIssueNumber = s.issueNumber;
    relaunchOriginalId = id;
    composeImages = staged;
    showNew = true;
  }

  // Edit a still-held task: open the New Task composer pre-filled from the task's stored
  // input so the operator can change the prompt / repo / settings before it spawns. Submit
  // routes through onsubmit's edit-held branch (editHeldId set). All seeds are assigned
  // synchronously (no await) so a bare onnew can't interleave a half-set edit state. The
  // held task's uploads are already staged paths, so we seed them directly as chips.
  function onEditHeld(task: HeldTask) {
    const input = task.input;
    composePrompt = input.prompt;
    composeRepoPath = input.repoPath;
    composeBaseBranch = input.baseBranch;
    // Mirror relaunch's null-model handling: null = "claude default" → literal "default".
    composeModel = input.model ?? "default";
    composeEffort = input.effort ?? "default";
    composeExecutionEffort = input.executionEffort ?? "default";
    composeImages = (input.images ?? []).map((p, i) => ({
      path: p,
      name: input.attachmentNames?.[i] ?? p.split("/").at(-1) ?? p,
    }));
    // The held input carries an IssueRef (no labels/assignees); pad it to the Issue shape
    // the composer chip expects. The body rides out-of-band, same as a fresh attach.
    composeIssue = input.issueRef
      ? { ...input.issueRef, labels: [], createdAt: 0, assignees: [] }
      : null;
    composeAgentProvider = input.agentProvider ?? null;
    composePlanGate = input.planGateEnabled ?? null;
    composeAutopilot = input.autopilotEnabled ?? null;
    composeSandbox = input.sandboxProfile ?? null;
    composeResearch = input.research ?? false;
    composeEpicAuthoring = input.epicAuthoring ?? false;
    composePlain = input.plain ?? false;
    composeBootstrap = input.bootstrap ?? false;
    editHeldId = task.id;
    showNew = true;
  }

  type PendingDecommission = DecommissionRequest & { name: string };
  let decommissionPr = $state<{
    id: string;
    name: string;
    git: GitState;
    reap?: string[];
  } | null>(null);

  function deferDecommission(
    request: PendingDecommission,
    commit: DecommissionCommit = createDecommissionCommit(request, {
      closePr,
      // The decommission dialog IS this merge's confirmation, so it carries the operator's
      // confirmed revision + responsibility through to the gated endpoint (#2299).
      mergePr: (id, confirm) => mergePr(id, { deleteBranch: true, confirm }),
      archiveSession,
    }),
  ) {
    // Removing the worktree is irreversible, so we DEFER it: focus leaves the
    // doomed session immediately, but archiveSession only fires when the undo
    // window expires. UNDO restores focus and the server is never called.
    const { id, name } = request;
    if (selectedId === id) selectedId = store.sessions.find((s) => s.id !== id)?.id ?? null;
    toasts.undo(m.toast_decommissioned({ name }), {
      undoLabel: m.common_undo(),
      key: id,
      onUndo: () => {
        // restore focus only if the row is still around (it never left the store)
        if (store.sessions.some((s) => s.id === id) || remoteSession(id)) selectedId = id;
      },
      onCommit: async () => {
        // server stops the agent, removes the worktree, emits session:archived
        // (store drops the row); a failure surfaces with a Retry that re-defers
        // the same decommission, so the row never dead-ends. The row stays dimmed while the
        // commit runs; the store clears the mark when session:archived drops it.
        markDecommissioning(id);
        try {
          await commit.run();
        } catch (err) {
          clearDecommissioning(id);
          // A refused merge confirmation (#2299) must NOT be retried as-is: the payload is bound
          // to a responsibility or revision the server has already rejected, so replaying it
          // 409s forever and the session could never be decommissioned at all. Re-open the PR
          // decision instead, so the operator answers the state the server actually reports.
          if (isMergeConfirmRefusal(err) && reopenPrDecommission(request, err)) return;
          // Say WHY and what to do. Retry (and with it persistence) only when replaying this
          // commit can succeed; a dead end is a plain 12s failure (docs/toast-inventory.md).
          const failure = describeDecommissionFailure(err, commit.step);
          toasts.info(m.toast_decommission_failed({ name }), {
            sticky: failure.retryable,
            alert: true,
            key: `decommission-fail:${id}`,
            detail: failure.detail,
            action: failure.retryable
              ? { label: m.common_retry(), run: () => deferDecommission(request, commit) }
              : undefined,
          });
        }
      },
    });
  }

  /** Re-open the decommission PR dialog after the server refused the merge confirmation, with the
   *  responsibility the REFUSAL reported rather than the cached one — re-opening against the same
   *  cached state would rebuild the same payload and earn the same refusal forever. Returns false
   *  when the session or its PR is gone, so the caller falls back to the ordinary failure toast. */
  function reopenPrDecommission(request: PendingDecommission, err: unknown): boolean {
    const cached = store.git[request.id];
    if (!store.sessions.some((s) => s.id === request.id) || cached?.state !== "open") return false;
    const fresh = mergeRefusalResponsibility(err);
    toasts.info(m.toast_decommission_merge_refused({ name: request.name }), {
      alert: true,
      key: `decommission-fail:${request.id}`,
    });
    decommissionPr = {
      id: request.id,
      name: request.name,
      git: fresh ? { ...cached, mergeGate: fresh } : cached,
      reap: request.reap,
    };
    return true;
  }

  function onarchive(id: string, reap?: string[]) {
    // A session on a connected machine (#2765) has no git state here, so it archives as "keep".
    const name = (store.sessions.find((s) => s.id === id) ?? remoteSession(id))?.name ?? id;
    const git = store.git[id];
    if (git?.state === "open") {
      decommissionPr = { id, name, git, reap };
      return;
    }
    deferDecommission({ id, name, reap, action: "keep" });
  }

  function finishPrDecommission(action: DecommissionPrAction) {
    const pending = decommissionPr;
    decommissionPr = null;
    if (!pending) return;
    // The dialog only offers "merge" on an open PR, so the context resolves; a null here means
    // the PR moved under the dialog and the server's own gate refuses it.
    const ctx = action === "merge" ? mergeConfirmFromGit(pending.git) : null;
    deferDecommission({
      id: pending.id,
      name: pending.name,
      reap: pending.reap,
      action,
      ...(ctx ? { mergeConfirm: mergeConfirmPayload(ctx) } : {}),
    });
  }

  // ⌘K Shelve / Unshelve — same request as the card-menu item; live state returns over WS.
  async function commandToggleShelve(s: Session) {
    const next = !s.shelved;
    try {
      await setShelved(s.id, next);
    } catch {
      toasts.info(
        next
          ? m.cardmenu_shelve_failed({ name: s.name })
          : m.cardmenu_unshelve_failed({ name: s.name }),
        { alert: true, key: `session-shelve:${s.id}` },
      );
    }
  }

  // ⌘K Decommission runs the SAME leftover probe as Viewport's decommission button: still-running
  // subprocesses (dev servers, `tailscale serve`) would otherwise be silently orphaned by a verb
  // that reads identical to the on-screen one. Empty probe (or a failed one — a probe error must
  // never block the close) falls straight through to the deferred archive; anything found pops
  // LeftoverDialog so the operator can pick what to reap, exactly as the button does.
  let decomLeftovers = $state<Leftover[]>([]);
  let decomLeftoverTarget = $state<string | null>(null);

  async function commandDecommission(id: string) {
    const { leftovers: found, probesUnavailable } = await getLeftovers(id).catch(() => ({
      leftovers: [] as Leftover[],
      probesUnavailable: false,
    }));
    // Same caution as Viewport's button (#1923): an empty list from a host that can't detect
    // means "unknown", and the empty-list exit below never mounts a dialog to say so in.
    if (probesUnavailable) {
      toasts.info(m.toast_decom_probes_unavailable(), {
        alert: true,
        key: `decom-no-detection-${id}`,
      });
    }
    if (found.length === 0) {
      onarchive(id);
      return;
    }
    decomLeftoverTarget = id;
    decomLeftovers = found;
  }

  function finishCommandDecommission(reap?: string[]) {
    const target = decomLeftoverTarget;
    decomLeftovers = [];
    decomLeftoverTarget = null;
    if (target) onarchive(target, reap);
  }

  // Relaunch a task: spawn a fresh replacement carrying the original's prompt +
  // current settings, then decommission the original. No manual list mutation — the
  // store adds the new card on session:new and drops the old one on session:archived;
  // the handler only awaits the API and toasts. The two-step arm lives in CardMenu, so
  // by the time this fires the operator has already confirmed (no undo window — relaunch
  // is irreversible and an undo would have to also kill the fresh replacement).
  async function onrelaunch(id: string, overrides?: RelaunchOverrides) {
    const fail = (text: string) =>
      // Assertive + deduped per id under a relaunch-fail namespace: the failure lingers
      // 12s (longer than the transient 4s success info), and repeated failures to one
      // card collapse into a single toast rather than stacking.
      toasts.info(text, { alert: true, key: `relaunch-fail:${id}` });
    try {
      const { session, archived } = await relaunchSession(id, overrides);
      if (archived) toasts.info(m.relaunch_done({ desig: session.desig }));
      else fail(m.relaunch_archive_failed());
    } catch (e) {
      if (e instanceof ApiError && e.code === "in_progress") fail(m.relaunch_in_progress());
      else if (e instanceof ApiError && e.code === "issue_unresolved")
        fail(m.relaunch_issue_unresolved());
      else fail(m.relaunch_failed());
    }
  }

  // ── Comparison experiments ───────────────────────────────────────────────────
  // A card's "Start as variant…" / "Continue with…" menu item and an experiment group's
  // "Compare" button all open the SAME anchored provider/model picker; the chosen pair drives
  // the matching API call. Variants/comparison spawns appear live via session:new; the original
  // joins the group live via session:experiment.
  let picker = $state<ExperimentPickerState | null>(null);
  const pickerProvider = $derived<AgentProvider>(settings?.defaultAgentProvider ?? "claude");
  function onvariant(id: string, anchor: { x: number; y: number }) {
    picker = { mode: "variant", id, x: anchor.x, y: anchor.y };
  }
  function onreplace(id: string, anchor: { x: number; y: number }) {
    // Continue with… can move a session with a work branch of its own to another machine: it needs
    // the session's machine and project (forge slug) to offer where it could go.
    const remote = store.remoteSessions.find((s) => s.id === id);
    const session = remote ?? store.sessions.find((s) => s.id === id);
    const project = remote
      ? remote.remoteSlug
      : repos.entries.find((r) => r.path === session?.repoPath)?.remoteSlug;
    const movable = !!session?.isolated && !!session.branch;
    picker = {
      mode: "replace",
      id,
      x: anchor.x,
      y: anchor.y,
      host: remote?.host,
      project: movable ? project : undefined,
    };
  }
  function oncompare(experimentId: string, anchor: { x: number; y: number }) {
    picker = { mode: "compare", experimentId, x: anchor.x, y: anchor.y };
  }
  // Restore an archived session from the Done lens: re-creates the worktree on its
  // surviving branch (a new one if it merged and is gone) and resumes the conversation (recovers
  // committed work only).
  // The two-step arm lives in DoneRecapPanel, so by the time this fires the operator
  // has already confirmed. The live Herd row arrives via session:new — no manual
  // store mutation needed beyond dropping the row from the Done list on success; it is added here
  // too, so a caller can jump to the session without waiting for that push. Null = it failed, and
  // the toast said why.
  async function bringBack(id: string): Promise<Session | null> {
    const fail = (text: string) => toasts.info(text, { alert: true, key: `restore-fail:${id}` });
    try {
      const s = await restoreSession(id);
      doneSessions.remove(id);
      store.addSession(s);
      toasts.info(m.restore_done({ desig: s.desig }));
      return s;
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.code === "cannot_restore") fail(m.restore_cannot());
        else if (e.code === "branch_gone") fail(m.restore_branch_gone());
        else if (e.code === "branch_in_use") fail(m.restore_branch_in_use());
        else if (e.code === "not_archived") fail(m.restore_not_archived());
        else if (e.code === "codex-standard-sandboxed") fail(m.codex_speed_sandboxed());
        else if (e.code === "codex-standard-unavailable") fail(m.codex_speed_standard_refused());
        else if (e.code === "in_progress") fail(m.restore_in_progress());
        else fail(m.restore_failed());
      } else {
        fail(m.restore_failed());
      }
      return null;
    }
  }
  function onBringBack(id: string) {
    void bringBack(id);
  }

  // Fleet-wide emergency stop. Interrupting every working agent is consequential, so
  // the guard against an accidental tap is the TopBar's two-step arm→confirm gesture
  // (first activation arms the red "Halt N?" pill, a second commits) — by the time
  // onhalt fires here the operator has already confirmed, so we POST straight away.
  // An interim "Halting N…" toast gives immediate feedback; the "Halted N" confirm
  // rides in on the `halt:done` WS event (all connected clients). All three toasts
  // share the 'halt-done' key so each supersedes the last in place (interim →
  // Halted N on success, or interim → Retry on failure) rather than stacking.
  function haltHerd() {
    // Raw status by design (NOT displayStatus): the server's haltAll only reaches
    // agents herdr itself reports working — a working-while-blocked session is
    // latched "blocked" there, so counting it would overstate the e-stop's reach.
    const count = store.sessions.filter((s) => s.status === "running").length;
    if (count === 0) return; // nothing to halt; the control is hidden in this state anyway
    toasts.info(m.halt_confirm({ count }), { key: "halt-done" });
    apiHalt().catch(() => {
      toasts.info(m.halt_failed(), {
        alert: true,
        sticky: true, // stay until the operator retries/closes — a failed fleet-halt must not vanish
        key: "halt-done",
        action: { label: m.common_retry(), run: () => haltHerd() },
      });
    });
  }

  // Plugin gear items: one entry per plugin that published a gearItem.
  // Verbatim plugin-authored data — never run through i18n.
  // `hint` = the plugin's display name (verbatim, never i18n) — the gear menu shows it
  // right-aligned when it differs from the gear-item label (e.g. "Voice input" · "Whisper").
  const pluginGearItems = $derived(
    store.plugins
      .filter((p) => p.gearItem)
      .map((p) => ({ id: p.id, label: p.gearItem!.label, icon: p.gearItem!.icon, hint: p.name })),
  );

  async function handlePluginGearItem(id: string) {
    const item = store.plugins.find((p) => p.id === id)?.gearItem;
    if (!item) return;
    const a = item.action;
    if (a.kind === "url") {
      const url = firstSafeHttpUrl(a.href);
      if (url) window.open(url, "_blank", "noopener,noreferrer");
    } else if (a.kind === "panel") {
      focusPluginId = id;
      settingsTab = "plugins";
      settingsDeepLink = true;
      showSettings = true;
    } else {
      // route
      try {
        const text = await invokePluginRoute(id, a.method, a.path);
        toasts.info(text.length > 0 ? text : m.plugin_gear_action_done());
      } catch {
        toasts.info(m.plugin_gear_action_failed(), {
          alert: true,
          key: `plugin-gear:${id}`,
        });
      }
    }
  }

  // A session mirrored from a connected machine (#2762), by id.
  function remoteSession(id: string): Session | undefined {
    return store.remoteSessions.find((s) => s.id === id);
  }
  // A session's current row, here or mirrored from a connected machine.
  function sessionRow(id: string): Session | undefined {
    return store.sessions.find((s) => s.id === id) ?? remoteSession(id);
  }

  // Open the "clear all merged" confirm modal. The server is the source of truth
  // for which sessions are merged (same prCache the list partitions on) and for the
  // leftover count, so we ask it rather than trust the local snapshot.
  async function onclearmerged() {
    try {
      const { ids, leftoversById, localProbesUnavailable, machines } = await getMergedClearable();
      // The ids include the merged sessions of the connected machines that answered (#2765);
      // one that did not is named, since its merged sessions are missing from the list.
      const unchecked = (machines ?? [])
        .filter((machine) => !machine.ok)
        .map((machine) => machine.name);
      if (unchecked.length > 0) {
        toasts.info(m.toast_clear_merged_unchecked({ machines: unchecked.join(", ") }), {
          key: "clear-merged-unchecked",
        });
      }
      // store.sessions mirrors every active session (store.remoteSessions every mirrored
      // one), so each merged id resolves to a row here — `targets` matches the server's
      // `ids`. (Were a merged id somehow absent, we'd list and clear only the rows we can show.)
      const targets = ids
        .map((id) => store.sessions.find((s) => s.id === id) ?? remoteSession(id))
        .filter((s): s is Session => s != null);
      if (targets.length === 0) return; // nothing merged (or already cleared) → no modal
      clearMergedLeftovers = leftoversById;
      clearMergedProbes = {
        here: localProbesUnavailable === true,
        machines: new Set(
          (machines ?? [])
            .filter((machine) => machine.probesUnavailable)
            .map((machine) => machine.instanceId),
        ),
      };
      clearMergedIds = targets.map((s) => s.id);
    } catch {
      toasts.info(m.toast_clear_merged_failed());
    }
  }

  // Archive the given merged sessions. The server stops each agent, removes its
  // worktree, deletes the merged branch, and emits session:archived so the rows drop
  // from the store. Shared by the confirm and its Retry so a successful retry shows
  // the same success toast and focus-move as the first attempt. Focus only moves
  // off the cleared rows on success — a transient failure leaves selection put,
  // since nothing was actually cleared.
  async function runClearMerged(requested: string[], scope: ReadonlySet<string> | null) {
    // A default (scoped) batch is re-checked on the current rows right before each request, Retry
    // included: a session whose reported repository changed since no longer belongs in it.
    const ids = scope
      ? scopedClearIds(requested, scope, sessionRow, repos.entries, repoResolve)
      : requested;
    if (ids.length === 0) return;
    try {
      const result = await clearMerged(ids);
      const { count, failedMachines, retryIds } = summarizeClearMerged(result);
      const gone = new Set(result.cleared);
      if (selectedId && gone.has(selectedId)) {
        selectedId = store.sessions.find((s) => !gone.has(s.id))?.id ?? null;
      }
      if (failedMachines.length === 0) {
        toasts.info(m.toast_cleared_merged({ count }));
        return;
      }
      // A machine that gave no usable answer (#2765): a partial result, never a claimed success.
      // Retry re-sends only what went to those machines.
      toasts.info(m.toast_cleared_merged_partial({ count, machines: failedMachines.join(", ") }), {
        sticky: true,
        alert: true,
        key: "clear-merged-fail",
        action:
          retryIds.length > 0
            ? { label: m.common_retry(), run: () => void runClearMerged(retryIds, scope) }
            : undefined,
      });
    } catch {
      toasts.info(m.toast_clear_merged_failed(), {
        sticky: true,
        alert: true,
        key: "clear-merged-fail",
        action: { label: m.common_retry(), run: () => void runClearMerged(ids, scope) },
      });
    }
  }

  // Dismiss a completed epic from the integrated-epics band. Optimistic remove, then
  // reconcile against the CURRENT state on API error — re-insert only the removed
  // entry if it isn't already present, never clobber the whole array. Restoring a
  // captured snapshot wholesale would drop a completed epic that arrived via an
  // `epic:completed` WS event during the in-flight request. A successful dismiss
  // also fires an `epic:completed-cleared` WS event that removes it again —
  // idempotent, harmless.
  async function onDismissEpic(repoPath: string, parent: number) {
    const match = (e: CompletedEpic) => e.repoPath === repoPath && e.parentIssueNumber === parent;
    const removed = store.completedEpics.find(match);
    store.completedEpics = store.completedEpics.filter((e) => !match(e)); // optimistic
    try {
      await dismissCompletedEpic(repoPath, parent);
    } catch {
      if (removed && !store.completedEpics.some(match)) {
        // reconcile vs CURRENT state — don't clobber WS arrivals
        store.completedEpics = [removed, ...store.completedEpics];
      }
      toasts.info(m.integrated_epics_dismiss_failed(), {
        alert: true,
        key: `epic-dismiss-fail:${repoPath}#${parent}`,
      });
    }
  }

  // Acknowledge a completed epic's landing-PR migrations (#645). Like onDismissEpic, the server
  // ack also dismisses the row, so optimistically remove it; on failure, restore + toast.
  async function onAckEpicMigrations(repoPath: string, parent: number) {
    const match = (e: CompletedEpic) => e.repoPath === repoPath && e.parentIssueNumber === parent;
    const removed = store.completedEpics.find(match);
    store.completedEpics = store.completedEpics.filter((e) => !match(e)); // optimistic
    try {
      await ackEpicMigrations(repoPath, parent);
    } catch {
      if (removed && !store.completedEpics.some(match)) {
        store.completedEpics = [removed, ...store.completedEpics];
      }
      toasts.info(m.integrated_epics_ack_migrations_failed(), {
        alert: true,
        key: `epic-ack-migrations-fail:${repoPath}#${parent}`,
      });
    }
  }

  // #3838: confirm a succeeded epic's completion. Not optimistic: the row stays (busy) until the
  // server records the confirmation, then leaves the band — the epic:completed-cleared frame would
  // take it out too. False tells the row to show its own retry hint.
  async function onAcknowledgeEpic(repoPath: string, parent: number): Promise<boolean> {
    try {
      await acknowledgeCompletedEpic(repoPath, parent);
    } catch {
      return false;
    }
    store.completedEpics = store.completedEpics.filter(
      (e) => e.repoPath !== repoPath || e.parentIssueNumber !== parent,
    );
    toasts.info(m.succeeded_epics_acked_toast({ number: parent }), {
      key: `epic-acked:${repoPath}#${parent}`,
    });
    return true;
  }

  // Acknowledge a session's manual operator steps (#1060), clearing its auto-merge gate. The
  // server emits session:manual-steps with the fresh ackedAt on success, so the chip/CTA clear
  // live via the WS handler — no optimistic mutation needed. On failure, a 12s, tone-
  // namespaced keyed alert so a flapping failure can't stack.
  async function onAckManualSteps(id: string) {
    try {
      await ackManualSteps(id);
    } catch {
      toasts.info(m.unitrow_ack_manual_steps_failed(), {
        alert: true,
        key: `ack-manual-steps-fail:${id}`,
      });
    }
  }

  // Lens the chip was tapped from: phone swipe-back from Owed returns there (chip entry only).
  let owedReturnFilter = $state<HerdFilter | null>(null);

  // Manual-steps chip -> Owed lens (#1275): switch lenses and snapshot the session's steps so the
  // panel can scroll-to + highlight the live card, or fall back to a read-only frozen card when no
  // live outstanding record exists (pre-merge, cleared, dismissed, or load-failed).
  function onShowOwed(id: string) {
    if (herdFilter !== "owed") owedReturnFilter = herdFilter;
    const s = store.sessions.find((x) => x.id === id);
    if (s) {
      owedFocusSnapshot = {
        sessionId: id,
        desig: s.desig,
        repoPath: s.repoPath,
        prNumber: store.git[id]?.number ?? null,
        prUrl: store.git[id]?.url,
        steps: s.manualSteps,
        merged: store.git[id]?.state === "merged",
      };
      owedFocusId = id;
      owedFocusNonce += 1; // bump so re-clicking the same session re-fires
    }
    herdFilter = "owed";
    // Force an on-demand refresh so a click on the chip never shows a client-stale
    // frozen set (#1478) — the loaded-guarded loads above only fire once.
    void postMergeStepsStore.load();
  }

  function owedAlert(text: string, id: string) {
    toasts.info(text, { alert: true, key: `owed-action:${id}` });
  }
  async function openOwedInDone(rec: PostMergeSteps) {
    // Before the lens opens: it drops a selection that is not in its list.
    await doneSessions.load();
    if (!doneSessions.sessions.some((s) => s.id === rec.sessionId)) {
      owedAlert(m.owed_open_done_failed({ desig: rec.desig }), rec.sessionId);
      return;
    }
    showDoneSession(rec.sessionId);
    await tick();
    rowEl(rec.sessionId)?.scrollIntoView({ block: "nearest" });
  }
  async function onOwedNewTask(rec: PostMergeSteps) {
    try {
      composePrompt = await getOwedPrompt(rec.sessionId);
    } catch {
      owedAlert(m.owed_new_task_failed(), rec.sessionId);
      return;
    }
    composeRepoPath = rec.repoPath;
    composeIssue = null;
    // Autopilot would answer the agent's go-ahead question before a risky step.
    composeAutopilot = false;
    showNew = true;
  }
  // The server turns the session's autopilot off before it sends the steps.
  async function onOwedHandOff(rec: PostMergeSteps) {
    const id = rec.sessionId;
    if (!owedActions.liveIds.has(id) && !(await bringBack(id))) return onOwedNewTask(rec);
    try {
      await handOffOwedSteps(id);
    } catch {
      owedAlert(m.owed_handoff_failed({ desig: rec.desig }), id);
    }
    jumpToSession(id);
  }
  const owedActions = $derived<OwedActions>({
    liveIds: new Set(store.sessions.map((s) => s.id)),
    openSession: jumpToSession,
    openInDone: openOwedInDone,
    handOff: onOwedHandOff,
    newTask: onOwedNewTask,
  });

  function onOwedBack() {
    if (owedReturnFilter) herdFilter = owedReturnFilter;
  }

  // Reports the panel's resolution of a focus click (live scroll+flash, frozen fallback, or a
  // still-loading wait that later resolved) so a later remount of the panel (lens toggled away and
  // back) can tell an already-handled click from a fresh one.
  function onOwedFocusResolved(nonce: number) {
    owedFocusHandledNonce = nonce;
  }

  // Clear focus on leaving the Owed lens so a later return via the lens strip doesn't resurrect a
  // stale frozen/highlight target. Nonces are left alone — a future click bumps owedFocusNonce past
  // owedFocusHandledNonce regardless.
  $effect(() => {
    if (herdFilter !== "owed") {
      owedFocusId = null;
      owedFocusSnapshot = null;
      owedReturnFilter = null;
    }
  });

  // Merge the landing PR for a completed epic (#1039). Server emits epic:completed on success
  // (landingState:"merged") so the band updates live — no optimistic mutation needed here. The
  // reseed is awaited so the card's in-flight state hands straight over to "Merged" even if the
  // WS event lags.
  async function onLandEpic(repoPath: string, parent: number) {
    try {
      await landEpic(repoPath, parent);
      await getCompletedEpics()
        .then((l) => store.seedCompletedEpics(l))
        .catch(() => {});
    } catch (err) {
      const msg =
        err instanceof Error && err.message ? err.message : m.integrated_epics_land_failed();
      toasts.info(msg, {
        alert: true,
        key: `epic-land-fail:${repoPath}#${parent}`,
      });
    }
  }

  // #1841: dispatch a conflict-rework agent for a conflicting epic landing PR. Success needs no
  // toast — the server pushes the new landingRepairing gate (epic:landing-gate) before answering,
  // and the re-seed backs it up; the card shows the auto-repairing chip. Failure copy is keyed off
  // the server's stable `reason`.
  async function onResolveEpicConflicts(repoPath: string, parent: number) {
    try {
      await resolveLandingConflicts(repoPath, parent);
      getCompletedEpics()
        .then((l) => store.seedCompletedEpics(l))
        .catch(() => {});
    } catch (err) {
      const reason = err instanceof ApiError ? err.code : undefined;
      const msg =
        reason === "repairing"
          ? m.integrated_epics_resolve_conflicts_repairing()
          : reason === "not-conflicting"
            ? m.integrated_epics_resolve_conflicts_not_conflicting()
            : m.integrated_epics_resolve_conflicts_failed();
      toasts.info(msg, { alert: true, key: `epic-resolve-fail:${repoPath}#${parent}` });
    }
  }

  // #2872: dispatch a CI-repair agent for a red epic landing PR. Either way re-seed — the server
  // also pushes the new landingRepairing / stage fields as epic:landing-gate on success; the GET
  // covers a missed frame. Failure is shown inline on the card (false).
  async function onRepairEpicCi(repoPath: string, parent: number): Promise<boolean> {
    const reseed = () =>
      getCompletedEpics()
        .then((l) => store.seedCompletedEpics(l))
        .catch(() => {});
    try {
      await repairLandingCi(repoPath, parent);
      reseed();
      return true;
    } catch {
      reseed();
      return false;
    }
  }

  // Confirmed with the ids the operator chose (the filtered repos, or every repo): clear
  // the dialog state (before the await, so it can't double-submit), then run the bulk archive.
  function confirmClearMerged(ids: string[], scope: ReadonlySet<string> | null) {
    clearMergedIds = null;
    void runClearMerged(ids, scope);
  }

  // Confirmed: capture the launch closure, clear the dialog state BEFORE awaiting
  // (so it can't double-fire), then run the original launch.
  function confirmTrain() {
    const run = pendingTrain?.run;
    pendingTrain = null;
    if (run) void run();
  }

  // The deploy runs detached: it builds, restarts the server, and only then —
  // after the new process answers a health check — writes its success marker.
  // So a readable `done` GUARANTEES the new build is already live. We poll the
  // captured log to drive the modal (live progress + failures) and, on `done`,
  // reload immediately rather than waiting for the update:status broadcast,
  // which the server only re-emits every 5 min (and a phone's WS often misses
  // on reconnect) — that lag is why the modal used to sit frozen until a manual
  // app restart.
  function watchDeploy() {
    if (deployPollTimer) clearTimeout(deployPollTimer);
    let lastReachable = Date.now(); // last time the server answered the log poll
    const tick = async () => {
      try {
        const st = await getUpdateLog();
        lastReachable = Date.now();
        deploy = st; // feed the modal the live, tailing log
        if (st.phase === "done") {
          // new server is up and healthy → pull the freshly built UI assets
          location.reload();
          return;
        }
        if (st.phase === "failed") {
          store.updating = false; // unstick the spinner so the user can read + retry
          return;
        }
      } catch {
        // server is briefly unreachable mid-restart — expected, keep polling.
        // But if it stays unreachable far longer than a restart should take,
        // stop guessing and tell the user, so the modal can't wedge forever.
        if (Date.now() - lastReachable > 3 * 60_000) {
          deploy = { phase: "failed", exitCode: null, log: m.updatemodal_unreachable() };
          store.updating = false;
          return;
        }
      }
      deployPollTimer = setTimeout(tick, 1500);
    };
    deployPollTimer = setTimeout(tick, 1500);
  }

  function onUpdateConfirm() {
    deploy = null;
    store.beginUpdate();
    watchDeploy();
  }

  function closeUpdate() {
    showUpdate = false;
    deploy = null;
    if (deployPollTimer) clearTimeout(deployPollTimer);
  }
</script>

<svelte:window onkeydown={onShortcut} />

<!-- One guarded rail, rendered from two places (top chrome on a mouse desktop, sidebar column on
     touch-wide) so the page template carries a single branch for it. -->
{#snippet repoRail(show: boolean)}
  {#if show}
    <RepoSwitcher
      onnotice={(d) => (drainNotice = d)}
      chips={repoChips}
      {repoFilter}
      {pinnedRepo}
      mobile={mobile.current}
      onrepofilter={applyRepoFilter}
      onpinrepo={setPinnedRepo}
      oncleanterminal={openCleanTerminal}
      onrepoassistant={repoAssistantItem}
      {resolveProjectChip}
      {assistantRepos}
      {noPrCiRepos}
    />
  {/if}
{/snippet}

<!-- The Operator Assistant dock (#1446): the desktop grid's third track, or a phone's assistant
     screen — every assistant stacked, one open. One definition so the two homes can't drift. -->
{#snippet assistantPanel()}
  <OperatorAssistantDock
    entries={assistantDockEntries}
    open={assistantScope}
    mobile={mobile.current}
    lifecycle={assistantLifecycle}
    addable={repoAssistantItem !== undefined}
    workingBlocked={store.workingBlocked}
    backgroundBusy={store.backgroundBusy}
    onopen={openAssistantScope}
    onstart={openRepoAssistant}
    onclose={() => closeAssistant()}
  >
    {#snippet panel(entry, switcher)}
      {const repo = $derived(entry.repo)}
      <OperatorAssistantPanel
        bind:this={assistantPanelRef}
        {repo}
        stacked
        {switcher}
        session={entry.session}
        block={assistantBlock(entry.session)}
        ask={assistantAsk(entry.session)}
        actionRequest={assistantActionRequest(entry.session)}
        available={store.assistantAvailable}
        reason={store.assistantUnavailableReason}
        pending={assistantLifecycle.pendingFor(repo)}
        failed={assistantLifecycle.failedFor(repo)}
        mobile={mobile.current}
        touch={touch.current}
        connected={store.connected}
        attended={store.attended}
        terminalOwners={store.terminalOwners}
        workingBlocked={store.workingBlocked}
        backgroundBusy={store.backgroundBusy}
        herd={store.sessions}
        typeRequest={assistantPrefillFor(repo)}
        viewReport={scopeViewReport(assistantViewReport, repo, store.sessions)}
        ontyped={(t) => {
          if (assistantTypeRequest?.tick === t) assistantTypeRequest = null;
        }}
        onnavigate={jumpToSession}
        consumeAutoFocusTerm={consumeAssistantFocus}
        onretry={() => void assistantLifecycle.retry(repo)}
        onresume={() => assistantLifecycle.ensure(repo)}
        onreset={() => resetAssistant(repo)}
        onend={assistantEndFor(repo)}
        onclose={() => closeAssistant()}
        ondiagnose={openDiagnose}
        {...assistantRuntimeProps(entry.session)}
        permissions={store.assistantPermissions}
        onpermissions={openAssistantSettings}
      />
    {/snippet}
  </OperatorAssistantDock>
{/snippet}

<div
  class={[
    "shell",
    {
      offline: store.unreachable,
      mobile: mobile.current,
      "touch-wide": canCollapse,
      list: mobileActionBarPresent,
    },
  ]}
  {@attach fromAction(pullToCommand, () => pullOptions)}
>
  <!-- a11y: a single top-level heading for the app shell, visually hidden via the
       scoped .sr-only rule below (no layout change), gives screen-reader users an
       h1 to orient by. Always present, even on the phone terminal screen where the
       chrome is hidden. -->
  <h1 class="sr-only">{m.app_shell_heading()}</h1>
  <!-- a11y: the ambient tab signal (title/favicon/App Badge) is invisible to screen
       readers and title changes aren't reliably announced, so mirror every count
       change into a polite live region (#1327). -->
  <div class="sr-only" role="status" aria-live="polite">{tabSignal.announcement}</div>
  <!-- On a phone in the terminal-focus screen the top bar is subsumed by the
       viewport's merged header (repo · session + back + status tint), so it's
       hidden there; settings + global chrome stay on the herd overview. -->
  {#if showChrome}
    <header class={["chrome", { "chrome-hidden": chromeHidden }]}>
      <TopBar
        sessions={store.sessions}
        {nowMs}
        connected={store.connected}
        offline={store.offline}
        unreachable={store.unreachable}
        mobile={mobile.current}
        touch={touch.current}
        limits={store.usageLimits}
        heavySlot={store.heavySlot}
        slotMachines={machines.list}
        remoteSessions={store.remoteSessions}
        git={store.git}
        onheavyslotrelease={releaseSlot}
        onhostpanel={() => (showHostPanel = true)}
        onsettings={() => {
          settingsTab = "workspace";
          settingsDeepLink = false;
          showSettings = true;
        }}
        ondonelens={mobile.current ? () => openLensFromMenu("done") : undefined}
        onowedlens={mobile.current ? () => openLensFromMenu("owed") : undefined}
        onusage={() => (showUsage = true)}
        onhalt={haltHerd}
        update={store.update}
        machineUpdates={store.machineUpdates}
        onupdate={() => (showUpdate = true)}
        herdrUpdate={store.herdrUpdate}
        onherdrupdate={() => (showHerdrUpdate = true)}
        codexUpdate={store.codexUpdate}
        oncodexupdate={openCodexUpdate}
        whatsNew={whatsNewDotOn}
        onwhatsnew={() => (showWhatsNew = true)}
        {statusFilter}
        onstatusfilter={(s) => (statusFilter = s)}
        {originFilter}
        originCounts={herdOriginCounts}
        originOffered={originFilterOffered(herdFilter, originFilter, herdOriginCounts)}
        onoriginfilter={(o) => (originFilter = o)}
        workingBlocked={store.workingBlocked}
        backgroundBusy={store.backgroundBusy}
        operatorRequests={store.operatorRequestIds}
        diagnostics={store.diagnostics}
        diagnosticsOverall={store.diagnosticsOverall}
        ondiagnose={openDiagnose}
        heldCount={store.heldCount}
        drain={store.drain}
        onedithheld={onEditHeld}
        pluginItems={pluginGearItems}
        onpluginitem={handlePluginGearItem}
        oncommandbar={() => (showCommandBar = true)}
        onherdflow={openHerdFlow}
        onmanageplugins={() => {
          settingsTab = "plugins";
          settingsDeepLink = true;
          showSettings = true;
        }}
        settingsChordAllowed={() => !anyOverlayOpen()}
        assistant={store.assistant}
        assistants={store.assistants}
        {assistantOpen}
        onassistant={toggleAssistant}
        autoMerge={store.autoMerge}
        onselectsession={jumpToSession}
        bind:menuOpen={phoneMenuOpen}
      />
      <!-- The repo rail is mouse-desktop chrome only. On a phone it cost 48px of the screen's
           top edge for three 10px labels and put a filter out of thumb reach; it now lives in the
           REPOS sheet, one tap from the bottom bar (D14, docs/design/mobile-herd). Touch-wide
           renders it in the sidebar column instead (see .herd-col). -->
      {@render repoRail(railInChrome)}
      {#if !mobile.current}
        <!-- A phone folds the merge train into the TopBar status line + Menu sheet (variant E). -->
        <QueueStrip autoMerge={store.autoMerge} onselect={jumpToSession} />
      {/if}
      {#if hostSheetSlot}
        <HostPopover
          variant="sheet"
          heavySlot={hostSheetSlot}
          sessions={store.sessions}
          {nowMs}
          onrelease={releaseSlot}
          onsettings={() => {
            showHostPanel = false;
            settingsTab = "workspace";
            settingsDeepLink = false;
            showSettings = true;
          }}
          onClose={() => (showHostPanel = false)}
        />
      {/if}
    </header>
  {/if}

  <main id="main-content" class="main-region">
    {#if store.strandedCount > 0}
      <!-- Herd-level "revive all" affordance for a daemon-restart mass-strand (#1630): a persistent,
           always-visible entry point (complements the sticky toast, which can be dismissed). -->
      <div class="stranded-banner" role="status">
        <span class="stranded-banner__text">
          {m.toast_sessions_stranded({ count: store.strandedCount })}
        </span>
        <button
          type="button"
          class="stranded-banner__btn"
          title={m.herd_revive_all_title()}
          onclick={() => void store.reviveAllStranded()}
        >
          {m.herd_revive_all()}
        </button>
      </div>
    {/if}
    {#if mobile.current}
      <!-- This list branch is the sole place the mobile ActionBar renders; its
           presence is mirrored by `mobileActionBarPresent` above (feeds Toasts).
           Keep the two in sync. -->
      {#if mobileScreen === "list"}
        <div class="col">
          <Herd
            {hasChildSession}
            sessions={herdSessions}
            remoteSessions={herdRemoteSessions}
            filteredRepo={repoFilterName}
            repoFilter={repoScope}
            onrepofilter={applyRepoFilter}
            {statusFilter}
            onstatusfilter={(s) => (statusFilter = s)}
            {originFilter}
            originCounts={herdOriginCounts}
            onoriginfilter={(o) => {
              originFilter = o;
              // clearing the filter must not pull the chips out from under the finger
              originBarRevealed = true;
            }}
            {selectedId}
            {jumpFlashId}
            {nowMs}
            onselect={selectHerdUnit}
            onnew={() => (showNew = true)}
            git={store.git}
            activity={store.activity}
            preview={store.preview}
            previewServe={store.previewServe}
            onpreview={openPreview}
            onopenbrowser={openBrowser}
            onrename={openRename}
            onamend={openAmend}
            epics={herdEpics.epics}
            onepic={openEpicInBacklog}
            onaskepic={askAboutEpic}
            drain={store.drain}
            activeEpicKeys={herdEpics.keys}
            collapsedKeys={collapsedEpics}
            oncollapsetoggle={toggleEpicCollapse}
            onrenderedepicgroups={normalizeRenderedEpicCollapse}
            onrevealsession={(id) => void jumpHandlers.revealFromRepoHeading(id)}
            ondecommission={onarchive}
            {onrelaunch}
            {onrelaunchElsewhere}
            oncleanTerminal={openCleanTerminal}
            onaskassistant={askAboutSession}
            onjumpissue={openIssueInBacklog}
            {onvariant}
            {onreplace}
            {oncompare}
            {onclearmerged}
            {onmergetrain}
            {issueActionsUnset}
            onsettings={openWorkspaceSettings}
            flow={true}
            {originBarRevealed}
            remoteDispatches={herdRemoteDispatches}
            bind:filter={herdFilter}
            bind:machineFilter
            workingBlocked={store.workingBlocked}
            backgroundBusy={store.backgroundBusy}
            operatorRequests={store.operatorRequestIds}
            liveness={store.claudeAlive}
            blocks={store.blocks}
            holds={store.holds}
            heavySlot={store.heavySlot}
            completedEpics={completedEpicsShown}
            ondismissepic={onDismissEpic}
            onlandepic={onLandEpic}
            onresolveconflictsepic={onResolveEpicConflicts}
            onrepairciepic={onRepairEpicCi}
            onopensessionepic={jumpToSession}
            doneList={shownDoneSessions}
            {doneSelectedId}
            ondoneselect={(id) => {
              doneSelectedId = id;
              mobileScreen = "detail";
            }}
            onbringback={onBringBack}
            ondoneaskassistant={askAboutDoneSession}
            onackmigrationsepic={onAckEpicMigrations}
            onacknowledgeepic={onAcknowledgeEpic}
            onackmanualsteps={onAckManualSteps}
            onshowowed={onShowOwed}
            {owedFocusId}
            {owedFocusSnapshot}
            {owedFocusNonce}
            {owedFocusHandledNonce}
            {owedActions}
            onfocusresolved={onOwedFocusResolved}
            onowedback={owedReturnFilter ? onOwedBack : undefined}
            onbacklog={() => (showBacklog = true)}
            {upNextLaunch}
          />
          {#if store.sessions.length === 0 && herdFilter !== "done" && !panelOnlyLens}
            <BacklogView
              payload={backlog}
              mobile={true}
              {onissue}
              onquick={onquickissue}
              oninject={oninjectissue}
              onaskassistant={askAssistant}
              {onpr}
              {onadopt}
              {onlaunchtrain}
              onaddclone={addRepoClone}
              onaddfork={addRepoFork}
              onaddnewproject={addRepoNewProject}
              selectPath={backlogSelectPath}
              flow={true}
              epics={store.epics}
              {inTrainPrs}
              drain={store.drain}
              docAgentEnabled={settings?.docAgentEnabled ?? false}
              docAgentAct={settings?.docAgentAct ?? false}
              docAgentDone={store.docAgentDone}
              taskDefaults={backlogTaskDefaults}
            />
          {/if}
        </div>
        <ActionBar
          onnew={() => (showNew = true)}
          onbacklog={() => (showRepos = true)}
          mobile={mobile.current}
          lens
          bind:filter={herdFilter}
          {statusFilter}
          onstatusfilter={(s) => (statusFilter = s)}
          onmenu={() => (phoneMenuOpen = !phoneMenuOpen)}
          menuOpen={phoneMenuOpen}
          menuPip={withSteeringPip(diagnosticsPip(store.diagnosticsOverall), steeringReport.unread)}
        />
        <MobileFabs
          onnew={() => (showNew = true)}
          assistant={store.assistant}
          assistants={store.assistants}
          {assistantOpen}
          workingBlocked={store.workingBlocked}
          backgroundBusy={store.backgroundBusy}
          onassistant={toggleAssistant}
        />
      {:else if mobileScreen === "assistant"}
        {@render assistantPanel()}
      {:else if herdFilter === "done"}
        <!-- Done lens detail (mobile): read-only recap; back returns to the done list -->
        <div class="col">
          <button type="button" class="done-back" onclick={() => (mobileScreen = "list")}>
            {m.done_back_to_list()}
          </button>
          {#if doneSelected}
            <LazyMount load={loadDoneRecapPanel}>
              {#snippet children(DoneRecapPanel)}
                <DoneRecapPanel
                  session={doneSelected}
                  onbringback={(id) => onBringBack(id)}
                  onaskassistant={askAboutDoneSession}
                />
              {/snippet}
            </LazyMount>
          {:else}
            <div class="empty">{m.herd_done_empty()}</div>
          {/if}
        </div>
      {:else if selectedRemote}
        <div class="col">
          <LazyMount load={loadRemoteSessionDetail} onerror={cancelSessionFocus}>
            {#snippet children(RemoteSessionDetail)}
              <RemoteSessionDetail
                bind:this={compactRemote}
                session={selectedRemote}
                {...remoteDetailProps}
                {nowMs}
                activity={store.activity[selectedRemote.id]}
                previewTick={store.remotePreviewTick[selectedRemote.id]}
                onback={() => (mobileScreen = "list")}
                ondecommission={onarchive}
                onedit={openSteersEditor}
              />
            {/snippet}
          </LazyMount>
        </div>
      {:else if selected}
        <div class="col pane-host">
          <Viewport
            bind:this={compactViewport}
            terminalOwners={store.terminalOwners}
            attended={store.attended}
            ontab={(t) => (sessionTab = t)}
            session={selected}
            herd={store.sessions}
            autoMergeTrain={store.autoMerge}
            mobile={mobile.current}
            connected={store.connected}
            limits={store.usageLimits}
            git={store.git[selected.id]}
            activity={store.activity[selected.id]}
            {nowMs}
            previewPort={store.preview[selected.id] ?? null}
            liveness={store.claudeAlive[selected.id]}
            previewMap={store.preview}
            previewHost={settings?.previewHost ?? null}
            previewServeFailed={store.previewServe[selected.id] === "failed"}
            {openPreviewTick}
            {browserRequest}
            loginRequest={store.loginRequests[selected.id]}
            ghPermissionRequest={store.ghPermissionRequests[selected.id]}
            sharedRepoRequest={store.sharedRepoRequests[selected.id]}
            {renameRequest}
            buildQueue={store.buildQueues[selected.id] ?? null}
            onSeedBuildQueue={(q) => store.setBuildQueue(q)}
            queue={blockedEntries.map((e) => e.session.id)}
            nextSession={nextSessionBelow}
            onnavigate={(id) => void jumpHandlers.navigateFromViewport(id)}
            {consumeAutoFocusTerm}
            {onarchive}
            workingBlocked={store.workingBlocked}
            backgroundBusy={store.backgroundBusy}
            authUrl={selectedAuthUrl}
            block={selectedBlock}
            ask={selectedAsk}
            plan={selectedPlan}
            {pendingAsks}
            onback={() => (mobileScreen = "list")}
            onretry={() => (showRetry = true)}
            retryHaltedCount={haltedCount}
            {retryReady}
            onedit={openSteersEditor}
            drain={store.drain[selected.repoPath] ?? null}
            subagents={store.subagents}
          />
        </div>
      {/if}
    {:else}
      <div
        class={[
          "grid",
          {
            compact: touch.current,
            collapsed: sidebarCollapsed,
            resized: herdResized,
            resizing: gridResizing,
            assistant: assistantDocked,
            "session-folded": sessionFolded,
          },
        ]}
        style={gridStyle}
      >
        {#if sidebarCollapsed}
          <button
            id="herd-reopen-tab"
            type="button"
            class="reopen-tab"
            title={m.herd_expand()}
            aria-label={m.herd_expand()}
            onclick={toggleSidebar}
          >
            ›
          </button>
        {:else}
          <div class={["herd-col", { "with-rail": canCollapse }]} bind:this={herdColEl}>
            {@render repoRail(canCollapse)}
            <Herd
              {hasChildSession}
              sessions={herdSessions}
              remoteSessions={herdRemoteSessions}
              filteredRepo={repoFilterName}
              repoFilter={repoScope}
              onrepofilter={applyRepoFilter}
              {statusFilter}
              onstatusfilter={(s) => (statusFilter = s)}
              {originFilter}
              originCounts={herdOriginCounts}
              onoriginfilter={(o) => (originFilter = o)}
              {selectedId}
              {jumpFlashId}
              {nowMs}
              onselect={selectHerdUnit}
              onnew={() => (showNew = true)}
              git={store.git}
              activity={store.activity}
              preview={store.preview}
              previewServe={store.previewServe}
              onpreview={openPreview}
              onopenbrowser={openBrowser}
              onrename={openRename}
              onamend={openAmend}
              epics={herdEpics.epics}
              onepic={openEpicInBacklog}
              onaskepic={askAboutEpic}
              drain={store.drain}
              activeEpicKeys={herdEpics.keys}
              collapsedKeys={collapsedEpics}
              oncollapsetoggle={toggleEpicCollapse}
              onrenderedepicgroups={normalizeRenderedEpicCollapse}
              onrevealsession={(id) => void jumpHandlers.revealFromRepoHeading(id)}
              ondecommission={onarchive}
              {onrelaunch}
              {onrelaunchElsewhere}
              oncleanTerminal={openCleanTerminal}
              onaskassistant={askAboutSession}
              onjumpissue={openIssueInBacklog}
              {onvariant}
              {onreplace}
              {oncompare}
              {onclearmerged}
              {onmergetrain}
              {issueActionsUnset}
              onsettings={openWorkspaceSettings}
              bind:filter={herdFilter}
              bind:machineFilter
              workingBlocked={store.workingBlocked}
              backgroundBusy={store.backgroundBusy}
              operatorRequests={store.operatorRequestIds}
              liveness={store.claudeAlive}
              blocks={store.blocks}
              holds={store.holds}
              heavySlot={store.heavySlot}
              collapsible={canCollapse}
              oncollapse={toggleSidebar}
              collapsedStageKeys={collapsedStages}
              onstagecollapsetoggle={toggleStageCollapse}
              touch={touch.current}
              remoteDispatches={herdRemoteDispatches}
              completedEpics={completedEpicsShown}
              ondismissepic={onDismissEpic}
              onlandepic={onLandEpic}
              onresolveconflictsepic={onResolveEpicConflicts}
              onrepairciepic={onRepairEpicCi}
              onopensessionepic={jumpToSession}
              doneList={shownDoneSessions}
              {doneSelectedId}
              ondoneselect={(id) => (doneSelectedId = id)}
              onbringback={onBringBack}
              ondoneaskassistant={askAboutDoneSession}
              onackmigrationsepic={onAckEpicMigrations}
              onacknowledgeepic={onAcknowledgeEpic}
              onackmanualsteps={onAckManualSteps}
              onshowowed={onShowOwed}
              {owedFocusId}
              {owedFocusSnapshot}
              {owedFocusNonce}
              {owedFocusHandledNonce}
              {owedActions}
              onfocusresolved={onOwedFocusResolved}
              onbacklog={() => (showBacklog = true)}
              {upNextLaunch}
            >
              <!-- The check slot closes off the list, never the page chrome: a check starting or
                   ending must not push the main area. Phone docks it above the action bar. -->
              {#snippet footer()}
                <HeavySlotStrip
                  heavySlot={inlineSlot}
                  machines={inlineSlotMachines}
                  sessions={slotSessions}
                  onselect={jumpToSession}
                />
              {/snippet}
            </Herd>
            <!-- Drag-resize splitter (issue #1588): abs-positioned child of the
                 position:relative .herd-col so it anchors to the sidebar's right
                 edge (.grid is not positioned). Drag to resize, double-click to
                 reset — see startHerdResize. Always in the DOM but display:none
                 on touch (.inert) rather than {#if}-gated, to keep +page's
                 <template> complexity under the fallow Tier-1 bar. -->
            <div
              class={["herd-splitter", { inert: !herdResizable, dragging: herdResizing }]}
              role="separator"
              aria-orientation="vertical"
              aria-label={m.herd_resize_handle()}
              title={m.herd_resize_handle()}
              onpointerdown={startHerdResize}
            ></div>
          </div>
        {/if}
        <!-- The session column: invisible to the grid until dragging the docked assistant's edge
             folds it into a strip (see .session-col). Its content stays mounted while folded. -->
        <div class={["session-col", { folded: sessionFolded }]}>
          <TerminalStrip
            folded={sessionFolded}
            session={foldedSession}
            workingBlocked={store.workingBlocked}
            backgroundBusy={store.backgroundBusy}
            onunfold={() => assistantLayout.unfold()}
          />
          {#if herdFilter === "next"}
            <!-- Up Next lens: the rail lists the queue; a clicked title reads here. -->
            <UpNextReader launchContext={upNextLaunch} />
          {:else if panelOnlyLens}
            <!-- Owed lens renders its panel inside the rail (left); the main area shows a neutral
               pointer so the right pane never reads as empty. -->
            <div class="empty">{m.owed_main_hint()}</div>
          {:else if herdFilter === "done"}
            <!-- Done lens: read-only recap for the picked archived session -->
            {#if doneSelected}
              <LazyMount load={loadDoneRecapPanel}>
                {#snippet children(DoneRecapPanel)}
                  <DoneRecapPanel
                    session={doneSelected}
                    onbringback={(id) => onBringBack(id)}
                    onaskassistant={askAboutDoneSession}
                  />
                {/snippet}
              </LazyMount>
            {:else}
              <div class="empty">{m.herd_done_empty()}</div>
            {/if}
          {:else if selectedRemote}
            <LazyMount load={loadRemoteSessionDetail} onerror={cancelSessionFocus}>
              {#snippet children(RemoteSessionDetail)}
                <RemoteSessionDetail
                  bind:this={remoteDetailRef}
                  session={selectedRemote}
                  {...remoteDetailProps}
                  {nowMs}
                  activity={store.activity[selectedRemote.id]}
                  previewTick={store.remotePreviewTick[selectedRemote.id]}
                  ondecommission={onarchive}
                  onedit={openSteersEditor}
                />
              {/snippet}
            </LazyMount>
          {:else if store.sessions.length === 0}
            <BacklogView
              bind:this={emptyBacklog}
              payload={backlog}
              mobile={false}
              {onissue}
              onquick={onquickissue}
              oninject={oninjectissue}
              onaskassistant={askAssistant}
              {onpr}
              {onadopt}
              {onlaunchtrain}
              onaddclone={addRepoClone}
              onaddfork={addRepoFork}
              onaddnewproject={addRepoNewProject}
              selectPath={backlogSelectPath}
              epics={store.epics}
              {inTrainPrs}
              drain={store.drain}
              docAgentEnabled={settings?.docAgentEnabled ?? false}
              docAgentAct={settings?.docAgentAct ?? false}
              docAgentDone={store.docAgentDone}
              taskDefaults={backlogTaskDefaults}
            />
          {:else if selected}
            <Viewport
              terminalOwners={store.terminalOwners}
              attended={store.attended}
              ontab={(t) => (sessionTab = t)}
              bind:this={viewportRef}
              session={selected}
              herd={store.sessions}
              autoMergeTrain={store.autoMerge}
              touch={touch.current}
              git={store.git[selected.id]}
              activity={store.activity[selected.id]}
              {nowMs}
              previewPort={store.preview[selected.id] ?? null}
              liveness={store.claudeAlive[selected.id]}
              previewMap={store.preview}
              previewHost={settings?.previewHost ?? null}
              previewServeFailed={store.previewServe[selected.id] === "failed"}
              {openPreviewTick}
              {browserRequest}
              loginRequest={store.loginRequests[selected.id]}
              ghPermissionRequest={store.ghPermissionRequests[selected.id]}
              sharedRepoRequest={store.sharedRepoRequests[selected.id]}
              {renameRequest}
              buildQueue={store.buildQueues[selected.id] ?? null}
              onSeedBuildQueue={(q) => store.setBuildQueue(q)}
              queue={blockedEntries.map((e) => e.session.id)}
              onnavigate={(id) => void jumpHandlers.navigateFromViewport(id)}
              {consumeAutoFocusTerm}
              {onarchive}
              workingBlocked={store.workingBlocked}
              backgroundBusy={store.backgroundBusy}
              authUrl={selectedAuthUrl}
              block={selectedBlock}
              ask={selectedAsk}
              plan={selectedPlan}
              {pendingAsks}
              onretry={() => (showRetry = true)}
              retryHaltedCount={haltedCount}
              {retryReady}
              onedit={openSteersEditor}
              drain={store.drain[selected.repoPath] ?? null}
              subagents={store.subagents}
            />
          {:else}
            <div class="empty">{m.main_no_unit_selected()}</div>
          {/if}
        </div>
        {#if assistantDocked}
          <!-- The panel's own splitter on its left edge, centred on the gap like the herd's
               (see startAssistantResize). Always rendered, display:none on touch (.inert). -->
          <div class="assistant-col" bind:this={assistantColEl}>
            {@render assistantPanel()}
            <div
              class={[
                "assistant-splitter",
                { inert: !assistantResizable, dragging: assistantResizing },
              ]}
              role="separator"
              aria-orientation="vertical"
              aria-label={m.assistant_resize_handle()}
              title={m.assistant_resize_handle()}
              onpointerdown={startAssistantResize}
            ></div>
          </div>
        {/if}
      </div>
    {/if}
  </main>

  <ActionBar
    onnew={() => (showNew = true)}
    onbacklog={openBacklog}
    onflow={openHerdFlow}
    mobile={mobile.current}
    desktopOnly
  />
</div>

<AppOverlays
  {drainDialog}
  {store}
  {settings}
  mobile={mobile.current}
  {showUpdate}
  {deploy}
  onupdateconfirm={onUpdateConfirm}
  onupdateclose={closeUpdate}
  {showHerdrUpdate}
  onherdrupdateconfirm={() => {
    store.herdrUpdateDone = null; // fresh run: clear any prior result
    store.herdrUpdateLog = [];
  }}
  onherdrupdateclose={() => {
    showHerdrUpdate = false;
    store.herdrUpdateDone = null;
  }}
  onherdrupdatejump={(id) => void jumpHandlers.jumpFromHerdrUpdate(id)}
  {showCodexUpdate}
  {codexUpdating}
  oncodexupdateconfirm={() => {
    codexUpdating = true;
    store.codexUpdateDone = null; // fresh run: clear any prior result
    store.codexUpdateLog = [];
  }}
  oncodexupdateclose={() => {
    showCodexUpdate = false;
    codexUpdating = false;
    store.codexUpdateDone = null;
  }}
  {showPluginUpdates}
  onpluginupdatesclose={closePluginUpdates}
  onpluginupdated={onPluginUpdated}
  {showOnboarding}
  {onboardingBlocking}
  {diagnosticsLoadFailed}
  ononboardingretry={loadDiagnostics}
  ononboardingdismiss={() => {
    featureDiscovery.markSeen("onboarding");
    showOnboarding = false;
  }}
  ononboardingpicked={handleOnboardingPicked}
  {showWhatsNew}
  {whatsNewEntries}
  onwhatsnewdismiss={() => {
    featureDiscovery.lastSeenVersion = version;
    whatsNewDotOn = false;
  }}
  onwhatsnewclose={() => (showWhatsNew = false)}
  {showFableArrival}
  onfabletry={() => {
    featureDiscovery.markSeen(FABLE_FEATURE_ID);
    showFableArrival = false;
    composeModel = "fable";
    showNew = true;
  }}
  onfableclose={() => {
    featureDiscovery.markSeen(FABLE_FEATURE_ID);
    showFableArrival = false;
  }}
  {showNew}
  {onsubmit}
  relaunchOriginal={relaunchOriginalId !== null}
  editHeld={editHeldId !== null}
  {composeRepoPath}
  repoFilter={activeLocalRepo}
  {composeBaseBranch}
  {composeIssue}
  {relaunchIssueNumber}
  {composeImages}
  {composePrompt}
  {composeModel}
  {composeEffort}
  {composeExecutionEffort}
  {composeAgentProvider}
  {composePlanGate}
  {composeAutopilot}
  {composeSandbox}
  {composeResearch}
  {composeEpicAuthoring}
  {composePlain}
  {composeBootstrap}
  {composeAutostart}
  usageLimits={store.usageLimits}
  holdLikely={composeHoldLikely}
  onnewclose={() => {
    showNew = false;
    resetCompose();
  }}
  onnewclone={() => {
    resetCompose();
    repoAddOrigin = "newtask";
    showNew = false;
    showClone = true;
  }}
  onnewfork={() => {
    resetCompose();
    repoAddOrigin = "newtask";
    showNew = false;
    showFork = true;
  }}
  onnewnewproject={() => {
    resetCompose();
    repoAddOrigin = "newtask";
    showNew = false;
    showNewProject = true;
  }}
  {showSettings}
  {showPairing}
  {settingsTab}
  {settingsMobileView}
  {focusPluginId}
  {focusSteerId}
  {focusCredits}
  {claimTarget}
  {focusWorkspace}
  onsettingsclose={() => {
    showSettings = false;
    showPairing = false;
    focusPluginId = null;
    focusSteerId = null;
    focusWorkspace = null;
    loadSettings();
  }}
  onsettingsherdrupdate={() => {
    showSettings = false;
    showHerdrUpdate = true;
  }}
  onsettingscodexupdate={() => {
    showSettings = false;
    openCodexUpdate();
  }}
  onsettingspluginupdates={() => {
    showSettings = false;
    openPluginUpdates();
  }}
  onsettingswhatsnew={() => {
    showSettings = false;
    showWhatsNew = true;
  }}
  onsettingsaskassistant={askFromSettings}
  onsettingsopenusage={() => {
    showSettings = false;
    showPairing = false;
    focusPluginId = null;
    focusSteerId = null;
    focusWorkspace = null;
    loadSettings();
    showUsage = true;
  }}
  {showUsage}
  {usageSteeringRequest}
  onusageclose={() => {
    showUsage = false;
    usageSteeringRequest = 0;
  }}
  {showClone}
  oncloneclose={() => {
    showClone = false;
    repoAddOrigin = null;
  }}
  onclonedone={(entry) => {
    showClone = false;
    if (repoAddOrigin === "backlog") {
      finishBacklogAdd(entry.path);
    } else {
      composeRepoPath = entry.path;
      repoAddOrigin = null;
      showNew = true;
    }
  }}
  {showFork}
  onforkclose={() => {
    showFork = false;
    repoAddOrigin = null;
  }}
  onforkdone={(entry) => {
    showFork = false;
    if (repoAddOrigin === "backlog") {
      finishBacklogAdd(entry.path);
    } else {
      composeRepoPath = entry.path;
      repoAddOrigin = null;
      showNew = true;
    }
  }}
  {showNewProject}
  onnewprojectclose={() => {
    showNewProject = false;
    repoAddOrigin = null;
  }}
  onnewprojectdone={onNewProjectDone}
  {showBroadcast}
  onbroadcastclose={() => (showBroadcast = false)}
  {showCommandBar}
  {commandBarCommands}
  commandBarChips={repoChips}
  commandBarInitialFilter={demoCommandFilter}
  oncommandbarclose={() => {
    showCommandBar = false;
    demoCommandFilter = "";
  }}
  oncommandbarsession={async (id) => {
    showCommandBar = false;
    demoCommandFilter = "";
    await jumpHandlers.jumpToSession(id);
    requestSessionFocus(id);
  }}
  oncommandbarrepo={(path) => {
    showCommandBar = false;
    demoCommandFilter = "";
    showBacklog = true;
    // Payload-before-path ordering per finishBacklogAdd: BacklogView's select effect
    // fires once per value, so the repo must be in the payload when the path is set.
    getBacklog()
      .then((p) => {
        backlog = p;
        backlogSelectPath = path;
      })
      .catch(() => {});
  }}
  oncommandbarfilterrepo={(path) => {
    // Secondary repo action: scope the herd to this repo alone (same state the RepoSwitcher
    // chips drive). Set the single-repo set DIRECTLY (not via nextRepoFilter, whose
    // clear-when-sole branch would toggle it off if the bar re-scopes the already-selected
    // repo). Close the bar + backlog so the filtered session list is visible; the re-target
    // effect then jumps selection onto a session in the repo. Only fired for repos with a
    // live session, so the prune effect won't immediately drop it.
    showCommandBar = false;
    showBacklog = false;
    // A checkout a chip covers filters to that chip (a repository's second checkout included).
    replaceRepoFilter([repoChipKeyOf(path, repoChips)]);
  }}
  oncommandbarlens={(lens) => {
    showCommandBar = false;
    demoCommandFilter = "";
    showBacklog = false;
    herdFilter = lens;
  }}
  {decomLeftovers}
  ondecomleftoverclose={() => finishCommandDecommission()}
  ondecomleftoverconfirm={(keys) => finishCommandDecommission(keys)}
  {decommissionPr}
  ondecommissionprselect={finishPrDecommission}
  ondecommissionprclose={() => (decommissionPr = null)}
  {showRetry}
  onretryclose={() => (showRetry = false)}
  {amendTarget}
  onamendclose={() => (amendTargetId = null)}
  {showEpicDiagnose}
  epicDiagnoseInitialRepo={activeLocalRepo ?? undefined}
  onepicdiagnoseclose={() => (showEpicDiagnose = false)}
  {clearMergedSessions}
  {clearMergedLeftovers}
  {clearMergedProbes}
  clearMergedRepoFilter={repoScope}
  clearMergedFilterName={repoFilterName ?? ""}
  clearMergedResolve={repoResolve}
  onclearmergedclose={() => (clearMergedIds = null)}
  onclearmergedconfirm={confirmClearMerged}
  {showBacklog}
  {showHerdFlow}
  {herdFlowCtx}
  herdFlowArchived={doneSessions.sessions}
  onherdflowclose={() => (showHerdFlow = false)}
  onherdflowopen={openFromHerdFlow}
  onherdflowopendone={openDoneFromHerdFlow}
  onherdflowloadshipped={() => void doneSessions.load()}
  {backlog}
  {epicTarget}
  {inTrainPrs}
  {onissue}
  onquick={(repoPath, issue, action) => onquickissue(repoPath, issue, action, true)}
  oninject={oninjectissue}
  {onpr}
  {onadopt}
  {ondraftepic}
  {onbootstrapstep}
  {onlaunchtrain}
  onaddclone={addRepoClone}
  onaddfork={addRepoFork}
  onaddnewproject={addRepoNewProject}
  {backlogSelectPath}
  backlogRepoFilter={repoScope}
  onbacklogclose={() => {
    showBacklog = false;
    backlogSelectPath = null;
  }}
  onbacklogopensession={openFromBacklog}
  onbacklogaskassistant={askFromBacklog}
  {pendingTrain}
  ontrainclose={() => (pendingTrain = null)}
  ontrainconfirm={confirmTrain}
  onstarresolve={(s) => (store.starPrompt = s)}
/>

<FeedbackDialog />

<ExperimentPicker bind:picker initialProvider={pickerProvider} onselect={selectUnit} />

{#if showRepos}
  <!-- D14 (docs/design/mobile-herd): REPOS in the bottom navigation opens this. It carries both
       things the button's label promises — the per-repo filter that used to live in the top rail,
       and the way into the backlog. -->
  <LazyMount load={loadReposSheet} onerror={() => (showRepos = false)}>
    {#snippet children(ReposSheet)}
      <ReposSheet
        chips={repoChips}
        {repoFilter}
        onrepofilter={applyRepoFilter}
        onclearfilter={() => replaceRepoFilter([])}
        onbacklog={openBacklog}
        onclose={() => (showRepos = false)}
      />
    {/snippet}
  </LazyMount>
{/if}

<Toasts aboveActionBar={mobileActionBarPresent} />
<!-- Self-hiding at distance 0; only the phone list's pull gesture ever moves it. -->
<PullIndicator stage={pull.stage} distance={pull.distance} />

<style>
  /* Visually-hidden utility, scoped here explicitly rather than leaning on
     Tailwind's content-scanned global `.sr-only` (which other components in this
     repo also hand-roll). Canonical clip recipe — see GitRail/UnitRow. */
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
  .shell {
    /* No max-width cap: the desktop layout fills the viewport so widening the
       browser scales the terminal column (1fr) instead of leaving dead space at
       the sides. The session picker stays compact; the terminal absorbs the gain. */
    width: 100%;
    /* max(base, inset): on devices/browsers without safe areas env() is 0 so the
       base padding wins (no regression); in an iOS standalone PWA the Dynamic Island
       (top) and home indicator (bottom) insets win. Everything flows inside .shell,
       so insetting it alone clears both edges + the landscape sides. */
    padding: max(22px, env(safe-area-inset-top)) max(22px, env(safe-area-inset-right))
      max(22px, env(safe-area-inset-bottom)) max(22px, env(safe-area-inset-left));
    display: flex;
    flex-direction: column;
    gap: 14px;
    /* dvh, not vh: on mobile/foldable browsers vh includes the area behind the
       browser chrome, pushing the bottom ActionBar (+ New Task) off-screen */
    height: 100dvh;
    box-sizing: border-box;
  }
  /* Touch-wide (unfolded foldable, tablet): the desktop's 22px edge padding and 14px gaps are
     sized for a tall monitor; on a ~750px-tall fold they were the top of the screen's dead air.
     Safe-area insets still win where present. */
  .shell.touch-wide {
    padding: max(12px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right))
      max(12px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left));
    gap: 10px;
  }
  /* Demo-only: the marketing ribbon (demo/DemoRibbon.svelte) is fixed to the
     viewport bottom and would overlay the desktop bottom bar (New Task etc.).
     Reserve its height so the shell ends above it. `--demo-ribbon-h` is set ONLY
     by the demo ribbon; outside the demo it is unset, so this resolves to a plain
     `calc(100dvh - 0px)` = 100dvh and the real Shepherd layout is unchanged. Scoped
     to `:not(.mobile)` (desktop only): in mobile mode the ActionBar is
     `position: fixed`, so reserving shell height can't clear it — the ribbon lifts
     itself above the fixed bar instead. Both use the SAME boundary as this `.mobile`
     class (`(max-width: 768px), (max-height: 600px)` — the ribbon's media query
     matches it verbatim), so they're exactly complementary with no uncovered band. */
  .shell:not(.mobile) {
    height: calc(100dvh - var(--demo-ribbon-h, 0px));
  }
  .grid {
    display: grid;
    /* session picker stays compact; terminal absorbs all extra width */
    grid-template-columns: minmax(300px, 360px) 1fr;
    gap: 14px;
    flex: 1;
    min-height: 0;
  }
  /* Operator-chosen sidebar width (issue #1588, mouse-desktop only). Set only
     when `!touch.current && herdWidth.width !== null`, so it never coexists with
     the touch-only .compact/.collapsed rules — specificity (0,2,0) beats base
     .grid. --herd-w is a clamped px value from the splitter drag. */
  .grid.resized {
    grid-template-columns: var(--herd-w) 1fr;
  }
  /* During an active drag: kill text selection + force the resize cursor so
     dragging over the terminal doesn't select its content. */
  .grid.resizing {
    user-select: none;
    cursor: col-resize;
  }
  /* Wrapper around <Herd> that hosts the absolutely-positioned splitter. Single
     implicit grid cell: the Herd .panel stretches to fill both axes exactly as
     it did as a direct grid item. */
  .herd-col {
    position: relative;
    display: grid;
    min-height: 0;
    min-width: 0;
  }
  /* Touch-wide: the repo rail stacks above the Herd panel in the sidebar column; the panel
     takes the remaining height. */
  .herd-col.with-rail {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .herd-col.with-rail > :global(.panel) {
    flex: 1;
  }
  /* Splitter: ~12px hit strip centred on the 14px grid gap at the sidebar's
     right edge (right:0 of .herd-col is the sidebar edge; gap midpoint is +7px).
     A 2px hairline (::after) is invisible at rest and brightens on hover/drag.
     The docked assistant's splitter mirrors it on the panel's left edge. */
  .herd-splitter,
  .assistant-splitter {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 12px;
    cursor: col-resize;
    z-index: 5;
    touch-action: none;
  }
  .herd-splitter {
    right: -13px;
  }
  .assistant-splitter {
    left: -13px;
  }
  /* Touch-wide layouts: keep the splitter in the DOM (avoids an extra template
     branch) but fully inert — no hit area, no cursor, no visual. */
  .herd-splitter.inert,
  .assistant-splitter.inert {
    display: none;
  }
  .herd-splitter::after,
  .assistant-splitter::after {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: 50%;
    width: 2px;
    transform: translateX(-50%);
    background: transparent;
    transition: background 0.12s ease;
  }
  .herd-splitter:hover::after,
  .herd-splitter.dragging::after,
  .assistant-splitter:hover::after,
  .assistant-splitter.dragging::after {
    background: var(--color-line-bright);
  }
  .herd-splitter:focus-visible,
  .assistant-splitter:focus-visible {
    outline: none;
  }
  .herd-splitter:focus-visible::after,
  .assistant-splitter:focus-visible::after {
    background: var(--color-line-bright);
  }
  /* touch devices on the desktop layout (e.g. unfolded foldables): the picker
     would otherwise eat too much of a narrow-ish wide screen */
  .grid.compact {
    grid-template-columns: minmax(244px, 288px) 1fr;
    gap: 10px;
  }
  /* Collapsed herd on touch-primary wide devices: the sidebar is replaced by a
     slim reopen tab and the terminal reclaims the width. Authored at
     .grid.compact.collapsed specificity (0,3,0) so it outranks .grid.compact by
     specificity, not source order — collapse on a touch device sets both classes. */
  .grid.compact.collapsed {
    grid-template-columns: 44px 1fr;
    gap: 0;
  }
  /* Operator Assistant docked (#1446): a third track on the right, one rule per herd variant
     above (each one class more specific than the variant it extends). The session column turns
     minmax(0, 1fr) so its terminal shrinks instead of widening the page: at 1024px the herd's
     and the panel's floors still leave it a column, with no horizontal scroll. */
  .grid {
    --session-w: minmax(0, 1fr);
    --assistant-w: clamp(360px, 30vw, 560px);
  }
  .grid.assistant {
    grid-template-columns: minmax(300px, 360px) var(--session-w) var(--assistant-w);
  }
  .grid.assistant.resized {
    grid-template-columns: var(--herd-w) var(--session-w) var(--assistant-w);
  }
  .grid.assistant.compact {
    grid-template-columns: minmax(244px, 288px) var(--session-w) var(--assistant-w);
  }
  /* Collapsed drops the gap so the reopen tab abuts the terminal; with a panel docked the
     compact gap comes back, or the two terminals' hairlines would fuse into one double rule. */
  .grid.assistant.compact.collapsed {
    grid-template-columns: 44px var(--session-w) var(--assistant-w);
    gap: 10px;
  }
  /* A dragged split (assistant-layout.svelte.ts) re-sizes the two tracks every herd variant above
     shares, set inline as per-mille fr (assistantShareStyle). Dragging past the terminal's floor
     folds the session column into a strip as wide as the herd's reopen tab. */
  .grid.assistant.session-folded {
    --session-w: 44px;
    --assistant-w: minmax(0, 1fr);
  }
  /* Wrapper around the docked panel that hosts its absolutely-positioned splitter, like
     .herd-col: a single grid cell the panel stretches to fill. */
  .assistant-col {
    position: relative;
    display: grid;
    min-height: 0;
    min-width: 0;
  }
  /* The session column's wrapper takes no box of its own, so its content stays the grid item it
     always was — until the drag folds it. Then it is the strip track itself and hides, without
     unmounting, what it holds: the terminal keeps its connection, and a hidden Viewport never
     refits (its refit() bails while offsetParent is null), so the PTY keeps its size. */
  .session-col {
    display: contents;
  }
  .session-col.folded {
    display: flex;
    min-width: 0;
    min-height: 0;
  }
  .session-col.folded > :global(:not(.terminal-strip)) {
    display: none;
  }
  .reopen-tab {
    height: 100%;
    width: 100%;
    align-self: stretch;
    background: var(--color-panel);
    border: 1px solid var(--color-line);
    color: var(--color-faint);
    font-size: var(--fs-lg);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    box-sizing: border-box;
    transition: color 0.12s ease;
  }
  .reopen-tab:hover {
    color: var(--color-ink);
  }
  .reopen-tab:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .empty {
    border: 1px solid var(--color-line);
    background: var(--color-panel);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--color-faint);
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
  }
  .col {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  /* mobile session pane: anchors Viewport's swipe reveal, which sits behind the sliding pane */
  .pane-host {
    position: relative;
  }
  /* Done-lens mobile back affordance: a quiet text trigger above the recap panel. */
  .done-back {
    align-self: flex-start;
    border: 0;
    background: none;
    font-family: inherit;
    cursor: pointer;
    padding: 4px 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    transition: color 0.12s ease;
  }
  .done-back:hover {
    color: var(--color-ink);
  }
  /* Primary landmark wrapping the herd/viewport content. Transparent to the
     flex layout: it fills the shell column and lets its own child (.col /
     .grid) keep flexing exactly as before the <main> wrapper.
     gap:inherit takes .shell's computed gap (14px desktop, 10px mobile) so the
     mobile list column + bottom ActionBar keep the spacing they had as direct
     shell children; no-op where the region holds a single child. */
  .main-region {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: inherit;
  }
  @media (prefers-reduced-motion: no-preference) {
    .main-region {
      transition: opacity 200ms ease-out;
    }
  }
  /* Unreachable (reconnecting kept failing): what's on screen is a frozen snapshot, so it looks
     like one. The content dims and every animation inside it is removed — motion reads as "live".
     animation-name (not play-state) so motion-settle's wake can't revive a pulse: it only replays
     animations the computed style still names. Specific enough to beat components' functional
     `animation: … !important` pulses. The header (OFFLINE chip) and toasts stay untouched. */
  .shell.offline .main-region {
    opacity: 0.6;
  }
  .shell.offline .main-region :global(*),
  .shell.offline .main-region :global(*::before),
  .shell.offline .main-region :global(*::after) {
    animation-name: none !important;
  }

  /* Daemon-restart mass-strand banner (#1630) — attention-toned, always visible while stranded. */
  .stranded-banner {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    padding: 8px 12px;
    border: 1px solid var(--color-red);
    border-radius: 8px;
    background: var(--wash-attention);
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
  }
  .stranded-banner__text {
    flex: 1;
    min-width: 0;
  }
  .stranded-banner__btn {
    flex: none;
    min-height: 44px;
    padding: 6px 14px;
    border: 1px solid var(--color-red);
    border-radius: 6px;
    background: transparent;
    color: var(--color-red);
    font-weight: 600;
    cursor: pointer;
  }
  .stranded-banner__btn:hover {
    background: var(--color-red);
    color: var(--color-bg);
  }
  .stranded-banner__btn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-red);
  }

  .shell.mobile {
    padding: max(var(--mobile-shell-pad), env(safe-area-inset-top))
      max(var(--mobile-shell-pad), env(safe-area-inset-right))
      max(var(--mobile-shell-pad), env(safe-area-inset-bottom))
      max(var(--mobile-shell-pad), env(safe-area-inset-left));
    gap: 10px;
  }

  /* Short viewports (foldable split-screen landscape, phone landscape): reclaim
     vertical room for the cramped pane — tighten the inter-section gap and the
     top/bottom breathing room (safe-area insets still win where present, e.g. a
     notch). Horizontal padding is unchanged. The detail screen (.shell.mobile
     without .list) is the main beneficiary; the .list rule below keeps its own
     padding-top:0 / ActionBar padding-bottom by higher specificity. */
  @media (max-height: 600px) {
    .shell.mobile {
      gap: 6px;
      padding-top: max(6px, env(safe-area-inset-top));
      padding-bottom: max(6px, env(safe-area-inset-bottom));
    }
  }

  .chrome {
    display: flex;
    flex-direction: column;
    gap: inherit;
  }
  /* The phone list's chrome bands are separated by their own hairlines, which is how this design
     system builds boundaries (DESIGN.md, Elevation). The inherited 10px gaps drew nothing and
     cost 20px of a 932px screen, so they go here — and only here, where vertical room is the
     scarce resource. */
  .shell.mobile.list .chrome {
    gap: 0;
  }
  /* Same reasoning for the chrome → list gap: the TopBar's bottom border already separates
     them. The main region keeps its own 10px between the stranded banner and the list. */
  .shell.mobile.list {
    gap: 0;
  }
  .shell.mobile.list .main-region {
    gap: 10px;
  }

  /* Mobile list screen becomes a document-scroll app-shell: the shell grows with
     content (min-height floor = one viewport), the middle flows at natural height
     so the whole page scrolls, and the chrome/ActionBar are pinned. This keeps the
     ActionBar reachable even if 100dvh is mis-measured taller than the real window. */
  .shell.mobile.list {
    height: auto;
    min-height: 100dvh;
    /* the pinned chrome owns the top safe-area inset (see below), so drop the
       shell's own top padding — otherwise a stuck header would inset twice
       (notch + shell). The bottom reserves room for the fixed ActionBar
       (--mobile-actionbar-h + its own safe-area inset, both shared with the bar
       in app.css) plus the floating Assist/New buttons above it (--mobile-fab-clear,
       MobileFabs) so the last list row never hides behind either. */
    padding-top: 0;
    padding-bottom: calc(
      var(--mobile-actionbar-h) + max(var(--mobile-actionbar-pad), env(safe-area-inset-bottom)) +
        var(--mobile-fab-clear)
    );
  }
  .shell.mobile.list .chrome {
    position: sticky;
    top: 0;
    z-index: 5;
    /* opaque base surface so list content scrolling underneath doesn't show
       through the gaps in the chrome stack (TopBar → RepoSwitcher → QueueStrip) */
    background: var(--color-bg);
    /* own the top safe-area inset (mirrors the ActionBar's padding-bottom): keeps
       the TopBar clear of the notch / Dynamic Island while the chrome is stuck at
       top:0, with the opaque background filling the inset area. max(…) keeps
       the prior --mobile-shell-pad breathing room on non-notched devices. */
    padding-top: max(var(--mobile-shell-pad), env(safe-area-inset-top));
    /* scroll-compression: slide the chrome out above the viewport on scroll-down,
       slide it back on scroll-up / at top. translateY(-100%) covers the full
       element box including safe-area padding — no second inset needed. */
    will-change: transform;
  }
  @media (prefers-reduced-motion: no-preference) {
    .shell.mobile.list .chrome {
      transition: transform 0.2s ease;
    }
  }
  .shell.mobile.list .chrome.chrome-hidden {
    transform: translateY(-100%);
  }
  .shell.mobile.list .main-region,
  .shell.mobile.list .col {
    /* min-height:auto (not 0): flex children still grow to fill the viewport when
       the list is short, but are no longer capped — tall content overflows and the
       document scrolls instead of trapping it in an inner scroller */
    min-height: auto;
  }
</style>
