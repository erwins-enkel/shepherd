import { test, expect, beforeEach, afterEach } from "bun:test";
import { StandalonePrCriticService } from "../src/standalone-critic";
import type { RawVerdict } from "../src/critic-core";
import type { VerdictRead } from "../src/json-tolerant";
import { CRITIC_REVIEW_MARKER, EMPTY_BACKLOG_COUNTS } from "../src/forge/types";
import { graphRateLimit } from "../src/forge/rate-limit";
import { config } from "../src/config";
import { __setApiKeyConfigDirProvisionForTest } from "../src/spawn-auth";
import type { GitForge, PrReviewMeta, PullRequest } from "../src/forge/types";
import type { PrReview } from "../src/types";
import { CODEX_ROLE_OUTPUT_SCHEMAS } from "../src/codex-role-output-schema";
import { OpenPrSnapshotService } from "../src/open-pr-snapshot";
import { GithubReadCache } from "../src/github-read-cache";

beforeEach(() => {
  __setApiKeyConfigDirProvisionForTest(() => "/tmp/shepherd-test-apikey-config");
});

afterEach(() => {
  __setApiKeyConfigDirProvisionForTest(null);
  graphRateLimit.noteSuccess();
});

async function withAuth<T>(
  mode: typeof config.authMode,
  helper: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  const prevMode = config.authMode;
  const prevPath = config.authApiKeyHelperPath;
  config.authMode = mode;
  config.authApiKeyHelperPath = helper;
  try {
    return await fn();
  } finally {
    config.authMode = prevMode;
    config.authApiKeyHelperPath = prevPath;
  }
}

// ── fixtures ────────────────────────────────────────────────────────────────

function pr(over: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 7,
    title: "Add a feature",
    url: "u",
    author: "alice",
    kind: "regular",
    createdAt: 0,
    isDraft: false,
    mergeable: true,
    checks: "success",
    jobs: [],
    headSha: "abc123",
    headRefName: "feat/x",
    ...over,
  };
}

const OPEN_META: PrReviewMeta = {
  body: "does the thing",
  baseRefName: "main",
  isCrossRepository: false,
  state: "open",
};

interface Spies {
  posted: { n: number; event: string; body: string }[];
  comments: { n: number; body: string }[];
  started: { name: string; cwd: string; argv: string[]; env?: Record<string, string> }[];
  stopped: string[];
  removed: string[];
  created: { branch: string; sha: string; slug?: string; pullRef?: string }[];
  bumped: { repoPath: string; prNumber: number; headSha: string }[];
  puts: PrReview[];
  recordedSpawns: any[];
  completedSpawns: any[];
  logs: string[];
}

function makeForge(
  spies: Spies,
  opts: {
    prs?: PullRequest[];
    meta?: (n: number) => Promise<PrReviewMeta | null>;
    noComment?: boolean;
    noMeta?: boolean;
  } = {},
): GitForge {
  const forge: GitForge = {
    kind: "github",
    slug: "o/r",
    mergeMethod: "squash",
    deployWorkflow: null,
    listIssues: async () => [],
    listPullRequests: async () => opts.prs ?? [pr()],
    listBacklogCounts: async () => EMPTY_BACKLOG_COUNTS,
    prStatus: async () => ({ state: "open", checks: "success", deployConfigured: false }),
    openPr: async () => ({ state: "open", checks: "success", deployConfigured: false }),
    merge: async () => {},
    redeploy: async () => {},
    defaultBranch: async () => "main",
    postReview: async (n, o) => {
      spies.posted.push({ n, event: o.event, body: o.body });
      return { url: "ru" };
    },
  };
  if (!opts.noMeta) forge.prReviewMeta = opts.meta ?? (async () => OPEN_META);
  if (!opts.noComment)
    forge.comment = async (n, body) => {
      spies.comments.push({ n, body });
    };
  return forge;
}

function makeDeps(
  over: Partial<any> = {},
  opts: {
    repos?: string[];
    criticAllPrs?: boolean | ((r: string) => boolean);
    criticEnabled?: boolean;
    managed?: (r: string) => Set<string>;
    forge?: (r: string) => GitForge | null;
    priorReviews?: Record<string, PrReview>; // keyed `${repo}#${n}`
    concurrency?: number;
    // epic_completed rows surfaced by store.listEpicCompleted() (Stage B, #635). A row whose
    // landingState is "open" unions its repo into the swept set even with criticAllPrs OFF; a
    // "merged" row is no longer reviewable and drops out.
    epicCompleted?: {
      repoPath: string;
      landingPrNumber: number | null;
      landingState?: string;
      // JSON array of child issue numbers — its length feeds the #1761 landing prompt's "(N child
      // PRs)" count. Omitted / unparseable → childCount 0 → the count parenthetical is dropped.
      childrenJson?: string;
    }[];
    /** #2067: stamped epic-child identity per head branch, keyed `${repo}#${branch}`. Absent →
     *  every branch resolves to null, i.e. the predicate falls back to the PR's base-branch name. */
    epicParentByBranch?: Record<string, number>;
  } = {},
) {
  const spies: Spies = {
    posted: [],
    comments: [],
    started: [],
    stopped: [],
    removed: [],
    created: [],
    bumped: [],
    puts: [],
    recordedSpawns: [],
    completedSpawns: [],
    logs: [],
  };
  const reviews: Record<string, PrReview> = { ...(opts.priorReviews ?? {}) };
  const rk = (repoPath: string, n: number) => `${repoPath}#${n}`;
  const deps = {
    store: {
      getEpicIntegrationBranch: () => null,
      getRepoConfig: (r: string) => ({
        criticAllPrs:
          typeof opts.criticAllPrs === "function"
            ? opts.criticAllPrs(r)
            : (opts.criticAllPrs ?? true),
        criticEnabled: opts.criticEnabled ?? true,
      }),
      getPrReview: (repoPath: string, n: number) => reviews[rk(repoPath, n)] ?? null,
      putPrReview: (v: PrReview) => {
        spies.puts.push(v);
        reviews[rk(v.repoPath, v.prNumber)] = v;
      },
      bumpPrReviewHead: (repoPath: string, prNumber: number, headSha: string, now: number) => {
        spies.bumped.push({ repoPath, prNumber, headSha });
        const r = reviews[rk(repoPath, prNumber)];
        if (r) reviews[rk(repoPath, prNumber)] = { ...r, headSha, updatedAt: now };
      },
      recordReviewerSpawn: (r: any) => spies.recordedSpawns.push(r),
      completeReviewerSpawn: (id: string, u: any, at: number) =>
        spies.completedSpawns.push({ id, u, at }),
      // Minimal listEpicCompleted: returns the injected rows (filtered by repoPath when given),
      // shaped just enough for sweep()'s landingPrNumber != null filter + repoPath map.
      listEpicCompleted: (repoPath?: string) =>
        (opts.epicCompleted ?? []).filter((r) => repoPath === undefined || r.repoPath === repoPath),
      // #2067: the session-less critic's only route to the persisted epic-child fact. A PR with no
      // Shepherd session (the default here) resolves null → base-branch fallback, as before.
      getEpicParentByBranch: (repoPath: string, branch: string) =>
        opts.epicParentByBranch?.[`${repoPath}#${branch}`] ?? null,
    },
    herdr: new (class {
      readonly recorded = spies.stopped; // this-dependent: unbound call loses this.recorded
      async start(name: string, cwd: string, argv: string[], env?: Record<string, string>) {
        spies.started.push({ name, cwd, argv, env });
        return { terminalId: "rt" } as any;
      }
      async stop(t: string) {
        this.recorded.push(t); // this.recorded → throws TypeError if called unbound
      }
    })(),
    worktree: new (class {
      readonly recorded = spies.removed; // this-dependent: unbound call loses this.recorded
      createDetached = async (
        _repo: string,
        branch: string,
        sha: string,
        slug?: string,
        pullRef?: string,
      ) => {
        spies.created.push({ branch, sha, slug, pullRef });
        return { worktreePath: "/review-wt", branch: null, isolated: true };
      };
      remove(p: string) {
        this.recorded.push(p); // this.recorded → throws TypeError if called unbound
      }
      gitCommonDir = () => "/fake-git-common";
    })(),
    resolveForge: opts.forge ?? (() => makeForge(spies)),
    openPrSnapshot: new OpenPrSnapshotService(),
    repos: () => opts.repos ?? ["/r"],
    managedBranches: opts.managed ?? (() => new Set<string>()),
    concurrency: opts.concurrency,
    now: () => 1000,
    log: (msg: string) => spies.logs.push(msg),
    // no real git: keep base unknown so the scope backstop is skipped (findings pass through)
    computePatchId: async () => ({ patchId: "p1", baseSha: null, files: [] }),
    readUsage: async () => null,
    // default: backend null → wrapArgv passthrough = current (pre-sandbox) behavior, so existing
    // tests stay green without spawning the real bwrap probe. membraneEnv stub keeps host paths out.
    detectBackend: () => null,
    membraneEnv: () => ({
      claudeDir: "/fake/.claude",
      home: "/fake/home",
      nodeBinReal: "/fake/bin/node",
    }),
    ...over,
    // Adapt the legacy `() => RawVerdict | null` reader (default or `over.readVerdict`) into the
    // 3-way VerdictRead the service now consumes — placed AFTER `...over` so the wrap always wins.
    // (default: a request-changes verdict with one finding.)
    readVerdict: ((): ((wt: string) => VerdictRead<RawVerdict>) => {
      const legacy: () => RawVerdict | null =
        over.readVerdict ??
        (() => ({
          decision: "request-changes",
          summary: "1 issue",
          body: "## findings",
          findings: ["feat/x: a bug"],
        }));
      return () => {
        const v = legacy();
        return v == null ? { status: "absent" } : { status: "parsed", value: v, repaired: false };
      };
    })(),
  };
  return { deps, spies, reviews };
}

