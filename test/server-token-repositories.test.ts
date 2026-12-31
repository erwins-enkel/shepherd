import { test, expect, beforeEach, afterEach, mock, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config";
import { GithubAppConfigError } from "../src/agent-gh-app";
import { SessionStore } from "../src/store";
import { SessionService } from "../src/service";
import { AccessTokenService } from "../src/access-tokens";
import { EventHub } from "../src/events";
import { makeApp, serve, type AppDeps } from "../src/server";
import type { TokenScope } from "../src/token-scopes";
import { PtyBridge, type PtySocket } from "../src/pty-bridge";
import { instanceIdentity, setInstanceName } from "../src/remote-instances/identity";
import { stagingDir } from "../src/uploads";

let root: string, a: string, b: string;
let restore: Pick<typeof config, "repoRoot" | "cookieSecret" | "token" | "host">;
let deps: AppDeps;
let sessions: ReturnType<SessionStore["create"]>[];

beforeEach(() => {
  restore = {
    repoRoot: config.repoRoot,
    cookieSecret: config.cookieSecret,
    token: config.token,
    host: config.host,
  };
  root = mkdtempSync(join(tmpdir(), "shepherd-repo-boundary-"));
  a = join(root, "a");
  b = join(root, "b");
  mkdirSync(a);
  mkdirSync(b);
  Object.assign(config, {
    repoRoot: root,
    cookieSecret: "repo-test-secret",
    token: null,
    host: "127.0.0.1",
  });
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const service = new SessionService({
    store,
    events,
    namer: async () => "test",
    worktree: {} as never,
    herdr: {} as never,
  });
  deps = { store, events, service, accessTokens: new AccessTokenService(store) } as AppDeps;
  sessions = [a, b].map((repoPath, i) =>
    store.create({
      name: `session-${i}`,
      prompt: "task",
      repoPath,
      baseBranch: "main",
      branch: `shepherd/${i}`,
      worktreePath: repoPath,
      isolated: true,
      herdrSession: "default",
      herdrAgentId: `term-${i}`,
    }),
  );
});
afterEach(() => {
  Object.assign(config, restore);
  rmSync(root, { recursive: true, force: true });
});
const mint = (scope: TokenScope = "full", repoPaths: string[] | null = [a]) =>
  deps.accessTokens!.mint("remote", null, scope, repoPaths);
function request(token: string, path: string, method = "GET", body?: unknown) {
  return makeApp(deps).fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

test("attention authorizes each requested UUID before reading its session metadata", async () => {
  const own = sessions[0]!;
  const foreign = sessions[1]!;
  const missing = "00000000-0000-4000-8000-000000000001";
  const unrequested = deps.store.create({
    name: "unrequested",
    prompt: "unrequested private prompt",
    repoPath: a,
    baseBranch: "main",
    branch: null,
    worktreePath: a,
    isolated: false,
    herdrSession: "default",
    herdrAgentId: "unrequested terminal",
  });
  deps.store.setHaltReason(own.id, "operator", Date.now());
  deps.store.update(foreign.id, { status: "done" });
  setInstanceName(deps.store, "Fixture backend");
  const { instanceId, name } = instanceIdentity(deps.store);
  const query = { sessionIds: [own.id, foreign.id, missing] };

  const res = await request(mint("read").token, "/api/attention", "POST", query);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const halted = {
    id: own.id,
    availability: "current",
    title: own.name,
    repoPath: a,
    machine: name,
    machineInstanceId: instanceId,
    observedAt: expect.any(Number),
    attention: "halted",
    haltReason: "operator",
  };
  expect(await res.json()).toEqual({
    backend: { instanceId, name },
    sessions: [
      halted,
      { id: foreign.id, availability: "unavailable" },
      { id: missing, availability: "unavailable" },
    ],
  });

  const full = mint("full", null).token;
  const fullRes = await request(full, "/api/attention", "POST", query);
  expect(fullRes.status).toBe(200);
  const snapshot = await fullRes.json();
  expect(snapshot).toEqual({
    backend: { instanceId, name },
    sessions: [
      halted,
      {
        id: foreign.id,
        availability: "current",
        title: foreign.name,
        repoPath: b,
        machine: name,
        machineInstanceId: instanceId,
        observedAt: snapshot.sessions[0].observedAt,
        attention: "none",
      },
      { id: missing, availability: "unavailable" },
    ],
  });
  expect(JSON.stringify(snapshot)).not.toContain(unrequested.id);

  deps.store.archive(foreign.id);
  const route = mock<(id: string) => null>(() => null);
  deps.remoteSessions = { route } as never;
  const unavailable = await request(full, "/api/attention", "POST", {
    sessionIds: [foreign.id, missing],
  });
  expect((await unavailable.json()).sessions).toEqual([
    { id: foreign.id, availability: "unavailable" },
    { id: missing, availability: "unavailable" },
  ]);
  expect(route.mock.calls).toEqual([[missing]]);
});

test("attention checks the live peer grant after reading its request", async () => {
  const { entry, token } = mint("full", null);
  const read = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      read.resolve();
      await release.promise;
      controller.enqueue(
        new TextEncoder().encode(JSON.stringify({ sessionIds: [sessions[0]!.id] })),
      );
      controller.close();
    },
  });
  const lookup = spyOn(deps.store, "getSessionRepoPath");
  try {
    const pending = makeApp(deps).fetch(
      new Request("http://localhost/api/attention?host=local", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
      }),
    );
    await read.promise;
    deps.accessTokens!.updateRepositories(entry.id, [a]);
    release.resolve();
    expect((await pending).status).toBe(403);
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
  }
});

