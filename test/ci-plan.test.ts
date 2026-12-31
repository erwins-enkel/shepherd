// The CI template's plan script, run for real: temp git repos plus a fake `gh` serving the GitHub API.
import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CI_TEMPLATE_DIR } from "../src/ci-template";

const SCRIPT = join(CI_TEMPLATE_DIR, "ci-plan.sh");
const root = mkdtempSync(join(tmpdir(), "ci-plan-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Git state from a hook or the operator's config must not reach the temp repos. */
const ENV: Record<string, string> = {
  PATH: process.env.PATH!,
  HOME: root,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

const WORKFLOW = ".github/workflows/ci.yml";

let n = 0;
function tempDir(): string {
  const dir = join(root, String(n++));
  mkdirSync(dir);
  return dir;
}

type Git = (...args: string[]) => string;
function repo(): { dir: string; git: Git; write: (path: string, text: string) => void } {
  const dir = tempDir();
  const git: Git = (...args) =>
    execFileSync("git", args, { cwd: dir, env: ENV, encoding: "utf8" }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  git("init", "-q", "-b", "main");
  write("src/a.ts", "a\n");
  write("README.md", "readme\n");
  write(WORKFLOW, "name: ci\n");
  write("scripts/ci-plan.sh", "echo plan\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  return { dir, git, write };
}

function plan(dir: string, env: Record<string, string>, jobs = ["quality"]) {
  const r = Bun.spawnSync(["bash", SCRIPT, ...jobs], { cwd: dir, env: { ...ENV, ...env } });
  const lines = r.stdout.toString().trim().split("\n");
  return {
    exit: r.exitCode,
    out: Object.fromEntries(lines.map((l) => l.split("="))) as Record<string, string>,
    reason: r.stderr.toString(),
  };
}

// ── Pull requests ──

/** Checks out the merge of a branch that made `change`, as GitHub does for a pull request. */
function prPlan(change: (r: ReturnType<typeof repo>) => void, base = "main") {
  const r = repo();
  r.git("checkout", "-qb", "topic");
  change(r);
  r.git("add", "-A");
  r.git("commit", "-qm", "change", "--allow-empty");
  r.git("checkout", "-q", "main");
  r.git("merge", "-q", "--no-ff", "-m", "merge", "topic");
  const tree = r.git("rev-parse", "HEAD^{tree}");
  const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: base, DEFAULT_BRANCH: "main" };
  return { ...plan(r.dir, env), tree };
}

test("a docs-only pull request skips the tests and names no tree", () => {
  const r = prPlan(({ write }) => {
    write("README.md", "new\n");
    write("docs/deep/a b ü.md", "new\n");
  });
  expect(r.out).toEqual({ static: "run", tests: "skip" });
});

test.each(["next", ""])("a docs-only pull request into %p runs everything", (base) => {
  const r = prPlan(({ write }) => write("README.md", "new\n"), base);
  expect(r.out).toEqual({ static: "run", tests: "run", tree: r.tree });
});

test.each<[string, (r: ReturnType<typeof repo>) => void]>([
  ["code", ({ write }) => write("src/a.ts", "b\n")],
  ["code next to docs", ({ write }) => (write("README.md", "x\n"), write("z.ts", "x\n"))],
  ["Markdown outside docs/", ({ write }) => write("src/content/page.md", "x\n")],
  ["a non-Markdown file in docs/", ({ write }) => write("docs/tokens.json", "{}\n")],
  [
    "code renamed into docs/",
    ({ git, write }) => (write("docs/x.md", ""), git("mv", "-f", "src/a.ts", "docs/x.md")),
  ],
  ["nothing", () => {}],
])("a pull request that changes %s runs everything", (_name, change) => {
  const r = prPlan(change);
  expect(r.exit).toBe(0);
  expect(r.out).toEqual({ static: "run", tests: "run", tree: r.tree });
});

test("a pull request checkout without the merge's parents runs everything", () => {
  const r = repo();
  r.write("README.md", "new\n");
  r.git("commit", "-qam", "docs");
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_BASE_REF: "main",
    DEFAULT_BRANCH: "main",
  };
  const { out, reason } = plan(r.dir, env);
  expect(reason).toContain("not a merge commit");
  expect(out.tests).toBe("run");
});

test.each(["workflow_dispatch", ""])("event %p runs everything", (event) => {
  expect(plan(repo().dir, { GITHUB_EVENT_NAME: event }).out).toMatchObject({
    static: "run",
    tests: "run",
  });
});

// ── Pushes ──

const DAY = 86_400_000;
const REPO = "acme/app";
/** Serves `<dir>/<endpoint>.json`; a missing file is an API error. */
const FAKE_GH = `#!/usr/bin/env bash
path="\${*: -1}"
case $path in
  */commits/*/pulls\\?*) f=pr ;;
  */pulls\\?state=all*) f=siblings ;;
  */issues/*/timeline*) f=timeline ;;
  */actions/artifacts\\?name=*) f=records ;;
  */actions/workflows/ci.yml/runs\\?head_sha=headsha*) f=runs ;;
  */actions/workflows/ci.yml/runs*) f=branchRuns ;;
  */artifacts\\?*) f=artifacts ;;
  */jobs\\?*) f=jobs ;;
  */actions/runs/*) f=run ;;
  *) echo "unexpected: $path" >&2; exit 1 ;;
esac
cat "$FAKE_API/$f.json" || exit 1
`;

type Api = Record<
  "pr" | "siblings" | "timeline" | "runs" | "branchRuns" | "artifacts" | "jobs" | "records" | "run",
  any
>;

const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY).toISOString().replace(/\.\d+Z/, "Z");

/** The API's answers when the merged pull request passed on this very tree. Each is a page list. */
function goodApi(sha: string, tree: string, base: string): Api {
  const pull = {
    number: 7,
    merge_commit_sha: sha,
    merged_at: "2026-01-01T00:00:00Z",
    base: { ref: base },
    head: { ref: "feat/x&y", sha: "headsha", repo: { full_name: REPO } },
  };
  return {
    pr: [[pull]],
    siblings: [[structuredClone(pull)]],
    timeline: [[{ event: "committed" }, { event: "merged" }]],
    runs: [
      {
        workflow_runs: [
          {
            id: 99,
            event: "pull_request",
            head_sha: "headsha",
            head_branch: "feat/x&y",
            head_repository: { full_name: REPO },
            conclusion: "success",
            created_at: daysAgo(1),
          },
        ],
      },
    ],
    branchRuns: [{ workflow_runs: [] }],
    artifacts: [{ artifacts: [{ name: `tested-tree-${tree}`, expired: false }] }],
    jobs: [{ jobs: [{ name: "quality", conclusion: "success" }] }],
    records: [{ artifacts: [] }],
    run: [{}],
  };
}

type Raw = Partial<Record<keyof Api, string | null>>;
/** Puts the fake `gh` with these answers on PATH. `raw` replaces an answer; null is an API error. */
function serve(api: Api, raw: Raw = {}): Record<string, string> {
  const dir = tempDir();
  for (const [k, v] of Object.entries(api))
    writeFileSync(join(dir, `${k}.json`), JSON.stringify(v));
  for (const [k, v] of Object.entries(raw)) {
    if (v === null) rmSync(join(dir, `${k}.json`));
    else writeFileSync(join(dir, `${k}.json`), v!);
  }
  writeFileSync(join(dir, "gh"), FAKE_GH);
  chmodSync(join(dir, "gh"), 0o755);
  return { PATH: `${dir}:${process.env.PATH}`, FAKE_API: dir };
}

function pushPlan(
  opts: {
    api?: (api: Api) => void;
    env?: Record<string, string>;
    branch?: string;
    mergeCommit?: boolean;
    jobs?: string[];
    raw?: Raw;
  } = {},
) {
  const branch = opts.branch ?? "main";
  const r = repo();
  if (opts.mergeCommit) {
    r.git("checkout", "-qb", "topic");
    r.write("src/b.ts", "b\n");
    r.git("add", "-A");
    r.git("commit", "-qm", "b");
    r.git("checkout", "-q", "main");
    r.git("merge", "-q", "--no-ff", "-m", "merge", "topic");
  }
  const sha = r.git("rev-parse", "HEAD");
  const tree = r.git("rev-parse", "HEAD^{tree}");
  const api = goodApi(sha, tree, branch);
  opts.api?.(api);
  const result = plan(
    r.dir,
    {
      ...serve(api, opts.raw),
      GITHUB_EVENT_NAME: "push",
      GITHUB_REPOSITORY: REPO,
      GITHUB_SHA: sha,
      GITHUB_REF: `refs/heads/${branch}`,
      GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/ci.yml@refs/heads/${branch}`,
      DEFAULT_BRANCH: branch,
      ...opts.env,
    },
    opts.jobs,
  );
  return { ...result, tree };
}

const SKIP = { static: "skip", tests: "skip" };

test("a push of a tree the pull request passed on skips everything", () => {
  const r = pushPlan();
  expect(r.reason).toContain("already passed");
  expect(r.out).toEqual(SKIP);
});

test("the match works for a merge commit, another default branch and several gates", () => {
  expect(pushPlan({ mergeCommit: true }).out).toEqual(SKIP);
  expect(pushPlan({ branch: "trunk" }).out).toEqual(SKIP);
  const jobs = ["quality", "suite"];
  const api = (a: Api) => a.jobs[0].jobs.push({ name: "suite", conclusion: "success" });
  expect(pushPlan({ jobs, api }).out).toEqual(SKIP);
});

test("an older run without the record doesn't hide a newer match", () => {
  const api = (a: Api) => a.runs.push(structuredClone(a.runs[0]));
  expect(pushPlan({ api }).out).toEqual(SKIP);
});

function expectEverything(r: ReturnType<typeof pushPlan>) {
  expect(r.exit).toBe(0);
  expect(r.reason).toContain("Everything runs");
  expect(r.out).toEqual({ static: "run", tests: "run", tree: r.tree });
}

const ENDPOINTS = ["pr", "siblings", "timeline", "runs", "artifacts", "jobs"] as const;
test.each(ENDPOINTS)("an API error on %s runs everything", (k) => {
  expectEverything(pushPlan({ raw: { [k]: null } }));
});
test.each(ENDPOINTS)("an unreadable or empty answer on %s runs everything", (k) => {
  for (const raw of ["<html>", "", "[]", "[{}]", "null"])
    expectEverything(pushPlan({ raw: { [k]: raw } }));
});

test.each<[string, (a: Api) => void]>([
  ["the record names another tree", (a) => (a.artifacts[0].artifacts[0].name = "tested-tree-0000")],
  ["there is no record", (a) => (a.artifacts[0].artifacts = [])],
  ["the record expired", (a) => (a.artifacts[0].artifacts[0].expired = true)],
  ["the job failed", (a) => (a.jobs[0].jobs[0].conclusion = "failure")],
  ["the job was skipped", (a) => (a.jobs[0].jobs[0].conclusion = "skipped")],
  ["the job is missing", (a) => (a.jobs[0].jobs[0].name = "other")],
  ["the job exists twice", (a) => a.jobs[0].jobs.push(a.jobs[0].jobs[0])],
  ["the run failed", (a) => (a.runs[0].workflow_runs[0].conclusion = "failure")],
  ["the run is still going", (a) => (a.runs[0].workflow_runs[0].conclusion = null)],
  ["the run is too old", (a) => (a.runs[0].workflow_runs[0].created_at = daysAgo(8))],
  ["the run is of another event", (a) => (a.runs[0].workflow_runs[0].event = "push")],
  ["the run is of another commit", (a) => (a.runs[0].workflow_runs[0].head_sha = "old")],
  [
    "the run came from a fork",
    (a) => (a.runs[0].workflow_runs[0].head_repository.full_name = "x/app"),
  ],
  ["the pull request came from a fork", (a) => (a.pr[0][0].head.repo.full_name = "x/app")],
  ["the fork was deleted", (a) => (a.pr[0][0].head.repo = null)],
  ["no pull request was merged (direct push)", (a) => (a.pr = [[]])],
  ["the pull request is still open", (a) => (a.pr[0][0].merged_at = null)],
  ["the pull request merged as another commit", (a) => (a.pr[0][0].merge_commit_sha = "x")],
  ["the pull request went into another branch", (a) => (a.pr[0][0].base.ref = "next")],
  ["two pull requests match", (a) => a.pr[0].push(a.pr[0][0])],
  [
    "the head branch had a pull request into another base",
    (a) => a.siblings[0].push({ ...a.siblings[0][0], number: 5, base: { ref: "next" } }),
  ],
  ["the base was changed", (a) => a.timeline[0].push({ event: "base_ref_changed" })],
  [
    "the base was changed automatically",
    (a) => a.timeline[0].push({ event: "automatic_base_change_succeeded" }),
  ],
])("everything runs when %s", (_name, api) => {
  expectEverything(pushPlan({ api }));
});

test.each<[string, Record<string, string>]>([
  ["GITHUB_REPOSITORY", { GITHUB_REPOSITORY: "" }],
  ["GITHUB_SHA", { GITHUB_SHA: "" }],
  ["DEFAULT_BRANCH", { DEFAULT_BRANCH: "" }],
  ["GITHUB_WORKFLOW_REF", { GITHUB_WORKFLOW_REF: "" }],
  ["the default branch's ref", { GITHUB_REF: "refs/heads/other" }],
  ["a readable commit", { GITHUB_SHA: "0".repeat(40) }],
])("everything runs without %s", (_name, env) => {
  expectEverything(pushPlan({ env }));
});

test("everything runs without job names", () => {
  expectEverything(pushPlan({ jobs: [] }));
});

// ── Nightly runs ──

const nightly = (api?: (api: Api) => void, raw?: Raw) =>
  pushPlan({ env: { GITHUB_EVENT_NAME: "schedule" }, api, raw });

/** Moves the passing run from the pull request to the default branch, as the run of `event`. */
function onBranch(event: string) {
  return (a: Api) => {
    a.branchRuns = structuredClone(a.runs);
    const run = a.branchRuns[0].workflow_runs[0];
    Object.assign(run, { event, head_branch: "main", head_sha: a.pr[0][0].merge_commit_sha });
    a.pr = [[]];
  };
}

test("a nightly run is skipped when the merged pull request passed in full on this tree", () => {
  expect(nightly().out).toEqual(SKIP);
});

test.each(["push", "schedule", "workflow_dispatch"])(
  "a nightly run is skipped after a full %s run on the default branch",
  (event) => {
    expect(nightly(onBranch(event)).out).toEqual(SKIP);
  },
);

test.each(["skipped", "failure", "cancelled", null])(
  "a run with one job that is %p is not a full pass",
  (conclusion) => {
    const add = (a: Api) => a.jobs[0].jobs.push({ name: "suite-tests", conclusion });
    expectEverything(nightly(add));
    expectEverything(nightly((a) => (onBranch("push")(a), add(a))));
    // For the push after the merge, the run's own conclusion is enough.
    expect(pushPlan({ api: add }).out).toEqual(SKIP);
  },
);

test.each<[string, (a: Api) => void]>([
  ["there is no record", (a) => (a.artifacts[0].artifacts = [])],
  ["the run failed", (a) => (a.branchRuns[0].workflow_runs[0].conclusion = "failure")],
  ["the run is this one", (a) => (a.branchRuns[0].workflow_runs[0].conclusion = null)],
  ["the run is too old", (a) => (a.branchRuns[0].workflow_runs[0].created_at = daysAgo(8))],
  [
    "the run came from a fork",
    (a) => (a.branchRuns[0].workflow_runs[0].head_repository.full_name = "x/app"),
  ],
  ["the run is of another branch", (a) => (a.branchRuns[0].workflow_runs[0].head_branch = "x")],
  [
    "the run is of a pull request",
    (a) => (a.branchRuns[0].workflow_runs[0].event = "pull_request"),
  ],
])("a nightly run runs everything when %s", (_name, api) => {
  expectEverything(nightly((a) => (onBranch("push")(a), api(a))));
});

test.each(["pr", "siblings", "timeline", "runs", "artifacts", "jobs"] as const)(
  "a nightly run runs everything after a bad answer on %s",
  (k) => {
    for (const raw of [null, "<html>", "", "[]", "[{}]", "null"])
      expectEverything(nightly(undefined, { [k]: raw }));
  },
);

// ── Suites ──

const EXCLUDED = ["*.md", "docs/**/*.md", "backend/**"];

function suitePlan(opts: {
  event?: "pull_request" | "push" | "schedule" | "workflow_dispatch";
  /** What the pull request, or the pushed commit, changes. Default: an input of the suite. */
  change?: (r: ReturnType<typeof repo>) => void;
  api?: (api: Api, record: string) => void;
  raw?: Raw;
  env?: Record<string, string>;
  args?: string[];
}) {
  const event = opts.event ?? "pull_request";
  const r = repo();
  r.write("backend/x.rs", "x\n");
  r.git("add", "-A");
  r.git("commit", "-qm", "backend");
  r.git("checkout", "-qb", "topic");
  (opts.change ?? (({ write }) => write("src/a.ts", "changed\n")))(r);
  r.git("add", "-A");
  r.git("commit", "-qm", "change", "--allow-empty");
  r.git("checkout", "-q", "main");
  r.git("merge", "-q", "--no-ff", "-m", "merge", "topic");
  const sha = r.git("rev-parse", "HEAD");
  const args = opts.args ?? ["--gate", "browser", ...EXCLUDED];
  const env = {
    GITHUB_EVENT_NAME: event,
    GITHUB_REPOSITORY: REPO,
    GITHUB_SHA: sha,
    GITHUB_REF: event === "pull_request" ? "refs/pull/7/merge" : "refs/heads/main",
    GITHUB_WORKFLOW_REF: `${REPO}/${WORKFLOW}@refs/heads/main`,
    DEFAULT_BRANCH: "main",
    GH_TOKEN: "t",
    ...(event === "pull_request" ? { GITHUB_HEAD_REF: "feat/x&y", GITHUB_BASE_REF: "main" } : {}),
    ...opts.env,
  };
  // The first call only learns the record's name.
  const api = goodApi(sha, "tree", "main");
  const { record } = plan(r.dir, { ...env, ...serve(api) }, args).out;
  api.records[0].artifacts.push({ name: record, expired: false, workflow_run: { id: 5 } });
  api.run[0] = {
    path: WORKFLOW,
    event: "pull_request",
    head_branch: "feat/x&y",
    head_sha: "headsha",
    head_repository: { full_name: REPO },
    created_at: daysAgo(1),
  };
  api.jobs[0].jobs = [
    { name: "quality", conclusion: "failure" },
    { name: "browser", conclusion: "success" },
  ];
  opts.api?.(api, record!);
  return { ...plan(r.dir, { ...env, ...serve(api, opts.raw) }, args), record };
}

const noRecord = (a: Api) => (a.records[0].artifacts = []);
const branchRun = (a: Api) =>
  Object.assign(a.run[0], { event: "push", head_branch: "main", head_sha: "other" });

function expectSuite(r: ReturnType<typeof suitePlan>, decision: "run" | "skip") {
  expect(r.exit).toBe(0);
  expect(r.record).toMatch(/^suite-browser-[0-9a-f]{40}$/);
  // The reason is in the comparison only to show it when this fails.
  const { out, reason } = r;
  expect({ out, reason }).toEqual({ out: { decision, record: r.record! }, reason });
}

test("a pull request that changes only excluded files skips the suite, even without a token", () => {
  const change = ({ write }: ReturnType<typeof repo>) => {
    write("README.md", "x\n");
    write("docs/top.md", "x\n");
    write("docs/a/deep.md", "x\n");
    write("backend/a/b.rs", "x\n");
  };
  const r = suitePlan({ change, api: noRecord, env: { GH_TOKEN: "" } });
  expect(r.reason).toContain("same as on the base");
  expectSuite(r, "skip");
});

test.each<[string, (r: ReturnType<typeof repo>) => void]>([
  ["an input", ({ write }) => write("src/a.ts", "b\n")],
  ["a new file in a new directory", ({ write }) => write("new/thing.xyz", "x\n")],
  ["Markdown that no glob excludes", ({ write }) => write("src/page.md", "x\n")],
  ["only a file's mode", ({ dir }) => chmodSync(join(dir, "src/a.ts"), 0o755)],
  ["an input's place, to an excluded one", ({ git }) => git("mv", "src/a.ts", "backend/a.ts")],
  ["an input by deleting it", ({ git }) => git("rm", "-q", "src/a.ts")],
])("a pull request that changes %s runs the suite", (_name, change) => {
  expectSuite(suitePlan({ change, api: noRecord }), "run");
});

test("a docs-only pull request runs a suite that has docs as inputs", () => {
  const change = ({ write }: ReturnType<typeof repo>) => write("docs/a.md", "x\n");
  // The workflow asks for the suite unless the plan says static=skip.
  expect(suitePlan({ change, args: ["quality"] }).out).toEqual({ static: "run", tests: "skip" });
  const args = ["--gate", "browser", "backend/**"];
  expectSuite(suitePlan({ change, args, api: noRecord }), "run");
  expectSuite(suitePlan({ change, api: noRecord }), "skip");
});

test("a pull request into another branch isn't compared with its base", () => {
  const change = ({ write }: ReturnType<typeof repo>) => write("README.md", "x\n");
  const env = { GITHUB_BASE_REF: "next" };
  expectSuite(suitePlan({ change, env, api: noRecord }), "run");
  expectSuite(suitePlan({ change, env }), "skip");
});

test.each([WORKFLOW, "scripts/ci-plan.sh"])("%s is an input even when excluded", (file) => {
  const args = ["--gate", "browser", ".github/**", "scripts/**"];
  const other = suitePlan({
    args,
    api: noRecord,
    change: ({ write }) => write("scripts/x", "x\n"),
  });
  expectSuite(other, "skip");
  const change = ({ write }: ReturnType<typeof repo>) => write(file, "changed\n");
  expectSuite(suitePlan({ args, api: noRecord, change }), "run");
});

test("a suite is skipped when an accepted run already passed on the same inputs", () => {
  for (const event of ["pull_request", "push"] as const) {
    const own = suitePlan({ event });
    expect(own.reason).toContain("already passed on the same inputs");
    expectSuite(own, "skip");
    expectSuite(suitePlan({ event, api: branchRun }), "skip");
  }
});

test("a pull request may use an earlier commit of its branch, a push only the merged one", () => {
  const api = (a: Api) => (a.run[0].head_sha = "earlier");
  expectSuite(suitePlan({ api }), "skip");
  expectSuite(suitePlan({ event: "push", api }), "run");
});

test("a push without a usable pull request still accepts a run on the default branch", () => {
  const api = (a: Api) => (branchRun(a), (a.pr = [[]]));
  expectSuite(suitePlan({ event: "push", api }), "skip");
  expectSuite(suitePlan({ event: "push", api: (a) => (a.pr = [[]]) }), "run");
  expectSuite(
    suitePlan({ event: "push", api: (a) => a.timeline[0].push({ event: "base_ref_changed" }) }),
    "run",
  );
});

test("a refused record doesn't hide a good one", () => {
  const api = (a: Api) =>
    a.records.unshift({ artifacts: [{ ...a.records[0].artifacts[0], expired: true }] });
  expectSuite(suitePlan({ api }), "skip");
});

test.each(["schedule", "workflow_dispatch"] as const)("%s runs the suite and records", (event) => {
  expectSuite(suitePlan({ event }), "run");
});

test.each<[string, (a: Api) => void]>([
  ["there is none", noRecord],
  ["it has another name", (a) => (a.records[0].artifacts[0].name = "suite-browser-0")],
  ["it expired", (a) => (a.records[0].artifacts[0].expired = true)],
  ["it is from another branch", (a) => (a.run[0].head_branch = "other")],
  ["it is from a fork", (a) => (a.run[0].head_repository.full_name = "x/app")],
  ["the fork was deleted", (a) => (a.run[0].head_repository = null)],
  ["it is from another workflow", (a) => (a.run[0].path = ".github/workflows/x.yml")],
  ["it is from another event", (a) => (a.run[0].event = "pull_request_target")],
  [
    "it is from a pull request out of the default branch",
    (a) => Object.assign(a.run[0], { event: "pull_request", head_branch: "main" }),
  ],
  ["it is from a push to another branch", (a) => (a.run[0].event = "push")],
  ["it is too old", (a) => (a.run[0].created_at = daysAgo(8))],
  ["the gate failed", (a) => (a.jobs[0].jobs[1].conclusion = "failure")],
  ["the gate was skipped", (a) => (a.jobs[0].jobs[1].conclusion = "skipped")],
  ["the gate is still going", (a) => (a.jobs[0].jobs[1].conclusion = null)],
  ["the gate is missing", (a) => a.jobs[0].jobs.pop()],
  ["the gate exists twice", (a) => a.jobs[0].jobs.push(a.jobs[0].jobs[1])],
])("a suite runs when its record doesn't count: %s", (_name, api) => {
  expectSuite(suitePlan({ api }), "run");
  expectSuite(suitePlan({ event: "push", api }), "run");
});

test.each(["records", "run", "jobs"] as const)("a bad answer on %s runs the suite", (k) => {
  for (const raw of [null, "<html>", "", "[]", "[{}]", "null"])
    for (const event of ["pull_request", "push"] as const)
      expectSuite(suitePlan({ event, raw: { [k]: raw } }), "run");
});

test.each(["GH_TOKEN", "GITHUB_REPOSITORY", "DEFAULT_BRANCH", "GITHUB_HEAD_REF"])(
  "a changed suite runs without %s",
  (name) => expectSuite(suitePlan({ env: { [name]: "" } }), "run"),
);

test("a push to another branch runs the suite", () => {
  expectSuite(suitePlan({ event: "push", env: { GITHUB_REF: "refs/heads/other" } }), "run");
});

test.each<[string, string[], Record<string, string>]>([
  ["no name", ["--gate"], {}],
  ["a glob in place of the name", ["--gate", "docs/**"], {}],
  ["everything excluded", ["--gate", "browser", "**"], {}],
  ["an empty glob", ["--gate", "browser", ""], {}],
  ["no workflow", ["--gate", "browser"], { GITHUB_WORKFLOW_REF: "" }],
  ["an unknown workflow", ["--gate", "browser"], { GITHUB_WORKFLOW_REF: `${REPO}/x.yml@main` }],
])("with %s the suite runs and names no record", (_name, args, env) => {
  const r = suitePlan({ args, env });
  expect(r.exit).toBe(0);
  expect(r.out).toEqual({ decision: "run" });
});

test("a pull request checkout without the merge's parents runs the suite", () => {
  const r = repo();
  const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_WORKFLOW_REF: `${REPO}/${WORKFLOW}@x` };
  expect(plan(r.dir, env, ["--gate", "browser"]).out.decision).toBe("run");
});
