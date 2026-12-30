<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import type { Snippet } from "svelte";
  import { onMount, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { getCommands } from "#lib/api.js";
  import type { Issue, SlashCommand, Steer } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import {
    commandInsertable,
    commandInvocation,
    commandInvocationProvider,
    commandProviders,
  } from "#lib/slash.js";
  import {
    applyDefaultFilter,
    defaultFilterEmptiedBy,
    defaultFilterEmptyMessage,
    hideActive,
    hideSubIssues,
    hideBlockedIssues,
    filterByAuthor,
    filterByLabels,
    distinctAuthors,
    distinctLabels,
    labelColorMap,
  } from "./issues-panel";
  import { issueFilterSettings } from "#lib/issue-filter-settings.svelte.js";
  import type { IssueData } from "./new-task/issue-data.svelte";
  import IssueFilterPopover from "./IssueFilterPopover.svelte";
  import IssueMenuLayer from "./IssueMenuLayer.svelte";
  import { issueMenuTrigger } from "./issue-menu-trigger";
  import { steers } from "#lib/steers.svelte.js";
  import { repos } from "#lib/repos.svelte.js";
  import { steerAppliesToRepo } from "#lib/steer-scope.js";
  import { steerRepoNamesFor } from "#lib/settings-source.svelte.js";
  import IssueLabelChips from "./IssueLabelChips.svelte";
  import IssueLoadAttempts from "./IssueLoadAttempts.svelte";

  let {
    repoPath,
    issueData,
    onpick,
    onpickcommand,
    onpickissue,
    onpicksteer = undefined,
    allowIssues = true,
    compactIssues = true,
    filterKeycap = undefined,
    tabsKeycap = undefined,
    rowKeycap = undefined,
    tabShortcut = undefined,
    rowShortcut = undefined,
    filterShortcut = undefined,
    agentProvider = "claude",
    epicParents = new Set(),
    nativeSubIssues = new Set(),
    epicsLoaded = false,
  }: {
    repoPath: string;
    /** Shared issue loader (one fetch per repo selection, owned by NewTask). */
    issueData: IssueData;
    onpick: (prompt: string) => void;
    onpickcommand?: (cmd: SlashCommand) => void;
    onpickissue: (issue: Issue) => void;
    /** Inject an issue-scoped steer into the composer (append + attach the issue),
     *  from the row's right-click / long-press context menu. Never spawns. */
    onpicksteer?: (issue: Issue, steer: Steer) => void;
    allowIssues?: boolean;
    /** The desktop rail starts with three rows; mobile browsing shows the full list. */
    compactIssues?: boolean;
    /** Replace the filter chip's mute ▾ (New Task's ⌘F keycap). */
    filterKeycap?: Snippet;
    /** Append after the Issues/Commands switch (⌥T) — the switch itself stays
     *  fully visible, so this one is added rather than substituted. */
    tabsKeycap?: Snippet;
    /** Render on the first interactive issue row (↑↓). */
    rowKeycap?: Snippet;
    /** aria-keyshortcuts for the Issues/Commands switch, the issue rows and the
     *  filter chip, when a host binds them. */
    tabShortcut?: string;
    rowShortcut?: string;
    filterShortcut?: string;
    agentProvider?: "claude" | "codex";
    epicParents?: Set<number>;
    nativeSubIssues?: Set<number>;
    epicsLoaded?: boolean;
  } = $props();

  // Issue-scoped steers (same set the backlog shows as quick buttons), gated to the
  // steers bound to this repo (or universal ones). Offered as inject actions in the
  // per-row context menu.
  const issueActions = $derived(
    steers.list.filter((s) => s.onIssues && steerAppliesToRepo(s, steerRepoNamesFor(repoPath))),
  );

  // Right-click / long-press context menu + details preview state. Only one of each is
  // open at a time (opening a second requires a pointerdown that dismisses the first).
  let menu = $state<{
    issue: Issue;
    x: number;
    y: number;
    opener: HTMLElement;
    canSteer: boolean;
    epic: boolean;
  } | null>(null);
  let details = $state<{ issue: Issue; x: number; y: number; opener: HTMLElement } | null>(null);

  function openMenu(issue: Issue, canSteer: boolean, x: number, y: number, node: HTMLElement) {
    menu = { issue, x, y, opener: node, canSteer, epic: epicParents.has(issue.number) };
  }
  // "Show details" is a menu item (inside the menu), so the outside-pointerdown
  // dismiss won't close the menu — close it explicitly and carry the ROW as the
  // popover's opener so focus returns to the row when the popover closes.
  function showDetails() {
    const d = menu;
    menu = null;
    if (d) details = { issue: d.issue, x: d.x, y: d.y, opener: d.opener };
  }
  function openIssue() {
    const i = menu?.issue;
    menu = null;
    const url = firstSafeHttpUrl(i?.url);
    if (url) window.open(url, "_blank", "noopener");
  }
  function pickSteer(steer: Steer) {
    const i = menu?.issue;
    menu = null;
    if (i) onpicksteer?.(i, steer);
  }
  function closeMenu() {
    menu = null;
  }
  function closeDetails() {
    details = null;
  }

  // ── imperative entry points, for a host that binds keyboard shortcuts ──
  let filterPopover = $state<IssueFilterPopover | undefined>();
  let bodyEl = $state<HTMLElement | null>(null);

  /** Open the issue-filter popover (New Task's ⌘F). */
  export function openFilter() {
    filterPopover?.openPanel();
  }

  /** Flip between the Issues and Commands tabs (⌥T). */
  export function toggleTab() {
    if (!allowIssues) return;
    tab = tab === "issues" ? "commands" : "issues";
  }

  /** Move focus onto the first pickable row (↑↓). */
  export function focusList() {
    rows()[0]?.focus();
  }

  // ── Readiness accessors: does the matching action above actually DO anything?
  //
  // A host binding a shortcut needs this to decide between a live and a muted
  // keycap — advertising a key that no-ops is worse than showing it dimmed. Each
  // one restates the render condition of the control it targets, so they live
  // here (next to those conditions) rather than being re-derived by the host
  // from props it would have to keep in sync. All read reactive state, so
  // callers may use them inside $derived — same contract as MicButton.available().

  /** The issue-filter popover is mounted, so `openFilter()` will open it. */
  export function filterReady() {
    return allowIssues && tab === "issues" && issues.length > 0;
  }

  /** The tab switch can flip — `toggleTab()` no-ops without the Issues tab. */
  export function tabsReady() {
    return allowIssues;
  }

  /** At least one focusable issue row exists, so `focusList()` lands somewhere.
   *  Keys off `firstPickable`, not `issues.length`: a list of nothing but epic
   *  parents renders rows that are plain <div>s and cannot take focus. */
  export function listReady() {
    return allowIssues && tab === "issues" && firstPickable !== undefined;
  }

  /** The pickable rows, in visual order. Epic-parent rows are <div>s and the
   *  "N more" expander is outside .ps-rows, so both fall out naturally. */
  function rows(): HTMLElement[] {
    return Array.from(
      bodyEl?.querySelectorAll<HTMLElement>(".issue-list-row.is-interactive") ?? [],
    );
  }

  /** ↑↓ walk the list; Enter is the button's own default and needs no handler.
   *  Wrapping at both ends matches the inline # menu's cycleIndex behaviour, so
   *  the two issue lists in this dialog navigate identically. */
  function onListKeydown(e: KeyboardEvent) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = rows();
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const dir = e.key === "ArrowDown" ? 1 : -1;
    // Focus outside the list (e.g. the filter chip): ↓ enters at the top,
    // ↑ at the bottom.
    const next =
      at === -1 ? (dir === 1 ? 0 : items.length - 1) : (at + dir + items.length) % items.length;
    e.preventDefault();
    e.stopPropagation();
    items[next]?.focus();
  }

  // Issues render from the SHARED loader (NewTask's IssueData) — this panel and the
  // inline # search observe the same single fetch per repo selection.
  // svelte-ignore state_referenced_locally
  let tab = $state<"issues" | "commands">(allowIssues ? "issues" : "commands");
  let commands = $state<SlashCommand[]>([]);
  const issues = $derived(issueData.issues);
  const slug = $derived(issueData.slug);
  const viewer = $derived(issueData.viewer);
  const loadError = $derived(issueData.loadError);
  const lightweight = $derived(issueData.lightweight);
  const entire = $derived(issueData.entire);
  let commandsLoading = $state(false);
  // Collapsed by default: the first 3 rows + a "N more" expander (mock's bounded panel).
  let expanded = $state(false);
  // The server-side default issue filter (#3019), shared with Up Next + the Backlog; the
  // defaults until it loads. Scope → forks → hidden labels, then the hide toggles; each stage
  // is kept so an empty list can be attributed to the filter that caused it. Scope fails open
  // when the viewer is unknown.
  const issueFilter = $derived(issueFilterSettings.effective);
  const filterCtx = $derived({
    viewer,
    isFork: repos.isFork(repoPath),
    override: repos.repoOverride(issueFilter.repoOverrides, repoPath),
  });
  onMount(() => void issueFilterSettings.ensureLoaded());
  // Repo-scoped author + label filters (shared UI recipe with IssuesPanel). Selection is
  // local, reset on repo change and pruned on refresh (see the effects below); options are
  // derived from the RAW `issues` list so picking one value doesn't drop the others.
  let selectedAuthor = $state<string | null>(null);
  const selectedLabels = new SvelteSet<string>();
  let availableAuthors = $derived(distinctAuthors(issues));
  let availableLabels = $derived(
    distinctLabels(issues, { excludeBlocked: issueFilter.hideBlocked }),
  );
  let labelColorsMap = $derived(labelColorMap(issues));
  let defaultStages = $derived(applyDefaultFilter(issues, filterCtx, issueFilter));
  let assigneeFiltered = $derived(defaultStages.afterLabels);
  let activeFiltered = $derived(hideActive(assigneeFiltered, issueFilter.hideActive));
  // Toggle-filtered set (default filter → active → sub-issue), BEFORE the author/label filters.
  // allHiddenBySubIssues keys off this intermediate so its attribution isn't stolen by an
  // author/label miss downstream.
  let subFiltered = $derived(
    hideSubIssues(
      activeFiltered,
      issueFilter.hideSubIssues && epicsLoaded,
      nativeSubIssues,
      epicParents,
    ),
  );
  // "Hide blocked" filter, applied AFTER the sub-issue filter and BEFORE the author/label
  // filters (mirrors IssuesPanel; see hideBlockedIssues in issues-panel.ts).
  let blockedFiltered = $derived(hideBlockedIssues(subFiltered, issueFilter.hideBlocked));
  let visibleIssues = $derived(
    filterByLabels(filterByAuthor(blockedFiltered, selectedAuthor), selectedLabels),
  );
  let defaultEmptiedBy = $derived(
    defaultFilterEmptiedBy(issues.length, defaultStages, filterCtx, issueFilter),
  );
  // The active filter emptied the remainder the assignee filter left behind.
  let allHiddenByActive = $derived(
    defaultEmptiedBy == null &&
      assigneeFiltered.length > 0 &&
      activeFiltered.length === 0 &&
      issueFilter.hideActive,
  );
  let allHiddenBySubIssues = $derived(
    defaultEmptiedBy == null &&
      !allHiddenByActive &&
      activeFiltered.length > 0 &&
      subFiltered.length === 0 &&
      issueFilter.hideSubIssues &&
      epicsLoaded,
  );
  // The blocked filter emptied the remainder the sub-issue filter left behind.
  let allHiddenByBlocked = $derived(
    defaultEmptiedBy == null &&
      !allHiddenByActive &&
      !allHiddenBySubIssues &&
      subFiltered.length > 0 &&
      blockedFiltered.length === 0 &&
      issueFilter.hideBlocked,
  );
  let filter = $state("");
  let filterInput = $state<HTMLInputElement>();

  // Repo-scoped author/label selection + the row expansion reset on repo change (their
  // option sets are repo-specific). Keyed on repoPath, so switching tabs never clears
  // an active filter.
  $effect(() => {
    void repoPath;
    untrack(() => {
      selectedAuthor = null;
      selectedLabels.clear();
      expanded = false;
    });
  });

  // Commands are still fetched here (repo + provider scoped); issues come from the loader.
  $effect(() => {
    const rp = repoPath;
    const provider = agentProvider;
    const t = tab;
    if (!rp || t !== "commands") return;
    commandsLoading = true;
    getCommands(rp, { provider })
      .then((r) => {
        if (rp !== repoPath || provider !== agentProvider || t !== tab) return;
        commands = r.commands;
        commandsLoading = false;
      })
      .catch(() => {
        if (rp !== repoPath || provider !== agentProvider || t !== tab) return;
        commands = [];
        commandsLoading = false;
      });
  });

  // Case-insensitive typeahead over name + description (the list spans every
  // installed skill/command, so narrowing is the primary way to find one).
  const filteredCommands = $derived.by(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (c) => c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q),
    );
  });

  // Land the caret in the filter as soon as the Commands tab is ready, so the
  // user can just start typing to narrow. Deps are tab/loading only — typing in
  // the filter doesn't re-run this, so it never steals focus mid-search.
  $effect(() => {
    if (tab === "commands" && !commandsLoading) filterInput?.focus();
  });

  // Prune any selected author/label a refresh removed from the current set (mirrors
  // IssuesPanel), so an absent-but-selected value can't keep filtering while its picker
  // entry is gone. Keyed on the option sets (which depend on `issues`, not the selection).
  $effect(() => {
    const authors = availableAuthors;
    const labels = availableLabels;
    untrack(() => {
      if (selectedAuthor != null && !authors.includes(selectedAuthor)) selectedAuthor = null;
      for (const label of [...selectedLabels]) {
        if (!labels.includes(label)) selectedLabels.delete(label);
      }
    });
  });

  /** Author filter: null clears it (radio "All authors"). */
  function pickAuthor(author: string | null) {
    selectedAuthor = author;
  }

  /** Label filter: toggle a label in/out of the AND-set. */
  function toggleLabel(label: string) {
    if (selectedLabels.has(label)) selectedLabels.delete(label);
    else selectedLabels.add(label);
  }

  const COLLAPSED_ROWS = 3;
  const shownIssues = $derived(
    !compactIssues || expanded ? visibleIssues : visibleIssues.slice(0, COLLAPSED_ROWS),
  );
  /** Issue number of the topmost pickable row — the ↑↓ keycap's anchor. Derived
   *  rather than "index 0" because epic-parent rows are interleaved and not
   *  pickable, so the first RENDERED row is often not the first focusable one. */
  const firstPickable = $derived(shownIssues.find((i) => !epicParents.has(i.number))?.number);

  const moreCount = $derived(Math.max(0, visibleIssues.length - COLLAPSED_ROWS));

  function providerBadge(cmd: SlashCommand): string {
    const providers = commandProviders(cmd);
    if (providers.length > 1) return m.provider_badge_both();
    return providers[0] === "codex" ? m.provider_badge_codex() : m.provider_badge_claude();
  }

  function marker(cmd: SlashCommand): string {
    const provider = commandInvocationProvider(cmd, agentProvider);
    if (!commandInsertable(cmd, provider)) return "@";
    return provider === "claude" ? "/" : "$";
  }

  function commandRowClass(cmd: SlashCommand): string {
    const provider = commandInvocationProvider(cmd, agentProvider);
    return commandInsertable(cmd, provider) ? "row" : "row disabled";
  }

  function pickCommand(cmd: SlashCommand) {
    const provider = commandInvocationProvider(cmd, agentProvider);
    if (!commandInsertable(cmd, provider)) return;
    if (onpickcommand) onpickcommand(cmd);
    else onpick(commandInvocation(cmd, provider) + " ");
  }
