import { afterEach, expect, mock, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasPlanDeliveryReceipt } from "../src/agent-messages";
import { hostArgvBudget } from "../src/argv-limit";
import { config } from "../src/config";
import { EventHub } from "../src/events";
import { PlanDecisionStartRefused, type GuardedPlanDecisionStart } from "../src/herdr";
import { bindPlanForms } from "../src/plan-decision-store";
import { PlanGateService } from "../src/plan-gate";
import { makeApp, type AppDeps } from "../src/server";
import { SessionService, type ServiceDeps } from "../src/service";
import { SessionStore } from "../src/store";
import type { PlanGate } from "../src/types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

const sessionId = "planner";
const threadId = "target-thread";
const runId = "review-5";
const question = "Keep immediate deletion or only deactivate?";
const finding = "Mail cancellation is pending during a change of deletion rights.";

/** The driver owns the single registry of native threads in this fixture. Independent starts
 * and the guarded handoff observe the same owner. The database, service and HTTP route are real. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "plan-decision-"));
  roots.push(root);
  let now = Date.now();
  const clock = () => now;
  const receipt = mock(hasPlanDeliveryReceipt);
  const state = {
    capacity: true,
    owner: "ended" as "ended" | "reserved" | "child" | "operator",
    startError: false,
    starts: [] as string[][],
    writes: [] as string[],
  };
  const send = async (_id: string, text: string) => {
    state.writes.push(text);
  };
  const ordinaryStart = mock(async () => {
    throw new Error("unguarded spawn");
  });
  const guarded: GuardedPlanDecisionStart = async (_name, _cwd, argv, _env, { planDecision }) => {
    if (planDecision.threadId !== threadId || state.owner !== "ended")
      throw new PlanDecisionStartRefused("manual");
    state.owner = "reserved";
    const status = await planDecision.check();
    if (status !== "current" || !planDecision.begin()) {
      state.owner = "ended";
      throw new PlanDecisionStartRefused(status === "manual" ? "manual" : "stale");
    }
    state.starts.push(argv);
    if (state.startError) {
      state.owner = "ended";
      throw Object.assign(new Error("spawn too large"), { code: "E2BIG" });
    }
    state.owner = "child";
    return { terminalId: "new-terminal" } as never;
  };

  function open() {
    const store = new SessionStore(join(root, "store.sqlite"));
    const herdr: ServiceDeps["herdr"] = {
      stop: ordinaryStart,
      tabsAsync: async () => [],
      listAsync: async () => [],
      paneForegroundProcs: async () => [],
      relabel: ordinaryStart,
      closeTab: ordinaryStart,
      startShellTab: ordinaryStart,
      start: ordinaryStart,
      startPlanDecision: guarded,
      send,
      planDecisionProcessEnded: async (id: string, thread: string) =>
        id === sessionId &&
        thread === threadId &&
        (state.owner === "ended" || state.owner === "reserved"),
    };
    const service = new SessionService({
      store,
      worktree: {} as never,
      herdr,
      capacity: async () => state.capacity,
      namer: () => "planner",
      readCodexHelp: () => "",
    });
    const planGate = new PlanGateService({
      store,
      herdr,
      worktree: {} as never,
      decisionTransport: {
        deliver: (...args) => service.deliverPlanDecision(...args),
        prepareText: (...args) => service.planDecisionText(...args),
        ended: (...args) => service.planDecisionPlannerEnded(...args),
        received: (s, thread, text, since) =>
          receipt(join(root, thread + ".jsonl"), s.agentProvider!, text, since),
      },
      reply: async (id, text) => {
        await send(id, text);
        return true;
      },
      paneAlive: async () => true,
      resume: ordinaryStart,
      release: async () => {},
      regate: async () => {},
      cap: 6,
      now: clock,
      onChange: () => {},
    });
    const app = makeApp({
      store,
      service,
      planGate: {
        consider: (...args) => planGate.consider(...args),
        answerQuestions: (...args) => planGate.answerQuestions(...args),
        resolveDelivery: (...args) => planGate.resolveDelivery(...args),
      },
      events: new EventHub(),
      usageLimits: {} as AppDeps["usageLimits"],
    });
    const gate = () => store.getPlanGate(sessionId)!;
    const job = () => store.planDecisions.forRun(runId)!;
    const post = async (text: string, blockId = gate().blocks![0]!.id) => {
      const res = await app.fetch(
        new Request("http://x/api/sessions/planner/answer-plan-questions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ answers: [{ blockId, questionId: "decision", text }] }),
        }),
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { ok: boolean; delivered: boolean; deliveryPending?: boolean };
    };
    const capacity = () => planGate.resumeCapacity(store.get(sessionId)!, "same-hash:5");
    const tick = () => planGate.tickDeliveries();
    const resolve = async (id: string, action: "confirm" | "retry") => {
      const response = await app.fetch(
        new Request(`http://x/api/sessions/planner/plan-delivery/${action}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id }),
        }),
      );
      return response.status;
    };
    return { store, gate, job, post, capacity, tick, resolve, reviewTick: () => planGate.tick() };
  }

  const backend = open();
  backend.store.create({
    id: sessionId,
    name: "planner",
    prompt: "clarify deletion",
    repoPath: root,
    baseBranch: "main",
    branch: "test",
    worktreePath: root,
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "original-terminal",
    planPhase: "planning",
    agentProvider: "codex",
    providerSessionId: threadId,
    codexLaunchId: "launch",
    sandboxApplied: "trusted",
  });
  const windowId = backend.store.getPlanWindow(sessionId)!.id;
  const { blocks } = bindPlanForms(
    sessionId,
    windowId,
    "same-hash",
    [
      {
        type: "question-form",
        id: "decision-form",
        questions: [{ id: "decision", kind: "freeform", prompt: question }],
      },
    ],
    [],
    runId,
  );
  backend.store.putPlanGate({
    sessionId,
    planHash: "same-hash",
    decision: "changes_requested",
    summary: "operator choice",
    body: "",
    findings: [finding],
    round: 5,
    cap: 6,
    approved: false,
    plan: "deletion plan",
    updatedAt: now,
    blocks,
    reviewIdentity: { windowId, runId, questionBlockId: blocks[0]!.id },
  });
  const record = (thread: string, text: string, ts = now) => {
    appendFileSync(
      join(root, thread + ".jsonl"),
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(ts).toISOString(),
        payload: { type: "user_message", message: text },
      }) + "\n",
    );
  };
  return {
    backend,
    state,
    ordinaryStart,
    open,
    record,
    receipt,
    advance: (ms = 60000) => {
      now += ms;
    },
  };
}

test.each(["manual", "exclusive"] as const)(
  "capacity resumes the durable HTTP answer once via %s after restart",
  async (mode) => {
    const h = fixture();
    const saved = "Only deactivate.";
    h.state.capacity = false;
    expect(await h.backend.post(saved)).toEqual({
      ok: true,
      delivered: false,
      deliveryPending: true,
    });
    const first = h.backend.job();
    expect(first).toMatchObject({ state: "pending", threadId, round: 5 });
    expect(h.state.starts).toHaveLength(0);
    expect(h.backend.gate().round).toBe(5);
    expect(first.text).toContain(first.id);
    expect(first.text).toContain(saved);
    expect(first.text).toContain(finding);
    h.advance();
    const b = h.open();
    h.state.capacity = true;
    if (mode === "manual") h.state.owner = "operator";
    // A capacity notification is the first recovery path. Concurrent tick + identical POST may
    // observe it in flight, but must never re-start, steer, or regenerate this job.
    const wake = b.capacity();
    await Promise.all([wake, b.tick(), b.post(saved)]);
    const started = b.job();
    expect(started).toMatchObject({
      id: first.id,
      text: first.text,
      state: mode === "manual" ? "manual" : "started",
    });
    expect(h.state.starts).toHaveLength(mode === "manual" ? 0 : 1);
    if (mode === "exclusive") {
      expect(h.state.starts[0]!.slice(0, 3)).toEqual(["codex", "resume", threadId]);
      expect(h.state.starts[0]!.at(-1)).toBe(first.text);
      expect(b.gate().decisionDelivery?.status).toBe("uncertain");
    } else {
      expect(b.gate().manualDelivery).toEqual({ id: first.id, threadId, text: first.text });
    }
    expect(b.gate().round).toBe(5);
    expect(h.state.writes).toEqual([]);
    expect(h.ordinaryStart).not.toHaveBeenCalled();
    const recovered = h.open();
    h.record("another-thread", first.text);
    h.record(threadId, first.text, started.since - 1);
    h.record(threadId, first.text + " ");
    recovered.store.addSignal({
      sessionId,
      repoPath: recovered.store.get(sessionId)!.repoPath,
      kind: "reply",
      payload: first.text,
      headSha: null,
    });
    h.advance();
    await Promise.all([recovered.tick(), recovered.capacity(), recovered.post(saved)]);
    expect(recovered.gate().round).toBe(5);
    expect(recovered.job().since).toBe(started.since);
    h.record(threadId, first.text);
    h.advance();
    await Promise.all([recovered.tick(), recovered.capacity(), recovered.post(saved)]);
    expect(await recovered.post(saved)).toEqual({ ok: true, delivered: true });
    expect(recovered.gate()).toMatchObject({ round: 6, finalRoundPending: true });
    expect(recovered.job().state).toBe("received");
    expect(
      recovered.store.listPlanFormClarifications(sessionId, first.windowId, Date.now() + 1_000_000),
    ).toEqual([expect.objectContaining({ question, answer: saved })]);
    expect(h.state.starts).toHaveLength(mode === "manual" ? 0 : 1);
    expect(h.state.writes).toEqual([]);
  },
);

test.each(["replace-run", "execution", "new-window", "provider-handoff", "dismiss"] as const)(
  "a job superseded by %s is retired before reading the transcript",
  async (change) => {
    const h = fixture();
    await h.backend.post("deactivate");
    const started = h.backend.job();
    expect(started.state).toBe("started");
    const b = h.open();
    if (change === "replace-run") {
      const g = b.gate();
      b.store.putPlanGate({
        ...g,
        reviewIdentity: { ...g.reviewIdentity!, runId: "replacement-review" },
      });
    } else if (change === "provider-handoff") {
      b.store.update(sessionId, {
        agentProvider: "claude",
        claudeSessionId: "new-thread",
      });
    } else if (change === "dismiss") {
      b.store.putPlanGate({ ...b.gate(), dismissed: true });
    } else {
      b.store.setPlanPhase(sessionId, "executing");
      if (change === "new-window") b.store.setPlanPhase(sessionId, "planning");
    }
    const before: PlanGate = b.gate();
    expect(before.decisionDelivery).toBeUndefined();
    h.record(threadId, started.text);
    h.advance();
    await Promise.all([b.tick(), b.capacity()]);
    const after = b.gate();
    expect(b.job().state).toBe("superseded");
    expect(h.receipt).not.toHaveBeenCalled();
    expect(b.store.planDecisions.due(Number.MAX_SAFE_INTEGER)).toEqual([]);
    expect(after.round).toBe(before.round);
    expect(after.finalRoundPending).toBe(before.finalRoundPending);
    expect(after.reviewIdentity).toEqual(before.reviewIdentity);
    await b.tick();
    expect(h.state.starts).toHaveLength(1);
    expect(h.state.writes).toEqual([]);
  },
);

test("a scan that finishes after the window closes records only a historical receipt", async () => {
  const h = fixture();
  const b = h.backend;
  await b.post("deactivate");
  const scan = Promise.withResolvers<boolean>();
  h.receipt.mockImplementationOnce(() => scan.promise);
  const deliveryTick = b.tick();
  expect(h.receipt).toHaveBeenCalledTimes(1);
  await b.reviewTick();
  b.store.setPlanPhase(sessionId, "executing");
  scan.resolve(true);
  await deliveryTick;
  expect(b.job().state).toBe("received");
  expect(b.gate().round).toBe(5);
});

test("an unreadable transcript backs off across tick, answer and capacity retries", async () => {
  const h = fixture();
  h.state.owner = "operator";
  const b = h.backend;
  await b.post("deactivate");
  h.receipt.mockRejectedValueOnce(new Error("unreadable"));
  await expect(b.tick()).rejects.toThrow("unreadable");
  const first = b.job();
  expect(first.nextAttempt - first.since).toBe(5000);
  h.advance(30000);
  await b.tick();
  expect(b.job().nextAttempt).toBe(first.since + 45000);
  const recovered = h.open();
  await Promise.all([recovered.post("deactivate"), recovered.tick(), recovered.capacity()]);
  expect(h.receipt).toHaveBeenCalledTimes(2);
  recovered.store.setPlanPhase(sessionId, "executing");
  h.advance();
  await recovered.tick();
  expect(recovered.job().state).toBe("superseded");
  expect(h.receipt).toHaveBeenCalledTimes(2);
});

test.skipIf(!Number.isFinite(hostArgvBudget())).each(["limit", "one-over", "E2BIG"] as const)(
  "multibyte HTTP answer at %s keeps the exact saved prompt across retries and restart",
  async (variant) => {
    const lang = config.operatorLanguage;
    config.operatorLanguage = "de";
    try {
      // Measure the actual server-rendered fixed text (quotes, findings, UUID and language).
      // Identical fixtures have equal-length generated IDs. The freeform answer occurs once.
      const calibration = fixture();
      calibration.state.owner = "operator";
      await calibration.backend.post("ä");
      const overhead = Buffer.byteLength(calibration.backend.job().text) - Buffer.byteLength("ä");
      const budget = hostArgvBudget() + (variant === "one-over" ? 1 : 0);
      const n = budget - overhead;
      const answer = "ä".repeat(Math.floor(n / 2)) + "a".repeat(n % 2);
      const h = fixture();
      h.state.startError = variant === "E2BIG";
      expect(await h.backend.post(answer)).toEqual({
        ok: true,
        delivered: false,
        deliveryPending: true,
      });
      const job = h.backend.job();
      expect(Buffer.byteLength(job.text)).toBe(budget);
      expect(job.text).toContain(answer);
      expect(job.text.match(/<operator-language>/g)).toHaveLength(1);
      expect(h.state.starts).toHaveLength(variant === "one-over" ? 0 : 1);
      expect(job.state).toBe(variant === "limit" ? "started" : "manual");
      if (variant !== "one-over") expect(h.state.starts[0]!.at(-1)).toBe(job.text);
      if (variant !== "limit") expect(h.backend.gate().manualDelivery?.text).toBe(job.text);
      const b = h.open();
      h.state.startError = false;
      h.state.owner = "ended";
      for (let i = 0; i < 2; i++) {
        h.advance();
        await Promise.all([b.capacity(), b.post(answer), b.tick()]);
      }
      expect(b.gate().round).toBe(5);
      expect(b.job().id).toBe(job.id);
      expect(h.state.starts).toHaveLength(variant === "one-over" ? 0 : 1);
      h.record(threadId, job.text);
      h.advance();
      await b.tick();
      expect(b.gate()).toMatchObject({ round: 6, finalRoundPending: true });
      expect(b.job().state).toBe("received");
      expect(h.state.writes).toEqual([]);
    } finally {
      config.operatorLanguage = lang;
    }
  },
);

test("operator retry requires an ended planner, then a late receipt wins over another start", async () => {
  const h = fixture();
  const b = h.backend;
  await b.post("deactivate");
  const { id, text } = b.job();
  expect(await b.resolve(id, "retry")).toBe(409);
  expect(h.state.starts).toHaveLength(1);
  h.state.owner = "ended";
  h.advance();
  expect(await b.resolve(id, "retry")).toBe(200);
  expect(h.state.starts).toHaveLength(2);
  expect(h.state.starts.map((args) => args.at(-1))).toEqual([text, text]);
  expect(b.gate().round).toBe(5);
  h.state.owner = "ended";
  h.record(threadId, text);
  expect(await b.resolve(id, "retry")).toBe(200);
  expect(h.state.starts).toHaveLength(2);
  expect(b.gate().round).toBe(6);
  expect(await b.resolve(id, "confirm")).toBe(409);
});

test.each(["manual", "started"])(
  "operator confirmation claims only the named %s delivery, once",
  async (state) => {
    const h = fixture();
    if (state === "manual") h.state.owner = "operator";
    await h.backend.post("deactivate");
    const b = h.open();
    const job = b.job();
    expect(await b.resolve("another-delivery", "confirm")).toBe(409);
    if (state === "manual") {
      h.record(threadId, "I sent an edited version of the decision.");
      await b.tick();
      expect(await b.resolve(job.id, "retry")).toBe(409);
    }
    expect(b.gate().round).toBe(5);
    expect(await b.resolve(job.id, "confirm")).toBe(200);
    expect(await b.resolve(job.id, "confirm")).toBe(409);
    expect(b.gate()).toMatchObject({ round: 6, finalRoundPending: true });
    expect(h.state.starts).toHaveLength(state === "started" ? 1 : 0);
  },
);