test("attention bounds UUID lookups and only loads metadata for granted repositories", async () => {
  const own = sessions[0]!;
  const foreign = sessions[1]!;
  const missing = "00000000-0000-4000-8000-000000000001";
  const { token } = mint("read");
  const batch = (sessionIds: string[]) => request(token, "/api/attention", "POST", { sessionIds });

  const repo = spyOn(deps.store, "getSessionRepoPath");
  const metadata = spyOn(deps.store, "getSessionAttention");
  const nativeLookups: string[] = [];
  deps.poller = {
    currentNativeAsks: (id) => {
      nativeLookups.push(id);
      return null;
    },
    currentNativeAskDetails: (id) => {
      nativeLookups.push(id);
      return null;
    },
    currentNativePlanApproval: () => null,
    acknowledgeStall: () => false,
    ingestActivity: () => {},
    ingestNotification: () => {},
  };
  const list = spyOn(deps.store, "list");
  const get = spyOn(deps.store, "get");
  for (const ids of [[], [own.id, "TASK-01"], [own.id + "\n"], Array(33).fill(own.id)]) {
    expect((await batch(ids)).status).toBe(400);
  }
  expect(repo).not.toHaveBeenCalled();
  expect(metadata).not.toHaveBeenCalled();
  expect(nativeLookups).toEqual([]);

  expect((await batch([own.id, foreign.id, missing])).status).toBe(200);
  expect(repo.mock.calls).toEqual([[own.id], [foreign.id], [missing]]);
  expect(metadata.mock.calls).toEqual([[own.id, a]]);
  expect(nativeLookups).toEqual([own.id]);
  expect(list).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();

  const question = (sessionId: string) =>
    request(token, "/api/attention/question", "POST", { sessionId });
  expect((await question("TASK-01")).status).toBe(400);
  repo.mockClear();
  metadata.mockClear();
  nativeLookups.length = 0;
  for (const id of [foreign.id, missing]) {
    const res = await question(id);
    expect(res.status).toBe(200);
    expect((await res.json()).session).toEqual({ id, availability: "unavailable" });
  }
  expect((await question(own.id)).status).toBe(200);
  expect(metadata.mock.calls).toEqual([[own.id, a]]);
  expect(nativeLookups).toEqual([own.id]);
  expect(list).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});

test("repo boundary: filters discovery, snapshots and held tasks without foreign IDs", async () => {
  const ids = sessions.map((s) => s.id);
  setInstanceName(deps.store, "Fixture backend");
  const { instanceId, name } = instanceIdentity(deps.store);
  const mirrors = spyOn(
    {
      list: () => [
        {
          ...sessions[0]!,
          id: "mirrored-session",
          host: { instanceId: "remote", name: "Fixture remote", platform: "linux" },
        },
      ],
    },
    "list",
  );
  deps.remoteSessions = { list: mirrors } as never;
  deps.holds = {
    snapshot: () => Object.fromEntries(ids.map((id) => [id, { reason: id }])),
  } as never;
  deps.reviewCache = {
    reviewing: () =>
      ids.map((id) => ({ id, env: { provider: "claude", model: "opus", effort: "high" } })),
  } as never;
  for (const scope of ["read", "submit", "full"] as const) {
    const { entry, token } = mint(scope);
    const me = await request(token, "/api/me");
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({
      authenticated: true,
      backend: { instanceId, name },
      access: { tokenId: entry.id, scope, repoPaths: [a], expiresAt: null },
    });
    const repos = await request(token, "/api/repos");
    expect(repos.status).toBe(200);
    expect((await repos.json()).repos.map((r: { path: string }) => r.path)).toEqual([a]);
    expect(
      (await (await request(token, "/api/sessions")).json()).map((s: { id: string }) => s.id),
    ).toEqual([ids[0]]);
    expect(Object.keys(await (await request(token, "/api/holds")).json())).toEqual([ids[0]!]);
    expect(await (await request(token, "/api/reviews/inflight")).json()).toHaveLength(1);
    expect((await request(token, `/api/branches?repo=${encodeURIComponent(b)}`)).status).toBe(403);
  }
  expect(mirrors).not.toHaveBeenCalled();
});