function cachedCritic(prs: PullRequest[] = [], opts: Parameters<typeof makeDeps>[1] = {}) {
  const state = { prs, now: 1000, snapshotCalls: 0, listCalls: 0 };
  const { deps, spies } = makeDeps({}, opts);
  const readCache = new GithubReadCache(
    {
      listGithubReadCache: () => [],
      putGithubReadCache: () => {},
      deleteGithubReadCache: () => {},
    },
    { now: () => state.now },
  );
  const fingerprint = (updatedAt = "initial") =>
    readCache.put("fingerprint", "o/r", null, {
      openIssues: 0,
      issuesUpdatedAt: "",
      openPrs: state.prs.length,
      prsUpdatedAt: updatedAt,
      ciState: "",
    });
  fingerprint();
  const openPrSnapshot = new OpenPrSnapshotService(() => state.now, 6, readCache);
  const forge = makeForge(spies);
  forge.listPullRequests = async () => {
    state.listCalls++;
    return state.prs;
  };
  forge.listOpenPrSnapshot = async () => {
    state.snapshotCalls++;
    return { prs: state.prs, statuses: new Map(), capped: false };
  };
  deps.resolveForge = () => forge;
  deps.openPrSnapshot = openPrSnapshot;
  deps.now = () => state.now;
  deps.computePatchId = async () => ({
    patchId: `patch-${spies.created.length}`,
    baseSha: null,
    files: [],
  });
  return { state, deps, spies, forge, openPrSnapshot, fingerprint };
}

test("#2854 unchanged fingerprints cause no listings in ten minutes of critic sweeps", async () => {
  const h = cachedCritic();
  await h.openPrSnapshot.get(h.forge); // warmed by another consumer
  let checkCalls = 0;
  h.forge.listCommitChecks = async () => {
    checkCalls++;
    return new Map();
  };
  const svc = new StandalonePrCriticService(h.deps as any);
  for (let i = 0; i < 10; i++) {
    h.state.now += 60_000;
    await svc.sweep();
  }
  expect(h.state.listCalls).toBe(0);
  expect(h.state.snapshotCalls).toBe(1);
  expect(checkCalls).toBe(0);
});

test("#2854 a new PR is reviewed in the sweep after its fingerprint changes", async () => {
  const h = cachedCritic();
  const svc = new StandalonePrCriticService(h.deps as any);
  await svc.sweep();
  h.state.prs = [pr()];
  h.fingerprint("new");
  await svc.sweep();
  expect(h.spies.started).toHaveLength(1);
  expect(h.state.snapshotCalls).toBe(2);
  expect(h.state.listCalls).toBe(0);
});

test("#2854 a pushed PR is reviewed again in the sweep after its fingerprint changes", async () => {
  const h = cachedCritic([pr()]);
  const svc = new StandalonePrCriticService(h.deps as any);
  await svc.sweep();
  await svc.tick();
  h.state.prs = [pr({ headSha: "new-head" })];
  h.fingerprint("push");
  await svc.sweep();
  expect(h.spies.started).toHaveLength(2);
  expect(h.spies.created[1]?.sha).toBe("new-head");
  expect(h.state.snapshotCalls).toBe(2);
  expect(h.state.listCalls).toBe(0);
});

test("#2854 CI completion is found through candidate heads without refreshing the snapshot", async () => {
  const h = cachedCritic(
    [
      pr({ headSha: "waiting", checks: "pending" }),
      pr({ number: 8, headSha: "draft", checks: "pending", isDraft: true }),
      pr({ number: 9, headSha: "bot", checks: "pending", kind: "dependabot" }),
      pr({ number: 10, headSha: "managed", headRefName: "managed", checks: "pending" }),
    ],
    { managed: () => new Set(["managed"]) },
  );
  const checked: string[][] = [];
  let checks: PullRequest["checks"] = "pending";
  h.forge.listCommitChecks = async (heads: string[]) => {
    checked.push(heads);
    return new Map([["waiting", checks]]);
  };
  const svc = new StandalonePrCriticService(h.deps as any);
  await svc.sweep();
  expect(h.spies.started).toHaveLength(0);
  checks = "success";
  await svc.sweep();
  expect(h.spies.started).toHaveLength(1);
  await svc.tick();
  await svc.sweep();
  expect(checked).toEqual([["waiting"], ["waiting"]]);
  expect(h.state.snapshotCalls).toBe(1);
  expect(h.state.listCalls).toBe(0);
  expect(h.state.prs[0]?.checks).toBe("pending"); // shared cache stays immutable
});

test("#2854 a push replaces the head watched for CI", async () => {
  const h = cachedCritic([pr({ headSha: "old", checks: "pending" })]);
  const checked: string[][] = [];
  const svc = new StandalonePrCriticService(h.deps as any);
  // First observation is pending; the push happens before its next CI probe.
  h.forge.listCommitChecks = async (heads: string[]) => {
    checked.push(heads);
    return new Map([
      ["old", "pending"],
      ["new", "pending"],
    ]);
  };
  await svc.sweep();
  h.state.prs = [pr({ headSha: "new", checks: "pending" })];
  h.fingerprint("push");
  await svc.sweep();
  expect(checked).toEqual([["old"], ["new"]]);
  expect(h.spies.started).toHaveLength(0);
});

