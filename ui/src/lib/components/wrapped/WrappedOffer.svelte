<script lang="ts">
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import { getStatsImport, getWrapped } from "#lib/api.js";
  import StatsImportDialog from "#lib/components/stats-import/StatsImportDialog.svelte";
  import { m } from "#lib/paraglide/messages.js";
  import { offerText } from "#lib/stats-import.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import type { StatsImportOffer } from "#lib/types.js";
  import {
    dismissWrapped,
    offeredWrappedYear,
    wrappedCards,
    wrappedDismissed,
  } from "#lib/wrapped.js";

  // The seasonal way into /wrapped: a non-modal card like StarPrompt, no scrim. It asks the server
  // first, so it never leads to an empty recap, and dismissal lasts for that year on this device.
  // The menu keeps its own entry (WrappedMenuRow), which the dismissal points to.
  // When backups may hold older days, a line offers to add them; it is dismissed with the prompt,
  // while the row in Settings stays.
  let { now = new Date() }: { now?: Date } = $props();

  let year = $state<number | null>(null);
  let olderDays = $state.raw<StatsImportOffer | null>(null);
  let importing = $state(false);

  async function checkOlderDays() {
    try {
      olderDays = (await getStatsImport()).offer;
    } catch (e) {
      console.warn("[wrapped] not offering older days: the backups could not be checked", e);
    }
  }

  onMount(async () => {
    const offered = offeredWrappedYear(now);
    if (offered === null || wrappedDismissed(offered)) return;
    try {
      if (wrappedCards(await getWrapped(String(offered))).length > 0) year = offered;
    } catch (e) {
      console.warn("[wrapped] not offering the recap: its numbers could not be loaded", e);
    }
    if (year !== null) await checkOlderDays();
  });

  function dismiss() {
    if (year !== null) dismissWrapped(year);
    year = null;
    toasts.info(m.wrapped_offer_dismissed());
  }
</script>

{#if year !== null}
  <div class="offer" role="dialog" aria-label={m.wrapped_title({ year: String(year) })}>
    <p class="title">{m.wrapped_title({ year: String(year) })}</p>
    <p class="text">{m.wrapped_offer_body()}</p>
    {#if olderDays}
      <div class="older">
        <p class="text">{offerText(olderDays)}</p>
        <button class="btn" onclick={() => (importing = true)}>{m.statsimport_open()}</button>
      </div>
    {/if}
    <div class="actions">
      <button class="btn" onclick={dismiss}>{m.wrapped_offer_dismiss()}</button>
      <a class="btn primary" href={resolve(`/wrapped?year=${year}`)}>{m.wrapped_offer_open()}</a>
    </div>
  </div>
{/if}
{#if importing}
  <StatsImportDialog
    onclose={() => {
      importing = false;
      void checkOlderDays();
    }}
  />
{/if}

<style>
  .offer {
    position: fixed;
    left: 16px;
    bottom: 16px;
    z-index: 55;
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: min(320px, calc(100vw - 32px));
    padding: 12px 14px;
    background: var(--color-panel);
    border: 1px solid var(--color-line);
    border-radius: 2px;
  }
  p {
    margin: 0;
  }
  .title {
    font-size: var(--fs-base);
    font-weight: 600;
    color: var(--color-ink-bright);
  }
  .text {
    font-size: var(--fs-base);
    line-height: 1.5;
    color: var(--color-muted);
  }
  .older {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    padding-top: 8px;
    border-top: 1px solid var(--color-line);
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
    margin-top: 2px;
  }
  /* Mirrors the canonical .gbtn recipe (see /design-system). */
  .btn {
    padding: 3px 9px;
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    text-decoration: none;
    cursor: pointer;
  }
  .btn:hover,
  .btn.primary {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  @media (max-width: 768px), (max-height: 600px) {
    /* Above the action bar and the floating Assist/New buttons (MobileFabs), like the toasts. */
    .offer {
      bottom: calc(
        var(--mobile-actionbar-h) + max(var(--mobile-actionbar-pad), env(safe-area-inset-bottom)) +
          var(--mobile-fab-clear) + 8px
      );
    }
    .btn {
      display: grid;
      place-items: center;
      min-height: 44px;
      padding: 3px 14px;
    }
  }
</style>
