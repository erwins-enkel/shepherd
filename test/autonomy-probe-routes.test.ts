import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSISTANT_INGRESS_HEADER } from "../src/assistant-ingress";
import { BrowserTokenSigner } from "../src/browser-token";
import { config } from "../src/config";
import { EventHub } from "../src/events";
import { makeAgentIngressApp, makeApp, type AppDeps } from "../src/server";
import { ProbeRunningError } from "../src/service";
import { SessionStore } from "../src/store";
import type { ProbeView } from "../src/autonomy-probe";
import { probeGitFacts } from "../src/autonomy-probe-git";

// #4598: the autonomous-tier dry run's routes — start, read, and the agent's report.

const SIGNER = new BrowserTokenSigner(Buffer.alloc(32, 23));
const REPORT = {
  install: { command: "bun install", exitCode: 0, summary: "ok" },
  check: { command: "scripts/check.sh", exitCode: 1, summary: "1 test failed" },
  missingEnv: [{ test: "billing", vars: ["STRIPE_KEY"], evidence: "STRIPE_KEY is not set" }],
};

let root: string;
let repoPath: string;
let remote: string;
let store: SessionStore;
let started: string[];
let startImpl: (repo: string) => Promise<unknown>;
let restore: Pick<typeof config, "repoRoot" | "forges">;

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
}

function deps(): AppDeps {
  return {
    store,
    events: new EventHub(),
    service: { startAutonomyProbe: (repo: string) => startImpl(repo) } as any,
    usageLimits: { limits: () => ({}) } as any,
    resolveForge: () => null,
    assistantIngress: SIGNER,
  };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "shepherd-probe-routes-")));
  repoPath = join(root, "repo");
  remote = join(root, "remote.git");
  mkdirSync(repoPath);
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git(repoPath, "init", "-q", "-b", "main");
  git(
    repoPath,
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "base",
  );
  git(repoPath, "remote", "add", "origin", remote);
  restore = { repoRoot: config.repoRoot, forges: config.forges };
  Object.assign(config, { repoRoot: root, forges: {} });
  store = new SessionStore(":memory:");
  started = [];
  startImpl = async (repo) => {
    started.push(repo);
    return probeSession();
  };
});

afterEach(() => {
  Object.assign(config, restore);
  rmSync(root, { recursive: true, force: true });
});

function head(): string {
  return execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

function probeSession(probe = true) {
  return store.create({
    name: "Dry run",
    prompt: "probe",
    repoPath,
    baseBranch: "main",
    branch: "main",
    worktreePath: repoPath,
    isolated: false,
    herdrSession: "default",
    herdrAgentId: "probe-agent",
    sandboxApplied: "autonomous",
    egressApplied: true,
    baseCommit: head(),
    probe,
  });
}

function report(id: string, data: unknown = REPORT) {
  return makeAgentIngressApp(deps()).fetch(
    new Request(`http://localhost/api/sessions/${id}/probe-report`, {
      method: "POST",
      headers: { "content-type": "application/json", [ASSISTANT_INGRESS_HEADER]: SIGNER.sign(id) },
      body: JSON.stringify(data),
    }),
  );
}

async function view(): Promise<ProbeView | null> {
  const res = await makeApp(deps()).fetch(
    new Request(`http://x/api/repo-autonomy-probe?repo=${encodeURIComponent(repoPath)}`),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { probe: ProbeView | null }).probe;
}

test("report: stored with the server's own facts; blocked hosts listed; egressExtraHosts untouched", async () => {
  store.setRepoConfig(repoPath, {
    ...store.getRepoConfig(repoPath),
    egressExtraHosts: ["a.example.com"],
  });
  const s = probeSession();
  store.addSignal({
    repoPath,
    sessionId: s.id,
    kind: "egress_drop",
    payload: "registry.npmjs.org",
  });
  store.addSignal({ repoPath, sessionId: s.id, kind: "egress_drop", payload: "a.example.com" });
  store.addSignal({ repoPath, sessionId: "other", kind: "egress_drop", payload: "x.example.com" });
  writeFileSync(join(repoPath, "stray.txt"), "x");

  expect((await view())?.status).toBe("running");
  const res = await report(s.id);
  expect(res.status).toBe(200);

  const v = (await view())!;
  expect(v.status).toBe("reported");
  expect(v.report).toEqual(REPORT);
  expect(v.facts).toEqual({ commitsAhead: 0, dirtyPaths: ["stray.txt"] });
  expect(v.published).toEqual({ branchOnRemote: false, pr: null });
  expect(v.blocked).toEqual([
    { host: "a.example.com", allowed: true },
    { host: "registry.npmjs.org", allowed: false },
  ]);
  // Nothing reaches the allowlist without the operator's click.
  expect(store.getRepoConfig(repoPath).egressExtraHosts).toEqual(["a.example.com"]);
});

test("report: a commit and a pushed branch surface in the facts and the published check", async () => {
  const s = probeSession();
  git(
    repoPath,
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "x",
  );
  git(repoPath, "push", "-q", "origin", "main");
  expect((await report(s.id)).status).toBe(200);
  const v = (await view())!;
  expect(v.facts?.commitsAhead).toBe(1);
  expect(v.published?.branchOnRemote).toBe(true);
});

test("report: 404 for a non-probe session, 400 for a bad shape, 401 without the key", async () => {
  const plain = probeSession(false);
  expect((await report(plain.id)).status).toBe(404);
  const s = probeSession();
  expect((await report(s.id, { ...REPORT, extra: true })).status).toBe(400);
  const res = await makeAgentIngressApp(deps()).fetch(
    new Request(`http://localhost/api/sessions/${s.id}/probe-report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(REPORT),
    }),
  );
  expect(res.status).toBe(401);
  expect(store.latestAutonomyProbe(repoPath)?.reportJson).toBeNull();
});

test("start: 202 with the session id; 409 while a probe runs; GET null before any probe", async () => {
  expect(await view()).toBeNull();
  const post = () =>
    makeApp(deps()).fetch(
      new Request(`http://x/api/repo-autonomy-probe?repo=${encodeURIComponent(repoPath)}`, {
        method: "POST",
      }),
    );
  const res = await post();
  expect(res.status).toBe(202);
  expect(started).toEqual([repoPath]);
  startImpl = async () => {
    throw new ProbeRunningError("abc");
  };
  const busy = await post();
  expect(busy.status).toBe(409);
  expect(await busy.json()).toMatchObject({ code: "probe-running", sessionId: "abc" });
});

test("probeGitFacts: an unreadable worktree reads as unknown (null), never as clean", async () => {
  const stray = join(root, "not-a-worktree");
  mkdirSync(stray);
  expect(await probeGitFacts(repoPath, stray, head())).toEqual({
    commitsAhead: null,
    dirtyPaths: null,
  });
});
