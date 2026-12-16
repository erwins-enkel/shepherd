/**
 * `ci_rerun` (agent MCP tool): re-run the failed jobs of a session's own PR head, host-side.
 * Sandboxed agents' gh tokens carry `actions: read` only (src/agent-gh-app.ts), so their own
 * `gh run rerun` is refused; Shepherd re-runs with its own forge credentials instead. Scope is
 * fixed by the caller — the session's open PR's current head commit — never an agent-named run.
 * Capped per run by GitHub's attempt counter, so the cap survives a server restart.
 */
import type { ForgeRun, GitForge } from "./forge/types";

/** A run on its 3rd attempt (original + 2 re-runs) is not re-run again. */
const CI_RERUN_MAX_ATTEMPT = 3;

const RERUNNABLE = new Set(["failure", "timed_out"]);
/** Only the runs a PR push itself triggers, on the PR's own head branch: never a dispatched,
 *  scheduled or release run, nor a push of the same commit to another branch (main, release). */
const PR_EVENTS = new Set(["push", "pull_request"]);

export type CiRerunForge = Required<Pick<GitForge, "headWorkflowRuns" | "rerunWorkflowRun">>;

export interface CiRerunResult {
  rerun: { runId: number; workflow: string; attempt: number }[];
  skipped: {
    runId: number;
    workflow: string;
    reason: "running" | "attempt-cap" | "error";
    detail?: string;
  }[];
  next: string;
}

const NEXT = {
  rerun:
    "Re-run started. Don't poll or watch it — Shepherd tells you when CI finishes. If it fails " +
    "again the same way, it isn't a flake: fix it.",
  cap:
    "These runs were already re-run twice on this commit. Stop re-running: fix the flaky test " +
    "or the failure, or call report_problem if it's outside your control.",
  running:
    "A run is still in progress; GitHub re-runs only finished runs. Wait — Shepherd tells you " +
    "when CI finishes — then call again if needed.",
  error: "The re-run failed (see detail). Call report_problem if it persists.",
  none: "No failed run on your PR's head commit — nothing to re-run.",
} as const;

function nextHint(r: Omit<CiRerunResult, "next">): string {
  if (r.rerun.length > 0) return NEXT.rerun;
  const reasons = new Set(r.skipped.map((s) => s.reason));
  if (reasons.has("running")) return NEXT.running;
  if (reasons.has("attempt-cap")) return NEXT.cap;
  if (reasons.has("error")) return NEXT.error;
  return NEXT.none;
}

/** Newest run per (workflow, event): a workflow on both `push` and `pull_request` makes two
 *  runs per head, both PR checks, so each is its own key. Re-attempts keep `createdAt`. */
function latestPerWorkflowEvent(runs: ForgeRun[]): ForgeRun[] {
  const latest = new Map<string, ForgeRun>();
  for (const r of runs) {
    const key = `${r.workflowFile || r.workflowName}\0${r.event}`;
    const seen = latest.get(key);
    if (!seen || r.createdAt > seen.createdAt || (r.createdAt === seen.createdAt && r.id > seen.id))
      latest.set(key, r);
  }
  return [...latest.values()];
}

/** Re-run failed jobs of every finished failed run (newest per workflow) on the PR head. */
export async function rerunFailedCi(
  forge: CiRerunForge,
  pr: { headSha: string; headBranch: string },
): Promise<CiRerunResult> {
  const runs = latestPerWorkflowEvent(
    (await forge.headWorkflowRuns(pr.headSha)).filter(
      (r) => r.headSha === pr.headSha && r.headBranch === pr.headBranch && PR_EVENTS.has(r.event),
    ),
  );
  const out: Omit<CiRerunResult, "next"> = { rerun: [], skipped: [] };
  for (const run of runs) {
    const workflow = run.workflowName || run.workflowFile;
    if (run.status !== "completed") {
      out.skipped.push({ runId: run.id, workflow, reason: "running" });
      continue;
    }
    if (!RERUNNABLE.has(run.conclusion ?? "")) continue;
    if (run.attempt >= CI_RERUN_MAX_ATTEMPT) {
      out.skipped.push({ runId: run.id, workflow, reason: "attempt-cap" });
      continue;
    }
    try {
      await forge.rerunWorkflowRun(run.id, { failedOnly: true });
      out.rerun.push({ runId: run.id, workflow, attempt: run.attempt + 1 });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      out.skipped.push({ runId: run.id, workflow, reason: "error", detail });
    }
  }
  return { ...out, next: nextHint(out) };
}