test("#2854 cached green candidates wait if their live checks are running again", async () => {
  const h = cachedCritic([pr()]);
  let checks: PullRequest["checks"] = "pending";
  const checked: string[][] = [];
  h.forge.listCommitChecks = async (heads) => {
    checked.push(heads);
    return new Map([["abc123", checks]]);
  };
  const svc = new StandalonePrCriticService(h.deps as any);
  await svc.sweep();
  expect(h.spies.started).toHaveLength(0);
  checks = "success";
  await svc.sweep();
  expect(h.spies.started).toHaveLength(1);
  expect(checked).toEqual([["abc123"], ["abc123"]]);
  expect(h.state.snapshotCalls).toBe(1);
});

test("#2854 all candidate heads share one CI probe per repo", async () => {
  const h = cachedCritic([
    pr({ headSha: "a", checks: "pending" }),
    pr({ number: 8, headSha: "b", checks: "failure" }),
  ]);
  const checked: string[][] = [];
  h.forge.listCommitChecks = async (heads) => {
    checked.push(heads);
    return new Map([
      ["a", "success"],
      ["b", "success"],
    ]);
  };
  await new StandalonePrCriticService(h.deps as any).sweep();
  expect(h.spies.started).toHaveLength(2);
  expect(checked).toEqual([["a", "b"]]);
});

test("#2854 failed or incomplete CI probes wait and retry on the next sweep", async () => {
  for (const checks of ["pending", "success"] as const) {
    const h = cachedCritic([pr({ checks })]);
    let attempt = 0;
    h.forge.listCommitChecks = async () => {
      attempt++;
      if (attempt === 1) throw new Error("network down");
      if (attempt === 2) return new Map();
      return new Map([["abc123", "success"]]);
    };
    const svc = new StandalonePrCriticService(h.deps as any);
    await svc.sweep();
    await svc.sweep();
    expect(h.spies.started).toHaveLength(0);
    await svc.sweep();
    expect(h.spies.started).toHaveLength(1);
    expect(attempt).toBe(3);
    expect(h.state.snapshotCalls).toBe(1);
  }
});

test("#2854 reviewed heads produce neither CI probes nor listings for ten minutes", async () => {
  const h = cachedCritic([pr()]);
  const svc = new StandalonePrCriticService(h.deps as any);
  await svc.sweep();
  await svc.tick();
  let checkCalls = 0;
  h.forge.listCommitChecks = async () => {
    checkCalls++;
    return new Map();
  };
  for (let i = 0; i < 10; i++) {
    h.state.now += 60_000;
    await svc.sweep();
  }
  expect(h.state.snapshotCalls).toBe(1);
  expect(h.state.listCalls).toBe(0);
  expect(checkCalls).toBe(0);
});

test("#2854 criticAllPrs off with no landing PR skips the repo before listing", async () => {
  for (const epicCompleted of [
    [],
    [{ repoPath: "/r", landingPrNumber: null, landingState: "open" }],
  ]) {
    const h = cachedCritic([], { criticAllPrs: false, epicCompleted });
    await new StandalonePrCriticService(h.deps as any).sweep();
    expect(h.state.snapshotCalls).toBe(0);
    expect(h.state.listCalls).toBe(0);
  }
});

test("#2854 a failed cached snapshot does not fall back to another GitHub listing", async () => {
  const h = cachedCritic();
  (h.deps as any).openPrSnapshot = { get: async () => null };
  await new StandalonePrCriticService(h.deps as any).sweep();
  expect(h.state.listCalls).toBe(0);
  expect(h.spies.started).toHaveLength(0);
});

test("#2854 cached none checks still probe external CI on a repo without workflows", async () => {
  const h = cachedCritic([pr({ checks: "none" })]);
  let checks: PullRequest["checks"] = "pending";
  h.forge.listCommitChecks = async () => new Map([["abc123", checks]]);
  const svc = new StandalonePrCriticService(h.deps as any);
  await svc.sweep();
  expect(h.spies.started).toHaveLength(0);
  checks = "failure";
  await svc.sweep();
  expect(h.spies.started).toHaveLength(0);
  checks = "none"; // a genuinely check-free live head still clears the existing no-CI gate
  await svc.sweep();
  expect(h.spies.started).toHaveLength(1);
});

test("#2854 overlapping CI probes launch only one critic for the same PR", async () => {
  const h = cachedCritic([pr({ checks: "pending" })]);
  const bothStarted = Promise.withResolvers<void>();
  const result = Promise.withResolvers<Map<string, PullRequest["checks"]>>();
  let probes = 0;
  h.forge.listCommitChecks = async () => {
    if (++probes === 2) bothStarted.resolve();
    return result.promise;
  };
  const svc = new StandalonePrCriticService(h.deps as any);
  const sweeps = [svc.sweep(), svc.sweep()];
  await bothStarted.promise;
  result.resolve(new Map([["abc123", "success"]]));
  await Promise.all(sweeps);
  expect(h.spies.started).toHaveLength(1);
  expect(h.spies.created).toHaveLength(1);
});

test("#2854 a late CI probe does not re-review a head completed by another sweep", async () => {
  const h = cachedCritic([pr({ checks: "pending" })]);
  const firstStarted = Promise.withResolvers<void>();
  const firstResult = Promise.withResolvers<Map<string, PullRequest["checks"]>>();
  let probes = 0;
  h.forge.listCommitChecks = async () => {
    if (++probes === 1) {
      firstStarted.resolve();
      return firstResult.promise;
    }
    return new Map([["abc123", "success"]]);
  };
  const svc = new StandalonePrCriticService(h.deps as any);
  const first = svc.sweep();
  await firstStarted.promise;
  await svc.sweep();
  await svc.tick();
  firstResult.resolve(new Map([["abc123", "success"]]));
  await first;
  expect(h.spies.started).toHaveLength(1);
  expect(h.spies.created).toHaveLength(1);
});

// ── 1. filter ────────────────────────────────────────────────────────────────

test("reviews a fresh open green regular session-less PR", async () => {
  const { deps, spies } = makeDeps();
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started).toHaveLength(1);
  expect(spies.started[0]!.name).toBe("pr-critic /r#7");
  expect(spies.recordedSpawns).toHaveLength(1);
  expect(spies.recordedSpawns[0]!.taskSessionId).toBe("pr:/r#7");
  // The thinking-budget env channel was retired (issue #1419): the standalone PR critic's
  // reasoning now rides on --effort, so its --settings carries NO env key.
  const argv = spies.started[0]!.argv;
  const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]!);
  expect(settings.env).toBeUndefined();
});

test("Codex critic records its resolved provider and completes without Claude usage", async () => {
  const { deps, spies } = makeDeps({
    env: () => ({ provider: "codex", model: "gpt-5.6", effort: "high" }),
    readUsage: async () => null,
  });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  await svc.tick();

  expect(spies.recordedSpawns[0]).toMatchObject({
    reviewerProvider: "codex",
    model: "gpt-5.6",
    reviewerEffort: "high",
  });
  expect(spies.completedSpawns).toHaveLength(1);
  expect(spies.completedSpawns[0]!.u).toBeNull();
  expect(
    spies.started[0]!.argv.slice(spies.started[0]!.argv.indexOf("--output-schema"), -1),
  ).toEqual(["--output-schema", CODEX_ROLE_OUTPUT_SCHEMAS.critic]);
});

