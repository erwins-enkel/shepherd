import type { DrainStatus, Epic, EpicSummary } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { basename } from "#lib/basename.js";
import { firstSafeHttpUrl } from "#lib/url.js";
import { progress, queuePosition } from "../epic-panel";
import { epicIssueUrl, epicMenuModel, type EpicMenuModel } from "../epic-menu";
import type { CtxHead, CtxItem, CtxModel } from "./model";

export type EpicMenuActions = {
  /** Ask the assistant about the epic; absent → no item. */
  ask?: () => void;
  /** Show the epic's details (herd: the epic detail; Repos: the preview at the row); absent → no
   *  item. */
  details?: () => void;
  diagnose: () => void;
  approve: () => void;
  pause: () => void;
  /** Start a stopped run or resume a paused one (two-click). */
  start: () => void;
  unqueue: () => void;
  toggleMode: () => void;
  importStructure: () => void;
  openForge: (url: string) => void;
  end: () => void;
};

export type EpicMenuInput = {
  parent: number;
  title: string;
  /** The epic's record; absent while the Repos overview fetches it — no run or danger block yet. */
  epic?: Epic;
  /** The list summary: run status and progress for the context line until the record arrives;
   *  its source keeps "Import structure" on offer while the record loads or fails to. */
  summary?: Pick<EpicSummary, "status" | "merged" | "total"> & Partial<Pick<EpicSummary, "source">>;
  /** The parent issue's URL as the Repos row holds it; counts only while the record is missing. */
  issueUrl?: string;
  /** The epic's repo drain: its run picture decides the state, what starts and what unqueues. */
  drain: DrainStatus | null | undefined;
  /** A closed epic shown only to reach a child (#3892): no run or danger block, whatever the record
   *  and drain say, and the state reads "closed". */
  readOnly?: boolean;
  actions: EpicMenuActions;
};

/** The parent issue's forge URL, the one lookup every epic menu uses. A loaded record decides it
 *  the same way in every host: the record's own `parentUrl`, else one derived from a child (an
 *  older server). Only while the record loads does the Repos row's own issue URL stand in. */
export function epicParentUrl(epic: Epic | undefined, issueUrl?: string): string | null {
  if (epic) return firstSafeHttpUrl(epic.parentUrl) ?? epicIssueUrl(epic);
  return firstSafeHttpUrl(issueUrl);
}

/** The epic menu (epic #3888), the same in the herd and the Repos overview: context line, then
 *  understand → run → open, and ending the epic as the danger block. What doesn't fit is left out.
 *  What the run block offers comes from {@link epicMenuModel}. */
export function epicContextModel(input: EpicMenuInput): CtxModel {
  const { epic, actions } = input;
  const run = epic && !input.readOnly ? epicMenuModel(epic, input.drain) : null;
  const url = epicParentUrl(epic, input.issueUrl);
  const openForge = url
    ? [item("github", "↗", m.ctxmenu_open_github(), () => actions.openForge(url))]
    : [];
  // A markdown epic imports its structure as native sub-issues and links — read from the record,
  // else the list summary, so the action survives a record that is loading or failed to load.
  const importable = !input.readOnly && (epic?.source ?? input.summary?.source) === "markdown";
  const runGroup = [
    ...(run ? runItems(run, actions) : []),
    ...(importable ? [item("import", "⇣", m.epic_import(), actions.importStructure)] : []),
  ];
  return {
    head: epicHead(input),
    groups: [
      { key: "understand", items: understandItems(actions) },
      { key: "run", heading: m.ctxmenu_group_run(), items: runGroup },
      { key: "open", items: openForge },
    ],
    danger: run?.end ? [endItem(run.end.promotes, actions.end)] : [],
  };
}

/** The question "Ask the assistant" types into the assistant's input (never sent). */
export function epicAskQuestion(repoPath: string, number: number): string {
  return m.operator_assistant_ask_epic({ number, repo: basename(repoPath) });
}

function item(key: string, icon: string, label: string, onselect: () => void): CtxItem {
  return { key, icon, label, onselect };
}

function epicHead(input: EpicMenuInput): CtxHead {
  return {
    id: `#${input.parent}`,
    kind: m.ctxmenu_kind_epic(),
    accent: true,
    state: epicState(input),
    title: input.title,
  };
}

/** The context line's state: leads (with progress), awaits approval, paused, queued or stopped. */
function epicState({ parent, epic, summary, drain, readOnly }: EpicMenuInput): CtxHead["state"] {
  if (readOnly) return { label: m.ctxmenu_state_closed(), tone: "done" };
  const status = epic?.run.status ?? summary?.status ?? "idle";
  if (status === "running") {
    if (drain?.epicParent === parent && drain.reason === "awaiting_approval")
      return { label: m.ctxmenu_state_awaiting(), tone: "review" };
    const counts = epic
      ? progress(epic.children)
      : { merged: summary?.merged ?? 0, total: summary?.total ?? 0 };
    return { label: m.ctxmenu_state_leads(counts), tone: "running" };
  }
  if (status === "paused") return { label: m.ctxmenu_state_paused(), tone: "warn" };
  const position = queuePosition(drain?.runSummary, parent);
  if (position != null) return { label: m.epic_role_queued({ position }), tone: "idle" };
  return { label: m.ctxmenu_state_stopped(), tone: "idle" };
}

function understandItems(actions: EpicMenuActions): CtxItem[] {
  const { ask, details } = actions;
  return [
    ...(ask ? [item("ask", "✦", m.operator_assistant_ask(), ask)] : []),
    ...(details ? [item("details", "≡", m.issuemenu_details(), details)] : []),
    item("diagnose", "⌕", m.epic_diag_open(), actions.diagnose),
  ];
}

function runItems(run: EpicMenuModel, actions: EpicMenuActions): CtxItem[] {
  const items: CtxItem[] = [];
  if (run.approve) items.push(item("approve", "→", m.epic_approve_next(), actions.approve));
  if (run.pause) items.push(item("pause", "‖", m.epic_pause(), actions.pause));
  if (run.start) items.push(startItem(run.start, actions.start));
  if (run.unqueue) items.push(item("unqueue", "⤒", m.epic_unqueue(), actions.unqueue));
  items.push({
    ...item("attended", run.attended ? "✓" : "☐", m.epicmenu_attended(), actions.toggleMode),
    checked: run.attended,
  });
  return items;
}

function startItem(kind: "start" | "resume", start: () => void): CtxItem {
  const resume = kind === "resume";
  return {
    ...item("start", "▶", resume ? m.epicmenu_resume() : m.epic_start(), start),
    confirm: resume ? m.hold_cta_epic_resume_arm() : m.hold_cta_epic_start_arm(),
  };
}

/** Ending the epic: two-click, its title names the queued epic that then starts. */
function endItem(promotes: number | null, end: () => void): CtxItem {
  return {
    ...item("end", "■", m.epic_stop(), end),
    confirm: m.epicmenu_stop_confirm(),
    title:
      promotes == null ? m.epicmenu_stop_title() : m.epic_stop_promotes_title({ epic: promotes }),
  };
}
