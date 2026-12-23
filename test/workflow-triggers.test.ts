import { test, expect, mock } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  countPrCiWorkflows,
  githubFilterMatch,
  prCiMayRun,
  workflowChecksPrs,
  workflowMayRunForPr,
  PATH_FILTER_FILE_LIMIT,
} from "../src/workflow-triggers";

const cases: [string, string, boolean][] = [
  [
    "schedule + workflow_dispatch only",
    "on:\n  schedule:\n    - cron: '0 3 * * *'\n  workflow_dispatch:\n",
    false,
  ],
  ["on: push", "on: push\n", true],
  ["on: [push, pull_request]", "on: [push, pull_request]\n", true],
  ["map form pull_request with base filter", "on:\n  pull_request:\n    branches: [main]\n", true],
  ["pull_request_target", "on: pull_request_target\n", true],
  ["merge_group", "on:\n  merge_group:\n", true],
  ["push branches: [main] only", "on:\n  push:\n    branches: [main]\n", false],
  ["push branches: [main, master] only", "on:\n  push:\n    branches: [main, master]\n", false],
  ["push branches glob", "on:\n  push:\n    branches: ['**']\n", true],
  ["push branches negation", "on:\n  push:\n    branches: ['!main']\n", true],
  ["push branches-ignore only", "on:\n  push:\n    branches-ignore: [main]\n", true],
  ["push tags only", "on:\n  push:\n    tags: ['v*']\n", false],
  ["push paths filter (no branch filter)", "on:\n  push:\n    paths: ['src/**']\n", true],
  [
    "push branches [main] + pull_request",
    "on:\n  push:\n    branches: [main]\n  pull_request:\n",
    true,
  ],
  ["workflow_call only", "on: workflow_call\n", false],
  ["release + issues", "on: [release, issues]\n", false],
  ["workflow_run", "on:\n  workflow_run:\n    workflows: [CI]\n", false],
  ["invalid YAML ⇒ counts", "on: [push\n  : :\n", true],
  ["no on: key ⇒ counts", "name: x\njobs: {}\n", true],
];

for (const [name, yaml, want] of cases) {
  test(`workflowChecksPrs: ${name} → ${want}`, () => {
    expect(workflowChecksPrs(yaml)).toBe(want);
  });
}

function repoWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "wf-triggers-"));
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  for (const [n, body] of Object.entries(files))
    writeFileSync(join(dir, ".github", "workflows", n), body);
  return dir;
}

test("countPrCiWorkflows: missing dir → 0", () => {
  expect(countPrCiWorkflows("/no/such/repo")).toBe(0);
});

