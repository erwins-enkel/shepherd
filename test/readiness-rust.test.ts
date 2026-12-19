import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { analyzeReadiness, RUST_GUARDRAILS, type GuardrailId } from "../src/readiness";
import { NO_HOLD } from "./readiness-harness-fixture";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shepherd-readiness-rust-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(rel: string, body = "") {
  const full = join(dir, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, body);
}

function present(id: GuardrailId, report: { checks: { id: GuardrailId; present: boolean }[] }) {
  return report.checks.find((c) => c.id === id)?.present ?? false;
}

function ids(report: { checks: { id: GuardrailId }[] }) {
  return report.checks.map((c) => c.id);
}

/** The CI-mirror hook pitwall itself ships (fmt + clippy + test), but at the pre-push stage. */
const CI_MIRROR =
  "#!/usr/bin/env bash\ncargo fmt --check\ncargo clippy --all-targets -- -D warnings\ncargo test\n";

/** Writes a pitwall-shaped Rust crate (root Cargo.toml) with the given hook file. */
function pitwallShaped(hook: string) {
  write("Cargo.toml", '[package]\nname = "pitwall"\nversion = "0.1.0"\nedition = "2021"\n');
  write("rustfmt.toml", "edition = 2021\n");
  write(hook, CI_MIRROR);
  write("CLAUDE.md", "# rules");
  write(
    ".github/workflows/ci.yml",
    "name: CI\njobs:\n  check:\n    steps:\n      - run: cargo test\n",
  );
  write("tests/smoke.rs", "#[test] fn ok() {}");
}

test("a repo with neither package.json nor Cargo.toml is not applicable, ecosystem null", async () => {
  write("main.py", "print()");
  const r = await analyzeReadiness(dir);
  expect(r.applicable).toBe(false);
  expect(r.ecosystem).toBe(null);
  expect(r.checks).toEqual([]);
  expect(r.score).toBe(0);
});

test("a Cargo.toml at the root makes the repo applicable as rust", async () => {
  write("Cargo.toml", '[package]\nname = "x"\n');
  const r = await analyzeReadiness(dir);
  expect(r.applicable).toBe(true);
  expect(r.ecosystem).toBe("rust");
});

test("a Cargo.toml one directory down is detected (mixed-stack root)", async () => {
  write("README.md", "# repo");
  write("engine/Cargo.toml", '[package]\nname = "engine"\n');
  const r = await analyzeReadiness(dir);
  expect(r.applicable).toBe(true);
  expect(r.ecosystem).toBe("rust");
});

test("the Rust guardrail set omits type_checker and lint_staged", async () => {
  write("Cargo.toml", '[package]\nname = "x"\n');
  const r = await analyzeReadiness(dir, NO_HOLD);
  expect(ids(r)).not.toContain("type_checker");
  expect(ids(r)).not.toContain("lint_staged");
  // lint_strictness is conditional on a linter, which a bare crate lacks.
  // + the 5 shared harness guardrails (#4594).
  expect(r.checks.length).toBe(RUST_GUARDRAILS.filter((g) => !g.applies).length + 5);
});

test("pitwall-shaped crate (pre-push CI mirror) scores its guardrails correctly", async () => {
  pitwallShaped(".githooks/pre-push");
  const r = await analyzeReadiness(dir);
  expect(r.ecosystem).toBe("rust");
  // rustfmt.toml → formatter; the hook running clippy → linter; cargo test → test_runner
  expect(present("formatter", r)).toBe(true);
  expect(present("linter", r)).toBe(true);
  expect(present("test_runner", r)).toBe(true);
  // .githooks/ dir → git_hooks; .githooks/pre-push → pre_push_ci
  expect(present("git_hooks", r)).toBe(true);
  expect(present("pre_push_ci", r)).toBe(true);
  // CLAUDE.md → agent_instructions; workflow → ci
  expect(present("agent_instructions", r)).toBe(true);
  expect(present("ci", r)).toBe(true);
  // none of these are configured → absent
  expect(present("dependency_automation", r)).toBe(false);
  expect(present("dead_code_audit", r)).toBe(false);
  expect(present("commit_lint", r)).toBe(false);
});

