import type { GitForge } from "./forge/types";
import { parseManualSteps, type ManualStep } from "./manual-steps";
import type { SessionStore } from "./store";

export interface ManualStepsRefreshDeps {
  store: Pick<SessionStore, "get" | "setSessionManualSteps">;
  resolveForge: (repoPath: string) => GitForge | null;
  /** Announce changed steps (`session:manual-steps`). Carries the ack, which a new blocking step
   *  clears. */
  emitSteps?: (e: {
    id: string;
    manualSteps: ManualStep[];
    manualStepsAckedAt: number | null;
  }) => void;
}

/** The open steps just read from the PR body; `"unsupported"` on a host without a PR-body API;
 *  `"failed"` when the body could not be read — never to be taken for "no steps". */
export type ManualStepsRefresh = ManualStep[] | "unsupported" | "failed";

/** Re-read a session's PR body and store the manual steps it leaves open. Until the merge the body
 *  is the source of truth, so the result replaces what was stored. Never throws. */
export async function refreshManualSteps(
  deps: ManualStepsRefreshDeps,
  session: { id: string; repoPath: string },
  prNumber: number,
): Promise<ManualStepsRefresh> {
  const { id, repoPath } = session;
  try {
    const forge = deps.resolveForge(repoPath);
    if (!forge?.prReviewMeta) return "unsupported";
    const meta = await forge.prReviewMeta(prNumber);
    if (!meta) {
      console.warn(`[manual-steps] pr#${prNumber} body for ${id} could not be read`);
      return "failed";
    }
    const steps = parseManualSteps(meta.body);
    const stored = deps.store.get(id);
    if (stored && JSON.stringify(steps) !== JSON.stringify(stored.manualSteps)) {
      deps.store.setSessionManualSteps(id, steps);
      const manualStepsAckedAt = deps.store.get(id)?.manualStepsAckedAt ?? null;
      deps.emitSteps?.({ id, manualSteps: steps, manualStepsAckedAt });
    }
    return steps;
  } catch (err) {
    console.warn(`[manual-steps] refresh for ${id} pr#${prNumber} failed:`, err);
    return "failed";
  }
}
