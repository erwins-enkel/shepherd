<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { Snippet } from "svelte";
  import { m } from "#lib/paraglide/messages.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import {
    executionEffortExplanation,
    sandboxOverrideExplanation,
  } from "#lib/tooltips/explanations.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import { modelOptionLabel } from "#lib/model-guidance.js";
  import ModelGuidance from "#lib/components/ModelGuidance.svelte";
  import GlossaryText from "#lib/components/GlossaryText.svelte";
  import EngineCapacityLine from "./EngineCapacityLine.svelte";
  import InstrumentToggle from "./InstrumentToggle.svelte";
  import GuardTimeline from "./GuardTimeline.svelte";
  import type { GuardRepoConfig } from "#lib/guard-timeline.js";
  import {
    AGENT_PROVIDERS,
    type AgentProvider,
    type ProviderTokenConstraint,
    type SandboxProfile,
    type UsageLimits,
  } from "#lib/types.js";
  import { pickerModels, modelAvailableForProvider } from "#lib/provider-models.js";
  import { providerEfforts, effortLabel } from "#lib/effort-guidance.js";

  // The single settings-content owner: ENGINE + GUARDS groups, rendered in the desktop
  // rail or inside the mobile engine sheet — exactly one instance is mounted at a time
  // (MediaQuery-switched in NewTask).
  //
  // PRESENTATIONAL INVARIANT (reviewed): this component contains zero $effect blocks
  // and never rewrites model/effort/provider — it renders current values and reports
  // picks via callbacks. All reseeding/normalization lives in NewTask (run-config.ts),
  // so mounting state can never influence payload validity.
  let {
    agentProvider,
    shaping = false,
    engineFlash = false,
    repoDefaultProvider = null,
    model,
    effort,
    executionEffort,
    sandboxProfile,
    planGate,
    autopilot,
    modeLocked,
    sandboxLocked,
    planGateLoading,
    autopilotLoading,
    planGateDefault,
    autopilotDefault,
    baseBranch,
    repoPath,
    guardRepo,
    usageLimits = null,
    holdLikely,
    providerConstraint = null,
    research,
    onProviderChange,
    onModelChange,
    onEffortChange,
    onExecutionEffortChange,
    onSandboxChange,
    onPlanGateChange,
    onAutopilotChange,
    engineKeycap = undefined,
    modelKeycap = undefined,
    planGateKeycap = undefined,
    autopilotKeycap = undefined,
    planGateShortcut = undefined,
    autopilotShortcut = undefined,
    engineShortcut = undefined,
    modelShortcut = undefined,
  }: {
    agentProvider: AgentProvider;
    /** A New Task shape round is running on this engine (it runs on the picked CLI and model). */
    shaping?: boolean;
    /** Light the engine group up: the shape round's engine chip was clicked to find it. */
    engineFlash?: boolean;
    /** The repo's own coding CLI (#3441), null when it inherits the global default. */
    repoDefaultProvider?: AgentProvider | null;
    model: string;
    effort: string;
    /** Plan-gated execution effort (#3434); "default" = same as planning. */
    executionEffort: string;
    sandboxProfile: "default" | SandboxProfile;
    planGate: boolean;
    autopilot: boolean;
    /** Any non-code mode: that mode has no guards, so the whole guards block is omitted. */
    modeLocked: boolean;
    /** Research/epic/bootstrap mode: the autonomous sandbox is locked (they need open egress). */
    sandboxLocked: boolean;
    planGateLoading: boolean;
    autopilotLoading: boolean;
    planGateDefault: boolean;
    autopilotDefault: boolean;
    /** Base branch of the pending task — an epic integration branch is never merge-trained. */
    baseBranch: string;
    repoPath: string;
    /** Repo-wide automation for the guard timeline; null until the repo config has loaded. */
    guardRepo: GuardRepoConfig | null;
    usageLimits?: UsageLimits | null;
    holdLikely: boolean;
    providerConstraint?: ProviderTokenConstraint | null;
    research: boolean;
    onProviderChange: (provider: AgentProvider) => void;
    onModelChange: (model: string) => void;
    onEffortChange: (effort: string) => void;
    onExecutionEffortChange: (effort: string) => void;
    onSandboxChange: (profile: "default" | SandboxProfile) => void;
    onPlanGateChange: (checked: boolean) => void;
    onAutopilotChange: (checked: boolean) => void;
    /** Keycap slots — each REPLACES the mute ▾ / ON-OFF readout in place, so the
     *  rail never reflows when New Task reveals its shortcuts. */
    engineKeycap?: Snippet;
    modelKeycap?: Snippet;
    planGateKeycap?: Snippet;
    autopilotKeycap?: Snippet;
    planGateShortcut?: string;
    autopilotShortcut?: string;
    engineShortcut?: string;
    modelShortcut?: string;
  } = $props();

  // pickerModels drops retired pins (5.1) unless one is the current value, so a saved 5.1 choice
  // stays selected; modelAvailableForProvider then applies the Mythos availability gate.
  const provModels = $derived(pickerModels(agentProvider, model));
  const provEfforts = $derived(providerEfforts(agentProvider, model));
  let alphaExpanded = $state(false);

  function providerLabel(provider: AgentProvider | undefined): string {
    return provider === "codex" ? m.agent_provider_codex() : m.agent_provider_claude();
  }

  function defaultTip(on: boolean): string {
    return on ? m.newtask_autopilot_repo_default_on() : m.newtask_autopilot_repo_default_off();
  }
