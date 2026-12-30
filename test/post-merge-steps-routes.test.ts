import { expect, test } from "bun:test";
import { EventHub } from "../src/events";
import { OWED_HANDOFF_LABEL } from "../src/owed-handoff";
import { isAgentIngressRoute, makeApp, type AppDeps } from "../src/server";
import { ReplyPastedNotSubmittedError } from "../src/service";
import { SessionStore } from "../src/store";

function harness(
  reply: () => boolean | Error = () => true,
  resolveForge?: AppDeps["resolveForge"],
) {
  const store = new SessionStore(":memory:");
  const mirrored: string[] = [];
  const replies: { args: unknown[]; autopilot: boolean | null }[] = [];
  const app = makeApp({
    store,
    service: {
      operatorReply: async (...args: unknown[]) => {
        replies.push({ args, autopilot: store.get(args[0] as string)!.autopilotEnabled });
        const r = reply();
        if (r instanceof Error) throw r;
        return r;
      },
    } as any,
    events: new EventHub(),
    mirrorManualStepTick: (sessionId, stepId) => mirrored.push(`${sessionId}/${stepId}`),
    resolveForge,
    usageLimits: { limits: () => ({}) } as any,
  } as AppDeps);
  const s = store.create({
    name: "x",
    prompt: "go",
    repoPath: "/repo",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/repo/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term",
    claudeSessionId: "c",
  });
  store.setAutopilotState(s.id, { enabled: true });
  const owe = (sessionId: string) =>
    store.materializePostMergeSteps({
      sessionId,
      desig: "TASK-1",
      repoPath: "/repo",
      prNumber: 7,
      prTitle: "t",
      steps: [{ id: "ms1", text: "reset work_mem", postMerge: true, doneAt: null }],
    });
  const call = async (method: string, path: string, json?: unknown) => {
    const init = json === undefined ? { method } : { method, body: JSON.stringify(json) };
    const res = await app.fetch(new Request(`http://x/api/manual-steps/${path}`, init));
    return { status: res.status, body: (await res.json()) as any };
  };
  return { store, replies, mirrored, s, owe, call };
}

test("handoff: autopilot is off before the fenced steps go out; history keeps only the label", async () => {
  const { s, owe, call, replies } = harness();
  owe(s.id);
  expect(await call("POST", `${s.id}/handoff`)).toEqual({ status: 200, body: { ok: true } });
  expect(replies).toHaveLength(1);
  const [id, text, label, opts] = replies[0]!.args;
  expect(id).toBe(s.id);
  expect(text).toContain("reset work_mem");
  expect(text).toContain("⟦UNTRUSTED:post-merge steps:");
  expect(label).toBe(OWED_HANDOFF_LABEL);
  expect(opts).toEqual({ resume: true, awaitComposer: true });
  expect(replies[0]!.autopilot).toBe(false);
});

test("handoff: refusals", async () => {
  const { store, s, owe, call, replies } = harness();
  expect((await call("POST", `${s.id}/handoff`)).status).toBe(404);
  owe("epic");
  expect((await call("POST", "epic/handoff")).body.code).toBe("session_not_live");
  owe(s.id);
  store.archive(s.id);
  expect((await call("POST", `${s.id}/handoff`)).body.code).toBe("session_not_live");
  store.setPostMergeStepDone(s.id, "ms1", true);
  expect(await call("POST", `${s.id}/handoff`)).toMatchObject({
    status: 409,
    body: { code: "nothing_open" },
  });
  expect(replies).toHaveLength(0);
});

test("handoff: an undelivered reply is an error", async () => {
  for (const [reply, code] of [
    [() => false, "not_delivered"],
    [() => new ReplyPastedNotSubmittedError(), "reply_pasted_not_submitted"],
  ] as const) {
    const { s, owe, call } = harness(reply);
    owe(s.id);
    expect(await call("POST", `${s.id}/handoff`)).toMatchObject({ status: 409, body: { code } });
  }
});

test("prompt: readable without a session; sessionExists tells the two apart", async () => {
  const { s, owe, call } = harness();
  owe(s.id);
  owe("epic");
  expect((await call("GET", "epic/prompt")).body.prompt).toContain("reset work_mem");
  expect((await call("GET", "missing/prompt")).status).toBe(404);
  const list = (await call("GET", "outstanding")).body as any[];
  expect(Object.fromEntries(list.map((r) => [r.sessionId, r.sessionExists]))).toEqual({
    [s.id]: true,
    epic: false,
  });
  expect((await call("POST", "epic/dismiss")).body.sessionExists).toBe(false);
});

test("neither route is reachable from an agent", () => {
  expect(isAgentIngressRoute("GET", ["api", "manual-steps", "x", "prompt"])).toBe(false);
  expect(isAgentIngressRoute("POST", ["api", "manual-steps", "x", "handoff"])).toBe(false);
});

test("a tick is carried to the PR, a dismissal and an unknown record are not", async () => {
  const t = harness();
  t.owe(t.s.id);
  expect((await t.call("POST", "nope/steps/ms1", { done: true })).status).toBe(404);
  const ticked = await t.call("POST", `${t.s.id}/steps/ms1`, { done: true });
  expect(ticked.status).toBe(200);
  expect(ticked.body.clearedAt).not.toBeNull();
  await t.call("POST", `${t.s.id}/dismiss`);
  expect(t.mirrored).toEqual([`${t.s.id}/ms1`]);
});

test("prUrl: on every record response, left out without a web forge", async () => {
  const forge = { kind: "github", webUrl: "https://github.com/o/r" } as any;
  const t = harness(undefined, () => forge);
  t.owe(t.s.id);
  const url = "https://github.com/o/r/pull/7";
  expect((await t.call("GET", "outstanding")).body[0].prUrl).toBe(url);
  expect((await t.call("POST", `${t.s.id}/steps/ms1`, { done: true })).body.prUrl).toBe(url);
  expect((await t.call("POST", `${t.s.id}/dismiss`)).body.prUrl).toBe(url);

  for (const none of [null, { kind: "local", webUrl: null } as any]) {
    const l = harness(undefined, () => none);
    l.owe(l.s.id);
    expect((await l.call("GET", "outstanding")).body[0]).not.toHaveProperty("prUrl");
  }
});
