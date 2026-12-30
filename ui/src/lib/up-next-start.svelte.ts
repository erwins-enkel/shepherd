import { isCodexFamilyModel } from "./types";
import type {
  AgentProvider,
  Issue,
  PullRequest,
  Steer,
  UpNextItem,
  UpNextPr,
  UpNextQuickStart,
  UpNextQuickStarts,
} from "./types";
import type { HerdStore } from "./store.svelte";
import { getUpNextBody, startUpNext, type UpNextStartChoice } from "./api";
import { toasts } from "./toasts.svelte";
import { clock } from "./now.svelte";
import { m } from "./paraglide/messages";
import {
  capacitySuggestedProvider,
  claudeUsageHoldLikely,
  readyAgentProviders,
} from "./provider-capacity";
import { upNextKey, upNextUi } from "./up-next-ui.svelte";

/** What starting Up Next work needs from the page: provider capacity and the CLI-picker
 *  settings. Threaded from +page (via Herd for the rail panel). */
export type UpNextLaunchContext = {
  /** `sessions` names the session working on a PR in the PR preview. */
  store: Pick<HerdStore, "diagnostics" | "usageLimits"> & Partial<Pick<HerdStore, "sessions">>;
  defaultAgentProvider: AgentProvider;
  upnextSkipCliPicker: boolean;
  /** Per-CLI quick-start presets (#3507); absent → no quick-start chips. */
  upnextQuickStarts?: UpNextQuickStarts;
  usageHoldEnabled: boolean;
  usageHoldPct: number;
  nowMs: number;
  /** The backlog's steer quick-launch (spawn with the steer's prompt + the issue, no dialog):
   *  "created"/"held", or null when it fell back to the New Task dialog. Absent → no steers. */
  onquick?: (repoPath: string, issue: Issue, steer: Steer) => Promise<"created" | "held" | null>;
  /** Open Settings on the steers editor. */
  onmanagesteers?: () => void;
  /** Open Settings on the Coding CLI panel, where the quick-start presets live. */
  onmanagequickstarts?: () => void;
  /** "+ Review" on a PR: the New Task composer seeded with a review of it (the PRs tab's path). */
  onreviewpr?: (repoPath: string, pr: Pick<PullRequest, "number" | "url">) => void;
  /** "Merge-Train starten" for the ticked PRs: the hand-picked train behind its confirmation. */
  onlaunchtrain?: (prs: UpNextPr[]) => void;
};

/** An Up Next row as the backlog's Issue shape, for the issue-steer quick-launch. */
function upNextIssue(it: UpNextItem, body: string): Issue {
  return {
    ...it.issueRef,
    body,
    labels: it.labels,
    labelColors: it.labelColors,
    createdAt: it.createdAt,
    assignees: [],
  };
}

/** Toasts for the rows a start did not start: skipped because a session already works on them, and
 *  failed. */
function reportStartErrors(
  errors: Awaited<ReturnType<typeof startUpNext>>["errors"],
  choice: UpNextStartChoice | undefined,
) {
  const skipped = errors.filter((e) => e.code === "already_in_progress");
  const failed = errors.filter((e) => e.code !== "already_in_progress");
  if (skipped.length > 0) {
    const items = skipped.map((e) => `#${e.number} (${e.desig ?? "?"})`).join(", ");
    toasts.info(m.upnext_already_working({ items }), {
      key: "upnext-already-working",
      alert: true,
    });
  }
  if (failed.length > 0) {
    // Failure surfaced as a 12s alert — tone-namespaced dedupe key so repeats collapse.
    const detail =
      failed.length === 1 && isCodexFamilyModel(choice?.model) ? failed[0]?.error : undefined;
    toasts.info(detail ?? m.upnext_start_failed({ count: failed.length }), {
      key: "upnext-start-failed",
      alert: true,
    });
  }
}

/** The toast for held rows: by reason when they share one, else the usage text. */
function heldText(held: Awaited<ReturnType<typeof startUpNext>>["held"]): string {
  const count = held.length;
  if (held.every((h) => h.reason === "queued")) return m.upnext_queued({ count });
  if (held.every((h) => h.reason === "memory")) return m.upnext_held_memory({ count });
  return m.upnext_held({ count });
}

/** Starts Up Next rows — from the panel's batch bar or the preview's Start. Owns the in-flight
 *  flag and the anchored CLI picker; each surface holds its own starter and renders the picker
 *  through UpNextStartPicker. Started rows leave the shared selection. */
export class UpNextStarter {
  #ctx: () => UpNextLaunchContext | null;
  starting = $state(false);
  picker = $state<{
    items: UpNextItem[];
    queue: boolean;
    x: number;
    y: number;
    opener: HTMLElement;
  } | null>(null);

  constructor(ctx: () => UpNextLaunchContext | null) {
    this.#ctx = ctx;
  }

