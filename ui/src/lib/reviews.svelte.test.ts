import { test, expect, vi, beforeEach } from "vitest";
import type { ReviewVerdict, PlanGate, RepoConfig, ReviewerEnv } from "./types";

vi.mock("./api", () => ({
  getReviews: vi.fn(),
  getReviewingIds: vi.fn(),
  getPlanGates: vi.fn(),
  getPlanGatesInflight: vi.fn(),
  getRepoConfig: vi.fn(),
  putRepoConfig: vi.fn(),
  getAgentReports: vi.fn(),
}));

import { reviews, planGates, repoConfig, AgentReportStore } from "./reviews.svelte";
import {
  getReviews,
  getReviewingIds,
  getPlanGates,
  getPlanGatesInflight,
  getRepoConfig,
  putRepoConfig,
} from "./api";

/** Build a minimal RepoConfig with all required fields; override as needed. */
const rc = (overrides: Partial<RepoConfig> = {}): RepoConfig => ({
  criticEnabled: true,
  criticAllPrs: false,
  criticSmellLensEnabled: false,
  autoAddressEnabled: false,
  autopilotEnabled: false,
  autoDrainEnabled: false,
  autoMergeEnabled: false,
  buildQueueEnabled: false,
  planGateEnabled: false,
  draftMode: false,
  signoffAuthority: "human",
  sandboxProfile: "trusted",
  defaultModel: "inherit",
  defaultEffort: "inherit",
  maxAuto: 1,
  autoLabel: "shepherd:auto",
  usageCeilingPct: 80,
  repoMode: "forge",
  manualStepsIssueEnabled: false,
  claudeShipStewardDefer: false,
  preWarmEpicLandingCi: false,
  epicClaimAutoRelease: false,
  mergeWithoutCi: false,
  epicStacksEnabled: false,
  sharedBrowserEnabled: false,
  claudeAiConnectorsEnabled: false,
  browserAllowedHosts: [],
  hidden: false,
  pinned: false,
  previewStartScript: null,
  previewStartCommand: null,
  previewOpenMode: "ask",
  ...overrides,
});

const verdict = (id: string): ReviewVerdict => ({
  sessionId: id,
  headSha: "abc123",
  decision: "changes_requested",
  summary: "test summary",
  body: "test body",
  findings: [],
  addressRound: 0,
  addressCap: 3,
  finalRoundPending: false,
  finalRoundTimeoutMs: 900_000,
  updatedAt: 0,
});

const planGate = (id: string): PlanGate => ({
  sessionId: id,
  planHash: "abc123",
  decision: "approved",
  summary: "ok",
  body: "body",
  findings: [],
  round: 0,
  cap: 5,
  approved: true,
  plan: "PLAN",
  updatedAt: 0,
});

beforeEach(() => {
  reviews.map = {};
  reviews.reviewing = {};
  reviews.reviewerEnv = {};
  reviews.activity = {};
  reviews.held.map = {};
  planGates.map = {};
  planGates.reviewing = {};
  planGates.reviewerEnv = {};
  planGates.activity = {};
  planGates.held.map = {};
  repoConfig.enabled = {};
  repoConfig.autoAddress = {};
  repoConfig.autopilot = {};
  repoConfig.autoDrain = {};
  repoConfig.autoMerge = {};
  repoConfig.buildQueue = {};
  repoConfig.planGate = {};
  repoConfig.draftMode = {};
  repoConfig.allPrs = {};
  repoConfig.signoffAuthority = {};
  repoConfig.repoMode = {};
  repoConfig.sandboxProfile = {};
  repoConfig.defaultModel = {};
  repoConfig.defaultEffort = {};
  repoConfig.previewOpenMode = {};
  repoConfig.maxAuto = {};
  repoConfig.autoLabel = {};
  repoConfig.usageCeiling = {};
  repoConfig.confirmed = {};
  repoConfig.rowExists = {};
  repoConfig.settled = {};
  repoConfig.loaded = {};
  vi.clearAllMocks();
});

test("setReviewing toggles the in-flight flag", () => {
  reviews.setReviewing("s1", true);
  expect(reviews.isReviewing("s1")).toBe(true);
  reviews.setReviewing("s1", false);
  expect(reviews.isReviewing("s1")).toBe(false);
});

test("applying a verdict clears the reviewing flag", () => {
  reviews.setReviewing("s1", true);
  reviews.apply({ id: "s1", review: verdict("s1") });
  expect(reviews.isReviewing("s1")).toBe(false);
});

test("drop clears the reviewing flag", () => {
  reviews.setReviewing("s1", true);
  reviews.drop("s1");
  expect(reviews.isReviewing("s1")).toBe(false);
});

test("apply sets a verdict", () => {
  const v = verdict("s1");
  reviews.apply({ id: "s1", review: v });
  expect(reviews.map["s1"]).toBe(v);
});

test("apply with null removes the entry", () => {
  reviews.map = { s1: verdict("s1") };
  reviews.apply({ id: "s1", review: null });
  expect(reviews.map["s1"]).toBeUndefined();
});

test("drop removes an existing entry", () => {
  reviews.map = { s1: verdict("s1") };
  reviews.drop("s1");
  expect(reviews.map["s1"]).toBeUndefined();
});

test("drop is a no-op for unknown id", () => {
  reviews.map = { s1: verdict("s1") };
  reviews.drop("s2");
  expect(reviews.map["s1"]).toBeDefined();
});

test("setActivity records the critic's latest tool-use", () => {
  reviews.setActivity("s1", "$ git diff main...HEAD");
  expect(reviews.activityFor("s1")).toBe("$ git diff main...HEAD");
});

test("activityFor returns null for an unknown id", () => {
  expect(reviews.activityFor("nope")).toBeNull();
});

test("ending the review (setReviewing false) clears its live activity", () => {
  reviews.setReviewing("s1", true);
  reviews.setActivity("s1", "read review.ts");
  reviews.setReviewing("s1", false);
  expect(reviews.activityFor("s1")).toBeNull();
});

test("applying a verdict clears the live activity too", () => {
  reviews.setReviewing("s1", true);
  reviews.setActivity("s1", "read review.ts");
  reviews.apply({ id: "s1", review: verdict("s1") });
  expect(reviews.activityFor("s1")).toBeNull();
});

test("setActivity ignores an unchanged value (no reactive churn)", () => {
  reviews.setActivity("s1", "$ git log");
  const before = reviews.activity;
  reviews.setActivity("s1", "$ git log"); // identical → same object reference kept
  expect(reviews.activity).toBe(before);
});

// ── review activity feed: rolling window + staleness invariant ──────────────
// No line from a prior run or from before a reconnect may leak into a later in-flight preview.
// Guaranteed by three reset points, verified below for BOTH stores: start (OFF→ON), end
// (ON→OFF), and bootstrap/resync.

test("reviews activityFeed accumulates distinct lines newest-last, capped at 2", () => {
  reviews.setReviewing("s1", true);
  for (const l of ["a", "b", "c", "d", "e"]) reviews.setActivity("s1", l);
  expect(reviews.activityFeed("s1")).toEqual(["d", "e"]); // older lines dropped (cap MAX_ACTIVITY_LINES)
  expect(reviews.activityFor("s1")).toBe("e"); // badge tooltip = newest line
});

test("reviews activityFeed dedups a repeated last line", () => {
  reviews.setActivity("s1", "a");
  reviews.setActivity("s1", "a");
  reviews.setActivity("s1", "b");
  expect(reviews.activityFeed("s1")).toEqual(["a", "b"]);
});

test("reviews activityFeed returns [] for an unknown id", () => {
  expect(reviews.activityFeed("nope")).toEqual([]);
});

