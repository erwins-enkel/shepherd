<script lang="ts">
  // `section` node that isn't a tab (PluginSections renders two or more directly under the root
  // as tabs): a headed block. The label is verbatim plugin DATA (never i18n).
  import type { PluginUINode } from "#lib/types.js";
  // Same intentional recursion as PuiStack.
  // fallow-ignore-next-line circular-dependency
  import PuiStack from "./PuiStack.svelte";

  let { node }: { node: PluginUINode } = $props();
  const uid = $props.id();
  const label = $derived(String(node.props?.label ?? ""));
</script>

<section class="pui-section" aria-labelledby="{uid}-h">
  <h4 id="{uid}-h">{label}</h4>
  <PuiStack node={{ type: "stack", children: node.children }} />
</section>

<style>
  .pui-section {
    min-width: 0;
    padding-top: 8px;
  }
  h4 {
    margin: 0 0 6px;
    font-size: var(--fs-base);
    font-weight: 600;
    color: var(--color-ink-bright);
  }
</style>
