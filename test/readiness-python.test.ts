import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  analyzeReadiness,
  bootstrapGuardrailChecklist,
  PYTHON_GUARDRAILS,
  PYTHON_VERIFY_STEPS,
  scanEcosystem,
  type GuardrailId,
  type ProfileGuardrailId,
} from "../src/readiness";
import { hasProjectManifest } from "../src/bootstrap";
import { equipHarness } from "./readiness-harness-fixture";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shepherd-readiness-python-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(rel: string, body = "") {
  const full = join(dir, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, body);
}

const PYPROJECT = `[project]
name = "app"
version = "0.1.0"
requires-python = ">=3.14"

[dependency-groups]
dev = ["pytest>=9.0.2,<10", "ruff>=0.14.5,<0.15", "ty>=1.2.0,<2", "vulture>=2.14,<3", "prek>=0.5.7,<0.6"]

[tool.vulture]
paths = ["src", "tests"]
`;

const PREK_CONFIG = `default_install_hook_types: [pre-commit, pre-push]
repos:
  - repo: local
    hooks:
${PYTHON_VERIFY_STEPS.map(
  (cmd, i) =>
    `      - id: step-${i}\n        name: ${cmd}\n        entry: ${cmd}\n        language: system\n        pass_filenames: false\n        stages: [pre-push]`,
).join("\n")}
`;

const CI = `name: ci
on: [push, pull_request]
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  quality:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: astral-sh/setup-uv@v10
${PYTHON_VERIFY_STEPS.map((cmd) => `      - run: ${cmd}`).join("\n")}
`;

/** The scaffold a Python bootstrap PR lands. */
function pythonScaffold() {
  write("pyproject.toml", PYPROJECT);
  write(".python-version", "3.14.2\n");
  write(".pre-commit-config.yaml", PREK_CONFIG);
  write(".github/workflows/ci.yml", CI);
  write(".github/workflows/osv-scanner.yml", "uses: google/osv-scanner-action/x");
  write(".github/dependabot.yml", 'updates:\n  - package-ecosystem: "uv"\n');
  write(".github/ISSUE_TEMPLATE/task.md", "# Task");
  write("CLAUDE.md", "# Rules");
  write("tests/test_app.py", "def test_ok():\n    assert True\n");
}

async function check(id: GuardrailId) {
  return (await analyzeReadiness(dir)).checks.find((c) => c.id === id);
}

test("a root pyproject.toml makes the repo applicable as python", async () => {
  write("pyproject.toml", PYPROJECT);
  const r = await analyzeReadiness(dir);
  expect(r.applicable).toBe(true);
  expect(r.ecosystem).toBe("python");
  expect(await hasProjectManifest(dir)).toBe(true);
});

test("a pyproject.toml one or two levels down is detected; venvs are not roots", async () => {
  write("node_modules/x/pyproject.toml");
  write("venv/lib/pyproject.toml");
  write(".venv/pyproject.toml");
  expect((await analyzeReadiness(dir)).applicable).toBe(false);
  write("services/api/pyproject.toml");
  expect((await analyzeReadiness(dir)).ecosystem).toBe("python");
  write("backend/pyproject.toml");
  expect((await analyzeReadiness(dir)).ecosystem).toBe("python");
});

test.each([
  ["root package.json", "package.json", "js-ts"],
  ["root Cargo.toml", "Cargo.toml", "rust"],
  ["root Package.swift", "Package.swift", "swift"],
  ["deep package.json", "apps/web/package.json", "js-ts"],
  ["deep Package.swift", "ios/App/Package.swift", "swift"],
] as const)(
  "%s keeps its profile beside a nearer pyproject.toml",
  async (_name, manifest, ecosystem) => {
    write("pyproject.toml", PYPROJECT);
    write(manifest, manifest.endsWith("json") ? "{}" : '[package]\nname = "x"\n');
    expect((await analyzeReadiness(dir)).ecosystem).toBe(ecosystem);
  },
);

test.each([
  ["package.json", '{"scripts":{"test":"vitest"}}'],
  ["Cargo.toml", '[package]\nname = "x"\n'],
] as const)("a %s repo with a stray pyproject.toml has no pytest obligation", async (m, body) => {
  write("pyproject.toml", PYPROJECT);
  write(m, body);
  const r = await analyzeReadiness(dir);
  expect(r.ecosystem).not.toBe("python");
  expect(r.prescription).not.toContain("pytest");
  expect(r.prescription).not.toContain("uv ");
});

