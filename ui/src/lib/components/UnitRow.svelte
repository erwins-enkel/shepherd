<script module lang="ts">
  import { MediaQuery } from "svelte/reactivity";

  // Single-open invariant across every row: the close-fn of the currently open
  // row. Opening another row closes this one first.
  let openRow: (() => void) | null = $state(null);

  // Exactly one row-level decommission affordance per device: primary-coarse
  // pointers get the swipe-to-reveal gesture, primary-fine pointers (incl.
  // touchscreen laptops) the hover ✕ button — never both. `(pointer: coarse)`
  // matches the app's layout gates (+page.svelte `touch`, the reveal CSS's
  // `(hover: hover) and (pointer: fine)`). Module-level so N rows share one
  // matchMedia listener.
  const coarse = new MediaQuery("(pointer: coarse)");
</script>

<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type {
    Session,
    GitState,
    SessionActivity,
    HoldReason,
    LivenessState,
    Epic,
    HeavySlotSnapshot,
    RelaunchOverrides,
  } from "#lib/types.js";
  import { STATUS_COLOR, canResume, canRelaunch, isStrandedLiveness } from "#lib/format.js";
  import { displayStatus } from "#lib/display-status.js";
  import {
    resumeSession,
    resumeFailureMessage,
    releasePlanGate,
    reviewPlan,
    isPlanReviewError,
    resumeQuota,
    retryCi,
    updateEpic,
    mergePr,
    interruptSession,
    promoteSessionPostgres,
    ApiError,
    setShelved,
    setReadyToMerge,
    MergeRefusedError,
  } from "#lib/api.js";
  import { prMergeAvailable } from "./pr-badge";
  import { basename } from "#lib/basename.js";
  import { repoSettingsWindow } from "#lib/repo-settings-window.svelte.js";
  import { mergeConfirmFromGit } from "./merge-confirm";
  import { MergeConfirmFlow } from "./merge-confirm-flow.svelte";
  import MergeConfirmHost from "./MergeConfirmHost.svelte";
  import SessionMenu from "./SessionMenu.svelte";
  import { sessionMenuState, type SessionMenuInput } from "./context-menu/session-menu";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import TaskIdButton from "./TaskIdButton.svelte";
  import { longPress } from "./longpress";
  import { inMergeQueue, isMerging } from "./merge-train";
  import StatusPip from "./StatusPip.svelte";
  import TimePopover from "./TimePopover.svelte";
  import ActivityFuse from "./ActivityFuse.svelte";
  import Stepper from "./Stepper.svelte";
  import { reviews, planGates } from "#lib/reviews.svelte.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { isDecommissioning } from "#lib/decommissioning.svelte.js";
  import { projectIcons } from "#lib/projectIcons.svelte.js";
  import { openBrowserPopout } from "#lib/browserView.js";
  import { m } from "#lib/paraglide/messages.js";
  import { formatAgo, formatTokens, statusLabel } from "#lib/format.js";
  import { fuseState } from "#lib/fuse.js";
  import { formatUnits } from "#lib/components/usage/format.js";
  import { isColdResume } from "#lib/cold-resume.js";
  import { sessionEnvironment } from "#lib/session-env.js";
  import {
    effortSwitchExplanation,
    effortSwitchLine,
    effortSwitchState,
    goFailedMessage,
  } from "#lib/effort-switch.js";
  import { coldResumeExplanation, epicRunStoppedExplanation } from "#lib/tooltips/explanations.js";
  import type { TooltipContent } from "#lib/tooltips/content.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import IntegratedChildNote from "./herd/IntegratedChildNote.svelte";
  import type { IntegratedNoteInput } from "#lib/integrated-child-note.js";
  import type { StageTag } from "./herd-repo-groups";
  import { onDestroy, untrack } from "svelte";
  import UnitRowRight from "./unit-row/UnitRowRight.svelte";
  import PulseLine from "./PulseLine.svelte";
  import { sessionPulse } from "#lib/session-pulse.js";
  import { buildQueues } from "#lib/buildQueues.svelte.js";
  import { steerLogRefreshKey, steerLogs } from "#lib/steerLogs.svelte.js";
  import RemoteConnectionNote from "./RemoteConnectionNote.svelte";
  import { remoteActionMessage } from "#lib/remote-sessions.js";
  import { rowHold, epicStartTarget } from "#lib/hold-row.js";
  import { holdAwaitsOperator, holdIsOperatorRequest } from "#lib/hold.js";
  import { answerGhPermissionRequest } from "#lib/gh-grant.js";
  import { checksCleared } from "#lib/checks-cleared.js";
  import {
    REVEAL_PX,
    fullSwipeThreshold,
    releaseOutcome,
    pressDecom,
    swipeGesture,
    type SwipeCallbacks,
    type DecomState,
  } from "./swipe";

  let {
    session,
    selected,
    jumpFlash = false,
    nowMs,
    onselect,
    git,
    activity,
    previewPort = null,
    previewServeFailed = false,
    onpreview,
    onopenbrowser,
    ondecommission,
    onrename,
    onamend,
    onrelaunch,
    onrelaunchElsewhere,
    onvariant,
    onreplace,
    oncleanTerminal,
    onaskassistant,
    onjumpissue = undefined,
    repoFilter = undefined,
    onrepofilter,
    workingBlocked = {},
    backgroundBusy = {},
    liveness = undefined,
    quotaKind = null,
    hold = undefined,
    epics = {},
    onackmanualsteps,
    onshowowed,
    showModel = true,
    showCli = true,
    heavySlot = null,
    integrated = undefined,
    stageTag = null,
  }: {
    session: Session;
    selected: boolean;
    // A global jump just landed here (see herd-jump.ts): outline the row for a moment so
    // the eye finds it after the rail scrolled. Transient — the page clears it after ~1.5s.
    jumpFlash?: boolean;
    nowMs: number;
    onselect: (id: string, source?: "card") => void;
    git?: GitState;
    // live per-session signal (activity fuse); undefined until first event
    activity?: SessionActivity;
    // live preview-listener port; non-null surfaces the Preview badge (server-driven, no iframe inference)
    previewPort?: number | null;
    // true when the server's tailscale serve registration failed; surfaces a degraded (amber) badge
    previewServeFailed?: boolean;
    // Preview badge clicked → select this session + open its Viewport preview pane
    onpreview?: (id: string, target?: "inline" | "tab") => void;
    // Login Request (#2882) "Open browser" CTA → select this session + open its Browser tab
    onopenbrowser?: (id: string) => void;
    // when provided, the row gains a decommission affordance — coarse pointers get
    // the left-swipe gesture, fine pointers a hover-revealed ✕ button, and the
    // right-click / long-press session menu offers it on both
    ondecommission?: (id: string) => void;
    // when provided, the right-click / long-press session menu gains a Rename action
    onrename?: (id: string) => void;
    /** Open the amend-task dialog for this session (#2225). */
    onamend?: (id: string) => void;
    // when provided, the right-click / long-press session menu gains a two-step armed
    // Relaunch action (spawns a fresh replacement + decommissions this session)
    onrelaunch?: (id: string, overrides?: RelaunchOverrides) => void;
    // when provided, the session menu gains a one-click "Relaunch elsewhere" item that
    // opens the new-task composer pre-filled from this session (cross-repo relaunch)
    onrelaunchElsewhere?: (id: string) => void;
    // when provided, the session menu gains "Start as variant…" / "Continue with…" items that open
    // the provider/model picker anchored at the passed coords (comparison experiments)
    onvariant?: (id: string, anchor: { x: number; y: number }) => void;
    onreplace?: (id: string, anchor: { x: number; y: number }) => void;
    // when provided, the session menu gains a "Clean terminal in main repo" item (repo-scoped:
    // the handler receives repoPath, not the session id). Hidden on a terminal row itself.
    oncleanTerminal?: (repoPath: string) => void;
    // when provided, the session menu gains an "Ask the assistant" item (#1446): the handler receives
    // the desig to ask about. Hidden on a terminal row (no agent to ask about) and an archived one.
    onaskassistant?: (desig: string) => void;
    /** "Go to #N" in the session menu (#3892): open the Repos overview on the session's issue, in
     *  its epic when `epicParent` names one. Absent → no item. */
    onjumpissue?: (repoPath: string, issueNumber: number, epicParent: number | null) => void;
    // active page-level repo filter (selected repo paths); drives the icon's pressed state
    repoFilter?: ReadonlySet<string>;
    // when provided, clicking the inline repo emoji scopes the herd to this repo. Always a
    // plain (non-additive) select — reset to this one repo (Shift multi-select lives on the
    // RepoSwitcher pills, not the card emoji).
    onrepofilter?: (repoPath: string, additive: boolean) => void;
    // working-while-blocked display flags (whole store map); feeds displayStatus only
    workingBlocked?: Record<string, boolean>;
    // background-busy display flags (store map) — upgrades a resting session to "running"
    backgroundBusy?: Record<string, boolean>;
    // this session's agent liveness; "stranded" triggers the distinct "agent died — revive" framing (#1630)
    liveness?: LivenessState;
    // quota block kind for this session; non-null surfaces the quota badge
    quotaKind?: "rework" | "review" | "error" | "plan" | null;
    // hold reason for this session; when present renders a muted "why parked" subline
    hold?: HoldReason;
    // live epics keyed `${repoPath}#${parentIssueNumber}` — the epic-run-stopped tooltip's tally
    epics?: Record<string, Epic>;
    // when provided, the manual-steps chip gains an "Ack" CTA that clears the auto-merge gate (#1060)
    onackmanualsteps?: (id: string) => void;
    // when provided, the manual-steps chip becomes a button that opens the Owed lens (#1275)
    onshowowed?: (id: string) => void;
    /** Print the model segment. The rail passes false when every session on display runs the same
     *  model, where repeating one word down every row tells the operator nothing (see modelsMixed).
     *  Defaults to TRUE: a row rendered outside a list has no peers to compare against, so showing
     *  the model is the only honest standalone behaviour. */
    showModel?: boolean;
    /** Print the CLI chip. The rail passes false when every session on display runs the same CLI,
     *  where the chip repeats one word down every row (see providersMixed). Defaults to TRUE for
     *  the same reason as {@link showModel}. */
    showCli?: boolean;
    /** The host-wide heavy-check slot (#3181): the card's now-line shows this session's part in it. */
    heavySlot?: HeavySlotSnapshot | null;
    /** #3016: its epic integrated this session's PR — the row says so, and for one on another
     *  machine how its settle there stands. */
    integrated?: IntegratedNoteInput;
    /** Repo layout (#4228): the row's stage, where no stage heading above it says so. */
    stageTag?: StageTag | null;
  } = $props();

  // Every status-driven DISPLAY branch below reads this, not session.status: a
  // working-while-blocked session gets the full working treatment. Behavioral
  // reads (canResume) stay on the raw status.
  const dStatus = $derived(displayStatus(session, workingBlocked, backgroundBusy));
  // An agent waiting on a Login Request / gh permission request sits inside a long-polling tool
  // call, so herdr reports it running — but it is the operator's turn. The row's LOOK (pip, rule,
  // fuse, wash, caret, menu line) reads blocked; behavioral gates (Stop, stepper) keep dStatus.
  const shownStatus = $derived(hold && holdIsOperatorRequest(hold) ? "blocked" : dStatus);

  // The agent has stopped and awaits a DIRECT operator action → a subordinate red
  // card wash (--wash-attention). See holdAwaitsOperator for the (deliberately
  // narrow, agency-based) hold set. Two gates keep the wash honest:
  //  - dStatus !== "running": a mid-turn session is the ACTOR, not waiting on you.
  //    The server emits some operator-waiting holds (notably plan-rework) for a
  //    still-running planning session that is actively addressing the requested
  //    changes — that is the agent's turn, so it must not read as "you're up".
  //    Using dStatus (not raw status) also excludes a working-while-blocked session
  //    (display-running, shows the amber working pip), keeping the wash in step with
  //    the pip rather than fighting it.
  //  - !readyToMerge: a green ✓ (actionable-complete) card never takes a red wash
  //    under it (Four-Light Rule).
  const awaitsOperator = $derived(
    !session.readyToMerge && shownStatus !== "running" && !!hold && holdAwaitsOperator(hold),
  );

  // repo the unit works in — the last path segment of its repoPath (e.g. "community-map")
  const repoName = $derived(session.repoPath.split("/").filter(Boolean).at(-1) ?? session.repoPath);

  // True when an un-acked, non-POST-MERGE manual step holds this session's auto-merge (#1060).
  // POST-MERGE-only steps never gate, so they show the chip but no Ack CTA. Mirrors the server
  // hasBlockingManualSteps predicate (src/automerge-core.ts).
  const hasBlockingManualSteps = $derived(
    session.manualStepsAckedAt == null && session.manualSteps.some((s) => !s.postMerge),
  );
  // Terminal (merged/closed) cards no longer have an auto-merge gate to clear, so the
  // Ack CTA is moot there (#1478). Merged additionally gets a verb label on the count
  // chip since it's now the actual resolution route (→ Owed lens).
  const isMerged = $derived(git?.state === "merged");
  const isTerminal = $derived(git?.state === "merged" || git?.state === "closed");
  // Verb label on merged cards (the count chip is the resolution route → Owed); neutral count
  // elsewhere. Extracted from the template to keep it under the complexity bar.
  const manualStepsChipLabel = $derived(
    isMerged
      ? m.unitrow_resolve_manual_steps({ count: session.manualSteps.length })
      : m.unitrow_manual_steps({ count: session.manualSteps.length }),
  );
  const showAckCta = $derived(hasBlockingManualSteps && !isTerminal && !!onackmanualsteps);
  const repoIcon = $derived(projectIcons.iconFor(session.repoPath));
  const repoFiltered = $derived(repoFilter?.has(session.repoPath) ?? false);
  // Model + effort, resolved observed → configured → default (see sessionEnvironment). The card and
  // the session status bar share this one resolver so they can never disagree about the same run.
  const environment = $derived(sessionEnvironment(session, activity));
  // Suppressing the model can leave nothing to print (an unknown effort renders no segment of its
  // own — the ordinary Claude case), so the leading separator hangs off the text rather than the
  // template: `TASK-01 ·` with nothing after it is the one regression this gate can produce. The
  // effort's hover tip still names the model when its inline label is hidden.
  const environmentText = $derived(
    (showModel ? environment.segments : environment.effort ? [environment.effort] : []).join(" · "),
  );
  const environmentSuffix = $derived(environmentText ? ` · ${environmentText}` : "");
  function toggleRepoFilter() {
    // Non-additive: a plain click resets the filter to this repo (or clears it when this repo
    // is already the sole selection — handled by the page's nextRepoFilter).
    onrepofilter?.(session.repoPath, false);
  }

  const swipe = $derived(!!ondecommission && coarse.current);

  const PREVIEW_CHOICE_WIDTH = 150;
  const PREVIEW_CHOICE_FALLBACK_HEIGHT = 64;
  const PREVIEW_CHOICE_MARGIN = 8;
  const PREVIEW_CHOICE_GAP = 4;
  let previewChoice = $state<{ top: number; left: number; anchor: HTMLElement } | null>(null);
  let previewChoiceEl = $state<HTMLElement | null>(null);

  function previewChoicePosition(anchor: HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    const viewportWidth = typeof window === "undefined" ? rect.right : window.innerWidth;
    const viewportHeight = typeof window === "undefined" ? rect.bottom : window.innerHeight;
    const choiceRect = previewChoiceEl?.getBoundingClientRect();
    const choiceWidth = choiceRect?.width ?? PREVIEW_CHOICE_WIDTH;
    const choiceHeight = choiceRect?.height ?? PREVIEW_CHOICE_FALLBACK_HEIGHT;
    const belowTop = rect.bottom + PREVIEW_CHOICE_GAP;
    const aboveTop = rect.top - PREVIEW_CHOICE_GAP - choiceHeight;
    const maxTop = Math.max(
      PREVIEW_CHOICE_MARGIN,
      viewportHeight - PREVIEW_CHOICE_MARGIN - choiceHeight,
    );
    const preferredTop =
      belowTop + choiceHeight <= viewportHeight - PREVIEW_CHOICE_MARGIN ? belowTop : aboveTop;
    return {
      top: Math.max(PREVIEW_CHOICE_MARGIN, Math.min(preferredTop, maxTop)),
      left: Math.max(
        PREVIEW_CHOICE_MARGIN,
        Math.min(rect.right - choiceWidth, viewportWidth - PREVIEW_CHOICE_MARGIN - choiceWidth),
      ),
      anchor,
    };
  }

  function togglePreviewChoice(anchor: HTMLElement) {
    previewChoice = previewChoice?.anchor === anchor ? null : previewChoicePosition(anchor);
  }

  $effect(() => {
    if (previewPort == null) closePreviewChoice();
  });

  $effect(() => {
    if (!previewChoice || !previewChoiceEl) return;
    const next = previewChoicePosition(previewChoice.anchor);
    if (next.top !== previewChoice.top || next.left !== previewChoice.left) previewChoice = next;
  });

  function closePreviewChoice() {
    previewChoice = null;
  }

  function choosePreview(target: "inline" | "tab") {
    closePreviewChoice();
    onpreview?.(session.id, target);
  }

  function onPreviewChoiceKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") closePreviewChoice();
    e.stopPropagation();
  }

  $effect(() => {
    if (!previewChoice) return;
    const onPointerDown = (e: PointerEvent) => {
      const choice = previewChoice;
      if (!choice) return;
      const target = e.target as Node;
      if (previewChoiceEl?.contains(target) || choice.anchor.contains(target)) return;
      closePreviewChoice();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePreviewChoice();
    };
    const onReposition = () => {
      if (previewChoice) previewChoice = previewChoicePosition(previewChoice.anchor);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  });

  // gesture state
  let offset = $state(0); // px the row is slid left (negative); 0 = closed
  let dragging = $state(false); // finger down + tracking x → suppress snap transition
  let rowWidth = $state(0); // bound from .swipe-wrap; full-swipe range + threshold
  // dragged far enough that releasing decommissions outright (full swipe)
  const fullSwipe = $derived(rowWidth > 0 && offset <= -fullSwipeThreshold(rowWidth));
  let fullTimer: ReturnType<typeof setTimeout> | undefined;

  // arm/confirm state for the revealed action
  let decom = $state<DecomState>("idle");
  let armTimer: ReturnType<typeof setTimeout> | undefined;

  function disarm() {
    clearTimeout(armTimer);
    decom = "idle";
  }
  function close() {
    offset = 0;
    disarm();
    if (openRow === close) openRow = null;
  }
  function openReveal() {
    if (openRow && openRow !== close) openRow();
    offset = -REVEAL_PX;
    openRow = close;
  }

  function setOffset(px: number) {
    const wasFull = fullSwipe;
    offset = px;
    if (fullSwipe && !wasFull) navigator.vibrate?.(8); // haptic tick on crossing in (no-op on iOS)
  }

  function release(cancelled: boolean) {
    const outcome = releaseOutcome(offset, rowWidth, cancelled);
    if (outcome === "open") return openReveal();
    if (outcome === "closed") return close();
    // full swipe: let the row finish sliding out, then decommission. The page's
    // open-PR dialog / undo toast are the confirmation; the row stays in the store
    // during the undo window, so close it back like pressDecommission does.
    if (openRow && openRow !== close) openRow();
    offset = -rowWidth;
    clearTimeout(fullTimer);
    fullTimer = setTimeout(() => {
      ondecommission?.(session.id);
      close();
    }, 180);
  }

  const swipeCb: SwipeCallbacks = {
    current: () => offset,
    maxOffset: () => rowWidth || REVEAL_PX,
    onOffset: setOffset,
    onDragging: (b) => (dragging = b),
    onRelease: release,
    requestClose: close,
  };

  function pressDecommission() {
    const { state, fire } = pressDecom(decom);
    decom = state;
    if (state === "armed") {
      clearTimeout(armTimer);
      armTimer = setTimeout(disarm, 3000);
    }
    if (fire) {
      clearTimeout(armTimer);
      ondecommission?.(session.id);
      close(); // row will drop from the store; close defensively
    }
  }

  onDestroy(() => {
    clearTimeout(armTimer);
    clearTimeout(fullTimer);
    clearTimeout(tipTimer);
    clearTimeout(goArmTimer);
    clearTimeout(retryArmTimer);
    clearTimeout(epicArmTimer);
    clearTimeout(grantArmTimer);
    if (openRow === close) openRow = null;
  });

  const reviewing = $derived(reviews.isReviewing(session.id));
  const idleOpenCleared = $derived(
    git?.state === "open" &&
      checksCleared(git.checks, git.noCi) &&
      session.status !== "running" &&
      session.status !== "blocked" &&
      !reviewing,
  );
  const changesRequested = $derived(idleOpenCleared && !!git?.reviewBlock);
  const branchProtectionBlocked = $derived(
    idleOpenCleared && !git?.reviewBlock && git?.mergeStateStatus === "blocked",
  );

  // plan-gate row state. NOTE: `reviewing` above is the CRITIC store (reviews.isReviewing) —
  // this is the PLAN-GATE reviewer flag, a DIFFERENT store. Do not reuse the name `reviewing`.
  // Named `holdRow` (not `row`): the `{#snippet row()}` below already owns that identifier.
  const planGate = $derived(planGates.map[session.id]);
  const planReviewing = $derived(planGates.isReviewing(session.id));
  const holdRow = $derived(rowHold(session, planGate, planReviewing, hold));
  // #3434: a withheld Go (effort switch busy/unconfirmed) or an unrestored planning effort.
  const effortSwitch = $derived(effortSwitchState(session, planGate));

  // Go two-step arm (distinct names from decommission's armTimer/disarm above): releasing an
  // approved plan gate is irreversible (starts execution), so the first click only arms.
  let goArmed = $state(false);
  let goArmTimer: ReturnType<typeof setTimeout> | undefined;
  function disarmGo() {
    clearTimeout(goArmTimer);
    goArmed = false;
  }

  // Retry CI also arms on first click (it touches CI), self-disarming after a few seconds — the
  // same two-step ActionRunRow's rerun uses. Separate from the Go arm (distinct action + copy).
  let retryArmed = $state(false);
  let retryArmTimer: ReturnType<typeof setTimeout> | undefined;
  function disarmRetry() {
    clearTimeout(retryArmTimer);
    retryArmed = false;
  }

  // Start/Resume epic arms too (#2735): starting a run spawns agents and spends usage.
  let epicArmed = $state(false);
  let epicArmTimer: ReturnType<typeof setTimeout> | undefined;
  function disarmEpic() {
    clearTimeout(epicArmTimer);
    epicArmed = false;
  }

  // Grant arms too (#4119): it widens the session's GitHub token, and the row doesn't show the
  // files the push touches. Deny is harmless and sends on one click.
  let grantArmed = $state(false);
  let grantArmTimer: ReturnType<typeof setTimeout> | undefined;
  function disarmGrant() {
    clearTimeout(grantArmTimer);
    grantArmed = false;
  }

  let ctaBusy = $state(false);

  function onGrantCta() {
    if (!grantArmed) {
      grantArmed = true;
      clearTimeout(grantArmTimer);
      grantArmTimer = setTimeout(disarmGrant, 3000);
      return;
    }
    disarmGrant();
    void answerGh("granted");
  }

  async function answerGh(outcome: "granted" | "denied") {
    if (ctaBusy) return;
    ctaBusy = true;
    // Never throws; the request (and the CTA) clears when the WS update arrives.
    const r = await answerGhPermissionRequest(session.id, outcome);
    ctaBusy = false;
    if (!r.ok) toasts.info(r.error, { alert: true, key: `hold-cta:gh:${session.id}` });
  }

  // Armed "Go?" / "Retry CI?" swaps in for the plain label; kept in the script so the .u-hold
  // template stays under the Svelte-template complexity bar (the block lives in holdSubline).
  const ctaLabel = $derived(
    holdRow.action?.kind === "go" && goArmed
      ? m.hold_cta_go_arm()
      : holdRow.action?.kind === "retry-ci" && retryArmed
        ? m.hold_cta_retry_ci_arm()
        : holdRow.action?.kind === "gh-grant" && grantArmed
          ? m.hold_cta_gh_grant_arm()
          : holdRow.action?.kind === "epic-start" && epicArmed
            ? hold?.params?.leadEpic != null
              ? m.hold_cta_epic_resume_arm()
              : m.hold_cta_epic_start_arm()
            : (holdRow.action?.label ?? ""),
  );

  function onHoldCta(e: MouseEvent) {
    e.stopPropagation();
    const a = holdRow.action;
    if (!a) return;
    if (a.kind === "go") {
      if (!goArmed) {
        goArmed = true;
        clearTimeout(goArmTimer);
        goArmTimer = setTimeout(disarmGo, 3000);
        return;
      }
      disarmGo();
      void doGo();
    } else if (a.kind === "retry-ci") {
      if (!retryArmed) {
        retryArmed = true;
        clearTimeout(retryArmTimer);
        retryArmTimer = setTimeout(disarmRetry, 4000);
        return;
      }
      disarmRetry();
      void doRetryCi();
    } else if (a.kind === "gh-grant") onGrantCta();
    else if (a.kind === "epic-start") onEpicCta();
    else if (a.kind === "rereview") void doReview();
    else if (a.kind === "resume") void doResume();
    else if (a.kind === "answer") openPlanPanel();
    else if (a.kind === "reply") onselect(session.id);
    else if (a.kind === "browser") (onopenbrowser ?? onselect)(session.id);
  }

  async function doGo(skipEffortSwitch = false) {
    if (ctaBusy) return;
    // The row shows no plan, so it releases only the approved one (#4814). An edited plan has to be
    // read in the panel first.
    if (!planGate) return openPlanPanel();
    ctaBusy = true;
    try {
      // !ok on 409, no throw; rejects on network error. A withheld Go (#3434) names its cause.
      const res = await releasePlanGate(session.id, {
        planHash: planGate.planHash,
        ...(skipEffortSwitch && { skipEffortSwitch: true }),
      });
      if (!res.ok) {
        toasts.info(goFailedMessage(res.code), {
          alert: true,
          key: `hold-cta:go:${session.id}`,
        });
        if (res.code === "plan_changed") openPlanPanel();
      }
      // No optimistic hide: the CTA disappears only when the WS gate/planPhase update arrives.
    } catch {
      toasts.info(m.hold_cta_go_failed(), {
        alert: true,
        key: `hold-cta:go:${session.id}`,
      });
    } finally {
      ctaBusy = false;
    }
  }

  async function doReview() {
    if (ctaBusy || planReviewing) return;
    ctaBusy = true;
    try {
      const status = await reviewPlan(session.id);
      // A real run either way; "started-at-cap" warns that its findings won't be re-sent (#1759).
      if (status === "started-at-cap")
        // 12s + hover-pause (alert), not the 4s notice tier: this warns that the run the
        // operator just paid for will not deliver its findings. Keyed so repeat clicks replace.
        toasts.info(m.plangate_review_at_cap(), {
          alert: true,
          key: `review-plan-at-cap:${session.id}`,
        });
      else if (status === "started") toasts.info(m.plangate_review_started());
      else if (status === "plan-unavailable" && !planGates.isReviewing(session.id))
        toasts.info(m.gitrail_review_plan_unavailable());
      else if (status === "skipped" && !planGates.isReviewing(session.id))
        toasts.info(m.plangate_review_skipped_stalled());
      else if (isPlanReviewError(status))
        toasts.info(m.gitrail_review_plan_failed(), {
          alert: true,
          key: `hold-cta:review:${session.id}`,
        });
    } catch {
      toasts.info(m.gitrail_review_plan_failed(), {
        alert: true,
        key: `hold-cta:review:${session.id}`,
      });
    } finally {
      ctaBusy = false;
    }
  }

  async function doResume() {
    if (ctaBusy) return;
    ctaBusy = true;
    try {
      const { status } = await resumeQuota(session.id);
      // resumed → nothing (the WS gate update clears the row). A row has no inline outcome
      // surface (unlike PlanPanel's quotaOutcome), so surface non-success as a transient toast.
      if (status !== "resumed") toasts.info(m.hold_cta_resume_failed());
    } catch {
      toasts.info(m.hold_cta_resume_failed());
    } finally {
      ctaBusy = false;
    }
  }

  // Retry CI: the ci-red hold carries the PR number; the server resolves that PR head's latest
  // failed run and reruns its failed jobs. `unsupported` (non-GitHub forge) / `no-run` (nothing to
  // retry) are expected outcomes → transient info; a genuine failure (throw) is a 12s alert.
  async function doRetryCi() {
    const pr = hold?.params?.pr;
    if (ctaBusy || pr == null) return;
    ctaBusy = true;
    try {
      const { ok, reason } = await retryCi(session.repoPath, pr);
      if (ok) toasts.info(m.hold_cta_retry_ci_started());
      else if (reason === "unsupported") toasts.info(m.hold_cta_retry_ci_unsupported());
      else if (reason === "no-run") toasts.info(m.hold_cta_retry_ci_no_run());
    } catch {
      toasts.info(m.hold_cta_retry_ci_failed(), {
        alert: true,
        key: `hold-cta:retry-ci:${session.id}`,
      });
    } finally {
      ctaBusy = false;
    }
  }

  // First click arms, the second starts the run.
  function onEpicCta() {
    if (!epicArmed) {
      epicArmed = true;
      clearTimeout(epicArmTimer);
      epicArmTimer = setTimeout(disarmEpic, 4000);
      return;
    }
    disarmEpic();
    void doEpicStart();
  }

  // Start (or resume) the epic run that would integrate this child's ready PR. No optimistic hide:
  // the hold clears when the WS epic:update / session:hold arrives.
  async function doEpicStart() {
    const epic = hold ? epicStartTarget(hold) : null;
    if (ctaBusy || epic == null) return;
    ctaBusy = true;
    try {
      await updateEpic(session.repoPath, epic, { status: "running" });
    } catch {
      toasts.info(m.hold_cta_epic_failed(), {
        alert: true,
        key: `hold-cta:epic:${session.id}`,
      });
    } finally {
      ctaBusy = false;
    }
  }

  // The epic-run-stopped line explains itself on hover (#2735).
  const holdTip = $derived.by((): TooltipContent | null => {
    const epic = hold?.code === "epic-run-stopped" ? hold.params?.epic : undefined;
    if (epic == null) return null;
    const live = epics[`${session.repoPath}#${epic}`];
    return epicRunStoppedExplanation({
      pr: hold?.params?.pr ?? null,
      epic,
      leadEpic: hold?.params?.leadEpic ?? null,
      integrated: live?.children.filter((c) => c.state === "merged").length,
      total: live?.children.length,
    });
  });

  let openPanelTick = $state(0);
  function openPlanPanel() {
    openPanelTick++;
  }

  // Progress verdict for the card's now-line and the status panel (session-pulse.ts).
  const pulse = $derived(
    sessionPulse({
      session,
      git,
      queue: buildQueues.map[session.id],
      steers: steerLogs.map[session.id],
      heavySlot,
      nowMs,
    }),
  );
  // A bare "working" without a queue step says nothing the status pip doesn't — no line then.
  const showPulseLine = $derived(!!pulse && (pulse.state !== "working" || !!pulse.step));
  const linePulse = $derived(showPulseLine ? pulse : null);
  // The line is showing the queue's live "Step N/M" — the badge strip then skips the queue segment.
  const queueStepLive = $derived(!!linePulse?.step);
  // The steer log has no push: re-read it whenever a steer is likely to have just happened.
  const steerLogKey = $derived(steerLogRefreshKey(session, git));
  $effect(() => {
    if (steerLogKey) void steerLogs.refresh(untrack(() => session.id));
  });

  // live signals (the activity fuse) only make sense while the agent works
  const live = $derived(shownStatus === "running");
  const merging = $derived(isMerging(session, nowMs) || inMergeQueue(git));
  // A working row has no pip: its moving bottom edge says "working". Ready and merging keep
  // theirs, since those override the status.
  const edgeOnly = $derived(live && !session.readyToMerge && !merging);
  // The bottom-edge fuse (fuse.ts) is decorative; its recency rides the aria-describedby chain
  // as text — "starting" before the first beat — led by the status word the pip no longer carries.
  const fuse = $derived(fuseState(activity, nowMs));
  const activityRecency = $derived.by(() => {
    const recency =
      activity && activity.lastActivityTs > 0
        ? m.activity_active({ ago: formatAgo(nowMs - activity.lastActivityTs) })
        : m.activity_starting();
    return edgeOnly
      ? m.unitrow_edge_status({
          status: m.statuspip_status_aria({ status: statusLabel(dStatus) }),
          recency,
        })
      : recency;
  });

  // The status slot renders only for merging / ready; every other state (incl.
  // running — the bottom edge carries that) shows nothing, so only then does
  // #u-status-{id} exist. Build the overlay's aria-describedby so it omits that id
  // when the slot is empty — no dangling IDREF.
  const describedBy = $derived(
    [
      `u-repo-${session.id}`,
      `u-sub-${session.id}`,
      showPulseLine ? `u-pulse-${session.id}` : null,
      live ? `u-act-${session.id}` : null,
      changesRequested ||
      branchProtectionBlocked ||
      isMerging(session, nowMs) ||
      inMergeQueue(git) ||
      session.readyToMerge ||
      stageTag
        ? `u-status-${session.id}`
        : null,
    ]
      .filter(Boolean)
      .join(" "),
  );

  // stepper conveys "how close to finishing" across the active lifecycle (not archived)
  const showStepper = $derived(
    dStatus === "running" || dStatus === "blocked" || dStatus === "done",
  );

  // Decommission is deferred behind an undo window: while it's open, the row is
  // doomed-but-still-present. Dim it so the operator sees it's on its way out — and keep it
  // dimmed while the commit runs, until session:archived drops the row.
  const decommissioning = $derived(toasts.pendingUndo(session.id) || isDecommissioning(session.id));

  // Right-click (desktop) / long-press (touch) opens a small action menu on the
  // card. Resume is the headline action for a session parked at a shell;
  // decommission rides along wherever the parent wired it.
  // Deliberately NOT liveness-gated (no claudeAlive arg, unlike the Viewport
  // header): the menu only opens on an explicit gesture, so it doesn't add bar
  // noise — and it stays the force-resume escape hatch should the /proc sweep
  // ever misreport a session as alive.
  // Never for a session mirrored from another machine: resume is not forwarded to it (#2765).
  const resumable = $derived(!session.host && canResume(session));
  // Stranded (herdr-restored husk): a daemon restart left this session's pane a bare shell (#1630).
  // Gets a distinct inline "agent died — revive" affordance instead of the quiet session-menu Resume.
  const stranded = $derived(isStrandedLiveness(liveness));
  // One view-model for the inline subline so the template renders a single snippet (no stranded-vs-hold
  // branch in the row markup): stranded wins, else the parked "why" line + its one-click CTA. A Login
  // Request also gets a Pop out CTA (#2896), opening its Browser View in a new browser tab.
  type SublineAction = {
    cls: string;
    title: string;
    label: string;
    run: (e: MouseEvent) => void;
    disabled: boolean;
  };
  const popoutAction = (): SublineAction => ({
    cls: "hold-cta--popout",
    title: m.hold_cta_popout_browser_title(),
    label: m.hold_cta_popout_browser(),
    run: (e) => {
      e.stopPropagation();
      openBrowserPopout(session.id);
    },
    disabled: false,
  });
  const ghDenyAction = (): SublineAction => ({
    cls: "hold-cta--gh-deny",
    title: m.hold_cta_gh_deny_title(),
    label: m.gh_request_deny(),
    run: (e) => {
      e.stopPropagation();
      disarmGrant();
      void answerGh("denied");
    },
    disabled: ctaBusy,
  });
  const holdActions = (): SublineAction[] => {
    const a = holdRow.action;
    if (!a) return [];
    const primary: SublineAction = {
      cls: `hold-cta--${a.kind}`,
      title: a.title,
      label: ctaLabel,
      run: onHoldCta,
      disabled: ctaBusy,
    };
    if (a.kind === "browser") return [primary, popoutAction()];
    return a.kind === "gh-grant" ? [primary, ghDenyAction()] : [primary];
  };
  // The withheld-Go line's two actions: plain Retry Go, or Go at planning effort (#3434). Both
  // release the plan gate, so each arms on its first click exactly like the row's Go CTA. A
  // restore notice is informational and carries none.
  let effortGoArmed = $state<"retry" | "planning" | null>(null);
  let effortGoArmTimer: ReturnType<typeof setTimeout> | undefined;
  function disarmEffortGo() {
    clearTimeout(effortGoArmTimer);
    effortGoArmed = null;
  }
  function onEffortGo(e: MouseEvent, which: "retry" | "planning") {
    e.stopPropagation();
    if (effortGoArmed !== which) {
      effortGoArmed = which;
      clearTimeout(effortGoArmTimer);
      effortGoArmTimer = setTimeout(disarmEffortGo, 3000);
      return;
    }
    disarmEffortGo();
    void doGo(which === "planning");
  }
  const effortSwitchActions = (): SublineAction[] =>
    effortSwitch?.kind === "withheld"
      ? [
          {
            cls: "hold-cta--go",
            title: m.effort_switch_retry_go_body(),
            label:
              effortGoArmed === "retry"
                ? m.effort_switch_retry_go_arm()
                : m.effort_switch_retry_go(),
            run: (e) => onEffortGo(e, "retry"),
            disabled: ctaBusy,
          },
          {
            cls: "hold-cta--go-planning",
            title: m.effort_switch_go_planning_body(),
            label:
              effortGoArmed === "planning"
                ? m.effort_switch_go_planning_arm()
                : m.effort_switch_go_planning(),
            run: (e) => onEffortGo(e, "planning"),
            disabled: ctaBusy,
          },
        ]
      : [];
  // The effort-switch line never masks a hold line that carries its own state or CTA (revising,
  // question, re-review, blocked, …): a withheld Go replaces only the plain Go line it stands in
  // for, and the not-restored notice shows only when the row has no hold line at all.
  const effortSwitchShown = $derived(
    !!effortSwitch &&
      (!holdRow.line || (effortSwitch.kind === "withheld" && holdRow.action?.kind === "go")),
  );
  const effortSwitchView = $derived(
    effortSwitch && effortSwitchShown
      ? {
          line: effortSwitchLine(effortSwitch),
          actions: effortSwitchActions(),
          stranded: false,
          tip: effortSwitchExplanation(effortSwitch),
        }
      : null,
  );
  const sublineView = $derived(
    stranded
      ? {
          line: m.stranded_agent_died(),
          actions: [
            {
              cls: "hold-cta--resume",
              title: m.stranded_revive_title(),
              label: m.stranded_revive(),
              run: reviveStrandedRow,
              disabled: ctaBusy,
            },
          ],
          stranded: true,
        }
      : (effortSwitchView ??
          (holdRow.line
            ? { line: holdRow.line, actions: holdActions(), stranded: false, tip: holdTip }
            : null)),
  );
  // Cold-resume marker (#2042). The Herd is where the operator PICKS which session to resume, so
  // the cost belongs here, before the click — not only in the status bar they reach afterwards.
  // `nowMs` is the Herd's own tick, so the chip appears when the cache actually expires.
  //
  // "cold · ≈3.1 units" means nothing on first meeting, and the native `title` it used to carry
  // never answered that — in practice it never even surfaced, because the chip sat unpositioned
  // under the `.unit-hit` overlay that swallows the hover (the same trap documented for the name
  // span above). `statusTip` is the row's own explanation affordance (the designation/environment
  // segment uses it): it raises the chip above that overlay, so hover opens the panel, a real
  // click PINS it, an outside click or a scroll dismisses it, and the prose reaches AT through
  // `aria-description`. Raising it is also what keeps a click on the chip from selecting the row —
  // selection lives on the sibling `.unit-hit` button, which the click can no longer reach
  // (statusTip's stopPropagation is belt-and-braces; nothing between here and `.unit` listens).
  // The chip stays a NON-FOCUSABLE <span>, so the action's focus-to-open path never fires on it —
  // a tab stop per cold card would be a lot of noise in a long Herd, and the row's own `.unit-hit`
  // overlay is the keyboard entry point (it carries `aria-describedby`). Escape still dismisses a
  // mouse-opened panel globally, and a PINNED one consumes the key so it can't also close a host
  // dialog (#2283). A GlossaryTerm is wrong for a different reason — its click presentation pushes
  // content down and would reflow the card.
  //
  // Shared structured explanation: cost first, then the choices before resuming.
  const coldResume = $derived(isColdResume(session, nowMs));
  const coldResumeChip = $derived(
    m.coldresume_chip({ units: formatUnits(session.resumeCostUnits ?? 0) }),
  );
  const coldResumeTip = $derived(
    coldResumeExplanation({
      context: formatTokens(session.contextTokens ?? 0),
      units: formatUnits(session.resumeCostUnits ?? 0),
    }),
  );

  // Relaunch is offered only for an in-flight task (see canRelaunch) AND only when the
  // parent wired a handler — never on a concluded/merged record, where it would spawn a
  // duplicate and tear down the finished row.
  const relaunchable = $derived(!!onrelaunch && canRelaunch(session, git, nowMs));
  // Relaunch as trusted: only for a session that actually ran confined (legacy null rows and
  // Codex, which is always unconfined, have nothing to drop).
  const relaunchTrustedAble = $derived(
    relaunchable &&
      session.agentProvider !== "codex" &&
      (session.sandboxApplied === "standard" || session.sandboxApplied === "autonomous"),
  );
  // Relaunch-elsewhere reuses the same eligibility as Relaunch, just routed to the
  // cross-repo composer instead of the in-place two-step arm.
  const relaunchElsewhereAble = $derived(!!onrelaunchElsewhere && canRelaunch(session, git, nowMs));
  // Variant / replace share Relaunch's eligibility — both spawn a fresh run from this session.
  // Never offer variant/replace on the experiment's comparison run — re-running its read-only
  // compare prompt as a "variant" is nonsensical, and a relaunch would strip its experiment role.
  const comparisonRow = $derived(session.experimentRole === "comparison");
  const variantable = $derived(!!onvariant && !comparisonRow && canRelaunch(session, git, nowMs));
  const replaceable = $derived(!!onreplace && !comparisonRow && canRelaunch(session, git, nowMs));
  // Merge PR: offered when the session's PR is eligible to merge — the SAME predicate PrBadge uses
  // (open, non-draft, mergeable, checks not failing), so the in-list menu and the badge never
  // disagree. The merge endpoint is session-scoped, so no parent callback is needed; the server
  // re-validates on merge (a stale-eligibility merge fails harmlessly → toast).
  const mergeable = $derived(prMergeAvailable(git));
  // Stop agent: offered only while the row reads as WORKING. dStatus (not raw status) is the gate
  // on purpose — a working-while-blocked session is mid-turn and shows the amber working pip, so
  // it is stoppable too. Everything else (idle / blocked-not-working / done / archived) has no turn
  // to cut short, and its pane may well be gone. Like Merge PR the endpoint is session-scoped, so
  // no parent callback is threaded — the row calls it and toasts the outcome itself.
  // A clean-terminal session's status never advances (no agent to reconcile), so it would
  // read "running" forever — and its pane must never receive the stop ESC anyway.
  // The background-busy upgrade is deliberately left out: that agent sits idle at its prompt, so
  // the ESC has no turn to cut short and does not stop the background shell.
  const stoppable = $derived(
    displayStatus(session, workingBlocked) === "running" && !session.terminal,
  );
  // Resolved here rather than as a ternary in the menu's input: UnitRow's template sits at its
  // grandfathered complexity cap (#855), and every inline conditional in the markup counts against
  // it. undefined is what hides the menu item.
  const onStop = $derived(stoppable ? stopFromMenu : undefined);
  // Same cap rationale: resolve the clean-terminal item outside the template. Hidden on a
  // terminal row (focusing itself is pointless).
  const cleanTerminalAble = $derived(!!oncleanTerminal && !session.terminal);
  const onCleanTerminal = $derived(cleanTerminalAble ? cleanTerminalFromMenu : undefined);
  // #3443: the repo settings window for this session's repo — grouped with the clean terminal under
  // "Repo · <name>", apart from the session's own actions.
  const repoSettingsAble = $derived(!!session.repoPath);
  // Same cap rationale for "Ask the assistant".
  const askable = $derived(
    !!onaskassistant &&
      !session.terminal &&
      session.archivedAt == null &&
      session.status !== "archived",
  );
  const onAskAssistant = $derived(askable ? askAssistantFromMenu : undefined);
  // Same cap rationale for promoting the session's Postgres clone to the repo template (#4240):
  // only while the session holds one (`postgresDb`, kept live by `session:postgres`).
  const promotable = $derived(
    !!session.postgresDb && session.archivedAt == null && session.status !== "archived",
  );
  // Same cap rationale for Shelve / Unshelve: any live local session.
  const shelvable = $derived(session.archivedAt == null && session.status !== "archived");
  // Same cap rationale for Mark ready: the PR ⋯ menu's predicate (open PR, agent not running or
  // blocked), plus an already-ready card so it can be unmarked here too.
  const readyAble = $derived(
    session.readyToMerge ||
      (git?.state === "open" && dStatus !== "running" && dStatus !== "blocked"),
  );
  // #3892: "Go to #N" for a session that works on an issue, "Open PR" for one with a PR (only a
  // safe http(s) URL).
  const jumpable = $derived(!!onjumpissue && session.issueNumber != null);
  const prUrl = $derived(git?.number != null ? firstSafeHttpUrl(git.url) : null);
  let hitEl = $state<HTMLButtonElement>();
  let elapsedEl = $state<HTMLSpanElement>();
  let menu = $state<{ x: number; y: number; opener: HTMLElement } | null>(null);
  // Returns whether a menu actually opened (so the long-press can decide whether to
  // swallow the trailing tap). No-ops when nothing to offer or one is already open.
  // A session mirrored from another machine (#2762) offers only what this server forwards to its
  // machine and the card has an item for (#2765): Stop, and Decommission while the machine is
  // connected (the machine group passes `ondecommission` only then). `menuActions` drops every
  // other item whatever a parent wired, and Resume is off in `resumable`. A disconnected machine's
  // row gets no menu at all.
  const remote = $derived(!!session.host);
  const hasMenu = $derived(
    remote
      ? session.connection?.state === "connected" && (stoppable || !!ondecommission)
      : mergeable ||
          readyAble ||
          stoppable ||
          resumable ||
          !!ondecommission ||
          !!onrename ||
          !!onamend ||
          relaunchable ||
          relaunchElsewhereAble ||
          variantable ||
          replaceable ||
          cleanTerminalAble ||
          repoSettingsAble ||
          askable ||
          shelvable ||
          jumpable ||
          !!prUrl,
  );
  // The menu's items, resolved here rather than in the template (template cap, #855): undefined is
  // what hides an item. A mirrored session gets only Stop and Decommission (see `remote`).
  const menuActions = $derived(
    remote
      ? {
          stop: onStop,
          decommission: ondecommission ? decommissionFromMenu : undefined,
        }
      : {
          ask: onAskAssistant,
          merge: mergeable ? mergeFromMenu : undefined,
          ready: readyAble ? readyFromMenu : undefined,
          stop: onStop,
          resume: resumable ? resumeFromMenu : undefined,
          amend: onamend ? amendFromMenu : undefined,
          rename: onrename ? renameFromMenu : undefined,
          shelve: shelvable ? shelveFromMenu : undefined,
          relaunch: relaunchable ? relaunchFromMenu : undefined,
          relaunchTrusted: relaunchTrustedAble ? relaunchTrustedFromMenu : undefined,
          relaunchElsewhere: relaunchElsewhereAble ? relaunchElsewhereFromMenu : undefined,
          variant: variantable ? variantFromMenu : undefined,
          replace: replaceable ? replaceFromMenu : undefined,
          promoteDb: promotable ? promoteDbFromMenu : undefined,
          jump: jumpable ? jumpFromMenu : undefined,
          cleanTerminal: onCleanTerminal,
          repoSettings: repoSettingsAble ? repoSettingsFromMenu : undefined,
          openPr: prUrl ? openPrFromMenu : undefined,
          decommission: ondecommission ? decommissionFromMenu : undefined,
        },
  );
  // The context line's state reads like the row: its display status, resting since the last
  // activity, and another machine's name.
  const menuState = $derived(
    sessionMenuState({
      status: shownStatus,
      readyToMerge: session.readyToMerge,
      idleSince: activity?.lastActivityTs || session.updatedAt,
      nowMs,
      host: session.host?.name,
    }),
  );
  const menuInput = $derived<Omit<SessionMenuInput, "repoStatus">>({
    desig: session.desig,
    title: session.name || session.prompt,
    state: menuState,
    ready: session.readyToMerge,
    shelved: !!session.shelved,
    issueNumber: session.issueNumber,
    prNumber: git?.number ?? null,
    repoName,
    host: session.host?.name,
    actions: menuActions,
  });
  function openMenuAt(x: number, y: number): boolean {
    if (menu || !hasMenu) return false;
    menu = { x, y, opener: hitEl! };
    return true;
  }
  function onContextMenu(e: MouseEvent) {
    if (!hasMenu) return; // nothing to offer → leave native menu
    e.preventDefault();
    openMenuAt(e.clientX, e.clientY);
  }
  async function resumeFromMenu() {
    menu = null;
    onselect(session.id); // focus it so the rebuilt terminal lands in view
    try {
      await resumeSession(session.id, true);
    } catch (error) {
      toasts.info(resumeFailureMessage(error, m.cardmenu_resume_failed({ name: session.name })));
    }
  }
  // Inline "Revive" from the stranded card affordance — force-resume the husk (#1630).
  async function reviveStrandedRow() {
    if (ctaBusy) return;
    ctaBusy = true;
    onselect(session.id); // focus it so the rebuilt terminal lands in view
    try {
      await resumeSession(session.id, true);
    } catch (error) {
      toasts.info(resumeFailureMessage(error, m.cardmenu_resume_failed({ name: session.name })));
    } finally {
      ctaBusy = false;
    }
  }
  // Merge from the card menu — mirrors PrBadge.doMerge's flow + toast contract, incl. the shared
  // `pr-merge:${id}` key so a badge merge and a menu merge of the same session dedupe into one
  // toast. One click: it only opens the merge confirmation (#2299).
  const mergeFlow = new MergeConfirmFlow();
  function mergeFromMenu() {
    menu = null;
    const ctx = mergeConfirmFromGit(git, basename(session.repoPath));
    if (!ctx) return;
    // Captured at dialog-open time: the confirmation is answered later, and the row's `session`
    // prop can rebind in between.
    const id = session.id;
    mergeFlow.open(ctx, async (confirm) => {
      try {
        await mergePr(id, { deleteBranch: true, confirm });
        toasts.info(m.prbadge_merged_toast({ number: ctx.number }), {
          key: `pr-merge:${id}`,
        });
      } catch (err) {
        if (err instanceof MergeRefusedError) throw err; // the flow reopens the re-stated dialog
        toasts.info(
          m.prbadge_merge_failed({
            reason: err instanceof Error ? err.message : m.prbadge_unknown_error(),
          }),
          { alert: true, key: `pr-merge:${id}` },
        );
      }
    });
  }
  // No optimistic patch: the server's `session:ready` WS event flips the card.
  async function readyFromMenu() {
    menu = null;
    const { id, name } = session;
    try {
      await setReadyToMerge(id, !session.readyToMerge);
    } catch {
      toasts.info(m.cardmenu_ready_failed({ name }), { alert: true, key: `session-ready:${id}` });
    }
  }
  // "Stop agent" — a lone ESC to this session's pane (#1995). One click, no arm: it is exactly what
  // pressing Esc in the terminal does, and it is reversible (the operator can steer again at once).
  // Both outcomes toast, keyed per session so repeated taps collapse into one: a success is
  // otherwise invisible from a card you are not watching, and a 404 (the pane died between render
  // and click) is a NORMAL result, so it surfaces as an alert toast, never an unhandled rejection.
  async function shelveFromMenu() {
    menu = null;
    const next = !session.shelved;
    try {
      await setShelved(session.id, next);
    } catch {
      toasts.info(
        next
          ? m.cardmenu_shelve_failed({ name: session.name })
          : m.cardmenu_unshelve_failed({ name: session.name }),
        { alert: true, key: `session-shelve:${session.id}` },
      );
    }
  }

  async function promoteDbFromMenu() {
    menu = null;
    const { id, name } = session;
    const key = `postgres-promote:${id}`;
    try {
      await promoteSessionPostgres(id);
      toasts.info(m.cardmenu_promote_db_toast({ name, repo: repoName }), { key });
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      const text =
        code === "disabled"
          ? m.cardmenu_promote_db_failed_disabled()
          : code === "no-database"
            ? m.cardmenu_promote_db_failed_missing({ name })
            : m.cardmenu_promote_db_failed({ name });
      toasts.info(text, { alert: true, key });
    }
  }
  async function stopFromMenu() {
    menu = null;
    try {
      await interruptSession(session.id);
      toasts.info(m.cardmenu_stop_toast({ name: session.name }), {
        key: `session-interrupt:${session.id}`,
      });
    } catch (err) {
      // A session on another machine (#2765): say so when the stop never reached it.
      const remoteText = session.host ? remoteActionMessage(err, session.host.name) : null;
      toasts.info(remoteText ?? m.cardmenu_stop_failed({ name: session.name }), {
        alert: true,
        key: `session-interrupt:${session.id}`,
      });
    }
  }
  function decommissionFromMenu() {
    menu = null;
    ondecommission?.(session.id);
  }
  function renameFromMenu() {
    menu = null;
    onrename?.(session.id);
  }
  function amendFromMenu() {
    menu = null;
    onamend?.(session.id);
  }
  function relaunchFromMenu() {
    menu = null;
    onrelaunch?.(session.id);
  }
  function relaunchTrustedFromMenu() {
    menu = null;
    onrelaunch?.(session.id, { sandboxProfile: "trusted" });
  }
  function cleanTerminalFromMenu() {
    menu = null;
    oncleanTerminal?.(session.repoPath);
  }
  function repoSettingsFromMenu() {
    const opener = menu?.opener;
    menu = null;
    repoSettingsWindow.open(session.repoPath, { opener });
  }
  function askAssistantFromMenu() {
    menu = null;
    onaskassistant?.(session.desig);
  }
  function jumpFromMenu() {
    menu = null;
    if (session.issueNumber != null)
      onjumpissue?.(session.repoPath, session.issueNumber, session.epicParent ?? null);
  }
  function openPrFromMenu() {
    menu = null;
    if (prUrl) window.open(prUrl, "_blank", "noopener,noreferrer");
  }

  function relaunchElsewhereFromMenu() {
    menu = null;
    onrelaunchElsewhere?.(session.id);
  }
  // Hand the menu's anchor coords to the parent so it can open the picker in the same spot.
  function variantFromMenu() {
    const anchor = menu ? { x: menu.x, y: menu.y } : { x: 0, y: 0 };
    menu = null;
    onvariant?.(session.id, anchor);
  }
  function replaceFromMenu() {
    const anchor = menu ? { x: menu.x, y: menu.y } : { x: 0, y: 0 };
    menu = null;
    onreplace?.(session.id, anchor);
  }

  // Time-breakdown popover: the .unit-hit overlay is the row's only click/
  // keyboard surface, but its mouse trigger is bounds-gated to the wall-clock
  // (.elapsed) — onHitMove latches when the cursor enters/leaves the clock's
  // rect, arming the 450ms hover-intent once on enter (not on every move) so
  // sweeping the cursor across the list doesn't cascade popovers. Keyboard focus
  // on the card still reveals it immediately; the popover anchors to the clock.
  // The clock rect is measured once on card-enter and cached so the per-move
  // bounds test never reads layout; bounded staleness is fine (the clock barely
  // shifts during a hover, the popover anchors off a fresh read in tipShow, and
  // it closes on scroll/resize).
  let tipRect = $state<DOMRect | null>(null);
  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  let overClock = false; // pointer currently within the cached clock bounds
  let clockRect: DOMRect | null = null; // wall-clock bounds, cached on card-enter
  function tipShow(delay = 450) {
    if (remote) return; // its breakdown would read this machine's steer log (#2762)
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => (tipRect = elapsedEl?.getBoundingClientRect() ?? null), delay);
  }
  function tipHide() {
    clearTimeout(tipTimer);
    tipRect = null;
    overClock = false;
  }
  function onHitEnter() {
    clockRect = elapsedEl?.getBoundingClientRect() ?? null;
  }
  function onHitMove(e: MouseEvent) {
    const r = clockRect;
    const inside =
      !!r &&
      e.clientX >= r.left &&
      e.clientX <= r.right &&
      e.clientY >= r.top &&
      e.clientY <= r.bottom;
    if (inside === overClock) return;
    overClock = inside;
    if (inside) tipShow();
    else tipHide();
  }
