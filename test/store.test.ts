import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { SessionStore, REVIEWER_SPAWNS_DDL } from "../src/store";
import { renderHouseStackRules } from "../src/house-stack";
import { REVIEW_FEEDBACK_PRESET_BOTS } from "../src/review-feedback-core";
import { isEpicChild } from "../src/epic-branch";
import type {
  CriticFinding,
  PrReview,
  Recap,
  ReviewVerdict,
  SessionLaunchMetadata,
  Session,
} from "../src/types";
import type { SessionUsage } from "../src/usage";
import type { SteeringReport } from "../src/steering-core";

function mk() {
  return new SessionStore(":memory:");
}
const base = {
  name: "repo-flatten",
  prompt: "flatten repo",
  repoPath: "/r",
  baseBranch: "main",
  branch: "shepherd/repo-flatten",
  worktreePath: "/r-wt",
  isolated: true,
  herdrSession: "default",
  herdrAgentId: "term_1",
};

test("create assigns id, sequential desig, timestamps, default status", () => {
  const s = mk();
  const a = s.create(base);
  expect(a.id).toBeTruthy();
  expect(a.desig).toBe("TASK-01");
  expect(a.status).toBe("running");
  expect(s.create({ ...base, herdrAgentId: "term_2" }).desig).toBe("TASK-02");
});

test("getByDesig resolves TASK-NN, the bare number, and archived rows", () => {
  const s = mk();
  const a = s.create(base);
  const b = s.create({ ...base, herdrAgentId: "term_2" });
  expect(a.desig).toBe("TASK-01");
  expect(b.desig).toBe("TASK-02");

  expect(s.getByDesig("TASK-01")?.id).toBe(a.id);
  expect(s.getByDesig("task-01")?.id).toBe(a.id); // case-insensitive
  expect(s.getByDesig("  TASK-02  ")?.id).toBe(b.id); // trimmed
  // bare number matches the NUMERIC suffix, so the zero-padding is not the caller's problem
  expect(s.getByDesig("1")?.id).toBe(a.id);
  expect(s.getByDesig("01")?.id).toBe(a.id);
  expect(s.getByDesig("2")?.id).toBe(b.id);

  // archived rows stay resolvable — post-hoc export is the whole point
  s.update(a.id, { status: "archived", lastState: "done" });
  expect(s.getByDesig("TASK-01")?.id).toBe(a.id);

  expect(s.getByDesig("TASK-99")).toBeNull();
  expect(s.getByDesig("99")).toBeNull();
  for (const junk of ["", "   ", "nonsense", "TASK-", "-1", "1e3", a.id])
    expect(s.getByDesig(junk)).toBeNull();
});

test("session agentProvider defaults to claude and round-trips codex", () => {
  const s = mk();
  const claude = s.create(base);
  expect(claude.agentProvider).toBe("claude");
  expect(s.get(claude.id)?.agentProvider).toBe("claude");

  const codex = s.create({ ...base, herdrAgentId: "term_codex", agentProvider: "codex" });
  expect(codex.agentProvider).toBe("codex");
  expect(s.get(codex.id)?.agentProvider).toBe("codex");
});

test("session providerSessionId: defaults '', accepts create input, set via setProviderSessionId", () => {
  const s = mk();
  const a = s.create(base);
  expect(a.providerSessionId).toBe("");
  expect(s.get(a.id)?.providerSessionId).toBe("");

  const b = s.create({ ...base, herdrAgentId: "t2", providerSessionId: "rollout-uuid" });
  expect(b.providerSessionId).toBe("rollout-uuid");
  expect(s.get(b.id)?.providerSessionId).toBe("rollout-uuid");

  s.setProviderSessionId(a.id, "captured-uuid");
  expect(s.get(a.id)?.providerSessionId).toBe("captured-uuid");
});

test("session providerSessionId: update() preserves it when absent from patch, resets when passed", () => {
  const s = mk();
  const a = s.create({ ...base, providerSessionId: "keep-me" });
  // a patch that doesn't mention providerSessionId leaves it intact
  s.update(a.id, { status: "archived", lastState: "done" });
  expect(s.get(a.id)?.providerSessionId).toBe("keep-me");
  // an explicit reset (relaunch path) clears it
  s.update(a.id, { providerSessionId: "" });
  expect(s.get(a.id)?.providerSessionId).toBe("");
});

test("listCodexRowsMissingProviderSessionId: launch-marked Codex rows without a native id only", () => {
  const s = mk();
  const want = s.create({
    ...base,
    herdrAgentId: "t1",
    agentProvider: "codex",
    codexLaunchId: "L1",
  });
  s.create({
    ...base,
    herdrAgentId: "t2",
    agentProvider: "codex",
    codexLaunchId: "L2",
    providerSessionId: "x",
  });
  s.create({ ...base, herdrAgentId: "t3", agentProvider: "codex" }); // legacy: no launch provenance
  s.create({ ...base, herdrAgentId: "t4", agentProvider: "claude", codexLaunchId: "L4" });
  expect(s.listCodexRowsMissingProviderSessionId()).toEqual([
    {
      id: want.id,
      worktreePath: base.worktreePath,
      codexLaunchId: "L1",
      createdAt: want.createdAt,
    },
  ]);
});

test("fillProviderSessionId writes only an empty id for the same launch, leaving updatedAt alone", () => {
  const s = mk();
  const a = s.create({ ...base, agentProvider: "codex", codexLaunchId: "L1" });
  const before = s.get(a.id)!.updatedAt;

  expect(s.fillProviderSessionId(a.id, "other-launch", "native")).toBe(false); // relaunched since
  expect(s.get(a.id)?.providerSessionId).toBe("");

  expect(s.fillProviderSessionId(a.id, "L1", "native")).toBe(true);
  expect(s.get(a.id)?.providerSessionId).toBe("native");
  expect(s.get(a.id)?.updatedAt).toBe(before);

  expect(s.fillProviderSessionId(a.id, "L1", "late")).toBe(false); // never overwrites a capture
  expect(s.get(a.id)?.providerSessionId).toBe("native");
});

