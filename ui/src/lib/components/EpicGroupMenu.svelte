<script lang="ts">
  import type { DrainStatus, Epic, EpicSummary } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { approveEpicNext, importEpic, unqueueEpic, updateEpic } from "#lib/api.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import ContextMenu from "./context-menu/ContextMenu.svelte";
  import { epicContextModel } from "./context-menu/epic-menu";

  // The epic's right-click / long-press menu (epic #3888), in the herd (a group's header or its
  // session-less note) and in the Repos overview (an epic header). It builds the shared epic model
  // and renders the shared ContextMenu, which owns the look, keyboard, dismissal and the two-click.
  // The run actions call the API here, as the epic detail's run area does; a failure is a toast.
  // Start / Resume is offered only where it supersedes no other epic (epicMenuModel) and is sent
  // with noSupersede, so a leader that appeared since is never replaced.
  let {
    repoPath,
    parent,
    title,
    epic = undefined,
    summary = undefined,
    issueUrl = undefined,
    drain = null,
    readOnly = false,
    x,
    y,
    opener = undefined,
    ondetails = undefined,
    onask = undefined,
    ondiagnose,
    onclose,
  }: {
    repoPath: string;
    parent: number;
    title: string;
    /** The epic's record; absent while the Repos overview fetches it — the run and danger blocks
     *  follow once it arrives. */
    epic?: Epic;
    /** The list summary: run status and progress for the context line until the record arrives. */
    summary?: Pick<EpicSummary, "status" | "merged" | "total">;
    /** The Repos row's own issue URL — GitHub's target only while the record loads. */
    issueUrl?: string;
    /** The epic's repo drain status; its run picture decides what can start or unqueue. */
    drain?: DrainStatus | null;
    /** A closed epic shown only to reach a child (#3892): nothing that would run or end it. */
    readOnly?: boolean;
    /** Viewport coordinates of the pointer / long-press that opened the menu. */
    x: number;
    y: number;
    /** The element that opened the menu — framed while open, focused again on close. */
    opener?: HTMLElement;
    /** Shows the epic's details; absent → no item. */
    ondetails?: () => void;
    /** Opens the Operator Assistant with a question about this epic typed in; absent → no item. */
    onask?: () => void;
    ondiagnose: () => void;
    onclose: () => void;
  } = $props();

  // A failed request surfaces as a toast, as in the epic detail. The menu has closed by then.
  function act(call: () => Promise<unknown>, failText: string, key: string) {
    call().catch(() => toasts.info(failText, { alert: true, key }));
  }
  function update(patch: Parameters<typeof updateEpic>[2], opts: { noSupersede?: true } = {}) {
    act(
      () => updateEpic(repoPath, parent, patch, opts),
      m.epic_update_failed(),
      "epic-update-fail",
    );
  }
  // Import answers 200 even when some links couldn't be written — those land in `unresolved`.
  function importStructure() {
    const fail = (text: string) => toasts.info(text, { alert: true, key: "epic-import-fail" });
    importEpic(repoPath, parent)
      .then((r) => {
        if (r.unresolved.length > 0)
          fail(m.epic_import_unresolved({ issues: r.unresolved.map((n) => `#${n}`).join(", ") }));
      })
      .catch(() => fail(m.epic_import_failed()));
  }

  const model = $derived(
    epicContextModel({
      parent,
      title,
      epic,
      summary,
      issueUrl,
      drain,
      readOnly,
      actions: {
        ask: onask,
        details: ondetails,
        diagnose: ondiagnose,
        approve: () =>
          act(
            () => approveEpicNext(repoPath, parent),
            m.epic_approve_failed(),
            "epic-approve-fail",
          ),
        pause: () => update({ status: "paused" }),
        start: () => update({ status: "running" }, { noSupersede: true }),
        unqueue: () =>
          act(() => unqueueEpic(repoPath, parent), m.epic_unqueue_failed(), "epic-unqueue-fail"),
        toggleMode: () => update({ mode: epic?.run.mode === "attended" ? "auto" : "attended" }),
        importStructure,
        openForge: (url) => window.open(url, "_blank", "noopener,noreferrer"),
        end: () =>
          act(
            () => updateEpic(repoPath, parent, { status: "idle" }),
            m.epic_stop_failed(),
            "epic-stop-fail",
          ),
      },
    }),
  );
</script>

<ContextMenu {x} {y} label={m.epicmenu_label()} {model} {opener} {onclose} />
