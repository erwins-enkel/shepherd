import { recapSummary } from "../../src/recap-core";
import { PostgresError } from "../../src/postgres";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fx from "./actions-fixtures";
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

/** This block's own coverage gate, so the stream proves its surface whichever file Bun runs
 *  first; the gate in openapi.test.ts covers the core block and subtracts this one.
 *
 *  Derived from the contract, never hand-kept. A literal list drifts silently in one direction
 *  only — a status declared in `paths:` but forgotten here is declared-but-unexercised, and
 *  nothing anywhere catches it, which is the exact hole the per-stream split exists to close.
 *  `operationsForStream` reads the same marked block this task writes, so the gate fails the
 *  moment the two disagree. */
const OPERATIONS = operationsForStream("actions");
const EVENTS = eventsForStream("actions");

let s: ContractServer;
let token: string;
let cookie: string;

/** JSON POST with the bearer. Every route in this block takes a JSON body or none; the ones
 *  that gate on the content-type (reply/rename/amendments/ready) get one unconditionally. */
async function post(path: string, body?: unknown, auth = true): Promise<Response> {
  return fetch(`${s.baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(auth ? bearer(token) : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
}

async function createSession(prompt: string): Promise<string> {
  const res = await fetch(`${s.baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...bearer(token) },
    body: JSON.stringify({ repoPath: s.validRepo, baseBranch: "main", prompt }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

beforeAll(async () => {
  await withAuth();
  s = startContractServer();
  cookie = await login(s);
  ({ token } = await mintToken(s, cookie, "actions contract test"));
});
afterAll(() => {
  try {
    s?.stop();
  } finally {
    restoreAuth();
  }
});

test("Codex speed session contract validates local options and writes", async () => {
  const id = await createSession("Codex speed options");
  const template = "/api/sessions/{id}/codex-speed";
  const path = template.replace("{id}", id);
  const request = async (
    method: "GET" | "PUT",
    status: number,
    headers: Record<string, string>,
    body?: { speed: string },
  ) => {
    const res = await fetch(s.baseUrl + path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    expect(res.status).toBe(status);
    return validateResponse(method, template, res);
  };
  const { token: reader } = await mintToken(s, cookie, "Codex speed reader", "read");
  for (const method of ["GET", "PUT"] as const) {
    await request(method, 401, {});
    await request(method, 403, bearer(reader));
    await request(method, 404, bearer(token));
  }
  s.deps.store.update(id, { agentProvider: "codex" });
  const original = s.deps.service.codexStandardAvailable;
  s.deps.service.codexStandardAvailable = () => true;
  try {
    expect(await request("GET", 200, bearer(token))).toMatchObject({
      fastUnavailable: "unknown",
      standardAvailable: true,
    });
    await request("PUT", 400, bearer(token), { speed: "invalid" });
    await request("PUT", 409, bearer(token), { speed: "fast" });
    expect(await request("PUT", 200, bearer(token), { speed: "standard" })).toMatchObject({
      codexSpeed: "standard",
    });
  } finally {
    s.deps.service.codexStandardAvailable = original;
  }
});

describe("resume", () => {
  test("adopts a session that has a conversation, refuses one that has none", async () => {
    const id = await createSession("resume me");
    // resumeTarget() needs hasConversation(): a claude session id. The stub spawns a pane but
    // never records one, so this is the one piece of state the route cannot reach on its own.
    s.deps.store.update(id, { claudeSessionId: "claude-fixture" });
    const ok = await post(`/api/sessions/${id}/resume`, { force: false });
    expect(ok.status).toBe(200);
    const body = (await validateResponse("POST", "/api/sessions/{id}/resume", ok)) as {
      id: string;
    };
    expect(body.id).toBe(id);

    const gone = await post("/api/sessions/nope/resume", {});
    expect(gone.status).toBe(409);
    await validateResponse("POST", "/api/sessions/{id}/resume", gone);

    const anon = await post(`/api/sessions/${id}/resume`, {}, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/sessions/{id}/resume", anon);
  });
});

describe("rename", () => {
  // The stub session is isolated with a branch and no prCache, so resolveRenameBranch always
  // says "move the branch" — and test/contract/deps.ts's worktree stub has no renameBranch, whose
  // TypeError the handler would map to 409. Supply the one missing method for this file's server
  // (torn down in afterAll) so the happy path is the server's, not a swallowed throw.
  beforeAll(() => {
    s.stubs.worktree.renameBranch = () => {};
  });

  test("renames, rejects an empty name and an unknown id", async () => {
    const id = await createSession("rename me");
    const ok = await post(`/api/sessions/${id}/rename`, { name: "fresh name" });
    expect(ok.status).toBe(200);
    const body = (await validateResponse("POST", "/api/sessions/{id}/rename", ok)) as {
      session: { name: string };
      branchRenamed: boolean;
    };
    expect(body.session.name).toBe("fresh-name");
    expect(body.branchRenamed).toBe(true);

    const bad = await post(`/api/sessions/${id}/rename`, { name: "   " });
    expect(bad.status).toBe(400);
    await validateResponse("POST", "/api/sessions/{id}/rename", bad);

    const gone = await post("/api/sessions/nope/rename", { name: "x" });
    expect(gone.status).toBe(404);
    await validateResponse("POST", "/api/sessions/{id}/rename", gone);

    const anon = await post(`/api/sessions/${id}/rename`, { name: "x" }, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/sessions/{id}/rename", anon);
  });

  // 409 name_taken is the pre-check in handleSessionRename: a branch-moving rename whose target
  // `shepherd/<slug>` already exists. test/contract/deps.ts hardcodes worktree.branchExists to
  // false (nothing is ever taken), so the stub is swapped for the one request that must collide.
  test("refuses a rename onto a branch name that is already taken", async () => {
    const id = await createSession("collide me");
    const saved = s.stubs.worktree.branchExists;
    s.stubs.worktree.branchExists = () => true;
    try {
      const taken = await post(`/api/sessions/${id}/rename`, { name: "already taken" });
      expect(taken.status).toBe(409);
      await validateResponse("POST", "/api/sessions/{id}/rename", taken);
    } finally {
      s.stubs.worktree.branchExists = saved;
    }
  });
});

describe("lasting constraints (#4590)", () => {
  const get = (path: string, auth = true) =>
    fetch(`${s.baseUrl}${path}`, { headers: auth ? bearer(token) : {} });
  const del = (path: string, auth = true) =>
    fetch(`${s.baseUrl}${path}`, { method: "DELETE", headers: auth ? bearer(token) : {} });
  const LIST = "/api/sessions/{id}/lasting-constraints";
  const ONE = "/api/sessions/{id}/lasting-constraints/{constraintId}";

  test("lists a session's lasting steers and removes one", async () => {
    const id = await createSession("lasting");
    const c = s.deps.store.addLastingConstraint(id, "never touch src/a.ts")!;
    const list = await get(`/api/sessions/${id}/lasting-constraints`);
    expect(list.status).toBe(200);
    expect(await validateResponse("GET", LIST, list)).toEqual({ constraints: [c] });

    const gone = await get("/api/sessions/nope/lasting-constraints");
    expect(gone.status).toBe(404);
    await validateResponse("GET", LIST, gone);
    const anon = await get(`/api/sessions/${id}/lasting-constraints`, false);
    expect(anon.status).toBe(401);
    await validateResponse("GET", LIST, anon);

    const anonDel = await del(`/api/sessions/${id}/lasting-constraints/${c.id}`, false);
    expect(anonDel.status).toBe(401);
    await validateResponse("DELETE", ONE, anonDel);
    const removed = await del(`/api/sessions/${id}/lasting-constraints/${c.id}`);
    expect(removed.status).toBe(200);
    await validateResponse("DELETE", ONE, removed);
    const again = await del(`/api/sessions/${id}/lasting-constraints/${c.id}`);
    expect(again.status).toBe(404);
    await validateResponse("DELETE", ONE, again);
  });
});

describe("amendments", () => {
  test("records an amendment, rejects an empty one and an unknown id", async () => {
    const id = await createSession("amend me");
    const ok = await post(`/api/sessions/${id}/amendments`, {
      text: "Also cover the admin route.",
      steer: false,
    });
    expect(ok.status).toBe(201);
    const body = (await validateResponse("POST", "/api/sessions/{id}/amendments", ok)) as {
      amendment: { sessionId: string; retractedAt: number | null };
      steered: boolean;
    };
    expect(body.amendment.sessionId).toBe(id);
    expect(body.amendment.retractedAt).toBeNull();
    expect(body.steered).toBe(false);

    const bad = await post(`/api/sessions/${id}/amendments`, { text: "   " });
    expect(bad.status).toBe(400);
    await validateResponse("POST", "/api/sessions/{id}/amendments", bad);

    const gone = await post("/api/sessions/nope/amendments", { text: "x" });
    expect(gone.status).toBe(404);
    await validateResponse("POST", "/api/sessions/{id}/amendments", gone);

    const anon = await post(`/api/sessions/${id}/amendments`, { text: "x" }, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/sessions/{id}/amendments", anon);
  });
});

describe("ready to merge", () => {
  test("toggles the flag, rejects a non-boolean and an unknown id", async () => {
    const id = await createSession("ready me");
    const ok = await post(`/api/sessions/${id}/ready`, { ready: true });
    expect(ok.status).toBe(200);
    await validateResponse("POST", "/api/sessions/{id}/ready", ok);
    expect(s.deps.store.get(id)?.readyToMerge).toBe(true);

    const bad = await post(`/api/sessions/${id}/ready`, { ready: "yes" });
    expect(bad.status).toBe(400);
    await validateResponse("POST", "/api/sessions/{id}/ready", bad);

    const gone = await post("/api/sessions/nope/ready", { ready: true });
    expect(gone.status).toBe(404);
    await validateResponse("POST", "/api/sessions/{id}/ready", gone);

    const anon = await post(`/api/sessions/${id}/ready`, { ready: true }, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/sessions/{id}/ready", anon);
  });
});

describe("shelve", () => {
  test("toggles the flag, rejects a non-boolean and an unknown id", async () => {
    const id = await createSession("shelve me");
    const ok = await post(`/api/sessions/${id}/shelve`, { shelved: true });
    expect(ok.status).toBe(200);
    await validateResponse("POST", "/api/sessions/{id}/shelve", ok);
    expect(s.deps.store.get(id)?.shelved).toBe(true);

    const bad = await post(`/api/sessions/${id}/shelve`, { shelved: "yes" });
    expect(bad.status).toBe(400);
    await validateResponse("POST", "/api/sessions/{id}/shelve", bad);

    const gone = await post("/api/sessions/nope/shelve", { shelved: true });
    expect(gone.status).toBe(404);
    await validateResponse("POST", "/api/sessions/{id}/shelve", gone);

    const anon = await post(`/api/sessions/${id}/shelve`, { shelved: true }, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/sessions/{id}/shelve", anon);

    const isClosing = s.deps.service.isClosing;
    s.deps.service.isClosing = () => true;
    try {
      const closing = await post(`/api/sessions/${id}/shelve`, { shelved: false });
      expect(closing.status).toBe(409);
      await validateResponse("POST", "/api/sessions/{id}/shelve", closing);
    } finally {
      s.deps.service.isClosing = isClosing;
    }
  });
});

describe("artifacts hidden (#3877)", () => {
  const T = "/api/sessions/{id}/artifacts/hidden";
  const call = (method: "PUT" | "DELETE", id: string, query = "", auth = true) =>
    fetch(`${s.baseUrl}/api/sessions/${id}/artifacts/hidden${query}`, {
      method,
      headers: auth ? bearer(token) : {},
    });

  test("hides, undoes, refuses a stale undo, a missing stamp and an unknown id", async () => {
    const id = await createSession("artifacts hidden");
    s.deps.store.setSessionArtifacts(id, [
      {
        url: "https://claude.ai/artifact/AAAAAAAAAAAAAAAAAAAAA1",
        title: "Canvas",
        versions: 2,
        firstSeenAt: 1,
        updatedAt: 2,
        toolUseId: "toolu_2",
        toolUseIds: ["toolu_1", "toolu_2"],
      },
    ]);
    const hidden = await call("PUT", id);
    expect(hidden.status).toBe(200);
    const { hiddenAt } = (await validateResponse("PUT", T, hidden)) as { hiddenAt: number };
    expect(s.deps.store.get(id)?.artifacts?.[0]?.hiddenAt).toBe(hiddenAt);

    const stale = await call("DELETE", id, `?hiddenAt=${hiddenAt - 1}`);
    expect(stale.status).toBe(409);
    await validateResponse("DELETE", T, stale);

    const undone = await call("DELETE", id, `?hiddenAt=${hiddenAt}`);
    expect(undone.status).toBe(200);
    const body = (await validateResponse("DELETE", T, undone)) as { hiddenAt: null };
    expect(body.hiddenAt).toBeNull();

    const bad = await call("DELETE", id);
    expect(bad.status).toBe(400);
    await validateResponse("DELETE", T, bad);

    for (const method of ["PUT", "DELETE"] as const) {
      const gone = await call(method, "nope", "?hiddenAt=1");
      expect(gone.status).toBe(404);
      await validateResponse(method, T, gone);

      const anon = await call(method, id, "?hiddenAt=1", false);
      expect(anon.status).toBe(401);
      await validateResponse(method, T, anon);
    }
  });
});

describe("settle-integrated (#3016)", () => {
  test("settles a merged epic child at rest; refuses, rejects and 404s otherwise", async () => {
    const epicChild = (status: "done" | "running") => {
      const row = s.deps.store.create({
        name: `child-${status}`,
        prompt: "p",
        repoPath: s.validRepo,
        baseBranch: "epic/9-contract",
        branch: `shepherd/child-${status}`,
        worktreePath: "/wt",
        isolated: true,
        herdrSession: "default",
        herdrAgentId: `term_child_${status}`,
        issueNumber: 8,
      });
      s.deps.store.update(row.id, { status });
      s.stubs.prCache.rows[row.id] = { kind: "github", state: "merged", number: 77 };
      return row.id;
    };
    const saved = s.stubs.resolveForge.forge;
    s.stubs.resolveForge.forge = {
      kind: "github",
      prReviewMeta: async () => ({
        body: "",
        baseRefName: "epic/9-contract",
        isCrossRepository: false,
        state: "merged",
      }),
    };
    try {
      const path = "/api/sessions/{id}/settle-integrated";
      const id = epicChild("done");
      const ok = await post(`/api/sessions/${id}/settle-integrated`, { prNumber: 77 });
      expect(ok.status).toBe(200);
      expect(await validateResponse("POST", path, ok)).toEqual({ settled: true });
      expect(s.deps.store.get(id)?.status).toBe("archived");

      const busy = await post(`/api/sessions/${epicChild("running")}/settle-integrated`, {});
      expect(busy.status).toBe(409);
      expect(((await validateResponse("POST", path, busy)) as { code: string }).code).toBe("busy");

      const bad = await post(`/api/sessions/${id}/settle-integrated`, { prNumber: "77" });
      expect(bad.status).toBe(400);
      await validateResponse("POST", path, bad);

      const gone = await post("/api/sessions/nope/settle-integrated", {});
      expect(gone.status).toBe(404);
      await validateResponse("POST", path, gone);

      const anon = await post(`/api/sessions/${id}/settle-integrated`, {}, false);
      expect(anon.status).toBe(401);
      await validateResponse("POST", path, anon);
    } finally {
      s.stubs.resolveForge.forge = saved;
    }
  });
});

describe("postgres promote (#4240)", () => {
  test("promotes, 404s without a database, 503s when unavailable, 401s anonymous", async () => {
    const path = "/api/sessions/{id}/postgres/promote";
    const id = await createSession("promote my db");
    const url = `/api/sessions/${id}/postgres/promote`;
    const unavailable = await post(url);
    expect(unavailable.status).toBe(503);
    await validateResponse("POST", path, unavailable);
    const saved = s.deps.postgres;
    let fail: PostgresError | null = null;
    s.deps.postgres = {
      applySettings: async () => {},
      request: async () => ({ status: "starting" }),
      reset: async () => ({ status: "starting" }),
      sessionStatus: async () => ({ server: "off", database: "none" }),
      settings: () => ({ enabled: true, port: 54318, idleMinutes: 15, image: "postgres:18" }),
      promote: async () => {
        if (fail) throw fail;
        return { template: "r_repo_12345678_base" };
      },
    };
    try {
      const ok = await post(url);
      expect(ok.status).toBe(200);
      await validateResponse("POST", path, ok);
      fail = new PostgresError("no-database", "This session has no database");
      const missing = await post(url);
      expect(missing.status).toBe(404);
      await validateResponse("POST", path, missing);
    } finally {
      s.deps.postgres = saved;
    }
    const anon = await post(url, {}, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", path, anon);
  });
});

describe("relaunch", () => {
  test("spawns a replacement and archives the original", async () => {
    const id = await createSession("relaunch me");
    const ok = await post(`/api/sessions/${id}/relaunch`);
    expect(ok.status).toBe(201);
    const body = (await validateResponse("POST", "/api/sessions/{id}/relaunch", ok)) as {
      session: { id: string };
      archived: boolean;
    };
    expect(body.session.id).not.toBe(id);
    expect(typeof body.archived).toBe("boolean");
  });

  test("rejects an unknown override key, an unknown id and an archived session", async () => {
    const bad = await post(`/api/sessions/${await createSession("bad override")}/relaunch`, {
      notAnOverride: 1,
    });
    expect(bad.status).toBe(400);
    await validateResponse("POST", "/api/sessions/{id}/relaunch", bad);

    const gone = await post("/api/sessions/nope/relaunch");
    expect(gone.status).toBe(404);
    await validateResponse("POST", "/api/sessions/{id}/relaunch", gone);

    const archived = await createSession("archived first");
    const del = await fetch(`${s.baseUrl}/api/sessions/${archived}`, {
      method: "DELETE",
      headers: bearer(token),
    });
    expect(del.status).toBe(200);
    const conflict = await post(`/api/sessions/${archived}/relaunch`);
    expect(conflict.status).toBe(409);
    await validateResponse("POST", "/api/sessions/{id}/relaunch", conflict);

    const anon = await post("/api/sessions/nope/relaunch", {}, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/sessions/{id}/relaunch", anon);
  });

  // A relaunch whose spawn throws is a downstream failure: 502, the original left intact.
  // Same lever openapi.test.ts uses for the create-session 502.
  test("is 502 when the replacement's spawn fails", async () => {
    const id = await createSession("relaunch fails");
    const saved = s.stubs.herdr.start;
    s.stubs.herdr.start = async () => {
      throw new Error("boom");
    };
    try {
      const res = await post(`/api/sessions/${id}/relaunch`);
      expect(res.status).toBe(502);
      await validateResponse("POST", "/api/sessions/{id}/relaunch", res);
    } finally {
      s.stubs.herdr.start = saved;
    }
    expect(s.deps.store.get(id)?.status).not.toBe("archived");
  });
});

describe("recaps", () => {
  test("GET /api/recaps answers a map", async () => {
    const ok = await fetch(`${s.baseUrl}/api/recaps`, { headers: bearer(token) });
    expect(ok.status).toBe(200);
    expect(await validateResponse("GET", "/api/recaps", ok)).toEqual({});
    const unchanged = await fetch(`${s.baseUrl}/api/recaps`, {
      headers: { ...bearer(token), "if-none-match": ok.headers.get("etag")! },
    });
    expect(unchanged.status).toBe(304);
    await validateResponse("GET", "/api/recaps", unchanged);

    const anon = await fetch(`${s.baseUrl}/api/recaps`);
    expect(anon.status).toBe(401);
    await validateResponse("GET", "/api/recaps", anon);
  });

  test("detail recap preserves blocks and documents missing and unauthenticated reads", async () => {
    const id = await createSession("recap detail");
    const route = "/api/sessions/{id}/recap";
    const url = `${s.baseUrl}/api/sessions/${id}/recap`;
    const missing = await fetch(url, { headers: bearer(token) });
    expect(missing.status).toBe(404);
    await validateResponse("GET", route, missing);
    s.deps.store.putRecap({ ...fx.recap, sessionId: id });
    const ok = await fetch(url, { headers: bearer(token) });
    expect(ok.status).toBe(200);
    expect(((await validateResponse("GET", route, ok)) as any).blocks).toEqual(fx.recap.blocks);
    const anon = await fetch(url);
    expect(anon.status).toBe(401);
    await validateResponse("GET", route, anon);
  });

  test("regenerate answers 202 with a status, 404 for an unknown id", async () => {
    const id = await createSession("recap me");
    const ok = await post(`/api/sessions/${id}/recap/regenerate`);
    expect(ok.status).toBe(202);
    const body = (await validateResponse("POST", "/api/sessions/{id}/recap/regenerate", ok)) as {
      ok: boolean;
      status: string;
    };
    expect(body.ok).toBe(true);
    // deps.recap is unwired in test/contract/deps.ts, so the handler's `?? "error"` answers.
    expect(body.status).toBe("error");

    const gone = await post("/api/sessions/nope/recap/regenerate");
    expect(gone.status).toBe(404);
    await validateResponse("POST", "/api/sessions/{id}/recap/regenerate", gone);

    const anon = await post(`/api/sessions/${id}/recap/regenerate`, {}, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/sessions/{id}/recap/regenerate", anon);
  });
});

describe("actions events", () => {
  test("session:amendments rides a real POST; session:recap comes from the fixture", async () => {
    const id = await createSession("event source");
    const frames = await collectEvents(s, token, async () => {
      await post(`/api/sessions/${id}/amendments`, { text: "Event-driving amendment." });
      s.deps.events.emit("session:recap", { id, recap: recapSummary(fx.recap) });
      s.deps.store.update(id, { agentProvider: "codex" });
      const speed = await fetch(`${s.baseUrl}/api/sessions/${id}/codex-speed`, {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ speed: "standard" }),
      });
      expect(speed.status).toBe(200);
    });
    const seen = new Set<string>();
    for (const frame of frames) {
      if (!EVENTS.includes(frame.event)) continue;
      validateEvent(frame.event, frame.data);
      if (frame.event === "session:recap") {
        expect(Object.hasOwn((frame.data as { recap: object }).recap, "blocks")).toBe(false);
      }
      seen.add(frame.event);
    }
    expect([...seen].sort()).toEqual([...EVENTS].sort());
  });
});

// Stays LAST in this file.
describe("actions coverage gate", () => {
  test("every actions operation and event was exercised", () => {
    const { operations, events } = coverage();
    expect(OPERATIONS.filter((o) => !operations.has(o))).toEqual([]);
    expect(EVENTS.filter((e) => !events.has(e))).toEqual([]);
  });
});
