import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeApp, type AppDeps } from "../src/server";
import type { SessionStore } from "../src/store";
import type { SessionService } from "../src/service";
import type { EventHub } from "../src/events";
import { config } from "../src/config";
import { cachedBackend, resetBackendCache } from "../src/sandbox";

let tmpRoot: string;
let repoDir: string;
const savedOverride = config.sandboxDefaultProfileOverride;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-agent-config-test-"));
  repoDir = join(tmpRoot, "repo");
  mkdirSync(join(repoDir, ".claude"), { recursive: true });
  resetBackendCache();
});
afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  config.sandboxDefaultProfileOverride = savedOverride;
  resetBackendCache();
});

function deps(sandboxProfile = "inherit"): AppDeps {
  return {
    store: { getRepoConfig: () => ({ sandboxProfile }) } as unknown as SessionStore,
    service: {} as SessionService,
    events: { emit: () => {} } as unknown as EventHub,
    usageLimits: { limits: () => ({}) } as never,
  };
}

function get(repo: string, d = deps()): Promise<Response> {
  const url = `http://localhost/api/readiness/agent-config?repo=${encodeURIComponent(repo)}`;
  return Promise.resolve(makeApp(d).fetch(new Request(url)));
}

test("lists the repo's hooks and allow rules", async () => {
  config.sandboxDefaultProfileOverride = "standard";
  writeFileSync(
    join(repoDir, ".claude/settings.json"),
    JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./x.sh" }] }] },
      permissions: { allow: ["Bash(*)"] },
    }),
  );
  const res = await get(repoDir);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.tier).toBe("standard");
  expect(body.files).toHaveLength(1);
  expect(body.files[0]).toMatchObject({
    path: ".claude/settings.json",
    status: "ok",
    hooks: [{ event: "PreToolUse", matcher: "Bash", type: "command", detail: "./x.sh" }],
    allow: ["Bash(*)"],
  });
});

test("repo set to trusted reports tier trusted", async () => {
  config.sandboxDefaultProfileOverride = "autonomous";
  const body = await (await get(repoDir, deps("trusted"))).json();
  expect(body).toEqual({ tier: "trusted", files: [] });
});

test("inherit resolves to the configured default override", async () => {
  config.sandboxDefaultProfileOverride = "trusted";
  expect((await (await get(repoDir)).json()).tier).toBe("trusted");
});

test("inherit on an unprobed host reads trusted without running the bwrap probe", async () => {
  config.sandboxDefaultProfileOverride = null;
  expect((await (await get(repoDir)).json()).tier).toBe("trusted");
  // detectBackend() caches its verdict; an untouched cache proves no probe ran.
  expect(cachedBackend()).toBeUndefined();
});

test("malformed settings render as unparseable with 200", async () => {
  writeFileSync(join(repoDir, ".claude/settings.json"), "{ not json");
  const res = await get(repoDir);
  expect(res.status).toBe(200);
  expect((await res.json()).files).toEqual([
    { path: ".claude/settings.json", status: "unparseable", reason: "invalid_json" },
  ]);
});

test("rejects a repo outside the root", async () => {
  const res = await get("/etc");
  expect(res.status).toBe(400);
});
