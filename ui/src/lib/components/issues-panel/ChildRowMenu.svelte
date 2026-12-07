<script lang="ts" module>
  /** An open epic-child menu in the Repos overview, bound to the repo, epic and child it was
   *  opened for and the row or flow card that opened it. */
  export type ChildRowMenuState = {
    repoPath: string;
    parent: number;
    number: number;
    x: number;
    y: number;
    opener: HTMLElement;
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
  import IssueDetailsPopover from "../IssueDetailsPopover.svelte";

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
    onclose: () => void;
  } = $props();

  let details = $state<{ issue: Issue; x: number; y: number; opener: HTMLElement } | null>(null);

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
</script>

{#if menu && model}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    label={m.issuemenu_aria({ number: menu.number })}
    {model}
    opener={menu.opener}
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
