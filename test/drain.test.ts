import { test, expect, describe, spyOn, afterEach } from "bun:test";
import {
  DrainService,
  EPIC_CLAIM_AUTO_RELEASE_MS,
  PENDING_CLAIMS_KEY,
  type DrainStatus,
} from "../src/drain";
import { ACTIVE_LABEL, ARCHIVED_MAPPING_GRACE_MS } from "../src/drain-core";
import { SessionStore } from "../src/store";
import type {
  GitForge,
  GitState,
  Issue,
  MergeMethod,
  OpenPrSnapshot,
  PrStatus,
  SubIssueRef,
} from "../src/forge/types";
import { EMPTY_BACKLOG_COUNTS } from "../src/forge/types";
import type {
  AgentProvider,
  StandardCreateInput,
  ReviewDecision,
  Session,
  SessionArchiveReason,
} from "../src/types";
import type { UsageLimits as UsageLimitsType } from "../src/usage-limits";
import type { Epic } from "../src/epic-core";
import { config } from "../src/config";

const REPO = "/repo";

function issue(number: number, over: Partial<Issue> = {}): Issue {
  return {
    number,
    title: `issue ${number}`,
    body: `body ${number}`,
    url: `https://x/${number}`,
    labels: ["shepherd:auto"],
    createdAt: number,
    assignees: [],
    ...over,
  };
}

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
  merges: { prNumber: number; method: MergeMethod; deleteBranch: boolean }[];
  links: { prNumber: number; issueNumber: number; issueSlug?: string }[];
  listIssuesCalls: number;
  closedIssues: number[];
  added: { number: number; label: string }[];
  removed: { number: number; label: string }[];
  getIssueCalls: number[];
}

function fakeForge(
  issues: Issue[],
  rec: ForgeRec,
  opts: {
    merge?: () => Promise<void>;
    listIssues?: () => Promise<Issue[]>;
    closeIssue?: (n: number) => Promise<void>;
    ensureIssueLink?: (prNumber: number, issueNumber: number) => Promise<void>;
    addIssueLabel?: (n: number, label: string) => Promise<void>;
    getIssue?: (n: number) => Promise<Issue | null>;
    omitCloseIssue?: boolean;
    omitGetIssue?: boolean;
    // Epic support
    listSubIssues?: (parentNumber: number) => Promise<SubIssueRef[]>;
    listBlockedBy?: (issueNumber: number) => Promise<number[]>;
  } = {},
): GitForge {
  return {
    kind: "github",
    slug: "o/r",
    mergeMethod: "squash",
    deployWorkflow: null,
    listIssues: async () => {
      rec.listIssuesCalls++;
      if (opts.listIssues) return opts.listIssues();
      return issues;
    },
    listPullRequests: async () => [],
    listBacklogCounts: async () => EMPTY_BACKLOG_COUNTS,
    prStatus: async () => ({ state: "none", checks: "none", deployConfigured: false }) as PrStatus,
    openPr: async () => ({ state: "open", checks: "none", deployConfigured: false }) as PrStatus,
    defaultBranch: async () => "main",
    merge: async (prNumber, o) => {
      rec.merges.push({ prNumber, method: o.method, deleteBranch: o.deleteBranch });
      if (opts.merge) await opts.merge();
    },
    redeploy: async () => {},
    postReview: async () => ({}),
    // omitCloseIssue models a forge that doesn't implement the optional method.
    closeIssue: opts.omitCloseIssue
      ? undefined
      : async (issueNumber: number) => {
          rec.closedIssues.push(issueNumber);
          if (opts.closeIssue) await opts.closeIssue(issueNumber);
        },
    ensureIssueLink: async (prNumber: number, issueNumber: number, issueSlug?: string) => {
      rec.links.push(issueSlug ? { prNumber, issueNumber, issueSlug } : { prNumber, issueNumber });
      if (opts.ensureIssueLink) await opts.ensureIssueLink(prNumber, issueNumber);
    },
    addIssueLabel: async (number: number, label: string) => {
      if (opts.addIssueLabel) await opts.addIssueLabel(number, label);
      rec.added.push({ number, label });
    },
    removeIssueLabel: async (number: number, label: string) => {
      rec.removed.push({ number, label });
    },
    // omitGetIssue models a forge that doesn't implement the optional method (the
    // pre-spawn re-check then degrades to the cached candidate set + local dedup).
    // The default returns the fresh issue from the same list source, so an
    // unclaimed candidate spawns as before.
    getIssue: opts.omitGetIssue
      ? undefined
      : async (number: number) => {
          rec.getIssueCalls.push(number);
          if (opts.getIssue) return opts.getIssue(number);
          return issues.find((i) => i.number === number) ?? null;
        },
    listSubIssues: opts.listSubIssues,
    listBlockedBy: opts.listBlockedBy,
  };
}

interface Harness {
  store: SessionStore;
  drain: DrainService;
  forgeRec: ForgeRec;
  creates: StandardCreateInput[];
  statuses: DrainStatus[];
  epics: Epic[];
  sessionNews: Session[];
  archived: string[];
  dropped: string[];
  prCache: Record<string, GitState>;
  completedCleared: { repoPath: string; parentIssueNumber: number }[];
  setReview: (id: string, decision: ReviewDecision, headSha?: string) => void;
}

function makeHarness(
  opts: {
    claimListing?: () => Promise<Issue[]>;
    claimReferences?: import("../src/forge/types").IssuePullRequestReference[] | null;
    capacity?: import("../src/codex-capacity").CapacityCheck;
    issues?: Issue[];
    maxAuto?: number;
    autoDrainEnabled?: boolean;
    usagePct?: number;
    usageCeilingPct?: number;
    credits?: UsageLimitsType["credits"];
    /** Full control over the usage source (overrides usagePct/credits) — lets a test drive a
     *  CHANGING scrape across successive buildState calls (rising credit spend, weekly reset). */
    limitsImpl?: () => UsageLimitsType;
    mergeImpl?: () => Promise<void>;
    listIssuesImpl?: () => Promise<Issue[]>;
    archiveImpl?: (id: string) => number | Promise<number>;
    onArchived?: (h: Harness, id: string) => void;
    addIssueLabelImpl?: (n: number, label: string) => Promise<void>;
    closeIssueImpl?: (n: number) => Promise<void>;
    getIssueImpl?: (n: number) => Promise<Issue | null>;
    omitCloseIssue?: boolean;
    omitGetIssue?: boolean;
    createImpl?: () => Promise<void>;
    repoDefaultModel?: string;
    authMode?: "chatgpt" | "apikey" | "unknown";
    // Epic support
    listSubIssuesImpl?: (parentNumber: number) => Promise<SubIssueRef[]>;
    listBlockedByImpl?: (issueNumber: number) => Promise<number[]>;
    repos?: () => string[];
    bootstrapMustHaves?: (repoPath: string) => string[];
    openPrSnapshot?: ConstructorParameters<typeof DrainService>[0]["openPrSnapshot"];
    now?: () => number;
    detectBackend?: ConstructorParameters<typeof DrainService>[0]["detectBackend"];
    detectEgressBackend?: ConstructorParameters<typeof DrainService>[0]["detectEgressBackend"];
    originUrl?: ConstructorParameters<typeof DrainService>[0]["originUrl"];
    startGate?: ConstructorParameters<typeof DrainService>[0]["startGate"];
    leitrechner?: ConstructorParameters<typeof DrainService>[0]["leitrechner"];
    configFetchFailure?: ConstructorParameters<typeof DrainService>[0]["configFetchFailure"];
    machines?: ConstructorParameters<typeof DrainService>[0]["machines"];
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
    autoDrainEnabled: opts.autoDrainEnabled ?? true,
    autoMergeEnabled: false,
    buildQueueEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    maxAuto: opts.maxAuto ?? 2,
    autoLabel: "shepherd:auto",
    priorityLabels: [],
    usageCeilingPct: opts.usageCeilingPct ?? 80,
    sandboxProfile: "trusted",
    defaultModel: opts.repoDefaultModel ?? "inherit",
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
  const forgeRec: ForgeRec = {
    merges: [],
    links: [],
    listIssuesCalls: 0,
    closedIssues: [],
    added: [],
    removed: [],
    getIssueCalls: [],
  };
  const forge = fakeForge(opts.issues ?? [], forgeRec, {
    merge: opts.mergeImpl,
    listIssues: opts.listIssuesImpl,
    addIssueLabel: opts.addIssueLabelImpl,
    closeIssue: opts.closeIssueImpl,
    getIssue: opts.getIssueImpl,
    omitCloseIssue: opts.omitCloseIssue,
    omitGetIssue: opts.omitGetIssue,
    listSubIssues: opts.listSubIssuesImpl,
    listBlockedBy: opts.listBlockedByImpl,
  });

  if (opts.claimListing) forge.listClaimedIssues = opts.claimListing;
  if ("claimReferences" in opts) {
    forge.issuePullRequestReferences = async () => opts.claimReferences ?? null;
    const get = forge.getIssue!;
    forge.getIssue = async (n) => {
      const i = await get(n);
      return i ? { ...i, state: "open" } : null;
    };
  }
  const prCache: Record<string, GitState> = {};
  const reviews: Record<string, { decision: ReviewDecision; headSha: string }> = {};
  const creates: StandardCreateInput[] = [];
  const statuses: Harness["statuses"] = [];
  const epics: Epic[] = [];
  const sessionNews: Session[] = [];
  const archived: string[] = [];
  const dropped: string[] = [];

  // fake service: create inserts an auto session into the real store so it shows up
  const service = {
    create: async (input: StandardCreateInput): Promise<Session> => {
      creates.push(input);
      if (opts.createImpl) await opts.createImpl();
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
    archive: async (
      id: string,
      _reapKeys?: string[],
      reason?: SessionArchiveReason,
    ): Promise<number> => {
      if (opts.archiveImpl) return opts.archiveImpl(id);
      store.archive(id, reason);
      return 1;
    },
  };

  const usage = {
    limits: (): UsageLimitsType => {
      if (opts.limitsImpl) return opts.limitsImpl();
      const pct = opts.usagePct ?? 0;
      const base = pct > 0 ? { ...NO_USAGE, session5h: { pct, resetAt: 0 } } : { ...NO_USAGE };
      if (opts.credits !== undefined) base.credits = opts.credits;
      return base;
    },
  };

  const harness: Harness = {
    store,
    drain: null as unknown as DrainService,
    forgeRec,
    creates,
    statuses,
    epics,
    sessionNews,
    archived,
    dropped,
    prCache,
    completedCleared: [],
    setReview: (id, decision, headSha = "") => {
      reviews[id] = { decision, headSha };
    },
  };

  // patch store.getReview to read from our local map (so we don't need a real review row)
  store.getReview = ((id: string) =>
    reviews[id]
      ? { decision: reviews[id].decision, headSha: reviews[id].headSha }
      : null) as typeof store.getReview;

  const drain = new DrainService({
    now: opts.now,
    leitrechner: opts.leitrechner,
    configFetchFailure: opts.configFetchFailure,
    machines: opts.machines,
    capacity: opts.capacity,
    bootstrapMustHaves: opts.bootstrapMustHaves,
    openPrSnapshot: opts.openPrSnapshot,
    detectBackend: opts.detectBackend,
    detectEgressBackend: opts.detectEgressBackend,
    originUrl: opts.originUrl,
    startGate: opts.startGate,
    store,
    service,
    resolveForge: () => forge,
    prCache: { snapshot: () => prCache },
    usage,
    repos: opts.repos ?? (() => [REPO]),
    emitStatus: (s) => statuses.push(s),
    emitArchived: (id) => {
      harness.archived.push(id);
      opts.onArchived?.(harness, id);
    },
    dropPrCache: (id) => dropped.push(id),
    emitEpic: (epic) => epics.push(epic),
    emitEpicCompletedCleared: (key) => harness.completedCleared.push(key),
    emitSessionNew: (s) => sessionNews.push(s),
    readCodexAuthMode: () => opts.authMode ?? "unknown",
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

test("disabled repo: emits {enabled:false}, spawns nothing, never lists issues or creates", async () => {
  const h = makeHarness({ autoDrainEnabled: false, issues: [issue(1)] });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(0);
  expect(h.forgeRec.listIssuesCalls).toBe(0);
  expect(h.statuses.at(-1)?.enabled).toBe(false);
});

test("spawn fills to cap: 3 labeled issues, maxAuto 2 → creates exactly 2 auto sessions then holds", async () => {
  const h = makeHarness({ maxAuto: 2, issues: [issue(1), issue(2), issue(3)] });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(2);
  expect(h.creates[0]!.issueRef?.number).toBe(1);
  expect(h.creates[1]!.issueRef?.number).toBe(2);
  for (const c of h.creates) {
    expect(c.auto).toBe(true);
    expect(c.baseBranch).toBe("main");
    expect(c.repoPath).toBe(REPO);
  }
  // last status holds on cap
  expect(h.statuses.at(-1)?.inFlight).toBe(2);
});

test("#3105: an actively-bootstrapping repo spawns nothing and reports bootstrap_incomplete", async () => {
  const h = makeHarness({ issues: [issue(1)] });
  h.store.setRepoBootstrap(REPO, { state: "active", phase: 2 });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(0);
  expect(h.statuses.at(-1)?.paused).toBe(true);
  expect(h.statuses.at(-1)?.reason).toBe("bootstrap_incomplete");
  expect(h.statuses.at(-1)?.detail).toBe("P2,P3,P4");
  // The operator override releases the drain.
  h.store.setRepoBootstrapOverride(REPO, true);
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(1);
});

test("#3107: an active repo's red must-haves hold the drain after the phases", async () => {
  const asked: string[] = [];
  const h = makeHarness({
    issues: [issue(1)],
    bootstrapMustHaves: (r) => (asked.push(r), ["ci_on_main"]),
  });
  await h.drain.pump(REPO);
  expect(asked).toEqual([]); // not bootstrapping → never scanned
  h.store.setRepoBootstrap(REPO, { state: "active", phase: 5 });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(1); // the first pump spawned; this one held
  expect(h.statuses.at(-1)?.reason).toBe("bootstrap_incomplete");
  expect(h.statuses.at(-1)?.detail).toBe("ci_on_main");
  expect(asked).toContain(REPO);
});

test("ChatGPT auth clamps a blocked Codex global default before drain create", async () => {
  const savedProvider = config.defaultAgentProvider;
  const savedCodexModel = config.defaultCodexModel;
  config.defaultAgentProvider = "codex";
  config.defaultCodexModel = "gpt-5.3-codex";
  try {
    const h = makeHarness({
      issues: [issue(1)],
      maxAuto: 1,
      authMode: "chatgpt",
    });
    await h.drain.pump(REPO);
    expect(h.creates[0]?.model).toBeNull();
  } finally {
    config.defaultAgentProvider = savedProvider;
    config.defaultCodexModel = savedCodexModel;
  }
});

describe("#3441: a repo's own coding CLI", () => {
  const saved = {
    provider: config.defaultAgentProvider,
    model: config.defaultModel,
    codexModel: config.defaultCodexModel,
  };
  afterEach(() => {
    config.defaultAgentProvider = saved.provider;
    config.defaultModel = saved.model;
    config.defaultCodexModel = saved.codexModel;
  });

  test("a Codex repo starts Codex under a global Claude default; another repo keeps Claude", async () => {
    config.defaultAgentProvider = "claude";
    config.defaultModel = "sonnet";
    config.defaultCodexModel = "gpt-5.4";
    const asked: string[] = [];
    const capacity = async (i: { provider: string }) => (asked.push(i.provider), true);
    const codexRepo = makeHarness({ issues: [issue(1)], maxAuto: 1, capacity });
    codexRepo.store.setRepoConfig(REPO, {
      ...codexRepo.store.getRepoConfig(REPO),
      agentProvider: "codex",
    });
    await codexRepo.drain.pump(REPO);
    expect(codexRepo.creates[0]).toMatchObject({ agentProvider: "codex", model: "gpt-5.4" });
    expect(asked).toEqual(["codex"]);

    const otherRepo = makeHarness({ issues: [issue(1)], maxAuto: 1 });
    await otherRepo.drain.pump(REPO);
    expect(otherRepo.creates[0]).toMatchObject({ agentProvider: "claude", model: "sonnet" });
  });

  test("a repo on inherit follows a later switch of the global default", async () => {
    config.defaultAgentProvider = "claude";
    const h = makeHarness({ issues: [issue(1), issue(2)], maxAuto: 1 });
    await h.drain.pump(REPO);
    expect(h.creates.map((c) => c.agentProvider)).toEqual(["claude"]);
    config.defaultAgentProvider = "codex";
    h.store.setRepoConfig(REPO, { ...h.store.getRepoConfig(REPO), maxAuto: 2 });
    await h.drain.pump(REPO);
    expect(h.creates.map((c) => c.agentProvider)).toEqual(["claude", "codex"]);
  });

  test("a Claude model on a Codex repo is ignored; ultra is never sent to Claude", async () => {
    config.defaultAgentProvider = "claude";
    config.defaultCodexModel = "gpt-5.4";
    const codex = makeHarness({ issues: [issue(1)], maxAuto: 1, repoDefaultModel: "opus" });
    codex.store.setRepoConfig(REPO, { ...codex.store.getRepoConfig(REPO), agentProvider: "codex" });
    await codex.drain.pump(REPO);
    expect(codex.creates[0]!.model).toBe("gpt-5.4");

    const claude = makeHarness({ issues: [issue(1)], maxAuto: 1 });
    claude.store.setRepoConfig(REPO, {
      ...claude.store.getRepoConfig(REPO),
      defaultEffort: "ultra",
    });
    await claude.drain.pump(REPO);
    expect(claude.creates[0]!.agentProvider).toBe("claude");
    expect(claude.creates[0]!.effort).not.toBe("ultra");
  });
});

test("drain spawns with the active engine's own default effort (e.g. during a Codex failover)", async () => {
  const saved = {
    provider: config.defaultAgentProvider,
    global: config.defaultEffort,
    claude: config.defaultClaudeEffort,
    codex: config.defaultCodexEffort,
  };
  config.defaultEffort = "high";
  config.defaultClaudeEffort = "inherit";
  config.defaultCodexEffort = "xhigh";
  try {
    config.defaultAgentProvider = "codex";
    const codex = makeHarness({ issues: [issue(1)], maxAuto: 1 });
    await codex.drain.pump(REPO);
    expect(codex.creates[0]?.effort).toBe("xhigh");

    config.defaultAgentProvider = "claude";
    const claude = makeHarness({ issues: [issue(1)], maxAuto: 1 });
    await claude.drain.pump(REPO);
    expect(claude.creates[0]?.effort).toBe("high");
  } finally {
    config.defaultAgentProvider = saved.provider;
    config.defaultEffort = saved.global;
    config.defaultClaudeEffort = saved.claude;
    config.defaultCodexEffort = saved.codex;
  }
});

// #3434: drain resolves the execution effort repo override → global default ("default" → null).
test("drain spawns carry the resolved execution effort", async () => {
  const saved = config.defaultExecutionEffort;
  try {
    config.defaultExecutionEffort = "default";
    const none = makeHarness({ issues: [issue(1)], maxAuto: 1 });
    await none.drain.pump(REPO);
    expect(none.creates[0]?.executionEffort).toBeNull();

    config.defaultExecutionEffort = "medium";
    const global = makeHarness({ issues: [issue(1)], maxAuto: 1 });
    await global.drain.pump(REPO);
    expect(global.creates[0]?.executionEffort).toBe("medium");

    const repo = makeHarness({ issues: [issue(1)], maxAuto: 1 });
    repo.store.setRepoConfig(REPO, {
      ...repo.store.getRepoConfig(REPO),
      defaultExecutionEffort: "low",
    });
    await repo.drain.pump(REPO);
    expect(repo.creates[0]?.executionEffort).toBe("low");
  } finally {
    config.defaultExecutionEffort = saved;
  }
});

test("spawn emits session:new for the created session (UI session list is push-only)", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [issue(1)] });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(1);
  // exactly one announcement, carrying the persisted session (same id the store created)
  expect(h.sessionNews).toHaveLength(1);
  const created = h.store.list().find((s) => s.issueNumber === 1);
  expect(created).toBeDefined();
  expect(h.sessionNews[0]!.id).toBe(created!.id);
});

test("spawn failure does NOT emit session:new (emit is success-only, outside the spawn try)", async () => {
  const h = makeHarness({
    maxAuto: 1,
    issues: [issue(1)],
    createImpl: async () => {
      throw new Error("create boom");
    },
  });
  await h.drain.pump(REPO);
  // create threw → claim released, no session persisted, and nothing announced
  expect(h.forgeRec.removed.some((r) => r.number === 1 && r.label === ACTIVE_LABEL)).toBe(true);
  expect(h.sessionNews).toHaveLength(0);
});

test("dedupe: an existing session mapped to #1 → spawns #2 next, not #1", async () => {
  const h = makeHarness({ maxAuto: 2, issues: [issue(1), issue(2)] });
  // seed a manual session already attached to issue #1
  h.store.create({
    name: "manual",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/manual",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: false,
    issueNumber: 1,
  });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(1);
  expect(h.creates[0]!.issueRef?.number).toBe(2);
});

test("dedupe: a live unlinked session whose prompt works #1 holds it until archived (#4697)", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [issue(1)] });
  const free = h.store.create({
    name: "manual",
    prompt: "work issues #1 and #9",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/manual",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: false,
    issueNumber: null,
  });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(0);
  h.store.archive(free.id);
  await h.drain.pump(REPO);
  expect(h.creates.map((c) => c.issueRef?.number)).toEqual([1]);
});