test("reviews: starting a review resets a leftover feed (defensive against a missed end-clear)", () => {
  // straggler feed present while NOT reviewing (a missed end-clear from a prior run)
  reviews.setActivity("s1", "stale-from-prior-run");
  expect(reviews.activityFeed("s1")).toEqual(["stale-from-prior-run"]);
  reviews.setReviewing("s1", true); // OFF→ON must wipe it — a new run starts empty
  expect(reviews.activityFeed("s1")).toEqual([]);
});

test("reviews: drop clears the live activity feed", () => {
  reviews.setReviewing("s1", true);
  reviews.setActivity("s1", "read x");
  reviews.drop("s1");
  expect(reviews.activityFeed("s1")).toEqual([]);
});

test("reviews.load wipes any stale feed, even for a still-in-flight id", async () => {
  reviews.setReviewing("s7", true);
  reviews.setActivity("s7", "line from before the resync");
  vi.mocked(getReviews).mockResolvedValue({});
  vi.mocked(getReviewingIds).mockResolvedValue([
    { id: "s7", provider: "codex", model: "gpt-5.5", effort: "high" },
  ]); // snapshot: s7 still in flight
  await reviews.load();
  expect(reviews.isReviewing("s7")).toBe(true); // still in flight…
  expect(reviews.reviewerEnvFor("s7")).toEqual({
    provider: "codex",
    model: "gpt-5.5",
    effort: "high",
  });
  expect(reviews.activityFeed("s7")).toEqual([]); // …but feed wiped; rebuilds from live events
});

test("reviews.setReviewing caches, refreshes, and clears the critic reviewer env", () => {
  reviews.setReviewing("ce", true, { provider: "claude", model: "opus", effort: "high" });
  reviews.setActivity("ce", "read review.ts");
  expect(reviews.reviewerEnvFor("ce")).toEqual({
    provider: "claude",
    model: "opus",
    effort: "high",
  });

  reviews.setReviewing("ce", true, { provider: "codex", model: "gpt-5.5", effort: "low" });

  expect(reviews.reviewerEnvFor("ce")).toEqual({
    provider: "codex",
    model: "gpt-5.5",
    effort: "low",
  });
  expect(reviews.activityFeed("ce")).toEqual(["read review.ts"]);
  reviews.setReviewing("ce", false);
  expect(reviews.reviewerEnvFor("ce")).toBeNull();
});

// ── plan-gate activity feed: mirrors ReviewsStore ──────────────────────────

test("planGates activityFeed accumulates, dedups, and resets on the ON→OFF transition", () => {
  planGates.applyReviewing("p1", true);
  planGates.setActivity("p1", "read plan");
  planGates.setActivity("p1", "read plan"); // dedup
  planGates.setActivity("p1", "$ git diff");
  expect(planGates.activityFeed("p1")).toEqual(["read plan", "$ git diff"]);
  planGates.applyReviewing("p1", false); // end → clear
  expect(planGates.activityFeed("p1")).toEqual([]);
});

test("planGates: a leftover feed is wiped when a new review starts", () => {
  planGates.setActivity("p1", "stale"); // straggler while not reviewing
  planGates.applyReviewing("p1", true); // OFF→ON must wipe it
  expect(planGates.activityFeed("p1")).toEqual([]);
});

test("planGates: applying a verdict clears the feed", () => {
  planGates.applyReviewing("p1", true);
  planGates.setActivity("p1", "read plan");
  planGates.apply("p1", planGate("p1"));
  expect(planGates.activityFeed("p1")).toEqual([]);
});

test("planGates: drop clears the feed", () => {
  planGates.applyReviewing("p1", true);
  planGates.setActivity("p1", "read plan");
  planGates.drop("p1");
  expect(planGates.activityFeed("p1")).toEqual([]);
});

test("planGates.load wipes any stale feed, even for a still-in-flight id", async () => {
  planGates.applyReviewing("p9", true);
  planGates.setActivity("p9", "line before resync");
  vi.mocked(getPlanGates).mockResolvedValue({});
  vi.mocked(getPlanGatesInflight).mockResolvedValue([
    { id: "p9", provider: "claude", model: "opus", effort: "high" },
  ]);
  await planGates.load();
  expect(planGates.isReviewing("p9")).toBe(true);
  expect(planGates.activityFeed("p9")).toEqual([]);
});

test("planGates.applyReviewing caches reviewer env and refreshes on a redundant true", () => {
  planGates.applyReviewing("pe", true, { provider: "claude", model: "opus", effort: "high" });
  expect(planGates.reviewerEnvFor("pe")).toEqual({
    provider: "claude",
    model: "opus",
    effort: "high",
  });
  // A redundant `true` (no transition) must still refresh the identity.
  planGates.applyReviewing("pe", true, { provider: "codex", model: "gpt-5.5", effort: "low" });
  expect(planGates.reviewerEnvFor("pe")).toEqual({
    provider: "codex",
    model: "gpt-5.5",
    effort: "low",
  });
  // End clears it.
  planGates.applyReviewing("pe", false);
  expect(planGates.reviewerEnvFor("pe")).toBeNull();
});

test("repoConfig.isEnabled returns true for unknown repo (default-on)", () => {
  expect(repoConfig.isEnabled("/some/unknown/repo")).toBe(true);
});

test("repoConfig.isEnabled reflects set value", () => {
  repoConfig.enabled = { "/repo": false };
  expect(repoConfig.isEnabled("/repo")).toBe(false);
});

test("repoConfig.toggle flips enabled state", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ criticEnabled: false }));
  repoConfig.enabled = { "/repo": true };
  await repoConfig.toggle("/repo");
  expect(repoConfig.isEnabled("/repo")).toBe(false);
});

test("repoConfig.toggle defaults to false when state unknown (default-on)", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ criticEnabled: false }));
  // unknown repo → isEnabled returns true → toggle should flip to false
  await repoConfig.toggle("/new-repo");
  expect(repoConfig.isEnabled("/new-repo")).toBe(false);
});

test("reviews.load populates map and in-flight ids from api", async () => {
  const v = verdict("s2");
  vi.mocked(getReviews).mockResolvedValue({ s2: v });
  vi.mocked(getReviewingIds).mockResolvedValue([
    { id: "s3", provider: "claude", model: "opus", effort: "high" },
  ]);
  await reviews.load();
  expect(reviews.map["s2"]).toEqual(v);
  expect(reviews.isReviewing("s3")).toBe(true);
  expect(reviews.reviewerEnvFor("s3")).toEqual({
    provider: "claude",
    model: "opus",
    effort: "high",
  });
});

test("repoConfig.ensure fetches and caches", async () => {
  vi.mocked(getRepoConfig).mockResolvedValue(rc({ criticEnabled: false }));
  await repoConfig.ensure("/repo");
  expect(repoConfig.isEnabled("/repo")).toBe(false);
  expect(repoConfig.isConfigLoaded("/repo")).toBe(true);
  // second call should NOT fetch again
  await repoConfig.ensure("/repo");
  expect(getRepoConfig).toHaveBeenCalledTimes(1);
});

test("repoConfig.ensure dedupes concurrent fetches", async () => {
  let resolveConfig: (config: RepoConfig) => void = () => {};
  vi.mocked(getRepoConfig).mockReturnValue(
    new Promise((resolve) => {
      resolveConfig = resolve;
    }),
  );
  const first = repoConfig.ensure("/repo");
  const second = repoConfig.ensure("/repo");
  expect(getRepoConfig).toHaveBeenCalledTimes(1);
  resolveConfig(rc({ previewOpenMode: "tab" }));
  await expect(first).resolves.toBe(true);
  await expect(second).resolves.toBe(true);
  expect(repoConfig.previewOpenModeForLoaded("/repo")).toBe("tab");
});

