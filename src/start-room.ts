/**
 * Room for a queued start: a task submitted with `queue: true` waits in `held_tasks` until fewer
 * than a limit of agents are working on this host, across all repos. Shared by the create gates
 * (src/server.ts) and the release sweep (src/held-release.ts). It only ever gates queued tasks.
 */
import { cpus, totalmem } from "node:os";
import { config } from "./config";
import type { Session } from "./types";

const GIB = 1024 ** 3;

const QUEUE_MAX_WORKING_MIN = 1;
const QUEUE_MAX_WORKING_MAX = 64;

/** The limit without an operator setting: one agent per 4 cores and 12 GiB, never below two. */
export function defaultQueueMaxWorking(
  hw: { cpus: number; memTotalBytes: number } = {
    cpus: cpus().length,
    memTotalBytes: totalmem(),
  },
): number {
  return Math.max(2, Math.min(Math.floor(hw.cpus / 4), Math.floor(hw.memTotalBytes / (12 * GIB))));
}

/** True for a value the `queueMaxWorking` setting accepts as a limit. */
export function isQueueMaxWorking(v: unknown): v is number {
  return (
    typeof v === "number" &&
    Number.isInteger(v) &&
    v >= QUEUE_MAX_WORKING_MIN &&
    v <= QUEUE_MAX_WORKING_MAX
  );
}

/** Agents using the host right now: running, resting with a background command still going, or
 *  reported blocked while a turn is live. Clean terminals and archived sessions never count. */
export function countWorkingAgents(
  sessions: readonly Pick<Session, "id" | "status" | "terminal">[],
  backgroundBusy: Record<string, boolean>,
  workingBlocked: Record<string, boolean>,
): number {
  return sessions.filter(
    (s) =>
      !s.terminal &&
      s.status !== "archived" &&
      (s.status === "running" || backgroundBusy[s.id] || workingBlocked[s.id]),
  ).length;
}

export interface StartRoomDeps {
  store: { list(opts: { activeOnly: true }): Session[] };
  backgroundBusy?: { snapshot(): Record<string, boolean> };
  workingBlocked?: { snapshot(): Record<string, boolean> };
}

/** Whether a queued task may start now: fewer agents are working than the limit in force. */
export function hasStartRoom(deps: StartRoomDeps): boolean {
  const working = countWorkingAgents(
    deps.store.list({ activeOnly: true }),
    deps.backgroundBusy?.snapshot() ?? {},
    deps.workingBlocked?.snapshot() ?? {},
  );
  return working < (config.queueMaxWorking ?? defaultQueueMaxWorking());
}
