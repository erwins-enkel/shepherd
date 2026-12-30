import { describe, expect, test } from "bun:test";
import { buildIssueUrl, buildPrUrl, forgeFor } from "../../src/forge";
import { EntireForge, entireChecks, entireMergeState } from "../../src/forge/entire";
import { MergeConflictError } from "../../src/forge/local";
import {
  CRITIC_REVIEW_MARKER,
  EmptyDiffError,
  DraftsUnsupportedError,
  MergeNotReadyError,
  MergePendingError,
  StackedMergeRefusedError,
} from "../../src/forge/types";
import { isDefiniteConflict } from "../../src/pr-conflict";
import { FAKE_ACCOUNT, FAKE_SECRET, FakeEntire, HEAD, REPO_ID } from "./fake-entire";

const HOST = "test-region.entire.io";
const MAP = { [HOST]: { type: "entire" as const, token: FAKE_SECRET } };

describe("resolution", () => {
  test("a configured native repo resolves from both URL forms", () => {
    for (const url of [
      `entire://${HOST}/et/acme/web`,
      `https://${HOST}/et/acme/web`,
      `https://${HOST}/et/acme/web.git`,
    ]) {
      const forge = forgeFor(url, MAP)!;
      expect(forge).toBeInstanceOf(EntireForge);
      expect(forge.slug).toBe("et/acme/web");
      expect(buildPrUrl(forge, 3)).toBeNull();
      expect(buildIssueUrl(forge.webUrl, 3)).toBeNull();
    }
  });

  test("mirrors, unconfigured hosts and look-alikes do not resolve", () => {
    expect(forgeFor(`entire://${HOST}/gh/acme/web`, MAP)).toBeNull();
    expect(forgeFor(`entire://${HOST}/et/acme`, MAP)).toBeNull();
    expect(forgeFor(`entire://${HOST}/et/acme/web/x`, MAP)).toBeNull();
    expect(forgeFor(`entire://${HOST}/et/acme/web`, {})).toBeNull();
    expect(forgeFor(`https://${HOST}/et/acme/web`, { [HOST]: { token: "x" } })).toBeNull();
    const other = { "git.example.com": { type: "entire" as const, token: FAKE_SECRET } };
    expect(forgeFor("https://git.example.com/et/acme/web", other)).toBeNull();
  });
});

describe("mergeability", () => {
  const failed = [{ blocking: true, status: "failed" }];
  const idle = { gate_type: "findings", blocking: true, status: "pending", state: "not_run" };
  const rows: Array<[object | null, boolean | null, string]> = [
    [{ conflict_status: "conflicting", mergeable: false }, false, "dirty"],
    [{ conflict_status: "pending", mergeable: false }, null, "unknown"],
    [{ conflict_status: "unknown", mergeable: false }, null, "unknown"],
    [{ conflict_status: "later", mergeable: true }, null, "unknown"],
    [null, null, "unknown"],
    [{ conflict_status: "clean", mergeable: false, gates: failed, behind_by: 4 }, true, "blocked"],
    [
      {
        conflict_status: "clean",
        mergeable: false,
        gates: [{ blocking: true, status: "pending" }],
      },
      true,
      "blocked",
    ],
    [
      {
        conflict_status: "clean",
        mergeable: false,
        behind_by: 4,
        gates: [{ blocking: false, status: "failed" }],
      },
      true,
      "behind",
    ],
    [{ conflict_status: "clean", mergeable: false, behind_by: 0 }, true, "blocked"],
    [{ conflict_status: "clean", mergeable: false, gates: [idle] }, true, "clean"],
    [{ conflict_status: "clean", mergeable: false, gates: [idle], behind_by: 1 }, true, "behind"],
    [{ conflict_status: "clean", mergeable: false, gates: [idle, ...failed] }, true, "blocked"],
    [{ conflict_status: "clean", mergeable: true, behind_by: 4 }, true, "clean"],
  ];
  test.each(rows)("%j → %p / %s", (m, mergeable, mergeStateStatus) => {
    const state = entireMergeState(m as never);
    expect(state).toEqual({ mergeable, mergeStateStatus } as never);
    expect(isDefiniteConflict(state)).toBe(mergeStateStatus === "dirty");
  });
});

