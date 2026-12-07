<script lang="ts">
  import { SWEEP_BASE_MS, type FuseState } from "#lib/fuse.js";

  // The activity fuse (fuse.ts): a 3px track whose fill every agent activity refills and that
  // burns down over the 8-min stall window. A light sweeps back and forth over what is left of
  // the fill: the shorter the fill, the shorter its run; the more tool calls in the last minute,
  // the faster it goes; quiet, it drifts. It rests after 60s without input, or once Shepherd
  // leaves the foreground (motion-settle, data-settle="long"), parked at the tip: only an empty
  // fuse means stalled. Vertical (the running row's left
  // edge) fills its parent from the bottom up; horizontal (the chat's working line) is 40px
  // wide and fills from the left. Decorative: the caller carries the recency in text.
  let {
    fuse,
    orientation = "vertical",
  }: { fuse: FuseState; orientation?: "vertical" | "horizontal" } = $props();

  let beam = $state<HTMLSpanElement>();
  // Tempo changes go through the playback rate, which keeps the light where it is. A new
  // animation-duration would recompute its progress and make it jump on every tool call.
  $effect(() => {
    const rate = fuse.sweepMs > 0 ? SWEEP_BASE_MS / fuse.sweepMs : 1;
    for (const a of beam?.getAnimations?.() ?? []) {
      if (a.playbackRate !== rate) a.updatePlaybackRate(rate);
    }
  });
</script>

<span
  class="fuse {orientation}"
  data-tone={fuse.tone}
  data-settle="long"
  style:--level={fuse.level}
  style:--intensity={fuse.intensity}
  style:--sweep="{SWEEP_BASE_MS}ms"
  aria-hidden="true"
>
  <span class="fill"><span class="scan"><span class="beam" bind:this={beam}></span></span></span>
</span>

<style>
  /* Track = hairline; fill = the status hue, dimmed so the light reads; a 2px brighter tip marks
     the burning end. Quiet (≈6 min without activity) goes neutral, an error red — and an
     error's tip widens into a notch so it does not rest on hue alone (WCAG 1.4.1). Starting (no
     activity yet) is a dashed track with a faint light running its full length, never read as
     stalled; empty (stalled) is the bare, still track. */
  .fuse {
    --fuse-c: var(--status-running);
    --beam-c: color-mix(in oklab, var(--fuse-c), var(--color-ink-bright) 40%);
    --band: 14px;
    position: relative;
    display: block;
    overflow: visible;
    pointer-events: none;
    background: var(--color-line);
  }
  .vertical {
    width: 100%;
    height: 100%;
  }
  .horizontal {
    display: inline-block;
    width: 40px;
    height: 3px;
    vertical-align: middle;
  }
  .vertical[data-tone="starting"] {
    background: repeating-linear-gradient(to top, var(--color-line) 0 3px, transparent 3px 6px);
  }
  .horizontal[data-tone="starting"] {
    background: repeating-linear-gradient(to right, var(--color-line) 0 3px, transparent 3px 6px);
  }
  .fuse[data-tone="starting"] {
    --beam-c: var(--color-line-bright);
  }
  .fuse[data-tone="quiet"] {
    --fuse-c: var(--color-muted);
  }
  .fuse[data-tone="error"] {
    --fuse-c: var(--color-red);
  }

  .fill {
    position: absolute;
    /* a refill grows in a beat; the drain follows the caller's 1s clock in sub-pixel steps */
    transition:
      height 0.25s ease-out,
      width 0.25s ease-out;
  }
  .fuse[data-tone="empty"] .fill {
    visibility: hidden;
  }
  /* max(2px, …): a nearly burnt fuse still shows its tip inside the track */
  .vertical .fill {
    left: 0;
    right: 0;
    bottom: 0;
    height: max(2px, calc(var(--level) * 100%));
  }
  .horizontal .fill {
    top: 0;
    bottom: 0;
    left: 0;
    width: max(2px, calc(var(--level) * 100%));
  }
  /* starting: the light runs the whole dashed track; no fill, no tip */
  .vertical[data-tone="starting"] .fill {
    height: 100%;
  }
  .horizontal[data-tone="starting"] .fill {
    width: 100%;
  }
  .fuse[data-tone="starting"] .fill::before,
  .fuse[data-tone="starting"] .fill::after {
    display: none;
  }
  .fill::before {
    content: "";
    position: absolute;
    inset: 0;
    background: var(--fuse-c);
    opacity: calc(var(--intensity) * 0.5);
  }
  .fill::after {
    content: "";
    position: absolute;
    background: var(--beam-c);
  }
  .vertical .fill::after {
    top: 0;
    left: 0;
    width: 100%;
    height: 2px;
  }
  .horizontal .fill::after {
    top: 0;
    right: 0;
    width: 2px;
    height: 100%;
  }
  .vertical[data-tone="error"] .fill::after {
    width: 7px;
  }
  .horizontal[data-tone="error"] .fill::after {
    top: 50%;
    height: 7px;
    transform: translateY(-50%);
  }

  /* The light: a band at one end of a layer the size of the fill, moved by transform only
     (compositor) from that end to the other and back. The playback rate sets its tempo. Its
     base style parks it at the burning end, so when motion-settle (#3035) rests it, it reads as a
     brighter tip rather than a stray band. */
  .scan {
    position: absolute;
    inset: 0;
    overflow: hidden;
  }
  .beam {
    position: absolute;
    inset: 0;
    animation: var(--sweep) ease-in-out infinite alternate;
  }
  .vertical .beam {
    background: linear-gradient(
      to top,
      transparent 0,
      var(--beam-c) calc(var(--band) * 0.4),
      var(--beam-c) calc(var(--band) * 0.6),
      transparent var(--band)
    );
    transform: translateY(calc(var(--band) - 100%));
    animation-name: fuse-sweep-v;
  }
  .horizontal .beam {
    background: linear-gradient(
      to right,
      transparent 0,
      var(--beam-c) calc(var(--band) * 0.4),
      var(--beam-c) calc(var(--band) * 0.6),
      transparent var(--band)
    );
    transform: translateX(calc(100% - var(--band)));
    animation-name: fuse-sweep-h;
  }
  .fuse[data-tone="empty"] .beam {
    animation: none;
  }
  @keyframes fuse-sweep-v {
    from {
      transform: translateY(0);
    }
  }
  @keyframes fuse-sweep-h {
    from {
      transform: translateX(0);
    }
  }

  /* Reduced motion: the app.css blanket stops the light, and the refill jumps instead of growing.
     The fill keeps its full brightness, since no light has to read over it. Same two branches as
     that blanket. */
  @media (prefers-reduced-motion: reduce) {
    :global(html:not([data-motion="full"])) .fill {
      transition: none;
    }
    :global(html:not([data-motion="full"])) .scan {
      display: none;
    }
    :global(html:not([data-motion="full"])) .fill::before {
      opacity: var(--intensity);
    }
  }
  :global(html[data-motion="reduced"]) .fill {
    transition: none;
  }
  :global(html[data-motion="reduced"]) .scan {
    display: none;
  }
  :global(html[data-motion="reduced"]) .fill::before {
    opacity: var(--intensity);
  }
</style>
