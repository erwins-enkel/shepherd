<script lang="ts">
  import type { WrappedCardId } from "#lib/wrapped.js";
  import Sheep from "./Sheep.svelte";
  import SheepFront from "./SheepFront.svelte";

  // The decorative bottom of a card: two hills and whoever stands on them. Drawn 390 wide; on a
  // short screen it shrinks to the room the text leaves, and the hills run on to both edges, however wide.
  let { card, width, room }: { card: WrappedCardId; width: number; room: number } = $props();

  /** Where the back hill starts; the front one is 65 lower and the ground ends 150 lower. */
  const HORIZON: Record<WrappedCardId, number> = {
    cover: 180,
    tasks: 40,
    tokens: 150,
    busiest: 0, // draws its own meadow, see WrappedStampede
    night: 60,
    reviews: 150,
    speed: 170,
    bleat: 70,
    blackSheep: 170,
    streak: 140,
    finale: 140,
  };
  const STARS = [
    [40, 30, 1.6],
    [96, 74, 1.2],
    [150, 22, 1.8],
    [212, 60, 1.2],
    [300, 96, 1.6],
    [352, 40, 1.4],
    [24, 120, 1.2],
    [330, 150, 1.2],
  ];
  const POSTS = Array.from({ length: 111 }, (_, i) => -3002 + i * 58);

  const y = $derived(HORIZON[card]);
  /** The strip the action button covers. It doesn't shrink with the drawing, so nobody hides there. */
  const BUTTON = 76;
  const scale = $derived(
    Math.max(0.25, Math.min(width / 390, (room - BUTTON) / (y + 150 - BUTTON))),
  );
  const height = $derived(y + 150 - BUTTON + BUTTON / Math.min(scale, 1));
  const span = $derived(width / scale);
</script>

{#snippet backHill()}
  <path
    fill="var(--hill-far)"
    d="M-3000 {y + 20} L0 {y} C90 {y - 55} 190 {y - 40} 260 {y} S360 {y + 30} 390 {y + 10} L3390 {y}
      V{height} H-3000 Z"
  />
{/snippet}
{#snippet frontHill()}
  <path
    fill="var(--hill)"
    d="M-3000 {y + 85} L0 {y + 65} C110 {y + 30} 230 {y + 90} 390 {y + 45} L3390 {y + 65}
      V{height} H-3000 Z"
  />
{/snippet}

<svg
  aria-hidden="true"
  {width}
  height={height * scale}
  viewBox="{195 - span / 2} 0 {span} {height}"
>
  {#if card === "cover" || card === "finale"}
    <g fill="var(--ink)">
      {#each STARS as [cx, cy, r] (cx)}<circle {cx} {cy} {r} />{/each}
    </g>
  {/if}
  {@render backHill()}
  {#if card === "cover"}
    <g class="bob"><SheepFront at="translate(85 66) scale(3.4)" /></g>
    {@render frontHill()}
  {:else if card === "tasks"}
    {@render frontHill()}
    <Sheep at="translate(262 34) scale(0.55)" />
  {:else if card === "tokens"}
    <g class="bob"><Sheep at="translate(95 60) scale(1.1)" grass /></g>
    {@render frontHill()}
  {:else if card === "night"}
    {@render frontHill()}
    <Sheep at="translate(110 12) scale(0.85)" asleep />
    <g class="zzz"><text x="88" y="62" font-size="24">z</text><text x="66" y="40">z</text></g>
  {:else if card === "reviews"}
    {@render frontHill()}
    <g transform="translate(28 58) scale(1.05)">
      <path
        d="M150 96 q34 -14 30 -48"
        fill="none"
        stroke="var(--wrapped-night)"
        stroke-width="13"
        stroke-linecap="round"
      />
      <g fill="var(--wrapped-night)">
        {#each [58, 78, 124, 144] as x (x)}<rect {x} y="104" width="13" height="50" rx="6" />{/each}
        <ellipse cx="108" cy="92" rx="54" ry="29" />
      </g>
      <path d="M56 70 q24 4 22 44 q-14 12 -26 0 Z" fill="var(--wool)" />
      <ellipse cx="48" cy="56" rx="27" ry="25" fill="var(--wrapped-night)" />
      <path d="M46 32 q8 22 -2 46 q-14 4 -18 -4 q4 -26 20 -42 Z" fill="var(--wool)" />
      <ellipse cx="26" cy="68" rx="17" ry="11" fill="var(--wool)" />
      <ellipse cx="12" cy="64" rx="6" ry="5" fill="var(--wrapped-night)" />
      <path d="M52 34 L66 10 L76 44 Z" fill="var(--wrapped-night)" />
      <circle cx="50" cy="52" r="4.5" fill="var(--wrapped-amber)" />
      <path d="M20 78 q5 14 11 0 Z" fill="var(--wrapped-red)" />
    </g>
    <Sheep at="translate(262 140) scale(0.5)" />
  {:else if card === "speed"}
    {@render frontHill()}
    <Sheep at="translate(34 88)" wool="var(--wrapped-skin)" shorn />
    <g
      transform="translate(238 26) rotate(18)"
      fill="none"
      stroke="var(--ink)"
      stroke-width="9"
      stroke-linecap="round"
    >
      <path d="M10 0 L44 74 M54 0 L20 74" />
      <circle cx="12" cy="90" r="15" />
      <circle cx="52" cy="90" r="15" />
    </g>
    <g fill="var(--wool)">
      <circle cx="268" cy="216" r="20" />
      <circle cx="292" cy="206" r="24" />
      <circle cx="318" cy="214" r="21" />
      <circle cx="296" cy="226" r="20" />
    </g>
  {:else if card === "bleat"}
    {@render frontHill()}
    <Sheep at="translate(20 52) scale(0.62)" />
    <Sheep at="translate(374 40) scale(-0.68 0.68)" />
  {:else if card === "blackSheep"}
    {@render frontHill()}
    <g class="bob">
      <Sheep
        at="translate(84 70) scale(1.15)"
        wool="var(--wrapped-brown)"
        eye="var(--wrapped-white)"
      />
    </g>
  {:else if card === "streak"}
    {@render frontHill()}
    <g fill="var(--wool)">
      {#each POSTS as x (x)}<rect {x} y="96" width="14" height="92" rx="5" />{/each}
      <rect x="-3000" y="112" width="6390" height="11" />
      <rect x="-3000" y="146" width="6390" height="11" />
    </g>
    <g class="bob"><Sheep at="translate(120 6) scale(0.8)" /></g>
  {:else if card === "finale"}
    <SheepFront at="translate(103 52) scale(2.9)" hat />
    {@render frontHill()}
  {/if}
</svg>

<style>
  svg {
    display: block;
  }
  .zzz {
    fill: var(--ink);
    font-family: var(--wrapped-display);
    font-size: 32px;
  }
  .bob {
    animation: wrapped-bob 2.6s ease-in-out infinite;
  }
  @keyframes wrapped-bob {
    50% {
      transform: translateY(-7px);
    }
  }
</style>