test("spawn prompt: an ordinary title rides bare; a slash-leading title is templated", async () => {
  const h = makeHarness({ maxAuto: 2, issues: [issue(1), issue(2, { title: "/foo bar" })] });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(2);
  // Byte-identical for the common case — the namer derives branch + worktree names from this.
  expect(h.creates[0]!.prompt).toBe("issue 1");
  // The prompt is delivered as a positional argv, where a leading "/" is parsed as a slash
  // command ("Unknown command: /foo bar") and the session dies before it starts.
  expect(h.creates[1]!.prompt).toBe("Work on issue #2: /foo bar");
  expect(h.creates[1]!.prompt.startsWith("/")).toBe(false);
});

describe("#3245 routed / misrouted retire", () => {
  function seed(h: Harness, over: Partial<Parameters<SessionStore["create"]>[0]>): Session {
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
      issueNumber: null,
      ...over,
    });
    h.prCache[s.id] = openGreen(7);
    h.setReview(s.id, "commented", "sha-7");
    return s;
  }

  test("a routed session links its home issue cross-repo", async () => {
    const h = makeHarness({ maxAuto: 1, issues: [] });
    const s = seed(h, { homeIssueRepoPath: "/a", homeIssueNumber: 7 });
    await h.drain.pump(REPO);
    expect(h.forgeRec.links).toEqual([{ prNumber: 7, issueNumber: 7, issueSlug: "o/r" }]);
    expect(h.store.get(s.id)?.status).toBe("archived");
  });

  test("a shelved session is never retired", async () => {
    const h = makeHarness({ maxAuto: 1, issues: [] });
    const s = seed(h, { homeIssueRepoPath: "/a", homeIssueNumber: 7 });
    h.store.setShelved(s.id, true);
    await h.drain.pump(REPO);
    expect(h.store.get(s.id)?.status).not.toBe("archived");
  });

  test("a misrouted session is never retired and links nothing", async () => {
    const h = makeHarness({ maxAuto: 1, issues: [] });
    const s = seed(h, { issueNumber: 7, misroutedTarget: "org/B" });
    await h.drain.pump(REPO);
    expect(h.forgeRec.links).toHaveLength(0);
    expect(h.store.get(s.id)?.status).not.toBe("archived");
  });
});

test("retire gate: ready session → retired once; forge.merge never called; ensureIssueLink + archive + emitArchived fire", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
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
  h.prCache[s.id] = openGreen(7);
  // critic enabled (repo default) → seed a clean verdict for the current head so the gate opens
  h.setReview(s.id, "commented", "sha-7");
  await h.drain.pump(REPO);
  // drain never merges
  expect(h.forgeRec.merges).toHaveLength(0);
  // issue link ensured
  expect(h.forgeRec.links).toEqual([{ prNumber: 7, issueNumber: 7 }]);
  // session archived
  expect(h.store.get(s.id)?.status).toBe("archived");
  expect(h.store.get(s.id)?.archiveReason).toBe("drain");
  // emitArchived and dropPrCache fired
  expect(h.archived).toEqual([s.id]);
  expect(h.dropped).toEqual([s.id]);
  // second pump: session archived → no longer in autoSessions → no retire
  await h.drain.pump(REPO);
  expect(h.forgeRec.links).toHaveLength(1); // not called again
  expect(h.archived).toHaveLength(1); // not emitted again
});

test("retire: archive failure is isolated — warns and defers, does not drop pr-cache / emit archived", async () => {
  let throwOnArchive = true;
  const h = makeHarness({
    maxAuto: 1,
    issues: [],
    archiveImpl: (id) => {
      if (throwOnArchive) throw new Error("worktree.remove failed");
      h.store.archive(id);
      return 1;
    },
  });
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
  h.prCache[s.id] = openGreen(7);
  h.setReview(s.id, "commented", "sha-7");
  // archive throws → pump must not bubble it (defer to next tick)
  await h.drain.pump(REPO);
  // link was attempted, but teardown was NOT completed on a non-archived session
  expect(h.forgeRec.links).toEqual([{ prNumber: 7, issueNumber: 7 }]);
  expect(h.store.get(s.id)?.status).not.toBe("archived");
  expect(h.dropped).toHaveLength(0);
  expect(h.archived).toHaveLength(0);
  // next tick: archive now succeeds → retire completes
  throwOnArchive = false;
  await h.drain.pump(REPO);
  expect(h.store.get(s.id)?.status).toBe("archived");
  expect(h.dropped).toEqual([s.id]);
  expect(h.archived).toEqual([s.id]);
});

test("critic enabled + no verdict yet → holds, does not retire (gate not bypassed)", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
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
  h.prCache[s.id] = openGreen(7);
  // no verdict seeded → critic-on gate holds
  await h.drain.pump(REPO);
  expect(h.forgeRec.merges).toHaveLength(0);
  expect(h.forgeRec.links).toHaveLength(0);
  expect(h.archived).toHaveLength(0);
  expect(h.store.get(s.id)?.status).not.toBe("archived");
});

test("onReview triggers a pump: a clean verdict landing causes retire (archive + ensureIssueLink)", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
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
  h.prCache[s.id] = openGreen(7);
  // verdict lands now (matching head) → onReview pumps → retire fires
  h.setReview(s.id, "commented", "sha-7");
  await h.drain.onReview(s.id);
  expect(h.forgeRec.merges).toHaveLength(0);
  expect(h.forgeRec.links).toEqual([{ prNumber: 7, issueNumber: 7 }]);
  expect(h.store.get(s.id)?.status).toBe("archived");
  expect(h.archived).toEqual([s.id]);
});

test("re-spawn guard: a merged+archived auto session for #N keeps #N out of candidates", async () => {
  const h = makeHarness({ maxAuto: 2, issues: [issue(7)] });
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
  // simulate the retired → archived lifecycle: with open PRs unknown (no snapshot) its
  // issueNumber stays mapped (fail-closed)
  h.store.archive(s.id);
  await h.drain.pump(REPO);
  // issue #7 still open+labeled, but already drained → not re-spawned
  expect(h.creates).toHaveLength(0);
});

describe("re-drain after archive (#3238)", () => {
  function snapshotOf(branches: string[], capped = false) {
    const calls = { get: 0 };
    const value: OpenPrSnapshot = {
      prs: [],
      statuses: new Map(
        branches.map((b) => [
          b,
          { state: "open", checks: "success", deployConfigured: false } as PrStatus,
        ]),
      ),
      capped,
    };
    return {
      calls,
      dep: {
        peekCurrent: () => null,
        get: async () => {
          calls.get++;
          return value;
        },
      },
    };
  }
  // A pump well past the post-archive grace, so only the open-PR check decides.
  const later = () => Date.now() + ARCHIVED_MAPPING_GRACE_MS + 60_000;
  function archivedSession(h: Harness, issueNumber: number, auto = true) {
    const s = h.store.create({
      name: "s",
      prompt: "p",
      repoPath: REPO,
      baseBranch: "main",
      branch: `shepherd/auto-${issueNumber}`,
      worktreePath: "/wt",
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "t",
      auto,
      issueNumber,
    });
    h.store.archive(s.id);
  }

  test("issue whose sessions are all archived with no open PR is drained again", async () => {
    const snap = snapshotOf(["unrelated"]);
    const h = makeHarness({ issues: [issue(7)], openPrSnapshot: snap.dep, now: later });
    archivedSession(h, 7);
    archivedSession(h, 7, false);
    await h.drain.pump(REPO);
    expect(h.creates.map((c) => c.issueRef?.number)).toEqual([7]);
  });

  test("archived session whose branch still has an open PR keeps the issue mapped", async () => {
    const snap = snapshotOf(["shepherd/auto-7"]);
    const h = makeHarness({ issues: [issue(7)], openPrSnapshot: snap.dep, now: later });
    archivedSession(h, 7);
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
  });

  test("a truncated snapshot fails closed", async () => {
    const snap = snapshotOf([], true);
    const h = makeHarness({ issues: [issue(7)], openPrSnapshot: snap.dep, now: later });
    archivedSession(h, 7);
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
  });

  test("a failed snapshot read fails closed", async () => {
    const h = makeHarness({
      issues: [issue(7)],
      now: later,
      openPrSnapshot: {
        peekCurrent: () => null,
        get: async () => Promise.reject(new Error("boom")),
      },
    });
    archivedSession(h, 7);
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
  });

  test("no snapshot read when no candidate is mapped only by archived sessions", async () => {
    const snap = snapshotOf([]);
    const h = makeHarness({ issues: [issue(8)], openPrSnapshot: snap.dep, now: later });
    archivedSession(h, 7);
    await h.drain.pump(REPO);
    expect(snap.calls.get).toBe(0);
    expect(h.creates.map((c) => c.issueRef?.number)).toEqual([8]);
  });

  test("a just-archived session keeps its issue mapped through the grace window", async () => {
    const snap = snapshotOf([]);
    const h = makeHarness({ issues: [issue(7)], openPrSnapshot: snap.dep });
    archivedSession(h, 7);
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
    expect(snap.calls.get).toBe(0);
  });
});

test("drain-disabled repo: a manual archive does not pump / emit drain:status", async () => {
  const h = makeHarness({ autoDrainEnabled: false, issues: [issue(1)] });
  const s = h.store.create({
    name: "manual",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/manual",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: false,
    issueNumber: 1,
  });
  h.store.archive(s.id);
  await h.drain.onArchived(s.id);
  expect(h.statuses).toHaveLength(0);
  expect(h.creates).toHaveLength(0);
  // a status change in the disabled repo is equally silent
  await h.drain.onStatus(s.id);
  expect(h.statuses).toHaveLength(0);
});

test("no retire when review decision is changes_requested (status paused)", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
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
  h.prCache[s.id] = openGreen(7);
  h.setReview(s.id, "changes_requested");
  await h.drain.pump(REPO);
  expect(h.forgeRec.merges).toHaveLength(0);
  expect(h.forgeRec.links).toHaveLength(0);
  expect(h.archived).toHaveLength(0);
  const last = h.statuses.at(-1)!;
  expect(last.paused).toBe(true);
  expect(last.reason).toBe("changes_requested");
});

test("no retire when mergeable !== true", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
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
  h.prCache[s.id] = openGreen(7, false);
  await h.drain.pump(REPO);
  expect(h.forgeRec.merges).toHaveLength(0);
  expect(h.forgeRec.links).toHaveLength(0);
  expect(h.archived).toHaveLength(0);
});

test("usage ceiling hold → status paused (usage banner reachable)", async () => {
  const h = makeHarness({ maxAuto: 2, usagePct: 92, usageCeilingPct: 80, issues: [issue(1)] });
  await h.drain.pump(REPO);
  const last = h.statuses.at(-1)!;
  expect(last.reason).toBe("usage");
  expect(last.paused).toBe(true);
  expect(last.detail).toBe("92");
  expect(last.usageCeilingPct).toBe(80);
  expect(last.usageCeilingIgnored).toBe(false);
});

/** A start gate letting `admits` starts through, then holding; records what was asked. */
function fakeStartGate(admits: number) {
  const asked: import("../src/start-queue-core").StartEntry[] = [];
  const forgot: string[] = [];
  const waiting = new Set<string>();
  let left = admits;
  const gate = {
    admitStart: async (entry: import("../src/start-queue-core").StartEntry) => {
      asked.push(entry);
      if (left > 0) {
        left--;
        waiting.delete(entry.key);
        return true;
      }
      waiting.add(entry.key);
      return false;
    },
    forgetStart: (key: string) => {
      forgot.push(key);
      waiting.delete(key);
    },
    waitingStart: (key: string) => waiting.has(key),
  };
  return { gate, asked, forgot };
}

test("memory pressure: the spawn waits in the start queue → paused, nothing created", async () => {
  const g = fakeStartGate(0);
  const h = makeHarness({ issues: [issue(1, { title: "Fix login" })], startGate: g.gate });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(0);
  expect(h.statuses.at(-1)).toMatchObject({ reason: "memory_pressure", paused: true });
  expect(g.asked).toEqual([
    { key: `drain:${REPO}`, kind: "drain", repoPath: REPO, issueNumber: 1, label: "Fix login" },
  ]);
  // A status built without side effects still reads the waiting repo as held.
  expect((await h.drain.snapshot()).find((s) => s.repoPath === REPO)?.reason).toBe(
    "memory_pressure",
  );
});