  // Plain getters over the page context: they stay reactive wherever they are read, and are
  // cheap enough not to need memoizing.
  get usageLimits() {
    return this.#ctx()?.store.usageLimits ?? null;
  }
  get nowMs() {
    return this.#ctx()?.nowMs ?? clock.current;
  }
  get quickStarts(): UpNextQuickStarts {
    return this.#ctx()?.upnextQuickStarts ?? {};
  }
  get holdPct() {
    return this.#ctx()?.usageHoldPct ?? 80;
  }
  get diagnostics() {
    return this.#ctx()?.store.diagnostics ?? null;
  }
  get holdLikely() {
    const ctx = this.#ctx();
    return claudeUsageHoldLikely(
      this.usageLimits,
      ctx?.usageHoldEnabled ?? false,
      ctx?.usageHoldPct ?? 80,
    );
  }
  get suggestedProvider() {
    const ctx = this.#ctx();
    return capacitySuggestedProvider(
      ctx?.defaultAgentProvider ?? "claude",
      ctx?.store.diagnostics ?? null,
      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- throwaway lookup arg, never mutated
      new Set<AgentProvider>(this.holdLikely ? ["claude"] : []),
    );
  }

  /** Start (or `queue`), opening the CLI picker first when more than one provider is ready. */
  request(items: UpNextItem[], opener: HTMLElement, queue = false) {
    if (this.starting || this.picker || items.length === 0) return;
    const ready = readyAgentProviders(this.#ctx()?.store.diagnostics ?? null);
    if (ready.length >= 2) {
      if (this.#ctx()?.upnextSkipCliPicker ?? false) {
        void this.start(items, { agentProvider: this.suggestedProvider }, queue);
        return;
      }
      const r = opener.getBoundingClientRect();
      this.picker = { items, queue, x: r.left, y: r.bottom + 4, opener };
      return;
    }
    if (ready.length === 1) {
      void this.start(items, { agentProvider: ready[0]! }, queue);
      return;
    }
    void this.start(items, undefined, queue);
  }

  /** Start one row with a CLI's quick-start preset: no picker, whatever `upnextSkipCliPicker`
   *  says. A Claude start over the hold threshold is held by the server, as for any start. */
  startQuick(item: UpNextItem, provider: AgentProvider, preset: UpNextQuickStart) {
    return this.start([item], {
      agentProvider: provider,
      model: preset.model,
      effort: preset.effort,
    });
  }

  /** Start one row with an issue steer through the page's quick-launch. No CLI picker: the
   *  steer's own CLI pin (or the default) applies, as on a backlog row. */
  async startWithSteer(item: UpNextItem, steer: Steer) {
    const onquick = this.#ctx()?.onquick;
    if (!onquick || this.starting) return;
    this.starting = true;
    try {
      const { body } = await getUpNextBody(item.repoPath, item.issueRef.number);
      const res = await onquick(item.repoPath, upNextIssue(item, body), steer);
      if (res === "created") {
        toasts.info(m.upnext_started({ count: 1 }), { key: "upnext-started" });
      } else if (res === "held") {
        toasts.info(m.upnext_held({ count: 1 }), { key: "upnext-held" });
      }
      if (res) upNextUi.selected.delete(upNextKey(item));
    } catch {
      toasts.info(m.upnext_start_failed({ count: 1 }), {
        key: "upnext-start-failed",
        alert: true,
      });
    } finally {
      this.starting = false;
    }
  }

  confirmPicker(choice: UpNextStartChoice) {
    const p = this.picker;
    this.picker = null;
    if (!p) return;
    void this.start(p.items, choice, p.queue);
  }

  async start(items: UpNextItem[], choice?: UpNextStartChoice, queue = false) {
    if (this.starting || items.length === 0) return;
    this.starting = true;
    try {
      const res = await startUpNext(
        items.map((it) => ({ repoPath: it.repoPath, issueRef: it.issueRef })),
        choice,
        queue,
      );
      if (res.created.length > 0) {
        toasts.info(m.upnext_started({ count: res.created.length }), { key: "upnext-started" });
      }
      if (res.held.length > 0) {
        toasts.info(heldText(res.held), { key: "upnext-held" });
      }
      reportStartErrors(res.errors, choice);
      if (res.created.length === 0 && res.held.length === 0 && res.errors.length === 0) {
        toasts.info(m.upnext_start_failed({ count: items.length }), {
          key: "upnext-start-failed",
          alert: true,
        });
      }
      // Clear only the ones we just started; the WS snapshot refresh removes them shortly.
      for (const it of items) upNextUi.selected.delete(upNextKey(it));
    } catch {
      toasts.info(m.upnext_start_failed({ count: items.length }), {
        key: "upnext-start-failed",
        alert: true,
      });
    } finally {
      this.starting = false;
    }
  }
}