test("repo boundary: direct, task, socket, query and global routes cannot reach another repo", async () => {
  const { token } = mint();
  const own = sessions[0]!,
    other = sessions[1]!;
  expect((await request(token, `/api/sessions/${own.id}`)).status).toBe(200);
  for (const path of [
    `/api/sessions/${other.id}`,
    `/api/sessions/${other.id}/activity`,
    `/api/tasks/${other.desig}/export`,
    `/api/tasks/${other.id}/transcript`,
    `/pty/${other.id}`,
    `/browser-view/${other.id}`,
  ]) {
    expect((await request(token, path)).status).toBe(404);
  }
  for (const path of [
    "/api/settings",
    "/api/fs/dirs",
    "/api/backlog",
    "/api/sessions/clear-merged",
    `/api/sessions/${own.id}/hooks`,
    `/api/sessions/${own.id}/activity/extra`,
  ]) {
    expect((await request(token, path)).status).toBe(403);
  }
  expect((await request(token, "/api/halt", "POST")).status).toBe(403);
  expect((await request(token, `/api/sessions/${other.id}`, "DELETE")).status).toBe(404);
  expect(deps.store.get(other.id)?.status).not.toBe("archived");
});

test("repo boundary: read and submit cannot steer; full forwards only allowed replies", async () => {
  const reply = spyOn(deps.service, "operatorReply").mockResolvedValue(true);
  for (const scope of ["read", "submit", "full"] as const) {
    const { token } = mint(scope);
    const res = await request(token, `/api/sessions/${sessions[0]!.id}/reply`, "POST", {
      text: "continue",
    });
    expect(res.status).toBe(scope === "full" ? 200 : 403);
    const denied = await request(token, `/api/sessions/${sessions[1]!.id}/reply`, "POST", {
      text: "continue",
    });
    expect(denied.status).toBe(scope === "full" ? 404 : 403);
  }
  expect(reply).toHaveBeenCalledTimes(1);
  expect(reply).toHaveBeenCalledWith(sessions[0]!.id, "continue");
});

test("#4352: an answer token answers and reads receipts only in its granted repository", async () => {
  const reply = spyOn(deps.service, "operatorReply").mockResolvedValue(true);
  const { token } = mint("answer");
  const body = (key: string) => ({
    key,
    decisionRef: "a".repeat(64),
    revision: "b".repeat(64),
    optionIndex: 0,
  });
  const own = sessions[0]!.id,
    other = sessions[1]!.id;
  // No open question here: the receipt is stale, but the route was reached.
  const res = await request(token, `/api/sessions/${own}/question-answers`, "POST", body("qa-1"));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ state: "stale", code: "not_open" });
  expect((await request(token, `/api/sessions/${own}/question-answers/qa-1`)).status).toBe(200);
  expect(
    (await request(token, `/api/sessions/${other}/question-answers`, "POST", body("qa-2"))).status,
  ).toBe(404);
  expect(deps.store.getQuestionAnswer("qa-2")).toBeNull();
  expect((await request(token, `/api/sessions/${other}/question-answers/qa-1`)).status).toBe(404);
  // The answer scope grants no steer, Go, free-form answer or terminal.
  for (const [path, method] of [
    [`/api/sessions/${own}/reply`, "POST"],
    [`/api/sessions/${own}/go`, "POST"],
    [`/api/sessions/${own}/answer-ask`, "POST"],
    [`/api/sessions/${own}/answer-prompt`, "POST"],
    ["/api/sessions", "POST"],
    [`/pty/${own}`, "GET"],
  ] as const)
    expect((await request(token, path, method, {})).status).toBe(403);
  expect(reply).not.toHaveBeenCalled();
  // A read token reaches neither route.
  const read = mint("read").token;
  expect(
    (await request(read, `/api/sessions/${own}/question-answers`, "POST", body("qa-3"))).status,
  ).toBe(403);
  expect((await request(read, `/api/sessions/${own}/question-answers/qa-1`)).status).toBe(403);
});

test("repo boundary: only a full token for the planner's repository can resolve delivery", async () => {
  const resolved: string[] = [];
  deps.planGate = {
    consider: async () => "skipped",
    resolveDelivery: async (session, id, action) => {
      resolved.push(`${session.id} ${id} ${action}`);
      return true;
    },
  };
  const [own, other] = sessions;
  for (const action of ["confirm", "retry"]) {
    for (const scope of ["read", "submit", "full"] as const) {
      const { token } = mint(scope);
      for (const session of [own!, other!]) {
        const res = await request(
          token,
          `/api/sessions/${session.id}/plan-delivery/${action}`,
          "POST",
          { id: "delivery" },
        );
        expect(res.status).toBe(scope !== "full" ? 403 : session === own ? 200 : 404);
      }
    }
  }
  expect(resolved).toEqual([`${own!.id} delivery confirm`, `${own!.id} delivery retry`]);
});

test("repo boundary: create and relaunch reject foreign targets before side effects", async () => {
  const create = spyOn(deps.service, "create").mockResolvedValue(sessions[0]!);
  const relaunch = spyOn(deps.service, "relaunch").mockResolvedValue(sessions[0]!);
  const { token } = mint();
  expect(
    (
      await request(token, "/api/sessions", "POST", {
        repoPath: b,
        baseBranch: "main",
        prompt: "task",
        force: true,
      })
    ).status,
  ).toBe(403);
  expect(
    (await request(token, "/api/sessions", "POST", { repoPath: b, terminal: true })).status,
  ).toBe(403);
  expect(
    (await request(token, `/api/sessions/${sessions[0]!.id}/relaunch`, "POST", { repoPath: b }))
      .status,
  ).toBe(403);
  expect(create).not.toHaveBeenCalled();
  expect(relaunch).not.toHaveBeenCalled();
});

