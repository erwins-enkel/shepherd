<script lang="ts">
  import { EPIC_TONE_INK, type EpicTone } from "#lib/epic-tone.js";

  // An epic child's status mark: a shape per tone, so the hue never stands alone. Decorative —
  // the host names the state in text or on a labelled wrapper.
  let { tone }: { tone: EpicTone } = $props();
</script>

<svg
  class="tone-glyph"
  data-tone={tone}
  viewBox="0 0 12 12"
  aria-hidden="true"
  style:color={EPIC_TONE_INK[tone]}
>
  {#if tone === "merged"}
    <path class="line" d="M2.5 6.4 5 9l4.6-5.6" />
  {:else if tone === "running"}
    <circle cx="6" cy="6" r="4" />
  {:else if tone === "review"}
    <circle class="line" cx="6" cy="6" r="4.2" />
    <circle cx="6" cy="6" r="1.7" />
  {:else if tone === "stuck"}
    <path d="M6 1.2 11.2 10.6H.8z" />
  {:else if tone === "ready"}
    <path d="M3.2 1.8v8.4L10.2 6z" />
  {:else if tone === "next"}
    <circle class="line" cx="6" cy="6" r="4" />
  {:else}
    <rect x="2.2" y="5.2" width="7.6" height="5.4" rx="1" />
    <path class="line" d="M3.9 5.2V3.6a2.1 2.1 0 0 1 4.2 0v1.6" />
  {/if}
</svg>

<style>
  .tone-glyph {
    flex: none;
    width: calc(11px * var(--ui-scale));
    height: calc(11px * var(--ui-scale));
    fill: currentColor;
  }
  .line {
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
</style>
