<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { Session, RecapVerdict } from "#lib/types.js";
  import { recaps } from "#lib/recaps.svelte.js";
  import { formatAgo } from "#lib/format.js";
  import { m } from "#lib/paraglide/messages.js";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import SessionMenu from "../SessionMenu.svelte";
  import { sessionMenuState, type SessionMenuInput } from "../context-menu/session-menu";
  import { longPress } from "../longpress";

  let {
    doneList,
    doneSelectedId,
    ondoneselect,
    onbringback,
    onaskassistant,
    onjumpissue = undefined,
    nowMs,
  }: {
    doneList: Session[];
    doneSelectedId: string | null;
    ondoneselect?: (id: string) => void;
    // when provided, right-click / long-press on a row opens a menu with "Bring back"
    onbringback?: (id: string) => void;
    // when provided, the same menu offers "Ask the assistant" about the row's desig
    onaskassistant?: (desig: string) => void;
    /** "Go to #N" (#3892): open the Repos overview on the row's issue. Absent → no item. */
    onjumpissue?: (repoPath: string, issueNumber: number, epicParent: number | null) => void;
    nowMs: number;
  } = $props();

  // Row context menu (right-click on desktop, long-press on touch) — the session menu UnitRow
  // opens, for a finished session: ask, bring back, go to its issue, open the PR it ended with.
  // Row buttons by id: the long-press callback carries only coords, and the menu returns focus to
  // the row that opened it. The row's session is looked up live while the menu is open.
  const rowEls: Record<string, HTMLButtonElement | null> = {};
  let menu = $state<{ id: string; x: number; y: number; opener?: HTMLElement } | null>(null);
  const menuSession = $derived(menu ? doneList.find((s) => s.id === menu!.id) : undefined);
  $effect(() => {
    if (menu && !menuSession) menu = null; // the row left the list
  });
  const prUrlOf = (s: Session) => (s.prNumber != null ? firstSafeHttpUrl(s.prUrl) : null);
  const canJump = (s: Session) => !!onjumpissue && s.issueNumber != null;
  const hasMenu = (s: Session) => !!onbringback || !!onaskassistant || canJump(s) || !!prUrlOf(s);
  // Returns whether a menu opened, so the long-press knows to swallow the trailing tap.
  function openMenuAt(s: Session, x: number, y: number): boolean {
    if (menu || !hasMenu(s)) return false;
    menu = { id: s.id, x, y, opener: rowEls[s.id] ?? undefined };
    return true;
  }
  function onContextMenu(e: MouseEvent, s: Session) {
    if (!hasMenu(s)) return; // nothing to offer → leave native menu
    e.preventDefault();
    openMenuAt(s, e.clientX, e.clientY);
  }
  function menuInput(s: Session): Omit<SessionMenuInput, "repoStatus"> {
    const prUrl = prUrlOf(s);
    const issue = s.issueNumber;
    return {
      desig: s.desig,
      title: s.name || s.prompt,
      state: sessionMenuState({
        status: "archived",
        readyToMerge: false,
        idleSince: s.archivedAt ?? s.updatedAt,
        nowMs,
      }),
      issueNumber: s.issueNumber,
      prNumber: prUrl ? s.prNumber : null,
      actions: {
        ask: onaskassistant ? () => onaskassistant(s.desig) : undefined,
        bringBack: onbringback ? () => onbringback(s.id) : undefined,
        jump:
          onjumpissue && issue != null
            ? () => onjumpissue(s.repoPath, issue, s.epicParent ?? null)
            : undefined,
        openPr: prUrl ? () => window.open(prUrl, "_blank", "noopener,noreferrer") : undefined,
      },
    };
  }

  // Done lens row chrome: a finished session's recap verdict drives a small chip.
  // Semantic colors mirror SessionRecap/DoneRecapPanel (green = genuinely READY only;
  // parked = muted, not slate — 3.0:1 fails AA here; needs-attention = amber).
  const VERDICT_COLOR: Record<RecapVerdict, string> = {
    ready: "var(--color-green)",
    parked: "var(--color-muted)",
    needs_attention: "var(--color-amber)",
  };

  function verdictLabel(v: RecapVerdict): string {
    if (v === "ready") return m.recap_verdict_ready();
    if (v === "parked") return m.recap_verdict_parked();
    return m.recap_verdict_needs_attention();
  }

  // last path segment of a repoPath, for the done row's repo label
  function repoBasename(p: string): string {
    return p.split("/").filter(Boolean).at(-1) ?? p;
  }
