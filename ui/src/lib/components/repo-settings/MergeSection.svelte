<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import { useRepoConfig, useSettingsLayer } from "./repo-config-editor.svelte.js";
  const repoConfig = useRepoConfig();
  const layer = useSettingsLayer();
  import { MERGE_MODES, effectiveMergeMode } from "#lib/merge-mode.js";
  import RepoSettingRow from "./RepoSettingRow.svelte";
  import RepoRolesFields from "./RepoRolesFields.svelte";
  import ListField from "./ListField.svelte";
  import ProtectedPathProposals from "./ProtectedPathProposals.svelte";
  import { checkProtectedPath } from "#lib/list-entries.js";
  import { useSettingLink } from "./setting-link";
  import { mergeModeName } from "./sections";
  import "../automation-settings/automation-fields.css";

  // Merge (#3443): how a finished PR gets in — one choice of you merge / draft until sign-off /
  // full-auto merge (#3444), with or without CI — plus the manual-steps issue, the Claude Ship
  // Steward defer (#4146) and who reviews and merges.
  let { repoPath, armCoachmarks = false }: { repoPath: string; armCoachmarks?: boolean } = $props();

  const groupName = $props.id();
  const goToSetting = useSettingLink();
  const flags = $derived(repoConfig.flags(repoPath));
  // #4147: Claude Code Review replaces the Critic on its commits, so a Critic-only sign-off would
  // never arrive there (the server refuses it); a human can still sign off under "either".
  const claudeReview = $derived(flags.critic && repoConfig.claudeReviewSkipsCriticOn(repoPath));
  const lightweight = $derived(repoConfig.repoModeFor(repoPath) === "lightweight");
  const unavailable = m.automation_lightweight_unavailable();
  // Draft needs GitHub's draft PRs; a local-only repo's stored draft has no effect, so you merge.
  const mode = $derived(
    effectiveMergeMode(
      { draftMode: flags.draftMode, autoMergeEnabled: flags.autoMerge },
      lightweight,
    ),
  );
  const options = $derived(
    MERGE_MODES.map((id) => ({
      id,
      label: mergeModeName(id),
      desc:
        id === "manual"
          ? m.reposettings_merge_mode_manual_desc()
          : id === "draft"
            ? m.automation_draftmode_desc()
            : m.automation_automerge_desc(),
      locked: id === "draft" && lightweight ? unavailable : undefined,
    })),
  );
  const signoffAuthority = $derived(repoConfig.signoffAuthorityFor(repoPath));
  const signoffHelp = $derived(
    signoffAuthority === "human"
      ? m.automation_signoff_human_help()
      : signoffAuthority === "critic"
        ? m.automation_signoff_critic_help()
        : m.automation_signoff_either_help(),
  );
  // #4587: PRs touching guardrail files wait for the operator's sign-off before the train merges.
  const protectedOn = $derived(repoConfig.protectedPathsOn(repoPath));
  const protectedList = $derived(repoConfig.protectedPathsFor(repoPath));
  const protectedCustom = $derived(repoConfig.protectedPathsCustom(repoPath));
  const PROTECTED_ERRORS = {
    empty: () => m.reposettings_protected_paths_err_empty(),
    invalid: () => m.reposettings_protected_paths_err_invalid(),
    duplicate: () => m.reposettings_protected_paths_err_duplicate(),
    full: () => m.reposettings_protected_paths_err_full(),
  };
  // #3104: a GitHub repo where no workflow runs on pull requests holds autonomous merges.
  const noPrCi = $derived(repoConfig.noPrCiOn(repoPath) && !lightweight);
</script>

<RepoSettingRow
  field="draftMode autoMergeEnabled"
  glyph="↣"
  name={m.reposettings_merge_mode_name()}
  detail={{ id: "auto-merge", text: m.automation_automerge_detail() }}
  coach={armCoachmarks ? "draft-mode" : ""}
