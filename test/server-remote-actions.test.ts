import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/store";
import { SessionService } from "../src/service";
import { EventHub } from "../src/events";
import {
  makeAgentIngressApp,
  makeApp,
  serve,
  slowRequestTimeoutSec,
  type AppDeps,
} from "../src/server";
import { config } from "../src/config";
import { BrowserTokenSigner } from "../src/browser-token";
import { ASSISTANT_INGRESS_HEADER } from "../src/assistant-ingress";
import { AccessTokenService } from "../src/access-tokens";
import { CiRestartHolds } from "../src/ci-restart-hold";
import { SESSION_COOKIE, signCookie } from "../src/operator-auth";
import { instanceIdentity, setInstanceName } from "../src/remote-instances/identity";
import { RemoteInstanceService } from "../src/remote-instances/service";
import { MACHINE_READS } from "../src/remote-instances/forward";
import { type OpenSocket, RemoteSessionMirror } from "../src/remote-instances/sessions";
import { sessionScratchpadDir } from "../src/tmp-sweep";
import { worktreeUploadsDir } from "../src/uploads";
import type { GitState } from "../src/forge/types";
import type { Session, SessionPreviewState } from "../src/types";

// Actions on a session that runs on a connected machine, sent to the coordinator (#2765): two or
// three real Shepherd servers in one process, each with its own store, auth gate and tokens. Only
// the service methods that would drive herdr are replaced — by spies on EACH node, so a test can
// tell that an action reached the machine and that nothing ran on the coordinator in its place.

interface Node {
  deps: AppDeps & {
    service: SessionService;
    accessTokens: AccessTokenService;
    remoteInstances: RemoteInstanceService;
    remoteSessions: RemoteSessionMirror;
  };
  server: ReturnType<typeof serve>;
  base: string;
  token: string;
  tokenId: string;
  /** Sessions this node's PR cache reports as merged. */
  merged: Set<string>;
  /** Every event this node emitted on its own hub. */
  events: [string, unknown][];
  spies: {
    reply: ReturnType<typeof spyOn>;
    interrupt: ReturnType<typeof spyOn>;
    archive: ReturnType<typeof spyOn>;
    archiveMany: ReturnType<typeof spyOn>;
  };
}

const SID = "claude-remote-actions-1";
const nodes: Node[] = [];
let restore: Partial<typeof config>;
const prevSweepDir = process.env.SHEPHERD_TMP_SWEEP_DIR;
let root: string;
let repo: string;
/** Every request any node sent to another one (the test's own requests are to `a` only). */
let outbound: string[];
let fetchSpy: { mockRestore(): void };
let intercept:
  ((url: string, init?: RequestInit) => Response | Promise<Response> | undefined) | undefined;

function git(...args: string[]) {
  execFileSync("git", args, { cwd: repo, stdio: "ignore" });
}

beforeEach(() => {
  restore = {
    repoRoot: config.repoRoot,
    cookieSecret: config.cookieSecret,
    token: config.token,
    host: config.host,
    previewHost: config.previewHost,
    previewAutoServe: config.previewAutoServe,
  };
  root = mkdtempSync(join(tmpdir(), "shepherd-remote-actions-"));
  repo = join(root, "app");
  mkdirSync(repo);
  // A real repository as the machine's worktree: one commit on main, one on the session's branch.
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("checkout", "-q", "-b", "shepherd/on-b");
  writeFileSync(join(repo, "feature.txt"), "built on b\n");
  git("add", ".");
  git("commit", "-q", "-m", "feature");
  process.env.SHEPHERD_TMP_SWEEP_DIR = join(root, "scratch");
  Object.assign(config, {
    repoRoot: root,
    cookieSecret: "remote-actions-test-secret",
    token: null,
    host: "127.0.0.1",
  });
  outbound = [];
  intercept = undefined;
  const realFetch = globalThis.fetch;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (nodes.slice(1).some((n) => url.startsWith(n.base))) outbound.push(url);
    return intercept?.(url, init) ?? realFetch(input, init);
  }) as typeof fetch);
});

afterEach(() => {
  fetchSpy.mockRestore();
  for (const node of nodes.splice(0)) {
    node.deps.remoteSessions.stop();
    node.server.stop(true);
  }
  Object.assign(config, restore);
  if (prevSweepDir === undefined) delete process.env.SHEPHERD_TMP_SWEEP_DIR;
  else process.env.SHEPHERD_TMP_SWEEP_DIR = prevSweepDir;
  rmSync(root, { recursive: true, force: true });
});

function startNode(openSocket?: OpenSocket): Node {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const service = new SessionService({
    store,
    events,
    namer: async () => "x",
    worktree: {} as never,
    herdr: { list: () => [] } as never,
  });
  const remoteInstances = new RemoteInstanceService({ store });
  const remoteSessions = new RemoteSessionMirror({
    store,
    instances: remoteInstances,
    openSocket,
    recheckDelaysMs: openSocket ? [] : [20],
  });
  remoteInstances.onChange((id) => remoteSessions.sync(id));
  const accessTokens = new AccessTokenService(store);
  const merged = new Set<string>();
  const merge: GitState = { state: "merged", checks: "success", deployConfigured: false } as never;
  const deps = {
    store,
    events,
    service,
    accessTokens,
    remoteInstances,
    remoteSessions,
    prCache: {
      snapshot: () => Object.fromEntries([...merged].map((id) => [id, merge])),
      get: () => undefined,
      set: () => {},
      drop: () => {},
    },
    resolveForge: (() => null) as AppDeps["resolveForge"],
    usageLimits: {
      limits: () => ({
        session5h: null,
        week: null,
        perModelWeek: [],
        credits: null,
        stale: true,
        calibratedAt: null,
        subscriptionOnly: false,
      }),
      projections: () => [],
    },
  };
  const server = serve(deps, 0);
  const emitted: [string, unknown][] = [];
  events.subscribe((event, data) => emitted.push([event, data]));
  spyOn(service, "leftovers").mockReturnValue([]);
  spyOn(service, "leftoverProbesUnavailable").mockReturnValue(false);
  const minted = accessTokens.mint("machine", null, "full", null);
  const node: Node = {
    deps,
    server,
    base: `http://127.0.0.1:${server.port}`,
    token: minted.token,
    tokenId: minted.entry.id,
    merged,
    events: emitted,
    spies: {
      reply: spyOn(service, "operatorReply").mockResolvedValue(true),
      interrupt: spyOn(service, "interrupt").mockResolvedValue(true),
      archive: spyOn(service, "archive").mockImplementation(async (id: string) => {
        store.archive(id);
        return 0;
      }),
      archiveMany: spyOn(service, "archiveMany").mockImplementation(async (ids: string[]) => {
        for (const id of ids) store.archive(id);
        return { cleared: ids, leftovers: 0 };
      }),
    },
  };
  nodes.push(node);
  return node;
}

