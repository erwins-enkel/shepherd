import type { SessionStatus } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { elapsedCoarse } from "#lib/format.js";
import type { CtxItem, CtxLine, CtxModel, CtxTone } from "./model";

/** The context line's state: label and dot colour. */
export type SessionMenuState = { label: string; tone: CtxTone };

/** What the session menu offers. Every handler is optional: absent → no item, so the host decides
 *  each condition (UnitRow's, as before the scaffold) and the model only orders. */
export type SessionMenuActions = {
  ask?: () => void;
  merge?: () => void;
  ready?: () => void;
  stop?: () => void;
  resume?: () => void;
  amend?: () => void;
  rename?: () => void;
  shelve?: () => void;
  relaunch?: () => void;
  relaunchTrusted?: () => void;
  relaunchElsewhere?: () => void;
  variant?: () => void;
  replace?: () => void;
  promoteDb?: () => void;
  bringBack?: () => void;
  jump?: () => void;
  cleanTerminal?: () => void;
  repoSettings?: () => void;
  openPr?: () => void;
  decommission?: () => void;
};

export type SessionMenuInput = {
  /** The task ID (`TASK-0412`). */
  desig: string;
  title: string;
  state: SessionMenuState;
  /** Marked ready to merge — checks "Mark ready". */
  ready?: boolean;
  /** Shelved — "Shelve" reads "Unshelve". */
  shelved?: boolean;
  /** The issue the session works on — "Go to #N". */
  issueNumber?: number | null;
  /** The session's PR — "Open PR" notes it. */
  prNumber?: number | null;
  /** The repo "Repo settings …" opens, noted beside it. */
  repoName?: string;
  /** The repo's short status and hints, as lines under "Repo settings …". */
  repoStatus?: { line: string; hints: string[] };
  /** Another machine's name: the menu ends with a line saying the rest only works there. */
  host?: string;
  actions: SessionMenuActions;
};

/** The state on the context line, by the row's display status. A working session reads as
 *  working even when it is marked ready; another machine's name follows the state. */
export function sessionMenuState(input: {
  status: SessionStatus;
  readyToMerge: boolean;
  /** ms epoch of the session's last activity — a resting session counts from here. */
  idleSince: number;
  nowMs: number;
  host?: string;
}): SessionMenuState {
  const base = baseState(input);
  if (!input.host) return base;
  return {
    label: m.ctxmenu_state_on_host({ state: base.label, host: input.host }),
    tone: base.tone,
  };
}

function baseState(input: {
  status: SessionStatus;
  readyToMerge: boolean;
  idleSince: number;
  nowMs: number;
}): SessionMenuState {
  if (input.status === "archived") return { label: m.ctxmenu_state_finished(), tone: "done" };
  if (input.status === "running") return { label: m.ctxmenu_state_working(), tone: "running" };
  if (input.readyToMerge) return { label: m.ctxmenu_state_pr_ready(), tone: "ready" };
  if (input.status === "blocked") return { label: m.ctxmenu_state_blocked(), tone: "blocked" };
  if (input.status === "done") return { label: m.ctxmenu_state_session_waiting(), tone: "done" };
  const time = elapsedCoarse(input.idleSince, input.nowMs);
  return { label: m.ctxmenu_state_resting({ time }), tone: "idle" };
}

/** The session menu (epic #3888), on a herd card and a Done row: context line, then understand →
 *  steer (PR, Agent, Relaunch, Database, Archive) → open, and decommission as the danger block. */
export function sessionContextModel(input: SessionMenuInput): CtxModel {
  const a = input.actions;
  return {
    head: {
      id: input.desig,
      kind: m.ctxmenu_kind_session(),
      state: input.state,
      title: input.title,
    },
    groups: [
      { key: "understand", items: present([opt(a.ask, "ask", "✦", m.operator_assistant_ask())]) },
      { key: "pr", heading: m.ctxmenu_group_pr(), items: prItems(input) },
      { key: "agent", heading: m.ctxmenu_group_agent(), items: agentItems(input) },
      { key: "relaunch", heading: m.ctxmenu_group_relaunch(), items: relaunchItems(a) },
      { key: "database", heading: m.ctxmenu_group_database(), items: databaseItems(a) },
      { key: "archive", heading: m.ctxmenu_group_archive(), items: archiveItems(a) },
      { key: "open", items: openItems(input) },
    ],
    danger: present([
      opt(a.decommission, "decommission", "✕", m.cardmenu_decommission(), {
        title: m.viewport_decommission_title(),
      }),
    ]),
    foot: input.host ? m.ctxmenu_session_remote_more({ host: input.host }) : undefined,
  };
}