test("memory pressure easing: one spawn gets through, the next waits its pace", async () => {
  const g = fakeStartGate(1);
  const h = makeHarness({ maxAuto: 2, issues: [issue(1), issue(2)], startGate: g.gate });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(1);
  expect(h.statuses.at(-1)).toMatchObject({ reason: "memory_pressure", paused: true });
});

test("a repo that no longer wants to spawn, or whose drain is off, leaves the start queue", async () => {
  const g = fakeStartGate(0);
  const h = makeHarness({ issues: [], startGate: g.gate });
  await h.drain.pump(REPO);
  expect(g.asked).toHaveLength(0);
  expect(g.forgot).toEqual([`drain:${REPO}`]);

  const off = fakeStartGate(0);
  const h2 = makeHarness({ autoDrainEnabled: false, issues: [issue(1)], startGate: off.gate });
  await h2.drain.tick();
  expect(off.forgot).toContain(`drain:${REPO}`);
});

test("label drain with global Codex default bypasses Claude usage ceiling", async () => {
  const saved = config.defaultAgentProvider;
  config.defaultAgentProvider = "codex";
  try {
    const h = makeHarness({
      maxAuto: 2,
      usagePct: 100,
      usageCeilingPct: 80,
      issues: [issue(1)],
    });
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(1);
    const last = h.statuses.at(-1)!;
    expect(last.paused).toBe(false);
    expect(last.reason).not.toBe("usage");
  } finally {
    config.defaultAgentProvider = saved;
  }
});

function creditWindow(over: Partial<NonNullable<UsageLimitsType["credits"]>> = {}) {
  return {
    pct: 50,
    spent: 25,
    cap: 50,
    currency: "€",
    resetAt: null,
    scrapedAt: 0,
    stale: false,
    ...over,
  };
}

// Fail-safe gate: a stale credits snapshot (>1h old, monthly budget not rolled over) is
// non-null with a real `spent`, but the rest of the app deliberately disregards it
// (overspending() = !!c && !c.stale && c.spent > 0). The drain must apply the same !stale
// gate, else a stale `spent > ceiling` would freeze every repo on disregarded data.
test("stale credits snapshot → NO credits hold (drain proceeds, stale data disregarded)", async () => {
  const h = makeHarness({
    maxAuto: 2,
    issues: [issue(1)],
    credits: creditWindow({ spent: 999, stale: true }), // far above default ceiling 0
  });
  await h.drain.pump(REPO);
  const last = h.statuses.at(-1)!;
  expect(last.reason).not.toBe("credits");
  expect(h.creates).toHaveLength(1); // spawned: not frozen on stale spend
});

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEK_RESET = 1_700_000_000_000; // fixed epoch; injected verbatim (no rollForward in tests)
const MONTH_RESET = WEEK_RESET + 2 * WEEK_MS; // the monthly credit-budget reset epoch

// Build a usage source whose weekly window + credit spend (+ monthly reset epoch) can be mutated
// between pumps, to exercise the "spend since the weekly window began" cost guard
// (effectiveCreditSpent).
function usageWithCredit(
  read: () => {
    spent: number;
    weekResetAt: number | null;
    weekPct?: number;
    monthResetAt?: number | null;
  },
) {
  return (): UsageLimitsType => {
    const { spent, weekResetAt, weekPct = 20, monthResetAt = MONTH_RESET } = read();
    return {
      ...NO_USAGE,
      week: weekResetAt == null ? null : { pct: weekPct, resetAt: weekResetAt },
      credits: creditWindow({ spent, resetAt: monthResetAt }),
    };
  };
}

// THE FIX: a large month-to-date credit total with fresh weekly headroom is HISTORICAL spend
// (paid overage can only accrue while a window is exhausted). It must NOT freeze the drain — the
// old guard paused until the monthly credit reset even with plenty of subscription left.
test("month-to-date credits but weekly headroom → NO credits hold (historical spend baselined out)", async () => {
  const h = makeHarness({
    maxAuto: 2,
    issues: [issue(1)],
    limitsImpl: usageWithCredit(() => ({ spent: 46.47, weekResetAt: WEEK_RESET, weekPct: 27 })),
  });
  await h.drain.pump(REPO);
  const last = h.statuses.at(-1)!;
  expect(last.reason).not.toBe("credits");
  expect(h.creates).toHaveLength(1); // drained: a pre-existing total doesn't pause it
});

// Control: NEW paid spend accruing after the baseline (window re-exhausted this week) → DOES hold.
test("credits rising above the weekly baseline → credits hold (paused)", async () => {
  let spent = 25; // anchored on first observation
  const h = makeHarness({
    maxAuto: 2,
    issues: [issue(1)],
    limitsImpl: usageWithCredit(() => ({ spent, weekResetAt: WEEK_RESET, weekPct: 50 })),
  });
  await h.drain.snapshot(); // first observation → anchor := 25
  spent = 30; // +5 of genuinely new paid spend this weekly cycle
  await h.drain.pump(REPO);
  const last = h.statuses.at(-1)!;
  expect(last.reason).toBe("credits");
  expect(last.paused).toBe(true);
  expect(h.creates).toHaveLength(0);
});

// The pause tracks the SUBSCRIPTION cadence: a credit hold clears when the weekly window resets
// (re-anchoring to the current total), not stuck until the monthly credit reset.
test("weekly window reset re-anchors credits → a credit pause clears at the reset", async () => {
  let spent = 10;
  let weekResetAt = WEEK_RESET;
  const h = makeHarness({
    maxAuto: 2,
    issues: [issue(1)],
    limitsImpl: usageWithCredit(() => ({ spent, weekResetAt, weekPct: 50 })),
  });
  await h.drain.snapshot(); // anchor := 10 @ WEEK_RESET
  spent = 15; // +5 new paid spend this week
  await h.drain.pump(REPO);
  expect(h.statuses.at(-1)!.reason).toBe("credits"); // paused: 5 > ceiling 0

  weekResetAt = WEEK_RESET + WEEK_MS; // weekly window rolled over → fresh headroom
  await h.drain.pump(REPO);
  expect(h.statuses.at(-1)!.reason).not.toBe("credits"); // re-anchored to 15 → 0 → un-paused
});

// The monthly credit budget resets independently of the weekly window: the scraped total DROPS
// (e.g. 46.47 → 0). The anchor must follow that drop, else fresh new-month spend is masked until
// it re-climbs past last month's anchor and the default-0 ceiling fails to pause on real spend.
test("monthly credit reset (total drops) re-anchors → fresh new-month spend still pauses", async () => {
  let spent = 46.47;
  const h = makeHarness({
    maxAuto: 2,
    issues: [issue(1)],
    limitsImpl: usageWithCredit(() => ({ spent, weekResetAt: WEEK_RESET, weekPct: 50 })),
  });
  await h.drain.snapshot(); // anchor := 46.47 (end of month)
  spent = 0; // monthly budget rolled over → cumulative total drops
  await h.drain.snapshot(); // re-anchor := 0
  spent = 5; // €5 of genuinely new spend in the fresh month
  await h.drain.pump(REPO);
  const last = h.statuses.at(-1)!;
  expect(last.reason).toBe("credits"); // 5 > ceiling 0 → paused, NOT masked by the old anchor
  expect(h.creates).toHaveLength(0);
});

// A monthly reset observed LATE (stale across the boundary, or spend accrued before the first
// post-reset scrape) shows a nonzero new-cycle total on first re-observation. Anchoring to that
// value would mask it; the fresh cycle starts at 0, so the full observed total must count.
test("monthly reset observed late (first post-reset total nonzero) → still pauses on that spend", async () => {
  let spent = 46.47;
  const h = makeHarness({
    maxAuto: 2,
    issues: [issue(1)],
    limitsImpl: usageWithCredit(() => ({ spent, weekResetAt: WEEK_RESET, weekPct: 50 })),
  });
  await h.drain.snapshot(); // anchor := 46.47 (old month)
  spent = 5; // monthly budget rolled over, but €5 already accrued before we first re-observed
  await h.drain.pump(REPO);
  const last = h.statuses.at(-1)!;
  expect(last.reason).toBe("credits"); // counts €5 from 0 — not masked by re-anchoring to it
  expect(h.creates).toHaveLength(0);
});

// A monthly reset with NO spend drop: the new cycle already reached/exceeded last month's total
// before the first fresh scrape (Shepherd stale/down across the boundary). A spend-drop heuristic
// can't see it, so we detect the rollover from the monthly reset EPOCH advancing and count from 0.
// With a ceiling between the stale delta and the real new-cycle spend, the old code wouldn't pause.
test("monthly reset with no spend drop (epoch advanced) → counts new cycle from 0, pauses", async () => {
  const savedCeiling = config.extraCreditsDrainCeiling;
  config.extraCreditsDrainCeiling = 10; // between the stale delta (50−46.47=3.53) and the real 50
  try {
    let spent = 46.47;
    let monthResetAt = MONTH_RESET;
    const h = makeHarness({
      maxAuto: 2,
      issues: [issue(1)],
      limitsImpl: usageWithCredit(() => ({
        spent,
        weekResetAt: WEEK_RESET,
        weekPct: 50,
        monthResetAt,
      })),
    });
    await h.drain.snapshot(); // anchor := { spent 46.47, monthResetAt MONTH_RESET }
    spent = 50; // new month already spent €50 (> old baseline) before our first fresh scrape
    monthResetAt = MONTH_RESET + 30 * 24 * 60 * 60 * 1000; // monthly reset epoch advanced
    await h.drain.pump(REPO);
    const last = h.statuses.at(-1)!;
    // Old (drop-only) code: 50 ≥ 46.47 → no drop → delta 3.53 < ceiling 10 → no pause (the bug).
    // New code: epoch advanced → count 50 from 0 → 50 > 10 → pause.
    expect(last.reason).toBe("credits");
    expect(h.creates).toHaveLength(0);
  } finally {
    config.extraCreditsDrainCeiling = savedCeiling;
  }
});

test("merged → archive → advance chain: onGit(merged) closes issue, archives, drops, emits, and onArchived spawns #2", async () => {
  const advances: Promise<void>[] = [];
  const h = makeHarness({
    maxAuto: 1,
    issues: [issue(2)],
    onArchived: (hh, id) => advances.push(hh.drain.onArchived(id)),
  });
  const s = h.store.create({
    name: "auto",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/auto-1",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: true,
    issueNumber: 1,
  });
  h.prCache[s.id] = openGreen(11);
  await h.drain.onGit(s.id, { ...openGreen(11), state: "merged" });
  await Promise.all(advances); // the chained onArchived pump
  expect(h.store.get(s.id)?.status).toBe("archived");
  expect(h.dropped).toEqual([s.id]);
  expect(h.archived).toEqual([s.id]);
  // closeIssue called in onGit's merged branch
  expect(h.forgeRec.closedIssues).toEqual([1]);
  // onArchived pumped → a slot freed → issue #2 spawned
  expect(h.creates).toHaveLength(1);
  expect(h.creates[0]!.issueRef?.number).toBe(2);
});

test("pumping lock: an in-flight pump makes a concurrent pump return immediately (single spawn for the slot)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = makeHarness({
    maxAuto: 1,
    issues: [issue(1)],
    // first listIssues blocks until we release; holds the pumping lock open
    listIssuesImpl: async () => {
      await gate;
      return [issue(1)];
    },
  });
  const p1 = h.drain.pump(REPO);
  const p2 = h.drain.pump(REPO); // should bail immediately (lock held)
  await p2; // returns without waiting on the gate
  expect(h.creates).toHaveLength(0); // p1 still blocked
  release();
  await p1;
  expect(h.creates).toHaveLength(1); // exactly one spawn for the single slot
});

test("ensureIssueLink failure is best-effort: retire still archives and emits even if link throws", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
  // override ensureIssueLink to throw
  const store = h.store;
  const forgeRec = h.forgeRec;
  const s = store.create({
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
  h.prCache[s.id] = openGreen(7);
  h.setReview(s.id, "commented", "sha-7");

  // Build a drain that uses a forge where ensureIssueLink throws
  const throwingForge = fakeForge([], forgeRec, {
    ensureIssueLink: async () => {
      throw new Error("link failed");
    },
  });
  const drain2 = new DrainService({
    store,
    service: {
      create: async () => {
        throw new Error("should not spawn");
      },
      archive: async (id: string): Promise<number> => {
        store.archive(id);
        return 1;
      },
    },
    resolveForge: () => throwingForge,
    prCache: { snapshot: () => h.prCache },
    usage: { limits: (): UsageLimitsType => NO_USAGE },
    repos: () => [REPO],
    emitStatus: () => {},
    emitArchived: (id) => h.archived.push(id),
    dropPrCache: (id) => h.dropped.push(id),
    rebaseCap: 5,
  });
  await drain2.pump(REPO);
  // Link failed but teardown still ran
  expect(store.get(s.id)?.status).toBe("archived");
  expect(h.archived).toEqual([s.id]);
  expect(h.dropped).toEqual([s.id]);
});

test("tick + snapshot over repos: only drain-enabled repo is acted on and reported", async () => {
  const REPO2 = "/repo2";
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
  store.setRepoConfig(REPO2, {
    criticEnabled: true,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    planGateEnabled: false,
    autoDrainEnabled: false,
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

  const forgeRec: ForgeRec = {
    merges: [],
    links: [],
    listIssuesCalls: 0,
    closedIssues: [],
    added: [],
    removed: [],
    getIssueCalls: [],
  };
  const forge = fakeForge([issue(1)], forgeRec);
  const creates: StandardCreateInput[] = [];
  const statuses: DrainStatus[] = [];

  const drain = new DrainService({
    store,
    service: {
      create: async (input: StandardCreateInput): Promise<Session> => {
        creates.push(input);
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
        store.archive(id);
        return 1;
      },
    },
    resolveForge: () => forge,
    prCache: { snapshot: () => ({}) },
    usage: { limits: (): UsageLimitsType => NO_USAGE },
    repos: () => [REPO, REPO2],
    emitStatus: (s) => statuses.push(s),
    emitArchived: () => {},
    dropPrCache: () => {},
    rebaseCap: 5,
  });

  // tick should only pump the enabled repo (REPO), not REPO2
  await drain.tick();
  expect(creates.length).toBeGreaterThan(0);
  for (const c of creates) expect(c.repoPath).toBe(REPO);
  // forge.listIssues only called for enabled repo
  expect(forgeRec.listIssuesCalls).toBeGreaterThan(0);

  // snapshot: only returns entry for enabled REPO
  const snap = await drain.snapshot();
  expect(snap).toHaveLength(1);
  expect(snap[0]!.repoPath).toBe(REPO);
  expect(snap[0]!.enabled).toBe(true);
  expect(typeof snap[0]!.inFlight).toBe("number");
  expect(typeof snap[0]!.queued).toBe("number");
  expect(typeof snap[0]!.max).toBe("number");
  // snapshot must not trigger additional spawns (no side-effects beyond what tick did)
  const createsAfterSnapshot = creates.length;
  expect(creates.length).toBe(createsAfterSnapshot);
});

test("snapshot reads the session list a constant number of times, not once per repo", async () => {
  // Regression: snapshot() re-ran store.list() — a full SELECT + hydrate of every session — for
  // each repo under the root. ~500 dirs there blocked the event loop ~2.6s per GET /api/drain,
  // and every web terminal's keystrokes queued behind it.
  const others = Array.from({ length: 50 }, (_, i) => `/other-${i}`);
  const listCalls = async (repos: string[]): Promise<number> => {
    const h = makeHarness({ repos: () => repos });
    const list = spyOn(h.store, "list");
    await h.drain.snapshot();
    return list.mock.calls.length;
  };
  expect(await listCalls([REPO, ...others])).toBe(await listCalls([REPO]));
});

test("snapshot still lists a drain-disabled repo with an epic child in flight", async () => {
  const h = makeHarness({ repos: () => [REPO, "/other"] });
  h.store.create({
    name: "child",
    prompt: "p",
    repoPath: "/other",
    baseBranch: "epic/42-x",
    branch: "shepherd/child",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: true,
    issueNumber: 43,
    epicParent: 42,
  });
  expect((await h.drain.snapshot()).map((s) => s.repoPath)).toEqual([REPO, "/other"]);
});

test("out-of-band merge: onGit(merged) without prior retire closes issue and archives", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
  const s = h.store.create({
    name: "auto",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/auto-42",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: true,
    issueNumber: 42,
  });
  // No pump / doRetire — simulate a human or GitHub auto-merge observed by the poller
  await h.drain.onGit(s.id, { ...openGreen(42), state: "merged" });
  expect(h.forgeRec.merges).toHaveLength(0); // drain never called forge.merge
  expect(h.forgeRec.closedIssues).toEqual([42]); // issue closed
  expect(h.store.get(s.id)?.status).toBe("archived");
  expect(h.archived).toEqual([s.id]);
  expect(h.dropped).toEqual([s.id]);
});

test("out-of-band merge of a shelved session: not archived or torn down", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
  const s = h.store.create({
    name: "auto",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/auto-43",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: true,
    issueNumber: 43,
  });
  h.store.setShelved(s.id, true);
  await h.drain.onGit(s.id, { ...openGreen(43), state: "merged" });
  expect(h.store.get(s.id)?.status).not.toBe("archived");
  expect(h.archived).toEqual([]);
  expect(h.forgeRec.closedIssues).toEqual([]);
});

test("shelve → merge → unshelve: the merged session is settled on unshelve", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
  const s = h.store.create({
    name: "auto",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/auto-44",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: true,
    issueNumber: 44,
  });
  h.store.setShelved(s.id, true);
  const merged = { ...openGreen(44), state: "merged" as const };
  h.prCache[s.id] = merged;
  await h.drain.onGit(s.id, merged);
  expect(h.store.get(s.id)?.status).not.toBe("archived");
  h.store.setShelved(s.id, false);
  await h.drain.onUnshelved(s.id);
  expect(h.forgeRec.closedIssues).toEqual([44]);
  expect(h.store.get(s.id)?.status).toBe("archived");
});

