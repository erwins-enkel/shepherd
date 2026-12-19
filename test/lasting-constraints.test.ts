import { test, expect } from "bun:test";
import { SessionStore } from "../src/store";
import {
  LASTING_MAX_CHARS,
  LASTING_MAX_ITEMS,
  renderLastingContext,
  type LastingConstraint,
} from "../src/lasting-constraints";

const base = {
  name: "lasting",
  prompt: "do the thing",
  repoPath: "/r",
  baseBranch: "main",
  branch: "shepherd/lasting",
  worktreePath: "/r-wt",
  isolated: true,
  herdrSession: "default",
  herdrAgentId: "term_1",
};

function mk() {
  const s = new SessionStore(":memory:");
  const a = s.create(base);
  const b = s.create({ ...base, herdrAgentId: "term_2" });
  return { s, a, b };
}

const row = (text: string, i = 0): LastingConstraint => ({
  id: `c${i}`,
  sessionId: "s",
  text,
  createdAt: i,
});

test("renderLastingContext: no constraints → null", () => {
  expect(renderLastingContext([])).toBeNull();
});

test("renderLastingContext numbers the constraints in order", () => {
  const out = renderLastingContext([row("never touch src/a.ts", 1), row("German copy only", 2)]);
  expect(out).toContain("LASTING OPERATOR CONSTRAINTS");
  expect(out).toContain("\n1. never touch src/a.ts\n2. German copy only");
});

test("a full set of maximum-length constraints stays under Claude Code's 10,000-char cap", () => {
  const full = Array.from({ length: LASTING_MAX_ITEMS }, (_, i) =>
    row("x".repeat(LASTING_MAX_CHARS), i),
  );
  expect(renderLastingContext(full)!.length).toBeLessThan(10_000);
});

test("store: add/list oldest-first, insertion order on ties", () => {
  const { s, a } = mk();
  s.addLastingConstraint(a.id, "second", 2000);
  s.addLastingConstraint(a.id, "first", 1000);
  s.addLastingConstraint(a.id, "third", 2000);
  expect(s.listLastingConstraints(a.id).map((c) => c.text)).toEqual(["first", "second", "third"]);
});

test("store: cap refuses past LASTING_MAX_ITEMS", () => {
  const { s, a } = mk();
  for (let i = 0; i < LASTING_MAX_ITEMS; i++)
    expect(s.addLastingConstraint(a.id, `c${i}`)).not.toBeNull();
  expect(s.addLastingConstraint(a.id, "one too many")).toBeNull();
  expect(s.listLastingConstraints(a.id)).toHaveLength(LASTING_MAX_ITEMS);
});

test("store: remove is scoped to the session", () => {
  const { s, a, b } = mk();
  const c = s.addLastingConstraint(a.id, "keep")!;
  expect(s.listLastingConstraints(b.id)).toEqual([]);
  expect(s.removeLastingConstraint(b.id, c.id)).toBe(false);
  expect(s.listLastingConstraints(a.id)).toHaveLength(1);
  expect(s.removeLastingConstraint(a.id, c.id)).toBe(true);
  expect(s.removeLastingConstraint(a.id, c.id)).toBe(false);
  expect(s.listLastingConstraints(a.id)).toEqual([]);
});

test("store: pruning a session takes its lasting constraints with it", () => {
  const { s, a } = mk();
  s.addLastingConstraint(a.id, "gone with the session", 1000);
  s.archive(a.id);
  expect(s.pruneArchivedSessions({ maxAgeMs: 0, keepNewest: 0 })).toBeGreaterThan(0);
  expect(s.listLastingConstraints(a.id)).toEqual([]);
});
