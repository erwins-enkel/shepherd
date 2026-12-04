import { expect, spyOn, test } from "bun:test";
import { SessionService, DRAFT_PR_NOTE } from "../src/service";
import { operatorLanguageBlock } from "../src/operator-language";
import { config } from "../src/config";

/** A full-enough Session row for the release-gate path (only the fields the method touches). */
function sess(over: Record<string, unknown> = {}) {
  return {
    id: "s1",
    claudeSessionId: "claude-pinned",
    providerSessionId: "codex-pinned",
    codexLaunchId: "launch-test",
    name: "t",
    prompt: "p",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/t",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t1",
    planPhase: "planning",
    spawnAccountDir: null,
    spawnTerminalId: "t1",
    ...over,
  };
}

/**
 * Build a SessionService whose store is a hand-rolled stub exposing only get/getPlanGate/
 * setPlanPhase/addSignal, and a herdr whose pane is "live" (list includes the terminalId) so
 * reply() actually lands. Captures setPlanPhase + emit + send calls for assertions.
 */
function harness(opts: {
  session: ReturnType<typeof sess> | null;
  gate: { approved: boolean; planHash?: string; occurrence?: string } | null;
  paneLive?: boolean;
  transcriptExists?: boolean;
  draftMode?: boolean;
  /** Supersede the plan approval while the steer is in flight (release must then not commit). */
  revokeOnSend?: boolean;
  onSend?: () => Promise<void>;
  onEvent?: (event: string) => void;
  /** Repo has buildQueueEnabled; `queue` is the session's stored queue state. */
  buildQueueEnabled?: boolean;
  queue?: { steps: unknown[]; approved: boolean; approvalKind?: "auto" | "operator" };
  /** The first herdr.send rejects (the goal arm's paste, when a goal is held). */
  failFirstSend?: boolean;
}) {
  const setPhaseCalls: { id: string; phase: string }[] = [];
  const emitted: { event: string; data: unknown }[] = [];
  const sent: { target: string; text: string }[] = [];
  const term = opts.session?.herdrAgentId ?? "t1";
  const approvals: { id: string; approved: boolean; kind?: string }[] = [];
  const queue = opts.queue ?? { steps: [], approved: false };
  const goals: { id: string; condition: string | null; state: string | null }[] = [];
  let failSend = opts.failFirstSend ?? false;
  const store = {
    getProviderHandoff: () => null,
    providerHandoffHeld: () => false,
    providerHandoffAutomationHeld: () => false,
    setGoal: (id: string, condition: string | null, state: string | null) =>
      goals.push({ id, condition, state }),
    get: () => opts.session,
    list: () => (opts.session ? [opts.session] : []),
    getPlanGate: () => opts.gate,
    getPlanGateApproval: () =>
      opts.gate?.approved
        ? { occurrence: opts.gate.occurrence ?? "legacy:1", planHash: opts.gate.planHash }
        : null,
    setPlanPhase: (id: string, phase: string) => setPhaseCalls.push({ id, phase }),
    addSignal: () => {},
    getRepoConfig: () =>
      ({
        draftMode: opts.draftMode ?? false,
        buildQueueEnabled: opts.buildQueueEnabled ?? false,
      }) as any,
    getBuildQueue: (sessionId: string) => ({ sessionId, ...queue }),
    setBuildQueueApproved: (id: string, approved: boolean, kind?: string) => {
      approvals.push({ id, approved, kind });
      queue.approved = approved;
      queue.approvalKind = kind as "auto" | "operator" | undefined;
    },
  };
  const svc = new SessionService({
    transcriptExists: () => opts.transcriptExists ?? true,
    store: store as any,
    namer: async () => "x",
    worktree: { create: () => ({}) as any, remove: () => {} } as any,
    herdr: {
      start: async () => ({}) as any,
      listAsync: async () => ((opts.paneLive ?? true) ? [{ terminalId: term }] : []),
      stop: async () => {},
      paneForegroundProcs: async () => ["claude"],
      send: async (target: string, text: string) => {
        if (failSend) {
          failSend = false;
          throw new Error("pane gone");
        }
        sent.push({ target, text });
        if (opts.revokeOnSend) opts.gate = { approved: false };
        await opts.onSend?.();
      },
    } as any,
    events: {
      emit: (event, data) => {
        emitted.push({ event, data });
        opts.onEvent?.(event);
      },
    },
  });
  return { svc, setPhaseCalls, emitted, sent, approvals, goals };
}

