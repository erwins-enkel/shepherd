<script lang="ts">
  import { firstSafeHttpUrl } from "#lib/url.js";
  import type {
    DrainRunSummary,
    DrainStatus,
    Epic,
    EpicSummary,
    GitState,
    Issue,
    Session,
    Steer,
  } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { relativeTimeAgo } from "#lib/format.js";
  import { dataSlot } from "#lib/data-slot.js";
  import { getLocale } from "#lib/i18n.js";
  import { clock } from "#lib/now.svelte.js";
  import {
    chipFor,
    epicRole,
    queuePosition,
    runOrder,
    slotHeldBy,
    stateLabel,
    waitingForSlot,
  } from "../epic-panel";
  import {
    ACTIVE_LABEL,
    activate,
    epicRunLayout,
    lastChange,
    stripEpicPrefix,
    type IssueListRow,
  } from "../issues-panel";
  import IssueMenuLayer from "../IssueMenuLayer.svelte";
  import MachineBadge from "../MachineBadge.svelte";
  import { childJumpSession } from "../epic-child";
  import SessionJumpChip from "./SessionJumpChip.svelte";
  import { issueMenuTrigger } from "../issue-menu-trigger";
  import EpicHeaderRow from "./EpicHeaderRow.svelte";

  // The backlog list's rows (#2617), rendered from IssuesPanel's flat row model: epic headers,
  // an expanded epic's child rows, then the "Einzelne Issues" section. Rows are listbox
  // options — the list container (IssuesPanel) owns focus + ↑/↓ via aria-activedescendant, so
  // no row is a tab stop. Single rows keep the right-click / long-press issue menu; an epic
  // header hands its right-click / long-press to the host's epic menu (onepicmenu), a child row
  // to its child menu (onchildmenu).
  let {
    rows,
    selectedKey,
    epicSummaries,
    epicFor,
    issueActions,
    runSummary = null,
    drain = null,
    mobile = false,
    running = undefined,
    oninject = undefined,
    onask = undefined,
    onopensession = undefined,
    sessionInfo = undefined,
    issueSession = undefined,
    onopenautomation = undefined,
    onepicmenu = undefined,
    onchildmenu = undefined,
    onselect,
    ontoggle,
  }: {
    rows: IssueListRow[];
    selectedKey: string | null;
    epicSummaries: Map<number, EpicSummary>;
    epicFor: (n: number) => Epic | undefined;
    issueActions: Steer[];
    /** The repo's run picture (#2620): epic roles and the child holding a slot. */
    runSummary?: DrainRunSummary | null;
    /** The repo's drain — an epic row shows a sandbox, CLI or host halt (#3455) or another hold
     *  with its action (#3457) from it. */
    drain?: DrainStatus | null;
    /** Phone layout: a halt's fix opens as a bottom sheet. */
    mobile?: boolean;
    /** Whether a single issue is being worked (a live session or the claim label). */
    running?: (issue: Issue) => boolean;
    oninject?: (issue: Issue, steer: Steer) => void;
    /** A single row's menu "Ask the assistant"; `hasSession` picks the running question. */
    onask?: (issue: Issue, hasSession: boolean) => void;
    /** An epic row's hold opens the stuck session (#3457); a running child's task ID opens its
     *  session. */
    onopensession?: (sessionId: string) => void;
    /** A child's session (local or mirrored) by ID — names its task ID in the row. */
    sessionInfo?: (id: string) => { session: Session; git?: GitState } | null;
    /** The live session working a single issue — the menu's running state and Open session. */
    issueSession?: (issue: number) => Session | null;
    /** An epic row's bootstrap hold opens the Automation tab (#3457). */
    onopenautomation?: () => void;
    /** Right-click / long-press on an epic header: open its menu (#3890), the row as opener. */
    onepicmenu?: (issue: Issue, x: number, y: number, node: HTMLElement) => void;
    /** Right-click / long-press on an epic child: open its menu (#3891), the row as opener. */
    onchildmenu?: (parent: number, child: number, x: number, y: number, node: HTMLElement) => void;
    onselect: (key: string) => void;
    ontoggle: (n: number) => void;
  } = $props();

  /** Meta-line separator — rendered via a variable so its spaces survive Svelte's whitespace
   *  trimming at block and element edges. */
  const SEP = " · ";
  /** Between label chips: invisible in their flex row, but keeps "docs bug" apart for screen
   *  readers and copied text. A variable for the same whitespace-trimming reason as SEP. */
  const GAP = " ";
  /** Label chips a single row shows before folding the rest into "+N". */
  const MAX_CHIPS = 2;
  // The labels the meta line names, except the drain's claim label — a running issue says so
  // with its own "läuft" segment.
  const metaLabels = (issue: Issue) => (issue.labels ?? []).filter((l) => l !== ACTIVE_LABEL);
  // Spelled-out age of the last change ("vor 44 Tagen"), in the UI's locale.
  const metaAge = (issue: Issue) => relativeTimeAgo(lastChange(issue), clock.current, getLocale());

  const firstSingle = $derived(rows.find((r) => r.kind === "single")?.key ?? null);
  // "Einzelne Issues" only separates singles from epics — without an epic it labels nothing.
  const hasEpics = $derived(rows.some((r) => r.kind === "epic"));
  // The repo's run, set apart above the other epics: headings and a rail (IssuesPanel sorts it
  // first with the same runOrder).
  const layout = $derived(epicRunLayout(rows, runOrder(runSummary), runSummary?.queued ?? []));

  type MenuState = { issue: Issue; x: number; y: number; opener: HTMLElement; canSteer: boolean };
  type DetailsState = { issue: Issue; x: number; y: number; opener: HTMLElement };
  let menu = $state<MenuState | null>(null);
  let details = $state<DetailsState | null>(null);
  // The open menu's live session, looked up from the store while the menu is open (never
  // snapshotted): a session that ends meanwhile drops "Open session" and the running state.
  const menuSession = $derived(menu ? (issueSession?.(menu.issue.number) ?? null) : null);

  function openMenu(issue: Issue, x: number, y: number, node: HTMLElement) {
    menu = { issue, x, y, opener: node, canSteer: oninject != null };
  }
  function showDetails() {
    const d = menu;
    menu = null;
    if (d) details = { issue: d.issue, x: d.x, y: d.y, opener: d.opener };
  }
  function openIssue() {
    const d = menu;
    menu = null;
    const url = firstSafeHttpUrl(d?.issue.url);
    if (url) window.open(url, "_blank", "noopener");
  }
  function pickSteer(steer: Steer) {
    const d = menu;
    menu = null;
    if (d) oninject?.(d.issue, steer);
  }
  // Both re-read the session at selection time, in case it ended since the menu last rendered.
  function askAssistant() {
    const d = menu;
    menu = null;
    if (d) onask?.(d.issue, issueSession?.(d.issue.number) != null);
  }
  function openSession() {
    const d = menu;
    menu = null;
    const current = d ? issueSession?.(d.issue.number) : null;
    if (current) onopensession?.(current.id);
  }
