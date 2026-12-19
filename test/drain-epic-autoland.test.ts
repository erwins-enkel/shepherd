import { test, expect, describe, mock, spyOn } from "bun:test";
import { DrainService } from "../src/drain";
import { SessionStore } from "../src/store";
import type { GitForge, Issue, MergeInput, PrStatus, SubIssueRef } from "../src/forge/types";
import { EMPTY_BACKLOG_COUNTS } from "../src/forge/types";
import type { UsageLimits as UsageLimitsType } from "../src/usage-limits";
import type { CompletedEpic } from "../src/completed-epic";
import { epicIntegrationBranch } from "../src/epic-branch";
import type { ReviewDecision } from "../src/types";

const REPO = "/repo";
const PARENT = 327;
const PARENT_TITLE = "EFI cluster";
const INTEGRATION_BRANCH = epicIntegrationBranch(PARENT, PARENT_TITLE); // epic/327-efi-cluster
const LANDING_PR = 555;

const NO_USAGE: UsageLimitsType = {
  session5h: null,
  week: null,
  perModelWeek: [],
  credits: null,
  stale: false,
  calibratedAt: null,
  subscriptionOnly: false,
};

/** A ready-to-merge landing PR (clean GitHub mergeStateStatus). Override fields per test. */
function readyPr(over: Partial<PrStatus> = {}): PrStatus {
  return {
    state: "open",
    number: LANDING_PR,
    url: `https://github.com/o/r/pull/${LANDING_PR}`,
    checks: "success",
    mergeable: true,
    mergeStateStatus: "clean",
    headSha: "deadbeef",
    isDraft: false,
    deployConfigured: false,
    ...over,
  };
}

interface MergeCall {
  prNumber: number;
  method: string;
  deleteBranch: boolean | undefined;
  expectedHeadSha?: string;
}

interface ForgeSpy {
  forge: GitForge;
  mergeCalls: MergeCall[];
  prStatusCalls: string[];
}

function fakeForge(opts: {
  prStatus?: (head: string) => Promise<PrStatus>;
  merge?: (prNumber: number, o: MergeInput) => Promise<void>;
  /** #4587: the landing PR's changed files; null = a forge without the method. */
  prChangedPaths?: ((n: number) => Promise<string[]>) | null;
}): ForgeSpy {
  const mergeCalls: MergeCall[] = [];
  const prStatusCalls: string[] = [];
  const forge: GitForge = {
    kind: "github",
    slug: "o/r",
    mergeMethod: "squash",
    deployWorkflow: null,
    listIssues: async () => [],
    listPullRequests: async () => [],
    listBacklogCounts: async () => EMPTY_BACKLOG_COUNTS,
    prStatus: async (head: string) => {
      prStatusCalls.push(head);
      return (
        (await opts.prStatus?.(head)) ??
        ({ state: "none", checks: "none", deployConfigured: false } as PrStatus)
      );
    },
    openPr: async () => ({ state: "open", checks: "none", deployConfigured: false }) as PrStatus,
    defaultBranch: async () => "main",
    merge: async (prNumber: number, o: MergeInput) => {
      mergeCalls.push({
        prNumber,
        method: o.method,
        deleteBranch: o.deleteBranch,
        expectedHeadSha: o.expectedHeadSha,
      });
      await opts.merge?.(prNumber, o);
    },
    redeploy: async () => {},
    postReview: async () => ({}),
    closeIssue: async () => {},
    ensureIssueLink: async () => {},
    addIssueLabel: async () => {},
    removeIssueLabel: async () => {},
    getIssue: async (): Promise<Issue | null> => null,
    listSubIssues: async (): Promise<SubIssueRef[]> => [],
    listBlockedBy: async () => [],
    ...(opts.prChangedPaths === null
      ? {}
      : { prChangedPaths: opts.prChangedPaths ?? (async () => ["src/a.ts"]) }),
  };
  return { forge, mergeCalls, prStatusCalls };
}

interface Harness {
  store: SessionStore;
  drain: DrainService;
  completedEmits: CompletedEpic[];
  spy: ForgeSpy;
  setNow: (ms: number) => void;
}

