<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { ReadinessOverviewState } from "#lib/readiness-overview.svelte.js";
  import { guardrailTitle } from "./guardrail-titles";
  import ReadinessAutomationNote from "./ReadinessAutomationNote.svelte";
  import ReadinessCheckList from "./ReadinessCheckList.svelte";
  import ReadinessOverviewFoot from "./ReadinessOverviewFoot.svelte";
  import ReadinessOverviewGate from "./ReadinessOverviewGate.svelte";
  import ReadinessOverviewHead from "./ReadinessOverviewHead.svelte";
  import ReadinessRowAction from "./ReadinessRowAction.svelte";
  import ReadinessScoreBar from "./ReadinessScoreBar.svelte";
  import { drainSplit, groupCounts, REPO_GROUPS, type RepoGroup } from "./readiness-overview-view";
  import { checkNames, emptyText, listText } from "./readiness-overview-text";

  // Desktop: the repo table beside "fix one check everywhere". The phone has its own layout
  // (ReadinessOverviewPhone).
  let { ov, onopen }: { ov: ReadinessOverviewState; onopen: (path: string) => void } = $props();

  const counts = $derived(groupCounts(ov.scored));
  const anyNew = $derived(!!ov.overview?.newVersions.length);
  const picked = $derived(ov.picked);
  const split = $derived(drainSplit(picked));
  const allSelected = $derived(ov.fileable.length > 0 && picked.length === ov.fileable.length);

  function groupLabel(g: RepoGroup): string {
    if (g === "behind") return m.readiness_ov_group_behind();
    return g === "core-done" ? m.readiness_ov_group_core_done() : m.readiness_ov_group_complete();
  }
  const fileLabel = $derived.by(() => {
    if (!picked.length) return m.readiness_ov_select_none();
    const action =
      picked.length === 1
        ? m.readiness_ov_file_one()
        : m.readiness_ov_file_other({ count: picked.length });
    return ov.pick
      ? m.readiness_ov_file_check({ action, check: guardrailTitle(ov.pick.id) })
      : action;
  });
</script>

