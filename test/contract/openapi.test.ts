import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import { config } from "../../src/config";
import { firstRun } from "../../src/first-run";
import { SESSION_COOKIE } from "../../src/operator-auth";
import { RESIZE_PREFIX } from "../../src/operator-activity";
import { VIEW_PREFIX } from "../../src/operator-assistant-view";
import { SANDBOX_PROFILES } from "../../src/sandbox";
import { PTY_GONE_CODE, PTY_SUPERSEDED_CODE, type AppDeps } from "../../src/server";
import { TOKEN_SCOPES } from "../../src/token-scopes";
import { AGENT_PROVIDERS, DISPATCH_STATES, EFFORTS } from "../../src/types";
import { WorktreeMissingBaseError } from "../../src/worktree";
import { GhPermissionRequestService, type GhGrantResult } from "../../src/gh-grant";
import { SharedRepoRequestService, type SharedRepoGrantResult } from "../../src/shared-repo-grant";
import { CiRestartHolds } from "../../src/ci-restart-hold";
import { steeringTrend, type SteeringReport } from "../../src/steering-core";
import type { ImportReport } from "../../scripts/import-stats-from-backups";
import type { StatsImportSnapshot } from "../../src/stats-import";
import type { StuckReport } from "../../src/stuck-report-core";
import { StatusPoller } from "../../src/poller";
import type { PendingAsk } from "../../src/ask-user-question";
import type { PositionedPaneHistory } from "../../src/herdr";
import type { NativeAttentionQuestion, NativeQuestionDetail } from "../../src/session-attention";
import { validateHookEvent } from "../../src/hooks-ingest";
import { CodexCapacityGate } from "../../src/codex-capacity";
import { planReleaseFingerprint } from "../../src/plan-approval";
import { collectProviderHandoff } from "../../src/provider-handoff";
import { gate as approvedGate } from "./plan-fixtures";
import type {
  RemoteCancelResult,
  RemoteDispatchView,
  RemoteOutcome,
} from "../../src/remote-instances/dispatch";
import { FEDERATION_API_VERSION, instanceIdentity } from "../../src/remote-instances/identity";
import type { Placement } from "../../src/remote-instances/placement";
import type {
  RemoteInstanceService,
  RemoteInstanceSummary,
} from "../../src/remote-instances/service";
import * as composeFx from "./compose-fixtures";
import * as fx from "./event-fixtures";
import * as mergeFx from "./merge-fixtures";
import {
  bearer,
  collectEvents,
  coverage,
  declaredEvents,
  declaredOperations,
  HTTP_METHODS,
  loadContract,
  login,
  mintToken,
  restoreAuth,
  securedOperations,
  startContractServer,
  validateEvent,
  validateRequest,
  validateResponse,
  withAuth,
  type ContractServer,
  type Operation,
  type ResponseDecl,
} from "./harness";
import { operationTemplate, streamOwnedEvents, streamOwnedPaths } from "./stream-blocks";

let s: ContractServer;
let cookie: string;
let token: string;
let tokenId: string;

beforeAll(async () => {
  await withAuth();
  s = startContractServer();
  cookie = await login(s);
  ({ token, id: tokenId } = await mintToken(s, cookie));
});
afterAll(() => {
  try {
    s?.stop();
  } finally {
    restoreAuth();
  }
});

describe("health", () => {
  test("GET /api/health is public and matches the contract", async () => {
    const res = await fetch(`${s.baseUrl}/api/health`);
    const body = (await validateResponse("GET", "/api/health", res)) as {
      ok: boolean;
      version: string;
    };
    expect(body.ok).toBe(true);
    expect(body.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("declaredOperations ignores path-level parameters", () => {
    const c = loadContract();
    const before = declaredOperations().length;
    (c.paths["/api/health"] as Record<string, unknown>).parameters = [{ name: "x", in: "query" }];
    try {
      expect(declaredOperations().length).toBe(before);
    } finally {
      delete (c.paths["/api/health"] as Record<string, unknown>).parameters;
    }
  });
});

describe("pairing", () => {
  test("operator invitation is public to redeem exactly once", async () => {
    const invitation = await fetch(`${s.baseUrl}/api/pairing-codes`, {
      method: "POST",
      headers: { cookie },
    });
    const { code } = (await validateResponse("POST", "/api/pairing-codes", invitation)) as {
      code: string;
    };
    const pair = () =>
      fetch(`${s.baseUrl}/api/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, deviceName: "Contract phone", platform: "android" }),
      });
    const paired = await pair();
    const body = (await validateResponse("POST", "/api/pair", paired)) as {
      token: string;
      entry: { id: string; scope: string };
    };
    expect(paired.status).toBe(201);
    expect(body.entry.scope).toBe("full");
    const replay = await pair();
    await validateResponse("POST", "/api/pair", replay);
    expect(replay.status).toBe(401);
    const big = await fetch(`${s.baseUrl}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, deviceName: "x".repeat(2000) }),
    });
    await validateResponse("POST", "/api/pair", big);
    expect(big.status).toBe(413);
    await fetch(`${s.baseUrl}/api/access-tokens/${body.entry.id}`, {
      method: "DELETE",
      headers: bearer(body.token),
    });
  });
  test("pairing errors conform to the contract", async () => {
    const forbidden = await fetch(`${s.baseUrl}/api/pairing-codes`, {
      method: "POST",
      headers: bearer(token),
    });
    await validateResponse("POST", "/api/pairing-codes", forbidden);
    expect(forbidden.status).toBe(403);
    const bad = await fetch(`${s.baseUrl}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    await validateResponse("POST", "/api/pair", bad);
    expect(bad.status).toBe(400);
    // The same bounded window as production; no sleeps or clock-sensitive expiry needed.
    let last: Response | undefined;
    for (let i = 0; i < 11; i++) {
      last = await fetch(`${s.baseUrl}/api/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "invalid" }),
      });
    }
    await validateResponse("POST", "/api/pair", last!);
    expect(last!.status).toBe(429);
  });
});

describe("instance", () => {
  test("GET /api/instance matches the contract and keeps its id", async () => {
    const read = async () => {
      const res = await fetch(`${s.baseUrl}/api/instance`, { headers: bearer(token) });
      return (await validateResponse("GET", "/api/instance", res)) as {
        instanceId: string;
        federationApi: number;
        pushRelay: boolean;
      };
    };
    const first = await read();
    expect(first.instanceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.federationApi).toBe(FEDERATION_API_VERSION);
    expect(first.pushRelay).toBe(true);
    expect((await read()).instanceId).toBe(first.instanceId);
  });

  // Both arms of the nullable `capabilities` (#2770): null before the first probe, then a report.
  test("GET /api/instance carries the capability report once a probe finished", async () => {
    const read = async () => {
      const res = await fetch(`${s.baseUrl}/api/instance`, { headers: bearer(token) });
      return (await validateResponse("GET", "/api/instance", res)) as {
        capabilities: { stale: boolean; checks: { id: string; ok: boolean }[] } | null;
      };
    };
    expect((await read()).capabilities).toBeNull();
    await s.deps.capabilities!.refresh();
    const { capabilities } = await read();
    expect(capabilities?.stale).toBe(false);
    expect(capabilities?.checks).toHaveLength(13);
    expect(capabilities?.checks.find((c) => c.id === "agent:claude")?.ok).toBe(true);
  });
});