function makeHarness(opts: {
  leitrechner?: ConstructorParameters<typeof DrainService>[0]["leitrechner"];
  autoMergeEnabled?: boolean;
  draftMode?: boolean;
  prStatus?: (head: string) => Promise<PrStatus>;
  merge?: (prNumber: number, o: MergeInput) => Promise<void>;
  /** Skip pinning the integration branch (models an unpinned row). */
  noPin?: boolean;
  mergeWithoutCi?: boolean;
  criticEnabled?: boolean;
  prChangedPaths?: ((n: number) => Promise<string[]>) | null;
  protectedPathsEnabled?: boolean;
}): Harness {
  const store = new SessionStore(":memory:");
  store.setRepoConfig(REPO, {
    criticEnabled: opts.criticEnabled ?? true,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false, // keep pump() gated off → tick() exercises only landing logic
    autoMergeEnabled: opts.autoMergeEnabled ?? false,
    buildQueueEnabled: false,
    draftMode: opts.draftMode ?? false,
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
    mergeWithoutCi: opts.mergeWithoutCi ?? false,
    epicStacksEnabled: false,
    labelDrainAlongsideEpics: false,
    sharedBrowserEnabled: false,
    claudeAiConnectorsEnabled: false,
    browserAllowedHosts: [],
    hidden: false,
    pinned: false,
    protectedPathsEnabled: opts.protectedPathsEnabled ?? true,
  });

  const spy = fakeForge(opts);
  const completedEmits: CompletedEpic[] = [];
  let nowMs = 1_000;

  const drain = new DrainService({
    leitrechner: opts.leitrechner,
    store,
    service: {
      create: async () => {
        throw new Error("not used");
      },
      archive: () => 1,
    } as never,
    resolveForge: () => spy.forge,
    prCache: { snapshot: () => ({}) },
    usage: { limits: (): UsageLimitsType => NO_USAGE },
    repos: () => [REPO],
    emitStatus: () => {},
    emitArchived: () => {},
    dropPrCache: () => {},
    emitEpic: () => {},
    emitEpicCompleted: (e) => completedEmits.push(e),
    now: () => nowMs,
    rebaseCap: 5,
  });

  return { store, drain, completedEmits, spy, setNow: (ms) => (nowMs = ms) };
}

/** Record the standalone critic's landing-PR verdict (pr_reviews) for `headSha`. */
function seedVerdict(h: Harness, headSha: string, decision: ReviewDecision = "commented"): void {
  h.store.putPrReview({
    repoPath: REPO,
    prNumber: LANDING_PR,
    headSha,
    patchId: "p",
    decision,
    reviewedPatchIds: [],
    updatedAt: 1,
  });
}

/** Seed an epic_completed row already in landingState='open' with a pinned integration branch.
 *  Also seeds a clean critic verdict on readyPr()'s head unless `verdict: false`. */
function seedOpenLanding(
  h: Harness,
  opts: { migrations?: string[]; pin?: boolean; verdict?: boolean } = {},
): void {
  if (opts.verdict !== false) seedVerdict(h, "deadbeef");
  h.store.recordEpicIntegrated(REPO, PARENT, 320, {
    number: 9320,
    url: "https://github.com/o/r/pull/9320",
  });
  h.store.recordEpicCompleted({
    repoPath: REPO,
    parentIssueNumber: PARENT,
    parentTitle: PARENT_TITLE,
    completedAt: 1,
    childrenJson: JSON.stringify([
      {
        number: 320,
        title: "child 320",
        url: "https://x/320",
        prNumber: 9320,
        prUrl: "https://github.com/o/r/pull/9320",
        mergedAt: 1,
        integrated: true,
      },
    ]),
  });
  if (opts.pin !== false) {
    // Pin the integration branch (getEpicIntegrationBranch returns null until pinned).
    h.store.getOrInitEpicIntegrationBranch(REPO, PARENT, INTEGRATION_BRANCH);
  }
  h.store.setEpicLandingPr(REPO, PARENT, {
    state: "open",
    prNumber: LANDING_PR,
    prUrl: `https://github.com/o/r/pull/${LANDING_PR}`,
    attempts: 0,
  });
  if (opts.migrations && opts.migrations.length > 0) {
    h.store.setEpicMigrationPaths(REPO, PARENT, opts.migrations);
  }
}

const row = (h: Harness) => h.store.listEpicCompleted(REPO)[0]!;

