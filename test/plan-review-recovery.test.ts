import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PlanGateService,
  PLAN_VERDICT_FILE,
  type PlanGateServiceDeps,
  type RawPlanVerdict,
} from "../src/plan-gate";
import { EventHub } from "../src/events";
import { makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";
import type { PlanGate } from "../src/types";

const mailFinding =
  "Immediate deletion loses the pending cancellation email unless deactivation becomes the only path.";
const technicalFinding = "Restoring one account deletes active accounts in the same organization.";
const question = {
  priorFinding: 1,
  prompt: "Sofortlöschen behalten oder nur deaktivieren?",
  options: ["Sofortlöschen behalten", "Nur deaktivieren"],
};
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(auto = false) {
  const root = mkdtempSync(join(tmpdir(), "plan-recovery-"));
  roots.push(root);
  const path = join(root, "store.db");
  const store = new SessionStore(path);
  const observer = new SessionStore(path);
  const session = store.create({
    name: "planner",
    prompt: "Review account deletion",
    repoPath: root,
    worktreePath: root,
    baseBranch: "main",
    branch: "b",
    isolated: true,
    herdrSession: "h",
    herdrAgentId: "planner",
    planPhase: "planning",
    claudeSessionId: "planner-thread",
    providerSessionId: "planner-thread",
    auto,
  });
  const steers: string[] = [];
  const formSteers: string[] = [];
  const prompts: string[] = [];
  const events: PlanGate[] = [];
  const worktrees: string[] = [];
  const deps = (db: SessionStore): PlanGateServiceDeps => ({
    store: db,
    cap: 6,
    herdr: {
      start: async (name, cwd, argv) => {
        prompts.push(argv.at(-1)!);
        return {
          agent: name,
          agentStatus: "idle",
          cwd,
          paneId: "p",
          tabId: "t",
          terminalId: "reviewer",
          workspaceId: "ws",
        };
      },
      stop: async () => {},
      listAsync: async () => [],
    },
    worktree: {
      createDetached: async () => {
        const worktreePath = mkdtempSync(join(root, "review-"));
        worktrees.push(worktreePath);
        return { worktreePath, branch: "main", isolated: true };
      },
      remove: (dir) => rmSync(dir, { recursive: true, force: true }),
      gitCommonDir: () => root,
    },
    detectBackend: () => null,
    baseSha: () => ({ sha: "abc", anchored: true, ahead: 0 }),
    anchorStaleness: () => ({ behind: 0, changedSince: [], more: 0 }),
    paneAlive: async () => true,
    resume: () => true,
    release: async () => {},
    regate: async () => {},
    reply: async (_id, text) => {
      steers.push(text);
      return true;
    },
    formReply: async (_id, text) => {
      formSteers.push(text);
      return false;
    },
    decisionTransport: {
      prepareText: (_id, text) => text,
      deliver: async () => "manual",
      ended: async () => false,
      received: async () => false,
    },
    onChange: (_id, gate) => {
      if (gate.reviewIdentity?.questionBlockId) {
        // A second SQLite connection must see the question AND its run's mark before publication.
        expect(observer.getPlanGate(session.id)?.reviewIdentity).toEqual(gate.reviewIdentity);
        expect(
          observer
            .listReviewerSpawns()
            .find((sp) => sp.reviewerSessionId === gate.reviewIdentity?.runId)?.planQuestionApplied,
        ).toBe(1);
      }
      events.push(structuredClone(gate));
    },
  });
  const service = new PlanGateService(deps(store));
  function putVerdict(verdict: RawPlanVerdict) {
    writeFileSync(join(worktrees.at(-1)!, PLAN_VERDICT_FILE), JSON.stringify(verdict));
  }
  function plan(text: string) {
    writeFileSync(join(root, ".shepherd-plan.md"), text);
  }
  function sidecar(options: string[], kind: "single" | "multi" = "single") {
    writeFileSync(
      join(root, ".shepherd-plan-blocks.json"),
      JSON.stringify([
        {
          type: "question-form",
          id: "policy",
          questions: [{ id: "q", kind, prompt: "How should we retire an account?", options }],
        },
      ]),
    );
  }
  async function deliverFifthRework(finding = mailFinding) {
    store.putPlanGate({
      sessionId: session.id,
      plan: "earlier plan",
      planHash: "previous",
      round: 4,
      cap: 6,
      approved: false,
      decision: "changes_requested",
      summary: "",
      body: "",
      findings: [finding],
      updatedAt: Date.now(),
    });
    plan("Plan 5: immediate deletion and deactivation");
    expect(await service.consider(session)).toBe("started");
    putVerdict({
      decision: "request-changes",
      findings: [{ text: finding, origin: "prior", security: false }],
      operatorQuestion: null,
    });
    await service.tick();
    expect(store.getPlanGate(session.id)).toMatchObject({
      round: 5,
      cap: 6,
      reviewIdentity: { reworkDelivered: true },
    });
    expect(steers).toHaveLength(1);
    expect(steers[0]).toContain(finding);
    plan("Plan 6: retain both paths, separating cancellation mail");
  }
  return {
    root,
    prompts,
    formSteers,
    path,
    store,
    session,
    deps,
    service,
    events,
    steers,
    worktrees,
    plan,
    putVerdict,
    sidecar,
    deliverFifthRework,
  };
}

function verdict(finding: string, operatorQuestion: typeof question | null): RawPlanVerdict {
  return {
    decision: "request-changes",
    body: "Review",
    summary: "Blocked",
    findings: [{ text: finding, origin: "prior", security: false }],
    operatorQuestion,
  };
}

test("a failed delivery sweep cannot prevent a ready reviewer verdict from being published", async () => {
  const h = fixture();
  h.plan("Deactivate the account");
  expect(await h.service.consider(h.session)).toBe("started");
  h.putVerdict(verdict(technicalFinding, null));
  spyOn(h.store.planDecisions, "due").mockImplementation(() => {
    throw new Error("delivery sweep failed");
  });
  const [delivery, review] = await Promise.allSettled([
    h.service.tickDeliveries(),
    h.service.tick(),
  ]);
  expect(delivery.status).toBe("rejected");
  expect(review.status).toBe("fulfilled");
  expect(h.store.getPlanGate(h.session.id)?.findings).toEqual([technicalFinding]);
});

test("a repeated, still blocking cancellation choice holds the interactive session at 5/6", async () => {
  const h = fixture();
  await h.deliverFifthRework();
  expect(await h.service.consider(h.session)).toBe("started");
  h.putVerdict(verdict(mailFinding, question));
  await h.service.tick();
  const gate = h.store.getPlanGate(h.session.id)!;
  const blockId = gate.reviewIdentity?.questionBlockId;
  expect(blockId).toMatch(/^pq1-/);
  expect(gate).toMatchObject({
    round: 5,
    cap: 6,
    decision: "changes_requested",
    blocks: [
      {
        id: blockId,
        type: "question-form",
        questions: [{ prompt: question.prompt, options: question.options }],
      },
    ],
  });
  expect(h.steers).toHaveLength(1);
  h.plan("Another edit while the operator is deciding");
  expect(await h.service.consider(h.session)).toBe("skipped");
  expect(await h.service.consider(h.session, { force: true })).toBe("skipped");
  expect(h.store.getPlanGate(h.session.id)).toEqual(gate);
});

async function awaitingReceipt(source: "transcript" | "confirm") {
  const h = fixture();
  await h.deliverFifthRework();
  const deps = h.deps(h.store);
  deps.decisionTransport!.received = async () => source === "transcript";
  const service = new PlanGateService(deps);
  expect(await service.consider(h.session)).toBe("started");
  h.putVerdict(verdict(mailFinding, question));
  await service.tick();
  const blockId = h.store.getPlanGate(h.session.id)!.reviewIdentity!.questionBlockId!;
  await service.answerQuestions(h.session, [
    { blockId, questionId: "decision", optionIndices: [1] },
  ]);
  const delivery = h.store.getPlanGate(h.session.id)!.manualDelivery!;
  async function receive() {
    if (source === "transcript") await service.tickDeliveries();
    else expect(await service.resolveDelivery(h.session, delivery.id, "confirm")).toBe(true);
  }
  return { h, service, delivery, receive };
}

test.each(["before retirement", "after retirement and restart"] as const)(
  "a planner thread replacement allows re-review %s with the recorded decision",
  async (when) => {
    const { h, service, delivery } = await awaitingReceipt("confirm");
    let gateService = service;
    let store = h.store;
    const { runId, questionBlockId } = store.getPlanGate(h.session.id)!.reviewIdentity!;
    expect(await service.consider(h.session, { force: true })).toBe("skipped");
    expect(await service.resume(h.session)).toBe(false);
    h.store.update(h.session.id, { claudeSessionId: "replacement-thread" });
    if (when === "after retirement and restart") {
      await service.tickDeliveries();
      expect(h.store.planDecisions.forRun(runId!)?.state).toBe("superseded");
      // Reattaching the original thread cannot reactivate a retired delivery.
      h.store.update(h.session.id, { claudeSessionId: delivery.threadId });
      store = new SessionStore(h.path);
      gateService = new PlanGateService(h.deps(store));
    }

    const planner = store.get(h.session.id)!;
    expect(store.getPlanGate(planner.id)?.manualDelivery).toBeUndefined();
    expect(await gateService.resolveDelivery(planner, delivery.id, "confirm")).toBe(false);
    expect(await gateService.consider(planner, { force: true })).toBe("started");
    expect(h.prompts.at(-1)).toMatch(
      /⟦UNTRUSTED:operator answer:[^⟧]*⟧\nOption 2: Nur deaktivieren\n/,
    );
    expect(store.getPlanGate(planner.id)?.round).toBe(5);
    expect(h.steers).toHaveLength(1);
    const replay = await gateService.answerQuestions(planner, [
      { blockId: questionBlockId!, questionId: "decision", optionIndices: [1] },
    ]);
    expect(replay.status).toBe(409);
    h.putVerdict({ decision: "approve", summary: "Ready", findings: [] });
    await gateService.tick();
    expect(store.getPlanGate(planner.id)?.approved).toBe(true);
  },
);

test.each([
  ["transcript", "idle"],
  ["confirm", "done"],
] as const)(
  "a late %s receipt starts one final review when the planner is %s",
  async (source, status) => {
    const { h, service, delivery, receive } = await awaitingReceipt(source);
    h.plan("Revised plan: deactivate only.");
    h.store.update(h.session.id, { status });
    expect(await service.consider(h.store.get(h.session.id)!)).toBe("skipped");
    const reconsider = spyOn(service, "consider");
    await receive();
    await service.tickDeliveries();
    expect(await service.resolveDelivery(h.session, delivery.id, "confirm")).toBe(false);
    expect(reconsider).toHaveBeenCalledTimes(1);
    await reconsider.mock.results[0]!.value;
    expect(h.prompts).toHaveLength(3);
    expect(h.prompts.at(-1)).toContain("Revised plan: deactivate only.");
    expect(h.store.getPlanGate(h.session.id)?.round).toBe(6);
    h.putVerdict({ decision: "approve", summary: "Ready", findings: [] });
    await service.tick();
    expect(h.store.getPlanGate(h.session.id)?.approved).toBe(true);
  },
);

test.each([
  ["transcript", "running"],
  ["confirm", "blocked"],
] as const)(
  "a %s receipt while %s leaves the final review to the planner's settle edge",
  async (source, status) => {
    const { h, service, receive } = await awaitingReceipt(source);
    h.store.update(h.session.id, { status });
    h.plan("Intermediate revision: still choosing the policy.");
    const reconsider = spyOn(service, "consider");
    await receive();
    expect(reconsider).not.toHaveBeenCalled();
    expect(h.store.getPlanGate(h.session.id)).toMatchObject({ round: 6, finalRoundPending: true });
    h.plan("Final revision: deactivate only.");
    h.store.update(h.session.id, { status: "idle" });
    expect(await service.consider(h.store.get(h.session.id)!)).toBe("started-at-cap");
    expect(h.prompts).toHaveLength(3);
    expect(h.prompts.at(-1)).toContain("Final revision: deactivate only.");
  },
);

for (const [label, auto, oldFinding, current, raw] of [
  ["automatic product decision", true, mailFinding, mailFinding, question],
  ["ordinary technical defect", false, technicalFinding, technicalFinding, null],
  ["question references a resolved prior defect", false, mailFinding, technicalFinding, question],
] as const) {
  test(label + " follows the ordinary findings steer to 6/6", async () => {
    const h = fixture(auto);
    await h.deliverFifthRework(oldFinding);
    expect(await h.service.consider(h.session)).toBe("started");
    h.putVerdict(verdict(current, raw));
    await h.service.tick();
    const gate = h.store.getPlanGate(h.session.id)!;
    expect(gate).toMatchObject({
      round: 6,
      cap: 6,
      finalRoundPending: true,
      reviewIdentity: { reworkDelivered: true },
    });
    expect(gate.reviewIdentity?.questionBlockId).toBeUndefined();
    expect(h.steers).toHaveLength(2);
    expect(h.steers[1]).toContain(current);
  });
}

for (const answered of [false, true]) {
  test(
    "orphan recovery reaps the applied question exactly once after publication; answered=" +
      answered,
    async () => {
      const h = fixture();
      await h.deliverFifthRework();
      const reachedCapture = Promise.withResolvers<void>();
      class InterruptedService extends PlanGateService {
        // Suspend the old process exactly after commit/publication and before usage or finally cleanup.
        protected override async captureRunUsage(): Promise<void> {
          reachedCapture.resolve();
          await new Promise<void>(() => {});
        }
      }
      const interrupted = new InterruptedService(h.deps(h.store));
      expect(await interrupted.consider(h.session)).toBe("started");
      h.putVerdict(verdict(mailFinding, question));
      await Promise.race([
        reachedCapture.promise,
        interrupted.tick().then(() => {
          throw Error("Expected interrupted usage capture");
        }),
      ]);
      const prior = h.store.getPlanGate(h.session.id)!;
      const run = prior.reviewIdentity!.runId!;
      const block = prior.reviewIdentity!.questionBlockId!;
      expect(existsSync(join(h.worktrees.at(-1)!, PLAN_VERDICT_FILE))).toBe(true);
      expect(h.store.listReviewerSpawns().find((sp) => sp.reviewerSessionId === run)).toMatchObject(
        { planQuestionApplied: 1, completedAt: null },
      );
      if (answered) {
        expect(
          await interrupted.answerQuestions(h.session, [
            { blockId: block, questionId: "decision", optionIndices: [1] },
          ]),
        ).toMatchObject({ status: 200, body: { delivered: false } });
      }
      const before = h.store.getPlanGate(h.session.id)!;
      expect(before.round).toBe(5);
      expect(before.answeredQuestionKeys ?? []).toEqual(answered ? [block + " decision"] : []);
      const events = h.events.length;
      const reopened = new SessionStore(h.path);
      const recovered = new PlanGateService(h.deps(reopened));
      for (let i = 0; i < 2; i++) {
        await recovered.adoptOrphans();
        await recovered.tick();
      }
      expect(recovered.reviewingIds()).toEqual([]);
      expect(reopened.getPlanGate(h.session.id)).toEqual(before);
      expect(h.events).toHaveLength(events);
      expect(h.steers).toHaveLength(1);
      expect(
        reopened.listReviewerSpawns().find((sp) => sp.reviewerSessionId === run)?.completedAt,
      ).toBeGreaterThan(0);
      expect(existsSync(h.worktrees.at(-1)!)).toBe(false);
    },
  );
}

for (const legacy of [false, true]) {
  test("adopted verdict uses only the snapshotted form version; legacy=" + legacy, async () => {
    const h = fixture();
    h.plan("Plan with two retirement options");
    h.sidecar(["Archive", "Purge"]);
    expect(await h.service.consider(h.session)).toBe("started");
    const { reviewerSessionId: run, planSnapshot } = h.store.listReviewerSpawns()[0]!;
    const frozen = JSON.parse(planSnapshot!).blocks;
    expect(frozen[0].id).toMatch(/^pq1-/);
    if (legacy) {
      const db = new Database(h.path);
      try {
        db.run("UPDATE reviewer_spawns SET planSnapshot=NULL WHERE reviewerSessionId=?", [run]);
      } finally {
        db.close();
      }
    }
    h.sidecar(["Purge", "Archive"]);
    h.putVerdict({ decision: "approve", summary: "Ready", body: "Looks good", findings: [] });
    const reopened = new SessionStore(h.path);
    const recovered = new PlanGateService(h.deps(reopened));
    await recovered.adoptOrphans();
    expect(recovered.reviewingIds()).toEqual([h.session.id]);
    await recovered.tick();
    expect(reopened.getPlanGate(h.session.id)).toMatchObject({
      approved: true,
      blocks: legacy ? [] : frozen,
    });
    expect(h.events).toHaveLength(1);
  });
}

function formClient(h: ReturnType<typeof fixture>) {
  const app = makeApp(
    {
      store: h.store,
      service: {} as AppDeps["service"],
      usageLimits: {} as AppDeps["usageLimits"],
      events: new EventHub(),
      planGateCache: { snapshot: () => h.store.snapshotPlanGates() },
      planGate: {
        consider: (...args) => h.service.consider(...args),
        answerQuestions: (...args) => h.service.answerQuestions(...args),
      },
    },
    { skipAuth: true },
  );
  async function displayed() {
    const response = await app.fetch(new Request("http://x/api/plan-gates"));
    expect(response.status).toBe(200);
    const all = (await response.json()) as Record<string, PlanGate>;
    return all[h.session.id]!;
  }
  async function post(blockId: string, fields: Record<string, unknown>) {
    return await app.fetch(
      new Request("http://x/api/sessions/" + h.session.id + "/answer-plan-questions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The released Swift client posts only {answers}; it supplies no extra plan/run revision.
        body: JSON.stringify({ answers: [{ blockId, questionId: "q", ...fields }] }),
      }),
    );
  }
  async function publishReview() {
    expect(await h.service.consider(h.session, { force: true })).toBe("started");
    h.putVerdict(verdict(technicalFinding, null));
    await h.service.tick();
    return await displayed();
  }
  return { displayed, post, publishReview };
}

