<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { BacklogProject } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { repoConfig } from "#lib/reviews.svelte.js";
  import { statusTip, type StatusTipParams } from "#lib/tooltips/statusTip.svelte.js";
  import RepoMark from "./RepoMark.svelte";

  let {
    project,
    selected,
    hidden = false,
    onselect,
    onhide,
    onpin,
  }: {
    project: BacklogProject;
    selected: boolean;
    /** Rendered in the dimmed "Hidden" group — the eye control acts as unhide. */
    hidden?: boolean;
    onselect: () => void;
    /** Toggle this repo's hidden state (hide when visible, unhide when in the Hidden group). */
    onhide: () => void;
    /** Toggle this repo's pin (pin to the top group / unpin). */
    onpin: () => void;
  } = $props();

  // The operator's pin (optimistic overlay over the payload baseline), not the MRU pinnedPath.
  const pinned = $derived(repoConfig.isPinned(project.path, project.pinned));

  // Keyboard activation for the role=button row (Enter/Space → select), matching
  // native <button> semantics now that the root is a <div> (a real <button> can't
  // legally nest the eye <button>).
  function onRowKeydown(e: KeyboardEvent) {
    // Only act on keys aimed at the row itself — never when Enter/Space is pressed
    // on the nested eye <button> (whose own activation toggles hide), or the row
    // would steal the keystroke and select instead.
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onselect();
    }
  }

  function onEyeClick(e: MouseEvent) {
    e.stopPropagation(); // never also select the row
    onhide();
  }

  function onPinClick(e: MouseEvent) {
    e.stopPropagation(); // never also select the row
    onpin();
  }

  // Show the repo name (path basename), not the full path — far easier to scan.
  // Fall back to slug/display only if the path has no usable trailing segment.
  const displayName = $derived(
    project.path.replace(/\/+$/, "").split("/").pop() || project.slug || project.display,
  );

  const issuesLabel = $derived(
    project.openIssues != null
      ? m.backlog_tab_issues_count({ count: project.openIssues })
      : m.backlog_tab_issues(),
  );

  const prsLabel = $derived(
    project.openPRs != null
      ? m.backlog_tab_prs_count({ count: project.openPRs })
      : m.backlog_tab_prs(),
  );

  // The row shows open issues · code PRs plus bot-PR notes; the tooltip spells them
  // out. Opens to the right so it never covers — and swallows the hover of —
  // the next row, and a click only selects (no pinned tip over the detail pane).
  const tip = $derived.by((): StatusTipParams => {
    const sections: { label: string; text: string }[] = [];
    const kinds = project.prKinds;
    if (kinds) {
      sections.push({
        label: m.backlog_row_tip_prs_label(),
        text: m.backlog_row_tip_prs_code({ count: kinds.regular }),
      });
      const bots = [
        kinds.dependabot > 0 ? m.prkind_dependabot_title({ count: kinds.dependabot }) : null,
        kinds.release > 0 ? m.prkind_release_title({ count: kinds.release }) : null,
      ].filter((b) => b !== null);
      if (bots.length > 0) {
        sections.push({ label: m.backlog_row_tip_bots_label(), text: bots.join(" · ") });
      }
    } else if (project.openPRs != null) {
      sections.push({
        label: m.backlog_row_tip_prs_label(),
        text: m.backlog_row_tip_prs_open({ count: project.openPRs }),
      });
    }
    return {
      text: {
        title: project.display,
        summary:
          project.openIssues != null
            ? m.backlog_row_tip_issues({ count: project.openIssues })
            : m.backlog_row_tip_issues_unknown(),
        sections,
      },
      placement: "right",
      pinOnClick: false,
      stopClickPropagation: false,
    };
  });
</script>

