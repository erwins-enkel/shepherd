<script lang="ts">
  import { onDestroy } from "svelte";
  import { getAutonomyProbe } from "#lib/api.js";
  import type { AutonomyProbe } from "#lib/types.js";
  import { useRepoConfig } from "./repo-config-editor.svelte.js";
  import AutonomyProbeBody from "./AutonomyProbeBody.svelte";
  const repoConfig = useRepoConfig();

  // The autonomous-tier dry run's report (#4598): loads the repo's latest probe and polls while it
  // runs; AutonomyProbeBody renders it. Renders nothing before the repo's first probe.
  let {
    repoPath,
    reload = 0,
    starting = false,
    canSwitch = true,
    onrunagain,
    onswitch,
  }: {
    repoPath: string;
    /** Bumped by the host after it started a probe, so the report reloads at once. */
    reload?: number;
    /** A start is pending: Run again stays disabled. */
    starting?: boolean;
    /** Offer "Switch to Autonomous" (false once the repo already is). */
    canSwitch?: boolean;
    onrunagain: () => void;
    onswitch: () => void;
  } = $props();

  const POLL_MS = 5_000;
  let probe = $state<AutonomyProbe | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let seq = 0;

  async function load(repo: string) {
    const mine = ++seq;
    if (timer) clearTimeout(timer);
    timer = null;
    try {
      const p = await getAutonomyProbe(repo);
      if (mine !== seq) return;
      probe = p;
    } catch {
      // best-effort: guidance only — keep the last reading, try again on the next tick.
    }
    if (mine === seq && probe?.status === "running") timer = setTimeout(() => load(repo), POLL_MS);
  }

  // Reload when the repo changes, the host started a probe, or the extra hosts changed (an
  // allowed host flips to ✓).
  $effect(() => {
    void reload;
    void repoConfig.egressExtraHostsFor(repoPath);
    void load(repoPath);
  });
  onDestroy(() => {
    seq++;
    if (timer) clearTimeout(timer);
  });
</script>

{#if probe}
  <AutonomyProbeBody
    {repoPath}
    {probe}
    {starting}
    {canSwitch}
    onallowed={() => load(repoPath)}
    {onrunagain}
    {onswitch}
  />
{/if}
