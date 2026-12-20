import { resolve } from "node:path";
import { resolveCheckCommand, stopGateSpawnable } from "./stop-gate";
import { shellQuote, toolGuardInterpreter } from "./tool-guard-hook";

/**
 * Wiring for the stop gate (issue #4583): the `Stop` command hook in a Claude task session's
 * `--settings` overlay, plus the host paths a bwrap membrane must bind for it to exist inside the
 * sandbox. The hook itself is `scripts/stop-gate.mjs`; the decision lives in StopGateService.
 */

const STOP_GATE_SCRIPT = resolve(import.meta.dir, "..", "scripts", "stop-gate.mjs");
/** The heavy-check runner the hook runs the check through, imported by it as a sibling. */
const HEAVY_SLOT_RUNNER = resolve(import.meta.dir, "..", "scripts", "heavy-slot.mjs");

/** Seconds Claude Code gives the hook: above the script's own 540 s deadline plus its report,
 *  below the 10-minute ceiling the issue sets. */
export const STOP_GATE_HOOK_TIMEOUT_S = 570;

/** The overlay's `Stop` entry: one `command` hook running the gate under the bound node. */
export function buildStopGateFragment(opts: { interpreter?: string; scriptPath?: string } = {}): {
  Stop: unknown[];
} {
  const interpreter = opts.interpreter ?? toolGuardInterpreter();
  const script = opts.scriptPath ?? STOP_GATE_SCRIPT;
  return {
    Stop: [
      {
        hooks: [
          {
            type: "command",
            command: `${shellQuote(interpreter)} ${shellQuote(script)}`,
            timeout: STOP_GATE_HOOK_TIMEOUT_S,
          },
        ],
      },
    ],
  };
}

/** Host paths the hook needs INSIDE a bwrap membrane (the interpreter is bound already). */
export function stopGateMembranePaths(): string[] {
  return [STOP_GATE_SCRIPT, HEAVY_SLOT_RUNNER];
}

/**
 * Whether a Claude task spawn/resume carries the hook: never for a plain session, the Operator
 * Assistant or a merge train driver, and only with a check source (`checkCommand`, or the
 * worktree's `scripts/check.sh`). Attended sessions get it too — whether the check runs is decided
 * at Stop time, so an autopilot toggle applies without a respawn.
 */
export async function stopGateWanted(
  s: {
    plain?: boolean;
    probe?: boolean;
    operatorAssistant?: boolean;
    mergeTrainPrs?: number[] | null;
  },
  checkCommand: string | null | undefined,
  worktreePath: string,
): Promise<boolean> {
  // A dry-run probe (#4598) reports check failures; the gate would push it to fix them.
  if (s.plain || s.probe || !stopGateSpawnable(s)) return false;
  return (await resolveCheckCommand(checkCommand, worktreePath)) !== null;
}
