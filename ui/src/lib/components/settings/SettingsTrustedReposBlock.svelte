<script lang="ts">
  import { onMount } from "svelte";
  import {
    dismissTrustedSandboxRepo,
    getTrustedSandboxRepos,
    type TrustedSandboxRepo,
  } from "#lib/api.js";
  import { repoConfig } from "#lib/reviews.svelte.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { trustedReposMoveExplanation } from "#lib/tooltips/explanations.js";
  import { m } from "#lib/paraglide/messages.js";
  import SettingRow from "./SettingRow.svelte";
  import "./settings-controls.css";

  // Settings › Session "Unconfined repos" (#4586): where this host's bwrap self-test passes, the
  // repos explicitly set to Trusted, drain/auto-merge first (server order). "Move to Standard"
  // is a plain repo-config write that only new spawns read; "Dismiss" hides a repo for good.
  // Renders nothing without a working backend or once the list is empty.
  let { query = "" }: { query?: string } = $props();

  let repos = $state<TrustedSandboxRepo[]>([]);
  let busy = $state<string | null>(null);

  onMount(async () => {
    try {
      const r = await getTrustedSandboxRepos();
      if (r.available) repos = r.repos;
    } catch {
      // best-effort: a nudge that can't load simply doesn't show
    }
  });

  const drop = (repoPath: string) => (repos = repos.filter((r) => r.repoPath !== repoPath));

  async function move(r: TrustedSandboxRepo) {
    busy = r.repoPath;
    const res = await repoConfig.write(r.repoPath, { sandboxProfile: "standard" });
    busy = null;
    if (!res) {
      toasts.info(m.settings_trusted_repos_move_failed({ repo: r.name }), { alert: true });
      return;
    }
    drop(r.repoPath);
    toasts.info(m.settings_trusted_repos_moved({ repo: r.name }));
  }

  async function dismiss(r: TrustedSandboxRepo) {
    busy = r.repoPath;
    try {
      await dismissTrustedSandboxRepo(r.repoPath);
      drop(r.repoPath);
    } catch {
      toasts.info(m.settings_trusted_repos_dismiss_failed({ repo: r.name }), { alert: true });
    } finally {
      busy = null;
    }
  }
</script>

{#if repos.length > 0}
  <div data-testid="settings-trusted-repos">
    <SettingRow
      title={m.settings_trusted_repos_title()}
      description={m.settings_trusted_repos_hint()}
      explanation={trustedReposMoveExplanation()}
      {query}
    >
      {#snippet below()}
        <ul class="list">
          {#each repos as r (r.repoPath)}
            <li data-repo={r.name}>
              <span class="name">{r.name}</span>
              {#if r.autoDrainEnabled}<span class="tag">
                  {m.settings_trusted_repos_drain()}
                </span>{/if}
              {#if r.autoMergeEnabled}<span class="tag">
                  {m.settings_trusted_repos_merge()}
                </span>{/if}
              <span class="act">
                <button
                  type="button"
                  class="set-gbtn"
                  disabled={busy === r.repoPath}
                  aria-label={m.settings_trusted_repos_move_aria({ repo: r.name })}
                  onclick={() => move(r)}
                >
                  {m.settings_trusted_repos_move()}
                </button>
                <button
                  type="button"
                  class="quiet"
                  disabled={busy === r.repoPath}
                  aria-label={m.settings_trusted_repos_dismiss_aria({ repo: r.name })}
                  onclick={() => dismiss(r)}
                >
                  {m.settings_trusted_repos_dismiss()}
                </button>
              </span>
            </li>
          {/each}
        </ul>
      {/snippet}
    </SettingRow>
  </div>
{/if}

<style>
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    width: 100%;
  }
  li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    padding: 6px 0;
    border-top: 1px solid var(--color-line);
  }
  .name {
    font-family: var(--font-mono);
    font-size: var(--fs-meta);
    color: var(--color-ink);
  }
  .tag {
    font-size: var(--fs-micro);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--color-faint);
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    padding: 1px 6px;
  }
  .act {
    margin-left: auto;
    display: flex;
    gap: 6px;
  }
  .quiet {
    background: none;
    border: none;
    padding: 4px 6px;
    font-size: var(--fs-meta);
    color: var(--color-muted);
    cursor: pointer;
  }
  .quiet:hover:not(:disabled) {
    color: var(--color-ink);
  }
  .quiet:disabled {
    cursor: default;
    opacity: 0.5;
  }
</style>
