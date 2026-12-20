<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";

  let {
    href,
    number,
    title = null,
    touch = false,
  }: {
    /** The linked issue's URL, already passed through `firstSafeHttpUrl`. */
    href: string;
    number: number;
    /** The issue's title when the launch recorded it; null shows the number alone. */
    title?: string | null;
    /** Any touch device: 44px target. */
    touch?: boolean;
  } = $props();
</script>

<!-- The merge row's slot while there is no PR (or artifact): the session's backlog issue, one line. -->
<section
  class={["issue-row", { touch }]}
  aria-label={m.gitrail_issue_label({ number })}
  data-swipe-ignore
>
  <div class="issue-head">
    <span class="issue-label">{m.tasktip_issue()}</span>
    <span class="issue-num">#{number}</span>
    {#if title}<span class="issue-title" {title}>{title}</span>{/if}
  </div>
  <!-- eslint-disable svelte/no-navigation-without-resolve -- external git-host URL, not an app route -->
  <a
    class="gbtn"
    {href}
    target="_blank"
    rel="noopener"
    aria-label={m.gitrail_issue_label({ number })}
  >
    {m.gitrail_open_issue()}
  </a>
  <!-- eslint-enable svelte/no-navigation-without-resolve -->
</section>

<style>
  /* The merge row's flat band (PrActionRow / ArtifactRow): head ground, top hairline. */
  .issue-row {
    flex: none;
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 6px 10px 6px 14px;
    background: var(--color-head);
    border-top: 1px solid var(--color-line);
    min-width: 0;
  }
  .issue-head {
    flex: 1;
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
  }
  .issue-label {
    flex: none;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    font-weight: 500;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .issue-num {
    flex: none;
    font-family: var(--font-mono);
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
  }
  .issue-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-ink);
    font-size: var(--fs-base);
  }

  /* .gbtn recipe (/design-system), as in PrActionRow */
  .gbtn {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 32px;
    padding: 0 12px;
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    text-decoration: none;
    white-space: nowrap;
    cursor: pointer;
    box-sizing: border-box;
    transition:
      border-color 0.12s,
      color 0.12s,
      background 0.12s;
  }
  .gbtn:hover {
    border-color: var(--color-amber);
    color: var(--color-amber);
    background: var(--color-hover);
  }
  .gbtn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .issue-row.touch .gbtn {
    min-height: var(--mobile-actionbar-hit);
  }
</style>
