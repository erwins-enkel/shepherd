<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import { tick } from "svelte";
  import type { RepoChip } from "./queue-strip";
  import { getRepoWeb } from "#lib/api.js";
  import type { ForgeKind } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { projectKeySlug } from "#lib/remote-sessions.js";
  import { projectIcons } from "#lib/projectIcons.svelte.js";
  import { chipRailVisible, chipHasTelemetry, pausedText } from "./queue-strip";
  import RepoChipTelemetry from "./repo-switcher/RepoChipTelemetry.svelte";
  import { longPress } from "./longpress";
  import { repoSettingsWindow } from "#lib/repo-settings-window.svelte.js";
  import AssistantGlyph from "./AssistantGlyph.svelte";
  import RepoMenuStatus from "./repo-settings/RepoMenuStatus.svelte";

  let {
    chips,
    onnotice,
    repoFilter,
    pinnedRepo = null,
    onrepofilter,
    onpinrepo = () => {},
    oncleanterminal = () => {},
    onrepoassistant,
    resolveProjectChip,
    assistantRepos = new Set(),
    noPrCiRepos = new Set(),
    mobile = false,
  }: {
    chips: RepoChip[];
    onnotice?: (drain: NonNullable<RepoChip["drain"]>) => void;
    // selected repo full paths; empty = showing every repo. Shift+click combines several.
    repoFilter: ReadonlySet<string>;
    // locally pinned repo, shown first when its live chip exists
    pinnedRepo?: string | null;
    // apply the herd filter for a repo; `additive` (Shift held) toggles it into the selection,
    // a plain click resets to just this repo (or clears it when already the sole selection)
    onrepofilter: (repoPath: string, additive: boolean) => void;
    // pin or unpin a repo in the switcher; null clears the pin
    onpinrepo?: (repoPath: string | null) => void;
    // open (or focus) the repo's clean-terminal session — a bare shell in the MAIN checkout
    oncleanterminal?: (repoPath: string) => void;
    // start (or open, when one runs) the repo's own Operator Assistant; absent = no menu item
    onrepoassistant?: (repoPath: string) => void;
    // re-read this machine's repos for a `project:` chip's menu and name the chip that now stands
    // for that project (a checkout made here since the page loaded), or null while none does
    resolveProjectChip?: (key: string) => Promise<string | null>;
    // repos whose assistant runs: their item opens it instead of starting one
    assistantRepos?: ReadonlySet<string>;
    // repos whose PRs auto-merge holds for lack of PR CI (#3305): their chip and settings item
    // carry a mark until the operator adds CI or turns on "Merge without CI"
    noPrCiRepos?: ReadonlySet<string>;
    // true when rendered on a phone-sized viewport — suppresses the lone-repo
    // telemetry band (collapses into the selected-state subline instead)
    mobile?: boolean;
  } = $props();

  // ── render branch selection ────────────────────────────────────────────────
  const railVisible = $derived(chipRailVisible(chips, repoFilter));
  const shownChips = $derived.by(() => {
    if (!pinnedRepo) return chips;
    return [...chips].sort((a, b) => {
      const ap = a.repoPath === pinnedRepo;
      const bp = b.repoPath === pinnedRepo;
      if (ap !== bp) return ap ? -1 : 1;
      return 0;
    });
  });
  // Lone-repo telemetry: one repo with no active filter, carrying drain telemetry.
  // (When that lone repo IS the active filter, the rail shows instead — see railVisible.)
  const loneChip = $derived(chips.length === 1 && chipHasTelemetry(chips[0]) ? chips[0] : null);
  // The chip whose detail line shows below the rail: the selected one when exactly one repo is
  // selected and it has telemetry, else a lone chip the rail shows (a combined one, #4426) — so its
  // line moves under the rail instead of disappearing. A multi-selection shows no detail band.
  const activeChip = $derived(
    !railVisible
      ? null
      : repoFilter.size === 1
        ? (chips.find((c) => repoFilter.has(c.repoPath) && chipHasTelemetry(c)) ?? null)
        : repoFilter.size === 0
          ? loneChip
          : null,
  );

  // ── paused-repo live announcements (derived from chips) ─────────────────────
  const pausedAnnounce = $derived(
    chips
      .filter((c) => c.drain?.paused)
      .map((c) =>
        m.repo_drain_paused_announce({
          repo: c.label,
          text: pausedText(c.drain!),
        }),
      )
      .join(" "),
  );

  // ── edge-fade scroll affordance ─────────────────────────────────────────────
  let scroller = $state<HTMLElement | null>(null);
  // inner track: width == scroll content width; observing it catches content-width
  // changes (rename/glyph/count digit) at a fixed chip count that the scroller's
  // own resize misses.
  let track = $state<HTMLElement | null>(null);
  let canScrollLeft = $state(false);
  let canScrollRight = $state(false);

  function recomputeScroll() {
    const el = scroller;
    if (!el) {
      canScrollLeft = false;
      canScrollRight = false;
      return;
    }
    canScrollLeft = el.scrollLeft > 1;
    canScrollRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
  }

  // Recompute whenever the chip set changes (and on mount).
  $effect(() => {
    // referencing chips makes this effect re-run when the rail content changes
    void chips.length;
    recomputeScroll();
  });

  // Keep the fades honest as either the scroller (viewport / container width) OR
  // the inner track (content width — label/icon/count change at a fixed chip count)
  // resizes. One observer, both elements, disconnected on cleanup.
  $effect(() => {
    const el = scroller;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => recomputeScroll());
    ro.observe(el);
    if (track) ro.observe(track);
    return () => ro.disconnect();
  });

  // Translate a vertical wheel delta to horizontal scroll so a fine pointer can
  // pan the rail without a trackpad gesture.
  function onWheel(e: WheelEvent) {
    const el = scroller;
    if (!el || e.deltaY === 0) return;
    // only hijack when there is hidden horizontal content to reveal
    if (el.scrollWidth <= el.clientWidth) return;
    el.scrollLeft += e.deltaY;
    e.preventDefault();
    recomputeScroll();
  }

  function scrollRailToStart() {
    const el = scroller;
    if (!el) return;
    el.scrollLeft = 0;
    recomputeScroll();
  }

  // Pinning is a secondary action: click keeps filtering, while right-click,
  // touch long-press, or mouse/stylus hold opens this anchored menu.
  let menu = $state<{ chip: RepoChip; x: number; y: number; opener: HTMLElement } | null>(null);
  let menuRepoWeb = $state<{
    repoPath: string;
    slug: string | null;
    webUrl: string | null;
    kind: ForgeKind | null;
  } | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let menuPos = $state<{ left: number; top: number } | null>(null);

  function repoLabel(chip: RepoChip): string {
    return chip.label;
  }

  /** The chip's emoji: the first of its keys that has one (`iconKeys`). */
  function chipIcon(chip: RepoChip): string | null {
    for (const key of chip.iconKeys) {
      const icon = projectIcons.iconFor(key);
      if (icon) return icon;
    }
    return null;
  }

  function chipAria(chip: RepoChip, active: boolean, pinned: boolean): string {
    const repo = repoLabel(chip);
    // With a multi-repo selection every selected chip is active, and a plain click collapses to
    // just this repo (not "show all") — so it needs a distinct label from the sole-selection one.
    const activeLabel =
      repoFilter.size > 1
        ? m.repo_filter_active_multi_aria({ repo })
        : m.repo_filter_active_aria({ repo });
    return [
      active ? activeLabel : m.repo_filter_apply_aria({ repo }),
      pinned ? m.repo_chip_pinned_aria() : "",
      noPrCiRepos.has(chip.repoPath) ? m.repo_chip_no_pr_ci() : "",
    ]
      .filter(Boolean)
      .join(" ");
  }

  // A project only other machines have (#2762) has no checkout here: its menu offers only what
  // needs none — pin and filter — and never asks the server about a path it doesn't have.
  function isLocalChip(chip: RepoChip): boolean {
    return projectKeySlug(chip.repoPath) === null;
  }

  function openPinMenu(chip: RepoChip, x: number, y: number, opener: HTMLElement): boolean {
    menu = { chip, x, y, opener };
    menuRepoWeb = { repoPath: chip.repoPath, slug: null, webUrl: null, kind: null };
    menuPos = null;
    if (isLocalChip(chip)) loadRepoWeb(chip.repoPath);
    else if (resolveProjectChip) void adoptCheckout(chip.repoPath);
    return true;
  }

  // The forge page of the menu's checkout, looked up lazily; a stale answer for a chip the menu
  // no longer shows is dropped.
  function loadRepoWeb(repoPath: string) {
    getRepoWeb(repoPath)
      .then((r) => {
        if (menu?.chip.repoPath !== repoPath) return;
        menuRepoWeb = { repoPath, ...r };
      })
      .catch(() => {
        if (menu?.chip.repoPath !== repoPath) return;
        menuRepoWeb = { repoPath, slug: null, webUrl: null, kind: null };
      });
  }

  // A project chip whose checkout turned up here since the page loaded: once the re-read names
  // the chip that now stands for it, the open menu becomes that checkout's own — its chip, its
  // forge page, and its chip button as the focus target (the rail dropped the project chip's).
  async function adoptCheckout(key: string) {
    const local = await resolveProjectChip!(key).catch(() => null);
    if (!local) return;
    await tick();
    const replacement = chips.find((c) => c.repoPath === local);
    if (!replacement || menu?.chip.repoPath !== key) return;
    menu = { ...menu, chip: replacement };
    menuRepoWeb = { repoPath: local, slug: null, webUrl: null, kind: null };
    loadRepoWeb(local);
    await tick();
    if (menu?.chip.repoPath !== local) return;
    const button = track?.querySelector<HTMLElement>(`.rs-chip[data-repo="${CSS.escape(local)}"]`);
    menu = { ...menu, opener: button ?? scroller ?? document.body };
  }

  function onContextMenu(e: MouseEvent, chip: RepoChip) {
    e.preventDefault();
    const opener = e.currentTarget as HTMLElement;
    const r = opener.getBoundingClientRect();
    const x = e.clientX === 0 && e.clientY === 0 ? r.left : e.clientX;
    const y = e.clientX === 0 && e.clientY === 0 ? r.bottom : e.clientY;
    openPinMenu(chip, x, y, opener);
  }

  const HOLD_MS = 500;
  const HOLD_SLOP = 10;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdPointerId: number | null = null;
  let holdStart: { x: number; y: number } | null = null;
  let holdFired = false;

  function clearHold() {
    clearTimeout(holdTimer);
    holdTimer = undefined;
    holdPointerId = null;
    holdStart = null;
  }

  function onPointerDown(e: PointerEvent, chip: RepoChip) {
    if (e.pointerType === "touch" || e.button !== 0) return;
    const opener = e.currentTarget as HTMLElement;
    holdFired = false;
    holdPointerId = e.pointerId;
    holdStart = { x: e.clientX, y: e.clientY };
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      if (!holdStart) return;
      const { x, y } = holdStart;
      holdFired = openPinMenu(chip, x, y, opener);
      clearHold();
    }, HOLD_MS);
  }

  function onPointerMove(e: PointerEvent) {
    if (holdPointerId !== e.pointerId || !holdStart) return;
    if (Math.hypot(e.clientX - holdStart.x, e.clientY - holdStart.y) > HOLD_SLOP) clearHold();
  }

  function onPointerEnd(e: PointerEvent) {
    if (holdPointerId === e.pointerId) clearHold();
    if (holdFired) e.preventDefault();
  }

  function onChipClick(e: MouseEvent, chip: RepoChip) {
    if (holdFired) {
      holdFired = false;
      return;
    }
    // Shift (mouse or keyboard Enter/Space) → additively toggle this repo into the selection;
    // a plain click resets to just this repo (the page's nextRepoFilter handles the details).
    onrepofilter(chip.repoPath, e.shiftKey);
  }

  function closeMenu() {
    menu = null;
    menuRepoWeb = null;
    menuPos = null;
    holdFired = false;
  }

  async function commitPin() {
    if (!menu) return;
    onpinrepo(pinnedRepo === menu.chip.repoPath ? null : menu.chip.repoPath);
    closeMenu();
    scrollRailToStart();
    await tick();
    scrollRailToStart();
  }

  // Menu twin of Shift+click: additively toggle this repo in/out of the herd filter (same
  // onrepofilter path as onChipClick), then close. Reaches touch users who lack the Shift gesture.
  function commitFilter() {
    if (!menu) return;
    onrepofilter(menu.chip.repoPath, true);
    closeMenu();
  }

  function commitRepoAssistant() {
    if (!menu || !onrepoassistant) return;
    const { repoPath } = menu.chip;
    closeMenu();
    onrepoassistant(repoPath);
  }

  function commitCleanTerminal() {
    if (!menu) return;
    const { repoPath } = menu.chip;
    closeMenu();
    oncleanterminal(repoPath);
  }

  // The repo settings window (#3443); a repo whose PRs wait for PR CI opens at Merge, where the
  // way out is.
  function openRepoSettings() {
    if (!menu) return;
    const { chip, opener } = menu;
    closeMenu();
    repoSettingsWindow.open(chip.repoPath, {
      section: noPrCiRepos.has(chip.repoPath) ? "merge" : undefined,
      opener,
    });
  }

  $effect(() => () => clearHold());

  $effect(() => {
    const node = menuEl;
    const current = menu;
    if (!node || !current) return;
    const r = node.getBoundingClientRect();
    const margin = 8;
    const left = Math.min(current.x, window.innerWidth - r.width - margin);
    const top = Math.min(current.y, window.innerHeight - r.height - margin);
    menuPos = { left: Math.max(margin, left), top: Math.max(margin, top) };
    // A menu that grows in place (adoptCheckout) keeps the item the user already moved to.
    if (!node.contains(document.activeElement))
      node.querySelector<HTMLElement>(".rs-menu-item")?.focus();
  });

  $effect(() => {
    const current = menu;
    if (!current) return;
    function onKeydown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        closeMenu();
        return;
      }
      // Roving focus across the menu items (they are tabindex="-1", so Arrow/Home/End — not Tab —
      // move between them). preventDefault so these keys don't scroll the page instead.
      if (!menuEl) return;
      const items = [...menuEl.querySelectorAll<HTMLElement>(".rs-menu-item")];
      if (items.length === 0) return;
      const idx = items.indexOf(document.activeElement as HTMLElement);
      let next = -1;
      if (e.key === "ArrowDown") next = idx < 0 ? 0 : (idx + 1) % items.length;
      else if (e.key === "ArrowUp")
        next = idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = items.length - 1;
      if (next >= 0) {
        e.preventDefault();
        items[next]?.focus();
      }
    }
    function onPointer(e: Event) {
      if (menuEl && !menuEl.contains(e.target as Node)) closeMenu();
    }
    window.addEventListener("keydown", onKeydown);
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("scroll", closeMenu, true);
    return () => {
      const opener = current.opener;
      window.removeEventListener("keydown", onKeydown);
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("scroll", closeMenu, true);
      queueMicrotask(() => {
        if (opener?.isConnected && document.activeElement === document.body) opener.focus();
      });
    };
  });
