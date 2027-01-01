import { CodexFamilyModelError } from "../src/codex-account";
import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { DISABLED_HEAVY_SLOT } from "../src/heavy-slot-snapshot";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  existsSync,
  statSync,
  readFileSync,
  writeFileSync,
  utimesSync,
  symlinkSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { PtyBridge } from "../src/pty-bridge";
import { AssistantViewRegistry } from "../src/operator-assistant-view";
import { stagingDir } from "../src/uploads";
import { SessionStore } from "../src/store";
import { SessionService } from "../src/service";
import { ModelUnavailableError } from "../src/claude-account-models";
import { EventHub } from "../src/events";
import {
  makeApp,
  serve,
  PTY_GONE_CODE,
  PTY_SUPERSEDED_CODE,
  claimLinkedIssue,
  type AppDeps,
} from "../src/server";
import { WorktreeMgr, WorktreeOccupiedError } from "../src/worktree";
import type { GitForge } from "../src/forge/types";
import { UpdateService } from "../src/update";
import { config, USAGE_HISTORY_RETENTION_MS } from "../src/config";
import { ACTIVE_LABEL } from "../src/drain-core";
import { dashify } from "../src/claude-trust";

// Create a real tmp dir inside config.repoRoot so validation passes
let tmpRoot: string;
let validRepo: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-srv-test-"));
  validRepo = join(tmpRoot, "repo");
  mkdirSync(validRepo);
});

afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }));

// liveTerminals: terminal ids herdr should report as live (drives reply()'s pane-liveness
// check). Defaults to none — resume/most tests assume the started pane is already dead.
function makeDeps(liveTerminals: string[] = []): AppDeps {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const service = new SessionService({
    transcriptExists: () => true, // Fixture conversation is persisted.
    store,
    namer: async () => "x",
    worktree: {
      create: () => ({ worktreePath: "/wt", branch: "shepherd/x", isolated: true }),
      ensureBaseRef: async () => {},
      branchExists: () => false,
      remove: () => {},
    } as any,
    herdr: {
      start: async () => ({
        terminalId: "term_x",
        cwd: "/wt",
        agent: "claude",
        agentStatus: "working",
        paneId: "p",
        tabId: "t",
        workspaceId: "w",
      }),
      listAsync: async () =>
        liveTerminals.map((terminalId) => ({
          terminalId,
          cwd: "/wt",
          agent: "claude",
          agentStatus: "working" as const,
          paneId: `p-${terminalId}`,
          tabId: `t-${terminalId}`,
          workspaceId: "w",
          name: "x",
        })),
      paneForegroundProcs: async () => ["claude"],
      stop: async () => {},
      send: () => {},
    } as any,
    events,
  });
  const usageLimits = {
    limits: () => ({
      session5h: null,
      week: null,
      perModelWeek: [],
      credits: null,
      stale: true,
      calibratedAt: null,
      subscriptionOnly: false,
    }),
    projections: () => [],
  };
  return { store, service, events, usageLimits };
}

function harness() {
  const deps = makeDeps();
  return makeApp(deps);
}

test("GET /api/codex-update/notes has a total empty fallback", async () => {
  const res = await harness().fetch(new Request("http://localhost:7330/api/codex-update/notes"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ current: null, latest: null, notes: [], complete: true });
});

test("GET /api/codex-update keeps the existing notes:null fallback contract", async () => {
  const res = await harness().fetch(new Request("http://localhost:7330/api/codex-update"));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    current: null,
    latest: null,
    updateAvailable: false,
    notes: null,
  });
});

test("GET /api/codex-update/notes returns the on-demand service result", async () => {
  const deps = makeDeps();
  const result = {
    current: "0.144.0",
    latest: "0.145.0",
    notes: [{ version: "0.145.0", body: "original body" }],
    complete: false,
  };
  deps.codexUpdates = {
    current: () => null,
    apply: () => ({ started: false }),
    releaseNotes: async () => result,
  };

  const res = await makeApp(deps).fetch(
    new Request("http://localhost:7330/api/codex-update/notes"),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(result);
});

test("GET /api/heavy-slot reports the slot switched off when nothing owns it", async () => {
  const res = await harness().fetch(new Request("http://localhost:7330/api/heavy-slot"));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    enabled: false,
    holders: [],
    waiters: [],
    lastResults: [],
  });
});

test("POST /api/heavy-slot/release frees a holder and 404s for a non-holder", async () => {
  const deps = makeDeps();
  deps.heavySlot = {
    snapshot: () => ({ ...DISABLED_HEAVY_SLOT, enabled: true, capacity: 1 }),
    release: (id) => id === "holder",
  };
  const app = makeApp(deps);
  const post = (sessionId: unknown) =>
    app.fetch(
      new Request("http://localhost:7330/api/heavy-slot/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId }),
      }),
    );
  expect((await post("holder")).status).toBe(200);
  expect((await post("nobody")).status).toBe(404);
  expect((await post(7)).status).toBe(400);
});

test("GET /api/usage/limits returns limits + projections", async () => {
  const res = await harness().fetch(new Request("http://localhost:7330/api/usage/limits"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toEqual({
    limits: {
      session5h: null,
      week: null,
      perModelWeek: [],
      credits: null,
      stale: true,
      calibratedAt: null,
      subscriptionOnly: false,
    },
    projections: [],
  });
});

test("GET /api/commands rejects invalid provider", async () => {
  const res = await harness().fetch(
    new Request(
      `http://localhost:7330/api/commands?repo=${encodeURIComponent(validRepo)}&provider=mixed`,
    ),
  );
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "invalid provider" });
});

test("POST /api/usage/refresh calls refreshUsage and returns its fresh limits", async () => {
  const fresh = {
    session5h: { pct: 80, resetAt: 123 },
    week: { pct: 95, resetAt: 456 },
    perModelWeek: [],
    credits: {
      pct: 12,
      spent: 6,
      cap: 50,
      currency: "€",
      resetAt: 789,
      scrapedAt: 1,
      stale: false,
    },
    stale: false,
    calibratedAt: 1,
  };
  let called = 0;
  const deps = makeDeps();
  deps.refreshUsage = async () => {
    called++;
    return { limits: fresh, scraped: true } as any;
  };
  const res = await makeApp(deps).fetch(
    new Request("http://localhost:7330/api/usage/refresh", { method: "POST" }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(fresh); // success returns the UNWRAPPED bare limits
  expect(called).toBe(1);
});

test("POST /api/usage/refresh fails closed (503) when the probe did not re-scrape", async () => {
  // A refresh that didn't actually re-scrape (scraped:false) must surface as an error, not a
  // silent 200 with stale numbers — so the client shows its retry state instead of "looks fine".
  const fresh = {
    session5h: null,
    week: null,
    perModelWeek: [],
    credits: {
      pct: 0,
      spent: 79.16,
      cap: 100,
      currency: "€",
      resetAt: 789,
      scrapedAt: 1,
      stale: true,
    },
    stale: true,
    calibratedAt: 1,
    subscriptionOnly: false,
  };
  const deps = makeDeps();
  deps.refreshUsage = async () => ({ limits: fresh, scraped: false }) as any;
  const res = await makeApp(deps).fetch(
    new Request("http://localhost:7330/api/usage/refresh", { method: "POST" }),
  );
  expect(res.status).toBe(503);
  expect((await res.json()).code).toBe("refresh_stale");
});

test("POST /api/usage/refresh stays 200 for subscription-only even when scraped:false", async () => {
  // Subscription-only (api-key) attempts no scrape, so scraped:false there is expected, not a
  // failure — it must not trip the fail-closed path.
  const fresh = {
    session5h: null,
    week: null,
    perModelWeek: [],
    credits: null,
    stale: true,
    calibratedAt: null,
    subscriptionOnly: true,
  };
  const deps = makeDeps();
  deps.refreshUsage = async () => ({ limits: fresh, scraped: false }) as any;
  const res = await makeApp(deps).fetch(
    new Request("http://localhost:7330/api/usage/refresh", { method: "POST" }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(fresh);
});

test("POST /api/usage/refresh without refreshUsage falls back to current limits snapshot", async () => {
  const res = await harness().fetch(
    new Request("http://localhost:7330/api/usage/refresh", { method: "POST" }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    session5h: null,
    week: null,
    perModelWeek: [],
    credits: null,
    stale: true,
    calibratedAt: null,
    subscriptionOnly: false,
  });
});

test("GET /api/sessions/:id/usage is unavailable (not fake zero) for a session w/o JSONL", async () => {
  const app = harness();
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();
  const res = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/usage`),
  );
  expect(res.status).toBe(200);
  const u = await res.json();
  expect(u.available).toBe(false);
  expect(u.source).toBe("none");
  expect(u.total).toBe(0);
  expect(u.messageCount).toBeNull();
  expect(u.byModel).toBeNull();
});

// Base row for direct-store usage-ladder tests (bypasses the spawn path).
const USAGE_SESSION = {
  name: "u",
  prompt: "u",
  repoPath: "/r",
  baseBranch: "main",
  branch: "shepherd/u",
  worktreePath: "/wt-usage",
  isolated: true,
  herdrSession: "default",
  herdrAgentId: "term_u",
};

test("usage ladder: archived session serves its snapshot — raw fields, byModel withheld", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const s = deps.store.create({
    ...USAGE_SESSION,
    claudeSessionId: "c0ffee00-0000-4000-8000-000000000001",
  });
  deps.store.update(s.id, { status: "archived" });
  deps.store.upsertSessionUsage({
    sessionId: s.id,
    desig: s.desig,
    name: s.name,
    claudeSessionId: s.claudeSessionId, // same-lineage provenance → served
    repoPath: s.repoPath,
    model: "opus",
    input: 10,
    output: 20,
    cacheRead: 30,
    cacheWrite: 40,
    total: 100,
    weightedUnits: 7,
    cacheReadUnits: 3,
    messageCount: 5,
    rawByModel: {},
    byModel: { opus: 7 }, // weighted units — must NOT surface in the raw-token DTO field
    createdAt: s.createdAt,
    archivedAt: s.createdAt + 1000,
    snapshotAt: s.createdAt + 1000,
  });
  const u = await (
    await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/usage`))
  ).json();
  expect(u).toEqual({
    available: true,
    source: "snapshot",
    total: 100,
    input: 10,
    output: 20,
    cacheRead: 30,
    cacheWrite: 40,
    messageCount: 5,
    byModel: null,
  });
});

// Minimal snapshot row for the provenance tests below.
function usageSnapFor(
  s: { id: string; desig: string; name: string; repoPath: string; createdAt: number },
  claudeSessionId: string,
): Parameters<import("../src/store").SessionStore["upsertSessionUsage"]>[0] {
  return {
    sessionId: s.id,
    desig: s.desig,
    name: s.name,
    claudeSessionId,
    repoPath: s.repoPath,
    model: "opus",
    input: 10,
    output: 20,
    cacheRead: 30,
    cacheWrite: 40,
    total: 100,
    weightedUnits: 7,
    cacheReadUnits: 3,
    messageCount: 5,
    rawByModel: {},
    byModel: { opus: 7 },
    createdAt: s.createdAt,
    archivedAt: s.createdAt + 1000,
    snapshotAt: s.createdAt + 1000,
  };
}

test("usage ladder: restore drops the snapshot, so a codex re-archive can't serve stale tokens", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  // First life: claude session, archived with a snapshot.
  const s = deps.store.create({
    ...USAGE_SESSION,
    claudeSessionId: "c0ffee00-0000-4000-8000-00000000000a",
  });
  deps.store.archive(s.id);
  deps.store.upsertSessionUsage(usageSnapFor(s, s.claudeSessionId));
  // Restore via the REAL transition (unarchive): the snapshot is dropped as provisional.
  deps.store.unarchive(s.id);
  expect(deps.store.getSessionUsage(s.id)).toBeNull();
  // Replaced with a Codex agent and re-archived; the snapshot writer skips codex, so no new
  // row is written. The read must report honest unavailability, not the pre-restore tokens.
  deps.store.update(s.id, { claudeSessionId: "", agentProvider: "codex" });
  deps.store.archive(s.id);
  const u = await (
    await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/usage`))
  ).json();
  expect(u.available).toBe(false);
  expect(u.source).toBe("none");
});

test("usage ladder: restore drops even a legacy blank-provenance snapshot before a transcript-less re-archive", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const s = deps.store.create({
    ...USAGE_SESSION,
    claudeSessionId: "c0ffee00-0000-4000-8000-00000000000b",
  });
  deps.store.archive(s.id);
  // A pre-migration row (blank provenance) — the case the read guard tolerates. It must still
  // not survive a restore.
  deps.store.upsertSessionUsage(usageSnapFor(s, ""));
  deps.store.unarchive(s.id);
  expect(deps.store.getSessionUsage(s.id)).toBeNull();
  // Replacement pinned a fresh claudeSessionId whose transcript never materialized; re-archive
  // snapshots nothing. The stale blank row is gone → honest unavailability.
  deps.store.update(s.id, { claudeSessionId: "c0ffee00-0000-4000-8000-00000000000c" });
  deps.store.archive(s.id);
  const u = await (
    await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/usage`))
  ).json();
  expect(u.available).toBe(false);
  expect(u.source).toBe("none");
});

test("usage ladder: a stamped snapshot from a different claude lineage is rejected", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const s = deps.store.create({
    ...USAGE_SESSION,
    claudeSessionId: "c0ffee00-0000-4000-8000-00000000000e",
  });
  deps.store.update(s.id, { status: "archived" });
  // Row stamped with a PRIOR lineage id while the session now carries a different one — the
  // provenance guard rejects it outright (independent of the unarchive drop above).
  deps.store.upsertSessionUsage(usageSnapFor(s, "c0ffee00-0000-4000-8000-00000000000f"));
  const u = await (
    await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/usage`))
  ).json();
  expect(u.available).toBe(false);
  expect(u.source).toBe("none");
});

test("usage ladder: legacy pre-provenance snapshot ('' claudeSessionId) on a never-restored archive is served", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const s = deps.store.create({
    ...USAGE_SESSION,
    claudeSessionId: "c0ffee00-0000-4000-8000-00000000000d",
  });
  deps.store.update(s.id, { status: "archived" });
  deps.store.upsertSessionUsage(usageSnapFor(s, "")); // pre-migration row shape, never restored
  const u = await (
    await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/usage`))
  ).json();
  expect(u.available).toBe(true);
  expect(u.source).toBe("snapshot");
  expect(u.total).toBe(100);
});

test("usage ladder: snapshot-less archive falls back to the live source (here: unavailable)", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const s = deps.store.create({
    ...USAGE_SESSION,
    claudeSessionId: "c0ffee00-0000-4000-8000-000000000002",
  });
  deps.store.update(s.id, { status: "archived" });
  const u = await (
    await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/usage`))
  ).json();
  expect(u.available).toBe(false);
  expect(u.source).toBe("none");
});

test("usage ladder: live JSONL resolves under the spawn account dir (raw byModel served)", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  // Swap/pool-account session: its JSONL lives under <spawnAccountDir>/projects, NOT the
  // default claude projects dir — the exact resolution the old endpoint silently missed.
  const accountDir = join(tmpRoot, "swap-account");
  const sid = "c0ffee00-0000-4000-8000-000000000003";
  const jsonlDir = join(accountDir, "projects", "-wt-usage"); // dashify("/wt-usage")
  mkdirSync(jsonlDir, { recursive: true });
  const line = JSON.stringify({
    type: "assistant",
    requestId: "req_1",
    message: { model: "fable", usage: { input_tokens: 5, output_tokens: 7 } },
  });
  writeFileSync(join(jsonlDir, `${sid}.jsonl`), `${line}\n`);
  const s = deps.store.create({ ...USAGE_SESSION, claudeSessionId: sid });
  deps.store.setSpawnIdentity(s.id, "term_u", accountDir);
  const u = await (
    await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/usage`))
  ).json();
  expect(u.available).toBe(true);
  expect(u.source).toBe("live");
  expect(u.total).toBe(12);
  expect(u.input).toBe(5);
  expect(u.output).toBe(7);
  expect(u.messageCount).toBe(1);
  expect(u.byModel).toEqual({ fable: 12 }); // raw tokens per model
});

