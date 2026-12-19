import { test, expect } from "bun:test";
import {
  CHANGED_PATHS_CAP,
  DEFAULT_PROTECTED_PATHS,
  checkCommandScript,
  defaultProtectedPaths,
  effectiveProtectedPaths,
  matchProtectedPaths,
  protectedMatches,
} from "../src/protected-paths";

test("default globs match guardrail files at any depth", () => {
  const paths = [
    ".github/workflows/ci.yml",
    ".claude/rules/i18n.md",
    "scripts/check.sh",
    "scripts/check.sh.bak",
    "accept.test.ts",
    "test/login-acceptance.test.mjs",
    "docs/acceptance/flow.md",
    "scripts/eval-fingerprints.json",
    "src/github.ts",
    "test/accept.ts",
  ];
  expect(matchProtectedPaths(paths, DEFAULT_PROTECTED_PATHS)).toEqual([
    ".github/workflows/ci.yml",
    ".claude/rules/i18n.md",
    "scripts/check.sh",
    "accept.test.ts",
    "test/login-acceptance.test.mjs",
    "docs/acceptance/flow.md",
    "scripts/eval-fingerprints.json",
  ]);
});

test("matches are deduped and order-preserving", () => {
  expect(matchProtectedPaths([".github/a", ".github/a", "x"], [".github/**"])).toEqual([
    ".github/a",
  ]);
});

test("checkCommandScript finds a relative repo file", () => {
  expect(checkCommandScript("bash scripts/ci.sh")).toBe("scripts/ci.sh");
  expect(checkCommandScript("./check.sh --fast")).toBe("check.sh");
  expect(checkCommandScript("node 'scripts/x.mjs'")).toBe("scripts/x.mjs");
  expect(checkCommandScript("bun run check")).toBeNull();
  expect(checkCommandScript("/abs/x.sh")).toBeNull();
  expect(checkCommandScript("../x/y.sh")).toBeNull();
  expect(checkCommandScript("sh $HOME/x.sh")).toBeNull();
  expect(checkCommandScript(null)).toBeNull();
  expect(checkCommandScript("")).toBeNull();
});

test("default list adds the check script once", () => {
  expect(defaultProtectedPaths("bash scripts/ci.sh")).toEqual([
    ...DEFAULT_PROTECTED_PATHS,
    "scripts/ci.sh",
  ]);
  expect(defaultProtectedPaths("bash scripts/check.sh")).toEqual([...DEFAULT_PROTECTED_PATHS]);
  expect(defaultProtectedPaths(null)).toEqual([...DEFAULT_PROTECTED_PATHS]);
});

test("effective list: stored list wins, null falls back to the default", () => {
  expect(effectiveProtectedPaths({ protectedPaths: null, checkCommand: "./run.sh" })).toEqual([
    ...DEFAULT_PROTECTED_PATHS,
    "run.sh",
  ]);
  expect(effectiveProtectedPaths({ protectedPaths: [], checkCommand: "./run.sh" })).toEqual([]);
  expect(effectiveProtectedPaths({ protectedPaths: ["infra/**"], checkCommand: null })).toEqual([
    "infra/**",
  ]);
});

test("protectedMatches: unknown or capped paths → null (fail closed)", () => {
  expect(protectedMatches(null, DEFAULT_PROTECTED_PATHS)).toBeNull();
  const many = Array.from({ length: CHANGED_PATHS_CAP }, (_, i) => `src/f${i}.ts`);
  expect(protectedMatches(many, DEFAULT_PROTECTED_PATHS)).toBeNull();
  expect(protectedMatches(["src/a.ts"], DEFAULT_PROTECTED_PATHS)).toEqual([]);
});
