<script lang="ts">
  import type { Issue, Steer } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { relativeTimeAgo } from "#lib/format.js";
  import { getLocale } from "#lib/i18n.js";
  import { clock } from "#lib/now.svelte.js";
  import { lastChange } from "./issues-panel";
  import ContextMenu from "./context-menu/ContextMenu.svelte";
  import { issueMenuModel, type IssueMenuSession } from "./context-menu/issue-menu";
  import type { CtxAt } from "./context-menu/model";
  import IssueDetailsPopover from "./IssueDetailsPopover.svelte";

  // Renders an issue row's right-click context menu + details preview from the
  // parent's menu/details state. Extracted from IssueRow and PromptSources so
  // neither host template carries the two {#if} branches (which push their
  // synthetic <template> over the fallow Tier-1 complexity bar) and the menu +
  // popover wiring lives in one place instead of being duplicated per host.
  let {
    menu,
    details,
    steers,
    session = null,
    onopenissue,
    onshowdetails,
    onsteer,
    onask = undefined,
    onopensession = undefined,
    onclosemenu,
    onclosedetails,
  }: {
    menu:
      | (CtxAt & {
          issue: Issue;
          canSteer: boolean;
          /** An epic parent (New Task lists those too): the context line's chip reads EPIC. */
          epic?: boolean;
        })
      | null;
    details: { issue: Issue; x: number; y: number; opener: HTMLElement } | null;
    steers: Steer[];
    /** The live session working the menu's issue — the host's CURRENT lookup, so an open menu
     *  follows a session that starts or ends. Null → the issue reads as open. */
    session?: IssueMenuSession | null;
    onopenissue: () => void;
    onshowdetails: () => void;
    onsteer: (steer: Steer) => void;
    /** Ask the assistant about the issue; absent → no item. */
    onask?: () => void;
    /** Open the live session; absent → no item. */
    onopensession?: () => void;
    onclosemenu: () => void;
    onclosedetails: () => void;
  } = $props();

  const model = $derived(
    menu &&
      issueMenuModel({
        issue: menu.issue,
        age: relativeTimeAgo(lastChange(menu.issue), clock.current, getLocale()),
        epic: menu.epic,
        steers,
        canSteer: menu.canSteer,
        session,
        actions: {
          ask: onask,
          details: onshowdetails,
          steer: onsteer,
          openSession: onopensession,
          openForge: onopenissue,
        },
      }),
  );
</script>

{#if menu && model}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    label={m.issuemenu_aria({ number: menu.issue.number })}
    {model}
    opener={menu.opener}
    anchored={menu.anchored}
    returnFocus={menu.returnFocus}
    onclose={onclosemenu}
  />
{/if}
{#if details}
  <IssueDetailsPopover
    x={details.x}
    y={details.y}
    issue={details.issue}
    opener={details.opener}
    onclose={onclosedetails}
  />
{/if}
