import { collectProviderHandoff } from "../../src/provider-handoff";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isAbsolute } from "node:path";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PluginRegistry } from "../../src/plugins/loader";
import Ajv2020 from "ajv/dist/2020";
import { clearBranchStatusCacheForTests } from "../../src/server";
import { SpawnPhaseTracker, registerSpawn, releaseSpawn } from "../../src/spawn-progress";
import type { Epic, EpicRun } from "../../src/epic-core";
import * as fx from "./compose-fixtures";
import { FEDERATION_API_VERSION, instanceIdentity } from "../../src/remote-instances/identity";
import type {
  RemoteInstanceService,
  RemoteInstanceSummary,
} from "../../src/remote-instances/service";
import type { RemoteOutcome } from "../../src/remote-instances/dispatch";
import { HandoffGitError, type HandoffSource } from "../../src/session-handoff";
import {
  bearer,
  coverage,
  login,
  loadContract,
  mintToken,
  restoreAuth,
  startContractServer,
  validateResponse,
  validateEvent,
  validateRequest,
  withAuth,
  type ContractServer,
} from "./harness";
import { eventsForStream, operationsForStream } from "./stream-blocks";

const OPERATIONS = operationsForStream("compose");
const EVENTS = eventsForStream("compose");
let s: ContractServer;
let token: string;
async function get(path: string, auth = true): Promise<Response> {
  return fetch(`${s.baseUrl}${path}`, { headers: auth ? bearer(token) : {} });
}
beforeAll(async () => {
  await withAuth();
  s = startContractServer();
  ({ token } = await mintToken(s, await login(s), "compose contract test"));
});
afterAll(() => {
  try {
    s?.stop();
  } finally {
    restoreAuth();
  }
});

describe("issues", () => {
  test("answers the listing with the viewer, and 400 on a repo outside the root", async () => {
    s.stubs.resolveForge.forge = fx.fakeForge();
    try {
      const ok = await get(`/api/issues?repo=${encodeURIComponent(s.validRepo)}`);
      expect(ok.status).toBe(200);
      const body = (await validateResponse("GET", "/api/issues", ok)) as {
        slug: string | null;
        issues: unknown[];
        viewer: string | null;
        lightweight?: boolean;
      };
      expect(body.slug).toBe("owner/repo");
      expect(body.issues.length).toBe(4);
      // `viewer` is what the "mine & unassigned" filter fails open on when null, so it is
      // asserted rather than assumed.
      expect(body.viewer).toBe("operator");
      expect(body.lightweight).toBe(false);
    } finally {
      s.stubs.resolveForge.forge = null;
    }

    // A repo path outside config.repoRoot is the only 400 this route has.
    const bad = await get("/api/issues?repo=/etc");
    expect(bad.status).toBe(400);
    await validateResponse("GET", "/api/issues", bad);
  });

  test("a repo with no forge is a 200 empty listing, not an error", async () => {
    // resolveForge returns null by default in the harness, which is exactly the real
    // "this repo has no GitHub upstream" case the picker shows `promptsources_no_github` for.
    const ok = await get(`/api/issues?repo=${encodeURIComponent(s.validRepo)}`);
    expect(ok.status).toBe(200);
    const body = (await validateResponse("GET", "/api/issues", ok)) as {
      slug: string | null;
      issues: unknown[];
    };
    expect(body.slug).toBeNull();
    expect(body.issues).toEqual([]);
  });

  test("a throwing listing answers 200 with error: fetch_failed", async () => {
    s.stubs.resolveForge.forge = fx.fakeForge({
      listIssues: async () => {
        throw new Error("rate limited");
      },
    });
    try {
      const ok = await get(`/api/issues?repo=${encodeURIComponent(s.validRepo)}`);
      // NEVER a 5xx: the picker renders `common_issues_load_failed` from this body, and a
      // client that treated it as a transport failure would show the wrong message.
      expect(ok.status).toBe(200);
      const body = (await validateResponse("GET", "/api/issues", ok)) as { error?: string };
      expect(body.error).toBe("fetch_failed");
    } finally {
      s.stubs.resolveForge.forge = null;
    }
  });

  test("401 without a credential", async () => {
    const anon = await get(`/api/issues?repo=${encodeURIComponent(s.validRepo)}`, false);
    expect(anon.status).toBe(401);
    await validateResponse("GET", "/api/issues", anon);
  });
});

describe("commands", () => {
  test("answers a list, 400 on a bad provider, and 401", async () => {
    // No dep to seed: handleCommands reads the real filesystem (the repo dir, ~/.claude,
    // $CODEX_HOME). An empty list is a legitimate answer and the schema must allow it.
    const ok = await get(`/api/commands?repo=${encodeURIComponent(s.validRepo)}&provider=claude`);
    expect(ok.status).toBe(200);
    const body = (await validateResponse("GET", "/api/commands", ok)) as { commands: unknown[] };
    expect(Array.isArray(body.commands)).toBe(true);

    const bad = await get(`/api/commands?repo=${encodeURIComponent(s.validRepo)}&provider=nope`);
    expect(bad.status).toBe(400);
    await validateResponse("GET", "/api/commands", bad);

    const anon = await get("/api/commands", false);
    expect(anon.status).toBe(401);
    await validateResponse("GET", "/api/commands", anon);
  });
});