test("session reads omit raw Json fields while preserving persisted metadata and manual steps", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-session-json-"));
  const dbPath = join(dir, "test.db");
  const s = new SessionStore(dbPath);
  const launchMetadata = {
    sourceKind: "user",
    prompt: "inspect the upload",
    issue: { number: 7, title: "Broken", url: "https://example.test/7" },
    attachments: [
      {
        submittedName: "design.png",
        launchedName: "design.png",
        dropped: false,
        storedName: "uuid.png",
      },
    ],
    branch: {
      baseBranch: "main",
      workBranch: "shepherd/repo-flatten",
      sharedCheckout: false,
    },
    uiState: {
      researchChecked: false,
      planGateChecked: true,
      autopilotChecked: true,
    },
    submittedChoices: {
      planGateOverride: true,
      autopilotOverride: true,
      sandboxProfile: "autonomous",
      model: "opus",
      effort: "high",
    },
    resolvedLaunch: {
      research: false,
      planGateOptIn: true,
      autopilotOptIn: true,
      storedModel: "opus",
      effort: "high",
      sandboxApplied: "autonomous",
      sandboxDegraded: false,
      egressApplied: true,
      egressDegraded: false,
    },
    agent: {
      provider: "claude",
      model: "opus",
      effort: "high",
    },
  } satisfies SessionLaunchMetadata;

  const manualSteps = [{ id: "ms1", text: "Restart worker", postMerge: true }];
  const check = (
    session: Session | null,
    metadata: SessionLaunchMetadata | null,
    steps = manualSteps,
  ) => {
    expect(session).not.toBeNull();
    expect(session!.launchMetadata).toEqual(metadata);
    expect(session!.manualSteps).toEqual(steps);
    expect(Object.keys(session!).filter((key) => key.endsWith("Json"))).toEqual([]);
  };
  try {
    const modern = s.create({ ...base, launchMetadata });
    const legacy = s.create({ ...base, herdrAgentId: "term_legacy" });
    check(modern, launchMetadata, []);
    check(legacy, null, []);
    s.setSessionManualSteps(modern.id, manualSteps);
    check(s.get(modern.id), launchMetadata);
    check(s.getByDesig(modern.desig), launchMetadata);
    for (const session of s.list())
      check(
        session,
        session.id === modern.id ? launchMetadata : null,
        session.id === modern.id ? manualSteps : [],
      );

    // A separate store connection must recover the values from SQLite, not from returned objects.
    const reopened = new SessionStore(dbPath);
    check(reopened.get(modern.id), launchMetadata);
    check(reopened.get(legacy.id), null, []);
    reopened.archive(modern.id);
    for (const sessions of [reopened.listDoneSessions(0), reopened.listArchivedSessions()]) {
      expect(sessions.map((session) => session.id)).toEqual([modern.id]);
      check(sessions[0]!, launchMetadata);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session migration: an old sessions row without providerSessionId gains the '' default", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-sess-migrate-"));
  const dbPath = join(dir, "test.db");
  try {
    // Pre-create the sessions table as it was BEFORE the providerSessionId column.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, desig TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
      repoPath TEXT NOT NULL, baseBranch TEXT NOT NULL, branch TEXT,
      worktreePath TEXT NOT NULL, isolated INTEGER NOT NULL,
      herdrSession TEXT NOT NULL, herdrAgentId TEXT NOT NULL,
      claudeSessionId TEXT NOT NULL DEFAULT '',
      agentProvider TEXT NOT NULL DEFAULT 'claude',
      model TEXT, effort TEXT, status TEXT NOT NULL, lastState TEXT NOT NULL,
      auto INTEGER NOT NULL DEFAULT 0, issueNumber INTEGER,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, archivedAt INTEGER)`);
    raw.run(
      `INSERT INTO sessions (id, desig, name, prompt, repoPath, baseBranch, branch, worktreePath,
        isolated, herdrSession, herdrAgentId, status, lastState, createdAt, updatedAt)
       VALUES ('old', 'TASK-01', 'n', 'p', '/r', 'main', 'shepherd/n', '/wt', 1, 'default', 't',
        'running', 'idle', 1, 1)`,
    );
    raw.close();
    // opening through the store runs migrateSessionColumns, adding providerSessionId with its default
    const store = new SessionStore(dbPath);
    expect(store.get("old")?.providerSessionId).toBe("");
    expect(store.get("old")?.archiveReason).toBeNull();
    expect(store.get("old")?.baseCommit).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("create persists the base commit the worktree was created from (#2761)", () => {
  const s = mk();
  const sha = "a".repeat(40);
  const withCommit = s.create({ ...base, baseCommit: sha });
  expect(withCommit.baseCommit).toBe(sha);
  expect(s.get(withCommit.id)?.baseCommit).toBe(sha);
  // Absent → null on both the returned row and the read-back, so the wire shape never differs.
  const without = s.create({ ...base, herdrAgentId: "term_2" });
  expect(without.baseCommit).toBeNull();
  expect(s.get(without.id)?.baseCommit).toBeNull();
});

test("update can replace a session's agent identity without changing the row", () => {
  const s = mk();
  const orig = s.create({ ...base, claudeSessionId: "claude-old", model: "opus" });

  s.update(orig.id, {
    herdrAgentId: "term_codex",
    claudeSessionId: "",
    agentProvider: "codex",
    model: "gpt-5.5",
    status: "running",
    lastState: "idle",
    planGateEnabled: false,
    planPhase: null,
  });

  const got = s.get(orig.id)!;
  expect(got.id).toBe(orig.id);
  expect(got.worktreePath).toBe(orig.worktreePath);
  expect(got.herdrAgentId).toBe("term_codex");
  expect(got.claudeSessionId).toBe("");
  expect(got.agentProvider).toBe("codex");
  expect(got.model).toBe("gpt-5.5");
  expect(got.planGateEnabled).toBe(false);
  expect(got.planPhase).toBeNull();
});

test("lastUsedByRepo returns max createdAt per repoPath", () => {
  const s = mk();
  s.create({ ...base, repoPath: "/a", herdrAgentId: "t1" });
  const older = s.get(s.create({ ...base, repoPath: "/b", herdrAgentId: "t2" }).id)!;
  const newerB = s.create({ ...base, repoPath: "/b", herdrAgentId: "t3" });
  const map = s.lastUsedByRepo();
  expect(map["/a"]).toBeGreaterThan(0);
  expect(map["/b"]).toBe(newerB.createdAt);
  expect(map["/b"]).toBeGreaterThanOrEqual(older.createdAt);
});

test("lastActivityByRepo takes the later of createdAt and updatedAt", () => {
  const s = mk();
  const a = s.create({ ...base, repoPath: "/a", herdrAgentId: "t1" });
  const map = s.lastActivityByRepo();
  expect(map["/a"]).toBeGreaterThanOrEqual(a.createdAt);
  expect(map["/a"]).toBeGreaterThanOrEqual(a.updatedAt);
});

test("repo_opened: markRepoOpened keeps the latest open; repoOpenedSince filters", () => {
  const s = mk();
  s.markRepoOpened("/a", 200);
  s.markRepoOpened("/a", 100);
  s.markRepoOpened("/b", 50);
  expect([...s.repoOpenedSince(150)]).toEqual(["/a"]);
  expect([...s.repoOpenedSince(0)].sort()).toEqual(["/a", "/b"]);
});

test("warmAutomationRepoPaths lists auto-drain and all-PR-critic repos", () => {
  const s = mk();
  s.setRepoConfig("/d", { ...s.getRepoConfig("/d"), autoDrainEnabled: true });
  s.setRepoConfig("/c", { ...s.getRepoConfig("/c"), criticAllPrs: true });
  s.setRepoConfig("/x", { ...s.getRepoConfig("/x"), criticEnabled: false });
  expect([...s.warmAutomationRepoPaths()].sort()).toEqual(["/c", "/d"]);
});

test("recentSessionCountsByRepo counts sessions per repo within the window", () => {
  const s = mk();
  s.create({ ...base, repoPath: "/a", herdrAgentId: "t1" });
  s.create({ ...base, repoPath: "/b", herdrAgentId: "t2" });
  s.create({ ...base, repoPath: "/b", herdrAgentId: "t3" });
  s.create({ ...base, repoPath: "/b", herdrAgentId: "t4" });
  const counts = s.recentSessionCountsByRepo(0);
  expect(counts["/a"]).toBe(1);
  expect(counts["/b"]).toBe(3);
  // A future `since` excludes every session — the window bound is applied.
  expect(s.recentSessionCountsByRepo(Date.now() + 60_000)["/b"]).toBeUndefined();
});

test("repo_config: defaults to critic on + auto-address off, persists toggles", () => {
  const store = new SessionStore(":memory:");
  // absent → critic on, auto-address off (the spendier loop is explicit opt-in)
  expect(store.getRepoConfig("/repo/a")).toEqual({
    leitrechner: null,
    criticEnabled: true,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    claudeReviewSkipsCritic: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    buildQueueEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "inherit",
    agentProvider: "inherit",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    egressExtraHosts: [],
    egressIncludeStandard: "inherit" as const,
    repoMode: "forge",
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    sharedRepos: [],
    claudeAiConnectorsEnabled: false,
    androidSdkEnabled: false,
    browserAllowedHosts: [],
    hidden: false,
    pinned: false,
    previewStartScript: null,
    previewStartCommand: null,
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    previewOpenMode: "ask",
    defaultTaskInstanceId: null,
    pluginAllowlist: null,
    skillAllowlist: null,
    reviewFeedbackMode: "autopilot",
    reviewFeedbackBots: [...REVIEW_FEEDBACK_PRESET_BOTS],
    reviewFeedbackResolve: false,
    postgresMode: "off",
    postgresBypassRls: false,
  });
  store.setRepoConfig("/repo/a", {
    criticEnabled: false,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    claudeReviewSkipsCritic: true,
    autoAddressEnabled: true,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    buildQueueEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "trusted",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    egressExtraHosts: [],
    egressIncludeStandard: "inherit" as const,
    repoMode: "forge",
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    sharedRepos: [],
    claudeAiConnectorsEnabled: false,
    androidSdkEnabled: false,
    browserAllowedHosts: [],
    hidden: false,
    pinned: false,
    previewStartScript: null,
    previewStartCommand: null,
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    previewOpenMode: "tab",
  });
  expect(store.getRepoConfig("/repo/a")).toEqual({
    leitrechner: null,
    criticEnabled: false,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    claudeReviewSkipsCritic: true,
    autoAddressEnabled: true,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    buildQueueEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "trusted",
    agentProvider: "inherit",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    egressExtraHosts: [],
    egressIncludeStandard: "inherit" as const,
    repoMode: "forge",
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    sharedRepos: [],
    claudeAiConnectorsEnabled: false,
    androidSdkEnabled: false,
    browserAllowedHosts: [],
    hidden: false,
    pinned: false,
    previewStartScript: null,
    previewStartCommand: null,
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    previewOpenMode: "tab",
    defaultTaskInstanceId: null,
    pluginAllowlist: null,
    skillAllowlist: null,
    reviewFeedbackMode: "autopilot",
    reviewFeedbackBots: [...REVIEW_FEEDBACK_PRESET_BOTS],
    reviewFeedbackResolve: false,
    postgresMode: "off",
    postgresBypassRls: false,
  });
  store.setRepoConfig("/repo/a", {
    criticEnabled: true,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    claudeReviewSkipsCritic: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    buildQueueEnabled: false,
    draftMode: true,
    signoffAuthority: "critic",
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "trusted",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    egressExtraHosts: [],
    egressIncludeStandard: "inherit" as const,
    repoMode: "forge",
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    sharedRepos: [],
    claudeAiConnectorsEnabled: false,
    androidSdkEnabled: false,
    browserAllowedHosts: [],
    hidden: false,
    pinned: false,
    previewStartScript: null,
    previewStartCommand: null,
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    previewOpenMode: "ask",
  });
  expect(store.getRepoConfig("/repo/a")).toEqual({
    leitrechner: null,
    criticEnabled: true,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    claudeReviewSkipsCritic: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    buildQueueEnabled: false,
    draftMode: true,
    signoffAuthority: "critic",
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "trusted",
    agentProvider: "inherit",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    egressExtraHosts: [],
    egressIncludeStandard: "inherit" as const,
    repoMode: "forge",
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    sharedRepos: [],
    claudeAiConnectorsEnabled: false,
    androidSdkEnabled: false,
    browserAllowedHosts: [],
    hidden: false,
    pinned: false,
    previewStartScript: null,
    previewStartCommand: null,
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    previewOpenMode: "ask",
    defaultTaskInstanceId: null,
    pluginAllowlist: null,
    skillAllowlist: null,
    reviewFeedbackMode: "autopilot",
    reviewFeedbackBots: [...REVIEW_FEEDBACK_PRESET_BOTS],
    reviewFeedbackResolve: false,
    postgresMode: "off",
    postgresBypassRls: false,
  });
});

test("repo_config: protected-path hold defaults on with the default list, round-trips (#4587)", () => {
  const store = new SessionStore(":memory:");
  const cfg = store.getRepoConfig("/repo/prot");
  expect(cfg.protectedPathsEnabled).toBe(true);
  expect(cfg.protectedPaths).toBeNull();
  store.setRepoConfig("/repo/prot", {
    ...cfg,
    protectedPathsEnabled: false,
    protectedPaths: ["infra/**"],
  });
  expect(store.getRepoConfig("/repo/prot")).toMatchObject({
    protectedPathsEnabled: false,
    protectedPaths: ["infra/**"],
  });
  store.setRepoConfig("/repo/prot", { ...store.getRepoConfig("/repo/prot"), protectedPaths: null });
  expect(store.getRepoConfig("/repo/prot").protectedPaths).toBeNull();
});

test("sessions: protected-path sign-off is per head and replaces the earlier one (#4587)", () => {
  const store = mk();
  const s = store.create(base);
  expect(store.protectedPathsSignoff(s.id)).toBeNull();
  store.signOffProtectedPaths(s.id, "h1");
  expect(store.protectedPathsSignoff(s.id)).toBe("h1");
  store.signOffProtectedPaths(s.id, "h2");
  expect(store.protectedPathsSignoff(s.id)).toBe("h2");
});

test("epic_completed: protected paths set/clear, reports change only (#4587)", () => {
  const store = mk();
  store.recordEpicCompleted({
    repoPath: "/r",
    parentIssueNumber: 1,
    parentTitle: "E",
    completedAt: 1,
    childrenJson: "[]",
  });
  expect(store.listEpicCompleted("/r")[0]?.protectedPaths).toBeNull();
  expect(store.setEpicProtectedPaths("/r", 1, [".github/ci.yml"])).toBe(true);
  expect(store.setEpicProtectedPaths("/r", 1, [".github/ci.yml"])).toBe(false);
  expect(store.listEpicCompleted("/r")[0]?.protectedPaths).toEqual([".github/ci.yml"]);
  expect(store.setEpicProtectedPaths("/r", 1, [])).toBe(true);
  expect(store.listEpicCompleted("/r")[0]?.protectedPaths).toEqual([]);
  expect(store.setEpicProtectedPaths("/r", 1, null)).toBe(true);
  expect(store.setEpicProtectedPaths("/r", 1, null)).toBe(false);
  expect(store.listEpicCompleted("/r")[0]?.protectedPaths).toBeNull();
});

test("repo_config: preWarmEpicLandingCi defaults off, round-trips through set/getRepoConfig (#1664)", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/prewarm").preWarmEpicLandingCi).toBe(false);
  store.setRepoConfig("/repo/prewarm", {
    ...store.getRepoConfig("/repo/prewarm"),
    preWarmEpicLandingCi: true,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
  });
  expect(store.getRepoConfig("/repo/prewarm").preWarmEpicLandingCi).toBe(true);
});

test("repo_config: epicStacksEnabled defaults off, round-trips through set/getRepoConfig (#2069)", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/stacks").epicStacksEnabled).toBe(false);
  store.setRepoConfig("/repo/stacks", {
    ...store.getRepoConfig("/repo/stacks"),
    epicStacksEnabled: true,
  });
  expect(store.getRepoConfig("/repo/stacks").epicStacksEnabled).toBe(true);
});

test("repo_config: labelDrainAlongsideEpics defaults off, round-trips through set/getRepoConfig (#4103)", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/alongside").labelDrainAlongsideEpics).toBe(false);
  store.setRepoConfig("/repo/alongside", {
    ...store.getRepoConfig("/repo/alongside"),
    labelDrainAlongsideEpics: true,
  });
  expect(store.getRepoConfig("/repo/alongside").labelDrainAlongsideEpics).toBe(true);
});

test("repo_config: claudeShipStewardDefer defaults off, round-trips through set/getRepoConfig (#4146)", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/steward").claudeShipStewardDefer).toBe(false);
  store.setRepoConfig("/repo/steward", {
    ...store.getRepoConfig("/repo/steward"),
    claudeShipStewardDefer: true,
  });
  expect(store.getRepoConfig("/repo/steward").claudeShipStewardDefer).toBe(true);
});

test("repo_config: browserAllowedHosts defaults to [], round-trips through set/getRepoConfig", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/browser").browserAllowedHosts).toEqual([]);
  store.setRepoConfig("/repo/browser", {
    ...store.getRepoConfig("/repo/browser"),
    browserAllowedHosts: ["accounts.example.com", "api.example.com"],
  });
  expect(store.getRepoConfig("/repo/browser").browserAllowedHosts).toEqual([
    "accounts.example.com",
    "api.example.com",
  ]);
});

test("repo_config: sharedBrowserEnabled defaults off, round-trips through set/getRepoConfig", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/browser").sharedBrowserEnabled).toBe(false);
  store.setRepoConfig("/repo/browser", {
    ...store.getRepoConfig("/repo/browser"),
    sharedBrowserEnabled: true,
    browserAllowedHosts: [],
  });
  expect(store.getRepoConfig("/repo/browser").sharedBrowserEnabled).toBe(true);
  store.setRepoConfig("/repo/browser", {
    ...store.getRepoConfig("/repo/browser"),
    sharedBrowserEnabled: false,
    browserAllowedHosts: [],
  });
  expect(store.getRepoConfig("/repo/browser").sharedBrowserEnabled).toBe(false);
});

test("repo_config: claudeAiConnectorsEnabled defaults off, round-trips through set/getRepoConfig", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/conn").claudeAiConnectorsEnabled).toBe(false);
  store.setRepoConfig("/repo/conn", {
    ...store.getRepoConfig("/repo/conn"),
    claudeAiConnectorsEnabled: true,
  });
  expect(store.getRepoConfig("/repo/conn").claudeAiConnectorsEnabled).toBe(true);
  expect(store.getRepoConfig("/repo/other").claudeAiConnectorsEnabled).toBe(false);
});

test("sessions: claudeAiConnectors stamp is null until set, then round-trips", () => {
  const store = new SessionStore(":memory:");
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_x",
  });
  expect(store.get(s.id)!.claudeAiConnectors).toBeNull();
  store.setClaudeAiConnectors(s.id, true);
  expect(store.get(s.id)!.claudeAiConnectors).toBe(true);
  store.setClaudeAiConnectors(s.id, false);
  expect(store.get(s.id)!.claudeAiConnectors).toBe(false);
});

// #2069: the epic_stack memo — what makes the composition pass idempotent across ticks/restarts.
test("epic_stack: layers round-trip bottom→top, upsert by child, scoped per epic", () => {
  const store = new SessionStore(":memory:");
  const repo = "/repo/stack";
  expect(store.listEpicStack(repo, 327)).toEqual([]);
  store.recordEpicStackMember(repo, 327, {
    childNumber: 321,
    stackNumber: 7,
    prNumber: 901,
    baseBranch: "shepherd/auto-320",
    position: 2,
  });
  store.recordEpicStackMember(repo, 327, {
    childNumber: 320,
    stackNumber: 7,
    prNumber: 900,
    baseBranch: "epic/327-x",
    position: 1,
  });
  // Another epic in the same repo is a separate stack.
  store.recordEpicStackMember(repo, 400, {
    childNumber: 401,
    stackNumber: 9,
    prNumber: 990,
    baseBranch: "epic/400-y",
    position: 1,
  });

  expect(store.listEpicStack(repo, 327).map((r) => r.childNumber)).toEqual([320, 321]);
  expect(store.listEpicStack(repo, 327)[0]).toMatchObject({
    stackNumber: 7,
    prNumber: 900,
    baseBranch: "epic/327-x",
    position: 1,
  });
  expect(store.listEpicStack(repo, 400).map((r) => r.childNumber)).toEqual([401]);

  // Re-observing a layer updates it in place rather than duplicating it.
  store.recordEpicStackMember(repo, 327, {
    childNumber: 321,
    stackNumber: 8,
    prNumber: 901,
    baseBranch: "shepherd/auto-320",
    position: 2,
  });
  expect(store.listEpicStack(repo, 327)).toHaveLength(2);
  expect(store.listEpicStack(repo, 327)[1]?.stackNumber).toBe(8);
});

// #3197: an incremental epic's layer is stamped landed on its merge — PR-keyed, kept on upsert.
test("epic_stack: markEpicStackLanded stamps the matching PR only and survives an upsert", () => {
  const store = new SessionStore(":memory:");
  const repo = "/repo/landed";
  const member = {
    childNumber: 320,
    stackNumber: 7,
    prNumber: 900,
    baseBranch: "main",
    position: 1,
  };
  store.recordEpicStackMember(repo, 327, member);
  expect(store.listEpicStack(repo, 327)[0]?.landedAt).toBeNull();

  store.markEpicStackLanded(repo, 327, 320, 999); // a different PR of the same child
  expect(store.listEpicStack(repo, 327)[0]?.landedAt).toBeNull();

  store.markEpicStackLanded(repo, 327, 320, 900);
  const at = store.listEpicStack(repo, 327)[0]?.landedAt;
  expect(at).toBeNumber();

  store.recordEpicStackMember(repo, 327, { ...member, stackNumber: 8 });
  store.markEpicStackLanded(repo, 327, 320, 900); // idempotent
  expect(store.listEpicStack(repo, 327)[0]).toMatchObject({ stackNumber: 8, landedAt: at });
});

// #2070: dissolving a stack drops its layers; the wedge marker outlives them.
test("epic_stack_wedge: deleteEpicStack drops one stack, wedges round-trip and clear", () => {
  const store = new SessionStore(":memory:");
  const repo = "/repo/wedge";
  const layer = (childNumber: number, stackNumber: number, position: number) =>
    store.recordEpicStackMember(repo, 327, {
      childNumber,
      stackNumber,
      prNumber: 900 + childNumber,
      baseBranch: "epic/327-x",
      position,
    });
  layer(320, 7, 1);
  layer(321, 7, 2);
  layer(400, 9, 1); // a sibling chain's stack in the SAME epic

  store.deleteEpicStack(repo, 327, 7);
  expect(store.listEpicStack(repo, 327).map((r) => r.childNumber)).toEqual([400]);

  expect(store.listEpicStackWedges(repo, 327)).toEqual([]);
  store.recordEpicStackWedge(repo, 327, {
    childNumber: 321,
    stackNumber: 7,
    stranded: [322, 323],
    detectedAt: 5,
  });
  expect(store.listEpicStackWedges(repo, 327)).toEqual([
    { childNumber: 321, stackNumber: 7, stranded: [322, 323] },
  ]);
  // Another epic's wedges are separate.
  expect(store.listEpicStackWedges(repo, 400)).toEqual([]);

  // Re-detecting refreshes the stranded set in place.
  store.recordEpicStackWedge(repo, 327, {
    childNumber: 321,
    stackNumber: 7,
    stranded: [323],
    detectedAt: 9,
  });
  expect(store.listEpicStackWedges(repo, 327)).toHaveLength(1);
  expect(store.listEpicStackWedges(repo, 327)[0]?.stranded).toEqual([323]);

  store.clearEpicStackWedge(repo, 327, 321);
  expect(store.listEpicStackWedges(repo, 327)).toEqual([]);
});

test("repo_config: drain fields default off/cap-1/default-label/ceiling-80, persist round-trip", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/d")).toMatchObject({
    autoDrainEnabled: false,
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "inherit",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
  });
  store.setRepoConfig("/repo/d", {
    criticEnabled: true,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: true,
    autoMergeEnabled: false,
    buildQueueEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    maxAuto: 3,
    autoLabel: "auto-go",
    priorityLabels: [],
    usageCeilingPct: 65,
    sandboxProfile: "trusted",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    egressExtraHosts: [],
    egressIncludeStandard: "inherit" as const,
    repoMode: "forge",
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    claudeAiConnectorsEnabled: false,
    androidSdkEnabled: false,
    browserAllowedHosts: [],
    hidden: false,
    pinned: false,
    previewStartScript: null,
    previewStartCommand: null,
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    previewOpenMode: "ask",
  });
  expect(store.getRepoConfig("/repo/d")).toMatchObject({
    autoDrainEnabled: true,
    maxAuto: 3,
    autoLabel: "auto-go",
    priorityLabels: [],
    usageCeilingPct: 65,
  });
});

test("repo_config: agentProvider defaults to 'inherit', round-trips, junk reads back as inherit (#3441)", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/cli").agentProvider).toBe("inherit");
  const cfg = store.getRepoConfig("/repo/cli");
  store.setRepoConfig("/repo/cli", { ...cfg, agentProvider: "codex" });
  expect(store.getRepoConfig("/repo/cli").agentProvider).toBe("codex");
  // a full-config literal without the field writes the default
  const withoutCli = { ...store.getRepoConfig("/repo/cli") };
  delete withoutCli.agentProvider;
  store.setRepoConfig("/repo/cli", withoutCli);
  expect(store.getRepoConfig("/repo/cli").agentProvider).toBe("inherit");
  (store as unknown as { db: import("bun:sqlite").Database }).db.run(
    `UPDATE repo_config SET agentProvider = 'gemini' WHERE repoPath = '/repo/cli'`,
  );
  expect(store.getRepoConfig("/repo/cli").agentProvider).toBe("inherit");
});

test("repo_config: defaultModel accepts a curated Codex alias (#3441)", () => {
  const store = new SessionStore(":memory:");
  store.setRepoConfig("/repo/cx", { ...store.getRepoConfig("/repo/cx"), defaultModel: "gpt-5.4" });
  expect(store.getRepoConfig("/repo/cx").defaultModel).toBe("gpt-5.4");
});

test("repo_config: defaultModel defaults to 'inherit', persists an explicit override round-trip", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/m").defaultModel).toBe("inherit");
  const cfg = store.getRepoConfig("/repo/m");
  store.setRepoConfig("/repo/m", { ...cfg, defaultModel: "opus" });
  expect(store.getRepoConfig("/repo/m").defaultModel).toBe("opus");
  // an unrecognised stored value normalises back to "inherit" on read
  store.setRepoConfig("/repo/m", { ...cfg, defaultModel: "bogus" });
  expect(store.getRepoConfig("/repo/m").defaultModel).toBe("inherit");
});

test("create: auto + issueNumber default false/null, persist when set, survive hydrate", () => {
  const s = mk();
  const a = s.create(base);
  expect(a.auto).toBe(false);
  expect(a.issueNumber).toBeNull();
  const b = s.create({ ...base, herdrAgentId: "t2", auto: true, issueNumber: 42 });
  expect(b.auto).toBe(true);
  expect(b.issueNumber).toBe(42);
  // re-read through hydrate()
  expect(s.get(b.id)?.auto).toBe(true);
  expect(s.get(b.id)?.issueNumber).toBe(42);
  expect(s.get(a.id)?.auto).toBe(false);
  expect(s.get(a.id)?.issueNumber).toBeNull();
  expect(s.list({ activeOnly: true }).find((x) => x.id === b.id)?.auto).toBe(true);
});

test("reviews: upsert + read by session, snapshot all", () => {
  const store = new SessionStore(":memory:");
  expect(store.getReview("s1")).toBeNull();
  const v = {
    sessionId: "s1",
    headSha: "abc",
    patchId: "pid-abc",
    decision: "changes_requested" as const,
    summary: "2 issues",
    body: "## findings",
    findings: ["fix the off-by-one", "handle the null case"],
    // #2165: `findings` is the important projection of `findingsMeta`; the nit rides along.
    findingsMeta: [
      { text: "fix the off-by-one", severity: "important" as const, pass: "bug" as const },
      { text: "handle the null case", severity: "important" as const, pass: "bug" as const },
      { text: "helper name reads oddly", severity: "nit" as const, pass: "compliance" as const },
    ],
    addressRound: 1,
    addressCap: 3,
    streakReviews: 2,
    reviewedPatchIds: ["pid-old", "pid-abc"],
    errorRound: 0,
    finalRoundPending: false,
    finalRoundTimeoutMs: 900_000,
    seenNoteIds: ["c1", "c2"],
    url: "u",
    summaryCode: null, // no server-authored reason on a real verdict
    updatedAt: 100,
  };
  store.putReview(v);
  expect(store.getReview("s1")).toEqual(v);
  store.putReview({ ...v, headSha: "def", decision: "commented", updatedAt: 200 });
  expect(store.getReview("s1")?.headSha).toBe("def");
  expect(store.snapshotReviews()).toEqual({
    s1: { ...v, headSha: "def", decision: "commented", updatedAt: 200 },
  });
  store.dropReview("s1");
  expect(store.getReview("s1")).toBeNull();
});

test("reviews: a row with no findingsMeta hydrates it from findings (#2165 migration)", () => {
  const store = new SessionStore(":memory:");
  store.putReview({
    sessionId: "s1",
    headSha: "abc",
    patchId: "pid",
    decision: "changes_requested",
    summary: "1 issue",
    summaryCode: null,
    body: "## findings",
    findings: ["src/a.ts: fix the off-by-one"],
    // findingsMeta omitted entirely — exactly what a row persisted before the column existed
    // looks like once the ALTER backfills it to '[]'.
    addressRound: 1,
    addressCap: 3,
    streakReviews: 1,
    reviewedPatchIds: [],
    errorRound: 0,
    finalRoundPending: false,
    finalRoundTimeoutMs: 900_000,
    seenNoteIds: [],
    updatedAt: 1,
  });
  // Synthesized as important/bug: a legacy finding was raised under the blocking-only contract,
  // so it must keep blocking and keep being re-raised.
  expect(store.getReview("s1")?.findingsMeta).toEqual([
    { text: "src/a.ts: fix the off-by-one", severity: "important", pass: "bug" },
  ]);
  // A row with neither stays empty — nothing to synthesize from.
  store.putReview({ ...store.getReview("s1")!, findings: [], findingsMeta: [], updatedAt: 2 });
  expect(store.getReview("s1")?.findingsMeta).toEqual([]);
});

test("reviews: an unknown persisted severity/pass coerces to important/bug (#2165)", () => {
  const store = new SessionStore(":memory:");
  store.putReview({
    sessionId: "s1",
    headSha: "abc",
    patchId: "pid",
    decision: "commented",
    summary: "",
    summaryCode: null,
    body: "",
    findings: [],
    findingsMeta: [
      // Only reachable by a hand-edited DB, but the read path must not be the place that trusts it:
      // an unknown severity must fail toward blocking, never silently demote to a nit.
      { text: "odd row", severity: "trivial", pass: "perf" } as unknown as CriticFinding,
    ],
    addressRound: 0,
    addressCap: 3,
    streakReviews: 0,
    reviewedPatchIds: [],
    errorRound: 0,
    finalRoundPending: false,
    finalRoundTimeoutMs: 900_000,
    seenNoteIds: [],
    updatedAt: 1,
  });
  expect(store.getReview("s1")?.findingsMeta).toEqual([
    { text: "odd row", severity: "important", pass: "bug" },
  ]);
});

test("reviews: planDrift + note round-trip; unknown levels coerce away (#2155)", () => {
  const store = new SessionStore(":memory:");
  const base = {
    sessionId: "s1",
    headSha: "abc",
    patchId: "pid",
    decision: "commented" as const,
    summary: "looks fine",
    summaryCode: null,
    body: "",
    findings: [],
    addressRound: 0,
    addressCap: 3,
    streakReviews: 0,
    reviewedPatchIds: [],
    errorRound: 0,
    finalRoundPending: false,
    finalRoundTimeoutMs: 900_000,
    seenNoteIds: [],
    updatedAt: 1,
  };
  // A verdict that measured nothing carries no key at all — never a bogus "none".
  store.putReview(base);
  expect(store.getReview("s1")?.planDrift).toBeUndefined();
  expect(store.getReview("s1")?.planDriftNote).toBeUndefined();
  for (const level of ["none", "minor", "major"] as const) {
    store.putReview({ ...base, planDrift: level, planDriftNote: "moved the helper" });
    expect(store.getReview("s1")?.planDrift).toBe(level);
    expect(store.getReview("s1")?.planDriftNote).toBe("moved the helper");
  }
  // A level this build does not know must not reach the lens as a measurement.
  store.putReview({ ...base, planDrift: "catastrophic" as never });
  expect(store.getReview("s1")?.planDrift).toBeUndefined();
});

test("setReviewerSpawnOutcome records the plan-drift measurement beside the outcome (#2155)", () => {
  const s = mk();
  const rec = (id: string) =>
    s.recordReviewerSpawn({
      reviewerSessionId: id,
      taskSessionId: "task-1",
      kind: "review",
      worktreePath: `/wt-${id}`,
      model: null,
      spawnedAt: 1000,
    });
  rec("rev-a");
  rec("rev-b");
  s.setReviewerSpawnOutcome("rev-a", "clean", "major");
  // The plan-gate caller passes no drift; that row must stay unmeasured rather than inherit one.
  s.setReviewerSpawnOutcome("rev-b", "clean");
  const byId = (id: string) => s.listReviewerSpawns().find((r) => r.reviewerSessionId === id)!;
  expect(byId("rev-a").planDrift).toBe("major");
  expect(byId("rev-a").outcome).toBe("clean");
  expect(byId("rev-b").planDrift).toBeNull();
});

test("reviews: summaryCode round-trips; unknown sentinels coerce to null", () => {
  const store = new SessionStore(":memory:");
  const base = {
    sessionId: "s1",
    headSha: "abc",
    patchId: "",
    decision: "error" as const,
    summary: "",
    body: "",
    findings: [],
    addressRound: 0,
    addressCap: 3,
    streakReviews: 0,
    reviewedPatchIds: [],
    errorRound: 1,
    finalRoundPending: false,
    finalRoundTimeoutMs: 900_000,
    seenNoteIds: [],
    updatedAt: 100,
  };
  store.putReview({ ...base, summaryCode: "no-verdict-blocked" });
  expect(store.getReview("s1")?.summaryCode).toBe("no-verdict-blocked");
  // Every sentinel survives the round-trip — a typo'd union member would silently degrade the badge
  // to a blank summary, so assert the whole set rather than one representative.
  for (const code of [
    "no-verdict-timeout",
    "no-verdict-exited",
    "no-verdict-unparseable",
    "membrane-launch", // #2111 — the critic never launched at all
  ] as const) {
    store.putReview({ ...base, summaryCode: code });
    expect(store.getReview("s1")?.summaryCode).toBe(code);
  }
  // A value the UI can't render must not reach it: coerce to null so `summary` is shown instead.
  store.putReview({ ...base, summaryCode: "no-verdict-martian" as never });
  expect(store.getReview("s1")?.summaryCode).toBeNull();
});

test("reviews migration: legacy baked-in English error summary becomes the timeout sentinel", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-review-code-migrate-"));
  const dbPath = join(dir, "test.db");
  try {
    // A reviews table predating the summaryCode column, holding the pre-sentinel prose.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE reviews (
      sessionId TEXT PRIMARY KEY, headSha TEXT NOT NULL, decision TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
      url TEXT, updatedAt INTEGER NOT NULL)`);
    const row = (id: string, decision: string) =>
      raw.run(
        `INSERT INTO reviews (sessionId, headSha, decision, summary, updatedAt)
         VALUES (?, 'abc', ?, 'critic did not produce a verdict', 1)`,
        [id, decision],
      );
    row("s1", "error");
    row("s2", "commented"); // same prose, but a real verdict — must not be touched
    raw.close();

    const store = new SessionStore(dbPath); // opening runs migrateReviewColumns
    expect(store.getReview("s1")?.summaryCode).toBe("no-verdict-timeout");
    expect(store.getReview("s1")?.summary).toBe(""); // blanked so the UI localizes it
    expect(store.getReview("s2")?.summaryCode).toBeNull();
    expect(store.getReview("s2")?.summary).toBe("critic did not produce a verdict");

    // Idempotent: re-opening must not re-flip anything (and must not touch a row whose code was
    // already recorded), else a later real cause could be overwritten by the generic sentinel.
    store.putReview({ ...store.getReview("s1")!, summaryCode: "no-verdict-blocked", summary: "" });
    expect(new SessionStore(dbPath).getReview("s1")?.summaryCode).toBe("no-verdict-blocked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reviews: dismissed round-trips; legacy rows default falsy", () => {
  const store = new SessionStore(":memory:");
  const v = {
    sessionId: "s1",
    headSha: "abc",
    patchId: "pid",
    decision: "changes_requested" as const,
    summary: "",
    body: "",
    findings: ["f"],
    addressRound: 3,
    addressCap: 3,
    streakReviews: 1,
    reviewedPatchIds: [],
    errorRound: 0,
    finalRoundPending: false,
    finalRoundTimeoutMs: 900_000,
    seenNoteIds: [],
    updatedAt: 1,
  };
  store.putReview(v);
  expect(store.getReview("s1")?.dismissed).toBeFalsy();
  store.putReview({ ...v, dismissed: true, updatedAt: 2 });
  expect(store.getReview("s1")?.dismissed).toBe(true);
  expect(store.snapshotReviews().s1!.dismissed).toBe(true);
});