describe("auth", () => {
  test("POST /api/login rejects a wrong password", async () => {
    const res = await fetch(`${s.baseUrl}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "nope" }),
    });
    await validateResponse("POST", "/api/login", res);
    expect(res.status).toBe(401);
  });

  test("POST /api/login 413 (oversized body) and 429 (attempt budget) conform", async () => {
    const login = (password: string) =>
      fetch(`${s.baseUrl}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
    try {
      const big = await login("x".repeat(5000));
      await validateResponse("POST", "/api/login", big);
      expect(big.status).toBe(413);
      let last: Response | undefined;
      for (let i = 0; i < 10; i++) last = await login("nope");
      await validateResponse("POST", "/api/login", last!);
      expect(last!.status).toBe(429);
    } finally {
      s.deps.loginAttempts = undefined; // fresh budget for any later login in this file
    }
  });

  test("bearer token passes the gate; no credential is 401", async () => {
    const ok = await fetch(`${s.baseUrl}/api/settings`, { headers: bearer(token) });
    expect(ok.status).toBe(200);
    const anon = await fetch(`${s.baseUrl}/api/settings`);
    expect(anon.status).toBe(401);
  });

  test("GET /api/access-tokens lists with cookie, 403 with bearer", async () => {
    const list = await fetch(`${s.baseUrl}/api/access-tokens`, { headers: { cookie } });
    const body = (await validateResponse("GET", "/api/access-tokens", list)) as {
      tokens: { id: string }[];
    };
    expect(body.tokens.some((t) => t.id === tokenId)).toBe(true);
    const viaBearer = await fetch(`${s.baseUrl}/api/access-tokens`, { headers: bearer(token) });
    await validateResponse("GET", "/api/access-tokens", viaBearer);
    expect(viaBearer.status).toBe(403);
  });

  test("POST /api/access-tokens rejects unknown fields (400) and bearer callers (403)", async () => {
    const bad = await fetch(`${s.baseUrl}/api/access-tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "x", nope: 1 }),
    });
    await validateResponse("POST", "/api/access-tokens", bad);
    expect(bad.status).toBe(400);
    const viaBearer = await fetch(`${s.baseUrl}/api/access-tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token) },
      body: JSON.stringify({ name: "x" }),
    });
    await validateResponse("POST", "/api/access-tokens", viaBearer);
    expect(viaBearer.status).toBe(403);
  });

  test("GET /api/me returns backend identity and current token grants without secrets", async () => {
    const { instanceId, name } = instanceIdentity(s.deps.store);
    for (const headers of [bearer(token), { cookie }]) {
      const res = await fetch(`${s.baseUrl}/api/me`, { headers });
      const body = (await validateResponse("GET", "/api/me", res)) as {
        backend: { instanceId: string; name: string };
        access?: { tokenId: string; repoPaths: string[] | null };
      };
      expect(res.status).toBe(200);
      expect(body.backend).toEqual({ instanceId, name });
      if ("cookie" in headers) expect(body.access).toBeUndefined();
      else expect(body.access).toMatchObject({ tokenId, repoPaths: null });
    }
  });

  test("PATCH /api/access-tokens/{id} changes grants only with an operator session", async () => {
    const { id, token: editable } = await mintToken(s, cookie, "editable");
    for (const [path, headers, body, status] of [
      [id, { cookie }, { repoPaths: [] }, 200],
      [id, { cookie }, { scope: "full" }, 400],
      [id, bearer(editable), { repoPaths: null }, 403],
      ["missing", { cookie }, { repoPaths: [] }, 404],
    ] as const) {
      const res = await fetch(`${s.baseUrl}/api/access-tokens/${path}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(status);
      await validateResponse("PATCH", "/api/access-tokens/{id}", res);
    }
    const res = await fetch(`${s.baseUrl}/api/me`, { headers: bearer(editable) });
    const body = (await validateResponse("GET", "/api/me", res)) as {
      access: { repoPaths: string[] };
    };
    expect(body.access.repoPaths).toEqual([]);
  });

  test("DELETE /api/access-tokens/{id} revokes once, then 404", async () => {
    const { id } = await mintToken(s, cookie, "to revoke");
    const viaBearer = await fetch(`${s.baseUrl}/api/access-tokens/${id}`, {
      method: "DELETE",
      headers: bearer(token),
    });
    await validateResponse("DELETE", "/api/access-tokens/{id}", viaBearer);
    expect(viaBearer.status).toBe(403);
    const del = await fetch(`${s.baseUrl}/api/access-tokens/${id}`, {
      method: "DELETE",
      headers: { cookie },
    });
    await validateResponse("DELETE", "/api/access-tokens/{id}", del);
    expect(del.status).toBe(200);
    const again = await fetch(`${s.baseUrl}/api/access-tokens/${id}`, {
      method: "DELETE",
      headers: { cookie },
    });
    await validateResponse("DELETE", "/api/access-tokens/{id}", again);
    expect(again.status).toBe(404);
  });

  test("DELETE /api/access-tokens/{id}: a bearer may revoke ITSELF", async () => {
    // The native client's logout: it holds the token and no cookie. Minted through the cookie
    // route, then destroyed by its own bearer — the one token-management call a bearer may make.
    const throwaway = await mintToken(s, cookie, "self-revoking client");
    const res = await fetch(`${s.baseUrl}/api/access-tokens/${throwaway.id}`, {
      method: "DELETE",
      headers: bearer(throwaway.token),
    });
    const body = (await validateResponse("DELETE", "/api/access-tokens/{id}", res)) as {
      ok: boolean;
    };
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    // The credential is dead on the very next request — no restart.
    const after = await fetch(`${s.baseUrl}/api/me`, { headers: bearer(throwaway.token) });
    expect(after.status).toBe(401);
  });

  test("POST /api/logout clears the cookie session", async () => {
    const throwaway = await login(s);
    const res = await fetch(`${s.baseUrl}/api/logout`, {
      method: "POST",
      headers: { cookie: throwaway },
    });
    await validateResponse("POST", "/api/logout", res);
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    const clearedPair = setCookie.split(";")[0] ?? "";
    expect(clearedPair.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    expect(setCookie).toContain("Max-Age=0");
    // The session cookie is stateless — operator-auth.ts documents there is no server-side
    // revocation list, so logout only instructs the client to overwrite the cookie with the
    // empty value above; it does not invalidate the old signed value itself (a client still
    // sending `throwaway` would stay authenticated). A client that honors the Set-Cookie
    // instruction and sends the cleared pair back is unauthenticated.
    const after = await fetch(`${s.baseUrl}/api/settings`, { headers: { cookie: clearedPair } });
    expect(after.status).toBe(401);
  });
});

describe("settings", () => {
  test("GET /api/settings reflects firstRunPending", async () => {
    firstRun.pending = true;
    try {
      const res = await fetch(`${s.baseUrl}/api/settings`, { headers: bearer(token) });
      const body = (await validateResponse("GET", "/api/settings", res)) as {
        firstRunPending: boolean;
      };
      expect(body.firstRunPending).toBe(true);
    } finally {
      firstRun.pending = false;
    }
  });

  test("PUT /api/settings repoRoot resolves first run; bad path is 400", async () => {
    const child = join(s.tmpRoot, "workspace");
    mkdirSync(child, { recursive: true });
    firstRun.pending = true;
    try {
      const ok = await fetch(`${s.baseUrl}/api/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...bearer(token) },
        body: JSON.stringify({ repoRoot: child }),
      });
      const body = (await validateResponse("PUT", "/api/settings", ok)) as { repoRoot: string };
      expect(body.repoRoot).toBe(child);
      expect(firstRun.pending).toBe(false);

      const bad = await fetch(`${s.baseUrl}/api/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...bearer(token) },
        body: JSON.stringify({ repoRoot: join(s.tmpRoot, "does-not-exist") }),
      });
      await validateResponse("PUT", "/api/settings", bad);
      expect(bad.status).toBe(400);
    } finally {
      config.repoRoot = s.tmpRoot;
      firstRun.pending = false;
    }
  });
});

describe("sessions", () => {
  /** POST a standard create body. Each test gets its own session so none depends on another
   *  test having run (or on the order they run in). */
  async function post(body: Record<string, unknown>): Promise<Response> {
    return fetch(`${s.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token) },
      body: JSON.stringify({ repoPath: s.validRepo, baseBranch: "main", ...body }),
    });
  }

  async function createSession(prompt: string): Promise<{ id: string; desig: string }> {
    const res = await post({ prompt });
    const body = (await validateResponse("POST", "/api/sessions", res)) as {
      id: string;
      desig: string;
    };
    expect(res.status).toBe(201);
    return body;
  }

  test("POST /api/sessions creates (201) and rejects bad input (400)", async () => {
    const created = await createSession("contract");
    expect(created.id).toBeTruthy();

    const bad = await fetch(`${s.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token) },
      body: JSON.stringify({ repoPath: "/etc", baseBranch: "main", prompt: "x" }),
    });
    await validateResponse("POST", "/api/sessions", bad);
    expect(bad.status).toBe(400);
  });

  test("POST /api/sessions afterSession: held (200), unknown (404), unlanded archive (409)", async () => {
    const pred = await createSession("predecessor");
    const held = await post({ prompt: "dependent", afterSession: pred.desig });
    const body = (await validateResponse("POST", "/api/sessions", held)) as {
      id: string;
      reason?: string;
    };
    expect(held.status).toBe(200);
    expect(body.reason).toBe("after");
    s.deps.store.removeHeldTask(body.id);

    const missing = await post({ prompt: "dependent", afterSession: "TASK-99999" });
    await validateResponse("POST", "/api/sessions", missing);
    expect(missing.status).toBe(404);

    const gone = await createSession("abandoned predecessor");
    s.deps.store.archive(gone.id, "operator");
    const dead = await post({ prompt: "dependent", afterSession: gone.id });
    await validateResponse("POST", "/api/sessions", dead);
    expect(dead.status).toBe(409);
  });

  test("POST /api/sessions is 409 while first run is pending", async () => {
    firstRun.pending = true;
    try {
      const res = await post({ prompt: "x" });
      await validateResponse("POST", "/api/sessions", res);
      expect(res.status).toBe(409);
    } finally {
      firstRun.pending = false;
    }
  });

  test("accepts the six create fields milestone 3 declared", async () => {
    const body = {
      repoPath: s.validRepo,
      baseBranch: "main",
      prompt: "declared create fields",
      research: false,
      epicAuthoring: false,
      mergeTrainPrs: [],
      attachmentNames: [],
      launchUiState: {
        researchChecked: false,
        planGateChecked: false,
        autopilotChecked: false,
      },
      issueRef: { number: 1, url: "https://example.test/i/1", title: "t", body: "" },
    };
    // Validate the request too: the server already accepts these fields, so a 201 alone
    // cannot catch a missing declaration in the generated client's contract.
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    ajv.addSchema(loadContract() as unknown as object, "contract");
    const validate = ajv.compile({ $ref: "contract#/components/schemas/CreateSessionRequest" });
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...body, issueRef: { number: 1, url: body.issueRef.url, title: "t" } })).toBe(
      false,
    );
    expect(validate({ ...body, launchUiState: { source: "contract-test" } })).toBe(false);

    const res = await fetch(`${s.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token) },
      body: JSON.stringify(body),
    });
    // 201 proves ALLOWED_KEYS took every field; an unknown key would answer 400.
    expect(res.status).toBe(201);
    await validateResponse("POST", "/api/sessions", res);
  });

  test("declares and accepts the spawn-id request header", async () => {
    expect(loadContract().paths["/api/sessions"]!.post).toMatchObject({
      parameters: expect.arrayContaining([
        {
          name: "X-Shepherd-Spawn-Id",
          in: "header",
          required: false,
          schema: { type: "string" },
          description: expect.any(String),
        },
      ]),
    });
    const res = await fetch(`${s.baseUrl}/api/sessions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...bearer(token),
        "X-Shepherd-Spawn-Id": crypto.randomUUID(),
      },
      body: JSON.stringify({ repoPath: s.validRepo, baseBranch: "main", prompt: "spawn id" }),
    });
    expect(res.status).toBe(201);
    await validateResponse("POST", "/api/sessions", res);
  });

  // The usage-hold gate (config.usageHoldEnabled defaults on, usageHoldPct 80): shouldHold()
  // compares max(session5h.pct, week.pct) against the threshold, so lifting the stubbed 5h
  // window above it queues the task (200 HeldTask) instead of spawning. `force: true` is the
  // client's documented override and must still spawn (201).
  test("POST /api/sessions holds (200) over the usage threshold; force spawns anyway (201)", async () => {
    const saved = s.stubs.usageLimits.limits;
    s.stubs.usageLimits.limits = (now: number) => ({
      ...saved(now),
      session5h: { pct: config.usageHoldPct + 5, resetAt: now + 3_600_000 },
    });
    let heldId: string | null = null;
    try {
      const res = await post({ prompt: "held" });
      const body = (await validateResponse("POST", "/api/sessions", res)) as {
        held: boolean;
        id: string;
      };
      expect(res.status).toBe(200);
      expect(body.held).toBe(true);
      heldId = body.id;

      const forced = await post({ prompt: "forced", force: true });
      const created = (await validateResponse("POST", "/api/sessions", forced)) as { id: string };
      expect(forced.status).toBe(201);
      expect(created.id).toBeTruthy();
    } finally {
      s.stubs.usageLimits.limits = saved;
      // A held task is a row in held_tasks, not a session — it never shows up in
      // GET /api/sessions — but drop it anyway so the store is left as we found it.
      if (heldId) s.deps.store.removeHeldTask(heldId);
    }
  });

  // createErrorResponse maps a missing base ref to 422; the service reaches it through
  // worktree.ensureBaseRef, the first worktree call on the create path.
  test("POST /api/sessions is 422 when the base ref is missing", async () => {
    const saved = s.stubs.worktree.ensureBaseRef;
    s.stubs.worktree.ensureBaseRef = async () => {
      throw new WorktreeMissingBaseError("no-such-branch");
    };
    try {
      const res = await post({ prompt: "missing base" });
      await validateResponse("POST", "/api/sessions", res);
      expect(res.status).toBe(422);
    } finally {
      s.stubs.worktree.ensureBaseRef = saved;
    }
  });

  // Readiness at acceptance (#2770): the harness probes a fixed Linux host (src: test/contract/
  // deps.ts), so platform:linux is met and xcode is not — refused with its reason, nothing spawned.
  test("POST /api/sessions checks requirements: met spawns (201), missing is 422", async () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    ajv.addSchema(loadContract() as unknown as object, "contract");
    const validate = ajv.compile({ $ref: "contract#/components/schemas/CreateSessionRequest" });
    const body = { repoPath: s.validRepo, baseBranch: "main", prompt: "needs linux" };
    expect(validate({ ...body, requirements: ["platform:linux"] })).toBe(true);

    const met = await post({ prompt: "needs linux", requirements: ["platform:linux"] });
    await validateResponse("POST", "/api/sessions", met);
    expect(met.status).toBe(201);

    const before = s.deps.store.list().length;
    const missing = await post({ prompt: "needs xcode", requirements: ["xcode"] });
    const refused = (await validateResponse("POST", "/api/sessions", missing)) as {
      code: string;
      missing: unknown[];
    };
    expect(missing.status).toBe(422);
    expect(refused.code).toBe("missing_capabilities");
    expect(refused.missing).toEqual([{ capability: "xcode", reason: "other_platform" }]);
    expect(s.deps.store.list().length).toBe(before);
  });

  // Anything else create throws is a downstream failure: 502.
  test("POST /api/sessions is 502 when the spawn fails", async () => {
    const saved = s.stubs.herdr.start;
    s.stubs.herdr.start = async () => {
      throw new Error("boom");
    };
    try {
      const res = await post({ prompt: "spawn fails" });
      await validateResponse("POST", "/api/sessions", res);
      expect(res.status).toBe(502);
    } finally {
      s.stubs.herdr.start = saved;
    }
  });

  // #2763: a create with a target is handed to the remote dispatcher; each of its outcomes keeps
  // to the declared shapes. The dispatcher is stubbed — the network side is covered end to end in
  // test/server-remote-dispatch.test.ts.
  test("POST /api/sessions with a target starts (201), holds (200), refuses (422), fails its attachments (502), is unknown (504) or was canceled (409) on the machine", async () => {
    const host = {
      instanceId: "0b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d",
      name: "MacBook",
      platform: "macos",
    };
    const machineSession = await createSession("on the machine");
    const outcomes: RemoteOutcome[] = [
      {
        kind: "started",
        session: {
          ...machineSession,
          id: "remote-1",
          host,
          connection: { state: "connected", since: 1 },
        },
      },
      { kind: "held", id: "held-1", count: 2, host },
      { kind: "rejected", host, reason: "base missing", remoteStatus: 422, remoteCode: null },
      { kind: "unknown", host, dispatchKey: "key-1" },
      { kind: "upload_failed", host, reason: "attachment 1 of 1: the machine answered 413" },
      { kind: "canceled", host },
      { kind: "cancel_pending", host },
      // #2775: it waits here for the machine — answered like a hold, `waiting` and the dispatch added.
      {
        kind: "waiting",
        count: 1,
        dispatch: {
          id: "d-wait",
          state: "waiting",
          host,
          summary: "remote",
          createdAt: 1,
          updatedAt: 1,
          readiness: { state: "offline", status: "timeout" },
          alternatives: [],
        },
      },
      { kind: "refused", code: "remote_target_unavailable", reason: "timeout" },
    ];
    const savedForge = s.stubs.resolveForge.forge;
    s.stubs.resolveForge.forge = { slug: "acme/app" };
    // The named machine must fit before anything is handed over (#2772): connected, released, the
    // project checked out.
    const machine: RemoteInstanceSummary = {
      instanceId: host.instanceId,
      name: host.name,
      label: null,
      reportedName: host.name,
      url: "http://mac.test",
      tokenHint: null,
      createdAt: 1,
      status: "connected",
      reason: null,
      checkedAt: 1,
      lastSeenAt: 1,
      info: {
        version: "2.2.0",
        federationApi: FEDERATION_API_VERSION,
        platform: "macos",
        arch: "arm64",
      },
      projects: ["acme/app"],
      capabilities: null,
      released: true,
    };
    const savedInstances = s.deps.remoteInstances;
    s.deps.remoteInstances = {
      list: () => [machine],
      get: () => machine,
      refreshLoads: async () => {},
    } as unknown as RemoteInstanceService;
    try {
      for (const outcome of outcomes) {
        s.deps.remoteDispatch = {
          submit: async () => outcome,
          list: () => [],
          cancel: async () => ({ kind: "not_found" }),
        } as unknown as NonNullable<typeof s.deps.remoteDispatch>;
        const body = { prompt: "remote", target: { instanceId: host.instanceId } };
        validateRequest("POST", "/api/sessions", {
          repoPath: s.validRepo,
          baseBranch: "main",
          ...body,
        });
        const res = await post(body);
        const answer = (await validateResponse("POST", "/api/sessions", res)) as Record<
          string,
          unknown
        >;
        if (outcome.kind !== "refused") expect(answer.host).toEqual(host);
      }
    } finally {
      s.deps.remoteDispatch = undefined;
      s.deps.remoteInstances = savedInstances;
      s.stubs.resolveForge.forge = savedForge;
    }
  });

  // #2772: a coordinator sends its record of the choice with a task it placed here; the body
  // matches the contract and the session keeps the record.
  test("POST /api/sessions keeps a coordinator's placement record for a task targeted here", async () => {
    const identity = await fetch(`${s.baseUrl}/api/instance`, { headers: bearer(token) });
    const { instanceId, name } = (await identity.json()) as { instanceId: string; name: string };
    const placement: Placement = {
      mode: "auto",
      target: { instanceId, name, platform: "linux" },
      requirements: [],
      basis: "load",
      preferred: null,
      by: { instanceId: "0b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d", name: "MacBook" },
      decidedAt: 1,
      load: {
        state: "diverted",
        preferredHost: { instanceId: "other", name: "Busy host", platform: "linux" },
        preferredReport: {
          sampledAt: 1,
          ageMs: 0,
          stale: false,
          load1: 9.6,
          cpuCount: 8,
          runningSessions: 4,
        },
        selectedReport: {
          sampledAt: 1,
          ageMs: 0,
          stale: false,
          load1: 2.4,
          cpuCount: 8,
          runningSessions: 1,
        },
      },
    };
    const body = { prompt: "placed here", target: { instanceId }, placement };
    validateRequest("POST", "/api/sessions", {
      repoPath: s.validRepo,
      baseBranch: "main",
      ...body,
    });
    const res = await post(body);
    const created = (await validateResponse("POST", "/api/sessions", res)) as { id: string };
    expect(res.status).toBe(201);
    expect(s.deps.store.get(created.id)?.launchMetadata?.placement).toEqual(placement);
    // #2776: clients read the record from the session listing as `launchMetadata.placement`.
    const listed = (await validateResponse(
      "GET",
      "/api/sessions",
      await fetch(`${s.baseUrl}/api/sessions`, { headers: bearer(token) }),
    )) as { id: string; launchMetadata?: { placement?: Placement } }[];
    expect(listed.find((x) => x.id === created.id)?.launchMetadata?.placement).toEqual(placement);
  });

  // #2772: the preview of the automatic machine choice — not active without machines, the target
  // and its reason, or what the create would refuse; a bad body is 400, another repo 403.
  test("POST /api/placement previews the machine choice (200), refuses bad input (400) and other repos (403)", async () => {
    const preview = (body: unknown, auth = bearer(token)) =>
      fetch(`${s.baseUrl}/api/placement`, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify(body),
      });
    const check = async (body: Record<string, unknown>, status: number) => {
      validateRequest("POST", "/api/placement", body);
      const res = await preview(body);
      const answer = await validateResponse("POST", "/api/placement", res);
      expect(res.status).toBe(status);
      return answer as Record<string, unknown>;
    };

    expect(await check({ repoPath: s.validRepo }, 200)).toEqual({ active: false });

    const machine: RemoteInstanceSummary = {
      instanceId: "0b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d",
      name: "MacBook",
      label: null,
      reportedName: "MacBook",
      url: "http://mac.test",
      tokenHint: null,
      createdAt: 1,
      status: "connected",
      reason: null,
      checkedAt: 1,
      lastSeenAt: 1,
      info: {
        version: "2.2.0",
        federationApi: FEDERATION_API_VERSION,
        platform: "macos",
        arch: "arm64",
      },
      projects: ["acme/app"],
      capabilities: {
        vocabulary: 1,
        probedAt: 1,
        ageMs: 1_000,
        stale: false,
        checks: [{ id: "xcode", ok: true, reason: null, detail: "16.4 (16F6)" }],
      },
      released: true,
    };
    const savedInstances = s.deps.remoteInstances;
    const savedForge = s.stubs.resolveForge.forge;
    s.deps.remoteInstances = {
      list: () => [machine],
      get: () => machine,
      refreshLoads: async () => {},
    } as unknown as RemoteInstanceService;
    s.stubs.resolveForge.forge = { slug: "acme/app" };
    try {
      const placed = await check({ repoPath: s.validRepo, requirements: ["xcode"] }, 200);
      expect(placed).toMatchObject({
        active: true,
        placement: { mode: "auto", basis: "requirements", target: { name: "MacBook" } },
      });
      // #2776: what Run on may name — this instance first, then the machine with the project.
      expect((placed.machines as { name: string }[]).map((h) => h.name)).toEqual([
        (placed.placement as { by: { name: string } }).by.name,
        "MacBook",
      ]);
      const refused = await check({ repoPath: s.validRepo, requirements: ["android-sdk"] }, 200);
      expect(refused).toMatchObject({
        active: true,
        refusal: { code: "no_suitable_machine", missing: ["android-sdk"] },
      });
      // Asleep (#2775): the task would wait for it, nothing else fits.
      machine.status = "unreachable";
      machine.reason = "timeout";
      const waits = await check({ repoPath: s.validRepo, requirements: ["xcode"] }, 200);
      expect(waits).toMatchObject({
        active: true,
        placement: { target: { name: "MacBook" } },
        wait: { status: "timeout", alternatives: [] },
      });
    } finally {
      s.deps.remoteInstances = savedInstances;
      s.stubs.resolveForge.forge = savedForge;
    }

    const bad = await preview({ repoPath: s.validRepo, requirements: ["arch:x64"] });
    await validateResponse("POST", "/api/placement", bad);
    expect(bad.status).toBe(400);

    // A token restricted to no repository may not preview this one.
    const { id, token: restricted } = await mintToken(s, cookie, "no repos");
    await fetch(`${s.baseUrl}/api/access-tokens/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ repoPaths: [] }),
    });
    const denied = await preview({ repoPath: s.validRepo }, bearer(restricted));
    await validateResponse("POST", "/api/placement", denied);
    expect(denied.status).toBe(403);
  });

  // #2773: the task's requirements read from its description — skipped while it cannot change the
  // choice, otherwise what the helper answered, as data; a bad body is 400, another repo 403.
  test("POST /api/requirements/derive reads a task's requirements (200), refuses bad input (400) and other repos (403)", async () => {
    const derive = (body: unknown, auth = bearer(token)) =>
      fetch(`${s.baseUrl}/api/requirements/derive`, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify(body),
      });
    const check = async (body: Record<string, unknown>, status: number) => {
      validateRequest("POST", "/api/requirements/derive", body);
      const res = await derive(body);
      const answer = await validateResponse("POST", "/api/requirements/derive", res);
      expect(res.status).toBe(status);
      return answer as Record<string, unknown>;
    };
    const task = {
      repoPath: s.validRepo,
      prompt: "Implementiere die Ansicht in der iOS-App",
      issue: { title: "iOS: Einstellungen", body: "Die Ansicht fehlt." },
    };

    expect(await check(task, 200)).toEqual({ status: "skipped" });

    const machine = {
      instanceId: "0b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d",
      name: "MacBook",
      label: null,
      reportedName: "MacBook",
      url: "http://mac.test",
      tokenHint: null,
      createdAt: 1,
      status: "connected",
      reason: null,
      checkedAt: 1,
      lastSeenAt: 1,
      info: {
        version: "2.2.0",
        federationApi: FEDERATION_API_VERSION,
        platform: "macos",
        arch: "arm64",
      },
      projects: ["acme/app"],
      capabilities: {
        vocabulary: 1,
        probedAt: 1,
        ageMs: 1_000,
        stale: false,
        checks: [
          { id: "xcode", ok: true, reason: null },
          { id: "sdk:ios", ok: true, reason: null },
        ],
      },
      released: true,
    } satisfies RemoteInstanceSummary;
    const savedInstances = s.deps.remoteInstances;
    const savedForge = s.stubs.resolveForge.forge;
    s.deps.remoteInstances = {
      list: () => [machine],
      get: () => machine,
      refreshLoads: async () => {},
    } as unknown as RemoteInstanceService;
    s.stubs.resolveForge.forge = { slug: "acme/app" };
    s.deps.deriveTaskRequirements = async () => ({
      status: "derived",
      requirements: ["sdk:ios", "xcode"],
    });
    try {
      const shown = await fetch(`${s.baseUrl}/api/placement`, {
        method: "POST",
        headers: { "content-type": "application/json", ...bearer(token) },
        body: JSON.stringify({ repoPath: s.validRepo }),
      });
      expect(await validateResponse("POST", "/api/placement", shown)).toMatchObject({
        active: true,
        deriveRequirements: true,
      });
      expect(await check(task, 200)).toEqual({
        status: "derived",
        requirements: ["sdk:ios", "xcode"],
      });
      s.deps.deriveTaskRequirements = async () => ({ status: "unclear", options: [["xcode"], []] });
      expect(await check(task, 200)).toEqual({ status: "unclear", options: [["xcode"], []] });
      s.deps.deriveTaskRequirements = async () => ({ status: "failed", cause: "timeout" });
      expect(await check(task, 200)).toEqual({ status: "failed", cause: "timeout" });
    } finally {
      s.deps.remoteInstances = savedInstances;
      s.stubs.resolveForge.forge = savedForge;
      delete s.deps.deriveTaskRequirements;
    }

    const bad = await derive({ repoPath: s.validRepo, prompt: "" });
    await validateResponse("POST", "/api/requirements/derive", bad);
    expect(bad.status).toBe(400);

    const { id, token: restricted } = await mintToken(s, cookie, "no repos for derive");
    await fetch(`${s.baseUrl}/api/access-tokens/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ repoPaths: [] }),
    });
    const denied = await derive(task, bearer(restricted));
    await validateResponse("POST", "/api/requirements/derive", denied);
    expect(denied.status).toBe(403);
  });

  // #4599: protected-path proposals from merged-PR history — ok / failed as data; a bad limit is
  // 400, a forge that can't list merged PRs 409.
  test("POST /api/protected-path-proposals proposes (200), refuses bad input (400) and forgeless repos (409)", async () => {
    const path = "/api/protected-path-proposals";
    const propose = async (body: Record<string, unknown>, status: number) => {
      const res = await fetch(`${s.baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...bearer(token) },
        body: JSON.stringify(body),
      });
      const answer = await validateResponse("POST", path, res);
      expect(res.status).toBe(status);
      return answer as Record<string, unknown>;
    };
    const savedForge = s.stubs.resolveForge.forge;
    try {
      s.stubs.resolveForge.forge = null;
      await propose({ repo: s.validRepo }, 409);

      s.stubs.resolveForge.forge = {
        slug: "acme/app",
        listMergedPrs: async () => [{ number: 3, title: "ci", paths: ["infra/deploy.sh"] }],
      };
      s.deps.classifyMergedPrs = async () => ({ status: "ok", tiers: new Map([[3, "riskiest"]]) });
      const body = { repo: s.validRepo, limit: 30 };
      validateRequest("POST", path, body);
      expect(await propose(body, 200)).toEqual({
        status: "ok",
        scanned: 1,
        proposals: [
          { path: "infra/deploy.sh", tier: "riskiest", prs: [{ number: 3, title: "ci" }] },
        ],
      });
      s.deps.classifyMergedPrs = async () => ({ status: "failed", cause: "timeout" });
      expect(await propose({ repo: s.validRepo }, 200)).toEqual({
        status: "failed",
        cause: "timeout",
      });
      await propose({ repo: s.validRepo, limit: 500 }, 400);
      s.stubs.resolveForge.forge = {
        slug: "acme/app",
        listMergedPrs: async () => {
          throw new Error("graphql budget");
        },
      };
      await propose({ repo: s.validRepo }, 502);
    } finally {
      s.stubs.resolveForge.forge = savedForge;
      delete s.deps.classifyMergedPrs;
    }

    const { id, token: restricted } = await mintToken(s, cookie, "no repos for proposals");
    await fetch(`${s.baseUrl}/api/access-tokens/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ repoPaths: [] }),
    });
    const denied = await fetch(`${s.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(restricted) },
      body: JSON.stringify({ repo: s.validRepo }),
    });
    await validateResponse("POST", path, denied);
    expect(denied.status).toBe(403);
  });

  test("GET /api/sessions and /api/sessions/{id}", async () => {
    const created = await createSession("listed");
    const list = await fetch(`${s.baseUrl}/api/sessions`, { headers: bearer(token) });
    const sessions = (await validateResponse("GET", "/api/sessions", list)) as { id: string }[];
    expect(sessions.map((x) => x.id)).toContain(created.id);
    const unchanged = await fetch(`${s.baseUrl}/api/sessions`, {
      headers: { ...bearer(token), "if-none-match": list.headers.get("etag")! },
    });
    expect(unchanged.status).toBe(304);
    await validateResponse("GET", "/api/sessions", unchanged);

    const one = await fetch(`${s.baseUrl}/api/sessions/${created.id}`, { headers: bearer(token) });
    await validateResponse("GET", "/api/sessions/{id}", one);
    expect(one.status).toBe(200);

    const byDesig = await fetch(`${s.baseUrl}/api/sessions/${created.desig}`, {
      headers: bearer(token),
    });
    expect(
      ((await validateResponse("GET", "/api/sessions/{id}", byDesig)) as { id: string }).id,
    ).toBe(created.id);

    const missing = await fetch(`${s.baseUrl}/api/sessions/nope`, { headers: bearer(token) });
    await validateResponse("GET", "/api/sessions/{id}", missing);
    expect(missing.status).toBe(404);
  });

  test("GET /api/sessions appends sessions mirrored from a connected machine", async () => {
    const created = await createSession("mirrored");
    const host = {
      instanceId: "0b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d",
      name: "MacBook",
      platform: "macos",
    };
    const connection = { state: "disconnected", since: 1_790_000_000_000 };
    // The machine's PR state rides on the reference (#3055).
    const git = { state: "open", checks: "success", deployConfigured: false, number: 7 };
    const ref = { ...created, id: "remote-session", desig: "TASK-07", host, connection, git };
    s.deps.remoteSessions = { list: () => [ref], subscribe: () => () => {} } as never;
    try {
      const res = await fetch(`${s.baseUrl}/api/sessions`, { headers: bearer(token) });
      const sessions = (await validateResponse("GET", "/api/sessions", res)) as object[];
      expect(sessions.at(-1)).toEqual(ref);
      expect(sessions.filter((x) => "host" in x)).toEqual([ref]);
      // A relayed frame about a mirrored session carries the same annotation.
      validateEvent("session:new", ref);
      validateEvent("session:status", { id: ref.id, status: "idle", host, connection });
      // A machine's whole mirrored set, and the empty set once it is removed.
      validateEvent("remote:sessions", { instanceId: host.instanceId, sessions: [ref] });
      validateEvent("remote:sessions", { instanceId: host.instanceId, sessions: [] });
    } finally {
      s.deps.remoteSessions = undefined;
    }
  });

  test("GET /api/remote-epics lists the epics connected machines lead; remote:epics carries them", async () => {
    const host = {
      instanceId: "0b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d",
      name: "Linux box",
      platform: "linux",
    };
    const connection = { state: "connected", since: 1_790_000_000_000 };
    const repoPath = "/home/p/Work/app";
    const remote = {
      ...composeFx.epic({
        repoPath,
        parentIssueNumber: 412,
        mode: "auto",
        status: "running",
        agentProvider: null,
        model: null,
        effort: null,
      }),
      drain: { ...mergeFx.drain, repoPath, epicParent: 412 },
      host,
      connection,
      remoteSlug: "acme/app",
    };
    s.deps.remoteSessions = {
      list: () => [],
      epics: () => [remote],
      subscribe: () => () => {},
    } as never;
    try {
      const res = await fetch(`${s.baseUrl}/api/remote-epics`, { headers: bearer(token) });
      expect(await validateResponse("GET", "/api/remote-epics", res)).toEqual({ epics: [remote] });
      const local = await fetch(`${s.baseUrl}/api/remote-epics?host=local`, {
        headers: bearer(token),
      });
      expect(await validateResponse("GET", "/api/remote-epics", local)).toEqual({ epics: [] });
      validateEvent("remote:epics", { instanceId: host.instanceId, epics: [remote] });
      validateEvent("remote:epics", { instanceId: host.instanceId, epics: [] });
    } finally {
      s.deps.remoteSessions = undefined;
    }
  });

  test("POST /api/sessions/{id}/interrupt", async () => {
    const created = await createSession("interrupted");
    const ok = await fetch(`${s.baseUrl}/api/sessions/${created.id}/interrupt`, {
      method: "POST",
      headers: bearer(token),
    });
    await validateResponse("POST", "/api/sessions/{id}/interrupt", ok);
    expect(ok.status).toBe(200);
    const missing = await fetch(`${s.baseUrl}/api/sessions/nope/interrupt`, {
      method: "POST",
      headers: bearer(token),
    });
    await validateResponse("POST", "/api/sessions/{id}/interrupt", missing);
    expect(missing.status).toBe(404);
  });

  test("POST /api/sessions/{id}/ci/restart", async () => {
    const created = await createSession("ci restart");
    const path = "/api/sessions/{id}/ci/restart";
    const restart = (id: string, body: unknown) =>
      fetch(`${s.baseUrl}/api/sessions/${id}/ci/restart`, {
        method: "POST",
        headers: { ...bearer(token), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const job = (state: "pending" | "failure") => ({
      name: "CI / gate",
      state,
      startedAt: 1,
      url: "https://github.com/o/r/actions/runs/42/job/7",
    });
    const git = (state: "pending" | "failure") => ({
      kind: "github",
      state: "open",
      checks: state,
      deployConfigured: false,
      jobs: [job(state)],
    });
    const statusOf = async (id: string, body: unknown) => {
      const res = await restart(id, body);
      await validateResponse("POST", path, res);
      return res.status;
    };
    expect(await statusOf(created.id, { job: "CI / gate" })).toBe(503); // not wired
    const runs: number[] = [];
    s.deps.ciRestart = {
      holds: new CiRestartHolds({ set: () => 0, clear: () => {} }),
      refreshPr: () => {},
      run: async (a) => void runs.push(a.runId),
    };
    s.stubs.resolveForge.forge = {
      cancelWorkflowRun: async () => {},
      rerunWorkflowRun: async () => {},
      getRunDetail: async () => null,
    };
    try {
      s.stubs.prCache.rows[created.id] = git("failure");
      expect(await statusOf(created.id, { job: "CI / gate" })).toBe(409); // not running
      expect(await statusOf(created.id, {})).toBe(400);
      expect(await statusOf("nope", { job: "CI / gate" })).toBe(404);
      s.stubs.prCache.rows[created.id] = git("pending");
      expect(await statusOf(created.id, { job: "CI / gate" })).toBe(202);
      expect(runs).toEqual([42]);
    } finally {
      s.deps.ciRestart = undefined;
      s.stubs.resolveForge.forge = null;
      delete s.stubs.prCache.rows[created.id];
    }
  });

  test("review feedback: pending map, send and dismiss (#4126)", async () => {
    const created = await createSession("review feedback");
    const SEND = "/api/sessions/{id}/review-feedback/send";
    const DISMISS = "/api/sessions/{id}/review-feedback/dismiss";
    const PENDING = "/api/review-feedback/pending";
    // `valid` fixtures are checked against the declared body first; malformed ones prove the 400.
    const postIds = async (template: string, id: string, body?: unknown, valid = true) => {
      if (body !== undefined && valid) validateRequest("POST", template, body);
      const res = await fetch(`${s.baseUrl}${template.replace("{id}", id)}`, {
        method: "POST",
        headers: { ...bearer(token), "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      await validateResponse("POST", template, res);
      return res.status;
    };
    let outcome: "sent" | "pr_closed" = "sent";
    s.deps.reviewFeedback = {
      pendingAll: () => ({
        [created.id]: { items: fx.reviewFeedbackItems, autoPaused: false },
      }),
      sendNow: async () => outcome,
      dismiss: () => {},
      markAddressed: async () => ({ ok: true, results: [] }),
    };
    try {
      const pending = await fetch(`${s.baseUrl}${PENDING}`, { headers: bearer(token) });
      expect(pending.status).toBe(200);
      const map = (await validateResponse("GET", PENDING, pending)) as Record<string, unknown>;
      expect(Object.keys(map)).toEqual([created.id]);

      expect(await postIds(SEND, created.id, { ids: ["rc:2"] })).toBe(200);
      expect(await postIds(SEND, created.id)).toBe(200);
      outcome = "pr_closed";
      expect(await postIds(SEND, created.id, {})).toBe(409);
      expect(await postIds(SEND, created.id, { ids: "rc:2" }, false)).toBe(400);
      expect(await postIds(SEND, "nope", {})).toBe(404);

      expect(await postIds(DISMISS, created.id, { ids: ["ic:3"] })).toBe(200);
      expect(await postIds(DISMISS, created.id, { ids: [] }, false)).toBe(400);
      expect(await postIds(DISMISS, "nope", { ids: ["ic:3"] })).toBe(404);
    } finally {
      s.deps.reviewFeedback = undefined;
    }
  });

  // No request body: handleSessionDelete's `{reap}` body is optional (it parses with a
  // `.catch(() => null)` and never requires a JSON content-type), and the native client
  // archives without reaping — so the contract declares no requestBody either.
  test("DELETE /api/sessions/{id} archives; GET /api/sessions/done and /archived list it", async () => {
    const created = await createSession("archived");
    const del = await fetch(`${s.baseUrl}/api/sessions/${created.id}`, {
      method: "DELETE",
      headers: bearer(token),
    });
    await validateResponse("DELETE", "/api/sessions/{id}", del);
    expect(del.status).toBe(200);
    const done = await fetch(`${s.baseUrl}/api/sessions/done`, { headers: bearer(token) });
    const list = (await validateResponse("GET", "/api/sessions/done", done)) as { id: string }[];
    expect(list.map((x) => x.id)).toContain(created.id);
    const unchanged = await fetch(`${s.baseUrl}/api/sessions/done`, {
      headers: { ...bearer(token), "if-none-match": done.headers.get("etag")! },
    });
    expect(unchanged.status).toBe(304);
    await validateResponse("GET", "/api/sessions/done", unchanged);
    const archived = await fetch(`${s.baseUrl}/api/sessions/archived`, { headers: bearer(token) });
    const all = (await validateResponse("GET", "/api/sessions/archived", archived)) as {
      id: string;
    }[];
    expect(all.map((x) => x.id)).toContain(created.id);
  });

  // The native client shows this body's `error` verbatim; an undocumented 500 would read there as
  // "the server speaks another API version" and send the operator to update the wrong thing.
  test("DELETE /api/sessions/{id} answers a documented 500 when teardown fails", async () => {
    const created = await createSession("stuck");
    const saved = s.stubs.herdr.stop;
    s.stubs.herdr.stop = async () => {
      throw new Error("herdr unreachable");
    };
    try {
      const del = await fetch(`${s.baseUrl}/api/sessions/${created.id}`, {
        method: "DELETE",
        headers: bearer(token),
      });
      const body = (await validateResponse("DELETE", "/api/sessions/{id}", del)) as {
        error: string;
      };
      expect(del.status).toBe(500);
      expect(body.error).toContain("herdr unreachable");
    } finally {
      s.stubs.herdr.stop = saved;
    }
  });
});

// Idempotent acceptance (#2761): a keyed POST /api/sessions runs at most once, and
// /api/dispatches/{id} reports or withdraws it. Every declared status of both operations is
// exercised here (the coverage gate below checks), plus the outcomes the issue pins: a replay is
// the same session, a hold later released reads as started, a withdrawn key never starts.
describe("dispatches", () => {
  const send = (key: string, body: Record<string, unknown>) =>
    fetch(`${s.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token), "Idempotency-Key": key },
      body: JSON.stringify({ repoPath: s.validRepo, baseBranch: "main", ...body }),
    });
  const dispatch = (key: string, method = "GET") =>
    fetch(`${s.baseUrl}/api/dispatches/${key}`, { method, headers: bearer(token) });

  test("a keyed create is replayed, not repeated; a different body is 409", async () => {
    const key = `contract-${crypto.randomUUID()}`;
    const first = await send(key, { prompt: "keyed" });
    const created = (await validateResponse("POST", "/api/sessions", first)) as { id: string };
    expect(first.status).toBe(201);
    const before = s.deps.store.list().length;

    const again = await send(key, { prompt: "keyed" });
    expect(again.status).toBe(201);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(((await validateResponse("POST", "/api/sessions", again)) as { id: string }).id).toBe(
      created.id,
    );
    const other = await send(key, { prompt: "a different task" });
    expect(other.status).toBe(409);
    expect(await validateResponse("POST", "/api/sessions", other)).toMatchObject({
      code: "dispatch_payload_mismatch",
    });
    expect(s.deps.store.list().length).toBe(before);

    const got = await dispatch(key);
    expect(got.status).toBe(200);
    expect(await validateResponse("GET", "/api/dispatches/{id}", got)).toMatchObject({
      id: key,
      state: "started",
      sessionId: created.id,
    });
    // Once arrived it can't be withdrawn here: 409 with the current dispatch.
    const late = await dispatch(key, "DELETE");
    expect(late.status).toBe(409);
    expect(await validateResponse("DELETE", "/api/dispatches/{id}", late)).toMatchObject({
      code: "dispatch_arrived",
      dispatch: { state: "started" },
    });
  });

  test("a held dispatch turns started when the hold is released", async () => {
    const saved = s.stubs.usageLimits.limits;
    s.stubs.usageLimits.limits = (now: number) => ({
      ...saved(now),
      session5h: { pct: config.usageHoldPct + 5, resetAt: now + 3_600_000 },
    });
    const key = `contract-${crypto.randomUUID()}`;
    let heldId: string | undefined;
    try {
      const res = await send(key, { prompt: "held dispatch" });
      expect(res.status).toBe(200);
      heldId = ((await validateResponse("POST", "/api/sessions", res)) as { id: string }).id;
      const held = await dispatch(key);
      expect(await validateResponse("GET", "/api/dispatches/{id}", held)).toMatchObject({
        state: "held",
        heldId,
      });
    } finally {
      s.stubs.usageLimits.limits = saved;
    }
    const spawned = await fetch(`${s.baseUrl}/api/held/${heldId}/spawn`, {
      method: "POST",
      headers: bearer(token),
    });
    expect(spawned.status).toBe(201);
    const session = (await spawned.json()) as { id: string };
    const started = await dispatch(key);
    expect(await validateResponse("GET", "/api/dispatches/{id}", started)).toMatchObject({
      state: "started",
      sessionId: session.id,
      heldId,
    });
  });

  test("a withdrawn key never starts; unknown is 404, malformed is 400", async () => {
    const key = `contract-${crypto.randomUUID()}`;
    const missing = await dispatch(key);
    await validateResponse("GET", "/api/dispatches/{id}", missing);
    expect(missing.status).toBe(404);

    const withdrawn = await dispatch(key, "DELETE");
    expect(withdrawn.status).toBe(200);
    expect(await validateResponse("DELETE", "/api/dispatches/{id}", withdrawn)).toMatchObject({
      state: "failed",
      code: "dispatch_canceled",
    });
    const before = s.deps.store.list().length;
    const late = await send(key, { prompt: "arrives late" });
    expect(late.status).toBe(409);
    expect(await validateResponse("POST", "/api/sessions", late)).toMatchObject({
      code: "dispatch_canceled",
    });
    expect(s.deps.store.list().length).toBe(before);

    for (const method of ["GET", "DELETE"]) {
      const bad = await dispatch("-not-a-key", method);
      await validateResponse(method, "/api/dispatches/{id}", bad);
      expect(bad.status).toBe(400);
    }
  });

  test("the session carries the base commit it was created from; an explicit one is used as-is", async () => {
    const head = "c".repeat(40);
    const pinned = "d".repeat(40);
    const savedCreate = s.stubs.worktree.create;
    const bases: string[] = [];
    s.stubs.worktree.ensureCommit = async () => {};
    s.stubs.worktree.create = (_repo: string, base: string) => {
      bases.push(base);
      return {
        worktreePath: "/wt",
        branch: "shepherd/x",
        isolated: true,
        baseCommit: base === pinned ? pinned : head,
      };
    };
    try {
      const res = await send(`contract-${crypto.randomUUID()}`, { prompt: "base commit" });
      const created = (await validateResponse("POST", "/api/sessions", res)) as {
        id: string;
        baseCommit: string;
      };
      expect(created.baseCommit).toBe(head);
      const read = await fetch(`${s.baseUrl}/api/sessions/${created.id}`, {
        headers: bearer(token),
      });
      expect(await validateResponse("GET", "/api/sessions/{id}", read)).toMatchObject({
        baseCommit: head,
      });

      const explicit = await send(`contract-${crypto.randomUUID()}`, {
        prompt: "pinned base",
        baseCommit: pinned,
      });
      expect(explicit.status).toBe(201);
      expect(await validateResponse("POST", "/api/sessions", explicit)).toMatchObject({
        baseBranch: "main",
        baseCommit: pinned,
      });
      expect(bases.at(-1)).toBe(pinned);
    } finally {
      s.stubs.worktree.create = savedCreate;
      delete s.stubs.worktree.ensureCommit;
    }
  });
});

// Start status unknown (#2774): what this instance sent to connected machines that no machine has
// confirmed, and canceling one. The dispatcher is stubbed — reconciling and canceling against a
// real machine are covered end to end in test/server-remote-dispatch.test.ts.
describe("remote dispatches", () => {
  const host = {
    instanceId: "0b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d",
    name: "MacBook",
    platform: "macos",
  };
  const dispatch = (
    state: RemoteDispatchView["state"],
    extra: Partial<RemoteDispatchView> = {},
  ): RemoteDispatchView => ({
    id: "d-1",
    state,
    host,
    summary: "port the settings screen",
    createdAt: 1,
    updatedAt: 2,
    ...extra,
  });
  const stub = (over: Partial<NonNullable<typeof s.deps.remoteDispatch>>) => {
    s.deps.remoteDispatch = {
      submit: async () => ({ kind: "refused", code: "remote_target_unknown", reason: null }),
      list: () => [],
      cancel: async () => ({ kind: "not_found" }),
      ...over,
    } as NonNullable<typeof s.deps.remoteDispatch>;
  };
  const list = () => fetch(`${s.baseUrl}/api/remote-dispatches`, { headers: bearer(token) });

  test("GET /api/remote-dispatches lists the unconfirmed ones; remote:dispatch carries one", async () => {
    try {
      // Nothing was sent: nothing listed.
      const empty = await list();
      expect(await validateResponse("GET", "/api/remote-dispatches", empty)).toEqual({
        dispatches: [],
      });
      const open = [
        dispatch("unknown"),
        dispatch("canceling", { id: "d-2" }),
        // #2775: waiting here for its machine, and held there.
        dispatch("waiting", {
          id: "d-3",
          placement: {
            mode: "auto",
            target: host,
            requirements: ["xcode"],
            basis: "requirements",
            preferred: null,
            by: { instanceId: "2b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d", name: "moes-tavern" },
            decidedAt: 1,
          },
          readiness: {
            state: "missing_capabilities",
            missing: [{ capability: "xcode", reason: "license_not_accepted" }],
          },
          alternatives: [],
        }),
        dispatch("held", { id: "d-4", heldId: "h-1" }),
      ];
      stub({ list: () => open });
      const res = await list();
      expect(res.status).toBe(200);
      expect(await validateResponse("GET", "/api/remote-dispatches", res)).toEqual({
        dispatches: open,
      });
    } finally {
      s.deps.remoteDispatch = undefined;
    }
    validateEvent("remote:dispatch", dispatch("unknown"));
    validateEvent("remote:dispatch", dispatch("started", { sessionId: "s-1" }));
    validateEvent(
      "remote:dispatch",
      dispatch("waiting", { readiness: { state: "offline", status: "timeout" }, alternatives: [] }),
    );
    validateEvent("remote:dispatch", dispatch("redirected"));
    validateEvent(
      "remote:dispatch",
      dispatch("rejected", {
        reason: "Shepherd restarted before this start finished",
        code: "dispatch_interrupted",
      }),
    );
  });

  test("DELETE /api/remote-dispatches/{id} cancels (200), queues the cancel (202), is 404 or not cancelable (409)", async () => {
    const cases: [RemoteCancelResult, number][] = [
      [{ kind: "canceled", dispatch: dispatch("canceled") }, 200],
      [{ kind: "canceling", dispatch: dispatch("canceling") }, 202],
      [{ kind: "not_found" }, 404],
      [{ kind: "not_cancelable", dispatch: dispatch("started", { sessionId: "s-1" }) }, 409],
    ];
    try {
      for (const [result, status] of cases) {
        stub({ cancel: async () => result });
        const res = await fetch(`${s.baseUrl}/api/remote-dispatches/d-1`, {
          method: "DELETE",
          headers: bearer(token),
        });
        const body = await validateResponse("DELETE", "/api/remote-dispatches/{id}", res);
        expect(res.status).toBe(status);
        if (result.kind === "not_cancelable") {
          expect(body).toMatchObject({
            code: "remote_dispatch_not_cancelable",
            dispatch: result.dispatch,
          });
        } else if (result.kind !== "not_found") {
          expect(body).toEqual(result.dispatch);
        }
      }
    } finally {
      s.deps.remoteDispatch = undefined;
    }
  });
});

// #2775: a waiting task run elsewhere. The dispatcher is stubbed; the store row the route reads
// the task from is real. Both ways a redirect goes are covered end to end in
// test/server-placement.test.ts.
describe("redirecting a waiting task", () => {
  const host = {
    instanceId: "0b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d",
    name: "MacBook",
    platform: "macos",
  };
  const view = (state: RemoteDispatchView["state"]): RemoteDispatchView => ({
    id: "wait-1",
    state,
    host,
    summary: "port the settings screen",
    createdAt: 1,
    updatedAt: 2,
  });

  test("POST /api/remote-dispatches/{id}/redirect starts (201), holds or waits (200), refuses (400/404/409/422)", async () => {
    const machine: RemoteInstanceSummary = {
      instanceId: host.instanceId,
      name: host.name,
      label: null,
      reportedName: host.name,
      url: "http://mac.test",
      tokenHint: null,
      createdAt: 1,
      status: "connected",
      reason: null,
      checkedAt: 1,
      lastSeenAt: 1,
      info: {
        version: "2.2.0",
        federationApi: FEDERATION_API_VERSION,
        platform: "macos",
        arch: "arm64",
      },
      projects: ["acme/app"],
      capabilities: null,
      released: true,
    };
    s.deps.store.insertRemoteDispatch({
      id: "wait-1",
      clientKey: "wait-key-1",
      instanceId: host.instanceId,
      payloadHash: "h",
      wireBody: JSON.stringify({ repoPath: s.validRepo, baseBranch: "main", prompt: "x" }),
      state: "waiting",
      sessionId: null,
      heldId: null,
      reason: null,
      code: null,
      httpStatus: null,
      createdAt: 1,
      updatedAt: 1,
      uploads: null,
      project: "acme/app",
    });
    const created = await fetch(`${s.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token) },
      body: JSON.stringify({ repoPath: s.validRepo, baseBranch: "main", prompt: "elsewhere" }),
    });
    const session = (await created.json()) as Record<string, unknown>;
    const savedInstances = s.deps.remoteInstances;
    s.deps.remoteInstances = {
      list: () => [machine],
      get: () => machine,
      refreshLoads: async () => {},
    } as unknown as RemoteInstanceService;
    const send = (body: unknown, id = "wait-1") =>
      fetch(`${s.baseUrl}/api/remote-dispatches/${id}/redirect`, {
        method: "POST",
        headers: { "content-type": "application/json", ...bearer(token) },
        body: JSON.stringify(body),
      });
    const stub = (current: RemoteDispatchView | null, outcome?: RemoteOutcome) => {
      s.deps.remoteDispatch = {
        get: () => current,
        redirect: async () => (outcome ? { kind: "redirected", outcome } : { kind: "not_found" }),
      } as unknown as NonNullable<typeof s.deps.remoteDispatch>;
    };
    const target = { target: { instanceId: host.instanceId } };
    validateRequest("POST", "/api/remote-dispatches/{id}/redirect", target);
    const cases: [RemoteDispatchView | null, RemoteOutcome | undefined, unknown, number][] = [
      [
        view("waiting"),
        {
          kind: "started",
          session: {
            ...session,
            id: "remote-1",
            host,
            connection: { state: "connected", since: 1 },
          },
        },
        target,
        201,
      ],
      [view("waiting"), { kind: "held", id: "h-1", count: 1, host }, target, 200],
      [view("waiting"), { kind: "waiting", dispatch: view("waiting"), count: 1 }, target, 200],
      [view("waiting"), { kind: "upload_failed", host, reason: "attachment 1 of 1" }, target, 502],
      [view("waiting"), { kind: "unknown", host, dispatchKey: "wait-key-1" }, target, 504],
      [view("waiting"), undefined, {}, 400],
      [null, undefined, target, 404],
      [view("started"), undefined, target, 409],
      [view("waiting"), undefined, { target: { instanceId: "no-such-machine" } }, 422],
    ];
    try {
      for (const [current, outcome, body, status] of cases) {
        stub(current, outcome);
        const res = await send(body);
        const answer = (await validateResponse(
          "POST",
          "/api/remote-dispatches/{id}/redirect",
          res,
        )) as Record<string, unknown>;
        expect(res.status).toBe(status);
        if (status === 409) expect(answer.code).toBe("remote_dispatch_not_redirectable");
        if (status === 422) expect(answer.code).toBe("remote_target_unknown");
      }
    } finally {
      s.deps.remoteDispatch = undefined;
      s.deps.remoteInstances = savedInstances;
    }
  });
});

