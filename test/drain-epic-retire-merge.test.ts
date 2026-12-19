import { test, expect, describe } from "bun:test";
import { DrainService } from "../src/drain";
import { SessionStore } from "../src/store";
import type { GitForge, GitState, Issue, MergeMethod, PrStatus } from "../src/forge/types";
import { EMPTY_BACKLOG_COUNTS } from "../src/forge/types";
import type { StandardCreateInput, ReviewDecision, Session } from "../src/types";
import type { UsageLimits as UsageLimitsType } from "../src/usage-limits";

const REPO = "/repo";
const PARENT = 327;
const CHILD = 320;
const PR = 330;
const EPIC_BRANCH = "epic/327-efi-cluster";

const NO_USAGE: UsageLimitsType = {
  session5h: null,
  week: null,
  perModelWeek: [],
  credits: null,
  stale: false,
  calibratedAt: null,
  subscriptionOnly: false,
};

interface ForgeRec {
  merges: {
    prNumber: number;
    method: MergeMethod;
    deleteBranch: boolean;
    expectedHeadSha?: string;
  }[];
  links: { prNumber: number; issueNumber: number }[];
}

function fakeForge(rec: ForgeRec, opts: { merge?: () => Promise<void> } = {}): GitForge {
  return {
    kind: "github",
    slug: "o/r",
    mergeMethod: "squash",
    deployWorkflow: null,
    listIssues: async () => [],
    listPullRequests: async () => [],
    listBacklogCounts: async () => EMPTY_BACKLOG_COUNTS,
    prStatus: async () => ({ state: "none", checks: "none", deployConfigured: false }) as PrStatus,
    openPr: async () => ({ state: "open", checks: "none", deployConfigured: false }) as PrStatus,
    defaultBranch: async () => "main",
    merge: async (prNumber, o) => {
      rec.merges.push({
        prNumber,
        method: o.method,
        deleteBranch: o.deleteBranch,
        ...(o.expectedHeadSha ? { expectedHeadSha: o.expectedHeadSha } : {}),
      });
      if (opts.merge) await opts.merge();
    },
    redeploy: async () => {},
    postReview: async () => ({}),
    closeIssue: async () => {},
    ensureIssueLink: async (prNumber: number, issueNumber: number) => {
      rec.links.push({ prNumber, issueNumber });
    },
    addIssueLabel: async () => {},
    removeIssueLabel: async () => {},
    getIssue: async (n: number): Promise<Issue | null> =>
      n === PARENT
        ? {
            number: PARENT,
            title: "EFI cluster",
            body: "epic body",
            url: `https://x/${PARENT}`,
            labels: [],
            createdAt: 0,
            assignees: [],
          }
        : null,
    // No sub-issues: the running epic spawns nothing new, leaving the drain free to retire the
    // ready child session we seed below.
    listSubIssues: async () => [],
    listBlockedBy: async () => [],
  };
}

interface Harness {
  store: SessionStore;
  drain: DrainService;
  forgeRec: ForgeRec;
  archived: string[];
  prCache: Record<string, GitState>;
}

function makeHarness(
  opts: {
    mergeImpl?: () => Promise<void>;
    epicStatus?: "running" | "paused" | "idle";
    archiveImpl?: (id: string) => number | Promise<number>;
  } = {},
): Harness {
  const store = new SessionStore(":memory:");
  store.setRepoConfig(REPO, {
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
    maxAuto: 2,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: 80,
    sandboxProfile: "trusted",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    defaultExecutionEffort: "inherit",
    previewOpenMode: "ask",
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
    browserAllowedHosts: [],
    hidden: false,
    pinned: false,
  });
  if (opts.epicStatus) {
    store.setEpicRun({
      repoPath: REPO,
      parentIssueNumber: PARENT,
      mode: "auto",
      status: opts.epicStatus,
    });
  }

  const forgeRec: ForgeRec = { merges: [], links: [] };
  const forge = fakeForge(forgeRec, { merge: opts.mergeImpl });

  const prCache: Record<string, GitState> = {};
  const reviews: Record<string, { decision: ReviewDecision; headSha: string }> = {};
  const archived: string[] = [];

  const service = {
    create: async (input: StandardCreateInput): Promise<Session> => {
      return store.create({
        name: "auto",
        prompt: input.prompt,
        repoPath: input.repoPath,
        baseBranch: input.baseBranch,
        branch: `shepherd/auto-${input.issueRef?.number ?? "x"}`,
        worktreePath: "/wt",
        isolated: true,
        herdrSession: "default",
        herdrAgentId: "t",
        auto: input.auto ?? false,
        issueNumber: input.issueRef?.number ?? null,
      });
    },
    archive: async (id: string): Promise<number> => {
      if (opts.archiveImpl) return opts.archiveImpl(id);
      store.archive(id);
      return 1;
    },
  };

  store.getReview = ((id: string) =>
    reviews[id]
      ? { decision: reviews[id].decision, headSha: reviews[id].headSha }
      : null) as typeof store.getReview;

  const harness: Harness = {
    store,
    drain: null as unknown as DrainService,
    forgeRec,
    archived,
    prCache,
  };
  // expose a review setter via closure
  (
    harness as Harness & { setReview: (id: string, d: ReviewDecision, sha: string) => void }
  ).setReview = (id, decision, headSha) => {
    reviews[id] = { decision, headSha };
  };

  const drain = new DrainService({
    store,
    service,
    resolveForge: () => forge,
    prCache: { snapshot: () => prCache },
    usage: { limits: (): UsageLimitsType => NO_USAGE },
    repos: () => [REPO],
    emitStatus: () => {},
    emitArchived: (id) => archived.push(id),
    dropPrCache: () => {},
    emitEpic: () => {},
    rebaseCap: 5,
  });
  harness.drain = drain;
  return harness;
}