test("repo boundary: a Target repo marker cannot route a create into an ungranted repo (F10)", async () => {
  const create = spyOn(deps.service, "create").mockResolvedValue(sessions[0]!);
  const slugs = new Map([
    [a, "dummyorg/alpha"],
    [b, "dummyorg/bravo"],
  ]);
  deps.resolveForge = ((p: string) => {
    const slug = slugs.get(p);
    return slug ? { slug, defaultBranch: async () => "main" } : null;
  }) as never;
  deps.usageLimits = { limits: () => ({}) } as never;
  const routed = (token: string) =>
    request(token, "/api/sessions", "POST", {
      repoPath: a,
      baseBranch: "main",
      prompt: "x",
      force: true,
      issueRef: {
        number: 8,
        title: "t",
        url: "https://example.invalid/8",
        body: "**Target repo:** `dummyorg/bravo`",
      },
    });
  for (const scope of ["submit", "full"] as const) {
    const res = await routed(mint(scope).token);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "repository_not_allowed" });
  }
  expect(create).not.toHaveBeenCalled();
  expect(deps.store.countHeldTasks()).toBe(0);
  // A grant covering the target still routes there.
  expect((await routed(mint("full", [a, b]).token)).status).toBe(201);
  expect(create.mock.calls[0]![0].repoPath).toBe(b);
});

test("repo boundary: symlink aliases work but cannot be retargeted to a foreign repository", async () => {
  const alias = join(root, "alias");
  symlinkSync(a, alias);
  const { token } = mint();
  expect((await request(token, `/api/branches?repo=${encodeURIComponent(alias)}`)).status).toBe(
    200,
  );
  rmSync(alias);
  symlinkSync(b, alias);
  expect((await request(token, `/api/branches?repo=${encodeURIComponent(alias)}`)).status).toBe(
    403,
  );
  const blocked = mint("full", []);
  expect(await (await request(blocked.token, "/api/sessions")).json()).toEqual([]);
});

test("repo boundary: staged uploads are token-owned and foreign session uploads are refused", async () => {
  const { token, entry } = mint("submit");
  const upload = async (query = "") => {
    const form = new FormData();
    form.append("file", new File(["attachment"], "notes.txt"));
    return makeApp(deps).fetch(
      new Request(`http://localhost/api/uploads${query}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      }),
    );
  };
  expect((await upload(`?session=${sessions[1]!.id}`)).status).toBe(404);
  const staged = await (await upload()).json();
  expect(staged.path).toContain(entry.id);
  const foreign = join(stagingDir(root), "other.txt");
  writeFileSync(foreign, "secret");
  const res = await request(token, "/api/sessions", "POST", {
    repoPath: a,
    baseBranch: "main",
    prompt: "task",
    images: [foreign],
    force: true,
  });
  expect(res.status).toBe(403);
});

function socketEvent(socket: WebSocket, name: "open" | "close"): Promise<Event> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`socket ${name} timeout`));
      socket.close();
    }, 2000);
    socket.addEventListener(
      name,
      (event) => {
        clearTimeout(timer);
        if (name === "close" && (event as CloseEvent).code !== 1008)
          reject(new Error("expected authorization close"));
        else resolve(event);
      },
      { once: true },
    );
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("socket failed"));
      },
      { once: true },
    );
  });
}

test("repo boundary: live events filter foreign payloads and disconnect on a changed grant", async () => {
  const server = serve(deps, 0);
  const { token, entry } = mint("read");
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/events`, {
    headers: { Authorization: `Bearer ${token}` },
  } as never);
  try {
    const messages: unknown[] = [];
    let finish!: () => void;
    const delivered = new Promise<void>((resolve) => {
      finish = resolve;
    });
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      messages.push(message);
      if (message.data?.marker === "last") finish();
    });
    await socketEvent(ws, "open");
    deps.events.emit("session:status", { id: sessions[1]!.id, secret: "other repo" });
    deps.events.emit("session:attention-changed", { id: sessions[1]!.id });
    deps.events.emit("session:attention-changed", { id: sessions[0]!.id });
    deps.events.emit("unknown:event", { id: sessions[0]!.id, secret: "global" });
    deps.events.emit("held:changed", { count: 100 });
    deps.events.emit("session:status", { id: sessions[0]!.id, marker: "last" });
    await delivered;
    expect(messages).toEqual([
      { event: "terminal:owners", data: { owners: {} } },
      { event: "session:attention-changed", data: { id: sessions[0]!.id } },
      { event: "held:changed", data: { count: 0 } },
      { event: "session:status", data: { id: sessions[0]!.id, marker: "last" } },
    ]);
    const closed = socketEvent(ws, "close");
    deps.accessTokens!.updateRepositories(entry.id, [b]);
    await closed;
    expect((await request(token, `/api/sessions/${sessions[0]!.id}`)).status).toBe(403); // read scope still disallows individual reads
  } finally {
    ws.close();
    server.stop(true);
  }
});

