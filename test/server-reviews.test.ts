import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";
import { REVIEW_FEEDBACK_PRESET_BOTS } from "../src/review-feedback-core";
import { EventHub } from "../src/events";
import type { ReviewVerdict } from "../src/types";
import { config } from "../src/config";
import { defaultProtectedPaths } from "../src/protected-paths";

let tmpRoot: string;
let repoDir: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-reviews-test-"));
  repoDir = join(tmpRoot, "repo");
  mkdirSync(repoDir);
});
afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }));

function harness(reviewCache?: AppDeps["reviewCache"]): {
  app: ReturnType<typeof makeApp>;
  store: SessionStore;
} {
  const store = new SessionStore(":memory:");
  const deps: AppDeps = {
    store,
    service: {} as any,
    events: new EventHub(),
    usageLimits: { limits: () => ({}) } as any,
    reviewCache,
  };
  return { app: makeApp(deps), store };
}

// ── GET /api/reviews ──────────────────────────────────────────────────────────

test("GET /api/reviews returns snapshot when reviewCache is present", async () => {
  const verdict: ReviewVerdict = {
    sessionId: "sess-1",
    headSha: "abc123",
    patchId: "pid-abc123",
    decision: "commented",
    summary: "Looks good",
    body: "Full body here",
    findings: [],
    addressRound: 0,
    addressCap: 3,
    streakReviews: 0,
    reviewedPatchIds: [],
    errorRound: 0,
    finalRoundPending: false,
    finalRoundTimeoutMs: 900_000,
    seenNoteIds: [],
    updatedAt: 1000,
  };
  const { app } = harness({ snapshot: () => ({ "sess-1": verdict }) });
  const res = await app.fetch(new Request("http://x/api/reviews"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toEqual({ "sess-1": verdict });
});

test("GET /api/reviews returns {} when reviewCache is absent", async () => {
  const { app } = harness(undefined);
  const res = await app.fetch(new Request("http://x/api/reviews"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({});
});

test("GET /api/reviews/inflight returns in-flight reviews with their reviewer env", async () => {
  const inflight = [
    { id: "sess-1", provider: "codex" as const, model: "gpt-5.5", effort: "high" },
    { id: "sess-2", provider: null, model: null, effort: null },
  ];
  const { app } = harness({ snapshot: () => ({}), reviewing: () => inflight });
  const res = await app.fetch(new Request("http://x/api/reviews/inflight"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(inflight);
});

test("GET /api/reviews/inflight returns [] when reviewCache is absent", async () => {
  const { app } = harness(undefined);
  const res = await app.fetch(new Request("http://x/api/reviews/inflight"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual([]);
});

// ── GET /api/repo-config ──────────────────────────────────────────────────────

// These fixtures have no origin: every setting remains machine-local.
const LOCAL_CONFIG_METADATA = {
  pendingRepoConfig: null,
  leitrechner: null,
  leitrechnerStatus: {
    instanceId: null,
    name: null,
    role: "unassigned",
    reachable: null,
    allowed: true,
    pauseReason: null,
  },
  repoConfigBranch: null,
  repoConfigCommit: null,
  fieldSources: {
    leitrechner: "rechner",
    criticEnabled: "rechner",
    criticAllPrs: "rechner",
    criticSmellLensEnabled: "rechner",
    claudeReviewSkipsCritic: "rechner",
    autoAddressEnabled: "rechner",
    autopilotEnabled: "rechner",
    planGateEnabled: "rechner",
    autoDrainEnabled: "rechner",
    autoMergeEnabled: "rechner",
    manualStepsIssueEnabled: "rechner",
    preWarmEpicLandingCi: "rechner",
    epicClaimAutoRelease: "rechner",
    claudeShipStewardDefer: "rechner",
    mergeWithoutCi: "rechner",
    epicStacksEnabled: "rechner",
    labelDrainAlongsideEpics: "rechner",
    sharedBrowserEnabled: "rechner",
    browserAllowedHosts: "rechner",
    claudeAiConnectorsEnabled: "rechner",
    androidSdkEnabled: "rechner",
    hidden: "rechner",
    pinned: "rechner",
    buildQueueEnabled: "rechner",
    draftMode: "rechner",
    signoffAuthority: "rechner",
    maxAuto: "rechner",
    autoLabel: "rechner",
    priorityLabels: "rechner",
    usageCeilingPct: "rechner",
    sandboxProfile: "rechner",
    agentProvider: "rechner",
    defaultModel: "rechner",
    defaultEffort: "rechner",
    defaultExecutionEffort: "rechner",
    egressExtraHosts: "rechner",
    sharedRepos: "rechner",
    egressIncludeStandard: "rechner",
    repoMode: "rechner",
    previewStartScript: "rechner",
    previewStartCommand: "rechner",
    checkCommand: "rechner",
    protectedPathsEnabled: "rechner",
    protectedPaths: "rechner",
    previewOpenMode: "rechner",
    defaultTaskInstanceId: "rechner",
    pluginAllowlist: "rechner",
    postgresMode: "rechner",
    postgresBypassRls: "rechner",
    skillAllowlist: "rechner",
    reviewFeedbackMode: "rechner",
    reviewFeedbackBots: "rechner",
    reviewFeedbackResolve: "rechner",
  },
};

test("GET /api/repo-config defaults to critic on + auto-address off", async () => {
  const { app } = harness();
  const res = await app.fetch(
    new Request(`http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    ...LOCAL_CONFIG_METADATA,
    criticEnabled: true,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    claudeReviewSkipsCritic: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    noPrCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    browserAllowedHosts: [],
    claudeAiConnectorsEnabled: false,
    androidSdkEnabled: false,
    hidden: false,
    pinned: false,
    buildQueueEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "inherit",
    sandboxDefaultProfile: "trusted", // pinned by test/setup-test-env.ts
    agentProvider: "inherit",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    egressExtraHosts: [],
    sharedRepos: [],
    egressIncludeStandard: "inherit",
    egressStandardDefault: false,
    egressStandardHosts: [],
    repoMode: "forge",
    previewStartScript: null,
    previewStartCommand: null,
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    protectedPathsDefault: defaultProtectedPaths(null),
    previewOpenMode: "ask",
    defaultTaskInstanceId: null,
    pluginAllowlist: null,
    skillAllowlist: null,
    reviewFeedbackMode: "autopilot",
    reviewFeedbackBots: [...REVIEW_FEEDBACK_PRESET_BOTS],
    reviewFeedbackResolve: false,
    postgresMode: "off",
    postgresBypassRls: false,
    automationConfirmed: false,
    automationRowExists: false,
  });
});

test("GET /api/repo-config with empty repo param → 400", async () => {
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/repo-config"));
  expect(res.status).toBe(400);
});

test("GET /api/repo-config with repo outside root → 400", async () => {
  const { app } = harness();
  const res = await app.fetch(
    new Request(`http://x/api/repo-config?repo=${encodeURIComponent("/etc")}`),
  );
  expect(res.status).toBe(400);
});

// ── PUT /api/repo-config ──────────────────────────────────────────────────────

test("PUT /api/repo-config persists pinned; non-boolean pinned → 400", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const put = (body: unknown) =>
    app.fetch(
      new Request(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  expect((await put({ pinned: "yes" })).status).toBe(400);
  const ok = await put({ pinned: true });
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as { pinned: boolean }).pinned).toBe(true);
  const get = await app.fetch(new Request(url));
  expect(((await get.json()) as { pinned: boolean }).pinned).toBe(true);
});

test("PUT /api/repo-config sets and clears checkCommand (#4583)", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const put = (body: unknown) =>
    app.fetch(
      new Request(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const read = async () =>
    ((await (await app.fetch(new Request(url))).json()) as { checkCommand: string | null })
      .checkCommand;
  expect((await put({ checkCommand: 42 })).status).toBe(400);
  expect((await put({ checkCommand: "x".repeat(2001) })).status).toBe(400);
  expect((await put({ checkCommand: "  bun run check  " })).status).toBe(200);
  expect(await read()).toBe("bun run check");
  expect((await put({ pinned: true })).status).toBe(200);
  expect(await read()).toBe("bun run check");
  expect((await put({ checkCommand: "" })).status).toBe(200);
  expect(await read()).toBeNull();
  expect((await put({ checkCommand: "make check" })).status).toBe(200);
  expect((await put({ checkCommand: null })).status).toBe(200);
  expect(await read()).toBeNull();
});

test("PUT /api/repo-config persists postgresMode (#4232); an unknown mode → 400", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const put = (body: unknown) =>
    app.fetch(
      new Request(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  expect((await put({ postgresMode: "bogus" })).status).toBe(400);
  // #4238: auto is a mode
  expect((await put({ postgresMode: "auto" })).status).toBe(200);
  const ok = await put({ postgresMode: "on-request" });
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as { postgresMode: string }).postgresMode).toBe("on-request");
  // a later write that omits it keeps it
  expect((await put({ pinned: true })).status).toBe(200);
  const get = await app.fetch(new Request(url));
  expect(((await get.json()) as { postgresMode: string }).postgresMode).toBe("on-request");
});

test("PUT /api/repo-config sets criticEnabled=false, GET reflects it", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;

  const put = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ criticEnabled: false }),
    }),
  );
  expect(put.status).toBe(200);
  expect(await put.json()).toEqual({
    ...LOCAL_CONFIG_METADATA,
    criticEnabled: false,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    claudeReviewSkipsCritic: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    noPrCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    browserAllowedHosts: [],
    claudeAiConnectorsEnabled: false,
    androidSdkEnabled: false,
    hidden: false,
    pinned: false,
    buildQueueEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "inherit",
    sandboxDefaultProfile: "trusted", // pinned by test/setup-test-env.ts
    agentProvider: "inherit",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    egressExtraHosts: [],
    sharedRepos: [],
    egressIncludeStandard: "inherit",
    egressStandardDefault: false,
    egressStandardHosts: [],
    repoMode: "forge",
    previewStartScript: null,
    previewStartCommand: null,
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    protectedPathsDefault: defaultProtectedPaths(null),
    previewOpenMode: "ask",
    defaultTaskInstanceId: null,
    pluginAllowlist: null,
    skillAllowlist: null,
    reviewFeedbackMode: "autopilot",
    reviewFeedbackBots: [...REVIEW_FEEDBACK_PRESET_BOTS],
    reviewFeedbackResolve: false,
    postgresMode: "off",
    postgresBypassRls: false,
    automationConfirmed: false,
    automationRowExists: true,
  });

  const get = await app.fetch(new Request(url));
  expect(get.status).toBe(200);
  expect(await get.json()).toEqual({
    ...LOCAL_CONFIG_METADATA,
    criticEnabled: false,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    claudeReviewSkipsCritic: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    noPrCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    browserAllowedHosts: [],
    claudeAiConnectorsEnabled: false,
    androidSdkEnabled: false,
    hidden: false,
    pinned: false,
    buildQueueEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "inherit",
    sandboxDefaultProfile: "trusted", // pinned by test/setup-test-env.ts
    agentProvider: "inherit",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    egressExtraHosts: [],
    sharedRepos: [],
    egressIncludeStandard: "inherit",
    egressStandardDefault: false,
    egressStandardHosts: [],
    repoMode: "forge",
    previewStartScript: null,
    previewStartCommand: null,
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    protectedPathsDefault: defaultProtectedPaths(null),
    previewOpenMode: "ask",
    defaultTaskInstanceId: null,
    pluginAllowlist: null,
    skillAllowlist: null,
    reviewFeedbackMode: "autopilot",
    reviewFeedbackBots: [...REVIEW_FEEDBACK_PRESET_BOTS],
    reviewFeedbackResolve: false,
    postgresMode: "off",
    postgresBypassRls: false,
    automationConfirmed: false,
    automationRowExists: true,
  });
});

test("PUT /api/repo-config toggles autoAddressEnabled independently of criticEnabled", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const put = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoAddressEnabled: true }), // critic left untouched
    }),
  );
  expect(put.status).toBe(200);
  expect(await put.json()).toEqual({
    ...LOCAL_CONFIG_METADATA,
    criticEnabled: true,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    claudeReviewSkipsCritic: false,
    autoAddressEnabled: true,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    claudeShipStewardDefer: false,
    mergeWithoutCi: false,
    noPrCi: false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    browserAllowedHosts: [],
    claudeAiConnectorsEnabled: false,
    androidSdkEnabled: false,
    hidden: false,
    pinned: false,
    buildQueueEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "inherit",
    sandboxDefaultProfile: "trusted", // pinned by test/setup-test-env.ts
    agentProvider: "inherit",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    egressExtraHosts: [],
    sharedRepos: [],
    egressIncludeStandard: "inherit",
    egressStandardDefault: false,
    egressStandardHosts: [],
    repoMode: "forge",
    previewStartScript: null,
    previewStartCommand: null,
    checkCommand: null,
    protectedPathsEnabled: true,
    protectedPaths: null,
    protectedPathsDefault: defaultProtectedPaths(null),
    previewOpenMode: "ask",
    defaultTaskInstanceId: null,
    pluginAllowlist: null,
    skillAllowlist: null,
    reviewFeedbackMode: "autopilot",
    reviewFeedbackBots: [...REVIEW_FEEDBACK_PRESET_BOTS],
    reviewFeedbackResolve: false,
    postgresMode: "off",
    postgresBypassRls: false,
    automationConfirmed: false,
    automationRowExists: true,
  });
});