test("only the current Swift form answer reaches the next real reviewer prompt when delivery fails", async () => {
  const h = fixture();
  const api = formClient(h);
  h.plan("Same plan; the policy sidecar changes");
  h.sidecar(["Archive", "Purge"]);
  const a = await api.publishReview();
  h.sidecar(["Purge", "Archive"]);
  const b = await api.publishReview();
  expect(b.planHash).toBe(a.planHash);
  const aId = a.blocks![0]!.id,
    bId = b.blocks![0]!.id;
  expect(bId).not.toBe(aId);
  for (const stale of ["policy", aId]) {
    expect((await api.post(stale, { optionIndices: [0] })).status).toBe(409);
  }
  expect(h.formSteers).toHaveLength(0);
  expect((await api.displayed()).answeredQuestionKeys ?? []).toEqual([]);
  const accepted = await api.post(bId, { optionIndices: [0] });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toMatchObject({ ok: true, delivered: false });
  expect((await api.displayed()).answeredQuestionKeys).toEqual([bId + " q"]);
  expect(h.formSteers).toHaveLength(1);
  expect(await h.service.consider(h.session, { force: true })).toBe("started");
  const prompt = h.prompts.at(-1)!;
  expect(prompt).toContain("How should we retire an account?\nOption 1: Purge\nOption 2: Archive");
  expect(prompt.match(/⟦UNTRUSTED:operator answer:[^⟧]*⟧\n([^\n]*)/g)).toHaveLength(1);
  expect(prompt).toMatch(/⟦UNTRUSTED:operator answer:[^⟧]*⟧\nOption 1: Purge\n/);
  expect(prompt).not.toContain("Option 1: Archive");
});

