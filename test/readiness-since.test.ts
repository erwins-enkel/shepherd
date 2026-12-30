// Every guardrail names the release it first shipped in, so a raised bar can be told apart from a
// repo that is behind (Readiness overview).
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AGNOSTIC_GUARDRAILS,
  GUARDRAILS,
  HARNESS_GUARDRAILS,
  PYTHON_GUARDRAILS,
  RUST_GUARDRAILS,
  SWIFT_GUARDRAILS,
} from "../src/readiness";
import { SHEPHERD_VERSION } from "../src/version";

const LISTS = {
  js: GUARDRAILS,
  rust: RUST_GUARDRAILS,
  swift: SWIFT_GUARDRAILS,
  python: PYTHON_GUARDRAILS,
  harness: HARNESS_GUARDRAILS,
  agnostic: AGNOSTIC_GUARDRAILS,
};
const ALL = Object.entries(LISTS).flatMap(([list, defs]) =>
  defs.map((g) => ({ key: `${list}:${g.id}`, id: g.id as string, since: g.since })),
);

// FROZEN: the guardrails that predate 2.9.0. A new guardrail is never added here — give it
// `since: "<next version>"` (`bun run next-version`) instead, so existing repos get a release's grace.
const BASELINE = [
  "js:pre_push_ci",
  "js:git_hooks",
  "js:type_checker",
  "js:linter",
  "js:formatter",
  "js:test_runner",
  "js:agent_instructions",
  "js:ci",
  "js:dependency_automation",
  "js:lint_staged",
  "js:commit_lint",
  "js:issue_templates",
  "js:dead_code_audit",
  "js:env_schema",
  "rust:pre_push_ci",
  "rust:git_hooks",
  "rust:linter",
  "rust:formatter",
  "rust:test_runner",
  "rust:agent_instructions",
  "rust:ci",
  "rust:dependency_automation",
  "rust:commit_lint",
  "rust:issue_templates",
  "rust:dead_code_audit",
  "swift:pre_push_ci",
  "swift:git_hooks",
  "swift:linter",
  "swift:formatter",
  "swift:test_runner",
  "swift:agent_instructions",
  "swift:ci",
  "swift:dependency_automation",
  "swift:commit_lint",
  "swift:issue_templates",
  "swift:dead_code_audit",
  "python:pre_push_ci",
  "python:git_hooks",
  "python:type_checker",
  "python:linter",
  "python:formatter",
  "python:test_runner",
  "python:agent_instructions",
  "python:ci",
  "python:dependency_automation",
  "python:issue_templates",
  "python:dead_code_audit",
  "agnostic:agent_instructions",
  "agnostic:ci",
  "agnostic:dependency_automation",
  "agnostic:issue_templates",
];

test("the baseline set is closed: a new guardrail needs a real version", () => {
  const baseline = ALL.filter((g) => g.since === "baseline").map((g) => g.key);
  expect(baseline.sort()).toEqual([...BASELINE].sort());
});

test("every introducing version was released, or is still ahead", async () => {
  const changelog = await readFile(join(import.meta.dir, "../CHANGELOG.md"), "utf8");
  const stranded = ALL.filter(
    (g) =>
      g.since !== "baseline" &&
      !changelog.includes(`\n## [${g.since}]`) &&
      Bun.semver.order(g.since, SHEPHERD_VERSION) <= 0,
  );
  expect(stranded).toEqual([]);
});

test("known introductions", () => {
  const since = (id: string) => [...new Set(ALL.filter((g) => g.id === id).map((g) => g.since))];
  for (const id of ["ts_strict", "swallowed_errors", "lint_strictness"])
    expect(since(id)).toEqual(["2.9.0"]);
  expect(since("dependency_vuln_scan")).toEqual(["2.10.0"]);
  for (const g of HARNESS_GUARDRAILS)
    expect(g.since).toBe(["light_pre_push", "pr_supersede"].includes(g.id) ? "2.13.0" : "2.11.0");
});