>
  {#snippet below()}
    <div class="rs-choice" role="radiogroup" aria-label={m.reposettings_merge_mode_name()}>
      {#each options as opt (opt.id)}
        {const id = $derived(`${groupName}-${opt.id}`)}
        <label class={["rs-choice-opt", { on: mode === opt.id, locked: !!opt.locked }]}>
          <input
            type="radio"
            name={groupName}
            value={opt.id}
            checked={mode === opt.id}
            disabled={!!opt.locked}
            aria-labelledby={id}
            aria-describedby={opt.locked ? `${id}-desc ${id}-lock` : `${id}-desc`}
            onchange={() => repoConfig.setMergeMode(repoPath, opt.id)}
          />
          <span class="rs-choice-text">
            <span class="rs-choice-name" {id}>{opt.label}</span>
            <span class="rs-choice-desc" id="{id}-desc">{opt.desc}</span>
            {#if opt.locked}<span class="rs-choice-lock" id="{id}-lock">{opt.locked}</span>{/if}
          </span>
        </label>
      {/each}
    </div>
    {#if mode === "auto" && !flags.autopilot}
      <p class="note warn" role="status">
        ⚠ {m.reposettings_merge_auto_needs_autopilot()}
        <button
          type="button"
          class="goto"
          onclick={(e) => goToSetting(e.currentTarget, "start", "autopilotEnabled")}
        >
          {m.reposettings_merge_goto_autopilot()}
        </button>
      </p>
    {/if}
  {/snippet}
</RepoSettingRow>
{#if mode === "draft"}
  <RepoSettingRow
    field="signoffAuthority"
    name={m.automation_signoff_authority_label()}
    desc={signoffHelp}
    indent
  >
    {#snippet control()}
      <select
        class="afield-num afield-select"
        aria-label={m.automation_signoff_authority_label()}
        value={signoffAuthority}
        onchange={(e) =>
          repoConfig.setSignoffAuthority(
            repoPath,
            (e.currentTarget as HTMLSelectElement).value as "human" | "critic" | "either",
          )}
      >
        <option value="human">{m.signoff_authority_human()}</option>
        <!-- Critic-reliant authorities are unusable with the Critic off (they could never
             promote a draft → permanent-draft deadlock), so disable them. -->
        <option value="critic" disabled={!flags.critic || claudeReview}>
          {m.signoff_authority_critic()}
        </option>
        <option value="either" disabled={!flags.critic}>{m.signoff_authority_either()}</option>
      </select>
    {/snippet}
    {#snippet below()}
      {#if !flags.critic}<p class="note">{m.automation_signoff_needs_critic()}</p>
      {:else if claudeReview}<p class="note">{m.automation_signoff_claude_review()}</p>{/if}
    {/snippet}
  </RepoSettingRow>
{/if}
<RepoSettingRow
  field="mergeWithoutCi"
  glyph="⊘"
  name={m.automation_merge_without_ci_name()}
  desc={m.automation_merge_without_ci_desc()}
  locked={lightweight ? unavailable : undefined}
  checked={repoConfig.mergeWithoutCiOn(repoPath) && !lightweight}
  ontoggle={() => repoConfig.toggleMergeWithoutCi(repoPath)}
>
  {#snippet below()}
    {#if noPrCi}<p class="note warn">⚠ {m.reposettings_no_pr_ci_note()}</p>{/if}
  {/snippet}
</RepoSettingRow>
<RepoSettingRow
  field="manualStepsIssueEnabled"
  glyph="☑"
  name={m.automation_manual_steps_issue_name()}
  desc={m.automation_manual_steps_issue_desc()}
  locked={lightweight ? unavailable : undefined}
  checked={repoConfig.manualStepsIssueOn(repoPath) && !lightweight}
  ontoggle={() => repoConfig.toggleManualStepsIssue(repoPath)}
/>
<RepoSettingRow
  field="protectedPathsEnabled"
  glyph="⛨"
  name={m.reposettings_protected_paths_name()}
  desc={m.reposettings_protected_paths_desc()}
  checked={protectedOn}
  ontoggle={() => repoConfig.toggleProtectedPaths(repoPath)}
/>
{#if protectedOn}
  <RepoSettingRow
    field="protectedPaths"
    name={m.reposettings_protected_paths_list_name()}
    desc={protectedCustom ? "" : m.reposettings_protected_paths_default()}
    indent
  >
    {#snippet below()}
      <ListField
        field="protectedPaths"
        name={m.reposettings_protected_paths_list_name()}
        items={protectedList}
        check={checkProtectedPath}
        errors={PROTECTED_ERRORS}
        placeholder={m.reposettings_protected_paths_placeholder()}
        addLabel={m.reposettings_protected_paths_add()}
        removeLabel={(path) => m.reposettings_protected_paths_remove({ path })}
        empty={m.reposettings_protected_paths_empty()}
        bare
        onchange={(next) => repoConfig.setProtectedPaths(repoPath, next)}
      />
      {#if protectedCustom}
        <button
          class="bs-btn reset"
          type="button"
          onclick={() => repoConfig.setProtectedPaths(repoPath, null)}
        >
          {m.reposettings_protected_paths_reset()}
        </button>
      {/if}
      <ProtectedPathProposals {repoPath} />
    {/snippet}
  </RepoSettingRow>
{/if}
<RepoSettingRow
  field="claudeShipStewardDefer"
  glyph="⇄"
  name={m.automation_claude_ship_steward_defer_name()}
  desc={m.automation_claude_ship_steward_defer_desc()}
  locked={lightweight ? unavailable : undefined}
  checked={repoConfig.claudeShipStewardDeferOn(repoPath) && !lightweight}
  ontoggle={() => repoConfig.toggleClaudeShipStewardDefer(repoPath)}
/>
{#if layer !== "repo"}{#if layer}<p class="note">
      {m.automation_layers_roles()}
    </p>{/if}<RepoRolesFields {repoPath} />{/if}

<style>
  .reset {
    margin-top: 6px;
  }
  .note {
    margin: 2px 0 0;
    font-size: var(--fs-meta);
    color: var(--color-faint);
  }
  .note.warn {
    color: var(--color-amber);
  }
  .goto {
    font: inherit;
    background: transparent;
    border: 0;
    padding: 0;
    color: var(--color-blue);
    cursor: pointer;
  }
  .goto:hover,
  .goto:focus-visible {
    text-decoration: underline;
  }
  @media (pointer: coarse) {
    .goto {
      min-height: 44px;
    }
  }
</style>