test("repoConfig preview open mode requires a successful load", async () => {
  expect(repoConfig.previewOpenModeFor("/repo")).toBe("ask");
  expect(repoConfig.previewOpenModeForLoaded("/repo")).toBeNull();
  vi.mocked(getRepoConfig).mockResolvedValue(rc({ previewOpenMode: "inline" }));
  await repoConfig.ensure("/repo");
  expect(repoConfig.previewOpenModeForLoaded("/repo")).toBe("inline");
});

test("repoConfig failed ensure settles and falls back to ask for preview mode", async () => {
  vi.mocked(getRepoConfig).mockRejectedValueOnce(new Error("network"));
  await expect(repoConfig.ensure("/repo")).resolves.toBe(false);
  expect(repoConfig.isConfigSettled("/repo")).toBe(true);
  expect(repoConfig.isConfigLoaded("/repo")).toBe(false);
  expect(repoConfig.previewOpenModeForLoaded("/repo")).toBe("ask");
});

test("repoConfig successful PUT marks loaded after a failed GET", async () => {
  vi.mocked(getRepoConfig).mockRejectedValueOnce(new Error("network"));
  await repoConfig.ensure("/repo");
  expect(repoConfig.isConfigLoaded("/repo")).toBe(false);
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ previewOpenMode: "tab" }));
  await repoConfig.setPreviewOpenMode("/repo", "tab");
  expect(repoConfig.isConfigLoaded("/repo")).toBe(true);
  expect(repoConfig.previewOpenModeForLoaded("/repo")).toBe("tab");
});

test("repoConfig.isAllPrsEnabled defaults to false for unknown repo", () => {
  expect(repoConfig.isAllPrsEnabled("/unknown")).toBe(false);
});

test("repoConfig.toggleAllPrs flips the flag and sends only that field", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ criticAllPrs: true }));
  repoConfig.allPrs = { "/repo": false };
  await repoConfig.toggleAllPrs("/repo");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { criticAllPrs: true });
  expect(repoConfig.isAllPrsEnabled("/repo")).toBe(true);
});

test("repoConfig.toggleAllPrs reverts on error", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.allPrs = { "/repo": true };
  await repoConfig.toggleAllPrs("/repo");
  expect(repoConfig.isAllPrsEnabled("/repo")).toBe(true); // reverted to prev
});

test("repoConfig.sharedBrowserOn defaults to false for unknown repo", () => {
  expect(repoConfig.sharedBrowserOn("/unknown")).toBe(false);
});

test("repoConfig.toggleSharedBrowser flips the flag and sends only that field", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ sharedBrowserEnabled: true }));
  repoConfig.sharedBrowser = { "/repo": false };
  await repoConfig.toggleSharedBrowser("/repo");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { sharedBrowserEnabled: true });
  expect(repoConfig.sharedBrowserOn("/repo")).toBe(true);
});

test("repoConfig.toggleSharedBrowser reverts on error", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.sharedBrowser = { "/repo": true };
  await repoConfig.toggleSharedBrowser("/repo");
  expect(repoConfig.sharedBrowserOn("/repo")).toBe(true); // reverted to prev
});

test("repoConfig.claudeAiConnectorsOn defaults to false for unknown repo", () => {
  expect(repoConfig.claudeAiConnectorsOn("/unknown")).toBe(false);
});

test("repoConfig.toggleClaudeAiConnectors flips the flag and hands back the restart counts", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue({
    ...rc({ claudeAiConnectorsEnabled: true }),
    connectorRestart: { now: 2, later: 1 },
  });
  repoConfig.claudeAiConnectors = { "/repo": false };
  const restart = await repoConfig.toggleClaudeAiConnectors("/repo");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { claudeAiConnectorsEnabled: true });
  expect(repoConfig.claudeAiConnectorsOn("/repo")).toBe(true);
  expect(restart).toEqual({ now: 2, later: 1 });
});

test("repoConfig.toggleClaudeAiConnectors reverts on error and reports no restart", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.claudeAiConnectors = { "/repo": true };
  expect(await repoConfig.toggleClaudeAiConnectors("/repo")).toBeNull();
  expect(repoConfig.claudeAiConnectorsOn("/repo")).toBe(true); // reverted to prev
});

test("repoConfig allowlists default to null (unlimited) for an unknown repo (#3780)", () => {
  expect(repoConfig.pluginAllowlistFor("/unknown")).toBeNull();
  expect(repoConfig.skillAllowlistFor("/unknown")).toBeNull();
});

test("repoConfig.setPluginAllowlist sends the list and ingests the answer (#3780)", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ pluginAllowlist: ["a@x"], skillAllowlist: [] }));
  await repoConfig.setPluginAllowlist("/repo", ["a@x"]);
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { pluginAllowlist: ["a@x"] });
  expect(repoConfig.pluginAllowlistFor("/repo")).toEqual(["a@x"]);
  expect(repoConfig.skillAllowlistFor("/repo")).toEqual([]);
});

test("repoConfig.setSkillAllowlist reverts on error (#3780)", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.skillAllowlist = { "/repo": ["tdd"] };
  await repoConfig.setSkillAllowlist("/repo", null);
  expect(repoConfig.skillAllowlistFor("/repo")).toEqual(["tdd"]);
});

test("repoConfig.isAutoAddressEnabled defaults to false for unknown repo", () => {
  expect(repoConfig.isAutoAddressEnabled("/unknown")).toBe(false);
});

test("repoConfig.ensure caches the auto-address flag too", async () => {
  vi.mocked(getRepoConfig).mockResolvedValue(rc({ autoAddressEnabled: true }));
  await repoConfig.ensure("/repo");
  expect(repoConfig.isAutoAddressEnabled("/repo")).toBe(true);
});

test("repoConfig.toggleAutoAddress flips the flag and sends only that field", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ autoAddressEnabled: true }));
  repoConfig.autoAddress = { "/repo": false };
  await repoConfig.toggleAutoAddress("/repo");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { autoAddressEnabled: true });
  expect(repoConfig.isAutoAddressEnabled("/repo")).toBe(true);
});

test("repoConfig.toggle sends only the criticEnabled field", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ criticEnabled: false }));
  repoConfig.enabled = { "/repo": true };
  await repoConfig.toggle("/repo");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { criticEnabled: false });
});

test("repoConfig.isAutopilotEnabled defaults to false for unknown repo", () => {
  expect(repoConfig.isAutopilotEnabled("/unknown")).toBe(false);
});

test("repoConfig.isAutopilotEnabled reflects set value", () => {
  repoConfig.autopilot = { "/repo": true };
  expect(repoConfig.isAutopilotEnabled("/repo")).toBe(true);
});

test("repoConfig.ensure caches the autopilot flag too", async () => {
  vi.mocked(getRepoConfig).mockResolvedValue(rc({ autopilotEnabled: true }));
  await repoConfig.ensure("/repo");
  expect(repoConfig.isAutopilotEnabled("/repo")).toBe(true);
});

test("repoConfig.toggleAutopilot flips the flag and sends only that field", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ autopilotEnabled: true }));
  repoConfig.autopilot = { "/repo": false };
  await repoConfig.toggleAutopilot("/repo");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { autopilotEnabled: true });
  expect(repoConfig.isAutopilotEnabled("/repo")).toBe(true);
});