test("usage ladder: readable-but-empty transcript is a true zero, not unavailable", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const accountDir = join(tmpRoot, "swap-account-empty");
  const sid = "c0ffee00-0000-4000-8000-000000000004";
  const jsonlDir = join(accountDir, "projects", "-wt-usage");
  mkdirSync(jsonlDir, { recursive: true });
  writeFileSync(join(jsonlDir, `${sid}.jsonl`), "");
  const s = deps.store.create({ ...USAGE_SESSION, claudeSessionId: sid });
  deps.store.setSpawnIdentity(s.id, "term_u", accountDir);
  const u = await (
    await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/usage`))
  ).json();
  expect(u.available).toBe(true); // the source exists — zero is a real reading
  expect(u.source).toBe("live");
  expect(u.total).toBe(0);
  expect(u.messageCount).toBe(0);
});

test("usage ladder: codex session is honestly unavailable — no state-DB or rollout access", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  // The codex branch must short-circuit BEFORE any filesystem source: per-session state-DB
  // totals are deliberately out of scope (unproven thread-overlap semantics across resumes,
  // and no tree scan belongs in the UI's 5s polling path — see the codex-totals follow-up
  // issue). The exact all-null DTO below is the wire contract for that boundary; a future
  // scan would surface here as available:true / a non-"none" source.
  const s = deps.store.create({ ...USAGE_SESSION, agentProvider: "codex" as const });
  const u = await (
    await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/usage`))
  ).json();
  expect(u).toEqual({
    available: false,
    source: "none",
    total: 0,
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    messageCount: null,
    byModel: null,
  });
});

test("GET /api/sessions/:id/activity returns [] for a session w/o JSONL", async () => {
  const app = harness();
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();
  const res = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/activity`),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual([]);
});

// #1990: a session spawned into a swap/pool account writes its JSONL under
// <spawnAccountDir>/projects, so the endpoint MUST resolve through that dir. The fixture is
// written there and NOWHERE else (config.claudeProjectsDir points at an empty dir), so a
// non-empty response is reachable through exactly one path — asserting only "entries came
// back" would fail open, since a missing file degrades to [].
test("GET /api/sessions/:id/activity resolves the transcript under spawnAccountDir", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const worktreePath = "/wt-activity";
  const claudeSessionId = "c0ffee00-0000-4000-8000-000000000099";
  const accountDir = join(tmpRoot, "swap-account");
  const emptyProjects = join(tmpRoot, "empty-projects");
  mkdirSync(emptyProjects, { recursive: true });
  const transcriptDir = join(accountDir, "projects", dashify(worktreePath));
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(
    join(transcriptDir, `${claudeSessionId}.jsonl`),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-08-01T10:00:00.000Z",
      message: {
        role: "assistant",
        model: "claude-opus-5",
        content: [
          { type: "tool_use", id: "tu-1", name: "Edit", input: { file_path: "/a/server.ts" } },
        ],
      },
    }) + "\n",
  );

  const origProjectsDir = config.claudeProjectsDir;
  config.claudeProjectsDir = emptyProjects;
  try {
    const s = deps.store.create({ ...USAGE_SESSION, worktreePath, claudeSessionId });
    deps.store.setSpawnIdentity(s.id, "term_u", accountDir);

    const res = await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/activity`));
    expect(res.status).toBe(200);
    expect((await res.json()).map((e: { tool: string }) => e.tool)).toEqual(["Edit"]);

    // Negative control: same worktree + transcript id, but no spawn account → resolves the
    // server's own (empty) projects dir. Pins the direction — a "search both dirs" read fails.
    const own = deps.store.create({ ...USAGE_SESSION, worktreePath, claudeSessionId });
    const ownRes = await app.fetch(
      new Request(`http://localhost:7330/api/sessions/${own.id}/activity`),
    );
    expect(ownRes.status).toBe(200);
    expect(await ownRes.json()).toEqual([]);
  } finally {
    config.claudeProjectsDir = origProjectsDir;
  }
});

// ── Codex activity (#1992) ───────────────────────────────────────────────────────────────────
// A Codex session writes NO ~/.claude/projects JSONL; its transcript is a rollout under
// $CODEX_HOME, located by the session's native id (`providerSessionId`). Every fixture below is
// written ONLY there (config.claudeProjectsDir points at an empty dir), so a non-empty body is
// reachable through exactly one code path — asserting "entries came back" cannot fail open.

const CODEX_WT = "/wt-codex";

interface RolloutSpec {
  /** The conversation's native id — names the file the way Codex does. */
  id: string;
  cwd?: string;
  source?: string;
  /** Becomes the entry's `summary`, so each rollout is identifiable in the response. */
  cmd?: string;
  /** Seconds; defaults to now. */
  mtimeSec?: number;
}

/** Seed a temp $CODEX_HOME with rollout jsonl files (session_meta header, one tool call and one
 *  assistant message), each named `rollout-<ts>-<id>.jsonl` like Codex's own. */
function seedCodexHome(rollouts: RolloutSpec[]): string {
  const home = join(tmpRoot, `codex-home-${rollouts.map((r) => r.id).join("-")}`);
  const sessions = join(home, "sessions");
  mkdirSync(sessions, { recursive: true });
  for (const r of rollouts) {
    const lines = [
      JSON.stringify({
        timestamp: "2026-08-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: r.id, cwd: r.cwd ?? CODEX_WT, source: r.source ?? "cli" },
      }),
      JSON.stringify({
        timestamp: "2026-08-01T10:00:20.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: `call-${r.id}`,
          name: "exec",
          input: `const r = await tools.exec_command({cmd:${JSON.stringify(r.cmd ?? "echo hi")},workdir:"${CODEX_WT}"});`,
        },
      }),
      JSON.stringify({
        timestamp: "2026-08-01T10:00:30.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `done: ${r.cmd ?? "echo hi"}` }],
        },
      }),
    ];
    const path = join(sessions, `rollout-2026-08-01T10-00-00-${r.id}.jsonl`);
    writeFileSync(path, lines.join("\n") + "\n");
    if (r.mtimeSec !== undefined) utimesSync(path, r.mtimeSec, r.mtimeSec);
  }
  return home;
}

async function withCodexHome(rollouts: RolloutSpec[], fn: () => Promise<void>): Promise<void> {
  const home = seedCodexHome(rollouts);
  const emptyProjects = join(tmpRoot, "empty-projects-codex");
  mkdirSync(emptyProjects, { recursive: true });
  const prevHome = process.env.CODEX_HOME;
  const prevProjects = config.claudeProjectsDir;
  process.env.CODEX_HOME = home;
  config.claudeProjectsDir = emptyProjects;
  try {
    await fn();
  } finally {
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
    config.claudeProjectsDir = prevProjects;
  }
}

const CODEX_SESSION = {
  ...USAGE_SESSION,
  worktreePath: CODEX_WT,
  agentProvider: "codex" as const,
  claudeSessionId: "c0ffee00-0000-4000-8000-0000000000c0",
  providerSessionId: "mine",
};

async function activityOf(app: ReturnType<typeof makeApp>, id: string) {
  const res = await app.fetch(new Request(`http://localhost:7330/api/sessions/${id}/activity`));
  expect(res.status).toBe(200);
  return (await res.json()) as Array<{ tool: string; summary: string }>;
}

test("GET /api/sessions/:id/activity reads a Codex session's rollout under $CODEX_HOME", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  await withCodexHome([{ id: "mine", cmd: "bun test ./test" }], async () => {
    const s = deps.store.create(CODEX_SESSION);
    const entries = await activityOf(app, s.id);
    expect(entries.map((e) => [e.tool, e.summary])).toEqual([["exec", "$ bun test ./test"]]);
  });
});

test("GET /api/sessions/:id/activity: the SAME fixture yields [] for a claude session", async () => {
  // Negative control pinning the dispatch direction — a reader that tries both providers, or one
  // that ignores agentProvider, would surface the rollout here.
  const deps = makeDeps();
  const app = makeApp(deps);
  await withCodexHome([{ id: "mine", cmd: "bun test ./test" }], async () => {
    const s = deps.store.create({ ...CODEX_SESSION, agentProvider: "claude" as const });
    expect(await activityOf(app, s.id)).toEqual([]);
  });
});

test("GET /api/sessions/:id/activity: a non-isolated session reads ITS rollout, not a newer sibling's", async () => {
  // The shared checkout's cwd also hosts siblings and the operator's own codex runs; a newer
  // rollout there must never be shown in place of the conversation the native id names.
  const deps = makeDeps();
  const app = makeApp(deps);
  const nowSec = Math.floor(Date.now() / 1000);
  await withCodexHome(
    [
      { id: "mine", cmd: "my run", mtimeSec: nowSec - 120 },
      { id: "sibling", cmd: "sibling run", mtimeSec: nowSec - 10 },
    ],
    async () => {
      const s = deps.store.create({ ...CODEX_SESSION, isolated: false });
      expect((await activityOf(app, s.id)).map((e) => e.summary)).toEqual(["$ my run"]);
    },
  );
});

test("GET /api/sessions/:id/activity: no native id yet → [] even with a rollout in its cwd", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  await withCodexHome([{ id: "someone", cmd: "someone else" }], async () => {
    const s = deps.store.create({ ...CODEX_SESSION, providerSessionId: "" });
    expect(await activityOf(app, s.id)).toEqual([]);
  });
});

test("GET /api/sessions/:id/messages reads a non-isolated Codex session's rollout by native id", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const nowSec = Math.floor(Date.now() / 1000);
  await withCodexHome(
    [
      { id: "mine", cmd: "my run", mtimeSec: nowSec - 120 },
      { id: "sibling", cmd: "sibling run", mtimeSec: nowSec - 10 },
    ],
    async () => {
      const s = deps.store.create({ ...CODEX_SESSION, isolated: false });
      const res = await app.fetch(
        new Request(`http://localhost:7330/api/sessions/${s.id}/messages`),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        messages: Array<{ text: string }>;
        unavailable: unknown;
      };
      expect(body.unavailable).toBeNull();
      expect(body.messages.map((m) => m.text)).toEqual(["done: my run"]);
    },
  );
});

test("GET /api/sessions/:id/activity 404s for unknown id", async () => {
  const res = await harness().fetch(
    new Request("http://localhost:7330/api/sessions/nope/activity"),
  );
  expect(res.status).toBe(404);
});

test("GET /api/sessions/:id/usage 404s for unknown id", async () => {
  const res = await harness().fetch(new Request("http://localhost:7330/api/sessions/nope/usage"));
  expect(res.status).toBe(404);
});

function postSessions(app: ReturnType<typeof makeApp>, body: unknown, headers?: HeadersInit) {
  return app.fetch(
    new Request("http://localhost:7330/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

test("POST /api/sessions creates, GET lists", async () => {
  const app = harness();
  const post = await postSessions(app, {
    repoPath: validRepo,
    baseBranch: "main",
    prompt: "go",
  });
  expect(post.status).toBe(201);
  const created = await post.json();
  expect(created.desig).toBe("TASK-01");

  const list = await (await app.fetch(new Request("http://localhost:7330/api/sessions"))).json();
  expect(list.length).toBe(1);
});

test("POST /api/sessions translates a protocol conflict without logging sensitive error data", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const deps = makeDeps();
    deps.service = {
      create: async () => {
        throw Object.assign(
          new Error(
            'Command failed: herdr tab create: {"error":{"code":"protocol_mismatch","client_protocol":22,"server_protocol":20}} credential=secret-test-value',
          ),
          { apiKeyAuth: "secret-test-value" },
        );
      },
    } as any;
    const res = await postSessions(makeApp(deps), {
      repoPath: validRepo,
      baseBranch: "main",
      prompt: "go",
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({ error: "herdr_restart_required", code: "herdr_restart_required" });
    expect(warn).toHaveBeenCalledWith("[herdr] task creation requires a server restart");
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

test("POST /api/sessions answers 409 when the worktree path is already checked out (#2370)", async () => {
  const deps = makeDeps();
  deps.service = {
    create: async () => {
      throw new WorktreeOccupiedError("/wt/repo-flatten");
    },
  } as any;
  const res = await postSessions(makeApp(deps), {
    repoPath: validRepo,
    baseBranch: "main",
    prompt: "go",
  });
  // A conflict the operator clears by retrying (which re-runs name selection), not a 502.
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("/wt/repo-flatten");
});

test("POST /api/sessions surfaces a herdr failure with its real message (not a bare status)", async () => {
  const deps = makeDeps();
  // mirror herdr rejecting `tab create` — the create path throws past validation
  deps.service = {
    create: async () => {
      throw new Error("Command failed: herdr tab create … no active workspace");
    },
  } as any;
  const res = await postSessions(makeApp(deps), {
    repoPath: validRepo,
    baseBranch: "main",
    prompt: "go",
  });
  expect(res.status).toBe(502); // herdr/git failure
  const body = await res.json();
  expect(body.error).toContain("no active workspace"); // real cause reaches the client
});

test("POST /api/sessions maps a model the account lacks to 422 model_unavailable", async () => {
  const deps = makeDeps();
  deps.service = {
    create: async () => {
      throw new ModelUnavailableError("claude-mythos-5-1");
    },
  } as any;
  const res = await postSessions(makeApp(deps), {
    repoPath: validRepo,
    baseBranch: "main",
    prompt: "go",
    model: "claude-mythos-5-1",
  });
  expect(res.status).toBe(422);
  const body = await res.json();
  expect(body.code).toBe("model_unavailable");
  expect(body.error).toContain("claude-mythos-5-1");
});

test.each([
  ["missing", 422, "codex_family_missing"],
  ["context", 422, "codex_family_context"],
  ["catalog", 502, "codex_family_catalog"],
] as const)("POST /api/sessions surfaces the %s family error", async (reason, status, code) => {
  const deps = makeDeps();
  deps.service = {
    create: async () => {
      throw new CodexFamilyModelError("sol", reason, "choose a fixed version");
    },
  } as never;
  const response = await postSessions(makeApp(deps), {
    repoPath: validRepo,
    baseBranch: "main",
    prompt: "go",
    agentProvider: "codex",
    model: "codex-latest-sol",
  });
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({
    code,
    error: "Codex Sol: choose a fixed version",
  });
});

test("POST /api/sessions returns 422 when the selected base does not resolve to a commit", async () => {
  const unbornRepo = join(tmpRoot, "unborn");
  mkdirSync(unbornRepo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: unbornRepo });

  const deps = makeDeps();
  deps.service = new SessionService({
    store: deps.store,
    namer: async () => "x",
    worktree: new WorktreeMgr(),
    herdr: {
      start: async () => {
        throw new Error("herdr should not start for a missing base ref");
      },
      listAsync: async () => [],
      stop: async () => {},
      send: () => {},
    } as any,
    events: deps.events,
  });

  const res = await postSessions(makeApp(deps), {
    repoPath: unbornRepo,
    baseBranch: "main",
    prompt: "go",
  });

  expect(res.status).toBe(422);
  const body = await res.json();
  expect(body.error).toContain('base ref "main" does not resolve to a commit');
  expect(body.error).toContain("create an initial commit");
  expect(body.error).toContain("choose an existing base branch");
});

test("an unhandled throw on any route becomes a JSON 500, not Bun's HTML error page", async () => {
  const deps = makeDeps();
  // a route with no local try/catch (GET /api/sessions) — exercise the global safety net
  deps.store = {
    list: () => {
      throw new Error("db exploded");
    },
  } as any;
  const res = await makeApp(deps).fetch(new Request("http://localhost:7330/api/sessions"));
  expect(res.status).toBe(500);
  expect(res.headers.get("content-type")).toContain("application/json");
  const body = await res.json();
  expect(body.error).toBe("db exploded"); // message preserved as JSON, parseable by the UI
});

test("DELETE /api/sessions/:id archives", async () => {
  const app = harness();
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();
  const del = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}`, { method: "DELETE" }),
  );
  expect(del.status).toBe(200);
});

test("DELETE /api/sessions/:id logs a failed archive and answers its message", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const deps = makeDeps();
    deps.service = {
      archive: async () => {
        throw new Error("herdr: tab list failed");
      },
    } as any;
    const res = await makeApp(deps).fetch(
      new Request("http://localhost:7330/api/sessions/s-gone", { method: "DELETE" }),
    );
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("herdr: tab list failed");
    expect(warn).toHaveBeenCalledWith("[archive] session s-gone failed: herdr: tab list failed");
  } finally {
    warn.mockRestore();
  }
});

// Build an app whose service is backed by a stub reaper, so we can drive the
// /leftovers + reap-on-DELETE paths without touching real /proc.
function harnessWithReaper(reaper: {
  detect: any;
  reap: any;
  stopListenersOnPort?: any;
  canDetectLeftovers?: any;
  health?: any;
}) {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const fullReaper = {
    stopListenersOnPort: () => ({ signalled: 0, outcome: "ok" }),
    ...reaper,
  };
  const service = new SessionService({
    store,
    namer: async () => "x",
    worktree: {
      create: () => ({ worktreePath: "/wt/x", branch: "shepherd/x", isolated: true }),
      ensureBaseRef: async () => {},
      branchExists: () => false,
      remove: () => {},
    } as any,
    herdr: {
      start: async () => ({}) as any,
      listAsync: async () => [],
      stop: async () => {},
      send: () => {},
    } as any,
    reaper: fullReaper,
  });
  const usageLimits = {
    limits: () => ({
      session5h: null,
      week: null,
      perModelWeek: [],
      credits: null,
      stale: true,
      calibratedAt: null,
      subscriptionOnly: false,
    }),
    projections: () => [],
  };
  const app = makeApp({
    store,
    service,
    events,
    usageLimits,
  });
  return { app, store };
}

/** A session row for the /leftovers reads (the store is the only thing those need). */
const mkLeftoverSession = (store: SessionStore) =>
  store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });

test("GET /api/sessions/:id/leftovers returns the reaper's detected list", async () => {
  const detected = [{ kind: "process", name: "vite", port: 5174, pid: 9, key: "process:9" }];
  const { app, store } = harnessWithReaper({ detect: () => detected, reap: () => {} });
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });
  const res = await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/leftovers`));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ leftovers: detected, probesUnavailable: false });
});