describe("checks", () => {
  const run = (status: string, conclusion: string | null) => ({ name: "ci", status, conclusion });
  const read = (availability: string, runs: unknown[] | null) =>
    entireChecks({ checks: { availability, runs } } as never).checks;

  test("only a complete, empty read means no checks", () => {
    expect(read("available", [])).toBe("none");
    expect(read("available", null)).toBe("none");
    expect(read("not_applicable", [])).toBe("none");
    for (const a of ["pending", "unavailable", "something"]) expect(read(a, [])).toBe("pending");
    expect(entireChecks(null).checks).toBe("pending");
  });

  test("runs roll up worst first", () => {
    const ok = run("completed", "success");
    expect(read("available", [ok, run("completed", "skipped")])).toBe("success");
    expect(read("available", [ok, run("queued", null)])).toBe("pending");
    expect(read("available", [ok, run("completed", "unheard_of")])).toBe("pending");
    for (const c of [
      "failure",
      "timed_out",
      "cancelled",
      "action_required",
      "startup_failure",
      "stale",
    ])
      expect(read("available", [ok, run("queued", null), run("completed", c)])).toBe("failure");
  });
});

describe("prStatus", () => {
  test("matches the branch exactly and prefers the open change", async () => {
    const fake = new FakeEntire();
    fake.addChange({ branch: "feat", status: "closed" });
    fake.addChange({ branch: "feat" });
    fake.addChange({ branch: "feat-2" });
    fake.addChange({ branch: "feat", status: "closed" });
    const status = await fake.forge().prStatus("feat");
    expect(status).toMatchObject({
      state: "open",
      number: 2,
      headSha: HEAD,
      baseRefName: "main",
      checks: "none",
      isDraft: false,
    });
    expect(status.criticBlock).toBeUndefined();
  });

  test("a merged change is found by the branch it had; no match is none", async () => {
    const fake = new FakeEntire();
    fake.addChange({ branch: null, original_branch: "gone", status: "merged" });
    expect((await fake.forge().prStatus("gone")).state).toBe("merged");
    expect((await fake.forge().prStatus("never")).state).toBe("none");
  });

  test("reads every page", async () => {
    const fake = new FakeEntire();
    fake.pageSize = 2;
    for (let i = 0; i < 4; i++) fake.addChange({ branch: `feat-x${i}` });
    fake.addChange({ branch: "feat" });
    expect((await fake.forge().prStatus("feat")).number).toBe(5);
  });

  test("failed and malformed reads throw instead of reading as no change", async () => {
    const fake = new FakeEntire();
    fake.override("GET", "/changes", { status: 500, body: { code: "boom", detail: "x" } });
    await expect(fake.forge().prStatus("feat")).rejects.toThrow("500 boom");
    fake.override("GET", "/changes", { body: {} });
    await expect(fake.forge().prStatus("feat")).rejects.toThrow("without changes");
    fake.addChange({ branch: "feat", status: "archived" });
    await expect(fake.forge().prStatus("feat")).rejects.toThrow("unknown status");
  });

  test("an unreadable findings list fails the status, not just the block", async () => {
    const fake = new FakeEntire();
    fake.addChange({ branch: "feat" });
    fake.override("GET", "/reviews/comments", { status: 503 });
    await expect(fake.forge().prStatus("feat")).rejects.toThrow("503");
  });
});

test("lists open changes and drafts; issues are empty with an unknown count", async () => {
  const fake = new FakeEntire();
  fake.addChange({ status: "merged" });
  fake.addChange({ base: "epic" });
  fake.addChange({ ready_for_review: false });
  const forge = fake.forge();
  const rows = await forge.listPullRequests();
  expect(rows.map((r) => [r.number, r.isDraft, r.nonDefaultBase])).toEqual([
    [3, true, undefined],
    [2, false, "epic"],
  ]);
  expect(await forge.listIssues()).toEqual([]);
  expect(await forge.listBacklogCounts()).toMatchObject({ openIssues: null, openPRs: 3 });
});

