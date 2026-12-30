<script lang="ts">
  import { tick } from "svelte";
  import type {
    Session,
    UsageLimits,
    HeavySlotSnapshot,
    RemoteInstance,
    UpdateStatus,
    MachineUpdate,
    HerdrUpdateStatus,
    CodexUpdateStatus,
    DiagnosticState,
    DiagnosticsSnapshot,
    DrainStatus,
    ProviderFailoverStatus,
    AutoMergeStatus,
    GitState,
  } from "#lib/types.js";
  import { countHerdStatuses, type HerdStatus } from "./herd-status";
  import { isReworkRunning as isReworkRunningSession } from "./rework-running";
  import { reviews, planGates } from "#lib/reviews.svelte.js";
  import type { OriginCounts, SessionOrigin } from "#lib/session-origin.js";
  import { updateBadge } from "#lib/machine-updates.js";
  import {
    compactUsageViews as compactUsageViewList,
    claudeDisplayGauges,
    claudeObservedWindows,
    codexTokenUsage,
    hotterGauge,
    hottestCapacityWindow,
    modelWeekList,
    overspending,
    providerDisplayCapacityRows,
    shouldRefreshObservedOnOpen,
    type CompactUsageView,
    type GaugeKey,
  } from "./usage-gauges";
  import {
    refreshUsage,
    listHeld,
    spawnHeld,
    discardHeld,
    actProviderFailover,
    getSettings,
    putUsageHoldAutoRelease,
  } from "#lib/api.js";
  import type { AgentProvider, HeldTask } from "#lib/types.js";
  import { providerFailoverOffer } from "#lib/provider-capacity.js";
  import { repoSettingsWindow } from "#lib/repo-settings-window.svelte.js";
  import { m } from "#lib/paraglide/messages.js";
  import { openFeedback } from "#lib/feedback-dialog.svelte.js";
  import type { FeedbackKind } from "#lib/feedback-link.js";
  import { modeOf, badgeCount, fitLevel, usageTextWidthKey, type FitLevel } from "./top-bar-layout";
  import { isSettingsChord } from "./herd-keynav";
  import TopBarTallies from "./top-bar/TopBarTallies.svelte";
  import HeavySlotChip from "./heavy-slot/HeavySlotChip.svelte";
  import TopBarHeldBadge from "./top-bar/TopBarHeldBadge.svelte";
  import TopBarUsage from "./top-bar/TopBarUsage.svelte";
  import TopBarUsagePopover from "./top-bar/TopBarUsagePopover.svelte";
  import CapacityWait from "./top-bar/CapacityWait.svelte";
  import TopBarBadges from "./top-bar/TopBarBadges.svelte";
  import TopBarSearch from "./top-bar/TopBarSearch.svelte";
  import TopBarAssist from "./top-bar/TopBarAssist.svelte";
  import TopBarGear from "./top-bar/TopBarGear.svelte";
  import TopBarMobileSheet from "./top-bar/TopBarMobileSheet.svelte";
  import TopBarStatusLine from "./top-bar/TopBarStatusLine.svelte";
  import { diagnosticsPip, withSteeringPip, type GearPipTier } from "./top-bar/gear-pip";
  import { steeringReport } from "#lib/steering-report.svelte.js";

  let {
    sessions,
    nowMs,
    git = {},
    connected = false,
    offline = false,
    unreachable = false,
    mobile = false,
    touch = false,
    limits = null,
    heavySlot = null,
    slotMachines = [],
    remoteSessions = [],
    onheavyslotrelease,
    onhostpanel,
    onsettings,
    ondonelens,
    onowedlens,
    onusage,
    onhalt,
    update = null,
    machineUpdates = [],
    onupdate,
    herdrUpdate = null,
    onherdrupdate,
    codexUpdate = null,
    oncodexupdate,
    whatsNew = false,
    onwhatsnew,
    statusFilter = null,
    onstatusfilter,
    originFilter = null,
    originCounts = null,
    originOffered = false,
    onoriginfilter,
    workingBlocked = {},
    backgroundBusy = {},
    operatorRequests = new Set(),
    diagnostics = null,
    diagnosticsOverall = "ok",
    ondiagnose,
    heldCount = 0,
    onedithheld,
    drain = {},
    pluginItems = [],
    onpluginitem,
    oncommandbar,
    onherdflow,
    onmanageplugins,
    settingsChordAllowed = () => true,
    assistant = null,
    assistants = [],
    assistantOpen = false,
    onassistant,
    autoMerge = {},
    onselectsession,
    menuOpen = $bindable(false),
  }: {
    sessions: Session[];
    nowMs: number;
    /** This Shepherd's PR state (store.git): the Merge tally needs each session's stage. */
    git?: Record<string, GitState>;
    connected?: boolean;
    /** Down past the reconnect grace (store.offline): the dot becomes a labelled RECONNECTING chip. */
    offline?: boolean;
    /** Reconnecting has failed for a while (store.unreachable): the chip reads OFFLINE. */
    unreachable?: boolean;
    mobile?: boolean;
    touch?: boolean;
    limits?: UsageLimits | null;
    /** The host-wide check slot; null/disabled → no chip. */
    heavySlot?: HeavySlotSnapshot | null;
    /** Connected machines whose reported slots the chip shows beside this one's (desktop). */
    slotMachines?: readonly RemoteInstance[];
    /** Sessions mirrored from connected machines (#2762): the tallies count them like the herd
     *  lists them, and the slot chip names its holders and waiters among them. */
    remoteSessions?: Session[];
    onheavyslotrelease?: (sessionId: string) => Promise<void>;
    /** Phone only: opens the full-screen host panel from the gear sheet's check-slot row. */
    onhostpanel?: () => void;
    onsettings?: () => void;
    /** Phone only: opens the Done lens from the Menu sheet, since its segment left the
     *  lens row (D11, docs/design/mobile-herd). */
    ondonelens?: () => void;
    /** Phone only: opens the Owed lens from the Menu sheet, since its segment left the
     *  lens row when the bar collapsed to a single rank. */
    onowedlens?: () => void;
    onusage?: () => void;
    onhalt?: () => void;
    update?: UpdateStatus | null;
    /** Connected machines' self-updates: one behind shows the badge too. */
    machineUpdates?: MachineUpdate[];
    onupdate?: () => void;
    herdrUpdate?: HerdrUpdateStatus | null;
    onherdrupdate?: () => void;
    codexUpdate?: CodexUpdateStatus | null;
    oncodexupdate?: () => void;
    whatsNew?: boolean;
    onwhatsnew?: () => void;
    // page-level session-status filter the tallies toggle; null = no filter
    statusFilter?: HerdStatus | null;
    onstatusfilter?: (status: HerdStatus | null) => void;
    // herd origin filter (#3999): desktop/touch-wide only — the HERD total opens its popover
    originFilter?: SessionOrigin | null;
    originCounts?: OriginCounts | null;
    originOffered?: boolean;
    onoriginfilter?: (origin: SessionOrigin | null) => void;
    // working-while-blocked display flags (store map); tallies + gear pip read the
    // DISPLAY status through it — the halt e-stop keeps the raw status (see below)
    workingBlocked?: Record<string, boolean>;
    // background-busy display flags (store map) — a resting session still running a
    // background shell tallies as working
    backgroundBusy?: Record<string, boolean>;
    // sessions with an open operator request (store.operatorRequestIds) — tally as blocked
    operatorRequests?: ReadonlySet<string>;
    /** Full diagnostics snapshot; capacity failover needs per-CLI readiness, not just worst-of. */
    diagnostics?: DiagnosticsSnapshot | null;
    /** Worst-of diagnostics state; hidden when "ok". */
    diagnosticsOverall?: DiagnosticState;
    /** Called when the health pip is clicked — should open Settings → Diagnose tab. */
    ondiagnose?: () => void;
    /** Number of held tasks; updated live by held:changed WS events. */
    heldCount?: number;
    /** Edit a held task: page opens the New Task composer pre-filled from its input. */
    onedithheld?: (task: HeldTask) => void;
    /** Per-repo drain status (store.drain); usage-paused drains list in the usage panel. */
    drain?: Record<string, DrainStatus>;
    /** Plugin-contributed gear-menu items (verbatim plugin data). */
    pluginItems?: { id: string; label: string; icon?: string; hint?: string }[];
    /** Called when a plugin item is selected from the gear menu. */
    onpluginitem?: (id: string) => void;
    /** Opens the command bar (search-pill click). */
    oncommandbar?: () => void;
    /** Opens the experimental Herd flow view — a Menu-sheet row on the phone (the desktop's way
     *  in is the ActionBar's Flow button). Absent while there are no sessions. */
    onherdflow?: () => void;
    /** Opens Settings → Plugins (the gear menu's "manage" affordance). */
    onmanageplugins?: () => void;
    /** Page-level gate for the Cmd/Ctrl+, chord (e.g. "no overlay open"). */
    settingsChordAllowed?: () => boolean;
    /** The Operator Assistant's live row (#1446); its status lights the Assist toggle's pip. */
    assistant?: Session | null;
    /** Every live assistant (store.assistants), for the Assist chip's count and pip. */
    assistants?: Session[];
    /** Whether the Operator Assistant panel is open (the toggle's pressed state). */
    assistantOpen?: boolean;
    /** Toggles the Operator Assistant panel. Absent → no Assist toggle. */
    onassistant?: () => void;
    /** Per-repo merge-train state (store.autoMerge): the phone's status line + Menu sheet. */
    autoMerge?: Record<string, AutoMergeStatus>;
    /** Phone only: jump to a session from a Menu-sheet row (merge train). */
    onselectsession?: (id: string) => void;
    /** The gear menu / phone Menu sheet. Bindable so the phone's ActionBar Menu tab opens it. */
    menuOpen?: boolean;
  } = $props();

  // tally click: toggle — clicking the active status clears the filter
  const clickStatus = (s: HerdStatus) => onstatusfilter?.(statusFilter === s ? null : s);
  // Every machine's sessions: the slot chip names holders and waiters on every machine, and the
  // tallies count them all (below).
  const everySession = $derived(
    remoteSessions.length > 0 ? [...sessions, ...remoteSessions] : sessions,
  );

  const updateInfo = $derived(updateBadge(update, machineUpdates));
  const updateAvailable = $derived(updateInfo !== null);
  // Only a real update exposes the herdr update modal; a sandbox advisory alone does not.
  const herdrUpdateAvailable = $derived(!!herdrUpdate && herdrUpdate.updateAvailable);
  const codexUpdateAvailable = $derived(!!codexUpdate && codexUpdate.updateAvailable);
  // Tallies are DISPLAY: a working-while-blocked session counts as working, not
  // blocked (displayStatus upgrades it). The halt e-stop instead reads the RAW
  // status (`haltable` below): the server's haltAll only reaches agents herdr
  // itself reports working, which the latched-"blocked" session is not.
  //
  // They count every machine's sessions, as the herd lists them and the status filter they set
  // narrows them; a mirrored session reads its own status and PR state (herdStatusOf). The
  // halt e-stop counts this machine's only: haltAll never reaches another machine's agents.
  // Four non-overlapping statuses: Merge (a resting session on a green PR waiting for the
  // operator's merge) is carved out of Idle; shelved sessions count only while working.
  const tally = $derived(
    countHerdStatuses(everySession, {
      git,
      isReviewing: (id) => reviews.isReviewing(id) || planGates.isReviewing(id),
      isReworkRunning: (session) =>
        isReworkRunningSession(
          session,
          { planGate: planGates.map[session.id], review: reviews.map[session.id] },
          workingBlocked,
          nowMs,
          backgroundBusy,
        ),
      workingBlocked,
      backgroundBusy,
      operatorRequests,
      now: nowMs,
    }),
  );
  const working = $derived(tally.running);
  const haltable = $derived(sessions.filter((s) => s.status === "running").length);
  // "touch-desktop" = a coarse-pointer device wider than 768px (an unfolded foldable, a
  // tablet) — a VARIABLE-width class, not the fixed ~1000px the old #247/#322 count rule
  // assumed. Right-cluster compaction is therefore measurement-driven for it too, sharing
  // desktop's path below (only `mobile`, which WRAPS, stays out of measurement). The halt
  // e-stop is NOT a bar badge — it folds into the always-present gear menu.
  const mode = $derived(modeOf(mobile, touch));
  const chrome = $derived({
    updateAvailable,
    herdrUpdateAvailable,
    codexUpdateAvailable,
    whatsNew,
    // held arrives async via the held:changed WS event; counting it here makes the
    // measure effect's `void badgeCount(chrome)` read re-fire on its arrival.
    held: heldCount,
  });

  // ── Compaction is MEASURED, not count-based (desktop AND touch-desktop) ───────
  // WIDTH varies on both: a ~1366px laptop gives the bar ~1322px usable where even two
  // full-label badges (~1354px) overflow; an unfolded foldable can be ~800px where a lone
  // full-label badge overflows, while a coarse-pointer tablet at ~1366px has ample room.
  // A fixed badge count can't catch either, so for every non-mobile mode we compact only
  // when the bar would ACTUALLY overflow its container, measured at runtime. (Mobile
  // WRAPS to a second row instead — handled by the `mobile` flag, never measured.)
  let hudEl = $state<HTMLElement | null>(null);
  // The two content-sized parts of the bar, watched for growth (see checkContent).
  let talliesEl = $state<HTMLElement | null>(null);
  let rightEl = $state<HTMLElement | null>(null);
  // The compaction level the bar renders at — a ladder, one step per measured overflow
  // (FitLevel in top-bar-layout.ts): 0 full · 1 icon-only · 2 fold (attention badges into the
  // gear menu, tighter gaps, usage window label dropped) · 3 squeeze (inline usage trigger
  // hidden; the gear's usage block opens the usage panel instead). A narrow unfolded fold with a
  // busy bar reaches 2 or 3.
  let level = $state<FitLevel>(0);
  // Cached content width (contentWidth) of each level's render; 0/missing = unknown. That content
  // is RESIZE-INVARIANT — nothing inside the bar wraps or reflows on container width, except the
  // origin chip, which shrinks before the bar overflows — so each
  // level is measured ONCE per content change and a pure resize just re-decides from the cache
  // against the new clientWidth (fitLevel) — no reset-to-full, so no per-frame flicker during a
  // window drag. Non-reactive: changing it must not re-run effects.
  let widths: number[] = [];
  // Bumped by every measurement start and reset: a queued measurement from an older generation
  // drops out, so a content change mid-ladder restarts it cleanly.
  let measureGen = 0;
  let measurePending = false;

  // Width the bar's content needs. scrollWidth alone never reads below clientWidth, so take off
  // the free space, which the right side's auto margin holds.
  function contentWidth(el: HTMLElement): number {
    const free = rightEl ? parseFloat(getComputedStyle(rightEl).marginLeft) : 0;
    return el.scrollWidth - free;
  }

  // Render level `n`, then cache its content width and decide — which may step to the next
  // level's measurement. tick() rather than a frame: the whole ladder runs before the next paint,
  // so a less-compact level is never seen while it is being measured.
  function measureFrom(n: FitLevel) {
    const gen = ++measureGen;
    measurePending = true;
    level = n;
    void tick().then(() => {
      if (gen !== measureGen) return;
      measurePending = false;
      if (!hudEl || mode === "mobile") return resetMeasure();
      widths[n] = contentWidth(hudEl);
      decide(hudEl);
    });
  }

  function decide(el: HTMLElement) {
    const fit = fitLevel(widths, el.clientWidth);
    if ("measure" in fit) measureFrom(fit.measure);
    else level = fit.level;
  }

  // Mobile wraps instead: drop the level, the caches and any queued measurement so re-entry
  // re-measures fresh.
  function resetMeasure() {
    measureGen++;
    measurePending = false;
    level = 0;
    widths = [];
  }

  // Resize path: re-decide from the CACHED widths. A measurement in flight decides itself
  // against the clientWidth it finds, so it is left alone.
  function decideFromCache() {
    if (mode === "mobile" || !hudEl) return resetMeasure();
    if (!measurePending) decide(hudEl);
  }

  // Content path: start over when the rendered level no longer has the width it was measured at.
  // Changes up to 2px are rounding (scrollWidth is an integer). The last level is chosen without
  // being measured, so its first check just records the width.
  function checkContent() {
    if (mode === "mobile" || !hudEl || measurePending) return;
    const now = contentWidth(hudEl);
    const measured = widths[level];
    if (measured === undefined) {
      widths[level] = now;
    } else if (Math.abs(now - measured) > 2) {
      widths = [];
      measureFrom(0);
    }
  }

  // Re-measure when what's-in-the-bar (badge count), the layout mode, or the gauges
  // change. These are the CONTENT changes that alter the full-label width, so they
  // INVALIDATE the cache and force a fresh full measurement. Changes not listed here are caught
  // a frame later by checkContent; the listed ones re-measure before the grown bar is painted.
  //
  // Every dependency is a deduped primitive ($derived of a number/bool/string). Reading the
  // `gauges` array or the `chrome` object directly would subscribe to the derived itself and
  // re-fire on every usage update (a fresh `limits` object even at the same %), and each
  // re-measure walks the ladder again from full labels, one forced layout per level.
  const chromeBadgeCount = $derived(badgeCount(chrome));
  const diagnosticsShown = $derived(diagnosticsOverall !== "ok");
  $effect(() => {
    void mode;
    void chromeBadgeCount;
    // The held count's digits widen the held segment; badgeCount only counts its presence.
    void heldCount;
    // The origin chip sits outside both parts checkContent watches; its width depends only on
    // the filter.
    void originFilter;
    // Gauges are tracked: `limits` (store.usageLimits) starts null
    // and is filled ASYNCHRONOUSLY (snapshot/SSE land after first paint), then ~110px
    // of inline gauges render inside .hud. That arrival changes NEITHER mode/badgeCount
    // NOR the .shell-capped box width (only inner content grows), so without this read the
    // overflowing bar would be painted until checkContent notices.
    void gaugeCount;
    // The inline usage value text (9%→10%, before-reset, a longer credit amount or token
    // label) changes width without any other dependency moving.
    void usageTextKey;
    // The diagnostics health pip (TopBarBadges) also arrives async with the WS snapshot
    // and widens the bar — re-measure on its appearance/disappearance.
    void diagnosticsShown;
    // Compact provider rotation changes top-bar content without changing `gauges.length`.
    // Remeasure when the provider set/rotation state changes, and when the active view moves
    // between width classes (e.g. two bars ↔ token total), but not for same-width provider ticks.
    void compactUsageSetSignature;
    void activeCompactUsageWidthClass;
    if (mode === "mobile") {
      resetMeasure();
      return;
    }
    widths = []; // content changed → cached widths are stale
    measureFrom(0);
  });
  // Re-decide when the bar's own box size changes (window resize). This takes the
  // CACHED-width path (decideFromCache) — no reset-to-full — so it does NOT flash the
  // bar back to full on every drag frame, and the .shell-capped box means content
  // compacting can't re-trigger it into an oscillation.
  $effect(() => {
    if (!hudEl) return;
    const ro = new ResizeObserver(() => decideFromCache());
    ro.observe(hudEl);
    return () => ro.disconnect();
  });
  // Check the content whenever the tallies or the right side change size: a check-slot chip, an
  // offline chip or a longer count grows them without resizing the bar's own box. Deferred to the
  // next frame, because compacting resizes the observed elements from inside their own callback.
  $effect(() => {
    if (!talliesEl || !rightEl) return;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(checkContent);
    });
    ro.observe(talliesEl);
    ro.observe(rightEl);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  });

  // The measured overflow result drives the flags the markup keys off, for every
  // non-mobile mode (desktop + touch-desktop). The single signal COUPLES them: on a
  // measured overflow the labels AND tallies collapse to icons together — there is
  // intentionally no labels-collapsed-but-tallies-full intermediate (this is the
  // deliberate loss of #322's two-step ladder, kept consistent with desktop). Mobile uses
  // its own wrapping layout (the `mobile` flag), never these.
  const compactBadges = $derived(mode !== "mobile" && level >= 1);
  const foldBadges = $derived(compactBadges && level >= 2);

  // Shelved sessions are out of play: they never count toward the attention tallies.
  const idle = $derived(tally.idle);
  const blocked = $derived(tally.blocked);
  const merge = $derived(tally.merge);
  const live = $derived(connected && !offline);
  const connText = $derived(
    live
      ? m.topbar_conn_tip_connected()
      : unreachable
        ? m.topbar_conn_tip_unreachable()
        : m.conn_reconnecting_title(),
  );

  // Three-step ladder (usage-gauges.ts): muted at rest, amber 75–90 (warming),
  // red >90 (approaching cap). Red is a documented Four-Light exception — gauge
  // bar-fill/text only (no halo/pip), so blocked pip stays the loudest red on screen.

  const periodLabel = (k: GaugeKey) =>
    k === "5H" ? m.topbar_gauge_period_5h() : m.topbar_gauge_period_weekly();

  // Desktop (fine pointer) shows both windows with hover tooltips. Touch has no
  // hover, so it collapses to the window closest to its cap and exposes the full
  // breakdown — including reset times — through a tap popover instead.
  const gauges = $derived(claudeDisplayGauges(limits));
  // Deduped count for the measure effect (see there): the array itself changes every update.
  const gaugeCount = $derived(gauges.length);
  const hotter = $derived(hotterGauge(limits));
  // The window nearest its cap across BOTH CLIs — promoted to the popover's hero so the limit that
  // actually gates the next agent is read first. Same selection the gear menu's one-line gauge uses.
  const hottestWindow = $derived(hottestCapacityWindow(providerDisplayCapacityRows(limits)));
  // Per-model weekly passthrough sub-limits (e.g. Fable) — their own bars, never in gaugeList/hotter.
  const perModel = $derived(modelWeekList(limits));
  // api-key auth mode: subscription usage windows carry no data. Fail closed —
  // render an explicit note instead of empty/zero meters.
  const subscriptionOnly = $derived(limits?.subscriptionOnly === true);
  const observed = $derived(claudeObservedWindows(limits));

  // Paid extra-credit overage. Rendered as a distinct CR element (NOT a gaugeList
  // entry — its window shape carries no credit fields, and a 0%-pct credit gauge
  // must never become the "hotter" collapsed gauge). Null → render nothing.
  const credits = $derived(limits?.credits ?? null);
  const codexUsage = $derived(codexTokenUsage(limits));
  const claudeDisplayStale = $derived(observed === undefined ? (limits?.stale ?? false) : false);
  const claudeAvailable = $derived(
    gauges.length > 0 ||
      perModel.length > 0 ||
      !!credits ||
      (observed !== undefined && !codexUsage),
  );
  const overspend = $derived(overspending(limits));
  // Bar fill is spent/cap (NOT pct — pct rounds to 0 while money is already spent).
  const creditFill = $derived(
    credits && credits.cap > 0 ? Math.min(Math.max(credits.spent / credits.cap, 0), 1) : 0,
  );
  // Currency + numbers are passthrough data, NOT translated. Amounts use 2 decimals to match the
  // server push copy (src/push.ts extraCreditsBody) so the gauge and the notification read identically.
  const creditAmount = $derived(
    credits
      ? `${credits.currency}${credits.spent.toFixed(2)} / ${credits.currency}${credits.cap.toFixed(2)}`
      : "",
  );
  // Alert hue: amber is the design system's caution token (also used by the update
  // badge). The usage gauges now go red >90 (see gaugeColor); amber is their warming
  // tier above 50. pct is 0 here so gaugeColor(pct) can't drive it — overspend keys
  // off real spend instead. Stale → muted; idle → neutral.
  const creditColor = $derived(
    credits?.stale ? "var(--color-muted)" : overspend ? "var(--color-amber)" : "var(--color-muted)",
  );
  function compactUsageLayoutKey(view: CompactUsageView): string {
    const base = `${view.provider}:${view.mode}:${view.widthClass}`;
    if (view.mode === "limits") {
      return `${base}:${view.gauges.map((g) => g.label).join(",")}`;
    }
    if (view.mode === "model") return `${base}:${view.model.model}`;
    return base;
  }
  const compactUsageViews = $derived(
    compactUsageViewList({
      gauges,
      claudeStale: claudeDisplayStale,
      perModel,
      credits,
      codexUsage,
      claudeAvailable,
    }),
  );
  const rotatingCompactUsageViews = $derived(
    compactUsageViews.filter((view) => view.rotationEligible),
  );
  const rotatingCompactUsageCount = $derived(rotatingCompactUsageViews.length);
  const compactUsageRotating = $derived(rotatingCompactUsageCount >= 2);
  const compactUsageSetSignature = $derived(
    `${compactUsageRotating ? "rot" : "single"}:${compactUsageViews
      .map(compactUsageLayoutKey)
      .join("|")}`,
  );
  let activeCompactUsageIndex = $state(0);
  const activeCompactUsageView = $derived(
    compactUsageRotating
      ? (rotatingCompactUsageViews[activeCompactUsageIndex % rotatingCompactUsageViews.length] ??
          null)
      : (compactUsageViews[0] ?? null),
  );
  const activeCompactUsageWidthClass = $derived(activeCompactUsageView?.widthClass ?? "none");
  const usageTextKey = $derived(usageTextWidthKey(activeCompactUsageView, creditAmount, nowMs));

  $effect(() => {
    const signature = compactUsageSetSignature;
    const count = rotatingCompactUsageCount;
    void signature;
    activeCompactUsageIndex = 0;
    if (count < 2) return;
    const rotate = setInterval(() => {
      activeCompactUsageIndex = (activeCompactUsageIndex + 1) % count;
    }, 120_000);
    return () => clearInterval(rotate);
  });

  // Refresh: POST /api/usage/refresh; the server's calibrate emit bridges back to the
  // client `ln` WS frame, so the gauge self-updates — we ignore the returned value.
  // Fail closed: a rejected refresh sets an error flag so it never looks like success.
  let localRefreshing = $state(false);
  let localRefreshError = $state(false);
  let seenServerAttemptAt = $state<number | null>(null);
  const refreshing = $derived(localRefreshing || limits?.refresh?.inProgress === true);
  const refreshError = $derived(localRefreshError || limits?.refresh?.failed === true);
  $effect(() => {
    const status = limits?.refresh;
    if (!status) return;
    if (
      status.inProgress ||
      (status.lastAttemptAt !== seenServerAttemptAt && status.failed === false)
    ) {
      localRefreshError = false;
    }
    seenServerAttemptAt = status.lastAttemptAt;
  });
  async function doRefresh() {
    if (refreshing) return;
    localRefreshing = true;
    localRefreshError = false;
    try {
      await refreshUsage();
    } catch {
      localRefreshError = true;
    } finally {
      localRefreshing = false;
    }
  }
  function refreshOnStaleOpen() {
    failoverFailed = false;
    void loadPanelSettings();
    if (claudeAvailable && !subscriptionOnly && shouldRefreshObservedOnOpen(limits, nowMs)) {
      void doRefresh();
    }
  }

  // Click-toggled usage breakdown popover, shared by desktop (fine pointer) and touch. Opens on
  // click of the inline gauges cluster; dismissed on Esc / outside-click (handlers below) so the
  // REFRESH control inside it stays reachable. `gaugeWrap` anchors the outside-click test.
  let popoverOpen = $state(false);
  let gaugeWrap = $state<HTMLElement | null>(null);
  let panelEl = $state<HTMLElement | null>(null);

  // The held list loads through the effect that also reloads it on held:changed while open.
  function openPanel() {
    popoverOpen = true;
    refreshOnStaleOpen();
  }
  function closePanel() {
    popoverOpen = false;
  }
  // The phone's Menu-sheet Held row: open on the next task, after the tap's click has
  // bubbled to dismissOnOutside — that handler would read the sheet row as an outside
  // click and close the panel it just opened.
  function openHeldFromSheet() {
    setTimeout(openPanel);
  }
  function togglePanel() {
    if (popoverOpen) closePanel();
    else openPanel();
  }
  function openUsageView() {
    closePanel();
    chooseUsage();
  }

  // ── Capacity failover ─────────────────────────────────────────────────────
  // Whether to OFFER the switch is predicted locally from data already pushed over the WS; the
  // server re-derives it and can still refuse (409 → failoverFailed). The default provider and
  // the active-failover record are read from settings when the popover opens, mirroring
  // the held auto-start toggle, so an out-of-band change (settings API, the 30s auto-release)
  // shows up rather than a stale value.
  // null until the first load lands. Seeding a provider instead would let the popover's first
  // frame compute the offer against a guessed default and briefly render the OPPOSITE button —
  // clickable, and wrong.
  let defaultAgentProvider = $state<AgentProvider | null>(null);
  let failover = $state<ProviderFailoverStatus | null>(null);
  let failoverBusy = $state(false);
  let failoverFailed = $state(false);
  const failoverOffer = $derived(
    defaultAgentProvider === null
      ? null
      : providerFailoverOffer(limits, defaultAgentProvider, diagnostics),
  );

  // One settings read per panel open: the failover state above and the hold settings the
  // waiting column and the limit tick read (see the held-tasks section below).
  async function loadPanelSettings() {
    try {
      const s = await getSettings();
      failover = s.providerFailover ?? null;
      defaultAgentProvider = s.defaultAgentProvider ?? "claude";
      heldAutoRelease = s.usageHoldAutoRelease;
      holdEnabled = s.usageHoldEnabled;
      holdPct = s.usageHoldPct;
      queueLimit = s.queueMaxWorking ?? s.queueMaxWorkingDefault ?? null;
    } catch {
      // best-effort; leave the last known values
    }
  }

  async function actFailover(action: "engage" | "release") {
    if (failoverBusy) return;
    failoverBusy = true;
    failoverFailed = false;
    try {
      failover = await actProviderFailover(action);
      defaultAgentProvider = failover.current;
    } catch {
      failoverFailed = true;
      void loadPanelSettings(); // the server refused — resync rather than keep a guessed state
    } finally {
      failoverBusy = false;
    }
  }

  // A repo the failover leaves on the exhausted CLI (#3448): the panel gives way to that repo's
  // settings at Agent environment. One tick first, so the panel's dialog has handed focus back
  // to its trigger — that trigger then takes it again when the repo window closes.
  async function openRepoFromFailover(repoPath: string) {
    closePanel();
    await tick();
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    repoSettingsWindow.open(repoPath, { section: "agent", opener });
  }

  // ── Held tasks (the usage panel's waiting column) ──────────────────────────
  // Held tasks used to live in their own popover; they now sit in the usage panel beside the
  // numbers that hold them. The panel's open state is `popoverOpen` (below).
  let heldBadgeBtn = $state<HTMLButtonElement | null>(null);
  let heldItems = $state<HeldTask[]>([]);
  let heldLoading = $state(false);
  // Auto-start toggle: when on, the server's 30s sweeper releases held tasks once usage drops
  // below the threshold; when off, they stay queued until started/discarded manually. Loaded
  // from settings when the panel opens so it reflects out-of-band changes (settings API / env
  // override) rather than a possibly-stale value.
  let heldAutoRelease = $state(true);
  let heldAutoReleaseBusy = $state(false);
  // Working agents at which queued tasks wait; null until settings load.
  let queueLimit = $state<number | null>(null);
  // The hold limit, read with the same settings: null until loaded, so no tick is drawn on a guess.
  let holdEnabled = $state<boolean | null>(null);
  let holdPct = $state<number | null>(null);
  const holdLimit = $derived(holdEnabled ? holdPct : null);

  async function loadHeld() {
    heldLoading = true;
    try {
      heldItems = await listHeld();
    } catch {
      // best-effort; count stays live via WS
    } finally {
      heldLoading = false;
    }
  }

  async function toggleHeldAutoRelease() {
    if (heldAutoReleaseBusy) return;
    heldAutoReleaseBusy = true;
    const next = !heldAutoRelease;
    heldAutoRelease = next; // optimistic
    try {
      const r = await putUsageHoldAutoRelease(next);
      heldAutoRelease = r.usageHoldAutoRelease;
    } catch {
      heldAutoRelease = !next; // revert on failure
    } finally {
      heldAutoReleaseBusy = false;
    }
  }

  // Drains paused because usage reached their repo's ceiling — the other thing the panel's
  // numbers are holding back.
  const usagePausedDrains = $derived(
    Object.values(drain).filter((d) => d.paused && d.reason === "usage"),
  );
  // Each CLI's hottest window, named in the held rows' start-with picker.
  const providerPct = $derived(
    Object.fromEntries(
      providerDisplayCapacityRows(limits)
        .filter((row) => row.windows.length > 0)
        .map((row) => [row.provider, Math.max(...row.windows.map((w) => w.usedPct))]),
    ) as Partial<Record<AgentProvider, number>>,
  );

  // Per-task action error, shown inline in the held popover. A spawn/discard can be
  // refused server-side (sandbox block, name collision, herdr failure, already gone)
  // and the task stays in the list — without feedback the button reads as dead. A
  // toast won't do: the mobile popover is a fullscreen portal at the same z-index as
  // the toast stack, so a bottom toast renders behind it. Inline feedback lives inside
  // the surface and stays visible on both desktop and mobile.
  let heldErrors = $state<Record<string, { kind: "spawn" | "discard"; detail?: string }>>({});

  // Carry the server's real `{error}` cause (agent-name-taken, worktree/create failure,
  // sandbox refusal, …) so the popover can show *why* it failed, not just "try again".
  function heldErrorDetail(e: unknown): string | undefined {
    const msg = e instanceof Error ? e.message.trim() : "";
    return msg ? msg : undefined;
  }

  // In-flight per-task action. A spawn runs server-side worktree creation + agent launch
  // (seconds), so without a pending affordance the button looks inert the whole time and
  // reads as dead — the same "button does nothing" failure #1105 fixed for errors. Track
  // it to disable the row's controls and show a "starting…" label while the request runs.
  let heldPending = $state<Record<string, "spawn" | "discard">>({});

  async function doSpawnHeld(id: string, agentProvider?: AgentProvider) {
    if (heldPending[id]) return;
    delete heldErrors[id];
    heldPending[id] = "spawn";
    try {
      await spawnHeld(id, agentProvider);
      await loadHeld();
    } catch (e) {
      heldErrors[id] = { kind: "spawn", detail: heldErrorDetail(e) };
    } finally {
      delete heldPending[id];
    }
  }

  // Edit a held task: close the panel (the composer is a separate modal that would
  // otherwise sit behind this anchored surface) and hand the task to the page opener.
  function doEditHeld(task: HeldTask) {
    closePanel();
    onedithheld?.(task);
  }

  async function doDiscardHeld(id: string) {
    if (heldPending[id]) return;
    delete heldErrors[id];
    heldPending[id] = "discard";
    try {
      await discardHeld(id);
      await loadHeld();
    } catch (e) {
      heldErrors[id] = { kind: "discard", detail: heldErrorDetail(e) };
    } finally {
      delete heldPending[id];
    }
  }

  // Whether the bar has an inline usage gauge to show at all. Mirrors TopBarUsage's own branches.
  const usageTriggerAvailable = $derived(
    !mobile && !(subscriptionOnly && !codexUsage) && activeCompactUsageView !== null,
  );
  // Squeeze tier: even the fold-tier bar overflowed, so the inline usage trigger goes and the
  // gear's usage block opens the usage panel instead (openPanelFromGear). Only when there IS a
  // trigger to hide (no usage data → the gear keeps opening the usage view), and not while tasks
  // are held: the trigger carries the held segment, their only top-bar affordance.
  const squeezeUsage = $derived(
    compactBadges && level >= 3 && usageTriggerAvailable && (heldCount ?? 0) === 0,
  );
  // The panel's trigger: the inline usage gauge where the bar shows one, else the held badge
  // (the phone bar, or a desktop bar with no usage data). Squeezed, the bar shows neither
  // (nothing is held then) and the gear menu is the way in.
  const usageTriggerShown = $derived(usageTriggerAvailable && !squeezeUsage);
  // Close when its trigger is gone: the held badge disappears once nothing is held, and a panel
  // left open would have nothing to return focus to. Squeezed, the gear opened it and stays.
  $effect(() => {
    if (popoverOpen && !usageTriggerShown && !squeezeUsage && (heldCount ?? 0) === 0) closePanel();
  });
  // Refresh held list when the WS count changes while the panel is open.
  $effect(() => {
    void heldCount;
    if (popoverOpen) loadHeld();
  });
  $effect(() => {
    // Close the panel when there's nothing left to show: no usage windows, credits or per-model
    // bar (a non-empty `gauges` implies `hotter`, so this also covers the touch collapse case)
    // AND nothing waiting. Keep `perModel` here or a Fable-only snapshot would force-close its own
    // panel; keep the waiting work, or a held-only panel would close itself on open.
    if (
      !claudeAvailable &&
      !codexUsage &&
      (heldCount ?? 0) === 0 &&
      usagePausedDrains.length === 0
    ) {
      popoverOpen = false;
    }
  });

  // The gear adapts to herd state. When the herd is idle (haltable === 0) a click
  // opens the Settings pane directly — matching the gear's "Settings" tooltip/aria.
  // Only when something is haltable does it become a menu button: one click opens a
  // small popup with the e-stop row above a "Settings…" row.
  let gearBtn = $state<HTMLButtonElement | null>(null);
  let gearWrap = $state<HTMLElement | null>(null);
  let menuEl = $state<HTMLElement | null>(null);

  // Two-step arm→confirm for the emergency stop, now living inside the menu: the first
  // activation arms the red "Halt N?" row, a second commits (onhalt). It auto-disarms
  // after a few seconds, on Escape, on close, or once nothing is left running — so a
  // stray tap on a rarely-used control can never halt the fleet on its own.
  let armed = $state(false);
  let armTimer: ReturnType<typeof setTimeout> | undefined;
  function disarmHalt() {
    armed = false;
    clearTimeout(armTimer);
  }
  function closeMenu(returnFocus = false) {
    menuOpen = false;
    disarmHalt();
    if (returnFocus) gearBtn?.focus();
  }
  function toggleMenu() {
    if (menuOpen) closeMenu();
    else menuOpen = true;
  }
  function onFeedback(kind: FeedbackKind) {
    closeMenu();
    openFeedback(kind);
  }
  // Folded (narrow fold) badges collapse into one dot on the gear: diagnostics first
  // (red/yellow, shared with the phone's Menu tab via diagnosticsPip), then blue "info"
  // for updates / What's-New. (A phone has no gear here — its Menu tab carries the pip.)
  const gearPipTier = $derived<GearPipTier>(
    withSteeringPip(
      !foldBadges
        ? null
        : (diagnosticsPip(diagnosticsOverall) ??
            (updateAvailable || herdrUpdateAvailable || codexUpdateAvailable || whatsNew
              ? "info"
              : null)),
      steeringReport.unread,
    ),
  );
  // The gear ALWAYS toggles the menu (design handoff 3b/3c): the telemetry popover /
  // sheet now carries the identity header, usage gauge, docs and support rows, so it
  // is valid with an idle herd on every surface.
  function clickGear() {
    toggleMenu();
  }
  function clickHalt() {
    if (!armed) {
      armed = true;
      clearTimeout(armTimer);
      armTimer = setTimeout(() => (armed = false), 4000);
    } else {
      disarmHalt();
      menuOpen = false;
      onhalt?.();
    }
  }
  function chooseSettings() {
    menuOpen = false;
    disarmHalt();
    onsettings?.();
  }
  // Squeezed bar: the gear menu's usage block opens the usage panel (failover, waiting column)
  // that the hidden inline trigger would have. Opened on the next task, after the tap's click has
  // bubbled to dismissOnOutside, as openHeldFromSheet does.
  function openPanelFromGear() {
    menuOpen = false;
    disarmHalt();
    setTimeout(openPanel);
  }
  function chooseUsage() {
    menuOpen = false;
    disarmHalt();
    onusage?.();
  }
  function choosePlugin(id: string) {
    menuOpen = false;
    disarmHalt();
    onpluginitem?.(id);
  }
  function chooseManagePlugins() {
    menuOpen = false;
    disarmHalt();
    onmanageplugins?.();
  }
  // On open, move focus to the first ENABLED row (the halt hero is natively disabled
  // at 0 working, so it is skipped by both this and the arrow roving below).
  const GEAR_ROW_SELECTOR = "[data-gear-row]:not(:disabled)";
  $effect(() => {
    if (menuOpen) menuEl?.querySelector<HTMLElement>(GEAR_ROW_SELECTOR)?.focus();
  });
  // ArrowUp/Down cycle between the enabled rows (roving enhancement — natural Tab
  // order also works, this is a non-modal dialog, not a menu); Escape closes and
  // returns focus to the gear.
  function onMenuKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.stopPropagation();
      closeMenu(true);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = Array.from(menuEl?.querySelectorAll<HTMLElement>(GEAR_ROW_SELECTOR) ?? []);
    if (!items.length) return;
    const here = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "ArrowDown" ? (here + 1) % items.length : (here - 1 + items.length) % items.length;
    items[next]?.focus();
  }
  // If the herd goes quiet underneath the gear (agents finished), just drop any armed
  // e-stop state. The menu itself STAYS open on every surface — it now carries the
  // identity header, usage gauge, docs and support rows, so it is always valid; the
  // halt hero simply renders disabled with its chip hidden.
  $effect(() => {
    if (haltable === 0) disarmHalt();
  });
  // Destroy-only cleanup (no tracked reads → runs once): never leak the disarm timer.
  $effect(() => () => clearTimeout(armTimer));

  function dismissOnEscape(e: KeyboardEvent) {
    // Cmd/Ctrl+, opens Settings globally (desktop). Lives here — not +page's
    // onShortcut — because TopBar owns onsettings, giving the action an automated
    // browser-test seam. The guard prop carries +page's overlay gate; Viewport's
    // PTY handler suppresses the same chord so no byte leaks to the terminal.
    if (!mobile && isSettingsChord(e)) {
      if (settingsChordAllowed()) {
        e.preventDefault();
        chooseSettings();
      }
      return;
    }
    if (e.key !== "Escape") return;
    if (popoverOpen) {
      closePanel();
      return;
    }
    if (menuOpen) closeMenu(true);
  }
  function dismissOnOutside(e: MouseEvent) {
    const target = e.target as Node;
    if (
      popoverOpen &&
      !gaugeWrap?.contains(target) &&
      !heldBadgeBtn?.contains(target) &&
      !panelEl?.contains(target)
    ) {
      closePanel();
    }
    // On mobile the sheet's own `.menu-scrim` backdrop (onclick={() => closeMenu()}) handles
    // outside-tap and `dialog` handles Esc — so we MUST NOT gate on gearWrap containment
    // here, or every in-sheet click (which bubbles to <svelte:window>) wrongly dismisses the
    // sheet.  Desktop keeps the original outside-click behaviour unchanged.
    if (menuOpen && !mobile && gearWrap && !gearWrap.contains(e.target as Node)) closeMenu();
  }
