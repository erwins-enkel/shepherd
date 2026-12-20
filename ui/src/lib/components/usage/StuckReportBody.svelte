<script lang="ts">
  // The ranked body of a stuck report (#4600): the top 3 categories with their automation
  // candidate, then every category in a table sortable by count or by measured operator wait. Every
  // number is server-computed; helper-written labels and candidates are shown verbatim.
  import { resolve } from "$app/paths";
  import type { StuckReportBody } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { candidateText, categoryLabel, duration, sortCategories, type StuckSort } from "./stuck";

  const { body }: { body: StuckReportBody } = $props();

  let sort = $state<StuckSort>("count");
  const top = $derived(body.categories.slice(0, 3));
  const rows = $derived(sortCategories(body.categories, sort));
</script>

<section class="panel stuck-section">
  <h3 class="sub-heading">{m.usage_stuck_top_heading()}</h3>
  <ol class="top">
    {#each top as c, rank (c.key)}
      <li class="top-card">
        <div class="top-head">
          <span class="rank">{rank + 1}</span>
          <span class="top-label">{categoryLabel(c)}</span>
          <span class="top-count">{m.usage_stuck_top_count({ count: c.count })}</span>
          {#if c.waitMedianMs != null}<span class="top-wait">
              {m.usage_stuck_top_wait({ wait: duration(c.waitMedianMs) })}
            </span>{/if}
        </div>
        <p class="candidate">
          <span class="candidate-label">{m.usage_stuck_candidate_label()}</span>
          {candidateText(c)}
        </p>
      </li>
    {/each}
  </ol>
</section>

<section class="panel stuck-section">
  <div class="table-head">
    <h3 class="sub-heading">{m.usage_stuck_table_heading()}</h3>
    <div class="seg-row" role="group" aria-label={m.usage_stuck_sort_label()}>
      <button
        type="button"
        class="seg-btn"
        class:seg-active={sort === "count"}
        aria-pressed={sort === "count"}
        onclick={() => (sort = "count")}
      >
        {m.usage_stuck_sort_count()}
      </button>
      <button
        type="button"
        class="seg-btn"
        class:seg-active={sort === "wait"}
        aria-pressed={sort === "wait"}
        onclick={() => (sort = "wait")}
      >
        {m.usage_stuck_sort_wait()}
      </button>
    </div>
  </div>
  <div class="table-wrap">
    <table class="stuck-table">
      <thead>
        <tr>
          <th scope="col">{m.usage_stuck_col_category()}</th>
          <th scope="col" class="num">{m.usage_stuck_col_count()}</th>
          <th scope="col" class="num">{m.usage_stuck_col_sessions()}</th>
          <th scope="col" class="num">{m.usage_stuck_col_median_wait()}</th>
          <th scope="col" class="num">{m.usage_stuck_col_total_wait()}</th>
          <th scope="col">{m.usage_stuck_col_examples()}</th>
        </tr>
      </thead>
      <tbody>
        {#each rows as c (c.key)}
          <tr>
            <th scope="row" class="key">{categoryLabel(c)}</th>
            <td class="num">{c.count}</td>
            <td class="num">{c.sessions}</td>
            <td class="num">{duration(c.waitMedianMs)}</td>
            <td class="num">
              {duration(c.waitTotalMs)}
              {#if c.waitMeasured > 0 && c.waitMeasured < c.count}<span class="measured">
                  {m.usage_stuck_measured({ n: c.waitMeasured, total: c.count })}
                </span>{/if}
            </td>
            <td>
              <span class="examples">
                {#each c.examples as ex (ex.sessionId)}<a
                    class="desig"
                    data-sveltekit-reload
                    href={resolve(`/?session=${encodeURIComponent(ex.sessionId)}`)}
                  >
                    {ex.desig ?? ex.sessionId.slice(0, 8)}
                  </a>{/each}
              </span>
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</section>

<style>
  .stuck-section {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .sub-heading {
    margin: 0;
    font-size: var(--fs-base);
    font-weight: 600;
    color: var(--color-ink-bright);
  }

  .top {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .top-card {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--color-line);
    border-radius: 0.375rem;
    background: var(--color-inset);
  }

  .top-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.25rem 0.75rem;
  }

  .rank {
    font-family: var(--font-mono);
    font-size: var(--fs-meta);
    color: var(--color-amber);
  }

  .top-label {
    font-size: var(--fs-base);
    color: var(--color-ink-bright);
  }

  .top-count,
  .top-wait {
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    color: var(--color-muted);
  }

  .candidate {
    margin: 0;
    font-size: var(--fs-meta);
    color: var(--color-ink);
  }

  .candidate-label {
    color: var(--color-muted);
    margin-right: 0.25rem;
  }

  .table-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .seg-row {
    display: flex;
    gap: 0.25rem;
  }

  .seg-btn {
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    padding: 2px 8px;
    min-height: 28px;
    cursor: pointer;
  }

  .seg-btn.seg-active {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }

  .seg-btn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }

  .table-wrap {
    overflow-x: auto;
  }

  .stuck-table {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--fs-meta);
    color: var(--color-ink);
  }

  th,
  td {
    padding: 0.25rem 0.5rem;
    border-bottom: 1px solid var(--color-line);
    white-space: nowrap;
  }

  thead th {
    font-size: var(--fs-micro);
    font-weight: 400;
    color: var(--color-muted);
    text-align: left;
  }

  .key {
    font-weight: 400;
    text-align: left;
    white-space: normal;
  }

  .num {
    text-align: right;
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
  }

  thead .num {
    font-family: var(--font-sans);
  }

  .measured {
    display: block;
    font-family: var(--font-sans);
    font-size: var(--fs-micro);
    color: var(--color-faint);
  }

  .examples {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.5rem;
  }

  .desig {
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    color: var(--color-amber);
  }
</style>