test("countPrCiWorkflows: counts only PR-checking files", () => {
  const dir = repoWith({
    "db-backup.yml": "on:\n  schedule:\n    - cron: '0 3 * * *'\n  workflow_dispatch:\n",
    "ci.yaml": "on: [pull_request]\n",
    "notes.txt": "on: push\n",
  });
  try {
    expect(countPrCiWorkflows(dir)).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── #4653: could any workflow run for THIS PR? ──────────────────────────────────────────────

test("githubFilterMatch: * stays in one segment, ** crosses /", () => {
  expect(githubFilterMatch(["*.md"], "README.md")).toBe(true);
  expect(githubFilterMatch(["*.md"], "docs/a.md")).toBe(false);
  expect(githubFilterMatch(["**.md"], "docs/a.md")).toBe(true);
  expect(githubFilterMatch(["docs/**"], "docs/x/y.txt")).toBe(true);
  expect(githubFilterMatch("main", "main")).toBe(true);
  expect(githubFilterMatch(["a.b"], "aXb")).toBe(false);
});

test("githubFilterMatch: **/ also matches zero directories; newlines don't escape", () => {
  expect(githubFilterMatch(["**/README.md"], "README.md")).toBe(true);
  expect(githubFilterMatch(["**/README.md"], "a/b/README.md")).toBe(true);
  expect(githubFilterMatch(["**/*.ts"], "index.ts")).toBe(true);
  expect(githubFilterMatch(["docs/**/*.md"], "docs/README.md")).toBe(true);
  expect(githubFilterMatch(["docs/**/*.md"], "docs/a/b.md")).toBe(true);
  expect(githubFilterMatch(["**/docs/**"], "docs/a.md")).toBe(true);
  expect(githubFilterMatch(["a/**/b/**/c"], "a/b/c")).toBe(true);
  expect(githubFilterMatch(["a/**/b/**/c"], "a/x/b/y/z/c")).toBe(true);
  expect(githubFilterMatch(["x**/y"], "x/y")).toBe(true);
  expect(githubFilterMatch(["x**/y"], "xy")).toBe(false);
  expect(githubFilterMatch(["src/**"], "src/a\nb.ts")).toBe(true);
});

test("githubFilterMatch: last match wins with ! negation", () => {
  expect(githubFilterMatch(["docs/**", "!docs/keep.md"], "docs/keep.md")).toBe(false);
  expect(githubFilterMatch(["docs/**", "!docs/keep.md"], "docs/other.md")).toBe(true);
  expect(githubFilterMatch(["!docs/keep.md", "docs/**"], "docs/keep.md")).toBe(true);
});

test("githubFilterMatch: unknown for unsupported syntax, non-strings, negation only", () => {
  expect(githubFilterMatch(["src/?.ts"], "src/a.ts")).toBeNull();
  expect(githubFilterMatch(["src/[ab].ts"], "src/a.ts")).toBeNull();
  expect(githubFilterMatch(["{a,b}"], "a")).toBeNull();
  expect(githubFilterMatch([1], "a")).toBeNull();
  expect(githubFilterMatch(["!docs/**"], "src/a.ts")).toBeNull();
});

const ctx = (paths: string[], over: Partial<{ baseBranch: string; headBranch: string }> = {}) => ({
  baseBranch: "main",
  headBranch: "feat/x",
  paths,
  ...over,
});
const docs = ctx(["notes/today.md"]);

const runCases: [string, string, ReturnType<typeof ctx>, boolean][] = [
  ["pull_request paths miss", "on:\n  pull_request:\n    paths: ['src/**']\n", docs, false],
  [
    "pull_request paths hit",
    "on:\n  pull_request:\n    paths: ['src/**']\n",
    ctx(["notes/a.md", "src/a.ts"]),
    true,
  ],
  [
    "paths-ignore all ignored",
    "on:\n  pull_request:\n    paths-ignore: ['notes/**']\n",
    docs,
    false,
  ],
  [
    "paths-ignore one not ignored",
    "on:\n  pull_request:\n    paths-ignore: ['notes/**']\n",
    ctx(["notes/a.md", "src/a.ts"]),
    true,
  ],
  [
    "pull_request branches miss base",
    "on:\n  pull_request:\n    branches: [release]\n",
    docs,
    false,
  ],
  ["pull_request branches hit base", "on:\n  pull_request:\n    branches: [main]\n", docs, true],
  ["push branches miss head", "on:\n  push:\n    branches: [main]\n", docs, false],
  ["push branches glob hits head", "on:\n  push:\n    branches: ['feat/*']\n", docs, true],
  ["push branches-ignore head", "on:\n  push:\n    branches-ignore: ['feat/**']\n", docs, false],
  ["push tags only", "on:\n  push:\n    tags: ['v*']\n", docs, false],
  ["push paths miss", "on:\n  push:\n    paths: ['src/**']\n", docs, false],
  ["bare pull_request", "on: pull_request\n", docs, true],
  ["list form with push", "on: [push]\n", docs, true],
  ["merge_group may run", "on:\n  merge_group:\n", docs, true],
  ["schedule only", "on:\n  schedule:\n    - cron: '0 3 * * *'\n", docs, false],
  [
    "both paths and paths-ignore",
    "on:\n  pull_request:\n    paths: ['src/**']\n    paths-ignore: ['x/**']\n",
    docs,
    true,
  ],
  ["unsupported pattern", "on:\n  pull_request:\n    paths: ['src/?.ts']\n", docs, true],
  ["types ignored", "on:\n  pull_request:\n    types: [labeled]\n", docs, true],
  ["invalid YAML", "on: [push\n  : :\n", docs, true],
  [
    "two filtered triggers both miss",
    "on:\n  pull_request:\n    paths: ['src/**']\n  push:\n    branches: [main]\n",
    docs,
    false,
  ],
];

for (const [name, yaml, c, want] of runCases) {
  test(`workflowMayRunForPr: ${name} → ${want}`, () => {
    expect(workflowMayRunForPr(yaml, c)).toBe(want);
  });
}

const filtered = "on:\n  pull_request:\n    paths: ['src/**']\n";
/** A forge read returning these workflow files (name → text; null = unreadable entry). */
const reader = (files: Record<string, string | null>) => async () =>
  Object.entries(files).map(([n, text]) => ({ path: `.github/workflows/${n}`, text }));

test("prCiMayRun: false only when every workflow at the head is filtered out", async () => {
  const read = reader({
    "ci.yml": filtered,
    "nightly.yml": "on:\n  schedule:\n    - cron: '0 3 * * *'\n",
    "README.md": "not a workflow",
  });
  expect(await prCiMayRun(read, docs)).toBe(false);
  expect(await prCiMayRun(read, ctx(["src/a.ts"]))).toBe(true);
});

test("prCiMayRun: fails closed on empty / oversized paths and workflow edits, without a read", async () => {
  const read = mock(reader({ "ci.yml": filtered }));
  expect(await prCiMayRun(read, ctx([]))).toBe(true);
  const many = Array.from({ length: PATH_FILTER_FILE_LIMIT }, (_, i) => `notes/${i}.md`);
  expect(await prCiMayRun(read, ctx(many))).toBe(true);
  expect(await prCiMayRun(read, ctx(["notes/a.md", ".github/workflows/ci.yml"]))).toBe(true);
  expect(read).not.toHaveBeenCalled();
});

test("prCiMayRun: no workflow file, or an unreadable entry → may run", async () => {
  expect(await prCiMayRun(reader({}), docs)).toBe(true);
  expect(await prCiMayRun(reader({ "ci.yml": filtered, "link.yml": null }), docs)).toBe(true);
});

test("prCiMayRun: a read failure propagates", async () => {
  const read = async () => {
    throw new Error("gh down");
  };
  await expect(prCiMayRun(read, docs)).rejects.toThrow("gh down");
});