function startSession(node: Node, name: string): Session {
  const session = node.deps.store.create({
    name,
    prompt: `do ${name}`,
    repoPath: repo,
    baseBranch: "main",
    branch: "shepherd/on-b",
    worktreePath: repo,
    isolated: true,
    herdrSession: "default",
    herdrAgentId: `term-${name}`,
    claudeSessionId: SID,
  });
  node.deps.events.emit("session:new", session);
  return session;
}

async function until<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, ms = 3_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value: ${JSON.stringify(value)}`);
    await Bun.sleep(10);
  }
}

async function sessions(node: Node): Promise<(Session & Record<string, any>)[]> {
  const res = await fetch(`${node.base}/api/sessions`, {
    headers: { authorization: `Bearer ${node.token}` },
  });
  return (await res.json()) as (Session & Record<string, any>)[];
}

/** `to` connected as a machine of `from`, with `session` mirrored and live on `from`. */
async function connectWith(from: Node, to: Node, session: Session): Promise<void> {
  const result = await from.deps.remoteInstances.connect({
    url: to.base,
    token: to.token,
    label: null,
  });
  if (!result.ok) throw new Error(`connect failed: ${result.error}`);
  await until(
    () => sessions(from),
    (l) => l.some((s) => s.id === session.id && s.connection?.state === "connected"),
  );
}

/** A request to `node` as the operator's client would send it. */
function call(
  node: Node,
  method: string,
  path: string,
  opts: { token?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${opts.token ?? node.token}`,
    ...opts.headers,
  };
  if (opts.json !== undefined) headers["content-type"] = "application/json";
  return fetch(`${node.base}${path}`, {
    method,
    headers,
    body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body,
  });
}

/** Two nodes: `a` the coordinator, `b` the machine running `remote`. */
async function pair() {
  const a = startNode();
  const b = startNode();
  const remote = startSession(b, "on-b");
  await connectWith(a, b, remote);
  outbound.length = 0; // the connection's own probe and snapshot are not under test
  a.events.length = 0;
  return { a, b, remote };
}

function untouched(a: Node) {
  for (const spy of Object.values(a.spies)) expect(spy).not.toHaveBeenCalled();
  expect(a.events).toEqual([]);
}

test("the mirror reads the same plan and active step and approves only planning on its owner", async () => {
  const {
    a,
    b,
    remote: { id },
  } = await pair();
  const host = a.deps.remoteSessions.route(id)!.host.instanceId;
  const headers = { "X-Shepherd-Expected-Host": host };
  const store = b.deps.store;
  const reply = spyOn(b.deps.service, "reply").mockResolvedValue(true);
  b.deps.planGateCache = { snapshot: () => store.snapshotPlanGates() };
  store.setPlanPhase(id, "planning");
  store.replaceBuildQueue(id, [
    { id: "s1", title: "Research" },
    { id: "s2", title: "Revise" },
  ]);
  const path = `/api/sessions/${id}`;
  const plan = "# Owner plan";
  writeFileSync(join(repo, ".shepherd-plan.md"), plan);
  expect(await (await call(a, "GET", path + "/plan", { headers })).json()).toMatchObject({ plan });
  const approval = await call(a, "POST", path + "/queue/approve", { headers });
  expect(approval.status).toBe(200);
  expect(reply).toHaveBeenCalledWith(id, expect.stringContaining("for planning only"));
  expect(store.getPlanGate(id)).toBeNull();
  for (const approved of [false, true]) {
    store.putPlanGate({
      sessionId: id,
      planHash: "hash",
      decision: approved ? "approved" : "changes_requested",
      plan,
      summary: "Review",
      body: "Notes",
      findings: approved ? [] : ["Clarify"],
      round: 1,
      cap: 3,
      approved,
      updatedAt: 1,
    });
    const snapshot = await (await call(a, "GET", "/api/plan-gates?host=" + host)).json();
    expect(snapshot).toEqual(await (await call(b, "GET", "/api/plan-gates")).json());
    expect(snapshot).toMatchObject({ [id]: { approved, plan } });
    expect(store.get(id)?.planPhase).toBe("planning");
  }
  store.setBuildStepStatus(id, "s2", "active");
  const queue = await (await call(a, "GET", path + "/queue", { headers })).json();
  expect(queue).toEqual(store.getBuildQueue(id));
  expect(queue).toMatchObject({ steps: [{ status: "done" }, { status: "active" }] });
  expect(reply).toHaveBeenCalledTimes(1);
  expect(a.spies.reply).not.toHaveBeenCalled();
});

test("a confirmed plan or queue action cannot follow the id to another machine or a local session", async () => {
  const { a, b, remote } = await pair();
  const route = a.deps.remoteSessions.route(remote.id)!;
  const headers = { "X-Shepherd-Expected-Host": route.host.instanceId };
  const path = `/api/sessions/${remote.id}/`;
  intercept = (url, init) => {
    if (!url.startsWith(b.base)) return;
    expect(new Headers(init?.headers).has("X-Shepherd-Expected-Host")).toBe(false);
    return Response.json({ ok: true });
  };
  expect((await call(a, "POST", path + "go", { headers })).status).toBe(200);
  expect(outbound).toEqual([b.base + path + "go"]);
  outbound.length = 0;
  const lookup = spyOn(a.deps.remoteSessions, "route").mockReturnValue({
    ...route,
    host: { ...route.host, instanceId: "other" },
  });
  for (const [method, leaf] of [
    ["POST", "go"],
    ["GET", "plan"],
    ["GET", "queue"],
    ["PUT", "queue"],
    ["POST", "queue/approve"],
    ["POST", "reply"],
  ] as const) {
    expect((await call(a, method, path + leaf, { headers })).status).toBe(409);
  }
  lookup.mockRestore();
  const get = a.deps.store.get.bind(a.deps.store);
  const local = spyOn(a.deps.store, "get").mockImplementation((id) =>
    id === remote.id ? remote : get(id),
  );
  expect((await call(a, "POST", path + "go", { headers })).status).toBe(409);
  local.mockRestore();
  expect(outbound).toEqual([]);
  untouched(a);
});

