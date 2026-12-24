import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeApp, type AppDeps } from "../src/server";
import type { SessionStore } from "../src/store";
import type { SessionService } from "../src/service";
import type { EventHub } from "../src/events";
import type { GitForge } from "../src/forge/types";
import { config } from "../src/config";
import { cloneWithOrigin } from "./readiness-harness-fixture";

let tmpRoot: string;
let repoDir: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-harden-test-"));
  repoDir = join(tmpRoot, "repo");
  mkdirSync(join(repoDir, "scripts"), { recursive: true });
});
afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }));

function deps(forge: GitForge | null = null): AppDeps {
  const repoConfig = {
    sandboxProfile: "trusted",
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    egressExtraHosts: [],
    egressIncludeStandard: "inherit",
    autoLabel: "shepherd",
  };
  return {
    store: { getRepoConfig: () => repoConfig } as unknown as SessionStore,
    service: {} as SessionService,
    events: { emit: () => {} } as unknown as EventHub,
    usageLimits: { limits: () => ({}) } as never,
    resolveForge: () => forge,
  };
}

function get(repo: string, d = deps()): Promise<Response> {
  const url = `http://localhost/api/readiness/harden?repo=${encodeURIComponent(repo)}`;
  return Promise.resolve(makeApp(d).fetch(new Request(url)));
}

test("composes the directive from the readiness detectors", async () => {
  writeFileSync(join(repoDir, "scripts/check.sh"), "#!/bin/sh\nexit 0\n");
  const res = await get(repoDir);
  expect(res.status).toBe(200);
  const { prompt } = (await res.json()) as { prompt: string };
  expect(prompt).toContain("<harden-directive>");
  expect(prompt).toContain("| Point | Status | Evidence | Who fixes |");
  expect(prompt).toContain("| Check entrypoint | have | scripts/check.sh | agent |");
  expect(prompt).toContain("| Sandbox tier | missing | trusted (no membrane) | operator |");
  expect(prompt).toContain("| Forge branch rules | n.a. |");
  expect(prompt).toContain('sh -c "bash scripts/check.sh"');
});

test("a failing forge read marks the row unreadable", async () => {
  const forge = {
    isFork: false,
    mergeMethod: "squash",
    repoForgeSettings: () => Promise.reject(new Error("rate limited")),
  } as unknown as GitForge;
  const res = await get(repoDir, deps(forge));
  expect(res.status).toBe(200);
  const { prompt } = (await res.json()) as { prompt: string };
  expect(prompt).toContain("| Forge branch rules | missing | unreadable — verify by hand |");
});

test("rejects a repo outside the root", async () => {
  const res = await get("/etc");
  expect(res.status).toBe(400);
});

test("a check script merged on the remote counts before the checkout has it", async () => {
  const { dir, merge } = cloneWithOrigin(tmpRoot, "app", { f: "1" });
  merge({ "scripts/check.sh": "#!/bin/sh\n" });
  const { prompt } = (await (await get(dir)).json()) as { prompt: string };
  expect(prompt).toContain("| Check entrypoint | have | scripts/check.sh | agent |");
  expect(prompt).toContain('sh -c "bash scripts/check.sh"');
});
