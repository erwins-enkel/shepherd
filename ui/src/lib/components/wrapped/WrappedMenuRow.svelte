<script lang="ts">
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import GearRow from "#lib/components/top-bar/GearRow.svelte";
  import { m } from "#lib/paraglide/messages.js";
  import { offeredWrappedYear } from "#lib/wrapped.js";

  // The menu's way into /wrapped, in the same season as the HUD offer. It ignores the dismissal, so
  // it is also the way back after one.
  let {
    nowMs,
    mobile = false,
    closeMenu,
  }: { nowMs: number; mobile?: boolean; closeMenu: () => void } = $props();

  const year = $derived(offeredWrappedYear(new Date(nowMs)));
</script>

{#if year !== null}
  <GearRow
    {mobile}
    glyph="❄"
    label={m.wrapped_title({ year: String(year) })}
    onclick={() => {
      closeMenu();
      void goto(resolve(`/wrapped?year=${year}`));
    }}
  />
{/if}