describe("attention across machines", () => {
  const path = "/api/attention";
  const localPath = `${path}?host=local`;
  const unknown = "abcd0000-0000-4000-8000-000000000001";
  const unavailable = (id: string) => ({ id, availability: "unavailable" });
  const query = (node: Node, ids: string[], token?: string, endpoint = path) =>
    call(node, "POST", endpoint, { token, json: { sessionIds: ids } });
  async function snapshot(node: Node, ids: string[]) {
    const res = await query(node, ids);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return res.json();
  }

  function controlledSocket(delayClose = false) {
    let socket: WebSocket;
    let releaseClose: (() => void) | undefined;
    const open: OpenSocket = (url, headers, on) => {
      socket = new WebSocket(url, { headers } as never);
      socket.onopen = () => on.open();
      socket.onmessage = (event) => on.message(event.data);
      socket.onclose = (event) => {
        if (delayClose) releaseClose = () => on.close(event);
        else on.close(event);
      };
      return socket;
    };
    return {
      open,
      drop: () => socket.close(),
      release: async () => {
        const close = await until(() => releaseClose, Boolean);
        close!();
      },
    };
  }

  test("preserves live observations and references across a partial failure", async () => {
    const a = startNode();
    const b = startNode();
    const c = startNode();
    setInstanceName(a.deps.store, "Coordinator");
    setInstanceName(b.deps.store, "Builder");
    setInstanceName(c.deps.store, "Researcher");
    const first = startSession(b, "synthetic build");
    const second = startSession(c, "synthetic research");
    const unrequested = startSession(c, "not in the batch");
    c.deps.poller = {
      currentNativeAsks: (id) =>
        id === second.id
          ? {
              provider: "claude",
              asks: [
                {
                  toolUseId: "synthetic-open-question",
                  questions: [
                    {
                      question: "Which summary?",
                      header: "Summary",
                      options: [],
                      multiSelect: false,
                    },
                  ],
                },
              ],
            }
          : null,
      currentNativeAskDetails: () => null,
      currentNativePlanApproval: () => null,
      acknowledgeStall: () => false,
      ingestActivity: () => {},
      ingestNotification: () => {},
    };
    b.deps.store.setHaltReason(first.id, "operator", Date.now());
    await connectWith(a, b, first);
    await connectWith(a, c, second);
    const aId = instanceIdentity(a.deps.store).instanceId;
    const bId = instanceIdentity(b.deps.store).instanceId;
    const cId = instanceIdentity(c.deps.store).instanceId;
    const client = a.deps.accessTokens.mint("external reader", null, "read", null);
    const ids = [second.id, first.id.toUpperCase(), unknown, second.id];
    let fail = false;
    const requests: {
      url: string;
      method: string | undefined;
      authorized: boolean;
      body: unknown;
    }[] = [];
    intercept = (url, init) => {
      if (fail && url === `${c.base}/api/me`) return new Response(null, { status: 503 });
      if (url !== b.base + localPath && url !== c.base + localPath) return;
      const peer = url === b.base + localPath ? b : c;
      requests.push({
        url,
        method: init?.method,
        authorized: new Headers(init?.headers).get("authorization") === `Bearer ${peer.token}`,
        body: JSON.parse(String(init?.body)),
      });
    };
    const read = async () => {
      const res = await query(a, ids, client.token);
      expect(res.status).toBe(200);
      return res.json();
    };
    const baseline = await read();
    expect(baseline.backend).toEqual({ instanceId: aId, name: "Coordinator" });
    expect(baseline.sessions).toEqual([
      expect.objectContaining({
        id: second.id,
        machine: "Researcher",
        machineInstanceId: cId,
        observedAt: expect.any(Number),
      }),
      expect.objectContaining({
        id: first.id,
        machine: "Builder",
        machineInstanceId: bId,
        observedAt: expect.any(Number),
        attention: "halted",
      }),
      unavailable(unknown),
      baseline.sessions[0],
    ]);
    expect(requests).toEqual([
      {
        url: c.base + localPath,
        method: "POST",
        authorized: true,
        body: { sessionIds: [second.id] },
      },
      {
        url: b.base + localPath,
        method: "POST",
        authorized: true,
        body: { sessionIds: [first.id] },
      },
    ]);
    expect(JSON.stringify(baseline)).not.toContain(unrequested.id);
    const restricted = a.deps.accessTokens.mint("local only", null, "read", [repo]);
    expect(await (await query(a, [first.id, unknown], restricted.token)).json()).toMatchObject({
      sessions: [unavailable(first.id), unavailable(unknown)],
    });
    expect(requests).toHaveLength(2);
    const decisionRef = baseline.sessions[0].nativeQuestions[0].decisionRef;
    expect(decisionRef).toEqual(expect.any(String));

    fail = true;
    expect((await a.deps.remoteInstances.check(cId))?.status).toBe("unreachable");
    expect(a.deps.remoteSessions.route(second.id)?.target).toBeNull();
    const error = {
      id: second.id,
      availability: "host_error",
      machine: "Researcher",
      machineInstanceId: cId,
      reason: "disconnected",
    };
    expect((await read()).sessions).toEqual([
      error,
      expect.objectContaining({ id: first.id, availability: "current" }),
      unavailable(unknown),
      error,
    ]);
    fail = false;
    expect((await a.deps.remoteInstances.check(cId))?.status).toBe("connected");
    await until(() => a.deps.remoteSessions.route(second.id)?.target, Boolean);
    expect((await read()).sessions[0].nativeQuestions[0].decisionRef).toBe(decisionRef);
    expect(a.deps.remoteInstances.remove(cId)).toBe(true);
    expect((await read()).sessions[0]).toEqual(unavailable(second.id));

    const local = startSession(a, "only on coordinator");
    await connectWith(b, a, local);
    let returnCalls = 0;
    intercept = (url) => {
      if (url === a.base + localPath) returnCalls++;
    };
    expect(await (await query(b, [local.id], b.token, localPath)).json()).toMatchObject({
      sessions: [unavailable(local.id)],
    });
    expect(returnCalls).toBe(0);
  });

  test.each(["identity mismatch", 401, 403] as const)(
    "keeps %s private after an Attention refusal and probe failure",
    async (failure) => {
      const { a, b, remote } = await pair();
      const peerId = instanceIdentity(b.deps.store).instanceId;
      intercept = (url) => {
        if (url === b.base + localPath) {
          return typeof failure === "number"
            ? new Response(null, { status: failure })
            : Response.json({ backend: { instanceId: unknown }, sessions: [] });
        }
        if (url === `${b.base}/api/me`) return new Response(null, { status: 503 });
      };
      expect((await snapshot(a, [remote.id, unknown])).sessions).toEqual([
        unavailable(remote.id),
        unavailable(unknown),
      ]);
      expect(a.deps.remoteSessions.route(remote.id)?.target).toBeNull();
      const expected = typeof failure === "number" ? "unauthorized" : "identity_mismatch";
      expect((await a.deps.remoteInstances.check(peerId))?.status).toBe(expected);
      outbound.length = 0;
      expect((await snapshot(a, [remote.id])).sessions).toEqual([unavailable(remote.id)]);
      expect(outbound).not.toContain(b.base + localPath);
      intercept = undefined;
      expect((await a.deps.remoteInstances.check(peerId))?.status).toBe("connected");
      await until(() => a.deps.remoteSessions.route(remote.id)?.target, Boolean);
      expect((await snapshot(a, [remote.id])).sessions[0].availability).toBe("current");
    },
  );

  test.each([false, true])(
    "rejects a restricted federation grant before another probe (delay close: %s)",
    async (delayClose) => {
      const socket = controlledSocket(delayClose);
      const a = startNode(socket.open);
      const b = startNode();
      const remote = startSession(b, "allowed repo");
      await connectWith(a, b, remote);
      const patch = await call(b, "PATCH", `/api/access-tokens/${b.tokenId}`, {
        headers: { cookie: `${SESSION_COOKIE}=${signCookie(config.cookieSecret!)}` },
        json: { repoPaths: [repo] },
      });
      expect(patch.status).toBe(200);
      if (!delayClose)
        await until(
          () => a.deps.remoteSessions.route(remote.id)?.target,
          (target) => target === null,
        );
      outbound.length = 0;
      expect((await snapshot(a, [remote.id])).sessions).toEqual([unavailable(remote.id)]);
      expect(outbound.filter((url) => url === b.base + localPath)).toHaveLength(delayClose ? 1 : 0);
      if (delayClose) await socket.release();
      const direct = await query(b, [remote.id], b.token);
      expect(direct.status).toBe(200);
      expect(await direct.json()).toMatchObject({
        sessions: [{ id: remote.id, availability: "current" }],
      });
      expect((await query(b, [remote.id], b.token, localPath)).status).toBe(403);
    },
  );

  test.each([401, 403])(
    "honors a delayed Mirror GET %s after a generic disconnect",
    async (status) => {
      const socket = controlledSocket();
      const a = startNode(socket.open);
      const b = startNode();
      const remote = startSession(b, "mirror refusal");
      await connectWith(a, b, remote);
      const peerId = instanceIdentity(b.deps.store).instanceId;
      const pending = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      intercept = (url) => {
        if (url !== `${b.base}/api/sessions?host=local`) return;
        started.resolve();
        return pending.promise;
      };
      a.deps.remoteSessions.sync(peerId);
      await started.promise;
      socket.drop();
      await until(
        () => a.deps.remoteSessions.route(remote.id)?.target,
        (target) => target === null,
      );
      expect((await snapshot(a, [remote.id])).sessions[0]).toMatchObject({
        availability: "host_error",
        reason: "disconnected",
      });
      pending.resolve(new Response(null, { status }));
      await until(
        () => a.deps.remoteInstances.get(peerId)?.status,
        (state) => state === "unauthorized",
      );
      outbound.length = 0;
      expect((await snapshot(a, [remote.id, unknown])).sessions).toEqual([
        unavailable(remote.id),
        unavailable(unknown),
      ]);
      expect(outbound).not.toContain(b.base + localPath);
    },
  );
});

