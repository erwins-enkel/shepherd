import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeApp, type AppDeps } from "../src/server";
import type { SessionStore } from "../src/store";
import type { SessionService } from "../src/service";
import type { EventHub } from "../src/events";
import { config } from "../src/config";
import { cloneWithOrigin, git } from "./readiness-harness-fixture";

let tmpRoot: string;
let repoDir: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-readiness-test-"));
  repoDir = join(tmpRoot, "repo");
  mkdirSync(repoDir);
});
afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }));

function deps(checkCommand: string | null = null, extra: Record<string, unknown> = {}): AppDeps {
  return {
    store: { getRepoConfig: () => ({ checkCommand, ...extra }) } as unknown as SessionStore,
    service: {} as SessionService,
    events: { emit: () => {} } as unknown as EventHub,
    usageLimits: { limits: () => ({}) } as never,
  };
}

function req(repo: string): Request {
  return new Request(`http://localhost/api/readiness?repo=${encodeURIComponent(repo)}`);
}

test("GET /api/readiness scans the repo and returns a scorecard", async () => {
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({ name: "r", scripts: { lint: "eslint ." } }),
  );
  const app = makeApp(deps());
  const res = await app.fetch(req(repoDir));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.applicable).toBe(true);
  expect(body.ecosystem).toBe("js-ts");
  expect(Array.isArray(body.checks)).toBe(true);
  expect(body.checks.find((c: { id: string }) => c.id === "linter").present).toBe(true);
  expect(typeof body.claudeMd).toBe("string");
  expect(body.claudeMd).not.toContain("## Before you stop");
  expect(body.prescription).toContain("A CI workflow");
});

test("GET /api/readiness names the repo's checkCommand in the snippet (#4592)", async () => {
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "r" }));
  const res = await makeApp(deps("bun run check")).fetch(req(repoDir));
  expect(res.status).toBe(200);
  expect((await res.json()).claudeMd).toContain("Run `bun run check` and fix");
});

test("GET /api/readiness forwards the repo's protected-path hold (#4594)", async () => {
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "r" }));
  const protectedPaths = async (extra: Record<string, unknown>) =>
    (
      (await (await makeApp(deps(null, extra)).fetch(req(repoDir))).json()).checks as {
        id: string;
        present: boolean;
      }[]
    ).find((c) => c.id === "protected_paths")?.present;
  expect(await protectedPaths({ protectedPathsEnabled: true, protectedPaths: null })).toBe(true);
  expect(await protectedPaths({ protectedPathsEnabled: false })).toBe(false);
});

test("GET /api/readiness scans a Rust crate and returns a rust scorecard", async () => {
  writeFileSync(join(repoDir, "Cargo.toml"), '[package]\nname = "r"\n');
  writeFileSync(join(repoDir, "rustfmt.toml"), "edition = 2021\n");
  const app = makeApp(deps());
  const res = await app.fetch(req(repoDir));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.applicable).toBe(true);
  expect(body.ecosystem).toBe("rust");
  expect(body.checks.find((c: { id: string }) => c.id === "formatter").present).toBe(true);
  expect(body.checks.some((c: { id: string }) => c.id === "type_checker")).toBe(false);
});

test("GET /api/readiness for a repo with neither manifest → applicable:false, ecosystem:null", async () => {
  const app = makeApp(deps());
  const res = await app.fetch(req(repoDir));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.applicable).toBe(false);
  expect(body.ecosystem).toBe(null);
});

test("GET /api/readiness?repo outside root → 400", async () => {
  const app = makeApp(deps());
  const res = await app.fetch(req("/etc"));
  expect(res.status).toBe(400);
});

test("GET /api/readiness/greenfield re-scans through the service; 503 when unwired", async () => {
  const scanned: string[] = [];
  const d = deps();
  const app = makeApp(d);
  const url = `http://localhost/api/readiness/greenfield?repo=${encodeURIComponent(repoDir)}`;
  expect((await app.fetch(new Request(url))).status).toBe(503);
  d.greenfield = {
    refresh: async (dir: string) => {
      scanned.push(dir);
      return { ecosystem: null, score: 0, items: [], mustHavesMissing: [], checkedAt: 1 };
    },
    mustHavesMissing: () => [],
    ciHold: () => null,
  };
  const res = await makeApp(d).fetch(new Request(url));
  expect(res.status).toBe(200);
  expect((await res.json()).checkedAt).toBe(1);
  expect(scanned).toHaveLength(1);
  const bad = `http://localhost/api/readiness/greenfield?repo=${encodeURIComponent("/etc")}`;
  expect((await makeApp(d).fetch(new Request(bad))).status).toBe(400);
});

test("GET /api/readiness scores the remote default branch and names it", async () => {
  const { dir, merge } = cloneWithOrigin(tmpRoot, "app", { "package.json": "{}" });
  const sha = merge({ "eslint.config.js": "export default [];" });
  const body = await (await makeApp(deps()).fetch(req(dir))).json();
  expect(body.source).toEqual({ kind: "remote", branch: "main", sha, refreshed: true });
  expect(body.checks.find((c: { id: string }) => c.id === "linter").present).toBe(true);
});

test("GET /api/readiness: a local repo says so, unreadable objects are an error, not a score", async () => {
  writeFileSync(join(repoDir, "package.json"), "{}");
  const local = await (await makeApp(deps()).fetch(req(repoDir))).json();
  expect(local.source).toEqual({ kind: "checkout", reason: "no_remote" });

  const { dir } = cloneWithOrigin(tmpRoot, "app", { "package.json": '{"scripts":{}}' });
  const oid = git(dir, "rev-parse", "origin/main:package.json");
  rmSync(join(dir, ".git/objects", oid.slice(0, 2), oid.slice(2)));
  const error = spyOn(console, "error").mockImplementation(() => {});
  const res = await makeApp(deps()).fetch(req(dir));
  error.mockRestore();
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: "scan_failed" });
});