test.each([true, false])(
  "automatic Codex Go ends questions with queue enabled=%s",
  async (buildQueueEnabled) => {
    const h = harness({
      session: sess({ agentProvider: "codex" }),
      gate: { approved: true },
      buildQueueEnabled,
    });
    expect(await h.svc.releasePlanGate("s1", { automatic: true })).toBe(true);
    const text = h.sent.map((s) => s.text).join("");
    expect(text).toContain("interactive question rule ends");
    expect(text).not.toContain("only the user can make, ask");
  },
);

test("releasePlanGate flips phase + steers ONLY when approved and planning", async () => {
  // not yet approved → no-op
  const notApproved = harness({ session: sess(), gate: { approved: false } });
  expect(await notApproved.svc.releasePlanGate("s1")).toBe(false);
  expect(notApproved.setPhaseCalls).toHaveLength(0);
  expect(notApproved.sent).toHaveLength(0);
  expect(notApproved.emitted).toHaveLength(0);

  // approved + planning → flips, steers, emits
  const h = harness({ session: sess(), gate: { approved: true } });
  expect(await h.svc.releasePlanGate("s1")).toBe(true);
  expect(h.setPhaseCalls).toEqual([{ id: "s1", phase: "executing" }]);
  expect(h.sent.length).toBeGreaterThan(0); // a steer landed on the live pane
  expect(h.emitted).toContainEqual({
    event: "session:plangate",
    data: { id: "s1", planPhase: "executing" },
  });
});

test("releasePlanGate is a no-op when phase !== planning", async () => {
  const h = harness({ session: sess({ planPhase: "executing" }), gate: { approved: true } });
  expect(await h.svc.releasePlanGate("s1")).toBe(false);
  expect(h.setPhaseCalls).toHaveLength(0);
  expect(h.sent).toHaveLength(0);
  expect(h.emitted).toHaveLength(0);
});

test("failed Go invalidates attention when approval becomes available again", async () => {
  const inFlight: boolean[] = [];
  const h = harness({
    session: sess(),
    gate: { approved: true },
    onEvent: (event) => {
      if (event === "session:attention-changed") inFlight.push(h.svc.isPlanReleaseInFlight("s1"));
    },
  });
  spyOn(h.svc, "resumeAndReply").mockResolvedValue(false);
  expect(await h.svc.releasePlanGate("s1")).toBe(false);
  expect(inFlight).toEqual([true, false]);
  expect(h.emitted).toEqual([
    { event: "session:attention-changed", data: { id: "s1" } },
    { event: "session:attention-changed", data: { id: "s1" } },
  ]);
});

test("releasePlanGate is a no-op for unknown id", async () => {
  const h = harness({ session: null, gate: { approved: true } });
  expect(await h.svc.releasePlanGate("ghost")).toBe(false);
  expect(h.setPhaseCalls).toHaveLength(0);
});

test("releasePlanGate steers WITHOUT draft note when draftMode=false", async () => {
  const h = harness({ session: sess(), gate: { approved: true }, draftMode: false });
  expect(await h.svc.releasePlanGate("s1")).toBe(true);
  const steerText = h.sent.map((s) => s.text).join("");
  expect(steerText).not.toContain(DRAFT_PR_NOTE);
});

test("releasePlanGate steers WITH draft note when draftMode=true", async () => {
  const h = harness({ session: sess(), gate: { approved: true }, draftMode: true });
  expect(await h.svc.releasePlanGate("s1")).toBe(true);
  const steerText = h.sent.map((s) => s.text).join("");
  expect(steerText).toContain(DRAFT_PR_NOTE);
});

// #1624: the plan-go steer is a reply()-routed internal steer, so a Codex session at
// operatorLanguage=de re-carries the <operator-language> block on it; Codex+en and Claude do not.
test("releasePlanGate re-carries the operator-language block on a Codex steer at de", async () => {
  const prev = config.operatorLanguage;
  config.operatorLanguage = "de";
  try {
    const h = harness({ session: sess({ agentProvider: "codex" }), gate: { approved: true } });
    expect(await h.svc.releasePlanGate("s1")).toBe(true);
    expect(h.sent.map((s) => s.text).join("")).toContain(operatorLanguageBlock("de")!);
  } finally {
    config.operatorLanguage = prev;
  }
});

