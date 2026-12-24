<script lang="ts">
  import type { EpicChild, GitState, Session } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { EPIC_TONE_INK, epicTone, epicToneLabel } from "#lib/epic-tone.js";
  import MachineBadge from "../MachineBadge.svelte";
  import { childJumpSession } from "../epic-child";
  import { stripEpicPrefix } from "../issues-panel";
  import EpicToneGlyph from "./EpicToneGlyph.svelte";
  import SessionJumpChip from "./SessionJumpChip.svelte";

  // What an epic child's list row shows: its status mark, number and title, the way into its
  // session, and below them what it waits on and the slot it holds. The row itself (option
  // role, selection, menu) belongs to IssueListRows.
  let {
    child,
    parent,
    siblings,
    slot,
    mobile,
    sessionInfo = undefined,
    onopensession = undefined,
  }: {
    child: EpicChild;
    parent: number;
    /** The epic's children, the child included. */
    siblings: readonly EpicChild[];
    /** The agent slot the child holds, if any. */
    slot: { index: number; max: number } | null;
    mobile: boolean;
    sessionInfo?: (id: string) => { session: Session; git?: GitState } | null;
    onopensession?: (sessionId: string) => void;
  } = $props();

  const tone = $derived(epicTone(child, siblings, sessionInfo));
  const toneLabel = $derived(epicToneLabel(child, siblings, sessionInfo));
  const jump = $derived(childJumpSession(child, sessionInfo));
</script>

<span class="mark" role="img" aria-label={toneLabel} title={toneLabel}>
  <EpicToneGlyph {tone} />
</span>
<span class="child-body">
  <span class="child-line">
    <span class="num">#{child.number}</span>
    <span class={["title", { merged: tone === "merged" }]}>
      {stripEpicPrefix(child.title, parent)}
    </span>
    {#if child.elsewhere}<MachineBadge host={child.elsewhere.host} />{/if}
    <!-- The task ID jumps into the session. tabindex -1: the list container owns focus;
         the keyboard path is the detail's open button. On a phone a tap opens that detail,
         so the ID stays plain text there rather than a tiny tap target. -->
    {#if jump && onopensession && !mobile}
      {const id = $derived(jump.id)}
      <SessionJumpChip session={jump} tabindex={-1} onopen={() => onopensession(id)} />
    {:else if jump}
      <span class="desig">{jump.desig}</span>
    {/if}
  </span>
  {#if tone === "stuck" || tone === "next" || tone === "waiting"}
    <!-- Hidden from a screen reader: the mark already says it. -->
    <span class="status" style:color={EPIC_TONE_INK[tone]} aria-hidden="true">
      {toneLabel}
    </span>
  {/if}
  {#if slot}
    <span class="status">{m.epic_slot_held({ index: slot.index, max: slot.max })}</span>
  {/if}
</span>

<style>
  /* Beside the first text line of the row (which may wrap below it). */
  .mark {
    display: flex;
    align-items: center;
    height: 1.5em;
  }

  .num {
    font-family: var(--font-mono);
    flex: none;
    color: var(--color-muted);
    font-size: var(--fs-micro);
  }

  /* Wraps in full, as the list's other titles. */
  .title {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  /* Done: steps back behind the open ones. */
  .title.merged {
    color: var(--color-muted);
  }

  .child-body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .child-line {
    display: flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
  }
  .child-line .title {
    flex: 1;
  }

  .desig {
    font-family: var(--font-mono);
    color: var(--color-faint);
    font-size: var(--fs-micro);
    white-space: nowrap;
  }

  /* "hält Platz i/m" (#2620) under the title: neutral — the mark beside the number
     carries the state color. A stopped or waiting child's own line takes its tone's. */
  .status {
    color: var(--color-faint);
    font-size: var(--fs-micro);
  }
</style>