// A reaper that CAN detect but has no snapshot to detect from — the operator must be told
// the empty list means "unknown", not "clean" (#1923).
test("GET /api/sessions/:id/leftovers flags a dead probe snapshot", async () => {
  const { app, store } = harnessWithReaper({
    detect: () => [],
    reap: () => 0,
    health: () => ({ state: "none", driven: true }),
  });
  const s = mkLeftoverSession(store);
  const res = await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/leftovers`));
  expect(await res.json()).toEqual({ leftovers: [], probesUnavailable: true });
});

// The darwin shape, and the reason this can't reuse preview-start's `probeHealth()` rule:
// detection is structurally dead (both leftover classes short-circuit) while the poller keeps
// the snapshot cell perfectly fresh for preview detection. Health alone would report "fine".
test("GET /api/sessions/:id/leftovers flags a fresh snapshot that still can't detect", async () => {
  const { app, store } = harnessWithReaper({
    detect: () => [],
    reap: () => 0,
    canDetectLeftovers: () => false,
    health: () => ({ state: "fresh", driven: true }),
  });
  const s = mkLeftoverSession(store);
  const res = await app.fetch(new Request(`http://localhost:7330/api/sessions/${s.id}/leftovers`));
  expect(await res.json()).toEqual({ leftovers: [], probesUnavailable: true });
});

// No reaper ⇒ no preview functionality at all, so the caution would be noise, not signal.
test("GET /api/sessions/:id/leftovers → [] and no caution without a reaper", async () => {
  const app = harness();
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();
  const res = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/leftovers`),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ leftovers: [], probesUnavailable: false });
});

test("DELETE /api/sessions/:id with a reap body terminates the selected leftovers", async () => {
  const detected = [
    { kind: "process", name: "vite", port: 5174, pid: 9, key: "process:9" },
    { kind: "system", name: "tailscale serve", port: 5174, key: "system:tailscale serve:5174" },
  ];
  const reaped: string[][] = [];
  const { app, store } = harnessWithReaper({
    detect: () => detected,
    reap: (ls: any[]) => reaped.push(ls.map((l) => l.key)),
  });
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });
  const del = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${s.id}`, {
      method: "DELETE",
      headers: { "content-type": "application/json", Origin: "http://localhost:7330" },
      body: JSON.stringify({ reap: ["process:9"] }),
    }),
  );
  expect(del.status).toBe(200);
  expect(reaped).toEqual([["process:9"]]); // only the selected one
  expect(store.get(s.id)?.status).toBe("archived");
});

test("DELETE /api/sessions/:id with no body archives without reaping", async () => {
  const reaped: unknown[] = [];
  const { app, store } = harnessWithReaper({
    detect: () => [{ kind: "process", name: "vite", port: 5174, pid: 9, key: "process:9" }],
    reap: (ls: unknown) => reaped.push(ls),
  });
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });
  const del = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${s.id}`, { method: "DELETE" }),
  );
  expect(del.status).toBe(200);
  expect(reaped).toEqual([]); // nothing selected → reaper untouched
  expect(store.get(s.id)?.status).toBe("archived");
});

test("POST with disallowed Origin → 403", async () => {
  const app = harness();
  const res = await postSessions(
    app,
    { repoPath: validRepo, baseBranch: "main", prompt: "go" },
    { Origin: "https://evil.com" },
  );
  expect(res.status).toBe(403);
});

test("POST with allowed Origin (localhost) → 201", async () => {
  const app = harness();
  const res = await postSessions(
    app,
    { repoPath: validRepo, baseBranch: "main", prompt: "go" },
    { Origin: "http://localhost:7330" },
  );
  expect(res.status).toBe(201);
});

test("POST with invalid baseBranch → 400", async () => {
  const app = harness();
  const res = await postSessions(app, {
    repoPath: validRepo,
    baseBranch: "--evil",
    prompt: "go",
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toMatch(/baseBranch/i);
});

test("POST missing Content-Type → 415", async () => {
  const app = harness();
  const res = await app.fetch(
    new Request("http://localhost:7330/api/sessions", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ repoPath: validRepo, baseBranch: "main", prompt: "go" }),
    }),
  );
  expect(res.status).toBe(415);
});

test("POST with repoPath outside repoRoot → 400", async () => {
  const app = harness();
  const res = await postSessions(app, { repoPath: "/etc", baseBranch: "main", prompt: "go" });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toMatch(/repoPath/i);
});

test("GET /api/sessions has no auth/origin restrictions", async () => {
  const app = harness();
  const res = await app.fetch(new Request("http://localhost:7330/api/sessions"));
  expect(res.status).toBe(200);
});

// ── WebSocket Origin guard (CSWSH) ────────────────────────────────────────────

test("WS /events with evil Origin → 403", async () => {
  const deps = makeDeps();
  const server = serve(deps, 0);
  try {
    const port = server.port;
    const res = await fetch(`http://localhost:${port}/events`, {
      headers: { Origin: "https://evil.com" },
    });
    expect(res.status).toBe(403);
  } finally {
    server.stop();
  }
});

test("WS /pty/:id with evil Origin → 403", async () => {
  const deps = makeDeps();
  // Insert a real session so the route finds it and reaches the origin guard
  const session = deps.store.create({
    name: "test",
    prompt: "go",
    repoPath: "/wt",
    baseBranch: "main",
    branch: null,
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_65306e7cb9451a",
  });
  const server = serve(deps, 0);
  try {
    const port = server.port;
    const res = await fetch(`http://localhost:${port}/pty/${session.id}`, {
      headers: { Origin: "https://evil.com" },
    });
    expect(res.status).toBe(403);
  } finally {
    server.stop();
  }
});

test("WS /events with preview-port Origin → 403 (CSRF guard covers WS upgrade)", async () => {
  const deps = makeDeps();
  const server = serve(deps, 0);
  try {
    const port = server.port;
    // config.allowedOriginHosts includes "localhost"; config.previewPortBase=8001,
    // count=16 → [8001,8017). Port 8005 ∈ that range — must be rejected even though
    // the hostname is allowlisted.
    const res = await fetch(`http://localhost:${port}/events`, {
      headers: { Origin: `http://localhost:${config.previewPortBase + 4}` },
    });
    expect(res.status).toBe(403);
  } finally {
    server.stop();
  }
});

test("WS /pty/:id with preview-port Origin → 403 (CSRF guard covers WS upgrade)", async () => {
  const deps = makeDeps();
  const session = deps.store.create({
    name: "test",
    prompt: "go",
    repoPath: "/wt",
    baseBranch: "main",
    branch: null,
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_65306e7cb9451a",
  });
  const server = serve(deps, 0);
  try {
    const port = server.port;
    // A preview-port origin on the allowlisted hostname must still be rejected —
    // /pty is bidirectional (keystrokes reach the agent terminal).
    const res = await fetch(`http://localhost:${port}/pty/${session.id}`, {
      headers: { Origin: `http://localhost:${config.previewPortBase + 4}` },
    });
    expect(res.status).toBe(403);
  } finally {
    server.stop();
  }
});

// ── PTY: terminated session must not attach (would loop on agent_not_found) ────

// Build a herdr stub whose live list contains exactly the given terminal ids.
function herdrWith(...liveTerminalIds: string[]): AppDeps["herdr"] {
  return {
    listAsync: async () =>
      liveTerminalIds.map((terminalId) => ({
        agent: "claude",
        agentStatus: "done",
        cwd: "/wt",
        name: "",
        paneId: "p",
        tabId: "t",
        terminalId,
        workspaceId: "w",
      })),
  };
}

// Wait for a gone/archived session's pty WS to be rejected, resolving the close
// code. Only listens for onclose (the server closes immediately) — never onopen,
// which under a loaded full-suite run can race ahead of the server's close frame.
function expectPtyClose(port: number | undefined, id: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}/pty/${id}`);
    ws.onclose = (e) => resolve(e.code);
    ws.onerror = () => {};
    setTimeout(() => reject(new Error("timed out waiting for close")), 3000);
  });
}

test("WS /pty/:id for a done session whose herdr agent is GONE closes with PTY_GONE_CODE", async () => {
  const deps = makeDeps();
  const session = deps.store.create({
    name: "test",
    prompt: "go",
    repoPath: "/wt",
    baseBranch: "main",
    branch: null,
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_dead",
  });
  // claude exited / ctrl-c: the poller (or reconcile) has marked it done AND the
  // herdr agent has been reaped (absent from the live list).
  deps.store.update(session.id, { status: "done", lastState: "done" });

  const server = serve({ ...deps, herdr: herdrWith() }, 0);
  try {
    expect(await expectPtyClose(server.port, session.id)).toBe(PTY_GONE_CODE);
  } finally {
    server.stop();
  }
});

test("WS /pty/:id for an archived session closes with PTY_GONE_CODE even if its agent is live", async () => {
  const deps = makeDeps();
  const session = deps.store.create({
    name: "test",
    prompt: "go",
    repoPath: "/wt",
    baseBranch: "main",
    branch: null,
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_archived",
  });
  deps.store.update(session.id, { status: "archived", lastState: "done" });

  const server = serve({ ...deps, herdr: herdrWith("term_archived") }, 0);
  try {
    expect(await expectPtyClose(server.port, session.id)).toBe(PTY_GONE_CODE);
  } finally {
    server.stop();
  }
});

test("WS /pty/:id for a done session whose herdr agent is STILL ALIVE is allowed to attach", async () => {
  const deps = makeDeps();
  const session = deps.store.create({
    name: "test",
    prompt: "go",
    repoPath: "/wt",
    baseBranch: "main",
    branch: null,
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_alive",
  });
  // 'done' means the agent finished its turn and is idle at the prompt, but the
  // herdr pane is still alive (listed by `herdr agent list`). It must attach.
  deps.store.update(session.id, { status: "done", lastState: "done" });

  const server = serve({ ...deps, herdr: herdrWith("term_alive") }, 0);
  try {
    // A live-but-done session must NOT be closed with PTY_GONE_CODE. The attach
    // is allowed (socket opens); resolve with the close code only if the server
    // rejects it, else "open".
    const outcome = await new Promise<number | "open">((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${server.port}/pty/${session.id}`);
      let settled = false;
      const done = (v: number | "open") => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      ws.onopen = () => {
        ws.close();
        done("open");
      };
      ws.onclose = (e) => done(e.code);
      ws.onerror = () => {};
      setTimeout(() => reject(new Error("timed out waiting for open/close")), 3000);
    });
    expect(outcome).not.toBe(PTY_GONE_CODE);
  } finally {
    server.stop();
  }
});

// ── Static / SPA serving ──────────────────────────────────────────────────────

const UI_INDEX = join(import.meta.dir, "..", "ui", "build", "index.html");

test.skipIf(!existsSync(UI_INDEX))("GET / serves the SPA index html", async () => {
  const app = harness();
  const res = await app.fetch(new Request("http://localhost:7330/"));
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type") ?? "").toContain("html");
});

test("GET /api/unknown still returns JSON 404 (not html)", async () => {
  const app = harness();
  const res = await app.fetch(new Request("http://localhost:7330/api/unknown"));
  expect(res.status).toBe(404);
  expect(res.headers.get("content-type") ?? "").toContain("json");
});

// ── WebSocket Origin guard (CSWSH) ────────────────────────────────────────────

test("WS /events with allowed Origin → not 403", async () => {
  const deps = makeDeps();
  const server = serve(deps, 0);
  try {
    const port = server.port;
    const res = await fetch(`http://localhost:${port}/events`, {
      headers: { Origin: `http://localhost:${port}` },
    });
    // The upgrade will fail (plain fetch, not a WS client) → 500, but NOT 403
    expect(res.status).not.toBe(403);
  } finally {
    server.stop();
  }
});

// ── /api/repos + /api/todo ────────────────────────────────────────────────────