test("reviews: autoRetryAt round-trips through put/get/snapshot; absent reads as no key", () => {
  const store = new SessionStore(":memory:");
  const v = {
    sessionId: "s1",
    headSha: "abc",
    patchId: "",
    decision: "error" as const,
    summary: "",
    body: "",
    findings: [],
    addressRound: 0,
    addressCap: 3,
    streakReviews: 0,
    reviewedPatchIds: [],
    errorRound: 1,
    finalRoundPending: false,
    finalRoundTimeoutMs: 900_000,
    seenNoteIds: [],
    updatedAt: 1,
  };
  store.putReview(v);
  expect(store.getReview("s1")?.autoRetryAt).toBeUndefined();
  store.putReview({ ...v, autoRetryAt: 120_001, updatedAt: 2 });
  expect(store.getReview("s1")?.autoRetryAt).toBe(120_001);
  expect(store.snapshotReviews().s1!.autoRetryAt).toBe(120_001);
});

test("reviews migration: adding autoRetryAt makes stranded technical-error rows due ONCE", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-review-autoretry-migrate-"));
  const dbPath = join(dir, "test.db");
  try {
    // A reviews table from before the autoRetryAt column, with the rows a deploy finds.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE reviews (
      sessionId TEXT PRIMARY KEY, headSha TEXT NOT NULL, decision TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
      errorRound INTEGER NOT NULL DEFAULT 0, addressCap INTEGER NOT NULL DEFAULT 3,
      spawnAborted INTEGER NOT NULL DEFAULT 0, dismissed INTEGER NOT NULL DEFAULT 0,
      url TEXT, updatedAt INTEGER NOT NULL)`);
    const row = (id: string, decision: string, errorRound: number, aborted = 0, dismissed = 0) =>
      raw.run(
        `INSERT INTO reviews (sessionId, headSha, decision, errorRound, spawnAborted, dismissed, updatedAt)
         VALUES (?, 'abc', ?, ?, ?, ?, 1)`,
        [id, decision, errorRound, aborted, dismissed],
      );
    row("stranded", "error", 1); // a Codex critic killed by the empty -o file
    row("spent", "error", 3); // budget already spent → stays with the operator
    row("aborted", "error", 1, 1); // pre-spawn abort keeps its own re-attempt path
    row("dismissed", "error", 1, 0, 1); // the operator took it over
    row("findings", "changes_requested", 0); // substantive → never retried
    raw.close();

    const before = Date.now();
    const store = new SessionStore(dbPath);
    expect(store.getReview("stranded")?.autoRetryAt).toBeGreaterThanOrEqual(before);
    for (const id of ["spent", "aborted", "dismissed", "findings"])
      expect(store.getReview(id)?.autoRetryAt).toBeUndefined();

    // Once only: a re-open must not re-arm a row the service has since settled.
    store.putReview({ ...store.getReview("stranded")!, autoRetryAt: null });
    expect(new SessionStore(dbPath).getReview("stranded")?.autoRetryAt).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reviews: findings/addressRound/addressCap/errorRound/seenNoteIds default when absent", () => {
  const store = new SessionStore(":memory:");
  // a verdict row written before the #247 columns existed (missing the new fields)
  store.putReview({
    sessionId: "s2",
    headSha: "abc",
    decision: "commented",
    summary: "",
    body: "",
    findings: [],
    addressRound: 0,
    updatedAt: 1,
  } as unknown as ReviewVerdict);
  const r = store.getReview("s2");
  expect(r?.findings).toEqual([]);
  expect(r?.addressRound).toBe(0);
  expect(r?.addressCap).toBe(3); // backfilled to the migration default
  expect(r?.errorRound).toBe(0);
  expect(r?.streakReviews).toBe(0); // backfilled to the migration default
  expect(r?.reviewedPatchIds).toEqual([]); // backfilled to '[]'
  expect(r?.seenNoteIds).toEqual([]);
  expect(r?.patchId).toBe(""); // pre-rebase-skip rows backfill to '' (unknown → always reviews)
  expect(r?.finalRoundPending).toBe(false); // backfilled to the migration default
  expect(r?.finalRoundTimeoutMs).toBe(900_000);
});

test("bumpReviewHead: re-points head + updatedAt, leaves the verdict otherwise intact", () => {
  const store = new SessionStore(":memory:");
  const v = {
    sessionId: "s1",
    headSha: "abc",
    patchId: "pid-1",
    decision: "changes_requested" as const,
    summary: "still broken",
    body: "## findings",
    findings: ["fix the off-by-one"],
    findingsMeta: [
      { text: "fix the off-by-one", severity: "important" as const, pass: "bug" as const },
    ],
    addressRound: 2,
    addressCap: 3,
    streakReviews: 2,
    reviewedPatchIds: ["pid-1"],
    errorRound: 0,
    finalRoundPending: false,
    finalRoundTimeoutMs: 900_000,
    seenNoteIds: ["c1"],
    url: "u",
    summaryCode: null, // no server-authored reason on a real verdict
    updatedAt: 100,
  };
  store.putReview(v);
  store.bumpReviewHead("s1", "def", 200);
  // identical-content rebase: head + clock move, everything else (incl. patchId) holds
  expect(store.getReview("s1")).toEqual({ ...v, headSha: "def", updatedAt: 200 });
});

test("putReview round-trips finalRoundPending + finalRoundTimeoutMs", () => {
  const store = new SessionStore(":memory:");
  store.putReview({
    sessionId: "s1",
    headSha: "abc",
    patchId: "",
    decision: "changes_requested",
    summary: "",
    body: "",
    findings: ["x"],
    addressRound: 3,
    addressCap: 3,
    streakReviews: 0,
    reviewedPatchIds: [],
    errorRound: 0,
    finalRoundPending: true,
    finalRoundTimeoutMs: 900_000,
    seenNoteIds: [],
    updatedAt: 1,
  });
  const got = store.getReview("s1");
  expect(got?.finalRoundPending).toBe(true);
  expect(got?.finalRoundTimeoutMs).toBe(900_000);
});

test("readyToMerge: defaults false on create, round-trips through update", () => {
  const s = mk();
  const a = s.create(base);
  expect(a.readyToMerge).toBe(false);
  expect(s.get(a.id)?.readyToMerge).toBe(false);
  s.update(a.id, { readyToMerge: true });
  expect(s.get(a.id)?.readyToMerge).toBe(true);
  s.update(a.id, { readyToMerge: false });
  expect(s.get(a.id)?.readyToMerge).toBe(false);
});

test("get / list / update / archive", () => {
  const s = mk();
  const a = s.create(base);
  expect(s.get(a.id)?.name).toBe("repo-flatten");
  s.update(a.id, { status: "blocked", lastState: "blocked" });
  expect(s.get(a.id)?.status).toBe("blocked");
  expect(s.list().length).toBe(1);
  s.archive(a.id);
  expect(s.get(a.id)?.status).toBe("archived");
  expect(s.get(a.id)?.archivedAt).toBeGreaterThan(0);
  expect(s.get(a.id)?.archiveReason).toBe("operator");
  expect(s.list({ activeOnly: true }).length).toBe(0);
});

test("archive persists an explicit completion reason", () => {
  const s = mk();
  const reasons = ["operator", "merged", "drain", "relaunch"] as const;
  for (const reason of reasons) {
    const row = s.create({ ...base, herdrAgentId: `term-${reason}` });
    s.archive(row.id, reason);
    expect(s.get(row.id)?.archiveReason).toBe(reason);
  }
});

test("archive preserves the first completion reason", () => {
  const s = mk();
  const row = s.create(base);
  s.archive(row.id, "drain");
  const firstArchivedAt = s.get(row.id)?.archivedAt;
  s.archive(row.id, "operator");
  expect(s.get(row.id)?.archiveReason).toBe("drain");
  expect(s.get(row.id)?.archivedAt).toBe(firstArchivedAt);
});

test("unarchive clears archivedAt to null", () => {
  const s = mk();
  const a = s.create(base);
  s.archive(a.id);
  expect(s.get(a.id)?.archivedAt).toBeGreaterThan(0);
  s.unarchive(a.id);
  expect(s.get(a.id)?.archivedAt).toBeNull();
  expect(s.get(a.id)?.archiveReason).toBeNull();
  // status stays archived (finishResumeSpawn updates it separately)
  expect(s.get(a.id)?.status).toBe("archived");
});

test("unarchive is a no-op for an already-null archivedAt (legacy row)", () => {
  const s = mk();
  const a = s.create(base);
  // legacy: status flipped without stamping archivedAt
  s.update(a.id, { status: "archived" });
  expect(s.get(a.id)?.archivedAt).toBeNull();
  s.unarchive(a.id); // must not throw
  expect(s.get(a.id)?.archivedAt).toBeNull();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

test("pruneArchivedSessions: count rule keeps newest N, deletes older archived", async () => {
  const s = mk();
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const a = s.create({ ...base, herdrAgentId: `t${i}` });
    s.archive(a.id);
    ids.push(a.id);
    await sleep(2); // distinct archivedAt so the rank ordering is deterministic
  }
  // huge age window → only the count rule bites; keep the newest 2
  const removed = s.pruneArchivedSessions({ maxAgeMs: YEAR_MS, keepNewest: 2 });
  expect(removed).toBe(1);
  expect(s.get(ids[0]!)).toBeNull(); // oldest evicted
  expect(s.get(ids[1]!)).not.toBeNull();
  expect(s.get(ids[2]!)).not.toBeNull();
});

test("pruneArchivedSessions: age rule deletes archived older than the window (even within count)", async () => {
  const s = mk();
  const a = s.create(base);
  s.archive(a.id);
  await sleep(5);
  // 1ms window → the 5ms-old row is past it; keepNewest is generous so only age bites
  const removed = s.pruneArchivedSessions({ maxAgeMs: 1, keepNewest: 250 });
  expect(removed).toBe(1);
  expect(s.get(a.id)).toBeNull();
});

test("pruneArchivedSessions: recent archived within both limits is kept", () => {
  const s = mk();
  const a = s.create(base);
  s.archive(a.id);
  const removed = s.pruneArchivedSessions({ maxAgeMs: 30 * 24 * 60 * 60 * 1000, keepNewest: 250 });
  expect(removed).toBe(0);
  expect(s.get(a.id)).not.toBeNull();
});

const owe = (s: SessionStore, sessionId: string) =>
  s.materializePostMergeSteps({
    sessionId,
    desig: "TASK-1",
    repoPath: "/r",
    prNumber: 1,
    prTitle: "t",
    steps: [{ id: "ms1", text: "do it", postMerge: true, doneAt: null }],
  });

test("pruneArchivedSessions: keeps a session that owes post-merge steps until they are cleared", async () => {
  const s = mk();
  const ticked = s.create({ ...base, herdrAgentId: "ticked" });
  const dismissed = s.create({ ...base, herdrAgentId: "dismissed" });
  for (const a of [ticked, dismissed]) {
    s.archive(a.id);
    owe(s, a.id);
  }
  await sleep(5);
  const both = { maxAgeMs: 1, keepNewest: 0 };
  expect(s.pruneArchivedSessions(both)).toBe(0);
  s.setPostMergeStepDone(ticked.id, "ms1", true);
  s.dismissPostMergeSteps(dismissed.id);
  expect(s.pruneArchivedSessions(both)).toBe(2);
  expect(s.get(ticked.id)).toBeNull();
});

test("listDoneSessions: an owed session stays listed past the cutoff until cleared", async () => {
  const s = mk();
  const a = s.create(base);
  s.archive(a.id);
  owe(s, a.id);
  await sleep(2);
  expect(s.listDoneSessions(Date.now()).map((x) => x.id)).toEqual([a.id]);
  s.dismissPostMergeSteps(a.id);
  expect(s.listDoneSessions(Date.now())).toEqual([]);
});

test("unarchive: a session whose PR merged leaves the drain, others keep auto", () => {
  const s = mk();
  const mkAuto = (name: string) => s.create({ ...base, herdrAgentId: name, auto: true });
  const merged = mkAuto("merged");
  s.archive(merged.id, "merged");
  const byOperator = mkAuto("op-owed");
  s.archive(byOperator.id, "operator");
  owe(s, byOperator.id);
  const unmerged = mkAuto("op");
  s.archive(unmerged.id, "operator");
  for (const x of [merged, byOperator, unmerged]) s.unarchive(x.id);
  expect(s.get(merged.id)?.auto).toBe(false);
  expect(s.get(byOperator.id)?.auto).toBe(false);
  expect(s.get(unmerged.id)?.auto).toBe(true);
});

test("pruneArchivedSessions: never deletes non-archived rows, however aggressive the sweep", () => {
  const s = mk();
  const a = s.create(base); // status 'running', never archived
  // keepNewest 0 + zero age window would evict every *archived* row — live rows are exempt
  const removed = s.pruneArchivedSessions({ maxAgeMs: 0, keepNewest: 0 });
  expect(removed).toBe(0);
  expect(s.get(a.id)).not.toBeNull();
});

test("pruneArchivedSessions: cascades the victim's review, keeps survivors', leaves signals", async () => {
  const s = mk();
  const victim = s.create({ ...base, herdrAgentId: "tv" });
  s.archive(victim.id);
  await sleep(2);
  const keep = s.create({ ...base, herdrAgentId: "tk" });
  s.archive(keep.id);
  const review = (sessionId: string, headSha: string) =>
    ({
      sessionId,
      headSha,
      decision: "commented",
      summary: "",
      body: "",
      findings: [],
      addressRound: 0,
      updatedAt: 1,
    }) as unknown as ReviewVerdict;
  s.putReview(review(victim.id, "a"));
  s.putReview(review(keep.id, "b"));
  s.addSignal({ repoPath: base.repoPath, sessionId: victim.id, kind: "reply", payload: "x" });
  const removed = s.pruneArchivedSessions({ maxAgeMs: YEAR_MS, keepNewest: 1 });
  expect(removed).toBe(1);
  expect(s.get(victim.id)).toBeNull();
  expect(s.getReview(victim.id)).toBeNull(); // review cascaded with the session
  expect(s.getReview(keep.id)).not.toBeNull(); // survivor's review intact
  expect(s.listSignals(base.repoPath).length).toBe(1); // signals untouched (own prune)
});

test("pruneArchivedSessions: legacy archived row with null archivedAt expires via COALESCE fallback", async () => {
  const s = mk();
  const a = s.create(base);
  // legacy path: status flipped to archived without stamping archivedAt
  s.update(a.id, { status: "archived" });
  expect(s.get(a.id)?.archivedAt).toBeNull();
  await sleep(5); // age updatedAt/createdAt past the window so the fallback rank is "old"
  const removed = s.pruneArchivedSessions({ maxAgeMs: 1, keepNewest: 250 });
  expect(removed).toBe(1);
  expect(s.get(a.id)).toBeNull();
});

const recap = (sessionId: string, over: Partial<Recap> = {}): Recap => ({
  sessionId,
  state: "ready",
  headSha: "sha",
  base: "",
  verdict: "ready",
  headline: "done",
  body: "",
  openItems: [],
  changedFiles: [],
  spawnSessionId: "spawn",
  cwd: "/tmp",
  model: null,
  spawnedAt: 1,
  generatedAt: 2,
  updatedAt: 2,
  ...over,
});

test("listDoneSessions: only archived sessions with archivedAt >= cutoff, newest-first", async () => {
  const s = mk();
  // a running (never-archived) session must be excluded regardless of cutoff
  s.create({ ...base, herdrAgentId: "live" });
  const old = s.create({ ...base, herdrAgentId: "old" });
  s.archive(old.id);
  await sleep(5);
  const cutoff = Date.now();
  await sleep(2);
  const mid = s.create({ ...base, herdrAgentId: "mid" });
  s.archive(mid.id);
  await sleep(2);
  const recent = s.create({ ...base, herdrAgentId: "recent" });
  s.archive(recent.id);

  const got = s.listDoneSessions(cutoff);
  // old archived (before cutoff) and the live row are both excluded; newest-first ordering
  expect(got.map((x) => x.id)).toEqual([recent.id, mid.id]);
});

test("pruneArchivedSessions: cascades the victim's recap, keeps survivor's", async () => {
  const s = mk();
  const victim = s.create({ ...base, herdrAgentId: "tv" });
  s.archive(victim.id);
  await sleep(2);
  const keep = s.create({ ...base, herdrAgentId: "tk" });
  s.archive(keep.id);
  s.putRecap(recap(victim.id, { changedFiles: ["a.ts"] }));
  s.putRecap(recap(keep.id, { changedFiles: ["b.ts"] }));
  const removed = s.pruneArchivedSessions({ maxAgeMs: YEAR_MS, keepNewest: 1 });
  expect(removed).toBe(1);
  expect(s.getRecap(victim.id)).toBeNull(); // recap pruned with the session
  expect(s.getRecap(keep.id)).not.toBeNull(); // survivor's recap intact
});

test("recap failure details round-trip and legacy empty rows remain visible in snapshots", () => {
  const s = mk();
  const failed = recap("failed", {
    state: "failed",
    failure: {
      code: "timed-out",
      provider: "codex",
      model: "gpt-5.5",
      detail: "agent produced no verdict",
    },
  });
  const empty = recap("empty", { state: "empty" });
  s.putRecap(failed);
  s.putRecap(empty);

  expect(s.getRecap("failed")?.failure).toEqual(failed.failure);
  expect(s.snapshotRecaps().empty?.state).toBe("empty");
});

function newMergeInput() {
  return {
    name: "n",
    prompt: "p",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "a",
  };
}

test("merging fields default null and round-trip through update", () => {
  const store = new SessionStore(":memory:");
  const s = store.create(newMergeInput());
  expect(s.mergingSince).toBeNull();
  expect(s.mergingTrainId).toBeNull();

  store.update(s.id, { mergingSince: 1234, mergingTrainId: "train-1" });
  const got = store.get(s.id)!;
  expect(got.mergingSince).toBe(1234);
  expect(got.mergingTrainId).toBe("train-1");

  // a later unrelated update preserves them (mirrors readyToMerge survival)
  store.update(s.id, { status: "idle" });
  const after = store.get(s.id)!;
  expect(after.mergingSince).toBe(1234);
  expect(after.mergingTrainId).toBe("train-1");

  store.update(s.id, { mergingSince: null, mergingTrainId: null });
  const cleared = store.get(s.id)!;
  expect(cleared.mergingSince).toBeNull();
  expect(cleared.mergingTrainId).toBeNull();
});

test("repo config: autoMergeEnabled defaults false and round-trips", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/r").autoMergeEnabled).toBe(false);
  const cfg = store.getRepoConfig("/r");
  store.setRepoConfig("/r", { ...cfg, autoMergeEnabled: true });
  expect(store.getRepoConfig("/r").autoMergeEnabled).toBe(true);
});

test("repo config: buildQueueEnabled defaults false and round-trips", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/r").buildQueueEnabled).toBe(false);
  const cfg = store.getRepoConfig("/r");
  store.setRepoConfig("/r", { ...cfg, buildQueueEnabled: true });
  expect(store.getRepoConfig("/r").buildQueueEnabled).toBe(true);
});

test("repo config: sandboxProfile defaults inherit on a fresh DB (#2100)", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/r").sandboxProfile).toBe("inherit");
});

test("repo config: sandboxProfile round-trips through set/get", () => {
  const store = new SessionStore(":memory:");
  const cfg = store.getRepoConfig("/r");
  store.setRepoConfig("/r", { ...cfg, sandboxProfile: "autonomous" });
  expect(store.getRepoConfig("/r").sandboxProfile).toBe("autonomous");
  store.setRepoConfig("/r", { ...cfg, sandboxProfile: "standard" });
  expect(store.getRepoConfig("/r").sandboxProfile).toBe("standard");
});

test("repo config: a garbage stored sandboxProfile falls back to inherit (#4586)", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-sandbox-"));
  const dbPath = join(dir, "test.db");
  try {
    // Seed the row through a real store, then scribble a garbage value directly.
    const store = new SessionStore(dbPath);
    const cfg = store.getRepoConfig("/r");
    store.setRepoConfig("/r", { ...cfg, sandboxProfile: "standard" });
    const raw = new Database(dbPath);
    raw.run(`UPDATE repo_config SET sandboxProfile = 'bogus' WHERE repoPath = '/r'`);
    raw.close();
    // a fresh store reads the garbage value and the guard maps it to inherit
    expect(new SessionStore(dbPath).getRepoConfig("/r").sandboxProfile).toBe("inherit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repo_config migration: an old row without sandboxProfile is pinned trusted; later rows default to inherit (#4586)", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-migrate-"));
  const dbPath = join(dir, "test.db");
  try {
    // Pre-create a minimal repo_config table predating the sandboxProfile column.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE repo_config (
      repoPath TEXT PRIMARY KEY, criticEnabled INTEGER NOT NULL DEFAULT 1,
      updatedAt INTEGER NOT NULL)`);
    raw.run(`INSERT INTO repo_config (repoPath, criticEnabled, updatedAt) VALUES ('/old', 1, 1)`);
    raw.close();
    // opening through the store adds the column and pins the pre-existing row to trusted
    const store = new SessionStore(dbPath);
    expect(store.getRepoConfig("/old").sandboxProfile).toBe("trusted");
    const after = new Database(dbPath);
    after.run(`INSERT INTO repo_config (repoPath, updatedAt) VALUES ('/new', 2)`);
    after.close();
    expect(new SessionStore(dbPath).getRepoConfig("/new").sandboxProfile).toBe("inherit");
    expect(new SessionStore(dbPath).getRepoConfig("/old").sandboxProfile).toBe("trusted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#4586: a fresh row without sandboxProfile reads inherit; explicit trusted survives a reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-sandbox-default-"));
  const dbPath = join(dir, "test.db");
  try {
    const store = new SessionStore(dbPath);
    store.setRepoConfig("/explicit", {
      ...store.getRepoConfig("/explicit"),
      sandboxProfile: "trusted",
    });
    const raw = new Database(dbPath);
    raw.run(`INSERT INTO repo_config (repoPath, updatedAt) VALUES ('/bare', 1)`);
    raw.close();
    const reopened = new SessionStore(dbPath);
    expect(reopened.getRepoConfig("/bare").sandboxProfile).toBe("inherit");
    expect(reopened.getRepoConfig("/explicit").sandboxProfile).toBe("trusted");
    expect(reopened.trustedSandboxRepos().map((r) => r.repoPath)).toEqual(["/explicit"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#4586: sandbox nudge dismissals persist across a reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-sandbox-nudge-"));
  const dbPath = join(dir, "test.db");
  try {
    const store = new SessionStore(dbPath);
    store.dismissSandboxNudge("/a");
    store.dismissSandboxNudge("/a");
    store.dismissSandboxNudge("/b");
    expect([...new SessionStore(dbPath).sandboxNudgeDismissed()]).toEqual(["/a", "/b"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repo_config migration: an old row without agentProvider gains the inherit default (#3441)", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-agent-provider-migrate-"));
  const dbPath = join(dir, "test.db");
  try {
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE repo_config (
      repoPath TEXT PRIMARY KEY, criticEnabled INTEGER NOT NULL DEFAULT 1,
      updatedAt INTEGER NOT NULL)`);
    raw.run(`INSERT INTO repo_config (repoPath, criticEnabled, updatedAt) VALUES ('/old', 1, 1)`);
    raw.close();
    expect(new SessionStore(dbPath).getRepoConfig("/old").agentProvider).toBe("inherit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repo_config migration: an old row without previewOpenMode gains the ask default", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-preview-mode-migrate-"));
  const dbPath = join(dir, "test.db");
  try {
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE repo_config (
      repoPath TEXT PRIMARY KEY, criticEnabled INTEGER NOT NULL DEFAULT 1,
      updatedAt INTEGER NOT NULL)`);
    raw.run(`INSERT INTO repo_config (repoPath, criticEnabled, updatedAt) VALUES ('/old', 1, 1)`);
    raw.close();
    const store = new SessionStore(dbPath);
    expect(store.getRepoConfig("/old").defaultTaskInstanceId).toBeNull();
    expect(store.getRepoConfig("/old").previewOpenMode).toBe("ask");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repo_config: invalid previewOpenMode hydrates to ask", () => {
  const store = new SessionStore(":memory:");
  store.setRepoConfig("/repo", { ...store.getRepoConfig("/repo"), previewOpenMode: "inline" });
  (store as unknown as { db: import("bun:sqlite").Database }).db.run(
    `UPDATE repo_config SET previewOpenMode = 'sideways' WHERE repoPath = '/repo'`,
  );
  expect(store.getRepoConfig("/repo").previewOpenMode).toBe("ask");
});

test("session: sandboxApplied/sandboxDegraded default null/false, set via setSandboxState, round-trip", () => {
  const s = mk();
  const a = s.create(base);
  expect(a.sandboxApplied).toBeNull();
  expect(a.sandboxDegraded).toBe(false);
  expect(s.get(a.id)?.sandboxApplied).toBeNull();
  expect(s.get(a.id)?.sandboxDegraded).toBe(false);
  s.setSandboxState(a.id, { applied: "autonomous", degraded: true });
  expect(s.get(a.id)?.sandboxApplied).toBe("autonomous");
  expect(s.get(a.id)?.sandboxDegraded).toBe(true);
  // partial patch leaves the untouched field intact
  s.setSandboxState(a.id, { degraded: false });
  expect(s.get(a.id)?.sandboxApplied).toBe("autonomous");
  expect(s.get(a.id)?.sandboxDegraded).toBe(false);
  // clearing applied back to null
  s.setSandboxState(a.id, { applied: null });
  expect(s.get(a.id)?.sandboxApplied).toBeNull();
});

test("session: create accepts sandboxApplied/sandboxDegraded inputs and survives hydrate", () => {
  const s = mk();
  const a = s.create({ ...base, sandboxApplied: "standard", sandboxDegraded: true });
  expect(a.sandboxApplied).toBe("standard");
  expect(a.sandboxDegraded).toBe(true);
  expect(s.get(a.id)?.sandboxApplied).toBe("standard");
  expect(s.get(a.id)?.sandboxDegraded).toBe(true);
});

test("session: egressApplied/egressDegraded default false, round-trip via create", () => {
  const s = mk();
  const a = s.create(base);
  expect(a.egressApplied).toBe(false);
  expect(a.egressDegraded).toBe(false);
  expect(s.get(a.id)?.egressApplied).toBe(false);
  expect(s.get(a.id)?.egressDegraded).toBe(false);
  const b = s.create({ ...base, herdrAgentId: "t2", egressApplied: true, egressDegraded: true });
  expect(b.egressApplied).toBe(true);
  expect(b.egressDegraded).toBe(true);
  expect(s.get(b.id)?.egressApplied).toBe(true);
  expect(s.get(b.id)?.egressDegraded).toBe(true);
});

test("session: setSandboxState patches egressApplied/egressDegraded without disturbing sandboxApplied/sandboxDegraded", () => {
  const s = mk();
  const a = s.create({ ...base, sandboxApplied: "autonomous", sandboxDegraded: false });
  s.setSandboxState(a.id, { egressApplied: true, egressDegraded: false });
  const r1 = s.get(a.id)!;
  expect(r1.sandboxApplied).toBe("autonomous"); // untouched
  expect(r1.sandboxDegraded).toBe(false); // untouched
  expect(r1.egressApplied).toBe(true);
  expect(r1.egressDegraded).toBe(false);
  // patch egressDegraded only
  s.setSandboxState(a.id, { egressDegraded: true });
  const r2 = s.get(a.id)!;
  expect(r2.egressApplied).toBe(true); // untouched
  expect(r2.egressDegraded).toBe(true);
  expect(r2.sandboxApplied).toBe("autonomous"); // still untouched
});

test("session: legacy row (egressApplied/egressDegraded columns defaulting 0) reads as false", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-egress-legacy-"));
  const dbPath = join(dir, "test.db");
  try {
    // Seed a DB without the egress columns, simulating a pre-feature DB.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, desig TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
      repoPath TEXT NOT NULL, baseBranch TEXT NOT NULL, branch TEXT,
      worktreePath TEXT NOT NULL, isolated INTEGER NOT NULL,
      herdrSession TEXT NOT NULL, herdrAgentId TEXT NOT NULL,
      claudeSessionId TEXT NOT NULL DEFAULT '',
      model TEXT, status TEXT NOT NULL, lastState TEXT NOT NULL,
      auto INTEGER NOT NULL DEFAULT 0, issueNumber INTEGER,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, archivedAt INTEGER)`);
    raw.run(
      `INSERT INTO sessions (id, desig, name, prompt, repoPath, baseBranch, worktreePath, isolated, herdrSession, herdrAgentId, status, lastState, createdAt, updatedAt)
       VALUES ('leg1', 'TASK-01', 'n', 'p', '/r', 'main', '/wt', 1, 'h', 't', 'running', 'idle', 1, 1)`,
    );
    raw.close();
    const store = new SessionStore(dbPath);
    const s = store.get("leg1")!;
    expect(s.egressApplied).toBe(false);
    expect(s.egressDegraded).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repo_config: egressExtraHosts round-trips through set/get", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/r").egressExtraHosts).toEqual([]);
  const cfg = store.getRepoConfig("/r");
  store.setRepoConfig("/r", { ...cfg, egressExtraHosts: ["registry.npmjs.org"] });
  expect(store.getRepoConfig("/r").egressExtraHosts).toEqual(["registry.npmjs.org"]);
  store.setRepoConfig("/r", { ...cfg, egressExtraHosts: ["a.example.com", "b.example.com"] });
  expect(store.getRepoConfig("/r").egressExtraHosts).toEqual(["a.example.com", "b.example.com"]);
});

test("repo_config: egressExtraHosts missing/null in DB → []", () => {
  const store = new SessionStore(":memory:");
  // No row → default []
  expect(store.getRepoConfig("/missing").egressExtraHosts).toEqual([]);
});

test("repo_config: invalid JSON in egressExtraHosts column → []", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-egress-json-"));
  const dbPath = join(dir, "test.db");
  try {
    const store = new SessionStore(dbPath);
    const cfg = store.getRepoConfig("/r");
    store.setRepoConfig("/r", { ...cfg, egressExtraHosts: ["pkg.example.com"] });
    // Scribble invalid JSON directly into the column.
    const raw = new Database(dbPath);
    raw.run(`UPDATE repo_config SET egressExtraHosts = 'NOT_JSON' WHERE repoPath = '/r'`);
    raw.close();
    expect(new SessionStore(dbPath).getRepoConfig("/r").egressExtraHosts).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session: research defaults false, round-trips via create + get", () => {
  const s = mk();
  // absent → false
  const a = s.create(base);
  expect(a.research).toBe(false);
  expect(s.get(a.id)?.research).toBe(false);
  // explicitly true → true
  const b = s.create({ ...base, herdrAgentId: "t2", research: true });
  expect(b.research).toBe(true);
  expect(s.get(b.id)?.research).toBe(true);
  // explicitly false → false
  const c = s.create({ ...base, herdrAgentId: "t3", research: false });
  expect(c.research).toBe(false);
  expect(s.get(c.id)?.research).toBe(false);
});

test("session: research migration — pre-existing row without column reads as false", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-research-legacy-"));
  const dbPath = join(dir, "test.db");
  try {
    // Seed a DB without the research column, simulating a pre-feature DB.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, desig TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
      repoPath TEXT NOT NULL, baseBranch TEXT NOT NULL, branch TEXT,
      worktreePath TEXT NOT NULL, isolated INTEGER NOT NULL,
      herdrSession TEXT NOT NULL, herdrAgentId TEXT NOT NULL,
      claudeSessionId TEXT NOT NULL DEFAULT '',
      model TEXT, status TEXT NOT NULL, lastState TEXT NOT NULL,
      auto INTEGER NOT NULL DEFAULT 0, issueNumber INTEGER,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, archivedAt INTEGER)`);
    raw.run(
      `INSERT INTO sessions (id, desig, name, prompt, repoPath, baseBranch, worktreePath, isolated, herdrSession, herdrAgentId, status, lastState, createdAt, updatedAt)
       VALUES ('leg1', 'TASK-01', 'n', 'p', '/r', 'main', '/wt', 1, 'h', 't', 'running', 'idle', 1, 1)`,
    );
    raw.close();
    const store = new SessionStore(dbPath);
    const s = store.get("leg1")!;
    expect(s.research).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session: landingRepair defaults false, round-trips via create + get", () => {
  const s = mk();
  // absent → false
  const a = s.create(base);
  expect(a.landingRepair).toBe(false);
  expect(s.get(a.id)?.landingRepair).toBe(false);
  // explicitly true → true
  const b = s.create({ ...base, herdrAgentId: "t2", landingRepair: true });
  expect(b.landingRepair).toBe(true);
  expect(s.get(b.id)?.landingRepair).toBe(true);
  // explicitly false → false
  const c = s.create({ ...base, herdrAgentId: "t3", landingRepair: false });
  expect(c.landingRepair).toBe(false);
  expect(s.get(c.id)?.landingRepair).toBe(false);
});

test("session: landingRepair migration — pre-existing row without column reads as false", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-landingrepair-legacy-"));
  const dbPath = join(dir, "test.db");
  try {
    // Seed a DB without the landingRepair column, simulating a pre-feature DB.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, desig TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
      repoPath TEXT NOT NULL, baseBranch TEXT NOT NULL, branch TEXT,
      worktreePath TEXT NOT NULL, isolated INTEGER NOT NULL,
      herdrSession TEXT NOT NULL, herdrAgentId TEXT NOT NULL,
      claudeSessionId TEXT NOT NULL DEFAULT '',
      model TEXT, status TEXT NOT NULL, lastState TEXT NOT NULL,
      auto INTEGER NOT NULL DEFAULT 0, issueNumber INTEGER,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, archivedAt INTEGER)`);
    raw.run(
      `INSERT INTO sessions (id, desig, name, prompt, repoPath, baseBranch, worktreePath, isolated, herdrSession, herdrAgentId, status, lastState, createdAt, updatedAt)
       VALUES ('leg1', 'TASK-01', 'n', 'p', '/r', 'main', '/wt', 1, 'h', 't', 'running', 'idle', 1, 1)`,
    );
    raw.close();
    const store = new SessionStore(dbPath);
    const s = store.get("leg1")!;
    expect(s.landingRepair).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session: autoMergeEnabled override + rebase count round-trip", () => {
  const store = new SessionStore(":memory:");
  const s = store.create(base);
  expect(s.autoMergeEnabled).toBeNull();
  expect(s.autoMergeRebaseCount).toBe(0);
  store.setAutoMergeState(s.id, { enabled: true });
  expect(store.get(s.id)!.autoMergeEnabled).toBe(true);
  store.setAutoMergeState(s.id, { rebaseCount: 3 });
  expect(store.get(s.id)!.autoMergeRebaseCount).toBe(3);
  // rebaseHead round-trip: string then null
  expect(s.autoMergeRebaseHead).toBeNull();
  store.setAutoMergeState(s.id, { rebaseHead: "deadbeef" });
  expect(store.get(s.id)!.autoMergeRebaseHead).toBe("deadbeef");
  store.setAutoMergeState(s.id, { rebaseHead: null });
  expect(store.get(s.id)!.autoMergeRebaseHead).toBeNull();
});

test("desig: no reuse after prune — counter is strictly monotonic", async () => {
  const s = mk();
  const a = s.create(base);
  expect(a.desig).toBe("TASK-01");
  s.archive(a.id);
  // negative maxAgeMs makes cutoff land in the future → the just-archived row is within the age
  // window AND keepNewest:0 evicts it by rank; confirm it's gone
  const removed = s.pruneArchivedSessions({ maxAgeMs: -Number.MAX_SAFE_INTEGER, keepNewest: 0 });
  expect(removed).toBe(1);
  expect(s.get(a.id)).toBeNull();
  // pre-fix: COUNT(*) would drop to 0 → next desig is TASK-01 again (collision)
  const b = s.create({ ...base, herdrAgentId: "term_2" });
  expect(b.desig).toBe("TASK-02");
});

test("desig: seed from pre-existing DB high-water mark", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-seed-"));
  const dbPath = join(dir, "test.db");
  try {
    // Pre-populate a raw DB with desig='TASK-09' so the seed subquery finds max=9.
    // Use the full sessions schema so migrateSessionColumns + INSERT in create() work.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, desig TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
      repoPath TEXT NOT NULL, baseBranch TEXT NOT NULL, branch TEXT,
      worktreePath TEXT NOT NULL, isolated INTEGER NOT NULL,
      herdrSession TEXT NOT NULL, herdrAgentId TEXT NOT NULL,
      claudeSessionId TEXT NOT NULL DEFAULT '',
      model TEXT, status TEXT NOT NULL, lastState TEXT NOT NULL,
      auto INTEGER NOT NULL DEFAULT 0, issueNumber INTEGER,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, archivedAt INTEGER)`);
    raw.run(
      `INSERT INTO sessions (id, desig, name, prompt, repoPath, baseBranch, worktreePath, isolated, herdrSession, herdrAgentId, status, lastState, createdAt, updatedAt)
       VALUES ('s1', 'TASK-09', 'old', 'old', '/r', 'main', '/wt', 1, 'default', 'term_0', 'archived', 'idle', 1, 1)`,
    );
    raw.close();

    const store = new SessionStore(dbPath);
    const s = store.create(base);
    expect(s.desig).toBe("TASK-10");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── first-run classification migration (see src/first-run.ts) ───────────────
// :memory: is discarded on close, so the boot-2/pre-existing cases (which need to reopen the
// *same* db to observe run-once idempotency) use a temp file db instead.

test("first-run migration: new install boot-1 runs the migration but leaves firstRunResolved unset", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-firstrun-boot1-"));
  const dbPath = join(dir, "test.db");
  try {
    const store = new SessionStore(dbPath);
    expect(store.getSetting("firstRunResolved")).toBeNull();
    expect(store.getSetting("firstRunMigrated")).toBe("1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first-run migration: boot-2 after auth secrets exist does NOT retroactively resolve — regression guard", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-firstrun-boot2-"));
  const dbPath = join(dir, "test.db");
  try {
    // Boot 1: fresh, empty DB — the migration runs, sees nothing pre-existing, and stamps only
    // firstRunMigrated (not firstRunResolved).
    const boot1 = new SessionStore(dbPath);
    expect(boot1.getSetting("firstRunResolved")).toBeNull();
    // Simulate bootstrapAuth seeding secrets on this same boot, AFTER the migration already ran.
    boot1.setSetting("cookieSecret", "secret");
    boot1.setSetting("passwordHash", "hash");
    // Boot 2: reopen the same db. A per-boot (rather than run-once) stamp would see these
    // secrets and wrongly mark firstRunResolved here — the bug this migration exists to avoid.
    const boot2 = new SessionStore(dbPath);
    expect(boot2.getSetting("firstRunResolved")).toBeNull();
    expect(boot2.getSetting("firstRunMigrated")).toBe("1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first-run migration: pre-existing settings (cookieSecret) before first construction marks resolved", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-firstrun-preexisting-settings-"));
  const dbPath = join(dir, "test.db");
  try {
    // Raw-seed the settings table BEFORE any SessionStore is ever constructed over this file,
    // modeling a pre-feature DB that already had auth bootstrapped.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    raw.run(`INSERT INTO settings (key, value) VALUES ('cookieSecret', 'preexisting-secret')`);
    raw.close();
    const store = new SessionStore(dbPath);
    expect(store.getSetting("firstRunResolved")).toBe("1");
    expect(store.getSetting("firstRunMigrated")).toBe("1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first-run migration: pre-existing session row (no settings) before first construction marks resolved", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-firstrun-preexisting-session-"));
  const dbPath = join(dir, "test.db");
  try {
    // Raw-seed a sessions row BEFORE any SessionStore is ever constructed, modeling a
    // pre-feature DB with existing session history but no settings rows at all.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, desig TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
      repoPath TEXT NOT NULL, baseBranch TEXT NOT NULL, branch TEXT,
      worktreePath TEXT NOT NULL, isolated INTEGER NOT NULL,
      herdrSession TEXT NOT NULL, herdrAgentId TEXT NOT NULL,
      claudeSessionId TEXT NOT NULL DEFAULT '',
      model TEXT, status TEXT NOT NULL, lastState TEXT NOT NULL,
      auto INTEGER NOT NULL DEFAULT 0, issueNumber INTEGER,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, archivedAt INTEGER)`);
    raw.run(
      `INSERT INTO sessions (id, desig, name, prompt, repoPath, baseBranch, worktreePath, isolated, herdrSession, herdrAgentId, status, lastState, createdAt, updatedAt)
       VALUES ('leg1', 'TASK-01', 'n', 'p', '/r', 'main', '/wt', 1, 'h', 't', 'running', 'idle', 1, 1)`,
    );
    raw.close();
    const store = new SessionStore(dbPath);
    expect(store.getSetting("firstRunResolved")).toBe("1");
    expect(store.getSetting("firstRunMigrated")).toBe("1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── reviewer spawn cost attribution ──────────────────────────────────────────
const usage = (over: Partial<SessionUsage> = {}): SessionUsage => ({
  input: 10,
  output: 20,
  cacheRead: 30,
  cacheWrite: 40,
  cacheWrite1h: 0,
  total: 100,
  messageCount: 1,
  lastActivity: 123,
  byModel: {},
  fullRecaches: 0,
  sidechainCount: 0,
  ...over,
});

test("recordReviewerSpawn then listReviewerSpawns returns the row with NULL token/completed fields", () => {
  const s = mk();
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-1",
    taskSessionId: "task-1",
    kind: "review",
    worktreePath: "/rev-wt",
    reviewerProvider: null,
    model: null,
    reviewerEffort: null,
    spawnedAt: 1000,
  });
  const rows = s.listReviewerSpawns();
  expect(rows.length).toBe(1);
  expect(rows[0]).toEqual({
    reviewerSessionId: "rev-1",
    taskSessionId: "task-1",
    kind: "review",
    worktreePath: "/rev-wt",
    reviewerProvider: null,
    model: null,
    reviewerEffort: null,
    spawnedAt: 1000,
    completedAt: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cacheWrite1hTokens: null,
    totalTokens: null,
    providerSessionId: null,
    outcome: null,
    planDrift: null,
    reviewedPlanHash: null,
    planSnapshot: null,
    planQuestionApplied: 0,
  });
});

test("recordReviewerSpawn persists a plan_gate spawn's reviewedPlanHash (#4160)", () => {
  const s = mk();
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-p",
    taskSessionId: "task-1",
    kind: "plan_gate",
    worktreePath: "/rev-wt",
    model: null,
    spawnedAt: 1000,
    reviewedPlanHash: "hash-a",
  });
  expect(s.listReviewerSpawns()[0]!.reviewedPlanHash).toBe("hash-a");
});

test("reviewer_spawns FRESH schema (DDL alone, no migration) already has providerSessionId", () => {
  // The constructor runs CREATE TABLE + migrateReviewerSpawnColumns() in sequence, so a forgotten
  // inline column would be silently repaired by the migration and an end-state test would stay
  // green. Run the fresh DDL ALONE against a bare DB to catch that (issue #1816).
  const raw = new Database(":memory:");
  raw.run(REVIEWER_SPAWNS_DDL);
  const cols = (raw.query(`PRAGMA table_info(reviewer_spawns)`).all() as { name: string }[]).map(
    (c) => c.name,
  );
  raw.close();
  expect(cols).toContain("providerSessionId");
  // #2151 R1: same invariant for the delivery-metrics outcome column.
  expect(cols).toContain("outcome");
  // #2155: and for the plan-drift measurement that rides beside it.
  expect(cols).toContain("planDrift");
  // #2929: and for the 1h cache-write share.
  expect(cols).toContain("cacheWrite1hTokens");
  // #4160: and for the plan hash a plan_gate reviewer was given.
  expect(cols).toContain("reviewedPlanHash");
  expect(cols).toContain("planSnapshot");
  expect(cols).toContain("planQuestionApplied");
});

test("reviewer_spawns migration: an old table without providerSessionId gains a NULL column", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-rev-migrate-"));
  const dbPath = join(dir, "test.db");
  try {
    // Pre-create the table as it was BEFORE the providerSessionId column.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE reviewer_spawns (
      reviewerSessionId TEXT PRIMARY KEY, taskSessionId TEXT NOT NULL, kind TEXT NOT NULL,
      worktreePath TEXT NOT NULL, reviewerProvider TEXT, model TEXT, reviewerEffort TEXT,
      spawnedAt INTEGER NOT NULL, completedAt INTEGER, inputTokens INTEGER, outputTokens INTEGER,
      cacheReadTokens INTEGER, cacheWriteTokens INTEGER, totalTokens INTEGER)`);
    raw.run(
      `INSERT INTO reviewer_spawns (reviewerSessionId, taskSessionId, kind, worktreePath, spawnedAt)
       VALUES ('rev-old', 'task-1', 'review', '/wt', 1000)`,
    );
    raw.close();
    // opening through the store runs migrateReviewerSpawnColumns, adding providerSessionId
    const store = new SessionStore(dbPath);
    const row = store.listReviewerSpawns().find((r) => r.reviewerSessionId === "rev-old");
    expect(row).toBeDefined();
    expect(row!.providerSessionId).toBeNull();
    // #2155: a legacy row reads as "not measured", never as `none`.
    expect(row!.planDrift).toBeNull();
    // #2929: a legacy row has no recorded split → NULL (priced at 5m).
    expect(row!.cacheWrite1hTokens).toBeNull();
    // #4160: a legacy row has no reviewed hash → adoption falls back to the live plan.
    expect(row!.reviewedPlanHash).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setReviewerSpawnProviderSessionId: idempotent + ownership-guarded (UNIQUE)", () => {
  const s = mk();
  const rec = (id: string) =>
    s.recordReviewerSpawn({
      reviewerSessionId: id,
      taskSessionId: "task-1",
      kind: "review",
      worktreePath: `/wt-${id}`,
      model: null,
      spawnedAt: 1000,
    });
  rec("rev-a");
  rec("rev-b");

  s.setReviewerSpawnProviderSessionId("rev-a", "rollout-1");
  const byId = () =>
    Object.fromEntries(
      s.listReviewerSpawns().map((r) => [r.reviewerSessionId, r.providerSessionId]),
    );
  expect(byId()["rev-a"]).toBe("rollout-1");

  // idempotent: a second bind on the same row does not overwrite
  s.setReviewerSpawnProviderSessionId("rev-a", "rollout-DIFFERENT");
  expect(byId()["rev-a"]).toBe("rollout-1");

  // ownership-guarded: binding rev-a's rollout to rev-b is refused (no throw, no write)
  s.setReviewerSpawnProviderSessionId("rev-b", "rollout-1");
  expect(byId()["rev-b"]).toBeNull();

  // a fresh rollout binds fine
  s.setReviewerSpawnProviderSessionId("rev-b", "rollout-2");
  expect(byId()["rev-b"]).toBe("rollout-2");
});

test("recordReviewerSpawn persists reviewer provider and effort", () => {
  const s = mk();
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-1",
    taskSessionId: "task-1",
    kind: "plan_gate",
    worktreePath: "/rev-wt",
    reviewerProvider: "codex",
    model: "gpt-5.5",
    reviewerEffort: "high",
    spawnedAt: 1000,
  });
  expect(s.listReviewerSpawns()[0]).toMatchObject({
    reviewerProvider: "codex",
    model: "gpt-5.5",
    reviewerEffort: "high",
  });
});

test("completeReviewerSpawn fills token totals + completedAt", () => {
  const s = mk();
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-1",
    taskSessionId: "task-1",
    kind: "plan_gate",
    worktreePath: "/rev-wt",
    model: "opus",
    spawnedAt: 1000,
  });
  s.completeReviewerSpawn("rev-1", usage({ cacheWrite1h: 25 }), 2000);
  const row = s.listReviewerSpawns()[0]!;
  expect(row.completedAt).toBe(2000);
  expect(row.inputTokens).toBe(10);
  expect(row.outputTokens).toBe(20);
  expect(row.cacheReadTokens).toBe(30);
  expect(row.cacheWriteTokens).toBe(40);
  expect(row.cacheWrite1hTokens).toBe(25);
  expect(row.totalTokens).toBe(100);
  expect(row.model).toBe("opus");
});

test("completeReviewerSpawn with null usage → NULL token columns (unknown), not 0, but completedAt set", () => {
  // A Codex reviewer whose rollout hasn't resolved has UNKNOWN totals, not proven-zero. The row
  // must complete (completedAt set, never stranded) with NULL token columns so a later backfill
  // can fill the real values; SUM() in cost reports skips NULL, so aggregates aren't inflated by 0s.
  const s = mk();
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-null",
    taskSessionId: "task-1",
    kind: "plan_gate",
    worktreePath: "/rev-wt",
    model: "gpt-5.6-sol",
    spawnedAt: 1000,
  });
  s.completeReviewerSpawn("rev-null", null, 2000);
  const row = s.listReviewerSpawns()[0]!;
  expect(row.completedAt).toBe(2000);
  expect(row.totalTokens).toBeNull();
  expect(row.inputTokens).toBeNull();
  expect(row.cacheReadTokens).toBeNull();
  expect(row.cacheWrite1hTokens).toBeNull();
  expect(row.model).toBe("gpt-5.6-sol"); // COALESCE keeps the recorded model
});

test("completeReviewerSpawn backfills the true model from the transcript when spawn-time was auto (null)", () => {
  const s = mk();
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-1",
    taskSessionId: "task-1",
    kind: "review",
    worktreePath: "/rev-wt",
    model: null, // auto — unknown at spawn
    spawnedAt: 1000,
  });
  s.completeReviewerSpawn(
    "rev-1",
    usage({ byModel: { "claude-opus-4-8": 80, "claude-haiku-4-5": 20 } }),
    2000,
  );
  // dominant model (most tokens) backfilled onto the previously-null column
  expect(s.listReviewerSpawns()[0]!.model).toBe("claude-opus-4-8");
});