test("scope: read and submit sockets get status events without review, plan, draft, amendment or recap bodies", async () => {
  const server = serve(deps, 0);
  const id = sessions[0]!.id;
  const sockets = (["read", "submit", "full"] as const).map((scope) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/events`, {
      headers: { Authorization: `Bearer ${mint(scope, null).token}` },
    } as never);
    const messages: { event: string; data: unknown }[] = [];
    const delivered = new Promise<void>((resolve) =>
      ws.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data));
        messages.push(message);
        if (message.data?.marker === "last") resolve();
      }),
    );
    return { scope, ws, messages, delivered };
  });
  const gate = {
    approved: true,
    plan: "PLAN-TEXT",
    body: "GATE-BODY",
    findings: ["GATE-FINDING"],
    summary: "GATE-SUMMARY",
  };
  const sensitive: [string, unknown][] = [
    [
      "session:review",
      {
        id,
        review: { body: "REVIEW-BODY", findings: ["F"], findingsMeta: [{ text: "META" }] },
      },
    ],
    ["session:plangate", { id, gate }],
    ["session:epic-draft", { sessionId: id, id, children: [{ body: "DRAFT-BODY" }] }],
    ["session:amendments", { id, amendments: [{ text: "AMENDMENT-TEXT" }] }],
    ["session:recap", { id, recap: { headline: "RECAP-HEADLINE" } }],
    ["herdr-update:log", { line: "UPDATE-LOG" }],
  ];
  try {
    await Promise.all(sockets.map(({ ws }) => socketEvent(ws, "open")));
    for (const [event, data] of sensitive) deps.events.emit(event, data);
    deps.events.emit("session:status", { id, status: "idle", marker: "last" });
    await Promise.all(sockets.map(({ delivered }) => delivered));
    for (const { scope, messages } of sockets) {
      const received = messages.filter((m) => m.event !== "terminal:owners");
      if (scope === "full") {
        expect(received).toEqual([
          ...sensitive.map(([event, data]) => ({ event, data })),
          { event: "session:status", data: { id, status: "idle", marker: "last" } },
        ]);
        continue;
      }
      expect(received).toEqual([
        { event: "session:plangate", data: { id, gate: { approved: true } } },
        { event: "session:status", data: { id, status: "idle", marker: "last" } },
      ]);
    }
  } finally {
    for (const { ws } of sockets) ws.close();
    server.stop(true);
  }
});

test("repo boundary: formerly unrestricted sockets close on restriction and revoked sockets close", async () => {
  const server = serve(deps, 0);
  try {
    for (const revoke of [false, true]) {
      const { token, entry } = mint("full", null);
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/events`, {
        headers: { Authorization: `Bearer ${token}` },
      } as never);
      await socketEvent(ws, "open");
      const closed = socketEvent(ws, "close");
      if (revoke) deps.accessTokens!.revoke(entry.id);
      else deps.accessTokens!.updateRepositories(entry.id, [a]);
      await closed;
    }
  } finally {
    server.stop(true);
  }
});

