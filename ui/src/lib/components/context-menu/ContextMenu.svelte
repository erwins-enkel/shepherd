<script lang="ts">
  import { untrack } from "svelte";
  import { m } from "#lib/paraglide/messages.js";
  import {
    ARM_MS,
    menuNavIndex,
    visibleGroups,
    type CtxItem,
    type CtxLine,
    type CtxModel,
  } from "./model";

  // The shared row context menu (epic #3888): a non-clickable context line, then the model's
  // groups in order and a separated danger block. Per the design system's popover rule it is
  // anchored and non-blocking — NO scrim; outside-click, Esc and scroll dismiss it. It can render
  // INSIDE a11yDialog modals (BacklogOverlay, NewTask), so Esc is caught in the CAPTURE phase and
  // preventDefault()ed: a11yDialog yields only on defaultPrevented, otherwise the host dialog
  // would close too. Every other plain keystroke stays inside the menu (see the keyboard effect).
  let {
    x,
    y,
    label,
    model,
    opener = undefined,
    onclose,
  }: {
    /** Viewport coordinates of the right-click / long-press that opened the menu. */
    x: number;
    y: number;
    /** The menu's accessible name. */
    label: string;
    model: CtxModel;
    /** The row that opened the menu: framed while the menu is open, focused again on close. */
    opener?: HTMLElement;
    onclose: () => void;
  } = $props();

  const uid = $props.id();
  const headId = `${uid}-head`;
  const footId = `${uid}-foot`;
  const lineId = (item: CtxItem, line: CtxLine) => `${uid}-line-${item.key}-${line.key}`;
  const groups = $derived(visibleGroups(model));
  const itemKeys = $derived(groups.flatMap((g) => g.items.map((i) => i.key)));

  let el = $state<HTMLDivElement>();

  function buttons(): HTMLButtonElement[] {
    return el ? Array.from(el.querySelectorAll<HTMLButtonElement>(".cm-item")) : [];
  }

  // Keep the whole menu inside the viewport. Its height is capped by CSS (it scrolls inside), and
  // the position is recomputed from the anchor whenever its size changes — an item that appears
  // in an open menu must not push it past the bottom edge.
  let pos = $state<{ left: number; top: number } | null>(null);
  $effect(() => {
    const node = el;
    const ax = x;
    const ay = y;
    if (!node) return;
    const place = () => {
      const r = node.getBoundingClientRect();
      const margin = 8;
      pos = {
        left: Math.max(margin, Math.min(ax, window.innerWidth - r.width - margin)),
        top: Math.max(margin, Math.min(ay, window.innerHeight - r.height - margin)),
      };
    };
    untrack(place);
    const ro = new ResizeObserver(() => untrack(place));
    ro.observe(node);
    return () => ro.disconnect();
  });

  // The menu owns the keyboard while it holds focus. A native listener on the menu itself (not a
  // delegated onkeydown, which would run at the app root after every ancestor's native listener):
  // it moves focus and stops every plain keystroke here, so host list shortcuts (IssuesPanel's
  // arrows and `a`), a host's Esc handling and a11yDialog's Tab trap never see them. Chords with
  // Ctrl/Meta/Alt still reach the app. Enter/Space still activate the focused button.
  let lastFocused: HTMLButtonElement | null = null;
  let lastIndex = 0;
  $effect(() => {
    const node = el;
    if (!node) return;
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      e.stopPropagation();
      const list = buttons();
      const current = list.indexOf(document.activeElement as HTMLButtonElement);
      const next = menuNavIndex(e.key, e.shiftKey, current, list.length);
      if (next === null) return;
      e.preventDefault();
      list[next]!.focus();
    }
    function onFocusIn(e: FocusEvent) {
      const list = buttons();
      const i = list.indexOf(e.target as HTMLButtonElement);
      if (i < 0) return;
      lastFocused = list[i]!;
      lastIndex = i;
    }
    node.addEventListener("keydown", onKey);
    node.addEventListener("focusin", onFocusIn);
    return () => {
      node.removeEventListener("keydown", onKey);
      node.removeEventListener("focusin", onFocusIn);
    };
  });

  // Open with the first item focused — once, on mount (after the focusin listener is in place, so
  // focus survival knows the starting item).
  $effect(() => {
    if (el) untrack(() => buttons()[0]?.focus());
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
  // away, hand focus to the item now at its place so the keyboard stays in the menu; an armed
  // item that goes away disarms.
  $effect(() => {
    const keys = itemKeys;
    untrack(() => {
      if (lastFocused && !lastFocused.isConnected) {
        const list = buttons();
        lastFocused = null;
        list[Math.min(lastIndex, list.length - 1)]?.focus();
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

  $effect(() => {
    function onKeydown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onclose();
    }
    function onPointer(e: Event) {
      if (el && !el.contains(e.target as Node)) onclose();
    }
    // Scrolling behind the menu moves its anchor and dismisses it; scrolling the menu itself
    // (a long menu on a short screen) does not.
    function onScroll(e: Event) {
      if (el && el.contains(e.target as Node)) return;
      onclose();
    }
    window.addEventListener("keydown", onKeydown, { capture: true });
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("keydown", onKeydown, { capture: true });
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("scroll", onScroll, true);
      clearTimeout(armTimer);
      // Give focus back to the opener once the menu unmounts, but only when it fell to <body> —
      // an action that moved focus elsewhere (a popover, a dialog, a textarea) keeps it.
      const target = opener;
      queueMicrotask(() => {
        if (target?.isConnected && document.activeElement === document.body) target.focus();
      });
    };
  });
</script>

<div
  bind:this={el}
  class="ctx-menu"
  role="menu"
  tabindex="-1"
  aria-label={label}
  aria-describedby={model.foot ? `${headId} ${footId}` : headId}
  style="left:{pos?.left ?? x}px;top:{pos?.top ?? y}px"
>
  <div class="cm-head" id={headId} role="presentation">
    <div class="cm-head-line">
      <span class="cm-id">{model.head.id}</span>
      <span class="cm-kind" class:accent={model.head.accent}>{model.head.kind}</span>
      <span class="cm-state">
        <span class="cm-dot tone-{model.head.state.tone}" aria-hidden="true"></span>
        {model.head.state.label}
      </span>
    </div>
    <div class="cm-title">{model.head.title}</div>
  </div>
  {#each groups as group (group.key)}
    <div class="cm-sep" role="separator"></div>
    <div class="cm-group" class:danger={group.danger} role="group" aria-label={group.heading}>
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

{#snippet entry(item: CtxItem)}
  {@const isArmed = armed === item.key}
  {@const lines = item.lines ?? []}
  <button
    class="cm-item"
    class:armed={isArmed}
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
      <span class="cm-note" class:mono={item.noteMono}>{item.note}</span>
    {/if}
  </button>
  {#each lines as line (line.key)}
    <div class="cm-line" class:warn={line.warn} id={lineId(item, line)} role="presentation">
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
    background: var(--color-blue);
  }
  .tone-done {
    background: var(--status-done);
  }
  .tone-warn {
    background: var(--status-warn);
  }
  .tone-blocked {
    background: var(--status-blocked);
  }
  .tone-ready {
    background: var(--color-green);
  }
  .tone-muted {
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

  /* The row whose menu is open. */
  :global([data-ctx-target]) {
    outline: 1px solid var(--color-amber);
    outline-offset: -1px;
  }
</style>