function openGreen(number: number, mergeable = true): GitState {
  return {
    kind: "github",
    state: "open",
    number,
    checks: "success",
    mergeable,
    headSha: `sha-${number}`,
    deployConfigured: false,
  };
}

/** Seed a ready epic-child session: green+mergeable PR + clean critic verdict for its head. */
function seedReadyChild(h: Harness, baseBranch: string): Session {
  const s = h.store.create({
    name: "auto",
    prompt: "p",
    repoPath: REPO,
    baseBranch,
    branch: `shepherd/auto-${CHILD}`,
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: true,
    issueNumber: CHILD,
  });
  h.prCache[s.id] = openGreen(PR);
  (h as Harness & { setReview: (id: string, d: ReviewDecision, sha: string) => void }).setReview(
    s.id,
    "commented",
    `sha-${PR}`,
  );
  return s;
}

describe("epic child retire → squash-merge into integration branch", () => {
  test("ready epic child: forge.merge(squash, no-delete) into integration branch, records integrated, archives", async () => {
    const h = makeHarness({ epicStatus: "running" });
    const s = seedReadyChild(h, EPIC_BRANCH);

    await h.drain.pump(REPO);

    // F09: bound to the head the CI + critic gate evaluated.
    expect(h.forgeRec.merges).toEqual([
      { prNumber: PR, method: "squash", deleteBranch: true, expectedHeadSha: `sha-${PR}` },
    ]);
    expect([...h.store.listEpicIntegrated(REPO, PARENT)]).toContain(CHILD);
    // #645 (b): the branch the child squash-merged into is recorded for divergence detection.
    expect(
      h.store.listEpicIntegratedDetails(REPO, PARENT).find((d) => d.childNumber === CHILD)
        ?.mergedBase,
    ).toBe(EPIC_BRANCH);
    expect(h.store.get(s.id)?.status).toBe("archived");
    expect(h.archived).toEqual([s.id]);
    // Epic child path does NOT auto-close-link the issue (no ensureIssueLink).
    expect(h.forgeRec.links).toHaveLength(0);
  });

  test("ready child with no known head: no merge, no record, session left live (F09)", async () => {
    const h = makeHarness({ epicStatus: "running" });
    const s = seedReadyChild(h, EPIC_BRANCH);
    h.prCache[s.id] = { ...openGreen(PR), headSha: undefined };
    (h as Harness & { setReview: (id: string, d: ReviewDecision, sha: string) => void }).setReview(
      s.id,
      "commented",
      null as unknown as string, // a verdict whose head is as unknown as the PR's
    );

    await h.drain.pump(REPO);

    expect(h.forgeRec.merges).toHaveLength(0);
    expect([...h.store.listEpicIntegrated(REPO, PARENT)]).not.toContain(CHILD);
    expect(h.store.get(s.id)?.status).not.toBe("archived");
  });

  test("merge throws: does NOT record integrated and does NOT archive (session left live)", async () => {
    const h = makeHarness({
      epicStatus: "running",
      mergeImpl: async () => {
        throw new Error("merge conflict");
      },
    });
    const s = seedReadyChild(h, EPIC_BRANCH);

    await h.drain.pump(REPO);

    expect(h.forgeRec.merges).toHaveLength(1); // attempted
    expect([...h.store.listEpicIntegrated(REPO, PARENT)]).not.toContain(CHILD);
    expect(h.store.get(s.id)?.status).not.toBe("archived");
    expect(h.archived).toHaveLength(0);
  });

  test("non-epic ready session (base main): legacy path — no merge, ensureIssueLink + archive", async () => {
    // Epic active, but the session bases on main (not an integration branch) → legacy retire.
    const h = makeHarness({ epicStatus: "running" });
    const s = h.store.create({
      name: "auto",
      prompt: "p",
      repoPath: REPO,
      baseBranch: "main",
      branch: "shepherd/auto-7",
      worktreePath: "/wt",
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "t",
      auto: true,
      issueNumber: 7,
    });
    h.prCache[s.id] = openGreen(70);
    (h as Harness & { setReview: (id: string, d: ReviewDecision, sha: string) => void }).setReview(
      s.id,
      "commented",
      "sha-70",
    );

    await h.drain.pump(REPO);

    expect(h.forgeRec.merges).toHaveLength(0); // drain never merges on the legacy path
    expect(h.forgeRec.links).toEqual([{ prNumber: 70, issueNumber: 7 }]);
    expect(h.store.get(s.id)?.status).toBe("archived");
    expect([...h.store.listEpicIntegrated(REPO, PARENT)]).not.toContain(7);
  });
});

