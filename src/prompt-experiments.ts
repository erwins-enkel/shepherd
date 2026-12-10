/**
 * Opt-in A/B experiments on the agent-facing spawn prompt (measure-first harness unhobbling).
 *
 * Each experiment splits enrolled sessions 50/50 into `control` (today's prompt, byte-identical) and
 * `treatment` (the variant under test). The arm is a pure function of the experiment id and the
 * session id, so the spawn, every resume and the plan-Go steer agree on it without coordination,
 * and two experiments split independently of each other (they stack factorially).
 *
 * Enrollment itself is a STORED fact (`prompt_experiment_arms`), written once at a fresh spawn
 * while the experiment is enabled. Later prompt sites read that row rather than the live toggle,
 * so flipping the setting never changes a running session's prompt mid-life, and the analysis
 * (`scripts/experiment-report.ts`) knows exactly which sessions were exposed.
 *
 * To add an experiment: add its id below, a label in the Settings block's message map, and branch
 * on the session's arm at the prompt site it changes.
 */
import { createHash } from "node:crypto";

/** Every experiment Shepherd knows. `self-review`: drop the self-review sentence from the
 *  autopilot directive and the plan-Go steer, and the "never declare work done before verifying"
 *  clause from the engineering posture. `boosters`: de-boost the spawn directives and the session's
 *  critic and plan-reviewer prompts (ALL-CAPS emphasis lowered, a few rules gain their reason —
 *  src/prompt-deboost.ts); the untrusted-content boundary and steer-provenance notice stay as
 *  written. `superpowers-off-attended`: switch the operator's superpowers plugin (its SessionStart
 *  "you MUST invoke a skill" booster and its skills) off in an attended Claude spawn; see
 *  docs/research/attended-plugin-context-2026-12-09.md. */
export const PROMPT_EXPERIMENTS = ["self-review", "boosters", "superpowers-off-attended"] as const;

export type PromptExperimentId = (typeof PROMPT_EXPERIMENTS)[number];

/** Experiments that enroll at their own spawn site, behind an eligibility check, instead of in the
 *  generic every-fresh-Claude-spawn enrollment. `superpowers-off-attended` only applies where the
 *  plugin would otherwise load (an untrimmed spawn with superpowers on), so enrolling every spawn
 *  would put sessions it cannot change into both arms. */
export const SITE_ENROLLED_EXPERIMENTS: readonly PromptExperimentId[] = [
  "superpowers-off-attended",
];

export type PromptExperimentArm = "control" | "treatment";

/** The spawn shape a session was enrolled under, recorded so the report can stratify. */
export type PromptExperimentPath = "plan-gate" | "autopilot" | "attended";

/** Settings key holding the JSON array of enabled experiment ids. */
export const PROMPT_EXPERIMENTS_SETTING = "promptExperiments";

export function isPromptExperimentId(v: unknown): v is PromptExperimentId {
  return typeof v === "string" && (PROMPT_EXPERIMENTS as readonly string[]).includes(v);
}

/** Deterministic 50/50 arm: the low bit of sha256("<experiment>:<session>"). */
export function armFor(sessionId: string, experiment: PromptExperimentId): PromptExperimentArm {
  const digest = createHash("sha256").update(`${experiment}:${sessionId}`).digest();
  return (digest[0]! & 1) === 1 ? "treatment" : "control";
}

/** The one store read every prompt site needs. */
export interface PromptArmReader {
  getPromptExperimentArm(
    sessionId: string,
    experiment: PromptExperimentId,
  ): PromptExperimentArm | null;
}

/** Whether `sessionId` was enrolled in `experiment`'s treatment arm. Reads the stored arm, never the
 *  live toggle. A lookup failure reads as control (with a warning): the arm is an instrument, never a
 *  reason to fail a prompt. */
export function storedTreatment(
  store: PromptArmReader,
  sessionId: string,
  experiment: PromptExperimentId,
): boolean {
  try {
    return store.getPromptExperimentArm(sessionId, experiment) === "treatment";
  } catch (e) {
    console.warn(`[prompt-experiments] arm lookup failed: ${String(e)}`);
    return false;
  }
}

/** The enabled ids from the stored setting. Unknown ids and malformed JSON read as "none". */
export function parseEnabledExperiments(raw: string | null): PromptExperimentId[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return PROMPT_EXPERIMENTS.filter((id) => parsed.includes(id));
}

export interface PromptExperimentView {
  id: PromptExperimentId;
  enabled: boolean;
}

/** Every registered experiment with its enabled state, for GET /api/settings. */
export function promptExperimentsView(raw: string | null): PromptExperimentView[] {
  const enabled = parseEnabledExperiments(raw);
  return PROMPT_EXPERIMENTS.map((id) => ({ id, enabled: enabled.includes(id) }));
}

/** The setting value after toggling one experiment. */
export function toggleExperiment(
  raw: string | null,
  id: PromptExperimentId,
  enabled: boolean,
): string {
  const rest = parseEnabledExperiments(raw).filter((e) => e !== id);
  return JSON.stringify(enabled ? [...rest, id] : rest);
}