describe("question detail across machines", () => {
  const path = "/api/attention/question";
  const localPath = `${path}?host=local`;
  const unknown = "abcd0000-0000-4000-8000-000000000001";
  const unavailable = (id: string) => ({ id, availability: "unavailable" });
  const ask = (toolUseId: string) => ({
    toolUseId,
    nearbyMessage: "PRIVATE_NEARBY",
    questionIds: ["0", "1"],
    questions: [
      {
        question: "Which smoke test?",
        header: "Smoke",
        multiSelect: false,
        options: [
          { label: "Fast", description: "Unit only.", preview: "bun test ./test/a.test.ts" },
          { label: "Full", description: "Every suite." },
        ],
      },
      {
        question: "Which targets?",
        header: "Targets",
        multiSelect: true,
        options: [
          { label: "Linux", description: "Linux hosts." },
          { label: "macOS", description: "Apple hosts." },
        ],
      },
    ],
  });

  test("resolves an attention reference on the owning machine and marks it closed later", async () => {
    const a = startNode();
    const b = startNode();
    setInstanceName(a.deps.store, "Coordinator");
    setInstanceName(b.deps.store, "Builder");
    const remote = startSession(b, "synthetic build");
    let open: ReturnType<typeof ask> | null = ask("synthetic-request");
    b.deps.poller = {
      currentNativeAsks: (id) =>
        id === remote.id && open ? { provider: "claude", asks: [open] } : null,
      currentNativeAskDetails: (id) =>
        id === remote.id && open ? { provider: "claude", asks: [open] } : null,
      currentNativePlanApproval: () => null,
      acknowledgeStall: () => false,
      ingestActivity: () => {},
      ingestNotification: () => {},
    };
    await connectWith(a, b, remote);
    const bId = instanceIdentity(b.deps.store).instanceId;
    const client = a.deps.accessTokens.mint("external reader", null, "read", null);
    const attention = await call(a, "POST", "/api/attention", {
      token: client.token,
      json: { sessionIds: [remote.id] },
    });
    const refs = (await attention.json()).sessions[0].nativeQuestions.map(
      (q: { decisionRef: string }) => q.decisionRef,
    );
    expect(refs).toHaveLength(2);
    const bodies: unknown[] = [];
    intercept = (url, init) => {
      if (url === b.base + localPath) bodies.push(JSON.parse(String(init?.body)));
    };
    const detail = async (json: object, token = client.token) => {
      const res = await call(a, "POST", path, { token, json });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      return res.json();
    };

    const first = await detail({ sessionId: remote.id.toUpperCase(), decisionRef: refs[1] });
    expect(first.backend.name).toBe("Coordinator");
    expect(first.session).toEqual({
      id: remote.id,
      availability: "current",
      title: "synthetic build",
      repoPath: repo,
      machine: "Builder",
      machineInstanceId: bId,
      observedAt: expect.any(Number),
      openRefs: refs,
      requested: { decisionRef: refs[1], state: "open" },
      questions: [
        {
          decisionRef: refs[1],
          revision: expect.stringMatching(/^[a-f0-9]{64}$/),
          provider: "claude",
          requestId: "synthetic-request",
          questionId: "1",
          requestRefs: refs,
          header: "Targets",
          question: "Which targets?",
          kind: "multi",
          multiSelect: true,
          allowOther: true,
          options: [
            { label: "Linux", description: "Linux hosts." },
            { label: "macOS", description: "Apple hosts." },
          ],
          incomplete: [],
        },
      ],
    });
    expect(bodies).toEqual([{ sessionId: remote.id, decisionRef: refs[1] }]);
    expect(JSON.stringify(first)).not.toContain("PRIVATE_");
    expect(JSON.stringify(first)).not.toContain("do synthetic build");

    const all = await detail({ sessionId: remote.id });
    expect(all.session.questions.map((q: { decisionRef: string }) => q.decisionRef)).toEqual(refs);
    expect(all.session.requested).toBeUndefined();

    open = ask("synthetic-replacement");
    const replaced = await detail({ sessionId: remote.id, decisionRef: refs[1] });
    expect(replaced.session.requested).toEqual({ decisionRef: refs[1], state: "closed" });
    expect(replaced.session.questions).toEqual([]);
    expect(replaced.session.openRefs).toHaveLength(2);
    expect(replaced.session.openRefs).not.toContain(refs[1]);
    open = null;
    expect((await detail({ sessionId: remote.id, decisionRef: refs[0] })).session).toMatchObject({
      openRefs: [],
      requested: { decisionRef: refs[0], state: "closed" },
      questions: [],
    });

    const restricted = a.deps.accessTokens.mint("local only", null, "read", [repo]);
    expect((await detail({ sessionId: remote.id }, restricted.token)).session).toEqual(
      unavailable(remote.id),
    );
    expect((await detail({ sessionId: unknown })).session).toEqual(unavailable(unknown));
    const peerRead = b.deps.accessTokens.mint("peer reader", null, "read", null);
    expect(
      (await call(b, "POST", localPath, { token: peerRead.token, json: { sessionId: remote.id } }))
        .status,
    ).toBe(403);
    for (const json of [{}, { sessionId: "TASK-01" }, { sessionId: remote.id, decisionRef: "x" }])
      expect((await call(a, "POST", path, { token: client.token, json })).status).toBe(400);

    intercept = (url) => {
      if (url === b.base + localPath) return new Response(null, { status: 404 });
    };
    expect((await detail({ sessionId: remote.id })).session).toEqual({
      id: remote.id,
      availability: "host_error",
      machine: "Builder",
      machineInstanceId: bId,
      reason: "query_failed",
    });
  });
});

