<script lang="ts">
  import { firstSafeHttpUrl } from "#lib/url.js";
  import type { CompletedEpic } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { formatAgo } from "#lib/format.js";
  import {
    deriveIntegratedEpicStatus,
    landingConflictStrandedNow,
    landingStrandedNow,
  } from "#lib/integrated-epic-status.js";
  import IntegratedEpicLanding from "./IntegratedEpicLanding.svelte";
  let {
    epic,
    ondismiss,
    onackmigrations,
    onland,
    onresolveconflicts = () => {},
    onrepairci = async () => true,
    onopensession = () => {},
    nowMs = Date.now(),
  }: {
    epic: CompletedEpic;
    nowMs?: number;
    ondismiss: (repoPath: string, parent: number) => void;
    onackmigrations: (repoPath: string, parent: number) => void;
    onland: (repoPath: string, parent: number) => Promise<void>;
    onresolveconflicts?: (repoPath: string, parent: number) => void;
    onrepairci?: (repoPath: string, parent: number) => Promise<boolean>;
    onopensession?: (id: string) => void;
  } = $props();
  let open = $state(false);
  let childrenOpen = $state(false);
  let confirming = $state(false);
  // The land POST runs the merge before answering; show it as in flight until it settles.
  let landing = $state(false);
  const repoName = $derived(epic.repoPath.split("/").filter(Boolean).at(-1) ?? epic.repoPath);
  const total = $derived(epic.children.length);
  const included = $derived(epic.children.filter((c) => c.integrated).length);
  const status = $derived(deriveIntegratedEpicStatus(epic, false, landing));
  // Nobody's turn means Shepherd is acting (preparing, checking, retrying, repairing, landing) — show
  // that it is alive instead of a static chip.
  const working = $derived(status.turn === "nothing-to-do");
  const turnLabel = $derived(
    {
      "nothing-to-do": m.integrated_epics_turn_nothing(),
      "your-turn": m.integrated_epics_turn_you(),
      ready: m.integrated_epics_turn_ready(),
      done: m.integrated_epics_turn_done(),
    }[status.turn],
  );
  // Agent-at-work headings: a repair in flight, or Shepherd still retrying a red landing (#2872).
  const workingSummary = $derived(
    status.situation === "ci-retrying"
      ? status.ciRetrying === "repair"
        ? m.integrated_epics_heading_ci_retrying_repair()
        : m.integrated_epics_heading_ci_retrying_reruns()
      : status.repairKind === "conflicts"
        ? m.integrated_epics_heading_repairing_conflicts()
        : m.integrated_epics_heading_repairing_ci(),
  );
  const summary = $derived(
    status.situation === "landing"
      ? m.integrated_epics_short_landing({ number: epic.landingPrNumber! })
      : situationSummary(),
  );
  function situationSummary() {
    const number = epic.landingPrNumber;
    switch (status.situation) {
      case "preparing":
        return m.integrated_epics_short_preparing();
      case "checking":
        return number != null &&
          (epic.landingChecks === "pending" || epic.landingMergeable === null)
          ? m.integrated_epics_short_checking({ number })
          : m.integrated_epics_heading_unknown();
      case "repairing":
      case "ci-retrying":
        return workingSummary;
      case "ci-failed":
        return number != null
          ? m.integrated_epics_short_ci_failed({ number })
          : m.integrated_epics_heading_ci_failed_nonum();
      case "conflicts":
        if (epic.landingRebasePauseReason === "cap") return m.integrated_epics_rebase_paused_cap();
        if (epic.landingRebasePauseReason === "driver")
          return m.integrated_epics_rebase_paused_driver();
        return number != null
          ? m.integrated_epics_short_conflicts({ number })
          : m.integrated_epics_heading_conflicts_nonum();
      case "nothing-to-land":
        return m.integrated_epics_heading_none();
      case "ready":
      case "confirming":
        return m.integrated_epics_short_ready({ number: number! });
      case "landed":
        return m.integrated_epics_path_landed();
      case "error":
        return m.integrated_epics_landing_failed();
      case "not-ready":
        return m.integrated_epics_heading_not_ready();
    }
  }
  async function handleLand(repoPath: string, parent: number) {
    landing = true;
    try {
      await onland(repoPath, parent);
    } finally {
      landing = false;
    }
  }
</script>

<div
  class="row"
  class:ready={status.tone === "ready"}
  class:warn={status.tone === "warn"}
  class:working
  role="region"
  aria-label={epic.parentTitle}
