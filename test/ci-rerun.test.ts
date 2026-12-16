import { expect, test } from "bun:test";
import { rerunFailedCi, type CiRerunForge } from "../src/ci-rerun";
import type { ForgeRun } from "../src/forge/types";

const HEAD = "abc123";
const BRANCH = "shepherd/x";
const PR = { headSha: HEAD, headBranch: BRANCH };

function run(o: Partial<ForgeRun> & { id: number }): ForgeRun {
  return {
    workflowName: `wf-${o.id}`,
    workflowFile: `.github/workflows/wf-${o.id}.yml`,
    event: "pull_request",
    status: "completed",
    conclusion: "failure",
    attempt: 1,
    headSha: HEAD,
    headBranch: BRANCH,
    createdAt: 1000,
    url: "",
    ...o,
  };
}

function fakeForge(runs: ForgeRun[], fail = new Set<number>()) {
  const calls: { id: number; failedOnly: boolean }[] = [];
  const shas: string[] = [];
  const forge: CiRerunForge = {
    headWorkflowRuns: async (sha) => {
      shas.push(sha);
      return runs;
    },
    rerunWorkflowRun: async (id, o) => {
      if (fail.has(id)) throw new Error(`boom ${id}`);
      calls.push({ id, failedOnly: o.failedOnly });
    },
  };
  return { forge, calls, shas };
}

test("re-runs failed and timed-out runs, failed jobs only", async () => {
  const f = fakeForge([run({ id: 1 }), run({ id: 2, conclusion: "timed_out", attempt: 2 })]);
  const r = await rerunFailedCi(f.forge, PR);
  expect(f.shas).toEqual([HEAD]);
  expect(f.calls).toEqual([
    { id: 1, failedOnly: true },
    { id: 2, failedOnly: true },
  ]);
  expect(r.rerun).toEqual([
    { runId: 1, workflow: "wf-1", attempt: 2 },
    { runId: 2, workflow: "wf-2", attempt: 3 },
  ]);
  expect(r.skipped).toEqual([]);
  expect(r.next).toContain("Re-run started");
});

test("ignores success, cancelled, startup_failure, other heads, other branches and non-PR events", async () => {
  const f = fakeForge([
    run({ id: 1, conclusion: "success" }),
    run({ id: 2, conclusion: "cancelled" }),
    run({ id: 3, conclusion: "startup_failure" }),
    run({ id: 4, headSha: "other" }),
    run({ id: 5, event: "workflow_dispatch" }),
    run({ id: 6, event: "schedule" }),
    run({ id: 7, event: "push", headBranch: "main" }),
    run({ id: 8, headBranch: undefined }),
  ]);
  const r = await rerunFailedCi(f.forge, PR);
  expect(f.calls).toEqual([]);
  expect(r).toMatchObject({ rerun: [], skipped: [] });
  expect(r.next).toContain("nothing to re-run");
});

test("caps at attempt 3", async () => {
  const f = fakeForge([run({ id: 1, attempt: 3 })]);
  const r = await rerunFailedCi(f.forge, PR);
  expect(f.calls).toEqual([]);
  expect(r.skipped).toEqual([{ runId: 1, workflow: "wf-1", reason: "attempt-cap" }]);
  expect(r.next).toContain("already re-run twice");
});

test("skips in-progress runs", async () => {
  const f = fakeForge([run({ id: 1, status: "in_progress", conclusion: null })]);
  const r = await rerunFailedCi(f.forge, PR);
  expect(f.calls).toEqual([]);
  expect(r.skipped).toEqual([{ runId: 1, workflow: "wf-1", reason: "running" }]);
  expect(r.next).toContain("still in progress");
});

test("one failing re-run does not stop the others", async () => {
  const f = fakeForge([run({ id: 1 }), run({ id: 2 })], new Set([1]));
  const r = await rerunFailedCi(f.forge, PR);
  expect(f.calls).toEqual([{ id: 2, failedOnly: true }]);
  expect(r.skipped).toEqual([{ runId: 1, workflow: "wf-1", reason: "error", detail: "boom 1" }]);
  expect(r.rerun.map((x) => x.runId)).toEqual([2]);
});

test("only the newest run per workflow counts", async () => {
  const f = fakeForge([
    run({ id: 1, workflowFile: "ci.yml", createdAt: 1 }),
    run({ id: 2, workflowFile: "ci.yml", createdAt: 2, conclusion: "success" }),
  ]);
  const r = await rerunFailedCi(f.forge, PR);
  expect(f.calls).toEqual([]);
  expect(r.rerun).toEqual([]);
});

test("a workflow on both push and pull_request re-runs both failed runs", async () => {
  const f = fakeForge([
    run({ id: 1, workflowFile: "ci.yml", event: "push", createdAt: 1 }),
    run({ id: 2, workflowFile: "ci.yml", event: "pull_request", createdAt: 2 }),
  ]);
  const r = await rerunFailedCi(f.forge, PR);
  expect(f.calls.map((c) => c.id)).toEqual([1, 2]);
  expect(r.rerun.map((x) => x.runId)).toEqual([1, 2]);
});