describe("usage snapshots", () => {
  for (const [name, limits] of fx.usageCases) {
    test(`GET /api/usage/limits: ${name}`, async () => {
      const saved = s.stubs.usageLimits.limits;
      s.stubs.usageLimits.limits = () => limits;
      try {
        const res = await fetch(`${s.baseUrl}/api/usage/limits`, { headers: bearer(token) });
        expect(res.status).toBe(200);
        expect(await validateResponse("GET", "/api/usage/limits", res)).toEqual({
          limits,
          projections: [],
        });
      } finally {
        s.stubs.usageLimits.limits = saved;
      }
    });
  }

  test("provider fields are validated, not merely accepted as extra properties", () => {
    const invalid = [
      { ...fx.usageEvent, providers: null },
      { ...fx.usageEvent, providers: [{ provider: "codex", kind: "tokens" }] },
      {
        ...fx.providerUsageEvent,
        providers: fx.providerUsageEvent.providers!.map((p) =>
          p.provider === "codex" ? { ...p, week: { pct: "7", resetAt: 1_800_500_000_000 } } : p,
        ),
      },
      {
        ...fx.providerUsageEvent,
        providers: fx.providerUsageEvent.providers!.map((p) =>
          p.provider === "codex" ? { ...p, kind: "limits" } : p,
        ),
      },
    ];
    for (const limits of invalid) {
      expect(() => validateEvent("usage:limits", limits)).toThrow("violates contract");
    }
  });
});