test("reviews a REST-enumerated green PR while GraphQL backoff is active", async () => {
  graphRateLimit.noteLimitError(60);
  let metaCalls = 0;
  const { deps, spies } = makeDeps(
    {},
    {
      forge: () =>
        makeForge(spies, {
          prs: [
            pr({
              number: 9,
              url: "https://github.com/o/r/pull/9",
              checks: "success",
              jobs: [],
              latestReview: undefined,
              headSha: "rest-sha",
              headRefName: "feat/rest",
            }),
          ],
          meta: async () => {
            metaCalls++;
            return {
              body: "REST body",
              baseRefName: "main",
              isCrossRepository: false,
              state: "open",
            };
          },
        }),
    },
  );
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started).toHaveLength(1);
  expect(spies.started[0]!.name).toBe("pr-critic /r#9");
  expect(metaCalls).toBe(1);
  expect(spies.created[0]).toMatchObject({ branch: "feat/rest", sha: "rest-sha" });
});

test("threads env.effort into the standalone critic argv (issue #1418)", async () => {
  const { deps, spies } = makeDeps({
    env: () => ({ provider: "claude" as const, model: null, effort: "high" }),
  });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  const argv = spies.started[0]!.argv;
  expect(argv).toContain("--effort");
  expect(argv[argv.indexOf("--effort") + 1]).toBe("high");
});

test("emits no --effort when env.effort is null/default (issue #1418)", async () => {
  const { deps, spies } = makeDeps({
    env: () => ({ provider: "claude" as const, model: null, effort: null }),
  });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started[0]!.argv).not.toContain("--effort");
});

test("skips draft / non-green / bot PRs", async () => {
  for (const bad of [
    pr({ number: 1, isDraft: true }),
    pr({ number: 2, checks: "pending" }),
    pr({ number: 3, checks: "failure" }),
    pr({ number: 4, kind: "dependabot" }),
    pr({ number: 5, kind: "release" }),
  ]) {
    const local = makeDeps({}, { forge: undefined });
    local.deps.resolveForge = () => makeForge(local.spies, { prs: [bad] });
    const svc = new StandalonePrCriticService(local.deps as any);
    await svc.sweep();
    expect(local.spies.started).toHaveLength(0);
  }
});

test("no-CI GitHub repo (zero workflows) reviews a checks:none PR", async () => {
  // repos() defaults to "/r" (no .github/workflows) ⇒ repoHasNoCiCached(github) → true.
  const local = makeDeps({}, { forge: undefined });
  local.deps.resolveForge = () =>
    makeForge(local.spies, { prs: [pr({ number: 1, checks: "none" })] });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  expect(local.spies.started).toHaveLength(1);
});

test("non-GitHub forge never treats checks:none as no-CI → skips", async () => {
  const local = makeDeps({}, { forge: undefined });
  local.deps.resolveForge = () => ({
    ...makeForge(local.spies, { prs: [pr({ number: 1, checks: "none" })] }),
    kind: "gitea",
  });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  expect(local.spies.started).toHaveLength(0);
});

// tiny helper for tests that re-wire the forge with throwaway spies
function spies0(): Spies {
  return {
    posted: [],
    comments: [],
    started: [],
    stopped: [],
    removed: [],
    created: [],
    bumped: [],
    puts: [],
    recordedSpawns: [],
    completedSpawns: [],
    logs: [],
  };
}

test("skips a PR already reviewed at this exact head", async () => {
  const { deps, spies } = makeDeps(
    {},
    {
      priorReviews: {
        "/r#7": {
          repoPath: "/r",
          prNumber: 7,
          headSha: "abc123", // same as pr().headSha → already reviewed
          patchId: "old",
          decision: "commented",
          reviewedPatchIds: [],
          updatedAt: 0,
        },
      },
    },
  );
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started).toHaveLength(0);
});

test("skips a PR missing headSha/headRefName (logged)", async () => {
  const local = makeDeps({}, { forge: undefined });
  local.deps.resolveForge = () => makeForge(local.spies, { prs: [pr({ headSha: undefined })] });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  expect(local.spies.started).toHaveLength(0);
  expect(local.spies.logs.some((l) => l.includes("missing headSha"))).toBe(true);
});

// ── 2. session-managed exclusion + criticEnabled coverage hole ───────────────

test("skips a session-managed branch when criticEnabled is ON", async () => {
  const { deps, spies } = makeDeps({}, { criticEnabled: true, managed: () => new Set(["feat/x"]) });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started).toHaveLength(0);
});

test("a contributor PR that only shares a session's branch name is reviewed", async () => {
  const sweep = async (over: Partial<PullRequest>) => {
    const { deps, spies } = makeDeps(
      {},
      {
        criticEnabled: true,
        managed: () => new Set(["feat/x"]),
        forge: () => makeForge(spies, { prs: [pr(over)] }),
      },
    );
    await new StandalonePrCriticService(deps as any).sweep();
    return spies.started.length;
  };
  expect(await sweep({ foreignHead: true, headPushable: false })).toBe(1);
  // An own PR stays the session critic's, whatever its head owner reads as.
  expect(await sweep({ headPushable: false })).toBe(0);
});

test("REVIEWS a session-managed branch when criticEnabled is OFF (coverage hole)", async () => {
  const { deps, spies } = makeDeps(
    {},
    { criticEnabled: false, managed: () => new Set(["feat/x"]) },
  );
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started).toHaveLength(1);
});

test("does nothing for a repo whose criticAllPrs is OFF", async () => {
  const { deps, spies } = makeDeps({}, { criticAllPrs: false });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started).toHaveLength(0);
});

// ── 2b. epic landing PR coverage (Stage B, #635) ─────────────────────────────

test("reviews the epic landing PR even with criticAllPrs OFF everywhere", async () => {
  // criticAllPrs off, but an epic_completed row with a landing PR number unions /r into the swept
  // set. The open green regular PR's head is the epic integration branch → eligible.
  const local = makeDeps(
    {},
    {
      criticAllPrs: false,
      epicCompleted: [{ repoPath: "/r", landingPrNumber: 42, landingState: "open" }],
      forge: undefined,
    },
  );
  local.deps.resolveForge = () =>
    makeForge(local.spies, {
      prs: [pr({ number: 42, headRefName: "epic/327-foo" })],
    });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  expect(local.spies.started).toHaveLength(1);
  expect(local.spies.started[0]!.name).toBe("pr-critic /r#42");
});

test("with criticAllPrs OFF, a non-epic PR in the (epic-unioned) repo is NOT reviewed", async () => {
  // /r is swept ONLY because of its landing PR; a normal green regular PR whose head is a plain
  // task branch must stay excluded (eligible carves the OFF repo down to the integration branch).
  const local = makeDeps(
    {},
    {
      criticAllPrs: false,
      epicCompleted: [{ repoPath: "/r", landingPrNumber: 42, landingState: "open" }],
      forge: undefined,
    },
  );
  local.deps.resolveForge = () =>
    makeForge(local.spies, {
      prs: [
        pr({ number: 42, headRefName: "epic/327-foo" }), // the landing PR — eligible
        pr({ number: 8, headRefName: "feature/x" }), // a normal PR — excluded
      ],
    });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  expect(local.spies.started).toHaveLength(1);
  expect(local.spies.started[0]!.name).toBe("pr-critic /r#42");
});

