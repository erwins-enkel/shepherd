<script lang="ts">
  import { machines } from "#lib/machines.svelte.js";
  import { repos } from "#lib/repos.svelte.js";
  import { configuredTaskMachines, machineLabel } from "../new-task/run-on.js";
  import { onMount } from "svelte";
  import { m } from "#lib/paraglide/messages.js";
  import { useRepoConfig, useSettingsLayer } from "./repo-config-editor.svelte.js";
  const repoConfig = useRepoConfig();
  const layer = useSettingsLayer();
  import { fromAction } from "svelte/attachments";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import { ApiError, getSettings, openRepoBrowser, startAutonomyProbe } from "#lib/api.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import {
    browserAllowedHostsExplanation,
    claudeAiConnectorsExplanation,
    egressExtraHostsExplanation,
    sharedReposExplanation,
    egressIncludeStandardExplanation,
    egressRiskExplanation,
    egressRiskLabel,
    postgresExplanation,
    sharedBrowserExplanation,
    androidSdkExplanation,
  } from "#lib/tooltips/explanations.js";
  import { classifyEgressHost } from "#lib/egress-trust.js";
  import { STANDARD_REGISTRY_HOSTS } from "../../../../../shared/egress-trusted-hosts";
  import {
    checkBrowserHost,
    checkEgressHost,
    checkSharedRepo,
    SHARED_REPOS_MAX,
  } from "#lib/list-entries.js";
  import type {
    DrainStatus,
    EgressIncludeStandard,
    RepoSandboxSetting,
    SandboxProfile,
    Settings,
  } from "#lib/types.js";
  import RepoSettingRow from "./RepoSettingRow.svelte";
  import AgentModelFields from "./AgentModelFields.svelte";
  import ListField, { type ListItemWarning } from "./ListField.svelte";
  import AgentExtensions from "../automation-settings/AgentExtensions.svelte";
  import EgressBlockedHosts from "./EgressBlockedHosts.svelte";
  import EgressSuggestedHosts from "./EgressSuggestedHosts.svelte";
  import AgentSecrets from "./AgentSecrets.svelte";
  import AutonomyProbeReport from "./AutonomyProbeReport.svelte";
  import { drainSandboxHeld } from "./drain-hold";
  import "../automation-settings/automation-fields.css";

  // Agent environment (#3443): what the repo's agents run with — CLI, model, effort, sandbox,
  // the Shared browser, claude.ai connectors and the plugins/skills they load.
  let {
    repoPath,
    sessionId,
    drain = null,
    globals: given,
    armCoachmarks = false,
  }: {
    repoPath: string;
    /** The task the window was opened from: "Open shared browser" opens at its dev server. */
    sessionId?: string;
    drain?: DrainStatus | null;
    /** The global settings, when the host loaded them; absent = loaded here. */
    globals?: Settings | null;
    armCoachmarks?: boolean;
  } = $props();

  const taskMachines = $derived(configuredTaskMachines(machines.list, repos.slugFor(repoPath)));
  const preferredId = $derived(repoConfig.defaultTaskInstanceId[repoPath]);
  const preferred = $derived(taskMachines.find((x) => x.instanceId === preferredId));

  let loaded = $state<Settings | null>(null);
  const globals = $derived(given === undefined ? loaded : given);
  let openingBrowser = $state(false);

  let sharedReposRefusal = $state<string | null>(null);
  const SHARED_REPO_ERRORS = {
    empty: () => m.automation_shared_repos_err_empty(),
    invalid: () => m.automation_shared_repos_err_invalid(),
    duplicate: () => m.automation_shared_repos_err_duplicate(),
    full: () => m.automation_shared_repos_err_full({ max: SHARED_REPOS_MAX }),
  };
  async function setSharedRepos(list: string[]) {
    sharedReposRefusal = null;
    try {
      await repoConfig.setSharedRepos(repoPath, list);
    } catch (e) {
      sharedReposRefusal =
        e instanceof ApiError && e.serverAuthored
          ? e.message
          : m.automation_shared_repos_save_failed();
    }
  }

  onMount(() => {
    if (given !== undefined) return;
    getSettings()
      .then((s) => (loaded = s))
      .catch(() => {
        // Fail open, as above.
      });
  });

  const SANDBOX_NAMES: Record<SandboxProfile, () => string> = {
    trusted: m.sandbox_profile_trusted,
    standard: m.sandbox_profile_standard,
    autonomous: m.sandbox_profile_autonomous,
  };
  const PROFILES: SandboxProfile[] = ["trusted", "standard", "autonomous"];
  // "Inherit" names what it resolves to, so the operator sees the effective default.
  const sandboxInheritLabel = $derived.by(() => {
    const d = repoConfig.sandboxDefaultFor(repoPath);
    return d
      ? m.automation_sandbox_inherit({ profile: SANDBOX_NAMES[d]() })
      : m.automation_sandbox_inherit_unresolved();
  });
  const held = $derived(drainSandboxHeld(repoPath, drain, repoConfig));
  const browserOn = $derived(repoConfig.sharedBrowserOn(repoPath));
  // Settings → Resources → Postgres (#4232) gates every repo's toggle; unknown reads as on.
  const postgresGlobalOff = $derived(globals?.postgres?.enabled === false);
  const pgAutoId = $props.id();
  // The extra hosts only widen the Autonomous egress firewall; Trusted and Standard don't restrict
  // the network, so the list hides there (its stored hosts stay).
  const autonomous = $derived(repoConfig.effectiveSandboxProfileFor(repoPath) === "autonomous");
  // Blocked hosts (#3922) can come from a task run Autonomous on a repo that defaults otherwise,
  // so either list shows while there are blocks to review.
  let blockedCount = $state(0);
  const showEgress = $derived(autonomous || blockedCount > 0);

  // "Inherit" names what it resolves to; each choice that includes the set names its size.
  // The set always brings the standard package registries (as the server's standardHostsFor does);
  // the description names only the curated hosts on top of them.
  const standard = $derived(repoConfig.egressStandardFor(repoPath));
  const curatedExtra = $derived(
    (standard?.hosts ?? []).filter((h) => !STANDARD_REGISTRY_HOSTS.includes(h)),
  );
  const standardCount = $derived(STANDARD_REGISTRY_HOSTS.length + curatedExtra.length);
  const standardDesc = $derived(
    curatedExtra.length
      ? m.automation_egress_standard_desc({
          count: STANDARD_REGISTRY_HOSTS.length,
          hosts: curatedExtra.join(", "),
        })
      : m.automation_egress_standard_registries_only({ count: STANDARD_REGISTRY_HOSTS.length }),
  );
  const standardLabel = (on: boolean) =>
    on
      ? m.automation_egress_standard_on_count({ count: standardCount })
      : m.automation_egress_standard_off();
  const standardInheritLabel = $derived(
    standard
      ? m.automation_egress_standard_inherit({ value: standardLabel(standard.defaultOn) })
      : m.automation_sandbox_inherit_unresolved(),
  );

  const BROWSER_HOST_ERRORS = {
    empty: () => m.automation_browser_hosts_err_empty(),
    invalid: () => m.automation_browser_hosts_err_invalid(),
    ip: () => m.automation_browser_hosts_err_ip(),
    duplicate: () => m.automation_browser_hosts_err_duplicate(),
  };
  const EGRESS_HOST_ERRORS = {
    empty: () => m.automation_egress_hosts_err_empty(),
    invalid: () => m.automation_egress_hosts_err_invalid(),
    duplicate: () => m.automation_egress_hosts_err_duplicate(),
  };

  /** A risky extra host (#3922) gets a warning: adding it takes "Add anyway", its chip a ⚠. */
  function egressWarning(host: string): ListItemWarning | null {
    const t = classifyEgressHost(host);
    if (t.tier !== "risky") return null;
    const reason = egressRiskLabel(t.reason);
    return {
      text: m.automation_egress_hosts_warn({ reason }),
      label: m.automation_egress_hosts_risky_chip({ host, reason }),
      explanation: egressRiskExplanation(t.reason),
    };
  }

  /** Toast copy for a failed "Open shared browser", keyed by the server's refusal code. */
  function sharedBrowserOpenError(e: unknown): string {
    const code = e instanceof ApiError ? e.code : undefined;
    if (code === "missing-binary") return m.automation_shared_browser_open_missing_binary();
    if (code === "cap") return m.automation_shared_browser_open_cap();
    return m.automation_shared_browser_open_failed();
  }

  async function openSharedBrowser() {
    openingBrowser = true;
    try {
      await openRepoBrowser(repoPath, sessionId);
    } catch (e) {
      toasts.info(sharedBrowserOpenError(e), { alert: true });
    } finally {
      openingBrowser = false;
    }
  }

  // Autonomous-tier dry run (#4598): an explicit pick of Autonomous on a repo that isn't already
  // Autonomous first offers a probe run in that tier; skipping it is allowed.
  let offerDryRun = $state(false);
  let probeStarting = $state(false);
  let probeReload = $state(0);

  function onSandboxChange(select: HTMLSelectElement) {
    const value = select.value as RepoSandboxSetting;
    if (value === "autonomous" && !autonomous) {
      select.value = repoConfig.sandboxProfileFor(repoPath);
      offerDryRun = true;
      return;
    }
    offerDryRun = false;
    void repoConfig.setSandboxProfile(repoPath, value);
  }

  function switchToAutonomous() {
    offerDryRun = false;
    void repoConfig.setSandboxProfile(repoPath, "autonomous");
  }

  async function dryRunFirst() {
    if (probeStarting) return;
    probeStarting = true;
    try {
      await startAutonomyProbe(repoPath);
      offerDryRun = false;
      probeReload++;
    } catch (e) {
      const running = e instanceof ApiError && e.code === "probe-running";
      if (running) {
        offerDryRun = false;
        probeReload++;
      }
      toasts.info(running ? m.autonomy_probe_already_running() : m.autonomy_probe_start_failed(), {
        alert: !running,
      });
    } finally {
      probeStarting = false;
    }
  }

  /** Flip the connector switch; a flip that restarts sessions says how many, now and later. */
  async function toggleClaudeAiConnectors() {
    const restart = await repoConfig.toggleClaudeAiConnectors(repoPath);
    if (restart && restart.now + restart.later > 0) {
      toasts.info(m.automation_claudeai_connectors_restart_toast(restart));
    }
  }