test("repo boundary: an idle token socket closes at expiry", async () => {
  let offset = 30 * 24 * 60 * 60 * 1000 - 150;
  deps.accessTokens = new AccessTokenService(deps.store, () => Date.now() - offset);
  const { token } = deps.accessTokens.mint("expiring", 30, "read", [a]);
  offset = 0;
  const server = serve(deps, 0);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/events`, {
    headers: { Authorization: `Bearer ${token}` },
  } as never);
  try {
    await socketEvent(ws, "open");
    await socketEvent(ws, "close");
  } finally {
    ws.close();
    server.stop(true);
  }
});

test("repo boundary: submit creates work in each granted repo and gates held moves", async () => {
  deps.usageLimits = { limits: () => ({ session5h: null, week: null }) } as never;
  const create = spyOn(deps.service, "create").mockImplementation(async (input) =>
    deps.store.create({
      name: "new",
      prompt: "task",
      repoPath: input.repoPath,
      baseBranch: "main",
      branch: "shepherd/new",
      worktreePath: input.repoPath,
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "new-terminal",
    }),
  );
  const { token, entry } = mint("submit", [a, b]);
  for (const repoPath of [a, b]) {
    const res = await request(token, "/api/sessions", "POST", {
      repoPath,
      baseBranch: "main",
      prompt: "task",
      force: true,
    });
    expect(res.status).toBe(201);
    expect((await res.json()).repoPath).toBe(repoPath);
  }
  expect(create).toHaveBeenCalledTimes(2);
  for (const [id, repoPath] of [
    ["held-a", a],
    ["held-b", b],
  ])
    deps.store.addHeldTask({
      id: id!,
      repoPath: repoPath!,
      createdAt: 1,
      reason: "usage",
      input: { repoPath, baseBranch: "main", prompt: "task", model: "opus", images: [] } as never,
    });
  deps.accessTokens!.updateRepositories(entry.id, [a]);
  expect(
    (await (await request(token, "/api/held")).json()).map((h: { id: string }) => h.id),
  ).toEqual(["held-a"]);
  expect(
    (
      await request(token, "/api/held/held-a", "PATCH", {
        repoPath: b,
        baseBranch: "main",
        prompt: "move",
      })
    ).status,
  ).toBe(403);
  expect(deps.store.getHeldTask("held-a")?.input.repoPath).toBe(a);
  expect((await request(token, "/api/held/held-b/spawn", "POST")).status).toBe(404);
  expect((await request(token, "/api/held/held-b", "DELETE")).status).toBe(404);
  expect((await request(token, "/api/held/held-a/spawn", "POST")).status).toBe(201);
  expect(deps.store.getHeldTask("held-a")).toBeNull();
});

test("repo boundary: discarding a held task leaves a claim in another repository alone", async () => {
  const removeIssueLabel = mock(async () => {});
  deps.resolveForge = (() => ({ slug: null, removeIssueLabel })) as never;
  const { token } = mint("submit", [a]);
  const full = mint("submit", [a, b]).token;
  for (const [id, by, calls] of [
    ["routed-1", token, 0],
    ["routed-2", full, 1],
  ] as const) {
    deps.store.addHeldTask({
      id,
      repoPath: a,
      createdAt: 1,
      reason: "queued",
      input: {
        ...{ repoPath: a, baseBranch: "main", prompt: "task", model: null, images: [] },
        heldClaim: { repoPath: b, number: 7 },
      } as never,
    });
    expect((await request(by, `/api/held/${id}`, "DELETE")).status).toBe(200);
    expect(deps.store.getHeldTask(id)).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(removeIssueLabel).toHaveBeenCalledTimes(calls);
  }
});

test("repo boundary: a dispatch is visible only in its own repository (#2761)", async () => {
  for (const [id, repoPath] of [
    ["k-a", a],
    ["k-b", b],
  ])
    deps.store.reserveDispatch({ id: id!, payloadHash: "h", repoPath: repoPath!, now: 1 });
  const { token } = mint("submit", [a]);
  // pending with nothing running it in this process → read as interrupted; what matters is reach
  expect((await request(token, "/api/dispatches/k-a")).status).toBe(200);
  expect((await request(token, "/api/dispatches/k-b")).status).toBe(404);
  expect((await request(token, "/api/dispatches/k-b", "DELETE")).status).toBe(404);
  // An unknown key carries no repository: it 404s on its own, and withdrawing it only reserves it.
  expect((await request(token, "/api/dispatches/k-unknown")).status).toBe(404);
  expect((await request(token, "/api/dispatches/k-unknown", "DELETE")).status).toBe(200);
  expect((await request(token, "/api/dispatches/k-unknown")).status).toBe(200);
});

test("repo boundary: leading duplicate separators cannot bypass authentication or repository checks", async () => {
  const { token } = mint();
  expect((await request(token, `//api//sessions/${sessions[1]!.id}`)).status).toBe(404);
  expect((await request(token, "//api/settings")).status).toBe(403);
  const anon = await makeApp(deps).fetch(new Request("http://localhost//api/sessions"));
  expect(anon.status).toBe(401);
});

test("repo boundary: a live PTY stops input and output when its repository grant changes", async () => {
  let output!: PtySocket;
  const opened = spyOn(PtyBridge.prototype, "open").mockImplementation(function (this: PtyBridge) {
    output = (this as unknown as { ws: PtySocket }).ws;
  });
  let received!: () => void;
  const input = new Promise<void>((resolve) => {
    received = resolve;
  });
  const written = spyOn(PtyBridge.prototype, "write").mockImplementation(() => {
    received();
  });
  const stopped = spyOn(PtyBridge.prototype, "close").mockImplementation(() => {});
  const server = serve(deps, 0);
  const { token, entry } = mint();
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/pty/${sessions[0]!.id}`, {
    headers: { Authorization: `Bearer ${token}` },
  } as never);
  try {
    const frames: string[] = [];
    let delivered!: () => void;
    const frame = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    ws.addEventListener("message", (e) => {
      frames.push(String(e.data));
      delivered();
    });
    await socketEvent(ws, "open");
    expect(opened).toHaveBeenCalledTimes(1);
    ws.send("allowed input");
    await input;
    output.send("allowed output");
    await frame;
    expect(written).toHaveBeenCalledWith("allowed input");
    const closed = socketEvent(ws, "close");
    deps.accessTokens!.updateRepositories(entry.id, [b]);
    output.send("forbidden output");
    await closed;
    expect(frames).toEqual(["allowed output"]);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(written).toHaveBeenCalledTimes(1);
    expect(
      (
        await fetch(`http://127.0.0.1:${server.port}/pty/${sessions[0]!.id}`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(404);
  } finally {
    ws.close();
    server.stop(true);
    opened.mockRestore();
    written.mockRestore();
    stopped.mockRestore();
  }
});