test("repoConfig.toggleAutopilot reverts on error", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.autopilot = { "/repo": true };
  await repoConfig.toggleAutopilot("/repo");
  expect(repoConfig.isAutopilotEnabled("/repo")).toBe(true); // reverted to prev
});

// ── drain config getters / defaults ────────────────────────────────────────

test("repoConfig.isAutoDrainEnabled defaults to false for unknown repo", () => {
  expect(repoConfig.isAutoDrainEnabled("/unknown")).toBe(false);
});

test("repoConfig.maxAutoFor defaults to 1 for unknown repo", () => {
  expect(repoConfig.maxAutoFor("/unknown")).toBe(1);
});

test("repoConfig.autoLabelFor defaults to shepherd:auto for unknown repo", () => {
  expect(repoConfig.autoLabelFor("/unknown")).toBe("shepherd:auto");
});

test("repoConfig.usageCeilingFor defaults to 80 for unknown repo", () => {
  expect(repoConfig.usageCeilingFor("/unknown")).toBe(80);
});

test("repoConfig.ensure caches all drain fields", async () => {
  vi.mocked(getRepoConfig).mockResolvedValue(
    rc({ autoDrainEnabled: true, maxAuto: 3, autoLabel: "my-label", usageCeilingPct: 70 }),
  );
  await repoConfig.ensure("/repo");
  expect(repoConfig.isAutoDrainEnabled("/repo")).toBe(true);
  expect(repoConfig.maxAutoFor("/repo")).toBe(3);
  expect(repoConfig.autoLabelFor("/repo")).toBe("my-label");
  expect(repoConfig.usageCeilingFor("/repo")).toBe(70);
});

test("repoConfig.toggleAutoDrain flips the flag and sends only that field", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ autoDrainEnabled: true }));
  repoConfig.autoDrain = { "/repo": false };
  await repoConfig.toggleAutoDrain("/repo");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { autoDrainEnabled: true });
  expect(repoConfig.isAutoDrainEnabled("/repo")).toBe(true);
});

test("repoConfig.toggleAutoDrain reverts on error", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.autoDrain = { "/repo": true };
  await repoConfig.toggleAutoDrain("/repo");
  expect(repoConfig.isAutoDrainEnabled("/repo")).toBe(true); // reverted
});

test("repoConfig.setMaxAuto updates the value", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ maxAuto: 5 }));
  await repoConfig.setMaxAuto("/repo", 5);
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { maxAuto: 5 });
  expect(repoConfig.maxAutoFor("/repo")).toBe(5);
});

test("repoConfig.setAutoLabel updates the label", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ autoLabel: "custom" }));
  await repoConfig.setAutoLabel("/repo", "custom");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { autoLabel: "custom" });
  expect(repoConfig.autoLabelFor("/repo")).toBe("custom");
});

test("repoConfig.setCheckCommand sets and clears the stop-gate check (#4583)", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ checkCommand: "make check" }));
  await repoConfig.setCheckCommand("/repo", "  make check ");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { checkCommand: "make check" });
  expect(repoConfig.checkCommandFor("/repo")).toBe("make check");
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ checkCommand: null }));
  await repoConfig.setCheckCommand("/repo", "   ");
  expect(putRepoConfig).toHaveBeenLastCalledWith("/repo", { checkCommand: null });
  expect(repoConfig.checkCommandFor("/repo")).toBe("");
});

test("repoConfig.setUsageCeiling updates the threshold", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ usageCeilingPct: 60 }));
  await repoConfig.setUsageCeiling("/repo", 60);
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { usageCeilingPct: 60 });
  expect(repoConfig.usageCeilingFor("/repo")).toBe(60);
});

test("repoConfig.setMaxAuto reverts on error", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.maxAuto = { "/repo": 3 };
  await repoConfig.setMaxAuto("/repo", 7);
  expect(repoConfig.maxAutoFor("/repo")).toBe(3); // reverted
});

test("repoConfig.setAutoLabel reverts on error", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.autoLabel = { "/repo": "shepherd:auto" };
  await repoConfig.setAutoLabel("/repo", "custom-label");
  expect(repoConfig.autoLabelFor("/repo")).toBe("shepherd:auto"); // reverted
});

test("repoConfig.setUsageCeiling reverts on error", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.usageCeiling = { "/repo": 80 };
  await repoConfig.setUsageCeiling("/repo", 50);
  expect(repoConfig.usageCeilingFor("/repo")).toBe(80); // reverted
});

// ── draft mode ─────────────────────────────────────────────────────────────

test("repoConfig.isDraftModeEnabled defaults to false for unknown repo", () => {
  expect(repoConfig.isDraftModeEnabled("/unknown")).toBe(false);
});

test("repoConfig.signoffAuthorityFor defaults to human for unknown repo", () => {
  expect(repoConfig.signoffAuthorityFor("/unknown")).toBe("human");
});

test("repoConfig.ensure caches draftMode and signoffAuthority", async () => {
  vi.mocked(getRepoConfig).mockResolvedValue(rc({ draftMode: true, signoffAuthority: "critic" }));
  await repoConfig.ensure("/repo");
  expect(repoConfig.isDraftModeEnabled("/repo")).toBe(true);
  expect(repoConfig.signoffAuthorityFor("/repo")).toBe("critic");
});

test("repoConfig.setMergeMode writes both fields for every mode", async () => {
  for (const [mode, patch] of [
    ["manual", { draftMode: false, autoMergeEnabled: false }],
    ["draft", { draftMode: true, autoMergeEnabled: false }],
    ["auto", { draftMode: false, autoMergeEnabled: true }],
  ] as const) {
    vi.mocked(putRepoConfig).mockClear();
    vi.mocked(putRepoConfig).mockResolvedValue(rc(patch));
    await repoConfig.setMergeMode("/repo", mode);
    expect(putRepoConfig).toHaveBeenCalledWith("/repo", patch);
    expect(repoConfig.isDraftModeEnabled("/repo")).toBe(patch.draftMode);
    expect(repoConfig.isAutoMergeEnabled("/repo")).toBe(patch.autoMergeEnabled);
  }
});

test("repoConfig.setMergeMode draft with the Critic off sets a Critic sign-off to human", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(
    rc({ criticEnabled: false, draftMode: true, signoffAuthority: "human" }),
  );
  repoConfig.enabled = { "/repo": false };
  repoConfig.signoffAuthority = { "/repo": "either" };
  await repoConfig.setMergeMode("/repo", "draft");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", {
    draftMode: true,
    autoMergeEnabled: false,
    signoffAuthority: "human",
  });
  expect(repoConfig.signoffAuthorityFor("/repo")).toBe("human");
});

test("repoConfig.setMergeMode keeps a Critic sign-off while the Critic is on", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ draftMode: true, signoffAuthority: "critic" }));
  repoConfig.enabled = { "/repo": true };
  repoConfig.signoffAuthority = { "/repo": "critic" };
  await repoConfig.setMergeMode("/repo", "draft");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { draftMode: true, autoMergeEnabled: false });
});

test("repoConfig.setMergeMode draft with Claude Code Review on sets a Critic-only sign-off to human (#4147)", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ draftMode: true, signoffAuthority: "human" }));
  repoConfig.enabled = { "/repo": true };
  repoConfig.claudeReviewSkipsCritic = { "/repo": true };
  repoConfig.signoffAuthority = { "/repo": "critic" };
  await repoConfig.setMergeMode("/repo", "draft");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", {
    draftMode: true,
    autoMergeEnabled: false,
    signoffAuthority: "human",
  });
  // "either" still lets a human sign off, so it is kept
  vi.mocked(putRepoConfig).mockClear();
  repoConfig.signoffAuthority = { "/repo": "either" };
  await repoConfig.setMergeMode("/repo", "draft");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { draftMode: true, autoMergeEnabled: false });
  repoConfig.claudeReviewSkipsCritic = {};
});