</script>

{#if railVisible}
  <div class="rs" role="group" aria-label={m.repo_switcher_label()}>
    <div
      class={["rs-scroller", { "fade-left": canScrollLeft, "fade-right": canScrollRight }]}
      bind:this={scroller}
      onscroll={recomputeScroll}
      onwheel={onWheel}
    >
      <!-- inner track: its width == the scroll content width, so a ResizeObserver
           on it catches label/icon/count content-width changes at a fixed chip
           count (which the scroller's own resize does not). -->
      <div class="rs-track" bind:this={track}>
        {#each shownChips as chip (chip.repoPath)}
          {const active = $derived(repoFilter.has(chip.repoPath))}
          {const pinned = $derived(pinnedRepo === chip.repoPath)}
          <button
            type="button"
            class={["rs-chip", { active, pinned }]}
            data-repo={chip.repoPath}
            aria-pressed={active}
            aria-label={chipAria(chip, active, pinned)}
            oncontextmenu={(e) => onContextMenu(e, chip)}
            onpointerdown={(e) => onPointerDown(e, chip)}
            onpointermove={onPointerMove}
            onpointerup={onPointerEnd}
            onpointercancel={onPointerEnd}
            {@attach fromAction(longPress, () => ({
              ms: HOLD_MS,
              onTrigger: (x, y) =>
                openPinMenu(
                  chip,
                  x,
                  y,
                  (document.elementFromPoint(x, y)?.closest(".rs-chip") as HTMLElement | null) ??
                    scroller ??
                    document.body,
                ),
            }))}
            onclick={(e) => onChipClick(e, chip)}
          >
            <span class="rs-glyph" aria-hidden="true">
              {chipIcon(chip) ?? "▣"}
            </span>
            <span class="rs-name">{repoLabel(chip)}</span>
            {#if pinned}
              <span class="rs-pin-mark" aria-hidden="true">⌖</span>
            {/if}
            <span class="rs-count">{chip.count}</span>
            {#if noPrCiRepos.has(chip.repoPath)}
              <span class="rs-hold-mark" aria-hidden="true">⚠</span>
            {/if}
            {#if chip.drain?.paused}
              <span class="rs-paused-dot" aria-hidden="true">●</span>
            {/if}
          </button>
        {/each}
      </div>
    </div>

    {#if activeChip}
      {#key activeChip.repoPath}
        <RepoChipTelemetry {onnotice} chip={activeChip} />
      {/key}
    {/if}
  </div>
{:else if loneChip && !mobile}
  <div class="rs">
    <RepoChipTelemetry {onnotice} chip={loneChip} />
  </div>
{/if}

{#if menu}
  {const menuPinned = $derived(pinnedRepo === menu.chip.repoPath)}
  {const menuFiltered = $derived(repoFilter.has(menu.chip.repoPath))}
  {const menuLocal = $derived(isLocalChip(menu.chip))}
  <div
    bind:this={menuEl}
    class="rs-menu"
    role="menu"
    tabindex="-1"
    aria-label={m.repo_chip_menu_label({ repo: repoLabel(menu.chip) })}
    style="left:{menuPos?.left ?? menu.x}px;top:{menuPos?.top ?? menu.y}px"
  >
    <button class="rs-menu-item" type="button" role="menuitem" tabindex="-1" onclick={commitPin}>
      <span class="rs-menu-icon" aria-hidden="true">{menuPinned ? "⌫" : "⌖"}</span>{menuPinned
        ? m.repo_chip_unpin()
        : m.repo_chip_pin()}
    </button>
    {#if onrepoassistant && menuLocal}
      <button
        class="rs-menu-item rs-menu-assistant"
        type="button"
        role="menuitem"
        tabindex="-1"
        onclick={commitRepoAssistant}
      >
        <span class="rs-menu-icon" aria-hidden="true">
          <AssistantGlyph size="1em" />
        </span>{assistantRepos.has(menu.chip.repoPath)
          ? m.repo_chip_assistant_open()
          : m.repo_chip_assistant_start()}
      </button>
    {/if}
    {#if menuLocal}
      <button
        class="rs-menu-item"
        type="button"
        role="menuitem"
        tabindex="-1"
        onclick={openRepoSettings}
      >
        <span class="rs-menu-icon" aria-hidden="true">⚙</span>
        <span class="rs-menu-text">
          {m.reposettings_menu_open()}
          <RepoMenuStatus
            repoPath={menu.chip.repoPath}
            noPrCiPayload={noPrCiRepos.has(menu.chip.repoPath)}
          />
        </span>
      </button>
      <button
        class="rs-menu-item"
        type="button"
        role="menuitem"
        tabindex="-1"
        onclick={commitCleanTerminal}
      >
        <span class="rs-menu-icon" aria-hidden="true">❯</span>{m.repo_chip_clean_terminal()}
      </button>
      {#if menuRepoWeb?.repoPath === menu.chip.repoPath && menuRepoWeb.kind === "github" && menuRepoWeb.webUrl}
        <!-- eslint-disable svelte/no-navigation-without-resolve -- external GitHub URL, not an app route -->
        <a
          class="rs-menu-item"
          role="menuitem"
          tabindex="-1"
          href={firstSafeHttpUrl(menuRepoWeb.webUrl) ?? undefined}
          target="_blank"
          rel="noopener"
          onclick={() => closeMenu()}
        >
          <span class="rs-menu-icon" aria-hidden="true">↗</span>{m.repo_chip_open_github()}
        </a>
      {/if}
    {/if}
    <button class="rs-menu-item" type="button" role="menuitem" tabindex="-1" onclick={commitFilter}>
      <span class="rs-menu-icon" aria-hidden="true">{menuFiltered ? "⊖" : "⊕"}</span>{menuFiltered
        ? m.repo_chip_remove_filter()
        : m.repo_chip_add_filter()}
    </button>
  </div>
{/if}

<!-- live region: paused-repo announcements (always present, visually hidden) -->
<div class="rs-live" role="status" aria-live="polite">{pausedAnnounce}</div>

<style>
  .rs {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    /* don't span the parent column — shrink-wrap to the rail content */
    align-self: flex-start;
    max-width: 100%;
    min-width: 0;
  }

  /* the horizontal, single-line scroller of filter chips (overflow viewport) */
  .rs-scroller {
    max-width: 100%;
    overflow-x: auto;
    overflow-y: hidden;
    /* a fixed single-line height so the rail never wraps */
    padding: 2px 0;
    scrollbar-width: none;
    /* peek cue: the visible at-rest peek comes from the .rs-track's trailing
       padding-right plus the narrow right-edge fade, which together guarantee the
       next chip's leading edge protrudes into view. scroll-padding-right keeps
       keyboard-focus scrollIntoView clear of the faded edge. */
    scroll-padding-right: 20px;
  }
  .rs-scroller::-webkit-scrollbar {
    display: none;
  }
  /* inner track: lays out the chips in one line; its width == scroll content width
     (observed for content-width edge-fade recompute). */
  .rs-track {
    display: flex;
    align-items: stretch;
    gap: 4px;
    width: fit-content;
    white-space: nowrap;
    /* trailing padding: ensures the right-most chip is never fully hidden behind
       the fade — it protrudes into the padding, giving the eye a real partial chip
       (the peek) even at scroll position 0. */
    padding-right: 20px;
  }
  /* tonal edge-fade affordance: fade whichever edge hides content. No colored
     element — a mask over the scroller's own pixels.
     Right fade is intentionally narrower (12px vs 24px left) so the partial
     chip behind it still reads as a chip — the fade is a secondary cue, the
     peeking chip shape is the primary one. */
  .rs-scroller.fade-left {
    mask-image: linear-gradient(to right, transparent 0, #000 24px);
  }
  .rs-scroller.fade-right {
    mask-image: linear-gradient(to left, transparent 0, #000 12px);
  }
  .rs-scroller.fade-left.fade-right {
    mask-image: linear-gradient(
      to right,
      transparent 0,
      #000 24px,
      #000 calc(100% - 12px),
      transparent 100%
    );
  }

  /* one filter chip = one tap target */
  .rs-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    font-family: inherit;
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-muted);
    background: none;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    padding: 3px 8px;
    cursor: pointer;
  }
  .rs-chip:hover,
  .rs-chip:focus-visible {
    color: var(--color-ink-bright);
    border-color: var(--color-line-bright);
  }
  /* active filter: amber text + amber border carry the selection (no underline) */
  .rs-chip.active {
    color: var(--color-amber);
    border-color: var(--color-amber);
  }
  .rs-chip.pinned:not(.active) {
    border-color: var(--color-line-bright);
  }
  /* the repo glyph is identity, not status — keep it on the ink ramp, never a
     status hue (Four-Light Rule). */
  .rs-glyph {
    color: var(--color-ink);
    text-transform: none;
  }
  .rs-name {
    font-family: var(--font-mono);
    color: inherit;
  }
  .rs-count {
    font-family: var(--font-mono);
    color: var(--color-faint);
    font-variant-numeric: tabular-nums;
  }
  .rs-pin-mark {
    color: var(--color-faint);
    font-size: var(--fs-micro);
    line-height: 1;
  }
  .rs-chip.active .rs-count {
    color: var(--color-amber);
  }
  /* small red marker that this repo's drain is paused (announced via live region) */
  .rs-paused-dot {
    color: var(--color-red);
    font-size: var(--fs-micro);
    line-height: 1;
  }
  .rs-hold-mark {
    color: var(--status-warn);
    font-size: var(--fs-micro);
    line-height: 1;
  }
  /* visually-hidden live region (no .sr-only util in app.css) */
  .rs-live {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .rs-menu {
    position: fixed;
    z-index: 60;
    min-width: 150px;
    max-width: calc(100vw - 16px);
    padding: 4px;
    background: var(--color-panel);
    border: 1px solid var(--color-line-bright);
    border-radius: 3px;
    box-shadow: 0 8px 24px color-mix(in srgb, var(--color-bg) 60%, transparent);
    display: flex;
    flex-direction: column;
  }
  .rs-menu:focus {
    outline: none;
  }
  .rs-menu-item {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    padding: 8px 11px;
    border: 0;
    border-radius: 2px;
    background: transparent;
    color: var(--color-ink-bright);
    font: inherit;
    font-size: var(--fs-base);
    text-align: left;
    text-decoration: none;
    cursor: pointer;
  }
  .rs-menu-item:hover,
  .rs-menu-item:focus-visible {
    background: var(--color-hover);
    outline: none;
  }
  .rs-menu-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .rs-menu-icon {
    width: 1em;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    text-align: center;
    flex-shrink: 0;
  }
  /* The assistant's sparkle, in its own amber: the item starts a companion, not a repo setting. */
  .rs-menu-assistant .rs-menu-icon {
    display: flex;
    justify-content: center;
    color: var(--color-amber);
  }

  /* Coarse pointers: ≥44px tap targets on the chips (mirrors the QueueStrip /
     TopBar coarse-pointer pattern). */
  @media (pointer: coarse) {
    .rs-chip {
      min-height: 44px;
      min-width: 44px;
      justify-content: center;
    }
    /* The menu is reached via long-press on touch, so its items are tap targets too. */
    .rs-menu-item {
      min-height: 44px;
    }
  }
</style>