test("GET /api/repos → 200 + { repos, recentWindowDays }", async () => {
  const app = harness();
  const res = await app.fetch(new Request("http://localhost:7330/api/repos"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(Array.isArray(body.repos)).toBe(true);
  expect(typeof body.recentWindowDays).toBe("number");
});

test("GET /api/repos prefers originSlug, falls back to slug, omits remoteSlug without a forge, and sends a fork's upstreamSlug", async () => {
  const noRemoteRoot = mkdtempSync(join(config.repoRoot, "shepherd-srv-no-remote-"));
  const slugOnlyRoot = mkdtempSync(join(config.repoRoot, "shepherd-srv-slug-only-"));
  const deps = makeDeps();
  const calls = new Map<string, number>();
  deps.resolveForge = (repoPath) => {
    calls.set(repoPath, (calls.get(repoPath) ?? 0) + 1);
    if (repoPath === tmpRoot) {
      return {
        slug: "upstream/project",
        originSlug: "fork-account/project",
        isFork: true,
      } as GitForge;
    }
    if (repoPath === slugOnlyRoot) return { slug: "account/ordinary-project" } as GitForge;
    return null;
  };

  try {
    const res = await makeApp(deps).fetch(new Request("http://localhost:7330/api/repos"));
    expect(res.status).toBe(200);
    const body = await res.json();
    const forkRepo = body.repos.find((repo: { path: string }) => repo.path === tmpRoot);
    const noRemoteRepo = body.repos.find((repo: { path: string }) => repo.path === noRemoteRoot);
    const slugOnlyRepo = body.repos.find((repo: { path: string }) => repo.path === slugOnlyRoot);

    expect(forkRepo).toMatchObject({
      path: tmpRoot,
      isFork: true,
      remoteSlug: "fork-account/project",
      upstreamSlug: "upstream/project",
    });
    expect(slugOnlyRepo).toMatchObject({
      path: slugOnlyRoot,
      remoteSlug: "account/ordinary-project",
    });
    expect(slugOnlyRepo).not.toHaveProperty("upstreamSlug");
    expect(noRemoteRepo).toBeDefined();
    expect(noRemoteRepo).not.toHaveProperty("remoteSlug");
    expect(noRemoteRepo).not.toHaveProperty("remoteHost");
    expect([...calls.values()].every((count) => count === 1)).toBe(true);
  } finally {
    rmSync(noRemoteRoot, { recursive: true, force: true });
    rmSync(slugOnlyRoot, { recursive: true, force: true });
  }
});

test("GET /api/repos reports each checkout's origin host, so one slug on github.com and an Enterprise host stays two repositories", async () => {
  const gheRoot = mkdtempSync(join(config.repoRoot, "shepherd-srv-ghe-"));
  const deps = makeDeps();
  deps.resolveForge = (repoPath) =>
    repoPath === tmpRoot
      ? ({ slug: "acme/app", originHost: "github.com" } as GitForge)
      : repoPath === gheRoot
        ? ({ slug: "acme/app", originHost: "ghe.example.com" } as GitForge)
        : null;
  try {
    const repos = await listedRepos(deps);
    expect(repos.find((r) => r.path === tmpRoot)).toMatchObject({
      remoteSlug: "acme/app",
      remoteHost: "github.com",
    });
    expect(repos.find((r) => r.path === gheRoot)).toMatchObject({
      remoteSlug: "acme/app",
      remoteHost: "ghe.example.com",
    });
  } finally {
    rmSync(gheRoot, { recursive: true, force: true });
  }
});

/** A git repo at `dir` whose `origin` is `url`. */
function gitRepoWithOrigin(dir: string, url: string): void {
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", url]);
}

const LIGHTWEIGHT = { slug: null, isLightweight: true } as unknown as GitForge;

async function listedRepos(deps: ReturnType<typeof makeDeps>, query = "") {
  const res = await makeApp(deps).fetch(new Request(`http://localhost:7330/api/repos${query}`));
  expect(res.status).toBe(200);
  return (await res.json()).repos as Record<string, unknown>[];
}

test("GET /api/repos names a lightweight checkout's project by its origin (originSlug), never remoteSlug", async () => {
  const lightRoot = mkdtempSync(join(config.repoRoot, "shepherd-srv-light-"));
  gitRepoWithOrigin(lightRoot, "https://github.com/acct/light.git");
  const deps = makeDeps();
  deps.resolveForge = (repoPath) =>
    repoPath === lightRoot
      ? LIGHTWEIGHT
      : repoPath === tmpRoot
        ? ({ slug: "account/ordinary-project" } as GitForge)
        : null;
  try {
    const repos = await listedRepos(deps);
    const light = repos.find((r) => r.path === lightRoot);
    expect(light).toMatchObject({ originSlug: "acct/light", remoteHost: "github.com" });
    expect(light).not.toHaveProperty("remoteSlug");
    const forgeRepo = repos.find((r) => r.path === tmpRoot);
    expect(forgeRepo).toMatchObject({ remoteSlug: "account/ordinary-project" });
    expect(forgeRepo).not.toHaveProperty("originSlug");
  } finally {
    rmSync(lightRoot, { recursive: true, force: true });
  }
});

test("GET /api/repos resolves a symlinked checkout inside the root by its canonical path", async () => {
  const realRoot = mkdtempSync(join(config.repoRoot, "shepherd-srv-real-"));
  const linkPath = `${realRoot}-link`;
  gitRepoWithOrigin(realRoot, "https://github.com/acct/linked.git");
  symlinkSync(realRoot, linkPath);
  const canonical = realpathSync(realRoot);
  const deps = makeDeps();
  // Repo mode lives under the canonical path: only that form reads as lightweight.
  deps.resolveForge = (repoPath) =>
    repoPath === canonical
      ? LIGHTWEIGHT
      : repoPath === linkPath
        ? ({ slug: "acct/linked" } as GitForge)
        : null;
  try {
    const repos = await listedRepos(deps);
    const link = repos.find((r) => r.path === linkPath);
    expect(link).toMatchObject({ realPath: canonical, originSlug: "acct/linked" });
    expect(link).not.toHaveProperty("remoteSlug");
  } finally {
    rmSync(linkPath, { force: true });
    rmSync(realRoot, { recursive: true, force: true });
  }
});

test("GET /api/repos gives a symlink escaping the root no project identity", async () => {
  const outside = mkdtempSync(join(tmpdir(), "shepherd-srv-outside-"));
  const linkPath = join(config.repoRoot, `shepherd-srv-escape-${Date.now()}`);
  gitRepoWithOrigin(outside, "https://github.com/acct/escaped.git");
  symlinkSync(outside, linkPath);
  const deps = makeDeps();
  const resolved: string[] = [];
  deps.resolveForge = (repoPath) => {
    resolved.push(repoPath);
    return { slug: "upstream/escaped", originSlug: "acct/escaped", isFork: true } as GitForge;
  };
  try {
    const repos = await listedRepos(deps);
    const escaped = repos.find((r) => r.path === linkPath);
    expect(escaped).toMatchObject({ isFork: false });
    expect(escaped).not.toHaveProperty("remoteSlug");
    expect(escaped).not.toHaveProperty("originSlug");
    expect(escaped).not.toHaveProperty("upstreamSlug");
    const outsideReal = realpathSync(outside);
    expect(resolved.filter((p) => p === linkPath || p === outsideReal)).toEqual([]);
  } finally {
    rmSync(linkPath, { force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("GET /api/repos?rescan=1 asks the resolver to re-probe a cached miss; a plain read does not", async () => {
  const deps = makeDeps();
  const opts: unknown[] = [];
  deps.resolveForge = (repoPath, o) => {
    if (repoPath === realpathSync(tmpRoot)) opts.push(o);
    return null;
  };
  await listedRepos(deps);
  await listedRepos(deps, "?rescan=1");
  expect(opts).toEqual([undefined, { retryMiss: true }]);
});

test("GET /api/branches?repo=<validRepo> → 200 with branches + current", async () => {
  const app = harness();
  const res = await app.fetch(
    new Request(`http://localhost:7330/api/branches?repo=${encodeURIComponent(validRepo)}`),
  );
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(Array.isArray(body.branches)).toBe(true);
  expect("current" in body).toBe(true);
});

test("POST /api/repos/init-empty-commit creates an initial commit", async () => {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: validRepo });
  const app = harness();
  const res = await app.fetch(
    new Request("http://localhost:7330/api/repos/init-empty-commit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo: validRepo, branch: "main" }),
    }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ branch: "main" });
  const sha = execFileSync("git", ["rev-parse", "--verify", "main^{commit}"], {
    cwd: validRepo,
  })
    .toString()
    .trim();
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
});

test("GET /api/branches?repo=/etc → 400", async () => {
  const app = harness();
  const res = await app.fetch(new Request("http://localhost:7330/api/branches?repo=/etc"));
  expect(res.status).toBe(400);
});

test("HEAD on a non-API route → 200, no body (not 404)", async () => {
  const app = harness();
  const res = await app.fetch(new Request("http://localhost:7330/", { method: "HEAD" }));
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("");
});

test("GET /api/todo?repo=/etc/passwd → 400", async () => {
  const app = harness();
  const res = await app.fetch(new Request("http://localhost:7330/api/todo?repo=/etc/passwd"));
  expect(res.status).toBe(400);
});

// ── /api/issues ───────────────────────────────────────────────────────────────

test("GET /api/issues?repo=<validRepo> → 200 with slug + issues array", async () => {
  const app = harness();
  const res = await app.fetch(
    new Request(`http://localhost:7330/api/issues?repo=${encodeURIComponent(validRepo)}`),
  );
  expect(res.status).toBe(200);
  const body = await res.json();
  expect("slug" in body).toBe(true);
  expect(Array.isArray(body.issues)).toBe(true);
});

test("GET /api/issues?repo=/etc → 400", async () => {
  const app = harness();
  const res = await app.fetch(new Request("http://localhost:7330/api/issues?repo=/etc"));
  expect(res.status).toBe(400);
});

test("PUT /api/todo with evil Origin → 403", async () => {
  const app = harness();
  const res = await app.fetch(
    new Request(`http://localhost:7330/api/todo?repo=${encodeURIComponent(validRepo)}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        Origin: "https://evil.com",
      },
      body: JSON.stringify({ content: "- [ ] test" }),
    }),
  );
  expect(res.status).toBe(403);
});

test("POST /api/uploads saves a staged attachment and returns its path", async () => {
  const app = harness();
  const fd = new FormData();
  fd.append("file", new File([new Uint8Array([1, 2, 3])], "s.pdf", { type: "application/pdf" }));
  const res = await app.fetch(
    new Request("http://localhost:7330/api/uploads", { method: "POST", body: fd }),
  );
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.path.startsWith(stagingDir(config.repoRoot) + "/")).toBe(true);
  expect(body.path.endsWith(".pdf")).toBe(true);
  expect(existsSync(body.path)).toBe(true);
  rmSync(body.path, { force: true });
});

// The single deliberately-large upload in the suite (~130 MiB buffer + Bun's server-side
// buffering, ~300 MB transient): a 200 through the REAL serve() is only possible if
// maxRequestBodySize is actually wired into Bun.serve — under Bun's 128 MiB default the
// transport rejects this body before the handler runs. Direct handleUpload() tests bypass
// transport entirely, so don't shrink this below 128 MiB or it proves nothing.
test("serve() accepts a >128 MiB screen-recording upload end-to-end", async () => {
  const server = serve(makeDeps(), 0);
  let stagedPath: string | null = null;
  try {
    const fd = new FormData();
    const bytes = 130 * 1024 * 1024;
    fd.append("file", new File([new Uint8Array(bytes).fill(65)], "rec.mp4", { type: "video/mp4" }));
    const res = await fetch(`http://localhost:${server.port}/api/uploads`, {
      method: "POST",
      body: fd,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    stagedPath = body.path;
    // Staging lives under config.repoRoot — OUTSIDE this suite's tmpRoot teardown — so the
    // prefix assertion proves the finally-cleanup below targets the staged fixture.
    expect(body.path.startsWith(stagingDir(config.repoRoot) + "/")).toBe(true);
    expect(body.path.endsWith(".mp4")).toBe(true);
    expect(Bun.file(body.path).size).toBe(bytes);
  } finally {
    if (stagedPath) rmSync(stagedPath, { force: true });
    server.stop();
  }
});

test("POST /api/uploads?session takes any file type for the in-session attach workflow", async () => {
  // Seeded through the store so the session gets a REAL worktree: makeDeps' fake worktree
  // creator hands out "/wt", and the upload now writes to disk instead of bailing on the type.
  const deps = makeDeps(["term_x"]);
  const app = makeApp(deps);
  const wt = join(tmpRoot, "wt-attach");
  mkdirSync(wt);
  const s = deps.store.create({
    name: "n",
    prompt: "p",
    repoPath: validRepo,
    baseBranch: "main",
    branch: "shepherd/n",
    worktreePath: wt,
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_x",
    claudeSessionId: "00000000-0000-0000-0000-000000000000",
    model: null,
  });
  const fd = new FormData();
  fd.append(
    "file",
    new File([new Uint8Array([1])], "logo.eps", { type: "application/postscript" }),
  );
  const res = await app.fetch(
    new Request(`http://localhost:7330/api/uploads?session=${s.id}`, { method: "POST", body: fd }),
  );
  expect(res.status).toBe(200);
  expect((await res.json()).path.endsWith(".eps")).toBe(true);
});

test("POST /api/sessions/:id/reply types into the agent and 404s unknown ids", async () => {
  const app = makeApp(makeDeps(["term_x"])); // created session's pane (term_x) reads as live
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();

  const ok = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "1" }),
    }),
  );
  expect(ok.status).toBe(200);

  const missing = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/does-not-exist/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "1" }),
    }),
  );
  expect(missing.status).toBe(404);

  const bad = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nope: true }),
    }),
  );
  expect(bad.status).toBe(400);

  const wrongType = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/reply`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "1",
    }),
  );
  expect(wrongType.status).toBe(415);
});

test("POST /api/sessions/:id/shelve persists, emits session:shelved, validates", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();
  expect(deps.store.get(created.id)?.shelved).toBe(false);

  const events: { event: string; data: unknown }[] = [];
  deps.events.subscribe((event, data) => events.push({ event, data }));
  const shelve = (id: string, body: unknown, ct = "application/json") =>
    app.fetch(
      new Request(`http://localhost:7330/api/sessions/${id}/shelve`, {
        method: "POST",
        headers: { "content-type": ct },
        body: JSON.stringify(body),
      }),
    );

  const ok = await shelve(created.id, { shelved: true });
  expect(ok.status).toBe(200);
  expect(deps.store.get(created.id)?.shelved).toBe(true);
  expect(events).toEqual([{ event: "session:shelved", data: { id: created.id, shelved: true } }]);

  expect((await shelve(created.id, { shelved: false })).status).toBe(200);
  expect(deps.store.get(created.id)?.shelved).toBe(false);

  expect((await shelve("does-not-exist", { shelved: true })).status).toBe(404);
  expect((await shelve(created.id, { shelved: "yes" })).status).toBe(400);
  expect((await shelve(created.id, { shelved: true }, "text/plain")).status).toBe(415);
});

test("POST /api/sessions/:id/ready toggles the flag, emits session:ready, validates", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();

  const events: { event: string; data: unknown }[] = [];
  deps.events.subscribe((event, data) => events.push({ event, data }));

  const ok = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/ready`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ready: true }),
    }),
  );
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true });
  expect(deps.store.get(created.id)?.readyToMerge).toBe(true);
  expect(events).toEqual([{ event: "session:ready", data: { id: created.id, ready: true } }]);

  const off = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/ready`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ready: false }),
    }),
  );
  expect(off.status).toBe(200);
  expect(deps.store.get(created.id)?.readyToMerge).toBe(false);

  const missing = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/does-not-exist/ready`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ready: true }),
    }),
  );
  expect(missing.status).toBe(404);

  const bad = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/ready`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ready: "yes" }),
    }),
  );
  expect(bad.status).toBe(400);

  const wrongType = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/ready`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "1",
    }),
  );
  expect(wrongType.status).toBe(415);
});

test("POST /api/sessions/:id/resume brings a finished session back + emits running", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();
  deps.store.update(created.id, { status: "done", lastState: "done" });

  const events: { event: string; data: unknown }[] = [];
  deps.events.subscribe((event, data) => events.push({ event, data }));

  const res = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${created.id}/resume`, { method: "POST" }),
  );
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.status).toBe("running");
  expect(events).toContainEqual({
    event: "session:status",
    data: { id: created.id, status: "running" },
  });
});

test("POST /api/sessions/:id/resume 409s when there's nothing to resume", async () => {
  const res = await harness().fetch(
    new Request("http://localhost:7330/api/sessions/nope/resume", { method: "POST" }),
  );
  expect(res.status).toBe(409);
});

// ── self-update routes ─────────────────────────────────────────────────────
function harnessWithUpdates(updates: AppDeps["updates"]) {
  return makeApp({ ...makeDeps(), updates });
}

