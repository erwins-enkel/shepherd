<script lang="ts">
  // The disclosure caret for collapsible Herd headers (Epics to land, succeeded epics, stage
  // groups, repo sections): points right while closed, down while open. Decorative — the
  // header button carries aria-expanded. Color comes from the caller (muted at rest).
  let { open }: { open: boolean } = $props();
</script>

<svg class={["chev", open && "open"]} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
  <path d="M6 3.5 10.5 8 6 12.5" />
</svg>

<style>
  .chev {
    flex: none;
    width: 16px;
    height: 16px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
    transition: transform 0.16s cubic-bezier(0.16, 1, 0.3, 1);
  }
  .chev.open {
    transform: rotate(90deg);
  }
</style>