describe("agent reports", () => {
  test("GET /api/agent-reports lists undismissed reports; dismiss hides them; unknown session 404", async () => {
    const row = s.deps.store.create({
      name: "agent-report-contract",
      prompt: "p",
      repoPath: s.validRepo,
      baseBranch: "main",
      branch: null,
      worktreePath: s.tmpRoot,
      isolated: false,
      herdrSession: "default",
      herdrAgentId: "term_agent_report",
      claudeSessionId: "claude-agent-report",
      model: null,
    });
    s.deps.store.addSignal({
      repoPath: s.validRepo,
      sessionId: row.id,
      kind: "agent_report",
      payload: JSON.stringify({ category: "credential", message: "gh auth 401" }),
    });
    const list = await fetch(`${s.baseUrl}/api/agent-reports`, { headers: bearer(token) });
    expect(list.status).toBe(200);
    const body = (await validateResponse("GET", "/api/agent-reports", list)) as Record<string, any>;
    expect(body[row.id][0]).toMatchObject({ category: "credential", message: "gh auth 401" });

    const dismiss = (id: string) =>
      fetch(`${s.baseUrl}/api/agent-reports/${id}/dismiss`, {
        method: "POST",
        headers: bearer(token),
      });
    const ok = await dismiss(row.id);
    expect(ok.status).toBe(200);
    expect(await validateResponse("POST", "/api/agent-reports/{id}/dismiss", ok)).toEqual({
      dismissed: true,
    });
    const after = await fetch(`${s.baseUrl}/api/agent-reports`, { headers: bearer(token) });
    expect(((await after.json()) as Record<string, unknown>)[row.id]).toBeUndefined();

    const missing = await dismiss("nope");
    expect(missing.status).toBe(404);
    await validateResponse("POST", "/api/agent-reports/{id}/dismiss", missing);
  });
});