test("empty union (no criticAllPrs, no pending landing PR) → no forge call, no spawn", async () => {
  // Neither flagged nor epic-unioned: sweep() must early-return before resolving/listing the forge.
  let listed = 0;
  const local = makeDeps(
    {},
    {
      criticAllPrs: false,
      // no open landing PR → not in union
      epicCompleted: [{ repoPath: "/r", landingPrNumber: null, landingState: "none" }],
      forge: undefined,
    },
  );
  local.deps.resolveForge = () => {
    const f = makeForge(local.spies, {});
    f.listPullRequests = async () => {
      listed++;
      return [];
    };
    return f;
  };
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  expect(listed).toBe(0);
  expect(local.spies.started).toHaveLength(0);
});

test("a merged epic landing PR is NOT swept (no longer reviewable)", async () => {
  // The landing PR has merged → landingState "merged"; even though landingPrNumber is still set,
  // the union keys off "open" only, so the repo is no longer swept (no list, no spawn).
  let listed = 0;
  const local = makeDeps(
    {},
    {
      criticAllPrs: false,
      epicCompleted: [{ repoPath: "/r", landingPrNumber: 42, landingState: "merged" }],
      forge: undefined,
    },
  );
  local.deps.resolveForge = () => {
    const f = makeForge(local.spies, { prs: [pr({ number: 42, headRefName: "epic/327-foo" })] });
    f.listPullRequests = async () => {
      listed++;
      return [pr({ number: 42, headRefName: "epic/327-foo" })];
    };
    return f;
  };
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  expect(listed).toBe(0);
  expect(local.spies.started).toHaveLength(0);
});

test("per-head dedup still holds for the epic landing PR across two sweeps", async () => {
  const local = makeDeps(
    {},
    {
      criticAllPrs: false,
      epicCompleted: [{ repoPath: "/r", landingPrNumber: 42, landingState: "open" }],
      forge: undefined,
    },
  );
  local.deps.resolveForge = () =>
    makeForge(local.spies, { prs: [pr({ number: 42, headRefName: "epic/327-foo" })] });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  await svc.sweep(); // still in flight (no tick) → the in-flight guard blocks a re-spawn
  expect(local.spies.started).toHaveLength(1);
  expect(local.spies.created).toHaveLength(1);
});

// ── 2c. a remote epic child's PR the drain needs a verdict for (#3957) ───────

/** A criticAllPrs-OFF repo whose drain asks for a verdict on the epic child PR #3955 it sent to
 *  another machine (the drain's `remoteChildReviewPrs`). */
function remoteChildCritic(asked: number[], prior?: Record<string, PrReview>) {
  const local = makeDeps(
    { remoteEpicChildPrs: (r: string) => new Set(r === "/r" ? asked : []) },
    { criticAllPrs: false, forge: undefined, ...(prior && { priorReviews: prior }) },
  );
  let listed = 0;
  local.deps.resolveForge = () => {
    const f = makeForge(local.spies, {
      prs: [
        pr({ number: 3955, headRefName: "shepherd/mac-ios-repo-3013" }),
        pr({ number: 8, headRefName: "feature/x" }),
      ],
    });
    const list = f.listPullRequests.bind(f);
    f.listPullRequests = async () => {
      listed++;
      return list();
    };
    return f;
  };
  return { local, svc: new StandalonePrCriticService(local.deps as any), listed: () => listed };
}

test("#3957 reviews the remote epic child's PR the drain asks for, and no other", async () => {
  const { local, svc } = remoteChildCritic([3955]);
  await svc.sweep();
  expect(local.spies.started.map((s) => s.name)).toEqual(["pr-critic /r#3955"]);
});

test("#3957 nothing asked for: the criticAllPrs-OFF repo is not swept", async () => {
  const { local, svc, listed } = remoteChildCritic([]);
  await svc.sweep();
  expect(listed()).toBe(0);
  expect(local.spies.started).toHaveLength(0);
});

test("#3957 an asked-for PR already reviewed at its head is not reviewed again", async () => {
  const { local, svc } = remoteChildCritic([3955], {
    "/r#3955": {
      repoPath: "/r",
      prNumber: 3955,
      headSha: "abc123",
      patchId: "p0",
      decision: "commented",
      reviewedPatchIds: [],
      updatedAt: 1,
    },
  });
  await svc.sweep();
  expect(local.spies.started).toHaveLength(0);
});

// ── 3. in-flight exclusion across sweeps ─────────────────────────────────────

test("does not double-spawn an in-flight PR across two sweeps", async () => {
  const { deps, spies } = makeDeps();
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  await svc.sweep(); // no tick() between → still in flight
  expect(spies.started).toHaveLength(1);
  expect(spies.created).toHaveLength(1);
});

// ── 4. patch-id skip ─────────────────────────────────────────────────────────

test("patch-id match: no spawn, head bumped, worktree reaped, skip logged", async () => {
  const { deps, spies } = makeDeps(
    {
      computePatchId: async () => ({ patchId: "p1", baseSha: null, files: [] }),
    },
    {
      priorReviews: {
        "/r#7": {
          repoPath: "/r",
          prNumber: 7,
          headSha: "OLDHEAD", // different head → passes the head-dedup, reaches patch-id skip
          patchId: "p1", // same patch-id → pure rebase, skip
          decision: "commented",
          reviewedPatchIds: [],
          updatedAt: 0,
        },
      },
    },
  );
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started).toHaveLength(0);
  expect(spies.bumped).toEqual([{ repoPath: "/r", prNumber: 7, headSha: "abc123" }]);
  expect(spies.removed).toEqual(["/review-wt"]);
  expect(spies.logs.some((l) => l.includes("unchanged diff"))).toBe(true);
});

// ── 5. concurrency cap ───────────────────────────────────────────────────────

test("concurrency=1: only one of two eligible PRs spawns, the other is deferred", async () => {
  const local = makeDeps({}, { concurrency: 1, forge: undefined });
  local.deps.resolveForge = () =>
    makeForge(local.spies, { prs: [pr({ number: 7 }), pr({ number: 8, headRefName: "feat/y" })] });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  expect(local.spies.started).toHaveLength(1);
  expect(local.spies.logs.some((l) => l.includes("deferred"))).toBe(true);
});

// ── 6. finalize publish ──────────────────────────────────────────────────────

test("open PR: finalize posts a COMMENT (never REQUEST_CHANGES) even on a request-changes verdict", async () => {
  const { deps, spies } = makeDeps();
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  await svc.tick();
  expect(spies.posted).toHaveLength(1);
  expect(spies.posted[0]!.event).toBe("COMMENT");
  expect(spies.posted[0]!.body).toContain(CRITIC_REVIEW_MARKER);
  expect(spies.stopped).toEqual(["rt"]);
  expect(spies.removed).toEqual(["/review-wt"]);
  // dedup row persisted
  expect(spies.puts).toHaveLength(1);
  expect(spies.puts[0]!.decision).toBe("changes_requested");
});

test("merged PR with findings: post-merge comment, no review posted", async () => {
  let calls = 0;
  const local = makeDeps({}, { forge: undefined });
  local.deps.resolveForge = () =>
    makeForge(local.spies, {
      meta: async () => {
        // open at begin(), merged at finalize
        calls++;
        return calls === 1 ? OPEN_META : { ...OPEN_META, state: "merged" };
      },
    });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  await svc.tick();
  expect(local.spies.posted).toHaveLength(0); // no review on a merged PR
  expect(local.spies.comments).toHaveLength(1);
  expect(local.spies.comments[0]!.body).toContain("after this PR merged");
});