</script>

{#if doneList.length === 0}
  <div class="empty micro static">{m.herd_done_empty()}</div>
{:else}
  {#each doneList as ds (ds.id)}
    {const r = $derived(recaps.map[ds.id])}
    <button
      bind:this={rowEls[ds.id]}
      type="button"
      class={["done-row", { sel: ds.id === doneSelectedId }]}
      data-unit-id={ds.id}
      onclick={() => ondoneselect?.(ds.id)}
      oncontextmenu={(e) => onContextMenu(e, ds)}
      {@attach fromAction(longPress, () => ({ onTrigger: (x, y) => openMenuAt(ds, x, y) }))}
    >
      <div class="done-row-top">
        <span class="done-desig">{ds.desig}</span>
        <span class="done-repo" title={ds.repoPath}>{repoBasename(ds.repoPath)}</span>
        {#if r?.state === "ready" && r.verdict}
          <span class="done-verdict" style:color={VERDICT_COLOR[r.verdict]}>
            {verdictLabel(r.verdict)}
          </span>
        {/if}
        <span class="done-ago">
          {m.done_recap_finished({
            ago: formatAgo(nowMs - (ds.archivedAt ?? ds.updatedAt)),
          })}
        </span>
      </div>
      <span class="done-snippet">{r?.state === "ready" ? r.headline : ds.name || ds.prompt}</span>
    </button>
  {/each}
{/if}
{#if menu && menuSession}
  <SessionMenu
    x={menu.x}
    y={menu.y}
    opener={menu.opener}
    input={menuInput(menuSession)}
    onclose={() => (menu = null)}
  />
{/if}

<style>
  .micro {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }

  .empty {
    width: 100%;
    padding: 24px 14px;
    text-align: center;
    color: var(--color-faint);
    border: 0;
    background: none;
    font-family: inherit;
    cursor: pointer;
    transition: color 0.12s ease;
  }
  .empty:hover {
    color: var(--color-ink);
  }
  .empty.static {
    cursor: default;
  }
  .empty.static:hover {
    color: var(--color-faint);
  }

  /* Done-lens row: a finished session, picked to show its recap in the main panel.
     Borrows the rail's row rhythm/tokens; selection mirrors UnitRow's .sel cue. */
  .done-row {
    display: flex;
    flex-direction: column;
    gap: 3px;
    width: 100%;
    text-align: left;
    border: 1px solid transparent;
    background: none;
    font-family: inherit;
    cursor: pointer;
    padding: 8px 10px;
    transition:
      border-color 0.12s ease,
      background 0.12s ease;
  }
  .done-row:hover {
    border-color: var(--color-line);
    background: var(--color-hover);
  }
  .done-row:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .done-row.sel {
    border-color: var(--color-line-bright);
    background: var(--color-sel);
  }
  .done-row-top {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .done-desig {
    font-family: var(--font-mono);
    font-size: var(--fs-meta);
    color: var(--color-ink-bright);
    font-weight: 600;
  }
  .done-repo {
    font-size: var(--fs-micro);
    color: var(--color-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .done-verdict {
    font-size: var(--fs-micro);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    flex-shrink: 0;
  }
  .done-ago {
    margin-left: auto;
    flex-shrink: 0;
    font-size: var(--fs-micro);
    color: var(--color-faint);
  }
  .done-snippet {
    font-size: var(--fs-meta);
    color: var(--color-ink);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