test("closeIssue not called when session has issueNumber === null (onGit merged path)", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
  const s = h.store.create({
    name: "auto",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/auto-no-issue",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: true,
    issueNumber: null,
  });
  await h.drain.onGit(s.id, { ...openGreen(99), state: "merged" });
  expect(h.forgeRec.closedIssues).toHaveLength(0);
  expect(h.store.get(s.id)?.status).toBe("archived");
});

test("ensureIssueLink not called when session has issueNumber === null", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
  const s = h.store.create({
    name: "auto",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/auto-no-issue",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: true,
    issueNumber: null,
  });
  h.prCache[s.id] = openGreen(99);
  h.setReview(s.id, "commented", "sha-99");
  await h.drain.pump(REPO);
  // session archived but no link attempted
  expect(h.forgeRec.links).toHaveLength(0);
  expect(h.store.get(s.id)?.status).toBe("archived");
});

// ── queue(): the actual backlog issues behind DrainStatus.queued ──────────────

test("queue: returns candidates in drain order (priority-first) as {number,title,url}", async () => {
  const h = makeHarness({
    maxAuto: 0, // cap 0 → nothing spawns, all candidates stay queued
    // #3 carries the priority label → jumps the head; the rest by number asc.
    issues: [issue(2), issue(1), issue(3, { labels: ["shepherd:auto", "shepherd:priority"] })],
  });
  const q = await h.drain.queue(REPO);
  expect(q.map((i) => i.number)).toEqual([3, 1, 2]);
  expect(q[0]).toEqual({ number: 3, title: "issue 3", url: "https://x/3" });
});

test("queue: excludes issues already mapped to a session", async () => {
  const h = makeHarness({ maxAuto: 0, issues: [issue(1), issue(2)] });
  h.store.create({
    name: "manual",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/manual",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: false,
    issueNumber: 1,
  });
  const q = await h.drain.queue(REPO);
  expect(q.map((i) => i.number)).toEqual([2]);
});

test("queue: [] when drain disabled, never hits the forge", async () => {
  const h = makeHarness({ autoDrainEnabled: false, issues: [issue(1)] });
  const q = await h.drain.queue(REPO);
  expect(q).toEqual([]);
  expect(h.forgeRec.listIssuesCalls).toBe(0);
});

// ── claim-label coordination (multi-instance) ───────────────────────────────────

test("spawn claims the issue: stamps ACTIVE_LABEL on the host", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [issue(1)] });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(1);
  expect(h.forgeRec.added).toEqual([{ number: 1, label: ACTIVE_LABEL }]);
});

test("pre-spawn re-check: a fresh read showing ACTIVE_LABEL (claimed by another instance) yields — no spawn, no stamp", async () => {
  // The cached candidate list still shows #1 unclaimed, but a fresh read reveals
  // another instance stamped it since (the stale-cache race). doSpawn must yield.
  const h = makeHarness({
    maxAuto: 1,
    issues: [issue(1)],
    getIssueImpl: async (n) => issue(n, { labels: ["shepherd:auto", ACTIVE_LABEL] }),
  });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(0); // did not spawn
  expect(h.forgeRec.added).toHaveLength(0); // did not even stamp its own claim
  expect(h.forgeRec.getIssueCalls).toContain(1); // the re-check actually ran
});

test("pre-spawn re-check: a fresh read showing the issue unclaimed spawns normally (stamp + create)", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [issue(1)] });
  await h.drain.pump(REPO);
  expect(h.forgeRec.getIssueCalls).toContain(1); // re-check consulted
  expect(h.creates).toHaveLength(1);
  expect(h.forgeRec.added).toEqual([{ number: 1, label: ACTIVE_LABEL }]);
});

test("pre-spawn re-check is best-effort: getIssue throwing still spawns (drain never stalls)", async () => {
  const h = makeHarness({
    maxAuto: 1,
    issues: [issue(1)],
    getIssueImpl: async () => {
      throw new Error("getIssue boom");
    },
  });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(1); // fell through to spawn
  expect(h.forgeRec.added).toEqual([{ number: 1, label: ACTIVE_LABEL }]);
});

test("pre-spawn re-check on a forge WITHOUT getIssue degrades to spawning (no regress)", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [issue(1)], omitGetIssue: true });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(1);
  expect(h.forgeRec.added).toEqual([{ number: 1, label: ACTIVE_LABEL }]);
});

test("spawn failure releases the claim so the issue returns to the pool", async () => {
  const h = makeHarness({
    maxAuto: 1,
    issues: [issue(1)],
    createImpl: async () => {
      throw new Error("create boom");
    },
  });
  await h.drain.pump(REPO);
  // claimed, then released on the create throw; no session persisted
  expect(h.forgeRec.added.some((a) => a.number === 1 && a.label === ACTIVE_LABEL)).toBe(true);
  expect(h.forgeRec.removed.some((r) => r.number === 1 && r.label === ACTIVE_LABEL)).toBe(true);
  expect(h.store.list().filter((s) => s.status !== "archived")).toHaveLength(0);
});

test("retire KEEPS the claim: a ready PR is left open, so the issue stays claimed until a human merges", async () => {
  const advances: Promise<void>[] = [];
  const h = makeHarness({
    maxAuto: 1,
    issues: [],
    onArchived: (hh, id) => advances.push(hh.drain.onArchived(id)),
  });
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
  h.prCache[s.id] = openGreen(7);
  h.setReview(s.id, "commented", "sha-7");
  await h.drain.pump(REPO);
  await Promise.all(advances);
  // retired (archived + link ensured), but the claim is NOT released — the open PR's
  // issue must stay claimed so no instance re-spawns it before the human merges.
  expect(h.store.get(s.id)?.status).toBe("archived");
  expect(h.forgeRec.links).toEqual([{ prNumber: 7, issueNumber: 7 }]);
  expect(h.forgeRec.removed).toHaveLength(0);
});

test("abandon (manual archive of an auto session) releases the claim → re-queue", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
  const s = h.store.create({
    name: "auto",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "shepherd/auto-5",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: true,
    issueNumber: 5,
  });
  h.store.archive(s.id);
  await h.drain.onArchived(s.id);
  expect(h.forgeRec.removed).toEqual([{ number: 5, label: ACTIVE_LABEL }]);
});

test("out-of-band clean merge: closes the issue and drops the now-moot claim (so a reopen isn't skipped)", async () => {
  const advances: Promise<void>[] = [];
  const h = makeHarness({
    maxAuto: 1,
    issues: [],
    onArchived: (hh, id) => advances.push(hh.drain.onArchived(id)),
  });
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
  await h.drain.onGit(s.id, { ...openGreen(7), state: "merged" });
  await Promise.all(advances);
  expect(h.forgeRec.closedIssues).toEqual([7]); // merged → closed
  expect(h.forgeRec.removed).toEqual([{ number: 7, label: ACTIVE_LABEL }]); // claim cleaned up
});

test("merge with a FAILED close retains the claim — a still-open merged issue can't be re-spawned", async () => {
  const advances: Promise<void>[] = [];
  const h = makeHarness({
    maxAuto: 1,
    issues: [],
    closeIssueImpl: async () => {
      throw new Error("close boom");
    },
    onArchived: (hh, id) => advances.push(hh.drain.onArchived(id)),
  });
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
  await h.drain.onGit(s.id, { ...openGreen(7), state: "merged" });
  await Promise.all(advances);
  expect(h.forgeRec.removed).toHaveLength(0); // claim kept: close failed, issue still open
});

test("merge on a forge WITHOUT closeIssue retains the claim — the issue stays open", async () => {
  const advances: Promise<void>[] = [];
  const h = makeHarness({
    maxAuto: 1,
    issues: [],
    omitCloseIssue: true, // forge omits the optional closeIssue method
    onArchived: (hh, id) => advances.push(hh.drain.onArchived(id)),
  });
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
  await h.drain.onGit(s.id, { ...openGreen(7), state: "merged" });
  await Promise.all(advances);
  expect(h.forgeRec.closedIssues).toHaveLength(0); // never closed (no method)
  expect(h.forgeRec.removed).toHaveLength(0); // claim kept: issue is still open
});

test("archiving a manually-linked (non-auto) session releases its claim", async () => {
  // A human linking an issue at task creation stamps the claim (via the create
  // route), so archiving that manual session must ALSO release it.
  const h = makeHarness({ maxAuto: 1, issues: [] });
  const s = h.store.create({
    name: "manual",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "feature/x",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: false,
    issueNumber: 5,
  });
  h.store.archive(s.id);
  await h.drain.onArchived(s.id);
  expect(h.forgeRec.removed).toEqual([{ number: 5, label: ACTIVE_LABEL }]);
});

test("archiving a non-auto session WITHOUT an issue never touches labels", async () => {
  const h = makeHarness({ maxAuto: 1, issues: [] });
  const s = h.store.create({
    name: "manual",
    prompt: "p",
    repoPath: REPO,
    baseBranch: "main",
    branch: "feature/x",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: false,
    issueNumber: null,
  });
  h.store.archive(s.id);
  await h.drain.onArchived(s.id);
  expect(h.forgeRec.removed).toHaveLength(0);
});

// ── drain epic mode ──────────────────────────────────────────────────────────────