</script>

{#if layer !== "repo" && taskMachines.length}
  <RepoSettingRow
    field="defaultTaskInstanceId"
    name={m.reposettings_task_machine()}
    desc={m.reposettings_task_machine_hint()}
    warn={preferred && preferred.status !== "connected"
      ? m.newtask_machine_disconnected({ machine: preferred.name })
      : ""}
  >
    {#snippet control()}
      <select
        class="afield-num afield-select"
        aria-label={m.reposettings_task_machine()}
        value={preferredId ?? ""}
        onchange={(e) =>
          repoConfig.write(repoPath, { defaultTaskInstanceId: e.currentTarget.value || null })}
      >
        <option value="">{m.newtask_runon_auto()}</option>
        {#each taskMachines as machine (machine.instanceId)}
          <option value={machine.instanceId}>
            {machine.status === "connected"
              ? machineLabel(machine)
              : m.epic_machine_offline({ machine: machine.name })}
          </option>
        {/each}
        {#if preferredId && !preferred}
          <option value={preferredId} disabled>{m.reposettings_machine_removed()}</option>
        {/if}
      </select>
    {/snippet}
  </RepoSettingRow>
{/if}

<AgentModelFields {repoPath} {globals} />

<!-- Sandbox confinement: "inherit" follows the global default (#2100: standard where bwrap works,
     else trusted); auto/drain sessions need autonomous or trusted. -->
<RepoSettingRow
  field="sandboxProfile"
  name={m.automation_sandbox_profile_label()}
  desc={m.automation_sandbox_profile_summary()}
  detail={{
    id: "sandbox",
    paragraphs: [m.automation_sandbox_profile_hint(), m.automation_sandbox_profile_caveats()],
  }}
  warn={m.reposettings_sandbox_drain_held()}
  warnShown={held}
  coach={armCoachmarks ? "sandbox-profile" : ""}
>
  {#snippet control()}
    <select
      class="afield-num afield-select"
      aria-label={m.automation_sandbox_profile_label()}
      value={repoConfig.sandboxProfileFor(repoPath)}
      onchange={(e) => onSandboxChange(e.currentTarget as HTMLSelectElement)}
    >
      <option value="inherit">{sandboxInheritLabel}</option>
      {#each PROFILES as profile (profile)}
        <option value={profile}>{SANDBOX_NAMES[profile]()}</option>
      {/each}
    </select>
  {/snippet}
</RepoSettingRow>
{#if offerDryRun}
  <div class="dry-offer" role="group" aria-label={m.autonomy_probe_offer_label()}>
    <p class="dry-offer-text">{m.autonomy_probe_offer()}</p>
    <div class="dry-offer-actions">
      <button class="bs-btn primary" type="button" disabled={probeStarting} onclick={dryRunFirst}>
        {m.autonomy_probe_dry_run_first()}
      </button>
      <button class="bs-btn" type="button" disabled={probeStarting} onclick={switchToAutonomous}>
        {m.autonomy_probe_skip()}
      </button>
      <button
        class="bs-btn"
        type="button"
        disabled={probeStarting}
        onclick={() => (offerDryRun = false)}
      >
        {m.common_cancel()}
      </button>
    </div>
  </div>
{/if}
<AutonomyProbeReport
  {repoPath}
  reload={probeReload}
  starting={probeStarting}
  canSwitch={!autonomous}
  onrunagain={dryRunFirst}
  onswitch={switchToAutonomous}
/>
{#if showEgress}
  <RepoSettingRow
    field="egressIncludeStandard"
    name={m.automation_egress_standard_label()}
    explanation={egressIncludeStandardExplanation()}
    desc={standardDesc}
    indent
  >
    {#snippet control()}
      <select
        class="afield-num afield-select"
        aria-label={m.automation_egress_standard_label()}
        value={repoConfig.egressIncludeStandardFor(repoPath)}
        onchange={(e) =>
          repoConfig.setEgressIncludeStandard(
            repoPath,
            (e.currentTarget as HTMLSelectElement).value as EgressIncludeStandard,
          )}
      >
        <option value="inherit">{standardInheritLabel}</option>
        <option value="on">{standardLabel(true)}</option>
        <option value="off">{standardLabel(false)}</option>
      </select>
    {/snippet}
  </RepoSettingRow>
  <ListField
    field="egressExtraHosts"
    name={m.automation_egress_hosts_label()}
    explanation={egressExtraHostsExplanation()}
    items={repoConfig.egressExtraHostsFor(repoPath)}
    check={checkEgressHost}
    errors={EGRESS_HOST_ERRORS}
    placeholder={m.automation_egress_hosts_placeholder()}
    addLabel={m.automation_egress_hosts_add()}
    removeLabel={(host) => m.automation_egress_hosts_remove({ host })}
    empty={m.automation_egress_hosts_empty()}
    hint={m.automation_egress_hosts_hint()}
    warn={egressWarning}
    addAnywayLabel={m.automation_egress_hosts_add_anyway()}
    onchange={(hosts) => repoConfig.setEgressExtraHosts(repoPath, hosts)}
  />
{/if}
{#if layer !== "repo"}
  <EgressBlockedHosts {repoPath} bind:count={blockedCount} />
  <!-- Lockfile suggestions (#3927) only matter where the firewall applies. -->
  {#if autonomous}
    <EgressSuggestedHosts {repoPath} />
  {/if}
  <!-- Shared repositories are machine-local: a committed file must not open other repos. -->
  <div
    class="shared-repos"
    {@attach armCoachmarks && fromAction(coachTarget, () => "shared-repos")}
  >
    <ListField
      field="sharedRepos"
      name={m.automation_shared_repos_label()}
      explanation={sharedReposExplanation()}
      items={repoConfig.sharedReposFor(repoPath)}
      check={checkSharedRepo}
      errors={SHARED_REPO_ERRORS}
      placeholder={m.automation_shared_repos_placeholder()}
      addLabel={m.automation_shared_repos_add()}
      removeLabel={(repo) => m.automation_shared_repos_remove({ repo })}
      empty={m.automation_shared_repos_empty()}
      hint={m.automation_shared_repos_hint()}
      refusal={sharedReposRefusal}
      onchange={setSharedRepos}
    />
  </div>
  <!-- Agent secrets (#4122) are machine-local, like the blocked hosts above. -->
  <AgentSecrets {repoPath} {autonomous} coach={armCoachmarks ? "agent-secrets" : ""} />
  <!-- On-demand Postgres (#4232) is machine-local, like the secrets above. -->
  <RepoSettingRow
    field="postgresMode"
    glyph="⛁"
    name={m.automation_postgres_name()}
    explanation={postgresExplanation()}
    desc={m.automation_postgres_desc()}
    checked={repoConfig.postgresOn(repoPath)}
    ontoggle={() => repoConfig.togglePostgres(repoPath)}
  >
    {#snippet below()}
      {#if postgresGlobalOff}
        <p class="note">{m.automation_postgres_global_off()}</p>
      {/if}
      <!-- #4238: on-request ↔ auto. Codex sessions have no postgres_request tool, so auto is
           how they get a database. -->
      {#if repoConfig.postgresOn(repoPath)}
        {const autoOn = $derived(repoConfig.postgresAuto(repoPath))}
        {const rlsOn = $derived(repoConfig.postgresBypassRlsOn(repoPath))}
        <div class="rs-choice" data-field="postgresAuto">
          <label class={["rs-choice-opt", { on: autoOn }]}>
            <input
              type="checkbox"
              checked={autoOn}
              aria-labelledby="{pgAutoId}-name"
              aria-describedby="{pgAutoId}-desc"
              onchange={(e) => repoConfig.setPostgresAuto(repoPath, e.currentTarget.checked)}
            />
            <span class="rs-choice-text">
              <span class="rs-choice-name" id="{pgAutoId}-name">
                {m.automation_postgres_auto_name()}
              </span>
              <span class="rs-choice-desc" id="{pgAutoId}-desc">
                {m.automation_postgres_auto_desc()}
              </span>
            </span>
          </label>
        </div>
        <div class="rs-choice" data-field="postgresBypassRls">
          <label class={["rs-choice-opt", { on: rlsOn }]}>
            <input
              type="checkbox"
              checked={rlsOn}
              aria-labelledby="{pgAutoId}-rls-name"
              aria-describedby="{pgAutoId}-rls-desc"
              onchange={(e) => repoConfig.setPostgresBypassRls(repoPath, e.currentTarget.checked)}
            />
            <span class="rs-choice-text">
              <span class="rs-choice-name" id="{pgAutoId}-rls-name">
                {m.automation_postgres_bypass_rls_name()}
              </span>
              <span class="rs-choice-desc" id="{pgAutoId}-rls-desc">
                {m.automation_postgres_bypass_rls_desc()}
              </span>
            </span>
          </label>
        </div>
      {/if}
    {/snippet}
  </RepoSettingRow>
{/if}

<RepoSettingRow
  field="androidSdkEnabled"
  glyph="▯"
  name={m.automation_android_sdk_name()}
  explanation={androidSdkExplanation()}
  desc={m.automation_android_sdk_desc()}
  checked={repoConfig.androidSdkOn(repoPath)}
  ontoggle={() => void repoConfig.toggleAndroidSdk(repoPath)}
/>

<RepoSettingRow
  field="sharedBrowserEnabled"
  glyph="◫"
  name={m.automation_shared_browser_name()}
  explanation={sharedBrowserExplanation()}
  desc={m.automation_shared_browser_desc()}
  checked={browserOn}
  ontoggle={() => repoConfig.toggleSharedBrowser(repoPath)}
>
  {#snippet below()}
    {#if browserOn}
      <button
        class="bs-btn browser-open"
        type="button"
        disabled={openingBrowser}
        onclick={openSharedBrowser}
      >
        {m.automation_shared_browser_open()}
      </button>
    {/if}
  {/snippet}
</RepoSettingRow>
<!-- Only meaningful while the Shared browser is on: the allowlist governs its autonomous attaches. -->
{#if browserOn}
  <ListField
    field="browserAllowedHosts"
    name={m.automation_browser_hosts_label()}
    explanation={browserAllowedHostsExplanation()}
    items={repoConfig.browserAllowedHostsFor(repoPath)}
    check={checkBrowserHost}
    errors={BROWSER_HOST_ERRORS}
    placeholder={m.automation_browser_hosts_placeholder()}
    addLabel={m.automation_browser_hosts_add()}
    removeLabel={(host) => m.automation_browser_hosts_remove({ host })}
    empty={m.automation_browser_hosts_empty()}
    hint={m.automation_browser_hosts_hint()}
    onchange={(hosts) => repoConfig.setBrowserAllowedHosts(repoPath, hosts)}
  />
{/if}

<RepoSettingRow
  field="claudeAiConnectorsEnabled"
  glyph="⧉"
  name={m.automation_claudeai_connectors_name()}
  explanation={claudeAiConnectorsExplanation()}
  desc={m.automation_claudeai_connectors_desc()}
  checked={repoConfig.claudeAiConnectorsOn(repoPath)}
  ontoggle={toggleClaudeAiConnectors}
>
  {#snippet below()}
    <p class="note">{m.reposettings_connectors_claude_only()}</p>
  {/snippet}
</RepoSettingRow>
{#if layer !== "repo"}<AgentExtensions {repoPath} />{/if}

<style>
  .note {
    margin: 2px 0 0;
    font-size: var(--fs-micro);
    color: var(--color-faint);
  }
  .browser-open {
    margin-top: 6px;
  }
  .dry-offer {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 4px 0 8px;
    padding: 6px 8px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    font-size: var(--fs-meta);
  }
  .dry-offer-text {
    margin: 0;
    color: var(--color-ink-bright);
  }
  .dry-offer-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
</style>
