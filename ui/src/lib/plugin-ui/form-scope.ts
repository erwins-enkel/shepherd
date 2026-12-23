import type { PluginFormScope } from "./context";

/** The values half of a form scope, shared by the whole-view scope and the `form` node. */
export function formValues(): Pick<PluginFormScope, "set" | "remove" | "snapshot"> {
  const fields: Record<string, unknown> = {};
  return {
    set: (name, value) => {
      fields[name] = value;
    },
    remove: (name) => {
      delete fields[name];
    },
    snapshot: () => ({ ...fields }),
  };
}