test("the Python guardrail set is the house-stack set", () => {
  expect(PYTHON_GUARDRAILS.map((g) => g.id).sort()).toEqual(
    [
      "pre_push_ci",
      "git_hooks",
      "type_checker",
      "linter",
      "formatter",
      "test_runner",
      "agent_instructions",
      "ci",
      "dependency_automation",
      "dependency_vuln_scan",
      "issue_templates",
      "dead_code_audit",
    ].sort() as ProfileGuardrailId[],
  );
});

test("a full python scaffold scores every guardrail present", async () => {
  pythonScaffold();
  equipHarness(dir);
  const r = await analyzeReadiness(dir);
  expect(r.ecosystem).toBe("python");
  expect(r.checks.filter((c) => !c.present).map((c) => c.id)).toEqual([]);
  expect(r.score).toBe(100);
  expect(r.prescription).toBe(""); // #4592: nothing to install → no list
  expect((await check("pre_push_ci"))?.evidence).toEqual(["prek/pre-commit (pre-push)"]);
  expect((await check("type_checker"))?.evidence).toContain("ty check");
  expect((await check("linter"))?.evidence).toContain("ruff check");
  expect((await check("formatter"))?.evidence).toEqual(["ruff format"]);
  expect((await check("test_runner"))?.evidence).toEqual(["pytest"]);
  expect((await check("dead_code_audit"))?.evidence).toEqual(["vulture"]);
});

test("dependencies and tool tables alone don't prove a tool runs", async () => {
  write("pyproject.toml", PYPROJECT);
  for (const id of ["test_runner", "dead_code_audit", "formatter", "pre_push_ci"] as const)
    expect((await check(id))?.present).toBe(false);
});

test("a pre-commit-stage-only config has git_hooks but not pre_push_ci", async () => {
  write("pyproject.toml", PYPROJECT);
  write(".pre-commit-config.yaml", "repos:\n  - repo: local\n    hooks:\n      - id: ruff-check\n");
  expect((await check("git_hooks"))?.present).toBe(true);
  expect((await check("pre_push_ci"))?.present).toBe(false);
  expect((await check("linter"))?.evidence).toEqual(["ruff check"]);
});

test("a ruff-format hook alone is a formatter, not a linter", async () => {
  write("pyproject.toml", PYPROJECT);
  write(".pre-commit-config.yaml", "repos:\n  - hooks:\n      - id: ruff-format\n");
  expect((await check("formatter"))?.present).toBe(true);
  expect((await check("linter"))?.present).toBe(false);
});

test("only .python-version is a toolchain pin", async () => {
  write("pyproject.toml", PYPROJECT);
  expect((await scanEcosystem(dir)).toolchainPins).toEqual([]);
  write(".python-version", "3.14.2\n");
  const scan = await scanEcosystem(dir);
  expect(scan.ecosystem).toBe("python");
  expect(scan.toolchainPins).toEqual([".python-version"]);
});

test("a bare pyproject prescribes the uv house stack", async () => {
  write("pyproject.toml", "[project]\nname = 'x'\n");
  const md = (await analyzeReadiness(dir)).prescription;
  for (const step of ["uv add --dev ruff", "uv add --dev ty", "uv add --dev pytest"])
    expect(md).toContain(`$ ${step}`);
  expect(md).toContain("$ uv add --dev vulture");
  expect(md).toContain('package-ecosystem: "uv"');
  expect(md).not.toMatch(/husky|cargo|swift/);
});

test("the bootstrap checklist covers every Python guardrail and the verify chain", () => {
  const list = bootstrapGuardrailChecklist("python", "npm");
  expect(list.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(PYTHON_GUARDRAILS.length);
  for (const step of PYTHON_VERIFY_STEPS) expect(list).toContain(`\`${step}\``);
  const line = (marker: string) => list.split("\n").find((l) => l.includes(marker));
  expect(line("stages: [pre-push]")).toContain("`uv run vulture`");
  expect(line("stages: [pre-push]")).not.toContain("pytest");
  expect(line("ci.yml")).toContain("`uv run pytest`");
  expect(list).toContain("pytest exits 5 when it collects no tests");
  expect(list).toContain("`pass_filenames: false`");
  expect(list).toContain("`always_run: true`");
});