describe("drain epic mode", () => {
  const PARENT = 327;
  const CHILD = 320;

  function epicHarness(
    epicStatus: "running" | "paused" = "running",
    epicMode: "auto" | "attended" = "auto",
    opts: {
      leitrechner?: ConstructorParameters<typeof DrainService>[0]["leitrechner"];
      usagePct?: number;
      usageCeilingPct?: number;
      agentProvider?: AgentProvider;
      model?: string | null;
      effort?: string | null;
      ignoreUsageCeiling?: boolean;
      detectBackend?: () => "bwrap" | null;
      detectEgressBackend?: () => "slirp4netns" | null;
    } = {},
  ) {
    const subIssues: SubIssueRef[] = [
      {
        number: CHILD,
        title: "EFI",
        url: "u320",
        body: "Notion spec 320",
        closed: false,
        labels: [],
      },
    ];
    const parentIssue: Issue = {
      number: PARENT,
      title: "Epic parent",
      body: "epic body",
      url: `https://x/${PARENT}`,
      labels: [],
      createdAt: 0,
      assignees: [],
    };
    const h = makeHarness({
      leitrechner: opts.leitrechner,
      usagePct: opts.usagePct,
      usageCeilingPct: opts.usageCeilingPct,
      detectBackend: opts.detectBackend,
      detectEgressBackend: opts.detectEgressBackend,
      // listIssues returns [] — epic native mode must NOT rely on it
      listIssuesImpl: async () => [],
      getIssueImpl: async (n) => (n === PARENT ? parentIssue : null),
      listSubIssuesImpl: async (n) => (n === PARENT ? subIssues : []),
      listBlockedByImpl: async () => [],
    });
    h.store.setEpicRun({
      repoPath: REPO,
      parentIssueNumber: PARENT,
      mode: epicMode,
      status: epicStatus,
      agentProvider: opts.agentProvider,
      model: opts.model,
      effort: opts.effort,
      ignoreUsageCeiling: opts.ignoreUsageCeiling,
    });
    return h;
  }

  test("non-leitrechner still spawns explicitly started epic children", async () => {
    const h = epicHarness("running", "auto", {
      leitrechner: { refresh: async () => OTHER_LEITRECHNER, status: () => OTHER_LEITRECHNER },
    });
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(1);
    expect(h.creates[0]!.issueRef?.number).toBe(CHILD);
  });

  test("running auto epic spawns the dependency-free root once, carries body, and does NOT depend on listIssues", async () => {
    const h = epicHarness("running", "auto");
    await h.drain.pump(REPO);
    // listIssues should NOT have been called (native sub-issues used instead)
    expect(h.forgeRec.listIssuesCalls).toBe(0);
    // Exactly one session created
    expect(h.creates).toHaveLength(1);
    const created = h.creates[0]!;
    expect(created.auto).toBe(true);
    expect(created.issueRef?.number).toBe(CHILD);
    expect(created.issueRef?.body).toBe("Notion spec 320");
  });

  test("running Codex epic spawns despite Claude usage ceiling", async () => {
    const h = epicHarness("running", "auto", {
      usagePct: 100,
      usageCeilingPct: 80,
      agentProvider: "codex",
      model: "gpt-5.5",
      effort: "high",
    });
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(1);
    expect(h.creates[0]!.agentProvider).toBe("codex");
    expect(h.creates[0]!.model).toBe("gpt-5.5");
    expect(h.creates[0]!.effort).toBe("high");
    const last = h.statuses.at(-1)!;
    expect(last.paused).toBe(false);
    expect(last.reason).not.toBe("usage");
  });

  test("running Claude epic holds at the usage ceiling and reports it", async () => {
    const h = epicHarness("running", "auto", { usagePct: 92, usageCeilingPct: 80 });
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
    const last = h.statuses.at(-1)!;
    expect(last).toMatchObject({
      paused: true,
      reason: "usage",
      detail: "92",
      epicParent: PARENT,
      usageCeilingPct: 80,
      usageCeilingIgnored: false,
    });
  });

  // #3452: a refused spawn is a named hold on the epic's status, not a silent "starts shortly".
  test("running Codex epic on an autonomous repo with both backends holds: sandbox_provider_unconfined", async () => {
    const h = epicHarness("running", "auto", {
      agentProvider: "codex",
      detectBackend: () => "bwrap",
      detectEgressBackend: () => "slirp4netns",
    });
    h.store.setRepoConfig(REPO, { ...h.store.getRepoConfig(REPO), sandboxProfile: "autonomous" });
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
    expect(h.forgeRec.added).toHaveLength(0); // checked before the claim — no label churn
    expect(h.statuses.at(-1)).toMatchObject({
      paused: true,
      reason: "sandbox_provider_unconfined",
      detail: "codex",
      epicParent: PARENT,
    });
  });

  test("running epic on a standard repo holds: sandbox_interactive", async () => {
    const h = epicHarness("running", "auto", {
      agentProvider: "claude",
      detectBackend: () => "bwrap",
      detectEgressBackend: () => "slirp4netns",
    });
    h.store.setRepoConfig(REPO, { ...h.store.getRepoConfig(REPO), sandboxProfile: "standard" });
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
    expect(h.statuses.at(-1)).toMatchObject({
      paused: true,
      reason: "sandbox_interactive",
      detail: "standard",
      epicParent: PARENT,
    });
  });

  test("running Claude epic with the ceiling lifted spawns over it", async () => {
    const h = epicHarness("running", "auto", {
      usagePct: 92,
      usageCeilingPct: 80,
      ignoreUsageCeiling: true,
    });
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(1);
    expect(h.creates[0]!.issueRef?.number).toBe(CHILD);
    const last = h.statuses.at(-1)!;
    expect(last.paused).toBe(false);
    expect(last.reason).not.toBe("usage");
    expect(last).toMatchObject({
      epicParent: PARENT,
      usageCeilingPct: 80,
      usageCeilingIgnored: true,
    });
  });

  test("#3441: a running epic's own CLI beats the repo's; without one the repo's applies", async () => {
    const own = epicHarness("running", "auto", { agentProvider: "claude" });
    own.store.setRepoConfig(REPO, { ...own.store.getRepoConfig(REPO), agentProvider: "codex" });
    await own.drain.pump(REPO);
    expect(own.creates[0]!.agentProvider).toBe("claude");

    const inherit = epicHarness("running", "auto");
    inherit.store.setRepoConfig(REPO, {
      ...inherit.store.getRepoConfig(REPO),
      agentProvider: "codex",
    });
    await inherit.drain.pump(REPO);
    expect(inherit.creates[0]!.agentProvider).toBe("codex");
    expect(inherit.drain.autoBlockers(REPO, {}).agentProvider).toBe("codex");
    expect(inherit.drain.autoBlockers(REPO, { agentProvider: "claude" }).agentProvider).toBe(
      "claude",
    );
  });

  test("running epic inheriting global Codex default spawns despite Claude usage ceiling", async () => {
    const saved = config.defaultAgentProvider;
    const savedClaudeModel = config.defaultModel;
    const savedCodexModel = config.defaultCodexModel;
    config.defaultAgentProvider = "codex";
    config.defaultModel = "sonnet";
    config.defaultCodexModel = "gpt-5.4";
    try {
      const h = epicHarness("running", "auto", {
        usagePct: 100,
        usageCeilingPct: 80,
      });
      await h.drain.pump(REPO);
      expect(h.creates).toHaveLength(1);
      expect(h.creates[0]!.agentProvider).toBe("codex");
      expect(h.creates[0]!.model).toBe("gpt-5.4");
      const last = h.statuses.at(-1)!;
      expect(last.paused).toBe(false);
      expect(last.reason).not.toBe("usage");
    } finally {
      config.defaultAgentProvider = saved;
      config.defaultModel = savedClaudeModel;
      config.defaultCodexModel = savedCodexModel;
    }
  });

  test("paused epic spawns nothing", async () => {
    const h = epicHarness("paused", "auto");
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
  });

  test("attended epic holds until approveEpicNext", async () => {
    const h = epicHarness("running", "attended");
    // First pump: attended mode → no spawn yet
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
    // Approve next spawn
    h.drain.approveEpicNext(REPO);
    // Second pump: now approved → should spawn
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(1);
    expect(h.creates[0]!.issueRef?.number).toBe(CHILD);
  });

  test("running epic sets DrainStatus.epicParent; non-epic repo has epicParent null", async () => {
    const h = epicHarness("running", "auto");
    await h.drain.pump(REPO);
    const last = h.statuses.at(-1)!;
    expect(last.epicParent).toBe(PARENT);

    // Non-epic repo: make a fresh harness without any epic set
    const h2 = makeHarness({ issues: [] });
    await h2.drain.pump(REPO);
    const last2 = h2.statuses.at(-1)!;
    expect(last2.epicParent).toBeNull();
  });

  /** Seed a non-archived auto session in REPO (optionally an epic child). */
  function seedAuto(
    h: Harness,
    issueNumber: number,
    over: { epicParent?: number | null; baseBranch?: string } = {},
  ): Session {
    return h.store.create({
      name: "auto",
      prompt: "p",
      repoPath: REPO,
      baseBranch: over.baseBranch ?? "main",
      branch: `shepherd/auto-${issueNumber}`,
      worktreePath: "/wt",
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "t",
      auto: true,
      issueNumber,
      epicParent: over.epicParent ?? null,
    });
  }

  test("configured priorityLabels drive queue and explain next even with full slots", async () => {
    const h = makeHarness({
      maxAuto: 1,
      issues: [issue(134), issue(177), issue(181, { labels: ["shepherd:auto", "ci-gate-rot"] })],
    });
    h.store.setRepoConfig(REPO, {
      ...h.store.getRepoConfig(REPO),
      priorityLabels: ["ci-gate-rot"],
    });
    seedAuto(h, 99);
    expect((await h.drain.queue(REPO)).map((i) => i.number)).toEqual([181, 134, 177]);
    const [status] = await h.drain.snapshot();
    expect(status!.runSummary!.next).toEqual([181, 134, 177]);
    expect(status!.runSummary!.nextPriority).toEqual([{ number: 181, labels: ["ci-gate-rot"] }]);
    expect(status!.runSummary!.slots).toMatchObject({ used: 1, max: 1 });
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
    expect(h.statuses.at(-1)!.runSummary!.nextPriority).toEqual([
      { number: 181, labels: ["ci-gate-rot"] },
    ]);
  });

  test("runSummary: B supersedes A while A's child still runs → A winds down and holds the slot", async () => {
    const A = 111;
    const KID = 112;
    const h = epicHarness("running", "auto");
    const s = seedAuto(h, KID, { epicParent: A });
    const [status] = await h.drain.snapshot();
    const rs = status!.runSummary!;
    expect(rs.leadingEpic).toBe(PARENT);
    expect(rs.windingDown).toEqual([{ epic: A, inFlight: [KID] }]);
    expect(rs.slots.holders[0]).toEqual({
      sessionId: s.id,
      desig: s.desig,
      issueNumber: KID,
      epicParent: A,
    });
    expect(rs.slots.used).toBe(status!.inFlight);
    expect(rs.next).toEqual([CHILD]);
  });

  test("runSummary: a paused epic still names its next child, without changing queued or spawning", async () => {
    const h = epicHarness("paused", "auto");
    const [status] = await h.drain.snapshot();
    expect(status!.runSummary!.leadingEpic).toBe(PARENT);
    expect(status!.runSummary!.next).toEqual([CHILD]);
    expect(status!.queued).toBe(0);
    await h.drain.pump(REPO);
    expect(h.creates).toHaveLength(0);
  });

  test("runSummary: a repo without an epic has leadingEpic null and slots mirror inFlight/max", async () => {
    const h = makeHarness({ issues: [issue(1)], maxAuto: 3 });
    seedAuto(h, 9);
    const [status] = await h.drain.snapshot();
    const rs = status!.runSummary!;
    expect(rs.leadingEpic).toBeNull();
    expect(rs.windingDown).toEqual([]);
    expect(rs.slots.used).toBe(status!.inFlight);
    expect(rs.slots.max).toBe(status!.max);
    expect(rs.next).toEqual([1]);
    expect(rs.after).toEqual([]);
  });

  test("runSummary: a legacy unstamped epic child reads its epic from the epic/<#> base branch", async () => {
    const h = epicHarness("running", "auto");
    seedAuto(h, 78, { baseBranch: "epic/77-legacy" });
    const [status] = await h.drain.snapshot();
    expect(status!.runSummary!.slots.holders[0]!.epicParent).toBe(77);
    expect(status!.runSummary!.windingDown).toEqual([{ epic: 77, inFlight: [78] }]);
  });

  test("snapshot lists a drain-off, epic-less repo only while an epic child still runs there", async () => {
    const h = makeHarness({ autoDrainEnabled: false });
    expect(await h.drain.snapshot()).toEqual([]);
    seedAuto(h, 5, { epicParent: 4 });
    const snap = await h.drain.snapshot();
    expect(snap).toHaveLength(1);
    expect(snap[0]!.enabled).toBe(false);
    expect(snap[0]!.runSummary!.leadingEpic).toBeNull();
    expect(snap[0]!.runSummary!.windingDown).toEqual([{ epic: 4, inFlight: [5] }]);
    expect(h.forgeRec.listIssuesCalls).toBe(0);
    // a non-epic auto session alone does not surface the repo
    const h2 = makeHarness({ autoDrainEnabled: false });
    seedAuto(h2, 6);
    expect(await h2.drain.snapshot()).toEqual([]);
  });

  test("tick refreshes an unpumped repo's run picture while an epic child winds down, then once more", async () => {
    const h = makeHarness({ autoDrainEnabled: false });
    const kid = seedAuto(h, 5, { epicParent: 4 });
    await h.drain.tick();
    expect(h.statuses).toHaveLength(1);
    expect(h.statuses[0]!.runSummary!.windingDown).toEqual([{ epic: 4, inFlight: [5] }]);
    h.store.archive(kid.id);
    await h.drain.tick();
    expect(h.statuses).toHaveLength(2);
    expect(h.statuses[1]!.runSummary).toMatchObject({ leadingEpic: null, windingDown: [] });
    await h.drain.tick(); // nothing live any more → no further status
    expect(h.statuses).toHaveLength(2);
    expect(h.forgeRec.listIssuesCalls).toBe(0);
  });

  test("tick sends a final run picture once the leading epic is ended", async () => {
    const h = makeHarness({ autoDrainEnabled: false });
    const run = { repoPath: REPO, parentIssueNumber: 4, mode: "auto" as const };
    h.store.setEpicRun({ ...run, status: "running" });
    await h.drain.tick();
    expect(h.statuses.at(-1)!.runSummary!.leadingEpic).toBe(4);
    h.store.setEpicRun({ ...run, status: "idle" });
    const before = h.statuses.length;
    await h.drain.tick();
    expect(h.statuses).toHaveLength(before + 1);
    expect(h.statuses.at(-1)!.runSummary).toMatchObject({ leadingEpic: null, windingDown: [] });
    await h.drain.tick();
    expect(h.statuses).toHaveLength(before + 1);
  });

  test("tick refreshes a paused leader's repo while a superseded epic's child winds down", async () => {
    // A (#3) was superseded by B (#4), then B was paused: with the drain off nothing pumps the repo.
    const h = makeHarness({ autoDrainEnabled: false });
    h.store.setEpicRun({ repoPath: REPO, parentIssueNumber: 4, mode: "auto", status: "paused" });
    const kid = seedAuto(h, 5, { epicParent: 3 });
    await h.drain.tick();
    expect(h.statuses).toHaveLength(1);
    expect(h.statuses[0]!.runSummary).toMatchObject({
      leadingEpic: 4,
      windingDown: [{ epic: 3, inFlight: [5] }],
    });
    h.store.archive(kid.id);
    await h.drain.tick();
    expect(h.statuses).toHaveLength(2);
    expect(h.statuses[1]!.runSummary).toMatchObject({ leadingEpic: 4, windingDown: [] });
    await h.drain.tick(); // a paused leader alone does not change → no further status
    expect(h.statuses).toHaveLength(2);
  });

  test("tick leaves a paused leader with no epic child in flight to its last picture", async () => {
    const h = makeHarness({ autoDrainEnabled: false });
    const run = { repoPath: REPO, parentIssueNumber: 4, mode: "auto" as const };
    h.store.setEpicRun({ ...run, status: "running" });
    await h.drain.tick();
    const before = h.statuses.length;
    expect(h.statuses.at(-1)!.runSummary!.leadingEpic).toBe(4);
    h.store.setEpicRun({ ...run, status: "paused" });
    await h.drain.tick();
    expect(h.statuses).toHaveLength(before);
  });

  test("emitEpic removes a closed archived review once while its historical PR and claim persist", async () => {
    const url = "https://github.com/o/r/pull/254";
    const value: OpenPrSnapshot = {
      prs: [
        {
          number: 254,
          url,
          title: "PR",
          author: "me",
          kind: "regular",
          createdAt: 0,
          isDraft: false,
          checks: "none",
          mergeable: null,
          jobs: [],
        },
      ],
      statuses: new Map(),
      capped: false,
    };
    let warm = false;
    const h = makeHarness({
      getIssueImpl: async () => issue(PARENT),
      listSubIssuesImpl: async () => [
        { ...issue(CHILD, { labels: [ACTIVE_LABEL] }), closed: false },
      ],
      openPrSnapshot: {
        peekCurrent: () => (warm ? { at: Date.now(), value } : null),
        get: async () => {
          warm = true;
          return value;
        },
      },
    });
    h.store.setEpicRun({
      repoPath: REPO,
      parentIssueNumber: PARENT,
      mode: "auto",
      status: "running",
    });
    const s = seedAuto(h, CHILD, { epicParent: PARENT });
    h.store.upsertDeliveryFact({
      sessionId: s.id,
      repoPath: REPO,
      desig: s.desig,
      issueNumber: CHILD,
      createdAt: s.createdAt,
      prNumber: 254,
      now: Date.now(),
    });
    h.store.archive(s.id, "drain");
    const stable = { claimed: true, state: "in-review", retiredPrNumber: 254, sessionId: null };
    await h.drain.pump(REPO);
    expect(h.epics).toHaveLength(1);
    expect(h.epics[0]!.children[0]).toMatchObject({
      ...stable,
      archivedReview: { number: 254, url },
    });
    value.prs = [];
    await h.drain.pump(REPO);
    expect(h.epics).toHaveLength(2);
    expect(h.epics[1]!.children[0]).toMatchObject(stable);
    expect(h.epics[1]!.children[0]!.archivedReview).toBeUndefined();
    await h.drain.pump(REPO);
    expect(h.epics).toHaveLength(2);
  });

  test("emitEpic fires once per change, not once per pump iteration", async () => {
    const h = epicHarness("running", "auto");
    await h.drain.pump(REPO);
    // The pump loops up to 100 times but emitEpic must not fire once per iteration.
    // A single pump that reaches a steady hold should call emitEpic ≤ 2 times.
    expect(h.epics.length).toBeGreaterThan(0);
    expect(h.epics.length).toBeLessThanOrEqual(2);
  });

  test("idle epic_run row does NOT suppress label-drain: autoDrainEnabled+idle row → label candidates used, enabled true", async () => {
    const h = makeHarness({
      autoDrainEnabled: true,
      issues: [issue(1)],
    });
    // Seed an idle epic_run row — must not override label-drain
    h.store.setEpicRun({
      repoPath: REPO,
      parentIssueNumber: PARENT,
      mode: "auto",
      status: "idle",
    });
    await h.drain.pump(REPO);
    // Label-drain must have run: listIssues was called and session was created for #1
    expect(h.forgeRec.listIssuesCalls).toBeGreaterThan(0);
    expect(h.creates).toHaveLength(1);
    expect(h.creates[0]!.issueRef?.number).toBe(1);
    const last = h.statuses.at(-1)!;
    expect(last.enabled).toBe(true);
    expect(last.epicParent).toBeNull();
  });

  test("running epic with all-merged children auto-transitions to idle after pump", async () => {
    const subIssues: SubIssueRef[] = [
      {
        number: CHILD,
        title: "EFI",
        url: "u320",
        body: "Notion spec 320",
        closed: true, // already merged
        labels: [],
      },
    ];
    const parentIssue: Issue = {
      number: PARENT,
      title: "Epic parent",
      body: "epic body",
      url: `https://x/${PARENT}`,
      labels: [],
      createdAt: 0,
      assignees: [],
    };
    const h = makeHarness({
      listIssuesImpl: async () => [],
      getIssueImpl: async (n) => (n === PARENT ? parentIssue : null),
      listSubIssuesImpl: async (n) => (n === PARENT ? subIssues : []),
      listBlockedByImpl: async () => [],
    });
    h.store.setEpicRun({
      repoPath: REPO,
      parentIssueNumber: PARENT,
      mode: "auto",
      status: "running",
    });
    await h.drain.pump(REPO);
    // All children merged → auto-complete: status must be idle now
    expect(h.store.getEpicRun(REPO)?.status).toBe("idle");
    // A final epic:update reflecting the completed state must have been emitted
    expect(h.epics.length).toBeGreaterThan(0);
    expect(h.epics.at(-1)!.run.status).toBe("idle");
  });

  // #2624: epics queued behind the leader.
  function queueHarness(leaderClosed: boolean) {
    const NEXT = 500;
    const parentOf = (n: number): Issue => ({
      number: n,
      title: `Epic ${n}`,
      body: "epic body",
      url: `https://x/${n}`,
      labels: [],
      createdAt: 0,
      assignees: [],
    });
    const sub = (n: number, closed: boolean): SubIssueRef => ({
      number: n,
      title: `child ${n}`,
      url: `u${n}`,
      body: "spec",
      closed,
      labels: [],
    });
    const h = makeHarness({
      listIssuesImpl: async () => [],
      getIssueImpl: async (n) => (n === PARENT || n === NEXT ? parentOf(n) : null),
      listSubIssuesImpl: async (n) =>
        n === PARENT ? [sub(CHILD, leaderClosed)] : n === NEXT ? [sub(NEXT + 1, false)] : [],
      listBlockedByImpl: async () => [],
    });
    h.store.setEpicRun({
      repoPath: REPO,
      parentIssueNumber: PARENT,
      mode: "auto",
      status: "running",
    });
    return { h, NEXT };
  }

  test("queue: the leader completing starts the queue head with its stored settings", async () => {
    const { h, NEXT } = queueHarness(true);
    h.store.enqueueEpic({
      repoPath: REPO,
      parentIssueNumber: NEXT,
      mode: "attended",
      agentProvider: "claude",
      model: "opus",
      effort: "high",
    });
    h.store.enqueueEpic({ repoPath: REPO, parentIssueNumber: 600, mode: "auto" });
    await h.drain.pump(REPO);
    expect(h.store.getEpicRun(REPO)).toEqual({
      repoPath: REPO,
      parentIssueNumber: NEXT,
      mode: "attended",
      status: "running",
      agentProvider: "claude",
      model: "opus",
      effort: "high",
      ignoreUsageCeiling: false,
      landing: "integration",
    });
    expect(h.store.listEpicQueue(REPO).map((e) => e.parentIssueNumber)).toEqual([600]);
    // The leader's completion is still recorded, and the status already names the new leader.
    expect(h.store.listEpicCompleted(REPO).map((r) => r.parentIssueNumber)).toEqual([PARENT]);
    const last = h.statuses.at(-1)!;
    expect(last.runSummary!.leadingEpic).toBe(NEXT);
    expect(last.runSummary!.queued).toEqual([600]);
    // Attended: the promoted epic waits for approval, it does not spawn on its own.
    expect(h.creates).toHaveLength(0);
  });

  test("queue: promoting an epic clears its stale completion", async () => {
    const { h, NEXT } = queueHarness(true);
    // NEXT completed (falsely) before, was dismissed, and got re-queued behind the leader.
    h.store.recordEpicCompleted({
      repoPath: REPO,
      parentIssueNumber: NEXT,
      parentTitle: `Epic ${NEXT}`,
      completedAt: 1,
      childrenJson: "[]",
    });
    h.store.setEpicLandingPr(REPO, NEXT, {
      state: "none",
      prNumber: null,
      prUrl: null,
      attempts: 0,
    });
    h.store.dismissEpicCompleted(REPO, NEXT);
    h.store.enqueueEpic({ repoPath: REPO, parentIssueNumber: NEXT, mode: "attended" });

    await h.drain.pump(REPO);

    expect(h.store.getEpicRun(REPO)?.parentIssueNumber).toBe(NEXT);
    expect(h.store.hasEpicCompleted(REPO, NEXT)).toBe(false);
    expect(h.completedCleared).toEqual([{ repoPath: REPO, parentIssueNumber: NEXT }]);
  });

  test("queue: an empty queue leaves the completed leader idle", async () => {
    const { h } = queueHarness(true);
    await h.drain.pump(REPO);
    expect(h.store.getEpicRun(REPO)?.status).toBe("idle");
    expect(h.store.getEpicRun(REPO)?.parentIssueNumber).toBe(PARENT);
  });

  test("queue: a leader that is still working does not promote; runSummary lists the queue in order", async () => {
    const { h, NEXT } = queueHarness(false);
    h.store.enqueueEpic({ repoPath: REPO, parentIssueNumber: 600, mode: "auto" });
    h.store.enqueueEpic({ repoPath: REPO, parentIssueNumber: NEXT, mode: "auto" });
    const [status] = await h.drain.snapshot();
    expect(status!.runSummary!.queued).toEqual([600, NEXT]);
    await h.drain.pump(REPO);
    expect(h.store.getEpicRun(REPO)?.parentIssueNumber).toBe(PARENT);
    expect(h.store.listEpicQueue(REPO)).toHaveLength(2);
  });

  test("queue: promoteQueuedEpic starts the head with its stored settings, without the old approval (#2973)", async () => {
    const { h, NEXT } = queueHarness(false);
    h.drain.approveEpicNext(REPO);
    h.store.setEpicRun({ repoPath: REPO, parentIssueNumber: PARENT, mode: "auto", status: "idle" });
    h.store.enqueueEpic({
      repoPath: REPO,
      parentIssueNumber: NEXT,
      mode: "attended",
      agentProvider: "claude",
      model: "opus",
      effort: "high",
    });
    expect(h.drain.promoteQueuedEpic(REPO)?.parentIssueNumber).toBe(NEXT);
    expect(h.store.getEpicRun(REPO)).toEqual({
      repoPath: REPO,
      parentIssueNumber: NEXT,
      mode: "attended",
      status: "running",
      agentProvider: "claude",
      model: "opus",
      effort: "high",
      ignoreUsageCeiling: false,
      landing: "integration",
    });
    expect(h.store.listEpicQueue(REPO)).toEqual([]);
    await h.drain.pump(REPO);
    // Attended and the stopped leader's approval dropped: nothing spawns on its own.
    expect(h.creates).toHaveLength(0);
    expect(h.drain.promoteQueuedEpic(REPO)).toBeNull();
  });

  test("queue: the pump does not promote behind a manually ended leader (the stop route does)", async () => {
    const { h, NEXT } = queueHarness(true);
    h.store.setEpicRun({ repoPath: REPO, parentIssueNumber: PARENT, mode: "auto", status: "idle" });
    h.store.enqueueEpic({ repoPath: REPO, parentIssueNumber: NEXT, mode: "auto" });
    await h.drain.pump(REPO);
    expect(h.store.getEpicRun(REPO)).toMatchObject({ parentIssueNumber: PARENT, status: "idle" });
    expect(h.store.listEpicQueue(REPO).map((e) => e.parentIssueNumber)).toEqual([NEXT]);
  });

  test("auto-complete with autoDrain OFF emits drain:status with epicParent=null (banner clears without reload)", async () => {
    // Bug: when the epic auto-completes and autoDrainEnabled is false, the pump
    // guard prevents any further pump, so the stale epicParent from the pre-transition
    // state was never corrected in the emitted drain:status.
    const subIssues: SubIssueRef[] = [
      {
        number: CHILD,
        title: "EFI",
        url: "u320",
        body: "Notion spec 320",
        closed: true, // already merged → triggers auto-complete
        labels: [],
      },
    ];
    const parentIssue: Issue = {
      number: PARENT,
      title: "Epic parent",
      body: "epic body",
      url: `https://x/${PARENT}`,
      labels: [],
      createdAt: 0,
      assignees: [],
    };
    const h = makeHarness({
      autoDrainEnabled: false, // label-drain OFF — no follow-up pump will fire
      listIssuesImpl: async () => [],
      getIssueImpl: async (n) => (n === PARENT ? parentIssue : null),
      listSubIssuesImpl: async (n) => (n === PARENT ? subIssues : []),
      listBlockedByImpl: async () => [],
    });
    h.store.setEpicRun({
      repoPath: REPO,
      parentIssueNumber: PARENT,
      mode: "auto",
      status: "running",
    });
    await h.drain.pump(REPO);
    // Stored run must be idle (existing behavior)
    expect(h.store.getEpicRun(REPO)?.status).toBe("idle");
    // The LAST emitted drain:status must carry epicParent=null (corrected emit)
    const lastStatus = h.statuses.at(-1)!;
    expect(lastStatus.epicParent).toBeNull();
  });

  test("snapshot() and queue() do NOT emit epic:update; pump() does", async () => {
    const h = epicHarness("running", "auto");
    const epicsBefore = h.epics.length;
    // snapshot and queue are read-only: must not emit
    await h.drain.snapshot();
    await h.drain.queue(REPO);
    expect(h.epics.length).toBe(epicsBefore);
    // pump does emit
    await h.drain.pump(REPO);
    expect(h.epics.length).toBeGreaterThan(epicsBefore);
  });

  // #2618: a child of a SUPERSEDED epic A (the repo's one epic_run row now names B) integrates
  // under A — its own epic — never under whichever epic currently leads.
  describe("child of a superseded epic retires under its own epic", () => {
    const OLD_EPIC = 300;
    const OLD_CHILD = 301;
    const OLD_BRANCH = "epic/300-old-epic";
    const OLD_PR = 310;

    function seedOldEpicChild(
      h: ReturnType<typeof epicHarness>,
      epicParent: number | null,
    ): Session {
      h.store.getOrInitEpicIntegrationBranch(REPO, OLD_EPIC, OLD_BRANCH);
      const s = h.store.create({
        name: "auto",
        prompt: "p",
        repoPath: REPO,
        baseBranch: OLD_BRANCH,
        branch: `shepherd/auto-${OLD_CHILD}`,
        worktreePath: "/wt",
        isolated: true,
        herdrSession: "default",
        herdrAgentId: "t",
        auto: true,
        issueNumber: OLD_CHILD,
        epicParent,
      });
      h.prCache[s.id] = openGreen(OLD_PR);
      h.setReview(s.id, "commented", `sha-${OLD_PR}`);
      return s;
    }

    function expectIntegratedUnderOldEpic(h: ReturnType<typeof epicHarness>, s: Session): void {
      expect(h.forgeRec.merges).toEqual([
        { prNumber: OLD_PR, method: "squash", deleteBranch: true },
      ]);
      expect(
        h.store.listEpicIntegratedDetails(REPO, OLD_EPIC).find((d) => d.childNumber === OLD_CHILD)
          ?.mergedBase,
      ).toBe(OLD_BRANCH);
      expect([...h.store.listEpicIntegrated(REPO, PARENT)]).not.toContain(OLD_CHILD);
      expect(h.forgeRec.links).toHaveLength(0); // epic path never issue-links
      expect(h.store.get(s.id)?.status).toBe("archived");
    }

    test("leading epic running: recorded under the child's own epic, not the leading one", async () => {
      const h = epicHarness("running", "auto");
      const s = seedOldEpicChild(h, OLD_EPIC);
      await h.drain.pump(REPO);
      expectIntegratedUnderOldEpic(h, s);
    });

    test("leading epic idle (label drain on): still squash-merged + recorded under its own epic", async () => {
      const h = epicHarness("running", "auto");
      h.store.setEpicRun({
        repoPath: REPO,
        parentIssueNumber: PARENT,
        mode: "auto",
        status: "idle",
      });
      const s = seedOldEpicChild(h, OLD_EPIC);
      await h.drain.pump(REPO);
      expectIntegratedUnderOldEpic(h, s);
    });

    test("legacy unstamped row: the epic/<n>-… base branch names its epic", async () => {
      const h = epicHarness("running", "auto");
      const s = seedOldEpicChild(h, null);
      await h.drain.pump(REPO);
      expectIntegratedUnderOldEpic(h, s);
    });
  });
});

