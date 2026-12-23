<script lang="ts">
  // The flow's header readout (both layouts): how far the herd has come, the median session's
  // station, the per-station stacked bar and the Need you / Blocked / Shipped 24h tallies.
  import { m } from "#lib/paraglide/messages.js";
  import type { FlowSummary } from "#lib/components/herd-flow.js";
  import { stageLabel } from "./labels";
  import HerdFlowBar from "./HerdFlowBar.svelte";

  let { summary, compact = false }: { summary: FlowSummary; compact?: boolean } = $props();
</script>

<section class={["summary", { compact }]}>
  <div class="score">
    <span class="headline">
      {summary.pct == null ? m.herdflow_score_empty() : m.herdflow_score({ pct: summary.pct })}
    </span>
    {#if summary.median}
      <span class="median">{m.herdflow_median({ stage: stageLabel(summary.median) })}</span>
    {/if}
  </div>
  <div class="barwrap"><HerdFlowBar counts={summary.counts} /></div>
  <dl class="tallies">
    <div class={["tally", { hot: summary.needYou > 0 }]}>
      <dt>{m.herdflow_tally_need_you()}</dt>
      <dd>{summary.needYou}</dd>
    </div>
    <div class={["tally", { alert: summary.blocked > 0 }]}>
      <dt>{m.herdflow_tally_blocked()}</dt>
      <dd>{summary.blocked}</dd>
    </div>
    <div class="tally">
      <dt>{m.herdflow_tally_shipped()}</dt>
      <dd>{summary.shipped}</dd>
    </div>
  </dl>
</section>

<style>
  .summary {
    display: grid;
    grid-template-columns: minmax(220px, auto) minmax(160px, 1fr) auto;
    align-items: center;
    gap: 10px 20px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--color-line);
  }
  .summary.compact {
    grid-template-columns: 1fr auto;
  }
  .summary.compact .barwrap {
    grid-column: 1 / -1;
    grid-row: 2;
  }
  .score {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .headline {
    font-size: var(--fs-lg);
    color: var(--color-ink-bright);
    font-weight: 600;
  }
  .median {
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  .tallies {
    display: flex;
    gap: 16px;
    margin: 0;
  }
  .tally {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
  }
  dt {
    font-size: var(--fs-micro);
    color: var(--color-muted);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  dd {
    margin: 0;
    font-family: var(--font-mono);
    font-size: var(--fs-lg);
    color: var(--color-ink-bright);
  }
  .tally.hot dd {
    color: var(--color-amber);
  }
  .tally.alert dd {
    color: var(--color-red);
  }
</style>