test("repoConfig.setMergeMode restores both fields when the PUT fails", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.draftMode = { "/repo": true };
  repoConfig.autoMerge = { "/repo": false };
  await repoConfig.setMergeMode("/repo", "auto");
  expect(repoConfig.isDraftModeEnabled("/repo")).toBe(true);
  expect(repoConfig.isAutoMergeEnabled("/repo")).toBe(false);
});

test("repoConfig.toggle off under a Critic sign-off in Draft falls back to human", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(
    rc({ criticEnabled: false, draftMode: true, signoffAuthority: "human" }),
  );
  repoConfig.enabled = { "/repo": true };
  repoConfig.draftMode = { "/repo": true };
  repoConfig.signoffAuthority = { "/repo": "critic" };
  expect(await repoConfig.toggle("/repo")).toBe(true);
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", {
    criticEnabled: false,
    signoffAuthority: "human",
  });
  expect(repoConfig.signoffAuthorityFor("/repo")).toBe("human");
});

test("repoConfig.toggle off leaves the sign-off alone when nothing needs the Critic", async () => {
  for (const [draft, authority] of [
    [true, "human"],
    [false, "critic"],
  ] as const) {
    vi.mocked(putRepoConfig).mockClear();
    vi.mocked(putRepoConfig).mockResolvedValue(rc({ criticEnabled: false }));
    repoConfig.enabled = { "/repo": true };
    repoConfig.draftMode = { "/repo": draft };
    repoConfig.signoffAuthority = { "/repo": authority };
    expect(await repoConfig.toggle("/repo")).toBe(false);
    expect(putRepoConfig).toHaveBeenCalledWith("/repo", { criticEnabled: false });
  }
});

test("repoConfig.toggle reports no fallback when the PUT fails", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.enabled = { "/repo": true };
  repoConfig.draftMode = { "/repo": true };
  repoConfig.signoffAuthority = { "/repo": "either" };
  expect(await repoConfig.toggle("/repo")).toBe(false);
  expect(repoConfig.signoffAuthorityFor("/repo")).toBe("either"); // reverted
  expect(repoConfig.isEnabled("/repo")).toBe(true);
});

test("repoConfig.setSignoffAuthority updates the value", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ signoffAuthority: "either" }));
  await repoConfig.setSignoffAuthority("/repo", "either");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { signoffAuthority: "either" });
  expect(repoConfig.signoffAuthorityFor("/repo")).toBe("either");
});

test("repoConfig.setSignoffAuthority reverts on error", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.signoffAuthority = { "/repo": "human" };
  await repoConfig.setSignoffAuthority("/repo", "critic");
  expect(repoConfig.signoffAuthorityFor("/repo")).toBe("human"); // reverted
});

// ── repoMode ───────────────────────────────────────────────────────────────

test("repoConfig.repoModeFor defaults to forge for unknown repo", () => {
  expect(repoConfig.repoModeFor("/unknown")).toBe("forge");
});

test("repoConfig.setRepoMode updates the value optimistically", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ repoMode: "lightweight" }));
  await repoConfig.setRepoMode("/repo", "lightweight");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { repoMode: "lightweight" });
  expect(repoConfig.repoModeFor("/repo")).toBe("lightweight");
});

test("repoConfig.setRepoMode reverts on error", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  repoConfig.repoMode = { "/repo": "forge" };
  await repoConfig.setRepoMode("/repo", "lightweight");
  expect(repoConfig.repoModeFor("/repo")).toBe("forge"); // reverted
});

test("repoConfig.ensure caches repoMode", async () => {
  vi.mocked(getRepoConfig).mockResolvedValue(rc({ repoMode: "lightweight" }));
  await repoConfig.ensure("/repo");
  expect(repoConfig.repoModeFor("/repo")).toBe("lightweight");
});

// ── automationConfirmed / automationRowExists (issue #1025) ────────────────

test("repoConfig.isAutomationConfirmed defaults to false for unknown repo", () => {
  expect(repoConfig.isAutomationConfirmed("/unknown")).toBe(false);
});

test("repoConfig.automationRowExists defaults to false for unknown repo", () => {
  expect(repoConfig.automationRowExists("/unknown")).toBe(false);
});

test("ensure ingests automationConfirmed and automationRowExists from response", async () => {
  vi.mocked(getRepoConfig).mockResolvedValue({
    ...rc(),
    automationConfirmed: true,
    automationRowExists: true,
  });
  await repoConfig.ensure("/repo");
  expect(repoConfig.isAutomationConfirmed("/repo")).toBe(true);
  expect(repoConfig.automationRowExists("/repo")).toBe(true);
});

test("ensure: response WITHOUT the new fields does NOT clobber already-set confirmed/rowExists", async () => {
  // Pre-seed the maps as if a previous fetch had set them
  repoConfig.confirmed = { "/repo": true };
  repoConfig.rowExists = { "/repo": true };
  // Force a re-fetch by clearing `enabled` (ensure bails early if enabled is set)
  repoConfig.enabled = {};
  vi.mocked(getRepoConfig).mockResolvedValue(rc()); // no automationConfirmed / automationRowExists
  await repoConfig.ensure("/repo");
  // maps must NOT be clobbered to false/undefined
  expect(repoConfig.isAutomationConfirmed("/repo")).toBe(true);
  expect(repoConfig.automationRowExists("/repo")).toBe(true);
});

test("seedNewRepoDefaults seeds plan gate, auto-address, autopilot and build queue ON", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(
    rc({
      planGateEnabled: true,
      autoAddressEnabled: true,
      autopilotEnabled: true,
      buildQueueEnabled: true,
    }),
  );
  await repoConfig.seedNewRepoDefaults("/repo");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", {
    planGateEnabled: true,
    autoAddressEnabled: true,
    autopilotEnabled: true,
    buildQueueEnabled: true,
  });
  const f = repoConfig.flags("/repo");
  expect([f.critic, f.planGate, f.autoAddress, f.autopilot, f.buildQueue]).toEqual([
    true,
    true,
    true,
    true,
    true,
  ]);
});

test("seedNewRepoDefaults reverts all seeded flags on error", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  await repoConfig.seedNewRepoDefaults("/seed-fail");
  const f = repoConfig.flags("/seed-fail");
  expect([f.planGate, f.autoAddress, f.autopilot, f.buildQueue]).toEqual([
    false,
    false,
    false,
    false,
  ]);
});

test("confirmAutomation calls putRepoConfig with automationConfirmed:true and sets confirmed true", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue({
    ...rc(),
    automationConfirmed: true,
    automationRowExists: true,
  });
  await repoConfig.confirmAutomation("/repo");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", { automationConfirmed: true });
  expect(repoConfig.isAutomationConfirmed("/repo")).toBe(true);
});

test("confirmAutomation reverts confirmed and rethrows on PUT failure", async () => {
  repoConfig.confirmed = { "/repo": false };
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("network error"));
  await expect(repoConfig.confirmAutomation("/repo")).rejects.toThrow("network error");
  expect(repoConfig.isAutomationConfirmed("/repo")).toBe(false); // reverted
});

