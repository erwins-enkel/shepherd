<script lang="ts">
  // Stuck report (#4600): where sessions still needed the operator. Loads the latest stored report
  // on open; the `stuck:report` WS event (store.svelte.ts → stuckReport) flips the running state and
  // drops in the finished report on every client.
  import { onMount } from "svelte";
  import { m } from "#lib/paraglide/messages.js";
  import InfoTip from "#lib/components/InfoTip.svelte";
  import { stuckReport } from "#lib/stuck-report.svelte.js";
  import StuckReportBody from "./StuckReportBody.svelte";
  import { duration, errorDetail, stuckExplanation } from "./stuck";

  onMount(() => {
    stuckReport.load();
  });

  const report = $derived(stuckReport.report);
  const running = $derived(stuckReport.running);
  const body = $derived(report?.status === "ok" ? report.body : null);
  const steerDetail = $derived(errorDetail(report?.steerError ?? null));
  const day = (t: number) => new Date(t).toLocaleDateString();
</script>

<div class="stuck-lens">
  <section class="panel stuck-section">
    <div class="head-row">
      <h2 class="section-heading">{m.usage_stuck_heading()}</h2>
      <InfoTip text={stuckExplanation()} label={m.usage_stuck_explain_label()} />
      <button
        type="button"
        class="gbtn primary run"
        disabled={running}
        aria-busy={running}
        onclick={() => stuckReport.run()}
      >
        {#if running}<span class="spinner" aria-hidden="true"
          ></span>{m.usage_stuck_running()}{:else}{m.usage_stuck_run()}{/if}
      </button>
    </div>
    <p class="caption">{m.usage_stuck_caption()}</p>

    {#if report}
      <p class="meta">
        <span>
          {m.usage_stuck_window({ start: day(report.windowStart), end: day(report.windowEnd) })}
        </span>
        {#if report.body}
          <span>{m.usage_stuck_touches({ n: report.body.totals.touches })}</span>
          <span>
            {m.usage_stuck_total_wait({ wait: duration(report.body.totals.waitTotalMs) })}
          </span>
        {/if}
        <span>
          {m.usage_stuck_generated({ when: new Date(report.createdAt).toLocaleString() })}
        </span>
        {#if report.model}<span class="model">
            {m.usage_stuck_model({ model: report.model })}
          </span>{/if}
      </p>
    {/if}

    {#if stuckReport.runError}
      <p class="error" role="alert">{m.usage_stuck_run_error()}</p>
    {/if}
  </section>

  {#if !report && stuckReport.loadError}
    <div class="notice" role="alert">
      <span class="error">{m.usage_load_error()}</span>
      <button type="button" class="gbtn" onclick={() => stuckReport.load()}>
        {m.common_retry()}
      </button>
    </div>
  {:else if !report && !stuckReport.loaded}
    <p class="muted">{m.common_loading()}</p>
  {:else if !report}
    <section class="panel stuck-section">
      <p class="lead">{m.usage_stuck_none()}</p>
      <p class="caption">{m.usage_stuck_none_body()}</p>
    </section>
  {:else if report.status === "failed"}
    <div class="notice failed" role="alert">
      <span class="error">{m.usage_stuck_failed()}</span>
      {#if report.error}<span class="detail">
          {m.usage_stuck_err_detail({ detail: report.error })}
        </span>{/if}
    </div>
  {:else if !body}
    <p class="muted">{m.usage_stuck_empty()}</p>
  {:else}
    {#if report.steerError}
      <div class="notice warn" role="note">
        <span>{m.usage_stuck_steer_error()}</span>
        {#if steerDetail}<span class="detail">
            {m.usage_stuck_err_detail({ detail: steerDetail })}
          </span>{/if}
      </div>
    {/if}
    {#if body.steers.capped}
      <p class="notice warn" role="note">{m.usage_stuck_steers_capped()}</p>
    {/if}
    {#if body.rowsCapped}
      <p class="notice warn" role="note">{m.usage_stuck_rows_capped()}</p>
    {/if}
    <StuckReportBody {body} />
  {/if}
</div>

<style>
  .stuck-lens {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    padding-top: 1rem;
  }

  .stuck-section {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .head-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .section-heading {
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--color-ink-bright);
    margin: 0;
  }

  .run {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }

  .caption {
    font-size: var(--fs-meta);
    color: var(--color-muted);
    margin: 0;
  }

  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 1rem;
    margin: 0;
    font-size: var(--fs-micro);
    color: var(--color-muted);
  }

  .model {
    font-family: var(--font-mono);
  }

  .muted {
    font-size: var(--fs-base);
    color: var(--color-faint);
    margin: 0;
  }

  .lead {
    margin: 0;
    font-size: var(--fs-base);
    color: var(--color-ink-bright);
  }

  .notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
    margin: 0;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--color-line);
    border-radius: 0.375rem;
    background: var(--color-inset);
    font-size: var(--fs-meta);
  }

  .notice.warn {
    border-color: var(--color-amber);
    color: var(--color-ink);
  }

  .notice.failed {
    flex-direction: column;
    align-items: flex-start;
    border-color: var(--color-red);
  }

  .error {
    color: var(--color-red);
    font-size: var(--fs-meta);
    margin: 0;
  }

  .detail {
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    color: var(--color-muted);
    overflow-wrap: anywhere;
  }

  .spinner {
    width: 0.8em;
    height: 0.8em;
    border: 1.5px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    animation: stuck-spin 0.8s linear infinite;
  }

  @keyframes stuck-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation: none;
    }
  }

  .gbtn {
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    padding: 2px 8px;
    min-height: 32px;
    cursor: pointer;
  }

  .gbtn:hover:not(:disabled) {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }

  .gbtn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }

  .gbtn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .gbtn.primary {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
</style>
