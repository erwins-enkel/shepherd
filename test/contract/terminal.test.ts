import { describe, expect, test, beforeAll, afterAll, spyOn } from "bun:test";
import { ReplyPastedNotSubmittedError } from "../../src/service";
import { RESIZE_PREFIX } from "../../src/operator-activity";
import { VIEW_PREFIX } from "../../src/operator-assistant-view";
import { PTY_GONE_CODE, PTY_SUPERSEDED_CODE, makeApp } from "../../src/server";
import { LASTING_MAX_CHARS, LASTING_MAX_ITEMS } from "../../src/lasting-constraints";
import { PTY_MACHINE_UNREACHABLE_CODE } from "../../src/remote-instances/terminal";
import {
  bearer,
  collectEvents,
  validateEvent,
  coverage,
  loadContract,
  login,
  mintToken,
  restoreAuth,
  startContractServer,
  validateResponse,
  withAuth,
  type ContractServer,
} from "./harness";
import { operationsForStream, eventsForStream } from "./stream-blocks";

let s: ContractServer;
let token: string;

beforeAll(async () => {
  await withAuth();
  s = startContractServer();
  const cookie = await login(s);
  ({ token } = await mintToken(s, cookie));
});
afterAll(() => {
  try {
    s?.stop();
  } finally {
    restoreAuth();
  }
});

const reply = (id: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${s.baseUrl}/api/sessions/${id}/reply`, {
    method: "POST",
    headers: { "content-type": "application/json", ...bearer(token), ...headers },
    body: JSON.stringify(body),
  });

describe("POST /api/sessions/{id}/reply", () => {
  test("a live session takes the text (200)", async () => {
    const create = await fetch(`${s.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token) },
      body: JSON.stringify({ repoPath: s.validRepo, baseBranch: "main", prompt: "terminal" }),
    });
    const created = (await validateResponse("POST", "/api/sessions", create)) as { id: string };
    expect(create.status).toBe(201);

    const res = await reply(created.id, { text: "keep going" });
    expect(res.status).toBe(200);
    expect(await validateResponse("POST", "/api/sessions/{id}/reply", res)).toEqual({
      ok: true,
      hold: null,
    });
  });

  test("a steer to a plan held for changes says why it still cannot execute (#4311)", async () => {
    const create = await fetch(`${s.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token) },
      body: JSON.stringify({ repoPath: s.validRepo, baseBranch: "main", prompt: "plan held" }),
    });
    const created = (await validateResponse("POST", "/api/sessions", create)) as { id: string };
    s.deps.store.setPlanPhase(created.id, "planning");
    s.deps.store.putPlanGate({
      sessionId: created.id,
      planHash: "h1",
      decision: "changes_requested",
      summary: "add tests",
      body: "body",
      findings: ["a", "b", "c"],
      round: 1,
      cap: 3,
      approved: false,
      plan: "plan",
      updatedAt: Date.now(),
    });

    const res = await reply(created.id, { text: "go ahead" });
    expect(res.status).toBe(200);
    expect(await validateResponse("POST", "/api/sessions/{id}/reply", res)).toEqual({
      ok: true,
      hold: {
        gate: "plan",
        reason: "changes_requested",
        round: 1,
        cap: 3,
        findings: 3,
        summary: "add tests",
      },
    });
  });

  test("a reply pasted without Enter has a distinct conflict code", async () => {
    const replySpy = spyOn(s.deps.service, "operatorReply").mockRejectedValueOnce(
      new ReplyPastedNotSubmittedError(),
    );
    try {
      const res = await reply("assistant", { text: "hello" });
      expect(res.status).toBe(409);
      expect(await validateResponse("POST", "/api/sessions/{id}/reply", res)).toMatchObject({
        code: "reply_pasted_not_submitted",
      });
    } finally {
      replySpy.mockRestore();
    }
  });

  test("an unknown id is a contract-shaped 404", async () => {
    const res = await reply("no-such-session", { text: "hello" });
    expect(res.status).toBe(404);
    await validateResponse("POST", "/api/sessions/{id}/reply", res);
  });

  test("resume: true on an unknown id is a contract-shaped 404", async () => {
    const res = await reply("no-such-session", { text: "hello", resume: true });
    expect(res.status).toBe(404);
    await validateResponse("POST", "/api/sessions/{id}/reply", res);
  });

  test("a body without text is a contract-shaped 400", async () => {
    const res = await reply("no-such-session", { nope: 1 });
    expect(res.status).toBe(400);
    await validateResponse("POST", "/api/sessions/{id}/reply", res);
  });

  test("a non-JSON content type is a contract-shaped 415", async () => {
    const res = await reply("no-such-session", { text: "hi" }, { "content-type": "text/plain" });
    expect(res.status).toBe(415);
    await validateResponse("POST", "/api/sessions/{id}/reply", res);
  });

  test("no credential is a contract-shaped 401", async () => {
    const res = await fetch(`${s.baseUrl}/api/sessions/x/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    expect(res.status).toBe(401);
    await validateResponse("POST", "/api/sessions/{id}/reply", res);
  });

  test("a lasting steer is stored and says so; refusals come before delivery (#4590)", async () => {
    const create = await fetch(`${s.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token) },
      body: JSON.stringify({ repoPath: s.validRepo, baseBranch: "main", prompt: "lasting" }),
    });
    const { id } = (await validateResponse("POST", "/api/sessions", create)) as { id: string };

    const ok = await reply(id, { text: "never touch src/a.ts", lasting: true });
    expect(ok.status).toBe(200);
    expect(await validateResponse("POST", "/api/sessions/{id}/reply", ok)).toMatchObject({
      ok: true,
      lasting: true,
    });

    const long = await reply(id, { text: "x".repeat(LASTING_MAX_CHARS + 1), lasting: true });
    expect(long.status).toBe(400);
    expect(await validateResponse("POST", "/api/sessions/{id}/reply", long)).toMatchObject({
      code: "lasting_too_long",
    });

    const agent = await makeApp(s.deps, { skipAuth: true }).fetch(
      new Request(`http://x/api/sessions/${id}/reply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "x", lasting: true }),
      }),
    );
    expect(agent.status).toBe(403);
    expect(await validateResponse("POST", "/api/sessions/{id}/reply", agent)).toMatchObject({
      code: "lasting_operator_only",
    });

    for (let i = 1; i < LASTING_MAX_ITEMS; i++) s.deps.store.addLastingConstraint(id, `c${i}`);
    const full = await reply(id, { text: "one more", lasting: true });
    expect(full.status).toBe(409);
    expect(await validateResponse("POST", "/api/sessions/{id}/reply", full)).toMatchObject({
      code: "lasting_full",
    });
  });

  test("the declared request schema is the one the server accepts", () => {
    const schema = loadContract().components.schemas.ReplyRequest as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, unknown>;
    };
    expect(schema.required).toEqual(["text"]);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual(["text", "resume", "lasting"]);
  });
});