describe("actions on a mirrored session reach its machine", () => {
  test("remote parity reads the owning machine snapshots and annotates session answers", async () => {
    const { a, b, remote } = await pair();
    b.merged.add(remote.id);
    const host = a.deps.remoteSessions.route(remote.id)!.host.instanceId;
    const snapshot = await call(a, "GET", `/api/git?host=${host}`);
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toHaveProperty(`${remote.id}.state`, "merged");
    expect(await (await call(a, "GET", "/api/git")).json()).toEqual({});
    expect(outbound).toContain(`${b.base}/api/git?host=local`);
    const session = await call(a, "GET", `/api/sessions/${remote.id}`);
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({
      id: remote.id,
      host: { instanceId: host },
      connection: { state: "connected" },
    });
    for (const path of MACHINE_READS) {
      const response = await call(a, "GET", `${path}?host=${host}`);
      expect(response.status, path).toBe(200);
      expect(outbound).toContain(`${b.base}${path}?host=local`);
    }
    const restricted = a.deps.accessTokens.mint("restricted", null, "full", [repo]);
    expect(
      (await call(a, "GET", `/api/git?host=${host}`, { token: restricted.token })).status,
    ).toBe(404);
    expect((await call(a, "GET", "/api/git?host=missing")).status).toBe(404);
    untouched(a);
  });

  test("remote parity creates a clean terminal on the session owner", async () => {
    const { a, b, remote } = await pair();
    const created = { ...remote, id: crypto.randomUUID(), terminal: true };
    const here = spyOn(a.deps.service, "create").mockRejectedValue(new Error("wrong machine"));
    const there = spyOn(b.deps.service, "create").mockResolvedValue(created);
    const response = await call(a, "POST", `/api/sessions/${remote.id}/terminal`, {
      json: { repoPath: "/not/the/owners/repo" },
    });
    expect(response.status).toBe(201);
    expect(there).toHaveBeenCalledWith({ repoPath: remote.repoPath, terminal: true });
    expect(here).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({
      id: created.id,
      terminal: true,
      host: a.deps.remoteSessions.route(remote.id)!.host,
    });
  });

  test("reply, interrupt and archive act on the session there; nothing runs here", async () => {
    const { a, b, remote } = await pair();

    const reply = await call(a, "POST", `/api/sessions/${remote.id}/reply`, {
      json: { text: "carry on" },
    });
    expect(reply.status).toBe(200);
    expect(b.spies.reply).toHaveBeenCalledWith(remote.id, "carry on");

    const stop = await call(a, "POST", `/api/sessions/${remote.id}/interrupt`);
    expect(stop.status).toBe(200);
    expect(b.spies.interrupt).toHaveBeenCalledWith(remote.id);

    const left = await call(a, "GET", `/api/sessions/${remote.id}/leftovers`);
    expect(await left.json()).toEqual({ leftovers: [], probesUnavailable: false });

    const archive = await call(a, "DELETE", `/api/sessions/${remote.id}`, {
      json: { reap: ["dev-server"] },
    });
    expect(archive.status).toBe(200);
    expect(b.spies.archive).toHaveBeenCalledWith(remote.id, ["dev-server"]);
    // The machine's own `session:archived` reaches the coordinator through the mirror.
    await until(
      () => sessions(a),
      (l) => !l.some((s) => s.id === remote.id),
    );
    untouched(a);
  });

  test("prompt recommendations run on the machine that owns the session", async () => {
    const { a, b, remote } = await pair();
    const here = mock(async () => ({ prompt: "local" }));
    const there = mock(async () => ({ prompt: "Run the tests" }));
    a.deps.recommend = here;
    b.deps.recommend = there;
    const path = `/api/sessions/${remote.id}/recommend-prompt`;
    const url = new URL(path, a.base);
    expect(slowRequestTimeoutSec(new Request(url, { method: "POST" }), url)).toBe(255);

    const response = await call(a, "POST", path, { json: { provider: "codex", model: "gpt-5.5" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ prompt: "Run the tests" });
    expect(there).toHaveBeenCalledWith(remote.id, "codex", "gpt-5.5");
    expect(here).not.toHaveBeenCalled();
  });

  test("#4352: a keyed question answer and its receipt live on the machine", async () => {
    const { a, b, remote } = await pair();
    const { token } = a.deps.accessTokens.mint("assistant", null, "answer", null);
    const body = {
      key: "remote-answer-1",
      decisionRef: "a".repeat(64),
      revision: "b".repeat(64),
      optionIndex: 0,
    };
    const sent = await call(a, "POST", `/api/sessions/${remote.id}/question-answers`, {
      json: body,
      token,
    });
    expect(sent.status).toBe(200);
    const receipt = await sent.json();
    expect(receipt).toMatchObject({ key: body.key, sessionId: remote.id, state: "stale" });
    expect(b.deps.store.getQuestionAnswer(body.key)).not.toBeNull();
    expect(a.deps.store.getQuestionAnswer(body.key)).toBeNull();
    const read = await call(a, "GET", `/api/sessions/${remote.id}/question-answers/${body.key}`, {
      token,
    });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(receipt);
    untouched(a);
  });

  test("the diff and a worktree download come from the machine", async () => {
    const { a, remote } = await pair();

    const diff = await call(a, "GET", `/api/sessions/${remote.id}/diff`);
    expect(diff.status).toBe(200);
    const body = (await diff.json()) as { head: string; files: { path: string }[] };
    expect(body.head).toBe("shepherd/on-b");
    expect(body.files.map((f) => f.path)).toEqual(["feature.txt"]);

    const file = await call(
      a,
      "GET",
      `/api/sessions/${remote.id}/worktree/download?path=feature.txt`,
    );
    expect(file.status).toBe(200);
    expect(await file.text()).toBe("built on b\n");
    expect(file.headers.get("content-disposition")).toContain("feature.txt");
    untouched(a);
  });

  test("a scratchpad upload lands in the machine's scratchpad", async () => {
    const { a, remote } = await pair();
    const form = new FormData();
    form.append("file", new File(["notes from a"], "notes.txt", { type: "text/plain" }));

    const res = await call(a, "POST", `/api/sessions/${remote.id}/scratchpad/upload`, {
      body: form,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: "notes.txt" });
    const landed = join(sessionScratchpadDir(repo, SID), "notes.txt");
    expect(existsSync(landed)).toBe(true);
    expect(readFileSync(landed, "utf8")).toBe("notes from a");
    untouched(a);
  });
});

describe("the chat composer of a mirrored session", () => {
  const attachment = () => {
    const form = new FormData();
    form.append("file", new File(["png from a"], "shot.png", { type: "image/png" }));
    return form;
  };

  test("an attachment is stored on the machine, and the answer names its path there", async () => {
    const { a, b, remote } = await pair();
    const res = await call(a, "POST", `/api/uploads?session=${remote.id}`, { body: attachment() });
    expect(res.status).toBe(200);
    const { path } = (await res.json()) as { path: string };
    expect(outbound).toEqual([`${b.base}/api/uploads?session=${remote.id}`]);
    expect(path.startsWith(`${worktreeUploadsDir(repo)}/`)).toBe(true);
    expect(path.endsWith(".png")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("png from a");
    untouched(a);
  });

  test("a repository-restricted token reaches no mirrored session's uploads", async () => {
    const { a, remote } = await pair();
    const restricted = a.deps.accessTokens.mint("restricted", null, "full", [repo]);
    const res = await call(a, "POST", `/api/uploads?session=${remote.id}`, {
      token: restricted.token,
      body: attachment(),
    });
    expect(res.status).toBe(404);
    expect(outbound).toEqual([]);
  });

  test("an attachment for this server's own session is stored here, as before", async () => {
    const { a } = await pair();
    const local = startSession(a, "on-a");
    const res = await call(a, "POST", `/api/uploads?session=${local.id}`, { body: attachment() });
    expect(res.status).toBe(200);
    const { path } = (await res.json()) as { path: string };
    expect(path.startsWith(`${worktreeUploadsDir(local.worktreePath)}/`)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("png from a");
    expect(outbound).toEqual([]);
  });

  test("slash commands are read on the machine, for its repo and engine", async () => {
    const { a, b, remote } = await pair();
    const host = a.deps.remoteSessions.route(remote.id)!.host.instanceId;
    const res = await call(a, "GET", `/api/commands?host=${host}&repo=/x&provider=codex`);
    expect(res.status).toBe(200);
    expect(Array.isArray(((await res.json()) as { commands: unknown[] }).commands)).toBe(true);
    expect(outbound).toHaveLength(1);
    const sent = new URL(outbound[0]!);
    expect(`${sent.origin}${sent.pathname}`).toBe(`${b.base}/api/commands`);
    expect(Object.fromEntries(sent.searchParams)).toEqual({
      host: "local",
      repo: "/x",
      provider: "codex",
    });
    untouched(a);
  });
});

describe("the notices about CI (#4839)", () => {
  test("the steer log is the machine's", async () => {
    const { a, b, remote } = await pair();
    b.deps.store.addSignal({
      repoPath: remote.repoPath,
      sessionId: remote.id,
      kind: "reply",
      payload: "You're in autopilot and CI is failing on your open pull request.",
    });
    const res = await call(a, "GET", `/api/sessions/${remote.id}/steer-log`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject([{ kind: "ci_fix" }]);
    untouched(a);
  });

  test("an overdue job is restarted on the machine only", async () => {
    const { a, b, remote } = await pair();
    const restarted: number[] = [];
    const wire = (node: Node) => {
      const pr = {
        state: "open",
        checks: "pending",
        deployConfigured: false,
        jobs: [
          {
            name: "ui",
            state: "pending",
            url: "https://github.com/o/r/actions/runs/42/job/7",
            startedAt: 1,
          },
        ],
      } as unknown as GitState;
      node.deps.prCache!.get = () => pr;
      const forge = { cancelWorkflowRun() {}, rerunWorkflowRun() {}, getRunDetail() {} };
      node.deps.resolveForge = (() => forge) as unknown as AppDeps["resolveForge"];
      node.deps.ciRestart = {
        holds: new CiRestartHolds(),
        refreshPr: () => {},
        run: async ({ runId }) => void restarted.push(runId),
      };
    };
    wire(a);
    wire(b);
    const restart = (job: string) =>
      call(a, "POST", `/api/sessions/${remote.id}/ci/restart`, { json: { job } });
    expect((await restart("ui")).status).toBe(202);
    expect(restarted).toEqual([42]);
    expect(b.deps.ciRestart!.holds.held(remote.id)).toBe(true);
    expect(a.deps.ciRestart!.holds.held(remote.id)).toBe(false);
    const refused = await restart("other");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "job not running" });
    untouched(a);
  });
});

test("continuing with another CLI answers with the machine's session", async () => {
  const { a, b, remote } = await pair();
  const host = a.deps.remoteSessions.route(remote.id)!.host;
  const replace = spyOn(b.deps.service, "replaceAgent").mockImplementation(async (id: string) =>
    b.deps.store.get(id)!,
  );
  const res = await call(a, "POST", `/api/sessions/${remote.id}/replace`, {
    json: { agentProvider: "claude", model: "sonnet" },
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    session: { id: remote.id, host, connection: { state: "connected" } },
  });
  expect(replace).toHaveBeenCalledTimes(1);
});

describe("what is not forwarded", () => {
  test.each([
    ["POST", "hooks"],
    ["POST", "signoff-protected-paths"],
  ])(
    "%s %s on a mirrored session is refused with an explanation and runs nowhere",
    async (method, leaf) => {
      const { a, b, remote } = await pair();
      const res = await call(a, method, `/api/sessions/${remote.id}${leaf ? `/${leaf}` : ""}`, {
        json: method === "GET" ? undefined : {},
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "remote_unsupported",
        machine: expect.any(String),
      });
      expect(outbound).toEqual([]);
      untouched(a);
      for (const spy of Object.values(b.spies)) expect(spy).not.toHaveBeenCalled();
    },
  );

  test("a machine that dropped off answers unreachable, and nothing runs here", async () => {
    const { a, b, remote } = await pair();
    b.server.stop(true);
    await until(
      () => sessions(a),
      (l) => l.some((s) => s.id === remote.id && s.connection?.state === "disconnected"),
    );
    a.events.length = 0;
    const res = await call(a, "POST", `/api/sessions/${remote.id}/interrupt`);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "machine_unreachable", reason: "disconnected" });
    untouched(a);
  });
});