test("a pre-commit-only hook is git_hooks present but pre_push_ci absent (JS-consistent stage split)", async () => {
  pitwallShaped(".githooks/pre-commit");
  const r = await analyzeReadiness(dir);
  expect(present("git_hooks", r)).toBe(true);
  expect(present("pre_push_ci", r)).toBe(false);
});

test("dead_code_audit does NOT match on cargo-deny / deny.toml (license/advisory, not unused-code)", async () => {
  write("Cargo.toml", '[package]\nname = "x"\n');
  write("deny.toml", "[bans]\n");
  write(
    ".github/workflows/ci.yml",
    "name: CI\njobs:\n  deny:\n    steps:\n      - run: cargo deny check\n",
  );
  const r = await analyzeReadiness(dir);
  expect(present("dead_code_audit", r)).toBe(false);
});

test("dead_code_audit matches when cargo machete runs in the corpus", async () => {
  write("Cargo.toml", '[package]\nname = "x"\n');
  write(
    ".github/workflows/ci.yml",
    "name: CI\njobs:\n  m:\n    steps:\n      - run: cargo machete\n",
  );
  const r = await analyzeReadiness(dir);
  expect(present("dead_code_audit", r)).toBe(true);
});

test("dead_code_audit matches the nightly udeps invocation the prescription recommends", async () => {
  write("Cargo.toml", '[package]\nname = "x"\n');
  // udeps is nightly-only, so its real invocation carries a toolchain selector.
  write(
    ".github/workflows/ci.yml",
    "name: CI\njobs:\n  u:\n    steps:\n      - run: cargo +nightly udeps\n",
  );
  const r = await analyzeReadiness(dir);
  expect(present("dead_code_audit", r)).toBe(true);
});

test("git_hooks detects a cargo-husky dev-dependency", async () => {
  write("Cargo.toml", '[package]\nname = "x"\n\n[dev-dependencies]\ncargo-husky = "1"\n');
  const r = await analyzeReadiness(dir);
  expect(present("git_hooks", r)).toBe(true);
  const ev = r.checks.find((c) => c.id === "git_hooks")?.evidence ?? [];
  expect(ev).toContain("cargo-husky");
});

test("generated Rust CLAUDE.md is Rust-correct and free of JS tooling text", async () => {
  write("Cargo.toml", '[package]\nname = "bare"\n');
  const r = await analyzeReadiness(dir);
  // Rust prescriptions for the missing guardrails
  expect(r.prescription).toContain("rustup component add clippy");
  expect(r.prescription).toContain("rustup component add rustfmt");
  expect(r.prescription).toContain("cargo install cargo-machete");
  expect(r.prescription).toContain('package-ecosystem: "cargo"');
  expect(r.prescription).toContain("core.hooksPath");
  // No JS leakage — the crux of the four-maps-profile-driven fix
  expect(r.prescription).not.toContain(".prettierignore");
  expect(r.prescription.toLowerCase()).not.toContain("prettier");
  expect(r.prescription).not.toContain("lint-staged");
  expect(r.prescription).not.toContain("eslint");
  expect(r.prescription).not.toContain("tsc");
  // The posture section is profile-independent (issue #2015), so the cut must hold here too —
  // a regression would otherwise reach Rust repos unnoticed.
  expect(r.claudeMd).toContain("Fail closed");
  expect(r.claudeMd).not.toContain("Surgical changes");
});

test("a mixed repo with both Cargo.toml and package.json resolves to js-ts (no regression)", async () => {
  write("Cargo.toml", '[package]\nname = "native"\n');
  write("package.json", JSON.stringify({ name: "app", devDependencies: { typescript: "^6" } }));
  write("tsconfig.json", "{}");
  const r = await analyzeReadiness(dir);
  expect(r.ecosystem).toBe("js-ts");
  // The JS type_checker guardrail is back (js-ts profile), proving the JS path ran.
  expect(present("type_checker", r)).toBe(true);
});

test("the target repo is never executed — a bare crate still yields a scorecard", async () => {
  write("Cargo.toml", '[package]\nname = "x"\n');
  const r = await analyzeReadiness(dir, NO_HOLD);
  expect(r.applicable).toBe(true);
  expect(r.checks.every((c) => !c.present)).toBe(true);
  expect(r.score).toBe(0);
});

