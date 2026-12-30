import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/store";
import { planGoSteer } from "../src/service";

const root = mkdtempSync(join(tmpdir(), "experiment-report-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const OPUS = "claude-opus-5-5";
const asst = (output: number, id: string) =>
  JSON.stringify({
    type: "assistant",
    isSidechain: false,
    requestId: id,
    timestamp: "2026-12-01T00:00:00.000Z",
    message: {
      role: "assistant",
      model: OPUS,
      content: [],
      usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 0 },
    },
  });
const user = (content: string) =>
  JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content } });

async function report(dbPath: string, projects: string): Promise<string> {
  const proc = Bun.spawn(
    ["bun", "scripts/experiment-report.ts", "superpowers-off-attended", "--md"],
    {
      env: { ...process.env, SHEPHERD_DB: dbPath, CLAUDE_PROJECTS_DIR: projects },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return out;
}

test("reports per-arm metrics from enrollments, usage, delivery facts, reviews and transcripts", async () => {
  const dbPath = join(root, "shepherd.db");
  new SessionStore(dbPath);
  const db = new Database(dbPath);
  const sessions = [
    { id: "c1", arm: "control", units: 4, ci: "success", verdict: "clean" },
    { id: "c2", arm: "control", units: 6, ci: "failure", verdict: "changes_requested" },
    { id: "t1", arm: "treatment", units: 3, ci: "success", verdict: "clean" },
    { id: "t2", arm: "treatment", units: 3.5, ci: "success", verdict: "clean" },
  ];
  for (const s of sessions) {
    db.run(
      `INSERT INTO prompt_experiment_arms (sessionId, experiment, arm, path, enrolledAt)
       VALUES (?, 'superpowers-off-attended', ?, 'plan-gate', 1000)`,
      [s.id, s.arm],
    );
    db.run(
      `INSERT INTO session_usage (sessionId, desig, repoPath, model, input, output, cacheRead,
         cacheWrite, total, weightedUnits, cacheReadUnits, messageCount, createdAt, archivedAt,
         snapshotAt, claudeSessionId)
       VALUES (?, ?, '/repo', ?, 0, 0, 0, 0, 0, ?, 0, 1, 1000, 2000, 2000, ?)`,
      [s.id, s.id, OPUS, s.units, `cs-${s.id}`],
    );
    db.run(
      `INSERT INTO delivery_facts (sessionId, repoPath, desig, prNumber, createdAt, prOpenedAt,
         firstCiConclusion, updatedAt)
       VALUES (?, '/repo', ?, 1, 1000, ?, ?, 2000)`,
      [s.id, s.id, 1000 + 30 * 60_000, s.ci],
    );
    db.run(
      `INSERT INTO reviewer_spawns (reviewerSessionId, taskSessionId, kind, worktreePath, spawnedAt,
         totalTokens, outcome)
       VALUES (?, ?, 'review', '/wt', 1500, 500, ?)`,
      [`r-${s.id}`, s.id, s.verdict],
    );
  }
  db.close();
  // One control session still has its transcript, with a Go steer splitting plan from execution.
  const projects = join(root, "projects");
  mkdirSync(join(projects, "-wt-c1"), { recursive: true });
  writeFileSync(
    join(projects, "-wt-c1", "cs-c1.jsonl"),
    [asst(100, "a"), user(planGoSteer(false)), asst(200, "b")].join("\n"),
  );

  const out = await report(dbPath, projects);
  expect(out).toContain("| sessions enrolled | 2 | 2 |  |");
  expect(out).toContain("task cost-units, geomean (n 2/2)");
  expect(out).toContain("exec-phase cost-units, geomean (n 1/0)");
  expect(out).toContain("| first CI red | 50.0% (1/2) | 0.0% (0/2) |");
  expect(out).toContain("| first critic verdict = changes | 50.0% (1/2) | 0.0% (0/2) |");
  expect(out).toContain("| minutes to PR, median | 30 | 30 |  |");
  expect(out).toContain("| critic runs ending in error | 0.0% (0/2) | 0.0% (0/2) |");
  expect(out).toContain("| plan-review runs ending in error | – | – |");
  expect(out).toContain("| plan-gate | control | 2 | 2 |");
});

test("a database without enrollments prints the empty state", async () => {
  const dbPath = join(root, "legacy.db");
  new Database(dbPath).close();
  expect(await report(dbPath, join(root, "none"))).toContain(
    'No sessions enrolled in "superpowers-off-attended" yet.',
  );
});
