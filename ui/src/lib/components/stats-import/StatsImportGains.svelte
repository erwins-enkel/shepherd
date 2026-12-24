<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import { dayLabel, gainsByMonth, metricLabel, monthLabel } from "#lib/stats-import.js";
  import type { StatsImportReport } from "#lib/types.js";
  import { count } from "#lib/wrapped.js";

  // What a stats import adds, month by month, and what stays unknown even then.
  let { report }: { report: StatsImportReport } = $props();
</script>

{#if report.months.length > 0}
  <dl>
    {#each gainsByMonth(report) as { month, gains } (month)}
      <dt>{monthLabel(month)}</dt>
      <dd>
        {#each gains as { family, added } (family)}
          <span>{metricLabel(family)} <span class="num">+{count(added)}</span></span>
        {/each}
      </dd>
    {/each}
  </dl>
{/if}
{#if report.lateMetrics.length + report.gaps.length > 0}
  <h3>{m.statsimport_coverage_heading()}</h3>
  <ul>
    {#each report.lateMetrics as late (late.family)}
      <li>{m.statsimport_late({ metric: metricLabel(late.family), day: dayLabel(late.from) })}</li>
    {/each}
    {#each report.gaps as gap (`${gap.table} ${gap.from}`)}
      <li>
        {m.statsimport_gap({
          metric: metricLabel(gap.table),
          from: dayLabel(gap.from),
          to: dayLabel(gap.to),
        })}
      </li>
    {/each}
  </ul>
{/if}

<style>
  dl {
    margin: 0;
    padding: 8px 10px;
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    border-radius: 2px;
  }
  dt {
    color: var(--color-ink-bright);
  }
  dd {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 14px;
    margin: 0 0 8px;
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  dd:last-child {
    margin-bottom: 0;
  }
  .num {
    font-family: var(--font-mono);
    color: var(--color-ink);
  }
  h3 {
    margin: 0;
    font-size: var(--fs-base);
    font-weight: 600;
    color: var(--color-ink-bright);
  }
  ul {
    margin: 0;
    padding-left: 18px;
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
</style>