test("completeReviewerSpawn keeps the recorded model when the transcript yielded none (COALESCE)", () => {
  const s = mk();
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-1",
    taskSessionId: "task-1",
    kind: "review",
    worktreePath: "/rev-wt",
    model: "sonnet",
    spawnedAt: 1000,
  });
  s.completeReviewerSpawn("rev-1", usage({ byModel: {} }), 2000); // empty usage → no model
  expect(s.listReviewerSpawns()[0]!.model).toBe("sonnet");
});

test("completeReviewerSpawn ignores the 'unknown' model sentinel: a real model wins, sentinel never overwrites", () => {
  const s = mk();
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-real",
    taskSessionId: "task-1",
    kind: "review",
    worktreePath: "/rev-wt",
    model: null,
    spawnedAt: 1000,
  });
  // sentinel has more tokens but must lose to the real model
  s.completeReviewerSpawn("rev-real", usage({ byModel: { unknown: 90, sonnet: 10 } }), 2000);
  expect(s.listReviewerSpawns().find((r) => r.reviewerSessionId === "rev-real")!.model).toBe(
    "sonnet",
  );

  // sentinel-only usage must NOT overwrite a previously-recorded model
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-sentinel",
    taskSessionId: "task-1",
    kind: "review",
    worktreePath: "/rev-wt",
    model: "opus",
    spawnedAt: 1000,
  });
  s.completeReviewerSpawn("rev-sentinel", usage({ byModel: { unknown: 100 } }), 2000);
  expect(s.listReviewerSpawns().find((r) => r.reviewerSessionId === "rev-sentinel")!.model).toBe(
    "opus",
  );
});