describe("openPr", () => {
  const input = { head: "feat", base: "main", title: "Add it", body: "Why" };

  test("creates a trail, then links the branch", async () => {
    const fake = new FakeEntire();
    const status = await fake.forge().openPr({ ...input, draft: true });
    expect(status).toMatchObject({ state: "open", number: 1, title: "Add it", isDraft: true });
    const post = fake.calls.filter(
      (c) => c.method === "POST" && c.url.pathname.includes("/trails"),
    );
    expect(post[0]!.body).toMatchObject({ title: "Add it", intent: "Why", repoIds: [REPO_ID] });
    expect(post[1]!.body).toMatchObject({
      repositoryId: REPO_ID,
      branchName: "feat",
      branchAction: "link",
      base: "main",
      readyForReview: false,
      autoMerge: false,
    });
  });

  test("without the approvals gate nothing is a draft, and asking for one is refused", async () => {
    const fake = new FakeEntire();
    fake.approvalsGate = false;
    await expect(fake.forge().openPr({ ...input, draft: true })).rejects.toBeInstanceOf(
      DraftsUnsupportedError,
    );
    expect(fake.changes[0]!.status).toBe("closed");
    expect((await fake.forge().openPr(input)).isDraft).toBe(false);
    await expect(fake.forge().convertToDraft(2)).rejects.toBeInstanceOf(DraftsUnsupportedError);
  });

  test("returns an open change instead of a second one", async () => {
    const fake = new FakeEntire();
    fake.addChange({ branch: "feat" });
    expect((await fake.forge().openPr(input)).number).toBe(1);
    expect(fake.trails.size).toBe(0);
  });

  test("nothing to merge is an EmptyDiffError", async () => {
    const fake = new FakeEntire();
    fake.files = [];
    await expect(fake.forge().openPr(input)).rejects.toBeInstanceOf(EmptyDiffError);
    expect(fake.trails.size).toBe(0);
  });

  test("a failed link closes the trail and reports the link's error", async () => {
    const fake = new FakeEntire();
    fake.override("POST", "/trail-1/changes", { status: 409, body: { code: "branch_linked" } });
    await expect(fake.forge().openPr(input)).rejects.toThrow("branch_linked");
    expect(fake.trails.get("trail-1")!.status).toBe("closed");
  });
});

describe("editPr", () => {
  const input = { head: "feat", base: "main", title: "Add it", body: "No tests" };
  async function opened(trail: { authorAccountId?: string } = {}) {
    const fake = new FakeEntire();
    const forge = fake.forge();
    await forge.openPr(input);
    Object.assign(fake.trails.get("trail-1")!, trail);
    return { fake, forge, change: fake.changes[0]!, trail: fake.trails.get("trail-1")! };
  }

  test("changes what is given and keeps the rest", async () => {
    const { forge, change, trail } = await opened();
    await forge.editPr(1, { body: "Now with tests" });
    expect(trail).toMatchObject({ title: "Add it", intent: "Now with tests" });
    expect(change.title).toBe("Add it");
    await forge.editPr(1, { title: "Add it, tested" });
    expect(trail).toMatchObject({ title: "Add it, tested", intent: "Now with tests" });
    expect(change.title).toBe("Add it, tested");
    await forge.editPr(1, { title: "Both", body: "At once" });
    expect(trail).toMatchObject({ title: "Both", intent: "At once" });
    expect(change.title).toBe("Both");
  });

  test("someone else's trail is never written; only the change's title can change", async () => {
    const { forge, change, trail } = await opened({ authorAccountId: "svc_someone" });
    await expect(forge.editPr(1, { title: "Mine", body: "Mine" })).rejects.toThrow("description");
    expect(change.title).toBe("Add it"); // refused before anything was written
    await forge.editPr(1, { title: "Mine" });
    expect(change.title).toBe("Mine");
    expect(trail).toMatchObject({ title: "Add it", intent: "No tests" });
  });

  test("a change without a known trail refuses a description", async () => {
    const fake = new FakeEntire();
    fake.addChange();
    await expect(fake.forge().editPr(1, { body: "x" })).rejects.toThrow("description");
    await fake.forge().editPr(1, { title: "New" });
    expect(fake.changes[0]!.title).toBe("New");
  });

  test("a trail edited in between is not overwritten", async () => {
    const { fake, forge, change, trail } = await opened();
    fake.override("GET", "/trails/trail-1", {
      body: { ...trail },
      headers: { etag: 'W/"older"' },
    });
    await expect(forge.editPr(1, { title: "Late", body: "Late" })).rejects.toThrow("412");
    expect(trail.intent).toBe("No tests");
    expect(change.title).toBe("Add it");
  });
});

