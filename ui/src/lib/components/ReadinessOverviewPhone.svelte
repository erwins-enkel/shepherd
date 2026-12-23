<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { ReadinessOverviewState } from "#lib/readiness-overview.svelte.js";
  import type { ScoredRepo } from "#lib/types.js";
  import { guardrailTitle } from "./guardrail-titles";
  import ReadinessAutomationNote from "./ReadinessAutomationNote.svelte";
  import ReadinessCheckList from "./ReadinessCheckList.svelte";
  import ReadinessOverviewFoot from "./ReadinessOverviewFoot.svelte";
  import ReadinessOverviewGate from "./ReadinessOverviewGate.svelte";
  import ReadinessOverviewHead from "./ReadinessOverviewHead.svelte";
  import ReadinessRowAction from "./ReadinessRowAction.svelte";
  import ReadinessScoreBar from "./ReadinessScoreBar.svelte";
  import { checkNames, emptyText } from "./readiness-overview-text";

  // Phone: one list at a time, by repo or by check. A picked check shows its repos under "By
  // check". The parent scrolls.
  let { ov, onopen }: { ov: ReadinessOverviewState; onopen: (path: string) => void } = $props();

  const showChecks = $derived(ov.phoneList === "checks" && !ov.pick);

  function show(list: "repos" | "checks") {
    ov.phoneList = list;
    ov.setPick(null);
    if (list === "repos") ov.setGroup("behind");
  }

  function gap(r: ScoredRepo): string {
    const parts = [
      r.missing.core.length ? checkNames(r.missing.core, 2) : null,
      r.missing.smaller.length
        ? m.readiness_ov_missing_smaller({ count: r.missing.smaller.length })
        : null,
      r.missing.new.length ? m.readiness_ov_missing_new({ count: r.missing.new.length }) : null,
    ];
    return parts.filter((p) => p !== null).join(" · ");
  }
</script>

<div class="rop">
  <div class="top"><ReadinessOverviewHead {ov} /></div>
  <ReadinessOverviewGate {ov}>
    <div class="seg" role="group" aria-label={m.readiness_ov_list_aria()}>
      <button type="button" aria-pressed={ov.phoneList === "repos"} onclick={() => show("repos")}>
        {m.readiness_ov_by_repo_tab()}
      </button>
      <button type="button" aria-pressed={ov.phoneList === "checks"} onclick={() => show("checks")}>
        {m.readiness_ov_by_check_tab()}
      </button>
    </div>
    {#if showChecks}
      <ReadinessCheckList {ov} onpick={(c) => ov.setPick({ id: c.id, tier: c.tier })} />
    {:else}
      {#if ov.pick}
        <div class="picked">
          <h3>
            {m.readiness_ov_picked({
              check: guardrailTitle(ov.pick.id),
              count: ov.shown.length,
            })}
          </h3>
          <button type="button" onclick={() => show("checks")}>
            {m.readiness_ov_all_checks()}
          </button>
        </div>
      {/if}
      {#if ov.shown.length}
        <ul>
          {#each ov.shown as r (r.path)}
            <li>
              <div class="line">
                <button
                  class="name"
                  type="button"
                  aria-label={m.readiness_ov_open({ repo: r.name })}
                  onclick={() => onopen(r.path)}
                >
                  {r.name}
                </button>
                <div class="score"><ReadinessScoreBar score={r.score} before={r.before} /></div>
              </div>
              <div class="line">
                <div class="facts">
                  <ReadinessAutomationNote repo={r} />
                  <span>{gap(r)}</span>
                </div>
                <div class="act">
                  <ReadinessRowAction repo={r} row={ov.row(r)} onfile={() => ov.file([r.path])} />
                </div>
              </div>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty">{emptyText(ov)}</p>
      {/if}
    {/if}
  </ReadinessOverviewGate>
  <ReadinessOverviewFoot {ov} />
</div>

<style>
  .rop {
    display: flex;
    flex-direction: column;
    color: var(--color-ink);
    font-size: var(--fs-base);
  }
  .top {
    padding: 14px 10px 12px;
  }
  .seg {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px;
    padding: 0 10px 12px;
  }
  .seg button {
    min-height: 44px;
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-base);
    touch-action: manipulation;
  }
  .seg button[aria-pressed="true"] {
    border-color: var(--color-muted);
    background: var(--color-sel);
    color: var(--color-ink-bright);
  }
  .picked {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 0 0 0 10px;
    border-top: 1px solid var(--color-line);
  }
  h3 {
    margin: 0;
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
    font-weight: 600;
  }
  .picked button {
    flex-shrink: 0;
    min-height: 44px;
    padding: 0 10px;
    background: transparent;
    border: 0;
    color: var(--color-ink);
    font-size: var(--fs-base);
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
    border-top: 1px solid var(--color-line);
  }
  li {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 6px 10px 10px;
    border-bottom: 1px solid var(--color-line);
  }
  .line {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .name {
    flex: 1 1 0;
    min-width: 0;
    min-height: 44px;
    padding: 0;
    background: transparent;
    border: 0;
    color: var(--color-ink-bright);
    font-family: var(--font-mono);
    font-size: var(--fs-base);
    font-weight: 500;
    text-align: left;
    text-decoration: underline;
    text-decoration-color: var(--color-faint);
    text-underline-offset: 3px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    touch-action: manipulation;
  }
  .score {
    flex: 0 1 200px;
    min-width: 0;
  }
  .facts {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
    overflow-wrap: anywhere;
  }
  .act {
    flex: 0 1 auto;
    max-width: 48%;
  }
  button:focus-visible {
    outline: 2px solid var(--color-line-bright);
    outline-offset: -2px;
  }
  .empty {
    margin: 0;
    padding: 28px 10px;
    color: var(--color-muted);
  }
</style>
