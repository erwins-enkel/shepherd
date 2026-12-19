import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import { config } from "../src/config";
import type { GitForge, MergedPr } from "../src/forge/types";
import type { TierClassification } from "../src/protected-path-proposals";

// #4599: POST /api/protected-path-proposals — merged PRs → tiers → uncovered riskiest-tier files.

let tmpRoot: string;
let repoDir: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-protprop-test-"));
  repoDir = join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
});
afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PRS: MergedPr[] = [
  { number: 1, title: "ci", paths: [".github/workflows/ci.yml", "infra/deploy.sh"] },
  { number: 2, title: "docs", paths: ["README.md"] },
];

interface Opts {
  forge?: Partial<GitForge> | null;
  classify?: AppDeps["classifyMergedPrs"] | null;
}

function setup(o: Opts = {}) {
  const store = new SessionStore(":memory:");
  const limits: number[] = [];
  const forge =
    o.forge === undefined
      ? {
          listMergedPrs: async (n: number) => {
            limits.push(n);
            return PRS;
          },
        }
      : o.forge;
  const classify =
    o.classify === undefined
      ? async (): Promise<TierClassification> => ({
          status: "ok",
          tiers: new Map([
            [1, "riskiest"],
            [2, "docs"],
          ]),
        })
      : o.classify;
  const deps: AppDeps = {
    store,
    service: {} as any,
    events: new EventHub(),
    usageLimits: { limits: () => ({}) } as any,
    resolveForge: () => (forge as GitForge | null) ?? null,
    prCache: { snapshot: () => ({}), get: () => undefined } as any,
    ...(classify ? { classifyMergedPrs: classify } : {}),
  };
  return { app: makeApp(deps, { skipAuth: true }), limits };
}

const post = (app: ReturnType<typeof makeApp>, body: unknown) =>
  app.fetch(
    new Request("http://x/api/protected-path-proposals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

test("proposes uncovered riskiest-tier files with their PRs; default limit 30", async () => {
  const { app, limits } = setup();
  const r = await post(app, { repo: repoDir });
  expect(r.status).toBe(200);
  // .github/** is in the default list → covered; README.md is from a docs PR.
  expect(await r.json()).toEqual({
    status: "ok",
    scanned: 2,
    proposals: [{ path: "infra/deploy.sh", tier: "riskiest", prs: [{ number: 1, title: "ci" }] }],
  });
  expect(limits).toEqual([30]);
});

test("passes an explicit limit; refuses one out of range or non-integer", async () => {
  const { app, limits } = setup();
  expect((await post(app, { repo: repoDir, limit: 50 })).status).toBe(200);
  expect(limits).toEqual([50]);
  for (const limit of [4, 101, 2.5, "30"]) {
    expect((await post(app, { repo: repoDir, limit })).status).toBe(400);
  }
  expect((await post(app, { repo: "../etc" })).status).toBe(400);
});

test("malformed classifier output → ok with no proposals, not an error", async () => {
  const { app } = setup({ classify: async () => ({ status: "ok", tiers: new Map() }) });
  const r = await post(app, { repo: repoDir });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ status: "ok", scanned: 2, proposals: [] });
});

test("a helper that never answers or can't start is a failed status", async () => {
  let { app } = setup({ classify: async () => ({ status: "failed", cause: "timeout" }) });
  expect(await (await post(app, { repo: repoDir })).json()).toEqual({
    status: "failed",
    cause: "timeout",
  });
  ({ app } = setup({ classify: null }));
  expect(await (await post(app, { repo: repoDir })).json()).toEqual({
    status: "failed",
    cause: "unavailable",
  });
});

test("no merged PRs → no spawn, empty proposals", async () => {
  let spawned = false;
  const { app } = setup({
    forge: { listMergedPrs: async () => [] },
    classify: async () => {
      spawned = true;
      return { status: "ok", tiers: new Map() };
    },
  });
  expect(await (await post(app, { repo: repoDir })).json()).toEqual({
    status: "ok",
    scanned: 0,
    proposals: [],
  });
  expect(spawned).toBe(false);
});

test("forge without listMergedPrs → 409; a failing listing → 502", async () => {
  let { app } = setup({ forge: {} });
  expect((await post(app, { repo: repoDir })).status).toBe(409);
  ({ app } = setup({ forge: null }));
  expect((await post(app, { repo: repoDir })).status).toBe(409);
  ({ app } = setup({
    forge: {
      listMergedPrs: async () => {
        throw new Error("graphql budget");
      },
    },
  }));
  const r = await post(app, { repo: repoDir });
  expect(r.status).toBe(502);
  expect(((await r.json()) as { error: string }).error).toContain("graphql budget");
});

test("a second run on the same repo while one is in flight → 409", async () => {
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  const { app } = setup({
    classify: async () => {
      await gate;
      return { status: "ok", tiers: new Map() };
    },
  });
  const first = post(app, { repo: repoDir });
  await new Promise((r) => setTimeout(r, 10));
  expect((await post(app, { repo: repoDir })).status).toBe(409);
  release();
  expect((await first).status).toBe(200);
  // Released: the next run goes through.
  release();
  expect((await post(app, { repo: repoDir })).status).toBe(200);
});