describe("create from an issue", () => {
  test("a create carrying issueRef is accepted and the session records it", async () => {
    const res = await fetch(`${s.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(token) },
      body: JSON.stringify({
        repoPath: s.validRepo,
        baseBranch: "main",
        prompt: "Bearbeite Issue #412: Rate-limit the admin route",
        issueRef: {
          number: 412,
          url: "https://example.test/i/412",
          title: "Rate-limit the admin route",
          body: "The admin route bypasses the limiter entirely.",
        },
      }),
    });
    expect(res.status).toBe(201);
    const session = (await res.json()) as { id: string; issueNumber: number | null };
    // The whole point of the field: the session remembers which issue it came from, which is
    // what the row's issue badge and the drain's claim label read.
    expect(session.issueNumber).toBe(412);
  });
});

describe("epics", () => {
  test("non-empty epics match the actual emitter payload", async () => {
    const previousDrain = s.deps.drain;
    // This list route only checks drain presence; it never invokes a drain method.
    s.deps.drain = {} as NonNullable<typeof s.deps.drain>;
    s.stubs.resolveForge.forge = fx.fakeForge({
      listSubIssueSummaries: async () => ({
        summaries: new Map([[412, { total: 2, completed: 0 }]]),
        subIssueNumbers: [413, 414],
        childrenByParent: new Map([[412, [413, 414]]]),
      }),
    });
    try {
      const ok = await get(`/api/epics?repo=${encodeURIComponent(s.validRepo)}`);
      expect(ok.status).toBe(200);
      expect(await validateResponse("GET", "/api/epics", ok)).toEqual(fx.epicListing);
    } finally {
      s.deps.drain = previousDrain;
      s.stubs.resolveForge.forge = null;
    }
  });

  test("answers an empty listing without a drain, 400 on an invalid repo, and 401", async () => {
    const ok = await get(`/api/epics?repo=${encodeURIComponent(s.validRepo)}`);
    expect(ok.status).toBe(200);
    expect(await validateResponse("GET", "/api/epics", ok)).toEqual({ epics: [], subIssues: [] });
    const bad = await get("/api/epics?repo=/etc");
    expect(bad.status).toBe(400);
    await validateResponse("GET", "/api/epics", bad);
    const anon = await get(`/api/epics?repo=${encodeURIComponent(s.validRepo)}`, false);
    expect(anon.status).toBe(401);
    await validateResponse("GET", "/api/epics", anon);
  });
});

describe("epic", () => {
  const q = () => `?repo=${encodeURIComponent(s.validRepo)}&parent=412`;
  async function call(
    method: string,
    template: string,
    path: string,
    status: number,
    body?: unknown,
    auth = true,
  ): Promise<unknown> {
    if (body !== undefined && status === 200) validateRequest(method, template, body);
    const res = await fetch(`${s.baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(auth ? bearer(token) : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(res.status, `${method} ${path}`).toBe(status);
    return await validateResponse(method, template, res);
  }

  test("503 without a drain, 400 on a bad repo or parent, 401 without a credential", async () => {
    for (const [method, template, body] of [
      ["GET", "/api/epic", undefined],
      ["PUT", "/api/epic", { status: "running" }],
      ["POST", "/api/epic/approve-next", undefined],
      ["POST", "/api/epic/queue", undefined],
      ["DELETE", "/api/epic/queue", undefined],
      ["GET", "/api/epic/auto-fix", undefined],
      ["POST", "/api/epic/auto-fix", { option: "trusted" }],
    ] as const) {
      expect(await call(method, template, `${template}${q()}`, 503, body)).toEqual({
        error: "drain unavailable",
      });
      await call(method, template, `${template}?repo=/etc&parent=412`, 400, body);
      await call(
        method,
        template,
        `${template}?repo=${encodeURIComponent(s.validRepo)}&parent=0`,
        400,
        body,
      );
      await call(method, template, `${template}${q()}`, 401, body, false);
    }
    const reorder = `/api/epic/queue?repo=${encodeURIComponent(s.validRepo)}`;
    expect(await call("PUT", "/api/epic/queue", reorder, 503, { order: [] })).toEqual({
      error: "drain unavailable",
    });
    await call("PUT", "/api/epic/queue", `/api/epic/queue?repo=/etc`, 400, { order: [] });
    await call("PUT", "/api/epic/queue", reorder, 400, { order: [0] });
    await call("PUT", "/api/epic/queue", reorder, 401, { order: [] }, false);
  });

  test("get, patch and approve-next answer the assembled epic, or ok when it vanished", async () => {
    const previousDrain = s.deps.drain;
    let found = true;
    let ticks = 0;
    const approved: string[] = [];
    s.deps.drain = {
      promoteQueuedEpic: () => null,
      buildEpic: async (_dir: string, run: EpicRun) => (found ? fx.epic(run) : null),
      approveEpicNext: (dir: string) => {
        approved.push(dir);
      },
      tick: async () => {
        ticks++;
      },
    } as unknown as NonNullable<typeof s.deps.drain>;
    try {
      const got = (await call("GET", "/api/epic", `/api/epic${q()}`, 200)) as Epic;
      expect(got.run).toMatchObject({ parentIssueNumber: 412, mode: "auto", status: "idle" });
      expect(got.children.map((c) => c.state)).toEqual(["in-review", "blocked"]);

      const patch = { mode: "attended", status: "paused", agentProvider: "claude", effort: "high" };
      const patched = (await call("PUT", "/api/epic", `/api/epic${q()}`, 200, patch)) as Epic;
      expect(patched.run).toMatchObject({ ...patch, repoPath: s.validRepo });
      expect(s.deps.store.getEpicRun(s.validRepo)).toMatchObject(patch);
      for (const bad of [{ status: "done" }, { mode: "auto", extra: 1 }]) {
        expect(() => validateRequest("PUT", "/api/epic", bad)).toThrow();
        await call("PUT", "/api/epic", `/api/epic${q()}`, 400, bad);
      }
      // The machine the children run on: an unknown one is refused, null makes it automatic.
      const unknownMachine = { machine: "a2222222-2222-4222-8222-222222222222" };
      validateRequest("PUT", "/api/epic", unknownMachine);
      await call("PUT", "/api/epic", `/api/epic${q()}`, 422, unknownMachine);
      await call("PUT", "/api/epic", `/api/epic${q()}`, 200, { machine: null });

      const next = (await call(
        "POST",
        "/api/epic/approve-next",
        `/api/epic/approve-next${q()}`,
        200,
      )) as Epic;
      expect(next.run.mode).toBe("attended");
      expect(approved).toEqual([s.validRepo]);
      expect(ticks).toBe(2); // the paused PUT kicks one, approve-next awaits one

      found = false;
      await call("GET", "/api/epic", `/api/epic${q()}`, 404);
      expect(await call("PUT", "/api/epic", `/api/epic${q()}`, 200, { status: "idle" })).toEqual({
        ok: true,
      });
      expect(
        await call("POST", "/api/epic/approve-next", `/api/epic/approve-next${q()}`, 200),
      ).toEqual({ ok: true });
    } finally {
      s.deps.drain = previousDrain;
      s.deps.store.setEpicRun({
        repoPath: s.validRepo,
        parentIssueNumber: 412,
        mode: "auto",
        status: "idle",
      });
    }
  });

  test("base-override and base-rework answer ok or the drain's refusal with its reason (#3101)", async () => {
    const previousDrain = s.deps.drain;
    type BaseError = "no-epic" | "transient" | "not-conflicting" | "busy" | "spawn-failed";
    let refusal: BaseError | null = null;
    const overrides: string[] = [];
    s.deps.drain = {
      overrideEpicBaseHold: async (_dir: string, parent: number, kind: string) => {
        if (refusal) return { ok: false, error: refusal };
        overrides.push(`${parent}:${kind}`);
        return { ok: true };
      },
      resolveEpicBaseConflict: async () => (refusal ? { ok: false, error: refusal } : { ok: true }),
    } as unknown as NonNullable<typeof s.deps.drain>;
    const override = (kind: string) => `/api/epic/base-override${q()}&kind=${kind}`;
    const rework = `/api/epic/base-rework${q()}`;
    try {
      const T_OVERRIDE = "/api/epic/base-override";
      const T_REWORK = "/api/epic/base-rework";
      expect(await call("POST", T_OVERRIDE, override("base"), 200)).toEqual({ ok: true });
      expect(await call("POST", T_OVERRIDE, override("predecessor"), 200)).toEqual({ ok: true });
      expect(overrides).toEqual(["412:base", "412:predecessor"]);
      await call("POST", T_OVERRIDE, override("other"), 400);
      expect(await call("POST", T_REWORK, rework, 202)).toEqual({ ok: true });
      for (const [error, status] of [
        ["no-epic", 404],
        ["transient", 502],
      ] as const) {
        refusal = error;
        expect(await call("POST", T_OVERRIDE, override("base"), status)).toMatchObject({
          reason: error,
        });
      }
      for (const [error, status] of [
        ["no-epic", 404],
        ["not-conflicting", 409],
        ["busy", 409],
        ["spawn-failed", 502],
      ] as const) {
        refusal = error;
        expect(await call("POST", T_REWORK, rework, status)).toMatchObject({ reason: error });
      }
      s.deps.drain = undefined;
      for (const [template, path] of [
        [T_OVERRIDE, override("base")],
        [T_REWORK, rework],
      ] as const) {
        expect(await call("POST", template, path, 503)).toEqual({ error: "drain unavailable" });
        await call("POST", template, path.replace(/repo=[^&]+/, "repo=/etc"), 400);
        await call("POST", template, path, 401, undefined, false);
      }
    } finally {
      s.deps.drain = previousDrain;
    }
  });

  test("auto-fix answers the blockers model, applies an enabled fix or cause fix and restores it (#3453, #3456)", async () => {
    const previousDrain = s.deps.drain;
    const before = s.deps.store.getRepoConfig(s.validRepo);
    let ticks = 0;
    s.deps.drain = {
      buildEpic: async (_dir: string, run: EpicRun) => fx.epic(run),
      tick: async () => {
        ticks++;
      },
      autoBlockers: () => fx.autoBlockersCaseA,
    } as unknown as NonNullable<typeof s.deps.drain>;
    const path = `/api/epic/auto-fix${q()}`;
    try {
      expect(await call("GET", "/api/epic/auto-fix", path, 200)).toEqual(fx.autoBlockersCaseA);
      // Codex: Autonomous alone is offered disabled.
      expect(await call("POST", "/api/epic/auto-fix", path, 409, { option: "autonomous" })).toEqual(
        { error: "option unavailable" },
      );
      for (const bad of [
        { option: "bogus" },
        { cause: "sandbox_backend_unavailable" },
        { restore: {} },
      ]) {
        expect(() => validateRequest("POST", "/api/epic/auto-fix", bad)).toThrow();
        await call("POST", "/api/epic/auto-fix", path, 400, bad);
      }

      const applied = (await call("POST", "/api/epic/auto-fix", path, 200, {
        option: "autonomous_claude",
      })) as { previous: Record<string, unknown> };
      expect(applied.previous).toEqual({
        sandboxProfile: before.sandboxProfile,
        agentProvider: null,
        model: null,
        effort: null,
      });
      expect(s.deps.store.getRepoConfig(s.validRepo).sandboxProfile).toBe("autonomous");
      await call("POST", "/api/epic/auto-fix", path, 200, { restore: applied.previous });
      expect(s.deps.store.getRepoConfig(s.validRepo).sandboxProfile).toBe(before.sandboxProfile);

      // #3456: one cause's own fix — the repo's sandbox alone.
      const repoFix = (await call("POST", "/api/epic/auto-fix", path, 200, {
        cause: "sandbox_interactive",
      })) as { previous: Record<string, unknown> };
      expect(repoFix.previous).toEqual({ sandboxProfile: before.sandboxProfile });
      expect(s.deps.store.getRepoConfig(s.validRepo).sandboxProfile).toBe("autonomous");
      expect(ticks).toBe(3);
    } finally {
      s.deps.drain = previousDrain;
      s.deps.store.setRepoConfig(s.validRepo, before);
      s.deps.store.setEpicRun({
        repoPath: s.validRepo,
        parentIssueNumber: 412,
        mode: "auto",
        status: "idle",
      });
    }
  });

  test("patch refuses to stop or pause an epic that does not lead; a start records why the leader stopped", async () => {
    const previousDrain = s.deps.drain;
    s.deps.drain = {
      promoteQueuedEpic: () => null,
      buildEpic: async (dir: string, run: EpicRun) => {
        const runEnd = s.deps.store.getEpicRunEnd(dir, run.parentIssueNumber);
        return runEnd ? { ...fx.epic(run), runEnd } : fx.epic(run);
      },
      tick: async () => {},
    } as unknown as NonNullable<typeof s.deps.drain>;
    const other = `/api/epic?repo=${encodeURIComponent(s.validRepo)}&parent=413`;
    try {
      s.deps.store.setEpicRun({
        repoPath: s.validRepo,
        parentIssueNumber: 412,
        mode: "auto",
        status: "running",
      });
      for (const status of ["idle", "paused"]) {
        expect(await call("PUT", "/api/epic", other, 409, { status })).toEqual({
          error: "another epic leads",
        });
      }
      expect(s.deps.store.getEpicRun(s.validRepo)).toMatchObject({
        parentIssueNumber: 412,
        status: "running",
      });

      await call("PUT", "/api/epic", other, 200, { status: "running" });
      const superseded = (await call("GET", "/api/epic", `/api/epic${q()}`, 200)) as Epic;
      // The start came through the minted bearer token, so the record names it.
      expect(superseded.runEnd).toMatchObject({
        cause: "superseded",
        successor: 413,
        via: "compose contract test",
      });
    } finally {
      s.deps.drain = previousDrain;
      s.deps.store.setEpicRun({
        repoPath: s.validRepo,
        parentIssueNumber: 412,
        mode: "auto",
        status: "idle",
      });
    }
  });

  test("queue answers 409 without a leader, else the assembled epic; unqueue always answers", async () => {
    const previousDrain = s.deps.drain;
    s.deps.drain = {
      promoteQueuedEpic: () => null,
      buildEpic: async (_dir: string, run: EpicRun) => fx.epic(run),
      tick: async () => {},
    } as unknown as NonNullable<typeof s.deps.drain>;
    const qq = (parent: number) =>
      `/api/epic/queue?repo=${encodeURIComponent(s.validRepo)}&parent=${parent}`;
    try {
      expect(await call("POST", "/api/epic/queue", qq(413), 409)).toEqual({
        error: "no leading epic",
      });
      s.deps.store.setEpicRun({
        repoPath: s.validRepo,
        parentIssueNumber: 412,
        mode: "auto",
        status: "running",
      });
      expect(await call("POST", "/api/epic/queue", qq(412), 409)).toEqual({
        error: "epic already leads",
      });
      const queued = (await call("POST", "/api/epic/queue", qq(413), 200)) as Epic;
      expect(queued.run).toMatchObject({ parentIssueNumber: 413, status: "idle" });
      await call("POST", "/api/epic/queue", qq(414), 200);
      const reorder = `/api/epic/queue?repo=${encodeURIComponent(s.validRepo)}`;
      expect(await call("PUT", "/api/epic/queue", reorder, 200, { order: [414, 413] })).toEqual({
        queued: [414, 413],
      });
      expect(await call("PUT", "/api/epic/queue", reorder, 409, { order: [413] })).toEqual({
        error: "queue changed",
      });
      await call("DELETE", "/api/epic/queue", qq(414), 200);
      const dequeued = (await call("DELETE", "/api/epic/queue", qq(413), 200)) as Epic;
      expect(dequeued.run.parentIssueNumber).toBe(413);
      expect(s.deps.store.listEpicQueue(s.validRepo)).toEqual([]);
    } finally {
      s.deps.drain = previousDrain;
      s.deps.store.removeEpicQueueEntry(s.validRepo, 413);
      s.deps.store.removeEpicQueueEntry(s.validRepo, 414);
      s.deps.store.setEpicRun({
        repoPath: s.validRepo,
        parentIssueNumber: 412,
        mode: "auto",
        status: "idle",
      });
    }
  });
});

describe("repo and base branch", () => {
  test("the repair request schema rejects unknown keys instead of accepting branch typos", () => {
    const validate = new Ajv2020({ strict: false }).compile(
      loadContract().components.schemas.InitEmptyCommitRequest as object,
    );
    expect(validate({ repo: "/repo" })).toBe(true);
    expect(validate({ repo: "/repo", branch: "trunk" })).toBe(true);
    expect(validate({ repo: "/repo", brnach: "trunk" })).toBe(false);
  });

  test("lists an unborn repo, rejects an invalid repo, and requires auth", async () => {
    const ok = await get(`/api/branches?repo=${encodeURIComponent(s.validRepo)}`);
    expect(ok.status).toBe(200);
    expect(await validateResponse("GET", "/api/branches", ok)).toEqual({
      branches: [],
      current: null,
      default: null,
    });
    const bad = await get("/api/branches?repo=/etc");
    expect(bad.status).toBe(400);
    expect(await validateResponse("GET", "/api/branches", bad)).toEqual({ error: "invalid repo" });
    const anon = await get("/api/branches", false);
    expect(anon.status).toBe(401);
    await validateResponse("GET", "/api/branches", anon);
  });

  test("checks a local commitless repo without a remote, both 400 reasons, and 401", async () => {
    clearBranchStatusCacheForTests();
    try {
      const ok = await get(
        `/api/branch-status?repo=${encodeURIComponent(s.validRepo)}&branch=main`,
      );
      expect(ok.status).toBe(200);
      expect(await validateResponse("GET", "/api/branch-status", ok)).toEqual({
        behind: 0,
        ahead: 0,
        diverged: false,
        hasUpstream: false,
        localExists: false,
      });
      for (const [query, error] of [
        ["repo=/etc&branch=main", "invalid repo"],
        [`repo=${encodeURIComponent(s.validRepo)}&branch=-bad`, "invalid branch"],
      ]) {
        clearBranchStatusCacheForTests();
        const bad = await get(`/api/branch-status?${query}`);
        expect(bad.status).toBe(400);
        expect(await validateResponse("GET", "/api/branch-status", bad)).toEqual({ error });
      }
      const anon = await get("/api/branch-status", false);
      expect(anon.status).toBe(401);
      await validateResponse("GET", "/api/branch-status", anon);
    } finally {
      clearBranchStatusCacheForTests();
    }
  });

  test("repairs only the harness repo and covers invalid repo, invalid branch, and auth", async () => {
    const post = (repo: string, branch: string, auth = true) =>
      fetch(`${s.baseUrl}/api/repos/init-empty-commit`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(auth ? bearer(token) : {}) },
        body: JSON.stringify({ repo, branch }),
      });
    for (const [repo, branch, status, error] of [
      ["/etc", "main", 400, "invalid repo"],
      [s.validRepo, "-bad", 422, "invalid branch"],
    ] as const) {
      const bad = await post(repo, branch);
      expect(bad.status).toBe(status);
      expect(await validateResponse("POST", "/api/repos/init-empty-commit", bad)).toEqual({
        error,
      });
    }
    const anon = await post(s.validRepo, "main", false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/repos/init-empty-commit", anon);
    try {
      const ok = await post(s.validRepo, "main");
      expect(ok.status).toBe(200);
      expect(await validateResponse("POST", "/api/repos/init-empty-commit", ok)).toEqual({
        branch: "main",
      });
      clearBranchStatusCacheForTests();
      const status = await get(
        `/api/branch-status?repo=${encodeURIComponent(s.validRepo)}&branch=main`,
      );
      expect(status.status).toBe(200);
      expect(await validateResponse("GET", "/api/branch-status", status)).toEqual({
        behind: 0,
        ahead: 0,
        diverged: false,
        hasUpstream: false,
        localExists: true,
      });
      const branches = await get(`/api/branches?repo=${encodeURIComponent(s.validRepo)}`);
      expect(await validateResponse("GET", "/api/branches", branches)).toEqual({
        branches: ["main"],
        current: "main",
        default: null,
      });
    } finally {
      clearBranchStatusCacheForTests();
    }
  });
});

describe("uploads", () => {
  const form = () => {
    const body = new FormData();
    body.append("file", new File(["attachment bytes"], "original.txt", { type: "text/plain" }));
    return body;
  };
  const upload = (body: FormData, query = "", auth = true) =>
    fetch(`${s.baseUrl}/api/uploads${query}`, {
      method: "POST",
      headers: auth ? bearer(token) : {},
      body,
    });

  test("multipart file stages exact bytes and returns an absolute path", async () => {
    const response = await upload(form());
    expect(response.status).toBe(200);
    const body = (await validateResponse("POST", "/api/uploads", response)) as { path: string };
    expect(isAbsolute(body.path)).toBe(true);
    expect(readFileSync(body.path, "utf8")).toBe("attachment bytes");
  });

  test("missing file is 400, a tiny seam exercises 413, optional unknown session is 404, and auth is required", async () => {
    const missing = await upload(new FormData());
    expect(missing.status).toBe(400);
    expect(await validateResponse("POST", "/api/uploads", missing)).toEqual({
      error: "missing file field",
    });
    s.setMaxUploadBytes(2);
    try {
      const large = await upload(form());
      expect(large.status).toBe(413);
      expect(await validateResponse("POST", "/api/uploads", large)).toEqual({
        error: "file too large",
      });
    } finally {
      s.setMaxUploadBytes(undefined);
    }
    const unknown = await upload(form(), "?session=does-not-exist");
    expect(unknown.status).toBe(404);
    expect(await validateResponse("POST", "/api/uploads", unknown)).toEqual({
      error: "unknown session",
    });
    const anon = await upload(form(), "", false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/uploads", anon);
  });
});

describe("shaping round", () => {
  async function post(path: string, body: unknown, auth = true) {
    return fetch(`${s.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth ? bearer(token) : {}) },
      body: JSON.stringify(body),
    });
  }
  const request = () => ({
    repoPath: s.validRepo,
    prompt: "Add limits",
    provider: "codex",
    model: null,
  });

  test("200 carries the shared question form and accepts a default model", async () => {
    s.stubs.shapeTask.impl = async (...args: unknown[]) => {
      expect(args).toEqual([s.validRepo, "Add limits", "codex", null]);
      return fx.shapeRound;
    };
    try {
      const res = await post("/api/shape", request());
      expect(res.status).toBe(200);
      expect(await validateResponse("POST", "/api/shape", res)).toEqual(fx.shapeRound);
    } finally {
      s.stubs.shapeTask.impl = null;
    }
  });

  test("both 400 reasons, all four 422 slugs, unwired 503, and 401", async () => {
    for (const [body, error] of [
      [
        { ...request(), provider: "invalid" },
        "body must be {repoPath, prompt, provider: 'claude'|'codex', model?: string}",
      ],
      [{ ...request(), repoPath: "/etc" }, "invalid repo"],
    ] as const) {
      const res = await post("/api/shape", body);
      expect(res.status).toBe(400);
      expect(await validateResponse("POST", "/api/shape", res)).toEqual({ error });
    }
    for (const error of ["empty-prompt", "spawn-failed", "timeout", "unavailable"] as const) {
      s.stubs.shapeTask.impl = async () => ({ error });
      try {
        const res = await post("/api/shape", request());
        expect(res.status).toBe(422);
        expect(await validateResponse("POST", "/api/shape", res)).toEqual({ error });
      } finally {
        s.stubs.shapeTask.impl = null;
      }
    }
    const previous = s.deps.shapeTask;
    s.deps.shapeTask = undefined;
    try {
      const res = await post("/api/shape", request());
      expect(res.status).toBe(503);
      expect(await validateResponse("POST", "/api/shape", res)).toEqual({ error: "unavailable" });
    } finally {
      s.deps.shapeTask = previous;
    }
    const anon = await post("/api/shape", request(), false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/shape", anon);
  });

  test("hint returns prescribing or null, rejects invalid prompts, and requires auth", async () => {
    const previous = s.deps.promptHint;
    try {
      for (const hint of ["prescribing", null] as const) {
        s.deps.promptHint = async () => hint;
        validateRequest("POST", "/api/shape/hint", fx.shapeHintRequest);
        const res = await post("/api/shape/hint", fx.shapeHintRequest);
        expect(res.status).toBe(200);
        expect(await validateResponse("POST", "/api/shape/hint", res)).toEqual({ hint });
      }
      s.deps.promptHint = undefined;
      const off = await post("/api/shape/hint", fx.shapeHintRequest);
      expect(off.status).toBe(200);
      expect(await validateResponse("POST", "/api/shape/hint", off)).toEqual({ hint: null });
      const bad = await post("/api/shape/hint", {});
      expect(bad.status).toBe(400);
      expect(await validateResponse("POST", "/api/shape/hint", bad)).toEqual({
        error: "body must be {prompt: string}",
      });
      const anon = await post("/api/shape/hint", fx.shapeHintRequest, false);
      expect(anon.status).toBe(401);
      await validateResponse("POST", "/api/shape/hint", anon);
    } finally {
      s.deps.promptHint = previous;
    }
  });

  test("brief resolves answers, supports draft-only rounds, rejects an invalid round, and requires auth", async () => {
    const answers = [
      { blockId: "shape-questions", questionId: "scope", optionIndices: [0] },
      { blockId: "shape-questions", questionId: "checks", optionIndices: [] },
      { blockId: "shape-questions", questionId: "detail", text: "Preserve latency" },
      { blockId: "wrong-block", questionId: "detail", text: "UNTRUSTED" },
    ];
    const res = await post("/api/shape/brief", { ...fx.shapeRound, answers });
    expect(res.status).toBe(200);
    const body = (await validateResponse("POST", "/api/shape/brief", res)) as { brief: string };
    expect(body.brief).toContain("Missing limits");
    expect(body.brief).toContain("Admin");
    expect(body.brief).toContain("Preserve latency");
    expect(body.brief).not.toContain("UNTRUSTED");
    const draftOnly = await post("/api/shape/brief", {
      ...fx.shapeRound,
      block: { ...fx.shapeRound.block, questions: [] },
      answers: [],
    });
    expect(draftOnly.status).toBe(200);
    await validateResponse("POST", "/api/shape/brief", draftOnly);
    const bad = await post("/api/shape/brief", {});
    expect(bad.status).toBe(400);
    expect(await validateResponse("POST", "/api/shape/brief", bad)).toEqual({
      error: "invalid round",
    });
    const anon = await post("/api/shape/brief", fx.shapeRound, false);
    expect(anon.status).toBe(401);
    await validateResponse("POST", "/api/shape/brief", anon);
  });
});

describe("spawn progress and cancellation", () => {
  test("validates real phase frames and all cancel outcomes", async () => {
    const id = "compose-task-nine";
    const tracker = new SpawnPhaseTracker({
      spawnId: id,
      log: () => {},
      emit: (frame) => validateEvent("spawn:progress", frame),
    });
    registerSpawn(tracker);
    const cancel = (spawnId: string, auth = true) =>
      fetch(`${s.baseUrl}/api/spawns/${spawnId}/cancel`, {
        method: "POST",
        headers: auth ? bearer(token) : {},
      });
    try {
      for (const phase of ["base", "worktree", "prompt", "launch", "agent"] as const) {
        await tracker.phase(phase, async () => {});
      }
      const ok = await cancel(id);
      expect(ok.status).toBe(200);
      expect(await validateResponse("POST", "/api/spawns/{id}/cancel", ok)).toEqual({
        canceled: true,
      });
      for (const [spawnId, auth, status] of [
        ["bad", true, 400],
        ["unknown-spawn", true, 404],
        [id, false, 401],
      ] as const) {
        const response = await cancel(spawnId, auth);
        expect(response.status).toBe(status);
        await validateResponse("POST", "/api/spawns/{id}/cancel", response);
      }
    } finally {
      releaseSpawn(id);
    }
    const sealed = new SpawnPhaseTracker({ spawnId: id, log: () => {} });
    registerSpawn(sealed);
    try {
      sealed.seal();
      expect(await validateResponse("POST", "/api/spawns/{id}/cancel", await cancel(id))).toEqual({
        canceled: false,
      });
    } finally {
      releaseSpawn(id);
    }
  });
});

describe("compose session actions", () => {
  const request = (method: string, path: string, body?: unknown, auth = true) =>
    fetch(`${s.baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(auth ? bearer(token) : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  async function check(
    method: string,
    route: string,
    path: string,
    status: number,
    body?: unknown,
    auth = true,
  ) {
    const res = await request(method, path, body, auth);
    expect(res.status).toBe(status);
    return validateResponse(method, route, res);
  }
  async function seed(linked = false) {
    const res = await request("POST", "/api/sessions", {
      repoPath: s.validRepo,
      baseBranch: "main",
      prompt: "Compose actions",
      ...(linked
        ? {
            issueRef: {
              number: 412,
              title: "Fix",
              body: "Details",
              url: "https://example.test/412",
            },
          }
        : {}),
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    return s.deps.store.get(id)!;
  }

  test("provider handoff readback validates bounded evidence, cursors, authentication and ownership", async () => {
    const session = await seed();
    const packet = collectProviderHandoff({
      session,
      id: "contract-handoff",
      targetProvider: "codex",
      now: 1,
      messages: {
        messages: [],
        awaitingInput: false,
        pendingQuestion: null,
        unavailable: "no-transcript",
      },
      queue: s.deps.store.getBuildQueue(session.id),
    });
    s.deps.store.putProviderHandoff({
      id: packet.id,
      sessionId: session.id,
      requestId: "contract-readback",
      choice: "codex",
      phase: "observed",
      targetRun: null,
      packet,
      updatedAt: 1,
    });
    const route = "/api/sessions/{id}/provider-handoffs/{handoffId}";
    const path = `/api/sessions/${session.id}/provider-handoffs/${packet.id}`;
    const page = (await check("GET", route, path, 200)) as {
      text: string;
      nextCursor: string | null;
    };
    expect(page.text).toContain("contract-handoff");
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(16 * 1024);
    await check("GET", route, `${path}?cursor=-1`, 400);
    await check("GET", route, path, 401, undefined, false);
    await check("GET", route, `/api/sessions/${session.id}/provider-handoffs/missing`, 404);
  });

  test("steers round-trip all scopes; invalid payload and authentication", async () => {
    await check("GET", "/api/steers", "/api/steers", 200); // Complete the one-time legacy migration first.
    expect(await check("PUT", "/api/steers", "/api/steers", 200, fx.steers)).toEqual(fx.steers);
    expect(await check("GET", "/api/steers", "/api/steers", 200)).toEqual(fx.steers);
    for (const body of [{}, [{ ...fx.steers[0], inSteerBar: false, onIssues: false }]]) {
      await check("PUT", "/api/steers", "/api/steers", 400, body);
    }
    await check("GET", "/api/steers", "/api/steers", 401, undefined, false);
    await check("PUT", "/api/steers", "/api/steers", 401, [], false);
  });

  test("recommendation uses provider/model, with no-history for unknown sessions and no 404", async () => {
    const route = "/api/sessions/{id}/recommend-prompt";
    const path = "/api/sessions/missing/recommend-prompt";
    const choice = { provider: "codex", model: "gpt-6-astra" };
    const previous = s.deps.recommend;
    try {
      s.deps.recommend = async (id, provider, model) => {
        expect([id, provider, model]).toEqual(["missing", "codex", "gpt-6-astra"]);
        return { prompt: "Run regression tests" };
      };
      expect(await check("POST", route, path, 200, choice)).toEqual({
        prompt: "Run regression tests",
      });
      for (const error of ["no-history", "spawn-failed", "timeout", "unavailable"] as const) {
        s.deps.recommend = async () => ({ error });
        expect(await check("POST", route, path, 422, choice)).toEqual({ error });
      }
      s.deps.recommend = undefined;
      await check("POST", route, path, 503, choice);
      await check("POST", route, path, 400, { provider: "other" });
      await check("POST", route, path, 401, choice, false);
    } finally {
      s.deps.recommend = previous;
    }
  });

  test("leftovers include process metadata, unavailable probes, and unknown ids", async () => {
    const route = "/api/sessions/{id}/leftovers";
    const original = s.deps.service.leftovers;
    const health = s.deps.service.leftoverProbesUnavailable;
    try {
      s.deps.service.leftovers = () => fx.leftovers;
      s.deps.service.leftoverProbesUnavailable = () => false;
      expect(await check("GET", route, "/api/sessions/test/leftovers", 200)).toEqual({
        leftovers: fx.leftovers,
        probesUnavailable: false,
      });
      s.deps.service.leftovers = original;
      s.deps.service.leftoverProbesUnavailable = () => true;
      expect(await check("GET", route, "/api/sessions/missing/leftovers", 200)).toEqual({
        leftovers: [],
        probesUnavailable: true,
      });
      await check("GET", route, "/api/sessions/missing/leftovers", 401, undefined, false);
    } finally {
      s.deps.service.leftovers = original;
      s.deps.service.leftoverProbesUnavailable = health;
    }
  });

  for (const action of ["variant", "replace"] as const) {
    test(`${action}: success, validation, not-found, both conflicts, upstream failure and auth`, async () => {
      const original = await seed();
      const fresh = await seed();
      const route = `/api/sessions/{id}/${action}`;
      const path = `/api/sessions/${original.id}/${action}`;
      const choice = {
        agentProvider: "codex" as const,
        model: "gpt-6-astra",
        effort: "high",
        ...(action === "replace" ? { handoffMode: "summarize" as const } : {}),
      };
      const variant = s.deps.service.startVariant;
      const replace = s.deps.service.replaceAgent;
      const status = action === "variant" ? 201 : 200;
      try {
        s.deps.service.startVariant = async (id, selected) => {
          expect(id).toBe(original.id);
          expect(selected).toEqual(choice);
          return { variant: fresh, original };
        };
        s.deps.service.replaceAgent = async (id, selected) => {
          expect(id).toBe(original.id);
          expect(selected).toEqual(choice);
          return original;
        };
        const result = (await check("POST", route, path, status, choice)) as {
          session: { id: string };
        };
        expect(result.session.id).toBe(action === "variant" ? fresh.id : original.id);
        await check("POST", route, path, 400, { agentProvider: "bad" });
        await check("POST", route, `/api/sessions/missing/${action}`, 404, choice);
        await check("POST", route, path, 401, choice, false);
        s.deps.store.update(original.id, { status: "archived" });
        expect(await check("POST", route, path, 409, choice)).toEqual({
          error: "already archived",
        });
        s.deps.store.update(original.id, { status: original.status });
        s.deps.service.startVariant = async () => {
          throw new Error("spawn failed");
        };
        s.deps.service.replaceAgent = async () => {
          throw new Error("spawn failed");
        };
        expect(await check("POST", route, path, 502, choice)).toEqual({ error: "spawn failed" });

        let release!: () => void;
        let entered!: () => void;
        const waiting = new Promise<void>((resolve) => {
          release = resolve;
        });
        const ready = new Promise<void>((resolve) => {
          entered = resolve;
        });
        s.deps.service.startVariant = async () => {
          entered();
          await waiting;
          return { variant: fresh, original };
        };
        s.deps.service.replaceAgent = async () => {
          entered();
          await waiting;
          return original;
        };
        const pending = request("POST", path, choice);
        try {
          await ready;
          expect(await check("POST", route, path, 409, choice)).toEqual({
            error: `${action} already in progress`,
            code: "in_progress",
          });
        } finally {
          release();
          await pending;
        }
        if (action === "replace") {
          const linked = await seed(true);
          s.stubs.resolveForge.forge = null;
          expect(
            await check("POST", route, `/api/sessions/${linked.id}/replace`, 502, choice),
          ).toEqual({ error: "could not re-resolve linked issue", code: "issue_unresolved" });
        }
      } finally {
        s.deps.service.startVariant = variant;
        s.deps.service.replaceAgent = replace;
      }
    });
  }
});

describe("session move", () => {
  const request = (path: string, body?: unknown, auth = true) =>
    fetch(`${s.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth ? bearer(token) : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const route = "/api/sessions/{id}/move";
  async function check(path: string, status: number, body?: unknown, auth = true) {
    const res = await request(path, body, auth);
    expect(res.status).toBe(status);
    return validateResponse("POST", route, res);
  }
  async function seed() {
    const res = await request("/api/sessions", {
      repoPath: s.validRepo,
      baseBranch: "main",
      prompt: "Move me",
      // Seed the source here even when automatic placement prefers the fake peer.
      target: { instanceId: instanceIdentity(s.deps.store).instanceId },
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    return s.deps.store.get(id)!;
  }

  test("started, held, unanswered, refused, failed source, conflicts, validation and auth", async () => {
    const host = {
      instanceId: "11111111-2222-4333-8444-555555555555",
      name: "MacBook",
      platform: "macos",
    };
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
    const choice = {
      target: { instanceId: host.instanceId },
      agentProvider: "codex",
      model: null,
      handoffMode: "resume",
    };
    validateRequest("POST", route, choice);
    const service = s.deps.service;
    const saved = {
      prepare: service.prepareHandoff,
      archiveMany: service.archiveMany,
      abort: service.abortHandoff,
      forge: s.stubs.resolveForge.forge,
      instances: s.deps.remoteInstances,
    };
    let outcome: RemoteOutcome = { kind: "refused", code: "remote_target_unknown", reason: null };
    let prepareError: Error | null = null;
    service.prepareHandoff = async (id): Promise<HandoffSource> => {
      if (prepareError) throw prepareError;
      const original = s.deps.store.get(id)!;
      return {
        branch: original.branch ?? "shepherd/move-me",
        headCommit: "f".repeat(40),
        committed: false,
        repoPath: original.repoPath,
        baseBranch: original.baseBranch,
        prompt: original.prompt,
        desig: original.desig,
        agentProvider: "claude",
        planGateEnabled: null,
        autopilotEnabled: null,
        research: false,
        epicAuthoring: false,
        plain: false,
        amendments: [],
        files: [],
      };
    };
    service.archiveMany = async (ids) => {
      for (const id of ids) s.deps.store.archive(id);
      return { cleared: ids, leftovers: 0 };
    };
    service.abortHandoff = async () => null;
    s.stubs.resolveForge.forge = { slug: "acme/app" };
    s.deps.remoteInstances = {
      list: () => [machine],
      get: () => machine,
      refreshLoads: async () => {},
    } as unknown as RemoteInstanceService;
    s.deps.remoteDispatch = {
      submit: async () => outcome,
      list: () => [],
    } as unknown as NonNullable<typeof s.deps.remoteDispatch>;
    try {
      const started = await seed();
      outcome = { kind: "started", session: { ...started, id: "moved-1", host } };
      const ok = (await check(`/api/sessions/${started.id}/move`, 201, choice)) as {
        session: { id: string };
        archived: boolean;
      };
      expect(ok.session.id).toBe("moved-1");
      expect(ok.archived).toBe(true);

      const held = await seed();
      outcome = { kind: "held", id: "h1", count: 1, host };
      expect(await check(`/api/sessions/${held.id}/move`, 200, choice)).toMatchObject({
        held: true,
        archived: true,
      });

      const unanswered = await seed();
      outcome = { kind: "unknown", host, dispatchKey: "d1" };
      expect(await check(`/api/sessions/${unanswered.id}/move`, 504, choice)).toMatchObject({
        code: "move_target_unknown",
      });

      const refused = await seed();
      outcome = {
        kind: "rejected",
        host,
        reason: "stale",
        remoteStatus: 409,
        remoteCode: "continuation_stale",
      };
      expect(await check(`/api/sessions/${refused.id}/move`, 422, choice)).toMatchObject({
        code: "remote_rejected",
      });

      prepareError = new HandoffGitError("handoff_push_failed", "rejected");
      expect(await check(`/api/sessions/${refused.id}/move`, 502, choice)).toMatchObject({
        code: "handoff_push_failed",
      });
      prepareError = null;

      await check(`/api/sessions/${started.id}/move`, 409, choice);
      await check(`/api/sessions/missing/move`, 404, choice);
      await check(`/api/sessions/${refused.id}/move`, 400, { model: null });
      await check(`/api/sessions/${refused.id}/move`, 401, choice, false);
    } finally {
      service.prepareHandoff = saved.prepare;
      service.archiveMany = saved.archiveMany;
      service.abortHandoff = saved.abort;
      s.stubs.resolveForge.forge = saved.forge;
      s.deps.remoteInstances = saved.instances;
      s.deps.remoteDispatch = undefined;
    }
  });
});

describe("optional voice plugin contract", () => {
  test("core discovery and plugin dispatch validate the web shapes", async () => {
    expect(await validateResponse("GET", "/api/plugins", await get("/api/plugins"))).toEqual({
      plugins: [],
    });
    for (const [method, path] of [
      ["GET", "/api/plugins"],
      ["GET", "/api/plugins/voice-whisper/status"],
      ["POST", "/api/plugins/voice-whisper/transcribe"],
    ]) {
      const denied = await fetch(`${s.baseUrl}${path}`, { method });
      expect(denied.status).toBe(401);
      await validateResponse(method!, path!, denied);
    }
    for (const [method, path] of [
      ["GET", "/api/plugins/voice-whisper/status"],
      ["POST", "/api/plugins/voice-whisper/transcribe"],
    ]) {
      const absent = await fetch(`${s.baseUrl}${path}`, { method, headers: bearer(token) });
      expect(absent.status).toBe(404);
      await validateResponse(method!, path!, absent);
    }
    // A fixture plugin, not a claim about the unvendored implementation. The real loader,
    // auth gate, multipart dispatch and ajv all run; only plugin-owned responses are fixtures.
    const root = join(s.tmpRoot, "voice-plugins");
    const dir = join(root, "voice-whisper");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "plugin.json"),
      JSON.stringify({ id: "voice-whisper", name: "Voice", version: "1.0.0", apiVersion: 1 }),
    );
    writeFileSync(
      join(dir, "index.js"),
      `export function register(ctx) {
      ctx.route("GET", "status", () => Response.json({available:true, engine:"whisper.cpp", model:null, ffmpeg:true, language:"auto", preferLocal:true, hint:""}));
      ctx.route("POST", "transcribe", async req => {
        const f = await req.formData();
        if (f.get("mode") === "partial") return Response.json({error:"busy"}, {status:429});
        if (!(f.get("file") instanceof File) || f.get("lang") !== "de") throw Error("invalid multipart");
        return Response.json({text:"Füge Tests hinzu."});
      });
    }`,
    );
    const registry = new PluginRegistry({
      pluginsDir: root,
      store: s.deps.store,
      events: s.deps.events,
    });
    await registry.loadAll();
    s.deps.pluginRegistry = registry;
    try {
      const listing = (await validateResponse(
        "GET",
        "/api/plugins",
        await get("/api/plugins"),
      )) as { plugins: { id: string }[] };
      expect(listing.plugins[0]?.id).toBe("voice-whisper");
      await validateResponse(
        "GET",
        "/api/plugins/voice-whisper/status",
        await get("/api/plugins/voice-whisper/status"),
      );
      for (const partial of [false, true]) {
        const body = new FormData();
        body.append(
          "file",
          new File([new Uint8Array([82, 73, 70, 70])], "clip.wav", { type: "audio/wav" }),
        );
        body.append("lang", "de");
        if (partial) body.append("mode", "partial");
        const response = await fetch(`${s.baseUrl}/api/plugins/voice-whisper/transcribe`, {
          method: "POST",
          headers: bearer(token),
          body,
        });
        expect(response.status).toBe(partial ? 429 : 200);
        await validateResponse("POST", "/api/plugins/voice-whisper/transcribe", response);
      }
    } finally {
      registry.teardown();
      s.deps.pluginRegistry = undefined;
    }
  });
});

test("issue drain operations validate requests and guarded route responses", async () => {
  const template = "/api/issues/{number}/drain";
  const path = `${s.baseUrl}/api/issues/42/drain?repo=${encodeURIComponent(s.validRepo)}`;
  const labels = new Set<string>(["shepherd:active"]);
  let state: "open" | "closed" = "open";
  let found = true;
  let openPr = false;
  let failWrite = false;
  s.stubs.resolveForge.forge = fx.fakeForge({
    getIssue: async () =>
      found
        ? {
            number: 42,
            title: "fixture",
            body: "",
            url: "",
            createdAt: 0,
            assignees: [],
            state,
            labels: [...labels],
          }
        : null,
    addIssueLabel: async (_n: number, label: string) => {
      if (failWrite) throw new Error("write failed");
      labels.add(label);
    },
    removeIssueLabel: async (_n: number, label: string) => {
      labels.delete(label);
    },
    hasOpenPrForIssue: async () => openPr,
  });
  const request = async (body: unknown, status: number) => {
    const res = await fetch(path, {
      method: "POST",
      headers: { ...bearer(token), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(status);
    return validateResponse("POST", template, res);
  };
  try {
    for (const operation of [
      { operation: "queue", enabled: true },
      { operation: "priority", priority: "low" },
      { operation: "release" },
    ]) {
      validateRequest("POST", template, operation);
      expect(await request(operation, 200)).toMatchObject({
        issueNumber: 42,
        operation: operation.operation,
      });
    }
    const unauthenticated = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "release" }),
    });
    expect(unauthenticated.status).toBe(401);
    await validateResponse("POST", template, unauthenticated);
    const wrongType = await fetch(path, { method: "POST", headers: bearer(token), body: "{}" });
    expect(wrongType.status).toBe(415);
    await validateResponse("POST", template, wrongType);
    const cookie = await login(s);
    const restricted = await mintToken(s, cookie, "drain no repos");
    const restrictedPatch = await fetch(`${s.baseUrl}/api/access-tokens/${restricted.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ repoPaths: [] }),
    });
    expect(restrictedPatch.status).toBe(200);
    const denied = await fetch(path, {
      method: "POST",
      headers: { ...bearer(restricted.token), "content-type": "application/json" },
      body: JSON.stringify({ operation: "release" }),
    });
    expect(denied.status).toBe(403);
    await validateResponse("POST", template, denied);
    await request({ operation: "release", force: true }, 400);
    state = "closed";
    await request({ operation: "queue", enabled: true }, 409);
    state = "open";
    labels.add("shepherd:active");
    openPr = true;
    await request({ operation: "release" }, 409);
    found = false;
    await request({ operation: "release" }, 404);
    found = true;
    failWrite = true;
    await request({ operation: "priority", priority: "high" }, 502);
    s.stubs.resolveForge.forge = null;
    await request({ operation: "release" }, 503);
  } finally {
    s.stubs.resolveForge.forge = null;
  }
});

describe("compose coverage gate", () => {
  test("every compose operation and event was exercised", () => {
    const { operations, events } = coverage();
    expect(OPERATIONS.filter((o) => !operations.has(o))).toEqual([]);
    expect(EVENTS.filter((e) => !events.has(e))).toEqual([]);
  });
});