test("repo boundary: bare session reads resolve permitted task designations like the dispatcher", async () => {
  const { token } = mint();
  for (const key of [
    sessions[0]!.id,
    sessions[0]!.desig,
    sessions[0]!.desig.replace("TASK-", ""),
  ]) {
    const res = await request(token, `/api/sessions/${key}`);
    expect(res.status).toBe(200);
    expect((await res.json()).id).toBe(sessions[0]!.id);
  }
  expect((await request(token, `/api/sessions/${sessions[1]!.desig}`)).status).toBe(404);
});

test("repo boundary: full token may fetch own recap but never foreign recap", async () => {
  const { recap } = await import("./contract/actions-fixtures");
  for (const session of sessions) deps.store.putRecap({ ...recap, sessionId: session.id });
  const { token } = mint("full");
  const own = await request(token, `/api/sessions/${sessions[0]!.id}/recap`);
  expect((await request(mint("read").token, `/api/sessions/${sessions[0]!.id}/recap`)).status).toBe(
    403,
  );
  expect(own.status).toBe(200);
  expect((await own.json()).blocks).toEqual(recap.blocks);
  expect((await request(token, `/api/sessions/${sessions[1]!.id}/recap`)).status).toBe(404);
});

// Audit run-2 R2-F07: a token below `full` may only tighten a spawn's sandbox profile.
test("sandbox floor: a submit token can tighten but never loosen the repo's profile", async () => {
  deps.usageLimits = { limits: () => ({ session5h: null, week: null }) } as never;
  const setProfile = (repoPath: string, sandboxProfile: "standard" | "autonomous") =>
    deps.store.setRepoConfig(repoPath, { ...deps.store.getRepoConfig(repoPath), sandboxProfile });
  setProfile(a, "standard");
  setProfile(b, "autonomous");
  const create = spyOn(deps.service, "create").mockImplementation(async (input) =>
    deps.store.create({
      name: "new",
      prompt: "task",
      repoPath: input.repoPath,
      baseBranch: "main",
      branch: "shepherd/new",
      worktreePath: input.repoPath,
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "new-terminal",
    }),
  );
  const submit = mint("submit", [a, b]).token;
  const task = (repoPath: string, extra: Record<string, unknown>) => ({
    repoPath,
    baseBranch: "main",
    prompt: "task",
    force: true,
    ...extra,
  });
  for (const [repoPath, extra] of [
    [a, { sandboxProfile: "trusted" }],
    [a, { agentProvider: "codex" }],
    [b, { sandboxProfile: "standard" }],
    [b, { research: true }],
    [a, { sandboxProfile: "trusted", target: { instanceId: "elsewhere" } }],
    [a, { agentProvider: "codex", target: { instanceId: "elsewhere" } }],
    [a, { sandboxProfile: "standard", target: { instanceId: "elsewhere" } }],
  ] as const) {
    const res = await request(submit, "/api/sessions", "POST", task(repoPath, extra));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("sandbox_override_not_allowed");
  }
  expect(create).not.toHaveBeenCalled();
  expect(
    (await request(submit, "/api/sessions", "POST", task(a, { sandboxProfile: "autonomous" })))
      .status,
  ).toBe(201);
  expect((await request(submit, "/api/sessions", "POST", task(b, {}))).status).toBe(201);
  // A full credential keeps the operator's right to loosen a single spawn.
  const full = mint("full", null).token;
  expect(
    (await request(full, "/api/sessions", "POST", task(a, { sandboxProfile: "trusted" }))).status,
  ).toBe(201);
  expect(create).toHaveBeenCalledTimes(3);

  const held = (id: string, extra: Record<string, unknown> = {}) =>
    deps.store.addHeldTask({
      id,
      repoPath: a,
      createdAt: 1,
      reason: "usage",
      input: { repoPath: a, baseBranch: "main", prompt: "task", images: [], ...extra } as never,
    });
  held("held-edit");
  const edit = await request(submit, "/api/held/held-edit", "PATCH", {
    repoPath: a,
    baseBranch: "main",
    prompt: "edited",
    sandboxProfile: "trusted",
  });
  expect(edit.status).toBe(403);
  expect(deps.store.getHeldTask("held-edit")?.input.prompt).toBe("task");
  const codex = await request(submit, "/api/held/held-edit/spawn", "POST", {
    agentProvider: "codex",
  });
  expect(codex.status).toBe(403);
  expect(deps.store.getHeldTask("held-edit")).not.toBeNull();
  held("held-trusted", { sandboxProfile: "trusted" });
  expect((await request(submit, "/api/held/held-trusted/spawn", "POST")).status).toBe(403);
  expect(create).toHaveBeenCalledTimes(3);
  expect((await request(submit, "/api/held/held-edit/spawn", "POST")).status).toBe(201);
  expect((await request(full, "/api/held/held-trusted/spawn", "POST")).status).toBe(201);
});

