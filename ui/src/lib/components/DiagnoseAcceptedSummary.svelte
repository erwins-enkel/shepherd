<script lang="ts">
  import type { DiagnosticCheck } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";

  // #4313: "N open · N accepted" above the Diagnose rows, shown only once something is accepted,
  // so the panel keeps open and accepted problems apart.
  let { checks }: { checks: DiagnosticCheck[] } = $props();

  const accepted = $derived(checks.filter((c) => c.accepted).length);
  const open = $derived(
    checks.filter((c) => (c.state === "warning" || c.state === "error") && !c.accepted).length,
  );
</script>

{#if accepted > 0}
  <div class="summary micro">{m.diagnostics_summary_accepted({ open, accepted })}</div>
{/if}

<style>
  .summary {
    color: var(--color-muted);
    padding: 4px 0;
  }
</style>
