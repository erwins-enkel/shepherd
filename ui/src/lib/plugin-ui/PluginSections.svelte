<script lang="ts">
  // The sections directly under a view's root, as tabs. Anything else under the root renders
  // above them. Every panel stays mounted and toggles via `hidden`, so an unsaved edit survives
  // a tab switch; panels are keyed by section id, so a section may come and go.
  import type { PluginUINode } from "#lib/types.js";
  import PluginUIRenderer from "./PluginUIRenderer.svelte";
  import { rootSections } from "./view";

  let { root }: { root: PluginUINode } = $props();

  const uid = $props.id();
  const sections = $derived(
    rootSections(root).map((s) => ({
      id: String(s.props?.id ?? ""),
      label: String(s.props?.label ?? ""),
      count: typeof s.props?.count === "number" ? s.props.count : 0,
      body: { type: "stack", props: { gap: "lg" }, children: s.children } satisfies PluginUINode,
    })),
  );
  const rest = $derived((root.children ?? []).filter((c) => c.type !== "section"));

  let picked = $state<string | null>(null);
  const active = $derived(sections.find((s) => s.id === picked)?.id ?? sections[0]?.id);
  let tabEls = $state<Record<string, HTMLButtonElement>>({});

  function onkeydown(e: KeyboardEvent) {
    const i = sections.findIndex((s) => s.id === active);
    let next: number;
    if (e.key === "ArrowRight") next = (i + 1) % sections.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + sections.length) % sections.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = sections.length - 1;
    else return;
    e.preventDefault();
    const id = sections[next]!.id;
    picked = id;
    tabEls[id]?.focus();
  }
</script>

{#if rest.length > 0}
  <PluginUIRenderer node={{ ...root, children: rest }} />
{/if}
<div class="tabs" role="tablist">
  {#each sections as s (s.id)}
    <button
      type="button"
      role="tab"
      id="{uid}-tab-{s.id}"
      aria-controls="{uid}-panel-{s.id}"
      aria-selected={active === s.id}
      tabindex={active === s.id ? 0 : -1}
      class={{ on: active === s.id }}
      bind:this={tabEls[s.id]}
      onclick={() => (picked = s.id)}
      {onkeydown}
    >
      {s.label}
      {#if s.count > 0}<span class="count">{s.count}</span>{/if}
    </button>
  {/each}
</div>
{#each sections as s (s.id)}
  <div
    class="tabpanel"
    role="tabpanel"
    id="{uid}-panel-{s.id}"
    aria-labelledby="{uid}-tab-{s.id}"
    hidden={active !== s.id}
  >
    <PluginUIRenderer node={s.body} />
  </div>
{/each}

<style>
  .tabs {
    display: flex;
    gap: 16px;
    border-bottom: 1px solid var(--color-line);
    overflow-x: auto;
  }
  .tabs button {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: transparent;
    border: 0;
    border-bottom: 1px solid transparent;
    padding: 8px 0;
    color: var(--color-muted);
    font: inherit;
    font-size: var(--fs-base);
    cursor: pointer;
  }
  .tabs button:hover {
    color: var(--color-ink);
  }
  .tabs button.on {
    color: var(--color-ink-bright);
    border-bottom-color: var(--color-amber);
  }
  .tabs button:focus-visible {
    outline: 1px solid var(--color-amber);
    outline-offset: -2px;
  }
  .count {
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    font-variant-numeric: tabular-nums;
    color: var(--color-muted);
  }
  .tabpanel {
    padding-top: 14px;
    min-width: 0;
  }
  @media (pointer: coarse) {
    .tabs button {
      min-height: 44px;
    }
  }
</style>
