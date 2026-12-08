<script lang="ts" module>
  import type { CtxAt } from "../context-menu/model";

  /** An open epic-child menu in the Repos overview, bound to the repo, epic and child it was
   *  opened for and the row, flow card or detail ⋯ that opened it. */
  export type ChildRowMenuState = CtxAt & {
    repoPath: string;
    parent: number;
    number: number;
  };
</script>

<script lang="ts">
  import type { EpicChild, Issue } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import ContextMenu from "../context-menu/ContextMenu.svelte";
  import {
    childAskQuestion,
    childContextModel,
    type ChildSessionLookup,
  } from "../context-menu/child-menu";
  import { childAsIssue, openBlockers } from "../epic-child";
  import { importEpicStructure } from "../epic-import";
  import IssueDetailsPopover from "../IssueDetailsPopover.svelte";
  import EpicDiagnosisModal from "../EpicDiagnosisModal.svelte";

  // The epic-child menu (#3891) and the details preview it opens — the same menu from the child's
  // list row and from its card in the epic's flow. A layer like EpicRowMenu, so IssuesPanel renders
  // one tag. The host passes the child as it stands now (looked up live, never snapshotted), so a
  // child that starts, opens its PR or lands while the menu is open updates it.
  let {
    menu,
    child = undefined,
    siblings = [],
    listed = undefined,
    sessionInfo = undefined,
    onaskassistant = undefined,
    onopensession = undefined,
    onjump = undefined,
    nestedEpic = null,
    onclose,
  }: {
    menu: ChildRowMenuState | null;
    /** The child's current record; absent → nothing renders (the host closes the menu). */
    child?: EpicChild;
    /** The epic's children, the child included. */
    siblings?: readonly EpicChild[];
    /** The child as the open-issue list holds it (author, labels, age) for the preview. */
    listed?: Issue;
    sessionInfo?: ChildSessionLookup;
    /** Open the assistant with this question typed in (not sent); absent → no item. */
    onaskassistant?: (question: string) => void;
    onopensession?: (sessionId: string) => void;
    /** Select the blocker's row; absent → no item (the list has no row for it). */
    onjump?: (blocker: number) => void;
    /** The child is itself an epic: its Diagnose, and Import structure when `importable` (an
     *  editable markdown epic). Null → neither. */
    nestedEpic?: { importable: boolean } | null;
    onclose: () => void;
  } = $props();

  let details = $state<{ issue: Issue; x: number; y: number; opener: HTMLElement } | null>(null);
  let diagnosing = $state<{ repoPath: string; parent: number } | null>(null);

  // Each handler runs before the menu closes, so it still reads the menu it was chosen from.
  const model = $derived(
    menu && child
      ? childContextModel({
          repoPath: menu.repoPath,
          parent: menu.parent,
          child,
          siblings,
          sessionInfo,
          actions: {
            ask: onaskassistant ? ask : undefined,
            details: showDetails,
            openSession: onopensession,
            jump: onjump,
            openUrl: (url) => window.open(url, "_blank", "noopener"),
            diagnose: nestedEpic ? diagnose : undefined,
            importStructure: nestedEpic?.importable ? importStructure : undefined,
          },
        })
      : null,
  );

  function ask() {
    if (menu && child) onaskassistant?.(childAskQuestion(menu.repoPath, menu.parent, child));
  }
  function showDetails() {
    if (!menu || !child) return;
    const issue = childAsIssue(child, openBlockers(child, siblings), listed);
    details = { issue, x: menu.x, y: menu.y, opener: menu.opener };
  }
  // A nested epic's own actions act on the child's number — the epic it is.
  function diagnose() {
    if (menu) diagnosing = { repoPath: menu.repoPath, parent: menu.number };
  }
  function importStructure() {
    if (menu) importEpicStructure(menu.repoPath, menu.number);
  }
</script>

{#if menu && model}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    label={m.issuemenu_aria({ number: menu.number })}
    {model}
    opener={menu.opener}
    anchored={menu.anchored}
    returnFocus={menu.returnFocus}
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
