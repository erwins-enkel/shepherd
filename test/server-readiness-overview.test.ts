import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config";
import type { EventHub } from "../src/events";
import type { GitForge, Issue } from "../src/forge/types";
import { makeApp, slowRequestTimeoutSec, type AppDeps } from "../src/server";
import {
  FORGE_LOOKUP_TIMEOUT_MS,
  REFRESH_DEADLINE_MS,
  SCAN_FETCH_TIMEOUT_MS,
} from "../src/readiness-source";
import type { SessionService } from "../src/service";
import type { SessionStore } from "../src/store";
import { SHEPHERD_VERSION } from "../src/version";

const savedRoot = config.repoRoot;
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "shepherd-readiness-routes-")));
  config.repoRoot = root;
  for (const name of ["alpha", "alpha-clone", "hidden", "local"]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "package.json"), "{}");
  }
});
afterEach(() => {
  config.repoRoot = savedRoot;
  rmSync(root, { recursive: true, force: true });
});

function app() {
  const issues: Issue[] = [];
  const forge = (slug: string) =>
    ({
      kind: "github",
      slug,
      currentUser: async () => "me",
      listOpenIssuesFresh: async () => ({ issues, complete: true }),
      createIssue: async (i: { body: string }) => {
        issues.push({ number: 7, url: "https://x/7", body: i.body, author: "me" } as Issue);
        return { number: 7, url: "https://x/7" };
      },
      addIssueLabel: async () => {},
    }) as unknown as GitForge;
  const deps = {
    store: {
      getRepoConfig: () => ({ autoLabel: "shepherd:auto" }),
      hiddenRepoPaths: () => new Set([join(root, "hidden")]),
      lastUsedByRepo: () => ({}),
    } as unknown as SessionStore,
    service: {} as SessionService,
    events: { emit: () => {} } as unknown as EventHub,
    usageLimits: { limits: () => ({}) } as never,
    resolveForge: (dir: string) =>
      dir.endsWith("local") ? null : forge(dir.endsWith("hidden") ? "o/hidden" : "o/alpha"),
  } as AppDeps;
  return makeApp(deps);
}
const URL_ = "http://localhost/api/readiness/overview";
const post = (body: unknown, type = "application/json") =>
  new Request(`${URL_}/issues`, {
    method: "POST",
    headers: { "content-type": type },
    body: JSON.stringify(body),
  });

test("GET overview: hidden repos left out, clones collapsed, forge-less kept", async () => {
  const res = await app().fetch(new Request(URL_));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.version).toBe(SHEPHERD_VERSION);
  expect(body.repos.map((r: { name: string }) => r.name).sort()).toEqual(["alpha", "local"]);
});

test("POST files, GET issues then lists it", async () => {
  const a = app();
  const path = join(root, "alpha");
  const res = await a.fetch(post({ repos: [path, path, join(root, "local")], check: "ci" }));
  expect(res.status).toBe(200);
  expect((await res.json()).results.map((r: { status: string }) => r.status)).toEqual([
    "filed",
    "no_forge",
  ]);
  const issues = await (await a.fetch(new Request(`${URL_}/issues`))).json();
  expect(issues.repos).toEqual([
    { path, state: "ok", issues: [{ number: 7, url: "https://x/7", checks: ["ci"] }] },
  ]);
});

test("POST validation", async () => {
  const a = app();
  const repos = [join(root, "alpha")];
  for (const body of [
    null,
    {},
    { repos: [] },
    { repos: ["/etc"] },
    { repos: [1] },
    { repos, check: "nope" },
    { repos, check: "protected_paths" },
    { repos: Array.from({ length: 201 }, (_, i) => `${root}/${i}`) },
  ])
    expect((await a.fetch(post(body))).status).toBe(400);
  expect((await a.fetch(post({ repos }, "text/plain"))).status).toBe(415);
});

test("routes that fetch get an idle budget that outlasts the refresh; others keep the default", () => {
  const sec = (method: string, path: string) => {
    const url = new URL(`http://localhost/api/readiness${path}`);
    return slowRequestTimeoutSec(new Request(url, { method }), url);
  };
  const oneRepo = SCAN_FETCH_TIMEOUT_MS + FORGE_LOOKUP_TIMEOUT_MS;
  for (const [method, path] of [
    ["GET", "/overview"],
    ["GET", "/overview/issues"],
    ["POST", "/overview/issues"],
  ] as const) {
    expect(sec(method, path)).toBe(255);
    expect(sec(method, path)! * 1000).toBeGreaterThan(REFRESH_DEADLINE_MS + oneRepo);
  }
  for (const [method, path] of [
    ["GET", ""],
    ["GET", "/harden"],
    ["GET", "/drift"],
    ["POST", "/drift/story"],
  ] as const) {
    expect(sec(method, path)).toBe(120);
    expect(sec(method, path)! * 1000).toBeGreaterThan(oneRepo);
  }
  for (const path of ["/agent-config", "/greenfield", "/forge", "/drift/story"])
    expect(sec("GET", path)).toBeNull();
});