{#snippet pinGlyph()}
  <!-- outline pin (stroke only) -->
  <svg
    viewBox="0 0 24 24"
    width="1em"
    height="1em"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 17v5" />
    <path
      d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"
    />
  </svg>
{/snippet}

<div
  class={["project-row", { sel: selected, dim: hidden }]}
  role="button"
  tabindex="0"
  onclick={onselect}
  onkeydown={onRowKeydown}
  {@attach fromAction(statusTip, () => tip)}
>
  <div class="row-main">
    <RepoMark path={project.path} name={displayName} favicon={project.faviconUrl} />
    <span class="row-name">{displayName}</span>
    {#if project.kind === "entire"}
      <span class="exp" title={m.projectrow_entire_experimental_title()}>
        {m.projectrow_entire_experimental()}
      </span>
    {/if}
    {#if pinned && !hidden}
      <span class="pin-icon" role="img" aria-label={m.backlog_pinned_label()}>
        {@render pinGlyph()}
      </span>
    {/if}
  </div>
  <!-- One fixed slot: the counts, swapped for the pin + hide actions on hover /
       focus-within (fine pointers). Both are stacked in the same grid cell so the
       slot keeps its width and the name never reflows. -->
  <div class="row-slot">
    <div class="row-counts">
      <span class="count-item" aria-label={issuesLabel}>{project.openIssues ?? "—"}</span>
      <span class="sep" aria-hidden="true">·</span>
      {#if project.prKinds}
        <span
          class={["count-item count-prs", { prom: project.prKinds.regular > 0 }]}
          aria-label={m.backlog_code_prs_count({ count: project.prKinds.regular })}
        >
          {project.prKinds.regular}
        </span>
        {#if project.prKinds.dependabot > 0}
          <span
            class="bot-note"
            aria-label={m.prkind_dependabot_title({ count: project.prKinds.dependabot })}
          >
            {m.prkind_dependabot_badge({ count: project.prKinds.dependabot })}
          </span>
        {/if}
        {#if project.prKinds.release > 0}
          <span
            class="bot-note"
            aria-label={m.prkind_release_title({ count: project.prKinds.release })}
          >
            {m.prkind_release_badge({ count: project.prKinds.release })}
          </span>
        {/if}
      {:else}
        <span
          class={["count-item count-prs", { prom: (project.openPRs ?? 0) > 0 }]}
          aria-label={prsLabel}
        >
          {project.openPRs ?? "—"}
        </span>
      {/if}
    </div>
    <div class="row-actions">
      {#if !hidden}
        <button
          class={["row-pin", { on: pinned }]}
          type="button"
          onclick={onPinClick}
          aria-pressed={pinned}
          title={pinned ? m.backlog_unpin_repo() : m.backlog_pin_repo()}
          aria-label={pinned ? m.backlog_unpin_repo() : m.backlog_pin_repo()}
        >
          {@render pinGlyph()}
        </button>
      {/if}
      <button
        class="row-hide"
        type="button"
        onclick={onEyeClick}
        title={hidden ? m.backlog_unhide_repo() : m.backlog_hide_repo()}
        aria-label={hidden ? m.backlog_unhide_repo() : m.backlog_hide_repo()}
      >
        {#if hidden}
          <!-- eye (open): unhide -->
          <svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true">
            <path
              d="M12 5c-5 0-9.27 3.11-11 7.5C2.73 16.89 7 20 12 20s9.27-3.11 11-7.5C21.27 8.11 17 5 12 5zm0 12.5a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"
            />
          </svg>
        {:else}
          <!-- eye-off: hide -->
          <svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true">
            <path
              d="M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.44-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C9.74 7.13 10.35 7 12 7zM2.71 3.16a.996.996 0 0 0 0 1.41l1.97 1.97A11.86 11.86 0 0 0 1 12.5C2.73 16.89 7 20 12 20c1.52 0 2.97-.3 4.31-.82l2.72 2.72a.996.996 0 1 0 1.41-1.41L4.13 3.16a.996.996 0 0 0-1.42 0zM12 17c-2.76 0-5-2.24-5-5 0-.77.18-1.5.49-2.14l1.57 1.57c-.03.18-.06.37-.06.57a3 3 0 0 0 3 3c.2 0 .38-.03.57-.07l1.57 1.57c-.65.32-1.37.5-2.14.5z"
            />
          </svg>
        {/if}
      </button>
    </div>
  </div>
</div>

<style>
  .project-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    width: 100%;
    min-height: 30px;
    padding: 0 4px 0 8px;
    border: 1px solid transparent;
    border-radius: 2px;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition:
      border-color 0.12s,
      background 0.12s;
  }

  .project-row:hover {
    border-color: var(--color-line);
    background: var(--color-hover);
  }

  .project-row:focus-visible {
    outline: 1px solid var(--color-line-bright);
    outline-offset: -1px;
  }

  .project-row.sel {
    border-color: var(--color-line-bright);
    background: var(--color-sel);
  }

  /* dimmed row in the Hidden group — reads as parked, not active */
  .project-row.dim {
    opacity: 0.55;
  }
  .project-row.dim .row-name {
    color: var(--color-ink);
    font-weight: 400;
  }

  /* Counts ↔ actions share one grid cell (fixed slot width). Fine pointers: counts
     by default, the pin + hide actions on row hover / focus-within (keyboard focus on
     the row or a button reveals them, so they stay reachable). Coarse (touch)
     pointers can't hover: both sit side by side, actions always shown. */
  .row-slot {
    display: grid;
    align-items: center;
    justify-items: end;
    flex-shrink: 0;
  }
  .row-slot > * {
    grid-area: 1 / 1;
  }

  .row-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.12s;
  }
  .row-counts {
    transition: opacity 0.12s;
  }
  .project-row:hover .row-actions,
  .project-row:focus-within .row-actions,
  /* in the Hidden group the unhide control is the primary affordance — always lit */
  .project-row.dim .row-actions {
    opacity: 1;
    pointer-events: auto;
  }
  .project-row:hover .row-counts,
  .project-row:focus-within .row-counts,
  .project-row.dim .row-counts {
    opacity: 0;
    /* the stacked, faded counts must not swallow clicks meant for the actions */
    pointer-events: none;
  }

  .row-pin,
  .row-hide {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    background: none;
    border: none;
    padding: 2px;
    color: var(--color-faint);
    font-size: var(--fs-base);
    cursor: pointer;
    transition: color 0.12s;
  }
  .row-pin:focus-visible,
  .row-hide:focus-visible {
    outline: 1px solid var(--color-line-bright);
    outline-offset: -1px;
  }
  .row-pin:hover,
  .row-pin.on {
    color: var(--color-amber);
  }
  .row-hide:hover {
    color: var(--color-red);
  }
  .project-row.dim .row-hide {
    color: var(--color-muted);
  }
  .project-row.dim .row-hide:hover {
    color: var(--color-ink-bright);
  }

  @media (pointer: coarse) {
    .row-slot {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .row-actions,
    .row-counts,
    .project-row:hover .row-counts,
    .project-row:focus-within .row-counts {
      opacity: 1;
    }
    .project-row.dim .row-counts {
      display: none;
    }
    .row-pin,
    .row-hide {
      min-width: 44px;
      min-height: 44px;
    }
  }

  .row-main {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1;
  }

  .row-name {
    font-family: var(--font-mono);
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
    font-weight: 500;
    letter-spacing: 0.03em;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .exp {
    flex-shrink: 0;
    color: var(--color-muted);
    font-size: var(--fs-micro);
  }

  .pin-icon {
    display: inline-flex;
    align-items: center;
    color: var(--color-amber);
    font-size: var(--fs-base);
    flex-shrink: 0;
  }

  .pin-icon svg {
    vertical-align: -0.125em;
  }

  .row-counts {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
    font-size: var(--fs-meta);
    color: var(--color-muted);
    letter-spacing: 0.04em;
    font-variant-numeric: tabular-nums;
  }

  .count-item {
    font-family: var(--font-mono);
  }

  .sep {
    color: var(--color-faint);
  }

  .count-prs.prom {
    color: var(--color-ink-bright);
    font-weight: 500;
  }

  .bot-note {
    font-size: var(--fs-micro);
  }
</style>
