<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { AdoptPreset } from "./readiness-view";
  import type { BootstrapStepKind } from "#lib/components/bootstrap-checklist.js";
  import type {
    BacklogPayload,
    DrainStatus,
    Epic,
    GitState,
    Issue,
    PullRequest,
    Session,
    Steer,
    TaskRunDefaults,
    TaskRunSeed,
  } from "#lib/types.js";
  import { MediaQuery } from "svelte/reactivity";
  import { m } from "#lib/paraglide/messages.js";
  import { dialog } from "#lib/a11yDialog.js";
  import { backlogLayout, clampModalWidth, clampModalHeight } from "#lib/backlog-layout.svelte.js";
  import { createResizeDrag } from "#lib/resize-drag.js";
  import BacklogView from "./BacklogView.svelte";
  import { swipeBack } from "./swipe-back";
  import type { BacklogTarget } from "./issues-panel";

  // Typing in a field must never trigger the `R` shortcut (mirrors +page's isTyping).
  function isTyping(el: EventTarget | null): boolean {
    if (!(el instanceof HTMLElement)) return false;
    const tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
  }

  let {
    payload,
    mobile,
    onissue,
    onquick = undefined,
    oninject = undefined,
    onaskassistant = undefined,
    onpr,
    onadopt,
    onlaunchtrain,
    onclose,
    epics = undefined,
    inTrainPrs = new Set(),
    target = null,
    drain = undefined,
    onaddclone,
    onaddfork,
    onaddnewproject,
    selectPath = null,
    filterPaths = [],
    taskDefaults = undefined,
    onopensession = undefined,
    sessionInfo = undefined,
    issueSession = undefined,
    ondraftepic = undefined,
    onbootstrapstep = undefined,
  }: {
    payload: BacklogPayload | null;
    mobile: boolean;
    onissue: (repoPath: string, issue: Issue, run?: TaskRunSeed) => void;
    onquick?: (repoPath: string, issue: Issue, action: Steer) => void;
    oninject?: (repoPath: string, issue: Issue, steer: Steer) => void;
    /** An issue menu's "Ask the assistant": the page closes this overlay and opens the
     *  assistant with the question typed in (not sent). */
    onaskassistant?: (question: string) => void;
    onpr: (repoPath: string, pr: PullRequest) => void;
    onadopt: (repoPath: string, prompt: string, preset?: AdoptPreset) => void;
    onlaunchtrain: (repoPath: string, prs: PullRequest[]) => void;
    onclose: () => void;
    /** "+ Add repo" menu actions, forwarded to BacklogView's repos panel. */
    onaddclone: () => void;
    onaddfork: () => void;
    onaddnewproject: () => void;
    /** Repo to auto-select after a successful add (forwarded to BacklogView). */
    selectPath?: string | null;
    /** Backlog paths of the repos filtered on the dashboard (forwarded to BacklogView). */
    filterPaths?: string[];
    /** Live epic record from the store, threaded to BacklogView → IssuesPanel. */
    epics?: Record<string, Epic>;
    /** PR identity keys (`${repoPath}#${number}`) owned by a running merge train,
     *  threaded to BacklogView → PrsPanel → PrRow for the in-train badge + merge lock. */
    inTrainPrs?: Set<string>;
    /** EPIC-badge target (repo + issue), forwarded to BacklogView to drive
     *  selection + epic expansion; with `row`, a session menu's "Go to #N" (#3892). */
    target?: BacklogTarget | null;
    /** Live drain status keyed by repoPath (store.drain), forwarded to BacklogView →
     *  Automation tab. This overlay is reachable while tasks run, so without it the
     *  Automation tab's epic banner + drain-cap would be stale here. */
    drain?: Record<string, DrainStatus>;
    /** Global run defaults for the Issues tab's task box, forwarded to BacklogView. */
    taskDefaults?: TaskRunDefaults;
    /** Open a slot holder's session from the epic run area (#2620), forwarded to BacklogView. */
    onopensession?: (sessionId: string) => void;
    /** A session and its PR state from the store, by id — an epic child's session view. */
    sessionInfo?: (id: string) => { session: Session; git?: GitState } | null;
    /** The live session working an issue of a repo, forwarded to BacklogView (#2638). */
    issueSession?: (repoPath: string, issue: number) => Session | null;
    /** Draft an epic for a repo in the New Task composer, forwarded to BacklogView (#2638). */
    ondraftepic?: (repoPath: string) => void;
    /** Start a repo's next bootstrap step (#3112), forwarded to BacklogView. */
    onbootstrapstep?: (repoPath: string, kind: BootstrapStepKind, adjust: boolean) => void;
  } = $props();

  // ── Desktop modal resize (issue #1787) ──────────────────────────────────────
  // Shared drag lifecycle (createResizeDrag) mirrors the Herd sidebar splitter:
  // pointer capture, a threshold, live setModal on move, commit on up,
  // double-click reset. Gated on !mobile && fine-pointer so the mobile
  // full-screen sheet and touch tablets are untouched. The .card is flex-centered
  // by .overlay, so a 1:1 delta would move the bottom-right corner at half speed —
  // onDrag doubles the delta per axis so the corner tracks the pointer 1:1.
  const coarse = new MediaQuery("(pointer: coarse)");
  const resizable = $derived(!mobile && !coarse.current);
  const resized = $derived(
    resizable && backlogLayout.width !== null && backlogLayout.height !== null,
  );
  const sizeStyle = $derived(
    resized ? `--repos-w:${backlogLayout.width}px;--repos-h:${backlogLayout.height}px` : undefined,
  );

  let cardEl = $state<HTMLElement>();
  let modalResizing = $state(false);
  let view = $state<ReturnType<typeof BacklogView>>();

  // `R` opens the repo switcher and `1`–`5` switch tabs (desktop). Scoped to the card, not
  // `window`: the page's global `r` (open Repos) and `1`–`9` (select session) stand down while
  // any overlay is open, and a New Task opened over this dialog must not see the key. Plain
  // key only, never mid-typing / mid-IME.
  function onCardKeydown(e: KeyboardEvent) {
    if (mobile || e.repeat || e.isComposing || e.defaultPrevented) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isTyping(e.target)) return;
    // A modal nested in the card (epic diagnosis, supersede confirm — rendered inline,
    // not portaled) owns the keyboard: its key must not open the switcher over it.
    const modal = e.target instanceof Element ? e.target.closest('[aria-modal="true"]') : null;
    if (modal && modal !== cardEl) return;
    if (e.key.toLowerCase() === "r") {
      e.preventDefault();
      view?.openSwitcher();
      return;
    }
    view?.handleTabKey(e);
  }

  // The focused control can unmount under the operator (a grid tile opening its repo, a tab
  // panel swapping out), dropping focus to <body> where the card never sees the key. Accept
  // that target while nothing else seizes the app: the wrapping .overlay and the card itself
  // contain the card; any other modal surface doesn't. Open popovers are BacklogView's check.
  function dialogIsTopmost(): boolean {
    if (!cardEl) return false;
    const surfaces = document.querySelectorAll('[aria-modal="true"], .overlay, .drawer');
    return [...surfaces].every((el) => el.contains(cardEl!));
  }

  function onWindowKeydown(e: KeyboardEvent) {
    if (e.target === document.body && dialogIsTopmost()) onCardKeydown(e);
  }

  // Phone: a rightward swipe over the repo list closes Backlog, back to the sessions (see
  // swipeBack). An open repo/issue detail is its own swipe-back root, so it goes back first.
  let cardX = $state(0); // rubber-banded display offset (px, ≥ 0)
  function closeOverlay() {
    if (view?.canLeaveAutomation() === false) return;
    onclose();
  }
  const cardSwipe = swipeBack({ onback: closeOverlay, onoffset: (px) => (cardX = px) });

  const startModalResize = createResizeDrag<{ x: number; y: number; w: number; h: number }>({
    axis: "both",
    onActive: (a) => (modalResizing = a),
    onStart: (e) => {
      if (!resizable || !cardEl) return null;
      const r = cardEl.getBoundingClientRect();
      return { x: e.clientX, y: e.clientY, w: r.width, h: r.height };
    },
    onDrag: (e, c) =>
      backlogLayout.setModal(
        clampModalWidth(c.w + 2 * (e.clientX - c.x), window.innerWidth),
        clampModalHeight(c.h + 2 * (e.clientY - c.y), window.innerHeight),
      ),
    onCommit: () => backlogLayout.commitModal(),
    onReset: () => backlogLayout.resetModal(),
  });
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div
  class={["overlay", { mobile }]}
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) closeOverlay();
  }}
