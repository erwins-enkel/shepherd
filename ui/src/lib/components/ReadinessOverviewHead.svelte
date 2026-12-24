<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { ReadinessOverviewState } from "#lib/readiness-overview.svelte.js";
  import GlossaryText from "./GlossaryText.svelte";
  import { guardrailTitle } from "./guardrail-titles";
  import {
    atRisk,
    groupCounts,
    minorOf,
    nextRelease,
    staleRepos,
    unknownIssueCount,
  } from "./readiness-overview-view";
  import { listText } from "./readiness-overview-text";

  // Headline, the one-release rule, and what this page could not read. Both layouts.
  let { ov }: { ov: ReadinessOverviewState } = $props();

  const overview = $derived(ov.overview);
  const newCount = $derived(overview?.checks.filter((c) => c.tier === "new").length ?? 0);
  const next = $derived(overview ? nextRelease(overview) : null);
  const failed = $derived(overview?.repos.filter((r) => r.status === "failed") ?? []);
  const stale = $derived(overview ? staleRepos(overview) : []);
  const unknown = $derived(unknownIssueCount(ov.issues ?? []));
</script>

{#if overview}
  <div class="head">
    {#if ov.scored.length}
      <h2>
        <GlossaryText
          text={m.readiness_ov_heading({
            behind: groupCounts(ov.scored).behind,
            total: ov.scored.length,
          })}
        />
      </h2>
      {#if newCount > 0 || ov.scored.some(atRisk)}
        <p>
          {#if newCount > 0}
            {m.readiness_ov_rule({
              versions: listText(overview.newVersions.map(minorOf)),
              count: newCount,
            })}
            {#if next?.checks.length}
              {m.readiness_ov_rule_next({
                checks: listText(next.checks.map(guardrailTitle)),
                count: next.behind,
              })}
            {/if}
          {/if}
          {#if ov.scored.some(atRisk)}{m.readiness_ov_risk_first()}{/if}
        </p>
      {/if}
    {/if}
    {#if failed.length}
      <p class="error" role="alert">
        {m.readiness_ov_failed({ repos: listText(failed.map((r) => r.name)) })}
      </p>
    {/if}
    {#if stale.length}
      <p class="warn" role="status">
        {m.readiness_ov_stale({ repos: listText(stale.map((r) => r.name)) })}
      </p>
    {/if}
    {#if ov.issuesError}
      <p class="warn" role="status">{m.readiness_ov_issues_error()}</p>
    {:else if unknown > 0}
      <p class="warn" role="status">{m.readiness_ov_issues_unknown({ count: unknown })}</p>
    {/if}
  </div>
{/if}

<style>
  .head {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  h2 {
    margin: 0;
    color: var(--color-ink-bright);
    font-size: var(--fs-xl);
    font-weight: 600;
    line-height: 1.3;
  }
  p {
    margin: 0;
    max-width: 72ch;
    line-height: 1.45;
    text-wrap: pretty;
  }
  .error {
    color: var(--color-red);
  }
  .warn {
    color: var(--color-warn);
  }
</style>