test("PUT /api/repo-config with empty body (no recognized fields) → 400", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const res = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
  );
  expect(res.status).toBe(400);
});

test("PUT /api/repo-config with non-boolean body → 400", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const res = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ criticEnabled: "yes" }),
    }),
  );
  expect(res.status).toBe(400);
});

test("PUT /api/repo-config with null body → 400", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const res = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "not json",
    }),
  );
  expect(res.status).toBe(400);
});

test("PUT /api/repo-config with repo outside root → 400", async () => {
  const { app } = harness();
  const res = await app.fetch(
    new Request(`http://x/api/repo-config?repo=${encodeURIComponent("/etc")}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ criticEnabled: false }),
    }),
  );
  expect(res.status).toBe(400);
});

test("PUT /api/repo-config rejects non-canonical previewStartScript", async () => {
  const { app, store } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const res = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ previewStartScript: "/tmp/run-anything.sh" }),
    }),
  );
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string };
  expect(body.error).toContain("previewStartScript");
  expect(store.getRepoConfig(repoDir).previewStartScript).toBeNull();
});

// ── repoMode ──────────────────────────────────────────────────────────────────

test("PUT /api/repo-config repoMode=lightweight persists, GET returns lightweight", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const put = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoMode: "lightweight" }),
    }),
  );
  expect(put.status).toBe(200);
  expect(((await put.json()) as { repoMode: string }).repoMode).toBe("lightweight");

  const get = await app.fetch(new Request(url));
  expect(get.status).toBe(200);
  expect(((await get.json()) as { repoMode: string }).repoMode).toBe("lightweight");
});

test("PUT /api/repo-config repoMode=bogus → 400", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const res = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoMode: "bogus" }),
    }),
  );
  expect(res.status).toBe(400);
});

// ── previewOpenMode ──────────────────────────────────────────────────────────

test("PUT /api/repo-config previewOpenMode=tab persists, GET returns tab", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const put = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ previewOpenMode: "tab" }),
    }),
  );
  expect(put.status).toBe(200);
  expect(((await put.json()) as { previewOpenMode: string }).previewOpenMode).toBe("tab");

  const get = await app.fetch(new Request(url));
  expect(get.status).toBe(200);
  expect(((await get.json()) as { previewOpenMode: string }).previewOpenMode).toBe("tab");
});

test("PUT /api/repo-config previewOpenMode=bogus → 400", async () => {
  const { app } = harness();
  const url = `http://x/api/repo-config?repo=${encodeURIComponent(repoDir)}`;
  const res = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ previewOpenMode: "bogus" }),
    }),
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("previewOpenMode");
});
