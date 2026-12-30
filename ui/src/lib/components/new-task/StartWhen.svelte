<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { Predecessor, StartWhen } from "./start-when.js";

  // When the new task starts: now, once fewer agents are working on the host, or once another
  // task's PR has merged. The task picker appears only for the last one.
  let {
    when,
    afterId,
    tasks,
    onwhen,
    onafter,
  }: {
    when: StartWhen;
    /** The task to wait for; null until one is picked. */
    afterId: string | null;
    tasks: readonly Predecessor[];
    onwhen: (when: StartWhen) => void;
    onafter: (id: string | null) => void;
  } = $props();
</script>

<div class="start-when">
  <label>
    <span>{m.newtask_when_label()}</span>
    <select value={when} onchange={(e) => onwhen(e.currentTarget.value as StartWhen)}>
      <option value="now">{m.newtask_when_now()}</option>
      <option value="room">{m.newtask_when_room()}</option>
      <option value="after">{m.newtask_when_after()}</option>
    </select>
  </label>
  {#if when === "after"}
    {#if tasks.length > 0}
      <select
        class="task"
        aria-label={m.newtask_when_task_label()}
        value={afterId ?? ""}
        onchange={(e) => onafter(e.currentTarget.value || null)}
      >
        <option value="">{m.newtask_when_task_pick()}</option>
        {#each tasks as t (t.id)}
          <option value={t.id}>{t.label}</option>
        {/each}
      </select>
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
  .task {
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
    .task {
      flex: 1 1 100%;
    }
  }
</style>