test("closed PR: silent (no review, no comment)", async () => {
  let calls = 0;
  const local = makeDeps({}, { forge: undefined });
  local.deps.resolveForge = () =>
    makeForge(local.spies, {
      meta: async () => {
        calls++;
        return calls === 1 ? OPEN_META : { ...OPEN_META, state: "closed" };
      },
    });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  await svc.tick();
  expect(local.spies.posted).toHaveLength(0);
  expect(local.spies.comments).toHaveLength(0);
  // dedup row still written
  expect(local.spies.puts).toHaveLength(1);
});

// ── 7. fork ──────────────────────────────────────────────────────────────────

const SANDBOXED = {
  detectBackend: () => "bwrap" as const,
  membraneLaunch: async () => ({ state: "ok" }) as const,
};

function forkDeps(over: Record<string, unknown> = {}) {
  const local = makeDeps(over, { forge: undefined });
  local.deps.resolveForge = () =>
    makeForge(local.spies, { meta: async () => ({ ...OPEN_META, isCrossRepository: true }) });
  return local;
}

test("cross-repository PR: createDetached is called with the pull ref", async () => {
  const local = forkDeps(SANDBOXED);
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  expect(local.spies.created).toHaveLength(1);
  expect(local.spies.created[0]!.pullRef).toBe("refs/pull/7/head");
});

test("N10: fork PR + no sandbox backend → refused before any worktree, logged once per head", async () => {
  const local = forkDeps({ detectBackend: () => null });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  await svc.sweep();
  expect(local.spies.created).toHaveLength(0);
  expect(local.spies.started).toHaveLength(0);
  expect(local.spies.logs.filter((l) => l.includes("no sandbox backend"))).toHaveLength(1);
});

test("N10: same-repo PR + no sandbox backend still reviews", async () => {
  const { deps, spies } = makeDeps({ detectBackend: () => null });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started).toHaveLength(1);
});

test("N10: fork PR + bwrap → wrapped in the reviewer membrane (no gh token, RO git store)", async () => {
  const local = forkDeps({
    ...SANDBOXED,
    membraneEnv: () => ({ claudeDir: "/fake/.claude", home: "/fake/home", nodeBinReal: "/n/node" }),
  });
  const svc = new StandalonePrCriticService(local.deps as any);
  await svc.sweep();
  const argv = local.spies.started[0]!.argv;
  expect(argv[0]).toBe("bwrap");
  expect(
    argv.some(
      (a) => a.includes(".config/gh") || a.endsWith("/.gitconfig") || a.includes(".config/git/"),
    ),
  ).toBe(false);
  expect(argv[argv.indexOf("/fake-git-common") - 1]).toBe("--ro-bind");
});

// ── 8. dedup persistence ─────────────────────────────────────────────────────

test("findings verdict appends the patch-id to reviewedPatchIds", async () => {
  const { deps, spies } = makeDeps({
    computePatchId: async () => ({ patchId: "pNEW", baseSha: null, files: [] }),
  });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  await svc.tick();
  expect(spies.puts[0]!.reviewedPatchIds).toEqual(["pNEW"]);
});

test("clean verdict resets reviewedPatchIds to []", async () => {
  const { deps, spies } = makeDeps(
    {
      readVerdict: () => ({ decision: "comment", summary: "ok", body: "lgtm", findings: [] }),
      computePatchId: async () => ({ patchId: "pNEW", baseSha: null, files: [] }),
    },
    {
      priorReviews: {
        "/r#7": {
          repoPath: "/r",
          prNumber: 7,
          headSha: "OLDHEAD",
          patchId: "pOLD",
          decision: "changes_requested",
          reviewedPatchIds: ["pOLD"],
          updatedAt: 0,
        },
      },
    },
  );
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  await svc.tick();
  expect(spies.puts[0]!.reviewedPatchIds).toEqual([]);
  expect(spies.puts[0]!.decision).toBe("commented");
});

test("error verdict: persists decision=error; a new push with the same diff re-reviews (patch-id skip bypassed)", async () => {
  // Simulate a timed-out run: readVerdict returns null, timeout fires (timeoutMs=0, clock advances).
  let clock = 0;
  const { deps, spies } = makeDeps({
    readVerdict: () => null, // no verdict file ever written
    computePatchId: async () => ({ patchId: "p1", baseSha: null, files: [] }),
    timeoutMs: 0,
    now: () => ++clock,
  });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  await svc.tick(); // clock advanced → timedOut=true; finalizes with raw=null → error
  // dedup row must carry decision:"error"
  expect(spies.puts).toHaveLength(1);
  expect(spies.puts[0]!.decision).toBe("error");
  // ...and NOTHING is posted: an error verdict (body:"") on an OPEN PR must not leave a
  // contentless review comment on a third-party PR. Mirrors ReviewService (posts nothing on error).
  expect(spies.posted).toHaveLength(0);
  // New push (different headSha, same diff patch-id). A non-error prior with patchId="p1" would
  // be skipped by shouldSkipForPatchId; an error prior is NEVER skipped by the patch-id gate.
  const newHead = pr({ headSha: "newpush123" });
  deps.resolveForge = () => makeForge(spies, { prs: [newHead] });
  await svc.sweep();
  expect(spies.started).toHaveLength(2); // re-reviewed despite same patch-id
});

// ── 9. round-robin fairness ──────────────────────────────────────────────────

test("two enabled repos: the round-robin offset rotates which repo is considered first", async () => {
  // Fairness is about ORDER of consideration, not who ultimately spawns (the cap can block the
  // later repo). Record the repo each sweep enumerates FIRST via the listPullRequests call order,
  // and assert it alternates /a, /b, /a, … so one busy repo can't perpetually preempt the other.
  const considered: string[] = [];
  const base = makeDeps({}, { repos: ["/a", "/b"], concurrency: 5, forge: undefined });
  base.deps.resolveForge = (r: string) => {
    const f = makeForge(spies0(), {});
    f.listPullRequests = async () => {
      considered.push(r);
      return []; // empty so nothing spawns and the cap never fills — isolates the ordering
    };
    return f;
  };
  const svc = new StandalonePrCriticService(base.deps as any);
  await svc.sweep(); // offset 0 → /a, /b
  await svc.sweep(); // offset 1 → /b, /a
  await svc.sweep(); // offset 0 → /a, /b
  expect(considered).toEqual(["/a", "/b", "/b", "/a", "/a", "/b"]);
});

// ── 10. api-key auth membrane (7th spawn path, mirrors review.test) ───────────

test("api-key mode (passthrough host): apiKeyHelper in argv + CLAUDE_CONFIG_DIR env", async () => {
  // detectBackend()→null on the test host → no membrane → passthrough env carries the mirror dir.
  await withAuth("api-key", "/helper.sh", async () => {
    const { deps, spies } = makeDeps({ detectBackend: () => null });
    const svc = new StandalonePrCriticService(deps as any);
    await svc.sweep();
    expect(spies.started).toHaveLength(1);
    const argv = spies.started[0]!.argv;
    expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!).apiKeyHelper).toBe("/helper.sh");
    expect(Object.keys(spies.started[0]!.env!)).toEqual(["CLAUDE_CONFIG_DIR"]);
  });
});

test("api-key without a configured key fails closed (no spawn, worktree reaped)", async () => {
  await withAuth("api-key", null, async () => {
    const { deps, spies } = makeDeps();
    const svc = new StandalonePrCriticService(deps as any);
    await svc.sweep();
    expect(spies.started).toHaveLength(0);
    expect(spies.removed).toEqual(["/review-wt"]);
  });
});

