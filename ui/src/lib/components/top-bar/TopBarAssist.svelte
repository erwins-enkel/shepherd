<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { Session } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { displayStatus } from "#lib/display-status.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import { operatorAssistantExplanation } from "#lib/tooltips/explanations.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import { urgentPip } from "#lib/assistant-dock.js";
  import { isMacPlatform } from "#lib/platform.js";
  import { assistantChordHint } from "../herd-keynav";
  import AssistantGlyph from "../AssistantGlyph.svelte";

  // The top bar's Assist toggle (#1446): opens and closes the Operator Assistant panel. A pip
  // carries the assistant's own state so a turn finishing (or a command waiting for approval)
  // reads from anywhere: amber while it works, red while it waits for the operator, none at rest.
  // With repo assistants beside the global one, a count says how many run and the pip carries the
  // most urgent of them.
  let {
    assistant,
    assistants = [],
    open,
    compact,
    mobile = false,
    workingBlocked,
    backgroundBusy,
    onclick,
  }: {
    assistant: Session | null;
    /** Every live assistant (store.assistants); the global one included. */
    assistants?: Session[];
    open: boolean;
    compact: boolean;
    /** Phone layout (width-only): the floating button above the action bar (MobileFabs). */
    mobile?: boolean;
    workingBlocked: Record<string, boolean>;
    backgroundBusy: Record<string, boolean>;
    onclick: () => void;
  } = $props();

  const all = $derived(assistants.length > 0 ? assistants : assistant ? [assistant] : []);
  const pip = $derived(urgentPip(all.map((s) => displayStatus(s, workingBlocked, backgroundBusy))));
  const count = $derived(all.length > 1 ? all.length : null);
  const label = $derived(
    pip === "working"
      ? m.topbar_assist_working()
      : pip === "blocked"
        ? m.topbar_assist_blocked()
        : m.operator_assistant_title(),
  );
  const aria = $derived(count ? m.topbar_assist_count({ label, count }) : label);
  // ⌘J / Ctrl+J toggles the panel (+page's onShortcut) — desktop only, like the chord itself.
  const mac = isMacPlatform();
  const shortcut = $derived(mobile ? null : assistantChordHint(mac));
  const ariaShortcut = $derived(mobile ? undefined : mac ? "Meta+J" : "Control+J");
</script>

<button
  id="topbar-assist"
  type="button"
  class={["assist", { compact, phone: mobile, on: open }]}
  aria-pressed={open}
  aria-label={aria}
  aria-keyshortcuts={ariaShortcut}
  {onclick}
  {@attach fromAction(statusTip, () => ({
    text: operatorAssistantExplanation(null, false, shortcut),
    stopClickPropagation: false,
    pinOnClick: false,
  }))}
  {@attach fromAction(coachTarget, () => "topbar-assist")}
>
  <AssistantGlyph size={mobile ? "var(--fs-xl)" : "var(--fs-lg)"} />
  {#if !compact}<span class="assist-label">{m.topbar_assist()}</span>{/if}
  {#if count}<span class="assist-count" aria-hidden="true">{count}</span>{/if}
  {#if pip}<span class="assist-pip {pip}" data-pip={pip} aria-hidden="true"></span>{/if}
</button>

<style>
  /* Top-bar right cluster: the shared 6px chip rung and control height (DESIGN.md). Active is the
     amber primary treatment — outline + inset glow, never a solid fill. */
  .assist {
    box-sizing: border-box;
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    min-height: var(--topbar-ctl-h);
    padding: 0 10px;
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: var(--radius-chip);
    color: var(--color-muted);
    cursor: pointer;
    font: inherit;
    font-size: var(--fs-meta);
    letter-spacing: 0.14em;
    text-transform: uppercase;
    flex-shrink: 0;
  }
  .assist:hover {
    background: var(--color-hover);
    color: var(--color-ink);
  }
  .assist:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .assist.on {
    border-color: var(--color-amber);
    color: var(--color-amber);
    box-shadow: inset 0 0 18px -10px var(--color-amber);
  }
  .assist.compact {
    min-width: 44px;
  }
  /* Phone: a square floating button above the action bar (MobileFabs, variant E) on the
     panel ground, so it reads over the scrolling list; open = the sel ground. The size is
     width-gated: `mobile` is width-only, so a fine-pointer narrow viewport gets no help from
     the coarse-pointer floor below. */
  .assist.phone {
    width: var(--mobile-fab-size);
    height: var(--mobile-fab-size);
    padding: 0;
    background: var(--color-panel);
    border-color: var(--color-line-bright);
    border-radius: 0;
    color: var(--color-ink-bright);
  }
  .assist.phone:hover {
    background: var(--color-panel);
    color: var(--color-amber);
  }
  .assist.phone.on {
    background: var(--color-sel);
    border-color: var(--color-line-bright);
    color: var(--color-ink-bright);
    box-shadow: none;
  }
  /* The status pip (DESIGN.md "Status Pip"): pinned to the chip's top-right corner, ringed in the
     bar's ground so it reads against the border. Working pulses; blocked stays solid red. */
  /* How many assistants run: the inline Badge recipe, on the chip's own line. */
  .assist-count {
    padding: 0 5px;
    border: 1px solid var(--wash-assistant-edge);
    border-radius: 2px;
    color: var(--color-ink-bright);
    font-size: var(--fs-micro);
    letter-spacing: 0;
  }
  .assist.phone .assist-count {
    position: absolute;
    bottom: 4px;
    right: 3px;
    padding: 0 3px;
  }
  .assist-pip {
    position: absolute;
    top: -4px;
    right: -4px;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    box-shadow: 0 0 0 2px var(--color-panel);
  }
  /* Phone: the pip sits inside the square's corner. */
  .assist.phone .assist-pip {
    top: 4px;
    right: 4px;
    width: 7px;
    height: 7px;
  }
  .assist-pip.working {
    background: var(--status-running);
  }
  .assist-pip.blocked {
    background: var(--status-blocked);
  }
  .assist-pip.working::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background: color-mix(in srgb, var(--status-running) 70%, transparent);
    pointer-events: none;
    /* functional status motion — exempt from the reduced-motion blanket (app.css) */
    animation: pip-pulse 1.5s ease-out infinite !important;
  }

  @media (pointer: coarse) {
    .assist {
      min-height: 44px;
      min-width: 44px;
    }
  }
</style>
