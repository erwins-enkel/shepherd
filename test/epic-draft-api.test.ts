import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeApp, slowRequestTimeoutSec, type AppDeps } from "../src/server";
import { MERGE_ASYNC_MAX_WAIT_MS } from "../src/forge/github";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import { config } from "../src/config";
import type { GitForge } from "../src/forge/types";

let tmpRoot: string;
let repoDir: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-epic-draft-api-"));
  repoDir = join(tmpRoot, "repo");
  mkdirSync(repoDir);
});
afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }));

function fakeForge(opts: { failCreate?: boolean; failAfter?: number } = {}) {
  let next = 100;
  const created: number[] = [];
  const subIssues = new Map<number, number[]>();
  const blockedBy = new Map<number, number[]>();
  const forge = {
    kind: "github",
    async createIssue({ title }: { title: string; body: string }) {
      if (opts.failCreate || (opts.failAfter != null && created.length >= opts.failAfter))
        throw new Error("boom");
      const number = next++;
      created.push(number);
      return { number, url: `https://example.test/issues/${number}`, title };
    },
    async listSubIssues(parent: number) {
      return (subIssues.get(parent) ?? []).map((n) => ({ number: n }));
    },
    async listBlockedBy(n: number) {
      return blockedBy.get(n) ?? [];
    },
    async addSubIssue(parent: number, child: number) {
      subIssues.set(parent, [...(subIssues.get(parent) ?? []), child]);
    },
    async addBlockedBy(n: number, blocker: number) {
      blockedBy.set(n, [...(blockedBy.get(n) ?? []), blocker]);
    },
  };
  return { forge: forge as unknown as GitForge, created, subIssues, blockedBy };
}

function harness(forge: GitForge | null) {
  const store = new SessionStore(":memory:");
  const emitted: { event: string; data: unknown }[] = [];
  const hub = new EventHub();
  hub.subscribe((event, data) => emitted.push({ event, data }));
  const setRuns: unknown[] = [];
  const drain = {
    async buildEpic(repoPath: string, run: any) {
      setRuns.push(run);
      return { repoPath, parentIssueNumber: run.parentIssueNumber, children: [], run } as any;
    },
    tick: async () => {},
  };
  const deps: AppDeps = {
    store,
    service: { reply: () => true } as any,
    events: hub,
    resolveForge: () => forge,
    drain: drain as any,
  } as any;
  return { app: makeApp(deps), store, emitted };
}

function makeSession(store: SessionStore) {
  return store.create({
    name: "epic-session",
    prompt: "author epic",
    repoPath: repoDir,
    baseBranch: "main",
    branch: "shepherd/epic-session",
    worktreePath: repoDir,
    isolated: false,
    herdrSession: "sess-x",
    herdrAgentId: "agent-x",
    claudeSessionId: "claude-x",
    model: null,
    epicAuthoring: true,
  });
}

const draftBody = {
  parent: { title: "Ship widget", body: "end to end", acceptanceCriteria: ["works"], nonGoals: [] },
  children: [
    { key: "c1", title: "API", body: "endpoint", acceptanceCriteria: ["200"], blockedBy: [] },
    { key: "c2", title: "UI", body: "view", acceptanceCriteria: [], blockedBy: ["c1"] },
  ],
};

