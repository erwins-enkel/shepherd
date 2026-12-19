import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import { config } from "../src/config";
import { configRepo, git } from "./helpers/repo-config-git";

// #4586: Settings › Session offers explicit-trusted repos a one-click move to standard, only where
// the host's bwrap self-test passes; per-repo dismissals persist.

let repoA: string;
let repoB: string;
let repoC: string;
let dbDir: string;
let dbPath: string;
let store: SessionStore;

beforeEach(() => {
  // Direct children of the repo root, so listRepos enumerates them.
  repoA = realpathSync(mkdtempSync(join(config.repoRoot, "shepherd-nudge-a-")));
  repoB = realpathSync(mkdtempSync(join(config.repoRoot, "shepherd-nudge-b-")));
  repoC = realpathSync(mkdtempSync(join(config.repoRoot, "shepherd-nudge-c-")));
  dbDir = mkdtempSync(join(tmpdir(), "shepherd-nudge-db-"));
  dbPath = join(dbDir, "test.db");
  store = new SessionStore(dbPath);
});
afterEach(() => {
  for (const d of [repoA, repoB, repoC, dbDir]) rmSync(d, { recursive: true, force: true });
});

function app(works = true, s: SessionStore = store) {
  const deps: AppDeps = {
    store: s,
    service: {} as any,
    events: new EventHub(),
    usageLimits: { limits: () => ({}) } as any,
    resolveForge: () => null,
    sandboxBackendWorks: () => works,
  };
  return makeApp(deps);
}

async function put(repo: string, body: unknown): Promise<void> {
  const res = await app().fetch(
    new Request(`http://x/api/repo-config?repo=${encodeURIComponent(repo)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  expect(res.status).toBe(200);
}

type Nudge = {
  available: boolean;
  repos: { repoPath: string; name: string; autoDrainEnabled: boolean; autoMergeEnabled: boolean }[];
};

async function list(works = true, s: SessionStore = store): Promise<Nudge> {
  const res = await app(works, s).fetch(new Request("http://x/api/sandbox/trusted-repos"));
  expect(res.status).toBe(200);
  return (await res.json()) as Nudge;
}

function dismiss(repoPath: unknown) {
  return app().fetch(
    new Request("http://x/api/sandbox/trusted-repos/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoPath }),
    }),
  );
}

const ours = (n: Nudge) => n.repos.filter((r) => [repoA, repoB, repoC].includes(r.repoPath));

test("lists only explicit trusted repos, drain/auto-merge first", async () => {
  await put(repoA, { sandboxProfile: "trusted" });
  await put(repoB, { sandboxProfile: "trusted", autoMergeEnabled: true });
  await put(repoC, { sandboxProfile: "standard" });
  const n = await list();
  expect(n.available).toBe(true);
  expect(ours(n).map((r) => r.repoPath)).toEqual([repoB, repoA]);
  expect(ours(n)[0]).toEqual({
    repoPath: repoB,
    name: basename(repoB),
    autoDrainEnabled: false,
    autoMergeEnabled: true,
  });
});

test("a repo with a row but no explicit profile is not listed", async () => {
  await put(repoA, { maxAuto: 2 });
  expect(store.getRepoConfig(repoA).sandboxProfile).toBe("inherit");
  expect(ours(await list())).toEqual([]);
});

test("no working backend: unavailable and nothing listed", async () => {
  await put(repoA, { sandboxProfile: "trusted" });
  expect(await list(false)).toEqual({ available: false, repos: [] });
});

test("moving to standard drops the repo out", async () => {
  await put(repoA, { sandboxProfile: "trusted" });
  expect(ours(await list()).length).toBe(1);
  await put(repoA, { sandboxProfile: "standard" });
  expect(ours(await list())).toEqual([]);
  expect(store.getRepoConfig(repoA).sandboxProfile).toBe("standard");
});

test("a dismissed repo stays dismissed across a reload", async () => {
  await put(repoA, { sandboxProfile: "trusted" });
  await put(repoB, { sandboxProfile: "trusted" });
  const res = await dismiss(repoA);
  expect(res.status).toBe(200);
  const reopened = new SessionStore(dbPath);
  expect(ours(await list(true, reopened)).map((r) => r.repoPath)).toEqual([repoB]);
  expect(reopened.getRepoConfig(repoA).sandboxProfile).toBe("trusted"); // dismiss never moves it
});

test("dismissing an unlisted repo or a bad body is 400", async () => {
  await put(repoC, { sandboxProfile: "standard" });
  expect((await dismiss(repoC)).status).toBe(400);
  expect((await dismiss("/nowhere")).status).toBe(400);
  expect((await dismiss(42)).status).toBe(400);
});

test("drain/auto-merge from a committed repo file order and tag the list, from the cached read", async () => {
  const r = configRepo(config.repoRoot);
  try {
    r.commit('{"autoDrainEnabled":true}');
    rmSync(repoB, { recursive: true, force: true });
    git(config.repoRoot, "clone", r.origin, repoB);
    await put(repoA, { sandboxProfile: "trusted" });
    await put(repoB, { sandboxProfile: "trusted" });
    expect(store.getLocalRepoConfig(repoB).autoDrainEnabled).toBe(false);
    expect(store.getRepoConfig(repoB).autoDrainEnabled).toBe(true); // warms the file cache
    const rows = ours(await list());
    expect(rows.map((x) => x.repoPath)).toEqual([repoB, repoA]);
    expect(rows[0]).toMatchObject({ autoDrainEnabled: true, autoMergeEnabled: false });
  } finally {
    r.close();
  }
});