test("GET /api/update with no updater returns a zeroed status", async () => {
  const res = await harness().fetch(new Request("http://localhost:7330/api/update"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.behind).toBe(0);
});

test("GET /api/update returns the updater's current status", async () => {
  const status = {
    behind: 2,
    current: "abc1234",
    latest: "def5678",
    commits: [{ sha: "def5678", subject: "feat: x" }],
    checkedAt: 1,
  };
  const app = harnessWithUpdates({ current: () => status, apply: () => ({ started: true }) });
  const res = await app.fetch(new Request("http://localhost:7330/api/update"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(status);
});

test("POST /api/update with no updater → 503", async () => {
  const res = await harness().fetch(
    new Request("http://localhost:7330/api/update", { method: "POST" }),
  );
  expect(res.status).toBe(503);
});

test("POST /api/update when up to date → 409", async () => {
  const app = harnessWithUpdates({
    current: () => ({ behind: 0, current: "a", latest: "a", commits: [], checkedAt: 1 }),
    apply: () => ({ started: true }),
  });
  const res = await app.fetch(new Request("http://localhost:7330/api/update", { method: "POST" }));
  expect(res.status).toBe(409);
});

test("POST /api/update when behind triggers apply → 202", async () => {
  let applied = 0;
  const app = harnessWithUpdates({
    current: () => ({ behind: 1, current: "a", latest: "b", commits: [], checkedAt: 1 }),
    apply: () => {
      applied++;
      return { started: true };
    },
  });
  const res = await app.fetch(new Request("http://localhost:7330/api/update", { method: "POST" }));
  expect(res.status).toBe(202);
  expect(applied).toBe(1);
});

test("POST /api/update that can't start → 409 carries the reason (not a bare code)", async () => {
  const app = harnessWithUpdates({
    current: () => ({ behind: 1, current: "a", latest: "b", commits: [], checkedAt: 1 }),
    apply: () => ({ started: false, error: "a deploy is already running" }),
  });
  const res = await app.fetch(new Request("http://localhost:7330/api/update", { method: "POST" }));
  expect(res.status).toBe(409);
  expect((await res.json()).error).toBe("a deploy is already running");
});

test("GET /api/update/log returns the deploy state", async () => {
  const app = harnessWithUpdates({
    current: () => ({ behind: 1, current: "a", latest: "b", commits: [], checkedAt: 1 }),
    apply: () => ({ started: true }),
    applyState: () => ({ phase: "failed", exitCode: 1, log: "build failed: tsc error" }),
  });
  const res = await app.fetch(new Request("http://localhost:7330/api/update/log"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    phase: "failed",
    exitCode: 1,
    log: "build failed: tsc error",
  });
});

// ── dirty-repo discard endpoints ───────────────────────────────────────────
const BEHIND = { behind: 1, current: "a", latest: "b", commits: [], checkedAt: 1 };
function dirtyFixture(sig: string | null) {
  return {
    dirty: true,
    dirtyFiles: [" M a.ts"],
    dirtyCount: 1,
    sig,
    pathspecAll: Buffer.from("a.ts\0"),
    pathspecWorktree: Buffer.from("a.ts\0"),
  };
}
function postUpdate(app: ReturnType<typeof makeApp>, body: unknown) {
  return app.fetch(
    new Request("http://localhost:7330/api/update", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

test("POST /api/update rejects a non-boolean discard / non-string sig with 400", async () => {
  const app = harnessWithUpdates({ current: () => BEHIND, apply: () => ({ started: true }) });
  expect((await postUpdate(app, { discard: "yes" })).status).toBe(400);
  expect((await postUpdate(app, { discard: true, sig: 1 })).status).toBe(400);
});

test("GET /api/update/dirty returns the fresh status with pathspec buffers stripped", async () => {
  const app = harnessWithUpdates({
    current: () => BEHIND,
    apply: () => ({ started: true }),
    dirtyStatus: async () => dirtyFixture("S"),
  });
  const res = await app.fetch(new Request("http://localhost:7330/api/update/dirty"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    dirty: true,
    dirtyFiles: [" M a.ts"],
    dirtyCount: 1,
    sig: "S",
  });
});

test("discard when no update available → 409 with NO dirty probe / apply", async () => {
  let probes = 0;
  let applies = 0;
  const app = harnessWithUpdates({
    current: () => ({ behind: 0, current: "a", latest: "a", commits: [], checkedAt: 1 }),
    apply: () => {
      applies++;
      return { started: true };
    },
    dirtyStatus: async () => {
      probes++;
      return dirtyFixture("S");
    },
  });
  const res = await postUpdate(app, { discard: true, sig: "S" });
  expect(res.status).toBe(409);
  expect(probes).toBe(0); // no-update guard ran BEFORE any probe
  expect(applies).toBe(0);
});

test("discard with a stale sig → 409 stale, apply not called", async () => {
  let applies = 0;
  const app = harnessWithUpdates({
    current: () => BEHIND,
    apply: () => {
      applies++;
      return { started: true };
    },
    dirtyStatus: async () => dirtyFixture("FRESH"),
  });
  const res = await postUpdate(app, { discard: true, sig: "STALE" });
  expect(res.status).toBe(409);
  expect((await res.json()).error).toBe("stale");
  expect(applies).toBe(0);
});

test("discard with sig:null (too large) → 409, apply not called", async () => {
  let applies = 0;
  const app = harnessWithUpdates({
    current: () => BEHIND,
    apply: () => {
      applies++;
      return { started: true };
    },
    dirtyStatus: async () => dirtyFixture(null),
  });
  expect((await postUpdate(app, { discard: true, sig: "S" })).status).toBe(409);
  expect(applies).toBe(0);
});

test("discard with a matching sig writes two 0600 pathspec files and launches", async () => {
  let seen: { dir?: string; all?: string; wt?: string; allBytes?: Buffer; mode?: number } = {};
  const app = harnessWithUpdates({
    current: () => BEHIND,
    apply: (opts?) => {
      // capture what the server wrote, while the temp files still exist
      seen = {
        dir: opts?.dir,
        all: opts?.pathspecAllFile,
        wt: opts?.pathspecWtFile,
        allBytes: opts?.pathspecAllFile ? readFileSync(opts.pathspecAllFile) : undefined,
        mode: opts?.pathspecAllFile ? statSync(opts.pathspecAllFile).mode & 0o777 : undefined,
      };
      return { started: true };
    },
    dirtyStatus: async () => dirtyFixture("S"),
  });
  const res = await postUpdate(app, { discard: true, sig: "S" });
  expect(res.status).toBe(202);
  expect(seen.dir).toBeTruthy();
  expect(seen.allBytes?.toString()).toBe("a.ts\0"); // byte-verbatim pathspec
  expect(seen.mode).toBe(0o600); // private perms
  // on success the server leaves the dir for update.sh's trap; clean it up here
  if (seen.dir) rmSync(seen.dir, { recursive: true, force: true });
});

test("discard cleans up the private dir when the launch fails", async () => {
  let capturedDir: string | undefined;
  const app = harnessWithUpdates({
    current: () => BEHIND,
    apply: (opts?) => {
      capturedDir = opts?.dir;
      return { started: false, error: "a deploy is already running" };
    },
    dirtyStatus: async () => dirtyFixture("S"),
  });
  const res = await postUpdate(app, { discard: true, sig: "S" });
  expect(res.status).toBe(409);
  expect(capturedDir).toBeTruthy();
  expect(existsSync(capturedDir!)).toBe(false); // dir removed, no orphaned pathspec
});

test("app-managed discard refusal still cleans the server's private pathspec dir", async () => {
  const dir = join(tmpRoot, "app-update");
  mkdirSync(dir);
  const updates = new UpdateService({ appUpdateDir: dir, wakeApp: () => {} });
  let capturedDir: string | undefined;
  const app = harnessWithUpdates({
    current: () => BEHIND,
    dirtyStatus: async () => dirtyFixture("S"),
    apply: (opts) => {
      capturedDir = opts?.dir;
      return updates.apply(opts);
    },
  });
  const res = await postUpdate(app, { discard: true, sig: "S" });
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("discarding local changes is not supported");
  expect(capturedDir).toBeTruthy();
  expect(existsSync(capturedDir!)).toBe(false);
  expect(existsSync(join(dir, "update-request"))).toBe(false);
});

test("GET /api/update/log with no updater → idle", async () => {
  const res = await harness().fetch(new Request("http://localhost:7330/api/update/log"));
  expect(res.status).toBe(200);
  expect((await res.json()).phase).toBe("idle");
});

// ── clear-all-merged endpoint ────────────────────────────────────────────────
// Build an app with a mutable stub prCache (the merged source of truth) + reaper.
// Rows get random ids, so we create them first, then seed each session's PR state.
function clearMergedHarness(reaperExtra?: { canDetectLeftovers?: any; health?: any }) {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const emitted: string[] = [];
  events.subscribe((event, data: any) => {
    if (event === "session:archived") emitted.push(data.id);
  });
  const detect = (sess: any): any[] => [
    { kind: "process", name: "vite", port: null, key: `process:${sess.name}` },
  ];
  const reaped: string[] = [];
  const service = new SessionService({
    store,
    namer: async () => "x",
    worktree: {
      create: () => ({}) as any,
      ensureBaseRef: async () => {},
      remove: () => {},
      branchExists: () => false,
    } as any,
    herdr: {
      start: async () => ({}) as any,
      listAsync: async () => [],
      stop: async () => {},
      send: () => {},
    } as any,
    reaper: {
      detect,
      reap: (ls: any[]) => {
        reaped.push(...ls.map((l) => l.key));

        return ls.length; // terminations performed; nothing is refused here
      },
      stopListenersOnPort: () => ({ signalled: 0, outcome: "ok" as const }),
      ...reaperExtra,
    },
    events,
  });
  const cache = new Map<string, any>();
  const dropped: string[] = [];
  const prCache = {
    snapshot: () => Object.fromEntries(cache),
    set: (id: string, g: any) => cache.set(id, g),
    drop: (id: string) => {
      dropped.push(id);
      cache.delete(id);
    },
  };
  const usageLimits = {
    limits: () => ({
      session5h: null,
      week: null,
      perModelWeek: [],
      credits: null,
      stale: true,
      calibratedAt: null,
      subscriptionOnly: false,
    }),
    projections: () => [],
  };
  const app = makeApp({ store, service, events, usageLimits, prCache } as any);
  const mk = (name: string, state: string) => {
    const s = store.create({
      name,
      prompt: "p",
      repoPath: "/r",
      baseBranch: "main",
      branch: `shepherd/${name}`,
      worktreePath: `/wt/${name}`,
      isolated: true,
      herdrSession: "default",
      herdrAgentId: `term_${name}`,
    });
    cache.set(s.id, { state });
    return s;
  };
  return { app, store, mk, emitted, reaped, dropped };
}

const clearMergedPost = (app: any, body: unknown) =>
  app.fetch(
    new Request("http://localhost:7330/api/sessions/clear-merged", {
      method: "POST",
      headers: { "content-type": "application/json", Origin: "http://localhost:7330" },
      body: JSON.stringify(body),
    }),
  );

test("GET /api/sessions/clear-merged lists only merged ids and totals their leftovers", async () => {
  const h = clearMergedHarness();
  const a = h.mk("a", "merged");
  const b = h.mk("b", "merged");
  h.mk("c", "open"); // not merged → excluded
  const res = await h.app.fetch(new Request("http://localhost:7330/api/sessions/clear-merged"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(new Set(body.ids)).toEqual(new Set([a.id, b.id]));
  expect(body.leftovers).toBe(2); // one detected leftover per merged session
  // …and per session, so the modal can total whichever subset it is about to clear
  expect(body.leftoversById).toEqual({ [a.id]: 1, [b.id]: 1 });
  expect(body.probesUnavailable).toBe(false); // a working reaper ⇒ the count means what it says
});

// The batch clear reaps every leftover it detects without asking, so a host that detects
// nothing clears the batch and leaks every dev server. The count must read as "unknown".
test("GET /api/sessions/clear-merged flags leftover probes that can't detect", async () => {
  const h = clearMergedHarness({
    canDetectLeftovers: () => false,
    health: () => ({ state: "fresh", driven: true }),
  });
  h.mk("a", "merged");
  const res = await h.app.fetch(new Request("http://localhost:7330/api/sessions/clear-merged"));
  const body = await res.json();
  expect(body.probesUnavailable).toBe(true);
});

test("POST /api/sessions/clear-merged archives only merged sessions, ignoring others", async () => {
  const h = clearMergedHarness();
  const a = h.mk("a", "merged");
  const b = h.mk("b", "merged");
  const c = h.mk("c", "open");
  // client over-sends: an open session + a bogus id. The server re-validates against
  // its own merged set, so only the truly-merged rows are cleared.
  const res = await clearMergedPost(h.app, { ids: [a.id, b.id, c.id, "bogus"] });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(new Set(body.cleared)).toEqual(new Set([a.id, b.id]));
  expect(body.leftovers).toBe(2);
  expect(h.store.get(a.id)?.status).toBe("archived");
  expect(h.store.get(b.id)?.status).toBe("archived");
  expect(h.store.get(a.id)?.archiveReason).toBe("merged");
  expect(h.store.get(b.id)?.archiveReason).toBe("merged");
  expect(h.store.get(c.id)?.status).not.toBe("archived"); // open PR left alone
  expect(new Set(h.emitted)).toEqual(new Set([a.id, b.id])); // session:archived per cleared
  expect(new Set(h.reaped)).toEqual(new Set(["process:a", "process:b"])); // leftovers killed
  expect(new Set(h.dropped)).toEqual(new Set([a.id, b.id])); // prCache dropped
});

test("POST /api/sessions/clear-merged with no ids falls back to the full merged set", async () => {
  const h = clearMergedHarness();
  const a = h.mk("a", "merged");
  h.mk("b", "open");
  const res = await clearMergedPost(h.app, {});
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ cleared: [a.id] });
});

test("POST /api/sessions/clear-merged with an explicit empty array clears nothing", async () => {
  const h = clearMergedHarness();
  h.mk("a", "merged");
  const res = await clearMergedPost(h.app, { ids: [] });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ cleared: [] }); // [] ≠ absent → no fallback
  expect(h.emitted).toEqual([]);
});

// Shelving promises the session stays until unshelved: bulk decommission leaves it out.
test("clear-merged skips shelved sessions in the preview, explicit ids and the fallback", async () => {
  const h = clearMergedHarness();
  const a = h.mk("a", "merged");
  const shelved = h.mk("s", "merged");
  h.store.setShelved(shelved.id, true);

  const preview = await (
    await h.app.fetch(new Request("http://localhost:7330/api/sessions/clear-merged"))
  ).json();
  expect(preview.ids).toEqual([a.id]);
  expect(preview.leftoversById).toEqual({ [a.id]: 1 });

  const explicit = await (await clearMergedPost(h.app, { ids: [shelved.id] })).json();
  expect(explicit.cleared).toEqual([]);
  expect(h.store.get(shelved.id)?.status).not.toBe("archived");

  const fallback = await (await clearMergedPost(h.app, {})).json();
  expect(fallback.cleared).toEqual([a.id]);
  expect(h.store.get(shelved.id)?.status).not.toBe("archived");
  expect(h.emitted).toEqual([a.id]);
});

test("DELETE /api/sessions/clear-merged → 405, never archives the literal segment", async () => {
  const h = clearMergedHarness();
  h.mk("a", "merged");
  const res = await h.app.fetch(
    new Request("http://localhost:7330/api/sessions/clear-merged", {
      method: "DELETE",
      headers: { Origin: "http://localhost:7330" },
    }),
  );
  expect(res.status).toBe(405); // doesn't fall through to handleSessionDelete
  expect(h.emitted).toEqual([]); // no spurious session:archived for "clear-merged"
});

// ── POST /api/repos ──────────────────────────────────────────────────────────

function postRepos(app: ReturnType<typeof makeApp>, body: unknown, headers?: HeadersInit) {
  return app.fetch(
    new Request("http://localhost:7330/api/repos", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

test("POST /api/repos missing Content-Type → 415", async () => {
  const app = harness();
  const res = await app.fetch(
    new Request("http://localhost:7330/api/repos", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ url: "https://github.com/owner/repo" }),
    }),
  );
  expect(res.status).toBe(415);
});

test("POST /api/repos bad url body → 400", async () => {
  const app = harness();
  const res = await postRepos(app, { url: "not-a-valid-url" });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toBe("clonerepo_failed_url");
});

// Note: validateCloneUrl intentionally blocks file:// URLs (only https:// and scp git@ allowed).
// The 201 happy path is fully covered by the cloneRepo unit test in repos.test.ts.
// Here we verify that an unreachable https URL correctly routes through the clone attempt
// and returns 422 (clone failed, not a validation error), confirming the POST branch wiring.
test("POST /api/repos unreachable https url → 422 (clone attempted, not a validation error)", async () => {
  const app = harness();
  const res = await postRepos(app, { url: "https://nonexistent.invalid/owner/my-test-repo" });
  // 400 would mean validation failed; 422 means validation passed but clone failed
  expect(res.status).toBe(422);
  const body = await res.json();
  expect(typeof body.error).toBe("string");
  expect(body.error).toMatch(/^clonerepo_/);
  // git's own stderr rides along for the dialog's "technical details".
  expect(body.detail).toMatch(/nonexistent\.invalid/);
});

test("POST /api/repos target already exists → 409", async () => {
  // Pre-create the target directory inside repoRoot so cloneRepo returns clonerepo_failed_exists
  // before attempting any network access. Uses a well-formed https URL that passes validateCloneUrl.
  const targetName = "my-repo-exists-test";
  mkdirSync(join(config.repoRoot, targetName), { recursive: true });
  try {
    const app = harness();
    // URL slug's last segment must match targetName; validateCloneUrl strips .git suffix
    const res = await postRepos(app, {
      url: `https://github.com/owner/${targetName}.git`,
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("clonerepo_failed_exists");
  } finally {
    rmSync(join(config.repoRoot, targetName), { recursive: true, force: true });
  }
});

test("POST /api/repos with foreign Origin → 403", async () => {
  const app = harness();
  const res = await postRepos(
    app,
    { url: "https://github.com/owner/repo" },
    { Origin: "https://evil.com" },
  );
  expect(res.status).toBe(403);
});

// ── autoMergeEnabled repo-config + per-session override ─────────────────────

function putRepoConfig(app: ReturnType<typeof makeApp>, repo: string, body: unknown) {
  return app.fetch(
    new Request(`http://localhost:7330/api/repo-config?repo=${encodeURIComponent(repo)}`, {
      method: "PUT",
      headers: { "content-type": "application/json", Origin: "http://localhost:7330" },
      body: JSON.stringify(body),
    }),
  );
}

function putSessionAutoMerge(app: ReturnType<typeof makeApp>, id: string, body: unknown) {
  return app.fetch(
    new Request(`http://localhost:7330/api/sessions/${id}/automerge`, {
      method: "PUT",
      headers: { "content-type": "application/json", Origin: "http://localhost:7330" },
      body: JSON.stringify(body),
    }),
  );
}

test("PUT /api/repo-config accepts autoMergeEnabled", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { autoMergeEnabled: true });
  expect(res.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).autoMergeEnabled).toBe(true);
});

test("PUT /api/repo-config rejects non-boolean autoMergeEnabled", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { autoMergeEnabled: "yes" });
  expect(res.status).toBe(400);
});

test("PUT /api/repo-config error message includes autoMergeEnabled in boolean fields list", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { autoMergeEnabled: 1 });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toContain("autoMergeEnabled");
});