async function putDraft(app: ReturnType<typeof makeApp>, id: string, body: unknown = draftBody) {
  return app.fetch(
    new Request(`http://x/api/sessions/${id}/epic-draft`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}
const getDraft = async (app: ReturnType<typeof makeApp>, id: string) =>
  (await (await app.fetch(new Request(`http://x/api/sessions/${id}/epic-draft`))).json()) as {
    revision: number;
  };
const approveAt = (app: ReturnType<typeof makeApp>, id: string, revision: number) =>
  app.fetch(
    new Request(`http://x/api/sessions/${id}/epic-draft/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision }),
    }),
  );
/** The operator flow: GET the draft (what the modal shows), approve the revision it showed. */
const approve = async (app: ReturnType<typeof makeApp>, id: string) =>
  approveAt(app, id, (await getDraft(app, id)).revision);

test("PUT rejects a malformed draft (missing children)", async () => {
  const { app, store } = harness(fakeForge().forge);
  const s = makeSession(store);
  const res = await putDraft(app, s.id, {
    parent: { title: "x", body: "", acceptanceCriteria: [], nonGoals: [] },
  });
  expect(res.status).toBe(400);
});

test("PUT rejects a dependency cycle (semantic)", async () => {
  const { app, store } = harness(fakeForge().forge);
  const s = makeSession(store);
  const res = await putDraft(app, s.id, {
    parent: draftBody.parent,
    children: [
      { key: "c1", title: "A", body: "", acceptanceCriteria: [], blockedBy: ["c2"] },
      { key: "c2", title: "B", body: "", acceptanceCriteria: [], blockedBy: ["c1"] },
    ],
  });
  expect(res.status).toBe(400);
});

test("PUT rejects a version number in acceptance criteria (#3111)", async () => {
  const { app, store } = harness(fakeForge().forge);
  const s = makeSession(store);
  const res = await putDraft(app, s.id, {
    parent: draftBody.parent,
    children: [
      {
        key: "c1",
        title: "Scaffold",
        body: "",
        acceptanceCriteria: ["Uses SvelteKit 2"],
        blockedBy: [],
      },
    ],
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("CLAUDE.md");
});

test("PUT stores a valid draft and emits session:epic-draft", async () => {
  const { app, store, emitted } = harness(fakeForge().forge);
  const s = makeSession(store);
  const res = await putDraft(app, s.id);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.status).toBe("draft");
  expect(body.children).toHaveLength(2);
  expect(emitted.some((e) => e.event === "session:epic-draft")).toBe(true);
  expect(store.getEpicDraft(s.id)?.parent.title).toBe("Ship widget");
});

test("PUT keeps a child's touches and omits an empty list (#3423)", async () => {
  const { app, store } = harness(fakeForge().forge);
  const s = makeSession(store);
  const res = await putDraft(app, s.id, {
    parent: draftBody.parent,
    children: [
      { key: "c1", title: "A", touches: ["ui/messages/*.json"] },
      { key: "c2", title: "B", touches: [] },
    ],
  });
  expect(res.status).toBe(200);
  const [first, second] = store.getEpicDraft(s.id)!.children;
  expect(first?.touches).toEqual(["ui/messages/*.json"]);
  expect(second && "touches" in second).toBe(false);
});

test("PUT rejects a non-string or oversized touches entry (#3423)", async () => {
  const { app, store } = harness(fakeForge().forge);
  const s = makeSession(store);
  for (const touches of [[1], ["x".repeat(201)], "ui"]) {
    const res = await putDraft(app, s.id, {
      parent: draftBody.parent,
      children: [{ key: "c1", title: "A", touches }],
    });
    expect(res.status).toBe(400);
  }
});

test("approve materializes children+parent, wires links, registers the run, emits epic:update", async () => {
  const fk = fakeForge();
  const { app, store, emitted } = harness(fk.forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  const res = await approve(app, s.id);
  expect(res.status).toBe(200);
  const body = await res.json();
  // children (100,101) created before parent (102)
  expect(fk.created).toEqual([100, 101, 102]);
  expect(body.parentNumber).toBe(102);
  expect(body.childNumbers).toEqual({ c1: 100, c2: 101 });
  expect(fk.subIssues.get(102)?.sort()).toEqual([100, 101]);
  expect(fk.blockedBy.get(101)).toEqual([100]);
  // epic run registered + epic:update emitted (recognition)
  expect(store.getEpicRun(repoDir)?.parentIssueNumber).toBe(102);
  expect(emitted.some((e) => e.event === "epic:update")).toBe(true);
  // draft is now approved
  expect(store.getEpicDraft(s.id)?.status).toBe("approved");
});

test("approve in a P4 bootstrap repo advances it to the exit check (#3112)", async () => {
  const { app, store, emitted } = harness(fakeForge().forge);
  store.setRepoBootstrap(repoDir, { state: "active", phase: 4 });
  const s = makeSession(store);
  await putDraft(app, s.id);
  expect((await approve(app, s.id)).status).toBe(200);
  expect(store.getRepoBootstrap(repoDir)).toMatchObject({ state: "active", phase: 5 });
  expect(emitted).toContainEqual({ event: "repo-bootstrap:update", data: { repoPath: repoDir } });
});

test("approve leaves a bootstrap repo before P4 (and a non-bootstrap repo) alone (#3112)", async () => {
  const { app, store, emitted } = harness(fakeForge().forge);
  store.setRepoBootstrap(repoDir, { state: "active", phase: 3 });
  const s = makeSession(store);
  await putDraft(app, s.id);
  expect((await approve(app, s.id)).status).toBe(200);
  expect(store.getRepoBootstrap(repoDir).phase).toBe(3);
  expect(emitted.some((e) => e.event === "repo-bootstrap:update")).toBe(false);
});

test("approve keeps a leading epic running instead of registering over it", async () => {
  const fk = fakeForge();
  const { app, store, emitted } = harness(fk.forge);
  store.setEpicRun({ repoPath: repoDir, parentIssueNumber: 7, mode: "auto", status: "running" });
  const s = makeSession(store);
  await putDraft(app, s.id);
  const res = await approve(app, s.id);
  expect(res.status).toBe(200);
  expect((await res.json()).parentNumber).toBe(102);
  expect(store.getEpicRun(repoDir)).toMatchObject({ parentIssueNumber: 7, status: "running" });
  // still recognized: the new epic is assembled and emitted from its default (idle) run
  const update = emitted.find((e) => e.event === "epic:update");
  expect(update?.data).toMatchObject({ run: { parentIssueNumber: 102, status: "idle" } });
});

test("approve is idempotent — a repeat returns the stored result, no new issues", async () => {
  const fk = fakeForge();
  const { app, store } = harness(fk.forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  await approve(app, s.id);
  const before = [...fk.created];
  const res = await approve(app, s.id);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.parentNumber).toBe(102);
  expect(fk.created).toEqual(before); // no additional createIssue calls
});

test("approve 409s when a materialize is already in progress", async () => {
  const { app, store } = harness(fakeForge().forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  // Simulate an in-flight materialize by winning the CAS out-of-band.
  expect(store.beginEpicDraftMaterialize(s.id, 1)).toBe(true);
  const res = await approve(app, s.id);
  expect(res.status).toBe(409);
});

test("approve 400s when the forge cannot create issues", async () => {
  const bare = { kind: "local" } as unknown as GitForge;
  const { app, store } = harness(bare);
  const s = makeSession(store);
  await putDraft(app, s.id);
  const res = await approve(app, s.id);
  expect(res.status).toBe(400);
});

test("a failed materialize reverts the draft to 'draft' so a retry can resume", async () => {
  const { app, store } = harness(fakeForge({ failCreate: true }).forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  const res = await approve(app, s.id);
  expect(res.status).toBe(500);
  expect(store.getEpicDraft(s.id)?.status).toBe("draft"); // reverted, not stuck at materializing
});

const approveWith = (app: ReturnType<typeof makeApp>, id: string, body: string) =>
  app.fetch(
    new Request(`http://x/api/sessions/${id}/epic-draft/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
  );

test("approve with {landing:'incremental'} persists it on the registered run (#3191)", async () => {
  const { app, store } = harness(fakeForge().forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  const res = await approveWith(app, s.id, JSON.stringify({ revision: 1, landing: "incremental" }));
  expect(res.status).toBe(200);
  expect(store.getEpicRun(repoDir)).toMatchObject({
    parentIssueNumber: 102,
    status: "idle",
    landing: "incremental",
  });
});

test("approve with {landing:'incremental'} behind a leader persists it as settings (#3191)", async () => {
  const { app, store } = harness(fakeForge().forge);
  store.setEpicRun({ repoPath: repoDir, parentIssueNumber: 7, mode: "auto", status: "running" });
  const s = makeSession(store);
  await putDraft(app, s.id);
  const res = await approveWith(app, s.id, JSON.stringify({ revision: 1, landing: "incremental" }));
  expect(res.status).toBe(200);
  expect(store.getEpicRun(repoDir)).toMatchObject({ parentIssueNumber: 7, status: "running" });
  expect(store.getEpicSettings(repoDir, 102)).toMatchObject({ landing: "incremental" });
});

test("approve with no landing keeps the default landing (#3191)", async () => {
  const { app, store } = harness(fakeForge().forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  expect((await approve(app, s.id)).status).toBe(200);
  const run = store.getEpicRun(repoDir);
  expect(run?.parentIssueNumber).toBe(102);
  expect(run?.landing ?? "integration").toBe("integration");
});

// ── #3324: approve is bound to the reviewed draft revision ─────────────────────────────────────

test("PUT bumps the revision and GET returns it", async () => {
  const { app, store } = harness(fakeForge().forge);
  const s = makeSession(store);
  expect(((await (await putDraft(app, s.id)).json()) as { revision: number }).revision).toBe(1);
  await putDraft(app, s.id);
  expect((await getDraft(app, s.id)).revision).toBe(2);
});

test("approve without a revision 400s and creates nothing", async () => {
  const fk = fakeForge();
  const { app, store } = harness(fk.forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  const bare = new Request(`http://x/api/sessions/${s.id}/epic-draft/approve`, { method: "POST" });
  expect((await app.fetch(bare)).status).toBe(400);
  for (const body of [
    "",
    "{}",
    JSON.stringify({ revision: "1" }),
    JSON.stringify({ revision: 1.5 }),
  ])
    expect((await approveWith(app, s.id, body)).status).toBe(400);
  expect(fk.created).toEqual([]);
  expect(store.getEpicDraft(s.id)?.status).toBe("draft");
});

test("a draft swapped after review 409s draft-changed and creates nothing", async () => {
  const fk = fakeForge();
  const { app, store } = harness(fk.forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  const reviewed = (await getDraft(app, s.id)).revision;
  const swapped = { ...draftBody, children: [{ ...draftBody.children[0]!, body: "SWAPPED" }] };
  expect((await putDraft(app, s.id, swapped)).status).toBe(200); // the agent swaps it
  const res = await approveAt(app, s.id, reviewed);
  expect(res.status).toBe(409);
  expect(((await res.json()) as { reason: string }).reason).toBe("draft-changed");
  expect(fk.created).toEqual([]);
  expect(store.getEpicDraft(s.id)?.status).toBe("draft");
});

test("after a partial materialize the agent cannot rewrite the draft; the retry resumes", async () => {
  const fk = fakeForge({ failAfter: 1 });
  const { app, store } = harness(fk.forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  const reviewed = (await getDraft(app, s.id)).revision;
  expect((await approveAt(app, s.id, reviewed)).status).toBe(500);
  const partial = store.getEpicDraft(s.id)!;
  expect(partial.status).toBe("draft");
  expect(partial.materializedChildren).toEqual({ c1: 100 });

  const swapped = { ...draftBody, children: [{ ...draftBody.children[0]!, body: "SWAPPED" }] };
  expect((await putDraft(app, s.id, swapped)).status).toBe(409);
  const after = store.getEpicDraft(s.id)!;
  expect(after.materializedChildren).toEqual({ c1: 100 });
  expect(after.revision).toBe(reviewed);
  expect(after.children[0]?.body).toBe("endpoint");
});

test("a retry is bound to the reviewed revision too", async () => {
  const { app, store } = harness(fakeForge({ failCreate: true }).forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  expect((await approveAt(app, s.id, 1)).status).toBe(500); // nothing created → still editable
  await putDraft(app, s.id); // revision 2
  expect((await approveAt(app, s.id, 1)).status).toBe(409);
});

test("approve 400s on an invalid landing before materializing anything (#3191)", async () => {
  const fk = fakeForge();
  const { app, store } = harness(fk.forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  for (const body of [JSON.stringify({ landing: "bogus" }), "[]", "not json"]) {
    expect((await approveWith(app, s.id, body)).status).toBe(400);
  }
  expect(fk.created).toEqual([]);
  expect(store.getEpicDraft(s.id)?.status).toBe("draft");
});

// The approve request itself outruns Bun's 10s default idle timeout (~25 sequential GitHub calls for
// a 12-child epic), so `serve()` lifts it per-request. Guard the route matching: a rename here would
// silently sever the socket mid-materialize again, and the operator would see a bogus failure for an
// approve that actually succeeded.
test("slowRequestTimeoutSec budgets the known-slow routes and leaves others on the default", () => {
  const sec = (method: string, path: string) =>
    slowRequestTimeoutSec(new Request(`http://x${path}`, { method }), new URL(`http://x${path}`));

  expect(sec("POST", "/api/sessions/abc-123/epic-draft/approve")).toBe(255); // Bun's ceiling
  expect(sec("POST", "/api/usage/refresh")).toBe(60); // pre-existing budget, unchanged
  // #2773: the requirements helper answers within its own 30 s deadline.
  expect(sec("POST", "/api/requirements/derive")).toBe(60);
  // #4836: a batch is created item by item.
  expect(sec("POST", "/api/up-next/start")).toBe(255);
  expect(sec("GET", "/api/up-next/start")).toBeNull();
  // #2775: a redirect starts the task like a create does, after a clone if need be.
  expect(sec("POST", "/api/remote-dispatches/d-1/redirect")).toBe(255);
  // #3165: answer-ask types the keys, then waits up to 10 s for the verifying PostToolUse.
  expect(sec("POST", "/api/sessions/abc-123/answer-ask")).toBe(60);
  expect(sec("POST", "/api/sessions/abc-123/answer-prompt")).toBe(60);

  // Screen-recording-sized uploads from phones can stall past 10s (network switch,
  // backgrounded app) — both upload routes get the 120s idle budget.
  expect(sec("POST", "/api/uploads")).toBe(120);
  expect(sec("POST", "/api/sessions/abc-123/scratchpad/upload")).toBe(120);

  // #2059: both merge routes can land a STACKED PR via GitHub's async merge API, which polls
  // in-request. On the 10s default Bun severs the socket mid-merge and the PRs panel renders
  // "merge failed" for a merge that is in flight — or already landed. The budget is derived from
  // MERGE_ASYNC_MAX_WAIT_MS, so assert the coupling rather than a literal that could drift.
  const mergeBudget = Math.ceil(MERGE_ASYNC_MAX_WAIT_MS / 1000) + 60;
  expect(sec("POST", "/api/prs/merge")).toBe(mergeBudget);
  expect(sec("POST", "/api/sessions/abc-123/git/merge")).toBe(mergeBudget);
  expect(mergeBudget).toBeGreaterThan(MERGE_ASYNC_MAX_WAIT_MS / 1000); // must outlast the poll

  // Everything else keeps the 10s default — including the draft's other verbs and near-miss paths.
  expect(sec("GET", "/api/sessions/abc-123/epic-draft/approve")).toBeNull();
  expect(sec("GET", "/api/uploads")).toBeNull();
  expect(sec("POST", "/api/sessions/abc-123/scratchpad/upload/extra")).toBeNull();
  expect(sec("POST", "/api/sessions/abc-123/epic-draft")).toBeNull();
  expect(sec("POST", "/api/sessions/abc-123/epic-draft/approve/extra")).toBeNull();
  // #2763: a create — above all one sent to a connected machine — waits for a whole spawn, and
  // (#2766) first for its attachments' upload to that machine.
  expect(sec("POST", "/api/sessions")).toBe(255);
  expect(sec("GET", "/api/sessions")).toBeNull();
  // Restore (fetch, checkout, boot) and the owed-steps hand-off (two input-box waits plus a resume):
  // a cut there reads as a failure for work that goes on.
  expect(sec("POST", "/api/sessions/abc-123/restore")).toBe(255);
  expect(sec("POST", "/api/manual-steps/abc-123/handoff")).toBe(255);
  // A reply may resume a stopped session first.
  expect(sec("POST", "/api/sessions/abc-123/reply")).toBe(255);
  // #4787: these boot or tear down an agent, and go on when the socket is cut.
  for (const action of ["relaunch", "replace", "resume"])
    expect(sec("POST", `/api/sessions/abc-123/${action}`)).toBe(255);
  expect(sec("DELETE", "/api/sessions/abc-123")).toBe(255);
  expect(sec("POST", "/api/sessions/clear-merged")).toBe(255);
  expect(sec("GET", "/api/sessions/clear-merged")).toBeNull();
  expect(sec("DELETE", "/api/sessions/abc-123/amendments/a1")).toBeNull();
  expect(sec("POST", "/api/sessions/abc-123/rename")).toBeNull();
  expect(sec("POST", "/api/manual-steps/abc-123/dismiss")).toBeNull();
  expect(sec("GET", "/api/manual-steps/abc-123/prompt")).toBeNull();
  expect(sec("GET", "/api/prs/merge")).toBeNull();
  expect(sec("POST", "/api/sessions/abc-123/merge")).toBeNull(); // the real path carries /git/
});

// ── live materialize progress ──────────────────────────────────────────────────────────────────

type DraftEvent = { status: string; progress?: { done: number; total: number; phase: string } };
const draftEvents = (emitted: { event: string; data: unknown }[]) =>
  emitted.filter((e) => e.event === "session:epic-draft").map((e) => e.data as DraftEvent);

test("approve streams progress: materializing 0/N first, one event per step, terminal has none", async () => {
  const { app, store, emitted } = harness(fakeForge().forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  emitted.length = 0;
  expect((await approve(app, s.id)).status).toBe(200);
  const events = draftEvents(emitted);
  // 2 children + parent + (2 sub-issues + 1 dependent child) = 6 steps
  expect(events[0]).toMatchObject({ status: "materializing", progress: { done: 0, total: 6 } });
  const live = events.filter((e) => e.progress);
  expect(live.map((e) => e.progress!.done)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(events.at(-1)?.status).toBe("approved");
  expect(events.at(-1)?.progress).toBeUndefined();
  expect(((await getDraft(app, s.id)) as unknown as DraftEvent).progress).toBeUndefined();
});

test("a failed materialize emits the reverted draft without progress", async () => {
  const { app, store, emitted } = harness(fakeForge({ failAfter: 1 }).forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  emitted.length = 0;
  expect((await approve(app, s.id)).status).toBe(500);
  const events = draftEvents(emitted);
  expect(events.some((e) => e.progress?.done === 1)).toBe(true);
  expect(events.at(-1)).toMatchObject({ status: "draft" });
  expect(events.at(-1)?.progress).toBeUndefined();
});

test("GET mid-materialize returns the live progress", async () => {
  const fk = fakeForge();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const create = fk.forge.createIssue!.bind(fk.forge);
  fk.forge.createIssue = async (input) => {
    if (fk.created.length === 1) await gate; // park on the 2nd child
    return create(input);
  };
  const { app, store } = harness(fk.forge);
  const s = makeSession(store);
  await putDraft(app, s.id);
  const pending = approve(app, s.id);
  while (fk.created.length < 1) await Bun.sleep(1);
  expect(await getDraft(app, s.id)).toMatchObject({
    status: "materializing",
    progress: { done: 1, total: 6, phase: "issues" },
  });
  release();
  expect((await pending).status).toBe(200);
});
