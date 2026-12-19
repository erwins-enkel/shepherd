<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import { proposeProtectedPaths } from "#lib/api.js";
  import { checkProtectedPath } from "#lib/list-entries.js";
  import type { ProtectedPathProposal } from "#lib/types.js";
  import { useRepoConfig } from "./repo-config-editor.svelte.js";
  import ProtectedPathProposalRow from "./ProtectedPathProposalRow.svelte";
  import "../automation-settings/automation-fields.css";

  // #4599: seed the protected-path list from evidence. A transient classifier sorts the last N
  // merged PRs into risk tiers; the riskiest tier's uncovered files come back as proposals. Only
  // Accept writes (the list in force + the path); Reject and ignoring leave the list untouched.
  let { repoPath }: { repoPath: string } = $props();
  const repoConfig = useRepoConfig();

  const LIMIT_MIN = 5;
  const LIMIT_MAX = 100;
  const uid = $props.id();

  let limit = $state(30);
  let busy = $state(false);
  let proposals = $state<ProtectedPathProposal[] | null>(null);
  let scanned = $state(0);
  let note = $state("");

  // A local-only repo's forge lists no merged PRs, so there is nothing to propose from.
  const lightweight = $derived(repoConfig.repoModeFor(repoPath) === "lightweight");
  const list = $derived(repoConfig.protectedPathsFor(repoPath));
  // The server keeps at most 100 protected paths (#4587).
  const full = $derived(list.length >= 100);

  async function run() {
    const n = Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.round(Number(limit) || 30)));
    limit = n;
    busy = true;
    note = "";
    proposals = null;
    try {
      const res = await proposeProtectedPaths(repoPath, n);
      if (res.status === "ok") {
        proposals = res.proposals;
        scanned = res.scanned;
      } else {
        note =
          res.cause === "timeout"
            ? m.reposettings_protected_proposals_timeout()
            : m.reposettings_protected_proposals_unavailable();
      }
    } catch (e) {
      note = m.reposettings_protected_proposals_error({
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      busy = false;
    }
  }

  // A failure, or "nothing found" once a run came back empty (malformed classifier output too).
  const status = $derived(
    note ||
      (proposals?.length === 0 ? m.reposettings_protected_proposals_empty({ count: scanned }) : ""),
  );

  const drop = (path: string) => (proposals = (proposals ?? []).filter((p) => p.path !== path));

  async function accept(path: string) {
    const check = checkProtectedPath(path, list);
    if (!check.ok && check.reason !== "duplicate") return;
    // A failed write rolls back and returns null: keep the row so the operator can retry.
    if (check.ok && !(await repoConfig.setProtectedPaths(repoPath, [...list, check.value]))) {
      note = m.reposettings_protected_proposals_accept_failed({ path });
      return;
    }
    note = "";
    drop(path);
  }
</script>

{#if !lightweight}
  <div class="pp" role="group" aria-label={m.reposettings_protected_proposals_name()}>
    <p class="pp-desc">{m.reposettings_protected_proposals_desc()}</p>
    <div class="pp-run">
      <label class="pp-limit" for="{uid}-limit">{m.reposettings_protected_proposals_limit()}</label>
      <input
        id="{uid}-limit"
        class="afield-num"
        type="number"
        min={LIMIT_MIN}
        max={LIMIT_MAX}
        bind:value={limit}
        disabled={busy}
      />
      <button class="bs-btn" type="button" disabled={busy} onclick={run}>
        {busy
          ? m.reposettings_protected_proposals_running()
          : m.reposettings_protected_proposals_run()}
      </button>
    </div>
    {#if status}<p class="pp-note" role="status">{status}</p>{/if}
    {#if proposals?.length}
      {#if full}<p class="pp-note">{m.reposettings_protected_proposals_full()}</p>{/if}
      <ul class="pp-list">
        {#each proposals as p (p.path)}
          <ProtectedPathProposalRow
            proposal={p}
            {full}
            onaccept={() => accept(p.path)}
            onreject={() => drop(p.path)}
          />
        {/each}
      </ul>
    {/if}
  </div>
{/if}

<style>
  .pp {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 10px;
  }
  .pp-desc,
  .pp-note {
    margin: 0;
    font-size: var(--fs-meta);
    color: var(--color-faint);
  }
  .pp-run {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .pp-limit {
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  .pp-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
</style>