</script>

{#snippet holdSubline()}
  {#if sublineView}
    <div class={["u-hold", { "u-stranded": sublineView.stranded }]}>
      {#if "tip" in sublineView && sublineView.tip}
        {const tip = $derived(sublineView.tip)}
        <!-- An explained line sits above .unit-hit (statusTip raises it), so it must select the
             row itself: `navigates` lets a click through (touch: first tap opens the tip). -->
        <button
          type="button"
          class="u-hold-text u-hold-explained"
          {@attach fromAction(statusTip, () => ({
            text: tip,
            placement: "right" as const,
            navigates: true,
          }))}
          onclick={(e) => {
            e.stopPropagation();
            onselect(session.id, "card");
          }}
        >
          {sublineView.line}
        </button>
      {:else}
        <span class="u-hold-text">{sublineView.line}</span>
      {/if}
      {#each sublineView.actions as a (a.cls)}
        <button
          type="button"
          class="hold-cta {a.cls}"
          title={a.title}
          disabled={a.disabled}
          onclick={a.run}
        >
          {a.label}
        </button>
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet row()}
  <div
    class={[
      "unit",
      {
        sel: selected,
        "jump-flash": jumpFlash,
        "awaits-operator": awaitsOperator,
        idle: dStatus === "idle" && !session.readyToMerge,
        decommissioning,
        "link-lost": session.connection?.state === "disconnected",
      },
    ]}
    data-unit-id={session.id}
    style="--rule:{session.readyToMerge ? 'var(--color-green)' : STATUS_COLOR[shownStatus]}"
  >
    <!-- no native title here (was repoPath): the TimePopover carries the repo
         path as its first line, and a native tooltip would double up with it -->
    <button
      bind:this={hitEl}
      class="unit-hit"
      type="button"
      aria-label={m.unit_open_aria({ name: session.name })}
      aria-describedby={describedBy}
      onclick={() => {
        tipHide();
        onselect(session.id, "card");
      }}
      oncontextmenu={(e) => {
        tipHide();
        onContextMenu(e);
      }}
      onmouseenter={onHitEnter}
      onmousemove={onHitMove}
      onmouseleave={tipHide}
      onfocus={() => {
        if (hitEl?.matches(":focus-visible")) tipShow(0);
      }}
      onblur={tipHide}
      onkeydown={(e) => {
        if (e.key === "Escape" && tipRect) tipHide();
      }}
      {@attach fromAction(longPress, () => ({ onTrigger: openMenuAt }))}
    ></button>
    {#if live}
      <span class="u-fuse"><ActivityFuse {fuse} /></span>
      <span class="sr-only" id="u-act-{session.id}">{activityRecency}</span>
    {/if}
    <div class="pip-col">
      {#if !edgeOnly}
        <StatusPip status={shownStatus} ready={session.readyToMerge} {merging} tip />
      {/if}
    </div>

    <div class="u-main">
      <div class="u-top">
        <!-- D5 (docs/design/mobile-herd): the emoji is an ~18x19px tap target — under iOS HIG
             44x44 AND under the hard WCAG 2.5.8 floor of 24x24. On a coarse pointer it drops to
             the plain, non-interactive branch below; the repo filter stays reachable through the
             REPOS sheet, which offers it at a conformant size. -->
        {#if repoIcon && onrepofilter && !coarse.current}
          <!-- The emoji doubles as the repo-filter toggle: hover names the repo,
               click narrows the herd to it, click again clears. role=button (not a
               nested <button> — the row overlay is a sibling button) raised above
               the .unit-hit overlay like the preview badge, with stopPropagation so
               the row's own select doesn't also fire. -->
          <span
            class="name-icon actionable"
            role="button"
            tabindex="0"
            title={repoName}
            aria-pressed={repoFiltered}
            aria-label={repoFiltered
              ? m.unitrow_repo_filter_clear_aria({ repo: repoName })
              : m.unitrow_repo_filter_aria({ repo: repoName })}
            onclick={(e) => {
              e.stopPropagation();
              toggleRepoFilter();
            }}
            onkeydown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                toggleRepoFilter();
              }
            }}
          >
            {repoIcon}
          </span>
        {:else if repoIcon}
          <!-- no title here: the .unit-hit overlay covers this span, so its own
               tooltip could never surface — the overlay's repoPath title serves
               the hover instead -->
          <span class="name-icon" aria-hidden="true">{repoIcon}</span>
        {/if}
        <span class="name">{session.name}</span>
      </div>
      <!-- A configured project emoji identifies the repo on its own, so it moves
           in front of the name and the repo line is dropped to save a row — but
           stays sr-only so the aria-describedby chain keeps announcing the repo.
           repoPath tooltip lives on .unit-hit (overlay covers this area), so it
           still surfaces on row hover either way. -->
      {#if repoIcon}
        <span class="sr-only" id="u-repo-{session.id}">{repoName}</span>
      {:else}
        <div class="u-repo" id="u-repo-{session.id}">
          <span class="repo-glyph" aria-hidden="true">▣</span>{repoName}
        </div>
      {/if}
      <div class="u-sub" id="u-sub-{session.id}">
        {session.prompt}
        {#if shownStatus === "running"}
          <span class="car" aria-hidden="true">▏</span>
        {/if}
      </div>
      <PulseLine pulse={linePulse} id="u-pulse-{session.id}" />
      <RemoteConnectionNote {session} {nowMs} />
      {@render holdSubline()}
    </div>

    <UnitRowRight
      {session}
      {selected}
      {onselect}
      {git}
      {nowMs}
      {ondecommission}
      {previewPort}
      {previewServeFailed}
      {onpreview}
      {quotaKind}
      {reviewing}
      {openPanelTick}
      {decom}
      coarsePointer={coarse.current}
      {pressDecommission}
      previewChoiceOpen={previewChoice?.anchor != null}
      onpreviewchoice={togglePreviewChoice}
      {showCli}
      {queueStepLive}
      {stageTag}
      bind:elapsedEl
    />

    <span class="meta">
      <span class="meta-text">
        <TaskIdButton {session} /><span
          class="meta-environment"
          {@attach fromAction(statusTip, () => ({ text: environment.tooltip }))}
        >
          {environmentSuffix}
        </span>
      </span>
      {#if coldResume}
        <span
          class="chip-cold-resume"
          {@attach fromAction(statusTip, () => ({ text: coldResumeTip, wide: true }))}
        >
          <span aria-hidden="true">⚠</span>
          {coldResumeChip}
        </span>
      {/if}
      {#if integrated}
        <IntegratedChildNote note={integrated} />
      {/if}
      {#if session.manualSteps.length > 0}
        {#if onshowowed}
          <button
            type="button"
            class="chip-manual-steps chip-manual-steps--link"
            title={m.unitrow_manual_steps_link()}
            onclick={(e) => {
              e.stopPropagation();
              onshowowed?.(session.id);
            }}
          >
            {manualStepsChipLabel}
          </button>
        {:else}
          <span
            class="chip-manual-steps"
            title={m.unitrow_manual_steps({ count: session.manualSteps.length })}
          >
            {m.unitrow_manual_steps({ count: session.manualSteps.length })}
          </span>
        {/if}
        {#if showAckCta}
          <button
            type="button"
            class="manual-steps-ack"
            title={m.unitrow_ack_manual_steps()}
            onclick={(e) => {
              e.stopPropagation();
              onackmanualsteps?.(session.id);
            }}
          >
            {m.unitrow_ack_manual_steps()}
          </button>
        {/if}
      {/if}
      {#if showStepper && !session.readyToMerge}
        <span class="meta-stepper">
          <Stepper
            sessionId={session.id}
            {git}
            readyToMerge={session.readyToMerge}
            planPhase={session.planPhase}
            onactivate={() => onselect(session.id, "card")}
          />
        </span>
      {/if}
    </span>
  </div>
{/snippet}

{#if swipe}
  <div
    class="swipe-wrap"
    style="--reveal:{Math.max(REVEAL_PX, -offset)}px"
    bind:clientWidth={rowWidth}
  >
    <div class="reveal" aria-hidden={offset === 0}>
      <button
        class={["decom", { armed: decom === "armed" || fullSwipe }]}
        type="button"
        tabindex={offset === 0 ? -1 : 0}
        onclick={pressDecommission}
        title={m.viewport_decommission_title()}
        aria-label={m.viewport_decommission_aria()}
      >
        {fullSwipe
          ? m.unitrow_swipe_release_decommission()
          : decom === "armed"
            ? m.viewport_confirm_decommission()
            : m.viewport_decommission()}
      </button>
    </div>
    <div
      class={["slider", { dragging }]}
      style="transform:translateX({offset}px)"
      {@attach fromAction(swipeGesture, () => swipeCb)}
    >
      {@render row()}
    </div>
  </div>
{:else}
  {@render row()}
{/if}

<MergeConfirmHost flow={mergeFlow} />

{#if menu}
  <SessionMenu
    x={menu.x}
    y={menu.y}
    opener={menu.opener}
    input={menuInput}
    repoPath={session.repoPath}
    onclose={() => (menu = null)}
  />
{/if}

{#if tipRect && !menu}
  <TimePopover
    {session}
    {git}
    {activity}
    {pulse}
    activityEdge={live}
    steers={steerLogs.map[session.id]}
    {nowMs}
    anchorRect={tipRect}
    onclose={tipHide}
  />
{/if}

{#if previewChoice && previewPort != null}
  <div
    class="preview-choice"
    role="dialog"
    aria-label={m.unitrow_preview_choice_label()}
    tabindex="-1"
    bind:this={previewChoiceEl}
    style="top:{previewChoice.top}px;left:{previewChoice.left}px"
    onclick={(e) => e.stopPropagation()}
    onkeydown={onPreviewChoiceKeydown}
  >
    <button type="button" class="preview-choice-btn" onclick={() => choosePreview("inline")}>
      {m.unitrow_preview_open_inline()}
    </button>
    <button type="button" class="preview-choice-btn" onclick={() => choosePreview("tab")}>
      {m.viewport_preview_open_new_tab()}
    </button>
  </div>
{/if}

<style>
  .unit {
    position: relative;
    display: grid;
    grid-template-columns: 16px 1fr;
    /* One column beside the pip at every width: the badge strip (`right`, rendered by
       UnitRowRight) is its own full-width row beneath the name+prompt, and the clock is
       pinned to the top-right corner. A right-hand badge rail used to stack taller than the
       content beside it and set the card height — and crushed the name to an ellipsis stub. */
    grid-template-areas:
      "pip main"
      "pip right"
      "pip meta";
    column-gap: 12px;
    row-gap: 3px;
    align-items: start;
    padding: 11px 14px;
    /* Ledger row: a hairline above each row is the only divider. No side borders and no
       per-row colour rule — the pip carries status, the cursor line (below) selection. */
    border: 0;
    border-top: 1px solid var(--color-line);
    border-radius: 0;
    cursor: pointer;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    width: 100%;
    transition: opacity 0.18s ease;
  }

  /* The activity fuse on a working row's bottom edge (ActivityFuse, fuse.ts): a 2px gauge the
     full width of the row whose fill — anchored at the left — every agent activity refills and
     that burns down to empty at the 8-min stall. It reads time since activity, not status (the
     pip carries that) or selection. Inside the padding box, so it sits on the row's bottom, just
     above the next row's hairline; above .unit-hit in paint order but pointer-transparent, so the
     row stays one click target. Its error notch spills past the row's bottom. */
  .u-fuse {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 2px;
    pointer-events: none;
  }

  /* deferred decommission: row is doomed but still listed during the undo
     window — fade it so it visibly recedes; restored instantly on UNDO */
  .unit.decommissioning {
    opacity: 0.4;
  }

  /* a mirrored session whose machine dropped (#3055): its state is the last one known, not the
     current one — dimmed among the live cards, its RemoteConnectionNote says since when */
  .unit.link-lost {
    opacity: 0.6;
  }

  /* Transparent overlay that IS the row's click/keyboard target — keeps the
     card a <div> so the interactive PlanGate badge can sit as a sibling instead
     of an (invalid) nested <button>. */
  .unit-hit {
    position: absolute;
    inset: 0;
    z-index: 0;
    width: 100%;
    margin: 0;
    padding: 0;
    border: 0;
    background: transparent;
    cursor: pointer;
    border-radius: inherit;
    font: inherit;
    color: inherit;
    /* a long-press opens the card menu — suppress iOS's text/callout gesture so it
       doesn't fight ours (the row has no selectable text anyway) */
    -webkit-touch-callout: none;
    user-select: none;
  }
  .unit-hit:focus-visible {
    outline: 1.5px solid var(--color-line-bright);
    outline-offset: -1.5px;
  }

  /* swipe-to-decommission (coarse pointer): the row slides left over a
     destructive action revealed behind it. */
  .swipe-wrap {
    position: relative;
    overflow: hidden;
  }

  .reveal {
    position: absolute;
    inset: 0 0 0 auto;
    /* REVEAL_PX (swipe.ts) — single source of truth — or the exposed width on a full swipe */
    width: var(--reveal);
    transition: width 0.18s ease; /* tracks the slider's snap back */
    display: flex;
    align-items: stretch;
    justify-content: stretch;
    background: color-mix(in srgb, var(--color-red) 16%, var(--color-panel));
  }

  .reveal .decom {
    flex: 1;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--color-red);
    font-family: inherit;
    font-size: var(--fs-micro);
    letter-spacing: 0.12em;
    line-height: 1.3;
    text-transform: uppercase;
    cursor: pointer;
    padding: 6px;
  }
  .reveal .decom.armed {
    background: color-mix(in srgb, var(--color-red) 26%, transparent);
    color: var(--color-ink-bright);
    font-weight: 600;
  }

  .slider {
    position: relative;
    background: var(--color-panel);
    /* vertical pans scroll the list natively; horizontal pans are ours */
    touch-action: pan-y;
    transition: transform 0.18s ease;
    will-change: transform;
  }
  .slider.dragging,
  .swipe-wrap:has(.slider.dragging) .reveal {
    transition: none;
  }

  .preview-choice {
    position: fixed;
    z-index: 60;
    min-width: 150px;
    max-height: calc(100dvh - 16px);
    overflow-y: auto;
    padding: 4px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    background: var(--color-panel);
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
  }
  .preview-choice-btn {
    margin: 0;
    padding: 5px 8px;
    border: 0;
    border-radius: 2px;
    background: transparent;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    text-align: left;
    cursor: pointer;
    white-space: nowrap;
  }
  .preview-choice-btn:hover,
  .preview-choice-btn:focus-visible {
    background: var(--color-hover);
    color: var(--color-ink-bright);
    outline: none;
  }

  @media (pointer: coarse) {
    .preview-choice-btn {
      min-width: 160px;
      min-height: 44px;
      padding: 10px 12px;
      font-size: var(--fs-base);
    }
  }

  .unit:hover {
    background: var(--color-hover);
  }

  /* Selection is the terminal's cursor line: one step brighter ground, framed by the row's
     own hairlines brightened above and below. --sel and --hover sit a few RGB steps apart in
     the dark theme, so the bright hairlines carry the cue at a glance (also against a row
     carrying the --wash-attention tint) without borrowing a status hue — selection is not a
     status. */
  .unit.sel {
    background: var(--color-sel);
    border-top-color: var(--color-line-bright);
    box-shadow: inset 0 -1px 0 var(--color-line-bright);
  }
  /* the fuse covers that bottom hairline: its bare track keeps the brightened frame */
  .unit.sel .u-fuse {
    --fuse-track: var(--color-line-bright);
  }

  /* Post-jump flash: a global jump (command bar, deep link, notification) scrolled this
     row into view, so lead the eye to it for ~1.5s. Borrows the row's own --rule status
     colour rather than introducing a hue, and mirrors the .ow-card.focus recipe in
     PostMergeStepsPanel. Inset so it survives the mobile flow mode, where rows are
     full-bleed and an outset outline would be clipped at the screen edge. No transition:
     the outline simply appears and is removed, so there is no motion to reduce. */
  .unit.jump-flash {
    outline: 2px solid var(--rule, var(--color-line-bright));
    outline-offset: -2px;
  }

  /* Idle rows recede one ink step so working and blocked rows lead. WAITING stays bright:
     it is parked for the operator's next steer, not dormant. */
  .unit.idle .name {
    color: var(--color-ink);
  }

  /* Card-level attention wash: the agent has stopped and awaits a direct operator
     action (see awaitsOperator / holdAwaitsOperator). A subordinate red tint that
     makes "you're the next actor" legible at a glance without out-competing the
     blocked pip or the --wash-blocked header. Composed with hover + selection so a
     waiting card keeps its identity in every state; the pip / hold line carry the
     non-color cue (WCAG 1.4.1), this tint only reinforces it. */
  .unit.awaits-operator {
    background: var(--wash-attention);
  }
  .unit.awaits-operator:hover {
    background: color-mix(in srgb, var(--color-hover) 55%, var(--wash-attention));
  }
  .unit.awaits-operator.sel {
    background: color-mix(in srgb, var(--color-sel) 78%, var(--wash-attention));
  }

  .pip-col {
    grid-area: pip;
    display: flex;
    align-items: flex-start;
    padding-top: 5px;
  }

  .u-main {
    grid-area: main;
    min-width: 0;
  }

  /* Reserve room on the name row so a long name ellipsizes BEFORE the pinned clock
     rather than sliding under it (the clock still paints over the name —
     pointer-events stops event capture, not painting). 72px clears realistic
     elapsed() widths incl. the multi-day forms "29d 23h" / "100d 23h" (8
     tabular chars) + the right offset. elapsed() has no day cap, so a
     pathological 1000d+ run (9+ chars) would still overflow — accepted: such a
     session is unreachable in practice and it degrades gracefully (the name
     just paints under the clock). */
  .u-top {
    display: flex;
    align-items: baseline;
    gap: 0;
    min-width: 0;
    padding-right: 72px;
  }

  /* configured project emoji standing in for the repo line */
  .name-icon {
    flex: none;
    margin-right: 6px;
    font-size: var(--fs-base);
  }
  /* interactive variant: the emoji toggles the repo filter — raised above the
     .unit-hit overlay (same pattern as the preview badge) so it's hover/clickable */
  .name-icon.actionable {
    position: relative;
    z-index: 1;
    cursor: pointer;
    padding: 0 3px;
    margin-left: -3px;
    border-radius: 2px;
  }
  .name-icon.actionable:hover {
    background: var(--color-hover);
  }
  .name-icon.actionable:focus-visible {
    outline: 1.5px solid var(--color-line-bright);
    outline-offset: 0;
  }
  /* Visually hidden but available to screen readers (matches GitRail.svelte) */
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

  .name {
    color: var(--color-ink-bright);
    font-weight: 500;
    letter-spacing: 0.04em;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .u-repo {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-top: 3px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    letter-spacing: 0.04em;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    max-width: 34ch;
  }
  .repo-glyph {
    /* Renders on every icon-less row regardless of status — amber here was the
       biggest remaining contributor to the "orange wall". Muted: it's a repo
       marker, not a state signal. */
    color: var(--color-muted);
    font-size: var(--fs-micro);
    flex-shrink: 0;
  }

  .u-sub {
    color: var(--color-muted);
    margin-top: 3px;
    font-size: var(--fs-base);
    line-height: 1.35;
    /* wrap to a 2nd line — fills the vertical space the right column
       (badge / elapsed / meta) already occupies, then ellipsis */
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
    max-width: 34ch;
  }

  /* Muted one-liner explaining why this session is parked / held.
     Shown only when a hold reason is present (server-set); mirrors the
     `.u-repo` density — same muted color and meta-size font, single line. */
  .u-hold {
    display: flex;
    align-items: baseline;
    gap: 6px;
    margin-top: 3px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    line-height: 1.3;
  }
  .u-hold-text {
    min-width: 0;
    max-width: 34ch;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  /* An explained hold line is a button only so it can select the row; it still reads as text. */
  .u-hold-explained {
    appearance: none;
    background: none;
    border: 0;
    padding: 0;
    font: inherit;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  /* Stranded (herdr-restored husk): read as an attention state, not a quiet hold (#1630). */
  .u-stranded .u-hold-text {
    color: var(--color-red);
    font-weight: 600;
  }

  /* Inline one-click action beside the hold subline (Go / Re-review / Resume / Answer) —
     modeled on the .chip-manual-steps--link recipe: outlined micro chip, raised above the
     .unit-hit overlay so it's actually clickable. */
  .hold-cta {
    flex: none;
    position: relative;
    z-index: 1;
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    padding: 1px 6px;
    border: 1px solid var(--color-blue);
    border-radius: 2px;
    color: var(--color-blue);
    background: transparent;
    cursor: pointer;
    transition:
      border-color 0.12s,
      color 0.12s,
      background 0.12s;
  }
  .hold-cta::after {
    /* Enlarge the hit target without changing visual geometry. The TOP inset is clamped to
       -2px: the subline sits only 3px below the (2-line) .u-sub prompt, and this button is
       raised above the .unit-hit select overlay — a larger upward bleed would let clicks in
       the prompt band arm the CTA (esp. Go) instead of selecting the row. Downward/sideways
       expansion is safe (the next row paints on top; the subline's sides are non-interactive),
       so the target grows there instead. Deliberately below the 44px mobile bar on this dense
       desktop-primary row. */
    content: "";
    position: absolute;
    inset: -2px -10px -12px -10px;
  }
  .hold-cta:hover {
    background: color-mix(in oklab, var(--color-blue) 12%, transparent);
  }
  .hold-cta:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-blue);
  }
  .hold-cta:disabled {
    opacity: 0.5;
    cursor: default;
  }
  /* Go releases an APPROVED plan → the actionable-complete green (design-system reserves green
     for READY). The armed "Go?" keeps the same hue. */
  .hold-cta--go {
    border-color: var(--color-green);
    color: var(--color-green);
  }
  .hold-cta--go:hover {
    background: color-mix(in oklab, var(--color-green) 12%, transparent);
  }
  .hold-cta--go:focus-visible {
    box-shadow: inset 0 0 0 1px var(--color-green);
  }

  .car {
    color: var(--color-amber);
    /* functional in-progress motion — exempt from the reduced-motion blanket (app.css) */
    animation: blink 1.1s steps(1) infinite !important;
  }

  /* Cross-boundary hover reveal for the ✕ button inside UnitRowRight. The
     .row-decom lives in a child component so we use :global() to reach it. */
  @media (hover: hover) and (pointer: fine) {
    .unit:hover :global(.row-decom),
    .unit:focus-within :global(.row-decom) {
      opacity: 1;
      pointer-events: auto;
    }
  }

  .meta {
    grid-area: meta;
    min-width: 0;
    display: flex;
    align-items: center;
    /* wrap so the flex:none footer chips (manual-steps count + Ack + stepper) flow to a
       second line instead of overflowing the card — with `.meta-text` collapsed to zero
       their fixed widths alone can exceed a phone-width row (esp. the longer German
       labels), and `.units.flow` (overflow:visible) would leak that to a page-level
       horizontal scroll that drags the whole shell sideways. */
    flex-wrap: wrap;
    gap: 10px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  .meta-text {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  /* amber "N manual steps" chip (#1059) — modeled on the epic .chip-migrations recipe; amber
     (--status-warn) reads as caution-pending, never the actionable-complete green. */
  .chip-manual-steps {
    flex: none;
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    padding: 1px 6px;
    border: 1px solid var(--status-warn);
    border-radius: 2px;
    color: var(--status-warn);
    background: color-mix(in oklab, var(--status-warn) 12%, transparent);
  }
  /* "cold · ≈N units" chip (#2042) — same warn recipe as .chip-manual-steps: both say "this will
     cost you something if you act on it", and neither is an error. Not a <button>, but not inert
     either: statusTip raises it above the row's .unit-hit overlay so it can explain itself, which
     deliberately punches a hole in the row's single click target. */
  .chip-cold-resume {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    padding: 1px 6px;
    border: 1px solid var(--status-warn);
    border-radius: 2px;
    color: var(--status-warn);
    background: color-mix(in oklab, var(--status-warn) 12%, transparent);
    cursor: help;
  }
  /* chip-as-button variant (#1275) — a <button> resets font/background, so restate the base look
     and layer on the same hover/focus treatment as .manual-steps-ack for a consistent affordance.
     Raised above the .unit-hit overlay (same pattern as .name-icon.actionable / the preview
     badge) so it's actually clickable. */
  .chip-manual-steps--link {
    position: relative;
    z-index: 1;
    font-family: inherit;
    cursor: pointer;
    transition:
      border-color 0.12s,
      color 0.12s,
      background 0.12s;
  }
  .chip-manual-steps--link:hover {
    border-color: var(--color-amber);
    color: var(--color-amber);
    background: color-mix(in oklab, var(--status-warn) 20%, transparent);
  }
  .chip-manual-steps--link:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  /* "Ack" CTA beside the manual-steps chip — warn-toned, micro, clears the auto-merge gate (#1060).
     Raised above the .unit-hit overlay (same pattern as .chip-manual-steps--link above) so it's
     actually clickable — without this it silently sits under the row's full-card click target. */
  .manual-steps-ack {
    position: relative;
    z-index: 1;
    flex: none;
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    padding: 1px 6px;
    border: 1px solid var(--status-warn);
    border-radius: 2px;
    color: var(--status-warn);
    background: transparent;
    cursor: pointer;
    transition:
      border-color 0.12s,
      color 0.12s,
      background 0.12s;
  }
  .manual-steps-ack:hover {
    border-color: var(--color-amber);
    color: var(--color-amber);
    background: color-mix(in oklab, var(--status-warn) 12%, transparent);
  }
  .manual-steps-ack:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  /* thin stage stepper on the quietest row — pushed to the right edge */
  .meta-stepper {
    margin-left: auto;
    flex: none;
    display: inline-flex;
    align-items: center;
  }
  @media (max-width: 768px) {
    .unit {
      min-height: 44px;
    }
  }

  /* Phone list: the badges stay a rail BESIDE the content instead of a strip beneath it. With
     the prompt clamped to one line the rail rides alongside name/prompt/meta at no height cost,
     whereas a strip would add a full row to every card (~100px → ~125px, 7.2 → 5.8 cards per
     screen). UnitRowRight renders the rail de-boxed, same segments as the desktop strip. */
  :global(.units.flow) .unit {
    grid-template-columns: 16px 1fr auto;
    grid-template-areas:
      "pip main right"
      "pip meta meta";
  }
  /* the clock rides at the foot of the rail here, not pinned over the name row */
  :global(.units.flow) .u-top {
    padding-right: 0;
  }

  /* Card diet for the phone list (D10, docs/design/mobile-herd). The two-line prompt was sized to
     fill the vertical space the badge rail occupied — with the rail capped at two badges (see
     UnitRowRight) that space is gone, so the second line would only pad the row. One line plus
     9px padding brings the card from ~119px to ~97px: at 681px of list that is 7 cards on a
     430x932 phone instead of 5. Scoped to `.units.flow` so the desktop sidebar keeps its two
     lines — there the rail still sets the height and the second line costs nothing. */
  :global(.units.flow) .unit {
    padding-top: 9px;
    padding-bottom: 9px;
  }
  :global(.units.flow) .u-sub {
    -webkit-line-clamp: 1;
    line-clamp: 1;
  }

  /* Touch devices at any width (landscape foldables, tablets) get the same
     44px row floor — the width-based rule above misses coarse pointers > 768px. */
  @media (pointer: coarse) {
    .unit {
      min-height: 44px;
    }
    /* The hold CTA (Go / Re-review / Resume / Answer) is the PRIMARY operator action on a card
       that is, by definition, waiting for the operator — so on touch it gets a real 44x44 target
       rather than the desktop row's dense 17px chip. The ::after hit-expander above is clamped to
       -2px at the top (a larger upward bleed would let prompt-band taps arm the CTA), so it cannot
       reach 44px on its own: the button itself has to grow. It is one button per card, and only on
       the cards that carry a hold, so the height is affordable here in a way five stacked badges
       (D4) were not. Baseline alignment is dropped to center so the taller button doesn't drag the
       subline's text off its own baseline. The margin keeps the taller button off the next row,
       which the 3px row-gap alone leaves it nearly touching. */
    .u-hold {
      align-items: center;
    }
    .u-hold:has(.hold-cta) {
      margin-bottom: 8px;
    }
    .hold-cta {
      min-height: 44px;
      min-width: 44px;
      padding-inline: 12px;
    }
    .hold-cta::after {
      inset: 0;
    }
  }

  /* Compact sidebar (touch foldables, narrow picker): the meta footer already
     frees the name from the right rail; here we trade the 2nd prompt line for
     density so more agents stay visible without the card growing taller. */
  @container herd (max-width: 300px) {
    .unit {
      column-gap: 9px;
    }
    .u-sub {
      -webkit-line-clamp: 1;
      line-clamp: 1;
    }
    /* drop the stepper so a narrow sidebar row stays dense and doesn't balloon */
    .meta-stepper {
      display: none;
    }
  }
</style>