describe("the preview of a mirrored session (#2767)", () => {
  /** `b` previews `remote` on slot 4100 once started: its launcher finds a dev server on 5173, and
   *  binding emits the `session:preview` frame its mirror on `a` relays. */
  function previewOnMachine(b: Node) {
    const bound: Record<string, SessionPreviewState> = {};
    const ensure = (id: string, devPort: number) => {
      expect(devPort).toBe(5173);
      bound[id] = { previewPort: 4100 };
      b.deps.events.emit("session:preview", { id, previewPort: 4100 });
      return 4100;
    };
    const machine = {
      ensure: mock(ensure),
      findDevPort: mock(async () => 5173),
      stop: spyOn(b.deps.service, "stopPreview").mockReturnValue({ result: "stopped", killed: 1 }),
    };
    spyOn(b.deps.service, "refreshForStop").mockResolvedValue();
    Object.assign(b.deps, {
      preview: { snapshot: () => bound, ensure: machine.ensure },
      previewServe: {
        snapshot: () => Object.fromEntries(Object.keys(bound).map((id) => [id, "ok"])),
      },
      previewLauncher: {
        findDevPort: machine.findDevPort,
        scriptExists: async () => false,
        scriptPath: async () => null,
        ensureScript: async () => null,
        startScript: async () => {},
      },
    });
    return machine;
  }

  test("starts and stops on the machine and opens at the machine's own host and slot", async () => {
    Object.assign(config, { previewHost: "machine.example.ts.net", previewAutoServe: true });
    const { a, b, remote } = await pair();
    const machine = previewOnMachine(b);
    // The coordinator previews a session of its own on the SAME slot number.
    const localEnsure = mock(() => 4100);
    Object.assign(a.deps, {
      preview: { snapshot: () => ({ "local-1": { previewPort: 4100 } }), ensure: localEnsure },
    });

    const relayed: [string, unknown][] = [];
    a.deps.remoteSessions.subscribe((event, data) => relayed.push([event, data]));

    const start = await call(a, "POST", `/api/sessions/${remote.id}/preview/start`, { json: {} });
    expect(start.status).toBe(200);
    expect(await start.json()).toMatchObject({ ok: true, mode: "local", alreadyRunning: true });
    expect(machine.findDevPort).toHaveBeenCalledWith(repo, remote.id);
    expect(machine.ensure).toHaveBeenCalledWith(remote.id, 5173, 5173);
    // The machine's frame reaches dashboards through the mirror, marked as the machine's.
    const frame = await until(
      () => relayed.find(([event]) => event === "session:preview"),
      (f) => f !== undefined,
    );
    expect(frame![1]).toMatchObject({ id: remote.id, host: { instanceId: expect.any(String) } });

    const reach = await call(a, "GET", `/api/sessions/${remote.id}/preview`);
    expect(reach.status).toBe(200);
    expect(await reach.json()).toEqual({
      bound: true,
      url: "https://machine.example.ts.net:4100/",
      unavailable: null,
    });

    const stop = await call(a, "POST", `/api/sessions/${remote.id}/preview/stop`);
    expect(stop.status).toBe(200);
    expect(await stop.json()).toEqual({ killed: 1 });
    expect(machine.stop).toHaveBeenCalledWith(remote.id, "SIGKILL");

    // Nothing of the machine's preview became the coordinator's: no slot bound, no port in its
    // snapshot, no `session:preview` on its own hub (where tailscale serve would pick it up).
    expect(localEnsure).not.toHaveBeenCalled();
    const snapshot = await call(a, "GET", "/api/preview");
    expect(await snapshot.json()).toEqual({ "local-1": { previewPort: 4100 } });
    untouched(a);
  });

  test("a machine that cannot publish previews is explained, never given a URL", async () => {
    Object.assign(config, { previewHost: "machine.example.ts.net", previewAutoServe: true });
    const { a, b, remote } = await pair();
    Object.assign(b.deps, {
      preview: { snapshot: () => ({}) },
      previewServe: { snapshot: () => ({}), permissionDenied: () => true },
    });
    const denied = await call(a, "GET", `/api/sessions/${remote.id}/preview`);
    expect(await denied.json()).toEqual({ bound: false, url: null, unavailable: "serve_denied" });

    config.previewHost = null;
    const unserved = await call(a, "GET", `/api/sessions/${remote.id}/preview`);
    expect(await unserved.json()).toEqual({ bound: false, url: null, unavailable: "not_served" });
    untouched(a);
  });
});