test("pruneReviewerSpawns deletes only rows older than beforeTs, returns the count", () => {
  const s = mk();
  for (const [id, ts] of [
    ["old-1", 100],
    ["old-2", 200],
    ["new-1", 500],
  ] as const) {
    s.recordReviewerSpawn({
      reviewerSessionId: id,
      taskSessionId: "task-1",
      kind: "review",
      worktreePath: "/rev-wt",
      model: null,
      spawnedAt: ts,
    });
  }
  const removed = s.pruneReviewerSpawns(300);
  expect(removed).toBe(2);
  const remaining = s.listReviewerSpawns();
  expect(remaining.map((r) => r.reviewerSessionId)).toEqual(["new-1"]);
});

test("reviewer_spawns survive task archive + prune (the load-bearing guarantee)", () => {
  const s = mk();
  const task = s.create(base);
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-1",
    taskSessionId: task.id,
    kind: "review",
    worktreePath: "/rev-wt",
    model: null,
    spawnedAt: 1000,
  });
  s.archive(task.id);
  const removed = s.pruneArchivedSessions({ maxAgeMs: 0, keepNewest: 0 });
  expect(removed).toBe(1);
  expect(s.get(task.id)).toBeNull(); // task evicted
  const rows = s.listReviewerSpawns();
  expect(rows.length).toBe(1); // but the cost-attribution fact outlives it
  expect(rows[0]!.reviewerSessionId).toBe("rev-1");
  expect(rows[0]!.taskSessionId).toBe(task.id);
});

