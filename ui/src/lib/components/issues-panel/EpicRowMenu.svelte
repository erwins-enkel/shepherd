<script lang="ts" module>
  import type { Issue } from "#lib/types.js";
  import type { CtxAt } from "../context-menu/model";

  /** An open epic menu in the Repos overview, bound to the repo and the row (or detail ⋯) that
   *  opened it. */
  export type EpicRowMenuState = CtxAt & {
    repoPath: string;
    issue: Issue;
  };
</script>

<script lang="ts">
  import type { DrainStatus, Epic, EpicSummary } from "#lib/types.js";
  import EpicGroupMenu from "../EpicGroupMenu.svelte";
  import IssueDetailsPopover from "../IssueDetailsPopover.svelte";
  import EpicDiagnosisModal from "../EpicDiagnosisModal.svelte";
  import { epicAskQuestion } from "../context-menu/epic-menu";

  // The Repos overview's epic menu (#3890) and what it opens: the details preview at the row and
  // the diagnosis. A layer like IssueMenuLayer, so IssuesPanel renders one tag. Everything acts
  // on the repo and epic the menu was opened for (`menu.repoPath`, `menu.issue`), never on the
  // panel's current repo — the host closes the menu when that changes.
  let {
    menu,
    epic = undefined,
    summary = undefined,
    drain = null,
    readOnly = false,
    onaskassistant = undefined,
    onclose,
  }: {
    menu: EpicRowMenuState | null;
    /** The epic's record; absent while it loads. */
    epic?: Epic;
    summary?: EpicSummary;
    /** The repo's drain; null when unknown. */
    drain?: DrainStatus | null;
    /** A closed epic fetched only to reach a child (#3892): read-only. */
    readOnly?: boolean;
    /** Open the assistant with this question typed in (not sent); absent → no item. */
    onaskassistant?: (question: string) => void;
    onclose: () => void;
  } = $props();

  let details = $state<{ issue: Issue; x: number; y: number; opener: HTMLElement } | null>(null);
  let diagnosing = $state<{ repoPath: string; parent: number } | null>(null);

  // Each handler runs before the menu closes, so it still reads the menu it was chosen from.
  function showDetails() {
    if (menu) details = { issue: menu.issue, x: menu.x, y: menu.y, opener: menu.opener };
  }
  function ask() {
    if (menu) onaskassistant?.(epicAskQuestion(menu.repoPath, menu.issue.number));
  }
  function diagnose() {
    if (menu) diagnosing = { repoPath: menu.repoPath, parent: menu.issue.number };
  }
</script>

{#if menu}
  <EpicGroupMenu
    repoPath={menu.repoPath}
    parent={menu.issue.number}
    title={menu.issue.title}
    {epic}
    {summary}
    issueUrl={menu.issue.url}
    {drain}
    {readOnly}
    x={menu.x}
    y={menu.y}
    opener={menu.opener}
    anchored={menu.anchored}
    returnFocus={menu.returnFocus}
    ondetails={showDetails}
    onask={onaskassistant ? ask : undefined}
    ondiagnose={diagnose}
    {onclose}
  />
{/if}
{#if details}
  <IssueDetailsPopover
    x={details.x}
    y={details.y}
    issue={details.issue}
    opener={details.opener}
    onclose={() => (details = null)}
  />
{/if}
{#if diagnosing}
  <EpicDiagnosisModal
    repoPath={diagnosing.repoPath}
    parent={diagnosing.parent}
    onclose={() => (diagnosing = null)}
  />
{/if}
