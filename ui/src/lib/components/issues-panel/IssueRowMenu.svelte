<script lang="ts" module>
  import type { Issue } from "#lib/types.js";
  import type { CtxAt } from "../context-menu/model";

  /** An open single-issue menu in the Repos overview, bound to the repo and the row (or detail ⋯)
   *  that opened it. */
  export type IssueRowMenuState = CtxAt & {
    repoPath: string;
    issue: Issue;
  };
</script>

<script lang="ts">
  import type { Steer } from "#lib/types.js";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import IssueMenuLayer from "../IssueMenuLayer.svelte";
  import type { IssueMenuSession } from "../context-menu/issue-menu";

  // The single-issue menu (#3889) and the details preview it opens — from the issue's list row
  // and from the detail's ⋯ (#3893). A layer like EpicRowMenu and ChildRowMenu, so IssuesPanel
  // owns every row menu and renders one tag each.
  let {
    menu,
    steers,
    session = null,
    oninject = undefined,
    onask = undefined,
    onopensession = undefined,
    onclose,
  }: {
    menu: IssueRowMenuState | null;
    steers: Steer[];
    /** The live session working the menu's issue — the host's CURRENT lookup, so an open menu
     *  follows a session that starts or ends. */
    session?: IssueMenuSession | null;
    /** Inject a steer into the New Task dialog; absent → no steer items. */
    oninject?: (issue: Issue, steer: Steer) => void;
    /** Ask the assistant about the issue; `hasSession` picks the running question. Absent → no
     *  item. */
    onask?: (issue: Issue, hasSession: boolean) => void;
    onopensession?: (sessionId: string) => void;
    onclose: () => void;
  } = $props();

  let details = $state<{ issue: Issue; x: number; y: number; opener: HTMLElement } | null>(null);

  // Each handler runs before the menu closes, so it still reads the menu it was chosen from. Ask
  // and Open session read the session at selection time, in case it ended since the last render.
  function showDetails() {
    if (menu) details = { issue: menu.issue, x: menu.x, y: menu.y, opener: menu.opener };
  }
  function openIssue() {
    const url = firstSafeHttpUrl(menu?.issue.url);
    if (url) window.open(url, "_blank", "noopener");
  }
  function pickSteer(steer: Steer) {
    if (menu) oninject?.(menu.issue, steer);
  }
  function askAssistant() {
    if (menu) onask?.(menu.issue, session != null);
  }
  function openSession() {
    if (session) onopensession?.(session.id);
  }
</script>

<IssueMenuLayer
  menu={menu && { ...menu, canSteer: oninject != null }}
  {details}
  {steers}
  {session}
  onopenissue={openIssue}
  onshowdetails={showDetails}
  onsteer={pickSteer}
  onask={onask ? askAssistant : undefined}
  onopensession={onopensession ? openSession : undefined}
  onclosemenu={onclose}
  onclosedetails={() => (details = null)}
/>