test("env_schema is JS/TS-only — never scored on a Rust crate, even with an env template", async () => {
  write("Cargo.toml", '[package]\nname = "x"\nversion = "0.1.0"\n');
  write(".env.example", "X=");
  write(".env.schema", "X=");
  const r = await analyzeReadiness(dir);
  expect(r.ecosystem).toBe("rust");
  expect(ids(r)).not.toContain("env_schema");
});

test("swallowed_errors is JS/TS-only — never scored on a Rust crate, even with an ESLint config", async () => {
  write("Cargo.toml", '[package]\nname = "x"\nversion = "0.1.0"\n');
  write(
    "eslint.config.js",
    'export default [{ rules: { "no-empty": "error", "no-floating-promises": "error" } }];',
  );
  const r = await analyzeReadiness(dir);
  expect(r.ecosystem).toBe("rust");
  expect(ids(r)).not.toContain("swallowed_errors");
});

// ── lint_strictness (#4153) ──

const strictCheck = (r: { checks: { id: GuardrailId; present: boolean; evidence: string[] }[] }) =>
  r.checks.find((c) => c.id === "lint_strictness");

test("lint_strictness is omitted when the crate has no clippy", async () => {
  write("Cargo.toml", '[package]\nname = "x"\n');
  write(".githooks/pre-push", "cargo test -- -D warnings\n");
  expect(strictCheck(await analyzeReadiness(dir))).toBeUndefined();
});

test("strict: clippy -- -D warnings in the hook → present", async () => {
  pitwallShaped(".githooks/pre-push");
  expect(strictCheck(await analyzeReadiness(dir))).toMatchObject({
    present: true,
    evidence: ["-D warnings"],
  });
});

test("strict: a [lints] / [workspace.lints] table or lints.workspace key → present", async () => {
  write(".githooks/pre-push", "cargo clippy --all-targets\n");
  for (const toml of [
    '[package]\nname = "x"\n\n[lints.clippy]\nunwrap_used = "deny"\n',
    '[workspace]\nmembers = ["a"]\n\n[workspace.lints.rust]\nunsafe_code = "forbid"\n',
    '[package]\nname = "a"\n\n[lints]\nworkspace = true\n',
    '[package]\nname = "a"\nlints.workspace = true\n',
  ]) {
    write("Cargo.toml", toml);
    expect(strictCheck(await analyzeReadiness(dir))).toMatchObject({
      present: true,
      evidence: ["Cargo.toml [lints]"],
    });
  }
});

test("lax: clippy without -D warnings or [lints] → absent, prescribed", async () => {
  write("Cargo.toml", '[package]\nname = "x"\n# not [lints]\n');
  write(".githooks/pre-push", "cargo clippy --all-targets\n");
  const r = await analyzeReadiness(dir);
  expect(strictCheck(r)).toMatchObject({ present: false, evidence: [] });
  expect(r.prescription).toContain("Strict clippy (-D warnings or a [lints] table)");
});

test.each([
  ["cargo audit", "run: cargo audit"],
  ["rustsec action", "uses: rustsec/audit-check@v2"],
  ["cargo deny check (all checks)", "run: cargo deny check"],
  ["cargo deny check with flags", "run: cargo deny check --hide-inclusion-graph"],
  ["cargo deny check advisories", "run: cargo deny --all-features check advisories"],
  ["osv-scanner", "uses: google/osv-scanner-action/x.yml@v2"],
] as const)("dependency_vuln_scan: %s → present", async (_n, step) => {
  write("Cargo.toml", '[package]\nname = "x"\n');
  write(".github/workflows/ci.yml", `jobs:\n  a:\n    steps:\n      - ${step}\n`);
  expect(present("dependency_vuln_scan", await analyzeReadiness(dir))).toBe(true);
});

test("dependency_vuln_scan: cargo deny check licenses alone is not a vuln scan", async () => {
  write("Cargo.toml", '[package]\nname = "x"\n');
  write(".github/workflows/ci.yml", "steps:\n  - run: cargo deny check licenses bans\n");
  const r = await analyzeReadiness(dir);
  expect(present("dependency_vuln_scan", r)).toBe(false);
  expect(r.prescription).toContain("osv-scanner");
});
