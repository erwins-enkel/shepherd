import { describe, expect, test } from "bun:test";
import { cancelsOlderPrRun } from "../src/readiness-supersede";

const JOB = { steps: [{ uses: "actions/checkout@v7" }, { run: "bun test" }] };
const wf = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ on: { pull_request: null }, jobs: { test: JOB }, ...over });
const withConcurrency = (group: string, cancel?: unknown) =>
  cancelsOlderPrRun(wf({ concurrency: { group, "cancel-in-progress": cancel } }));

const REF = "${{ github.workflow }}-${{ github.ref }}";

test("no concurrency, or the shorthand that only queues → false", () => {
  expect(cancelsOlderPrRun(wf())).toBe(false);
  expect(cancelsOlderPrRun(wf({ concurrency: REF }))).toBe(false);
});

test.each([
  [true, true],
  ["${{ true }}", true],
  ["${{ github.event_name == 'pull_request' }}", true],
  ["${{ github.ref != 'refs/heads/main' }}", true],
  ["${{ github.ref_name != 'main' }}", true],
  ["${{ !(github.event_name == 'push') }}", true],
  ["${{ github.head_ref != '' }}", true],
  ["${{ github.event_name == 'pull_request' && github.ref != 'refs/heads/main' }}", true],
  [undefined, false],
  [false, false],
  ["${{ false }}", false],
  ["${{ github.event_name == 'push' }}", false],
  ["${{ github.event_name != 'pull_request' }}", false],
  ["${{ github.ref == 'refs/heads/main' }}", false],
  // Not judged: never a failure.
  ["${{ startsWith(github.ref, 'refs/pull/') }}", null],
  ["${{ inputs.cancel }}", null],
  ["${{ vars.CANCEL == 'yes' }}", null],
  ["${{ github.base_ref == 'main' }}", null],
  ["${{ github.run_attempt < 2 }}", null],
  ["${{ (github.ref }}", null],
  ["${{ github.ref github.sha }}", null],
  ["${{ }}", null],
  ["prefix ${{ true }}", null],
])("cancel-in-progress %p → %p", (cancel, expected) => {
  expect(withConcurrency(REF, cancel)).toBe(expected);
});

test.each([
  ["ci", true],
  [REF, true],
  ["${{ github.head_ref || github.run_id }}", true],
  ["${{ github.event.pull_request.number || github.sha }}", true],
  ["ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}", true],
  ["ci-${{ github.sha }}", false],
  ["${{ github.workflow }}-${{ github.run_id }}", false],
  ["${{ github.event_name == 'push' && github.ref || github.sha }}", false],
  ["${{ inputs.x }}-${{ github.sha }}", false],
  ["${{ github.event.pull_request.head.sha }}", false],
  ["${{ format('{0}', github.sha) }}", null],
  ["${{ matrix.os }}", null],
])("group %p with cancel-in-progress: true → %p", (group, expected) => {
  expect(withConcurrency(group, true)).toBe(expected);
});

test("a definite failure wins over an unjudgeable half", () => {
  expect(withConcurrency("${{ matrix.os }}", false)).toBe(false);
  expect(withConcurrency("ci-${{ github.sha }}", "${{ inputs.cancel }}")).toBe(false);
});

test("a called workflow isn't read: never a failure, but the caller's own concurrency counts", () => {
  const jobs = { own: JOB, call: { uses: "./.github/workflows/x.yml" } };
  expect(cancelsOlderPrRun(wf({ jobs }))).toBe(null);
  expect(cancelsOlderPrRun(wf({ jobs: { call: jobs.call } }))).toBe(null);
  const concurrency = { group: REF, "cancel-in-progress": true };
  expect(cancelsOlderPrRun(wf({ jobs, concurrency }))).toBe(true);
});

test("a huge value is not judged, and quickly", () => {
  const start = performance.now();
  expect(withConcurrency("${{".repeat(80_000), true)).toBe(null);
  expect(withConcurrency(REF, `\${{ ${"!".repeat(200_000)}true }}`)).toBe(null);
  expect(performance.now() - start).toBeLessThan(1000);
});

test("job level counts too", () => {
  const job = (concurrency: unknown) => ({ jobs: { test: { ...JOB, concurrency }, other: JOB } });
  const on = { group: "x-${{ github.ref }}", "cancel-in-progress": true };
  expect(cancelsOlderPrRun(wf(job(on)))).toBe(true);
  expect(cancelsOlderPrRun(wf(job({ ...on, "cancel-in-progress": false })))).toBe(false);
  expect(cancelsOlderPrRun(wf(job({ ...on, group: "${{ matrix.os }}" })))).toBe(null);
});

describe("left out", () => {
  const jobs = (...list: unknown[]) => ({ jobs: Object.fromEntries(list.entries()) });
  test.each([
    ["push only", { on: "push" }],
    ["pull_request_target only", { on: ["pull_request_target"] }],
    ["types without synchronize", { on: { pull_request: { types: ["opened", "reopened"] } } }],
    ["every job capped at 10 minutes", jobs({ ...JOB, "timeout-minutes": 10 })],
    [
      "no job needs the code",
      jobs({ steps: [{ uses: "amannn/action-semantic-pull-request@v6" }] }),
    ],
    ["an environment", jobs(JOB, { ...JOB, environment: "preview" })],
    ["workflow may publish", { permissions: { packages: "write" } }],
    ["job may publish", jobs({ ...JOB, permissions: { "id-token": "write" } })],
    ["write-all", { permissions: "write-all" }],
    ["no jobs", { jobs: undefined }],
  ])("%s", (_name, over) => {
    expect(cancelsOlderPrRun(wf(over))).toBe(null);
  });

  test("unparseable or empty file", () => {
    expect(cancelsOlderPrRun(": : not yaml [")).toBe(null);
    expect(cancelsOlderPrRun("")).toBe(null);
  });

  test("still judged: other trigger forms, one long job, harmless write scopes", () => {
    for (const over of [
      { on: "pull_request" },
      { on: ["push", "pull_request"] },
      { on: { pull_request: { types: ["opened", "synchronize"] } } },
      jobs({ ...JOB, "timeout-minutes": 5 }, { ...JOB, "timeout-minutes": 30 }),
      { permissions: { "security-events": "write", contents: "read" } },
    ])
      expect(cancelsOlderPrRun(wf(over))).toBe(false);
  });
});
