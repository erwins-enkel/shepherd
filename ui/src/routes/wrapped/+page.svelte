<script lang="ts">
  import "@fontsource/bagel-fat-one/latin-400.css";
  import "#lib/components/wrapped/wrapped.css";
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { getStatsImport, getWrapped } from "#lib/api.js";
  import StatsImportDialog from "#lib/components/stats-import/StatsImportDialog.svelte";
  import WrappedStory from "#lib/components/wrapped/WrappedStory.svelte";
  import { m } from "#lib/paraglide/messages.js";
  import { offerText } from "#lib/stats-import.js";
  import type { StatsImportOffer, Wrapped } from "#lib/types.js";
  import { defaultWrappedYear, wrappedCards } from "#lib/wrapped.js";

  // Shepherd Wrapped (docs: operating.md). `?year=` picks a year; it is passed on as typed, and the
  // server's refusal of a bad one shows as the error state.
  const year = page.url.searchParams.get("year") ?? String(defaultWrappedYear(new Date()));

  let wrapped = $state.raw<Wrapped | null>(null);
  let error = $state("");
  // An empty recap may only lack days that the backups still hold.
  let olderDays = $state.raw<StatsImportOffer | null>(null);
  let importing = $state(false);

  async function load() {
    error = "";
    try {
      wrapped = await getWrapped(year);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      return;
    }
    if (wrappedCards(wrapped).length > 0) return;
    try {
      olderDays = (await getStatsImport()).offer;
    } catch (e) {
      console.warn("[wrapped] not offering older days: the backups could not be checked", e);
    }
  }
  onMount(load);
</script>

<svelte:head><title>{m.wrapped_title({ year })}</title></svelte:head>

<main id="main-content" class="wrapped">
  <div class="stage">
    {#if error}
      <div class="message" data-ground="clover" role="alert">
        <h1>{m.wrapped_error_title()}</h1>
        <p>{m.wrapped_error_body({ year, reason: error })}</p>
        <button onclick={load}>{m.wrapped_error_retry()}</button>
        <a href={resolve("/")}>{m.wrapped_home()}</a>
      </div>
    {:else if !wrapped}
      <div class="message" data-ground="night" role="status"><p>{m.wrapped_loading()}</p></div>
    {:else if wrappedCards(wrapped).length === 0}
      <div class="message" data-ground="sky">
        <h1>{m.wrapped_empty_title()}</h1>
        <p>{m.wrapped_empty_body({ year })}</p>
        {#if olderDays}
          <p>{offerText(olderDays)}</p>
          <button onclick={() => (importing = true)}>{m.statsimport_open()}</button>
        {/if}
        <a href={resolve("/")}>{m.wrapped_home()}</a>
      </div>
    {:else}
      <WrappedStory {wrapped} />
    {/if}
  </div>
</main>
{#if importing}
  <StatsImportDialog
    onclose={() => {
      importing = false;
      void load();
    }}
  />
{/if}

<style>
  main {
    position: fixed;
    inset: 0;
    display: grid;
    place-items: center;
    background: var(--wrapped-backdrop);
  }
  .stage {
    width: 100%;
    height: 100%;
    overflow: hidden;
  }
  @media (min-width: 600px) and (min-height: 600px) {
    .stage {
      width: 390px;
      height: min(844px, calc(100dvh - 32px));
      border-radius: 32px;
    }
  }
  .message {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 16px;
    height: 100%;
    padding: 32px;
    background: var(--ground);
    color: var(--ink);
    font-size: 17px;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }
  .message h1 {
    margin: 0;
    font-family: var(--wrapped-display);
    font-weight: 400;
    font-size: 40px;
    line-height: 1.05;
  }
  .message p {
    margin: 0;
  }
  .message button,
  .message a {
    display: grid;
    place-items: center;
    min-height: 56px;
    border: 0;
    border-radius: 28px;
    background: var(--cta);
    color: var(--cta-ink);
    font-size: 17px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
  }
  .message a:focus-visible,
  .message button:focus-visible {
    outline: 3px solid var(--ink);
    outline-offset: 3px;
  }
</style>
