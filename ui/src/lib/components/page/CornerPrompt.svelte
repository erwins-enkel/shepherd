<script lang="ts">
  import type { ComponentProps } from "svelte";
  import type { StarPromptStatus } from "#lib/types.js";
  import StarPrompt from "#lib/components/StarPrompt.svelte";
  import WrappedOffer from "#lib/components/wrapped/WrappedOffer.svelte";

  // The two non-modal prompts that share the bottom-left corner, one at a time. The offer waits
  // until the star prompt is known not to show.
  let {
    star,
    onresolve,
  }: {
    star: StarPromptStatus | null;
    onresolve: ComponentProps<typeof StarPrompt>["onresolve"];
  } = $props();
</script>

{#if star?.shouldPrompt}
  <StarPrompt {onresolve} />
{:else if star}
  <WrappedOffer />
{/if}