describe("steering report", () => {
  const wire = (report: SteeringReport | null) => {
    let running = false;
    s.deps.steering = {
      snapshot: () => ({ running, report, trend: steeringTrend(report ? [report] : []), unread }),
      start: () => (running ? false : (running = true)),
      markSeen: () => void (unread = false),
    };
  };
  let unread = false;
  afterAll(() => {
    delete s.deps.steering;
  });

  test("GET /api/steering/report: none, ok and failed reports; 503 when unwired", async () => {
    const get = () => fetch(`${s.baseUrl}/api/steering/report`, { headers: bearer(token) });
    const weekly = { ...fx.steeringReport, trigger: "weekly" as const };
    for (const report of [null, fx.steeringReport, fx.steeringFailedReport, weekly]) {
      wire(report);
      const res = await get();
      expect(res.status).toBe(200);
      expect(await validateResponse("GET", "/api/steering/report", res)).toEqual({
        running: false,
        report,
        trend: steeringTrend(report ? [report] : []),
        unread: false,
      });
    }
    expect(steeringTrend([weekly])).toHaveLength(1);
    delete s.deps.steering;
    const unwired = await get();
    expect(unwired.status).toBe(503);
    await validateResponse("GET", "/api/steering/report", unwired);
  });

  test("POST /api/steering/report/run: 202, then 409 while running; 503 when unwired", async () => {
    const run = () =>
      fetch(`${s.baseUrl}/api/steering/report/run`, { method: "POST", headers: bearer(token) });
    wire(null);
    const started = await run();
    expect(started.status).toBe(202);
    expect(await validateResponse("POST", "/api/steering/report/run", started)).toEqual({
      running: true,
    });
    const busy = await run();
    expect(busy.status).toBe(409);
    expect(await validateResponse("POST", "/api/steering/report/run", busy)).toEqual({
      error: "already running",
      running: true,
    });
    delete s.deps.steering;
    const unwired = await run();
    expect(unwired.status).toBe(503);
    await validateResponse("POST", "/api/steering/report/run", unwired);
  });

  test("POST /api/steering/report/seen: 200 {unread:false}; 503 when unwired", async () => {
    const seen = () =>
      fetch(`${s.baseUrl}/api/steering/report/seen`, { method: "POST", headers: bearer(token) });
    wire(fx.steeringReport);
    unread = true;
    const res = await seen();
    expect(res.status).toBe(200);
    expect(await validateResponse("POST", "/api/steering/report/seen", res)).toEqual({
      unread: false,
    });
    expect(unread).toBe(false);
    delete s.deps.steering;
    const unwired = await seen();
    expect(unwired.status).toBe(503);
    await validateResponse("POST", "/api/steering/report/seen", unwired);
  });

  test("a read-scope token is refused (operator-only)", async () => {
    const minted = await fetch(`${s.baseUrl}/api/access-tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "steering read", expiresInDays: null, scope: "read" }),
    });
    const { token: read } = (await minted.json()) as { token: string };
    wire(null);
    const res = await fetch(`${s.baseUrl}/api/steering/report`, { headers: bearer(read) });
    expect(res.status).toBe(403);
  });

  test("steering:report start and finish frames match the contract", async () => {
    const emits = [
      { running: true },
      { running: false, id: fx.steeringReport.id, status: fx.steeringReport.status },
      { running: false, id: fx.steeringFailedReport.id, status: fx.steeringFailedReport.status },
    ];
    const frames = await collectEvents(s, token, async () => {
      for (const data of emits) s.deps.events.emit("steering:report", data);
    });
    const seen = frames.filter((f) => f.event === "steering:report");
    expect(seen.map((f) => f.data)).toEqual(emits);
    for (const f of seen) validateEvent("steering:report", f.data);
  });
});

describe("stats import", () => {
  const PATH = "/api/stats-import";
  const report: ImportReport = {
    snapshots: [
      { file: "old.db.gz", asOf: 1, added: { signals: { "2026-05": 2 } }, missingTables: ["x"] },
    ],
    months: [{ month: "2026-05", metric: "merged", before: 0, after: 2, entries: 1 }],
    recovered: 1,
    raised: 1,
    lateMetrics: [{ family: "merged", from: "2026-05-02" }],
    firstDay: "2026-05-01",
    gaps: [{ table: "signals", from: "2026-05-03", to: "2026-05-09" }],
    unknownRepos: [
      {
        repoPath: "/repos/old",
        rows: 2,
        from: "2026-05-01",
        to: "2026-05-02",
        configured: false,
        onDisk: false,
        counted: false,
      },
    ],
    knownRepos: ["/repos/alpha"],
    written: false,
  };
  const offer = { certain: true, backupsFrom: "2026-05-31", statsFrom: "2026-07-01" };
  const states: StatsImportSnapshot[] = [
    { offer: null, running: null, last: null },
    { offer, running: "preview", last: null },
    { offer, running: null, last: { id: "p", kind: "preview", status: "done", report } },
    {
      offer,
      running: null,
      last: { id: "i", kind: "import", status: "failed", reason: "killed", detail: null },
    },
  ];
  const call = (path: string, body?: unknown) =>
    fetch(`${s.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const wire = (over: Partial<NonNullable<typeof s.deps.statsImport>> = {}) => {
    s.deps.statsImport = {
      snapshot: async () => states[0]!,
      startPreview: () => true,
      startImport: () => null,
      ...over,
    };
  };
  afterAll(() => {
    delete s.deps.statsImport;
  });

  test("GET: every state; 500 when the backups can't be read; 503 when unwired", async () => {
    const get = () => fetch(`${s.baseUrl}${PATH}`, { headers: bearer(token) });
    for (const state of states) {
      wire({ snapshot: async () => state });
      const res = await get();
      expect(res.status).toBe(200);
      expect(await validateResponse("GET", PATH, res)).toEqual(state);
    }
    wire({ snapshot: () => Promise.reject(new Error("EACCES")) });
    const unreadable = await get();
    expect(unreadable.status).toBe(500);
    await validateResponse("GET", PATH, unreadable);
    delete s.deps.statsImport;
    const unwired = await get();
    expect(unwired.status).toBe(503);
    await validateResponse("GET", PATH, unwired);
  });

  test("POST preview: 202, 409 while running, 503 when unwired", async () => {
    const check = async (status: number) => {
      const res = await call(`${PATH}/preview`);
      expect(res.status).toBe(status);
      await validateResponse("POST", `${PATH}/preview`, res);
    };
    wire();
    await check(202);
    wire({ startPreview: () => false });
    await check(409);
    delete s.deps.statsImport;
    await check(503);
  });

  test("POST import: 202, 400, 409 and 503", async () => {
    const good = { previewId: "p", repos: { "/repos/old": null, "/repos/b": "/repos/alpha" } };
    const check = async (status: number, body: unknown = good) => {
      const res = await call(`${PATH}/import`, body);
      expect(res.status).toBe(status);
      await validateResponse("POST", `${PATH}/import`, res);
    };
    wire();
    await check(202);
    for (const bad of [null, {}, { previewId: "p" }, { ...good, repos: [] }]) await check(400, bad);
    await check(400, { ...good, repos: { a: 1 } });
    wire({ startImport: () => "invalid" });
    await check(400);
    for (const refusal of ["busy", "stale"] as const) {
      wire({ startImport: () => refusal });
      await check(409);
    }
    delete s.deps.statsImport;
    await check(503);
  });

  test("a read-scope token and a foreign origin are refused", async () => {
    const minted = await fetch(`${s.baseUrl}/api/access-tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "stats read", expiresInDays: null, scope: "read" }),
    });
    const { token: read } = (await minted.json()) as { token: string };
    let started = 0;
    wire({ startPreview: () => !!++started });
    const post = (headers: Record<string, string>) =>
      fetch(`${s.baseUrl}${PATH}/preview`, { method: "POST", headers });
    expect((await post(bearer(read))).status).toBe(403);
    expect((await post({ cookie, origin: "https://evil.example" })).status).toBe(403);
    expect(started).toBe(0);
  });
});

describe("stuck report", () => {
  const wire = (report: StuckReport | null) => {
    let running = false;
    s.deps.stuck = {
      snapshot: () => ({ running, report }),
      start: () => (running ? false : (running = true)),
    };
  };
  afterAll(() => {
    delete s.deps.stuck;
  });

  test("GET /api/stuck/report: none, ok and failed reports; 503 when unwired", async () => {
    const get = () => fetch(`${s.baseUrl}/api/stuck/report`, { headers: bearer(token) });
    for (const report of [null, fx.stuckReport, fx.stuckFailedReport]) {
      wire(report);
      const res = await get();
      expect(res.status).toBe(200);
      expect(await validateResponse("GET", "/api/stuck/report", res)).toEqual({
        running: false,
        report,
      });
    }
    delete s.deps.stuck;
    const unwired = await get();
    expect(unwired.status).toBe(503);
    await validateResponse("GET", "/api/stuck/report", unwired);
  });

  test("POST /api/stuck/report/run: 202, then 409 while running; 503 when unwired", async () => {
    const run = () =>
      fetch(`${s.baseUrl}/api/stuck/report/run`, { method: "POST", headers: bearer(token) });
    wire(null);
    const started = await run();
    expect(started.status).toBe(202);
    expect(await validateResponse("POST", "/api/stuck/report/run", started)).toEqual({
      running: true,
    });
    const busy = await run();
    expect(busy.status).toBe(409);
    expect(await validateResponse("POST", "/api/stuck/report/run", busy)).toEqual({
      error: "already running",
      running: true,
    });
    delete s.deps.stuck;
    const unwired = await run();
    expect(unwired.status).toBe(503);
    await validateResponse("POST", "/api/stuck/report/run", unwired);
  });

  test("a read-scope token is refused (operator-only)", async () => {
    const minted = await fetch(`${s.baseUrl}/api/access-tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "stuck read", expiresInDays: null, scope: "read" }),
    });
    const { token: read } = (await minted.json()) as { token: string };
    wire(null);
    const res = await fetch(`${s.baseUrl}/api/stuck/report`, { headers: bearer(read) });
    expect(res.status).toBe(403);
  });

  test("stuck:report start and finish frames match the contract", async () => {
    const emits = [
      { running: true },
      { running: false, id: fx.stuckReport.id, status: fx.stuckReport.status },
      { running: false, id: fx.stuckFailedReport.id, status: fx.stuckFailedReport.status },
    ];
    const frames = await collectEvents(s, token, async () => {
      for (const data of emits) s.deps.events.emit("stuck:report", data);
    });
    const seen = frames.filter((f) => f.event === "stuck:report");
    expect(seen.map((f) => f.data)).toEqual(emits);
    for (const f of seen) validateEvent("stuck:report", f.data);
  });
});

describe("repos", () => {
  test("GET /api/repos lists the fake repo", async () => {
    const res = await fetch(`${s.baseUrl}/api/repos`, { headers: bearer(token) });
    const body = (await validateResponse("GET", "/api/repos", res)) as {
      repos: { path: string }[];
    };
    expect(body.repos.map((r) => r.path)).toContain(s.validRepo);
  });
});

describe("operator assistant", () => {
  const BASE = "/api/operator-assistant";
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${s.baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", ...bearer(token) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  /** A live assistant row; `assistantRepo` set ⇒ that repo's scoped one. */
  const assistantRow = (assistantRepo: string | null = null) =>
    s.deps.store.create({
      name: assistantRepo ? "operator-assistant-repo" : "operator-assistant",
      prompt: "",
      repoPath: s.tmpRoot,
      baseBranch: "",
      branch: null,
      worktreePath: s.tmpRoot,
      isolated: false,
      herdrSession: "default",
      herdrAgentId: assistantRepo ? "term_assistant_repo" : "term_assistant",
      claudeSessionId: assistantRepo ? "claude-assistant-repo" : "claude-assistant",
      model: null,
      operatorAssistant: true,
      assistantRepo,
    });

  test("GET /api/operator-assistant reports availability and the live rows", async () => {
    const scoped = assistantRow(s.validRepo);
    try {
      const res = await call("GET", BASE);
      const body = (await validateResponse("GET", BASE, res)) as {
        session: unknown;
        sessions: { id: string; assistantRepo: string | null }[];
      };
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ available: true, reason: null, session: null });
      expect(body.sessions.map((r) => [r.id, r.assistantRepo])).toEqual([[scoped.id, s.validRepo]]);
    } finally {
      s.deps.store.archive(scoped.id);
    }
  });

  test("POST /api/operator-assistant/close: 200 + operator-assistant:update, 400, 404", async () => {
    const service = s.deps.service as unknown as Record<string, unknown>;
    const path = `${BASE}/close`;
    const scoped = assistantRow(s.validRepo);
    const expectStatus = async (status: number, body?: unknown) => {
      if (body !== undefined && status !== 400) validateRequest("POST", path, body);
      const res = await call("POST", path, body);
      const out = await validateResponse("POST", path, res);
      expect(res.status).toBe(status);
      return out as Record<string, unknown>;
    };
    try {
      // The real close archives through the full archive path (herdr stop, worktree); stand in.
      service.closeOperatorAssistant = async (repo: string) => {
        expect(repo).toBe(s.validRepo);
        s.deps.store.archive(scoped.id);
      };
      const frames = await collectEvents(s, token, async () => {
        expect(await expectStatus(200, { repo: s.validRepo })).toEqual({ ok: true });
      });
      const update = frames.find((f) => f.event === "operator-assistant:update");
      expect(update, "operator-assistant:update not received").toBeTruthy();
      validateEvent("operator-assistant:update", update!.data);
      expect(update!.data).toMatchObject({ session: null, sessions: [] });
      delete service.closeOperatorAssistant;

      await expectStatus(400, {});
      await expectStatus(400, { repo: join(s.tmpRoot, "no-such-repo") });
      // The real service: nothing live for the repo any more.
      await expectStatus(404, { repo: s.validRepo });
    } finally {
      delete service.closeOperatorAssistant;
      if (s.deps.store.get(scoped.id)?.status !== "archived") s.deps.store.archive(scoped.id);
    }
  });

  // The real ensure/reset would create the assistant dir and seed Claude's trust file on this
  // host, so each case swaps the service method for its requests and puts the prototype's back.
  for (const [path, method] of [
    [BASE, "ensureOperatorAssistant"],
    [`${BASE}/reset`, "resetOperatorAssistant"],
  ] as const) {
    test(`POST ${path}: 200 + operator-assistant:update, 409, 502, 503`, async () => {
      const service = s.deps.service as unknown as Record<string, unknown>;
      const savedDiagnostics = s.deps.diagnostics;
      const live = s.deps.store.create({
        name: "operator-assistant",
        prompt: "",
        repoPath: s.tmpRoot,
        baseBranch: "",
        branch: null,
        worktreePath: s.tmpRoot,
        isolated: false,
        herdrSession: "default",
        herdrAgentId: "term_assistant",
        claudeSessionId: "claude-assistant",
        model: null,
        operatorAssistant: true,
      });
      const expectStatus = async (status: number) => {
        const res = await call("POST", path);
        const body = await validateResponse("POST", path, res);
        expect(res.status).toBe(status);
        return body as Record<string, unknown>;
      };
      try {
        service[method] = async () => live;
        const frames = await collectEvents(s, token, async () => {
          expect(await expectStatus(200)).toMatchObject({ session: { id: live.id } });
        });
        const update = frames.find((f) => f.event === "operator-assistant:update");
        expect(update, "operator-assistant:update not received").toBeTruthy();
        validateEvent("operator-assistant:update", update!.data);

        // A repo scope: the body names the repo, the event's session stays the global row.
        const scoped = assistantRow(s.validRepo);
        try {
          validateRequest("POST", path, { repo: s.validRepo });
          service[method] = async (repo: string | null) => {
            expect(repo).toBe(s.validRepo);
            return scoped;
          };
          const scopedFrames = await collectEvents(s, token, async () => {
            const res = await call("POST", path, { repo: s.validRepo });
            expect(await validateResponse("POST", path, res)).toMatchObject({
              session: { id: scoped.id, assistantRepo: s.validRepo },
            });
          });
          const scopedUpdate = scopedFrames.find((f) => f.event === "operator-assistant:update");
          validateEvent("operator-assistant:update", scopedUpdate!.data);
          const data = scopedUpdate!.data as {
            session: { id: string };
            sessions: { id: string }[];
          };
          expect(data.session.id).toBe(live.id);
          expect(data.sessions.map((r) => r.id)).toEqual([live.id, scoped.id]);
        } finally {
          s.deps.store.archive(scoped.id);
        }

        const unknown = await call("POST", path, { repo: join(s.tmpRoot, "no-such-repo") });
        await validateResponse("POST", path, unknown);
        expect(unknown.status).toBe(400);

        service[method] = async () => {
          throw Object.assign(new Error("herdr protocol mismatch"), { code: "protocol_mismatch" });
        };
        expect((await expectStatus(409)).code).toBe("herdr_restart_required");
        service[method] = async () => {
          throw new Error("spawn failed");
        };
        await expectStatus(502);

        s.deps.diagnostics = {
          current: async () => ({
            checks: [{ id: "herdr", state: "error", hintKey: "diagnostics_hint_herdr_offline" }],
            generatedAt: 0,
            overall: "error",
          }),
        } as unknown as AppDeps["diagnostics"];
        expect((await expectStatus(503)).reason).toBe("herdr_unreachable");
      } finally {
        delete service[method];
        s.deps.diagnostics = savedDiagnostics;
        s.deps.store.archive(live.id);
      }
    });
  }
});

