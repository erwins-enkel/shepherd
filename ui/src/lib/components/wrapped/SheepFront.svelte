<script lang="ts">
  // The favicon's sheep (ui/static/favicon.svg) without its tile, in a 0 0 64 64 box.
  let { at, hat = false }: { at: string; hat?: boolean } = $props();
</script>

<g transform={at}>
  <g fill="var(--wool)">
    <circle cx="22" cy="24" r="9" />
    <circle cx="32" cy="19" r="10" />
    <circle cx="43" cy="24" r="9" />
    <circle cx="20" cy="34" r="9" />
    <circle cx="32" cy="36" r="11" />
    <circle cx="44" cy="34" r="9" />
  </g>
  <g fill="var(--wrapped-black)">
    <ellipse cx="20" cy="38" rx="4" ry="6" transform="rotate(-22 20 38)" />
    <ellipse cx="44" cy="38" rx="4" ry="6" transform="rotate(22 44 38)" />
    <ellipse cx="32" cy="41" rx="11" ry="12" />
  </g>
  <g fill="var(--wrapped-amber)">
    <circle cx="27.5" cy="39" r="2.1" />
    <circle cx="36.5" cy="39" r="2.1" />
  </g>
  <ellipse cx="32" cy="47.5" rx="3.4" ry="2.6" fill="var(--wrapped-grey)" />
  {#if hat}
    <path d="M20 17 Q30 -8 50 2 Q42 6 45 17 Z" fill="var(--wrapped-red)" />
    <g fill="var(--wrapped-white)">
      <rect x="17" y="14" width="30" height="6.5" rx="3.2" />
      <circle cx="51" cy="3" r="4" />
    </g>
  {/if}
</g>
