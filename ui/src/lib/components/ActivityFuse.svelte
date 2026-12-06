<script lang="ts">
  import type { FuseState } from "#lib/fuse.js";

  // The activity fuse (fuse.ts): a 3px track whose fill every agent activity refills and that
  // burns down over the 8-min stall window. It moves only when something happens — the fill
  // grows on a refill and shrinks with the caller's clock; there is no looping animation.
  // Vertical (the running row's left edge) fills its parent from the bottom up; horizontal (the
  // chat's working line) is 40px wide and fills from the left. Decorative: the caller carries
  // the recency in text.
  let {
    fuse,
    orientation = "vertical",
  }: { fuse: FuseState; orientation?: "vertical" | "horizontal" } = $props();
</script>

<span
  class="fuse {orientation}"
  data-tone={fuse.tone}
  style:--level={fuse.level}
  style:--intensity={fuse.intensity}
  aria-hidden="true"
>
  <span class="fill"></span>
</span>

<style>
  /* Track = hairline; fill = the status hue at an opacity that rises with tool-uses in the last
     minute; a 2px brighter tip marks the burning end. Quiet (≈6 min without activity) goes
     neutral, an error red — and an error's tip widens into a notch so it does not rest on hue
     alone (WCAG 1.4.1). Starting (no activity yet) is a dashed track, never read as stalled;
     empty (stalled) is the bare track. */
  .fuse {
    --fuse-c: var(--status-running);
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
  .fuse[data-tone="starting"] .fill,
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
  .fill::before {
    content: "";
    position: absolute;
    inset: 0;
    background: var(--fuse-c);
    opacity: var(--intensity);
  }
  .fill::after {
    content: "";
    position: absolute;
    background: color-mix(in oklab, var(--fuse-c), var(--color-ink-bright) 40%);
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

  /* Reduced motion: the app.css blanket stops animations, not transitions — the refill jumps.
     Same two branches as that blanket. */
  @media (prefers-reduced-motion: reduce) {
    :global(html:not([data-motion="full"])) .fill {
      transition: none;
    }
  }
  :global(html[data-motion="reduced"]) .fill {
    transition: none;
  }
</style>