// ── #790: per-issue spawn-failure cooldown ────────────────────────────────────

test("#790: spawn-failure cooldown: failed issue is skipped until window expires", async () => {
  // Mutable clock injected as `now` dep so we control time deterministically.
  let clock = 1_000_000;

  const store = new SessionStore(":memory:");
  store.setRepoConfig(REPO, {
    criticEnabled: false,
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

  const candidateIssue = issue(42);
  const forgeRec: ForgeRec = {
    merges: [],
    links: [],
    listIssuesCalls: 0,
    closedIssues: [],
    added: [],
    removed: [],
    getIssueCalls: [],
  };
  // Count ACTIVE_LABEL claim calls only (addIssueLabel with ACTIVE_LABEL).
  let claimCount = 0;
  const forge = fakeForge([candidateIssue], forgeRec, {
    addIssueLabel: async (n, label) => {
      if (label === ACTIVE_LABEL) claimCount++;
    },
  });

  const drain = new DrainService({
    store,
    service: {
      create: async () => {
        throw new Error("isolation failed");
      },
      archive: async (id: string): Promise<number> => {
        store.archive(id);
        return 1;
      },
    },
    resolveForge: () => forge,
    prCache: { snapshot: () => ({}) },
    usage: { limits: (): UsageLimitsType => NO_USAGE },
    repos: () => [REPO],
    emitStatus: () => {},
    emitArchived: () => {},
    dropPrCache: () => {},
    now: () => clock,
    // Zero TTL so the issues list is never served from cache between pumps.
    issuesTtlMs: 0,
    rebaseCap: 5,
  });

  // Step 3: first pump — one claim attempt, create throws, cooldown recorded.
  await drain.pump(REPO);
  expect(claimCount).toBe(1);

  // Step 4: second pump, clock unchanged — still within cooldown window, skipped.
  await drain.pump(REPO);
  expect(claimCount).toBe(1);

  // Step 5: advance clock past the 5-minute cooldown, pump again — re-attempted.
  clock += 5 * 60_000 + 1;
  await drain.pump(REPO);
  expect(claimCount).toBe(2);
});

test("Codex capacity: drain waits before claiming an issue and resumes once", async () => {
  let free = false;
  const h = makeHarness({ issues: [issue(1)], capacity: async () => free });
  await h.drain.tick();
  expect(h.creates).toHaveLength(0);
  expect(h.forgeRec.added).toHaveLength(0);
  free = true;
  await h.drain.tick();
  expect(h.creates).toHaveLength(1);
});

test("a failed listIssues is cached for the TTL and warned once, not re-fetched per read (#2656)", async () => {
  // A rate-limited forge used to be re-listed on every read of every pump (the TTL cache held
  // successes only) — ~1 `gh` call every 3s per repo measured live, each with a stack trace.
  const h = makeHarness({
    issues: [issue(1)],
    listIssuesImpl: async () => {
      throw new Error("API rate limit exceeded");
    },
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await h.drain.pump(REPO);
    await h.drain.pump(REPO);
    expect(h.forgeRec.listIssuesCalls).toBe(1);
    expect(h.creates).toHaveLength(0); // a failed list still spawns nothing
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("listIssues failed"))).toHaveLength(
      1,
    );
  } finally {
    warn.mockRestore();
  }
});

describe("claim diagnostics and explicit resolution", () => {
  test("active without session/PR replaces empty and stays cached after disabling", async () => {
    for (const enabled of [true, false]) {
      const h = makeHarness({
        autoDrainEnabled: true,
        issues: [issue(133, { labels: [ACTIVE_LABEL, "shepherd:auto"] })],
        claimReferences: [],
      });
      await h.drain.snapshot();
      if (!enabled)
        h.store.setRepoConfig(REPO, { ...h.store.getRepoConfig(REPO), autoDrainEnabled: false });
      const [status] = await h.drain.snapshot();
      expect(status!.claimDiagnostics).toMatchObject([
        { number: 133, ownership: "unknown", evidence: "complete" },
      ]);
      expect(status!.reason).toBe(enabled ? "orphaned_claims" : "disabled");
    }
  });
  test("an open PR excludes a claim, failed evidence is unknown", async () => {
    for (const refs of [[{ number: 212, url: "pr", state: "open" as const }], null]) {
      const h = makeHarness({
        issues: [issue(133, { labels: [ACTIVE_LABEL] })],
        claimReferences: refs,
      });
      const [status] = await h.drain.snapshot();
      expect(status!.claimDiagnostics).toEqual(
        refs === null ? [expect.objectContaining({ evidence: "unknown" })] : [],
      );
      expect(status!.reason).not.toBe("orphaned_claims");
    }
  });
  test("explicit release survives restart and bypasses only the released archived attempts", async () => {
    const i = issue(133, { labels: [ACTIVE_LABEL, "shepherd:auto"] });
    const h = makeHarness({ issues: [i], claimReferences: [] });
    const old = h.store.create({
      name: "old",
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "t",
      baseBranch: "main",
      repoPath: REPO,
      prompt: "old",
      branch: "old",
      worktreePath: "/old",
      issueNumber: 133,
    });
    h.store.archive(old.id);
    expect(await h.drain.resolveClaim(REPO, 133, "release")).toEqual({ ok: true });
    expect(h.forgeRec.removed).toContainEqual({ number: 133, label: ACTIVE_LABEL });
    i.labels = ["shepherd:auto"];
    expect((await h.drain.queue(REPO)).map((x) => x.number)).toEqual([133]);
    const next = h.store.create({
      name: "next",
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "t",
      baseBranch: "main",
      repoPath: REPO,
      prompt: "next",
      branch: "next",
      worktreePath: "/next",
      issueNumber: 133,
    });
    h.store.archive(next.id);
    expect(await h.drain.queue(REPO)).toEqual([]);
  });
  test("fresh session and open PR prevent mutation, even after a diagnosis", async () => {
    const h = makeHarness({
      issues: [issue(133, { labels: [ACTIVE_LABEL] })],
      claimReferences: [],
    });
    await h.drain.snapshot();
    h.store.create({
      name: "manual",
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "t",
      baseBranch: "main",
      repoPath: REPO,
      prompt: "manual",
      branch: "live",
      worktreePath: "/live",
      issueNumber: 133,
    });
    expect(await h.drain.resolveClaim(REPO, 133, "release")).toEqual({
      ok: false,
      error: "changed",
    });
    expect(h.forgeRec.removed).toEqual([]);
  });
});

test("integrated children of an unlanded epic are held, not orphaned claims (#3808)", async () => {
  let refReads = 0;
  const h = makeHarness({
    issues: [issue(487, { labels: [ACTIVE_LABEL] }), issue(133, { labels: [ACTIVE_LABEL] })],
    get claimReferences() {
      refReads++;
      return [];
    },
  });
  h.store.recordEpicIntegrated(REPO, 522, 487);
  const [status] = await h.drain.snapshot();
  expect(status!.claimDiagnostics!.map((c) => c.number)).toEqual([133]);
  expect(refReads).toBe(1); // the held child's PR references are never read
  expect(await h.drain.resolveClaim(REPO, 487, "release")).toEqual({
    ok: false,
    error: "changed",
  });
  expect(h.forgeRec.removed).toEqual([]);
  h.store.recordEpicCompleted({
    repoPath: REPO,
    parentIssueNumber: 522,
    parentTitle: "epic",
    completedAt: 1,
    childrenJson: "[]",
  });
  h.store.setEpicLandingPr(REPO, 522, { state: "merged", prNumber: 9, prUrl: "pr", attempts: 0 });
  expect(await h.drain.resolveClaim(REPO, 487, "release")).toEqual({ ok: true });
});

test("only held epic children yield no orphaned-claims status (#3808)", async () => {
  const h = makeHarness({ issues: [issue(487, { labels: [ACTIVE_LABEL] })], claimReferences: [] });
  h.store.recordEpicIntegrated(REPO, 522, 487);
  const [status] = await h.drain.snapshot();
  expect(status!.claimDiagnostics).toEqual([]);
  expect(status!.reason).not.toBe("orphaned_claims");
});

test("a landed epic's still-claimed child is listed again from the cached read (#3808)", async () => {
  const h = makeHarness({ issues: [issue(487, { labels: [ACTIVE_LABEL] })], claimReferences: [] });
  h.store.recordEpicCompleted({
    repoPath: REPO,
    parentIssueNumber: 522,
    parentTitle: "epic",
    completedAt: 1,
    childrenJson: "[]",
  });
  h.store.setEpicLandingPr(REPO, 522, { state: "none", prNumber: null, prUrl: null, attempts: 0 });
  h.store.recordEpicIntegrated(REPO, 522, 487);
  expect((await h.drain.snapshot())[0]!.claimDiagnostics!.map((c) => c.number)).toEqual([487]);
  h.store.setEpicLandingPr(REPO, 522, { state: "open", prNumber: 9, prUrl: "pr", attempts: 0 });
  expect((await h.drain.snapshot())[0]!.claimDiagnostics).toEqual([]); // cached, still filtered
});

test("claim resolution rechecks PRs and requires merge evidence to close", async () => {
  const refs: import("../src/forge/types").IssuePullRequestReference[] = [];
  const h = makeHarness({
    issues: [issue(133, { labels: [ACTIVE_LABEL] })],
    claimReferences: refs,
  });
  await h.drain.snapshot();
  expect(await h.drain.resolveClaim(REPO, 133, "close")).toEqual({ ok: false, error: "changed" });
  refs.push({ number: 212, url: "https://github.com/o/r/pull/212", state: "open" });
  expect(await h.drain.resolveClaim(REPO, 133, "release")).toEqual({ ok: false, error: "changed" });
  expect(h.forgeRec.removed).toEqual([]);
  refs[0]!.state = "merged";
  expect(await h.drain.resolveClaim(REPO, 133, "close")).toEqual({ ok: true });
  expect(h.forgeRec.closedIssues).toEqual([133]);
});

test("claim resolution refuses unknown evidence and surfaces mutation failures", async () => {
  const h = makeHarness({
    issues: [issue(133, { labels: [ACTIVE_LABEL] })],
    claimReferences: null,
  });
  expect(await h.drain.resolveClaim(REPO, 133, "release")).toEqual({
    ok: false,
    error: "unverified",
  });
  expect(h.forgeRec.removed).toEqual([]);
  const failed = makeHarness({
    issues: [issue(133, { labels: [ACTIVE_LABEL] })],
    claimReferences: [{ number: 212, url: "merged", state: "merged" }],
    closeIssueImpl: async () => {
      throw Error("offline");
    },
  });
  expect(await failed.drain.resolveClaim(REPO, 133, "close")).toEqual({
    ok: false,
    error: "failed",
  });
});

test("cached claim evidence never reports a newly live manual session", async () => {
  const h = makeHarness({ issues: [issue(133, { labels: [ACTIVE_LABEL] })], claimReferences: [] });
  expect((await h.drain.snapshot())[0]!.claimDiagnostics).toHaveLength(1);
  h.store.create({
    name: "manual",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    baseBranch: "main",
    repoPath: REPO,
    prompt: "manual",
    branch: "live",
    worktreePath: "/live",
    issueNumber: 133,
  });
  expect((await h.drain.snapshot())[0]!.claimDiagnostics).toEqual([]);
});

test("claim discovery failure preserves unknown rows and a visible failure flag", async () => {
  let now = 0;
  let fail = false;
  const h = makeHarness({
    now: () => now,
    claimReferences: [],
    claimListing: async () => {
      if (fail) throw Error("offline");
      return [issue(133, { labels: [ACTIVE_LABEL] })];
    },
  });
  expect((await h.drain.snapshot())[0]!.claimDiagnostics).toHaveLength(1);
  fail = true;
  now = 300_001;
  const [status] = await h.drain.snapshot();
  expect(status!.claimDiagnosticsFailed).toBe(true);
  expect(status!.claimDiagnostics).toMatchObject([{ number: 133, evidence: "unknown" }]);
  expect(status!.reason).toBe("claim_check_failed");
});

test("claim scans coalesce while pending even after the result TTL", async () => {
  let now = 0;
  let calls = 0;
  let finish!: (issues: Issue[]) => void;
  const pending = new Promise<Issue[]>((resolve) => {
    finish = resolve;
  });
  let start!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const h = makeHarness({
    now: () => now,
    claimReferences: [],
    claimListing: () => {
      calls++;
      start();
      return pending;
    },
  });
  const first = h.drain.snapshot();
  await started;
  now = 300_001;
  const second = h.drain.snapshot();
  finish([]);
  await Promise.all([first, second]);
  expect(calls).toBe(1);
});

test("enabled drain reports unknown evidence without PR capability", async () => {
  const h = makeHarness({
    autoDrainEnabled: true,
    claimListing: async () => [issue(133, { labels: [ACTIVE_LABEL] })],
  });
  expect((await h.drain.snapshot())[0]!.claimDiagnostics).toMatchObject([
    { number: 133, evidence: "unknown" },
  ]);
});

test("release retries cannot exempt later archived attempts or unclaimed issues", async () => {
  const i = issue(133, { labels: ["shepherd:auto"] });
  const h = makeHarness({ issues: [i], claimReferences: [] });
  expect(await h.drain.resolveClaim(REPO, 133, "release")).toEqual({ ok: false, error: "changed" });
  i.labels.push(ACTIVE_LABEL);
  expect(await h.drain.resolveClaim(REPO, 133, "release")).toEqual({ ok: true });
  i.labels = ["shepherd:auto"];
  const later = h.store.create({
    name: "later",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    baseBranch: "main",
    repoPath: REPO,
    prompt: "later",
    branch: "later",
    worktreePath: "/later",
    issueNumber: 133,
  });
  h.store.archive(later.id);
  expect(await h.drain.resolveClaim(REPO, 133, "release")).toEqual({ ok: true });
  expect(await h.drain.queue(REPO)).toEqual([]);
});

test("failed claim discovery remains visible after disabling Drain", async () => {
  const h = makeHarness({
    autoDrainEnabled: true,
    claimReferences: [],
    claimListing: async () => {
      throw Error("offline");
    },
  });
  await h.drain.snapshot();
  h.store.setRepoConfig(REPO, { ...h.store.getRepoConfig(REPO), autoDrainEnabled: false });
  const [status] = await h.drain.snapshot();
  expect(status).toMatchObject({
    enabled: false,
    claimDiagnosticsFailed: true,
    claimDiagnostics: [],
  });
});

test("disabled unmanaged repos do not scan claims or emit status on ticks and snapshots", async () => {
  let calls = 0;
  const h = makeHarness({
    autoDrainEnabled: false,
    claimReferences: [],
    claimListing: async () => {
      calls++;
      return [];
    },
  });
  for (let i = 0; i < 3; i++) {
    await h.drain.tick();
    expect(await h.drain.snapshot()).toEqual([]);
  }
  expect(calls).toBe(0);
  expect(h.forgeRec.listIssuesCalls).toBe(0);
  expect(h.statuses).toEqual([]);
});

test("claim scans use a five minute cache including failures across ticks and snapshots", async () => {
  for (const fail of [false, true]) {
    let now = 0;
    let calls = 0;
    const h = makeHarness({
      now: () => now,
      claimReferences: [],
      claimListing: async () => {
        calls++;
        if (fail) throw Error("offline");
        return [];
      },
    });
    await h.drain.snapshot();
    for (now = 30_000; now < 300_000; now += 30_000) {
      await h.drain.tick();
      await h.drain.snapshot();
    }
    expect(calls).toBe(1);
    await h.drain.snapshot();
    expect(calls).toBe(2);
  }
});

test("a running epic keeps its empty hold despite unrelated claims or a failed claim check", async () => {
  for (const fail of [false, true]) {
    const h = makeHarness({
      claimReferences: [],
      claimListing: async () => {
        if (fail) throw Error("offline");
        return [issue(133, { labels: [ACTIVE_LABEL] })];
      },
      getIssueImpl: async (n) =>
        n === 4 ? issue(4, { body: "Epic with no eligible children" }) : null,
    });
    h.store.setEpicRun({ repoPath: REPO, parentIssueNumber: 4, mode: "auto", status: "running" });
    const [status] = await h.drain.snapshot();
    expect(status!.epicParent).toBe(4);
    expect(status!.reason).toBe("empty");
    expect(status!.claimDiagnosticsFailed).toBe(fail);
    expect(status!.claimDiagnostics).toHaveLength(fail ? 0 : 1);
  }
});

test("drain broadcasts only changed full status, including the all-clear", async () => {
  const h = makeHarness({ issues: [], autoDrainEnabled: true });
  await h.drain.pump(REPO);
  expect(h.statuses).toHaveLength(1);
  await h.drain.pump(REPO);
  expect(h.statuses).toHaveLength(1);
  h.store.setRepoConfig(REPO, { ...h.store.getRepoConfig(REPO), maxAuto: 4 });
  await h.drain.pump(REPO);
  expect(h.statuses).toHaveLength(2);
  expect(h.statuses.at(-1)?.max).toBe(4);
  await h.drain.pump("/other");
  expect(h.statuses.at(-1)?.repoPath).toBe("/other");
  h.store.setRepoConfig(REPO, { ...h.store.getRepoConfig(REPO), autoDrainEnabled: false });
  await h.drain.pump(REPO);
  expect(h.statuses.at(-1)?.enabled).toBe(false);
  const n = h.statuses.length;
  await h.drain.pump(REPO);
  expect(h.statuses).toHaveLength(n);
});

// ── #3452: sandbox / CLI / host refusals are drain holds, not just a log line ───────────────────

describe("#3452: a refused spawn reports its hold on drain:status", () => {
  function sandboxHarness(
    profile: "standard" | "autonomous",
    backend: "bwrap" | null,
    egress: "slirp4netns" | null,
  ): Harness {
    const h = makeHarness({
      issues: [issue(1)],
      detectBackend: () => backend,
      detectEgressBackend: () => egress,
    });
    h.store.setRepoConfig(REPO, { ...h.store.getRepoConfig(REPO), sandboxProfile: profile });
    return h;
  }

  /** Run `fn` with the global default CLI set to `provider` (label drain spawns with it). */
  async function withProvider(provider: "claude" | "codex", fn: () => Promise<void>) {
    const saved = config.defaultAgentProvider;
    config.defaultAgentProvider = provider;
    try {
      await fn();
    } finally {
      config.defaultAgentProvider = saved;
    }
  }

  const CASES = [
    { profile: "standard", backend: "bwrap", egress: "slirp4netns", reason: "sandbox_interactive" },
    { profile: "autonomous", backend: null, egress: null, reason: "sandbox_backend_unavailable" },
    { profile: "autonomous", backend: "bwrap", egress: null, reason: "sandbox_egress_unavailable" },
  ] as const;

  for (const c of CASES) {
    test(`label drain, ${c.profile} (backend ${c.backend}, egress ${c.egress}) → paused ${c.reason}`, async () => {
      await withProvider("claude", async () => {
        const h = sandboxHarness(c.profile, c.backend, c.egress);
        await h.drain.pump(REPO);
        expect(h.creates).toHaveLength(0);
        expect(h.forgeRec.added).toHaveLength(0); // checked before the claim — no label churn
        expect(h.statuses.at(-1)).toMatchObject({
          paused: true,
          reason: c.reason,
          detail: c.profile,
          epicParent: null,
        });
        // The read-only snapshot names the same hold.
        expect((await h.drain.snapshot())[0]).toMatchObject({ paused: true, reason: c.reason });
      });
    });
  }

  test("label drain with a Codex default on standard names the CLI, not the profile", async () => {
    await withProvider("codex", async () => {
      const h = sandboxHarness("standard", "bwrap", "slirp4netns");
      await h.drain.pump(REPO);
      expect(h.creates).toHaveLength(0);
      expect(h.statuses.at(-1)).toMatchObject({
        paused: true,
        reason: "sandbox_provider_unconfined",
        detail: "codex",
      });
    });
  });

  test("autonomous with both backends + Claude spawns as before — no hold", async () => {
    await withProvider("claude", async () => {
      const h = sandboxHarness("autonomous", "bwrap", "slirp4netns");
      await h.drain.pump(REPO);
      expect(h.creates).toHaveLength(1);
      expect(h.statuses.every((s) => !s.reason?.startsWith("sandbox_"))).toBe(true);
    });
  });
});

// ── #3453: the spawn gate as a model — causes and fixes for any epic ───────────────────────────

describe("#3453: DrainService.autoBlockers", () => {
  function blockersHarness(
    profile: "inherit" | "trusted" | "standard" | "autonomous",
    opts: { backend?: "bwrap" | null; egress?: "slirp4netns" | null; origin?: string | null } = {},
  ) {
    const probes = { backend: 0, egress: 0, origin: 0 };
    const h = makeHarness({
      detectBackend: () => {
        probes.backend++;
        return opts.backend === undefined ? "bwrap" : opts.backend;
      },
      detectEgressBackend: () => {
        probes.egress++;
        return opts.egress === undefined ? "slirp4netns" : opts.egress;
      },
      originUrl: () => {
        probes.origin++;
        return opts.origin === undefined ? "https://github.com/o/r.git" : opts.origin;
      },
    });
    h.store.setRepoConfig(REPO, { ...h.store.getRepoConfig(REPO), sandboxProfile: profile });
    return { h, probes };
  }

  async function withDefaults(
    provider: "claude" | "codex",
    profile: "trusted" | "standard" | "autonomous" | null,
    fn: () => void | Promise<void>,
  ) {
    const saved = [config.defaultAgentProvider, config.sandboxDefaultProfileOverride] as const;
    config.defaultAgentProvider = provider;
    config.sandboxDefaultProfileOverride = profile;
    try {
      await fn();
    } finally {
      [config.defaultAgentProvider, config.sandboxDefaultProfileOverride] = saved;
    }
  }

  test("an inherit repo resolves through the default profile; the CLI falls back to the global default", async () => {
    await withDefaults("codex", null, () => {
      const { h } = blockersHarness("inherit");
      const r = h.drain.autoBlockers(REPO, { agentProvider: null });
      expect(r.causes.map((c) => [c.code, c.scope, c.detail])).toEqual([
        ["sandbox_interactive", "repo", "standard"],
        ["sandbox_provider_unconfined", "epic", "codex"],
      ]);
      expect(r.agentProvider).toBe("codex");
      expect(r.preselect).toBe("autonomous_claude");
    });
  });

  test("the epic's own CLI wins over the global default", async () => {
    await withDefaults("codex", null, () => {
      const { h } = blockersHarness("standard");
      const r = h.drain.autoBlockers(REPO, { agentProvider: "claude" });
      expect(r.causes.map((c) => c.code)).toEqual(["sandbox_interactive"]);
      expect(r.preselect).toBe("autonomous");
    });
  });

  test("a trusted repo reports nothing and runs neither probe nor the git read", async () => {
    await withDefaults("claude", null, () => {
      const { h, probes } = blockersHarness("trusted", { backend: null, egress: null });
      expect(h.drain.autoBlockers(REPO, { agentProvider: "codex" })).toEqual({
        agentProvider: "codex",
        causes: [],
        options: [],
        preselect: null,
      });
      expect(probes).toEqual({ backend: 0, egress: 0, origin: 0 });
    });
  });

  test("host probes and the origin remote feed the checks", async () => {
    await withDefaults("claude", null, () => {
      const { h } = blockersHarness("standard", {
        backend: null,
        origin: "git@github.com:o/r.git",
      });
      const r = h.drain.autoBlockers(REPO, { agentProvider: null });
      expect(r.causes.map((c) => [c.code, c.scope])).toEqual([
        ["sandbox_interactive", "repo"],
        ["sandbox_backend_unavailable", "host"],
      ]);
      expect(r.options[0]).toMatchObject({
        id: "autonomous",
        enabled: false,
        why: "bwrap",
        checks: [
          { id: "cli", ok: true },
          { id: "bwrap", ok: false },
          { id: "egress", ok: true },
          { id: "remote_https", ok: false },
        ],
      });
      expect(r.preselect).toBe("trusted");
    });
  });
});

// ── #4025: orphaned claims blocking an epic, auto-release, pending-claim journal ──

describe("epic claim orphans (#4025)", () => {
  const PARENT = 244;
  const CHILD = 239;
  const OTHER = 500;

  // tick()'s pump + auto-release, without its landing passes (which shell out to git).
  async function step(h: Harness) {
    await h.drain.pump(REPO);
    await h.drain["autoReleaseEpicClaims"](REPO);
  }

  function orphanEpic(opts: { now?: () => number; autoRelease?: boolean; liveChild?: boolean }) {
    const childIssue = issue(CHILD, { labels: [ACTIVE_LABEL] });
    const parentIssue = issue(PARENT, { labels: [] });
    const orphans = opts.liveChild
      ? [childIssue, issue(OTHER, { labels: [ACTIVE_LABEL] })]
      : [childIssue];
    const h = makeHarness({
      autoDrainEnabled: false,
      now: opts.now,
      listIssuesImpl: async () => [],
      claimListing: async () => orphans,
      claimReferences: [],
      getIssueImpl: async (n) =>
        n === PARENT ? parentIssue : (orphans.find((i) => i.number === n) ?? null),
      listSubIssuesImpl: async (n) =>
        n === PARENT
          ? [
              {
                number: CHILD,
                title: "c",
                url: "u",
                body: "",
                closed: false,
                labels: [ACTIVE_LABEL],
              },
            ]
          : [],
      listBlockedByImpl: async () => [],
    });
    if (opts.autoRelease)
      h.store.setRepoConfig(REPO, { ...h.store.getRepoConfig(REPO), epicClaimAutoRelease: true });
    h.store.setEpicRun({
      repoPath: REPO,
      parentIssueNumber: PARENT,
      mode: "auto",
      status: "running",
    });
    if (opts.liveChild)
      h.store.create({
        name: "live",
        isolated: true,
        herdrSession: "default",
        herdrAgentId: "t",
        baseBranch: "main",
        repoPath: REPO,
        prompt: "p",
        branch: "live",
        worktreePath: "/live",
        issueNumber: CHILD,
        auto: true,
      });
    return h;
  }

  test("a running epic whose next child is held only by an orphaned claim reads as paused", async () => {
    const h = orphanEpic({});
    const [status] = await h.drain.snapshot();
    expect(status).toMatchObject({
      epicParent: PARENT,
      paused: true,
      reason: "epic_claim_orphaned",
      detail: String(CHILD),
    });
  });

  test("an orphan on an unrelated issue leaves the epic idle", async () => {
    const h = orphanEpic({ liveChild: true });
    const [status] = await h.drain.snapshot();
    expect(status!.claimDiagnostics!.map((c) => c.number)).toEqual([OTHER]);
    expect(status!.reason).not.toBe("epic_claim_orphaned");
    expect(status!.paused).toBe(false);
  });

  test("label mode keeps orphaned_claims informational (not paused)", async () => {
    const h = makeHarness({
      issues: [issue(133, { labels: [ACTIVE_LABEL, "shepherd:auto"] })],
      claimReferences: [],
    });
    const [status] = await h.drain.snapshot();
    expect(status).toMatchObject({ reason: "orphaned_claims", paused: false });
  });

  test("auto-release frees the claim only with the flag on, after the 30-minute grace", async () => {
    for (const autoRelease of [true, false]) {
      let clock = 1_000_000;
      const h = orphanEpic({ now: () => clock, autoRelease });
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await step(h);
        clock += EPIC_CLAIM_AUTO_RELEASE_MS - 1;
        await step(h);
        expect(h.forgeRec.removed).toEqual([]);
        clock += 1;
        await step(h);
        expect(h.forgeRec.removed).toEqual(
          autoRelease ? [{ number: CHILD, label: ACTIVE_LABEL }] : [],
        );
        if (autoRelease)
          expect(warn.mock.calls.map((c) => String(c[0]))).toContain(
            `[claim] release ${REPO}#${CHILD} via=auto-release desig=-`,
          );
      } finally {
        warn.mockRestore();
      }
    }
  });

  test("the grace restarts when the child stops being blocked", async () => {
    let clock = 1_000_000;
    const h = orphanEpic({ now: () => clock, autoRelease: true });
    await step(h);
    h.store.setEpicRun({
      repoPath: REPO,
      parentIssueNumber: PARENT,
      mode: "auto",
      status: "paused",
    });
    clock += EPIC_CLAIM_AUTO_RELEASE_MS;
    await step(h);
    h.store.setEpicRun({
      repoPath: REPO,
      parentIssueNumber: PARENT,
      mode: "auto",
      status: "running",
    });
    await step(h);
    expect(h.forgeRec.removed).toEqual([]);
  });
});