test("releasePlanGate carries NO operator-language block for Codex+en or Claude+de", async () => {
  const prev = config.operatorLanguage;
  const marker = "<operator-language>";
  try {
    config.operatorLanguage = "en";
    const en = harness({ session: sess({ agentProvider: "codex" }), gate: { approved: true } });
    expect(await en.svc.releasePlanGate("s1")).toBe(true);
    expect(en.sent.map((s) => s.text).join("")).not.toContain(marker);

    config.operatorLanguage = "de";
    const claude = harness({
      session: sess({ agentProvider: "claude" }),
      gate: { approved: true },
    });
    expect(await claude.svc.releasePlanGate("s1")).toBe(true);
    expect(claude.sent.map((s) => s.text).join("")).not.toContain(marker);
  } finally {
    config.operatorLanguage = prev;
  }
});

// Go approves the build queue and names it in the steer — a plan-gated agent otherwise never
// writes or advances it (the spawn directive told it to stop and wait).
const QUEUE_MARK = "This session has a build queue";

test("releasePlanGate on a queue repo: steer names the queue, Go approves it as operator", async () => {
  const step = { id: "a", title: "A", detail: "", status: "pending", position: 0 };
  const h = harness({
    session: sess(),
    gate: { approved: true },
    buildQueueEnabled: true,
    queue: { steps: [step], approved: false },
  });
  expect(await h.svc.releasePlanGate("s1")).toBe(true);
  expect(h.sent.map((s) => s.text).join("")).toContain(QUEUE_MARK);
  expect(h.approvals).toEqual([{ id: "s1", approved: true, kind: "operator" }]);
  expect(h.emitted).toContainEqual({
    event: "queue:update",
    data: { sessionId: "s1", steps: [step], approved: true, approvalKind: "operator" },
  });
});

test("releasePlanGate automatic release approves the queue as auto; no emit without steps", async () => {
  const h = harness({ session: sess(), gate: { approved: true }, buildQueueEnabled: true });
  expect(await h.svc.releasePlanGate("s1", { automatic: true })).toBe(true);
  expect(h.approvals).toEqual([{ id: "s1", approved: true, kind: "auto" }]);
  expect(h.emitted.some((e) => e.event === "queue:update")).toBe(false);
});

test("releasePlanGate leaves a spawn-pre-approved queue untouched", async () => {
  const h = harness({
    session: sess(),
    gate: { approved: true },
    buildQueueEnabled: true,
    queue: { steps: [], approved: true, approvalKind: "auto" },
  });
  expect(await h.svc.releasePlanGate("s1")).toBe(true);
  expect(h.sent.map((s) => s.text).join("")).toContain(QUEUE_MARK);
  expect(h.approvals).toHaveLength(0);
});

test("releasePlanGate: no queue clause or approval without a queue (repo off, non-code mode)", async () => {
  for (const h of [
    harness({ session: sess(), gate: { approved: true }, buildQueueEnabled: false }),
    harness({
      session: sess({ research: true }),
      gate: { approved: true },
      buildQueueEnabled: true,
    }),
    harness({ session: sess({ plain: true }), gate: { approved: true }, buildQueueEnabled: true }),
  ]) {
    expect(await h.svc.releasePlanGate("s1")).toBe(true);
    expect(h.sent.map((s) => s.text).join("")).not.toContain(QUEUE_MARK);
    expect(h.approvals).toHaveLength(0);
  }
});

test("releasePlanGate writes no queue approval when the release does not commit", async () => {
  const h = harness({
    session: sess(),
    gate: { approved: true },
    buildQueueEnabled: true,
    revokeOnSend: true,
  });
  expect(await h.svc.releasePlanGate("s1")).toBe(false);
  expect(h.approvals).toHaveLength(0);
});

test("Go in flight cannot finish a newer approval for the same plan hash", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const gate = { approved: true, planHash: "same", occurrence: "review:first" };
  const h = harness({
    session: sess(),
    gate,
    buildQueueEnabled: true,
    onSend: async () => {
      started.resolve();
      await finish.promise;
    },
  });
  const go = h.svc.releasePlanGate("s1");
  await started.promise;
  gate.occurrence = "review:second";
  finish.resolve();
  expect(await go).toBe(false);
  expect(h.setPhaseCalls).toEqual([]);
  expect(h.approvals).toEqual([]);
});

