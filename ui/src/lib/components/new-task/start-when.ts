import type { GitState, Session } from "#lib/types.js";
import { basename } from "#lib/basename.js";

/** When a new task starts: at once, when fewer agents are working, or after a task's PR merged. */
export type StartWhen = "now" | "room" | "after";

export interface Predecessor {
  id: string;
  label: string;
}

/** The tasks a new one can wait for: active agent sessions whose PR hasn't merged, the selected
 *  repo's first, newest first within each group. */
export function predecessorOptions(
  sessions: readonly Session[],
  git: Record<string, Pick<GitState, "state">>,
  repoPath: string,
): Predecessor[] {
  return sessions
    .filter((s) => s.status !== "archived" && !s.terminal && git[s.id]?.state !== "merged")
    .toSorted(
      (a, b) =>
        Number(b.repoPath === repoPath) - Number(a.repoPath === repoPath) ||
        b.createdAt - a.createdAt,
    )
    .map((s) => ({
      id: s.id,
      label: [s.desig, s.name, basename(s.repoPath), s.host?.name].filter(Boolean).join(" · "),
    }));
}