describe("pending-claim journal (#4025)", () => {
  const journal = (h: Harness) => h.store.getSetting(PENDING_CLAIMS_KEY);

  test("a claim a killed process stamped without a session is released next tick", async () => {
    const h = makeHarness({ autoDrainEnabled: false });
    h.store.setSetting(PENDING_CLAIMS_KEY, JSON.stringify([{ repoPath: REPO, number: 42, at: 1 }]));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await h.drain.tick();
      expect(h.forgeRec.removed).toEqual([{ number: 42, label: ACTIVE_LABEL }]);
      expect(warn.mock.calls.map((c) => String(c[0]))).toContain(
        `[claim] release ${REPO}#42 via=interrupted-spawn desig=-`,
      );
    } finally {
      warn.mockRestore();
    }
    expect(journal(h)).toBeNull();
  });

  test("a journaled claim a live session holds is kept", async () => {
    const h = makeHarness({ autoDrainEnabled: false });
    h.store.create({
      name: "live",
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "t",
      baseBranch: "main",
      repoPath: REPO,
      prompt: "p",
      branch: "live",
      worktreePath: "/live",
      issueNumber: 42,
    });
    h.store.setSetting(PENDING_CLAIMS_KEY, JSON.stringify([{ repoPath: REPO, number: 42, at: 1 }]));
    await h.drain.tick();
    expect(h.forgeRec.removed).toEqual([]);
    expect(journal(h)).toBeNull();
  });

  test("a failed release stays journaled for the next tick", async () => {
    const h = makeHarness({ autoDrainEnabled: false });
    h.drain["deps"].resolveForge(REPO)!.removeIssueLabel = async () => {
      throw new Error("boom");
    };
    const entry = [{ repoPath: REPO, number: 42, at: 1 }];
    h.store.setSetting(PENDING_CLAIMS_KEY, JSON.stringify(entry));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await h.drain.tick();
    } finally {
      warn.mockRestore();
    }
    expect(JSON.parse(journal(h)!)).toEqual(entry);
  });

  test("a spawn journals its claim from the stamp until the session exists, untouched by a tick", async () => {
    let atStamp: string | null = null;
    let duringCreate: string | null = null;
    const h: Harness = makeHarness({
      issues: [issue(1)],
      addIssueLabelImpl: async () => {
        atStamp = journal(h);
      },
      createImpl: async () => {
        await h.drain.tick(); // reconcile must leave the in-flight claim alone
        duringCreate = journal(h);
      },
    });
    await h.drain.pump(REPO);
    expect(JSON.parse(atStamp!)).toMatchObject([{ repoPath: REPO, number: 1 }]);
    expect(duringCreate).toBe(atStamp);
    expect(h.forgeRec.removed).toEqual([]);
    expect(h.creates).toHaveLength(1);
    expect(journal(h)).toBeNull();
  });

  test("a failed spawn releases the claim and clears its journal entry", async () => {
    const h = makeHarness({
      issues: [issue(1)],
      createImpl: async () => {
        throw new Error("create failed");
      },
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await h.drain.pump(REPO);
    } finally {
      warn.mockRestore();
    }
    expect(h.forgeRec.removed).toEqual([{ number: 1, label: ACTIVE_LABEL }]);
    expect(journal(h)).toBeNull();
  });
});