test("applyHandsOffDefaults PUTs the hands-off patch and never touches plan gate", async () => {
  vi.mocked(putRepoConfig).mockResolvedValue(
    rc({
      autopilotEnabled: true,
      autoMergeEnabled: true,
      criticEnabled: true,
      autoAddressEnabled: true,
    }),
  );
  await repoConfig.applyHandsOffDefaults("/repo");
  expect(putRepoConfig).toHaveBeenCalledWith("/repo", {
    autopilotEnabled: true,
    autoMergeEnabled: true,
    draftMode: false,
    criticEnabled: true,
    autoAddressEnabled: true,
  });
  // Plan gate is recommended ON (seeded default) and hands-off-safe — Apply must never flip it.
  const patch = vi.mocked(putRepoConfig).mock.calls[0][1];
  expect(patch).not.toHaveProperty("planGateEnabled");
  expect(repoConfig.isAutopilotEnabled("/repo")).toBe(true);
  expect(repoConfig.isAutoMergeEnabled("/repo")).toBe(true);
  expect(repoConfig.isDraftModeEnabled("/repo")).toBe(false);
});

test("applyHandsOffDefaults reverts every optimistic field AND rethrows on a failed PUT", async () => {
  repoConfig.autopilot = { "/repo": false };
  repoConfig.autoMerge = { "/repo": false };
  repoConfig.autoAddress = { "/repo": false };
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  // Rethrows so the caller can surface the failure instead of latching "applied".
  await expect(repoConfig.applyHandsOffDefaults("/repo")).rejects.toThrow("boom");
  expect(repoConfig.isAutopilotEnabled("/repo")).toBe(false);
  expect(repoConfig.isAutoMergeEnabled("/repo")).toBe(false);
  expect(repoConfig.isAutoAddressEnabled("/repo")).toBe(false);
});

// ── prototype-pollution guards (CodeQL js/remote-property-injection) ────────

test("session-id maps reject a __proto__ key but still store real ids", () => {
  reviews.apply({ id: "__proto__", review: verdict("__proto__") });
  expect(Object.hasOwn(reviews.map, "__proto__")).toBe(false);
  expect(Object.getPrototypeOf({})).toBe(Object.prototype);

  const v = verdict("sess-1");
  reviews.apply({ id: "sess-1", review: v });
  expect(reviews.map["sess-1"]).toBe(v);

  planGates.apply("__proto__", planGate("__proto__"));
  expect(Object.hasOwn(planGates.map, "__proto__")).toBe(false);
  const g = planGate("sess-2");
  planGates.apply("sess-2", g);
  expect(planGates.map["sess-2"]).toBe(g);
});

test("reviewing/env/activity maps reject __proto__ without dropping real ids", () => {
  reviews.setReviewing("__proto__", true, { provider: "claude", model: "opus", effort: "high" });
  expect(Object.hasOwn(reviews.reviewing, "__proto__")).toBe(false);
  expect(Object.hasOwn(reviews.reviewerEnv, "__proto__")).toBe(false);
  reviews.setActivity("__proto__", "reading files");
  expect(Object.hasOwn(reviews.activity, "__proto__")).toBe(false);

  reviews.setReviewing("sess-3", true, { provider: "claude", model: "opus", effort: "high" });
  reviews.setActivity("sess-3", "reading files");
  expect(reviews.isReviewing("sess-3")).toBe(true);
  expect(reviews.reviewerEnvFor("sess-3")?.model).toBe("opus");
  expect(reviews.activity["sess-3"]).toEqual(["reading files"]);
});

test("repoPath-keyed automation state still round-trips (charset would reject a path)", async () => {
  // Regression guard for the highest-risk failure mode of this change: RepoConfigStore is keyed
  // by filesystem path, which the session-id charset REJECTS. Routing these writes through the
  // session-id guard would silently no-op every toggle and freeze the automation UI with no error.
  const repoPath = "/home/u/Work/my-repo.git";
  vi.mocked(putRepoConfig).mockResolvedValue(rc({ autopilotEnabled: true }));
  repoConfig.autopilot = { [repoPath]: false };
  await repoConfig.toggleAutopilot(repoPath);
  expect(repoConfig.isAutopilotEnabled(repoPath)).toBe(true);
});

test("setActivity survives a hostile inherited-property id (constructor/toString)", () => {
  // Regression: SAFE_ID admits letter-only names, and `this.activity["constructor"]` reads the
  // Object function off the prototype chain — pushActivity used to spread it and throw a TypeError
  // inside WS dispatch. Unreachable with randomUUID ids, but must not crash.
  for (const evil of ["constructor", "toString", "valueOf", "__proto__"]) {
    expect(() => reviews.setActivity(evil, "x")).not.toThrow();
    expect(() => planGates.setActivity(evil, "x")).not.toThrow();
  }
  expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  // a real id still accumulates normally after the hostile traffic
  reviews.setActivity("sess-ok", "line one");
  expect(reviews.activityFeed("sess-ok")).toEqual(["line one"]);
});

test("held flag toggles and never outlives the run (critic + plan)", () => {
  for (const store of [reviews, planGates] as const) {
    const on = (id: string, v: boolean) =>
      store === reviews ? reviews.setReviewing(id, v) : planGates.applyReviewing(id, v);
    on("s1", true);
    store.held.set("s1", true);
    expect(store.isHeld("s1")).toBe(true);
    store.held.set("s1", false);
    expect(store.isHeld("s1")).toBe(false);
    store.held.set("s1", true);
    on("s1", false);
    expect(store.isHeld("s1")).toBe(false); // an ended run never reads as held
  }
});

test("inflight bootstrap restores the held flag", async () => {
  vi.mocked(getReviews).mockResolvedValue({});
  vi.mocked(getReviewingIds).mockResolvedValue([
    { id: "s1", provider: "claude", model: null, effort: null, held: true },
    { id: "s2", provider: "claude", model: null, effort: null },
  ]);
  await reviews.load();
  expect(reviews.isHeld("s1")).toBe(true);
  expect(reviews.isHeld("s2")).toBe(false);

  planGates.bootstrap({}, [{ id: "s3", provider: null, model: null, effort: null, held: true }]);
  expect(planGates.isHeld("s3")).toBe(true);
});

test("inflight bootstrap keeps the critic run clock, so a reload mid-run still shows it", async () => {
  vi.mocked(getReviews).mockResolvedValue({});
  vi.mocked(getReviewingIds).mockResolvedValue([
    { id: "s1", provider: "codex", model: "m", effort: null, startedAt: 1000, timeoutMs: 600_000 },
    { id: "s2", provider: "claude", model: null, effort: null },
  ]);
  await reviews.load();
  expect(reviews.reviewerEnvFor("s1")).toEqual({
    provider: "codex",
    model: "m",
    effort: null,
    startedAt: 1000,
    timeoutMs: 600_000,
  });
  expect(reviews.reviewerEnvFor("s2")).toEqual({ provider: "claude", model: null, effort: null });
});

test("run start time: restored by bootstrap, server-driven while running, dropped at the end", async () => {
  const row = { id: "s1", provider: "claude" as const, model: null, effort: null, startedAt: 1000 };
  const { id, ...env } = row;
  vi.mocked(getReviews).mockResolvedValue({});
  vi.mocked(getReviewingIds).mockResolvedValue([row]);
  await reviews.load();
  planGates.bootstrap({}, [row]);

  for (const store of [reviews, planGates] as const) {
    const on = (v: boolean, e?: ReviewerEnv) =>
      store === reviews ? reviews.setReviewing(id, v, e) : planGates.applyReviewing(id, v, e);
    const start = () => store.reviewerEnvFor(id)?.startedAt;
    expect(start()).toBe(1000); // a reload mid-run resumes the real elapsed time
    on(true); // a repeat without env keeps it
    expect(start()).toBe(1000);
    on(true, env); // bootstrap-then-WS repeat of the same run: unchanged
    expect(start()).toBe(1000);
    on(true, { ...env, startedAt: 4000 }); // hold release: the server moved it past the held time
    expect(start()).toBe(4000);
    on(false);
    expect(start()).toBeUndefined();
  }
});

