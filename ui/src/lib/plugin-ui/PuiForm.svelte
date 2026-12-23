<script lang="ts">
  // `form` node: gives its input nodes a field scope of their own, so a `submit: true` button
  // inside sends only this form's fields, and tracks which of them hold unsaved edits.
  import { setContext } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import type { PluginUINode } from "#lib/types.js";
  import { PLUGIN_FORM_CONTEXT, type PluginFormScope } from "./context";
  import { formValues } from "./form-scope";
  // Same intentional recursion as PuiStack.
  // fallow-ignore-next-line circular-dependency
  import PuiStack from "./PuiStack.svelte";

  let { node }: { node: PluginUINode } = $props();

  const values = formValues();
  const edited = new SvelteSet<string>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- read by fields after a publish, never rendered
  const armed = new Set<string>();

  setContext<PluginFormScope>(PLUGIN_FORM_CONTEXT, {
    ...values,
    remove: (name) => {
      values.remove(name);
      edited.delete(name);
      armed.delete(name);
    },
    edits: {
      get dirty() {
        return edited.size > 0;
      },
      get published() {
        return node;
      },
      mark: (name, dirty) => {
        if (dirty) edited.add(name);
        else edited.delete(name);
      },
      arm: () => {
        for (const name of Object.keys(values.snapshot())) armed.add(name);
      },
      disarm: (name) => {
        if (name === undefined) armed.clear();
        else armed.delete(name);
      },
      settle: (name) => armed.delete(name),
    },
  });
</script>

<div class="pui-form">
  <PuiStack node={{ type: "stack", props: { gap: "lg" }, children: node.children }} />
</div>

<style>
  .pui-form {
    min-width: 0;
  }
</style>
