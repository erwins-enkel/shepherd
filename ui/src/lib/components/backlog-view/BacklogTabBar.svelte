<script lang="ts">
  import type { BacklogProject, DocAgentRun } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import { issuesOverview } from "#lib/issues-overview.svelte.js";
  import { repoConfig } from "#lib/reviews.svelte.js";
  import type { ActionsTabState } from "../backlog-view";
  import DocAgentControl from "./DocAgentControl.svelte";

  type Tab = "issues" | "prs" | "actions" | "readiness" | "automation";

  // The Issues/PRs/Actions/Readiness/Automation tab strip + Fast-forward button,
  // shared by BacklogView's desktop split and mobile overlay (#855). `variant`
  // swaps the wrapper class (the desktop `.tab-bar` vs the horizontally-scrolling
  // mobile `.overlay-tabs`); the tabs are identical. The "Overview" button (#2950) is
  // desktop-only: it lifts the Issues list's selection to show the repo overview, which
  // the phone layout (list → fullscreen detail) never shows. `showFf` is false on
  // desktop, where Fast-forward lives in the dialog header (ReposHead).
  let {
    variant,
    activeTab,
    selected = null,
    actionsState,
    automationHalts = 0,
    ffInFlight,
    selectedPath,
    docAgentEnabled = false,
    docAgentAct = false,
    docAgentRunning = false,
    docAgentRuns = [],
    showFf = true,
    onselecttab,
    onff,
    ondocagent = () => {},
  }: {
    variant: "desktop" | "mobile";
    activeTab: Tab;
    selected?: BacklogProject | null;
    actionsState: ActionsTabState;
    /** The selected repo's halts in its settings or on this host (#3455) — counted on the
     *  Automation tab; 0 hides the count. */
    automationHalts?: number;
    ffInFlight: boolean;
    selectedPath: string | null;
    docAgentEnabled?: boolean;
    docAgentAct?: boolean;
    docAgentRunning?: boolean;
    docAgentRuns?: DocAgentRun[];
    showFf?: boolean;
    onselecttab: (tab: Tab) => void;
    onff: () => void;
    ondocagent?: () => void;
  } = $props();

  // coachTarget only on the desktop variant — preserves the pre-split behavior
  // where only the desktop tab bar carried the backlog coachmark anchors. The
  // guard returns the real action when an id is given, else a no-op. variant is
  // fixed per instance (mobile/desktop are separate {#if} branches that mount
  // distinct instances), so the id never flips at runtime.
  function coachMaybe(node: HTMLElement, id: string | undefined) {
    return id ? coachTarget(node, id) : undefined;
  }

  // #3305: auto-merge holds the repo's PRs for lack of PR CI — marks the Automation tab, where
  // the hold is explained and lifted.
  const noPrCiHold = $derived(
    selectedPath !== null && repoConfig.noPrCiHeld(selectedPath, selected?.noPrCiHold ?? false),
  );

  const showOverview = $derived(
    variant === "desktop" && activeTab === "issues" && selectedPath !== null,
  );
</script>