// ── criticAllPrs ─────────────────────────────────────────────────────────────

test("repo_config: criticAllPrs defaults false for an unconfigured repo", () => {
  const store = new SessionStore(":memory:");
  expect(store.getRepoConfig("/repo/a").criticAllPrs).toBe(false);
});

test("repo_config: criticAllPrs round-trips true and false", () => {
  const store = new SessionStore(":memory:");
  const cfg = store.getRepoConfig("/repo/a");
  store.setRepoConfig("/repo/a", { ...cfg, criticAllPrs: true });
  expect(store.getRepoConfig("/repo/a").criticAllPrs).toBe(true);
  store.setRepoConfig("/repo/a", { ...cfg, criticAllPrs: false });
  expect(store.getRepoConfig("/repo/a").criticAllPrs).toBe(false);
});

test("repo_config: criticAllPrs toggle doesn't disturb other fields", () => {
  const store = new SessionStore(":memory:");
  const before = {
    ...store.getRepoConfig("/repo/a"),
    criticEnabled: false,
    autoDrainEnabled: true,
    maxAuto: 5,
    autoLabel: "go",
    priorityLabels: [],
  };
  store.setRepoConfig("/repo/a", before);
  store.setRepoConfig("/repo/a", { ...store.getRepoConfig("/repo/a"), criticAllPrs: true });
  const after = store.getRepoConfig("/repo/a");
  expect(after.criticAllPrs).toBe(true);
  expect(after.criticEnabled).toBe(false);
  expect(after.autoDrainEnabled).toBe(true);
  expect(after.maxAuto).toBe(5);
  expect(after.autoLabel).toBe("go");
});

