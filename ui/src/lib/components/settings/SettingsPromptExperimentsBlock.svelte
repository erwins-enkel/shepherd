<script lang="ts">
  import { untrack } from "svelte";
  import { m } from "#lib/paraglide/messages.js";
  import { putPromptExperiment } from "#lib/api.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { promptExperimentExplanation } from "#lib/tooltips/explanations.js";
  import type { PromptExperiment, Settings } from "#lib/types.js";
  import { PROMPT_EXPERIMENT_COPY } from "#lib/prompt-experiments.js";
  import SettingRow from "./SettingRow.svelte";
  import SettingToggle from "./SettingToggle.svelte";

  // Settings › Session › prompt A/B experiments (src/prompt-experiments.ts): one toggle per
  // experiment the server registers. Seeded once from the parent's settings payload; an id with no
  // entry in PROMPT_EXPERIMENT_COPY is not shown.
  let { payload, query = "" }: { payload: Settings | null; query?: string } = $props();

  let experiments = $state<PromptExperiment[]>([]);
  let busy = $state<string | null>(null);

  $effect(() => {
    const list = payload?.promptExperiments;
    if (list) untrack(() => (experiments = list));
  });

  async function toggle(e: PromptExperiment) {
    if (busy) return;
    busy = e.id;
    try {
      experiments = (await putPromptExperiment(e.id, !e.enabled)).promptExperiments;
    } catch {
      toasts.info(m.settings_prompt_experiment_save_failed(), { alert: true });
    } finally {
      busy = null;
    }
  }
</script>

{#each experiments as e (e.id)}
  {const copy = $derived(PROMPT_EXPERIMENT_COPY[e.id])}
  {#if copy}
    <SettingRow
      title={copy.label()}
      description={copy.hint()}
      explanation={promptExperimentExplanation(e.id, copy.changes(), {
        arms: copy.arms?.(),
        results: copy.results?.(),
      })}
      {query}
      inlineOnMobile
      onrowclick={() => void toggle(e)}
    >
      {#snippet control()}
        <SettingToggle
          checked={e.enabled}
          disabled={busy !== null}
          label={copy.label()}
          onchange={() => void toggle(e)}
        />
      {/snippet}
    </SettingRow>
  {/if}
{/each}