describe("realtime /events", () => {
  test("upgrade requires auth", async () => {
    // checkAuth runs in `fetch`, before server.upgrade — an anonymous client never gets an open
    // socket. Bun surfaces the rejected handshake as `error`, then `close`; either proves the gate.
    const closed = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${s.wsUrl}/events`);
      ws.onerror = () => resolve(true);
      ws.onclose = () => resolve(true);
      ws.onopen = () => {
        ws.close();
        resolve(false);
      };
    });
    expect(closed).toBe(true);

    // The WebSocket attempt above proves the handshake never opens, but that also passes on any
    // handshake failure (a bad host, a dropped connection, …), not specifically on the auth gate.
    // Probe the same upgrade path over plain `fetch` so we can assert the exact HTTP status:
    // checkAuth runs before `server.upgrade`, so a missing bearer token must yield 401, and a
    // valid one must not.
    const upgradeHeaders = {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    };
    const anon = await fetch(`${s.baseUrl}/events`, { headers: upgradeHeaders });
    expect(anon.status).toBe(401);

    const authed = await fetch(`${s.baseUrl}/events`, {
      headers: { ...upgradeHeaders, ...bearer(token) },
    });
    // Bun's fetch cannot complete a WebSocket upgrade itself (it reports the attempt as a 101, or
    // as a network-level failure once the server switches protocols mid-response), but either way
    // it must NOT be the 401 the anonymous probe got — that's the auth gate specifically, not just
    // "some handshake failure".
    expect(authed.status).not.toBe(401);
  });

  test("real session:new and session:archived frames match the contract", async () => {
    const declared = new Set(declaredEvents());
    let id = "";
    const manualSteps = [{ id: "ms1", text: "Restart worker", postMerge: true }];
    const frames = await collectEvents(s, token, async () => {
      const res = await fetch(`${s.baseUrl}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...bearer(token) },
        body: JSON.stringify({ repoPath: s.validRepo, baseBranch: "main", prompt: "events" }),
      });
      id = ((await res.json()) as { id: string }).id;
      // Relaunch/restore paths can emit a session read back from the store, not the create object.
      s.deps.store.setSessionManualSteps(id, manualSteps);
      s.deps.events.emit("session:new", s.deps.store.get(id));
      await fetch(`${s.baseUrl}/api/sessions/${id}`, {
        method: "DELETE",
        headers: bearer(token),
      });
    });
    const names = frames.map((f) => f.event);
    expect(names).toContain("session:new");
    expect(names).toContain("session:archived");
    const sessions = frames
      .filter((frame) => frame.event === "session:new")
      .map((frame) => frame.data as Record<string, unknown>);
    expect(sessions).toHaveLength(2);
    expect(sessions.map((session) => session.manualSteps)).toEqual([[], manualSteps]);
    for (const session of sessions) {
      expect(session.id).toBe(id);
      expect(session.launchMetadata).toMatchObject({ sourceKind: "generated", prompt: "events" });
      expect(Object.keys(session).filter((key) => key.endsWith("Json"))).toEqual([]);
    }
    // Everything the real server pushed that the contract declares must match it; frames for
    // undeclared events (the native client ignores them) are not the contract's business.
    for (const f of frames) if (declared.has(f.event)) validateEvent(f.event, f.data);
  });

  test("typed fixtures for herdr-driven events pass through the hub unchanged", async () => {
    const emits: [string, unknown][] = [
      ["session:status", fx.statusEvent],
      ["session:renamed", fx.renamedEvent],
      ["session:block", fx.blockEvent],
      ["session:block", fx.unblockEvent],
      ["session:ready", fx.readyEvent],
      ["session:shelved", fx.shelvedEvent],
      ["automerge:status", fx.automergeEvent],
      ...fx.usageCases.map(([, data]): [string, unknown] => ["usage:limits", data]),
      ...fx.cliSessionEvents,
    ];
    const frames = await collectEvents(s, token, async () => {
      for (const [name, data] of emits) s.deps.events.emit(name, data);
    });
    for (const [name, data] of emits) {
      const seen = frames.find(
        (f) => f.event === name && JSON.stringify(f.data) === JSON.stringify(data),
      );
      expect(seen, `frame ${name} not received`).toBeTruthy();
      validateEvent(name, seen!.data);
    }
  });
});

describe("realtime /pty protocol constants", () => {
  test("contract constants equal the server's", () => {
    const pty = loadContract()["x-shepherd-pty"];
    expect(pty.closeCodes.superseded).toBe(PTY_SUPERSEDED_CODE);
    expect(pty.closeCodes.gone).toBe(PTY_GONE_CODE);
    expect(pty.resizePrefix).toBe(RESIZE_PREFIX);
    expect(pty.viewPrefix).toBe(VIEW_PREFIX);
    expect(pty.path).toBe("/pty/{id}");

    // RESIZE_PREFIX (imported above) is a mirror re-exported for exactly this assertion — the
    // real wire parser is src/pty-demux.mjs, a plain .mjs script outside the TS build that holds
    // its own literal. Read its source and pin that literal too, so the demux can't drift from
    // the contract (and from RESIZE_PREFIX) unnoticed. The file spells the NUL byte as the JS
    // escape `\x00`, not as a literal control character or a JSON \u0000 escape, so assert that exact form.
    const demuxSrc = readFileSync(
      join(import.meta.dir, "..", "..", "src", "pty-demux.mjs"),
      "utf8",
    );
    expect(demuxSrc).toContain('startsWith("\\x00resize:")');
  });
});

describe("contract structure", () => {
  test("declares observed usage windows and git handoff fields", () => {
    const schemas = loadContract().components.schemas;
    expect(schemas.UsageLimits).toMatchObject({
      properties: { observed: { $ref: "#/components/schemas/ObservedLimitWindows" } },
    });
    expect(schemas.ObservedLimitWindow).toMatchObject({
      required: ["pct", "resetAt", "scrapedAt"],
      properties: {
        pct: { type: "number" },
        resetAt: { type: "integer" },
        scrapedAt: { type: "integer" },
      },
    });
    const window = {
      oneOf: [{ $ref: "#/components/schemas/ObservedLimitWindow" }, { type: "null" }],
    };
    expect(schemas.ObservedLimitWindows).toMatchObject({
      required: ["session5h", "week"],
      properties: { session5h: window, week: window },
    });
    expect(schemas.GitState).toMatchObject({
      properties: {
        handoff: { $ref: "#/components/schemas/PrHandoff" },
        handoffWho: { type: "string" },
        reviewBlock: { $ref: "#/components/schemas/PrReviewBlock" },
        headSha: { type: "string" },
      },
    });
    expect(schemas.PrHandoff).toMatchObject({
      "x-shepherd-open-enum": true,
      enum: ["reviewer", "merger"],
    });
    expect(schemas.PrReviewBlock).toMatchObject({
      required: ["reviewer", "state"],
      properties: {
        reviewer: { type: "string" },
        state: { type: "string", enum: ["changes_requested"] },
        latestAt: { type: ["integer", "null"] },
      },
    });
  });

  test("every operation has an operationId and JSON responses reference component schemas", () => {
    const c = loadContract();
    for (const [template, methods] of Object.entries(c.paths)) {
      for (const [method, rawOp] of Object.entries(methods)) {
        if (!HTTP_METHODS.includes(method as never)) continue;
        const op = rawOp as Operation;
        expect(op.operationId, `${method} ${template}`).toBeTruthy();
        for (const [status, r] of Object.entries(op.responses)) {
          const schema = (r as ResponseDecl).content?.["application/json"]?.schema as
            { $ref?: string } | undefined;
          if (schema) {
            expect(schema.$ref, `${method} ${template} ${status}`).toMatch(
              /^#\/components\/schemas\//,
            );
          }
        }
      }
    }
  });

  // The enums are copied into the YAML by hand; these pin each copy to the exported constant it
  // was copied from, so adding a scope/provider/effort/profile in TypeScript fails here instead of
  // shipping a generated Swift enum that silently cannot represent the new member.
  test("enum arrays equal the server constants they were copied from", () => {
    const schemas = loadContract().components.schemas as Record<
      string,
      { enum: unknown[] } | undefined
    >;
    const members = (name: string): unknown[] => {
      const schema = schemas[name];
      expect(schema, `missing schema ${name}`).toBeTruthy();
      return schema!.enum;
    };
    expect(members("TokenScope")).toEqual([...TOKEN_SCOPES]);
    expect(members("AgentProvider")).toEqual([...AGENT_PROVIDERS]);
    expect(members("Effort")).toEqual([...EFFORTS]);
    expect(members("SandboxProfile")).toEqual([...SANDBOX_PROFILES]);
    expect(members("DispatchState")).toEqual([...DISPATCH_STATES]);
  });

  test("every component schema is referenced at least once", () => {
    const c = loadContract();
    const text = JSON.stringify(c);
    for (const name of Object.keys(c.components.schemas)) {
      expect(text.includes(`#/components/schemas/${name}"`), `unused schema ${name}`).toBe(true);
    }
  });
});