test("held flags ignore a non-session-id key", () => {
  reviews.held.set("__proto__", true);
  reviews.held.set("constructor", false);
  expect(reviews.held.map).toEqual({});
  expect(Object.prototype).not.toHaveProperty("true");
});

test("noPrCiHeld: the payload flag until the config loads, then the loaded config wins (#3305)", () => {
  repoConfig.noPrCi = {};
  repoConfig.mergeWithoutCi = {};
  expect(repoConfig.noPrCiHeld("/r", true)).toBe(true);
  expect(repoConfig.noPrCiHeld("/r")).toBe(false);

  repoConfig.loaded = { "/r": true };
  repoConfig.noPrCi = { "/r": true };
  expect(repoConfig.noPrCiHeld("/r", false)).toBe(true);
  // An opt-in clears it at once, ahead of the next payload.
  repoConfig.mergeWithoutCi = { "/r": true };
  expect(repoConfig.noPrCiHeld("/r", true)).toBe(false);
  repoConfig.mergeWithoutCi = {};
  repoConfig.repoMode = { "/r": "lightweight" };
  expect(repoConfig.noPrCiHeld("/r", true)).toBe(false);

  repoConfig.noPrCi = {};
  repoConfig.mergeWithoutCi = {};
});

// #3443: every repo-config write goes through RepoConfigStore.write().
test("write overlays every patched field at once, then takes the server's answer", async () => {
  let resolve!: (v: RepoConfig) => void;
  vi.mocked(putRepoConfig).mockReturnValueOnce(new Promise((r) => (resolve = r)));
  const pending = repoConfig.write("/w-multi", { epicStacksEnabled: true, usageCeilingPct: 55 });
  // optimistic, before the PUT answers
  expect(repoConfig.epicStacksOn("/w-multi")).toBe(true);
  expect(repoConfig.usageCeilingFor("/w-multi")).toBe(55);
  resolve(rc({ epicStacksEnabled: true, usageCeilingPct: 60 }));
  const res = await pending;
  expect(putRepoConfig).toHaveBeenCalledWith("/w-multi", {
    epicStacksEnabled: true,
    usageCeilingPct: 55,
  });
  expect(res?.usageCeilingPct).toBe(60);
  expect(repoConfig.usageCeilingFor("/w-multi")).toBe(60); // reconciled from the response
});

test("write reverts only the fields it overlaid when the PUT fails, and answers null", async () => {
  repoConfig.autoLabel = { ...repoConfig.autoLabel, "/w-fail": "keep:me" };
  repoConfig.maxAuto = { ...repoConfig.maxAuto, "/w-fail": 2 };
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  const res = await repoConfig.write("/w-fail", { maxAuto: 4 });
  expect(res).toBeNull();
  expect(repoConfig.maxAutoFor("/w-fail")).toBe(2);
  expect(repoConfig.autoLabelFor("/w-fail")).toBe("keep:me");
});

test("write rethrows on request, after reverting", async () => {
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("nope"));
  await expect(
    repoConfig.write("/w-throw", { planGateEnabled: true }, { rethrow: true }),
  ).rejects.toThrow("nope");
  expect(repoConfig.isPlanGateEnabled("/w-throw")).toBe(false);
});

test("write PUTs a field without an overlay (preview script) as is", async () => {
  const script = "/w-script/.shepherd/preview-start.sh";
  vi.mocked(putRepoConfig).mockResolvedValueOnce(rc({ previewStartScript: script }));
  await repoConfig.write("/w-script", { previewStartScript: script });
  expect(putRepoConfig).toHaveBeenCalledWith("/w-script", { previewStartScript: script });
});

// #3446: the repo settings' two newer list fields.
test("ingest reads egress hosts and priority labels; an older server's absent field is empty", async () => {
  vi.mocked(getRepoConfig).mockResolvedValueOnce(
    rc({ egressExtraHosts: ["registry.example.com"], priorityLabels: ["ci-gate-rot"] }),
  );
  await repoConfig.ensure("/w-lists");
  expect(repoConfig.egressExtraHostsFor("/w-lists")).toEqual(["registry.example.com"]);
  expect(repoConfig.priorityLabelsFor("/w-lists")).toEqual(["ci-gate-rot"]);

  vi.mocked(getRepoConfig).mockResolvedValueOnce(rc());
  await repoConfig.ensure("/w-lists-old");
  expect(repoConfig.egressExtraHostsFor("/w-lists-old")).toEqual([]);
  expect(repoConfig.priorityLabelsFor("/w-lists-old")).toEqual([]);
});

// #4126: review feedback — an older server's absent fields read as the server defaults.
test("ingest reads the review-feedback mode and bots; absent means autopilot and the preset", async () => {
  vi.mocked(getRepoConfig).mockResolvedValueOnce(
    rc({ reviewFeedbackMode: "manual", reviewFeedbackBots: ["coderabbitai"] }),
  );
  await repoConfig.ensure("/w-rf");
  expect(repoConfig.reviewFeedbackModeFor("/w-rf")).toBe("manual");
  expect(repoConfig.reviewFeedbackBotsFor("/w-rf")).toEqual(["coderabbitai"]);

  vi.mocked(getRepoConfig).mockResolvedValueOnce(rc());
  await repoConfig.ensure("/w-rf-old");
  expect(repoConfig.reviewFeedbackModeFor("/w-rf-old")).toBe("autopilot");
  expect(repoConfig.reviewFeedbackBotsFor("/w-rf-old")).toEqual([
    "coderabbitai",
    "copilot-pull-request-reviewer",
    "copilot",
    "claude",
  ]);

  vi.mocked(putRepoConfig).mockResolvedValueOnce(rc({ reviewFeedbackMode: "always" }));
  await repoConfig.setReviewFeedbackMode("/w-rf", "always");
  expect(putRepoConfig).toHaveBeenLastCalledWith("/w-rf", { reviewFeedbackMode: "always" });
  expect(repoConfig.reviewFeedbackModeFor("/w-rf")).toBe("always");
});

// #4139: resolving addressed review threads is opt-in — an older server's absent field reads as off.
test("ingest reads review-feedback resolve; absent means off; the setter PUTs the flag", async () => {
  vi.mocked(getRepoConfig).mockResolvedValueOnce(rc({ reviewFeedbackResolve: true }));
  await repoConfig.ensure("/w-rfr");
  expect(repoConfig.reviewFeedbackResolveFor("/w-rfr")).toBe(true);

  vi.mocked(getRepoConfig).mockResolvedValueOnce(rc());
  await repoConfig.ensure("/w-rfr-old");
  expect(repoConfig.reviewFeedbackResolveFor("/w-rfr-old")).toBe(false);
  expect(repoConfig.reviewFeedbackResolveFor("/w-rfr-unloaded")).toBe(false);

  vi.mocked(putRepoConfig).mockResolvedValueOnce(rc({ reviewFeedbackResolve: false }));
  await repoConfig.setReviewFeedbackResolve("/w-rfr", false);
  expect(putRepoConfig).toHaveBeenLastCalledWith("/w-rfr", { reviewFeedbackResolve: false });
  expect(repoConfig.reviewFeedbackResolveFor("/w-rfr")).toBe(false);
});

