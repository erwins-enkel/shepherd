import type { EpicChild, GitState, Session } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { basename } from "#lib/basename.js";
import { firstSafeHttpUrl } from "#lib/url.js";
import { epicTone, epicToneLabel } from "#lib/epic-tone.js";
import { stripEpicPrefix } from "../issues-panel";
import { childJumpSession, childPrUrl, openBlockers } from "../epic-child";
import type { CtxHead, CtxItem, CtxModel } from "./model";

/** A session and its PR state from the store, by id; null when unknown. */
export type ChildSessionLookup = (id: string) => { session: Session; git?: GitState } | null;

export type ChildMenuActions = {
  /** Ask the assistant about the child; absent → no item. */
  ask?: () => void;
  details: () => void;
  /** Open the child's session; absent → no item. */
  openSession?: (id: string) => void;
  /** Select the blocker's row in the list; absent → no item (the list has no row for it). */
  jump?: (blocker: number) => void;
  /** Open a forge URL (the PR, the issue) in a new tab. */
  openUrl: (url: string) => void;
  /** A child that is itself an epic: diagnose that epic; absent → no item. */
  diagnose?: () => void;
  /** A child that is itself an editable markdown epic: import its structure; absent → no item. */
  importStructure?: () => void;
};

export type ChildMenuInput = {
  /** The epic's repo. */
  repoPath: string;
  parent: number;
  child: EpicChild;
  /** The epic's children, the child included. */
  siblings: readonly EpicChild[];
  sessionInfo?: ChildSessionLookup;
  actions: ChildMenuActions;
};

/** The PR number the child is known by: its session's, the one the drain retired it with, or its
 *  session's on another machine. */
export function childPrNumber(
  child: Pick<EpicChild, "prNumber" | "retiredPrNumber" | "elsewhere">,
): number | null {
  return child.prNumber ?? child.retiredPrNumber ?? child.elsewhere?.prNumber ?? null;
}

/** Where "Open PR" leads for {@link childPrNumber}: number and URL always name the same PR in the
 *  same repo. A session's PR takes the session's live URL when it is that PR (a routed session
 *  opens its PR in its target repo); the issue URL with the number swapped in only when the PR is
 *  known to live in the epic's repo. Null when there is no number or no safe URL for it. */
export function childPrLink(
  child: EpicChild,
  repoPath: string,
  sessionInfo?: ChildSessionLookup,
): { number: number; url: string } | null {
  const number = childPrNumber(child);
  if (number == null) return null;
  // The epic's repo: the issue URL with the PR number (GitHub / Gitea redirect it to the PR).
  // childPrUrl only checks the trailing digits, so the scheme is checked here.
  const inEpicRepo = () => {
    const url = firstSafeHttpUrl(childPrUrl({ url: child.url, prNumber: number }));
    return url ? { number, url } : null;
  };
  // The retired PR is the epic repo's by construction: the server reads it from delivery facts
  // of the epic's repo and the child's issue number, which a routed session never records.
  if (child.prNumber == null && child.retiredPrNumber != null) return inEpicRepo();
  const id = child.prNumber != null ? child.sessionId : (child.elsewhere?.sessionId ?? null);
  const live = id ? sessionInfo?.(id) : null;
  if (!live) return null;
  const liveUrl = live.git?.number === number ? firstSafeHttpUrl(live.git.url) : null;
  if (liveUrl) return { number, url: liveUrl };
  return live.session.repoPath === repoPath ? inEpicRepo() : null;
}

/** The blocker the context line names and "Go to" selects: the first open one in the child list's
 *  order (siblings by `order`, as the list shows them); a blocker outside the epic only when no
 *  open sibling blocks. */
export function firstOpenBlocker(
  child: Pick<EpicChild, "blockedBy">,
  siblings: readonly Pick<EpicChild, "number" | "state" | "order">[],
): number | null {
  const open = openBlockers(child, siblings);
  const listed = siblings.filter((s) => open.includes(s.number)).sort((a, b) => a.order - b.order);
  return listed[0]?.number ?? open[0] ?? null;
}

/** The epic child menu (epic #3888), the same on the child's list row, its card in the epic's
 *  flow and the detail's ⋯: context line, then understand → open. No steers — the epic runner
 *  drives the child, so "Ask the assistant" is the way in. A child that is itself an epic keeps
 *  that epic's Diagnose and Import structure. What doesn't fit is left out. */
export function childContextModel(input: ChildMenuInput): CtxModel {
  const { child, actions } = input;
  const blocker = firstOpenBlocker(child, input.siblings);
  const session = childJumpSession(child, input.sessionInfo);
  const pr = childPrLink(child, input.repoPath, input.sessionInfo);
  const issueUrl = firstSafeHttpUrl(child.url);
  const { ask, openSession, jump, openUrl, diagnose, importStructure } = actions;
  const open: CtxItem[] = [];
  if (session && openSession) {
    const id = session.id;
    open.push({
      ...item("session", "⧉", m.ctxmenu_open_session(), () => openSession(id)),
      note: session.desig,
      noteMono: true,
    });
  }
  if (child.state === "blocked" && blocker != null && jump)
    open.push(item("jump", "↪", m.ctxmenu_jump_to({ number: blocker }), () => jump(blocker)));
  if (pr) {
    const url = pr.url;
    open.push({
      ...item("pr", "⑂", m.ctxmenu_open_pr(), () => openUrl(url)),
      note: `#${pr.number}`,
      noteMono: true,
    });
  }
  if (issueUrl) open.push(item("github", "↗", m.ctxmenu_open_github(), () => openUrl(issueUrl)));
  return {
    head: childHead(input, blocker),
    groups: [
      {
        key: "understand",
        items: [
          ...(ask ? [item("ask", "✦", m.operator_assistant_ask(), ask)] : []),
          item("details", "≡", m.issuemenu_details(), actions.details),
          ...(diagnose ? [item("diagnose", "⌕", m.epic_diag_open(), diagnose)] : []),
        ],
      },
      {
        key: "epic",
        items: importStructure ? [item("import", "⇣", m.epic_import(), importStructure)] : [],
      },
      { key: "open", items: open },
    ],
  };
}

/** The question "Ask the assistant" types into the assistant's input (never sent), by the child's
 *  state. `{repo}` is the epic repo's basename, as in the epic's question. */
export function childAskQuestion(repoPath: string, parent: number, child: EpicChild): string {
  const args = { number: child.number, parent, repo: basename(repoPath) };
  const pr = childPrNumber(child);
  switch (child.state) {
    case "merged":
      return m.operator_assistant_ask_child_merged(args);
    case "in-review":
      return pr != null
        ? m.operator_assistant_ask_child_review({ ...args, pr })
        : m.operator_assistant_ask_child_running(args);
    case "running":
      return m.operator_assistant_ask_child_running(args);
    case "blocked":
      return m.operator_assistant_ask_child_blocked(args);
    case "ready":
      return m.operator_assistant_ask_child_ready(args);
  }
}

function item(key: string, icon: string, label: string, onselect: () => void): CtxItem {
  return { key, icon, label, onselect };
}

function childHead(input: ChildMenuInput, blocker: number | null): CtxHead {
  const { child, parent } = input;
  return {
    id: `#${child.number}`,
    kind: m.ctxmenu_kind_child({ parent }),
    state: {
      label:
        child.state === "blocked" && blocker != null
          ? m.ctxmenu_state_waiting({ number: blocker })
          : epicToneLabel(child, input.siblings, input.sessionInfo),
      tone: epicTone(child, input.siblings, input.sessionInfo),
    },
    title: stripEpicPrefix(child.title, parent),
  };
}
