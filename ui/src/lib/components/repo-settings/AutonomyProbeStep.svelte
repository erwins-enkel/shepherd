<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { AutonomyProbeStep } from "#lib/types.js";

  // One step of an autonomous-tier dry run (#4598): install or check, its command, exit and summary.
  let { label, step }: { label: string; step: AutonomyProbeStep } = $props();

  const ok = $derived(step.exitCode === 0);
  const exit = $derived(
    step.exitCode === null
      ? m.autonomy_probe_not_run()
      : m.autonomy_probe_exit({ code: step.exitCode }),
  );
</script>

<div class="aps">
  <div class="aps-head">
    <span class={["aps-mark", ok ? "pass" : "fail"]}>{ok ? "✓" : "✗"}</span>
    <span>{label}</span>
    <code class="aps-cmd">{step.command}</code>
    <span class="aps-exit">{exit}</span>
  </div>
  {#if step.summary}
    <p class="aps-summary">{step.summary}</p>
  {/if}
</div>

<style>
  .aps {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .aps-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
  }
  .aps-mark.pass {
    color: var(--color-green);
  }
  .aps-mark.fail {
    color: var(--color-red);
  }
  .aps-cmd {
    font-family: var(--font-mono);
    overflow-wrap: anywhere;
  }
  .aps-exit {
    color: var(--color-faint);
  }
  .aps-summary {
    margin: 0;
    white-space: pre-wrap;
    color: var(--color-muted);
  }
</style>
