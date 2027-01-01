import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  normalizeRepositoryPaths,
  repositoryAllows,
  repositoryRoutePolicy,
  filterRepositoryEvent,
} from "../src/token-repositories";

test("repository policy: canonical aliases are exact grants and missing roots fail closed", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-policy-"));
  try {
    const a = join(root, "a"),
      sibling = join(root, "a-secret"),
      child = join(a, "child"),
      alias = join(root, "alias");
    mkdirSync(a);
    mkdirSync(child);
    mkdirSync(sibling);
    symlinkSync(a, alias);
    expect(normalizeRepositoryPaths([a, alias], root)).toEqual({ repoPaths: [a] });
    expect(normalizeRepositoryPaths([child], root)).toHaveProperty("error");
    expect(repositoryAllows([a], alias, root)).toBe(true);
    expect(repositoryAllows([a], child, root)).toBe(false);
    expect(repositoryAllows([a], sibling, root)).toBe(false);
    expect(repositoryAllows([], a, root)).toBe(false);
    rmSync(a, { recursive: true });
    expect(normalizeRepositoryPaths([a], root, [a])).toEqual({ repoPaths: [a] });
    expect(repositoryAllows([a], a, root)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repository policy: method and full leaf must match, including normalized separators", () => {
  const policy = (method: string, path: string) =>
    repositoryRoutePolicy(method, new URL(`http://localhost${path}`));
  expect(policy("POST", "/api/attention")).toEqual({ kind: "body" });
  expect(policy("GET", "/api/attention")).toBeNull();
  expect(policy("POST", "/api/attention/extra")).toBeNull();
  expect(policy("GET", "/api//sessions/abc/activity/")).toEqual({ kind: "session", id: "abc" });
  expect(policy("GET", "/api/sessions/abc/worktree/status")).toEqual({
    kind: "session",
    id: "abc",
  });
  // #4843: the Codex speed can raise costs, so a repository-limited token may not change it.
  for (const method of ["GET", "PUT"])
    expect(policy(method, "/api/sessions/abc/codex-speed")).toBeNull();
  // #4590: lasting steers are scoped to their session's repository.
  expect(policy("GET", "/api/sessions/abc/lasting-constraints")).toEqual({
    kind: "session",
    id: "abc",
  });
  expect(policy("DELETE", "/api/sessions/abc/lasting-constraints/c1")).toEqual({
    kind: "session",
    id: "abc",
  });
  // #3514: the plan read and the operator's plan edits are scoped to their session's repository.
  expect(policy("GET", "/api/sessions/abc/plan")).toEqual({ kind: "session", id: "abc" });
  expect(policy("POST", "/api/sessions/abc/plan-edits")).toEqual({ kind: "session", id: "abc" });
  expect(policy("GET", "/api/sessions/abc/plan/revisions")).toEqual({ kind: "session", id: "abc" });
  // #4126: review feedback is scoped to its session's repository; the pending map is filtered.
  expect(policy("GET", "/api/review-feedback/pending")).toEqual({ kind: "collection" });
  expect(policy("POST", "/api/sessions/abc/review-feedback/send")).toEqual({
    kind: "session",
    id: "abc",
  });
  expect(policy("POST", "/api/sessions/abc/review-feedback/dismiss")).toEqual({
    kind: "session",
    id: "abc",
  });
  // #4352: a keyed question answer and its receipt are scoped to their session's repository.
  expect(policy("POST", "/api/sessions/abc/question-answers")).toEqual({
    kind: "session",
    id: "abc",
  });
  expect(policy("GET", "/api/sessions/abc/question-answers/k1")).toEqual({
    kind: "session",
    id: "abc",
  });
  // Agent problem reports: the map is filtered, a dismiss is scoped to its session's repository.
  expect(policy("GET", "/api/agent-reports")).toEqual({ kind: "collection" });
  expect(policy("POST", "/api/agent-reports/abc/dismiss")).toEqual({ kind: "session", id: "abc" });
  expect(policy("GET", "/api/dispatches/k1")).toEqual({ kind: "dispatch", id: "k1" });
  expect(policy("DELETE", "/api/dispatches/k1")).toEqual({ kind: "dispatch", id: "k1" });
  for (const [method, path] of [
    ["POST", "/api/dispatches/k1"],
    ["GET", "/api/dispatches/k1/extra"],
    ["POST", "/api/settings"],
    ["GET", "/api/sessions/clear-merged"],
    ["POST", "/api/sessions/abc/constructor"],
    ["GET", "/api/sessions/abc/activity/extra"],
    ["POST", "/api/sessions/abc/queue/approve/extra"],
    ["POST", "/api/sessions/abc/hooks"],
    ["GET", "/api/sessions/abc/mcp"],
    ["GET", "/api/unknown"],
    ["GET", "/api/sessions%2fabc/activity"],
    ["POST", "/api/sessions/abc/plan"],
    ["GET", "/api/sessions/abc/plan-edits"],
    ["POST", "/api/sessions/abc/review-feedback"],
    ["POST", "/api/sessions/abc/review-feedback/send/extra"],
    ["GET", "/api/sessions/abc/review-feedback/send"],
    ["GET", "/api/sessions/abc/question-answers"],
    ["GET", "/api/sessions/abc/question-answers/k1/x"],
    ["POST", "/api/sessions/abc/question-answers/k1"],
    ["POST", "/api/review-feedback/pending"],
    ["GET", "/api/agent-reports/abc/dismiss"],
    ["POST", "/api/agent-reports/abc/dismiss/extra"],
    // #4293: a repository token cannot widen a session's tools.
    ["POST", "/api/sessions/abc/artifact"],
  ] as const)
    expect(policy(method, path)).toBeNull();
});

test("repository policy: unknown and unresolvable event shapes are not trusted", () => {
  const allowed = (id: string) => id === "own";
  expect(filterRepositoryEvent("session:status", { id: "own" }, allowed)).toBe(true);
  expect(filterRepositoryEvent("queue:update", { sessionId: "own" }, allowed)).toBe(true);
  expect(filterRepositoryEvent("session:status", { id: "other" }, allowed)).toBe(false);
  expect(filterRepositoryEvent("session:review-feedback", { id: "own" }, allowed)).toBe(true);
  expect(filterRepositoryEvent("session:review-feedback", { id: "other" }, allowed)).toBe(false);
  expect(filterRepositoryEvent("future:event", { id: "own" }, allowed)).toBe(false);
  expect(
    filterRepositoryEvent(
      "repo:leitrechner",
      { repoPath: "/private", leitrechnerStatus: { name: "Private machine" } },
      allowed,
    ),
  ).toBe(false);
  expect(filterRepositoryEvent("queue:update", { id: "own" }, allowed)).toBe(false);
});

test("repository policy: a session's artifacts reach only a token that may see the session (#3875)", () => {
  const allowed = (id: string) => id === "own";
  expect(filterRepositoryEvent("session:artifacts", { id: "own", artifacts: [] }, allowed)).toBe(
    true,
  );
  expect(filterRepositoryEvent("session:artifacts", { id: "other", artifacts: [] }, allowed)).toBe(
    false,
  );
});
