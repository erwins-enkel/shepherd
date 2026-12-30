import { m } from "#lib/paraglide/messages.js";
import type { HeldResult } from "#lib/types.js";

/** What the toast says about a submission that was held instead of started. */
export function heldToastText(r: Pick<HeldResult, "id" | "reason" | "host" | "waiting">): string {
  const machine = r.host?.name;
  if (r.waiting && machine) return m.toast_task_waiting_for({ machine });
  if (r.reason === "queued")
    return machine ? m.toast_task_queued_on({ machine }) : m.toast_task_queued();
  if (r.reason === "after") return m.toast_task_held_after();
  if (machine) return m.toast_task_held_on({ machine });
  return r.reason === "memory" ? m.toast_task_held_memory() : m.toast_task_held();
}
