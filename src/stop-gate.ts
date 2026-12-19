import { access } from "node:fs/promises";
import { join } from "node:path";
import { effectiveAutopilot } from "./effective-autopilot";
import { captureRevision, type HeavySlotRevision, isStale } from "./heavy-slot-revision";
import { isOperatorAssistant } from "./operator-assistant-core";
import type { RepoConfig } from "./store";
import type { Session } from "./types";

/**
 * The stop gate (#4583): before an unattended Claude session may end a turn, its Stop hook
 * (scripts/stop-gate.mjs) asks here whether to run the repo's check, runs it inside the membrane
 * through the heavy-check slot, and reports the result. This service owns the decision and the
 * per-session state; it never runs the check itself.
 *
 * State is in memory, keyed by session id (a few hundred bytes each, never pruned): a restart
 * forgets it, which costs at most one extra run.
 */

/** Consecutive failed tries after which the gate stops blocking for the session's life. */
export const STOP_GATE_MAX_FAILURES = 3;
/** Tail the gate keeps and shows the agent (the script caps it too). */
export const STOP_GATE_TAIL_MAX = 4000;
/** The fallback check when the repo sets no `checkCommand`. */
export const CHECK_SCRIPT = "scripts/check.sh";
const CHECK_SCRIPT_COMMAND = `bash ${CHECK_SCRIPT}`;

type GateSession = Pick<
  Session,
  | "id"
  | "status"
  | "repoPath"
  | "worktreePath"
  | "desig"
  | "plain"
  | "operatorAssistant"
  | "mergeTrainPrs"
  | "planPhase"
  | "autopilotPaused"
  | "autopilotEnabled"
>;

export interface StopGateDeps {
  store: {
    get(id: string): GateSession | null | undefined;
    getRepoConfig(repoPath: string): Pick<RepoConfig, "autopilotEnabled" | "checkCommand">;
  };
  /** Host-side fingerprint of the worktree (HEAD + diff + untracked); injectable for tests. */
  capture?: (worktreePath: string, repoPath: string) => Promise<HeavySlotRevision>;
  /** Whether a file exists; injectable for tests. */
  exists?: (path: string) => Promise<boolean>;
  log?: (line: string) => void;
}

export type BeginAnswer =
  | { run: false; reason: "ineligible" | "no-source" | "gave-up" | "unchanged" }
  | { run: false; reason: "cached-failure"; block: boolean; message?: string }
  | { run: true; command: string };

export interface ReportInput {
  passed: boolean;
  outcome: string;
  tail: string;
}

export type ReportAnswer = { block: boolean; message?: string };

interface LastRun {
  revision: HeavySlotRevision;
  passed: boolean;
  command: string;
  outcome: string;
  tail: string;
}

interface GateState {
  failures: number;
  gaveUp: boolean;
  pending: { revision: HeavySlotRevision; command: string } | null;
  lastRun: LastRun | null;
}

/** Was this session launched as a merge train? Decides the CI watch and merge-deny (#4578)
 *  exemptions on spawn and resume, and keeps the stop gate (#4583) off it. */
export function isMergeTrainDriver(s: { mergeTrainPrs?: number[] | null }): boolean {
  return (s.mergeTrainPrs?.length ?? 0) > 0;
}

/** Sessions whose spawn/resume overlay may carry the Stop hook at all (eligibility is decided at
 *  Stop time — an attended session gets the hook so a later autopilot toggle applies). */
export function stopGateSpawnable(s: {
  operatorAssistant?: boolean;
  mergeTrainPrs?: number[] | null;
}): boolean {
  return !isOperatorAssistant(s) && !isMergeTrainDriver(s);
}

/** "Unattended at Stop time": the check may run only for this session state, read live. */
export function stopGateEligible(s: GateSession, repoAutopilot: boolean): boolean {
  if (s.status === "archived" || s.plain || !stopGateSpawnable(s)) return false;
  if (s.planPhase === "planning" || s.autopilotPaused) return false;
  return effectiveAutopilot(s, repoAutopilot);
}

