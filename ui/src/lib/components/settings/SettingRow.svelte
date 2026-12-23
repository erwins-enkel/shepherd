<script lang="ts">
  import type { Snippet } from "svelte";
  import HighlightText from "./HighlightText.svelte";
  import InfoTip from "#lib/components/InfoTip.svelte";
  import type { TooltipExplanation } from "#lib/tooltips/content.js";

  // The aligned setting row from the 5a/5b handoff: title + description on the
  // left, the control on a fixed 200px column on the right, hairline top
  // border, no boxes. On mobile the row stacks (label → description → control)
  // unless `inlineOnMobile` keeps it horizontal (toggle rows). An optional
  // `below` snippet renders full-width under the pair (model meta line,
  // API-key block). `onrowclick` makes the whole row one hit target (toggle
  // rows) — clicks on the inner control itself are left to the control.
  //
  // A toggle row opts OUT of `onrowclick` when its flip is both invisible
  // afterwards and costly to undo — consent, and anything that silently deletes.
  // The widened hit target turns a stray click on the title or description text
  // into a change nothing in the app ever reports back (#2331). Rows whose effect
  // shows up the next time they matter keep it.
  //
  // `explanation` adds an "i" affordance after the title that reveals a structured
  // TooltipExplanation (hover/focus, tap on touch, Esc to dismiss). The visible
  // description must still carry the essentials; the explanation is the detail.
  // `chip` puts a short dependency label after the title ("needs stop classifier").
  let {
    title,
    description = "",
    query = "",
    inlineOnMobile = false,
    onrowclick,
    control,
    below,
    explanation,
    chip,
  }: {
    title: string;
    description?: string;
    query?: string;
    inlineOnMobile?: boolean;
    onrowclick?: () => void;
    control?: Snippet;
    below?: Snippet;
    explanation?: TooltipExplanation;
    chip?: string;
  } = $props();

  function rowClick(e: MouseEvent) {
    if (!onrowclick) return;
    // The real control (switch/select/…) handles its own clicks; forwarding
    // those too would double-toggle. An open `explanation` tooltip is a DOM
    // descendant too (top-layer popover, but events still bubble) and stays open
    // on touch — a tap on its text must not flip the setting.
    if (
      (e.target as HTMLElement).closest(
        "button, select, input, textarea, a, label, [role='tooltip']",
      )
    )
      return;
    onrowclick();
  }
</script>

<div
  class={["srow", { clickable: !!onrowclick, inline: inlineOnMobile }]}
  role="presentation"
  onclick={rowClick}
>
  <div class="main">
    {#if explanation || chip}
      <div class="head">
        <span class="title"><HighlightText text={title} {query} /></span>
        {#if explanation}<InfoTip text={explanation} label={explanation.title} />{/if}
        {#if chip}<span class="chip">{chip}</span>{/if}
      </div>
    {:else}
      <span class="title"><HighlightText text={title} {query} /></span>
    {/if}
    {#if description}
      <span class="desc"><HighlightText text={description} {query} /></span>
    {/if}
  </div>
  {#if control}
    <div class="ctl">{@render control()}</div>
  {/if}
  {#if below}
    <div class="extra">{@render below()}</div>
  {/if}
</div>

<style>
  .srow {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 16px;
    padding: 12px 0;
    border-top: 1px solid var(--color-line);
  }
  .srow.clickable {
    cursor: pointer;
  }
  .main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .title {
    font-size: var(--fs-base);
    color: var(--color-ink-bright);
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
  }
  .chip {
    font-size: var(--fs-micro);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--color-faint);
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    padding: 1px 6px;
  }
  .desc {
    font-size: var(--fs-meta);
    color: var(--color-muted);
    line-height: 1.5;
  }
  .ctl {
    width: 200px;
    box-sizing: border-box;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: flex-end;
  }
  .extra {
    flex-basis: 100%;
    min-width: 0;
  }

  @media (max-width: 768px) {
    .srow:not(.inline) {
      flex-direction: column;
      flex-wrap: nowrap;
      align-items: stretch;
      gap: 8px;
    }
    .srow:not(.inline) .ctl {
      width: 100%;
      justify-content: flex-start;
    }
    .srow.inline {
      min-height: 44px;
      box-sizing: border-box;
      padding: 14px 0;
    }
    .srow.inline .ctl {
      width: auto;
    }
    .title {
      font-size: var(--fs-lg);
    }
    .desc {
      font-size: var(--fs-base);
    }
  }
</style>