describe("merge", () => {
  const opts = { method: "merge" as const, deleteBranch: true, expectedHeadSha: HEAD };

  test("binds to the gated head", async () => {
    const fake = new FakeEntire();
    fake.addChange();
    await expect(
      fake.forge().merge(1, { ...opts, expectedHeadSha: "d".repeat(40) }),
    ).rejects.toThrow("merge_head_mismatch");
    await fake.forge().merge(1, opts);
    expect(fake.changes[0]!.status).toBe("merged");
  });

  test("the first attempt evaluates an idle findings gate, the second merges", async () => {
    const fake = new FakeEntire();
    fake.addChange();
    fake.idleGate = true;
    expect((await fake.forge().prStatusByNumber(1)).mergeStateStatus).toBe("clean");
    await fake.forge().merge(1, opts);
    expect(fake.changes[0]!.status).toBe("merged");
  });

  test("refuses a change on top of another open one unless asked to", async () => {
    const fake = new FakeEntire();
    fake.addChange({ branch: "below" });
    fake.addChange({ branch: "top", base: "below" });
    await expect(fake.forge().merge(2, opts)).rejects.toBeInstanceOf(StackedMergeRefusedError);
    expect(fake.regionCalls().some((c) => c.endsWith("/merge"))).toBe(false);
    await fake.forge().merge(2, { ...opts, allowStacked: true });
    expect(fake.changes[1]!.status).toBe("merged");
  });

  test.each([
    ["merge_gates_failed", 422, MergeNotReadyError],
    ["merge_gates_pending", 422, MergeNotReadyError],
    ["behind", 422, MergeNotReadyError],
    ["merge_not_mergeable", 422, MergeNotReadyError],
    ["merge_pending", 409, MergePendingError],
    ["merge_in_progress", 409, MergePendingError],
    ["branch_conflict", 409, MergeConflictError],
  ])("%s maps to its error", async (code, status, type) => {
    const fake = new FakeEntire();
    fake.addChange();
    fake.override("POST", "/merge", { status, body: { code, detail: "x" } });
    await expect(fake.forge().merge(1, opts)).rejects.toBeInstanceOf(type);
  });

  test("an answer that does not confirm the merge is a failure", async () => {
    const fake = new FakeEntire();
    fake.addChange();
    fake.override("POST", "/merge", { body: {} });
    await expect(fake.forge().merge(1, opts)).rejects.toThrow("did not merge");
  });
});

describe("critic findings", () => {
  const body = `Broken.\n\n${CRITIC_REVIEW_MARKER}`;

  const opts = { method: "merge" as const, deleteBranch: true };
  const merges = (fake: FakeEntire) =>
    fake.regionCalls().filter((c) => c.endsWith("/merge")).length;
  /** A change whose blocking finding went stale by a push, which passes Entire's own gate. */
  async function pushedOver(fake = new FakeEntire()) {
    const change = fake.addChange({ branch: "feat" });
    const forge = fake.forge();
    await forge.postReview(1, { event: "REQUEST_CHANGES", body });
    fake.push(change, "e".repeat(40));
    return { fake, change, forge };
  }

  test("a blocking verdict blocks until resolved", async () => {
    const fake = new FakeEntire();
    fake.addChange({ branch: "feat" });
    const forge = fake.forge();
    await forge.postReview(1, { event: "REQUEST_CHANGES", body });
    const post = fake.calls.find((c) => c.url.pathname.endsWith("/reviews/review-1/comments"))!;
    expect(post.body.comments[0]).toMatchObject({
      severity: "high",
      location: { granularity: "whole_change" },
    });
    expect(await forge.prStatus("feat")).toMatchObject({
      criticBlock: true,
      mergeable: true,
      mergeStateStatus: "blocked",
    });
    await expect(forge.merge(1, opts)).rejects.toBeInstanceOf(MergeNotReadyError);
    expect(await forge.dismissCriticReviews(1, "fixed")).toBe(1);
    expect((await forge.prStatus("feat")).criticBlock).toBeUndefined();
    await forge.merge(1, opts);
  });

  test("a push that made the finding stale does not clear it for our merges", async () => {
    const { fake, change, forge } = await pushedOver();
    expect(await forge.prStatus("feat")).toMatchObject({
      criticBlock: true,
      mergeable: true,
      mergeStateStatus: "blocked",
    });
    await expect(forge.merge(1, opts)).rejects.toBeInstanceOf(MergeNotReadyError);
    expect(merges(fake)).toBe(0); // Entire would have merged it
    await forge.dismissCriticReviews(1, "fixed");
    expect((await forge.prStatus("feat")).mergeStateStatus).toBe("clean");
    await forge.merge(1, opts);
    expect(change.status).toBe("merged");
  });

  test.each(["findingsGate", "findingsBlocking"] as const)(
    "without %s the finding is only a note",
    async (gate) => {
      const fake = new FakeEntire();
      fake[gate] = false;
      const { change, forge } = await pushedOver(fake);
      expect(await forge.prStatus("feat")).toMatchObject({
        criticBlock: true,
        mergeStateStatus: "clean",
      });
      await forge.merge(1, opts);
      expect(change.status).toBe("merged");
    },
  );

  test("gates Entire doesn't report count as on", async () => {
    const { fake, change, forge } = await pushedOver();
    const mergeability = { ...change.mergeability, gates: null };
    fake.override("GET", "/changes/1", { body: { ...change, mergeability } });
    await expect(forge.merge(1, opts)).rejects.toBeInstanceOf(MergeNotReadyError);
    expect(merges(fake)).toBe(0);
  });

  test("a stale finding of someone else holds nothing; a conflict stays a conflict", async () => {
    const { fake, change, forge } = await pushedOver();
    change.mergeability!.conflict_status = "conflicting";
    expect((await forge.prStatus("feat")).mergeStateStatus).toBe("dirty");
    change.mergeability!.conflict_status = "clean";
    fake.findings.get(1)![0]!.actor_id = "svc_someone";
    await forge.merge(1, opts);
    expect(change.status).toBe("merged");
  });

  test("only our own marked findings count, on every page", async () => {
    const fake = new FakeEntire();
    fake.pageSize = 1;
    fake.addChange({ branch: "feat" });
    const base = { review_id: "review-1", status: "open", stale: false };
    fake.findings.set(1, [
      { ...base, id: "f1", actor_id: "svc_someone", body },
      { ...base, id: "f2", actor_id: FAKE_ACCOUNT, body: "no marker" },
      { ...base, id: "f3", actor_id: null, body },
    ]);
    expect((await fake.forge().prStatus("feat")).criticBlock).toBeUndefined();
    fake.findings.get(1)!.push({ ...base, id: "f4", actor_id: FAKE_ACCOUNT, body });
    expect((await fake.forge().prStatus("feat")).criticBlock).toBe(true);
    expect(await fake.forge().dismissCriticReviews(1, "fixed")).toBe(1);
    expect(fake.openFindings(1).map((f) => f.id)).toEqual(["f1", "f2", "f3"]);
  });

  test("a finding refused inside a 200 batch is an error", async () => {
    const fake = new FakeEntire();
    fake.addChange();
    fake.override("POST", "/reviews/review-1/comments", {
      body: { results: [{ status: "error", error: { message: "too long" } }] },
    });
    await expect(fake.forge().postReview(1, { event: "REQUEST_CHANGES", body })).rejects.toThrow(
      "too long",
    );
  });

  test("a comment verdict is a review summary without findings and blocks nothing", async () => {
    const fake = new FakeEntire();
    fake.addChange({ branch: "feat" });
    const { url } = await fake.forge().postReview(1, { event: "COMMENT", body });
    expect(url).toBe(fake.changes[0]!.url);
    expect(fake.summaries).toEqual([body]);
    expect(fake.openFindings(1)).toEqual([]);
    expect((await fake.forge().prStatus("feat")).criticBlock).toBeUndefined();
  });
});