>
  <button
    type="button"
    class="row-head"
    aria-expanded={open}
    aria-label={open
      ? m.integrated_epics_collapse_aria({ number: epic.parentIssueNumber })
      : m.integrated_epics_expand_aria({ number: epic.parentIssueNumber })}
    onclick={() => {
      open = !open;
      confirming = false;
    }}
  >
    <span class="identity">
      <span class="chev" class:collapsed={!open} aria-hidden="true">▾</span><span class="num">
        {m.integrated_epics_identity({ number: epic.parentIssueNumber })}
      </span><span class="repo" title={repoName}>{repoName}</span><span class="ago">
        {m.integrated_epics_finished_ago({ ago: formatAgo(nowMs - epic.completedAt) })}
      </span>
    </span>
    <span class="epic-title" class:expanded={open}>{epic.parentTitle}</span>
  </button>
  <div class="chips">
    {#if status.canLand}
      <button
        type="button"
        class="turn-chip"
        aria-label={m.integrated_epics_turn_ready_land_aria({ number: epic.parentIssueNumber })}
        onclick={() => {
          open = true;
          confirming = true;
        }}
      >
        {turnLabel}
      </button>
    {:else}
      <button
        type="button"
        class="turn-chip"
        class:working
        aria-expanded={open}
        onclick={() => (open = true)}
      >
        {#if working}<span class="work-pip" aria-hidden="true"></span>{/if}{turnLabel}
      </button>
    {/if}
    {#if landingStrandedNow(epic, nowMs)}<button
        type="button"
        class="waiting-chip"
        aria-expanded={open}
        onclick={() => (open = true)}
      >
        {m.integrated_epics_land_stranded({ ago: formatAgo(nowMs - epic.completedAt) })}
      </button>{/if}
    {#if epic.landingNoCiHold}<button
        type="button"
        class="waiting-chip"
        aria-expanded={open}
        onclick={() => (open = true)}
      >
        {m.integrated_epics_land_no_ci()}
      </button>{/if}
    {#if landingConflictStrandedNow(epic, nowMs) && epic.landingConflictSince != null}<button
        type="button"
        class="waiting-chip"
        aria-expanded={open}
        onclick={() => (open = true)}
      >
        {m.integrated_epics_land_conflict_stranded({
          ago: formatAgo(nowMs - epic.landingConflictSince),
        })}
      </button>{/if}
    {#if !open}<span class="summary">{summary}</span>{/if}
  </div>
  {#if open}
    <IntegratedEpicLanding
      {epic}
      {landing}
      bind:confirming
      onland={handleLand}
      {ondismiss}
      {onackmigrations}
      {onresolveconflicts}
      {onrepairci}
      {onopensession}
      {nowMs}
    >
      <section class="children-section">
        <button
          class="children-toggle"
          type="button"
          aria-expanded={childrenOpen}
          onclick={() => (childrenOpen = !childrenOpen)}
        >
          <span aria-hidden="true">{childrenOpen ? "▾" : "▸"}</span>
          {m.integrated_epics_children_heading({ included, total })}
        </button>
        {#if childrenOpen}
          <ul class="children">
            {#each epic.children as c (c.number)}
              <li class="child">
                <div class="child-line">
                  <span class="child-marker" class:excluded={!c.integrated} aria-hidden="true">
                    {c.integrated ? "✓" : "–"}
                  </span>
                  {#if c.integrated && c.prUrl}
                    <!-- eslint-disable svelte/no-navigation-without-resolve -- external forge URL -->
                    <a
                      class="ref"
                      href={firstSafeHttpUrl(c.prUrl) ?? undefined}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {c.prNumber != null
                        ? m.integrated_epics_pr_ref({ number: c.prNumber })
                        : m.integrated_epics_pr_ref_nonum()}
                    </a>
                    <!-- eslint-enable svelte/no-navigation-without-resolve -->
                  {:else if c.integrated && c.prNumber != null}<span class="ref">
                      {m.integrated_epics_pr_ref({ number: c.prNumber })}
                    </span>
                  {:else}
                    <!-- eslint-disable svelte/no-navigation-without-resolve -- external forge URL -->
                    <a
                      class="ref"
                      href={firstSafeHttpUrl(c.url) ?? undefined}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      #{c.number}
                    </a>
                    <!-- eslint-enable svelte/no-navigation-without-resolve -->
                  {/if}
                  {#if c.integrated}<span class="child-ago">
                      {m.integrated_epics_child_merged_ago({
                        ago: formatAgo(nowMs - (c.mergedAt ?? epic.completedAt)),
                      })}
                    </span>
                  {:else}<span class="excluded">{m.integrated_epics_child_closed()}</span>{/if}
                </div>
                {#if c.title !== `#${c.number}`}<div class="child-title">{c.title}</div>{/if}
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    </IntegratedEpicLanding>
  {/if}
  {#if working && !open}<span class="work-sweep" aria-hidden="true"></span>{/if}
</div>

<style>
  .row {
    --epic-tone: var(--status-done);
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    padding: 10px;
    border: 1px solid var(--color-line);
    font-size: var(--fs-meta);
  }
  .row.working {
    position: relative;
    overflow: hidden;
  }
  .row.ready {
    --epic-tone: var(--color-green);
  }
  .row.warn {
    --epic-tone: var(--status-warn);
  }
  .row-head {
    display: flex;
    flex-direction: column;
    gap: 7px;
    width: 100%;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    color: var(--color-muted);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .row-head:focus-visible,
  .turn-chip:focus-visible,
  .waiting-chip:focus-visible,
  .children-toggle:focus-visible {
    outline: 2px solid var(--color-ink-bright);
    outline-offset: 2px;
  }
  .identity {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-width: 0;
    font-size: var(--fs-micro);
  }
  .chev,
  .num,
  .ago {
    flex: none;
  }
  .chev {
    transition: transform 0.12s ease;
  }
  .chev.collapsed {
    transform: rotate(-90deg);
  }
  .num,
  .repo {
    font-family: var(--font-mono);
  }
  .repo {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .epic-title {
    display: -webkit-box;
    -webkit-line-clamp: 1;
    line-clamp: 1;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
    width: 100%;
    font-size: var(--fs-base);
    line-height: 1.4;
    color: var(--color-ink-bright);
  }
  .epic-title.expanded {
    -webkit-line-clamp: 3;
    line-clamp: 3;
  }
  .chips {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    align-items: center;
  }
  .turn-chip,
  .waiting-chip {
    padding: 3px 6px;
    border-radius: var(--radius-chip);
    border: 1px solid var(--epic-tone);
    background: color-mix(in srgb, var(--epic-tone) 12%, transparent);
    color: var(--color-ink);
    font-size: var(--fs-micro);
    letter-spacing: 0.04em;
  }
  .turn-chip,
  .waiting-chip {
    font-family: inherit;
    cursor: pointer;
  }
  .turn-chip:hover {
    background: color-mix(in srgb, var(--epic-tone) 24%, transparent);
    color: var(--color-ink-bright);
  }
  .turn-chip.working {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border-color: var(--status-running);
    background: color-mix(in srgb, var(--status-running) 12%, transparent);
    color: var(--status-running);
  }
  /* Live pip: a solid dot whose opacity pulse is functional status motion (exempt from the
     reduced-motion blanket in app.css, like StatusPip); its expanding halo is decoration. */
  .work-pip {
    position: relative;
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    animation: dot-pulse 1.4s ease-in-out infinite !important;
  }
  .work-pip::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background: currentColor;
    pointer-events: none;
    animation: pip-pulse 1.8s ease-out infinite;
  }
  /* Indeterminate progress along the bottom edge of a collapsed working row (decorative). */
  .work-sweep {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 2px;
    background: var(--color-line);
    overflow: hidden;
    pointer-events: none;
  }
  .work-sweep::after {
    content: "";
    position: absolute;
    inset: 0 auto 0 0;
    width: 38%;
    background: var(--status-running);
    animation: work-sweep 1.6s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }
  @keyframes work-sweep {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(265%);
    }
  }
  /* Reduced motion: a frozen sweep would read as a stuck progress bar, so it goes; the pip keeps
     pulsing. Same two branches as the blanket in app.css. */
  @media (prefers-reduced-motion: reduce) {
    :global(html:not([data-motion="full"])) .work-sweep {
      display: none;
    }
  }
  :global(html[data-motion="reduced"]) .work-sweep {
    display: none;
  }
  .waiting-chip {
    border-color: var(--status-warn);
    color: var(--status-warn);
    background: transparent;
  }
  .waiting-chip:hover {
    background: color-mix(in srgb, var(--status-warn) 12%, transparent);
  }
  .summary {
    font-size: var(--fs-micro);
    color: var(--color-muted);
    overflow-wrap: anywhere;
  }
  .children-toggle {
    display: inline-flex;
    gap: 5px;
    padding: 2px 0;
    border: 0;
    background: none;
    color: var(--color-muted);
    font: inherit;
    font-size: var(--fs-micro);
    text-align: left;
    cursor: pointer;
  }
  .children {
    display: flex;
    flex-direction: column;
    gap: 8px;
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
  }
  .child-line {
    display: flex;
    align-items: baseline;
    gap: 6px;
    flex-wrap: wrap;
    font-size: var(--fs-micro);
  }
  .child-marker {
    color: var(--status-done);
  }
  .ref {
    font-family: var(--font-mono);
    color: var(--color-ink);
    text-decoration: none;
  }
  a.ref:hover {
    color: var(--color-ink-bright);
    text-decoration: underline;
  }
  .child-ago {
    color: var(--color-muted);
  }
  .excluded {
    color: var(--color-amber);
  }
  .child-title {
    margin: 3px 0 0 15px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    color: var(--color-muted);
  }
  @media (pointer: coarse) {
    .row-head,
    .turn-chip,
    .waiting-chip,
    .children-toggle {
      min-height: 44px;
    }
  }
</style>