describe("the coordinator's gates hold for forwarded routes", () => {
  test.each([
    ["read", null, 403],
    ["submit", null, 403],
    ["full", "restricted", 404],
  ] as const)(
    "a %s token (%s) is refused before anything is forwarded",
    async (scope, restricted, status) => {
      const { a, b, remote } = await pair();
      const token = a.deps.accessTokens.mint(
        "caller",
        null,
        scope,
        restricted ? [repo] : null,
      ).token;
      for (const [method, leaf] of [
        ["POST", "reply"],
        ["POST", "interrupt"],
        ["GET", "diff"],
      ] as const) {
        const res = await call(a, method, `/api/sessions/${remote.id}/${leaf}`, {
          token,
          json: method === "POST" ? { text: "x" } : undefined,
        });
        expect(res.status).toBe(status);
      }
      expect(outbound).toEqual([]);
      for (const spy of Object.values(b.spies)) expect(spy).not.toHaveBeenCalled();
      untouched(a);
    },
  );

  test("the agent ingress never reaches a mirrored session", async () => {
    const { a, remote } = await pair();
    // Even with a valid ingress key for the mirrored id (#3337), the gate never forwards it.
    const signer = new BrowserTokenSigner(Buffer.alloc(32, 6));
    const ingress = makeAgentIngressApp({ ...a.deps, assistantIngress: signer });
    const res = await ingress.fetch(
      new Request(`http://127.0.0.1/api/sessions/${remote.id}/rename`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [ASSISTANT_INGRESS_HEADER]: signer.sign(remote.id),
        },
        body: JSON.stringify({ name: "hijacked" }),
      }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
    expect(outbound).toEqual([]);
  });

  test("a browser request from a foreign origin is refused before anything is forwarded", async () => {
    const { a, b, remote } = await pair();
    const res = await call(a, "POST", `/api/sessions/${remote.id}/reply`, {
      json: { text: "x" },
      headers: { origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
    expect(outbound).toEqual([]);
    expect(b.spies.reply).not.toHaveBeenCalled();
    untouched(a);
  });

  test("a machine that no longer accepts this server's token never signs the caller out", async () => {
    const { a, b, remote } = await pair();
    b.deps.accessTokens.revoke(b.tokenId);
    const res = await call(a, "POST", `/api/sessions/${remote.id}/interrupt`);
    // 502 either way — refused by the machine, or its link already dropped — and never a 401.
    expect(res.status).toBe(502);
    expect((await res.json()) as { code: string }).toMatchObject({
      code: expect.stringMatching(/^machine_(unauthorized|unreachable)$/),
    });
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(b.spies.interrupt).not.toHaveBeenCalled();
    untouched(a);
  });
});

describe("a session id more than one machine reports", () => {
  const DUP = "0d1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e6";
  test("is refused, never sent to either machine or run here", async () => {
    const store = new SessionStore(":memory:");
    const accessTokens = new AccessTokenService(store);
    const service = { archive: async () => 0, operatorReply: async () => true };
    const archive = spyOn(service, "archive");
    const deps = {
      store,
      events: new EventHub(),
      service,
      accessTokens,
      remoteSessions: { has: () => true, route: () => null },
      usageLimits: {},
    } as unknown as AppDeps;
    const { token } = accessTokens.mint("caller", null, "full", null);
    for (const method of ["DELETE", "POST"]) {
      const res = await makeApp(deps).fetch(
        new Request(`http://localhost/api/sessions/${DUP}${method === "POST" ? "/reply" : ""}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: "x" }),
        }),
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "remote_ambiguous" });
    }
    const form = new FormData();
    form.append("file", new File(["x"], "x.txt", { type: "text/plain" }));
    const upload = await makeApp(deps).fetch(
      new Request(`http://localhost/api/uploads?session=${DUP}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: form,
      }),
    );
    expect(upload.status).toBe(409);
    expect(await upload.json()).toMatchObject({ code: "remote_ambiguous" });
    expect(archive).not.toHaveBeenCalled();
    expect(outbound).toEqual([]);
  });
});

describe("clear-merged across machines", () => {
  test("one outcome per machine, and a partial result when a machine is down", async () => {
    const a = startNode();
    const b = startNode();
    const c = startNode();
    const local = startSession(a, "on-a");
    const onB = startSession(b, "on-b");
    const onC = startSession(c, "on-c");
    for (const [node, s] of [
      [a, local],
      [b, onB],
      [c, onC],
    ] as const)
      node.merged.add(s.id);
    await connectWith(a, b, onB);
    await connectWith(a, c, onC);
    c.server.stop(true);
    await until(
      () => sessions(a),
      (l) => l.some((s) => s.id === onC.id && s.connection?.state === "disconnected"),
    );

    const preview = (await (await call(a, "GET", "/api/sessions/clear-merged")).json()) as {
      ids: string[];
      machines: { name: string; ok: boolean; reason?: string; ids: string[] }[];
    };
    expect(preview.ids).toEqual([local.id, onB.id]);
    expect(preview.machines.map(({ ok, reason, ids }) => ({ ok, reason, ids }))).toEqual([
      { ok: true, reason: undefined, ids: [onB.id] },
      { ok: false, reason: "disconnected", ids: [] },
    ]);

    const res = await call(a, "POST", "/api/sessions/clear-merged", {
      json: { ids: [local.id, onB.id, onC.id] },
    });
    const result = (await res.json()) as {
      cleared: string[];
      partial: boolean;
      machines: { ok: boolean; reason?: string; requested: string[]; cleared: string[] }[];
    };
    expect(res.status).toBe(200);
    expect(result.cleared).toEqual([local.id, onB.id]);
    expect(result.partial).toBe(true);
    expect(
      result.machines.map(({ ok, reason, requested, cleared }) => ({
        ok,
        reason,
        requested,
        cleared,
      })),
    ).toEqual([
      { ok: true, reason: undefined, requested: [onB.id], cleared: [onB.id] },
      { ok: false, reason: "disconnected", requested: [onC.id], cleared: [] },
    ]);
    expect(a.spies.archiveMany).toHaveBeenCalledWith([local.id], "merged");
    expect(b.spies.archiveMany).toHaveBeenCalledWith([onB.id], "merged");
  });

  test("a machine asked with host=local clears only its own sessions", async () => {
    const { a, b, remote } = await pair();
    b.merged.add(remote.id);
    const res = await call(a, "POST", "/api/sessions/clear-merged?host=local", {
      json: { ids: [remote.id] },
    });
    expect(await res.json()).toEqual({ cleared: [], leftovers: 0, partial: false, machines: [] });
    expect(outbound).toEqual([]);
    expect(b.spies.archiveMany).not.toHaveBeenCalled();
  });
});

describe("the literal routes under /api/sessions stay this server's", () => {
  test("clear-merged, done and archived answer here even if a mirror claims those ids", async () => {
    const store = new SessionStore(":memory:");
    const accessTokens = new AccessTokenService(store);
    const service = {
      leftovers: () => [],
      leftoverProbesUnavailable: () => false,
      archiveMany: async () => ({ cleared: [], leftovers: 0 }),
    };
    // A mirror that would claim ANY id — as one fed by a machine reporting `clear-merged`.
    const route = { host: { instanceId: "m", name: "Rogue", platform: "linux" }, target: null };
    const deps = {
      store,
      events: new EventHub(),
      service,
      accessTokens,
      remoteSessions: {
        has: () => true,
        route: () => route,
        machines: () => [],
        list: () => [],
      },
      usageLimits: {},
    } as unknown as AppDeps;
    const { token } = accessTokens.mint("caller", null, "full", null);
    const call = (method: string, path: string) =>
      makeApp(deps).fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(method === "POST" ? { body: JSON.stringify({ ids: [] }) } : {}),
        }),
      );
    for (const [method, path] of [
      ["GET", "/api/sessions/clear-merged"],
      ["POST", "/api/sessions/clear-merged"],
      ["GET", "/api/sessions/done"],
      ["GET", "/api/sessions/archived"],
    ] as const) {
      const res = await call(method, path);
      expect([method, path, res.status]).toEqual([method, path, 200]);
      expect(await res.json()).not.toMatchObject({ code: "remote_unsupported" });
    }
    expect(outbound).toEqual([]);
  });
});
