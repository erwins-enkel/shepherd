<script lang="ts">
  // One entry of the settings nav: a section, or a page nested under it. A tab in the desktop
  // rail, a plain button in the phone's section list.
  import { m } from "#lib/paraglide/messages.js";
  import type { SettingsChildNav, SettingsSectionNav } from "#lib/settings-search.js";
  import HighlightText from "./HighlightText.svelte";
  import StateMark from "./StateMark.svelte";

  let {
    section,
    child,
    on,
    phone,
    query,
    el = $bindable(),
    onpick,
    onkeydown,
  }: {
    section: SettingsSectionNav;
    /** Set for a nested entry; `section` is then its parent. */
    child?: SettingsChildNav;
    on: boolean;
    phone: boolean;
    /** Trimmed search text. */
    query: string;
    el?: HTMLButtonElement | null;
    onpick: () => void;
    onkeydown: (e: KeyboardEvent) => void;
  } = $props();

  const id = $derived(child ? `${section.id}-${child.id}` : section.id);
  const tab = $derived(
    phone
      ? {}
      : {
          role: "tab",
          "aria-selected": on,
          "aria-controls": child
            ? `settings-plugin-page-${child.id}`
            : `settings-panel-${section.id}`,
          tabindex: on ? 0 : -1,
        },
  );
</script>

{#snippet sectionBody()}
  <span
    class="glyph"
    class:red={section.id === "diagnose" && section.alertCount > 0}
    aria-hidden="true"
  >
    {section.glyph}
  </span>
  <span class="ilabel"><HighlightText text={section.label} {query} /></span>
  {#if query && section.matchCount > 0}
    <span class="mcount">{section.matchCount}</span>
  {:else if section.alertCount > 0}
    {#if phone}
      <span class="ichip">
        {section.alertCount === 1
          ? m.settings_diag_issue_one()
          : m.settings_diag_issues({ count: section.alertCount })}
      </span>
    {:else}
      <span class="idot" aria-hidden="true"></span>
    {/if}
  {:else if phone && section.summary}
    <span class="isummary">{section.summary}</span>
  {/if}
  {#if phone}<span class="ichev" aria-hidden="true">›</span>{/if}
{/snippet}

{#snippet childBody(child: SettingsChildNav)}
  <span class="glyph"><StateMark state={child.state} /></span>
  <span class="ilabel"><HighlightText text={child.label} {query} /></span>
  {#if child.stateLabel}<span class="sr">{child.stateLabel}</span>{/if}
  {#if query && child.matchCount > 0}<span class="mcount">{child.matchCount}</span>{/if}
  {#if phone}<span class="ichev" aria-hidden="true">›</span>{/if}
{/snippet}

<button
  type="button"
  id="settings-tab-{id}"
  class={["item", { child, on: !phone && on, alert: !child && section.alertCount > 0 }]}
  {...tab}
  bind:this={el}
  onclick={onpick}
  {onkeydown}
>
  {#if child}{@render childBody(child)}{:else}{@render sectionBody()}{/if}
</button>

<style>
  .item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 14px;
    background: transparent;
    border: 0;
    font: inherit;
    font-size: var(--fs-meta);
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--color-muted);
    cursor: pointer;
    text-align: left;
  }
  /* Nested entry: indented by space alone, in reading case like the names it lists. */
  .item.child {
    padding-left: 28px;
    letter-spacing: normal;
    text-transform: none;
  }
  .item.child .glyph {
    display: inline-flex;
    justify-content: center;
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .item:hover {
    background: var(--color-hover);
    color: var(--color-ink);
  }
  .item.on {
    color: var(--color-ink-bright);
    background: var(--color-sel);
    box-shadow: inset 2px 0 0 var(--color-amber);
  }
  .item:focus-visible {
    outline: 1px solid var(--color-line-bright);
    outline-offset: -2px;
  }
  .glyph {
    width: 14px;
    text-align: center;
    flex-shrink: 0;
  }
  .glyph.red {
    color: var(--color-red);
  }
  .ilabel {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mcount {
    font-size: var(--fs-micro);
    color: var(--color-amber);
    font-variant-numeric: tabular-nums;
  }
  .idot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--color-red);
    flex-shrink: 0;
  }
  .isummary,
  .ichip,
  .ichev {
    display: none;
  }

  @media (max-width: 768px) {
    .item {
      min-height: 52px;
      padding: 0 20px;
      border-bottom: 1px solid var(--color-line);
      font-size: var(--fs-lg);
      letter-spacing: normal;
      text-transform: none;
      color: var(--color-ink);
      gap: 12px;
    }
    .item.child {
      padding-left: 40px;
    }
    .item.alert {
      color: var(--color-ink-bright);
    }
    .glyph {
      width: 18px;
      color: var(--color-muted);
    }
    .isummary {
      display: inline;
      font-size: var(--fs-meta);
      color: var(--color-faint);
      font-variant-numeric: tabular-nums;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 45%;
    }
    .ichip {
      display: inline;
      font-size: var(--fs-meta);
      letter-spacing: 0.1em;
      text-transform: uppercase;
      color: var(--color-red);
      border: 1px solid var(--color-red);
      padding: 1px 8px;
      border-radius: 6px;
      white-space: nowrap;
    }
    .ichev {
      display: inline;
      color: var(--color-faint);
      font-size: var(--fs-base);
    }
    .mcount {
      font-size: var(--fs-meta);
    }
  }

  @media (pointer: coarse) {
    .item {
      min-height: 44px;
    }
  }
</style>