describe("x-shepherd-pty documents what the native client relies on", () => {
  test("the constants still match the server", () => {
    const pty = loadContract()["x-shepherd-pty"];
    expect(pty.path).toBe("/pty/{id}");
    expect(pty.query).toEqual(["cols", "rows", "clientKind", "clientPlatform", "resume"]);
    expect(pty.resizePrefix).toBe(RESIZE_PREFIX);
    expect(pty.viewPrefix).toBe(VIEW_PREFIX);
    expect(pty.closeCodes.superseded).toBe(PTY_SUPERSEDED_CODE);
    expect(pty.closeCodes.gone).toBe(PTY_GONE_CODE);
    expect(pty.closeCodes.machineUnreachable).toBe(PTY_MACHINE_UNREACHABLE_CODE);
  });

  test("an unknown session id is refused before the upgrade", async () => {
    const res = await fetch(`${s.baseUrl}/pty/no-such-session`, { headers: bearer(token) });
    expect(res.status).toBe(404);
  });

  test("the prose names the pre-upgrade 404 and the scrollback replay", () => {
    const { description } = loadContract()["x-shepherd-pty"];
    expect(description).toContain("404");
    expect(description).toContain("scrollback");
  });
});

test("events connect receives a contract-shaped owner snapshot", async () => {
  const frames = await collectEvents(s, token, async () => {});
  const owners = frames.find((frame) => frame.event === "terminal:owners");
  expect(owners).toBeDefined();
  validateEvent(owners!.event, owners!.data);
  expect(owners!.data).toEqual({ owners: {} });
});

// This stream's own coverage gate, the counterpart to the block-aware gate in
// `openapi.test.ts`: that one deliberately skips every path inside a `# ── stream: … ──`
// block, so nothing else polices what this block declares. Stays the LAST describe here.
describe("terminal stream coverage gate", () => {
  test("every event declared in the terminal block was exercised", () => {
    expect(eventsForStream("terminal").filter((event) => !coverage().events.has(event))).toEqual(
      [],
    );
  });
  test("every operation declared in the terminal block was exercised", () => {
    const { operations } = coverage();
    expect(operationsForStream("terminal").filter((o) => !operations.has(o))).toEqual([]);
  });
});
