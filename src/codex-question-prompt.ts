import { effectiveAutopilot } from "./effective-autopilot";
import type { SessionStore } from "./store";
import type { Session } from "./types";

export const CODEX_QUESTION_PROMPT =
  "For each decision or confirmation you need from the operator, call request_user_input_async " +
  "with exactly one question. Offer concise choices in the operator's language, or omit options " +
  "for open input. Wait for the operator's actual answer before asking the next relevant " +
  "question or acting on that decision. An acknowledgement or preselected choice is not consent. " +
  "Skip follow-ups the answer resolved. If the async tool is unavailable, use request_user_input " +
  "for a choice question when available in this mode. If no available tool supports the question, " +
  "ask it alone in chat and wait.";

interface QuestionContext {
  auto?: boolean;
  scheduled?: boolean;
  landingRepair?: boolean;
  research?: boolean;
  epicAuthoring?: boolean | string | null;
  bootstrap?: boolean | string | null;
}

export function attendedQuestions(
  s: QuestionContext,
  autopilot: boolean,
  planning: boolean,
): boolean {
  if (s.auto || s.landingRepair) return false;
  if (s.scheduled) return !autopilot;
  return !autopilot || planning || !!(s.research || s.epicAuthoring || s.bootstrap);
}

/** Restore the planning rule on the actual steer, including a resumed review turn. */
export function planningQuestionSteer(
  text: string,
  session: Session,
  store: Pick<SessionStore, "getRepoConfig">,
): string {
  return session.agentProvider === "codex" &&
    attendedQuestions(
      { ...session, scheduled: !!session.scheduleId },
      effectiveAutopilot(session, store.getRepoConfig(session.repoPath).autopilotEnabled),
      true,
    )
    ? text + "\n\n" + CODEX_QUESTION_PROMPT
    : text;
}
