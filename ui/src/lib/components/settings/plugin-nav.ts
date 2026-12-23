import { m } from "#lib/paraglide/messages.js";
import { getLocale } from "#lib/paraglide/runtime.js";
import { settingsView } from "#lib/plugin-ui/view.js";
import { matchCount, type SettingsChildNav, type SettingsNavState } from "#lib/settings-search.js";
import type { PluginInfo, PluginUINode, PluginUIView } from "#lib/types.js";

/** Rail and overview order. */
export function sortedPlugins(plugins: PluginInfo[]): PluginInfo[] {
  return [...plugins].sort((a, b) => a.name.localeCompare(b.name, getLocale()));
}

/** How a plugin is doing, for its mark. Null when it runs fine and has no switch of its own. */
export function pluginState(plugin: PluginInfo): SettingsNavState | null {
  if (plugin.health === "errored") return "error";
  if (plugin.health === "timed-out") return "warn";
  const toggle = settingsView(plugin.ui)?.header?.toggle;
  if (!toggle) return null;
  return toggle.value ? "on" : "off";
}

export function stateLabel(state: SettingsNavState): string {
  switch (state) {
    case "error":
      return m.plugins_health_errored();
    case "warn":
      return m.plugins_health_timed_out();
    case "on":
      return m.plugins_on();
    case "off":
      return m.plugins_off();
  }
}

function nodeLabels(node: PluginUINode): string[] {
  const own = typeof node.props?.label === "string" ? [node.props.label] : [];
  return [...own, ...(node.children ?? []).flatMap(nodeLabels)];
}

function searchRows(name: string, view: PluginUIView | null): string[][] {
  const action = view?.header?.action;
  const labels = view
    ? [
        ...(action ? nodeLabels({ type: "action-button", props: action }) : []),
        ...nodeLabels(view.root),
      ]
    : [];
  return [[name], ...labels.map((l) => [l])];
}

/** The rail entries under Plugins: every loaded plugin, found by its name or by the label of a
 *  section, field or button it publishes. */
export function pluginNav(plugins: PluginInfo[], query: string): SettingsChildNav[] {
  return sortedPlugins(plugins).map((p) => {
    const state = pluginState(p);
    return {
      id: p.id,
      label: p.name,
      state,
      stateLabel: state ? stateLabel(state) : "",
      matchCount: matchCount(searchRows(p.name, settingsView(p.ui)), query),
    };
  });
}

/** `text · time` for a header status; the date is added unless it is today. */
export function statusText(status: { text: string; at?: number }, now = new Date()): string {
  if (status.at === undefined) return status.text;
  const at = new Date(status.at);
  if (Number.isNaN(at.getTime())) return status.text;
  const today = at.toDateString() === now.toDateString();
  const time = at.toLocaleString(getLocale(), {
    ...(today ? {} : { day: "numeric", month: "short" }),
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${status.text} · ${time}`;
}