test("a comment Entire refuses is an error, not a success", async () => {
  const fake = new FakeEntire();
  fake.addChange();
  await expect(fake.forge().comment(1, "hi")).rejects.toThrow("internal_error");
});

test("changed paths include a rename's old path; a cut-off list throws", async () => {
  const fake = new FakeEntire();
  fake.addChange();
  fake.files = [{ filename: "new.ts", previous_filename: "old.ts", status: "renamed" }];
  expect((await fake.forge().prChangedPaths(1)).sort()).toEqual(["new.ts", "old.ts"]);
  fake.truncated = true;
  await expect(fake.forge().prChangedPaths(1)).rejects.toThrow("cut off");
});

test("close, retarget and draft toggles patch the change", async () => {
  const fake = new FakeEntire();
  const change = fake.addChange();
  const forge = fake.forge();
  await forge.retargetPr(1, "epic");
  await forge.convertToDraft(1);
  expect(change).toMatchObject({ base: "epic", ready_for_review: false });
  await forge.markReady(1);
  await forge.closePr(1);
  expect(change).toMatchObject({ ready_for_review: true, status: "closed" });
});

test("ensureBranch cuts a missing branch, keeps a present one and survives a race", async () => {
  const fake = new FakeEntire();
  const forge = fake.forge();
  await forge.ensureBranch("epic/1", "main");
  expect(fake.branches.get("epic/1")).toBe(fake.branches.get("main")!);
  const before = fake.calls.length;
  await forge.ensureBranch("epic/1", "main");
  expect(fake.calls.slice(before).every((c) => c.method === "GET")).toBe(true);
  await expect(forge.ensureBranch("epic/2", "nope")).rejects.toThrow("not found");
  fake.override("POST", "/branches", { status: 409, body: { code: "other" } });
  await expect(forge.ensureBranch("epic/3", "main")).rejects.toThrow("409");
});