</script>

<div class="ps-wrap">
  <div class="ps-head">
    <span class="seed-label">{m.promptsources_title()}</span>
    {#if allowIssues && slug !== null && !loadError}
      <span class="open-count">{m.promptsources_open_count({ count: issues.length })}</span>
    {/if}
    {#if allowIssues && tab === "issues" && issues.length > 0}
      <IssueFilterPopover
        bind:this={filterPopover}
        keycap={filterKeycap}
        shortcut={filterShortcut}
        showMine={viewer != null}
        isFork={filterCtx.isFork}
        authors={availableAuthors}
        labels={availableLabels}
        labelColors={labelColorsMap}
        {selectedAuthor}
        selectedLabels={[...selectedLabels]}
        onauthor={pickAuthor}
        ontogglelabel={toggleLabel}
      />
    {/if}
    <div class="tabs">
      {#if allowIssues}
        <button
          class={["tab", { active: tab === "issues" }]}
          type="button"
          aria-keyshortcuts={tabShortcut}
          onclick={() => (tab = "issues")}
        >
          {m.promptsources_issues_tab()}
        </button>
      {/if}
      <button
        class={["tab", { active: tab === "commands" }]}
        type="button"
        aria-keyshortcuts={tabShortcut}
        onclick={() => (tab = "commands")}
      >
        {m.promptsources_commands_tab()}
      </button>
      {#if tabsKeycap}{@render tabsKeycap()}{/if}
    </div>
  </div>

  <div class="ps-body" bind:this={bodyEl}>
    {#if tab === "commands" && commandsLoading}
      <div class="muted">{m.common_loading()}</div>
    {:else if tab === "commands"}
      <div class="ps-filter-bar">
        <input
          class="cmd-filter"
          type="text"
          bind:this={filterInput}
          bind:value={filter}
          placeholder={m.promptsources_commands_filter()}
          aria-label={m.promptsources_commands_filter()}
        />
      </div>
      {#if filteredCommands.length === 0}
        <div class="muted">{m.promptsources_no_commands()}</div>
      {:else}
        {#each filteredCommands as c (c.id ?? c.scope + ":" + c.name)}
          <button
            class={commandRowClass(c)}
            type="button"
            disabled={!commandInsertable(c, commandInvocationProvider(c, agentProvider))}
            onclick={() => pickCommand(c)}
          >
            <span class="row-marker">{marker(c)}</span>
            <span class="cmd-name">{c.name}</span>
            <!-- Same one-line clamp as the slash menu, same escape hatch: hover reveals
                 the full description. Click propagation must survive — the pick handler
                 sits on the enclosing button. -->
            <span
              class="row-text cmd-desc"
              {@attach fromAction(statusTip, () => ({
                text: c.description,
                still: true,
                wide: true,
                stopClickPropagation: false,
              }))}
            >
              {c.description}
            </span>
            <span class="chip">{providerBadge(c)}</span>
            {#if c.scope === "user"}<span class="chip">user</span>{/if}
          </button>
        {/each}
      {/if}
    {:else if allowIssues}
      <!-- Issues path: only reachable when allowIssues (the tab is absent otherwise). -->
      {#if issueData.loading}
        <div class="muted">{m.common_loading()}</div>
      {:else if loadError}
        <!-- The failure is often transient (one exhausted gh budget), so offer the retry
             right here rather than telling the operator to wait and close the modal. -->
        <div class="muted">
          {m.common_issues_load_failed()}
          <button type="button" class="retry-link" onclick={() => issueData.load(repoPath)}>
            {m.common_retry()}
          </button>
          <!-- Which gh transport gave up, and why — so a retry isn't a blind coin flip
               between waiting for a budget and fixing a login. -->
          <IssueLoadAttempts attempts={issueData.attempts} still />
        </div>
      {:else if lightweight}
        <!-- MUST precede the slug===null branch: LocalForge reports a null slug too, so
             that branch would otherwise swallow the deliberate lightweight state and
             blame a missing GitHub upstream the operator never configured away. -->
        <div class="muted">{m.common_issues_lightweight()}</div>
      {:else if entire}
        <div class="muted">{m.common_issues_entire()}</div>
      {:else if slug === null}
        <div class="muted">{m.promptsources_no_github()}</div>
      {:else if issues.length === 0}
        <div class="muted">{m.common_no_open_issues()}</div>
      {:else}
        {#if defaultEmptiedBy}
          <div class="muted">{defaultFilterEmptyMessage(defaultEmptiedBy, issueFilter.scope)}</div>
        {:else if allHiddenByActive}
          <div class="muted">{m.issues_filter_all_in_progress()}</div>
        {:else if allHiddenBySubIssues}
          <div class="muted">{m.issues_filter_all_sub_issues()}</div>
        {:else if allHiddenByBlocked}
          <div class="muted">{m.issues_filter_all_blocked()}</div>
        {:else if visibleIssues.length === 0}
          <!-- Author/label filters emptied the list (no text search on this tab). -->
          <div class="muted">{m.issues_filter_no_match()}</div>
        {/if}
        {#each shownIssues as i (i.number)}
          {#if epicParents.has(i.number)}
            <!-- Epic-parent tracking issue: not pickable as a manual task (it would
                 collide with the Epic Runner). Shown disabled with an EPIC tag + hint;
                 epics launch via the epic panel's Start control. -->
            <div
              class="issue-list-row issue-source-row row-epic"
              aria-disabled="true"
              title={m.promptsources_epic_hint()}
              {@attach fromAction(issueMenuTrigger, () => ({
                onopen: (x, y, node) => openMenu(i, false, x, y, node),
              }))}
            >
              <span class="issue-list-number">#{i.number}</span>
              <span class="issue-list-title">{i.title}</span>
              {@render issueAuthor(i.author)}
              <span class="source-epic-tag">{m.promptsources_epic_tag()}</span>
              <IssueLabelChips labels={i.labels} labelColors={i.labelColors} />
            </div>
          {:else}
            <button
              class="issue-list-row is-interactive issue-source-row"
              type="button"
              onclick={() => onpickissue(i)}
              onkeydown={onListKeydown}
              aria-keyshortcuts={rowShortcut}
              {@attach fromAction(issueMenuTrigger, () => ({
                onopen: (x, y, node) => openMenu(i, onpicksteer != null, x, y, node),
              }))}
            >
              <span class="issue-list-number">#{i.number}</span>
              <span class="issue-list-title">{i.title}</span>
              {@render issueAuthor(i.author)}
              <IssueLabelChips labels={i.labels} labelColors={i.labelColors} />
              {#if rowKeycap && i.number === firstPickable}{@render rowKeycap()}{/if}
            </button>
          {/if}
        {/each}
        {#if compactIssues && (moreCount > 0 || expanded)}
          <button class="more-row" type="button" onclick={() => (expanded = !expanded)}>
            {expanded
              ? m.promptsources_collapse_row()
              : m.promptsources_more_row({ count: moreCount })}
          </button>
        {/if}
      {/if}
    {/if}
  </div>
</div>

<IssueMenuLayer
  {menu}
  {details}
  steers={issueActions}
  onopenissue={openIssue}
  onshowdetails={showDetails}
  onsteer={pickSteer}
  onclosemenu={closeMenu}
  onclosedetails={closeDetails}
/>

{#snippet issueAuthor(login: string | undefined)}
  {#if login}
    <span class="issue-list-author">{m.issuerow_author_by({ login })}</span>
  {/if}
{/snippet}

<style>
  .ps-wrap {
    border: 1px solid var(--color-line);
    border-radius: 2px;
    background: var(--color-inset);
    margin-top: 4px;
  }

  .ps-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px 4px;
    /* Breathing room below the header divider lives here — OUTSIDE the scroll
       area — not as .ps-body top padding (which would let a scrolled row bleed
       above the sticky filter bar). */
    margin-bottom: 4px;
    border-bottom: 1px solid var(--color-line);
  }

  .seed-label {
    font-size: var(--fs-micro);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-faint);
    flex-shrink: 0;
  }

  .tabs {
    display: flex;
    gap: 2px;
    margin-left: auto;
  }

  .tab {
    background: transparent;
    border: 1px solid transparent;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    letter-spacing: 0.1em;
    text-transform: uppercase;
    padding: 2px 8px;
    border-radius: 2px;
    cursor: pointer;
  }

  .tab:hover {
    color: var(--color-ink);
  }

  .tab.active {
    color: var(--color-amber);
    border-color: var(--color-amber);
  }

  .ps-body {
    max-height: 180px;
    overflow-y: auto;
    /* No top padding: it sits inside the scroll area and constrains the sticky
       filter bar to pin below it, leaving a band where a scrolled row bleeds
       above the bar. The top gap lives on .ps-head instead. */
    padding: 0 2px 4px;
    display: flex;
    flex-direction: column;
  }

  .ps-body::-webkit-scrollbar {
    width: 3px;
  }
  .ps-body::-webkit-scrollbar-track {
    background: transparent;
  }
  .ps-body::-webkit-scrollbar-thumb {
    background: var(--color-faint);
    border-radius: 2px;
  }

  /* The redesign is motion-free: hover/state changes on this panel are instant,
     overriding the global .issue-list-row.is-interactive transition. */
  .ps-body :global(.issue-source-row) {
    transition: none;
  }

  .muted {
    font-size: var(--fs-meta);
    color: var(--color-faint);
    padding: 6px 10px;
  }

  /* Text-link recipe (same as PrsPanel's toolbar link): a transparent button so it
     stays keyboard-reachable and announces as an action, styled as inline text. */
  .retry-link {
    background: transparent;
    border: 0;
    padding: 0;
    color: var(--color-amber);
    cursor: pointer;
    font-size: var(--fs-meta);
    text-decoration: underline;
  }

  .row {
    display: flex;
    align-items: baseline;
    gap: 6px;
    background: transparent;
    border: none;
    color: var(--color-ink);
    font-size: var(--fs-base);
    text-align: left;
    padding: 4px 10px;
    cursor: pointer;
    border-radius: 2px;
    width: 100%;
  }

  .row:hover {
    background: var(--color-panel);
    color: var(--color-ink-bright);
  }

  .row.disabled {
    color: var(--color-faint);
    cursor: default;
  }

  .row.disabled:hover {
    background: transparent;
    color: var(--color-faint);
  }

  .row-marker {
    font-family: var(--font-mono);
    color: var(--color-faint);
    flex-shrink: 0;
    font-size: var(--fs-micro);
  }

  /* Epic-parent rows are listed but not selectable. Their amber EPIC badge is
     the state signal; the row itself stays quiet and has no hover affordance. */
  .row-epic {
    cursor: default;
  }

  .row-epic .issue-list-number,
  .row-epic .issue-list-title {
    color: var(--color-faint);
  }

  .source-epic-tag {
    flex: none;
    padding: 0 4px;
    border: 1px solid var(--status-running);
    border-radius: 2px;
    background: color-mix(in srgb, var(--status-running) 14%, transparent);
    color: var(--status-running);
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  /* Search input fills the sticky .ps-filter-bar wrapper (which provides the
     sticky behaviour + full-width opaque coverage + 12px inset). */
  .cmd-filter {
    flex: 1;
    min-width: 0;
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    color: var(--color-ink-bright);
    font-size: var(--fs-meta);
    padding: 4px 8px;
    border-radius: 2px;
  }

  .cmd-filter:focus {
    outline: none;
    border-color: var(--color-line-bright);
  }

  /* Sticky bar pinned above the scrolling rows — hosts the IssueFilterPopover
     "Filters" trigger (Issues tab) and the search input (Commands tab). It reaches
     the full scroll width via the flex-column .ps-body's `align-items: stretch` (no
     explicit width here) — KEEP it a direct flex child of .ps-body, or scrolled
     rows bleed past its sides. The 0 10px padding (+ .ps-body's 2px) insets the
     trigger/input to 12px, matching the rows' text. */
  .ps-filter-bar {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    margin: 0 0 4px;
    padding: 0 10px;
    background: var(--color-inset);
  }

  .cmd-name {
    font-family: var(--font-mono);
    color: var(--color-ink-bright);
    flex-shrink: 0;
  }

  .cmd-desc {
    color: var(--color-faint);
  }

  .row-text {
    flex: 1;
    /* Keep To-Do and command descriptions readable beside their fixed markers. */
    min-width: 6rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .open-count {
    flex-shrink: 0;
    font-size: var(--fs-micro);
    color: var(--color-faint);
    font-variant-numeric: tabular-nums;
  }

  .more-row {
    background: transparent;
    border: none;
    text-align: left;
    padding: 3px 10px 1px;
    font-size: var(--fs-micro);
    color: var(--color-faint);
    cursor: pointer;
  }
  .more-row:hover {
    color: var(--color-ink);
  }

  .chip {
    /* Commands-tab scope marker (for example "user"). Issue labels use the
       shared IssueLabelChips component instead. */
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-slate);
    border: 1px solid var(--color-faint);
    border-radius: 2px;
    padding: 0 4px;
    max-width: 14ch;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
