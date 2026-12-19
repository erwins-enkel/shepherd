import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import { config } from "../src/config";
import { DEFAULT_PROTECTED_PATHS } from "../src/protected-paths";

// #4587: the protected-path settings on /api/repo-config and the operator's per-head sign-off.

let tmpRoot: string;
let repoDir: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-protpaths-test-"));
  repoDir = join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
});
afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }));

function setup(prHead: string | null = "h1") {
  const store = new SessionStore(":memory:");
  const onStatus = mock(async (id: string) => void id);
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_x",
  });
  const snapshot = prHead ? { [s.id]: { state: "open", number: 7, headSha: prHead } } : {};
  const deps: AppDeps = {
    store,
    service: {} as any,
    events: new EventHub(),
    usageLimits: { limits: () => ({}) } as any,
    resolveForge: () => null,
    prCache: { snapshot: () => snapshot, get: () => undefined } as any,
    autoMerge: { snapshot: async () => [], onStatus },
  };
  return { app: makeApp(deps, { skipAuth: true }), store, id: s.id, onStatus };
}

const JSON_HDR = { "content-type": "application/json" };
const cfgUrl = () => `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
const put = (app: ReturnType<typeof makeApp>, body: unknown) =>
  app.fetch(
    new Request(cfgUrl(), { method: "PUT", headers: JSON_HDR, body: JSON.stringify(body) }),
  );

test("GET: hold on by default, list null, derived default includes the check script", async () => {
  const { app } = setup();
  const r = (await (await app.fetch(new Request(cfgUrl()))).json()) as Record<string, unknown>;
  expect(r.protectedPathsEnabled).toBe(true);
  expect(r.protectedPaths).toBeNull();
  expect(r.protectedPathsDefault).toEqual([...DEFAULT_PROTECTED_PATHS]);
  await put(app, { checkCommand: "bash scripts/ci.sh" });
  const r2 = (await (await app.fetch(new Request(cfgUrl()))).json()) as Record<string, unknown>;
  expect(r2.protectedPathsDefault).toEqual([...DEFAULT_PROTECTED_PATHS, "scripts/ci.sh"]);
});

test("PUT: list trimmed + deduped, toggle off, null resets to the default", async () => {
  const { app } = setup();
  let r = await put(app, { protectedPaths: [" infra/** ", "infra/**", ".github/**"] });
  expect(r.status).toBe(200);
  expect(((await r.json()) as { protectedPaths: unknown }).protectedPaths).toEqual([
    "infra/**",
    ".github/**",
  ]);
  r = await put(app, { protectedPathsEnabled: false });
  expect(((await r.json()) as { protectedPathsEnabled: unknown }).protectedPathsEnabled).toBe(
    false,
  );
  r = await put(app, { protectedPaths: null });
  expect(((await r.json()) as { protectedPaths: unknown }).protectedPaths).toBeNull();
});

test("PUT: invalid entries refused", async () => {
  const { app } = setup();
  for (const protectedPaths of [
    "x",
    [1],
    [""],
    ["/abs/**"],
    ["a/../b"],
    ["a\\b"],
    ["x".repeat(201)],
    Array.from({ length: 101 }, (_, i) => `p${i}`),
  ])
    expect((await put(app, { protectedPaths })).status).toBe(400);
  expect((await put(app, { protectedPathsEnabled: "yes" })).status).toBe(400);
});

const signoff = (app: ReturnType<typeof makeApp>, id: string, body: unknown) =>
  app.fetch(
    new Request(`http://x/api/sessions/${id}/signoff-protected-paths`, {
      method: "POST",
      headers: JSON_HDR,
      body: JSON.stringify(body),
    }),
  );

test("sign-off: current head stored + train kicked", async () => {
  const { app, store, id, onStatus } = setup();
  const r = await signoff(app, id, { headSha: "h1" });
  expect(r.status).toBe(200);
  expect(store.protectedPathsSignoff(id)).toBe("h1");
  expect(onStatus).toHaveBeenCalledWith(id);
});

test("sign-off: stale head 409, bad body 400, unknown session 404, no PR 409", async () => {
  const { app, store, id } = setup();
  expect((await signoff(app, id, { headSha: "h0" })).status).toBe(409);
  expect((await signoff(app, id, {})).status).toBe(400);
  expect((await signoff(app, "missing", { headSha: "h1" })).status).toBe(404);
  expect(store.protectedPathsSignoff(id)).toBeNull();
  const none = setup(null);
  expect((await signoff(none.app, none.id, { headSha: "h1" })).status).toBe(409);
});