async function fileExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** The check a worktree runs: the repo's `checkCommand`, else `scripts/check.sh` when present. */
export async function resolveCheckCommand(
  checkCommand: string | null | undefined,
  worktreePath: string,
  exists: (path: string) => Promise<boolean> = fileExists,
): Promise<string | null> {
  if (checkCommand) return checkCommand;
  return (await exists(join(worktreePath, CHECK_SCRIPT))) ? CHECK_SCRIPT_COMMAND : null;
}

/** Last ≤ max chars, cut at a line start when one is close. */
export function capTail(text: string, max = STOP_GATE_TAIL_MAX): string {
  if (text.length <= max) return text;
  const cut = text.slice(-max);
  const nl = cut.indexOf("\n");
  return nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut;
}

function blockMessage(run: LastRun, cached: boolean): string {
  const head = cached ? "No changes since the last failed run. " : "";
  const tail = run.tail.trim();
  return (
    `${head}Shepherd stop gate: \`${run.command}\` failed (${run.outcome}) — fix it before stopping.` +
    (tail ? `\n\n${tail}` : "")
  );
}

export class StopGateService {
  #state = new Map<string, GateState>();
  #deps: StopGateDeps;

  constructor(deps: StopGateDeps) {
    this.#deps = deps;
  }

  #get(id: string): GateState {
    let st = this.#state.get(id);
    if (!st) {
      st = { failures: 0, gaveUp: false, pending: null, lastRun: null };
      this.#state.set(id, st);
    }
    return st;
  }

  #log(line: string): void {
    (this.#deps.log ?? console.log)(`[stop-gate] ${line}`);
  }

  /** One more failed try; true when it is the one that gives up. */
  #fail(s: GateSession, st: GateState): boolean {
    st.failures++;
    if (st.failures < STOP_GATE_MAX_FAILURES) return false;
    st.gaveUp = true;
    this.#log(
      `${s.desig ?? s.id} gave up after ${STOP_GATE_MAX_FAILURES} consecutive failed checks — Stop allowed`,
    );
    return true;
  }

  /** The hook asks at Stop whether to run the check. Null: unknown session. */
  async begin(id: string): Promise<BeginAnswer | null> {
    const s = this.#deps.store.get(id);
    if (!s) return null;
    const cfg = this.#deps.store.getRepoConfig(s.repoPath);
    if (!stopGateEligible(s, cfg.autopilotEnabled)) return { run: false, reason: "ineligible" };
    const st = this.#get(id);
    if (st.gaveUp) return { run: false, reason: "gave-up" };
    const command = await resolveCheckCommand(cfg.checkCommand, s.worktreePath, this.#deps.exists);
    if (!command) return { run: false, reason: "no-source" };
    const revision = await (this.#deps.capture ?? captureRevision)(s.worktreePath, s.repoPath);
    const last = st.lastRun;
    if (last && last.command === command && !isStale(last.revision, revision)) {
      if (last.passed) return { run: false, reason: "unchanged" };
      if (this.#fail(s, st)) return { run: false, reason: "cached-failure", block: false };
      return {
        run: false,
        reason: "cached-failure",
        block: true,
        message: blockMessage(last, true),
      };
    }
    st.pending = { revision, command };
    return { run: true, command };
  }

  /** The hook reports a run it started after `begin`. Null: unknown session or no run pending. */
  report(id: string, input: ReportInput): ReportAnswer | null {
    const s = this.#deps.store.get(id);
    const st = this.#state.get(id);
    if (!s || !st?.pending) return null;
    const run: LastRun = {
      ...st.pending,
      passed: input.passed,
      outcome: input.outcome,
      tail: capTail(input.tail),
    };
    st.pending = null;
    st.lastRun = run;
    if (input.passed) {
      st.failures = 0;
      return { block: false };
    }
    // Switched to attended while the check ran: record it, but never hold an attended Stop.
    if (!stopGateEligible(s, this.#deps.store.getRepoConfig(s.repoPath).autopilotEnabled))
      return { block: false };
    if (this.#fail(s, st)) return { block: false };
    return { block: true, message: blockMessage(run, false) };
  }
}
