<script lang="ts">
  import type { Attachment } from "svelte/attachments";
  import { listIssues, getEpics, getEpic, getIssue } from "#lib/api.js";
  import { steers } from "#lib/steers.svelte.js";
  import { repos } from "#lib/repos.svelte.js";
  import { steerAppliesToRepo } from "#lib/steer-scope.js";
  import { steerRepoNamesFor } from "#lib/settings-source.svelte.js";
  import type {
    Issue,
    IssueFetchAttempt,
    Steer,
    EpicSummary,
    Epic,
    DrainStatus,
    GitState,
    Session,
    TaskRunDefaults,
    TaskRunSeed,
  } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import {
    filterIssues,
    applyDefaultFilter,
    epicFlagForOthers,
    defaultFilterEmptiedBy,
    defaultFilterEmptyMessage,
    hideActive,
    hideBlockedIssues,
    sortEpicsFirst,
    filterByAuthor,
    filterByLabels,
    distinctAuthors,
    distinctLabels,
    labelColorMap,
    buildIssueRows,
    blockerRowKey,
    stepSelection,
    resolveSelection,
    childKey,
    epicKey,
    issueRowKey,
    type RevealIssue,
    sortOldestFirst,
    staleSummary,
    labelCounts,
    runningIssues,
    ACTIVE_LABEL,
    activeFilterChips,
    shownOfTotal,
    shortcutHints,
    rowMenuTarget,
    type RowMenuTarget,
  } from "./issues-panel";
  import { childAsIssue, openBlockers } from "./epic-child";
  import { progress, runOrder } from "./epic-panel";
  import { issueFilterSettings } from "#lib/issue-filter-settings.svelte.js";
  import { viewerCache } from "#lib/viewer-cache.svelte.js";
  import { backlogRefresh } from "#lib/backlog-refresh.svelte.js";
  import { issuesOverview } from "#lib/issues-overview.svelte.js";
  import { clock } from "#lib/now.svelte.js";
  import IssueListRows from "./issues-panel/IssueListRows.svelte";
  import IssueRowMenu, { type IssueRowMenuState } from "./issues-panel/IssueRowMenu.svelte";
  import EpicRowMenu, { type EpicRowMenuState } from "./issues-panel/EpicRowMenu.svelte";
  import ChildRowMenu, { type ChildRowMenuState } from "./issues-panel/ChildRowMenu.svelte";
  import IssueDetail from "./issues-panel/IssueDetail.svelte";
  import EpicsListHeading from "./issues-panel/EpicsListHeading.svelte";
  import RepoOverview from "./issues-panel/RepoOverview.svelte";
  import ActiveFilters from "./issues-panel/ActiveFilters.svelte";
  import IssueFilterPopover from "./IssueFilterPopover.svelte";
  import IssueLoadAttempts from "./IssueLoadAttempts.svelte";
  import IssueRateLimitNotice from "./issues-panel/IssueRateLimitNotice.svelte";
  import { isRateLimited } from "./issues-panel/rate-limit-wait";
  import { issueAskQuestion } from "./context-menu/issue-menu";
  import { firstOpenBlocker } from "./context-menu/child-menu";
  import type { CtxAt } from "./context-menu/model";
  import { swipeBack } from "./swipe-back";
  import { SvelteSet, SvelteMap } from "svelte/reactivity";
  import { onMount, tick, untrack } from "svelte";

  // Backlog Issues tab (#2617): an epic-grouped list (left) and a reading detail of the
  // selected entry (right; on mobile a second level with a back button). This component owns
  // the data, filters and selection; IssueListRows / IssueDetail render them.

  let {
    repoPath,
    onnewtask,
    onquick = undefined,
    oninject = undefined,
    onaskassistant = undefined,
    epics = undefined,
    drain = null,
    expandEpic = null,
    revealIssue = null,
    mobile = false,
    taskDefaults = undefined,
    onopensession = undefined,
    onopenautomation = undefined,
    sessionInfo = undefined,
    issueSession = undefined,
    ondraftepic = undefined,
  }: {
    repoPath: string;
    /** Open the New Task dialog for `issue`, seeded with the run settings the operator changed
     *  in the detail's task box (absent fields keep the dialog's own defaults). */
    onnewtask: (issue: Issue, run?: TaskRunSeed) => void;
    /** Quick-launch: spawn a session with the picked issue action's prompt + this
     *  issue, skipping the New Task dialog. Omitted → no action buttons are shown. */
    onquick?: (issue: Issue, action: Steer) => void;
    /** Inject an issue steer into the New Task dialog (pre-seed prompt + attach issue,
     *  no spawn), from the row's right-click / long-press menu. Omitted → no steer items. */
    oninject?: (issue: Issue, steer: Steer) => void;
    /** Ask the assistant (a single row's menu): the host opens it with this question typed in,
     *  not sent. Omitted → no menu item. */
    onaskassistant?: (question: string) => void;
    /** Live epic record from the store, keyed `${repoPath}#${parentIssueNumber}`.
     *  When present, WS-pushed updates refresh open panels without a re-fetch. */
    epics?: Record<string, Epic>;
    /** This repo's live drain status — its runSummary drives the epic roles, the agent-slot
     *  line and the detail's run area (#2620). Null when disabled / unknown. */
    drain?: DrainStatus | null;
    /** When set (e.g. from an EPIC badge click), select + expand that epic and scroll it
     *  into view — used to land the user on a specific epic in the backlog. */
    expandEpic?: number | null;
    /** A session menu's "Go to #N" (#3892): select that issue's row — in its epic, expanded, when
     *  it is a child — and scroll it into view. An issue or epic parent the open list lacks (a
     *  closed one) is fetched and shown for this visit; a fetched epic stays read-only. */
    revealIssue?: RevealIssue | null;
    /** Phone layout: list only; a selection opens the detail as a second level. */
    mobile?: boolean;
    /** Global run defaults the task box pre-fills CLI / model / effort from. */
    taskDefaults?: TaskRunDefaults;
    /** Open a slot holder's session (the epic run area's "Open session", #2620). */
    onopensession?: (sessionId: string) => void;
    /** Show the repo's Automation tab, where the agent-slot cap (maxAuto) lives. */
    onopenautomation?: () => void;
    /** A session and its PR state from the store, by id — an epic child's session view. */
    sessionInfo?: (id: string) => { session: Session; git?: GitState } | null;
    /** The live session working an issue of a repo — the overview's "Running now" (#2638). */
    issueSession?: (repoPath: string, issue: number) => Session | null;
    /** Open the New Task composer set to draft an epic for this repo (overview, #2638). */
    ondraftepic?: () => void;
  } = $props();

  // Issue-scoped steers render as one quick-launch button each on every row.
  // Also gated to steers bound to this panel's repo (or universal ones).
  const issueActions = $derived(
    steers.list.filter((s) => s.onIssues && steerAppliesToRepo(s, steerRepoNamesFor(repoPath))),
  );

  let issues = $state<Issue[]>([]);
  let slug = $state<string | null>(null);
  let viewer = $state<string | null>(null);
  let loading = $state(true);
  // True when the forge listing failed (rate-limited gh, network, un-authed CLI):
  // the empty issues[] is a fetch failure, not a genuine zero. Mirrors
  // PromptSources — distinguishes "couldn't load" from "no open issues".
  let loadError = $state(false);
  /** The gh transports that ran and failed behind `loadError` (GitHub repos only).
   *  Set wherever loadError is, so a stale trail can never outlive its failure. */
  let loadAttempts = $state<IssueFetchAttempt[]>([]);
  // True when the repo runs in lightweight (local-only) mode — the empty issues[] and
  // null slug are deliberate. Mirrors PromptSources: without it the panel blames a
  // missing git host for a mode the operator switched on in Shepherd.
  let lightweight = $state(false);
  // A repo on Entire (#4758): no issues Shepherd reads, by design.
  let entire = $state(false);
  let filter = $state("");
  // Repo-scoped author + label filters. Selection is local (not the server-side default
  // filter) because the option sets are repo-specific; reset on repo change and pruned on
  // refresh (see the reconcile effect below). Options are derived from the RAW `issues`
  // list so picking one value doesn't drop the others from the picker.
  let selectedAuthor = $state<string | null>(null);
  const selectedLabels = new SvelteSet<string>();
  // The operator's server-side default issue filter (#3019), shared with Up Next + New Task;
  // the defaults until it loads. A change anywhere arrives over the settings:issue-filter push.
  const issueFilter = $derived(issueFilterSettings.effective);
  const filterCtx = $derived({
    viewer,
    isFork: repos.isFork(repoPath),
    override: repos.repoOverride(issueFilter.repoOverrides, repoPath),
  });
  onMount(() => void issueFilterSettings.ensureLoaded());
  // "Oldest first" from the repo overview (#2638): least recently changed first.
  let oldestFirst = $state(false);
  let availableAuthors = $derived(distinctAuthors(issues));
  let availableLabels = $derived(
    distinctLabels(issues, { excludeBlocked: issueFilter.hideBlocked }),
  );
  let labelColorsMap = $derived(labelColorMap(issues));
  // Epic summaries for this repo: number → EpicSummary.
  let epicByNumber = $state<Map<number, EpicSummary>>(new Map());
  let nativeSubIssues = $state<Set<number>>(new Set());
  // True once a getEpics attempt for this repo has SETTLED (success or failure), so the
  // epic-first sort is final. Gates the targeted expand-scroll below: scrolling before
  // the sort settles would center the epic at a provisional (un-pinned) position that the
  // re-sort then yanks away, stranding the viewport among unrelated issues. Reset (→false)
  // ONLY on repo change; set (→true) in EVERY getEpics settle (mount + softRefresh, then +
  // catch, inside the rp/ticket guard) so a backlogRefresh bump that supersedes the mount
  // fetch mid-navigation still flips it via the winning fetch — never latched false.
  let epicsSettled = $state(false);
  // Compose the default filter's scope → forks → hidden labels (#3019) → "hide in progress" →
  // blocked → author/label → text filter. Sub-issues aren't filtered here: the row model lists
  // them only inside their epic (buildIssueRows), so they never appear as singles.
  // Scope fails open without a viewer; flagged epics (someone else is working them, #1616) are
  // exempt from the scope rule so their pill stays visible under it.
  let defaultStages = $derived(
    applyDefaultFilter(
      issues,
      filterCtx,
      issueFilter,
      (i) => epicFlagForOthers(epicByNumber.get(i.number)) != null,
    ),
  );
  let assigneeFiltered = $derived(defaultStages.afterLabels);
  let activeFiltered = $derived(hideActive(assigneeFiltered, issueFilter.hideActive));
  // "Go to #N" (#3892): issues the open list lacks, fetched for the reveal (the target, or its
  // closed epic parent), and that parent's number — classified as an epic for this visit only, and
  // read-only (it is closed: starting it would reset its completion). Cleared with the pin.
  let revealed = $state<Issue[]>([]);
  let revealedEpic = $state<number | null>(null);
  let epicParentNums = $derived(
    revealedEpic == null
      ? new Set(epicByNumber.keys())
      : new Set([...epicByNumber.keys(), revealedEpic]),
  );
  // The open list plus what a reveal fetched: what rows and the selection resolve against.
  const listed = $derived(
    revealed.length === 0
      ? issues
      : [...issues, ...revealed.filter((r) => !issues.some((i) => i.number === r.number))],
  );
  // "Hide blocked" filter, applied BEFORE the author/label filters (see hideBlockedIssues).
  let blockedFiltered = $derived(hideBlockedIssues(activeFiltered, issueFilter.hideBlocked));
  // Author + label filters (repo-scoped), applied AFTER the toggle filters and BEFORE the
  // text search. Kept as a named intermediate so the empty-state block can attribute a miss
  // to the structured filters (this being empty) vs. the text search (this non-empty but
  // visibleIssues empty).
  let authorLabelFiltered = $derived(
    filterByLabels(filterByAuthor(blockedFiltered, selectedAuthor), selectedLabels),
  );

  // Prune any selected author/label that a refresh removed from the current issue set.
  // Without this, an absent-but-selected value keeps filtering while its picker entry is
  // gone (the popover only renders present options), stranding the list unclearable. Keyed
  // on the derived option sets (which depend on `issues`, not on the selection), so it can't
  // loop; writes are untracked. A still-present selection that merely drops the author list
  // below the popover's >=2 threshold is handled there (the section stays rendered).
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
  // Epic parents float to the top of the backlog (stable within each group), so
  // epics are the first thing the operator sees — the repo's run ahead of the rest. Applied
  // after text filtering.
  //
  // Force-include the navigated-to epic (expandEpic): an explicit "go to this epic" must
  // always land on it, even when a filter (default filter / hideActive / hideBlocked)
  // would drop its parent row. Deduped — only re-added when it actually fell out of
  // subFiltered — so the {#each} key and the epic-issue-row-<n> DOM id stay unique. Added
  // BEFORE filterIssues so the TEXT search still applies (at navigation time `filter` is
  // "" from the repo-change reset); sortEpicsFirst then pins it to the top once epics settle.
  //
  // A child menu's "Go to #n" (#3891) pins the blocker's epic the same way, past every filter
  // including the text search, so the blocker's row exists to select and scroll to; a session
  // menu's "Go to #N" (#3892) pins the issue's epic or the issue itself. The pin lasts while the
  // selection stays in it (see the effect by jumpToBlocker).
  let pinnedIssue = $state<number | null>(null);
  let visibleIssues = $derived.by(() => {
    const base =
      expandEpic != null && !authorLabelFiltered.some((i) => i.number === expandEpic)
        ? [...issues.filter((i) => i.number === expandEpic), ...authorLabelFiltered]
        : authorLabelFiltered;
    const searched = filterIssues(base, filter);
    const matched =
      pinnedIssue != null && !searched.some((i) => i.number === pinnedIssue)
        ? [...listed.filter((i) => i.number === pinnedIssue), ...searched]
        : searched;
    // The repo's run leads the epics in run order (leader, winding down, queue).
    return sortEpicsFirst(
      oldestFirst ? sortOldestFirst(matched) : matched,
      epicParentNums,
      runOrder(drain?.runSummary),
    );
  });
  // Which default-filter rule hid every open issue — drives a distinct empty state per rule
  // (vs the text no-match state); its copy names the rule to loosen.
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
  // The blocked filter emptied the remainder the active filter left behind.
  let allHiddenByBlocked = $derived(
    defaultEmptiedBy == null &&
      !allHiddenByActive &&
      activeFiltered.length > 0 &&
      blockedFiltered.length === 0 &&
      issueFilter.hideBlocked,
  );
  // Set of expanded epic issue numbers (SvelteSet for fine-grained reactivity).
  const expanded = new SvelteSet<number>();
  let defaultEpicSeeded = $state(false);
  // One-shot fetch cache: issue number → fetched Epic (avoids re-fetching on re-render).
  const fetched = new SvelteMap<number, Epic>();

  // Selected list entry (a row key — see issues-panel.ts) and the run settings the operator
  // changed in its task box. Both reset whenever the selection moves (see select()).
  let selectedKey = $state<string | null>(null);
  let taskRun = $state<TaskRunSeed>({});
  // Phone: a child menu's "Go to #n" keeps its blocker selected but leaves the list up, so the
  // row it scrolled to is what the operator sees; the next pick opens the detail again (select()).
  let keepList = $state(false);

  // Fetch sequence tokens: the soft refresh below runs the SAME requests concurrently
  // with a possibly still-in-flight mount/repo-change fetch for the SAME repo, so the
  // `rp !== repoPath` guard alone can't stop a late-settling older request from
  // clobbering a newer result (or its .catch from stamping loadError over fresh
  // data). Every fetch takes a ticket; only the holder of the latest ticket applies.
  // Plain (non-reactive) counters on purpose — they're guards, not UI state.
  let issuesSeq = 0;
  let epicsSeq = 0;

  $effect(() => {
    const rp = repoPath;
    loading = true;
    loadError = false;
    loadAttempts = [];
    lightweight = false;
    entire = false;
    filter = "";
    selectedAuthor = null;
    selectedLabels.clear();
    oldestFirst = false;
    expanded.clear();
    selectedKey = null;
    taskRun = {};
    pinnedIssue = null;
    revealed = [];
    revealedEpic = null;
    reveal = null;
    revealSeq++;
    keepList = false;
    defaultEpicSeeded = false;
    epicByNumber = new Map();
    nativeSubIssues = new Set();
    epicsSettled = false;
    fetched.clear();
    epicFetchSeq.clear();
    epicFetchPending.clear();
    const issuesTicket = ++issuesSeq;
    listIssues(rp)
      .then((r) => {
        if (rp !== repoPath || issuesTicket !== issuesSeq) return;
        slug = r.slug;
        issues = r.issues;
        viewer = r.viewer;
        viewerCache.set(rp, r.viewer);
        loadError = r.error != null;
        loadAttempts = r.attempts ?? [];
        lightweight = r.lightweight === true;
        entire = r.forgeKind === "entire";
        loading = false;
      })
      .catch(() => {
        // Mirror the success path's staleness guard: a rejection from a
        // previously-selected repo (or a superseded request) must not stamp a
        // sticky load-failed banner onto the data now showing.
        if (rp !== repoPath || issuesTicket !== issuesSeq) return;
        loadError = true;
        loadAttempts = [];
        loading = false;
      });
    const epicsTicket = ++epicsSeq;
    getEpics(rp)
      .then((r) => {
        if (rp !== repoPath || epicsTicket !== epicsSeq) return;
        epicByNumber = new Map(r.epics.map((s) => [s.parentIssueNumber, s]));
        nativeSubIssues = new Set(r.subIssues);
        epicsSettled = true;
      })
      .catch(() => {
        // Epics are an enhancement, not blocking — but the sort is now final (empty),
        // so mark settled (guarded like the success path) to release the epic-scroll.
        if (rp !== repoPath || epicsTicket !== epicsSeq) return;
        epicsSettled = true;
      });
  });

  // Soft refresh on the global backlogRefresh nonce (bumped by +page's resync() on
  // tab wake / socket re-open): re-pull issues + epic summaries + expanded epic
  // panels WITHOUT the hard reset above — filter text, expanded rows and the
  // rendered list survive; old data stays on screen until (and unless) fresh data
  // lands. The latch swallows the effect's FIRST execution per mount: the nonce is
  // page-lifetime, so the {#if}-mounted drawer routinely mounts with nonce > 0
  // right after the repoPath effect already fetched — a `nonce === 0` check would
  // double-fetch on every open after the first wake. Plain variable on purpose:
  // it's a latch, not UI state. untrack keys the effect on the nonce alone.
  let lastSeenNonce: number | undefined;
  $effect(() => {
    const n = backlogRefresh.nonce;
    if (lastSeenNonce === undefined || n === lastSeenNonce) {
      lastSeenNonce = n;
      return;
    }
    lastSeenNonce = n;
    untrack(() => softRefresh(repoPath));
  });

  // Manual retry from the load-failed state. Reuses softRefresh (the only re-fetch in
  // this component already guarded against out-of-order settles) and re-arms `loading`
  // so a repeated failure can stamp the banner again — softRefresh only reports a
  // failure while a load is outstanding, and deliberately keeps stale data otherwise.
  function retryIssues() {
    loading = true;
    loadError = false;
    loadAttempts = [];
    softRefresh(repoPath);
  }

  function softRefresh(rp: string) {
    const issuesTicket = ++issuesSeq;
    listIssues(rp)
      .then((r) => {
        if (rp !== repoPath || issuesTicket !== issuesSeq) return;
        // Apply only clean results: on a failed listing (r.error) the old list is
        // more useful than an empty one + failure banner mid-session. But when
        // there IS no old list — the mount fetch lost its ticket to this refresh
        // and was discarded — surface the failure instead of an eternal skeleton.
        if (r.error != null) {
          if (loading) {
            loadError = true;
            loadAttempts = r.attempts ?? [];
            loading = false;
          }
          return;
        }
        slug = r.slug;
        issues = r.issues;
        viewer = r.viewer;
        viewerCache.set(rp, r.viewer);
        loadError = false;
        loadAttempts = [];
        lightweight = r.lightweight === true;
        entire = r.forgeKind === "entire";
        // This result is now the newest state — display it even if the (superseded)
        // mount fetch never settled; otherwise fresh data hides behind the skeleton.
        loading = false;
      })
      .catch(() => {
        if (rp !== repoPath || issuesTicket !== issuesSeq) return;
        if (loading) {
          loadError = true;
          loadAttempts = [];
          loading = false;
        }
      });
    const epicsTicket = ++epicsSeq;
    getEpics(rp)
      .then((r) => {
        if (rp !== repoPath || epicsTicket !== epicsSeq) return;
        epicByNumber = new Map(r.epics.map((s) => [s.parentIssueNumber, s]));
        nativeSubIssues = new Set(r.subIssues);
        // Also flip epicsSettled here (never reset it in softRefresh): if a bump
        // supersedes the still-in-flight mount getEpics during epic-badge navigation,
        // THIS ticket-winning fetch is what releases the epic-scroll.
        epicsSettled = true;
      })
      .catch(() => {
        if (rp !== repoPath || epicsTicket !== epicsSeq) return;
        epicsSettled = true;
      });
    // One-shot epic cache: drop what's no longer on screen, then refresh every
    // WANTED record (expanded rows + the selected epic) the live store doesn't cover
    // (store-backed ones are refreshed by +page's resync re-pull; idle/pruned epics exist
    // only in `fetched`). Iterating the wanted set — not `fetched.keys()` — also re-seeds a
    // record the store PRUNED (completed epic) since it was wanted, which left it in neither.
    for (const num of [...fetched.keys()]) {
      if (!wantsRecord(num)) fetched.delete(num);
    }
    for (const num of recordNums) {
      if (epics?.[`${rp}#${num}`]) continue;
      fetchEpicInto(rp, num);
    }
  }

  // Per-number fetch tickets for the one-shot epic cache — same role as issuesSeq/
  // epicsSeq above. Applied results must ALSO still be expanded: a late settle for a
  // since-collapsed epic would otherwise re-seed `fetched`, and the next expand would
  // serve that stale entry without refetching. Plain Map on purpose (guard, not UI
  // state); cleared on repo change alongside `fetched`.
  // Deliberately plain (non-reactive) on purpose — fetch guards, NOT UI state; a
  // SvelteMap/SvelteSet would make the backfill $effect re-run on its own writes.
  // Ticket VALUES come from one shared monotonic counter (never reset), NOT a
  // per-number restart-from-1: after an A→B→A repo flip the repo-change effect
  // clears this map, and per-number numbering would re-mint the same ticket a
  // still-in-flight fetch from the first visit already holds — letting its stale
  // settle pass the guard and its finally unmark the newer fetch's pending flag.
  let epicFetchTicket = 0;
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const epicFetchSeq = new Map<number, number>();
  // In-flight numbers, so the backfill effect below doesn't re-fire a fetch that is
  // merely still pending (epicFor stays undefined until it settles). The `finally`
  // only clears the flag while it still holds the latest ticket — an older settle
  // must not unmark a newer in-flight fetch.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- same guard rationale
  const epicFetchPending = new Set<number>();
  function fetchEpicInto(rp: string, num: number) {
    const ticket = ++epicFetchTicket;
    epicFetchSeq.set(num, ticket);
    epicFetchPending.add(num);
    getEpic(rp, num)
      .then((e) => {
        if (rp !== repoPath || epicFetchSeq.get(num) !== ticket || !wantsRecord(num)) return;
        // The live store gained a record mid-flight (epic:update seeded it while
        // this fetch ran): our snapshot predates that run — caching it would make
        // a LATER finished-prune fall back to pre-run counts, and the backfill
        // would see a defined record and never refetch. Drop it; the panel is
        // rendering live, and the prune-backfill path will fetch fresh.
        if (epics?.[`${rp}#${num}`]) return;
        fetched.set(num, e);
      })
      .catch(() => {})
      .finally(() => {
        if (epicFetchSeq.get(num) === ticket) epicFetchPending.delete(num);
      });
  }

  /** Issue title for the epic run area's steps: open issues first, then any loaded epic's
   *  children (a slot holder of another epic may be neither listed nor expanded). */
  function titleFor(n: number): string | null {
    const issue = issues.find((i) => i.number === n);
    if (issue) return issue.title;
    for (const e of [...Object.values(epics ?? {}), ...fetched.values()]) {
      if (e.repoPath !== repoPath) continue;
      const c = e.children.find((ch) => ch.number === n);
      if (c) return c.title;
    }
    return null;
  }

  /** Return the live store value for an epic if available, else the cached fetch result. */
  function epicFor(n: number): Epic | undefined {
    return epics?.[`${repoPath}#${n}`] ?? fetched.get(n);
  }

  // Epic records the list/detail need: every expanded row (its child rows) plus the selected
  // epic (the detail's EpicPanel), which may be collapsed.
  const selection = $derived(
    resolveSelection(selectedKey, listed, epicParentNums, (n) => epicFor(n)?.children),
  );
  const selectedEpicNum = $derived(selection?.kind === "epic" ? selection.issue.number : null);
  // The detail column: always beside the list on desktop; on a phone the second level, while
  // something is selected and a jump didn't leave the list up.
  const showDetail = $derived(!mobile || (selection != null && !keepList));
  // The repo overview (desktop, nothing selected, #2622) shows the leading epic's steps.
  const overviewEpicNum = $derived(
    selection == null && !mobile ? (drain?.runSummary?.leadingEpic ?? null) : null,
  );
  // ── Row menus (#3889–#3891, #3893) ─────────────────────────────────────────────────────
  // The panel owns every row's menu: a single issue's, an epic header's and an epic child's. One
  // is open at a time, opened from its row (right-click / long-press, or Shift+F10 / the Menu key
  // on the active row), from a flow card in the epic's detail, or from the detail's ⋯. Each
  // belongs to the repo it was opened in: the panel stays mounted across repo switches, so it
  // closes when the repo changes (see the cleanup below), and it only ever reads this repo's
  // records and drain while it matches.
  let issueMenu = $state<IssueRowMenuState | null>(null);
  let epicMenu = $state<EpicRowMenuState | null>(null);
  const menuEpicNum = $derived(epicMenu?.repoPath === repoPath ? epicMenu.issue.number : null);
  const menuRecord = $derived(menuEpicNum == null ? undefined : epicFor(menuEpicNum));
  const menuSummary = $derived(menuEpicNum == null ? undefined : epicByNumber.get(menuEpicNum));
  const menuDrain = $derived(menuEpicNum == null ? null : drain);
  // A closed epic fetched only to reach a child (#3892) is read-only in its menu and the detail.
  const menuReadOnly = $derived(menuEpicNum != null && menuEpicNum === revealedEpic);
  const detailReadOnly = $derived(
    revealedEpic != null &&
      (selection?.kind === "child"
        ? selection.parent === revealedEpic
        : selection?.kind === "epic" && selection.issue.number === revealedEpic),
  );
  // An epic child's menu (#3891): the child is looked up live while it is open.
  let childMenu = $state<ChildRowMenuState | null>(null);
  const menuSiblings = $derived(
    childMenu?.repoPath === repoPath ? (epicFor(childMenu.parent)?.children ?? []) : [],
  );
  const menuChild = $derived(menuSiblings.find((c) => c.number === childMenu?.number));
  const menuListed = $derived(
    menuChild ? issues.find((i) => i.number === menuChild.number) : undefined,
  );
  // A child that is itself an epic keeps that epic's Diagnose — and Import structure when it is
  // an editable markdown epic (the epic menu's rules; a revealed closed epic is read-only).
  const menuNestedEpic = $derived.by(() => {
    const n = menuChild?.number;
    if (n == null || !epicParentNums.has(n)) return null;
    const source = epicFor(n)?.source ?? epicByNumber.get(n)?.source;
    return { importable: n !== revealedEpic && source === "markdown" };
  });
  // The single menu's live session, looked up from the store while it is open (never
  // snapshotted): a session that ends meanwhile drops "Open session" and the running state.
  const menuSession = $derived(
    issueMenu?.repoPath === repoPath
      ? (issueSession?.(repoPath, issueMenu.issue.number) ?? null)
      : null,
  );

  /** Where the open menu came from — its cleanup rule (below): a list row ("row"), a flow card
   *  in the epic's detail ("card"), or the detail's ⋯ ("head") opened for row key `forKey`. */
  type MenuOrigin = "row" | "card" | "head";
  let menuFrom = $state<{ origin: MenuOrigin; forKey: string | null }>({
    origin: "row",
    forKey: null,
  });

  /** Open `target`'s menu (closing any other) — every row menu opens through here. */
  function openRowMenu(target: RowMenuTarget, at: CtxAt, origin: MenuOrigin) {
    closeRowMenus();
    menuFrom = { origin, forKey: origin === "head" ? selectedKey : null };
    if (target.kind === "epic") epicMenu = { repoPath, issue: target.issue, ...at };
    else if (target.kind === "single") issueMenu = { repoPath, issue: target.issue, ...at };
    else childMenu = { repoPath, parent: target.parent, number: target.number, ...at };
  }
  function closeRowMenus() {
    issueMenu = null;
    epicMenu = null;
    childMenu = null;
  }
  // A list row's right-click / long-press.
  const openIssueMenu = (issue: Issue, x: number, y: number, opener: HTMLElement) =>
    openRowMenu({ kind: "single", issue }, { x, y, opener }, "row");
  const openEpicMenu = (issue: Issue, x: number, y: number, opener: HTMLElement) =>
    openRowMenu({ kind: "epic", issue }, { x, y, opener }, "row");
  const openChildMenu = (
    parent: number,
    number: number,
    x: number,
    y: number,
    opener: HTMLElement,
  ) => openRowMenu({ kind: "child", parent, number }, { x, y, opener }, "row");
  // A flow card's, in the epic's detail: a collapsed epic still shows its cards there while its
  // child rows are out of the list.
  const openCardMenu = (
    parent: number,
    number: number,
    x: number,
    y: number,
    opener: HTMLElement,
  ) => openRowMenu({ kind: "child", parent, number }, { x, y, opener }, "card");

  /** The open menu's ⋯ trigger, when a ⋯ opened it — drives that button's aria-expanded. */
  const menuAnchor = $derived.by(() => {
    const open = issueMenu ?? epicMenu ?? childMenu;
    return open?.anchored ? open.opener : null;
  });
  /** The detail's ⋯: the selected row's menu (rowMenuTarget), hung below the button — or, when
   *  it is that menu's trigger already, closing it. */
  function toggleAnchoredMenu(anchor: HTMLElement) {
    if (menuAnchor === anchor) return closeRowMenus();
    const target = rowMenuTarget(selectedKey, selection);
    if (!target) return;
    const r = anchor.getBoundingClientRect();
    openRowMenu(target, { x: r.left, y: r.bottom + 4, opener: anchor, anchored: true }, "head");
  }
  const recordNums = $derived(
    [...new Set([...expanded, selectedEpicNum, overviewEpicNum, menuEpicNum])].filter(
      (n) => n != null,
    ),
  );
  function wantsRecord(num: number): boolean {
    return (
      expanded.has(num) || selectedEpicNum === num || overviewEpicNum === num || menuEpicNum === num
    );
  }

  // Sole owner of the one-shot fetch: any WANTED record (see recordNums) in NEITHER
  // source gets fetched into the cache. Covers the first expand (expandEpicRow just
  // records intent) AND the live store pruning a completed epic out from under an
  // already-open panel — without this the panel would flip to its loading state and
  // stick there until collapse/re-expand. Reactive on `expanded`, the `epics` prop
  // and `fetched`, so a successful fetch (or a prune) re-evaluates and settles; a
  // failed fetch stays absent until the next expanded/epics change retries it —
  // the same recovery the old expand-time one-shot had.
  $effect(() => {
    for (const num of recordNums) {
      // A live record is authoritative while it exists — anything the one-shot
      // path holds for this number predates the run. Invalidate a pending fetch
      // (a settle AFTER a seed-then-prune-within-one-flight would pass the
      // settle-time guard, epics[key] being undefined again by then) and drop a
      // stale cached entry, so a later finished-prune always refetches fresh
      // instead of falling back to pre-run counts.
      if (epics?.[`${repoPath}#${num}`]) {
        if (epicFetchPending.has(num)) {
          epicFetchSeq.set(num, ++epicFetchTicket);
          epicFetchPending.delete(num);
        }
        if (fetched.has(num)) fetched.delete(num);
        continue;
      }
      if (!epicFor(num) && !epicFetchPending.has(num)) untrack(() => fetchEpicInto(repoPath, num));
    }
  });

  // ── Selection + list keyboard (#2617) ───────────────────────────────────────────────────
  // The flat row model the list renders and ↑/↓ walks (issues-panel.ts → buildIssueRows).
  const rows = $derived(
    buildIssueRows(
      visibleIssues,
      epicParentNums,
      nativeSubIssues,
      expanded,
      (n) => epicFor(n)?.children,
    ),
  );
  let listEl = $state<HTMLElement>();
  const hasEpicRows = $derived(rows.some((r) => r.kind === "epic"));
  // Row-menu cleanup, by origin (ContextMenu itself closes once its opener leaves the document):
  //  - every menu: the repo changed, or what it acts on is gone (the issue from the list, the
  //    child from its epic's record);
  //  - "row": also once its row leaves the list (a filter, a refresh, a collapse) — the row
  //    element can survive a repo switch under the same key, so the data decides;
  //  - "card": nothing more — a collapsed epic's flow cards have no list rows;
  //  - "head": once the selection moves on; row presence doesn't count, so a detail whose row a
  //    filter hides keeps its ⋯ menu.
  $effect(() => {
    const open = issueMenu ?? epicMenu ?? childMenu;
    if (!open) return;
    const { origin, forKey } = menuFrom;
    const stale =
      open.repoPath !== repoPath ||
      !menuTargetExists() ||
      (origin === "row" && !menuRowListed()) ||
      (origin === "head" && selectedKey !== forKey);
    if (stale) untrack(closeRowMenus);
  });
  /** The open menu's issue is still in the list, or its child in its epic's record. */
  function menuTargetExists(): boolean {
    if (childMenu) return menuChild != null;
    const n = (issueMenu ?? epicMenu)?.issue.number;
    return listed.some((i) => i.number === n);
  }
  /** The open menu's own row is in the list. */
  function menuRowListed(): boolean {
    const child = childMenu;
    if (child)
      return rows.some(
        (r) => r.kind === "child" && r.parent === child.parent && r.child.number === child.number,
      );
    const kind = issueMenu ? "single" : "epic";
    const n = (issueMenu ?? epicMenu)?.issue.number;
    return rows.some((r) => r.kind === kind && r.issue.number === n);
  }
  // The row "Go to #n" selects — the same blocker the menu names (firstOpenBlocker); null → no item.
  const menuJumpKey = $derived(
    menuChild && childMenu
      ? blockerRowKey(
          rows,
          childMenu.parent,
          menuSiblings,
          firstOpenBlocker(menuChild, menuSiblings),
        )
      : null,
  );

  // Every filter hiding issues right now, as removable chips under the search (#2639) — the
  // default-on toggles too, so nothing is hidden invisibly — and how many top-level issues show.
  const filterChips = $derived(
    activeFilterChips({
      toggles: {
        filter: issueFilter,
        update: (patch) => void issueFilterSettings.update(patch),
      },
      mineOffered: viewer != null,
      isFork: filterCtx.isFork,
      author: selectedAuthor,
      labels: selectedLabels,
      clearAuthor: () => (selectedAuthor = null),
      clearLabel: (label) => selectedLabels.delete(label),
    }),
  );
  const shownCount = $derived(shownOfTotal(rows, issues, epicParentNums, nativeSubIssues));

  /** Move the selection; a new entry starts with a clean task box. */
  function select(key: string | null) {
    keepList = false;
    if (key === selectedKey) return;
    selectedKey = key;
    taskRun = {};
  }

  // The tab row's "Overview" button (#2950) lives outside this panel: mirror whether an entry is
  // selected out to it, and drop the selection when it asks. Same latch as the soft refresh
  // above — requests made before this panel mounted are not ours to act on.
  $effect(() => {
    issuesOverview.selected = selection != null;
  });
  $effect(() => () => {
    issuesOverview.selected = false;
  });
  let lastOverviewNonce: number | undefined;
  $effect(() => {
    const n = issuesOverview.nonce;
    if (lastOverviewNonce === undefined || n === lastOverviewNonce) {
      lastOverviewNonce = n;
      return;
    }
    lastOverviewNonce = n;
    untrack(() => select(null));
  });

  // Phone: a rightward swipe over the detail returns to the list (see swipeBack); the detail
  // slides with the finger, uncovering the real list beneath.
  let detailX = $state(0); // rubber-banded display offset (px, ≥ 0)
  const detailSwipe = swipeBack({ onback: () => select(null), onoffset: (px) => (detailX = px) });

  function selectFromList(key: string) {
    select(key);
    // Keep ↑/↓ working after a click: the list (not the row) owns keyboard focus.
    if (!mobile) listEl?.focus({ preventScroll: true });
  }

  /** A flow-graph click (#2621): open the child's epic in the list and select the child. */
  function selectChild(parent: number, child: number) {
    const key = childKey(parent, child);
    expandEpicRow(parent);
    select(key);
    revealRow(key);
  }

  /** Select an entry from the detail — an epic child's "← Epic #n" or a repo-overview entry
   *  (#2622) — and bring its row into view. */
  function selectAndReveal(key: string) {
    select(key);
    revealRow(key);
  }

  /** Scroll the selected row into view and, on desktop, hand keyboard focus to the list: the
   *  clicked control in the detail unmounts on the swap, which would drop focus to <body> —
   *  out of reach of the panel's Esc (and ↑/↓). */
  function revealRow(key: string) {
    tick().then(() => {
      document.getElementById(`issue-opt-${key}`)?.scrollIntoView?.({ block: "nearest" });
      if (!mobile) listEl?.focus({ preventScroll: true });
    });
  }

  /** "Start as a task anyway" on an epic child: the New Task dialog, carrying the child's open
   *  blockers so the dialog warns about starting out of order. */
  function startChild(parent: number, number: number) {
    const epic = epicFor(parent);
    const child = epic?.children.find((c) => c.number === number);
    if (!epic || !child) return;
    const listed = issues.find((i) => i.number === number);
    onnewtask(childAsIssue(child, openBlockers(child, epic.children), listed));
  }

  /** A child menu's "Go to #n" (#3891): select the blocker's row and bring it into view — a
   *  sibling's row by expanding (and, past a filter, pinning) its epic. On a phone the list stays
   *  up over the detail, so the row is what shows. */
  function jumpToBlocker(parent: number, blocker: number, key: string) {
    if (key === childKey(parent, blocker)) {
      pinnedIssue = parent;
      selectChild(parent, blocker);
    } else {
      selectAndReveal(key);
    }
    keepList = mobile;
  }
  /** The open child menu's jump: runs before the menu closes, so it reads that menu's target. */
  function jumpFromMenu(blocker: number) {
    if (childMenu && menuJumpKey) jumpToBlocker(childMenu.parent, blocker, menuJumpKey);
  }
  // No row to select → no jump item.
  const menuJump = $derived(menuJumpKey ? jumpFromMenu : undefined);
  // The pin holds only while the selection stays in the pinned epic (it or one of its children) or
  // on the pinned issue — and throughout a reveal, whose lookup or child record may still load.
  $effect(() => {
    const pin = pinnedIssue;
    if (pin == null || reveal != null) return;
    const inside =
      selection?.kind === "child"
        ? selection.parent === pin
        : selection != null && selection.issue.number === pin;
    if (inside) return;
    pinnedIssue = null;
    revealed = [];
    revealedEpic = null;
  });

  // ── "Go to #N" from a session menu (#3892) ──────────────────────────────────────────────────
  // One reveal per target, once the list and the epic summaries have loaded. The lookups only read;
  // their result commits in one place, and only while its repo and ticket are current (the guard
  // softRefresh uses), so a late result never lands after a repo switch or a newer target. While
  // `reveal` is set the pin holds; it ends once the row is on screen or can't be.
  type RevealPlan = {
    /** The epic the row sits under; null → a row of its own. */
    parent: number | null;
    /** The parent's record, listing the issue. */
    record?: Epic;
    /** Entries the open list lacks (the issue, or its closed epic parent). */
    extra: Issue[];
    /** A closed epic parent fetched for this visit — shown read-only. */
    closedEpic?: number;
  };
  let reveal = $state<{ ticket: number; rowKey: string | null } | null>(null);
  let revealSeq = 0;
  let appliedReveal: string | null = null;
  $effect(() => {
    const r = revealIssue;
    if (!r) {
      appliedReveal = null;
      return;
    }
    if (loading || !epicsSettled) return;
    const key = `${repoPath}#${r.number}:${r.parent ?? ""}`;
    if (key === appliedReveal) return;
    appliedReveal = key;
    untrack(() => startReveal(r));
  });

  function startReveal(r: RevealIssue) {
    const rp = repoPath;
    const ticket = ++revealSeq;
    reveal = { ticket, rowKey: null };
    resolveReveal(rp, r)
      .catch(() => null)
      .then((plan) => {
        if (rp !== repoPath || ticket !== revealSeq) return;
        if (plan) commitReveal(r.number, plan);
        else reveal = null;
      });
  }

  /** Where issue `n`'s row lives; null → nowhere to show it. */
  async function resolveReveal(rp: string, r: RevealIssue): Promise<RevealPlan | null> {
    const n = r.number;
    const parent = r.parent ?? loadedParentOf(n);
    if (parent != null) {
      const plan = await underParent(rp, n, parent);
      if (plan) return plan;
    } else if (!isTopLevel(n)) {
      const found = await findParent(rp, n);
      if (found) return { ...found, extra: [] };
    }
    // Its own row — also when stale parent metadata named an epic that no longer lists it.
    if (isTopLevel(n)) return { parent: null, extra: [] };
    if (issues.some((i) => i.number === n)) return null; // a sub-issue whose epic we lack
    const issue = await getIssue(rp, n).catch(() => null);
    return issue ? { parent: null, extra: [issue] } : null;
  }

  /** `n` under `parent`: the parent's entry (fetched when the open list lacks it — a closed epic)
   *  and its record, which must list `n`. Null → show `n` on its own instead. */
  async function underParent(rp: string, n: number, parent: number): Promise<RevealPlan | null> {
    const open = issues.some((i) => i.number === parent);
    const [entry, record] = await Promise.all([
      open ? null : getIssue(rp, parent).catch(() => null),
      epicFor(parent) ?? getEpic(rp, parent).catch(() => null),
    ]);
    if ((!open && !entry) || !record?.children.some((c) => c.number === n)) return null;
    return entry
      ? { parent, record, extra: [entry], closedEpic: parent }
      : { parent, record, extra: [] };
  }

  /** The loaded record (live store or cache) listing `n` as a child. */
  function loadedParentOf(n: number): number | null {
    for (const e of [...Object.values(epics ?? {}), ...fetched.values()]) {
      if (e.repoPath === repoPath && e.children.some((c) => c.number === n))
        return e.parentIssueNumber;
    }
    return null;
  }

  /** Whether the list gives `n` a row of its own (an epic, or a single that is no sub-issue). */
  function isTopLevel(n: number): boolean {
    return issues.some((i) => i.number === n) && (epicParentNums.has(n) || !nativeSubIssues.has(n));
  }

  /** Cold lookup without parent metadata: the open epic whose record lists `n`. */
  async function findParent(
    rp: string,
    n: number,
  ): Promise<{ parent: number; record: Epic } | null> {
    const nums = [...epicByNumber.keys()];
    const records = await Promise.all(nums.map((num) => getEpic(rp, num).catch(() => null)));
    const i = records.findIndex((e) => e?.children.some((c) => c.number === n));
    return i < 0 ? null : { parent: nums[i]!, record: records[i]! };
  }

  function commitReveal(n: number, plan: RevealPlan) {
    const { parent, record } = plan;
    if (plan.extra.length > 0) revealed = plan.extra;
    if (plan.closedEpic != null) revealedEpic = plan.closedEpic;
    pinnedIssue = parent ?? n;
    if (parent != null) {
      expandEpicRow(parent);
      if (record && !epics?.[`${repoPath}#${parent}`]) fetched.set(parent, record);
    }
    const key = issueRowKey(n, parent, epicParentNums);
    select(key);
    keepList = mobile;
    if (reveal) reveal = { ...reveal, rowKey: key };
  }

  // Everything the row needs is in place once a reveal commits: scroll to it, end the reveal.
  $effect(() => {
    const key = reveal?.rowKey;
    if (!key) return;
    if (rows.some((r) => r.key === key)) untrack(() => revealRow(key));
    reveal = null;
  });

  // Repo overview entries (#2622): every epic and single in the repo, unfiltered. A loaded
  // record's counts win over the list summary, as on the epic's list row.
  const overviewEpics = $derived(
    issues.flatMap((i) => {
      const summary = epicByNumber.get(i.number);
      if (!summary) return [];
      const record = epicFor(i.number);
      return [record ? { ...summary, ...progress(record.children) } : summary];
    }),
  );
  // The live session working an issue of this repo; with the claim label it marks the issue
  // running in the list and the task box.
  const sessionFor = (n: number) => issueSession?.(repoPath, n) ?? null;
  const isRunning = (issue: Issue) =>
    sessionFor(issue.number) != null || (issue.labels ?? []).includes(ACTIVE_LABEL);
  // What runs, what is labelled how, what lies (#2638) — the repo picture the list can't give.
  // "Running now" covers the singles; epic work shows in the run area and epic cards.
  const overviewRunning = $derived.by(() => {
    const singles = issues.filter(
      (i) => !epicParentNums.has(i.number) && !nativeSubIssues.has(i.number),
    );
    const visible = new Set(visibleIssues.map((i) => i.number));
    return runningIssues(singles, sessionFor, visible);
  });
  const overviewLabels = $derived(labelCounts(issues, availableLabels));
  const overviewStale = $derived(staleSummary(issues, clock.current));

  /** An overview label: show just that label's issues in the list. */
  function filterToLabel(label: string) {
    selectedLabels.clear();
    selectedLabels.add(label);
  }

  function startTask(issue: Issue) {
    onnewtask(issue, $state.snapshot(taskRun));
  }

  function stepListSelection(e: KeyboardEvent, delta: number) {
    e.preventDefault();
    const next = stepSelection(rows, selectedKey, delta);
    if (next == null) return;
    select(next);
    tick().then(() =>
      document.getElementById(`issue-opt-${next}`)?.scrollIntoView?.({ block: "nearest" }),
    );
  }

  function expandSelectedEpic(e: KeyboardEvent) {
    const row = rows.find((r) => r.key === selectedKey);
    if (row?.kind !== "epic") return;
    e.preventDefault();
    expandEpicRow(row.issue.number);
  }

  function startSelectedTask(e: KeyboardEvent) {
    if (selection?.kind !== "single") return;
    e.preventDefault();
    startTask(selection.issue);
  }

  /** Esc with an entry selected: back to the repo overview (the tab row's "Overview" path),
   *  consumed so the dialog stays open. Without a selection it bubbles on and closes it. */
  function escapeToOverview(e: KeyboardEvent) {
    if (selection == null) return;
    e.preventDefault();
    e.stopPropagation();
    select(null);
  }

  /** Shift+F10 / the Menu key (#3893): the active row's menu — the one its right-click opens —
   *  anchored at the row. The list keeps focus via aria-activedescendant, so the row is only the
   *  opener (framed); focus comes back to the list on close. No rendered row → nothing. */
  function openActiveRowMenu(e: KeyboardEvent) {
    const row = selectedKey ? document.getElementById(`issue-opt-${selectedKey}`) : null;
    const target = rowMenuTarget(selectedKey, selection);
    if (!row || !target || !listEl) return;
    e.preventDefault();
    const r = row.getBoundingClientRect();
    openRowMenu(target, { x: r.left, y: r.bottom, opener: row, returnFocus: listEl }, "row");
  }

  const listKeys: Record<string, (e: KeyboardEvent) => void> = {
    ArrowDown: (e) => stepListSelection(e, 1),
    ArrowUp: (e) => stepListSelection(e, -1),
    ArrowRight: expandSelectedEpic,
    a: startSelectedTask,
    A: startSelectedTask,
    ContextMenu: openActiveRowMenu,
    F10: (e) => {
      if (e.shiftKey) openActiveRowMenu(e);
    },
  };

  function isTypingTarget(el: EventTarget | null): boolean {
    if (!(el instanceof HTMLElement)) return false;
    const tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
  }

  /** A nested surface inside the panel that handles its own Esc (menu, popover, modal). */
  function ownsEscape(el: EventTarget | null, panel: HTMLElement): boolean {
    if (!(el instanceof Element)) return false;
    const owner = el.closest('[role="menu"], [role="dialog"], [aria-modal="true"], [popover]');
    return owner !== null && panel.contains(owner);
  }

  // Escape is bound natively, not via the delegated `onkeydown`: Svelte delegates that to
  // the app root, so the dialog's own native Escape listener on its card would close the
  // dialog before the delegated handler ever ran. Bound on the panel (both columns), so it
  // also works with focus in the detail — but never mid-typing (a field owns its Esc) and
  // never inside a nested menu/popover/modal, which closes itself first.
  const escapeKey: Attachment<HTMLElement> = (node) => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (isTypingTarget(e.target) || ownsEscape(e.target, node)) return;
      escapeToOverview(e);
    };
    node.addEventListener("keydown", onKey);
    return () => node.removeEventListener("keydown", onKey);
  };

  function onListKey(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    listKeys[e.key]?.(e);
  }

  /** Author filter: null clears it (radio "All authors"). */
  function pickAuthor(author: string | null) {
    selectedAuthor = author;
  }

  /** Label filter: toggle a label in/out of the AND-set. */
  function toggleLabel(label: string) {
    if (selectedLabels.has(label)) selectedLabels.delete(label);
    else selectedLabels.add(label);
  }

  /** Expand an epic's panel; the backfill effect above fetches it if needed. */
  function expandEpicRow(number: number) {
    expanded.add(number);
  }

  function toggleEpic(number: number) {
    if (expanded.has(number)) {
      expanded.delete(number);
    } else {
      expandEpicRow(number);
    }
  }

  $effect(() => {
    if (defaultEpicSeeded) return;
    if (expandEpic != null || revealIssue != null) {
      defaultEpicSeeded = true;
      return;
    }
    if (!epicsSettled || visibleIssues.length === 0 || epicByNumber.size === 0) return;
    const firstEpic = visibleIssues.find((issue) => epicByNumber.has(issue.number));
    if (!firstEpic) return;
    defaultEpicSeeded = true;
    expandEpicRow(firstEpic.number);
  });

  // Targeted expand+scroll driven by the `expandEpic` prop (e.g. EPIC badge click).
  // The expand fires as soon as a target is set; the scroll waits until the issue
  // row exists in the DOM (issues load async). Both are one-shot per target value.
  let scrolledTo = $state<number | null>(null);
  let appliedExpand = $state<number | null>(null);
  $effect(() => {
    const target = expandEpic;
    if (target == null) {
      appliedExpand = null;
      scrolledTo = null;
      return;
    }
    // Expand exactly once per target value. Keying off `appliedExpand` (NOT the
    // reactive `expanded` membership) means a later user collapse of the targeted
    // epic no longer re-fires this effect into re-expanding it.
    if (target !== appliedExpand) {
      appliedExpand = target;
      if (!expanded.has(target)) expandEpicRow(target);
      untrack(() => select(epicKey(target)));
    }
    // Scroll once the epic list has SETTLED into its final sorted order (epicsSettled)
    // AND the targeted row is actually rendered. Keying off `visibleIssues` (the sorted,
    // force-included, rendered list) — not raw `issues` — is what makes this land on the
    // epic's final top position instead of a provisional pre-sort spot; gating on
    // `epicsSettled` closes the listIssues-vs-getEpics race that would otherwise fire the
    // one-shot scroll before sortEpicsFirst pins the epic to the top.
    if (target !== scrolledTo && epicsSettled && visibleIssues.some((i) => i.number === target)) {
      scrolledTo = target;
      tick().then(() => {
        const el = document.getElementById(`epic-issue-row-${target}`);
        el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
      });
    }
  });