>
  <div
    class={["card", { mobile, resized, resizing: modalResizing, swiping: cardX > 0 }]}
    bind:this={cardEl}
    style={sizeStyle}
    style:transform={cardX > 0 ? `translateX(${cardX}px)` : undefined}
    role="dialog"
    aria-modal="true"
    aria-label={m.actionbar_backlog()}
    tabindex="-1"
    {@attach fromAction(dialog, () => ({ onclose: closeOverlay }))}
    onkeydown={onCardKeydown}
    {@attach mobile ? cardSwipe : undefined}
  >
    {#if mobile}
      <!-- desktop's title bar is BacklogView's repo-switcher header -->
      <div class="chead">
        <span class="micro">{m.actionbar_backlog()}</span>
        <button type="button" class="x" onclick={closeOverlay} aria-label={m.common_close()}>
          ✕
        </button>
      </div>
    {/if}
    <div class="body">
      <BacklogView
        bind:this={view}
        {payload}
        {mobile}
        onclose={closeOverlay}
        {onissue}
        {onquick}
        {oninject}
        {onaskassistant}
        {onpr}
        {onadopt}
        {onlaunchtrain}
        {onaddclone}
        {onaddfork}
        {onaddnewproject}
        {selectPath}
        {filterPaths}
        {epics}
        {inTrainPrs}
        {target}
        {drain}
        {taskDefaults}
        {onopensession}
        {sessionInfo}
        {issueSession}
        {ondraftepic}
        {onbootstrapstep}
      />
    </div>
    {#if resizable}
      <!-- Bottom-right resize grip (issue #1787). Drag to resize the modal,
           double-click to reset — see startModalResize. Rendered only on
           fine-pointer desktop; never on the mobile full-screen sheet. role
           mirrors the Herd splitter (no ideal ARIA role for a 2D grip). -->
      <div
        class={["resize-corner", { dragging: modalResizing }]}
        role="separator"
        aria-label={m.repos_resize_modal()}
        title={m.repos_resize_modal()}
        onpointerdown={startModalResize}
      ></div>
    {/if}
  </div>
</div>

<style>
  .overlay {
    position: fixed;
    inset: 0;
    background: var(--color-scrim);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 20;
    padding: 24px;
  }
  .overlay.mobile {
    padding: 0;
  }
  .card {
    /* Default (issue #1787): fill most of a wide desktop viewport — the old
       min(960px, 94vw) cap left large monitors mostly unused. */
    width: 90vw;
    height: 88vh;
    position: relative;
    border: 1px solid var(--color-line-bright);
    background: var(--color-panel);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  /* Operator-chosen size (issue #1787). --repos-w/-h are clamped px from the
     corner drag; min(stored, calc(100vw/vh - 48px)) is the reactive clamp-on-
     restore — the -48px leaves the .overlay's 24px padding on each side free so
     the card edge / close button can't be clipped when the viewport shrinks.
     min-width/min-height keep the shell usable if a stored value is tiny. */
  .card.resized {
    width: min(var(--repos-w), calc(100vw - 48px));
    height: min(var(--repos-h), calc(100vh - 48px));
    min-width: 640px;
    min-height: 460px;
  }
  /* During an active drag: kill text selection + force the resize cursor. */
  .card.resizing {
    user-select: none;
    cursor: nwse-resize;
  }
  .card.mobile {
    width: 100%;
    max-height: none;
    height: 100%;
    border: 0;
    padding-top: env(safe-area-inset-top);
    padding-bottom: env(safe-area-inset-bottom);
    transition: transform 0.18s ease-out;
  }
  /* Mid swipe-back: follows the finger 1:1, edge shadow over the uncovered sessions. */
  .card.mobile.swiping {
    transition: none;
    box-shadow: var(--shadow-popover);
  }
  .chead {
    display: flex;
    align-items: center;
    padding: 12px 14px;
    border-bottom: 1px solid var(--color-line);
  }
  .micro {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }
  .x {
    margin-left: auto;
    background: transparent;
    border: 0;
    color: var(--color-muted);
    cursor: pointer;
    font: inherit;
    font-size: var(--fs-lg);
    line-height: 1;
    padding: 2px 6px;
  }
  .x:hover {
    color: var(--color-amber);
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  /* Bottom-right resize grip (issue #1787): a restrained ~16px hit target with a
     diagonal hairline (::after) that brightens on hover/focus/drag — detectable
     without decorative color, matching the Herd splitter's treatment. */
  .resize-corner {
    position: absolute;
    right: 0;
    bottom: 0;
    width: 16px;
    height: 16px;
    cursor: nwse-resize;
    z-index: 5;
    touch-action: none;
  }
  .resize-corner::after {
    content: "";
    position: absolute;
    right: 3px;
    bottom: 3px;
    width: 7px;
    height: 7px;
    border-right: 2px solid var(--color-line-bright);
    border-bottom: 2px solid var(--color-line-bright);
    opacity: 0.5;
    transition: opacity 0.12s ease;
  }
  .resize-corner:hover::after,
  .resize-corner:focus-visible::after,
  .resize-corner.dragging::after {
    opacity: 1;
  }
  .resize-corner:focus-visible {
    outline: none;
  }
</style>
