import { getLocale } from "#lib/paraglide/runtime.js";
import type { PluginUINode, PluginUIView } from "#lib/types.js";

/** The view to show in Settings, in the app language when the plugin publishes it. Null when
 *  the plugin published nothing for this slot. */
export function settingsView(ui: PluginUIView | null): PluginUIView | null {
  if (ui?.slot !== "settings-panel") return null;
  return ui.locales?.[getLocale()] ?? ui;
}

/** The root's direct `section` children, which render as tabs. */
export function rootSections(root: PluginUINode): PluginUINode[] {
  if (root.type !== "stack" || !Array.isArray(root.children)) return [];
  return root.children.filter((c) => c.type === "section");
}