</script>

<svelte:window onkeydown={dismissOnEscape} onclick={dismissOnOutside} />

<!-- CR credit gauge + detail: extracted to top-bar/ children (#855). -->

{#snippet waitColumn(sheet: boolean)}
  <CapacityWait
    {sheet}
    holdPct={holdLimit}
    {holdEnabled}
    drains={usagePausedDrains}
    heldCount={heldCount ?? 0}
    {hotter}
    {nowMs}
    {heldItems}
    {heldLoading}
    {heldErrors}
    {heldPending}
    {heldAutoRelease}
    {heldAutoReleaseBusy}
    {queueLimit}
    {toggleHeldAutoRelease}
    {providerPct}
    {doSpawnHeld}
    {doDiscardHeld}
    onEditHeld={doEditHeld}
  />
{/snippet}

<div
  class={["hud bracket", { mobile, touch: touch && !mobile, fold: foldBadges }]}
  bind:this={hudEl}
>
  {#if mobile}
    <!-- Phone (variant E, docs/design/mobile-herd): a read-only status line. The gear,
         Assist and New moved to the thumb zone (ActionBar Menu tab, MobileFabs), and the
         check-slot + merge-train strips fold into this line's segments. -->
    <TopBarStatusLine
      total={everySession.length}
      {working}
      {idle}
      {blocked}
      {merge}
      {statusFilter}
      {heavySlot}
      {autoMerge}
      heldCount={heldCount ?? 0}
      hottest={hottestWindow}
      holdPct={holdLimit}
    />
  {:else}
    <div class="logo">SHEP<b>HERD</b></div>
    {#if !touch}
      <!-- hidden on unfolded foldables: the label crowds the bar and pushes the gear
         out on touch layouts narrower than a real desktop -->
      <div class="sep"></div>
      <div class="micro">Mission&nbsp;Control</div>
    {/if}
    <div class="sep"></div>
    <TopBarTallies
      bind:el={talliesEl}
      mobile={false}
      compact={compactBadges}
      total={everySession.length}
      {working}
      {idle}
      {blocked}
      {merge}
      {statusFilter}
      {onstatusfilter}
      {clickStatus}
      {originFilter}
      {originCounts}
      {originOffered}
      {onoriginfilter}
      {touch}
    />
    <div class="rightside" bind:this={rightEl}>
      <!-- A phone has no room for it: the Menu sheet carries the check slot instead. -->
      <HeavySlotChip
        {heavySlot}
        machines={slotMachines}
        sessions={everySession}
        {nowMs}
        compact={compactBadges}
        onrelease={async (id) => onheavyslotrelease?.(id)}
        {onsettings}
      />
      {#if !usageTriggerShown}
        <TopBarHeldBadge
          heldCount={heldCount ?? 0}
          mobile={false}
          {compactBadges}
          {hotter}
          {nowMs}
          open={popoverOpen}
          bind:btn={heldBadgeBtn}
          onToggle={togglePanel}
        />
      {/if}
      {#if !squeezeUsage}<TopBarUsage
          {subscriptionOnly}
          {touch}
          {codexUsage}
          {credits}
          {activeCompactUsageView}
          {compactUsageRotating}
          {overspend}
          {creditFill}
          {creditColor}
          {creditAmount}
          {nowMs}
          {periodLabel}
          heldCount={heldCount ?? 0}
          {hotter}
          compact={compactBadges}
          fold={foldBadges}
          open={popoverOpen}
          onToggle={togglePanel}
          bind:gaugeWrap
        />{/if}
      <div class={["conn tip", { offline }]} data-tip={connText} aria-label={connText}>
        <span class={["dot", { on: live }]}>{live ? "●" : "○"}</span>
        {#if offline}<span class="conn-label">
            {unreachable ? m.topbar_conn_offline() : m.topbar_conn_reconnecting()}
          </span>{/if}
      </div>
      {#if !foldBadges}<TopBarBadges
          {compactBadges}
          {updateAvailable}
          updateBadge={updateInfo}
          {onupdate}
          {herdrUpdateAvailable}
          {herdrUpdate}
          {onherdrupdate}
          {codexUpdateAvailable}
          {codexUpdate}
          {oncodexupdate}
          {whatsNew}
          {onwhatsnew}
          {diagnosticsOverall}
          {ondiagnose}
        />{/if}
      {#if onassistant}
        <TopBarAssist
          {assistant}
          {assistants}
          open={assistantOpen}
          compact={compactBadges}
          {workingBlocked}
          {backgroundBusy}
          onclick={onassistant}
        />
      {/if}
      <TopBarSearch compact={compactBadges} oncommandbar={() => oncommandbar?.()} />
      <!-- The gear toggles the telemetry popover. Its dot is settings-owned attention
         only: diagnostics have a standalone desktop pip. (A phone opens the same menu as
         a sheet from the ActionBar's Menu tab.) -->
      <TopBarGear
        mobile={false}
        {foldBadges}
        {diagnosticsOverall}
        {updateAvailable}
        updateBadge={updateInfo}
        {herdrUpdateAvailable}
        {codexUpdateAvailable}
        {whatsNew}
        {ondiagnose}
        {onupdate}
        {onherdrupdate}
        {oncodexupdate}
        {onwhatsnew}
        {haltable}
        {gearPipTier}
        {armed}
        {connected}
        bind:menuOpen
        bind:gearWrap
        bind:gearBtn
        bind:menuEl
        {clickGear}
        {clickHalt}
        closeMenu={() => closeMenu()}
        {chooseSettings}
        chooseUsage={squeezeUsage ? openPanelFromGear : chooseUsage}
        {onMenuKey}
        {onFeedback}
        {pluginItems}
        onPluginItem={choosePlugin}
        onManagePlugins={chooseManagePlugins}
        {limits}
        {nowMs}
        {creditFill}
        {creditColor}
        {creditAmount}
        {refreshing}
        {refreshError}
        onRefresh={doRefresh}
        {periodLabel}
      />
    </div>
  {/if}
  {#if popoverOpen}
    <!-- The usage panel, shared by both triggers: anchored under the bar's right edge (the .hud
         is its positioning box), or the phone's full-screen sheet. -->
    <TopBarUsagePopover
      variant={mobile ? "sheet" : touch ? "touch" : "desktop"}
      stale={claudeDisplayStale}
      {gauges}
      {perModel}
      {credits}
      {codexUsage}
      {claudeAvailable}
      {observed}
      hottest={hottestWindow}
      {creditFill}
      {creditColor}
      {creditAmount}
      {nowMs}
      {refreshing}
      {refreshError}
      onRefresh={doRefresh}
      {periodLabel}
      {failoverOffer}
      {failover}
      {failoverBusy}
      {failoverFailed}
      onEngageFailover={() => void actFailover("engage")}
      onReleaseFailover={() => void actFailover("release")}
      {sessions}
      onOpenRepo={(repoPath) => void openRepoFromFailover(repoPath)}
      holdPct={holdLimit}
      heldCount={heldCount ?? 0}
      pausedCount={usagePausedDrains.length}
      wait={waitColumn}
      onClose={closePanel}
      onOpenUsage={openUsageView}
      bind:el={panelEl}
    />
  {/if}
</div>

{#if menuOpen && mobile}
  <TopBarMobileSheet
    {limits}
    {connected}
    {diagnosticsOverall}
    {updateAvailable}
    updateBadge={updateInfo}
    {herdrUpdateAvailable}
    {codexUpdateAvailable}
    {whatsNew}
    {haltable}
    {armed}
    {nowMs}
    {creditFill}
    {creditColor}
    {creditAmount}
    {refreshing}
    {refreshError}
    onRefresh={doRefresh}
    {periodLabel}
    {closeMenu}
    {clickHalt}
    {chooseSettings}
    {chooseUsage}
    {ondonelens}
    {onowedlens}
    {onherdflow}
    {ondiagnose}
    {onupdate}
    {onherdrupdate}
    {oncodexupdate}
    {onwhatsnew}
    {onFeedback}
    {pluginItems}
    onPluginItem={choosePlugin}
    onManagePlugins={chooseManagePlugins}
    {heavySlot}
    {onhostpanel}
    {working}
    {idle}
    {blocked}
    {merge}
    {statusFilter}
    {clickStatus}
    {autoMerge}
    {onselectsession}
    heldCount={heldCount ?? 0}
    onOpenHeld={openHeldFromSheet}
  />
{/if}

<style>
  .hud {
    position: relative;
    border: 1px solid var(--color-line);
    /* flat tonal step + hairline; depth never comes from gradients (DESIGN.md) */
    background: var(--color-panel);
    padding: 12px 16px;
    display: flex;
    align-items: center;
    gap: 22px;
  }
  .bracket::before,
  .bracket::after {
    content: "";
    position: absolute;
    width: 9px;
    height: 9px;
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
  .logo {
    font-weight: 700;
    letter-spacing: 0.34em;
    color: var(--color-ink-bright);
    font-size: var(--fs-lg);
    flex-shrink: 0;
  }
  .logo b {
    color: var(--color-amber);
  }
  .sep {
    width: 1px;
    height: 20px;
    background: var(--color-line-bright);
  }
  .micro {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }
  /* gear-wrap, gear-menu moved to top-bar/TopBarBadges.svelte / TopBarGear.svelte (#855) */
  /* quick, theme-seg, t-opt, contrast-toggle, gear-sheet-portal, menu-scrim, gear-sheet, sheet-* moved to top-bar/TopBarMobileSheet.svelte (#855) */
  /* menu-item, menu-icon, menu-glyph, menu-label, halt-item, menu-sep moved to top-bar/TopBarGear.svelte (#855) */
  .rightside {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 16px;
  }
  /* gear, gear-pip, health-pip, health-dot moved to top-bar/TopBarGear.svelte / TopBarBadges.svelte (#855) */
  /* whatsnew-badge, whatsnew-dot-btn, wn-pip, health-pip, health-dot, update-badge moved to top-bar/TopBarBadges.svelte (#855) */
  /* usage-sub-only, gauges-wrap, gauges, gauge, g-label, gauge-wrap, gauge-btn, gauge-pop,
     gauge-pop-desk, gp-window, gp-head, credit-amount moved to top-bar/TopBarUsage.svelte (#855) */
  /* g-bar, g-fill, g-pct, g-bar-wide, gauge-pop-reset, gp-period, sheet-gauge-row.g-bar-wide
     moved to top-bar/TopBarMobileSheet.svelte (#855) */
  /* credit-gauge.* rules moved to top-bar/CreditGauge.svelte (#855) */
  /* credit-detail.* rules moved to top-bar/CreditDetail.svelte (#855) */
  /* update-badge, up-dot, up-n, update-pulse moved to top-bar/TopBarBadges.svelte (#855) */
  .conn {
    color: var(--color-ink-bright);
    display: flex;
    align-items: center;
  }
  /* connection dot: informational, so it stays in the neutral ink ramp — a bright
     filled ● when connected vs a faint hollow ○ when dropped (shape plus brightness,
     not a status hue, carries the cue; the tooltip/aria text names the state). */
  .conn .dot {
    color: var(--color-faint);
  }
  .conn .dot.on {
    color: var(--color-ink-bright);
  }
  /* Offline past the reconnect grace: the dot grows into a static amber chip (in-progress
     "reconnecting" — red stays the blocked agent's). A readout, not a button: no fill, no pulse;
     the hollow ○ plus the RECONNECTING / OFFLINE label carry it without hue. */
  .conn.offline {
    box-sizing: border-box;
    gap: 6px;
    min-height: var(--topbar-ctl-h);
    padding: 0 9px;
    border: 1px solid var(--color-amber);
    border-radius: var(--radius-chip);
    color: var(--color-amber);
    font-size: var(--fs-meta);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    line-height: 1;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .conn.offline .dot {
    color: inherit;
  }
  /* Touch-wide (unfolded foldable, tablet): same reasoning as .hud.mobile's 5px — every control
     already carries a 44px touch floor, so 12px of vertical padding was only air at the top of a
     short screen. Horizontal padding is unchanged. */
  .hud.touch {
    padding-block: 5px;
  }
  /* Fold tier (measured: even the icon-only bar overflowed, typically an unfolded fold): every
     control already carries its own padding or a 44px touch box, so the 22px / 16px air between
     them is the cheapest width to give back before anything is hidden. */
  .hud.fold {
    gap: 12px;
  }
  .hud.fold .rightside {
    gap: 10px;
  }
  /* Phone: the bar is just the status line (TopBarStatusLine owns its own geometry and
     hairline), full-bleed into the shell's base edge padding (--mobile-shell-pad, shared
     with .shell.mobile in +page.svelte). */
  .hud.mobile {
    display: block;
    padding: 0;
    border: 0;
    margin-inline: calc(-1 * var(--mobile-shell-pad));
  }
  .hud.mobile.bracket::before,
  .hud.mobile.bracket::after {
    display: none;
  }
  /* .hud.mobile .gear moved to top-bar/TopBarGear.svelte as .gear.mobile (#855) */
  /* .hud.mobile .gauge-btn* dropped: .gauge-btn renders only when touch && !mobile,
     so .hud.mobile .gauge-btn can never match — verified dead (#855). */
  /* Coarse-pointer 44px floor for the secondary icon buttons (.gear/.menu-item,
     .update-badge) moved to TopBarGear / TopBarBadges — the
     standalone docs link that owned the last rule here was removed (search field
     replaces it) and TopBarSearch carries its own coarse-pointer floor. */

  /* Desktop-only hover tooltips — never shown on touch / mobile devices. */
  @media (hover: hover) and (pointer: fine) {
    .tip {
      position: relative;
    }
    .tip::after {
      content: attr(data-tip);
      position: absolute;
      top: calc(100% + 9px);
      right: 0;
      white-space: nowrap;
      background: var(--color-panel);
      border: 1px solid var(--color-line-bright);
      box-shadow: 0 6px 24px rgba(0, 0, 0, 0.45);
      color: var(--color-ink-bright);
      font-size: var(--fs-meta);
      letter-spacing: 0.06em;
      text-transform: none;
      padding: 5px 9px;
      border-radius: 2px;
      pointer-events: none;
      opacity: 0;
      transform: translateY(-3px);
      transition:
        opacity 0.12s ease,
        transform 0.12s ease;
      z-index: 50;
    }
    .tip:hover::after,
    .tip:focus-visible::after {
      opacity: 1;
      transform: translateY(0);
    }
  }
</style>
