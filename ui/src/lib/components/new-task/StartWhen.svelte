<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { Predecessor, StartWhen } from "./start-when.js";

  // When the new task starts: now, once fewer agents are working on the host, or once another
  // task's PR has merged. The task picker appears only for the last one. In the desktop footer it
  // takes its own line under the choice; in the phone sheet the two wrap.
  let {
    when,
    afterId,
    tasks,
    footer = false,
    onwhen,
    onafter,
  }: {
    when: StartWhen;
    /** The task to wait for; null until one is picked. */
    afterId: string | null;
    tasks: readonly Predecessor[];
    /** Rendered next to the submit button in New Task's desktop footer. */
    footer?: boolean;
    onwhen: (when: StartWhen) => void;
    onafter: (id: string | null) => void;
  } = $props();
</script>

{#snippet chevron()}
  {#if footer}
    <span class="chev" aria-hidden="true">▾</span>
  {/if}
{/snippet}

<div class={["start-when", { footer, waiting: when === "after" }]}>
  <label>
    <span>{m.newtask_when_label()}</span>
    <span class="field">
      <select value={when} onchange={(e) => onwhen(e.currentTarget.value as StartWhen)}>
        <option value="now">{m.newtask_when_now()}</option>
        <option value="room">{m.newtask_when_room()}</option>
        <option value="after">{m.newtask_when_after()}</option>
      </select>
      {@render chevron()}
    </span>
  </label>
  {#if when === "after"}
    {#if tasks.length > 0}
      <span class="field task">
        <select
          aria-label={m.newtask_when_task_label()}
          value={afterId ?? ""}
          onchange={(e) => onafter(e.currentTarget.value || null)}
        >
          <option value="">{m.newtask_when_task_pick()}</option>
          {#each tasks as t (t.id)}
            <option value={t.id}>{t.label}</option>
          {/each}
        </select>
        {@render chevron()}
      </span>
    {:else}
      <span class="none" role="status">{m.newtask_when_task_none()}</span>
    {/if}
  {/if}
</div>

<style>
  .start-when {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  label {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  /* Only the footer positions against it; in the sheet the select lays out as if unwrapped. */
  .field {
    display: contents;
  }
  select {
    min-width: 0;
    max-width: 100%;
    border: 1px solid var(--color-line);
    background: var(--color-panel-2);
    border-radius: 2px;
    padding: 4px 10px;
    font: inherit;
    color: var(--color-ink);
    cursor: pointer;
  }
  .task select {
    flex: 0 1 44ch;
  }
  select:focus-visible {
    outline: none;
    border-color: var(--color-line-bright);
  }
  @media (max-width: 768px), (pointer: coarse) {
    select {
      min-height: 44px;
      /* iOS zooms the page on focus below 16px. */
      font-size: max(16px, var(--fs-base));
    }
    .task select {
      flex: 1 1 100%;
    }
  }

  .footer {
    flex-direction: column;
    flex-wrap: nowrap;
    align-items: stretch;
    gap: 6px;
  }
  /* Takes the footer's spare width for the task names, never less than the choice above needs. */
  .footer.waiting {
    flex: 1 0 0;
    min-width: max-content;
    max-width: 44ch;
  }
  .footer .field {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1;
  }
  .footer select {
    appearance: none;
    /* As wide as the current choice, where supported: "Now" leaves the footer its room. */
    field-sizing: content;
    width: 100%;
    padding-right: 22px;
    text-overflow: ellipsis;
  }
  .footer .chev {
    position: absolute;
    right: 8px;
    pointer-events: none;
  }
  /* As wide as the block, without a long task name widening it. */
  .footer .task,
  .footer .none {
    width: 0;
    min-width: 100%;
  }
</style>
