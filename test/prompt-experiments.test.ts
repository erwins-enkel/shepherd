import { expect, test } from "bun:test";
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
    expect(armFor(id, "self-review")).toBe(armFor(id, "self-review"));
});

test("armFor splits roughly 50/50", () => {
  const treated = ids.filter((id) => armFor(id, "self-review") === "treatment").length;
  expect(treated / ids.length).toBeGreaterThanOrEqual(0.45);
  expect(treated / ids.length).toBeLessThanOrEqual(0.55);
});

test("parseEnabledExperiments drops unknown ids and junk", () => {
  expect(parseEnabledExperiments(null)).toEqual([]);
  expect(parseEnabledExperiments("not json")).toEqual([]);
  expect(parseEnabledExperiments('{"self-review":true}')).toEqual([]);
  expect(parseEnabledExperiments('["nope","self-review"]')).toEqual(["self-review"]);
});

test("toggleExperiment round-trips through the view", () => {
  const sp = { id: "superpowers-off-attended" as const, enabled: false };
  const on = toggleExperiment(null, "self-review", true);
  expect(promptExperimentsView(on)).toEqual([
    { id: "self-review", enabled: true },
    { id: "boosters", enabled: false },
    sp,
  ]);
  expect(toggleExperiment(on, "self-review", true)).toBe(on);
  const off = toggleExperiment(on, "self-review", false);
  expect(promptExperimentsView(off)).toEqual([
    { id: "self-review", enabled: false },
    { id: "boosters", enabled: false },
    sp,
  ]);
});

test("store: first enrollment wins and prune honours the horizon", () => {
  const store = new SessionStore(":memory:");
  expect(store.getPromptExperimentArm("s1", "self-review")).toBeNull();
  store.enrollPromptExperiment({
    sessionId: "s1",
    experiment: "self-review",
    arm: "treatment",
    path: "autopilot",
    enrolledAt: 100,
  });
  store.enrollPromptExperiment({
    sessionId: "s1",
    experiment: "self-review",
    arm: "control",
    path: "attended",
    enrolledAt: 500,
  });
  expect(store.getPromptExperimentArm("s1", "self-review")).toBe("treatment");
  store.enrollPromptExperiment({
    sessionId: "s2",
    experiment: "self-review",
    arm: "control",
    path: "plan-gate",
    enrolledAt: 1000,
  });
  store.prunePromptExperimentArms(500);
  expect(store.getPromptExperimentArm("s1", "self-review")).toBeNull();
  expect(store.getPromptExperimentArm("s2", "self-review")).toBe("control");
});