function prItems({ actions, ready = false }: SessionMenuInput): CtxItem[] {
  return present([
    opt(actions.merge, "merge", "⇥", m.prbadge_merge()),
    opt(actions.ready, "ready", ready ? "✓" : "☐", m.prrow_menu_mark_ready(), {
      checked: ready,
      title: ready ? m.gitrail_ready_on_title() : m.gitrail_ready_off_title(),
    }),
  ]);
}

function agentItems({ actions: a, shelved = false }: SessionMenuInput): CtxItem[] {
  return present([
    opt(a.stop, "stop", "⎋", m.cardmenu_stop(), {
      note: m.ctxmenu_key_esc(),
      title: m.cardmenu_stop_title(),
    }),
    opt(a.resume, "resume", "↻", m.cardmenu_resume()),
    opt(a.amend, "amend", "✚", m.cardmenu_amend()),
    opt(a.rename, "rename", "✎", m.cardmenu_rename()),
    opt(
      a.shelve,
      "shelve",
      shelved ? "⤒" : "⤓",
      shelved ? m.cardmenu_unshelve() : m.cardmenu_shelve(),
    ),
  ]);
}

function relaunchItems(a: SessionMenuActions): CtxItem[] {
  return present([
    opt(a.relaunch, "relaunch", "♻", m.cardmenu_relaunch(), {
      confirm: m.cardmenu_relaunch_confirm(),
    }),
    opt(a.relaunchTrusted, "relaunch-trusted", "◌", m.cardmenu_relaunch_trusted(), {
      confirm: m.cardmenu_relaunch_trusted_confirm(),
    }),
    opt(a.relaunchElsewhere, "relaunch-elsewhere", "⇄", m.cardmenu_relaunch_elsewhere()),
    opt(a.variant, "variant", "⎌", m.cardmenu_start_variant()),
    opt(a.replace, "replace", "⇆", m.cardmenu_replace_with()),
  ]);
}

function databaseItems(a: SessionMenuActions): CtxItem[] {
  return present([
    opt(a.promoteDb, "promote-db", "⛁", m.cardmenu_promote_db(), {
      confirm: m.cardmenu_promote_db_confirm(),
      title: m.cardmenu_promote_db_title(),
    }),
  ]);
}

function archiveItems(a: SessionMenuActions): CtxItem[] {
  return present([
    opt(a.bringBack, "bring-back", "↺", m.donerecap_bringback(), {
      confirm: m.donerecap_bringback_confirm(),
    }),
  ]);
}

/** In-app targets first (the issue, the clean terminal, repo settings), the PR last. */
function openItems(input: SessionMenuInput): CtxItem[] {
  const a = input.actions;
  const issue = input.issueNumber ?? null;
  const pr = input.prNumber ?? null;
  return present([
    issue == null ? null : opt(a.jump, "jump", "↪", m.ctxmenu_jump_to({ number: issue })),
    opt(a.cleanTerminal, "clean-terminal", "❯", m.cardmenu_clean_terminal()),
    opt(a.repoSettings, "repo-settings", "⚙", m.reposettings_menu_open(), {
      note: input.repoName || undefined,
      noteMono: true,
      lines: repoLines(input.repoStatus),
    }),
    pr == null
      ? null
      : opt(a.openPr, "pr", "⑂", m.ctxmenu_open_pr(), { note: `#${pr}`, noteMono: true }),
  ]);
}

function repoLines(status: SessionMenuInput["repoStatus"]): CtxLine[] {
  if (!status) return [];
  const hints = status.hints.map((text, i) => ({ key: `hint-${i}`, text, warn: true }));
  return status.line ? [{ key: "status", text: status.line }, ...hints] : hints;
}

/** The item when its action is offered, else null. */
function opt(
  action: (() => void) | undefined,
  key: string,
  icon: string,
  label: string,
  extra: Partial<CtxItem> = {},
): CtxItem | null {
  return action ? { key, icon, label, ...extra, onselect: action } : null;
}

function present(items: (CtxItem | null)[]): CtxItem[] {
  return items.filter((i): i is CtxItem => i !== null);
}
