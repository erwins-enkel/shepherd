<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { AutonomyProbe } from "#lib/types.js";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import RepoSettingRow from "./RepoSettingRow.svelte";
  import EgressHostList from "./EgressHostList.svelte";
  import AutonomyProbeStep from "./AutonomyProbeStep.svelte";

  // The body of an autonomous-tier dry-run report (#4598); AutonomyProbeReport loads it. Blocked
  // hosts go through EgressHostList, so a host reaches the repo's extra hosts only on a click.
  let {
    repoPath,
    probe,
    starting,
    canSwitch,
    onallowed,
    onrunagain,
    onswitch,
  }: {
    repoPath: string;
    probe: AutonomyProbe;
    starting: boolean;
    canSwitch: boolean;
    onallowed: () => void;
    onrunagain: () => void;
    onswitch: () => void;
  } = $props();

  const STATUS = {
    running: () => m.autonomy_probe_status_running(),
    reported: () => m.autonomy_probe_status_reported(),
    abandoned: () => m.autonomy_probe_status_abandoned(),
  };

  /** What the server observed that the operator must know first, most severe first. */
  const warnings = $derived.by(() => {
    const out: { text: string; alert: boolean }[] = [];
    if (probe.sandboxApplied !== "autonomous" || !probe.egressApplied)
      out.push({ text: m.autonomy_probe_not_isolated(), alert: true });
    const pub = probe.published;
    if (pub && (pub.branchOnRemote === true || pub.pr))
      out.push({ text: m.autonomy_probe_published(), alert: true });
    const facts = probe.facts;
    if (facts && (facts.commitsAhead === null || facts.dirtyPaths === null))
      out.push({ text: m.autonomy_probe_facts_unknown(), alert: false });
    const commits = facts?.commitsAhead ?? 0;
    const files = facts?.dirtyPaths?.length ?? 0;
    if (commits > 0 || files > 0)
      out.push({ text: m.autonomy_probe_changed({ commits, files }), alert: false });
    return out;
  });
  const pr = $derived(probe.published?.pr ?? null);
  const safePrUrl = $derived(firstSafeHttpUrl(pr?.url));
  const steps = $derived(
    probe.report
      ? [
          { label: m.autonomy_probe_install(), step: probe.report.install },
          { label: m.autonomy_probe_check(), step: probe.report.check },
        ]
      : [],
  );
  const missing = $derived(probe.report?.missingEnv ?? null);
  const openHosts = $derived(
    probe.blocked
      .filter((b) => !b.allowed)
      .map((b) => ({ host: b.host, meta: m.autonomy_probe_blocked_meta() })),
  );
  const allowedHosts = $derived(probe.blocked.filter((b) => b.allowed).map((b) => b.host));
  const done = $derived(probe.status !== "running");
</script>

<RepoSettingRow
  field="autonomyProbe"
  name={m.autonomy_probe_label()}
  desc={STATUS[probe.status]()}
  indent
>
  {#snippet below()}
    <div class="ap" data-testid="autonomy-probe-report">
      {#each warnings as w (w.text)}
        <p class={["ap-warn", { alert: w.alert }]} role={w.alert ? "alert" : undefined}>{w.text}</p>
      {/each}
      {#if pr && safePrUrl}
        <!-- eslint-disable svelte/no-navigation-without-resolve -- external forge URL -->
        <a href={safePrUrl} target="_blank" rel="noreferrer" class="ap-mono">PR #{pr.number}</a>
        <!-- eslint-enable svelte/no-navigation-without-resolve -->
      {:else if pr}
        <span class="ap-mono">PR #{pr.number}</span>
      {/if}
      {#each steps as row (row.label)}
        <AutonomyProbeStep label={row.label} step={row.step} />
      {/each}
      {#if missing}
        <div class="ap-section">
          <span class="ap-title">{m.autonomy_probe_missing_env()}</span>
          {#each missing as miss, i (i)}
            <p class="ap-line">
              {miss.test} <code class="ap-mono">{miss.vars.join(", ")}</code>
              <span class="ap-faint">{miss.evidence}</span>
            </p>
          {:else}
            <p class="ap-faint">{m.autonomy_probe_missing_env_none()}</p>
          {/each}
          {#if missing.length}
            <p class="ap-faint">{m.autonomy_probe_missing_env_hint()}</p>
          {/if}
        </div>
      {/if}
      <div class="ap-section">
        <span class="ap-title">{m.autonomy_probe_blocked()}</span>
        {#if openHosts.length}
          <EgressHostList {repoPath} items={openHosts} {onallowed} />
        {/if}
        {#each allowedHosts as host (host)}
          <p class="ap-faint"><span class="ap-mono">{host}</span> ✓ {m.autonomy_probe_allowed()}</p>
        {:else}
          {#if !openHosts.length}
            <p class="ap-faint">{m.autonomy_probe_blocked_none()}</p>
          {/if}
        {/each}
      </div>
      {#if done}
        <div class="ap-actions">
          {#if canSwitch}
            <button class="bs-btn primary" type="button" onclick={onswitch}>
              {m.autonomy_probe_switch()}
            </button>
          {/if}
          <button class="bs-btn" type="button" disabled={starting} onclick={onrunagain}>
            {m.autonomy_probe_run_again()}
          </button>
        </div>
      {/if}
    </div>
  {/snippet}
</RepoSettingRow>

<style>
  .ap {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 6px;
    font-size: var(--fs-meta);
  }
  .ap-warn {
    margin: 0;
    color: var(--color-muted);
  }
  .ap-warn.alert {
    color: var(--status-warn);
  }
  .ap-section {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .ap-mono {
    font-family: var(--font-mono);
    overflow-wrap: anywhere;
  }
  .ap-title {
    color: var(--color-ink-bright);
  }
  .ap-line,
  .ap-faint {
    margin: 0;
  }
  .ap-faint {
    color: var(--color-faint);
  }
  .ap-actions {
    display: flex;
    gap: 6px;
  }
</style>