test("repo_config migration: old DB without criticAllPrs gains the default-0 column", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-criticallprs-"));
  const dbPath = join(dir, "test.db");
  try {
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE repo_config (
      repoPath TEXT PRIMARY KEY, criticEnabled INTEGER NOT NULL DEFAULT 1,
      updatedAt INTEGER NOT NULL)`);
    raw.run(`INSERT INTO repo_config (repoPath, criticEnabled, updatedAt) VALUES ('/old', 1, 1)`);
    raw.close();
    const store = new SessionStore(dbPath);
    expect(store.getRepoConfig("/old").criticAllPrs).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── pr_reviews ────────────────────────────────────────────────────────────────

function prReview(over: Partial<PrReview> = {}): PrReview {
  return {
    repoPath: "/repo/x",
    prNumber: 42,
    headSha: "abc123",
    patchId: "pid-abc",
    decision: "changes_requested",
    reviewedPatchIds: ["pid-old", "pid-abc"],
    updatedAt: 1000,
    ...over,
  };
}

test("pr_reviews: getPrReview returns null when absent", () => {
  const store = new SessionStore(":memory:");
  expect(store.getPrReview("/repo/x", 42)).toBeNull();
});

test("pr_reviews: putPrReview then getPrReview round-trips all fields incl. reviewedPatchIds array", () => {
  const store = new SessionStore(":memory:");
  const r = prReview();
  store.putPrReview(r);
  expect(store.getPrReview("/repo/x", 42)).toEqual(r);
});

test("pr_reviews: putPrReview upserts — second put on same key updates, doesn't duplicate", () => {
  const store = new SessionStore(":memory:");
  store.putPrReview(prReview());
  const updated = prReview({ headSha: "def456", decision: "commented", updatedAt: 2000 });
  store.putPrReview(updated);
  expect(store.getPrReview("/repo/x", 42)).toEqual(updated);
});

test("pr_reviews: bumpPrReviewHead changes only headSha + updatedAt", () => {
  const store = new SessionStore(":memory:");
  const r = prReview();
  store.putPrReview(r);
  store.bumpPrReviewHead("/repo/x", 42, "newhead", 9999);
  expect(store.getPrReview("/repo/x", 42)).toEqual({ ...r, headSha: "newhead", updatedAt: 9999 });
});

test("pr_reviews: bumpPrReviewHead is a no-op when row doesn't exist", () => {
  const store = new SessionStore(":memory:");
  store.bumpPrReviewHead("/repo/x", 42, "newhead", 9999);
  expect(store.getPrReview("/repo/x", 42)).toBeNull();
});

test("pr_reviews: rows for different (repoPath, prNumber) are independent", () => {
  const store = new SessionStore(":memory:");
  const a = prReview({ repoPath: "/repo/a", prNumber: 1, headSha: "sha-a" });
  const b = prReview({ repoPath: "/repo/b", prNumber: 2, headSha: "sha-b" });
  store.putPrReview(a);
  store.putPrReview(b);
  expect(store.getPrReview("/repo/a", 1)?.headSha).toBe("sha-a");
  expect(store.getPrReview("/repo/b", 2)?.headSha).toBe("sha-b");
});

test("getCreditSnapshot returns null on a fresh store", () => {
  const store = mk();
  expect(store.getCreditSnapshot()).toBeNull();
});

test("putCreditSnapshot round-trips exact values", () => {
  const store = mk();
  const row = {
    spent: 4.2,
    cap: 25,
    currency: "USD",
    pct: 17,
    resetAt: 1_700_000_000_000,
    scrapedAt: 1_699_000_000_000,
  };
  store.putCreditSnapshot(row);
  expect(store.getCreditSnapshot()).toEqual(row);
});

test("putCreditSnapshot overwrites latest (single row wins)", () => {
  const store = mk();
  store.putCreditSnapshot({
    spent: 4.2,
    cap: 25,
    currency: "USD",
    pct: 17,
    resetAt: 1_700_000_000_000,
    scrapedAt: 1_699_000_000_000,
  });
  const next = {
    spent: 9.99,
    cap: 50,
    currency: "EUR",
    pct: 20,
    resetAt: 1_710_000_000_000,
    scrapedAt: 1_709_000_000_000,
  };
  store.putCreditSnapshot(next);
  expect(store.getCreditSnapshot()).toEqual(next);
});

test("putCreditSnapshot round-trips a null resetAt as null", () => {
  const store = mk();
  const row = {
    spent: 1,
    cap: 10,
    currency: "USD",
    pct: 10,
    resetAt: null,
    scrapedAt: 1_699_000_000_000,
  };
  store.putCreditSnapshot(row);
  const got = store.getCreditSnapshot();
  expect(got).toEqual(row);
  expect(got!.resetAt).toBeNull();
});

test("mergeTrainPrs: absent → null, array round-trips, empty array round-trips", () => {
  const store = new SessionStore(":memory:");
  // absent → null
  const plain = store.create(base);
  expect(plain.mergeTrainPrs).toBeNull();

  // array round-trips
  const withPrs = store.create({ ...base, herdrAgentId: "t2", mergeTrainPrs: [1, 2, 3] });
  expect(store.get(withPrs.id)!.mergeTrainPrs).toEqual([1, 2, 3]);

  // empty array round-trips as [] (not null)
  const empty = store.create({ ...base, herdrAgentId: "t3", mergeTrainPrs: [] });
  expect(store.get(empty.id)!.mergeTrainPrs).toEqual([]);
});

test("mergingPrNumber: defaults null, set via update, clears back to null", () => {
  const store = new SessionStore(":memory:");
  const s = store.create(base);
  expect(s.mergingPrNumber).toBeNull();

  store.update(s.id, { mergingPrNumber: 42 });
  expect(store.get(s.id)!.mergingPrNumber).toBe(42);

  store.update(s.id, { mergingPrNumber: null });
  expect(store.get(s.id)!.mergingPrNumber).toBeNull();
});

test("parseMergeTrainPrsJson: non-number elements treated as corrupt → null", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-mtp-"));
  const dbPath = join(dir, "test.db");
  try {
    const store = new SessionStore(dbPath);
    const s = store.create({ ...base, herdrAgentId: "mtp1" });
    // inject a corrupt value: JSON array of strings, not numbers
    const raw = new Database(dbPath);
    raw.run(`UPDATE sessions SET mergeTrainPrs = '["a"]' WHERE id = ?`, [s.id]);
    raw.close();
    expect(new SessionStore(dbPath).get(s.id)!.mergeTrainPrs).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ackManualSteps stamps manualStepsAckedAt and is idempotent (first ack wins) — #1060", () => {
  const s = mk();
  const a = s.create(base);
  expect(s.get(a.id)!.manualStepsAckedAt).toBeNull();

  s.ackManualSteps(a.id);
  const first = s.get(a.id)!.manualStepsAckedAt;
  expect(first).not.toBeNull();

  // Re-ack is a durable no-op: COALESCE keeps the original ack time.
  s.ackManualSteps(a.id);
  expect(s.get(a.id)!.manualStepsAckedAt).toBe(first);
});

test("setSessionManualSteps: only a new blocking step clears the ack", () => {
  const s = mk();
  const a = s.create(base);
  const flag = { id: "ms1", text: "Set FLAG", postMerge: false };
  s.setSessionManualSteps(a.id, [flag]);
  s.ackManualSteps(a.id);
  s.setSessionManualSteps(a.id, [flag, { id: "ms2", text: "backfill", postMerge: true }]);
  expect(s.get(a.id)!.manualStepsAckedAt).not.toBeNull();
  s.setSessionManualSteps(a.id, []);
  expect(s.get(a.id)!.manualStepsAckedAt).not.toBeNull();
  s.setSessionManualSteps(a.id, [{ id: "ms1", text: "Rotate key", postMerge: false }]);
  expect(s.get(a.id)!.manualStepsAckedAt).toBeNull();
});

test("listBackfillableCodexSpawns finds only completed codex rows with unknown totals", () => {
  const s = mk();
  const rec = (id: string, provider: string | null) =>
    s.recordReviewerSpawn({
      reviewerSessionId: id,
      taskSessionId: "t",
      kind: "review",
      worktreePath: `/wt-${id}`,
      reviewerProvider: provider as never,
      model: null,
      spawnedAt: 1000,
    });
  rec("codex-open", "codex"); // completedAt NULL → not a backfill candidate (still in flight)
  rec("codex-null", "codex");
  s.completeReviewerSpawn("codex-null", null, 2000); // completed, totals unknown → candidate
  rec("codex-filled", "codex");
  s.completeReviewerSpawn("codex-filled", usage(), 2000); // real totals → not a candidate
  rec("claude-null", "claude");
  s.completeReviewerSpawn("claude-null", null, 2000); // claude → never a codex candidate
  rec("legacy-null", null);
  s.completeReviewerSpawn("legacy-null", null, 2000); // no provider → nothing to dispatch on

  expect(s.listBackfillableCodexSpawns().map((r) => r.reviewerSessionId)).toEqual(["codex-null"]);
});

test("listBackfillableCodexSpawns covers plan_gate rows, not just critic rows", () => {
  // The plan-gate reviewer books NULL on the same unresolved-rollout path as the critic, so the
  // backfill must reach BOTH kinds — there is deliberately no `kind` filter (#1816).
  const s = mk();
  for (const kind of ["plan_gate", "review", "recap"] as const) {
    s.recordReviewerSpawn({
      reviewerSessionId: `rev-${kind}`,
      taskSessionId: "t",
      kind,
      worktreePath: `/wt-${kind}`,
      reviewerProvider: "codex" as never,
      model: null,
      spawnedAt: 1000,
    });
    s.completeReviewerSpawn(`rev-${kind}`, null, 2000);
  }
  const ids = s.listBackfillableCodexSpawns().map((r) => r.reviewerSessionId);
  expect(ids).toContain("rev-plan_gate");
  expect(ids).toContain("rev-review");
  expect(ids).toContain("rev-recap");
});

test("a backfilled ZERO leaves the candidate set (no permanent re-scan)", () => {
  // 0 is a real value, so the row must stop matching the NULL-totals candidate query — otherwise a
  // proven-zero run would be re-read on every boot and every hourly sweep forever (#1816).
  const s = mk();
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-zero",
    taskSessionId: "t",
    kind: "plan_gate",
    worktreePath: "/wt",
    reviewerProvider: "codex" as never,
    model: null,
    spawnedAt: 1000,
  });
  s.completeReviewerSpawn("rev-zero", null, 2000);
  expect(s.listBackfillableCodexSpawns().map((r) => r.reviewerSessionId)).toEqual(["rev-zero"]);

  s.backfillReviewerSpawnUsage(
    "rev-zero",
    usage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }),
  );
  expect(s.listReviewerSpawns()[0]!.totalTokens).toBe(0); // proven zero, not NULL
  expect(s.listBackfillableCodexSpawns()).toEqual([]); // no longer a candidate
});

test("backfillReviewerSpawnUsage fills unknown totals without touching completedAt", () => {
  const s = mk();
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-1",
    taskSessionId: "t",
    kind: "review",
    worktreePath: "/wt",
    reviewerProvider: "codex",
    model: null,
    spawnedAt: 1000,
  });
  s.completeReviewerSpawn("rev-1", null, 2000);

  expect(s.backfillReviewerSpawnUsage("rev-1", usage({ cacheWrite1h: 15 }))).toBe(true);
  const row = s.listReviewerSpawns()[0]!;
  expect(row.totalTokens).toBe(100);
  expect(row.cacheWrite1hTokens).toBe(15);
  expect(row.completedAt).toBe(2000); // the run finished when it finished — NOT re-stamped

  // guarded: a second backfill can never overwrite real totals
  expect(s.backfillReviewerSpawnUsage("rev-1", usage({ total: 999, input: 999 }))).toBe(false);
  expect(s.listReviewerSpawns()[0]!.totalTokens).toBe(100);
});

test("epicParent round-trips at create and defaults to null", () => {
  const s = mk();
  const child = s.create({ ...base, baseBranch: "epic/9-x", epicParent: 9 });
  expect(s.get(child.id)?.epicParent).toBe(9);
  const plain = s.create({ ...base, herdrAgentId: "term_2", branch: "shepherd/plain" });
  expect(s.get(plain.id)?.epicParent).toBeNull();
});

test("incrementalEpicParent round-trips at create, defaults to null, and is not epicParent", () => {
  const s = mk();
  const child = s.create({ ...base, incrementalEpicParent: 12 });
  expect(s.get(child.id)?.incrementalEpicParent).toBe(12);
  expect(s.get(child.id)?.epicParent).toBeNull();
  const plain = s.create({ ...base, herdrAgentId: "term_2", branch: "shepherd/plain" });
  expect(s.get(plain.id)?.incrementalEpicParent).toBeNull();
});

test("getEpicParentByBranch resolves the stamp by work branch, newest row first", () => {
  const s = mk();
  // A dead predecessor session on the same branch, spawned before the stamp existed.
  s.create({ ...base, branch: "shepherd/child-a", baseBranch: "epic/9-x" });
  const live = s.create({
    ...base,
    herdrAgentId: "term_2",
    branch: "shepherd/child-a",
    baseBranch: "epic/9-x",
    epicParent: 9,
  });
  expect(live.epicParent).toBe(9);
  expect(s.getEpicParentByBranch("/r", "shepherd/child-a")).toBe(9);
  // archived rows still answer — a child's PR outlives its session
  s.update(live.id, { status: "archived", lastState: "done" });
  expect(s.getEpicParentByBranch("/r", "shepherd/child-a")).toBe(9);
  // unknown branch / wrong repo → null (the caller falls back to the base-branch test)
  expect(s.getEpicParentByBranch("/r", "shepherd/unknown")).toBeNull();
  expect(s.getEpicParentByBranch("/other", "shepherd/child-a")).toBeNull();
});

test("session migration: a pre-epicParent row migrates to null and stays an epic child", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-epic-parent-migrate-"));
  const dbPath = join(dir, "test.db");
  try {
    // Pre-create the sessions table as it was BEFORE the epicParent column, holding an epic child
    // mid-drain (base = the integration branch) — the row shape the deploy has to survive.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, desig TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
      repoPath TEXT NOT NULL, baseBranch TEXT NOT NULL, branch TEXT,
      worktreePath TEXT NOT NULL, isolated INTEGER NOT NULL,
      herdrSession TEXT NOT NULL, herdrAgentId TEXT NOT NULL,
      claudeSessionId TEXT NOT NULL DEFAULT '',
      agentProvider TEXT NOT NULL DEFAULT 'claude',
      model TEXT, effort TEXT, status TEXT NOT NULL, lastState TEXT NOT NULL,
      auto INTEGER NOT NULL DEFAULT 0, issueNumber INTEGER,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, archivedAt INTEGER)`);
    raw.run(
      `INSERT INTO sessions (id, desig, name, prompt, repoPath, baseBranch, branch, worktreePath,
        isolated, herdrSession, herdrAgentId, status, lastState, auto, issueNumber, createdAt, updatedAt)
       VALUES ('old', 'TASK-01', 'n', 'p', '/r', 'epic/12-foo', 'shepherd/n', '/wt', 1, 'default', 't',
        'running', 'idle', 1, 44, 1, 1)`,
    );
    raw.close();
    const store = new SessionStore(dbPath);
    const s = store.get("old")!;
    expect(s.epicParent).toBeNull();
    // …and the shared predicate still reads it as an epic child off its base branch.
    expect(isEpicChild(s)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("access_tokens migration: a token minted before per-token scopes reads as full (#2083)", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-token-scope-migrate-"));
  const dbPath = join(dir, "test.db");
  try {
    // The #2082 table verbatim — no `scope` column.
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE access_tokens (
      id TEXT PRIMARY KEY, name TEXT NOT NULL,
      tokenHash TEXT NOT NULL UNIQUE, hint TEXT NOT NULL,
      createdAt INTEGER NOT NULL, lastUsedAt INTEGER, expiresAt INTEGER)`);
    raw.run(
      `INSERT INTO access_tokens (id, name, tokenHash, hint, createdAt, lastUsedAt, expiresAt)
       VALUES ('t-old', 'Asyar — MacBook', 'deadbeef', 'a9Fz', 1, NULL, NULL)`,
    );
    raw.close();

    // Opening through the store adds the column with its default, so the token keeps the full
    // reach it was minted with rather than silently losing access on upgrade.
    const store = new SessionStore(dbPath);
    const row = store.listAccessTokens().find((r) => r.id === "t-old");
    expect(row?.scope).toBe("full");
    // The rest of the row survived the ALTER untouched.
    expect(row?.name).toBe("Asyar — MacBook");
    expect(row?.tokenHash).toBe("deadbeef");
    expect(row?.expiresAt).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── maintain loop (#2157) ────────────────────────────────────────────────────

test("countReviewOutcomes tallies review spawns in-window and treats NULL as UNKNOWN", () => {
  const store = new SessionStore(":memory:");
  const now = Date.now();
  const spawn = (id: string, at: number, outcome?: "clean" | "changes_requested" | "error") => {
    store.recordReviewerSpawn({
      reviewerSessionId: id,
      taskSessionId: "t1",
      kind: "review",
      worktreePath: "/wt",
      model: null,
      spawnedAt: at,
    });
    if (outcome) store.setReviewerSpawnOutcome(id, outcome);
  };
  spawn("a", now - 1000, "clean");
  spawn("b", now - 1000, "changes_requested");
  spawn("c", now - 1000, "error");
  // A spawn that never finalized: neither an error nor a verdict.
  spawn("d", now - 1000);
  // Out of window.
  spawn("e", now - 100_000, "error");

  const r = store.countReviewOutcomes(now - 10_000);
  expect(r.verdicts).toBe(2);
  expect(r.errors).toBe(1);
});

test("countReviewOutcomes ignores non-review spawn kinds and reports zeroes on an empty table", () => {
  const store = new SessionStore(":memory:");
  const now = Date.now();
  store.recordReviewerSpawn({
    reviewerSessionId: "p",
    taskSessionId: "t1",
    kind: "plan_gate",
    worktreePath: "/wt",
    model: null,
    spawnedAt: now,
  });
  store.setReviewerSpawnOutcome("p", "error");
  expect(store.countReviewOutcomes(0)).toEqual({ verdicts: 0, errors: 0 });
});

test("maintain readings upsert per band key rather than accumulating", () => {
  const store = new SessionStore(":memory:");
  const reading = {
    key: "critic_error_rate",
    bandId: "critic_error_rate" as const,
    repoPath: null,
    subject: null,
    tier: 1 as const,
    value: 0.2,
    sampleN: 20,
    belowMinSample: false,
    evaluatedAt: 1000,
  };
  store.upsertMaintainReading(reading);
  store.upsertMaintainReading({ ...reading, tier: 2, value: 0.4, evaluatedAt: 2000 });
  const rows = store.listMaintainReadings();
  expect(rows).toHaveLength(1);
  expect(rows[0]!.tier).toBe(2);
  expect(rows[0]!.value).toBe(0.4);
  // The boolean survives the INTEGER round-trip.
  expect(rows[0]!.belowMinSample).toBe(false);
  store.upsertMaintainReading({ ...reading, belowMinSample: true });
  expect(store.listMaintainReadings()[0]!.belowMinSample).toBe(true);
});

test("maintain runs round-trip, and lastCompletedMaintainRun ignores in-flight rows", () => {
  const store = new SessionStore(":memory:");
  const run = (id: string, spawnedAt: number) => ({
    id,
    bandKey: "incident_spike:stall",
    bandId: "incident_spike" as const,
    tier: 2 as const,
    value: 30,
    worktreePath: `/wt/${id}`,
    agentName: `__maintain__${id}`,
    spawnSessionId: `sess-${id}`,
    spawnedAt,
    completedAt: null,
    outcome: null,
    issueNumber: null,
    issueUrl: null,
  });
  store.insertMaintainRun(run("r1", 1000));
  store.insertMaintainRun(run("r2", 2000));

  // Only r1 has completed, so it is the anchor even though r2 is newer.
  store.finishMaintainRun("r1", { outcome: "skipped", completedAt: 1500 });
  const last = store.lastCompletedMaintainRun("incident_spike:stall");
  expect(last?.id).toBe("r1");
  expect(last?.outcome).toBe("skipped");
  expect(store.listInflightMaintainRuns().map((r) => r.id)).toEqual(["r2"]);
  expect(store.lastCompletedMaintainRun("critic_error_rate")).toBeNull();
});

test("finishMaintainRun cannot overwrite an already-settled outcome", () => {
  const store = new SessionStore(":memory:");
  store.insertMaintainRun({
    id: "r1",
    bandKey: "critic_error_rate",
    bandId: "critic_error_rate",
    tier: 2,
    value: 0.4,
    worktreePath: "/wt",
    agentName: "__maintain__x",
    spawnSessionId: "s",
    spawnedAt: 1000,
    completedAt: null,
    outcome: null,
    issueNumber: null,
    issueUrl: null,
  });
  store.finishMaintainRun("r1", {
    outcome: "filed",
    completedAt: 1500,
    issueNumber: 42,
    issueUrl: "https://example.test/42",
  });
  // A late finalize racing the settled row must not erase the filed issue.
  store.finishMaintainRun("r1", { outcome: "error", completedAt: 9999 });
  const row = store.listMaintainRuns(5)[0]!;
  expect(row.outcome).toBe("filed");
  expect(row.issueNumber).toBe(42);
  expect(row.completedAt).toBe(1500);
});

test("pruneMaintainRuns drops old completed rows but never the in-flight adoption set", () => {
  const store = new SessionStore(":memory:");
  const mk = (id: string, spawnedAt: number, completedAt: number | null) => {
    store.insertMaintainRun({
      id,
      bandKey: "critic_error_rate",
      bandId: "critic_error_rate",
      tier: 2,
      value: 0.4,
      worktreePath: `/wt/${id}`,
      agentName: `__maintain__${id}`,
      spawnSessionId: `s-${id}`,
      spawnedAt,
      completedAt: null,
      outcome: null,
      issueNumber: null,
      issueUrl: null,
    });
    if (completedAt !== null) store.finishMaintainRun(id, { outcome: "skipped", completedAt });
  };
  mk("old-done", 1000, 1100);
  mk("old-inflight", 1000, null);
  mk("new-done", 9000, 9100);

  expect(store.pruneMaintainRuns(5000)).toBe(1);
  expect(
    store
      .listMaintainRuns(10)
      .map((r) => r.id)
      .sort(),
  ).toEqual(["new-done", "old-inflight"]);
});

// ── cold-resume reading (#2042) ────────────────────────────────────────────

test("setResumeSignal round-trips the reading and a fresh session starts null", () => {
  const s = mk();
  const row = s.create(base);
  expect(row.contextTokens).toBeNull();
  expect(row.coldResumeAt).toBeNull();
  expect(row.resumeCostUnits).toBeNull();
  // A freshly-created row and a read-back row must agree — create() builds its return value
  // rather than re-selecting, so the two shapes can drift silently.
  expect(s.get(row.id)!.contextTokens).toBeNull();

  s.setResumeSignal(row.id, {
    contextTokens: 180_000,
    coldResumeAt: 1_800_000_000_000,
    resumeCostUnits: 1.572,
  });
  const parked = s.get(row.id)!;
  expect(parked.contextTokens).toBe(180_000);
  expect(parked.coldResumeAt).toBe(1_800_000_000_000);
  expect(parked.resumeCostUnits).toBeCloseTo(1.572, 6);
});

// The stale-warning guard: without a full clear, a resumed session keeps a coldResumeAt that is
// already in the past, which satisfies "now > coldResumeAt" forever and pins the HUD warning
// across active, rewarmed work. So null must blank ALL three, not coalesce like setRuntimeIdentity.
test("setResumeSignal(null) clears all three fields, not just some", () => {
  const s = mk();
  const row = s.create(base);
  s.setResumeSignal(row.id, {
    contextTokens: 180_000,
    coldResumeAt: 1_800_000_000_000,
    resumeCostUnits: 1.572,
  });
  s.setResumeSignal(row.id, null);
  const resumed = s.get(row.id)!;
  expect(resumed.contextTokens).toBeNull();
  expect(resumed.coldResumeAt).toBeNull();
  expect(resumed.resumeCostUnits).toBeNull();
});

test("setResumeSignal overwrites a previous park's reading outright", () => {
  const s = mk();
  const row = s.create(base);
  s.setResumeSignal(row.id, {
    contextTokens: 180_000,
    coldResumeAt: 1_800_000_000_000,
    resumeCostUnits: 1.572,
  });
  s.setResumeSignal(row.id, {
    contextTokens: 40_000,
    coldResumeAt: 1_900_000_000_000,
    resumeCostUnits: 0.172,
  });
  const parked = s.get(row.id)!;
  expect(parked.contextTokens).toBe(40_000);
  expect(parked.coldResumeAt).toBe(1_900_000_000_000);
  expect(parked.resumeCostUnits).toBeCloseTo(0.172, 6);
});

test("a sessions row predating the migration reads the new columns back as null", () => {
  const dir = mkdtempSync(join(tmpdir(), "shep-store-resume-"));
  const path = join(dir, "s.db");
  try {
    const first = new SessionStore(path);
    const row = first.create(base);
    // Simulate a pre-#2042 database: drop the columns the migration adds.
    const raw = new Database(path);
    for (const col of ["contextTokens", "coldResumeAt", "resumeCostUnits"]) {
      raw.run(`ALTER TABLE sessions DROP COLUMN ${col}`);
    }
    raw.close();
    // Re-opening runs migrateSessionColumns, which must re-add them as nullable.
    const reopened = new SessionStore(path);
    const migrated = reopened.get(row.id)!;
    expect(migrated.contextTokens).toBeNull();
    expect(migrated.coldResumeAt).toBeNull();
    expect(migrated.resumeCostUnits).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #3434: execution effort + tier in force. A pre-#3434 row's agent runs at its spawn effort.
test("a sessions row predating #3434 backfills activeEffort from effort", () => {
  const dir = mkdtempSync(join(tmpdir(), "shep-store-effort-"));
  const path = join(dir, "s.db");
  try {
    const first = new SessionStore(path);
    const row = first.create({ ...base, effort: "high" });
    const raw = new Database(path);
    for (const col of ["executionEffort", "activeEffort"])
      raw.run(`ALTER TABLE sessions DROP COLUMN ${col}`);
    raw.close();
    const migrated = new SessionStore(path).get(row.id)!;
    expect(migrated.executionEffort).toBeNull();
    expect(migrated.activeEffort).toBe("high");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executionEffort/activeEffort persist through create + update", () => {
  const s = mk();
  const a = s.create({ ...base, effort: "xhigh", executionEffort: "medium" });
  expect(s.get(a.id)).toMatchObject({
    effort: "xhigh",
    executionEffort: "medium",
    activeEffort: "xhigh",
  });
  s.update(a.id, { activeEffort: "medium" });
  expect(s.get(a.id)).toMatchObject({ effort: "xhigh", activeEffort: "medium" });
});

test("plan gate effortSwitchError round-trips and clears", () => {
  const s = mk();
  const a = s.create(base);
  s.putPlanGate({
    sessionId: a.id,
    planHash: "h",
    decision: "approve",
    summary: "",
    body: "",
    findings: [],
    round: 0,
    cap: 3,
    approved: true,
    plan: "p",
    updatedAt: 1,
  } as any);
  expect(s.getPlanGate(a.id)?.effortSwitchError).toBeNull();
  s.setPlanGateEffortSwitchError(a.id, "unconfirmed");
  expect(s.getPlanGate(a.id)?.effortSwitchError).toBe("unconfirmed");
  s.setPlanGateEffortSwitchError(a.id, null);
  expect(s.getPlanGate(a.id)?.effortSwitchError).toBeNull();
});

// ── settled clock (#1156) ─────────────────────────────────────────────────────

test("settledAt is stamped when a session stops working and cleared when it resumes", () => {
  const s = mk();
  const a = s.create(base);
  expect(a.settledAt ?? null).toBeNull(); // a fresh session is `running`

  s.update(a.id, { status: "idle", lastState: "idle" });
  const settled = s.get(a.id)!.settledAt;
  expect(settled).toBeGreaterThan(0);

  s.update(a.id, { status: "running", lastState: "working" });
  expect(s.get(a.id)!.settledAt ?? null).toBeNull();

  s.update(a.id, { status: "done", lastState: "done" });
  expect(s.get(a.id)!.settledAt).toBeGreaterThan(0);
});

test("a settled→settled rewrite carries settledAt — boot reconcile must not reset the clock", () => {
  const s = mk();
  const a = s.create(base);
  s.update(a.id, { status: "idle", lastState: "idle" });
  const first = s.get(a.id)!.settledAt!;

  // idle→done: the in-place settle that later loses its pane. Same episode, same clock.
  s.update(a.id, { status: "done", lastState: "done" });
  expect(s.get(a.id)!.settledAt).toBe(first);

  // done→done: what reconcile() writes for every unmatched session on EVERY boot. If this
  // re-stamped, nothing would ever age out of the auto-archive sweep.
  s.update(a.id, { status: "done", lastState: "done" });
  expect(s.get(a.id)!.settledAt).toBe(first);
  expect(s.get(a.id)!.updatedAt).toBeGreaterThanOrEqual(first); // updatedAt DOES move
});

test("blocked does not count as settled — the agent is alive and waiting on the operator", () => {
  const s = mk();
  const a = s.create(base);
  s.update(a.id, { status: "blocked", lastState: "blocked" });
  expect(s.get(a.id)!.settledAt ?? null).toBeNull();

  s.update(a.id, { status: "idle", lastState: "idle" });
  const settled = s.get(a.id)!.settledAt!;
  s.update(a.id, { status: "blocked", lastState: "blocked" });
  expect(s.get(a.id)!.settledAt ?? null).toBeNull();
  expect(settled).toBeGreaterThan(0);
});

test("setSettledAt writes the clock outright, and unarchive clears it", () => {
  const s = mk();
  const a = s.create(base);
  s.setSettledAt(a.id, 1_700_000_000_000);
  expect(s.get(a.id)!.settledAt).toBe(1_700_000_000_000);

  s.archive(a.id, "stale");
  expect(s.get(a.id)!.archiveReason).toBe("stale");
  s.unarchive(a.id);
  // A restored session is about to re-spawn; carrying the old clock would let the sweep
  // re-archive it the moment it settles for a second.
  expect(s.get(a.id)!.settledAt ?? null).toBeNull();
});

test("the settledAt migration backfills rows already sitting in a settled status", () => {
  const dir = mkdtempSync(join(tmpdir(), "shep-store-settled-"));
  const path = join(dir, "s.db");
  try {
    const first = new SessionStore(path);
    const settledRow = first.create(base);
    const workingRow = first.create({ ...base, herdrAgentId: "term_2" });
    first.update(settledRow.id, { status: "done", lastState: "done" });

    // Simulate a pre-#1156 database: drop the column the migration adds.
    const raw = new Database(path);
    raw.run(`ALTER TABLE sessions DROP COLUMN settledAt`);
    const updatedAt = (
      raw.query(`SELECT updatedAt FROM sessions WHERE id = ?`).get(settledRow.id) as {
        updatedAt: number;
      }
    ).updatedAt;
    raw.close();

    const reopened = new SessionStore(path);
    // Settled rows are seeded from updatedAt — the only evidence the DB holds.
    expect(reopened.get(settledRow.id)!.settledAt).toBe(updatedAt);
    // A still-working row has not settled, so it gets no clock.
    expect(reopened.get(workingRow.id)!.settledAt ?? null).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hasInflightReviewerSpawn is true only while a reviewer row is unfinished", () => {
  const s = mk();
  const a = s.create(base);
  const now = Date.now();
  const since = now - 60_000;
  expect(s.hasInflightReviewerSpawn(a.id, since)).toBe(false);

  s.recordReviewerSpawn({
    reviewerSessionId: "rev-1",
    taskSessionId: a.id,
    kind: "review",
    worktreePath: "/r-wt",
    model: null,
    spawnedAt: now,
  });
  expect(s.hasInflightReviewerSpawn(a.id, since)).toBe(true);
  expect(s.hasInflightReviewerSpawn("some-other-session", since)).toBe(false);

  s.completeReviewerSpawn("rev-1", null, now);
  expect(s.hasInflightReviewerSpawn(a.id, since)).toBe(false);
});

test("hasInflightReviewerSpawn ignores a row spawned before the window", () => {
  const s = mk();
  const a = s.create(base);
  const now = Date.now();
  // A `classifier` row orphaned by a crash: no completion sweep covers that kind, so it stays
  // NULL forever. Unbounded, it would bar this session from auto-archiving for good.
  s.recordReviewerSpawn({
    reviewerSessionId: "rev-old",
    taskSessionId: a.id,
    kind: "classifier",
    worktreePath: "/r-wt",
    model: null,
    spawnedAt: now - 48 * 60 * 60 * 1000,
  });
  expect(s.hasInflightReviewerSpawn(a.id, now - 6 * 60 * 60 * 1000)).toBe(false);
  expect(s.hasInflightReviewerSpawn(a.id, 0)).toBe(true); // still unfinished, just not recent
});

test("session: bootstrap derives from the persisted resolved stack (#3109)", () => {
  const s = mk();
  const a = s.create(base);
  expect(s.get(a.id)?.bootstrap).toBe(false);
  expect(s.getBootstrapStack(a.id)).toBeNull();
  const stack = {
    ok: true as const,
    resolvedAt: "2026-10-15T00:00:00.000Z",
    npm: [{ name: "svelte", version: "5.1.0" }],
    crates: [],
    rustToolchain: null,
    swift: [{ name: "apple/swift-nio", version: "2.70.1" }],
    swiftToolchain: "6.4.2",
    pypi: [],
    pythonToolchain: null,
  };
  const b = s.create({ ...base, herdrAgentId: "t2", bootstrapStack: stack });
  expect(b.bootstrap).toBe(true);
  const got = s.get(b.id);
  expect(got?.bootstrap).toBe(true);
  expect(got && "bootstrapStackJson" in got).toBe(false);
  expect(s.getBootstrapStack(b.id)).toEqual(stack);
});

test("session: a bootstrap stack stored before Swift/Python reads with empty fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-legacy-stack-"));
  try {
    const dbPath = join(dir, "test.db");
    const store = new SessionStore(dbPath);
    const a = store.create(base);
    const db = new Database(dbPath);
    db.run(`UPDATE sessions SET bootstrapStackJson = ? WHERE id = ?`, [
      JSON.stringify({ ok: true, resolvedAt: "x", npm: [], crates: [], rustToolchain: "1.99.0" }),
      a.id,
    ]);
    db.close();
    const got = store.getBootstrapStack(a.id)!;
    expect(got.swift).toEqual([]);
    expect(got.swiftToolchain).toBeNull();
    expect(got.pypi).toEqual([]);
    expect(got.pythonToolchain).toBeNull();
    expect(renderHouseStackRules(got).claudeMd).toContain("Rust toolchain `1.99.0`");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session: a P3 bootstrap row has no stack but is bootstrap (#3110)", () => {
  const s = mk();
  const a = s.create(base);
  expect(s.getBootstrapPhase(a.id)).toBeNull();
  const p3 = s.create({ ...base, herdrAgentId: "t2", bootstrapPhase: 3 });
  expect(p3.bootstrap).toBe(true);
  expect(s.get(p3.id)?.bootstrap).toBe(true);
  expect(s.getBootstrapPhase(p3.id)).toBe(3);
  expect(s.getBootstrapStack(p3.id)).toBeNull();
  // A legacy P1+P2 row (stack, no phase) reads as phase 1.
  const legacy = s.create({
    ...base,
    herdrAgentId: "t3",
    bootstrapStack: {
      ok: true,
      resolvedAt: "x",
      npm: [],
      crates: [],
      rustToolchain: null,
      swift: [],
      swiftToolchain: null,
      pypi: [],
      pythonToolchain: null,
    },
  });
  expect(s.getBootstrapPhase(legacy.id)).toBe(1);
});

test("session: plain defaults false, round-trips via create + get", () => {
  const s = mk();
  const a = s.create(base);
  expect(a.plain).toBe(false);
  expect(s.get(a.id)?.plain).toBe(false);
  const b = s.create({ ...base, herdrAgentId: "t2", plain: true });
  expect(b.plain).toBe(true);
  expect(s.get(b.id)?.plain).toBe(true);
});

test("repo_config priorityLabels defaults, persists per repo, and clears", () => {
  const store = new SessionStore(":memory:");
  const cfg = store.getRepoConfig("/priority");
  expect(cfg.priorityLabels).toEqual([]);
  store.setRepoConfig("/priority", { ...cfg, priorityLabels: ["ci-gate-rot"] });
  expect(store.getRepoConfig("/priority")).toEqual({ ...cfg, priorityLabels: ["ci-gate-rot"] });
  expect(store.getRepoConfig("/other").priorityLabels).toEqual([]);
  store.setRepoConfig("/priority", { ...cfg, priorityLabels: [] });
  expect(store.getRepoConfig("/priority").priorityLabels).toEqual([]);
});

test("repo_config migration: an old row gains empty priorityLabels", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-priority-migrate-"));
  const dbPath = join(dir, "test.db");
  try {
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE repo_config (
      repoPath TEXT PRIMARY KEY, criticEnabled INTEGER NOT NULL DEFAULT 1,
      updatedAt INTEGER NOT NULL)`);
    raw.run(`INSERT INTO repo_config (repoPath, criticEnabled, updatedAt) VALUES ('/old', 1, 1)`);
    raw.close();
    const store = new SessionStore(dbPath);
    expect(store.getRepoConfig("/old").priorityLabels).toEqual([]);
    store.setRepoConfig("/old", {
      ...store.getRepoConfig("/old"),
      priorityLabels: ["ci-gate-rot"],
    });
    const reopened = new SessionStore(dbPath);
    expect(reopened.getRepoConfig("/old").priorityLabels).toEqual(["ci-gate-rot"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── #2100: sandbox default "inherit" + legacy trusted pin ────────────────────
test("#2100: upgrade pins repos with sessions but no row to trusted; rows + session-less repos untouched; runs once", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-sandbox-inherit-"));
  const dbPath = join(dir, "test.db");
  try {
    // Boot 1 models the pre-#2100 DB: sessions in /legacy (no row) and /chosen (explicit row).
    const boot1 = new SessionStore(dbPath);
    boot1.create({ ...base, repoPath: "/legacy", herdrAgentId: "t1" });
    boot1.create({ ...base, repoPath: "/legacy", herdrAgentId: "t2" });
    boot1.create({ ...base, repoPath: "/chosen", herdrAgentId: "t3" });
    boot1.setRepoConfig("/chosen", {
      ...boot1.getRepoConfig("/chosen"),
      sandboxProfile: "standard",
    });
    const before = boot1.getRepoConfig("/legacy");
    // ...whose upgrade has not run yet.
    const raw = new Database(dbPath);
    raw.run(`DELETE FROM settings WHERE key = 'sandboxInheritMigrated'`);
    raw.close();

    const boot2 = new SessionStore(dbPath);
    expect(boot2.getRepoConfig("/legacy")).toEqual({ ...before, sandboxProfile: "trusted" });
    expect(boot2.getRepoConfig("/chosen").sandboxProfile).toBe("standard");
    expect(boot2.getRepoConfig("/fresh").sandboxProfile).toBe("inherit");
    expect(boot2.getSetting("sandboxInheritMigrated")).toBe("1");

    // Run-once: a repo that gains its first session afterwards is NOT pinned on a later boot.
    boot2.create({ ...base, repoPath: "/fresh", herdrAgentId: "t4" });
    const boot3 = new SessionStore(dbPath);
    expect(boot3.getRepoConfig("/fresh").sandboxProfile).toBe("inherit");
    expect(boot3.automationRowExists("/fresh")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#2100: a fresh DB pins nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-store-sandbox-inherit-fresh-"));
  const dbPath = join(dir, "test.db");
  try {
    const s = new SessionStore(dbPath);
    expect(s.getSetting("sandboxInheritMigrated")).toBe("1");
    const raw = new Database(dbPath);
    expect(raw.query(`SELECT COUNT(*) AS n FROM repo_config`).get()).toEqual({ n: 0 });
    raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gh grants (#4119): persisted on the session, junk dropped, audit trail append-only", () => {
  const s = mk();
  const a = s.create(base);
  expect(s.get(a.id)?.ghGrants).toEqual([]);
  const grant = { permission: "workflows" as const, grantedAt: 1, grantedBy: "operator" };
  s.setGhGrants(a.id, [grant]);
  expect(s.get(a.id)?.ghGrants).toEqual([grant]);
  s.setGhGrants(a.id, []);
  expect(s.get(a.id)?.ghGrants).toEqual([]);
  (s as unknown as { db: import("bun:sqlite").Database }).db.run(
    `UPDATE sessions SET ghGrantsJson = ? WHERE id = ?`,
    [JSON.stringify([grant, { permission: "admin", grantedAt: 2, grantedBy: "x" }, null]), a.id],
  );
  expect(s.get(a.id)?.ghGrants).toEqual([grant]);

  s.logGhGrant({
    sessionId: a.id,
    permission: "workflows",
    action: "grant",
    actor: "operator",
    detail: "ci fix",
    at: 1,
  });
  s.logGhGrant({
    sessionId: a.id,
    permission: "workflows",
    action: "revoke",
    actor: "operator",
    detail: null,
    at: 2,
  });
  s.logGhGrant({
    sessionId: "other",
    permission: "workflows",
    action: "grant",
    actor: "operator",
    detail: null,
    at: 3,
  });
  expect(s.ghGrantLog(a.id).map((r) => [r.action, r.detail, r.at])).toEqual([
    ["grant", "ci fix", 1],
    ["revoke", null, 2],
  ]);
});

// ── steering reports (#4175) ──────────────────────────────────────────────────────────────────────

function steeringReport(over: Partial<SteeringReport> = {}): SteeringReport {
  return {
    id: "r1",
    createdAt: 1000,
    windowStart: 0,
    windowEnd: 1000,
    trigger: "manual",
    status: "ok",
    error: null,
    model: "sonnet",
    sample: {
      windowStart: 0,
      windowEnd: 1000,
      considered: 1,
      capped: false,
      skipped: { unarchived: 0, terminal: 0, relaunch: 0, noop: 0, outOfWindow: 0 },
    },
    sessions: [
      {
        desig: "TASK-1",
        repo: "shepherd",
        origin: "typed",
        outcome: "merged",
        durationMin: 12,
        operatorSteerCount: 2,
        shepherdSteers: { review: 1 },
      },
    ],
    labels: {
      prompts: [{ desig: "TASK-1", type: "bugfix", style: "describing" }],
      steers: [],
      findings: [{ text: "f", desigs: ["TASK-1"] }],
      examples: [],
    },
    tables: { byType: [], byStyle: [], intents: [] },
    ...over,
  };
}

test("steering reports: latest is null on a fresh store", () => {
  expect(mk().latestSteeringReport()).toBeNull();
});

test("steering reports: insert → latest round-trips the full report", () => {
  const s = mk();
  const r = steeringReport();
  s.insertSteeringReport(r);
  expect(s.latestSteeringReport()).toEqual(r);
});

test("steering reports: a failed report round-trips null body fields", () => {
  const s = mk();
  const r = steeringReport({
    status: "failed",
    error: "timeout",
    model: null,
    sample: null,
    sessions: [],
    labels: null,
    tables: null,
  });
  s.insertSteeringReport(r);
  expect(s.latestSteeringReport()).toEqual(r);
});

test("steering reports: latest is the newest by createdAt", () => {
  const s = mk();
  s.insertSteeringReport(steeringReport({ id: "new", createdAt: 3000 }));
  s.insertSteeringReport(steeringReport({ id: "old", createdAt: 1000 }));
  expect(s.latestSteeringReport()?.id).toBe("new");
});

test("steering reports: list and latest filter by trigger, newest first", () => {
  const s = mk();
  s.insertSteeringReport(steeringReport({ id: "w1", trigger: "weekly", createdAt: 1000 }));
  s.insertSteeringReport(steeringReport({ id: "m1", trigger: "manual", createdAt: 2000 }));
  s.insertSteeringReport(steeringReport({ id: "w2", trigger: "weekly", createdAt: 3000 }));
  s.insertSteeringReport(steeringReport({ id: "m2", trigger: "manual", createdAt: 4000 }));
  expect(s.listSteeringReports().map((r) => r.id)).toEqual(["m2", "w2", "m1", "w1"]);
  expect(s.listSteeringReports("weekly").map((r) => r.id)).toEqual(["w2", "w1"]);
  expect(s.latestSteeringReport("weekly")?.id).toBe("w2");
  expect(s.latestSteeringReport()?.id).toBe("m2");
});

test("steering reports: keeps only the newest 52", () => {
  const s = mk();
  for (let i = 0; i < 55; i++)
    s.insertSteeringReport(steeringReport({ id: `r${i}`, createdAt: i }));
  const db = (s as unknown as { db: Database }).db;
  const ids = (
    db.query("SELECT id FROM steering_reports ORDER BY createdAt").all() as { id: string }[]
  ).map((r) => r.id);
  expect(ids).toHaveLength(52);
  expect(ids[0]).toBe("r3");
  expect(s.latestSteeringReport()?.id).toBe("r54");
});

test("published artifacts persist with the session row and survive a reopen (#3875)", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-artifacts-"));
  const dbPath = join(dir, "test.db");
  try {
    const s = new SessionStore(dbPath);
    const session = s.create(base);
    expect(session.artifacts).toEqual([]);
    const artifacts = [
      {
        url: "https://claude.ai/artifact/AAAAAAAAAAAAAAAAAAAAA1",
        title: "Canvas",
        versions: 3,
        firstSeenAt: 10,
        updatedAt: 30,
        toolUseId: "toolu_1",
        toolUseIds: ["toolu_0", "toolu_1"],
        hiddenAt: 40,
      },
      {
        url: "https://claude.ai/code/artifact/BBBBBBBBBBBBBBBBBBBBB2",
        title: "claude.ai/code/artifact/BBBB…BB2",
        versions: 1,
        firstSeenAt: 20,
        updatedAt: 20,
        toolUseId: null,
      },
    ];
    s.setSessionArtifacts(session.id, artifacts);
    expect(s.get(session.id)?.artifacts).toEqual(artifacts);
    expect(Object.keys(s.get(session.id)!).filter((key) => key.endsWith("Json"))).toEqual([]);

    // A fresh connection, as after a server restart, reads the list back from SQLite.
    const reopened = new SessionStore(dbPath);
    expect(reopened.get(session.id)?.artifacts).toEqual(artifacts);
    expect(reopened.list().find((x) => x.id === session.id)?.artifacts).toEqual(artifacts);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed artifacts column reads as no artifacts (#3875)", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-artifacts-bad-"));
  const dbPath = join(dir, "test.db");
  try {
    const s = new SessionStore(dbPath);
    const session = s.create(base);
    const raw = new Database(dbPath);
    raw.run(`UPDATE sessions SET artifactsJson = ? WHERE id = ?`, [
      '[{"url":"https://claude.ai/artifact/X","title":5},"junk"]',
      session.id,
    ]);
    raw.close();
    expect(s.get(session.id)?.artifacts).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an artifact with a malformed hiddenAt or toolUseIds is dropped (#3877)", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-artifacts-hidden-"));
  const dbPath = join(dir, "test.db");
  try {
    const s = new SessionStore(dbPath);
    const session = s.create(base);
    const entry = {
      url: "https://claude.ai/artifact/AAAAAAAAAAAAAAAAAAAAA1",
      title: "Canvas",
      versions: 1,
      firstSeenAt: 1,
      updatedAt: 1,
      toolUseId: null,
    };
    const raw = new Database(dbPath);
    raw.run(`UPDATE sessions SET artifactsJson = ? WHERE id = ?`, [
      JSON.stringify([
        { ...entry, hiddenAt: "yes" },
        { ...entry, toolUseIds: [1] },
        { ...entry, toolUseIds: "toolu_1" },
        { ...entry, hiddenAt: 5 },
      ]),
      session.id,
    ]);
    raw.close();
    expect(s.get(session.id)?.artifacts).toEqual([{ ...entry, hiddenAt: 5 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reopen keeps the retired prompt_experiment_arms rows of an upgraded DB", () => {
  const dir = mkdtempSync(join(tmpdir(), "retired-arms-"));
  try {
    const path = join(dir, "shepherd.db");
    const raw = new Database(path);
    raw.run(`CREATE TABLE prompt_experiment_arms (
      sessionId TEXT NOT NULL, experiment TEXT NOT NULL, arm TEXT NOT NULL,
      path TEXT NOT NULL, enrolledAt INTEGER NOT NULL, PRIMARY KEY (sessionId, experiment))`);
    raw.run(
      "INSERT INTO prompt_experiment_arms VALUES ('s1', 'boosters', 'treatment', 'attended', 1)",
    );
    raw.close();
    new SessionStore(path);
    const reread = new Database(path, { readonly: true });
    const row = reread.query("SELECT COUNT(*) AS n FROM prompt_experiment_arms").get();
    reread.close();
    expect(row).toEqual({ n: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
