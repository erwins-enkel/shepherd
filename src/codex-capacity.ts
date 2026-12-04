import type { AgentProvider } from "./types";
import type { CodexResetCoordinator } from "./codex-reset";

export interface CapacityIntent {
  owner:
    | "classifier"
    | "planFindings"
    | "planRelease"
    | "reviewFindings"
    | "session"
    | "autopilot"
    | "plan"
    | "review"
    | "standalone"
    | "docsRetarget"
    | "docs"
    | "maintain"
    | "drain"
    | "automerge"
    | "buildQueue";
  key: string;
  target: string;
  provider: AgentProvider;
  model: string | null;
  fingerprint?: string;
}
export type CapacityInterruptionCheck = (
  intent: CapacityIntent,
  worktreePath: string,
  trackingId: string,
) => Promise<boolean>;
export type CapacityCheck = (intent: CapacityIntent) => Promise<boolean>;
interface PendingIntent extends CapacityIntent {
  accountId: string | null;
}
const KEY = "codexCapacityPending";

/** Durable work identities, not replayable terminal commands. Owners revalidate before resuming. */
export class CodexCapacityGate {
  private intents: PendingIntent[];
  private reconciling = false;
  constructor(
    private deps: {
      store: {
        getSetting(key: string): string | null;
        setSetting(key: string, value: string): void;
      };
      reset: Pick<
        CodexResetCoordinator,
        "ensureCapacity" | "canRun" | "currentAccountId" | "setWaitingCount"
      >;
      onPlanReleaseChanged?: (id: string) => void;
    },
  ) {
    this.intents = JSON.parse(deps.store.getSetting(KEY) ?? "[]") as PendingIntent[];
    deps.reset.setWaitingCount(this.intents.length);
  }
  private save(): void {
    this.deps.store.setSetting(KEY, JSON.stringify(this.intents));
    this.deps.reset.setWaitingCount(this.intents.length);
  }
  private removeIntents(remove: (intent: PendingIntent) => boolean): void {
    const removed: PendingIntent[] = [];
    this.intents = this.intents.filter((intent) => {
      if (!remove(intent)) return true;
      removed.push(intent);
      return false;
    });
    if (!removed.length) return;
    this.save();
    for (const id of new Set(removed.filter((i) => i.owner === "planRelease").map((i) => i.target)))
      this.deps.onPlanReleaseChanged?.(id);
  }
  pending(): readonly PendingIntent[] {
    return this.intents;
  }
  async admit(intent: CapacityIntent): Promise<boolean> {
    if (intent.provider !== "codex") return true;
    const expectedAccountId = this.intents.find((i) => i.key === intent.key)?.accountId;
    await this.deps.reset.ensureCapacity(true, expectedAccountId);
    const existing = this.intents.find((i) => i.key === intent.key);
    const accountId = this.deps.reset.currentAccountId();
    if (this.deps.reset.canRun() && (!existing?.accountId || existing.accountId === accountId)) {
      if (existing) this.removeIntents((i) => i === existing);
      return true;
    }
    if (existing)
      this.intents = this.intents.map((i) =>
        i === existing ? { ...intent, accountId: existing.accountId ?? accountId } : i,
      );
    else if (this.intents.length < 1024) this.intents.push({ ...intent, accountId });
    this.save();
    if (
      intent.owner === "planRelease" &&
      !existing &&
      this.intents.some((i) => i.key === intent.key)
    )
      this.deps.onPlanReleaseChanged?.(intent.target);
    return false;
  }
  defer(intent: CapacityIntent): void {
    const existing = this.intents.find((i) => i.key === intent.key);
    if (existing) return;
    if (this.intents.length < 1024)
      this.intents.push({ ...intent, accountId: this.deps.reset.currentAccountId() });
    this.save();
    if (intent.owner === "planRelease" && this.intents.some((i) => i.key === intent.key))
      this.deps.onPlanReleaseChanged?.(intent.target);
  }
  forget(target: string): void {
    this.removeIntents((i) => i.target === target);
  }
  prune(valid: (intent: CapacityIntent) => boolean): void {
    this.removeIntents((i) => !valid(i));
  }
  async reconcile(run: (intent: CapacityIntent) => Promise<boolean>): Promise<void> {
    if (this.reconciling || !this.intents.length) return;
    this.reconciling = true;
    try {
      await this.deps.reset.ensureCapacity(false);
      let count = 0;
      for (const intent of [...this.intents]) {
        if (!this.deps.reset.canRun() || count >= 3) break;
        const account = this.deps.reset.currentAccountId();
        if (!account || (intent.accountId && intent.accountId !== account)) continue;
        await this.deps.reset.ensureCapacity(true, intent.accountId);
        if (!this.deps.reset.canRun()) break;
        count++;
        if (await run(intent)) this.removeIntents((i) => i === intent);
      }
    } finally {
      this.reconciling = false;
    }
  }
}

/** Internal deferral, never a model verdict or an execution failure. */
export class CodexCapacityWait extends Error {
  constructor() {
    super("Codex capacity unavailable");
  }
}

/** Error identity comes from Codex protocol events, never assistant prose. */
export function codexCapacityInterrupted(text: string): boolean {
  let blocked = false;
  for (const line of text.split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type !== "event_msg") continue;
    const p = event.payload;
    if (p?.type === "task_started" || p?.type === "task_complete") blocked = false;
    if (p?.type === "error")
      blocked = ["usage_limit_exceeded", "usageLimitExceeded", "UsageLimitExceeded"].includes(
        p.codex_error_info,
      );
  }
  return blocked;
}

/** Keep a held task on its original account across restarts and account switches. */
export async function heldCodexCapacity(
  store: { getSetting(key: string): string | null; setSetting(key: string, value: string): void },
  reset: Pick<CodexResetCoordinator, "ensureCapacity" | "canRun" | "currentAccountId">,
  taskId?: string,
): Promise<boolean> {
  const key = taskId ? `codexHeldAccount:${taskId}` : null;
  const expected = key ? store.getSetting(key) : null;
  await reset.ensureCapacity(true, expected);
  const account = reset.currentAccountId();
  if (key && !expected && account) store.setSetting(key, account);
  return reset.canRun() && (!expected || expected === account);
}

/** Resolve the helper's own provider and model before checking its admission. */
export function admitRoleCapacity(
  deps: { capacity?: CapacityCheck; env?: () => { provider: AgentProvider; model: string | null } },
  intent: Omit<CapacityIntent, "provider" | "model">,
): Promise<boolean> {
  const env = deps.env?.() ?? { provider: "claude" as const, model: null };
  return (
    deps.capacity?.({ ...intent, provider: env.provider, model: env.model }) ??
    Promise.resolve(true)
  );
}