</script>

<div class={["group", { "engine-flash": engineFlash }]}>
  <span class="group-label">
    {m.newtask_group_engine()}{#if shaping}<span class="engine-shaping">
        <span class="live-dot" aria-hidden="true"></span>{m.newtask_engine_shaping()}
      </span>{/if}
  </span>
  <div class="engine">
    <div class="field-select">
      <select
        id="nt-agent-provider"
        aria-label={m.newtask_agent_provider_label()}
        aria-keyshortcuts={engineShortcut}
        value={agentProvider}
        onchange={(e) => onProviderChange(e.currentTarget.value as AgentProvider)}
      >
        {#each AGENT_PROVIDERS as provider (provider)}
          <option
            value={provider}
            disabled={!!providerConstraint && !providerConstraint.providers.includes(provider)}
          >
            {providerLabel(provider)}
          </option>
        {/each}
      </select>
      {#if agentProvider === "codex"}
        <span class="alpha-badge" aria-hidden="true">
          {m.newtask_agent_provider_codex_alpha_badge()}
        </span>
      {/if}
      {#if engineKeycap}{@render engineKeycap()}{:else}
        <span class="chev" aria-hidden="true">▾</span>
      {/if}
    </div>

    {#if repoDefaultProvider && agentProvider === repoDefaultProvider}
      <!-- #3441: this repo pins its own coding CLI and it is the one selected. -->
      <span class="repo-default-badge">{m.newtask_agent_provider_repo_default()}</span>
    {/if}

    <EngineCapacityLine limits={usageLimits} provider={agentProvider} />

    {#if providerConstraint}
      <div class="provider-constraint-callout" role="status">
        <div class="constraint-head">
          <span>{m.newtask_provider_constraint_title()}</span>
          <span class="constraint-badge">{providerLabel(providerConstraint.providers[0])}</span>
        </div>
        <p>
          {m.newtask_provider_constraint_note({
            token: providerConstraint.token,
            provider: providerLabel(providerConstraint.providers[0]),
          })}
        </p>
        <p>
          {m.newtask_provider_constraint_body({
            token: providerConstraint.token,
            provider: providerLabel(providerConstraint.providers[0]),
          })}
        </p>
      </div>
    {/if}

    <div class="field" {@attach fromAction(coachTarget, () => "model-1m-context")}>
      <div class="field-select">
        <select
          id="nt-model"
          aria-label={m.newtask_model_label()}
          aria-keyshortcuts={modelShortcut}
          value={model}
          onchange={(e) => onModelChange(e.currentTarget.value)}
        >
          <option value="default">{m.newtask_model_default()}</option>
          {#each provModels as mdl (mdl)}
            {#if modelAvailableForProvider(agentProvider, mdl)}
              <option value={mdl}>{modelOptionLabel(agentProvider, mdl)}</option>
            {/if}
          {/each}
        </select>
        {#if modelKeycap}{@render modelKeycap()}{:else}
          <span class="chev" aria-hidden="true">▾</span>
        {/if}
      </div>
      <ModelGuidance provider={agentProvider} {model} context="task" compact />
    </div>

    <div class="pair">
      <div class="field half" {@attach fromAction(coachTarget, () => "effort-control")}>
        <span class="field-label"><GlossaryText text={m.newtask_effort_label_gloss()} /></span>
        <div class="field-select">
          <select
            id="nt-effort"
            aria-label={m.newtask_effort_label()}
            value={effort}
            onchange={(e) => onEffortChange(e.currentTarget.value)}
          >
            <option value="default">{m.effort_default()}</option>
            {#each provEfforts as tier (tier)}
              <option value={tier}>{effortLabel(tier)}</option>
            {/each}
          </select>
          <span class="chev" aria-hidden="true">▾</span>
        </div>
      </div>
      <div class="field half">
        <span class="field-label">{m.newtask_sandbox_label()}</span>
        <div class="field-select">
          <select
            id="nt-sandbox"
            aria-label={m.newtask_sandbox_label()}
            {@attach fromAction(statusTip, () => ({
              text: sandboxOverrideExplanation(),
              still: true,
              stopClickPropagation: false,
              pinOnClick: false,
            }))}
            value={sandboxProfile}
            onchange={(e) => onSandboxChange(e.currentTarget.value as "default" | SandboxProfile)}
          >
            <option value="default">{m.newtask_sandbox_default()}</option>
            <option value="trusted">{m.sandbox_profile_trusted()}</option>
            <option value="standard">{m.sandbox_profile_standard()}</option>
            <option value="autonomous" disabled={sandboxLocked}>
              {m.sandbox_profile_autonomous()}
            </option>
          </select>
          <span class="chev" aria-hidden="true">▾</span>
        </div>
      </div>
    </div>
    {#if planGate && !modeLocked}
      <div class="field">
        <span class="field-label">{m.newtask_execution_effort_label()}</span>
        <div class="field-select">
          <select
            id="nt-execution-effort"
            aria-label={m.newtask_execution_effort_label()}
            {@attach fromAction(statusTip, () => ({
              text: executionEffortExplanation(),
              still: true,
              stopClickPropagation: false,
              pinOnClick: false,
            }))}
            value={executionEffort}
            onchange={(e) => onExecutionEffortChange(e.currentTarget.value)}
          >
            <option value="default">{m.execution_effort_same_as_planning()}</option>
            {#each provEfforts as tier (tier)}
              <option value={tier}>{effortLabel(tier)}</option>
            {/each}
          </select>
          <span class="chev" aria-hidden="true">▾</span>
        </div>
      </div>
    {/if}
    {#if research}
      <p class="field-note">{m.newtask_research_sandbox_note()}</p>
    {/if}

    {#if agentProvider === "codex"}
      <p class="alpha-caution">
        <span class="warn" aria-hidden="true">⚠</span>
        {m.newtask_alpha_caution()}
        <button
          type="button"
          class="alpha-details"
          aria-expanded={alphaExpanded}
          onclick={() => (alphaExpanded = !alphaExpanded)}
        >
          {m.newtask_alpha_details()}
        </button>
      </p>
      {#if alphaExpanded}
        <div class="alpha-full" role="status">
          <p>{m.newtask_agent_provider_codex_alpha_note()}</p>
          {#if holdLikely}
            <p>{m.newtask_agent_provider_codex_suggested_for_hold()}</p>
          {/if}
          <p>{m.newtask_agent_provider_codex_note()}</p>
        </div>
      {/if}
    {/if}
  </div>
</div>

<!-- Guards are a Code-mode concern, so a non-code mode omits the block entirely —
     heading and divider included. #2333 kept the heading and answered "why none?" with a
     sentence; a section for a setting the mode does not have earns no screen space at
     all. Each mode segment's hover text says what that mode does instead.
     The newtask_guards_none_* strings stay in the catalogs: the native macOS compose
     surface (ComposeModel.guardExplanation) still renders them. -->
{#if !modeLocked}
  <div class="rule"></div>

  <div class="group">
    <span class="group-label">{m.newtask_group_guards()}</span>
    <div class="guards">
      <div {@attach fromAction(coachTarget, () => "plan-gate")}>
        <InstrumentToggle
          checked={planGate}
          labelMarkup={m.newtask_guard_plan_gate()}
          loading={planGateLoading}
          defaultTip={defaultTip(planGateDefault)}
          keycap={planGateKeycap}
          shortcut={planGateShortcut}
          onchange={onPlanGateChange}
        />
      </div>
      <div {@attach fromAction(coachTarget, () => "task-autopilot")}>
        <InstrumentToggle
          checked={autopilot}
          labelMarkup={m.newtask_guard_autopilot()}
          loading={autopilotLoading}
          defaultTip={defaultTip(autopilotDefault)}
          keycap={autopilotKeycap}
          shortcut={autopilotShortcut}
          onchange={onAutopilotChange}
        />
      </div>
    </div>
    <div {@attach fromAction(coachTarget, () => "guard-timeline")}>
      <GuardTimeline
        {planGate}
        {autopilot}
        provider={agentProvider}
        {baseBranch}
        {repoPath}
        repo={guardRepo}
      />
    </div>
  </div>
{/if}

<style>
  .group {
    display: flex;
    flex-direction: column;
  }
  .group-label {
    font-size: var(--fs-micro);
    letter-spacing: 0.2em;
    text-transform: uppercase;
    color: var(--color-faint);
    padding-bottom: 6px;
  }
  /* A shape round runs on this engine. The pulse encodes "work happening", so it keeps running
     under reduced motion (see the guard in app.css). */
  .engine-shaping {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: 10px;
    letter-spacing: 0.04em;
    text-transform: none;
    color: var(--color-amber);
  }
  .live-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--color-amber);
    animation: dot-pulse 1.4s ease-in-out infinite !important;
  }
  /* "Show me the engine" from the shape round: the group's edge lights up twice. */
  /* An outline, not a border: it lights the group up without moving anything around it. Amber at
     rest, so under reduced motion (no flashing) the group is still marked while the flag is up. */
  .group.engine-flash {
    outline: 1px solid var(--color-amber);
    outline-offset: 4px;
    animation: engine-flash 1.1s ease-in-out 2;
  }
  @keyframes engine-flash {
    0%,
    100% {
      outline-color: transparent;
    }
    35% {
      outline-color: var(--color-amber);
    }
  }
  .rule {
    height: 1px;
    background: var(--color-line);
    margin: 14px 0 12px;
  }
  .engine {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .field-label {
    font-size: var(--fs-micro);
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--color-muted);
  }
  .field-select {
    position: relative;
    display: flex;
    align-items: center;
  }
  .field-select select {
    appearance: none;
    width: 100%;
    box-sizing: border-box;
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-ink-bright);
    font: inherit;
    font-size: var(--fs-base);
    padding: 8px 40px 8px 10px;
    cursor: pointer;
  }
  .pair .field-select select {
    font-size: var(--fs-meta);
    padding: 6px 22px 6px 8px;
  }
  .field-select select:focus {
    outline: none;
    border-color: var(--color-line-bright);
  }
  .chev {
    position: absolute;
    right: 8px;
    z-index: 1; /* stay above a statusTip'd select, which statusTip raises to z-index 1 */
    color: var(--color-muted);
    font-size: var(--fs-micro);
    pointer-events: none;
  }
  .alpha-badge {
    position: absolute;
    right: 22px;
    color: var(--color-amber);
    font-size: var(--fs-micro);
    letter-spacing: 0.06em;
    border: 1px solid color-mix(in srgb, var(--color-amber) 62%, var(--color-line));
    border-radius: 2px;
    padding: 0 4px;
    pointer-events: none;
  }
  .repo-default-badge {
    align-self: flex-start;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    letter-spacing: 0.06em;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    padding: 0 4px;
  }
  .pair {
    display: flex;
    gap: 8px;
  }
  .half {
    flex: 1;
  }
  .field-note {
    margin: 0;
    font-size: var(--fs-micro);
    color: var(--color-muted);
    line-height: 1.4;
  }
  .alpha-caution {
    margin: 0;
    font-size: var(--fs-micro);
    color: var(--color-muted);
    line-height: 1.4;
  }
  .alpha-caution .warn {
    color: var(--color-amber);
  }
  .alpha-details {
    background: transparent;
    border: 0;
    padding: 0;
    font: inherit;
    color: var(--color-blue);
    cursor: pointer;
  }
  .alpha-details:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .alpha-full {
    border: 1px solid color-mix(in srgb, var(--color-amber) 46%, var(--color-line));
    background: color-mix(in srgb, var(--color-amber) 12%, transparent);
    color: var(--color-ink);
    font-size: var(--fs-meta);
    line-height: 1.35;
    padding: 8px 10px;
    border-radius: 2px;
  }
  .alpha-full p {
    margin: 0;
  }
  .alpha-full p + p {
    margin-top: 5px;
  }
  .provider-constraint-callout {
    border: 1px solid color-mix(in srgb, var(--color-blue) 52%, var(--color-line));
    background: color-mix(in srgb, var(--color-blue) 13%, transparent);
    color: var(--color-ink);
    font-size: var(--fs-meta);
    line-height: 1.35;
    padding: 8px 10px;
    border-radius: 2px;
  }
  .provider-constraint-callout p {
    margin: 0;
  }
  .provider-constraint-callout p + p {
    margin-top: 5px;
  }
  .constraint-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 5px;
    color: var(--color-blue);
    font-size: var(--fs-meta);
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }
  .constraint-badge {
    border: 1px solid color-mix(in srgb, var(--color-blue) 62%, var(--color-line));
    color: var(--color-blue);
    padding: 1px 6px;
    border-radius: 2px;
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
  }
  .guards {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  /* Short-and-touch OR'd in so phone landscape keeps 44px select targets — mirrors
     NewTask's `mobile` gate (this renders in the engine sheet in that layout). */
  @media (max-width: 768px), (max-height: 480px) and (pointer: coarse) {
    .field-select select {
      min-height: 44px;
      font-size: var(--fs-lg);
    }
    .pair .field-select select {
      min-height: 44px;
    }
  }
</style>
