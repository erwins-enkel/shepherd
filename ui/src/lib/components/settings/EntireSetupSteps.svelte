<script lang="ts">
  import { renewCommands, setupCommands } from "#lib/entire-settings.js";
  import { m } from "#lib/paraglide/messages.js";
  import "./settings-controls.css";

  // The steps on Entire itself (#4763), as commands to copy: Shepherd never runs the Entire CLI,
  // since that would act with the operator's full account. With `accountId` it shows how to renew
  // that account's secret, else how to create a service account.
  let { accountId = null }: { accountId?: string | null } = $props();

  const uid = $props.id();
  let project = $state("");
  let repo = $state("");
  let copied = $state<string | null>(null);
  let copyFailed = $state(false);

  const commands = $derived(accountId ? renewCommands(accountId) : setupCommands(project, repo));

  async function copy(command: string) {
    copyFailed = false;
    try {
      await navigator.clipboard.writeText(command);
      copied = command;
      setTimeout(() => (copied = null), 1500);
    } catch {
      copyFailed = true; // insecure context or denied; the command stays selectable
    }
  }
</script>

<details class="steps">
  <summary>
    {accountId ? m.settings_entire_steps_renew() : m.settings_entire_steps_title()}
  </summary>
  <p class="hint">
    {accountId ? m.settings_entire_steps_renew_hint() : m.settings_entire_steps_hint()}
  </p>
  {#if !accountId}
    <div class="names">
      <label for="{uid}-project">
        <span class="set-lbl">{m.settings_entire_project_label()}</span>
        <input id="{uid}-project" class="set-txt" spellcheck="false" bind:value={project} />
      </label>
      <label for="{uid}-repo">
        <span class="set-lbl">{m.settings_entire_repo_label()}</span>
        <input id="{uid}-repo" class="set-txt" spellcheck="false" bind:value={repo} />
      </label>
    </div>
  {/if}
  <ol>
    {#each commands as command (command)}
      <li>
        <code>{command}</code>
        <button type="button" class="set-gbtn" onclick={() => copy(command)}>
          {copied === command ? m.settings_entire_copied() : m.settings_entire_copy()}
        </button>
      </li>
    {/each}
  </ol>
  {#if copyFailed}<p class="hint bad" role="alert">{m.settings_entire_copy_failed()}</p>{/if}
  {#if !accountId}<p class="hint">{m.settings_entire_gate_reminder()}</p>{/if}
</details>

<style>
  .steps {
    font-size: var(--fs-base);
    color: var(--color-ink);
  }
  summary {
    cursor: pointer;
  }
  .names {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin: 8px 0;
  }
  .names label {
    flex: 1;
    min-width: 10em;
  }
  ol {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 8px 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
  }
  code {
    font-family: var(--font-mono);
    font-size: var(--fs-meta);
    color: var(--color-ink-bright);
    overflow-wrap: anywhere;
    user-select: all;
  }
  .hint {
    margin: 6px 0 0;
    font-size: var(--fs-meta);
    line-height: 1.5;
    color: var(--color-muted);
  }
  .bad {
    color: var(--color-red);
  }
</style>
