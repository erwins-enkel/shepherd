// The Herd flow view's toggles: layout, swimlanes, Needs me, Hide shipped, Show shelved. One
// persisted singleton so the choices survive closing the view. All localStorage access is
// try/caught like herd-layout.svelte.ts (private mode / SSR keep it in memory).
import type { FlowLaneMode } from "#lib/components/herd-flow.js";

export type FlowLayout = "board" | "continuity";

type Prefs = {
  layout: FlowLayout;
  lanes: FlowLaneMode;
  needsMe: boolean;
  hideShipped: boolean;
  showShelved: boolean;
};

const KEY = "shepherd:herd-flow";
const DEFAULTS: Prefs = {
  layout: "board",
  lanes: "repo",
  needsMe: false,
  hideShipped: false,
  showShelved: false,
};

function read(): Prefs {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const p = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof Prefs, unknown>>;
    return {
      layout: p.layout === "continuity" ? "continuity" : "board",
      lanes: p.lanes === "epic" || p.lanes === "none" ? p.lanes : "repo",
      needsMe: p.needsMe === true,
      hideShipped: p.hideShipped === true,
      showShelved: p.showShelved === true,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

class HerdFlowPrefs {
  layout = $state<FlowLayout>(DEFAULTS.layout);
  lanes = $state<FlowLaneMode>(DEFAULTS.lanes);
  needsMe = $state(DEFAULTS.needsMe);
  hideShipped = $state(DEFAULTS.hideShipped);
  showShelved = $state(DEFAULTS.showShelved);

  constructor() {
    this.load();
  }

  /** (Re)read the prefs from storage. */
  load() {
    const p = read();
    this.layout = p.layout;
    this.lanes = p.lanes;
    this.needsMe = p.needsMe;
    this.hideShipped = p.hideShipped;
    this.showShelved = p.showShelved;
  }

  /** Persist the current choices. */
  save() {
    const p: Prefs = {
      layout: this.layout,
      lanes: this.lanes,
      needsMe: this.needsMe,
      hideShipped: this.hideShipped,
      showShelved: this.showShelved,
    };
    try {
      localStorage.setItem(KEY, JSON.stringify(p));
    } catch {
      /* storage unavailable — the choice stays in-memory only */
    }
  }
}

export const herdFlowPrefs = new HerdFlowPrefs();
