import { expect, mock } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { GuardedPlanDecisionStart } from "../../src/herdr";
import { SessionService, type ServiceDeps } from "../../src/service";
import { SessionStore } from "../../src/store";
import type { AgentProvider } from "../../src/types";

export function planDecisionService(
  herdr: Partial<ServiceDeps["herdr"]>,
  provider: AgentProvider = "codex",
  capacity?: ServiceDeps["capacity"],
) {
  const store = new SessionStore(":memory:");
  const s = store.create({
    name: "planner",
    prompt: "prepare a plan",
    repoPath: "/r",
    baseBranch: "main",
    branch: "b",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "terminal",
    planPhase: "planning",
    agentProvider: provider,
    claudeSessionId: "thread",
    codexLaunchId: "launch",
    providerSessionId: "thread",
    sandboxApplied: "trusted",
  });
  const svc = new SessionService({
    store,
    worktree: {} as never,
    herdr: herdr as ServiceDeps["herdr"],
    capacity,
    namer: () => "planner",
    readCodexHelp: () => "",
  });
  return { svc, store, id: s.id };
}

/** Let the real driver reach its final check, after preparing the tab and script. The positive
 * initial exit observation deliberately becomes stale in the takeover case. */
export async function assertDecisionHandoffRefused(
  driver: { startPlanDecision: GuardedPlanDecisionStart },
  scratch: string | null,
  change: "takeover" | "replace" | "empty",
) {
  const prepared = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let current = true;
  let otherOwner = false;
  let checks = 0;
  const { svc, id, store } = planDecisionService({
    startPlanDecision: driver.startPlanDecision.bind(driver),
    planDecisionProcessEnded: async () => {
      if (++checks > 1) {
        prepared.resolve();
        await resume.promise;
      }
      return !otherOwner;
    },
  });
  const begin = mock(() => true);
  const start = svc.deliverPlanDecision(id, "thread", "decision", {
    isCurrent: () => current,
    begin,
  });
  await prepared.promise;
  const dir = scratch && join(scratch, "spawn");
  if (dir) expect(readdirSync(dir)).toHaveLength(1);
  if (change === "takeover") otherOwner = true;
  if (change === "replace") current = false;
  resume.resolve();
  expect(await start).toBe(current ? "manual" : "stale");
  expect(begin).not.toHaveBeenCalled();
  if (dir) expect(readdirSync(dir)).toHaveLength(0);
  expect(store.get(id)?.herdrAgentId).toBe("terminal");
}