</script>

<div class={["issues-panel", { mobile }]} {@attach escapeKey}>
  <div class="list-col">
    <div class="issues-list">
      {#if !loading && loadError && expandEpic}
        <p>{m.notice_epic_load_failed({ repo: repoPath, number: expandEpic })}</p>
      {/if}
      {#if loading}
        <div class="muted">{m.common_loading()}</div>
      {:else if loadError && isRateLimited(loadAttempts)}
        <!-- A rate limit is a wait, not a defect: say when it lifts and retry then. -->
        <IssueRateLimitNotice attempts={loadAttempts} onretry={retryIssues} />
      {:else if loadError}
        <!-- The failure is often transient (one exhausted gh budget), so offer the retry
             right here rather than asking the operator to wait. -->
        <div class="muted">
          {m.common_issues_load_failed()}
          <button type="button" class="retry-link" onclick={retryIssues}>{m.common_retry()}</button>
          <!-- Which gh transport gave up, and why — so a retry isn't a blind coin flip
               between waiting for a budget and fixing a login. -->
          <IssueLoadAttempts attempts={loadAttempts} />
        </div>
      {:else if lightweight}
        <!-- MUST precede the slug===null branch: LocalForge reports a null slug too, so
             that branch would otherwise swallow the deliberate lightweight state and
             report a missing git host the operator never configured away. -->
        <div class="muted">{m.common_issues_lightweight()}</div>
      {:else if entire}
        <div class="muted">{m.common_issues_entire()}</div>
      {:else if slug === null}
        <div class="muted">{m.issuespanel_no_host()}</div>
      {:else if issues.length === 0 && revealed.length === 0}
        <div class="muted">{m.common_no_open_issues()}</div>
      {:else}
        <div class="filter-bar">
          <input
            class="issue-filter"
            type="search"
            bind:value={filter}
            placeholder={m.issuespanel_filter_placeholder()}
            aria-label={m.issuespanel_filter_placeholder()}
          />
          <IssueFilterPopover
            showMine={viewer != null}
            isFork={filterCtx.isFork}
            coachTargets
            iconOnly
            showSubIssuesToggle={false}
            authors={availableAuthors}
            labels={availableLabels}
            labelColors={labelColorsMap}
            {selectedAuthor}
            selectedLabels={[...selectedLabels]}
            onauthor={pickAuthor}
            ontogglelabel={toggleLabel}
          />
        </div>
        <ActiveFilters chips={filterChips} count={shownCount} />
        {#if oldestFirst}
          <button
            type="button"
            class="sort-chip"
            aria-label={m.issuespanel_oldest_first_clear()}
            onclick={() => (oldestFirst = false)}
          >
            {m.issuespanel_oldest_first()} ×
          </button>
        {/if}
        <!-- Only surface an empty-state reason when the rendered list is truly empty: a
             force-included navigated-to epic keeps it non-empty, so a "hidden by filter"
             message must not sit above the one epic row we deliberately show. -->
        {#if rows.length === 0}
          {#if defaultEmptiedBy}
            <div class="muted">
              {defaultFilterEmptyMessage(defaultEmptiedBy, issueFilter.scope)}
            </div>
          {:else if allHiddenByActive}
            <div class="muted">{m.issues_filter_all_in_progress()}</div>
          {:else if allHiddenByBlocked}
            <div class="muted">{m.issues_filter_all_blocked()}</div>
          {:else if authorLabelFiltered.length === 0}
            <!-- Structured author/label filters emptied it (even if a search term is also
                 present) — a generic filter miss, not the search-specific copy. -->
            <div class="muted">{m.issues_filter_no_match()}</div>
          {:else}
            <div class="muted">{m.issuespanel_no_match()}</div>
          {/if}
        {/if}
        {#if hasEpicRows}
          <EpicsListHeading {repoPath} runSummary={drain?.runSummary ?? null} />
        {/if}
        <div
          bind:this={listEl}
          class="issue-options"
          role="listbox"
          tabindex="0"
          aria-label={m.issuespanel_title()}
          aria-activedescendant={selectedKey ? `issue-opt-${selectedKey}` : undefined}
          onkeydown={onListKey}
        >
          <IssueListRows
            {rows}
            {selectedKey}
            epicSummaries={epicByNumber}
            {epicFor}
            runSummary={drain?.runSummary ?? null}
            {drain}
            {mobile}
            running={isRunning}
            {onopensession}
            {sessionInfo}
            {onopenautomation}
            onissuemenu={openIssueMenu}
            onepicmenu={openEpicMenu}
            onchildmenu={openChildMenu}
            onselect={selectFromList}
            ontoggle={toggleEpic}
          />
        </div>
      {/if}
    </div>
    {#if !mobile}
      <div class="shortcuts">
        {shortcutHints({ hasEpics: hasEpicRows, selected: selection != null })}
      </div>
    {/if}
  </div>

  {#if showDetail}
    <div
      class={["detail-col", { overlay: mobile, swiping: detailX > 0 }]}
      {@attach mobile ? detailSwipe : undefined}
      style:transform={detailX > 0 ? `translateX(${detailX}px)` : undefined}
    >
      {#if mobile}
        <div class="detail-top">
          <button class="back-btn" type="button" onclick={() => select(null)}>
            ‹ {m.issuedetail_back()}
          </button>
        </div>
      {/if}
      {#if selection}
        {#key selectedKey}
          <IssueDetail
            {repoPath}
            {slug}
            {selection}
            epicSummary={selection.kind === "epic"
              ? epicByNumber.get(selection.issue.number)
              : undefined}
            epic={selection.kind === "epic"
              ? epicFor(selection.issue.number)
              : selection.kind === "child"
                ? epicFor(selection.parent)
                : undefined}
            {drain}
            {viewer}
            {issueActions}
            {taskDefaults}
            bind:run={taskRun}
            onstart={startTask}
            {onquick}
            {titleFor}
            epicSummaryFor={(parent) => epicByNumber.get(parent)}
            {onopensession}
            {onopenautomation}
            onselectchild={selectChild}
            onchildmenu={openCardMenu}
            onselectepic={(parent) => selectAndReveal(epicKey(parent))}
            onstartchild={startChild}
            readOnly={detailReadOnly}
            {sessionInfo}
            issueSession={sessionFor}
            onmenu={toggleAnchoredMenu}
            {menuAnchor}
          />
        {/key}
      {:else}
        <RepoOverview
          {repoPath}
          epics={overviewEpics}
          running={overviewRunning}
          labels={overviewLabels}
          labelColors={labelColorsMap}
          stale={overviewStale}
          {oldestFirst}
          {drain}
          leadingRecord={overviewEpicNum == null ? undefined : epicFor(overviewEpicNum)}
          {titleFor}
          onselect={selectAndReveal}
          onfilterlabel={filterToLabel}
          ontoggleoldest={() => (oldestFirst = !oldestFirst)}
          {ondraftepic}
          {onopensession}
          {onopenautomation}
        />
      {/if}
    </div>
  {/if}
</div>

<IssueRowMenu
  menu={issueMenu}
  steers={issueActions}
  session={menuSession}
  {oninject}
  onask={onaskassistant
    ? (issue, hasSession) => onaskassistant(issueAskQuestion(repoPath, issue.number, hasSession))
    : undefined}
  {onopensession}
  onclose={() => (issueMenu = null)}
/>
<EpicRowMenu
  menu={epicMenu}
  epic={menuRecord}
  summary={menuSummary}
  drain={menuDrain}
  readOnly={menuReadOnly}
  {onaskassistant}
  onclose={() => (epicMenu = null)}
/>
<ChildRowMenu
  menu={childMenu}
  child={menuChild}
  siblings={menuSiblings}
  listed={menuListed}
  {sessionInfo}
  {onaskassistant}
  {onopensession}
  onjump={menuJump}
  nestedEpic={menuNestedEpic}
  onclose={() => (childMenu = null)}
/>

<style>
  /* List | detail (#2617). The list is for skimming and picking, the detail for reading and
     acting: ~380px, never more than 40% of a narrow Repos dialog, so the detail keeps the rest. */
  .issues-panel {
    position: relative;
    display: grid;
    grid-template-columns: min(380px, 40%) minmax(0, 1fr);
    height: 100%;
    min-height: 0;
    background: var(--color-inset);
    overflow: hidden;
  }
  .issues-panel.mobile {
    grid-template-columns: minmax(0, 1fr);
  }

  .list-col {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    border-right: 1px solid var(--color-line);
  }
  .mobile .list-col {
    border-right: 0;
  }

  .issues-list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 0 12px 10px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  /* Thin scrollbar inset from the column hairline (#2639): the transparent border plus
     padding-box clip keep the 6px thumb off the edge. Scoped to the two columns. */
  .issues-list,
  .detail-col {
    scrollbar-width: thin;
    scrollbar-color: var(--color-line-bright) transparent;
  }
  .issues-list::-webkit-scrollbar,
  .detail-col::-webkit-scrollbar {
    width: 6px;
  }
  .issues-list::-webkit-scrollbar-track,
  .detail-col::-webkit-scrollbar-track {
    background: transparent;
  }
  .issues-list::-webkit-scrollbar-thumb,
  .detail-col::-webkit-scrollbar-thumb {
    background: var(--color-line-bright);
    background-clip: padding-box;
    border: 1px solid transparent;
    border-radius: 3px;
  }

  /* The listbox: rows are options, focus stays here (aria-activedescendant). */
  .issue-options {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding-top: 6px;
  }
  .issue-options:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-line-bright);
  }

  /* Search field + the IssueFilterPopover "Filters" trigger pinned above the scrolling rows. */
  .filter-bar {
    position: sticky;
    top: 0;
    z-index: 1;
    flex-shrink: 0;
    display: flex;
    align-items: stretch;
    gap: 6px;
    padding-top: 8px; /* breathing room above the search, inside the sticky bar so rows don't show through */
    background: var(--color-inset);
  }

  /* Search field — same recipe as the command filter in PromptSources (.cmd-filter). */
  .issue-filter {
    flex: 1;
    min-width: 0;
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    color: var(--color-ink-bright);
    font-size: var(--fs-meta);
    padding: 4px 8px;
    border-radius: 2px;
  }

  .issue-filter:focus {
    outline: none;
    border-color: var(--color-line-bright);
  }

  /* The overview's "Oldest first" sort, visible and undoable from the list (#2638). */
  .sort-chip {
    align-self: flex-start;
    margin-top: 6px;
    padding: 1px 6px;
    background: transparent;
    border: 1px solid var(--color-amber);
    border-radius: 2px;
    color: var(--color-amber);
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    cursor: pointer;
  }
  .sort-chip:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }

  .shortcuts {
    flex-shrink: 0;
    padding: 5px 12px;
    border-top: 1px solid var(--color-line);
    color: var(--color-muted);
    font-size: var(--fs-micro);
    letter-spacing: 0.06em;
  }

  .detail-col {
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    background: var(--color-bg);
  }
  /* Mobile second level: an opaque full-cover view swap over the list (the scrim-exempt
     .mobile-detail-overlay pattern), with a back bar on top. */
  .detail-col.overlay {
    position: absolute;
    inset: 0;
    z-index: 5;
    background: var(--color-inset);
    transition: transform 0.18s ease-out;
  }
  /* Keeps `overlay` for the open-overlay checks, but it isn't a backdrop: the global viewport-fixed
     blur layer would blur the chrome around this column. */
  .detail-col.overlay::before {
    content: none;
  }
  /* Mid swipe-back: follows the finger 1:1, edge shadow over the uncovered list. */
  .detail-col.overlay.swiping {
    transition: none;
    box-shadow: var(--shadow-popover);
  }
  .detail-top {
    position: sticky;
    top: 0;
    z-index: 1;
    padding: 6px 10px;
    background: var(--color-head);
    border-bottom: 1px solid var(--color-line);
  }
  .back-btn {
    min-height: 40px;
    padding: 6px 12px;
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    cursor: pointer;
    touch-action: manipulation;
  }
  .back-btn:hover {
    background: var(--color-hover);
  }

  .muted {
    font-size: var(--fs-base);
    color: var(--color-faint);
    padding: 4px 0;
  }

  /* Text-link recipe (same as PrsPanel's toolbar link): a transparent button so it
     stays keyboard-reachable and announces as an action, styled as inline text. */
  .retry-link {
    background: transparent;
    border: 0;
    padding: 0;
    color: var(--color-amber);
    cursor: pointer;
    font-size: var(--fs-base);
    text-decoration: underline;
  }

  @media (max-width: 768px), (pointer: coarse) {
    .issue-filter {
      font-size: var(--fs-lg);
      min-height: 44px;
    }
    .filter-bar :global(.filter-chip),
    .sort-chip {
      min-height: 44px;
    }
    .filter-bar :global(.filter-chip.icon-only) {
      min-width: 44px;
    }
    .issues-list,
    .detail-col {
      -webkit-overflow-scrolling: touch;
    }
  }
</style>