<div class="ro">
  <div class="top">
    <div class="headline"><ReadinessOverviewHead {ov} /></div>
    {#if ov.scored.length}
      <input
        class="search"
        type="search"
        autocomplete="off"
        spellcheck={false}
        bind:value={ov.query}
        placeholder={m.readiness_ov_search()}
        aria-label={m.readiness_ov_search()}
      />
    {/if}
  </div>

  <ReadinessOverviewGate {ov}>
    <div class="cols">
      <div class="list">
        <div class="bar">
          {#if ov.pick}
            <h3>
              {m.readiness_ov_picked({
                check: guardrailTitle(ov.pick.id),
                count: ov.scored.filter((r) => r.missing[ov.pick!.tier].includes(ov.pick!.id))
                  .length,
              })}
            </h3>
            <button class="btn" type="button" onclick={() => ov.setPick(null)}>
              {m.readiness_ov_clear_pick()}
            </button>
          {:else}
            <div class="filter" role="group" aria-label={m.readiness_ov_filter_aria()}>
              {#each REPO_GROUPS as g (g)}
                <button
                  class="btn"
                  type="button"
                  aria-pressed={ov.group === g}
                  onclick={() => ov.setGroup(g)}
                >
                  {groupLabel(g)} <span class="n">{counts[g]}</span>
                </button>
              {/each}
            </div>
          {/if}
          <div class="bulk">
            {#if picked.length}
              <span class="split" role="status">
                {m.readiness_ov_split({
                  labels: listText([...new Set(picked.map((r) => r.autoLabel))]),
                  ...split,
                })}
              </span>
            {/if}
            <button
              class="btn primary"
              type="button"
              disabled={!picked.length}
              onclick={() => ov.file(picked.map((r) => r.path))}
            >
              {fileLabel}
            </button>
          </div>
        </div>

        {#if ov.shown.length}
          <table>
            <thead>
              <tr>
                <th class="c-check" scope="col">
                  <input
                    type="checkbox"
                    aria-label={m.readiness_ov_select_all()}
                    disabled={!ov.fileable.length}
                    checked={allSelected}
                    indeterminate={picked.length > 0 && !allSelected}
                    onchange={() => ov.toggleAll()}
                  />
                </th>
                <th class="c-repo" scope="col">{m.readiness_ov_col_repo()}</th>
                <th class="c-score" scope="col">
                  {anyNew ? m.readiness_ov_col_score_before() : m.readiness_ov_col_score()}
                </th>
                <th scope="col">{m.readiness_ov_col_core()}</th>
                {#if anyNew}<th class="c-new" scope="col">{m.readiness_ov_col_new()}</th>{/if}
                <th class="c-act" scope="col" aria-label={m.readiness_ov_col_action()}></th>
              </tr>
            </thead>
            <tbody>
              {#each ov.shown as r (r.path)}
                {const row = $derived(ov.row(r))}
                <tr>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={m.readiness_ov_select({ repo: r.name })}
                      disabled={row.kind !== "ready"}
                      checked={row.kind === "ready" && ov.selected.has(r.path)}
                      onchange={() => ov.toggle(r.path)}
                    />
                  </td>
                  <th scope="row">
                    <button
                      class="name"
                      type="button"
                      aria-label={m.readiness_ov_open({ repo: r.name })}
                      title={r.name}
                      onclick={() => onopen(r.path)}
                    >
                      {r.name}
                    </button>
                    <ReadinessAutomationNote repo={r} />
                  </th>
                  <td><ReadinessScoreBar score={r.score} before={r.before} /></td>
                  <td>
                    {#if r.missing.core.length}
                      <span class="core">{checkNames(r.missing.core, 3)}</span>
                    {:else}
                      <span class="none">{m.readiness_ov_none()}</span>
                    {/if}
                    {#if r.missing.smaller.length}
                      <span class="minor">
                        {m.readiness_ov_smaller({ count: r.missing.smaller.length })}
                      </span>
                    {/if}
                  </td>
                  {#if anyNew}
                    <td class="num">
                      {#if r.missing.new.length}{r.missing.new.length}{:else}<span class="none">
                          {m.readiness_ov_none()}
                        </span>{/if}
                    </td>
                  {/if}
                  <td><ReadinessRowAction repo={r} {row} onfile={() => ov.file([r.path])} /></td>
                </tr>
              {/each}
            </tbody>
          </table>
        {:else}
          <p class="empty">{emptyText(ov)}</p>
        {/if}
      </div>

      <aside aria-labelledby="ro-by-check">
        <div class="aside-head">
          <h3 id="ro-by-check">{m.readiness_ov_by_check()}</h3>
          <p>{m.readiness_ov_by_check_hint()}</p>
        </div>
        <ReadinessCheckList
          {ov}
          onpick={(c) =>
            ov.setPick(
              ov.pick?.id === c.id && ov.pick.tier === c.tier ? null : { id: c.id, tier: c.tier },
            )}
        />
      </aside>
    </div>
  </ReadinessOverviewGate>

  <ReadinessOverviewFoot {ov} />
</div>

<style>
  .ro {
    container-type: inline-size;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--color-panel);
    color: var(--color-ink);
    font-size: var(--fs-base);
  }
  .top {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 12px 32px;
    flex-shrink: 0;
    padding: 18px 16px 16px;
  }
  .headline {
    flex: 999 1 420px;
    min-width: 0;
  }
  .search {
    flex: 1 1 220px;
    max-width: 360px;
    min-height: 40px;
    padding: 0 12px;
    background: var(--color-inset);
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
  }
  .search::placeholder {
    color: var(--color-muted);
  }
  .search:focus-visible {
    outline: none;
    border-color: var(--color-ink);
  }

  .cols {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr) clamp(240px, 26%, 320px);
    border-top: 1px solid var(--color-line);
  }
  .list,
  aside {
    min-width: 0;
    overflow-y: auto;
  }
  aside {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 14px 0 20px;
    background: var(--color-panel-2);
    border-left: 1px solid var(--color-line);
  }
  .aside-head {
    padding: 0 16px;
  }
  .aside-head p {
    margin: 2px 0 0;
    color: var(--color-muted);
  }
  h3 {
    margin: 0;
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
    font-weight: 600;
  }

  .bar {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    padding: 10px 16px;
    background: var(--color-panel);
    border-bottom: 1px solid var(--color-line);
  }
  .filter {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .bulk {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 6px 12px;
    margin-left: auto;
  }
  .split {
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  .btn {
    min-height: 32px;
    padding: 0 12px;
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    cursor: pointer;
    touch-action: manipulation;
  }
  .btn:hover:not(:disabled) {
    border-color: var(--color-line-bright);
    background: var(--color-hover);
  }
  .btn:focus-visible {
    outline: 2px solid var(--color-line-bright);
    outline-offset: 1px;
  }
  .btn[aria-pressed="true"] {
    border-color: var(--color-muted);
    background: var(--color-sel);
    color: var(--color-ink-bright);
  }
  .btn.primary:not(:disabled) {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .btn:disabled {
    color: var(--color-muted);
    cursor: default;
  }
  .n {
    margin-left: 4px;
    color: var(--color-muted);
    font-variant-numeric: tabular-nums;
  }

  table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
  }
  th,
  td {
    padding: 10px 12px 10px 0;
    border-bottom: 1px solid var(--color-line);
    font-weight: 400;
    text-align: left;
    vertical-align: middle;
    overflow-wrap: anywhere;
  }
  th:first-child,
  td:first-child {
    padding-left: 16px;
  }
  thead th {
    padding-block: 8px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    overflow-wrap: normal;
  }
  tbody tr:hover {
    background: var(--color-hover);
  }
  .c-check {
    width: 44px;
  }
  .c-repo {
    width: 21%;
  }
  .c-score {
    width: 23%;
  }
  .c-new {
    width: 76px;
  }
  .c-act {
    width: 124px;
  }
  input[type="checkbox"] {
    display: block;
    width: 16px;
    height: 16px;
    margin: 0;
    accent-color: var(--color-amber);
  }
  .name {
    display: block;
    max-width: 100%;
    padding: 2px 0;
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
    cursor: pointer;
  }
  .name:hover {
    text-decoration-color: currentColor;
  }
  .name:focus-visible {
    outline: 2px solid var(--color-line-bright);
    outline-offset: 1px;
  }
  .core {
    color: var(--color-ink-bright);
  }
  .none,
  .minor {
    color: var(--color-muted);
  }
  .minor {
    display: block;
    font-size: var(--fs-meta);
  }
  .num {
    font-variant-numeric: tabular-nums;
  }
  .empty {
    margin: 0;
    padding: 28px 16px;
    color: var(--color-muted);
  }

  /* A narrow dialog stacks the checks under the table; the pair scrolls as one. */
  @container (max-width: 960px) {
    .cols {
      display: block;
      overflow-y: auto;
    }
    .list,
    aside {
      overflow: visible;
    }
    aside {
      border-left: 0;
      border-top: 1px solid var(--color-line);
    }
  }
</style>