describe("auto-land of integrated epics (#1044)", () => {
  test("autoMergeEnabled OFF → ready landing PR is NOT merged", async () => {
    const h = makeHarness({ autoMergeEnabled: false, prStatus: async () => readyPr() });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("open");
  });

  test("autoMergeEnabled ON + draftMode ON → suppressed (no merge)", async () => {
    const h = makeHarness({
      autoMergeEnabled: true,
      draftMode: true,
      prStatus: async () => readyPr(),
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("open");
  });

  test("autoMerge ON, ready, no migrations → merge via host method + row merged + emit", async () => {
    const h = makeHarness({
      leitrechner: {
        status: () => ({
          instanceId: "other",
          name: "Other",
          role: "remote",
          reachable: false,
          allowed: false,
          pauseReason: "leitrechner_unreachable",
        }),
        refresh: async () => ({
          instanceId: "other",
          name: "Other",
          role: "remote",
          reachable: false,
          allowed: false,
          pauseReason: "leitrechner_unreachable",
        }),
      },
      autoMergeEnabled: true,
      prStatus: async () => readyPr(),
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(1);
    expect(h.spy.mergeCalls[0]).toEqual({
      prNumber: LANDING_PR,
      method: "squash",
      deleteBranch: true,
      expectedHeadSha: "deadbeef", // F09: bound to the head read as ready
    });
    expect(row(h).landingState).toBe("merged");
    expect(h.completedEmits.at(-1)!.landingState).toBe("merged");
  });

  test("ready landing PR with no readable head → no merge, row stays open (F09)", async () => {
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => readyPr({ headSha: undefined }),
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("open");
  });

  test("migrationPaths non-empty → epic is NEVER auto-landed (manual CTA only)", async () => {
    const h = makeHarness({ autoMergeEnabled: true, prStatus: async () => readyPr() });
    seedOpenLanding(h, { migrations: ["server/migrations/001.sql"] });

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(0);
    // NOTE: the rebase pass (#1071) DOES call prStatus for migration-bearing rows because it
    // never merges — keeping them mergeable for the operator's manual ack/land CTA (per plan).
    // The auto-LAND pass still skips them (migrationPaths.length > 0 guard at drain.ts:1147).
    // Only assert that merge was NOT called, not the prStatus call count.
    expect(row(h).landingState).toBe("open");
  });

  test("not ready (checks pending) → no merge, row stays open", async () => {
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => readyPr({ checks: "pending" }),
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("open");
  });

  // REPO has no .github/workflows on disk, so the github fake reads as a no-CI repo (#3104).
  test("no-CI repo, checks none, no mergeWithoutCi → held, no merge", async () => {
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => readyPr({ checks: "none" }),
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("open");
  });

  test("no-CI repo, checks none, mergeWithoutCi ON → merged", async () => {
    const h = makeHarness({
      autoMergeEnabled: true,
      mergeWithoutCi: true,
      prStatus: async () => readyPr({ checks: "none" }),
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(1);
    expect(row(h).landingState).toBe("merged");
  });

  test("blocked mergeStateStatus → no merge (computeLandingReady false)", async () => {
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => readyPr({ mergeStateStatus: "blocked" }),
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("open");
  });

  test("draft landing PR → no merge (explicit guard)", async () => {
    const h = makeHarness({
      autoMergeEnabled: true,
      // Gitea-style: undefined mergeStateStatus would pass computeLandingReady; the isDraft
      // guard must still block it.
      prStatus: async () => readyPr({ isDraft: true, mergeStateStatus: undefined }),
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("open");
  });

  test("prStatus throws → fail-closed (no merge), row stays open", async () => {
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => {
        throw new Error("forge down");
      },
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("open");
  });

  test("unpinned integration branch → skip cleanly, no forge call", async () => {
    const h = makeHarness({ autoMergeEnabled: true, prStatus: async () => readyPr() });
    seedOpenLanding(h, { pin: false });

    await h.drain.tick();

    expect(h.spy.prStatusCalls).toHaveLength(0);
    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("open");
  });

  test("prStatus reports merged on an open row → reconcile to merged, no merge call", async () => {
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => readyPr({ state: "merged" }),
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("merged");
    expect(h.completedEmits.at(-1)!.landingState).toBe("merged");
  });

  test("prStatus reports closed on an open row → reconcile to none, not re-polled next tick", async () => {
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => readyPr({ state: "closed" }),
    });
    seedOpenLanding(h);

    await h.drain.tick();
    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("none");
    const pollsAfterFirst = h.spy.prStatusCalls.length;

    // Second tick: row is terminal 'none' → never a candidate → no further prStatus.
    await h.drain.tick();
    expect(h.spy.prStatusCalls.length).toBe(pollsAfterFirst);
  });

  test("merge throws (real failure) → row stays open; per-head cap backs off; new head clears", async () => {
    // console.warn expected on each merge failure.
    let head = "head-A";
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => readyPr({ headSha: head }),
      merge: async () => {
        throw new Error("merge 500");
      },
    });
    seedOpenLanding(h);
    seedVerdict(h, "head-A");

    // 3 failing ticks → at the cap, backed off.
    for (let i = 0; i < 3; i++) await h.drain.tick();
    expect(h.spy.mergeCalls.length).toBe(3);
    expect(row(h).landingState).toBe("open");

    // 4th tick within the backoff window on the SAME head → no new merge attempt.
    await h.drain.tick();
    expect(h.spy.mergeCalls.length).toBe(3);

    // A NEW head clears the backoff → merge is attempted again.
    head = "head-B";
    seedVerdict(h, "head-B");
    await h.drain.tick();
    expect(h.spy.mergeCalls.length).toBe(4);
  });

  test("backoff window expiry → retry allowed after the window elapses", async () => {
    // console.warn expected on each merge failure.
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => readyPr(),
      merge: async () => {
        throw new Error("merge 500");
      },
    });
    seedOpenLanding(h);

    for (let i = 0; i < 3; i++) await h.drain.tick();
    expect(h.spy.mergeCalls.length).toBe(3);

    await h.drain.tick(); // still inside window → suppressed
    expect(h.spy.mergeCalls.length).toBe(3);

    h.setNow(1_000 + 600_000); // advance past the 300s backoff window
    await h.drain.tick();
    expect(h.spy.mergeCalls.length).toBe(4);
  });

  test("already-merged merge error → reconciled to merged, NOT counted as a failure", async () => {
    // The lost manual-vs-auto race: the ready-check sees the PR open, but by the time forge.merge
    // fires a concurrent manual land already merged it → merge rejects, and a re-read now reports
    // merged. The failure path must reconcile (→ merged), never arm the backoff.
    //
    // The #1071 rebase pass and auto-land share the tick's one landing-PR read (#2873): the rebase
    // pass sees an open+clean PR → not stuck → skips; auto-land sees it ready → attempts the merge →
    // it throws "already merged" → re-reads live → merged.
    let reads = 0;
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => {
        reads++;
        // read 1: the tick's shared read (rebase + auto-land ready-check); reads 2+: post-merge re-check.
        return reads <= 1 ? readyPr() : readyPr({ state: "merged" });
      },
      merge: async () => {
        throw new Error("Pull request is not mergeable: already merged");
      },
    });
    seedOpenLanding(h);

    await h.drain.tick();

    expect(h.spy.mergeCalls).toHaveLength(1); // we did attempt the merge
    expect(row(h).landingState).toBe("merged"); // …but reconciled to merged, not error/open
    expect(h.completedEmits.at(-1)!.landingState).toBe("merged");
  });

  describe("critic verdict gate (#3367)", () => {
    async function landsWith(
      over: { criticEnabled?: boolean },
      verdict: { headSha: string; decision: ReviewDecision } | null,
    ): Promise<Harness> {
      const h = makeHarness({ autoMergeEnabled: true, prStatus: async () => readyPr(), ...over });
      seedOpenLanding(h, { verdict: false });
      if (verdict) seedVerdict(h, verdict.headSha, verdict.decision);
      await h.drain.tick();
      return h;
    }

    test("critic ON, no verdict → held, no merge", async () => {
      const h = await landsWith({}, null);
      expect(h.spy.mergeCalls).toHaveLength(0);
      expect(row(h).landingState).toBe("open");
    });

    test("critic ON, clean verdict on an older head → held (stale)", async () => {
      const h = await landsWith({}, { headSha: "oldhead", decision: "commented" });
      expect(h.spy.mergeCalls).toHaveLength(0);
      expect(row(h).landingState).toBe("open");
    });

    test("critic ON, changes_requested on current head → held", async () => {
      const h = await landsWith({}, { headSha: "deadbeef", decision: "changes_requested" });
      expect(h.spy.mergeCalls).toHaveLength(0);
      expect(row(h).landingState).toBe("open");
    });

    test("critic ON, error verdict on current head → held", async () => {
      const h = await landsWith({}, { headSha: "deadbeef", decision: "error" });
      expect(h.spy.mergeCalls).toHaveLength(0);
      expect(row(h).landingState).toBe("open");
    });

    test("critic ON, clean verdict on current head → merged", async () => {
      const h = await landsWith({}, { headSha: "deadbeef", decision: "commented" });
      expect(h.spy.mergeCalls).toHaveLength(1);
      expect(row(h).landingState).toBe("merged");
    });

    test("critic OFF, no verdict → merged (CI gate only)", async () => {
      const h = await landsWith({ criticEnabled: false }, null);
      expect(h.spy.mergeCalls).toHaveLength(1);
      expect(row(h).landingState).toBe("merged");
    });

    test("critic OFF, stored changes_requested → held", async () => {
      const h = await landsWith(
        { criticEnabled: false },
        { headSha: "oldhead", decision: "changes_requested" },
      );
      expect(h.spy.mergeCalls).toHaveLength(0);
      expect(row(h).landingState).toBe("open");
    });
  });
});