// ── #4606: a drain-merged epic child stamps its delivery fact's mergedAt ─────────────────────────

describe("epic child retire stamps delivery_facts.mergedAt", () => {
  const factFor = (h: Harness, id: string) =>
    h.store.listMergedDeliveryFacts(0).find((f) => f.sessionId === id);

  test("successful merge stamps mergedAt + PR number, even when the archive fails", async () => {
    const h = makeHarness({
      epicStatus: "running",
      archiveImpl: async () => {
        throw new Error("worktree remove failed");
      },
    });
    const s = seedReadyChild(h, EPIC_BRANCH);
    const before = Date.now();

    await h.drain.pump(REPO);

    expect(h.forgeRec.merges).toHaveLength(1);
    expect(h.store.get(s.id)?.status).not.toBe("archived");
    const fact = factFor(h, s.id);
    expect(fact?.prNumber).toBe(PR);
    expect(fact?.issueNumber).toBe(CHILD);
    expect(fact?.mergedAt).toBeGreaterThanOrEqual(before);
  });

  test("merge throws: no mergedAt", async () => {
    const h = makeHarness({
      epicStatus: "running",
      mergeImpl: async () => {
        throw new Error("merge conflict");
      },
    });
    const s = seedReadyChild(h, EPIC_BRANCH);

    await h.drain.pump(REPO);

    expect(factFor(h, s.id)).toBeUndefined();
  });

  test("an earlier observed mergedAt is kept (first-write-wins)", async () => {
    const h = makeHarness({ epicStatus: "running" });
    const s = seedReadyChild(h, EPIC_BRANCH);
    h.store.upsertDeliveryFact({
      sessionId: s.id,
      repoPath: REPO,
      desig: s.desig,
      issueNumber: CHILD,
      createdAt: s.createdAt,
      mergedAt: 1234,
      now: 1234,
    });

    await h.drain.pump(REPO);

    expect(h.forgeRec.merges).toHaveLength(1);
    expect(factFor(h, s.id)?.mergedAt).toBe(1234);
  });
});

// ── #2067: the retire path routes on the stamped fact, not the base-branch name ─────────────────

describe("epic child retire routes on the persisted epicParent", () => {
  test("stamped child whose base is NOT an epic branch still takes the epic retire path", async () => {
    // The stacking shape: base is a sibling's task branch. Under the old base-name test this child
    // fell through to the plain retire path — PR left open, never integrated, epic stalled silently.
    const h = makeHarness({ epicStatus: "running" });
    const s = h.store.create({
      name: "auto",
      prompt: "p",
      repoPath: REPO,
      baseBranch: "shepherd/auto-319",
      branch: `shepherd/auto-${CHILD}`,
      worktreePath: "/wt",
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "t",
      auto: true,
      issueNumber: CHILD,
      epicParent: PARENT,
    });
    h.prCache[s.id] = openGreen(PR);
    (h as Harness & { setReview: (id: string, d: ReviewDecision, sha: string) => void }).setReview(
      s.id,
      "commented",
      `sha-${PR}`,
    );

    await h.drain.pump(REPO);

    expect(h.forgeRec.merges).toEqual([
      { prNumber: PR, method: "squash", deleteBranch: true, expectedHeadSha: `sha-${PR}` },
    ]);
    expect([...h.store.listEpicIntegrated(REPO, PARENT)]).toContain(CHILD);
    expect(h.forgeRec.links).toHaveLength(0); // epic path never issue-links
    expect(h.store.get(s.id)?.status).toBe("archived");
  });

  test("legacy child (no stamp, epic/* base) is unchanged — still the epic retire path", async () => {
    const h = makeHarness({ epicStatus: "running" });
    const s = seedReadyChild(h, EPIC_BRANCH);
    expect(s.epicParent).toBeNull(); // the pre-#2067 row shape

    await h.drain.pump(REPO);

    expect(h.forgeRec.merges).toHaveLength(1);
    expect([...h.store.listEpicIntegrated(REPO, PARENT)]).toContain(CHILD);
  });
});
