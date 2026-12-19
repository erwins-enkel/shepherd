<script lang="ts">
  // Repo-defined agent config (#4596): what the repo's own .claude/settings*.json and .mcp.json
  // configure for agents. Used by the clone/fork review step and the Readiness section. Commands,
  // rules and paths are verbatim repo data, not translated.
  import type { RepoAgentConfig } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { repoAgentConfigExplanation } from "#lib/tooltips/explanations.js";
  import InfoTip from "./InfoTip.svelte";
  import { fileNotes, fileSections, showTrustedWarning } from "./repo-agent-config-view";

  let { config }: { config: RepoAgentConfig } = $props();
</script>

<div class="rac">
  <div class="intro">
    <span>{m.repoagentcfg_intro()}</span>
    <InfoTip text={repoAgentConfigExplanation()} label={m.repoagentcfg_info_label()} />
  </div>
  {#if showTrustedWarning(config)}
    <div class="warn" role="alert">{m.repoagentcfg_trusted_warning()}</div>
  {/if}
  {#each config.files as f (f.path)}
    <section class="file">
      <div class="file-head">
        <span class="path">{f.path}</span>
        {#if f.status === "unparseable"}
          <span class="badge">{m.repoagentcfg_unparseable()}</span>
        {/if}
      </div>
      {#if f.status === "ok"}
        {#each fileSections(f) as sec (sec.label)}
          <div class="label">{sec.label}</div>
          <ul>
            {#each sec.rows as row, i (i)}
              <li>
                {#if row.meta}<span class="meta">{row.meta}</span>{/if}
                {#if row.code}<code>{row.code}</code>{/if}
                {#if row.text}<span>{row.text}</span>{/if}
              </li>
            {/each}
          </ul>
        {/each}
      {/if}
      {#each fileNotes(f) as note, i (i)}
        <div class="note">{note}</div>
      {/each}
    </section>
  {/each}
</div>

<style>
  .rac {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .intro {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  .warn {
    font-size: var(--fs-meta);
    color: var(--status-warn);
    border-left: 2px solid var(--status-warn);
    padding-left: 8px;
    line-height: 1.45;
  }
  .file {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .file-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .path {
    font-family: var(--font-mono);
    font-size: var(--fs-meta);
    color: var(--color-ink);
  }
  .badge {
    font-size: var(--fs-micro);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--color-red);
    border: 1px solid var(--color-red);
    border-radius: 2px;
    padding: 0 4px;
  }
  .label {
    font-size: var(--fs-micro);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--color-faint);
    margin-top: 4px;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  li {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .meta {
    font-family: var(--font-mono);
    color: var(--color-muted);
  }
  code {
    font-family: var(--font-mono);
    color: var(--color-ink);
    word-break: break-all;
    white-space: pre-wrap;
  }
  .note {
    font-size: var(--fs-meta);
    color: var(--color-faint);
    line-height: 1.45;
  }
</style>
