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
  // Fields waiting for the publish after a save. Not reactive: nothing renders from it.
  let armed: string[] = [];
  function disarm(name: string): boolean {
    const was = armed.includes(name);
    armed = armed.filter((n) => n !== name);
    return was;
  }

  setContext<PluginFormScope>(PLUGIN_FORM_CONTEXT, {
    ...values,
    remove: (name) => {
      values.remove(name);
      edited.delete(name);
      disarm(name);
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
        armed = Object.keys(values.snapshot());
      },
      disarm: (name) => {
        if (name === undefined) armed = [];
        else disarm(name);
      },
      settle: disarm,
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
