<script lang="ts">
  import { untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { m } from "#lib/paraglide/messages.js";
  import { openDialogs } from "#lib/open-dialogs.svelte.js";
  import { PHONE_LAYOUT_QUERY } from "#lib/phone-layout.js";
  import { portal } from "#lib/portal.js";
  import {
    ARM_MS,
    menuNavIndex,
    visibleGroups,
    type CtxItem,
    type CtxLine,
    type CtxModel,
  } from "./model";

  // The shared row context menu (epic #3888): a non-clickable context line, then the model's
  // groups in order and a separated danger block.
  //  - Desktop: per the design system's popover rule it is anchored and non-blocking — NO scrim;
  //    outside-click, Esc and scroll dismiss it.
  //  - Phone layout (PHONE_LAYOUT_QUERY, the page's `mobile`): a modal bottom sheet (#3893) — a
  //    labelled aria-modal dialog with a grip, the same menu and a Close button over the canonical
  //    `.scrim`. It is portaled to <body> and makes every other body child inert while open, so
  //    the background leaves the accessibility tree, the focus order and pointer input; a tap on
  //    the scrim, Close or Esc dismisses it.
  // It can render INSIDE a11yDialog modals (BacklogOverlay, NewTask), so Esc is caught in the
  // CAPTURE phase and preventDefault()ed: a11yDialog yields only on defaultPrevented, otherwise the
  // host dialog would close too. Every other plain keystroke stays inside the menu (see the
  // keyboard effect).
  let {
    x,
    y,
    label,
    model,
    opener = undefined,
    anchored = false,
    returnFocus = undefined,
    onclose,
  }: {
    /** Viewport coordinates of the right-click / long-press that opened the menu. */
    x: number;
    y: number;
    /** The menu's accessible name. */
    label: string;
    model: CtxModel;
    /** The element that opened the menu: framed while the menu is open, focused again on close;
     *  the menu closes when it leaves the document. */
    opener?: HTMLElement;
    /** The opener is a trigger button (⋯): the popover hangs below it — never across it — and a
     *  pointerdown on it is not outside, so its own click toggles. */
    anchored?: boolean;
    /** Focused on close instead of the opener (a listbox that keeps focus via
     *  aria-activedescendant). */
    returnFocus?: HTMLElement;
    onclose: () => void;
  } = $props();

  const uid = $props.id();
  const headId = `${uid}-head`;
  const footId = `${uid}-foot`;
  const lineId = (item: CtxItem, line: CtxLine) => `${uid}-line-${item.key}-${line.key}`;
  const groups = $derived(visibleGroups(model));
  const itemKeys = $derived(groups.flatMap((g) => g.items.map((i) => i.key)));

  const phone = new MediaQuery(PHONE_LAYOUT_QUERY);
  const sheet = $derived(phone.current);

  /** The role="menu" element (both modes). */
  let el = $state<HTMLDivElement>();
  /** Sheet mode: the portaled layer (scrim + dialog), the dialog and its Close button. */
  let layerEl = $state<HTMLDivElement>();
  let sheetEl = $state<HTMLDivElement>();
  let closeBtn = $state<HTMLButtonElement>();

  function buttons(): HTMLButtonElement[] {
    return el ? Array.from(el.querySelectorAll<HTMLButtonElement>(".cm-item")) : [];
  }

  /** Where focus goes when the menu has no item to hold it: Close in a sheet, the menu itself in a
   *  popover — never <body>, where neither the keyboard effect nor Esc's trap could reach it. */
  function focusFallback() {
    (sheet ? closeBtn : el)?.focus();
  }

  // Keep the popover inside the viewport. Unanchored, its height is capped by CSS (it scrolls
  // inside) and its position is clamped from the pointer. Anchored, it sits below the trigger and
  // its height is capped to the space beneath it instead. Recomputed whenever the menu's size or
  // the viewport changes — an item that appears in an open menu must not push it past the bottom
  // edge, nor a shorter window leave its lower items out of reach. The sheet is not positioned.
  let pos = $state<{ left: number; top: number; maxHeight?: number } | null>(null);
  $effect(() => {
    const node = el;
    const ax = x;
    const ay = y;
    const anchor = anchored ? opener : undefined;
    if (!node || sheet) return;
    const place = () => {
      const margin = 8;
      const r = node.getBoundingClientRect();
      const left = (want: number) =>
        Math.max(margin, Math.min(want, window.innerWidth - r.width - margin));
      if (anchor) {
        const a = anchor.getBoundingClientRect();
        const top = a.bottom + 4;
        pos = {
          left: left(a.right - r.width),
          top,
          maxHeight: Math.max(0, window.innerHeight - top - margin),
        };
        return;
      }
      pos = {
        left: left(ax),
        top: Math.max(margin, Math.min(ay, window.innerHeight - r.height - margin)),
      };
    };
    untrack(place);
    const ro = new ResizeObserver(() => untrack(place));
    ro.observe(node);
    const onResize = () => untrack(place);
    window.addEventListener("resize", onResize);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", onResize);
    };
  });
  const popoverStyle = $derived.by(() => {
    const p = pos ?? { left: x, top: y };
    const cap = p.maxHeight == null ? "" : `;max-height:${p.maxHeight}px`;
    return `left:${p.left}px;top:${p.top}px${cap}`;
  });

  // Sheet mode: portal the layer to <body> (out of any transformed or contained host) and isolate
  // everything else while it is open — inert takes the background out of the accessibility tree,
  // the focus order and pointer input. Only the children this sheet made inert are restored, and
  // before the focus hand-off (a microtask, below). Counted as an open dialog, so a self-opening
  // dialog waits.
  $effect(() => {
    const layer = layerEl;
    if (!layer) return;
    const moved = portal(layer);
    layer.addEventListener("contextmenu", preventNative);
    const made: HTMLElement[] = [];
    for (const child of Array.from(document.body.children)) {
      if (child === layer || !(child instanceof HTMLElement) || child.inert) continue;
      child.inert = true;
      made.push(child);
    }
    // untrack: opened() reads the count it bumps.
    untrack(() => openDialogs.opened());
    return () => {
      for (const child of made) child.inert = false;
      openDialogs.closed();
      layer.removeEventListener("contextmenu", preventNative);
      moved.destroy();
    };
  });

  // The menu owns the keyboard while it holds focus. A native listener on its root (the menu, or
  // the sheet's dialog) — not a delegated onkeydown, which would run at the app root after every
  // ancestor's native listener: it moves focus and stops every plain keystroke here, so host list
  // shortcuts (IssuesPanel's arrows and `a`), a host's Esc handling and a11yDialog's Tab trap never
  // see them. Chords with Ctrl/Meta/Alt still reach the app. Enter/Space still activate the
  // focused button. Arrows and Home/End rotate the items; in a sheet, Tab also visits Close, so
  // focus never leaves the dialog.
  let lastFocused: HTMLButtonElement | null = null;
  let lastIndex = 0;
  $effect(() => {
    const node = sheet ? sheetEl : el;
    if (!node) return;
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      e.stopPropagation();
      const items = buttons();
      const ring = e.key === "Tab" && sheet && closeBtn ? [...items, closeBtn] : items;
      const current = ring.indexOf(document.activeElement as HTMLButtonElement);
      const next = menuNavIndex(e.key, e.shiftKey, current, ring.length);
      if (next === null) return;
      e.preventDefault();
      ring[next]!.focus();
    }
    function onFocusIn(e: FocusEvent) {
      const list = buttons();
      const i = list.indexOf(e.target as HTMLButtonElement);
      // Focus on a non-item (Close, the menu root) forgets the last item, so a later removal
      // doesn't pull focus back into the list.
      lastFocused = i < 0 ? null : list[i]!;
      if (i >= 0) lastIndex = i;
    }
    node.addEventListener("keydown", onKey);
    node.addEventListener("focusin", onFocusIn);
    return () => {
      node.removeEventListener("keydown", onKey);
      node.removeEventListener("focusin", onFocusIn);
    };
  });

  // Open with the first item focused — once per presentation, after the focusin listener is in
  // place, so focus survival knows the starting item. No item → the fallback.
  $effect(() => {
    const node = el;
    const close = closeBtn;
    if (!node || (sheet && !close)) return;
    untrack(() => {
      const first = buttons()[0];
      if (first) first.focus();
      else focusFallback();
    });
  });

  // Two-click: an item with `confirm` arms on the first click (⚠ + the question + "click again")
  // and fires on a second click within ARM_MS; otherwise it falls back.
  let armed = $state<string | null>(null);
  let armTimer: ReturnType<typeof setTimeout> | undefined;
  function disarm() {
    clearTimeout(armTimer);
    armTimer = undefined;
    armed = null;
  }
  function activate(item: CtxItem) {
    if (item.confirm !== undefined && armed !== item.key) {
      clearTimeout(armTimer);
      armed = item.key;
      armTimer = setTimeout(disarm, ARM_MS);
      return;
    }
    disarm();
    item.onselect();
    onclose();
  }

  // The model is live (a session can end while the menu is open). When the focused item goes
  // away, hand focus to the item now at its place so the keyboard stays in the menu — or, when no
  // item is left, to the fallback; an armed item that goes away disarms.
  $effect(() => {
    const keys = itemKeys;
    untrack(() => {
      if (lastFocused && !lastFocused.isConnected) {
        const list = buttons();
        lastFocused = null;
        const next = list[Math.min(lastIndex, list.length - 1)];
        if (next) next.focus();
        else focusFallback();
      }
      if (armed !== null && !keys.includes(armed)) disarm();
    });
  });

  // Frame the row whose menu is open. An attribute, not a class: Svelte never rewrites it.
  $effect(() => {
    const target = opener;
    if (!target) return;
    target.setAttribute("data-ctx-target", "");
    return () => target.removeAttribute("data-ctx-target");
  });

  // The opener left the document (its row was filtered out or refreshed away, the detail it sat
  // in was swapped, a herd card left): its menu would keep offering actions for something no
  // longer on screen, so it closes. A keyed move keeps the node connected by the time this runs.
  $effect(() => {
    const target = opener;
    if (!target) return;
    const watch = new MutationObserver(() => {
      if (!target.isConnected) onclose();
    });
    watch.observe(document.body, { childList: true, subtree: true });
    return () => watch.disconnect();
  });

  $effect(() => {
    const asSheet = sheet;
    function onKeydown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onclose();
    }
    // A pointerdown outside closes the popover — except on an anchored trigger, whose own click
    // toggles. The sheet's scrim takes every outside pointer and closes on its click instead (no
    // tap falls through to the row behind it).
    function onPointer(e: Event) {
      const t = e.target as Node;
      if (!el || el.contains(t) || (anchored && opener?.contains(t))) return;
      onclose();
    }
    // Scrolling behind the popover moves its anchor and dismisses it; scrolling the menu itself
    // (a long menu on a short screen) does not. The sheet has no anchor to lose.
    function onScroll(e: Event) {
      if (el && el.contains(e.target as Node)) return;
      onclose();
    }
    window.addEventListener("keydown", onKeydown, { capture: true });
    if (!asSheet) {
      window.addEventListener("pointerdown", onPointer, true);
      window.addEventListener("scroll", onScroll, true);
    }
    return () => {
      window.removeEventListener("keydown", onKeydown, { capture: true });
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  });

  // Once the menu unmounts: give focus back — to returnFocus, else the opener — but only when it
  // fell to <body>; an action that moved focus elsewhere (a popover, a dialog, a textarea) keeps
  // it. Deferred a microtask, after the sheet has lifted its inert.
  $effect(() => () => {
    clearTimeout(armTimer);
    const target = untrack(() => returnFocus ?? opener);
    queueMicrotask(() => {
      if (target?.isConnected && document.activeElement === document.body) target.focus();
    });
  });

  /** Never the browser's own menu over this one — a right-click or long-press inside it, or the
   *  keyboard `contextmenu` Windows fires on keyup after focus moved in here. */
  function preventNative(e: Event) {
    e.preventDefault();
  }