test("plan Go reaches a live Claude pane without a persisted transcript", async () => {
  const h = harness({ session: sess(), gate: { approved: true }, transcriptExists: false });
  expect(await h.svc.releasePlanGate("s1", { automatic: true })).toBe(true);
  expect(h.sent.map((s) => s.text).join("")).toContain("Plan approved.");
  expect(h.setPhaseCalls).toEqual([{ id: "s1", phase: "executing" }]);
});

// #2596: a goal held at spawn is armed by the Go steer — `/goal X` first, then the Go paste.
const PASTE = (t: string) => `\x1b[200~${t}\x1b[201~`;

test.each([{ automatic: false }, { automatic: true }])(
  "releasePlanGate arms a held goal before the Go steer (%o)",
  async (opts) => {
    const h = harness({
      session: sess({ goalState: "held", goalCondition: "make it responsive" }),
      gate: { approved: true },
    });
    expect(await h.svc.releasePlanGate("s1", opts)).toBe(true);
    expect(h.sent[0]!.text).toBe(PASTE("/goal make it responsive"));
    expect(h.sent[1]!.text).toBe("\r");
    expect(h.sent[2]!.text).toContain("Plan approved.");
    expect(h.goals).toEqual([{ id: "s1", condition: "make it responsive", state: "active" }]);
    expect(h.emitted).toContainEqual({
      event: "session:goal",
      data: { id: "s1", goalCondition: "make it responsive", goalState: "active" },
    });
    expect(h.setPhaseCalls).toEqual([{ id: "s1", phase: "executing" }]);
  },
);

test("releasePlanGate without a held goal sends no /goal", async () => {
  const h = harness({
    session: sess({ goalState: "active", goalCondition: "x" }),
    gate: { approved: true },
  });
  expect(await h.svc.releasePlanGate("s1")).toBe(true);
  expect(h.sent.some((m) => m.text.includes("/goal"))).toBe(false);
  expect(h.goals).toEqual([]);
});

test("a failed goal arm never blocks Go; the goal stays held", async () => {
  const h = harness({
    session: sess({ goalState: "held", goalCondition: "X" }),
    gate: { approved: true },
    failFirstSend: true,
  });
  expect(await h.svc.releasePlanGate("s1")).toBe(true);
  expect(h.sent.map((m) => m.text).join("")).toContain("Plan approved.");
  expect(h.goals).toEqual([]);
  expect(h.setPhaseCalls).toEqual([{ id: "s1", phase: "executing" }]);
});

test("releasePlanGate never pastes /goal into a non-Claude agent", async () => {
  const h = harness({
    session: sess({ goalState: "held", goalCondition: "X", agentProvider: "codex" }),
    gate: { approved: true },
  });
  expect(await h.svc.releasePlanGate("s1")).toBe(true);
  expect(h.sent.map((m) => m.text).join("")).toContain("Plan approved.");
  expect(h.sent.some((m) => m.text.includes("/goal"))).toBe(false);
  expect(h.goals).toEqual([]);
});

test("the chat release (#2586) arms a held goal too", async () => {
  const h = harness({
    session: sess({ goalState: "held", goalCondition: "X" }),
    gate: { approved: true },
  });
  expect(h.svc.releasePlanOnOperatorReply("s1")).toBe(true);
  await new Promise((r) => setTimeout(r, 20));
  expect(h.sent.map((m) => m.text)).toEqual([PASTE("/goal X"), "\r"]);
  expect(h.goals).toEqual([{ id: "s1", condition: "X", state: "active" }]);
  expect(h.setPhaseCalls).toEqual([{ id: "s1", phase: "executing" }]);
});

test("the chat release sends nothing without a held Claude goal", async () => {
  for (const over of [{}, { goalState: "held", goalCondition: "X", agentProvider: "codex" }]) {
    const h = harness({ session: sess(over), gate: { approved: true } });
    expect(h.svc.releasePlanOnOperatorReply("s1")).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.sent).toEqual([]);
  }
});
