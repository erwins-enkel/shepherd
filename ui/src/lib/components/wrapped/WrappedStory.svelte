<script lang="ts">
  import { onMount, tick } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { m } from "#lib/paraglide/messages.js";
  import type { Wrapped } from "#lib/types.js";
  import { count, wrappedCards, wrappedKeyTarget, type WrappedCardId } from "#lib/wrapped.js";
  import { swipePaging } from "../swipe-paging";
  import { wrappedCopy } from "./copy";
  import WrappedScene from "./WrappedScene.svelte";
  import WrappedStampede from "./WrappedStampede.svelte";
  import WrappedText from "./WrappedText.svelte";

  // The story. One large button at the bottom moves on and starts over after the last card; it stays
  // the same element, so it keeps the focus, and a polite live region says which card came up. On
  // touch screens a sideways swipe pages too, stopping at both ends like the arrow keys.
  let { wrapped }: { wrapped: Wrapped } = $props();

  const GROUNDS: Record<WrappedCardId, "night" | "grass" | "amber" | "sky" | "clover"> = {
    cover: "night",
    tasks: "grass",
    tokens: "amber",
    busiest: "sky",
    night: "night",
    reviews: "clover",
    speed: "grass",
    bleat: "sky",
    blackSheep: "amber",
    streak: "grass",
    finale: "night",
  };

  const cards = $derived(wrappedCards(wrapped));
  let index = $state(0);
  const card = $derived(cards[index]!);
  const copy = $derived(wrappedCopy(card, wrapped));
  const last = $derived(index === cards.length - 1);
  const action = $derived.by(() => {
    if (last) return m.wrapped_again();
    return index === 0 ? m.wrapped_start() : m.wrapped_next();
  });

  let frame: HTMLElement;
  let scroller: HTMLElement;
  let button: HTMLButtonElement;
  let width = $state(0);
  let room = $state(0);
  let dragX = $state(0); // how far the card follows the finger (px, signed)
  let easing = $state(false); // a released card eases home, unless the next one took its place
  let enter = $state<string>(); // where the words come in from: the swiped side, else from below

  onMount(() => frame.querySelector("h1")?.focus());

  async function show(next: number, from?: string) {
    if (next === index) return;
    index = next;
    enter = from;
    easing = false;
    await tick();
    scroller.scrollTo(0, 0);
    // The first heading and the Back button can leave with the focus on them.
    if (!frame.contains(document.activeElement)) button.focus();
  }

  const swipe = swipePaging({
    canPrev: () => index > 0,
    canNext: () => !last,
    onprev: () => void show(index - 1, "-64px, 0"),
    onnext: () => void show(index + 1, "64px, 0"),
    onoffset: (px) => {
      dragX = px;
      easing = px === 0;
    },
  });

  function onkeydown(e: KeyboardEvent) {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const target = wrappedKeyTarget(e.key, index, cards.length);
    if (target === undefined) return;
    e.preventDefault();
    if (target === null) void goto(resolve("/"));
    else void show(target);
  }
</script>

<svelte:window {onkeydown} />

<section
  class={["frame", { easing }]}
  data-ground={GROUNDS[card]}
  data-card={card}
  style:transform={dragX ? `translateX(${dragX}px)` : undefined}
  style:--enter={enter}
  bind:this={frame}
  {@attach swipe}
>
  <div class="progress" aria-hidden="true">
    {#each cards as id, i (id)}<span class={{ done: i <= index }}></span>{/each}
  </div>
  <header>
    {#if index > 0}
      <button class="icon" aria-label={m.wrapped_back()} onclick={() => show(index - 1)}>←</button>
    {/if}
    <a class="icon close" href={resolve("/")} aria-label={m.wrapped_close()}>✕</a>
  </header>
  <div class="scroll" bind:this={scroller}>
    {#key card}
      {#if copy}<WrappedText {copy} cover={card === "cover"} />{/if}
    {/key}
    <div
      class={["scene", { herd: card === "busiest" }]}
      bind:clientWidth={width}
      bind:clientHeight={room}
    >
      {#if width > 0 && card === "busiest" && wrapped.busiest}
        <WrappedStampede
          count={wrapped.busiest.sessions}
          label={m.wrapped_busiest_chart({ count: count(wrapped.busiest.sessions) })}
          {width}
          {room}
        />
      {:else if width > 0}
        <WrappedScene {card} {width} {room} />
      {/if}
    </div>
  </div>
  <button class="action" bind:this={button} onclick={() => show(last ? 0 : index + 1)}>
    {action}
  </button>
  <p class="sr" aria-live="polite">
    {m.wrapped_position({ n: index + 1, total: cards.length })}: {copy?.title}
    {copy?.figure}
    {copy?.unit}
  </p>
</section>

<style>
  .frame {
    container-type: size;
    position: relative;
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--ground);
    color: var(--ink);
  }
  .easing {
    transition: transform 0.18s ease-out;
  }
  .progress {
    display: flex;
    gap: 4px;
    margin: calc(16px + env(safe-area-inset-top)) 24px 0;
  }
  .progress span {
    flex: 1;
    height: 5px;
    border-radius: 3px;
    background: var(--ink);
    opacity: 0.28;
  }
  .progress .done {
    opacity: 1;
  }
  header {
    display: flex;
    min-height: 44px;
    margin: 0 10px;
  }
  .icon {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    border: 0;
    border-radius: 50%;
    background: none;
    color: inherit;
    font-size: 20px;
    text-decoration: none;
    cursor: pointer;
  }
  .close {
    margin-left: auto;
  }
  .scroll {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden auto;
  }
  /* Takes what the text leaves, but always enough for the button to stand on grass. */
  .scene {
    flex: 1 0 calc(130px + env(safe-area-inset-bottom));
    display: flex;
    align-items: flex-end;
    /* Its size decides the drawing's, never the other way round. */
    min-width: 0;
    min-height: 0;
  }
  /* A crowd needs a meadow, also where that means scrolling. */
  .herd {
    flex-basis: 220px;
  }
  .action {
    position: absolute;
    left: 24px;
    right: 24px;
    bottom: calc(24px + env(safe-area-inset-bottom));
    height: 52px;
    border: 0;
    border-radius: 26px;
    background: var(--cta);
    color: var(--cta-ink);
    font-size: 17px;
    font-weight: 600;
    cursor: pointer;
  }
  .icon:focus-visible {
    outline: 3px solid var(--ink);
    outline-offset: -3px;
  }
  .action:focus-visible {
    outline: 3px solid var(--cta-ink);
    outline-offset: -6px;
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