const OTHER_LEITRECHNER = {
  instanceId: "other",
  name: "Other",
  role: "remote",
  reachable: false,
  allowed: false,
  pauseReason: "leitrechner_unreachable",
} as const;
test("#4303: a failing rules fetch reaches the clients with the drain off, and its end does too", async () => {
  let failing: { failures: number; retryAt: number } | null = { failures: 3, retryAt: 1_000 };
  const h = makeHarness({ autoDrainEnabled: false, configFetchFailure: () => failing });
  expect((await h.drain.snapshot()).map((s) => s.configFetchFailing)).toEqual([failing]);
  await h.drain.tick();
  expect(h.statuses.at(-1)).toMatchObject({ repoPath: REPO, configFetchFailing: failing });
  failing = null;
  await h.drain.tick();
  expect(h.statuses.at(-1)?.configFetchFailing).toBeUndefined();
  const emitted = h.statuses.length;
  await h.drain.tick();
  expect(h.statuses).toHaveLength(emitted);
  expect(await h.drain.snapshot()).toEqual([]);
});

test("#4303: a config_refresh_failed hold carries the failing fetch alongside the pause", async () => {
  const failed = {
    instanceId: "self",
    name: "Self",
    role: "local",
    reachable: true,
    allowed: false,
    pauseReason: "config_refresh_failed",
  } as const;
  const failing = { failures: 4, retryAt: 2_000 };
  const h = makeHarness({
    issues: [issue(1)],
    leitrechner: { refresh: async () => failed, status: () => failed },
    configFetchFailure: () => failing,
  });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(0);
  expect(h.statuses.at(-1)).toMatchObject({
    paused: true,
    reason: "config_refresh_failed",
    configFetchFailing: failing,
  });
});

test("non-leitrechner never lists or claims label issues and exposes its pause", async () => {
  const h = makeHarness({
    issues: [issue(1)],
    leitrechner: { refresh: async () => OTHER_LEITRECHNER, status: () => OTHER_LEITRECHNER },
  });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(0);
  expect(h.forgeRec.listIssuesCalls).toBe(0);
  expect(h.forgeRec.added).toHaveLength(0);
  expect(h.statuses.at(-1)).toMatchObject({
    paused: true,
    reason: "leitrechner_unreachable",
    leitrechnerStatus: OTHER_LEITRECHNER,
  });
});

test("leitrechner changed during issue recheck prevents a claim and agent start", async () => {
  let allowed = true;
  const gate = () => ({
    ...OTHER_LEITRECHNER,
    allowed,
    pauseReason: allowed ? null : OTHER_LEITRECHNER.pauseReason,
  });
  const h = makeHarness({
    issues: [issue(1)],
    getIssueImpl: async () => {
      allowed = false;
      return issue(1);
    },
    leitrechner: { refresh: async () => gate(), status: gate },
  });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(0);
  expect(h.forgeRec.added).toHaveLength(0);
});

test("leitrechner switch while claiming releases the unstarted claim instead of creating an agent", async () => {
  let allowed = true;
  const status = () => ({
    ...OTHER_LEITRECHNER,
    allowed,
    pauseReason: allowed ? null : OTHER_LEITRECHNER.pauseReason,
  });
  const h = makeHarness({
    issues: [issue(1)],
    addIssueLabelImpl: async () => {
      allowed = false;
    },
    leitrechner: { refresh: async () => status(), status },
  });
  await h.drain.pump(REPO);
  expect(h.creates).toHaveLength(0);
  expect(h.forgeRec.removed).toContainEqual({ number: 1, label: ACTIVE_LABEL });
});

test("leitrechner switch during remote spawn planning releases claim without submitting", async () => {
  let allowed = true;
  let submits = 0;
  const status = () => ({
    ...OTHER_LEITRECHNER,
    allowed,
    pauseReason: allowed ? null : OTHER_LEITRECHNER.pauseReason,
  });
  const placement = {
    mode: "auto" as const,
    target: { instanceId: "worker", name: "Worker", platform: "macos" },
    requirements: ["xcode" as const],
    basis: "requirements" as const,
    preferred: null,
    by: { instanceId: "self", name: "Self" },
    decidedAt: 1,
  };
  const h = makeHarness({
    issues: [issue(1, { labels: ["shepherd:auto", "requires-macos"] })],
    addIssueLabelImpl: async () => {
      allowed = false;
    },
    leitrechner: { refresh: async () => status(), status },
    machines: {
      active: () => true,
      selfId: () => "self",
      decide: async () => ({ ok: true, placement }),
      work: () => new Map(),
      submit: async () => {
        submits++;
        return { kind: "refused", code: "remote_project_missing", reason: null };
      },
    },
  });
  await h.drain.pump(REPO);
  expect(submits).toBe(0);
  expect(h.forgeRec.added).toContainEqual({ number: 1, label: ACTIVE_LABEL });
  expect(h.forgeRec.removed).toContainEqual({ number: 1, label: ACTIVE_LABEL });
});

describe("standalone labeled issues alongside an epic (#4103)", () => {
  const PARENT = 400;
  const CHILD = 401;
  const QUEUED = 77;
  const SOLO = 50;

  function alongsideHarness(
    status: "running" | "paused",
    mode: "auto" | "attended",
    opts: { optIn?: boolean; maxAuto?: number; deadlocked?: boolean } = {},
  ) {
    const child = (number: number): SubIssueRef => ({
      number,
      title: `child ${number}`,
      url: `u${number}`,
      body: "child body",
      closed: false,
      labels: ["shepherd:auto"],
    });
    // deadlocked: a second child and a mutual block, so no epic child is startable.
    const subs = opts.deadlocked ? [child(CHILD), child(CHILD + 1)] : [child(CHILD)];
    const blockedBy = (n: number) =>
      !opts.deadlocked ? [] : n === CHILD ? [CHILD + 1] : n === CHILD + 1 ? [CHILD] : [];
    const parent = issue(PARENT, { title: "Epic parent" });
    const h = makeHarness({
      maxAuto: opts.maxAuto ?? 3,
      // Everything carries the auto label: only the standalone issue may spawn beside the epic.
      issues: [parent, issue(CHILD), issue(QUEUED), issue(SOLO)],
      getIssueImpl: async (n) => (n === PARENT ? parent : null),
      listSubIssuesImpl: async (n) => (n === PARENT ? subs : []),
      listBlockedByImpl: async (n) => blockedBy(n),
    });
    h.store.setRepoConfig(REPO, {
      ...h.store.getRepoConfig(REPO),
      labelDrainAlongsideEpics: opts.optIn ?? true,
    });
    h.store.setEpicRun({ repoPath: REPO, parentIssueNumber: PARENT, mode, status });
    h.store.enqueueEpic({ repoPath: REPO, parentIssueNumber: QUEUED, mode: "auto" });
    return h;
  }

  const spawned = (h: Harness) => h.creates.map((c) => c.issueRef?.number);

  test("opt-in off: the epic keeps precedence and no label listing is used for spawns", async () => {
    const h = alongsideHarness("running", "attended", { optIn: false });
    await h.drain.pump(REPO);
    expect(spawned(h)).toEqual([]);
    expect(h.statuses.at(-1)!.runSummary!.standaloneNext).toEqual([]);
  });

  test("epic child first, then the standalone issue with no epic stamp", async () => {
    const h = alongsideHarness("running", "auto");
    await h.drain.pump(REPO);
    expect(spawned(h)).toEqual([CHILD, SOLO]);
    expect(h.creates[1]!.baseBranch).toBe("main");
    expect(h.creates[1]!.epicParent ?? null).toBeNull();
    expect(h.creates[1]!.incrementalEpicParent ?? null).toBeNull();
  });

  test("epic held for approval: the standalone issue spawns and the approval stays unspent", async () => {
    const h = alongsideHarness("running", "attended");
    await h.drain.pump(REPO);
    expect(spawned(h)).toEqual([SOLO]);
    // Approved while the solo already runs: the next pump spends it on the epic child.
    h.drain.approveEpicNext(REPO);
    await h.drain.pump(REPO);
    expect(spawned(h)).toEqual([SOLO, CHILD]);
  });

  test("an approval given before a standalone spawn survives it", async () => {
    const h = alongsideHarness("running", "attended", { deadlocked: true });
    h.drain.approveEpicNext(REPO);
    await h.drain.pump(REPO);
    expect(spawned(h)).toEqual([SOLO]);
    const approved = (h.drain as unknown as { approvedNext: Set<string> }).approvedNext;
    expect(approved.has(REPO)).toBe(true);
  });

  test("paused epic: standalone issue spawns while the published status stays disabled", async () => {
    const h = alongsideHarness("paused", "auto");
    await h.drain.pump(REPO);
    expect(spawned(h)).toEqual([SOLO]);
    const [status] = await h.drain.snapshot();
    expect(status!.enabled).toBe(false);
    expect(status!.runSummary!.leadingEpic).toBe(PARENT);
    expect(status!.reason).toBe("disabled");
  });

  test("paused epic: an unstamped child's ready PR waits, a standalone one hands off", async () => {
    const h = alongsideHarness("paused", "auto", { maxAuto: 2 });
    const seed = (n: number) =>
      h.store.create({
        name: "auto",
        prompt: "p",
        repoPath: REPO,
        baseBranch: "main", // a forge without ensureBranch bases an epic child here, unstamped
        branch: `shepherd/auto-${n}`,
        worktreePath: "/wt",
        isolated: true,
        herdrSession: "default",
        herdrAgentId: "t",
        auto: true,
        issueNumber: n,
      });
    const kid = seed(CHILD);
    const solo = seed(SOLO);
    for (const [s, pr] of [
      [kid, 8],
      [solo, 9],
    ] as const) {
      h.prCache[s.id] = openGreen(pr);
      h.setReview(s.id, "commented", `sha-${pr}`);
    }
    await h.drain.pump(REPO);
    expect(h.store.get(solo.id)?.status).toBe("archived");
    expect(h.store.get(kid.id)?.status).not.toBe("archived");
  });

  test("cap reached: the standalone issue is listed as waiting in standaloneNext", async () => {
    const h = alongsideHarness("running", "auto", { maxAuto: 1 });
    await h.drain.pump(REPO);
    expect(spawned(h)).toEqual([CHILD]);
    const [status] = await h.drain.snapshot();
    expect(status!.runSummary!.standaloneNext).toEqual([SOLO]);
    expect(status!.runSummary!.slots).toMatchObject({ used: 1, max: 1 });
  });
});