</script>

{#if sheet}
  <!-- One portaled layer (see the sheet effect): the canonical scrim and the modal dialog. -->
  <div bind:this={layerEl} class="cm-layer">
    <!-- eslint-disable-next-line svelte/no-static-element-interactions -- the scrim's only job is
         outside-tap dismissal; Close and Escape cover the keyboard path. -->
    <div class="scrim cm-scrim" aria-hidden="true" onclick={onclose}></div>
    <div bind:this={sheetEl} class="cm-sheet" role="dialog" aria-modal="true" aria-label={label}>
      <div class="cm-grip" aria-hidden="true"></div>
      {@render menu()}
      <button bind:this={closeBtn} class="cm-close" type="button" onclick={onclose}>
        {m.ctxmenu_close()}
      </button>
    </div>
  </div>
{:else}
  {@render menu()}
{/if}

{#snippet menu()}
  <div
    bind:this={el}
    class={["ctx-menu", { sheet }]}
    role="menu"
    tabindex="-1"
    aria-label={label}
    aria-describedby={model.foot ? `${headId} ${footId}` : headId}
    style={sheet ? undefined : popoverStyle}
    oncontextmenu={preventNative}
  >
    <div class="cm-head" id={headId} role="presentation">
      <div class="cm-head-line">
        <span class="cm-id">{model.head.id}</span>
        <span class={["cm-kind", { accent: model.head.accent }]}>{model.head.kind}</span>
        <span class="cm-state">
          <span class="cm-dot tone-{model.head.state.tone}" aria-hidden="true"></span>
          {model.head.state.label}
        </span>
      </div>
      <div class="cm-title">{model.head.title}</div>
    </div>
    {#each groups as group (group.key)}
      <div class="cm-sep" role="separator"></div>
      <div class={["cm-group", { danger: group.danger }]} role="group" aria-label={group.heading}>
        {#if group.heading}
          <div class="cm-heading" aria-hidden="true">{group.heading}</div>
        {/if}
        {#each group.items as item (item.key)}
          {@render entry(item)}
        {/each}
      </div>
    {/each}
    {#if model.foot}
      <div class="cm-sep" role="separator"></div>
      <div class="cm-foot" id={footId} role="presentation">{model.foot}</div>
    {/if}
  </div>
{/snippet}

{#snippet entry(item: CtxItem)}
  {const isArmed = $derived(armed === item.key)}
  {const lines = $derived(item.lines ?? [])}
  <button
    class={["cm-item", { armed: isArmed }]}
    type="button"
    role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
    aria-checked={item.checked}
    aria-label={isArmed ? undefined : item.ariaLabel}
    aria-describedby={lines.length > 0 ? lines.map((l) => lineId(item, l)).join(" ") : undefined}
    tabindex="-1"
    title={item.title}
    onclick={() => activate(item)}
  >
    <span class="cm-icon" aria-hidden="true">{isArmed ? "⚠" : item.icon}</span>
    <span class="cm-label">{isArmed ? item.confirm : item.label}</span>
    {#if isArmed}
      <span class="cm-note">{m.ctxmenu_confirm_again()}</span>
    {:else if item.note}
      <span class={["cm-note", { mono: item.noteMono }]}>{item.note}</span>
    {/if}
  </button>
  {#each lines as line (line.key)}
    <div class={["cm-line", { warn: line.warn }]} id={lineId(item, line)} role="presentation">
      {#if line.warn}<span aria-hidden="true">⚠</span>{/if}
      {line.text}
    </div>
  {/each}
{/snippet}

<style>
  .ctx-menu {
    position: fixed;
    z-index: 60;
    box-sizing: border-box;
    min-width: 220px;
    width: max-content;
    max-width: min(360px, calc(100vw - 16px));
    max-height: calc(100dvh - 16px);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 4px;
    background: var(--color-panel);
    border: 1px solid var(--color-line-bright);
    border-radius: 3px;
    box-shadow: var(--shadow-popover);
    display: flex;
    flex-direction: column;
  }
  .ctx-menu > * {
    flex-shrink: 0;
  }
  .ctx-menu:focus {
    outline: none;
  }

  /* Context line: identifier · kind · state, the title beneath. */
  .cm-head {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    padding: 5px 11px 6px;
  }
  .cm-head-line {
    display: flex;
    align-items: center;
    gap: 7px;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    white-space: nowrap;
  }
  .cm-id {
    font-family: var(--font-mono);
    color: var(--color-ink);
  }
  .cm-kind {
    padding: 0 4px;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  /* An epic's chip reads amber, as the herd's EPIC badge. */
  .cm-kind.accent {
    border-color: color-mix(in srgb, var(--color-amber) 55%, var(--color-line-bright));
    color: var(--color-amber);
  }
  .cm-state {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .cm-dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--status-idle);
  }
  .tone-running {
    background: var(--status-running);
  }
  .tone-review {
    background: var(--status-review);
  }
  .tone-done {
    background: var(--status-done);
  }
  .tone-warn {
    background: var(--status-warn);
  }
  .tone-blocked,
  .tone-stuck {
    background: var(--status-blocked);
  }
  .tone-ready {
    background: var(--color-green);
  }
  .tone-merged {
    background: var(--status-merged);
  }
  .tone-next {
    background: transparent;
    box-shadow: inset 0 0 0 1.5px var(--status-running);
  }
  .tone-waiting {
    background: var(--color-faint);
  }
  .cm-title {
    overflow: hidden;
    color: var(--color-ink-bright);
    font-size: var(--fs-meta);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cm-sep {
    height: 1px;
    margin: 3px 6px;
    background: var(--color-line);
  }
  .cm-group {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .cm-heading {
    padding: 4px 11px 2px;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    letter-spacing: 0.18em;
    text-transform: uppercase;
  }

  .cm-item {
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
    cursor: pointer;
  }
  .cm-item:hover,
  .cm-item:focus-visible {
    background: var(--color-hover);
    outline: none;
  }
  .cm-icon {
    flex-shrink: 0;
    width: 1em;
    font-size: var(--fs-meta);
    text-align: center;
  }
  .cm-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cm-note {
    flex-shrink: 0;
    margin-left: 12px;
    color: var(--color-faint);
    font-size: var(--fs-micro);
    white-space: nowrap;
  }
  .cm-note.mono {
    font-family: var(--font-mono);
  }
  /* A line under an item, aligned with its label (item padding + icon + gap). */
  .cm-line {
    padding: 0 11px 4px calc(11px + var(--fs-meta) + 9px);
    color: var(--color-muted);
    font-size: var(--fs-micro);
  }
  .cm-line.warn {
    color: var(--status-warn);
  }
  .cm-foot {
    padding: 5px 11px 6px;
    color: var(--color-muted);
    font-size: var(--fs-micro);
  }

  /* Armed two-click: the same look in every menu — ⚠, the question, "click again" on the right. */
  .cm-item.armed {
    background: color-mix(in srgb, var(--status-warn) 14%, var(--color-panel));
  }
  .cm-item.armed:hover,
  .cm-item.armed:focus-visible {
    background: color-mix(in srgb, var(--status-warn) 22%, var(--color-panel));
  }
  .cm-item.armed .cm-icon,
  .cm-item.armed .cm-note {
    color: var(--status-warn);
  }

  /* Danger block: costs work — red, set apart by its separator. */
  .danger .cm-item {
    color: var(--color-red);
  }
  .danger .cm-item:hover,
  .danger .cm-item:focus-visible,
  .danger .cm-item.armed {
    background: color-mix(in srgb, var(--color-red) 14%, var(--color-panel));
  }
  .danger .cm-item.armed:hover,
  .danger .cm-item.armed:focus-visible {
    background: color-mix(in srgb, var(--color-red) 22%, var(--color-panel));
  }
  .danger .cm-item.armed .cm-icon,
  .danger .cm-item.armed .cm-note {
    color: var(--color-red);
  }

  /* Phone layout: the rising bottom sheet (ReposSheet's recipe — the design system's sanctioned
     "sheet lift" shadow and 12px top radius, `head` as its ground) over the canonical scrim. The
     menu scrolls inside it; Close stays visible below it. */
  .cm-scrim {
    z-index: 60;
    touch-action: none;
  }
  .cm-sheet {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 61;
    box-sizing: border-box;
    max-height: 85dvh;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    padding-bottom: max(12px, env(safe-area-inset-bottom));
    background: var(--color-head);
    border-top: 1px solid var(--color-line-bright);
    border-radius: 12px 12px 0 0;
    box-shadow: 0 -8px 40px rgba(0, 0, 0, 0.5);
  }
  @media (prefers-reduced-motion: no-preference) {
    .cm-sheet {
      animation: cm-sheet-rise 0.18s ease-out;
    }
  }
  @keyframes cm-sheet-rise {
    from {
      transform: translateY(12px);
      opacity: 0;
    }
  }
  .cm-grip {
    flex: none;
    align-self: center;
    width: 36px;
    height: 3px;
    border-radius: 2px;
    background: var(--color-line-bright);
  }
  .ctx-menu.sheet {
    position: static;
    flex: 0 1 auto;
    min-height: 0;
    width: auto;
    max-width: none;
    max-height: none;
    padding: 0;
    background: transparent;
    border: 0;
    box-shadow: none;
  }
  .sheet .cm-title {
    color: var(--color-ink-bright);
    font-size: var(--fs-lg);
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .sheet .cm-item {
    min-height: 48px;
  }
  .cm-close {
    flex: none;
    min-height: 48px;
    width: 100%;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    background: transparent;
    color: var(--color-ink-bright);
    font: inherit;
    font-size: var(--fs-base);
    cursor: pointer;
  }
  .cm-close:hover,
  .cm-close:focus-visible {
    background: var(--color-hover);
    outline: none;
  }

  /* The row whose menu is open. */
  :global([data-ctx-target]) {
    outline: 1px solid var(--color-amber);
    outline-offset: -1px;
  }
</style>