describe("protected-path hold on the landing PR (#4587)", () => {
  const ready = { autoMergeEnabled: true, prStatus: async () => readyPr() };

  test("landing PR touching .github/** → not merged, files recorded, no backoff", async () => {
    const h = makeHarness({ ...ready, prChangedPaths: async () => [".github/ci.yml", "src/a.ts"] });
    seedOpenLanding(h);
    await h.drain.tick();
    await h.drain.tick();
    expect(h.spy.mergeCalls).toHaveLength(0);
    expect(row(h).landingState).toBe("open");
    expect(row(h).protectedPaths).toEqual([".github/ci.yml"]);
    expect(h.completedEmits.length).toBeGreaterThan(0);
  });

  test("changed files unreadable (throw / no method) → held with []", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const thrown = makeHarness({
      ...ready,
      prChangedPaths: async () => {
        throw new Error("gh down");
      },
    });
    seedOpenLanding(thrown);
    await thrown.drain.tick();
    warn.mockRestore();
    expect(thrown.spy.mergeCalls).toHaveLength(0);
    expect(row(thrown).protectedPaths).toEqual([]);
    const absent = makeHarness({ ...ready, prChangedPaths: null });
    seedOpenLanding(absent);
    await absent.drain.tick();
    expect(absent.spy.mergeCalls).toHaveLength(0);
    expect(row(absent).protectedPaths).toEqual([]);
  });

  test("a later clean head lands and clears the record; one read per head", async () => {
    let head = "deadbeef";
    const paths = mock(async () => (head === "deadbeef" ? [".claude/x.md"] : ["src/a.ts"]));
    const h = makeHarness({
      autoMergeEnabled: true,
      prStatus: async () => readyPr({ headSha: head }),
      prChangedPaths: paths,
    });
    seedOpenLanding(h);
    await h.drain.tick();
    await h.drain.tick();
    expect(paths).toHaveBeenCalledTimes(1);
    expect(h.spy.mergeCalls).toHaveLength(0);
    head = "cafe";
    seedVerdict(h, "cafe");
    await h.drain.tick();
    expect(h.spy.mergeCalls).toHaveLength(1);
    expect(h.spy.mergeCalls[0]!.expectedHeadSha).toBe("cafe");
    expect(row(h).protectedPaths).toBeNull();
  });

  test("hold off → lands without reading the files", async () => {
    const paths = mock(async () => [".github/ci.yml"]);
    const h = makeHarness({ ...ready, prChangedPaths: paths, protectedPathsEnabled: false });
    seedOpenLanding(h);
    await h.drain.tick();
    expect(h.spy.mergeCalls).toHaveLength(1);
    expect(paths).not.toHaveBeenCalled();
  });
});
