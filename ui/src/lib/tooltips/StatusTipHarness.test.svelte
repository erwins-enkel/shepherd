<script lang="ts">
  import { fromAction } from "svelte/attachments";
  // Test-only harness: attaches statusTip through `fromAction`, as components do, so update()
  // runs inside fromAction's tracked render effect with a fresh structured params object per run.
  import { statusTip } from "./statusTip.svelte";

  let units = $state("1.2");
  export function setUnits(next: string) {
    units = next;
  }
</script>

<span
  data-testid="tip-trigger"
  {@attach fromAction(statusTip, () => ({
    text: {
      title: "Cache expired",
      summary: "Resuming re-reads the context.",
      sections: [{ label: "Next turn", text: `${units} units` }],
    },
    wide: true,
  }))}
>
  chip
</span>