describe("session attention", () => {
  const path = "/api/attention";
  const questionPath = "/api/attention/question";

  test("requires an unrestricted Full bearer for peer-local attention", async () => {
    const uuid = "abcd0000-0000-4000-8000-000000000001";
    for (const grant of [
      s.deps.accessTokens!.mint("restricted Full", null, "full", [s.validRepo]),
      s.deps.accessTokens!.mint("unrestricted Read", null, "read", null),
    ]) {
      try {
        for (const [route, body] of [
          [path, { sessionIds: [uuid] }],
          [questionPath, { sessionId: uuid }],
        ] as const) {
          const res = await fetch(`${s.baseUrl}${route}?host=local`, {
            method: "POST",
            headers: { ...bearer(grant.token), "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          expect(res.status).toBe(403);
          await validateResponse("POST", route, res);
        }
      } finally {
        s.deps.accessTokens!.revoke(grant.entry.id);
      }
    }
  });

  test("rejects malformed, oversized and non-JSON question requests", async () => {
    const uuid = "00000000-0000-4000-8000-000000000001";
    const invalid = { sessionId: uuid, decisionRef: "A".repeat(64) };
    expect(() => validateRequest("POST", questionPath, invalid)).toThrow();
    for (const [status, contentType, body] of [
      [400, "application/json", JSON.stringify(invalid)],
      [400, "application/json", JSON.stringify({ sessionId: uuid, extra: true })],
      [400, "application/json", "{ malformed"],
      [413, "application/json", JSON.stringify({ sessionId: "x".repeat(4096) })],
      [415, "text/plain", JSON.stringify({ sessionId: uuid })],
    ] as const) {
      const res = await fetch(s.baseUrl + questionPath, {
        method: "POST",
        headers: { ...bearer(token), "content-type": contentType },
        body,
      });
      expect(res.status).toBe(status);
      await validateResponse("POST", questionPath, res);
    }
  });

  test("projects valid peer data and keeps a malformed peer row local to its UUID", async () => {
    const instanceId = "abcd0000-0000-4000-8000-000000000043";
    const first = "abcd0000-0000-4000-8000-000000000001";
    const second = "abcd0000-0000-4000-8000-000000000002";
    const name = "Fixture execution host";
    const identity = {
      title: "Synthetic",
      repoPath: "/peer/repo",
      machine: name,
      observedAt: 1796313600000,
    };
    const question = {
      provider: "claude",
      decisionRef: "a".repeat(64),
      question: "Proceed?",
      kind: "freeform",
      options: [],
    };
    const report = { resultRef: "b".repeat(64), url: "https://github.com/example/repo/pull/42" };
    let rows: Record<string, unknown>[] = [
      {
        ...identity,
        id: first,
        availability: "current",
        machineInstanceId: instanceId,
        attention: "none",
        nativeQuestions: [{ ...question, prompt: "PRIVATE_PROMPT" }],
        planApprovals: [{ source: "native", decisionRef: "c".repeat(64) }],
        result: { ...report, transcript: "PRIVATE_TRANSCRIPT" },
        extra: "PRIVATE_EXTRA",
      },
      {
        ...identity,
        id: second,
        availability: "current",
        machineInstanceId: instanceId,
        attention: "none",
        observedAt: NaN,
      },
    ];
    const peer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ backend: { instanceId, name }, sessions: rows }),
    });
    const target = { url: peer.url.origin, token: "fixture-peer-token" };
    const previous = s.deps.remoteSessions;
    s.deps.store.insertRemoteInstance({
      ...target,
      instanceId,
      label: null,
      reportedName: name,
      createdAt: Date.now(),
    });
    s.deps.remoteSessions = {
      ...previous,
      route: (id) =>
        id === first || id === second
          ? { host: { instanceId, name, platform: "linux" }, target }
          : null,
    } as AppDeps["remoteSessions"];
    const read = async () => {
      const res = await fetch(s.baseUrl + path, {
        method: "POST",
        headers: { ...bearer(token), "content-type": "application/json" },
        body: JSON.stringify({ sessionIds: [first, second] }),
      });
      expect(res.status).toBe(200);
      return validateResponse("POST", path, res);
    };
    try {
      const error = {
        id: second,
        availability: "host_error",
        machine: name,
        machineInstanceId: instanceId,
        reason: "query_failed",
      };
      const response = await read();
      expect(response).toMatchObject({
        sessions: [
          {
            ...identity,
            id: first,
            availability: "current",
            machineInstanceId: instanceId,
            attention: "none",
            nativeQuestions: [question],
            result: report,
          },
          error,
        ],
      });
      expect(JSON.stringify(response)).not.toContain("PRIVATE_");
      rows = [{ ...identity, id: first, availability: "current", attention: "none" }, rows[1]!];
      expect(await read()).toMatchObject({
        sessions: [{ id: first, availability: "unavailable" }, error],
      });
    } finally {
      s.deps.remoteSessions = previous;
      s.deps.store.deleteRemoteInstance(instanceId);
      peer.stop(true);
    }
  });

  function planSession(
    name: string,
    repoPath = s.validRepo,
    provider: "claude" | "codex" = "claude",
  ) {
    return s.deps.store.create({
      name,
      repoPath,
      prompt: "PRIVATE_PROMPT",
      baseBranch: "main",
      branch: null,
      worktreePath: join(repoPath, name),
      isolated: false,
      herdrSession: "default",
      herdrAgentId: name,
      agentProvider: provider,
      claudeSessionId: `claude-${name}`,
      codexLaunchId: provider === "codex" ? "PRIVATE_LAUNCH" : undefined,
      planPhase: "planning",
    });
  }

  function planSnapshot(sessionIds: string[]) {
    const read = s.deps.accessTokens!.mint("attention plans", null, "read", [s.validRepo]).token;
    return async () => {
      const response = await fetch(s.baseUrl + path, {
        method: "POST",
        headers: { ...bearer(read), "content-type": "application/json", connection: "close" },
        body: JSON.stringify({ sessionIds }),
      });
      expect(response.status).toBe(200);
      return (await validateResponse("POST", path, response)) as {
        sessions: Array<{
          id: string;
          availability: string;
          title?: string;
          repoPath?: string;
          machine?: string;
          machineInstanceId?: string;
          observedAt?: number;
          result?: { resultRef: string; url: string };
          planApprovals?: Array<{ source: string; decisionRef: string }>;
        }>;
      };
    };
  }

  test("session attention projects a report beside a pending decision and keeps it after archive", async () => {
    const report = s.deps.store.create({
      name: "Research report",
      repoPath: s.validRepo,
      prompt: "PRIVATE_REPORT_PROMPT",
      baseBranch: "main",
      branch: "shepherd/report",
      worktreePath: join(s.validRepo, "report"),
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "report",
      research: true,
    });
    const waiting = planSession("Report decision");
    const reportUrl = "https://github.com/o/r/pull/42";
    const snapshot = planSnapshot([report.id, waiting.id, report.id]);
    try {
      s.deps.store.recordResearchResultUrl(report.id, report.repoPath, report.branch!, reportUrl);
      s.deps.store.putPlanGate({ ...approvedGate, sessionId: waiting.id }, "report-next");
      const first = await snapshot();
      const current = first.sessions[0];
      const result = current?.result;
      expect(result?.resultRef).toMatch(/^[a-f0-9]{64}$/);
      expect(result).toEqual({ resultRef: expect.any(String), url: reportUrl });
      expect(current?.availability).toBe("current");
      expect(first.sessions[1]?.planApprovals?.[0]?.decisionRef).toMatch(/^[a-f0-9]{64}$/);
      expect(first.sessions[2]).toEqual(current);

      s.deps.store.archive(report.id);
      expect(s.deps.store.getSessionGitCache(report.id)).toBeNull();
      const archived = await snapshot();
      expect(archived.sessions[0]).toEqual({
        id: report.id,
        availability: "archived",
        title: report.name,
        repoPath: report.repoPath,
        machine: current?.machine,
        machineInstanceId: current?.machineInstanceId,
        observedAt: expect.any(Number),
        result,
      });
      expect(archived.sessions[2]).toEqual(archived.sessions[0]);
      expect(archived.sessions[1]?.planApprovals).toEqual(first.sessions[1]?.planApprovals);
    } finally {
      s.deps.store.archive(report.id);
      s.deps.store.archive(waiting.id);
    }
  });

  test("projects both plan approval sources and binds successors to positioned outcomes", async () => {
    const approved = planSession("history-approved");
    const failed = planSession("history-failed");
    const gate = planSession("gate-attention");
    const foreign = planSession("gate-foreign", join(s.validRepo, "other"));
    const verdict = (sessionId: string) => ({
      ...approvedGate,
      sessionId,
      plan: "PRIVATE_PLAN",
      body: "PRIVATE_BODY",
    });
    const menu =
      "PRIVATE_PANE\nWould you like to proceed?\n❯ 1. Yes, and use auto mode\n  2. Tell Claude what to change";
    let pane = "Writing the plan";
    let clock = 50_000;
    let boundary = 100;
    let appended = "";
    const poller = new StatusPoller(
      s.deps.store,
      {
        listAsync: async () =>
          [approved, failed].map((row) => ({
            agent: "claude",
            agentStatus: "working",
            terminalId: row.herdrAgentId,
            cwd: row.worktreePath,
            paneId: row.herdrAgentId,
            tabId: row.herdrAgentId,
            workspaceId: "fixture",
            name: row.name,
          })),
        readAsync: async () => pane,
        readRecentHistory: async (id, _visible, _row, previousBoundary) => ({
          paneId: id,
          terminalId: id,
          width: 100,
          boundary,
          origin: "origin",
          preceding: "before",
          previous: previousBoundary === undefined ? null : { preceding: "before", appended },
        }),
        reportAgentState: async () => {},
      },
      () => {},
      () => {},
      1000,
      3000,
      undefined,
      () => clock,
    );
    const tick = async () => {
      clock += 3000;
      await poller.tick();
    };
    const originals = { poller: s.deps.poller, planGate: s.deps.planGate };
    const priorSignals = config.hooksSignals;
    s.deps.poller = poller;
    config.hooksSignals = true;
    let reviewing = false;
    s.deps.planGate = {
      consider: async () => "skipped",
      isReviewing: (id) => reviewing && id === gate.id,
    };
    const snapshot = planSnapshot([approved.id, failed.id, gate.id, foreign.id]);
    try {
      expect((await snapshot()).sessions[2]?.planApprovals).toBeUndefined();
      s.deps.store.putPlanGate({ ...verdict(gate.id), approved: false });
      expect((await snapshot()).sessions[2]?.planApprovals).toBeUndefined();
      s.deps.store.putPlanGate(verdict(gate.id), "gate-first");
      s.deps.store.putPlanGate(verdict(foreign.id), "foreign");
      for (const row of [approved, failed]) {
        poller.ingestDialogOpen(row.id, "PRIVATE_FIRST");
        poller.ingestPlan(row.id, "PRIVATE_FIRST", {
          plan: "PRIVATE_NATIVE_PLAN",
          truncated: false,
        });
      }
      await tick();
      expect((await snapshot()).sessions[0]?.planApprovals).toBeUndefined();
      pane = menu;
      await tick();
      const first = await snapshot();
      const native = first.sessions[0]?.planApprovals?.[0]?.decisionRef ?? "";
      const shepherd = first.sessions[2]?.planApprovals?.[0]?.decisionRef ?? "";
      expect(native).toMatch(/^[a-f0-9]{64}$/);
      expect(shepherd).toMatch(/^[a-f0-9]{64}$/);
      expect(first.sessions[0]?.planApprovals).toEqual([{ source: "native", decisionRef: native }]);
      expect(first.sessions[2]?.planApprovals).toEqual([
        { source: "shepherd", decisionRef: shepherd },
      ]);
      expect(first.sessions[3]).toEqual({ id: foreign.id, availability: "unavailable" });
      expect(JSON.stringify(first)).not.toContain("PRIVATE_");
      expect((await snapshot()).sessions.map((row) => row.planApprovals)).toEqual(
        first.sessions.map((row) => row.planApprovals),
      );
      reviewing = true;
      expect((await snapshot()).sessions[2]?.planApprovals).toBeUndefined();
      reviewing = false;
      for (const row of [approved, failed]) {
        poller.ingestDialogOpen(row.id, "PRIVATE_NEXT");
        poller.ingestPlan(row.id, "PRIVATE_NEXT");
        const event = validateHookEvent({
          hook_event_name: row.id === approved.id ? "PostToolUse" : "PostToolUseFailure",
          tool_use_id: "PRIVATE_FIRST",
          tool_name: "ExitPlanMode",
          session_id: "claude",
        })!;
        poller.ingestDialogClosed(row.id, event.toolUseId);
        poller.resolvePlan(
          row.id,
          event.toolUseId,
          event.event === "PostToolUse" && event.status === "ok",
        );
      }
      await tick();
      expect((await snapshot()).sessions[0]?.planApprovals).toBeUndefined();
      boundary += 4;
      appended = "Unrelated output";
      await tick();
      expect((await snapshot()).sessions[0]?.planApprovals).toBeUndefined();
      appended = "Exited plan mode";
      s.deps.store.putPlanGate(verdict(gate.id), "gate-next");
      await tick();
      const next = await snapshot();
      expect(next.sessions[0]?.planApprovals?.[0]?.decisionRef).toMatch(/^[a-f0-9]{64}$/);
      expect(next.sessions[0]?.planApprovals?.[0]?.decisionRef).not.toBe(native);
      expect(next.sessions[1]?.planApprovals).toBeUndefined();
      expect(next.sessions[2]?.planApprovals?.[0]?.decisionRef).toMatch(/^[a-f0-9]{64}$/);
      expect(next.sessions[2]?.planApprovals?.[0]?.decisionRef).not.toBe(shepherd);
      s.deps.store.setPlanPhase(gate.id, "executing");
      expect((await snapshot()).sessions[2]?.planApprovals).toBeUndefined();
    } finally {
      Object.assign(s.deps, originals);
      config.hooksSignals = priorSignals;
      for (const row of [approved, failed, gate, foreign]) s.deps.store.archive(row.id);
    }
  });

  test("only a live automatic continuation suppresses an approved gate", async () => {
    const row = planSession("capacity-gate", s.validRepo, "codex");
    s.deps.store.setProviderSessionId(row.id, "PRIVATE_CONVERSATION");
    s.deps.store.setAutopilotState(row.id, { enabled: true });
    const gate = { ...approvedGate, sessionId: row.id };
    s.deps.store.putPlanGate(gate, "first");
    const fingerprint = planReleaseFingerprint(s.deps.store.getPlanGateApproval(row.id)!);
    const deps = {
      store: s.deps.store,
      reset: {
        ensureCapacity: async () => {},
        canRun: () => false,
        currentAccountId: () => "account",
        setWaitingCount: () => {},
      },
    };
    new CodexCapacityGate(deps).defer({
      owner: "planRelease",
      key: `planRelease:${row.id}`,
      target: row.id,
      provider: "codex",
      model: row.model,
      fingerprint,
    });
    const persisted = new CodexCapacityGate(deps);
    const originals = {
      readCodexAuthMode: s.deps.readCodexAuthMode,
      planReleaseIntents: s.deps.planReleaseIntents,
      planGate: s.deps.planGate,
    };
    let auth: "chatgpt" | "apikey" = "chatgpt";
    let activeRetry = false;
    s.deps.readCodexAuthMode = () => auth;
    s.deps.planReleaseIntents = () => persisted.pending();
    s.deps.planGate = {
      consider: async () => "skipped",
      isRetryingRelease: (id, approval) =>
        activeRetry && id === row.id && approval.occurrence === "review:next",
    };
    const snapshot = planSnapshot([row.id]);
    try {
      expect((await snapshot()).sessions[0]?.planApprovals).toBeUndefined();
      auth = "apikey";
      const opened = (await snapshot()).sessions[0]?.planApprovals?.[0]?.decisionRef;
      expect(opened).toMatch(/^[a-f0-9]{64}$/);
      expect(persisted.pending()).toHaveLength(1);
      auth = "chatgpt";
      s.deps.store.putPlanGate(gate, "next");
      const next = (await snapshot()).sessions[0]?.planApprovals?.[0]?.decisionRef;
      expect(next).toMatch(/^[a-f0-9]{64}$/);
      expect(next).not.toBe(opened);
      persisted.forget(row.id);
      activeRetry = true;
      expect((await snapshot()).sessions[0]?.planApprovals).toBeUndefined();
      activeRetry = false;
      expect((await snapshot()).sessions[0]?.planApprovals?.[0]?.decisionRef).toBe(next);

      const current = s.deps.store.get(row.id)!;
      const packet = collectProviderHandoff({
        session: current,
        id: "observed-handoff",
        targetProvider: "codex",
        now: 1,
        messages: {
          messages: [],
          awaitingInput: false,
          pendingQuestion: null,
          unavailable: "no-transcript",
        },
        queue: s.deps.store.getBuildQueue(row.id),
      });
      s.deps.store.putProviderHandoff({
        id: packet.id,
        sessionId: row.id,
        requestId: "request",
        choice: "codex",
        phase: "observed",
        targetRun: null,
        packet,
        updatedAt: 1,
        waitingForOperator: true,
      });
      const approval = s.deps.store.getPlanGateApproval(row.id)!;
      persisted.defer({
        owner: "planRelease",
        key: `planRelease:${row.id}`,
        target: row.id,
        provider: "codex",
        model: current.model,
        fingerprint: planReleaseFingerprint(approval),
      });
      expect(await s.deps.service.releasePlanGate(row.id, { automatic: true, approval })).toBe(
        false,
      );
      expect(s.deps.store.getPlanGate(row.id)?.effortSwitchError).toBeNull();
      expect((await snapshot()).sessions[0]?.planApprovals?.[0]?.decisionRef).toBe(next);
    } finally {
      Object.assign(s.deps, originals);
      persisted.forget(row.id);
      s.deps.store.archive(row.id);
    }
  });

  test("reports only confirmed native occurrences through separate Read connections", async () => {
    const makeSession = (agentProvider: "claude" | "codex", tag: string) =>
      s.deps.store.create({
        name: `Native question ${tag}`,
        prompt: "private prompt",
        repoPath: s.validRepo,
        baseBranch: "main",
        branch: null,
        worktreePath: join(s.validRepo, tag),
        isolated: false,
        herdrSession: "default",
        herdrAgentId: tag,
        agentProvider,
      });
    const claude = makeSession("claude", "ask-a");
    const other = makeSession("claude", "ask-b");
    const codex = makeSession("codex", "ask-c");
    const sessions = [claude, other, codex];
    const ask: PendingAsk = {
      toolUseId: "PRIVATE_TOOL_ID",
      nearbyMessage: "PRIVATE_NEARBY",
      questions: [
        {
          question: "Pick a color?",
          header: "Color",
          multiSelect: true,
          options: [
            { label: "Red", description: "PRIVATE_DESCRIPTION", preview: "PRIVATE_PREVIEW" },
            { label: "Blue", description: "" },
          ],
        },
      ],
    };
    const menu =
      "PRIVATE_TAIL\nPick a color?\n❯ 1. Red\n  2. Blue\nEnter to select · Esc to cancel";
    let pane = menu.replace("Pick a color?", "Allow the command?");
    let clock = 50_000;
    const receipt = "● User answered Claude's questions:\n  ⎿ · Pick a color? → Blue";
    let history: PositionedPaneHistory = {
      paneId: "ask-a",
      terminalId: "ask-a",
      width: 100,
      boundary: 1000,
      origin: "first rows",
      preceding: "original boundary",
      previous: null,
    };
    const poller = new StatusPoller(
      s.deps.store,
      {
        listAsync: async () =>
          sessions.map((session) => ({
            agent: session.agentProvider ?? "claude",
            agentStatus: "working",
            terminalId: session.herdrAgentId,
            cwd: session.worktreePath,
            paneId: session.herdrAgentId,
            tabId: session.herdrAgentId,
            workspaceId: "fixture",
            name: session.name,
          })),
        readAsync: async (id) => (id === claude.herdrAgentId ? pane : menu),
        readRecentHistory: async () => history,
        reportAgentState: async () => {},
      },
      () => {},
      () => {},
      1000,
      3000,
      undefined,
      () => clock,
    );
    const tick = async () => {
      clock += 5000;
      await poller.tick();
    };
    const codexAsk: PendingAsk = {
      ...ask,
      questions: [0, 1].map((id) => ({ ...ask.questions[0]!, id: String(id), kind: "single" })),
    };
    let visibleCodex = [codexAsk];
    poller.onNativeAttentionChanged = (id) =>
      s.deps.events.emit("session:attention-changed", { id });
    poller.codexQuestions = {
      refresh: async () => {},
      observe: () => visibleCodex,
      pending: () => visibleCodex,
      pendingNative: () =>
        visibleCodex.map((ask) => ({
          ...ask,
          nativeIds: ask.questions.map(({ id }) => `codex-native-${id}`),
        })),
      recheck: () => null,
      prune: () => {},
    };
    const previousPoller = s.deps.poller;
    const previousSignals = config.hooksSignals;
    s.deps.poller = poller;
    config.hooksSignals = true;
    try {
      const read = s.deps.accessTokens!.mint("attention native", null, "read", [s.validRepo]).token;
      const snapshot = async () => {
        const response = await fetch(s.baseUrl + path, {
          method: "POST",
          headers: { ...bearer(read), "content-type": "application/json", connection: "close" },
          body: JSON.stringify({ sessionIds: sessions.map(({ id }) => id) }),
        });
        expect(response.status).toBe(200);
        return (await validateResponse("POST", path, response)) as {
          sessions: { nativeQuestions?: NativeAttentionQuestion[] }[];
        };
      };
      const detail = async (sessionId: string, decisionRef?: string) => {
        const response = await fetch(s.baseUrl + questionPath, {
          method: "POST",
          headers: { ...bearer(read), "content-type": "application/json", connection: "close" },
          body: JSON.stringify({ sessionId, ...(decisionRef ? { decisionRef } : {}) }),
        });
        expect(response.status).toBe(200);
        return (await validateResponse("POST", questionPath, response)) as {
          session: Record<string, unknown> & {
            openRefs?: string[];
            questions?: NativeQuestionDetail[];
          };
        };
      };
      await tick();
      for (const id of [claude.id, other.id]) {
        poller.ingestDialogOpen(id);
        poller.ingestAsk(id, ask);
      }
      await tick();
      expect((await snapshot()).sessions[0]?.nativeQuestions).toBeUndefined();
      pane = "Pick a color?\n1. Red\n2. Blue\nPaste authentication code\nEsc to cancel";
      poller.ingestNotification(claude.id, "permission_prompt");
      await tick();
      expect((await snapshot()).sessions[0]?.nativeQuestions).toBeUndefined();
      pane = menu;
      poller.ingestNotification(claude.id, "permission_prompt");
      const frames = await collectEvents(s, read, tick);
      const invalidations = frames.filter((frame) => frame.event === "session:attention-changed");
      expect(invalidations).toEqual([
        { event: "session:attention-changed", data: { id: claude.id } },
      ]);
      validateEvent("session:attention-changed", invalidations[0]!.data);
      const first = await snapshot();
      const ref = first.sessions[0]?.nativeQuestions?.[0]?.decisionRef ?? "";
      expect(ref).toMatch(/^[a-f0-9]{64}$/);
      expect(first.sessions[0]?.nativeQuestions).toEqual([
        {
          decisionRef: ref,
          provider: "claude",
          question: "Pick a color?",
          kind: "multi",
          options: ["Red", "Blue"],
          revision: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      ]);
      expect(first.sessions[1]?.nativeQuestions?.[0]?.decisionRef).not.toBe(ref);
      expect(first.sessions[2]?.nativeQuestions).toHaveLength(2);
      const secondCodexRef = first.sessions[2]?.nativeQuestions?.[1]?.decisionRef;
      expect(secondCodexRef).not.toBe(first.sessions[2]?.nativeQuestions?.[0]?.decisionRef);
      expect(JSON.stringify(first)).not.toContain("PRIVATE_");
      const claudeDetail = await detail(claude.id, ref);
      expect(claudeDetail.session).toMatchObject({
        availability: "current",
        title: claude.name,
        openRefs: [ref],
        requested: { decisionRef: ref, state: "open" },
        questions: [
          {
            decisionRef: ref,
            provider: "claude",
            requestId: "PRIVATE_TOOL_ID",
            questionId: "0",
            requestRefs: [ref],
            header: "Color",
            question: "Pick a color?",
            kind: "multi",
            multiSelect: true,
            allowOther: true,
            options: [
              { label: "Red", description: "PRIVATE_DESCRIPTION", preview: "PRIVATE_PREVIEW" },
              { label: "Blue", description: "" },
            ],
            incomplete: ["descriptions_missing"],
          },
        ],
      });
      expect(JSON.stringify(claudeDetail)).not.toContain("PRIVATE_NEARBY");
      const codexDetail = await detail(codex.id);
      expect(codexDetail.session.questions?.map((q) => q.questionId)).toEqual([
        "codex-native-0",
        "codex-native-1",
      ]);
      expect(codexDetail.session.openRefs).toEqual(
        first.sessions[2]?.nativeQuestions?.map((q) => q.decisionRef),
      );
      visibleCodex = [{ ...codexAsk, questions: [codexAsk.questions[1]!] }];
      pane =
        "Review your answers\n│ ● Pick a color?\n→ PRIVATE_ANSWER\nReady to submit your answers?\n❯ 1. Submit answers\n  2. Cancel";
      await tick();
      const review = await snapshot();
      expect(review.sessions[0]?.nativeQuestions?.[0]?.decisionRef).toBe(ref);
      expect(review.sessions[2]?.nativeQuestions?.[0]?.decisionRef).toBe(secondCodexRef);
      expect(JSON.stringify(review)).not.toContain("PRIVATE_");
      poller.ingestDialogClosed(claude.id);
      poller.resolveAsk(claude.id, ask.toolUseId, { "Pick a color?": "Blue" });
      poller.ingestDialogOpen(claude.id);
      poller.ingestAsk(claude.id, { ...ask, toolUseId: "PRIVATE_NEXT_ID" });
      pane = `${receipt}\n${menu}`;
      history = { ...history, previous: { preceding: history.preceding, appended: "" } };
      await tick();
      expect((await snapshot()).sessions[0]?.nativeQuestions).toBeUndefined();
      expect((await detail(claude.id, ref)).session).toMatchObject({
        openRefs: [],
        requested: { decisionRef: ref, state: "closed" },
        questions: [],
      });
      history = {
        ...history,
        boundary: 1002,
        previous: { preceding: history.preceding, appended: receipt },
      };
      await tick();
      const next = (await snapshot()).sessions[0]?.nativeQuestions?.[0]?.decisionRef;
      expect(next).toMatch(/^[a-f0-9]{64}$/);
      expect(next).not.toBe(ref);
      pane = "Interrupted · What should Claude do instead?";
      await tick();
      expect((await snapshot()).sessions[0]?.nativeQuestions).toBeUndefined();
    } finally {
      delete s.deps.poller;
      if (previousPoller) s.deps.poller = previousPoller;
      config.hooksSignals = previousSignals;
      for (const session of sessions) s.deps.store.archive(session.id);
    }
  });

  test("returns an ordered, bounded projection for a repo-restricted Read token", async () => {
    const makeSession = (name: string, repoPath: string) =>
      s.deps.store.create({
        name,
        prompt: "private prompt",
        repoPath,
        baseBranch: "main",
        branch: null,
        worktreePath: repoPath,
        isolated: false,
        herdrSession: "default",
        herdrAgentId: "private terminal",
      });
    const own = makeSession("Complete title with spaces", s.validRepo);
    const foreign = makeSession("Foreign title", join(s.validRepo, "other"));
    const missing = "00000000-0000-4000-8000-000000000001";
    try {
      s.deps.store.setHaltReason(own.id, "usage_limit", Date.now());
      const minted = await fetch(`${s.baseUrl}/api/access-tokens`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "attention", scope: "read", repoPaths: [s.validRepo] }),
      });
      expect(minted.status).toBe(201);
      const { token: read } = (await minted.json()) as { token: string };
      const batch = {
        sessionIds: [own.id.toUpperCase(), foreign.id, ...Array<string>(29).fill(missing), own.id],
      };
      validateRequest("POST", path, batch);
      const before = Date.now();
      const res = await fetch(s.baseUrl + path, {
        method: "POST",
        headers: { ...bearer(read), "content-type": "application/json" },
        body: JSON.stringify(batch),
      });
      expect(res.status).toBe(200);
      const body = (await validateResponse("POST", path, res)) as {
        backend: { instanceId: string; name: string };
        sessions: Array<Record<string, unknown> & { observedAt?: number }>;
      };
      expect(body.sessions).toHaveLength(32);
      const observedAt = body.sessions[0]?.observedAt ?? 0;
      expect(observedAt).toBeGreaterThanOrEqual(before);
      expect(observedAt).toBeLessThanOrEqual(Date.now());
      expect(body.sessions[0]).toEqual({
        id: own.id,
        availability: "current",
        title: own.name,
        repoPath: s.validRepo,
        machine: body.backend.name,
        machineInstanceId: body.backend.instanceId,
        observedAt,
        attention: "halted",
        haltReason: "usage_limit",
      });
      expect(body.sessions[1]).toEqual({ id: foreign.id, availability: "unavailable" });
      expect(body.sessions[2]).toEqual({ id: missing, availability: "unavailable" });
      expect(body.sessions[31]).toEqual(body.sessions[0]!);
    } finally {
      s.deps.store.archive(own.id);
      s.deps.store.archive(foreign.id);
    }
  });

  test("rejects malformed, oversized and non-JSON attention requests", async () => {
    const uuid = "00000000-0000-4000-8000-000000000001";
    const invalid = { sessionIds: Array<string>(33).fill(uuid) };
    expect(() => validateRequest("POST", path, invalid)).toThrow();
    for (const [status, contentType, body] of [
      [400, "application/json", JSON.stringify(invalid)],
      [400, "application/json", "{ malformed"],
      [413, "application/json", JSON.stringify({ sessionIds: ["x".repeat(4096)] })],
      [415, "text/plain", JSON.stringify({ sessionIds: [uuid] })],
    ] as const) {
      const res = await fetch(s.baseUrl + path, {
        method: "POST",
        headers: { ...bearer(token), "content-type": contentType },
        body,
      });
      expect(res.status).toBe(status);
      await validateResponse("POST", path, res);
    }
  });
});

