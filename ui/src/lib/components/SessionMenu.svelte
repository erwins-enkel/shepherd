<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import ContextMenu from "./context-menu/ContextMenu.svelte";
  import { sessionContextModel, type SessionMenuInput } from "./context-menu/session-menu";
  import { repoMenuStatus, trackRepoMenuStatus } from "./repo-settings/repo-menu-status.svelte";

  // The session menu (epic #3888) on a herd card and a Done row: the host resolves which actions
  // apply (absent → no item) and this builds the shared model and renders the shared ContextMenu,
  // which owns the look, keyboard, dismissal and the two-click. With `repoPath` and a "Repo
  // settings …" action it also reads the repo's short status for the lines under that item.
  let {
    x,
    y,
    opener = undefined,
    input,
    repoPath = undefined,
    onclose,
  }: {
    /** Viewport coordinates of the right-click / long-press that opened the menu. */
    x: number;
    y: number;
    /** The row that opened the menu: framed while open, focused again on close. */
    opener?: HTMLElement;
    input: Omit<SessionMenuInput, "repoStatus">;
    /** The session's repo: the short status under "Repo settings …" is read for it. */
    repoPath?: string;
    onclose: () => void;
  } = $props();

  const statusPath = $derived(input.actions.repoSettings ? repoPath : undefined);
  trackRepoMenuStatus(() => statusPath);
  const model = $derived(
    sessionContextModel({
      ...input,
      repoStatus: statusPath ? repoMenuStatus(statusPath) : undefined,
    }),
  );
</script>

<ContextMenu {x} {y} label={m.cardmenu_label()} {model} {opener} {onclose} />