test("HTTP multi-choice omissions and invalid indices remain absent from the prompt; explicit [] is recorded", async () => {
  const h = fixture();
  const api = formClient(h);
  h.plan("Allow several account retirement reasons");
  h.sidecar(["Archive", "Purge"], "multi");
  const first = await api.publishReview();
  const id = first.blocks![0]!.id;
  for (const fields of [{}, { optionIndices: "1" }, { optionIndices: [-1, 12] }]) {
    expect((await api.post(id, fields)).status).toBe(400);
  }
  expect(h.formSteers).toHaveLength(0);
  expect((await api.displayed()).answeredQuestionKeys ?? []).toEqual([]);
  const second = await api.publishReview();
  expect(second.blocks![0]!.id).toBe(id);
  expect(h.prompts.at(-1)).not.toContain("CLARIFIED PLANNING DECISIONS");
  const accepted = await api.post(id, { optionIndices: [] });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toMatchObject({ ok: true, delivered: false });
  expect(await h.service.consider(h.session, { force: true })).toBe("started");
  const prompt = h.prompts.at(-1)!;
  expect(prompt).toMatch(/⟦UNTRUSTED:operator answer:[^⟧]*⟧\n\(none selected\)\n/);
  expect(prompt.match(/⟦UNTRUSTED:operator answer:/g)).toHaveLength(1);
});
