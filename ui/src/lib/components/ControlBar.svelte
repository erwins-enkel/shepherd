<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import { controlKeys, type ControlKey, type ControlGroup } from "#lib/controlKeys.js";

  // `include` renders only the listed groups (omit for all); `scroll=false`
  // fits content instead of growing+scrolling, for a fixed edge cluster. This
  // lets the ctrl-row freeze Esc on the left and scroll Tab/Space + arrows +
  // ^-keys in the middle, each as its own ControlBar.
  let {
    onkey,
    include,
    scroll = true,
  }: {
    onkey: (seq: string) => void;
    include?: ControlGroup[];
    scroll?: boolean;
  } = $props();

  // Chunk the flat, group-ordered key list into runs of the same group so each
  // run can render inside its own "well" (Gestalt common-region). Derived so it
  // re-chunks if the locale (and thus the labels) changes.
  const groups = $derived.by(() => {
    const out: ControlKey[][] = [];
    for (const k of controlKeys()) {
      if (include && !(k.group && include.includes(k.group))) continue;
      const last = out.at(-1);
      if (last && last[0].group === k.group) last.push(k);
      else out.push([k]);
    }
    return out;
  });

  // Tap-vs-drag: the bar scrolls horizontally (overflow-x), so a finger that
  // lands on a key and drags to scroll must NOT fire it. Arm on pointerdown,
  // disarm once the pointer moves past a small slop (it's a scroll) or when the
  // browser takes the gesture over for scrolling (pointercancel), and only act
  // on a clean tap at pointerup. preventDefault on the *up* — not the down —
  // suppresses the synthetic click so the key never blurs the terminal (which
  // would dismiss the mobile soft keyboard), while leaving native horizontal
  // scrolling intact. Mirrors SteerBar.
  const TAP_SLOP = 10;
  let armedId: number | null = null;
  let startX = 0;
  let startY = 0;

  function down(e: PointerEvent) {
    armedId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
  }
  function move(e: PointerEvent) {
    if (armedId !== e.pointerId) return;
    if (Math.abs(e.clientX - startX) > TAP_SLOP || Math.abs(e.clientY - startY) > TAP_SLOP) {
      armedId = null;
    }
  }
  function cancel(e: PointerEvent) {
    if (armedId === e.pointerId) armedId = null;
  }
  function tap(e: PointerEvent, seq: string) {
    if (armedId !== e.pointerId) return;
    armedId = null;
    e.preventDefault();
    onkey(seq);
  }
</script>

<div
  class="ctrl-bar"
  class:noscroll={!scroll}
  role="toolbar"
  aria-label={m.controlbar_toolbar_aria()}
>
  {#each groups as group (group[0].group)}
    <div class="group" role="group">
      {#each group as k (k.seq)}
        <button
          type="button"
          class="key"
          class:escape={k.tone === "escape"}
          class:danger={k.tone === "danger"}
          aria-label={k.aria}
          onpointerdown={down}
          onpointermove={move}
          onpointercancel={cancel}
          onpointerup={(e) => tap(e, k.seq)}
        >
          {k.label}
        </button>
      {/each}
    </div>
  {/each}
</div>

<style>
  .ctrl-bar {
    display: flex;
    /* wide gap between groups; keys *within* a group sit tight (see .group) so
       proximity tells which keys belong together */
    gap: 10px;
    /* no horizontal gutter by default — the leading frozen .noscroll bar owns the
       left gutter (see below); a trailing scrolling bar must not repeat it or it
       opens a double gap from the frozen edge (e.g. Esc→Tab) */
    padding: 6px 0;
    overflow-x: auto;
    white-space: nowrap;
    /* take remaining row width and allow shrink-to-fit so the internal
       overflow-x scroll engages instead of widening the whole row */
    flex: 1 1 0;
    min-width: 0;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
  }
  .ctrl-bar::-webkit-scrollbar {
    display: none;
  }
  /* fixed edge cluster (e.g. Esc): fit content, never grow or scroll. Owns the
     row's left gutter (10px) which — with the group's 3px well padding — lines
     Esc's left edge up with the collapsed broadcast chip above it. */
  .ctrl-bar.noscroll {
    flex: 0 0 auto;
    overflow: visible;
    padding-left: 10px;
  }

  /* one "well" per group — faint common-region backing so the eye chunks
     Tab/Space · arrows · ^-signals into three units instead of one long row */
  .group {
    display: flex;
    gap: 4px;
    flex: 0 0 auto;
    padding: 3px;
    background: color-mix(in srgb, var(--color-ink) 5%, transparent);
    border-radius: 2px;
  }

  .key {
    flex: 0 0 auto;
    min-width: 44px;
    height: 44px;
    background: var(--color-inset);
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-ink);
    font-family: var(--font-mono);
    font-size: var(--fs-lg);
    letter-spacing: 0.04em;
    cursor: pointer;
    touch-action: manipulation;
    user-select: none;
    transition:
      background 0.08s,
      border-color 0.08s;
  }

  .key:active {
    background: var(--color-line-bright);
    border-color: var(--color-ink);
  }
  .key:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }

  /* Esc — the odd-one-out cancel key, marked with a calm distinct accent so it
     reads as "special" without screaming for attention */
  .key.escape {
    color: var(--color-blue);
    border-color: color-mix(in srgb, var(--color-blue) 55%, var(--color-line-bright));
    background: color-mix(in srgb, var(--color-blue) 12%, var(--color-inset));
  }
  .key.escape:active {
    background: color-mix(in srgb, var(--color-blue) 28%, var(--color-inset));
    border-color: var(--color-blue);
  }

  /* ^C — interrupts the running process; a caution tint so it isn't hit blind */
  .key.danger {
    color: var(--color-red);
    border-color: color-mix(in srgb, var(--color-red) 50%, var(--color-line-bright));
    background: color-mix(in srgb, var(--color-red) 11%, var(--color-inset));
  }
  .key.danger:active {
    background: color-mix(in srgb, var(--color-red) 26%, var(--color-inset));
    border-color: var(--color-red);
  }
</style>