test("PUT /api/repo-config empty body error message includes autoMergeEnabled", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, {});
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toContain("autoMergeEnabled");
});

// ── preWarmEpicLandingCi repo-config (#1664) ─────────────────────────────────

test("PUT /api/repo-config accepts preWarmEpicLandingCi true → 200 and GET reflects it", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { preWarmEpicLandingCi: true });
  expect(res.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).preWarmEpicLandingCi).toBe(true);
});

test("PUT /api/repo-config rejects non-boolean preWarmEpicLandingCi", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { preWarmEpicLandingCi: "yes" });
  expect(res.status).toBe(400);
});

// ── epicClaimAutoRelease repo-config (#4025) ────────────────────────────────

test("PUT /api/repo-config accepts epicClaimAutoRelease (default off) and persists it", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  expect(deps.store.getRepoConfig(validRepo).epicClaimAutoRelease).toBe(false);
  const res = await putRepoConfig(app, validRepo, { epicClaimAutoRelease: true });
  expect(res.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).epicClaimAutoRelease).toBe(true);
});

test("PUT /api/repo-config rejects non-boolean epicClaimAutoRelease", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { epicClaimAutoRelease: "yes" });
  expect(res.status).toBe(400);
});

// ── claudeShipStewardDefer repo-config (#4146) ──────────────────────────────

test("PUT /api/repo-config accepts claudeShipStewardDefer (default off) and persists it", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  expect(deps.store.getRepoConfig(validRepo).claudeShipStewardDefer).toBe(false);
  const res = await putRepoConfig(app, validRepo, { claudeShipStewardDefer: true });
  expect(res.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).claudeShipStewardDefer).toBe(true);
});

test("PUT /api/repo-config rejects non-boolean claudeShipStewardDefer", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { claudeShipStewardDefer: "yes" });
  expect(res.status).toBe(400);
});

// ── mergeWithoutCi repo-config (#3104) ──────────────────────────────────────

test("PUT /api/repo-config accepts mergeWithoutCi true → 200 and persists it", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  expect(deps.store.getRepoConfig(validRepo).mergeWithoutCi).toBe(false); // default off
  const res = await putRepoConfig(app, validRepo, { mergeWithoutCi: true });
  expect(res.status).toBe(200);
  expect((await res.json()).mergeWithoutCi).toBe(true);
  expect(deps.store.getRepoConfig(validRepo).mergeWithoutCi).toBe(true);
});

test("PUT /api/repo-config rejects non-boolean mergeWithoutCi", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { mergeWithoutCi: "yes" });
  expect(res.status).toBe(400);
});

// ── labelDrainAlongsideEpics repo-config (#4103) ────────────────────────────

test("PUT /api/repo-config accepts labelDrainAlongsideEpics true → 200 and persists it", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  expect(deps.store.getRepoConfig(validRepo).labelDrainAlongsideEpics).toBe(false); // default off
  const res = await putRepoConfig(app, validRepo, { labelDrainAlongsideEpics: true });
  expect(res.status).toBe(200);
  expect((await res.json()).labelDrainAlongsideEpics).toBe(true);
  expect(deps.store.getRepoConfig(validRepo).labelDrainAlongsideEpics).toBe(true);
});

test("PUT /api/repo-config rejects non-boolean labelDrainAlongsideEpics", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { labelDrainAlongsideEpics: "yes" });
  expect(res.status).toBe(400);
});

// ── claudeAiConnectorsEnabled repo-config ───────────────────────────────────

test("PUT /api/repo-config accepts claudeAiConnectorsEnabled true → 200 and persists it", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  expect(deps.store.getRepoConfig(validRepo).claudeAiConnectorsEnabled).toBe(false); // default off
  const res = await putRepoConfig(app, validRepo, { claudeAiConnectorsEnabled: true });
  expect(res.status).toBe(200);
  expect((await res.json()).claudeAiConnectorsEnabled).toBe(true);
  expect(deps.store.getRepoConfig(validRepo).claudeAiConnectorsEnabled).toBe(true);
});

test("PUT /api/repo-config kicks the connector restart sweep only when the switch flips", async () => {
  const deps = makeDeps();
  let sweeps = 0;
  deps.connectorRestart = {
    sweep: async () => void sweeps++,
    pending: () => ({ now: 2, later: 1 }),
  };
  const app = makeApp(deps);
  const flipped = await putRepoConfig(app, validRepo, { claudeAiConnectorsEnabled: true });
  expect(sweeps).toBe(1);
  // the UI's toast reads what is about to restart off the PUT that flipped the switch
  expect((await flipped.json()).connectorRestart).toEqual({ now: 2, later: 1 });
  const same = await putRepoConfig(app, validRepo, { claudeAiConnectorsEnabled: true }); // unchanged
  expect((await same.json()).connectorRestart).toBeUndefined();
  await putRepoConfig(app, validRepo, { criticEnabled: false }); // another field
  expect(sweeps).toBe(1);
  await putRepoConfig(app, validRepo, { claudeAiConnectorsEnabled: false });
  expect(sweeps).toBe(2);
});

test("PUT /api/repo-config rejects non-boolean claudeAiConnectorsEnabled", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { claudeAiConnectorsEnabled: "yes" });
  expect(res.status).toBe(400);
});

test("PUT /api/repo-config stores androidSdkEnabled and rejects a non-boolean", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { androidSdkEnabled: true });
  expect((await res.json()).androidSdkEnabled).toBe(true);
  expect(deps.store.getRepoConfig(validRepo).androidSdkEnabled).toBe(true);
  expect((await putRepoConfig(app, validRepo, { androidSdkEnabled: 1 })).status).toBe(400);
});

// ── epicStacksEnabled repo-config (#2069) ────────────────────────────────────
test("PUT /api/repo-config accepts epicStacksEnabled true → 200 and GET reflects it", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  expect(deps.store.getRepoConfig(validRepo).epicStacksEnabled).toBe(false);
  const res = await putRepoConfig(app, validRepo, { epicStacksEnabled: true });
  expect(res.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).epicStacksEnabled).toBe(true);
});

test("PUT /api/repo-config rejects non-boolean epicStacksEnabled", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { epicStacksEnabled: "yes" });
  expect(res.status).toBe(400);
  expect(deps.store.getRepoConfig(validRepo).epicStacksEnabled).toBe(false);
});

// ── sharedBrowserEnabled repo-config ─────────────────────────────────────────
test("PUT /api/repo-config accepts sharedBrowserEnabled true → 200 and GET reflects it", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  expect(deps.store.getRepoConfig(validRepo).sharedBrowserEnabled).toBe(false);
  const res = await putRepoConfig(app, validRepo, { sharedBrowserEnabled: true });
  expect(res.status).toBe(200);
  expect(((await res.json()) as { sharedBrowserEnabled: boolean }).sharedBrowserEnabled).toBe(true);
  expect(deps.store.getRepoConfig(validRepo).sharedBrowserEnabled).toBe(true);
});

test("PUT /api/repo-config normalizes browserAllowedHosts and rejects invalid hosts", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const ok = await putRepoConfig(app, validRepo, {
    browserAllowedHosts: [" Accounts.Example.com "],
  });
  expect(ok.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).browserAllowedHosts).toEqual(["accounts.example.com"]);
  for (const bad of [["localhost"], ["http://x.com"], "x.com", [1]]) {
    const res = await putRepoConfig(app, validRepo, { browserAllowedHosts: bad });
    expect(res.status).toBe(400);
  }
  expect(deps.store.getRepoConfig(validRepo).browserAllowedHosts).toEqual(["accounts.example.com"]);
});

test("PUT /api/repo-config rejects non-boolean sharedBrowserEnabled", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { sharedBrowserEnabled: "yes" });
  expect(res.status).toBe(400);
  expect(deps.store.getRepoConfig(validRepo).sharedBrowserEnabled).toBe(false);
});

// ── draftMode + signoffAuthority repo-config ─────────────────────────────────

test("PUT /api/repo-config accepts draftMode true", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { draftMode: true });
  expect(res.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).draftMode).toBe(true);
});

test("PUT /api/repo-config rejects non-boolean draftMode", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { draftMode: "yes" });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toContain("draftMode");
});

test("PUT /api/repo-config draftMode + autoMergeEnabled together → 400 mutual exclusivity", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { draftMode: true, autoMergeEnabled: true });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toContain("mutually exclusive");
});

test("PUT /api/repo-config enabling draftMode on an existing autoMerge repo → 400", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  // first enable autoMerge
  await putRepoConfig(app, validRepo, { autoMergeEnabled: true });
  // now try to enable draftMode — should be rejected
  const res = await putRepoConfig(app, validRepo, { draftMode: true });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toContain("mutually exclusive");
});

test("PUT /api/repo-config enabling autoMerge on an existing draftMode repo → 400", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  // first enable draftMode
  await putRepoConfig(app, validRepo, { draftMode: true });
  // now try to enable autoMerge — should be rejected
  const res = await putRepoConfig(app, validRepo, { autoMergeEnabled: true });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toContain("mutually exclusive");
});

test("PUT /api/repo-config accepts signoffAuthority valid values", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  for (const v of ["human", "critic", "either"] as const) {
    const res = await putRepoConfig(app, validRepo, { signoffAuthority: v });
    expect(res.status).toBe(200);
    expect(deps.store.getRepoConfig(validRepo).signoffAuthority).toBe(v);
  }
});

test("PUT /api/repo-config draftMode + critic authority while critic OFF → 400 (would deadlock)", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, {
    draftMode: true,
    signoffAuthority: "critic",
    criticEnabled: false,
  });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toContain("requires criticEnabled");
});

test("PUT /api/repo-config draftMode + either authority while critic OFF → 400", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, {
    draftMode: true,
    signoffAuthority: "either",
    criticEnabled: false,
  });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toContain("requires criticEnabled");
});

test("PUT /api/repo-config draftMode + human authority while critic OFF → 200 (human needs no critic)", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, {
    draftMode: true,
    signoffAuthority: "human",
    criticEnabled: false,
  });
  expect(res.status).toBe(200);
});

test("PUT /api/repo-config turning critic OFF on a draftMode+critic-authority repo → 400 (both orderings)", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  // critic on by default → draftMode + critic authority is fine
  await putRepoConfig(app, validRepo, { draftMode: true, signoffAuthority: "critic" });
  // now disabling the critic would strand the draft → rejected
  const res = await putRepoConfig(app, validRepo, { criticEnabled: false });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toContain("requires criticEnabled");
});

test("PUT /api/repo-config rejects unknown signoffAuthority", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { signoffAuthority: "nobody" });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toContain("signoffAuthority");
});

test("PUT /api/repo-config empty body error message includes draftMode and signoffAuthority", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, {});
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toContain("draftMode");
  expect(body.error).toContain("signoffAuthority");
});

// ── sandboxProfile repo-config ─────────────────────────────────────────────────

test("PUT /api/repo-config accepts sandboxProfile autonomous → 200 and GET reflects it", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { sandboxProfile: "autonomous" });
  expect(res.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).sandboxProfile).toBe("autonomous");
});

test("PUT /api/repo-config accepts sandboxProfile inherit → 200, persisted (#2100)", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  await putRepoConfig(app, validRepo, { sandboxProfile: "standard" });
  const res = await putRepoConfig(app, validRepo, { sandboxProfile: "inherit" });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { sandboxProfile: string; sandboxDefaultProfile: string };
  expect(body.sandboxProfile).toBe("inherit");
  expect(["trusted", "standard", "autonomous"]).toContain(body.sandboxDefaultProfile);
  expect(deps.store.getRepoConfig(validRepo).sandboxProfile).toBe("inherit");
});

test("PUT /api/repo-config rejects unknown sandboxProfile → 400 with error message", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { sandboxProfile: "bogus" });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toContain("sandboxProfile");
});

test("PUT /api/repo-config with only sandboxProfile is present → not empty-patch 400", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { sandboxProfile: "standard" });
  expect(res.status).toBe(200);
});

