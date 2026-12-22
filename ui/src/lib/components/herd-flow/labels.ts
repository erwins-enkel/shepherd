// Display strings + stage hues for the Herd flow view, so every surface (board, rails, phone
// tabs, header bar) names and colours a station the same way.
import { m } from "#lib/paraglide/messages.js";
import { formatAgo } from "#lib/format.js";
import type { FlowClock, FlowColumn, FlowFlag, FlowLane } from "#lib/components/herd-flow.js";
import { STALE_AGE_MS } from "#lib/components/herd-flow.js";

export function stageLabel(c: FlowColumn): string {
  switch (c) {
    case "planning":
      return m.herdflow_stage_planning();
    case "building":
      return m.herdflow_stage_building();
    case "ci":
      return m.herdflow_stage_ci();
    case "review":
      return m.herdflow_stage_review();
    case "ready":
      return m.herdflow_stage_ready();
    case "merging":
      return m.herdflow_stage_merging();
    case "shipped":
      return m.herdflow_stage_shipped();
    case "shelved":
      return m.herdflow_stage_shelved();
  }
}

export function stageHint(c: FlowColumn): string {
  switch (c) {
    case "planning":
      return m.herdflow_hint_planning();
    case "building":
      return m.herdflow_hint_building();
    case "ci":
      return m.herdflow_hint_ci();
    case "review":
      return m.herdflow_hint_review();
    case "ready":
      return m.herdflow_hint_ready();
    case "merging":
      return m.herdflow_hint_merging();
    case "shipped":
      return m.herdflow_hint_shipped();
    case "shelved":
      return m.herdflow_hint_shelved();
  }
}

/** Each station's hue (tokens only): Planning slate, Building data-1, CI data-3, Review violet,
 *  Ready amber, Merging and Shipped dimmed greens, Shelved faint. Review, Merging and Shipped are
 *  the shared --status-* tokens an epic's children use too (epic-tone.ts). */
export const STAGE_HUE: Record<FlowColumn, string> = {
  planning: "var(--color-slate)",
  building: "var(--color-data-1)",
  ci: "var(--color-data-3)",
  review: "var(--status-review)",
  ready: "var(--color-amber)",
  merging: "var(--status-merging)",
  shipped: "var(--status-merged)",
  shelved: "var(--color-faint)",
};

export function flagLabel(f: FlowFlag): string {
  switch (f.kind) {
    case "needsInput":
      return m.herdflow_flag_needs_input();
    case "train":
      return m.herdflow_flag_train({ pos: f.pos, total: f.total });
    case "mergeQueue":
      return m.herdflow_flag_merge_queue();
    case "ciFailed":
      return m.herdflow_flag_ci_failed();
    case "ciRunning":
      return m.herdflow_flag_ci_running();
    case "reviewing":
      return m.herdflow_flag_reviewing();
    case "changesRequested":
      return m.herdflow_flag_changes();
    case "draftSignoff":
      return m.herdflow_flag_draft();
    case "behind":
      return f.base ? m.herdflow_flag_behind({ base: f.base }) : m.herdflow_flag_behind_base();
    case "conflict":
      return m.herdflow_flag_conflict();
    case "branchProtection":
      return m.herdflow_flag_branch_protection();
    case "shelved":
      return m.herdflow_flag_shelved({ stage: stageLabel(f.was) });
  }
}

/** Flags that mean something is wrong (red) rather than merely explaining the position. */
export function flagTone(f: FlowFlag): "alert" | "info" {
  return f.kind === "ciFailed" || f.kind === "conflict" || f.kind === "changesRequested"
    ? "alert"
    : "info";
}

function clockLabel(c: FlowClock): string {
  switch (c) {
    case "start":
      return m.herdflow_clock_start();
    case "ciStart":
      return m.herdflow_clock_ci_start();
    case "ciFail":
      return m.herdflow_clock_ci_fail();
    case "resting":
      return m.herdflow_clock_resting();
    case "verdict":
      return m.herdflow_clock_verdict();
    case "train":
      return m.herdflow_clock_train();
    case "archived":
      return m.herdflow_clock_archived();
  }
}

/** A card's age readout: the compact age, whether it is past the stale mark, and a sentence
 *  naming the clock it reads. */
export function ageOf(since: { at: number; clock: FlowClock }, now: number) {
  const age = formatAgo(now - since.at);
  return {
    age,
    stale: now - since.at > STALE_AGE_MS,
    title: m.herdflow_age({ age, clock: clockLabel(since.clock) }),
  };
}

/** A lane's name as one plain string (accessible names, phone group headings). */
export function laneName(lane: FlowLane): string {
  switch (lane.kind) {
    case "repo":
      return lane.name;
    case "epic":
      return `#${lane.epic} ${lane.name}`;
    case "noEpic":
      return m.herdflow_lane_no_epic();
    case "all":
      return m.herdflow_lane_all();
  }
}
