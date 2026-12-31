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
function prPlan(change: (r: ReturnType<typeof repo>) => void) {
  const r = repo();
  r.git("checkout", "-qb", "topic");
  change(r);
  r.git("add", "-A");
  r.git("commit", "-qm", "change", "--allow-empty");
  r.git("checkout", "-q", "main");
  r.git("merge", "-q", "--no-ff", "-m", "merge", "topic");
  const tree = r.git("rev-parse", "HEAD^{tree}");
  return { ...plan(r.dir, { GITHUB_EVENT_NAME: "pull_request" }), tree };
}

test("a docs-only pull request skips the tests and names no tree", () => {
  const r = prPlan(({ write }) => {
    write("README.md", "new\n");
    write("docs/deep/a b ü.md", "new\n");
  });
  expect(r.out).toEqual({ static: "run", tests: "skip" });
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
  expect(plan(r.dir, { GITHUB_EVENT_NAME: "pull_request" }).out.tests).toBe("run");
});

test.each(["schedule", "workflow_dispatch", ""])("event %p runs everything", (event) => {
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
  */actions/workflows/ci.yml/runs*) f=runs ;;
  */artifacts\\?*) f=artifacts ;;
  */jobs\\?*) f=jobs ;;
  *) echo "unexpected: $path" >&2; exit 1 ;;
esac
cat "$FAKE_API/$f.json" || exit 1
`;

type Api = Record<"pr" | "siblings" | "timeline" | "runs" | "artifacts" | "jobs", any>;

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
            created_at: new Date(Date.now() - DAY).toISOString().replace(/\.\d+Z/, "Z"),
          },
        ],
      },
    ],
    artifacts: [{ artifacts: [{ name: `tested-tree-${tree}`, expired: false }] }],
    jobs: [{ jobs: [{ name: "quality", conclusion: "success" }] }],
  };
}

function pushPlan(
  opts: {
    api?: (api: Api) => void;
    env?: Record<string, string>;
    branch?: string;
    mergeCommit?: boolean;
    jobs?: string[];
    raw?: Partial<Record<keyof Api, string | null>>;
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
  const dir = tempDir();
  for (const [k, v] of Object.entries(api))
    writeFileSync(join(dir, `${k}.json`), JSON.stringify(v));
  for (const [k, v] of Object.entries(opts.raw ?? {})) {
    if (v === null) rmSync(join(dir, `${k}.json`));
    else writeFileSync(join(dir, `${k}.json`), v!);
  }
  writeFileSync(join(dir, "gh"), FAKE_GH);
  chmodSync(join(dir, "gh"), 0o755);
  const result = plan(
    r.dir,
    {
      PATH: `${dir}:${process.env.PATH}`,
      FAKE_API: dir,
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
  [
    "the run is too old",
    (a) =>
      (a.runs[0].workflow_runs[0].created_at = new Date(Date.now() - 8 * DAY)
        .toISOString()
        .replace(/\.\d+Z/, "Z")),
  ],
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