test("PUT /api/repo-config omitting sandboxProfile preserves existing value", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  // Set sandboxProfile to autonomous first
  await putRepoConfig(app, validRepo, { sandboxProfile: "autonomous" });
  expect(deps.store.getRepoConfig(validRepo).sandboxProfile).toBe("autonomous");
  // PUT without sandboxProfile — should preserve autonomous
  await putRepoConfig(app, validRepo, { criticEnabled: true });
  expect(deps.store.getRepoConfig(validRepo).sandboxProfile).toBe("autonomous");
});

// ── defaultExecutionEffort repo-config override (#3434) ────────────────────────

test("PUT /api/repo-config accepts defaultExecutionEffort and rejects junk", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  expect(deps.store.getRepoConfig(validRepo).defaultExecutionEffort).toBe("inherit");
  for (const v of ["medium", "default", "inherit"]) {
    expect((await putRepoConfig(app, validRepo, { defaultExecutionEffort: v })).status).toBe(200);
    expect(deps.store.getRepoConfig(validRepo).defaultExecutionEffort).toBe(v);
  }
  const bad = await putRepoConfig(app, validRepo, { defaultExecutionEffort: "auto" });
  expect(bad.status).toBe(400);
  expect((await bad.json()).error).toContain("defaultExecutionEffort");
});

// ── defaultModel repo-config override ──────────────────────────────────────────

test("PUT /api/repo-config accepts defaultModel override → 200 and GET reflects it", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  expect(deps.store.getRepoConfig(validRepo).defaultModel).toBe("inherit");
  const res = await putRepoConfig(app, validRepo, { defaultModel: "opus" });
  expect(res.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).defaultModel).toBe("opus");
});

test("PUT /api/repo-config defaultModel=Mythos: 422 without account access, saved with it", async () => {
  const deps = makeDeps();
  const refused = await putRepoConfig(
    makeApp({ ...deps, mythosAvailable: () => false }),
    validRepo,
    {
      defaultModel: "claude-mythos-5-1",
    },
  );
  expect(refused.status).toBe(422);
  expect((await refused.json()).code).toBe("model_unavailable");
  expect(deps.store.getRepoConfig(validRepo).defaultModel).toBe("inherit");

  const saved = await putRepoConfig(makeApp({ ...deps, mythosAvailable: () => true }), validRepo, {
    defaultModel: "claude-mythos-5-1",
  });
  expect(saved.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).defaultModel).toBe("claude-mythos-5-1");
});

test("PUT /api/repo-config rejects unknown defaultModel → 400 with error message", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, { defaultModel: "gpt4" });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toContain("defaultModel");
});

test("PUT /api/repo-config omitting defaultModel preserves existing override", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  await putRepoConfig(app, validRepo, { defaultModel: "haiku" });
  await putRepoConfig(app, validRepo, { criticEnabled: true });
  expect(deps.store.getRepoConfig(validRepo).defaultModel).toBe("haiku");
});

test("PUT /api/sessions/:id/automerge sets the override", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();
  const id = created.id;

  const res = await putSessionAutoMerge(app, id, { enabled: true });
  expect(res.status).toBe(200);
  expect(deps.store.get(id)!.autoMergeEnabled).toBe(true);

  const res2 = await putSessionAutoMerge(app, id, { enabled: null });
  expect(res2.status).toBe(200);
  expect(deps.store.get(id)!.autoMergeEnabled).toBeNull();
});

test("PUT /api/sessions/:id/automerge rejects non-boolean/non-null enabled", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();
  const res = await putSessionAutoMerge(app, created.id, { enabled: "yes" });
  expect(res.status).toBe(400);
});

test("PUT /api/sessions/:id/automerge 404s for unknown session", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putSessionAutoMerge(app, "does-not-exist", { enabled: true });
  expect(res.status).toBe(404);
});

test("GET /api/automerge returns empty array when dep absent", async () => {
  const res = await harness().fetch(new Request("http://localhost:7330/api/automerge"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual([]);
});

test("PUT /api/sessions/:id/automerge emits session:automerge with the new override", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const created = await (
    await postSessions(app, { repoPath: validRepo, baseBranch: "main", prompt: "go" })
  ).json();
  const id = created.id;

  const emitted: { event: string; data: unknown }[] = [];
  deps.events.subscribe((event, data) => emitted.push({ event, data }));

  const res = await putSessionAutoMerge(app, id, { enabled: true });
  expect(res.status).toBe(200);
  expect(emitted).toContainEqual({
    event: "session:automerge",
    data: { id, enabled: true },
  });
});

test("claimLinkedIssue stamps the active label on the linked issue", async () => {
  const calls: { number: number; label: string }[] = [];
  const forge = {
    addIssueLabel: async (number: number, label: string) => {
      calls.push({ number, label });
    },
  } as unknown as GitForge;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await claimLinkedIssue(forge, 42, { repoPath: "/r", via: "create", desig: "TASK-07" });
    expect(calls).toEqual([{ number: 42, label: ACTIVE_LABEL }]);
    // #4025: every claim stamp is traceable to its path and session.
    expect(warn).toHaveBeenCalledWith("[claim] claim /r#42 via=create desig=TASK-07");
  } finally {
    warn.mockRestore();
  }
});

const CLAIM_LOG = { repoPath: "/r", via: "create" };

test("claimLinkedIssue is a no-op without a forge", async () => {
  await expect(claimLinkedIssue(null, 42, CLAIM_LOG)).resolves.toBeUndefined();
});

test("claimLinkedIssue tolerates a forge lacking addIssueLabel", async () => {
  const forge = {} as unknown as GitForge;
  await expect(claimLinkedIssue(forge, 42, CLAIM_LOG)).resolves.toBeUndefined();
});

test("claimLinkedIssue swallows an addIssueLabel rejection", async () => {
  const forge = {
    addIssueLabel: async () => {
      throw new Error("label api boom");
    },
  } as unknown as GitForge;
  await expect(claimLinkedIssue(forge, 42, CLAIM_LOG)).resolves.toBeUndefined();
});

// ── GET /api/preview — serve status merge ─────────────────────────────────────

test("GET /api/preview merges serve status into preview snapshot", async () => {
  const deps = makeDeps() as AppDeps;
  deps.preview = {
    snapshot: () => ({
      s1: { previewPort: 8001 },
      s2: { previewPort: 8002 },
    }),
  };
  (deps as any).previewServe = {
    snapshot: () => ({ s1: "failed" }),
  };
  const app = makeApp(deps);
  const res = await app.fetch(new Request("http://localhost:7330/api/preview"));
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, { previewPort: number; serve?: string }>;
  expect(body.s1).toEqual({ previewPort: 8001, serve: "failed" });
  // s2 has no serve entry — field should be absent
  expect(body.s2).toEqual({ previewPort: 8002 });
  expect((body.s2 as any).serve).toBeUndefined();
});

test("GET /api/preview without previewServe dep returns unchanged snapshot (back-compat)", async () => {
  const deps = makeDeps() as AppDeps;
  deps.preview = {
    snapshot: () => ({
      s1: { previewPort: 8001 },
    }),
  };
  // previewServe intentionally absent
  const app = makeApp(deps);
  const res = await app.fetch(new Request("http://localhost:7330/api/preview"));
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, { previewPort: number; serve?: string }>;
  expect(body.s1).toEqual({ previewPort: 8001 });
  expect((body.s1 as any).serve).toBeUndefined();
});

// ── POST /api/sessions/:id/preview/stop ──────────────────────────────────────

// Build a harness that wires service-level reaper + preview deps so stopPreview
// returns controllable outcomes. devPortFor returns the configured port (or null),
// stopListenersOnPort returns the configured killed count.
function harnessWithPreviewStop({
  devPortFor,
  stopListenersOnPort,
  refresh,
}: {
  devPortFor: (id: string) => number | null;
  stopListenersOnPort: (
    worktreePath: string,
    port: number,
    signal: NodeJS.Signals,
  ) => { signalled: number; outcome: "ok" | "unsupported" | "refused" };
  /** Optional probe-snapshot refresh seam, so a test can prove the handler
   *  force-refreshes BEFORE it signals (#1922). */
  refresh?: (opts?: { force?: boolean }) => Promise<void>;
}) {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const service = new SessionService({
    store,
    namer: async () => "x",
    worktree: {
      create: () => ({ worktreePath: "/wt/x", branch: "shepherd/x", isolated: true }),
      ensureBaseRef: async () => {},
      branchExists: () => false,
      remove: () => {},
    } as any,
    herdr: {
      start: async () => ({}) as any,
      listAsync: async () => [],
      stop: async () => {},
      send: () => {},
    } as any,
    reaper: { detect: () => [], reap: () => 0, stopListenersOnPort, refresh },
    preview: { devPortFor },
  });
  const usageLimits = {
    limits: () => ({
      session5h: null,
      week: null,
      perModelWeek: [],
      credits: null,
      stale: true,
      calibratedAt: null,
      subscriptionOnly: false,
    }),
    projections: () => [],
  };
  const app = makeApp({
    store,
    service,
    events,
    usageLimits,
  });
  return { app, store };
}

const previewStop = (app: ReturnType<typeof makeApp>, id: string) =>
  app.fetch(
    new Request(`http://localhost:7330/api/sessions/${id}/preview/stop`, {
      method: "POST",
    }),
  );

test("POST /api/sessions/:id/preview/stop → 404 for unknown session id, without refreshing", async () => {
  let refreshes = 0;
  const { app } = harnessWithPreviewStop({
    devPortFor: () => null,
    stopListenersOnPort: () => ({ signalled: 0, outcome: "ok" }),
    refresh: async () => void refreshes++,
  });
  const res = await previewStop(app, "does-not-exist");
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: "not found" });
  // A stale client must not be able to make the server pay a full-host `lsof` scan
  // per bogus id — the id is rejected before the refresh.
  expect(refreshes).toBe(0);
});

test("POST /api/sessions/:id/preview/stop → 409 when no live preview bound", async () => {
  const { app, store } = harnessWithPreviewStop({
    devPortFor: () => null, // no preview bound
    stopListenersOnPort: () => ({ signalled: 0, outcome: "ok" }),
  });
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });
  const res = await previewStop(app, s.id);
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: "not_bound" });
});

test("POST /api/sessions/:id/preview/stop → 200 with killed count (happy path)", async () => {
  const signalCalls: { worktreePath: string; port: number; signal: NodeJS.Signals }[] = [];
  const { app, store } = harnessWithPreviewStop({
    devPortFor: () => 5173,
    stopListenersOnPort: (worktreePath, port, signal) => {
      signalCalls.push({ worktreePath, port, signal });
      return { signalled: 2, outcome: "ok" };
    },
  });
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });
  const res = await previewStop(app, s.id);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ killed: 2 });
  expect(signalCalls).toEqual([{ worktreePath: "/wt/x", port: 5173, signal: "SIGKILL" }]);
});

test("POST /api/sessions/:id/preview/stop → 200 {killed:0} is not an error", async () => {
  const { app, store } = harnessWithPreviewStop({
    devPortFor: () => 5173,
    stopListenersOnPort: () => ({ signalled: 0, outcome: "ok" }),
  });
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });
  const res = await previewStop(app, s.id);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ killed: 0 });
});

test("POST /api/sessions/:id/preview/stop → 409 refused (probe data could not authorize it)", async () => {
  const { app, store } = harnessWithPreviewStop({
    devPortFor: () => 5173,
    // Deliberately non-zero `signalled` alongside `refused`: the handler must relay the
    // refusal, not a kill count. Nothing was sent.
    stopListenersOnPort: () => ({ signalled: 4, outcome: "refused" }),
  });
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });
  const res = await previewStop(app, s.id);
  // NOT 200 {killed:0}: the UI renders that as "nothing was found to stop", which is
  // the opposite of the truth — the dev server is still running.
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: "refused" });
});

test("POST /api/sessions/:id/preview/stop → 409 unsupported on a host that cannot signal", async () => {
  const { app, store } = harnessWithPreviewStop({
    devPortFor: () => 5173,
    stopListenersOnPort: () => ({ signalled: 0, outcome: "unsupported" }),
  });
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });
  const res = await previewStop(app, s.id);
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: "unsupported" });
});

test("POST /api/sessions/:id/preview/stop: force-refreshes the probe snapshot BEFORE signalling", async () => {
  // Ordering is the assertion. On a snapshot backend the poller only refreshes while
  // sessions have worktrees, so without this an operator clicking Stop on an idle host
  // meets an out-of-window cell and is always refused.
  const order: string[] = [];
  const { app, store } = harnessWithPreviewStop({
    devPortFor: () => 5173,
    refresh: async (opts) => {
      order.push(`refresh:${opts?.force === true}`);
      await Promise.resolve(); // the handler must AWAIT it, not fire and forget
      order.push("refresh:done");
    },
    stopListenersOnPort: () => {
      order.push("stop");
      return { signalled: 1, outcome: "ok" };
    },
  });
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });
  const res = await previewStop(app, s.id);
  expect(res.status).toBe(200);
  expect(order).toEqual(["refresh:true", "refresh:done", "stop"]);
});

test("GET /api/sessions/:id/preview/stop (wrong method) → falls through router (non-200)", async () => {
  const { app, store } = harnessWithPreviewStop({
    devPortFor: () => 5173,
    stopListenersOnPort: () => ({ signalled: 0, outcome: "ok" }),
  });
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_z",
  });
  const res = await app.fetch(
    new Request(`http://localhost:7330/api/sessions/${s.id}/preview/stop`),
  );
  expect(res.status).not.toBe(200);
});

// ── GET /api/usage/history ─────────────────────────────────────────────────

