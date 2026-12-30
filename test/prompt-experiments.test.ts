import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  armFor,
  parseEnabledExperiments,
  promptExperimentsView,
  toggleExperiment,
} from "../src/prompt-experiments";
import { SessionStore } from "../src/store";

const ids = Array.from(
  { length: 2000 },
  (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
);

test("armFor is deterministic per session", () => {
  for (const id of ids.slice(0, 50))
    expect(armFor(id, "superpowers-off-attended")).toBe(armFor(id, "superpowers-off-attended"));
});

test("armFor splits roughly 50/50", () => {
  const treated = ids.filter((id) => armFor(id, "superpowers-off-attended") === "treatment").length;
  expect(treated / ids.length).toBeGreaterThanOrEqual(0.45);
  expect(treated / ids.length).toBeLessThanOrEqual(0.55);
});

test("parseEnabledExperiments drops unknown ids and junk", () => {
  expect(parseEnabledExperiments(null)).toEqual([]);
  expect(parseEnabledExperiments("not json")).toEqual([]);
  expect(parseEnabledExperiments('{"superpowers-off-attended":true}')).toEqual([]);
  expect(parseEnabledExperiments('["nope","superpowers-off-attended"]')).toEqual([
    "superpowers-off-attended",
  ]);
});

test("toggleExperiment round-trips through the view", () => {
  const on = toggleExperiment(null, "superpowers-off-attended", true);
  expect(promptExperimentsView(on)).toEqual([{ id: "superpowers-off-attended", enabled: true }]);
  expect(toggleExperiment(on, "superpowers-off-attended", true)).toBe(on);
  const off = toggleExperiment(on, "superpowers-off-attended", false);
  expect(promptExperimentsView(off)).toEqual([{ id: "superpowers-off-attended", enabled: false }]);
});

test("store: first enrollment wins and prune honours the horizon", () => {
  const store = new SessionStore(":memory:");
  expect(store.getPromptExperimentArm("s1", "superpowers-off-attended")).toBeNull();
  store.enrollPromptExperiment({
    sessionId: "s1",
    experiment: "superpowers-off-attended",
    arm: "treatment",
    path: "autopilot",
    enrolledAt: 100,
  });
  store.enrollPromptExperiment({
    sessionId: "s1",
    experiment: "superpowers-off-attended",
    arm: "control",
    path: "attended",
    enrolledAt: 500,
  });
  expect(store.getPromptExperimentArm("s1", "superpowers-off-attended")).toBe("treatment");
  store.enrollPromptExperiment({
    sessionId: "s2",
    experiment: "superpowers-off-attended",
    arm: "control",
    path: "plan-gate",
    enrolledAt: 1000,
  });
  store.prunePromptExperimentArms(500);
  expect(store.getPromptExperimentArm("s1", "superpowers-off-attended")).toBeNull();
  expect(store.getPromptExperimentArm("s2", "superpowers-off-attended")).toBe("control");
});

test.each(["boosters", "self-review"])("retired %s: stored arms survive a reopen", (retired) => {
  const dir = mkdtempSync(join(tmpdir(), "prompt-experiments-"));
  try {
    const path = join(dir, "shepherd.db");
    new SessionStore(path);
    const raw = new Database(path);
    raw.run(
      "INSERT INTO prompt_experiment_arms (sessionId, experiment, arm, path, enrolledAt) VALUES ('s1', ?, 'treatment', 'plan-gate', 1)",
      [retired],
    );
    raw.close();
    new SessionStore(path);
    const reread = new Database(path, { readonly: true });
    const n = reread
      .query("SELECT COUNT(*) AS n FROM prompt_experiment_arms WHERE experiment = ?")
      .get(retired) as { n: number };
    reread.close();
    expect(n.n).toBe(1);
    expect(parseEnabledExperiments(JSON.stringify([retired, "superpowers-off-attended"]))).toEqual([
      "superpowers-off-attended",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
