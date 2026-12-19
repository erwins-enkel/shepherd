<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { AgentProvider, Session } from "#lib/types.js";
  import TaskIdMenu from "./TaskIdMenu.svelte";
  import RecommendDialog from "./RecommendDialog.svelte";
  import { qualifiedDesig } from "#lib/remote-sessions.js";
  import { getSessionScratchpadRoot } from "#lib/api.js";

  // The task designation rendered as a button. Clicking it opens a small menu:
  // copy the id, or run a next-prompt recommendation (Opus / GPT-5.5) that analyzes
  // the session's recent terminal history via a transient second agent. Sits above
  // the card's full-area .unit-hit/.tile-hit overlay (position:relative + z-index)
  // with stopPropagation, so its click is its own and doesn't also select the card.
  let {
    session,
    id,
  }: {
    session: Session;
    /** Optional DOM id (the tile's aria-describedby chain references it). */
    id?: string;
  } = $props();

  let btnEl = $state<HTMLButtonElement>();
  let menu = $state<{ anchor: DOMRect } | null>(null);
  let recommend = $state<{ provider: AgentProvider; model: string } | null>(null);
  let copied = $state<string | null>(null);
  const designation = $derived(qualifiedDesig(session));
  // Only the local server can resolve a scratchpad, and only a Claude agent writes one.
  const canCopyScratchpad = $derived(
    !!session.claudeSessionId && (session.agentProvider ?? "claude") === "claude" && !session.host,
  );

  function flash(msg: string) {
    copied = msg;
    setTimeout(() => (copied = null), 1500);
  }

  function toggleMenu(e: MouseEvent) {
    e.stopPropagation();
    if (menu) {
      menu = null;
      return;
    }
    if (btnEl) menu = { anchor: btnEl.getBoundingClientRect() };
  }

  async function copyId() {
    menu = null;
    // Copy the task's own identifying facts (built straight from the session prop),
    // not just the bare desig — so an agent it's pasted into knows what the task is
    // and where its work lives without researching. Names/designations are data, so
    // the label is assembled here; only the chrome words are translated.
    const label = session.name ? `${designation} (${session.name})` : designation;
    const branch = session.branch ?? "—";
    // Non-isolated sessions work in the repo itself (worktreePath === repoPath), so the
    // worktree segment would just repeat the repo path — drop it in that case.
    const text = !session.isolated
      ? m.taskid_copy_payload_inrepo({ label, repoPath: session.repoPath, branch })
      : m.taskid_copy_payload({
          label,
          repoPath: session.repoPath,
          branch,
          worktreePath: session.worktreePath,
        });
    try {
      await navigator.clipboard.writeText(text);
      flash(m.taskid_copied());
    } catch {
      // clipboard blocked (insecure context / denied) — fail quietly.
    }
  }

  async function copyWorktree() {
    menu = null;
    try {
      await navigator.clipboard.writeText(session.worktreePath);
      flash(m.taskid_path_copied());
    } catch {
      // clipboard blocked — fail quietly, like Copy ID.
    }
  }

  async function copyScratchpad() {
    menu = null;
    const path = getSessionScratchpadRoot(session.id);
    try {
      // Safari drops the click's user activation across an await, so hand the clipboard a
      // pending item instead of awaiting the fetch first; writeText is the fallback.
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
        const blob = path.then((p) => new Blob([p], { type: "text/plain" }));
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      } else {
        await navigator.clipboard.writeText(await path);
      }
      flash(m.taskid_path_copied());
    } catch {
      // fetch failed or clipboard blocked — fail quietly, like Copy ID.
    }
  }

  function startRecommend(provider: AgentProvider, model: string) {
    menu = null;
    recommend = { provider, model };
  }
</script>

<button
  bind:this={btnEl}
  {id}
  type="button"
  class="desig-btn"
  class:desig-remote={!!session.host}
  class:open={!!menu}
  title={m.taskid_button_title({ desig: designation })}
  aria-label={m.taskid_button_title({ desig: designation })}
  aria-haspopup="menu"
  aria-expanded={!!menu}
  onclick={toggleMenu}
>
  {designation}
</button>
{#if copied}
  <span class="sr-only" role="status" aria-live="polite">{copied}</span>
{/if}

{#if menu}
  <TaskIdMenu
    anchor={menu.anchor}
    opener={btnEl}
    oncopy={copyId}
    oncopyworktree={copyWorktree}
    oncopyscratchpad={canCopyScratchpad ? copyScratchpad : undefined}
    onrecommend={startRecommend}
    onclose={() => (menu = null)}
  />
{/if}

{#if recommend}
  <RecommendDialog
    sessionId={session.id}
    provider={recommend.provider}
    model={recommend.model}
    onclose={() => (recommend = null)}
  />
{/if}

<style>
  /* Inherits the surrounding meta typography (color/size/spacing) so it reads as the
     quiet designation it replaces, while being a real, focusable control raised above
     the card's hit overlay. */
  .desig-btn {
    position: relative;
    z-index: 1;
    appearance: none;
    border: 0;
    margin: 0;
    padding: 1px 3px;
    background: transparent;
    color: var(--color-faint);
    font: inherit;
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    line-height: inherit;
    cursor: pointer;
    border-radius: 2px;
    flex-shrink: 0;
  }
  .desig-btn:hover,
  .desig-btn.open {
    color: var(--color-ink-bright);
    background: var(--color-hover);
  }
  .desig-remote {
    text-transform: none;
    letter-spacing: 0.08em;
  }
  .desig-btn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
    color: var(--color-ink-bright);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
</style>