</script>

{#each rows as row (row.key)}
  {@const rail = layout.rails.get(row.key)}
  {#if row.key === layout.runHead}
    <div class="section-heading run-heading" role="presentation">
      <span class="run-title">{m.issuespanel_epics_run_heading()}</span>
      <span class="run-hint">{m.issuespanel_epics_run_hint()}</span>
    </div>
  {/if}
  {#if row.key === layout.restHead}
    <div class="section-heading" role="presentation">
      {m.issuespanel_epics_rest_heading()}{SEP}<span class="heading-count">{layout.restCount}</span>
    </div>
  {/if}
  {#if rail}
    <!-- The run's rail (decor): a node per epic — ▶ leads, its place when queued, a ring while
         it winds down — and a dashed line on to the next run epic. -->
    <div class="rail-row" role="presentation">
      <span
        class="rail"
        class:from={rail.from}
        class:to={rail.to}
        class:bare={!rail.node}
        aria-hidden="true"
      >
        {#if rail.node && row.kind === "epic"}
          {@const pos = queuePosition(runSummary, row.issue.number)}
          {#if epicRole(runSummary, row.issue.number) === "leading"}
            <span class="node node-lead">
              <svg width="8" height="8" viewBox="0 0 8 8">
                <path d="M2 1.2v5.6L6.6 4z" fill="currentColor" />
              </svg>
            </span>
          {:else if pos != null}
            <span class="node node-queued">{pos}</span>
          {:else}
            <span class="node node-winding"></span>
          {/if}
        {/if}
      </span>
      <div class="rail-body" role="presentation">{@render rowView(row)}</div>
    </div>
  {:else}
    {@render rowView(row)}
  {/if}
{/each}

{#snippet rowView(row: IssueListRow)}
  {#if row.kind === "epic"}
    <EpicHeaderRow
      issue={row.issue}
      summary={epicSummaries.get(row.issue.number)}
      epic={epicFor(row.issue.number)}
      role={epicRole(runSummary, row.issue.number)}
      position={queuePosition(runSummary, row.issue.number)}
      {drain}
      {mobile}
      {onopensession}
      {onopenautomation}
      onmenu={(x, y, node) => onepicmenu?.(row.issue, x, y, node)}
      expanded={row.expanded}
      selected={row.key === selectedKey}
      optionId={`issue-opt-${row.key}`}
      onselect={() => onselect(row.key)}
      ontoggle={() => ontoggle(row.issue.number)}
    />
  {:else if row.kind === "loading"}
    <div class="child-row loading" role="presentation">{m.common_loading()}</div>
  {:else if row.kind === "child"}
    {@const tone = chipFor(row.child.state).tone}
    {@const slot = slotHeldBy(runSummary, row.child.number)}
    {@const jump = childJumpSession(row.child, sessionInfo)}
    <div
      class="child-row"
      class:selected={row.key === selectedKey}
      id={`issue-opt-${row.key}`}
      role="option"
      aria-selected={row.key === selectedKey}
      tabindex="-1"
      onclick={() => onselect(row.key)}
      onkeydown={(e) => activate(e, () => onselect(row.key))}
      use:issueMenuTrigger={{
        onopen: (x, y, node) => onchildmenu?.(row.parent, row.child.number, x, y, node),
      }}
    >
      <span
        class="dot dot-{tone}"
        role="img"
        aria-label={stateLabel(row.child.state)}
        title={stateLabel(row.child.state)}
      ></span>
      <span class="child-body">
        <span class="child-line">
          <span class="num">#{row.child.number}</span>
          <span class="title">{stripEpicPrefix(row.child.title, row.parent)}</span>
          {#if row.child.elsewhere}<MachineBadge host={row.child.elsewhere.host} />{/if}
          <!-- The task ID jumps into the session. tabindex -1: the list container owns focus;
               the keyboard path is the detail's open button. On a phone a tap opens that detail,
               so the ID stays plain text there rather than a tiny tap target. -->
          {#if jump && onopensession && !mobile}
            {@const id = jump.id}
            <SessionJumpChip session={jump} tabindex={-1} onopen={() => onopensession(id)} />
          {:else if jump}
            <span class="desig">{jump.desig}</span>
          {/if}
        </span>
        {#if slot}
          <span class="status">{m.epic_slot_held({ index: slot.index, max: slot.max })}</span>
        {/if}
      </span>
    </div>
  {:else}
    {@const issue = row.issue}
    {@const labels = metaLabels(issue)}
    {@const shown = labels.slice(0, MAX_CHIPS)}
    {@const rest = labels.slice(MAX_CHIPS)}
    {@const age = metaAge(issue)}
    {@const waiting = waitingForSlot(runSummary, issue.number)}
    {#if row.key === firstSingle && hasEpics}
      <div class="section-heading" role="presentation">{m.issuespanel_singles_heading()}</div>
    {/if}
    <div
      class="issue-row single-row"
      class:selected={row.key === selectedKey}
      id={`issue-opt-${row.key}`}
      role="option"
      aria-selected={row.key === selectedKey}
      tabindex="-1"
      onclick={() => onselect(row.key)}
      onkeydown={(e) => activate(e, () => onselect(row.key))}
      use:issueMenuTrigger={{ onopen: (x, y, node) => openMenu(issue, x, y, node) }}
    >
      <span class="title issue-title">{issue.title}</span>
      <!-- SEP is a variable on purpose: a literal separator loses its spaces at block/element edges. -->
      <span class="meta">
        <span class="meta-num">#{issue.number}</span>{#if running?.(issue)}{SEP}<span
            class="dot dot-running"
            aria-hidden="true"
          ></span>{m.issuelist_running()}{:else if waiting}{SEP}<span class="waiting">
            {m.issuelist_waiting_slot()}
          </span>{/if}{#if shown.length}{SEP}<span class="lchips">
            {#each shown as label, i (label)}{#if i}{GAP}{/if}<span
                class="lchip"
                style:--lc="var(--data-{dataSlot(label)})"
              >
                {label}
              </span>{/each}{#if rest.length}{GAP}<span class="lchip more" title={rest.join(", ")}>
                +{rest.length}
              </span>{/if}
          </span>{/if}{SEP}<span class="age" title={m.issuelist_age_tip({ age })}>{age}</span>
      </span>
    </div>
  {/if}
{/snippet}

<IssueMenuLayer
  {menu}
  {details}
  steers={issueActions}
  session={menuSession}
  onopenissue={openIssue}
  onshowdetails={showDetails}
  onsteer={pickSteer}
  onask={onask ? askAssistant : undefined}
  onopensession={onopensession ? openSession : undefined}
  onclosemenu={() => (menu = null)}
  onclosedetails={() => (details = null)}
/>

<style>
  .child-row,
  .single-row {
    min-width: 0;
    border: 1px solid transparent;
    border-radius: 2px;
    color: var(--color-ink);
    cursor: pointer;
  }
  /* Hover is a bare surface; only the selection carries the bright left edge (#2638), so the
     row under the pointer never reads as the selected one. */
  .child-row:hover,
  .single-row:hover {
    background: var(--color-panel);
  }
  .child-row.selected,
  .single-row.selected {
    background: var(--color-sel);
    box-shadow: inset 2px 0 0 var(--color-ink-bright);
    color: var(--color-ink-bright);
  }
  /* The listbox owns keyboard focus (aria-activedescendant): ring its active row. */
  :global(.issue-options:focus-visible) .child-row.selected,
  :global(.issue-options:focus-visible) .single-row.selected {
    box-shadow:
      inset 2px 0 0 var(--color-ink-bright),
      inset 0 0 0 1px var(--color-amber);
  }

  /* Children hang under their epic header on a leading rail (as in EpicPanel). */
  .child-row {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    margin-left: 12px;
    padding: 3px 8px;
    border-left: 1px solid color-mix(in srgb, var(--status-running) 30%, var(--color-line));
    font-size: var(--fs-meta);
  }
  .child-row.loading {
    color: var(--color-faint);
    cursor: default;
  }

  .dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--color-muted);
  }
  /* Beside the first text line of a child row (which may wrap below it). */
  .child-row > .dot {
    margin-top: 0.45em;
  }
  .dot-done {
    background: var(--status-done);
  }
  .dot-review {
    background: var(--color-blue);
  }
  .dot-running {
    background: var(--status-running);
  }
  .dot-ready {
    background: var(--color-green);
  }
  .dot-muted {
    background: var(--color-faint);
  }

  .num {
    font-family: var(--font-mono);
    flex: none;
    color: var(--color-muted);
    font-size: var(--fs-micro);
  }

  /* Titles wrap in full — the list column is narrow and a cut title can't be told apart from
     its neighbour; long unbroken names (branches, paths) break instead of overflowing. */
  .title {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .child-body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .child-line {
    display: flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
  }
  .child-line .title {
    flex: 1;
  }

  .desig {
    font-family: var(--font-mono);
    color: var(--color-faint);
    font-size: var(--fs-micro);
    white-space: nowrap;
  }

  /* "hält Platz i/m" (#2620) under the title: neutral — the dot beside the number carries the
     state color. */
  .status {
    color: var(--color-faint);
    font-size: var(--fs-micro);
  }

  .section-heading {
    margin-top: 10px;
    padding: 4px 2px;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    letter-spacing: 0.18em;
    text-transform: uppercase;
  }
  .heading-count {
    font-family: var(--font-mono);
    letter-spacing: 0.08em;
  }
  /* Over the run, aligned with its cards (past the rail). */
  .run-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 2px 8px;
    margin-top: 0;
    padding-left: 24px;
  }
  .run-title {
    color: color-mix(in srgb, var(--status-running) 80%, var(--color-ink-bright));
  }
  .run-hint {
    letter-spacing: normal;
    text-transform: none;
  }

  /* The run's rail: a 16px column beside each run row. The node sits by the epic's first title
     line; the dashed line runs from node to node, through an expanded epic's children and across
     the list's 2px row gap. */
  .rail-row {
    display: flex;
    gap: 6px;
    min-width: 0;
  }
  .rail-body {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .rail {
    --node-top: 7px;
    position: relative;
    flex: none;
    width: 16px;
  }
  .rail::before,
  .rail::after {
    content: "";
    display: none;
    position: absolute;
    left: 7px;
    border-left: 1px dashed color-mix(in srgb, var(--status-running) 55%, var(--color-line));
  }
  .rail::before {
    top: 0;
    height: var(--node-top);
  }
  .rail::after {
    top: calc(var(--node-top) + 16px);
    bottom: -2px;
  }
  .rail.from:not(.bare)::before,
  .rail.to::after {
    display: block;
  }
  .rail.bare::after {
    top: 0;
  }
  .node {
    position: absolute;
    top: var(--node-top);
    left: 0;
    display: grid;
    place-items: center;
    box-sizing: border-box;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    line-height: 1;
  }
  .node-lead {
    background: color-mix(in srgb, var(--status-running) 85%, var(--color-ink-bright));
    color: var(--color-bg);
  }
  .node-queued {
    border: 1px solid var(--status-running);
    background: var(--color-inset);
    color: color-mix(in srgb, var(--status-running) 80%, var(--color-ink-bright));
  }
  .node-winding {
    border: 1px solid var(--color-muted);
    background: var(--color-inset);
  }

  .single-row {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 4px 8px;
    font-size: var(--fs-base);
  }
  .meta-num {
    font-family: var(--font-mono);
  }
  /* #4103: a standalone labeled issue queued behind a full slot cap. */
  .waiting {
    color: var(--status-warn);
  }
  .meta {
    color: var(--color-faint);
    font-size: var(--fs-micro);
    overflow-wrap: anywhere;
  }
  /* Running marker in the meta line: the child rows' dot, set inline. */
  .meta .dot {
    display: inline-block;
    margin-right: 5px;
    vertical-align: middle;
  }
  /* Label chips: a categorical `--data-N` tint from a stable hash of the name (never a status
     colour, never the forge's) so a label keeps its hue across rows; "+N" stays neutral. */
  .lchips {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 3px;
    vertical-align: middle;
  }
  .lchip {
    padding: 0 5px;
    border-radius: 2px;
    background: color-mix(in oklch, var(--lc) 15%, transparent);
    color: var(--lc);
    line-height: 1.5;
  }
  .lchip.more {
    --lc: var(--color-muted);
  }

  @media (max-width: 768px), (pointer: coarse) {
    .child-row,
    .single-row {
      min-height: var(--mobile-actionbar-hit);
      justify-content: center;
    }
    /* The epic's first line grows with its 32px chevron (EpicHeaderRow). */
    .rail {
      --node-top: 14px;
    }
  }
</style>
