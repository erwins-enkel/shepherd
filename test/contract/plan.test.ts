import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PlanGateService } from "../../src/plan-gate";
import type { PlanGate } from "../../src/types";
import * as fx from "./plan-fixtures";
import {
  bearer,
  collectEvents,
  coverage,
  login,
  mintToken,
  restoreAuth,
  startContractServer,
  validateEvent,
  validateResponse,
  withAuth,
  type ContractServer,
} from "./harness";
import { eventsForStream, operationsForStream } from "./stream-blocks";
import type { PendingAsk } from "../../src/ask-user-question";
import { instanceIdentity } from "../../src/remote-instances/identity";
import { projectNativeQuestions } from "../../src/session-attention";

const OPERATIONS = operationsForStream("plan");
const EVENTS = eventsForStream("plan");
let s: ContractServer;
let token: string;

function get(path: string, auth = true): Promise<Response> {
  return fetch(`${s.baseUrl}${path}`, { headers: auth ? bearer(token) : {} });
}
function post(path: string, auth = true): Promise<Response> {
  return fetch(`${s.baseUrl}${path}`, { method: "POST", headers: auth ? bearer(token) : {} });
}
function postJson(path: string, body: unknown, auth = true): Promise<Response> {
  return fetch(`${s.baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth ? bearer(token) : {}) },
    body: JSON.stringify(body),
  });
}
async function createSession(prompt: string): Promise<string> {
  const res = await postJson("/api/sessions", {
    repoPath: s.validRepo,
    baseBranch: "main",
    prompt,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}
beforeAll(async () => {
  await withAuth();
  s = startContractServer();
  ({ token } = await mintToken(s, await login(s), "plan contract test"));
});
afterAll(() => {
  try {
    s?.stop();
  } finally {
    restoreAuth();
  }
});

describe("plan gates", () => {
  test("the map and the in-flight list answer, and both 401", async () => {
    const id = await createSession("plan me");
    s.stubs.planGateCache.rows[id] = { ...fx.gate, sessionId: id };
    s.stubs.planGateCache.inflight = [{ ...fx.inflight, id }];
    try {
      const map = await get("/api/plan-gates");
      expect(map.status).toBe(200);
      const body = (await validateResponse("GET", "/api/plan-gates", map)) as Record<string, any>;
      expect(body[id].approved).toBe(true);
      // The gate preserves all six fixture block types through the real snapshot route.
      expect(body[id].blocks.map((b: { type: string }) => b.type)).toEqual([
        "rich-text",
        "callout",
        "file-tree",
        "checklist",
        "question-form",
        "table",
      ]);
      expect(body[id].answeredQuestionKeys).toEqual(["b5 q1"]);

      const flight = await get("/api/plan-gates/inflight");
      expect(flight.status).toBe(200);
      const rows = (await validateResponse("GET", "/api/plan-gates/inflight", flight)) as any[];
      expect(rows[0].effort).toBe("high");
    } finally {
      delete s.stubs.planGateCache.rows[id];
      s.stubs.planGateCache.inflight = [];
    }
    for (const path of ["/api/plan-gates", "/api/plan-gates/inflight"]) {
      const anon = await get(path, false);
      expect(anon.status).toBe(401);
      await validateResponse("GET", path, anon);
    }
  });
});

describe("go", () => {
  test("409 for an unreleasable gate AND for an unknown id — there is no 404", async () => {
    const id = await createSession("not approved");
    const refused = await post(`/api/sessions/${id}/go`);
    expect(refused.status).toBe(409);
    const body = (await validateResponse("POST", "/api/sessions/{id}/go", refused)) as {
      error: string;
    };
    expect(body.error).toBe("plan not approved or not in planning phase");

    // The same 409, not a 404: releasePlanGate answers false for a missing session
    // (src/server.ts:2905-2911). Declaring a 404 here would be a status the server never sends.
    const unknown = await post("/api/sessions/nope/go");
    expect(unknown.status).toBe(409);
    await validateResponse("POST", "/api/sessions/{id}/go", unknown);

    const anon = await post(`/api/sessions/${id}/go`, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/sessions/{id}/go", anon);
  });
});

describe("answer ask (#3165)", () => {
  test("400, 404, 409 without an open dialog, 401, then 200 with the verification result", async () => {
    const id = await createSession("ask me");
    const path = "/api/sessions/{id}/answer-ask";
    const answers = [{ blockId: "toolu_1", questionId: "0", optionIndices: [0] }];

    const bad = await postJson(`/api/sessions/${id}/answer-ask`, { answers: [] });
    expect(bad.status).toBe(400);
    await validateResponse("POST", path, bad);

    const unknown = await postJson("/api/sessions/nope/answer-ask", { toolUseId: "t", answers });
    expect(unknown.status).toBe(404);
    await validateResponse("POST", path, unknown);

    const closed = await postJson(`/api/sessions/${id}/answer-ask`, {
      toolUseId: "toolu_1",
      answers,
    });
    expect(closed.status).toBe(409);
    expect(await validateResponse("POST", path, closed)).toMatchObject({
      error: "ask_not_open",
      code: "ask_not_open",
    });

    const anon = await postJson(
      `/api/sessions/${id}/answer-ask`,
      { toolUseId: "t", answers },
      false,
    );
    expect(anon.status).toBe(401);
    await validateResponse("POST", path, anon);

    s.stubs.askAnswers.outcome = { ok: true, result: "verified" };
    try {
      const ok = await postJson(`/api/sessions/${id}/answer-ask`, {
        toolUseId: "toolu_1",
        answers,
        requestId: "ab12cd34",
      });
      expect(ok.status).toBe(200);
      expect(await validateResponse("POST", path, ok)).toEqual({ result: "verified" });
    } finally {
      s.stubs.askAnswers.outcome = null;
    }
  });
});

describe("answer prompt (#4782)", () => {
  test("400, 404, 409 without an open prompt, 401, then 200 with the result", async () => {
    const id = await createSession("prompt me");
    const path = "/api/sessions/{id}/answer-prompt";
    const url = `/api/sessions/${id}/answer-prompt`;
    const body = { promptId: "p1", optionIndex: 0 };
    for (const [res, status] of [
      [await postJson(url, { promptId: "p1" }), 400],
      [await postJson("/api/sessions/nope/answer-prompt", body), 404],
      [await postJson(url, body, false), 401],
    ] as const) {
      expect(res.status).toBe(status);
      await validateResponse("POST", path, res);
    }
    const closed = await postJson(url, body);
    expect(closed.status).toBe(409);
    expect(await validateResponse("POST", path, closed)).toMatchObject({ code: "prompt_not_open" });

    s.stubs.promptAnswers.outcome = { ok: true, result: "answered" };
    try {
      const ok = await postJson(url, body);
      expect(ok.status).toBe(200);
      expect(await validateResponse("POST", path, ok)).toEqual({ result: "answered" });
    } finally {
      s.stubs.promptAnswers.outcome = null;
    }
  });
});

describe("keyed question answers (#4352)", () => {
  test("POST 400/401/404/409/200 and GET 200/401/404 for a bound single-select answer", async () => {
    const id = await createSession("answer one question");
    const post = "/api/sessions/{id}/question-answers";
    const read = "/api/sessions/{id}/question-answers/{key}";
    const ask: PendingAsk = {
      toolUseId: "toolu_qa",
      questions: [
        {
          question: "Which smoke test?",
          header: "Smoke",
          multiSelect: false,
          options: [
            { label: "Unit", description: "" },
            { label: "E2E", description: "" },
          ],
        },
      ],
    };
    const [q] = projectNativeQuestions(instanceIdentity(s.deps.store).instanceId, id, "claude", [
      ask,
    ]);
    const body = {
      key: "contract-qa-1",
      decisionRef: q!.decisionRef,
      revision: q!.revision!,
      optionIndex: 1,
    };
    const previousPoller = s.deps.poller;
    s.deps.poller = { currentNativeAsks: () => ({ provider: "claude", asks: [ask] }) } as never;
    s.stubs.askAnswers.outcome = { ok: true, result: "verified" };
    try {
      const bad = await postJson(`/api/sessions/${id}/question-answers`, { key: "x" });
      expect(bad.status).toBe(400);
      await validateResponse("POST", post, bad);

      const anon = await postJson(`/api/sessions/${id}/question-answers`, body, false);
      expect(anon.status).toBe(401);
      await validateResponse("POST", post, anon);

      const unknown = await postJson("/api/sessions/nope/question-answers", body);
      expect(unknown.status).toBe(404);
      await validateResponse("POST", post, unknown);

      const ok = await postJson(`/api/sessions/${id}/question-answers`, body);
      expect(ok.status).toBe(200);
      const receipt = await validateResponse("POST", post, ok);
      expect(receipt).toMatchObject({ key: body.key, sessionId: id, state: "verified" });

      const conflict = await postJson(`/api/sessions/${id}/question-answers`, {
        ...body,
        optionIndex: 0,
      });
      expect(conflict.status).toBe(409);
      expect(await validateResponse("POST", post, conflict)).toMatchObject({
        code: "answer_key_conflict",
      });

      const got = await get(`/api/sessions/${id}/question-answers/${body.key}`);
      expect(got.status).toBe(200);
      expect(await validateResponse("GET", read, got)).toEqual(receipt);

      const missing = await get(`/api/sessions/${id}/question-answers/never-sent`);
      expect(missing.status).toBe(404);
      await validateResponse("GET", read, missing);

      const anonRead = await get(`/api/sessions/${id}/question-answers/${body.key}`, false);
      expect(anonRead.status).toBe(401);
      await validateResponse("GET", read, anonRead);
    } finally {
      s.stubs.askAnswers.outcome = null;
      delete s.deps.poller;
      if (previousPoller) s.deps.poller = previousPoller;
    }
  });
});

describe("answer plan questions", () => {
  let previousCache: ContractServer["deps"]["planGateCache"];
  let previousGate: ContractServer["deps"]["planGate"];
  beforeAll(() => {
    previousCache = s.deps.planGateCache;
    previousGate = s.deps.planGate;
    const unexpected = () => {
      throw new Error("plan question must not start a reviewer or planner");
    };
    const gate = new PlanGateService({
      store: s.deps.store,
      herdr: { start: unexpected, listAsync: async () => [], stop: unexpected },
      worktree: { createDetached: unexpected, remove: unexpected, gitCommonDir: unexpected },
      paneAlive: async () => true,
      reply: async () => false,
      resume: unexpected,
      release: unexpected,
      regate: unexpected,
      onChange: () => {},
    });
    s.deps.planGateCache = { snapshot: () => gate.snapshot() };
    s.deps.planGate = {
      consider: (session, opts) => gate.consider(session, opts),
      answerQuestions: (session, answers) => gate.answerQuestions(session, answers),
    };
  });
  afterAll(() => {
    s.deps.planGateCache = previousCache;
    s.deps.planGate = previousGate;
  });
  test("walks the whole guard ladder: 400, 404, 409, 409, 400, then 200", async () => {
    const id = await createSession("answer me");

    const badBody = await postJson(`/api/sessions/${id}/answer-plan-questions`, { answers: "no" });
    expect(badBody.status).toBe(400);
    await validateResponse("POST", "/api/sessions/{id}/answer-plan-questions", badBody);

    const unknown = await postJson("/api/sessions/nope/answer-plan-questions", { answers: [] });
    expect(unknown.status).toBe(404);
    await validateResponse("POST", "/api/sessions/{id}/answer-plan-questions", unknown);

    // planPhase is null on a fresh stub session, so this is the "not in planning phase" 409.
    const notPlanning = await postJson(`/api/sessions/${id}/answer-plan-questions`, {
      answers: [],
    });
    expect(notPlanning.status).toBe(409);
    const phase = (await validateResponse(
      "POST",
      "/api/sessions/{id}/answer-plan-questions",
      notPlanning,
    )) as { error: string };
    expect(phase.error).toBe("not in planning phase");

    s.deps.store.update(id, { planPhase: "planning" });
    const noQuestions = await postJson(`/api/sessions/${id}/answer-plan-questions`, {
      answers: [],
    });
    expect(noQuestions.status).toBe(409);
    const none = (await validateResponse(
      "POST",
      "/api/sessions/{id}/answer-plan-questions",
      noQuestions,
    )) as { error: string };
    expect(none.error).toBe("no plan questions");

    const repo = s.deps.store.getRepoConfig(s.validRepo);
    s.deps.store.setRepoConfig(s.validRepo, { ...repo, buildQueueEnabled: true });
    s.deps.store.replaceBuildQueue(id, [{ title: "Implement" }]);
    // The operator opened this unversioned snapshot before the server update.
    s.deps.store.putPlanGate({ ...fx.gate, sessionId: id, answeredQuestionKeys: [] });
    const answerPath = `/api/sessions/${id}/answer-plan-questions`;
    const stale = await postJson(answerPath, {
      answers: [{ blockId: "b5", questionId: "q1", optionIndices: [0] }],
    });
    expect(stale.status).toBe(409);
    await validateResponse("POST", "/api/sessions/{id}/answer-plan-questions", stale);
    expect(s.deps.store.getPlanGate(id)?.answeredQuestionKeys ?? []).toEqual([]);
    const reopened = (await (await get("/api/plan-gates")).json()) as Record<string, PlanGate>;
    const blockId = reopened[id]?.blocks?.find((block) => block.type === "question-form")?.id;
    expect(blockId).toMatch(/^pq1-[a-f0-9]{60}$/);
    // Installed clients echo the displayed ID in the existing {answers} payload.
    const unresolvable = await postJson(`/api/sessions/${id}/answer-plan-questions`, {
      answers: [{ blockId, questionId: "q1", optionIndices: [99] }],
    });
    // An out-of-range single index is DROPPED by resolvePlanAnswers, leaving nothing resolved.
    expect(unresolvable.status).toBe(400);
    await validateResponse("POST", "/api/sessions/{id}/answer-plan-questions", unresolvable);

    const ok = await postJson(`/api/sessions/${id}/answer-plan-questions`, {
      answers: [
        { blockId, questionId: "q1", optionIndices: [0] },
        { blockId, questionId: "q2", optionIndices: [] },
        { blockId, questionId: "q3", text: "60 seconds" },
      ],
    });
    expect(ok.status).toBe(200);
    const result = (await validateResponse(
      "POST",
      "/api/sessions/{id}/answer-plan-questions",
      ok,
    )) as { ok: boolean; delivered: boolean };
    expect(result.ok).toBe(true);
    expect(typeof result.delivered).toBe("boolean");
    // An EMPTY multi selection is a real answer ("none of these"), so its key is recorded.
    const merged = s.deps.store.getPlanGate(id);
    expect(merged?.answeredQuestionKeys).toContain(`${blockId} q2`);
    expect(s.deps.store.get(id)?.planPhase).toBe("planning");
    const queue = await (await get(`/api/sessions/${id}/queue`)).json();
    expect(queue.approved).toBe(false);
    s.deps.store.setRepoConfig(s.validRepo, repo);
  });
});

describe("uncertain plan delivery", () => {
  test.each(["confirm", "retry"] as const)(
    "%s validates the delivery ID and status",
    async (action) => {
      const id = await createSession("review the uncertain delivery");
      const previous = s.deps.planGate;
      const seen: string[] = [];
      s.deps.planGate = {
        consider: async () => "skipped",
        resolveDelivery: async (target, deliveryId, decision) => {
          seen.push(decision);
          return target.id === id && deliveryId === "current";
        },
      };
      const template = `/api/sessions/{id}/plan-delivery/${action}`;
      const path = template.replace("{id}", id);
      try {
        for (const [url, body, auth, status] of [
          [path, { id: "current" }, false, 401],
          [path, {}, true, 400],
          [template.replace("{id}", "missing"), { id: "current" }, true, 404],
          [path, { id: "superseded" }, true, 409],
          [path, { id: "current" }, true, 200],
        ] as const) {
          const response = await postJson(url, body, auth);
          expect(response.status).toBe(status);
          await validateResponse("POST", template, response);
        }
        expect(seen).toEqual([action, action]);
      } finally {
        s.deps.planGate = previous;
      }
    },
  );
});

describe("review-plan and quota", () => {
  test("all three answer 202 with a status, and 404 on an unknown id", async () => {
    const id = await createSession("review my plan");
    for (const path of ["review-plan", "quota/resume", "quota/dismiss"]) {
      const ok = await post(`/api/sessions/${id}/${path}`);
      expect(ok.status).toBe(202);
      const template = `/api/sessions/{id}/${path}`;
      const body = (await validateResponse("POST", template, ok)) as {
        ok: boolean;
        status: string;
      };
      expect(body.ok).toBe(true);
      expect(typeof body.status).toBe("string");

      const unknown = await post(`/api/sessions/nope/${path}`);
      expect(unknown.status).toBe(404);
      await validateResponse("POST", template, unknown);

      const anon = await post(`/api/sessions/${id}/${path}`, false);
      expect(anon.status).toBe(401);
      await validateResponse("POST", template, anon);
    }
  });
});

describe("plan action status coverage", () => {
  test("go releases an approved planning session with a live conversation", async () => {
    const id = await createSession("approved plan");
    s.deps.store.update(id, { planPhase: "planning", claudeSessionId: "claude-plan-fixture" });
    s.deps.store.putPlanGate({ ...fx.gate, sessionId: id });
    const ok = await post(`/api/sessions/${id}/go`);
    expect(ok.status).toBe(200);
    expect(await validateResponse("POST", "/api/sessions/{id}/go", ok)).toEqual({ ok: true });
    expect(s.deps.store.get(id)?.planPhase).toBe("executing");
  });

  test("answer-plan-questions requires authentication", async () => {
    const anon = await postJson("/api/sessions/nope/answer-plan-questions", { answers: [] }, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/sessions/{id}/answer-plan-questions", anon);
  });

  test("critic quota resume distinguishes a missing forge from a failed forge lookup", async () => {
    const id = await createSession("critic stalled");
    s.deps.store.update(id, { status: "done" });
    s.deps.store.putReview({
      sessionId: id,
      headSha: "abc",
      patchId: "p1",
      decision: "changes_requested",
      summary: "fix it",
      body: "body",
      findings: ["finding 1"],
      addressRound: 3,
      addressCap: 3,
      streakReviews: 1,
      reviewedPatchIds: [],
      errorRound: 0,
      finalRoundPending: false,
      finalRoundTimeoutMs: 60000,
      seenNoteIds: [],
      updatedAt: 0,
    });
    const saved = s.stubs.resolveForge.forge;
    try {
      s.stubs.resolveForge.forge = null;
      const absent = await post(`/api/sessions/${id}/quota/resume`);
      expect(absent.status).toBe(404);
      expect(await validateResponse("POST", "/api/sessions/{id}/quota/resume", absent)).toEqual({
        error: "no forge for this repo",
      });
      s.stubs.resolveForge.forge = {
        kind: "gitea",
        prStatus: async () => {
          throw new Error("forge boom");
        },
      };
      const failed = await post(`/api/sessions/${id}/quota/resume`);
      expect(failed.status).toBe(502);
      expect(await validateResponse("POST", "/api/sessions/{id}/quota/resume", failed)).toEqual({
        error: "forge boom",
      });
    } finally {
      s.stubs.resolveForge.forge = saved;
    }
  });
});

describe("plan events", () => {
  test("validates both gate frame shapes, both reviewing edges and reviewer activity", async () => {
    const id = await createSession("plan events");
    const payloads = [
      { event: "session:plangate", data: { id, gate: { ...fx.gate, sessionId: id } } },
      { event: "session:plangate", data: { id, planPhase: "executing" } },
      {
        event: "session:plangate-reviewing",
        data: {
          id,
          reviewing: true,
          env: { provider: "claude", model: "claude-opus-5", effort: "high" },
        },
      },
      { event: "session:plangate-reviewing", data: { id, reviewing: false } },
      { event: "session:plangate-activity", data: { id, summary: "Reading the plan" } },
    ];
    const frames = await collectEvents(s, token, async () => {
      for (const frame of payloads) s.deps.events.emit(frame.event, frame.data);
    });
    // Assert receipt independently of the contract: an empty event block must fail RED too.
    expect(frames.filter((frame) => frame.event.startsWith("session:plangate"))).toEqual(payloads);
    for (const frame of payloads) validateEvent(frame.event, frame.data);
  });
});

describe("plan edits (#3514)", () => {
  const PLAN = "# Plan\n\n## Approach\nUse a new table.\n";
  const EDITED = "# Plan\n\n## Approach\nReuse the column.\n";
  const replace = {
    id: "e1",
    kind: "replace",
    section: "Approach",
    before: "Use a new table.",
    after: "Reuse the column.",
    reason: "Less migration risk",
  };
  /** A planning session whose worktree really holds a plan (the stub worktree is a bare path). */
  function planningSession(name: string): string {
    const wt = join(s.validRepo, "..", `wt-${name}`);
    mkdirSync(wt);
    writeFileSync(join(wt, ".shepherd-plan.md"), PLAN);
    const row = s.deps.store.create({
      name,
      prompt: "plan me",
      repoPath: s.validRepo,
      baseBranch: "main",
      branch: `shepherd/${name}`,
      worktreePath: wt,
      isolated: true,
      herdrSession: "default",
      herdrAgentId: `term_${name}`,
      claudeSessionId: `claude-${name}`,
      planPhase: "planning",
    });
    s.deps.store.update(row.id, { status: "idle" });
    return row.id;
  }

  test("GET plan: 200, 404 (unknown and no_plan), 401", async () => {
    const id = planningSession("read");
    const ok = await get(`/api/sessions/${id}/plan`);
    expect(ok.status).toBe(200);
    const snap = (await validateResponse("GET", "/api/sessions/{id}/plan", ok)) as {
      plan: string;
      revision: number | null;
    };
    expect(snap).toMatchObject({ plan: PLAN, revision: null });

    const unknown = await get("/api/sessions/nope/plan");
    expect(unknown.status).toBe(404);
    await validateResponse("GET", "/api/sessions/{id}/plan", unknown);
    const noPlan = await get(`/api/sessions/${await createSession("no plan")}/plan`);
    expect(noPlan.status).toBe(404);
    expect(
      ((await validateResponse("GET", "/api/sessions/{id}/plan", noPlan)) as { code: string }).code,
    ).toBe("no_plan");

    const anon = await get(`/api/sessions/${id}/plan`, false);
    expect(anon.status).toBe(401);
    await validateResponse("GET", "/api/sessions/{id}/plan", anon);
  });

  test("GET plan/revisions: 200 (empty, then with an edit), 404, 401", async () => {
    const path = "/api/sessions/{id}/plan/revisions";
    const id = planningSession("provenance");
    const at = `/api/sessions/${id}/plan/revisions`;
    const empty = await get(at);
    expect(empty.status).toBe(200);
    expect(await validateResponse("GET", path, empty)).toEqual({
      revisions: [],
      operatorEdits: [],
    });

    const snap = (await (await get(`/api/sessions/${id}/plan`)).json()) as { planHash: string };
    const body = { baseHash: snap.planHash, plan: EDITED, edits: [replace] };
    expect((await postJson(`/api/sessions/${id}/plan-edits`, body)).status).toBe(200);
    const ok = await get(at);
    expect(ok.status).toBe(200);
    const out = (await validateResponse("GET", path, ok)) as {
      revisions: { revision: number; author: string }[];
      operatorEdits: { id: string; revision: number; inPlan: boolean }[];
    };
    expect(out.revisions.map((r) => [r.revision, r.author])).toEqual([
      [1, "agent"],
      [2, "operator"],
    ]);
    expect(out.operatorEdits).toMatchObject([{ id: "e1", revision: 2, inPlan: true }]);

    const unknown = await get("/api/sessions/nope/plan/revisions");
    expect(unknown.status).toBe(404);
    await validateResponse("GET", path, unknown);
    const anon = await get(at, false);
    expect(anon.status).toBe(401);
    await validateResponse("GET", path, anon);
  });

  test("POST plan-edits mode go: 409 not_releasable, then a released gate", async () => {
    const path = "/api/sessions/{id}/plan-edits";
    const id = planningSession("go");
    const at = `/api/sessions/${id}/plan-edits`;
    const snap = (await (await get(`/api/sessions/${id}/plan`)).json()) as { planHash: string };
    const body = { baseHash: snap.planHash, plan: EDITED, edits: [replace], mode: "go" };

    const refused = await postJson(at, body);
    expect(refused.status).toBe(409);
    expect(((await validateResponse("POST", path, refused)) as { code: string }).code).toBe(
      "not_releasable",
    );

    s.deps.store.putPlanGate({
      ...fx.gate,
      sessionId: id,
      approved: true,
      plan: PLAN.trim(),
      planHash: snap.planHash,
    });
    const ok = await postJson(at, body);
    expect(ok.status).toBe(200);
    await validateResponse("POST", path, ok);
    const gate = s.deps.store.getPlanGate(id);
    expect(gate?.operatorRelease?.revision).toBe(2);
    s.stubs.planGateCache.rows[id] = gate;
    const map = await get("/api/plan-gates");
    const gates = (await validateResponse("GET", "/api/plan-gates", map)) as Record<string, any>;
    expect(gates[id].operatorRelease.revision).toBe(2);
  });

  test("POST plan-edits walks 415, 400, 404, 409 (three codes), 401, then 200", async () => {
    const path = "/api/sessions/{id}/plan-edits";
    const id = planningSession("edit");
    const snap = (await (await get(`/api/sessions/${id}/plan`)).json()) as { planHash: string };
    const body = { baseHash: snap.planHash, plan: EDITED, edits: [replace] };
    const at = (sid: string) => `/api/sessions/${sid}/plan-edits`;

    const notJson = await fetch(`${s.baseUrl}${at(id)}`, {
      method: "POST",
      headers: { "content-type": "text/plain", ...bearer(token) },
      body: JSON.stringify(body),
    });
    expect(notJson.status).toBe(415);
    await validateResponse("POST", path, notJson);

    const bad = await postJson(at(id), { ...body, edits: [] });
    expect(bad.status).toBe(400);
    await validateResponse("POST", path, bad);
    const mismatch = await postJson(at(id), { ...body, edits: [{ ...replace, before: "Nope." }] });
    expect(mismatch.status).toBe(400);
    expect(((await validateResponse("POST", path, mismatch)) as { editId: string }).editId).toBe(
      "e1",
    );

    const unknown = await postJson(at("nope"), body);
    expect(unknown.status).toBe(404);
    await validateResponse("POST", path, unknown);

    const conflict = async (sid: string, b: unknown, code: string) => {
      const res = await postJson(at(sid), b);
      expect(res.status).toBe(409);
      const out = (await validateResponse("POST", path, res)) as Record<string, unknown>;
      expect(out.code).toBe(code);
      return out;
    };
    await conflict(await createSession("not gated"), body, "not_editable");
    s.deps.store.update(id, { status: "running" });
    await conflict(id, body, "planner_busy");
    s.deps.store.update(id, { status: "idle" });
    const changed = await conflict(id, { ...body, baseHash: "stale" }, "plan_changed");
    expect(changed).toMatchObject({ plan: PLAN, planHash: snap.planHash, revision: null });

    const anon = await postJson(at(id), body, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", path, anon);

    const ok = await postJson(at(id), body);
    expect(ok.status).toBe(200);
    const result = (await validateResponse("POST", path, ok)) as {
      ok: boolean;
      delivered: boolean;
      revision: number;
    };
    expect(result).toMatchObject({ ok: true, revision: 2 });
    expect(typeof result.delivered).toBe("boolean");
  });
});

describe("plan read-side schema regressions", () => {
  test.each([
    { type: "question-form", id: "bad-questions", questions: "not an array" },
    { type: "question-form", id: "bad-question", questions: [{ id: "q1" }] },
    { type: "file-tree", id: "bad-path", entries: [{ path: 42, change: "added" }] },
    { type: "rich-text" },
  ])("rejects malformed known block: %j", async (block) => {
    await expect(
      validateResponse(
        "GET",
        "/api/plan-gates",
        Response.json({
          [fx.gate.sessionId]: { ...fx.gate, blocks: [block] },
        }),
      ),
    ).rejects.toThrow();
  });

  test("preserves a genuinely unknown block with markdown", async () => {
    const body = {
      [fx.gate.sessionId]: {
        ...fx.gate,
        blocks: [{ type: "future-chart", markdown: "Fallback chart" }],
      },
    };
    expect(await validateResponse("GET", "/api/plan-gates", Response.json(body))).toEqual(body);
  });

  test("accepts an unknown wireframe surface", async () => {
    const body = {
      [fx.gate.sessionId]: {
        ...fx.gate,
        blocks: [{ type: "wireframe", id: "future", surface: "spatial", html: "<p>Plan</p>" }],
      },
    };
    expect(await validateResponse("GET", "/api/plan-gates", Response.json(body))).toEqual(body);
  });

  test("accepts an unknown plan phase in an event", () => {
    expect(() =>
      validateEvent("session:plangate", {
        id: "future-session",
        planPhase: "verifying",
      }),
    ).not.toThrow();
  });
});

// Stays LAST: every declared status/event must be driven by this file.
describe("plan coverage gate", () => {
  test("every plan operation and event was exercised", () => {
    const { operations, events } = coverage();
    expect(OPERATIONS.filter((operation) => !operations.has(operation))).toEqual([]);
    expect(EVENTS.filter((event) => !events.has(event))).toEqual([]);
  });
});