test("bwrap backend present: critic spawn is wrapped + isolated, credential masked", async () => {
  await withAuth("api-key", "/helper.sh", async () => {
    const { deps, spies } = makeDeps({
      detectBackend: () => "bwrap",
      // #2111: membraneLaunch defaults to the REAL bwrap-spawning probe; inject so no test spawns it.
      membraneLaunch: async () => ({ state: "ok" }) as const,
      membraneEnv: () => ({
        claudeDir: "/fake/.claude",
        home: "/fake/home",
        nodeBinReal: "/fake/bin/node",
      }),
    });
    const svc = new StandalonePrCriticService(deps as any);
    await svc.sweep();
    expect(spies.started).toHaveLength(1);
    const argv = spies.started[0]!.argv;
    expect(argv[0]).toBe("bwrap");
    // membrane uses isolated:true → worktree + gitCommonDir binds, not the whole repo.
    expect(argv).toContain("/review-wt");
    expect(argv).toContain("/fake-git-common");
    expect(argv).not.toContain("/r"); // not the whole-repo bind
    // api-key maskCredentials: NO `.credentials.json` rw bind anywhere — the credential is masked.
    expect(argv.some((a) => a.includes(".credentials.json"))).toBe(false);
    // inner reviewer argv follows the "--" separator (not another bwrap).
    const sep = argv.indexOf("--");
    expect(sep).toBeGreaterThan(0);
    expect(argv[sep + 1]).not.toBe("bwrap");
    // membrane masks creds in place → no passthrough CLAUDE_CONFIG_DIR env.
    expect(spies.started[0]!.env).toBeUndefined();
  });
});

test("inflightWorktrees: empty before any sweep", () => {
  const { deps } = makeDeps();
  const svc = new StandalonePrCriticService(deps as any);
  expect(svc.inflightWorktrees()).toEqual([]);
});

test("inflightWorktrees: returns worktree path after sweep() spawns a critic run", async () => {
  const { deps } = makeDeps();
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(svc.inflightWorktrees()).toEqual(["/review-wt"]);
});

// ── regression: reapRun unbound-this (stop/remove must not throw) ────────────

test("stopAll: reaps in-flight run without throwing (regression: unbound this)", async () => {
  const { deps, spies } = makeDeps();
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(svc.inflightWorktrees()).toEqual(["/review-wt"]);
  expect(() => svc.stopAll()).not.toThrow();
  expect(spies.stopped).toEqual(["rt"]);
  expect(spies.removed).toEqual(["/review-wt"]);
  expect(svc.inflightWorktrees()).toEqual([]);
});

// ── boot reapOrphans (issue #1136) ──────────────────────────────────────────

test("reapOrphans closes orphaned pr-critic tabs, sparing unrelated labels", async () => {
  const closed: string[] = [];
  // 0.7.5 shape (#2029): the label lives on the TAB; agent records carry no `name`.
  const listed = [
    { label: "pr-critic /r#42", terminalId: "orphan1", tabId: "tabO" },
    { label: "my-feature-branch", terminalId: "u1", tabId: "tabU" },
    { label: "review TASK-09", terminalId: "rv1", tabId: "tabR" },
  ];
  const { deps } = makeDeps({
    herdr: {
      start: async () => ({ terminalId: "rt" }),
      stop: async () => {},
      list: () => listed.map(({ terminalId, tabId }) => ({ terminalId, tabId })),
      tabsAsync: async () => listed.map(({ label, tabId }) => ({ tabId, label })),
      closeTab: async (id: string) => closed.push(id),
    },
  });
  const svc = new StandalonePrCriticService(deps as any);
  svc.reapOrphans(); // no in-flight runs at boot → empty owned set
  await Promise.resolve();
  await Promise.resolve();
  expect(closed).toEqual(["tabO"]); // only the pr-critic orphan; unrelated + sibling reviewer spared
});

test("reapOrphans is a no-op when herdr is unavailable", () => {
  let closes = 0;
  const { deps } = makeDeps({
    herdr: {
      start: async () => ({ terminalId: "rt" }),
      stop: async () => {},
      list: () => {
        throw new Error("herdr unavailable");
      },
      closeTab: async () => {
        closes++;
      },
    },
  });
  const svc = new StandalonePrCriticService(deps as any);
  expect(() => svc.reapOrphans()).not.toThrow();
  expect(closes).toBe(0);
});

// ── #1757: this critic reviews epic CHILD PRs too ───────────────────────────────────────────────
//
// The eligibility carve-out (`!criticAllPrs && !isEpicIntegrationBranch(headRefName)`) only excludes
// child PRs when criticAllPrs is OFF. With it ON every child PR is reviewed here, and when the
// session critic is off this is the SOLE reviewer. Either way the same stale-tree bug applies: the
// child was never rebased onto its epic base, so merged sibling work is missing from the tree.

test("#1757 epic child PR: the prompt carries the EPIC CONTEXT block", async () => {
  const { deps, spies } = makeDeps(
    {
      computePatchId: async () => ({ patchId: "p1", baseSha: "deadbeefcafe1234", files: ["x.ts"] }),
      collectBaseDelta: async () => ({
        paths: ["src/base-only.ts"],
        pathsTruncated: 0,
        commits: ["abc feat: sibling landed"],
        commitsTruncated: 0,
      }),
    },
    { criticAllPrs: true },
  );
  // the PR's base IS the epic integration branch (makeDeps doesn't thread `meta` into its forge)
  deps.resolveForge = () =>
    makeForge(spies, { meta: async () => ({ ...OPEN_META, baseRefName: "epic/1757-critic" }) });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  const prompt = spies.started[0]!.argv.at(-1)!;
  expect(prompt).toContain("EPIC CONTEXT");
  expect(prompt).toContain("epic/1757-critic");
  expect(prompt).toContain("Overrides the VERIFY rule");
  expect(prompt).toContain("⟦UNTRUSTED:base delta paths:");
});

test("#1757 ordinary PR (base=main): no epic block", async () => {
  const { deps, spies } = makeDeps({
    computePatchId: async () => ({ patchId: "p1", baseSha: "deadbeefcafe1234", files: ["x.ts"] }),
  });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started[0]!.argv.at(-1)!).not.toContain("EPIC CONTEXT");
});

test("#2067 epic child whose base is NOT an epic branch: the stamp still yields the EPIC block", async () => {
  const { deps, spies } = makeDeps(
    {
      computePatchId: async () => ({ patchId: "p1", baseSha: "deadbeefcafe1234", files: ["x.ts"] }),
      collectBaseDelta: async () => ({
        paths: ["src/base-only.ts"],
        pathsTruncated: 0,
        commits: ["abc feat: predecessor landed"],
        commitsTruncated: 0,
      }),
    },
    {
      criticAllPrs: true,
      // The child's session carries the stamp, keyed by its head (work) branch.
      epicParentByBranch: { "/r#shepherd/task-8-child": 1757 },
    },
  );
  // Stacked shape: base is the PREDECESSOR's task branch, so the old base-name test says "not a
  // child" and the critic would lose its stale-tree context. The persisted fact keeps it.
  deps.resolveForge = () =>
    makeForge(spies, {
      prs: [pr({ number: 8, headRefName: "shepherd/task-8-child", headSha: "childsha" })],
      meta: async () => ({ ...OPEN_META, baseRefName: "shepherd/task-7-predecessor" }),
    });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  const prompt = spies.started[0]!.argv.at(-1)!;
  expect(prompt).toContain("EPIC CONTEXT");
  expect(prompt).toContain("shepherd/task-7-predecessor");
});