describe("GitHub permission requests and grants", () => {
  test("snapshots, answers, revocation and failures match the native contract", async () => {
    const oldRequests = s.deps.ghPermissionRequests,
      oldGrants = s.deps.ghGrants;
    const requests = new GhPermissionRequestService({ events: s.deps.events });
    let result: GhGrantResult = { ok: true };
    s.deps.ghPermissionRequests = requests;
    s.deps.ghGrants = { grant: async () => result, revoke: async () => result };
    const answerPath = "/api/sessions/{id}/gh-permission-request";
    const revokePath = "/api/sessions/{id}/gh-grants/{permission}";
    const send = async (
      method: string,
      template: string,
      body?: unknown,
      permission = "workflows",
    ) => {
      const path = template.replace("{id}", "gh-contract").replace("{permission}", permission);
      const res = await fetch(`${s.baseUrl}${path}`, {
        method,
        headers: { cookie, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      await validateResponse(method, template, res);
      return res.status;
    };
    try {
      requests.request("gh-contract", "workflows", "Fix CI", [".github/workflows/ci.yml"]);
      expect(await send("GET", "/api/gh-permission-requests")).toBe(200);
      expect(await send("POST", answerPath, { outcome: "maybe" })).toBe(400);
      expect(await send("POST", answerPath, { outcome: "granted" })).toBe(200);
      for (const [status, code] of [
        [404, "not-found"],
        [409, "installation-lacks-permission"],
        [502, "mint-failed"],
      ] as const) {
        result = { ok: false, status, code, error: "server explanation" };
        expect(await send("POST", answerPath, { outcome: "granted" })).toBe(status);
        expect(await send("DELETE", revokePath)).toBe(status);
      }
      result = { ok: true };
      expect(await send("DELETE", revokePath)).toBe(200);
      expect(await send("DELETE", revokePath, undefined, "contents")).toBe(400);
      expect(await send("POST", answerPath, { outcome: "denied" })).toBe(200);
      expect(await send("POST", answerPath, { outcome: "denied" })).toBe(404);
      s.deps.ghGrants = undefined;
      expect(await send("DELETE", revokePath)).toBe(503);
      validateEvent("session:gh-permission-request", { id: "gh-contract", request: null });
      validateEvent("session:gh-permission-request", {
        id: "gh-contract",
        request: {
          id: "request",
          permission: "workflows",
          reason: "Fix CI",
          files: [],
          createdAt: 1,
        },
      });
      validateEvent("session:gh-grants", {
        id: "gh-contract",
        ghGrants: [{ permission: "workflows", grantedAt: 1, grantedBy: "token:iPhone" }],
      });
      validateEvent("session:gh-grants", { id: "gh-contract", ghGrants: [] });
    } finally {
      s.deps.ghPermissionRequests = oldRequests;
      s.deps.ghGrants = oldGrants;
    }
  });
});

describe("shared repository requests and grants", () => {
  test("snapshots, answers, revocation and failures match the contract", async () => {
    const { sharedRepoRequests: oldRequests, sharedRepoGrants: oldGrants } = s.deps;
    const requests = new SharedRepoRequestService({ events: s.deps.events });
    let result: SharedRepoGrantResult = { ok: true };
    s.deps.sharedRepoRequests = requests;
    s.deps.sharedRepoGrants = { grant: async () => result, revoke: async () => result };
    const answerPath = "/api/sessions/{id}/shared-repo-request";
    const revokePath = "/api/sessions/{id}/shared-repo-grants";
    const send = async (method: string, template: string, body?: unknown, query = "") => {
      const res = await fetch(
        `${s.baseUrl}${template.replace("{id}", "shared-contract")}${query}`,
        {
          method,
          headers: { cookie, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
      );
      await validateResponse(method, template, res);
      return res.status;
    };
    const repo = "?repo=o%2Flib";
    try {
      const state = requests.request("shared-contract", "o/lib", "Read the API");
      if (state.status !== "open") throw new Error(state.status);
      const { request } = state;
      const granted = { requestId: request.id, outcome: "granted", remember: true };
      expect(await send("GET", "/api/shared-repo-requests")).toBe(200);
      expect(await send("POST", answerPath, { outcome: "granted" })).toBe(400);
      expect(await send("POST", answerPath, granted)).toBe(200);
      for (const [status, code] of [
        [404, "not-found"],
        [409, "resume-needed"],
        [502, "mint-failed"],
      ] as const) {
        result = { ok: false, status, code, error: "server explanation" };
        expect(await send("POST", answerPath, granted)).toBe(status);
      }
      result = { ok: false, status: 404, code: "not-granted", error: "not granted" };
      expect(await send("DELETE", revokePath, undefined, repo)).toBe(404);
      result = { ok: true };
      expect(await send("DELETE", revokePath, undefined, repo)).toBe(200);
      expect(await send("DELETE", revokePath, undefined, "?repo=nope")).toBe(400);
      expect(await send("DELETE", revokePath, undefined, `${repo}&access=create_issues`)).toBe(200);
      const inRepo = s.deps.store.create({
        name: "shared",
        prompt: "p",
        repoPath: s.validRepo,
        baseBranch: "main",
        branch: null,
        worktreePath: s.validRepo,
        isolated: false,
        herdrSession: "h",
        herdrAgentId: "shared-contract",
      });
      const { id, token: restricted } = await mintToken(s, cookie, "one repo");
      await fetch(`${s.baseUrl}/api/access-tokens/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ repoPaths: [s.validRepo] }),
      });
      const refused = await fetch(`${s.baseUrl}${answerPath.replace("{id}", inRepo.id)}`, {
        method: "POST",
        headers: { ...bearer(restricted), "content-type": "application/json" },
        body: JSON.stringify(granted),
      });
      await validateResponse("POST", answerPath, refused);
      expect(refused.status).toBe(403);
      const denied = { requestId: request.id, outcome: "denied" };
      expect(await send("POST", answerPath, denied)).toBe(200);
      expect(await send("POST", answerPath, denied)).toBe(409);
      s.deps.sharedRepoGrants = undefined;
      expect(await send("POST", answerPath, granted)).toBe(503);
      expect(await send("DELETE", revokePath, undefined, repo)).toBe(503);
      validateEvent("session:shared-repo-request", { id: "shared-contract", request: null });
      validateEvent("session:shared-repo-request", { id: "shared-contract", request });
      validateEvent("session:shared-repo-grants", {
        id: "shared-contract",
        sharedRepoGrants: [
          { repo: "o/lib", grantedAt: 1, grantedBy: "operator" },
          { repo: "o/lib", access: "create_issues", grantedAt: 1, grantedBy: "operator" },
        ],
      });
    } finally {
      s.deps.sharedRepoRequests = oldRequests;
      s.deps.sharedRepoGrants = oldGrants;
    }
  });
});

// Sits directly before the coverage gate: it exercises every secured operation once, without
// credentials, and records the 401 coverage the gate then checks for.
describe("unauthenticated sweep", () => {
  test("every secured operation rejects a request without credentials with 401", async () => {
    for (const { method, template } of securedOperations()) {
      const path = template.replace(/\{[^}]+\}/g, "x");
      const init: RequestInit = { method: method.toUpperCase() };
      if (["post", "put", "patch"].includes(method)) {
        init.headers = { "content-type": "application/json" };
        init.body = "{}";
      }
      const res = await fetch(`${s.baseUrl}${path}`, init);
      await validateResponse(method.toUpperCase(), template, res);
      expect(res.status, `${method.toUpperCase()} ${template}`).toBe(401);
    }
  });
});

describe("session-owned terminal", () => {
  test("derives the owner repo and declares create/conflict/failure/missing answers", async () => {
    const source = s.deps.store.create({
      name: "terminal-source",
      prompt: "fixture",
      repoPath: s.validRepo,
      baseBranch: "main",
      branch: "main",
      worktreePath: s.validRepo,
      isolated: false,
      herdrSession: "default",
      herdrAgentId: "term_fixture",
      claudeSessionId: "claude-fixture",
    });
    const original = s.deps.service.create;
    const call = (id = source.id) =>
      fetch(`${s.baseUrl}/api/sessions/${id}/terminal`, {
        method: "POST",
        headers: bearer(token),
      });
    try {
      s.deps.service.create = async (input) => {
        expect(input).toEqual({ repoPath: s.validRepo, terminal: true });
        return { ...source, terminal: true };
      };
      for (const status of [201, 409, 502, 404]) {
        if (status === 409)
          s.deps.service.create = async () => {
            throw new Error("agent_name_taken");
          };
        if (status === 502)
          s.deps.service.create = async () => {
            throw new Error("fixture spawn failed");
          };
        const response = await call(status === 404 ? "missing" : source.id);
        expect(response.status).toBe(status);
        await validateResponse("POST", "/api/sessions/{id}/terminal", response);
      }
    } finally {
      s.deps.service.create = original;
    }
  });
});

// The coverage gate stays the LAST describe in this file for the whole plan; every later
// contract area adds its describe above it.
describe("coverage gate", () => {
  // Block-aware. A path inside a `# ── stream: … ──` block belongs to the stream that
  // added it, and its fixtures live in that stream's own test/contract/<stream>.test.ts.
  // Bun runs test files in filesystem order, so this gate can run BEFORE those files —
  // policing their paths here would fail every stream branch the day it adds a route.
  // Each stream file ends with its own gate over operationsForStream(<name>).
  test("every declared operation outside a stream block was exercised", () => {
    const { operations } = coverage();
    const owned = streamOwnedPaths();
    const missingOps = declaredOperations().filter(
      (o) =>
        !owned.has(operationTemplate(o)) &&
        !o.startsWith("PATCH /api/settings ") &&
        !operations.has(o),
    );
    expect(missingOps).toEqual([]);
  });

  // Block-aware for the same reason, and with the same split: `x-shepherd-events` carries
  // a third marked block per stream, and an event declared inside one is covered by that
  // stream's own test/contract/<stream>.test.ts — which ends with a gate over
  // eventsForStream(<name>) — not here, because Bun's file order may put this file first.
  test("every declared event outside a stream block was exercised", () => {
    const { events } = coverage();
    const owned = streamOwnedEvents();
    expect(declaredEvents().filter((e) => !owned.has(e) && !events.has(e))).toEqual([]);
  });
});

for (const schema of ["CreateSessionRequest", "RelaunchRequest", "HeldQueueInput"]) {
  test(`${schema} accepts long task prompts without truncation`, () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    ajv.addSchema(loadContract() as unknown as object, "contract");
    const validate = ajv.compile({ $ref: `contract#/components/schemas/${schema}` });
    const input = { repoPath: "/repo", baseBranch: "main", prompt: "x".repeat(150_000) };
    expect(validate(input), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...input, prompt: "" })).toBe(false);
  });
}