test("GET /api/usage/history returns empty arrays when no history rows exist", async () => {
  const res = await harness().fetch(new Request("http://localhost:7330/api/usage/history"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.caps.session5h).toEqual([]);
  expect(body.caps.week).toEqual([]);
  expect(body.credit).toEqual([]);
  expect(typeof body.since).toBe("number");
});

test("GET /api/usage/history returns cap rows split by window in ASC scrapedAt order", async () => {
  const now = Date.now();
  const deps = makeDeps();

  // Insert two session5h rows at different times
  deps.store.putCap({
    window: "session5h",
    cap: 100,
    resetAt: now - 1000,
    pct: 10,
    scrapedAt: now - 200,
  });
  deps.store.putCap({
    window: "session5h",
    cap: 100,
    resetAt: now - 1000,
    pct: 20,
    scrapedAt: now - 100,
  });
  // Insert one week row
  deps.store.putCap({
    window: "week",
    cap: 1000,
    resetAt: now - 5000,
    pct: 30,
    scrapedAt: now - 150,
  });

  const res = await makeApp(deps).fetch(new Request("http://localhost:7330/api/usage/history"));
  expect(res.status).toBe(200);
  const body = await res.json();

  expect(body.caps.session5h).toHaveLength(2);
  expect(body.caps.session5h[0].pct).toBe(10);
  expect(body.caps.session5h[1].pct).toBe(20);
  expect(body.caps.session5h[0].window).toBe("session5h");

  expect(body.caps.week).toHaveLength(1);
  expect(body.caps.week[0].pct).toBe(30);
  expect(body.caps.week[0].window).toBe("week");

  expect(body.credit).toEqual([]);
});

test("GET /api/usage/history returns credit snapshots and since equals now - USAGE_HISTORY_RETENTION_MS", async () => {
  const now = Date.now();
  const deps = makeDeps();

  deps.store.putCreditSnapshot({
    spent: 5,
    cap: 50,
    currency: "€",
    pct: 10,
    resetAt: now - 3000,
    scrapedAt: now - 100,
  });

  const res = await makeApp(deps).fetch(new Request("http://localhost:7330/api/usage/history"));
  expect(res.status).toBe(200);
  const body = await res.json();

  expect(body.credit).toHaveLength(1);
  expect(body.credit[0]).toEqual({
    spent: 5,
    cap: 50,
    currency: "€",
    pct: 10,
    resetAt: now - 3000,
    scrapedAt: now - 100,
  });

  // since must be approximately now - USAGE_HISTORY_RETENTION_MS (within 1s)
  expect(Math.abs(body.since - (Date.now() - USAGE_HISTORY_RETENTION_MS))).toBeLessThan(1000);
});

test("GET /api/usage/history does not return rows older than retention window", async () => {
  const now = Date.now();
  const deps = makeDeps();

  const oldTs = now - USAGE_HISTORY_RETENTION_MS - 10000; // older than retention
  // Directly insert an old row via the store's internal db to bypass putCap which writes current time
  (deps.store as any).db.run(
    `INSERT INTO usage_caps_history (window, cap, resetAt, pct, scrapedAt) VALUES (?,?,?,?,?)`,
    ["session5h", 100, now - 5000, 99, oldTs],
  );
  // Also insert a recent row
  deps.store.putCap({
    window: "session5h",
    cap: 100,
    resetAt: now - 1000,
    pct: 50,
    scrapedAt: now - 50,
  });

  const res = await makeApp(deps).fetch(new Request("http://localhost:7330/api/usage/history"));
  expect(res.status).toBe(200);
  const body = await res.json();

  // Only the recent row should appear
  expect(body.caps.session5h).toHaveLength(1);
  expect(body.caps.session5h[0].pct).toBe(50);
});

test("Codex reset routes validate requests and persist automation without spending", async () => {
  const d = makeDeps();
  let spent = 0;
  d.codexReset = {
    redeemManual: async () => {
      spent++;
    },
    snapshot: () => ({ measurement: null, resetStatus: { state: "verifying" } }),
  } as any;
  const app = makeApp(d);
  const request = (path: string, method: string, body: unknown) =>
    app.fetch(
      new Request(`http://localhost:7330/api/usage/codex/${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  expect((await request("reset", "POST", { requestId: "bad" })).status).toBe(400);
  expect((await request("reset", "POST", { requestId: crypto.randomUUID() })).status).toBe(202);
  expect(spent).toBe(1);
  const prev = config.codexResetAutoEnabled;
  try {
    expect((await request("automation", "PUT", { enabled: true })).status).toBe(200);
    expect(d.store.getSetting("codexResetAutoEnabled")).toBe("true");
    expect(spent).toBe(1);
  } finally {
    config.codexResetAutoEnabled = prev;
  }
});

test("terminal owners follow successive takeovers, close and events reconnect", async () => {
  const deps = makeDeps();
  const session = deps.store.create({
    name: "owners",
    prompt: "go",
    repoPath: "/wt",
    baseBranch: "main",
    branch: null,
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_owner",
  });
  // Only the external terminal process is replaced; ownership and sockets are real.
  const openBridge = spyOn(PtyBridge.prototype, "open").mockImplementation(() => {});
  const server = serve({ ...deps, herdr: herdrWith("term_owner") }, 0);
  const sockets: WebSocket[] = [];
  const frames: { event: string; data: { owners: Record<string, unknown> } }[] = [];
  const connect = (path: string) => {
    const ws = new WebSocket(`ws://localhost:${server.port}${path}`);
    sockets.push(ws);
    ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)));
    return ws;
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10);
    expect(check()).toBe(true);
  };
  const latest = () => frames.filter((f) => f.event === "terminal:owners").at(-1)?.data.owners;
  try {
    const events = connect("/events");
    await until(() => latest() !== undefined);
    expect(latest()).toEqual({});
    const a = connect(`/pty/${session.id}?clientKind=browser&clientPlatform=windows`);
    await until(() => latest()?.[session.id] !== undefined);
    expect(latest()).toEqual({ [session.id]: { kind: "browser", platform: "windows" } });
    const b = connect(`/pty/${session.id}?clientKind=mac-app&clientPlatform=macos`);
    await until(() => a.readyState === WebSocket.CLOSED);
    expect(latest()).toEqual({ [session.id]: { kind: "mac-app", platform: "macos" } });
    const c = connect(`/pty/${session.id}?clientKind=pwa&clientPlatform=ios`);
    await until(() => b.readyState === WebSocket.CLOSED);
    expect(latest()).toEqual({ [session.id]: { kind: "pwa", platform: "ios" } });
    // A fresh event subscriber receives the current owner without taking the PTY.
    frames.length = 0;
    connect("/events");
    await until(() => latest() !== undefined);
    expect(latest()).toEqual({ [session.id]: { kind: "pwa", platform: "ios" } });
    frames.length = 0;
    events.send(JSON.stringify({ type: "presence", active: true }));
    await until(() => latest() !== undefined);
    expect(latest()).toEqual({ [session.id]: { kind: "pwa", platform: "ios" } });
    c.close();
    await until(() => Object.keys(latest() ?? { pending: true }).length === 0);
    // Older or unrecognized clients still take ownership, with safe fallback metadata.
    const legacy = connect(`/pty/${session.id}?clientKind=<script>&clientPlatform=futureOS`);
    await until(() => latest()?.[session.id] !== undefined);
    expect(latest()).toEqual({ [session.id]: { kind: "unknown", platform: "unknown" } });
    legacy.close();
  } finally {
    for (const ws of sockets) ws.close();
    server.stop(true);
    openBridge.mockRestore();
  }
});

test("a resuming pty attach yields to the current owner instead of taking over (#3035)", async () => {
  const deps = makeDeps();
  const session = deps.store.create({
    name: "resume",
    prompt: "go",
    repoPath: "/wt",
    baseBranch: "main",
    branch: null,
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_resume",
  });
  const openBridge = spyOn(PtyBridge.prototype, "open").mockImplementation(() => {});
  const server = serve({ ...deps, herdr: herdrWith("term_resume") }, 0);
  const sockets: WebSocket[] = [];
  const frames: { event: string; data: { owners: Record<string, unknown> } }[] = [];
  const connect = (path: string) => {
    const ws = new WebSocket(`ws://localhost:${server.port}${path}`);
    sockets.push(ws);
    ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)));
    return ws;
  };
  const closeCode = (ws: WebSocket) =>
    new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10);
    expect(check()).toBe(true);
  };
  const latest = () => frames.filter((f) => f.event === "terminal:owners").at(-1)?.data.owners;
  try {
    connect("/events");
    await until(() => latest() !== undefined);
    const phone = connect(`/pty/${session.id}?clientKind=pwa&clientPlatform=ios`);
    await until(() => latest()?.[session.id] !== undefined);
    // The paused desktop comes back while the phone owns the terminal: it is refused and parks.
    const desktop = connect(`/pty/${session.id}?clientKind=browser&clientPlatform=macos&resume=1`);
    expect(await closeCode(desktop)).toBe(PTY_SUPERSEDED_CODE);
    await Bun.sleep(50);
    expect(phone.readyState).toBe(WebSocket.OPEN);
    expect(latest()).toEqual({ [session.id]: { kind: "pwa", platform: "ios" } });
    // With nobody attached, the same resume attaches and owns the terminal.
    phone.close();
    await until(() => Object.keys(latest() ?? { pending: true }).length === 0);
    const again = connect(`/pty/${session.id}?clientKind=browser&clientPlatform=macos&resume=1`);
    await until(() => latest()?.[session.id] !== undefined);
    expect(latest()).toEqual({ [session.id]: { kind: "browser", platform: "macos" } });
    expect(again.readyState).toBe(WebSocket.OPEN);
  } finally {
    for (const ws of sockets) ws.close();
    server.stop(true);
    openBridge.mockRestore();
  }
});

test("the assistant's view follows its terminal owner and never reaches the terminal (#3161)", async () => {
  const deps = makeDeps();
  const registry = new AssistantViewRegistry();
  const base = {
    prompt: "",
    repoPath: "/wt",
    baseBranch: "main",
    branch: null,
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_view",
  };
  const assistant = deps.store.create({ ...base, name: "assistant", operatorAssistant: true });
  const openBridge = spyOn(PtyBridge.prototype, "open").mockImplementation(() => {});
  const written: string[] = [];
  const write = spyOn(PtyBridge.prototype, "write").mockImplementation((d: string) => {
    written.push(d);
  });
  const server = serve({ ...deps, herdr: herdrWith("term_view"), assistantView: registry }, 0);
  const sockets: WebSocket[] = [];
  const connect = async (id: string, client: string) => {
    const ws = new WebSocket(`ws://localhost:${server.port}/pty/${id}?${client}`);
    sockets.push(ws);
    await new Promise((resolve) => ws.addEventListener("open", resolve));
    return ws;
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10);
    expect(check()).toBe(true);
  };
  const report = (platform: "macos" | "ios") => ({
    v: 1 as const,
    client: { kind: "browser" as const, platform },
    repoFilter: ["/wt"],
    focus: { kind: "none" as const },
  });
  const viewFrame = (r: unknown) => `\x00view:${JSON.stringify(r)}\n`;
  try {
    const desk = await connect(assistant.id, "clientKind=browser&clientPlatform=macos");
    desk.send(viewFrame(report("macos")));
    desk.send("x");
    await until(() => written.includes("x"));
    expect(registry.get(assistant.id)).toEqual(report("macos"));
    // A malformed report forgets the view instead of keeping a stale one.
    desk.send("\x00view:{nope\n");
    await until(() => registry.get(assistant.id) === null);
    desk.send(viewFrame(report("macos")));
    await until(() => registry.get(assistant.id) !== null);

    // A takeover publishes the new owner's view — none until it reports, never the old one.
    const phone = await connect(assistant.id, "clientKind=pwa&clientPlatform=ios");
    await until(() => desk.readyState === WebSocket.CLOSED);
    expect(registry.get(assistant.id)).toBeNull();
    phone.send(viewFrame(report("ios")));
    await until(() => registry.get(assistant.id) !== null);
    expect(registry.get(assistant.id)).toEqual(report("ios"));

    // The owner leaving leaves no view behind.
    phone.close();
    await until(() => registry.get(assistant.id) === null);

    // Any other session's view frame is swallowed and never recorded.
    const task = deps.store.create({ ...base, name: "task" });
    const term = await connect(task.id, "clientKind=browser&clientPlatform=linux");
    term.send(viewFrame(report("macos")));
    term.send("y");
    await until(() => written.includes("y"));
    expect(registry.get(task.id)).toBeNull();
    expect(written.some((d) => d.includes("view:"))).toBe(false);
  } finally {
    for (const ws of sockets) ws.close();
    server.stop(true);
    openBridge.mockRestore();
    write.mockRestore();
  }
});

test("repo-config priorityLabels normalizes, preserves omitted fields, and clears", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, {
    priorityLabels: [" ci-gate-rot ", "ci-gate-rot", "Urgent"],
  });
  expect(res.status).toBe(200);
  expect((await res.json()).priorityLabels).toEqual(["ci-gate-rot", "Urgent"]);
  expect((await putRepoConfig(app, validRepo, { maxAuto: 3 })).status).toBe(200);
  const get = await app.fetch(
    new Request(`http://localhost:7330/api/repo-config?repo=${encodeURIComponent(validRepo)}`),
  );
  expect((await get.json()).priorityLabels).toEqual(["ci-gate-rot", "Urgent"]);
  expect(deps.store.getRepoConfig(validRepo).maxAuto).toBe(3);
  const cleared = await putRepoConfig(app, validRepo, { priorityLabels: [] });
  expect(cleared.status).toBe(200);
  expect((await cleared.json()).priorityLabels).toEqual([]);
  expect(deps.store.getRepoConfig(validRepo).priorityLabels).toEqual([]);
});

// #3446: the repo settings' extra-allowed-hosts list writes through this PUT and reads it back.
test("repo-config egressExtraHosts normalizes, survives other writes, clears, and rejects bad hosts", async () => {
  const deps = makeDeps();
  const app = makeApp(deps);
  const res = await putRepoConfig(app, validRepo, {
    egressExtraHosts: [" Registry.Example.com ", "10.0.0.1"],
  });
  expect(res.status).toBe(200);
  expect((await res.json()).egressExtraHosts).toEqual(["registry.example.com", "10.0.0.1"]);
  expect((await putRepoConfig(app, validRepo, { maxAuto: 3 })).status).toBe(200);
  const get = await app.fetch(
    new Request(`http://localhost:7330/api/repo-config?repo=${encodeURIComponent(validRepo)}`),
  );
  expect((await get.json()).egressExtraHosts).toEqual(["registry.example.com", "10.0.0.1"]);
  const bad = await putRepoConfig(app, validRepo, { egressExtraHosts: ["localhost"] });
  expect(bad.status).toBe(400);
  expect(deps.store.getRepoConfig(validRepo).egressExtraHosts).toEqual([
    "registry.example.com",
    "10.0.0.1",
  ]);
  const cleared = await putRepoConfig(app, validRepo, { egressExtraHosts: [] });
  expect(cleared.status).toBe(200);
  expect(deps.store.getRepoConfig(validRepo).egressExtraHosts).toEqual([]);
});

for (const invalid of [null, "ci-gate-rot", 42, {}, [""], ["  "], [1], ["ci-gate-rot", false]]) {
  test(`repo-config priorityLabels rejects ${JSON.stringify(invalid)} without mutation`, async () => {
    const deps = makeDeps();
    const cfg = deps.store.getRepoConfig(validRepo);
    deps.store.setRepoConfig(validRepo, { ...cfg, priorityLabels: ["existing"] });
    const app = makeApp(deps);
    const res = await putRepoConfig(app, validRepo, { priorityLabels: invalid, maxAuto: 7 });
    expect(res.status).toBe(400);
    expect(deps.store.getRepoConfig(validRepo)).toEqual({ ...cfg, priorityLabels: ["existing"] });
  });
}

test("Codex speed edits need a credential and never start or change a live process", async () => {
  const deps = makeDeps();
  const s = deps.store.create({
    name: "speed",
    prompt: "p",
    repoPath: "/repo",
    baseBranch: "main",
    branch: "speed",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "local",
    herdrAgentId: "live",
    agentProvider: "codex",
    codexSpeedLaunch: { applied: "fast", reason: null, startedAt: 1 },
  });
  const emitted: string[] = [];
  deps.events.subscribe((event) => emitted.push(event));
  const app = makeApp(deps);
  const putSpeed = (speed: string, token?: string) =>
    app.fetch(
      new Request(`http://localhost:7330/api/sessions/${s.id}/codex-speed`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ speed }),
      }),
    );
  const sandbox = spyOn(deps.service, "sessionCodexSpeedSandboxed").mockReturnValue(true);
  try {
    const options = await app.fetch(
      new Request(`http://localhost:7330/api/sessions/${s.id}/codex-speed`),
    );
    expect(await options.json()).toEqual({
      fastUnavailable: "sandboxed",
      standardAvailable: false,
    });
    for (const speed of ["fast", "standard"]) {
      const unavailable = await putSpeed(speed);
      expect(unavailable.status).toBe(409);
      expect(await unavailable.json()).toMatchObject({ code: "sandboxed" });
    }
    expect(deps.store.get(s.id)?.codexSpeed).toBe("codex");
  } finally {
    sandbox.mockRestore();
  }
  expect((await putSpeed("ultrafast")).status).toBe(400);
  expect((await putSpeed("fast")).status).toBe(409);
  expect((await putSpeed("standard")).status).toBe(200);
  expect(emitted).toContain("session:codex-speed");
  expect(emitted).not.toContain("session:status");
  expect(deps.store.get(s.id)).toMatchObject({
    codexSpeed: "standard",
    herdrAgentId: "live",
    codexSpeedLaunch: { applied: "fast" },
  });

  const oldToken = config.token;
  try {
    config.token = "codex-speed-test";
    expect((await putSpeed("codex")).status).toBe(401);
    expect((await putSpeed("codex", config.token)).status).toBe(200);
    expect(deps.store.get(s.id)?.codexSpeed).toBe("codex");
  } finally {
    config.token = oldToken;
  }

  deps.store.update(s.id, { agentProvider: "claude" });
  expect((await putSpeed("standard")).status).toBe(404);
});