test("a contributor PR sharing an epic child's branch name gets no EPIC CONTEXT block", async () => {
  const { deps, spies } = makeDeps(
    {},
    {
      epicParentByBranch: { "/r#feat/x": 1757 },
      forge: () => makeForge(spies, { prs: [pr({ foreignHead: true })] }),
    },
  );
  await new StandalonePrCriticService(deps as any).sweep();
  expect(spies.started).toHaveLength(1);
  expect(spies.started[0]!.argv.at(-1)!).not.toContain("EPIC CONTEXT");
});

// ── #1761 epic LANDING PR (head = integration branch, base = main) ────────────────────────────────
//
// The landing PR is detected off the authoritative epic_completed row (landingPrNumber match), NOT a
// branch-name heuristic, so it attaches the additive LANDING block. Its base is main → the child
// EPIC CONTEXT block (which keys on base==integration) stays absent — the two are mutually exclusive.

test("#1761 epic landing PR: the prompt carries the additive LANDING block with the child count", async () => {
  const { deps, spies } = makeDeps(
    {},
    {
      criticAllPrs: true,
      epicCompleted: [
        {
          repoPath: "/r",
          landingPrNumber: 7,
          landingState: "open",
          childrenJson: "[101,102,103]",
        },
      ],
    },
  );
  // head IS the epic integration branch; base stays main (OPEN_META default) → landing, not child.
  deps.resolveForge = () =>
    makeForge(spies, {
      prs: [pr({ number: 7, headRefName: "epic/1761-landing-critic", headSha: "landsha" })],
    });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  const prompt = spies.started[0]!.argv.at(-1)!;
  expect(prompt).toContain("EPIC LANDING PR");
  expect(prompt).toContain("epic/1761-landing-critic");
  expect(prompt).toContain("(3 child PRs)");
  expect(prompt).toContain("INTEGRATION-LEVEL defects");
  // the safety-net line is present so the additive emphasis can't read as license to drop a finding
  expect(prompt).toContain("A real bug is a finding no matter which child introduced it");
  // additive, NOT the child block (no base-delta override machinery)
  expect(prompt).not.toContain("EPIC CONTEXT");
  expect(prompt).not.toContain("already reviewed");
});

test("#1761 landing PR with unparseable childrenJson: block emitted, count parenthetical omitted", async () => {
  const { deps, spies } = makeDeps(
    {},
    {
      criticAllPrs: true,
      epicCompleted: [
        { repoPath: "/r", landingPrNumber: 7, landingState: "open", childrenJson: "not json" },
      ],
    },
  );
  deps.resolveForge = () =>
    makeForge(spies, {
      prs: [pr({ number: 7, headRefName: "epic/1761-x", headSha: "landsha" })],
    });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  const prompt = spies.started[0]!.argv.at(-1)!;
  expect(prompt).toContain("EPIC LANDING PR");
  // childCount falls back to 0 → no "(N child PRs)" and never a false "0 child" claim
  expect(prompt).not.toContain("child PRs)");
});

test("#1761 ordinary PR (no matching open landing row): no LANDING block", async () => {
  // Default makeDeps injects no epic_completed rows → resolveLandingContext returns null.
  const { deps, spies } = makeDeps();
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  const prompt = spies.started[0]!.argv.at(-1)!;
  expect(prompt).not.toContain("EPIC LANDING PR");
  expect(prompt).not.toContain("EPIC CONTEXT");
});

// ── #2154: review policy at the standalone (session-less) critic ─────────────────

test("#2154 the repo REVIEW.md reaches the session-less critic, read from the base SHA", async () => {
  const seen: { wt: string; sha: string }[] = [];
  const { deps, spies } = makeDeps({
    computePatchId: async () => ({ patchId: "p1", baseSha: "b1c2d3e4", files: ["src/a.ts"] }),
    readReviewPolicy: async (wt: string, sha: string) => {
      seen.push({ wt, sha });
      return "Exclude src/generated/** — it is codegen.";
    },
  });
  await new StandalonePrCriticService(deps as any).sweep();
  // The base object, never the checked-out tree: this critic reviews PRs that may come from a fork
  // nobody vetted, so a head-authored policy would let the PR rewrite its own review rules.
  expect(seen).toEqual([{ wt: "/review-wt", sha: "b1c2d3e4" }]);
  const prompt = spies.started[0]!.argv.at(-1)!;
  expect(prompt).toContain("REPO REVIEW POLICY");
  expect(prompt).toContain("Exclude src/generated/**");
});

test("#2154 no base SHA ⇒ the session-less critic never reads a policy", async () => {
  let called = 0;
  const { deps, spies } = makeDeps({
    readReviewPolicy: async () => {
      called++;
      return "never";
    },
  });
  await new StandalonePrCriticService(deps as any).sweep();
  expect(called).toBe(0); // the default fake leaves baseSha null
  expect(spies.started[0]!.argv.at(-1)!).not.toContain("REPO REVIEW POLICY");
});

test("restarting a standalone review of the same head gives each rollout its own cwd", async () => {
  const first = makeDeps();
  const restarted = makeDeps();
  await new StandalonePrCriticService(first.deps as any).sweep();
  await new StandalonePrCriticService(restarted.deps as any).sweep();
  expect(first.spies.created[0]?.sha).toBe(restarted.spies.created[0]?.sha);
  expect(first.spies.created[0]?.slug).toBeTruthy();
  expect(first.spies.created[0]?.slug).not.toBe(restarted.spies.created[0]?.slug);
});

test("Codex capacity: standalone critic waits and remains eligible", async () => {
  let free = false;
  const { deps, spies } = makeDeps({
    env: () => ({ provider: "codex", model: null, effort: null }),
    capacity: async () => free,
  });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  expect(spies.started).toHaveLength(0);
  expect(spies.recordedSpawns).toHaveLength(0);
  free = true;
  await svc.sweep();
  expect(spies.started).toHaveLength(1);
});

test("N10: posted standalone critic body is secret-redacted", async () => {
  const { deps, spies } = makeDeps({
    readVerdict: () => ({
      decision: "comment",
      summary: "s",
      body: "found ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345 in hosts.yml",
      findings: [],
    }),
  });
  const svc = new StandalonePrCriticService(deps as any);
  await svc.sweep();
  await svc.tick();
  expect(spies.posted[0]!.body).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345");
  expect(spies.posted[0]!.body).toContain("<redacted>");
});

test("non-leitrechner reviews only its local landing PR, even with criticAllPrs enabled", async () => {
  const h = makeDeps(
    {},
    { epicCompleted: [{ repoPath: "/r", landingPrNumber: 42, landingState: "open" }] },
  );
  h.deps.resolveForge = () =>
    makeForge(h.spies, {
      prs: [
        pr({ number: 8 }),
        pr({ number: 9, headRefName: "epic/999-foreign" }),
        pr({ number: 42, headRefName: "epic/327-local" }),
      ],
    });
  const status = { allowed: false };
  const svc = new StandalonePrCriticService({
    ...h.deps,
    leitrechner: { refresh: async () => status, status: () => status },
  } as any);
  await svc.sweep();
  expect(h.spies.started.map((s) => s.name)).toEqual(["pr-critic /r#42"]);
});

test("leitrechner refresh discovers remotely enabled criticAllPrs before filtering sweep repos", async () => {
  let enabled = false;
  const h = makeDeps({}, { criticAllPrs: () => enabled });
  const status = { allowed: true };
  const svc = new StandalonePrCriticService({
    ...h.deps,
    leitrechner: {
      refresh: async () => {
        enabled = true;
        return status;
      },
      status: () => status,
    },
  } as any);
  await svc.sweep();
  expect(h.spies.started).toHaveLength(1);
});
