<script lang="ts">
  // The standing sheep in profile, facing left, in a 0 0 180 145 box.
  let {
    at,
    wool = "var(--wool)",
    eye = "var(--wrapped-amber)",
    shorn = false,
    asleep = false,
    grass = false,
  }: {
    /** SVG transform that places it. */
    at: string;
    wool?: string;
    eye?: string;
    shorn?: boolean;
    asleep?: boolean;
    /** Chewing a mouthful. */
    grass?: boolean;
  } = $props();
</script>

<g transform={at}>
  <g fill="var(--wrapped-black)">
    {#each [64, 84, 120, 140] as x (x)}<rect {x} y="100" width="11" height="42" rx="5" />{/each}
  </g>
  <g fill={wool}>
    {#if shorn}
      <ellipse cx="104" cy="78" rx="54" ry="30" />
    {:else}
      <circle cx="62" cy="72" r="27" />
      <circle cx="86" cy="52" r="29" />
      <circle cx="116" cy="50" r="29" />
      <circle cx="144" cy="68" r="27" />
      <circle cx="128" cy="90" r="27" />
      <circle cx="96" cy="94" r="29" />
      <circle cx="70" cy="92" r="25" />
      <ellipse cx="103" cy="74" rx="52" ry="32" />
    {/if}
  </g>
  <g fill="var(--wrapped-black)">
    <ellipse cx="58" cy="60" rx="14" ry="6.5" transform="rotate(28 58 60)" />
    <ellipse cx="38" cy="72" rx="20" ry="26" />
  </g>
  <g fill={wool}>
    <circle cx="32" cy="47" r="10" />
    <circle cx="45" cy="45" r="11" />
  </g>
  <g fill="none" stroke-linecap="round">
    {#if asleep}
      <path d="M26 68 q6 6 12 0" stroke={eye} stroke-width="3.5" />
    {/if}
    <path d="M21 85 q6 5 12 1" stroke="var(--wrapped-grey)" stroke-width="2.5" />
    {#if grass}
      <path
        d="M20 88 q-14 2 -20 12 M20 90 q-10 6 -12 16 M21 86 q-16 -4 -24 2"
        stroke="var(--wrapped-meadow-deep)"
        stroke-width="4"
      />
    {/if}
  </g>
  {#if !asleep}
    <circle cx="32" cy="66" r="5.5" fill={eye} />
    <circle cx="30.5" cy="66" r="2.2" fill="var(--wrapped-black)" />
  {/if}
</g>