<div class={[variant === "mobile" ? "overlay-tabs" : "tab-bar", { "has-overview": showOverview }]}>
  <button
    class={["tab-btn", { active: activeTab === "issues" }]}
    aria-keyshortcuts={variant === "desktop" ? "1" : undefined}
    type="button"
    onclick={() => onselecttab("issues")}
  >
    {selected && selected.openIssues !== null
      ? m.backlog_tab_issues_count({ count: selected.openIssues })
      : m.backlog_tab_issues()}
  </button>
  <button
    class={["tab-btn", { active: activeTab === "prs" }]}
    aria-keyshortcuts={variant === "desktop" ? "2" : undefined}
    type="button"
    onclick={() => onselecttab("prs")}
  >
    {selected && selected.openPRs !== null
      ? m.backlog_tab_prs_count({ count: selected.openPRs })
      : m.backlog_tab_prs()}
  </button>
  <button
    class={[
      "tab-btn",
      { active: activeTab === "actions", failing: actionsState.kind === "failing" },
    ]}
    aria-keyshortcuts={variant === "desktop" ? "3" : undefined}
    type="button"
    onclick={() => onselecttab("actions")}
  >
    {#if actionsState.kind === "failing"}
      {m.backlog_tab_actions_failing()}
    {:else if actionsState.kind === "count"}
      {m.backlog_tab_actions_count({ count: actionsState.count })}
    {:else}
      {m.backlog_tab_actions()}
    {/if}
  </button>
  <button
    class={["tab-btn", { active: activeTab === "readiness" }]}
    aria-keyshortcuts={variant === "desktop" ? "4" : undefined}
    type="button"
    onclick={() => onselecttab("readiness")}
  >
    {m.backlog_tab_readiness()}
  </button>
  <button
    class={["tab-btn", { active: activeTab === "automation" }]}
    aria-keyshortcuts={variant === "desktop" ? "5" : undefined}
    type="button"
    aria-label={noPrCiHold ? m.backlog_tab_automation_no_pr_ci() : undefined}
    onclick={() => onselecttab("automation")}
    use:coachMaybe={variant === "desktop" ? "backlog-automation" : undefined}
  >
    <span class="tab-icon" aria-hidden="true">⚙</span><span>{m.backlog_tab_automation()}</span>
    {#if automationHalts > 0}
      <span class="halt-count">
        {automationHalts === 1
          ? m.backlog_tab_automation_halt_one()
          : m.backlog_tab_automation_halts({ count: automationHalts })}
      </span>
    {/if}
    {#if noPrCiHold}<span class="tab-hold" aria-hidden="true">⚠</span>{/if}
  </button>
  {#if showOverview}
    <button
      class="gbtn overview-btn"
      type="button"
      aria-pressed={!issuesOverview.selected}
      onclick={() => issuesOverview.show()}
    >
      {m.backlog_overview_button()}
    </button>
  {/if}
  {#if docAgentEnabled}
    <!-- Doc-agent control + FF button in a right-aligned cluster -->
    <div class="action-cluster">
      <DocAgentControl
        act={docAgentAct}
        running={docAgentRunning}
        runs={docAgentRuns}
        disabled={selectedPath === null}
        coach={variant === "desktop"}
        ontrigger={ondocagent}
      />
      {#if showFf}{@render ffButton(false)}{/if}
    </div>
  {:else if showFf}
    {@render ffButton(true)}
  {/if}
</div>

<!-- Fast-forward button, shared by both branches above. `solo` (no doc-agent) makes
     it claim the right margin itself; in the cluster the wrapper owns the margin. Only
     one branch renders, so there's a single instance + a single coach anchor. -->
{#snippet ffButton(solo: boolean)}
  {const branch = $derived(selected?.defaultBranch)}
  <span class={["ff-sep", { "ff-btn-solo": solo }]} aria-hidden="true"></span>
  <button
    class="gbtn ff-btn"
    type="button"
    disabled={ffInFlight || selectedPath === null}
    onclick={onff}
    title={m.backlog_ff_main_title()}
    aria-label={m.backlog_ff_main_title()}
    use:coachMaybe={variant === "desktop" ? "backlog-ff-main" : undefined}
  >
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M1 2.5L5.5 6 1 9.5V2.5Z" fill="currentColor" />
      <path d="M6.5 2.5L11 6 6.5 9.5V2.5Z" fill="currentColor" />
    </svg>
    {branch ? m.backlog_ff_branch({ branch }) : m.backlog_ff_main()}
  </button>
{/snippet}

<style>
  /* ── tab bar (desktop) ── */
  .tab-bar {
    display: flex;
    gap: 2px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--color-line);
    background: var(--color-head);
    flex-shrink: 0;
  }

  .tab-btn {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.1em;
    padding: 2px 8px;
    cursor: pointer;
    transition:
      color 0.12s,
      border-color 0.12s;
  }

  .tab-btn:hover {
    color: var(--color-ink);
  }

  .tab-btn.active {
    color: var(--color-ink-bright);
    border-color: var(--color-line-bright);
    background: var(--color-inset);
  }

  .tab-btn.failing {
    color: var(--color-red);
    border-color: color-mix(in srgb, var(--color-red) 45%, transparent);
  }

  /* #3455: a halt in the repo's settings or on this host — red like a failing run, as a chip. */
  .halt-count {
    margin-left: 6px;
    padding: 0 5px;
    background: var(--wash-attention);
    border: 1px solid color-mix(in srgb, var(--color-red) 45%, var(--color-line));
    border-radius: 2px;
    color: color-mix(in srgb, var(--color-red) 80%, var(--color-ink-bright));
    font-size: var(--fs-micro);
    letter-spacing: 0.06em;
  }

  .tab-btn.failing.active {
    color: var(--color-red);
    border-color: var(--color-red);
    background: var(--color-inset);
  }

  .tab-hold {
    margin-left: 6px;
    color: var(--status-warn);
  }

  /* The Settings tab is the one tab that configures rather than lists. */
  .tab-icon {
    margin-right: 5px;
  }

  /* ── fast-forward button ── */
  .gbtn {
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    padding: 2px 8px;
    cursor: pointer;
    transition:
      border-color 0.12s,
      color 0.12s;
  }
  .gbtn:hover:not(:disabled) {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  /* keyboard focus — flat inset amber ring (never an outer glow), per design-system */
  .gbtn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .gbtn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  /* "Overview" is a toggle-like view switch: lit while the repo overview is what's showing. */
  .gbtn[aria-pressed="true"] {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }

  /* Right-aligned, ahead of the doc-agent / fast-forward controls, which then follow it
     directly instead of each claiming the free space. */
  .overview-btn {
    margin-left: auto;
    flex-shrink: 0;
  }
  .has-overview .action-cluster,
  .has-overview .ff-btn-solo {
    margin-left: 6px;
  }

  .ff-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
    white-space: nowrap;
  }

  /* A hairline ahead of Fast-forward: it acts on the repo, unlike the tabs/toggles before it. */
  .ff-sep {
    align-self: stretch;
    flex-shrink: 0;
    width: 1px;
    margin-block: 4px;
    margin-right: 6px;
    background: var(--color-line);
  }

  /* Standalone fast-forward (no doc-agent): its divider claims the auto margin. */
  .ff-btn-solo {
    margin-left: auto;
  }

  /* When doc-agent is enabled, cluster owns margin-left:auto so both controls push right. */
  .action-cluster {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  /* ── tab strip (mobile overlay) ──
     Sits after the fixed close button and scrolls horizontally when tabs exceed
     the available width. Scrollbar is hidden (matches ControlBar convention). */
  .overlay-tabs {
    display: flex;
    gap: 2px;
    flex: 1 1 0;
    min-width: 0;
    overflow-x: auto;
    white-space: nowrap;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
  }

  .overlay-tabs::-webkit-scrollbar {
    display: none;
  }

  .overlay-tabs .tab-btn {
    min-height: 40px;
    padding: 0 12px;
    touch-action: manipulation;
    flex-shrink: 0;
  }
</style>
