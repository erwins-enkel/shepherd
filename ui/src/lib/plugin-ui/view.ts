import { getLocale } from "#lib/paraglide/runtime.js";
import type { PluginUINode, PluginUIView } from "#lib/types.js";

/** The view to show in Settings, in the app language when the plugin publishes it. Null when
 *  the plugin published nothing for this slot. */
export function settingsView(ui: PluginUIView | null): PluginUIView | null {
  if (ui?.slot !== "settings-panel") return null;
  return ui.locales?.[getLocale()] ?? ui;
}

/** The root's direct `section` children when they render as tabs: a lone section has nothing to
 *  switch to, so it stays a headed block and this returns none. */
export function rootSections(root: PluginUINode): PluginUINode[] {
  if (root.type !== "stack" || !Array.isArray(root.children)) return [];
  const sections = root.children.filter((c) => c.type === "section");
  return sections.length > 1 ? sections : [];
}