test("repo boundary: a repo-restricted token cannot file into Shepherd's own repo (#4003)", async () => {
  const created: unknown[] = [];
  deps.resolveShepherdForge = () =>
    ({
      slug: "erwins-enkel/shepherd",
      createIssue: async (o: unknown) => {
        created.push(o);
        return { number: 1, url: "u" };
      },
    }) as never;
  const file = (token: string) =>
    request(token, "/api/feedback/issues", "POST", { title: "t", body: "b" });
  const res = await file(mint("full").token);
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: "insufficient_scope" });
  expect(created).toEqual([]);
  expect((await file(mint("full", null).token)).status).toBe(201);
});

test("attention report references respect repository grants without Forge or write access", async () => {
  const report = (repoPath: string) => {
    const s = deps.store.create({
      name: "report",
      prompt: "PRIVATE_REPORT_PROMPT",
      repoPath,
      baseBranch: "main",
      branch: "report",
      worktreePath: repoPath,
      isolated: true,
      herdrSession: "default",
      herdrAgentId: repoPath,
      research: true,
    });
    deps.store.recordResearchResultUrl(s.id, repoPath, s.branch!, "https://github.com/o/r/pull/42");
    deps.store.archive(s.id);
    return s.id;
  };
  const own = report(a);
  const foreign = report(b);
  const missing = "00000000-0000-4000-8000-000000000001";
  const lookup = spyOn(
    {
      resolve: () => {
        throw new Error("snapshot called the forge");
      },
    },
    "resolve",
  );
  deps.resolveForge = lookup;
  const { token } = mint("read");
  const response = await request(token, "/api/attention", "POST", {
    sessionIds: [own, foreign, missing],
  });
  expect(response.status).toBe(200);
  expect((await response.json()).sessions).toEqual([
    expect.objectContaining({
      id: own,
      availability: "archived",
      result: {
        resultRef: expect.stringMatching(/^[a-f0-9]{64}$/),
        url: "https://github.com/o/r/pull/42",
      },
    }),
    { availability: "unavailable", id: foreign },
    { availability: "unavailable", id: missing },
  ]);
  expect(lookup).not.toHaveBeenCalled();
  expect((await request(token, `/api/sessions/${own}/messages`)).status).toBe(403);
  expect(
    (await request(token, `/api/sessions/${own}/reply`, "POST", { text: "private" })).status,
  ).toBe(403);
});

test("agent reports: a repository token reads and dismisses only its own repository's reports", async () => {
  const [own, foreign] = sessions as [(typeof sessions)[0], (typeof sessions)[0]];
  for (const s of [own, foreign])
    deps.store.addSignal({
      repoPath: s.repoPath,
      sessionId: s.id,
      kind: "agent_report",
      payload: JSON.stringify({ category: "other", message: "m" }),
    });
  const token = mint("full", [a]).token;
  const list = await request(token, "/api/agent-reports");
  expect(list.status).toBe(200);
  expect(Object.keys(await list.json())).toEqual([own.id]);
  expect((await request(token, `/api/agent-reports/${own.id}/dismiss`, "POST")).status).toBe(200);
  expect((await request(token, `/api/agent-reports/${foreign.id}/dismiss`, "POST")).status).toBe(
    404,
  );
  expect(deps.store.listAgentReports(foreign.id).length).toBe(1);
});

test("shared repos: the App must reach a new entry, and only an unrestricted caller may add one", async () => {
  const checked: string[] = [];
  const resynced: string[] = [];
  deps.checkSharedRepo = async (repo) => {
    checked.push(repo);
    if (repo === "o/missing") throw new GithubAppConfigError("App is not installed on o/missing");
    if (repo === "o/flaky") throw new Error("GitHub 502");
  };
  deps.resyncSharedRepos = async (dir) => void resynced.push(dir);
  const { token } = mint("full", null);
  const put = (auth: string, sharedRepos: unknown) =>
    request(auth, `/api/repo-config?repo=${encodeURIComponent(a)}`, "PUT", { sharedRepos });
  const stored = () => deps.store.getRepoConfig(a).sharedRepos;

  expect((await put(token, ["https://github.com/o/lib.git"])).status).toBe(200);
  expect(stored()).toEqual(["o/lib"]);
  expect(resynced).toEqual([a]);

  const missing = await put(token, ["o/lib", "o/missing"]);
  expect(missing.status).toBe(400);
  expect((await missing.json()).error).toContain("o/missing");
  expect(stored()).toEqual(["o/lib"]);
  // A transient GitHub failure doesn't block the save; entries already listed aren't re-checked.
  expect((await put(token, ["o/lib", "o/flaky"])).status).toBe(200);
  expect(checked).toEqual(["o/lib", "o/missing", "o/flaky"]);
  expect((await put(token, "o/lib")).status).toBe(400);

  const restricted = mint("full", [a]).token;
  expect((await put(restricted, [])).status).toBe(403);
  expect(stored()).toEqual(["o/lib", "o/flaky"]);
  const answer = { requestId: "r", outcome: "granted" };
  const path = `/api/sessions/${sessions[0]!.id}/shared-repo-request`;
  expect((await request(restricted, path, "POST", answer)).status).toBe(403);
});
