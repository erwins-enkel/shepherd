// Panel pieces shared by the bundled plugins: the language handling and the page layout they have
// in common (header, then Repositories / Rejected / Settings).

import type { PluginUIHeader, PluginUINode, PluginUIView } from "../types";

export type Locale = "en" | "de";

/** The view in every panel language; the UI picks the operator's. */
export function localizedView(build: (locale: Locale) => PluginUIView): PluginUIView {
  return { ...build("en"), locales: { de: build("de") } };
}

/** The language to answer a route call in. The UI sends its own language; anything else gets EN. */
export function requestLocale(req: Request): Locale {
  return /^de\b/i.test(req.headers.get("accept-language") ?? "") ? "de" : "en";
}

export const section = (
  id: string,
  label: string,
  children: PluginUINode[],
  count?: number,
): PluginUINode => ({
  type: "section",
  props: { id, label, ...(count === undefined ? {} : { count }) },
  children,
});

export const form = (children: PluginUINode[]): PluginUINode => ({ type: "form", children });

interface HeaderStrings {
  intro: string;
  statusOff: string;
  statusWaiting: string;
  lastPoll: string;
  pollNow: string;
}

interface PollState {
  lastPollAt: number;
  lastError: string | null;
  lastResult: Record<string, number>;
}

function pollStatus(enabled: boolean, st: PollState, t: HeaderStrings): PluginUIHeader["status"] {
  if (!enabled) return { text: t.statusOff };
  if (st.lastPollAt <= 0) return { text: t.statusWaiting };
  if (st.lastError) return { text: st.lastError, tone: "error", at: st.lastPollAt };
  const result = Object.entries(st.lastResult)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");
  return { text: result ? `${t.lastPoll}: ${result}` : t.lastPoll, at: st.lastPollAt };
}

/** Header of a polling plugin: what it does, its switch (saved by the plugin's `settings`
 *  route), the last poll, and "Poll now" while it is on. `status` overrides the poll line. */
export function pollHeader(
  enabled: boolean,
  st: PollState,
  t: HeaderStrings,
  status?: PluginUIHeader["status"],
): PluginUIHeader {
  return {
    description: t.intro,
    toggle: { param: "enabled", value: enabled, route: { method: "POST", path: "settings" } },
    status: status ?? pollStatus(enabled, st, t),
    ...(enabled
      ? { action: { label: t.pollNow, route: { method: "POST", path: "poll-now" } } }
      : {}),
  };
}