// #4232: on-demand Postgres is opt-in per repo — an older server's absent field reads as off.
test("ingest reads postgresMode; absent means off; togglePostgres flips off ↔ on-request", async () => {
  vi.mocked(getRepoConfig).mockResolvedValueOnce(rc({ postgresMode: "on-request" }));
  await repoConfig.ensure("/w-pg");
  expect(repoConfig.postgresOn("/w-pg")).toBe(true);
  vi.mocked(getRepoConfig).mockResolvedValueOnce(rc());
  await repoConfig.ensure("/w-pg-old");
  expect(repoConfig.postgresOn("/w-pg-old")).toBe(false);

  vi.mocked(putRepoConfig).mockResolvedValueOnce(rc({ postgresMode: "off" }));
  await repoConfig.togglePostgres("/w-pg");
  expect(putRepoConfig).toHaveBeenLastCalledWith("/w-pg", { postgresMode: "off" });
  expect(repoConfig.postgresOn("/w-pg")).toBe(false);
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  await repoConfig.togglePostgres("/w-pg");
  expect(repoConfig.postgresOn("/w-pg")).toBe(false); // reverted
});

// #4238: auto (a database at every spawn) counts as on; the toggle turns it off, and the
// every-spawn checkbox flips on-request ↔ auto with the same optimistic write + revert.
test("postgresAuto / setPostgresAuto flip on-request ↔ auto; togglePostgres turns auto off", async () => {
  vi.mocked(getRepoConfig).mockResolvedValueOnce(rc({ postgresMode: "on-request" }));
  await repoConfig.ensure("/w-pg-auto");
  expect(repoConfig.postgresAuto("/w-pg-auto")).toBe(false);

  vi.mocked(putRepoConfig).mockResolvedValueOnce(rc({ postgresMode: "auto" }));
  await repoConfig.setPostgresAuto("/w-pg-auto", true);
  expect(putRepoConfig).toHaveBeenLastCalledWith("/w-pg-auto", { postgresMode: "auto" });
  expect(repoConfig.postgresAuto("/w-pg-auto")).toBe(true);
  expect(repoConfig.postgresOn("/w-pg-auto")).toBe(true);

  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  await repoConfig.setPostgresAuto("/w-pg-auto", false);
  expect(putRepoConfig).toHaveBeenLastCalledWith("/w-pg-auto", { postgresMode: "on-request" });
  expect(repoConfig.postgresAuto("/w-pg-auto")).toBe(true); // reverted

  vi.mocked(putRepoConfig).mockResolvedValueOnce(rc({ postgresMode: "on-request" }));
  await repoConfig.setPostgresAuto("/w-pg-auto", false);
  expect(repoConfig.postgresAuto("/w-pg-auto")).toBe(false);
  expect(repoConfig.postgresOn("/w-pg-auto")).toBe(true);

  vi.mocked(putRepoConfig).mockResolvedValueOnce(rc({ postgresMode: "auto" }));
  await repoConfig.setPostgresAuto("/w-pg-auto", true);
  vi.mocked(putRepoConfig).mockResolvedValueOnce(rc({ postgresMode: "off" }));
  await repoConfig.togglePostgres("/w-pg-auto");
  expect(putRepoConfig).toHaveBeenLastCalledWith("/w-pg-auto", { postgresMode: "off" });
  expect(repoConfig.postgresOn("/w-pg-auto")).toBe(false);
  expect(repoConfig.postgresAuto("/w-pg-auto")).toBe(false);
});

test("setPostgresBypassRls writes optimistically and reverts on failure; absent reads off", async () => {
  vi.mocked(getRepoConfig).mockResolvedValueOnce(rc({ postgresMode: "on-request" }));
  await repoConfig.ensure("/w-pg-rls");
  expect(repoConfig.postgresBypassRlsOn("/w-pg-rls")).toBe(false);

  vi.mocked(putRepoConfig).mockResolvedValueOnce(
    rc({ postgresMode: "on-request", postgresBypassRls: true }),
  );
  await repoConfig.setPostgresBypassRls("/w-pg-rls", true);
  expect(putRepoConfig).toHaveBeenLastCalledWith("/w-pg-rls", { postgresBypassRls: true });
  expect(repoConfig.postgresBypassRlsOn("/w-pg-rls")).toBe(true);

  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  await repoConfig.setPostgresBypassRls("/w-pg-rls", false);
  expect(repoConfig.postgresBypassRlsOn("/w-pg-rls")).toBe(true); // reverted
});

test("the list setters PUT the whole list and overlay it optimistically", async () => {
  let resolve!: (v: RepoConfig) => void;
  vi.mocked(putRepoConfig).mockReturnValueOnce(new Promise((r) => (resolve = r)));
  const pending = repoConfig.setEgressExtraHosts("/w-set", ["a.example.com", "b.example.com"]);
  expect(repoConfig.egressExtraHostsFor("/w-set")).toEqual(["a.example.com", "b.example.com"]);
  resolve(rc({ egressExtraHosts: ["a.example.com", "b.example.com"] }));
  await pending;
  expect(putRepoConfig).toHaveBeenCalledWith("/w-set", {
    egressExtraHosts: ["a.example.com", "b.example.com"],
  });

  vi.mocked(putRepoConfig).mockResolvedValueOnce(rc({ priorityLabels: ["urgent"] }));
  await repoConfig.setPriorityLabels("/w-set", ["urgent"]);
  expect(putRepoConfig).toHaveBeenLastCalledWith("/w-set", { priorityLabels: ["urgent"] });
  expect(repoConfig.priorityLabelsFor("/w-set")).toEqual(["urgent"]);
});

test("a failed list PUT puts the previous list back", async () => {
  repoConfig.egressExtraHosts = { ...repoConfig.egressExtraHosts, "/w-revert": ["keep.example"] };
  repoConfig.priorityLabels = { ...repoConfig.priorityLabels, "/w-revert": ["keep"] };
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  await repoConfig.setEgressExtraHosts("/w-revert", ["keep.example", "new.example"]);
  expect(repoConfig.egressExtraHostsFor("/w-revert")).toEqual(["keep.example"]);
  vi.mocked(putRepoConfig).mockRejectedValueOnce(new Error("boom"));
  await repoConfig.setPriorityLabels("/w-revert", []);
  expect(repoConfig.priorityLabelsFor("/w-revert")).toEqual(["keep"]);
});

test("pending rule proposals stay separate from effective maps and clear on reload", async () => {
  const pending = {
    number: 41,
    url: "https://host/pr/41",
    changes: { criticEnabled: false, planGateEnabled: true },
  };
  vi.mocked(putRepoConfig).mockResolvedValueOnce({ ...rc(), pendingRepoConfig: pending });
  await repoConfig.write("/proposal", { criticEnabled: false });
  expect(repoConfig.isEnabled("/proposal")).toBe(true);
  expect(repoConfig.isPlanGateEnabled("/proposal")).toBe(false);
  expect(repoConfig.pendingRules["/proposal"]).toEqual(pending);
  vi.mocked(getRepoConfig).mockResolvedValueOnce({
    ...rc({ criticEnabled: false, planGateEnabled: true }),
    pendingRepoConfig: null,
  });
  await repoConfig.reload("/proposal");
  expect(repoConfig.isEnabled("/proposal")).toBe(false);
  expect(repoConfig.pendingRules["/proposal"]).toBeNull();
});

test("AgentReportStore: apply replaces the list, an empty list clears, drop forgets", () => {
  const store = new AgentReportStore();
  const r = { id: "r1", category: "egress" as const, message: "m", detail: null, ts: 1 };
  store.apply("s1", [r]);
  expect(store.for("s1")).toEqual([r]);
  store.apply("s1", []);
  expect("s1" in store.map).toBe(false);
  store.apply("s1", [r]);
  store.drop("s1");
  expect(store.for("s1")).toEqual([]);
});
