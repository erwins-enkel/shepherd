<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { ProtectedPathProposal } from "#lib/types.js";
  import "../automation-settings/automation-fields.css";

  // One protected-path proposal (#4599): the path, its tier, the merged PRs it came from, and
  // Accept / Reject. Accept is disabled while the list is full.
  let {
    proposal,
    full,
    onaccept,
    onreject,
  }: {
    proposal: ProtectedPathProposal;
    full: boolean;
    onaccept: () => void;
    onreject: () => void;
  } = $props();

  const tierName = $derived(
    proposal.tier === "docs"
      ? m.reposettings_protected_proposals_tier_docs()
      : proposal.tier === "ordinary"
        ? m.reposettings_protected_proposals_tier_ordinary()
        : m.reposettings_protected_proposals_tier_riskiest(),
  );
</script>

<li class="pp-row">
  <span class="pp-path">{proposal.path}</span>
  <span class="pp-tier">{tierName}</span>
  <span class="pp-prs">
    {m.reposettings_protected_proposals_from()}
    {#each proposal.prs as pr (pr.number)}<span class="pp-pr" title={pr.title}>
        #{pr.number}
      </span>{/each}
  </span>
  <span class="pp-actions">
    <button
      class="bs-btn"
      type="button"
      disabled={full}
      aria-label={m.reposettings_protected_proposals_accept_aria({ path: proposal.path })}
      onclick={onaccept}
    >
      {m.reposettings_protected_proposals_accept()}
    </button>
    <button
      class="bs-btn"
      type="button"
      aria-label={m.reposettings_protected_proposals_reject_aria({ path: proposal.path })}
      onclick={onreject}
    >
      {m.reposettings_protected_proposals_reject()}
    </button>
  </span>
</li>

<style>
  .pp-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    font-size: var(--fs-meta);
  }
  .pp-path,
  .pp-pr {
    font-family: var(--font-mono);
    color: var(--color-ink);
    overflow-wrap: anywhere;
  }
  .pp-pr + .pp-pr::before {
    content: ", ";
    font-family: var(--font-sans);
    color: var(--color-faint);
  }
  .pp-tier {
    border: 1px solid var(--color-red);
    color: var(--color-red);
    border-radius: 2px;
    padding: 0 5px;
  }
  .pp-prs {
    color: var(--color-faint);
  }
  .pp-actions {
    display: flex;
    gap: 6px;
    margin-left: auto;
  }
</style>
