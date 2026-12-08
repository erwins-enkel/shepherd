import type { Issue, Steer } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { basename } from "#lib/basename.js";
import { firstSafeHttpUrl } from "#lib/url.js";
import type { CtxModel } from "./model";

/** The live session working the issue, as the menu needs it. */
export type IssueMenuSession = { id: string; desig: string };

export type IssueMenuActions = {
  /** Ask the assistant about the issue; absent → no item (e.g. in New Task). */
  ask?: () => void;
  details: () => void;
  /** Start the issue as a task with this steer (seeds New Task, never spawns). */
  steer: (steer: Steer) => void;
  /** Jump into the live session; absent → no item. */
  openSession?: () => void;
  openForge: () => void;
};

/** The single-issue menu (epic #3888): context line, then understand → steer → open. What doesn't
 *  fit is left out, not disabled. `session` is the live session lookup — the only running signal:
 *  an issue that merely carries the claim label reads as open. */
export function issueMenuModel(input: {
  issue: Pick<Issue, "number" | "title" | "url">;
  /** The spelled-out age of the issue's last change ("vor 40 Minuten"). */
  age: string;
  /** An epic parent (New Task lists those too): the chip reads EPIC. */
  epic?: boolean;
  steers: readonly Steer[];
  /** False where a manual task would collide with the epic runner, or the host can't steer. */
  canSteer: boolean;
  session: IssueMenuSession | null;
  actions: IssueMenuActions;
}): CtxModel {
  const { issue, session, actions } = input;
  const ask = actions.ask;
  const openSession = actions.openSession;
  return {
    head: {
      id: `#${issue.number}`,
      kind: input.epic ? m.ctxmenu_kind_epic() : m.ctxmenu_kind_issue(),
      accent: input.epic,
      state: session
        ? { label: m.issuelist_running(), tone: "running" }
        : { label: m.ctxmenu_state_open({ age: input.age }), tone: "idle" },
      title: issue.title,
    },
    groups: [
      {
        key: "understand",
        items: [
          ...(ask
            ? [{ key: "ask", icon: "✦", label: m.operator_assistant_ask(), onselect: ask }]
            : []),
          { key: "details", icon: "≡", label: m.issuemenu_details(), onselect: actions.details },
        ],
      },
      {
        key: "steer",
        heading: m.ctxmenu_group_start_task(),
        items: input.canSteer
          ? input.steers.map((s) => ({
              key: `steer:${s.id}`,
              icon: s.emoji ?? "▷",
              label: s.label,
              title: s.text,
              ariaLabel: m.issuemenu_inject_aria({ label: s.label }),
              onselect: () => actions.steer(s),
            }))
          : [],
      },
      {
        key: "open",
        items: [
          ...(session && openSession
            ? [
                {
                  key: "session",
                  icon: "⧉",
                  label: m.ctxmenu_open_session(),
                  note: session.desig,
                  noteMono: true,
                  onselect: openSession,
                },
              ]
            : []),
          ...(firstSafeHttpUrl(issue.url)
            ? [
                {
                  key: "github",
                  icon: "↗",
                  label: m.ctxmenu_open_github(),
                  onselect: actions.openForge,
                },
              ]
            : []),
        ],
      },
    ],
  };
}

/** The question "Ask the assistant" types into the assistant's input (never sent). The running
 *  variant only when a live session works the issue. */
export function issueAskQuestion(repoPath: string, number: number, hasSession: boolean): string {
  const repo = basename(repoPath);
  return hasSession
    ? m.operator_assistant_ask_issue_running({ number, repo })
    : m.operator_assistant_ask_issue({ number, repo });
}
