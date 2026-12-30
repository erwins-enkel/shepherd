import { test, expect, spyOn } from "bun:test";
import { SessionStore } from "../src/store";
import { SessionService } from "../src/service";
import type { WorktreeMgr } from "../src/worktree";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  PrPoller,
  trustsTerminal,
  gitStateChanged,
  fastCadenceMs,
  CI_FAST_MAX_MS,
} from "../src/pr-poller";
import type { GitForge, GitState, PrStatus } from "../src/forge/types";
import { EMPTY_BACKLOG_COUNTS } from "../src/forge/types";
import { GithubReadCache } from "../src/github-read-cache";
import { OpenPrSnapshotService } from "../src/open-pr-snapshot";
import { GithubForge } from "../src/forge/github";

const openGit = (over: Partial<GitState> = {}): GitState => ({
  kind: "github",
  state: "open",
  number: 1,
  checks: "pending",
  deployConfigured: false,
  ...over,
});

test("gitStateChanged: true when the Claude Ship signal moves on the same head (#4145)", () => {
  const waiting = openGit({ claudeShip: { stewardWatching: false, approvals: "pending" } });
  const approved = openGit({ claudeShip: { stewardWatching: false, approvals: "success" } });
  expect(gitStateChanged(waiting, approved)).toBe(true);
  expect(gitStateChanged(openGit(), waiting)).toBe(true);
  expect(gitStateChanged(waiting, openGit({ claudeShip: { ...waiting.claudeShip! } }))).toBe(false);
});

test("gitStateChanged: true when the running-checks set changes", () => {
  expect(
    gitStateChanged(openGit({ runningChecks: ["a"] }), openGit({ runningChecks: ["a", "b"] })),
  ).toBe(true);
  expect(
    gitStateChanged(openGit({ runningChecks: ["a"] }), openGit({ runningChecks: ["c"] })),
  ).toBe(true);
  expect(
    gitStateChanged(openGit({ runningChecks: undefined }), openGit({ runningChecks: ["a"] })),
  ).toBe(true);
});

test("gitStateChanged: true when only the PR's updatedAt moves (a new comment, #4126)", () => {
  const at = "2026-11-24T10:00:00Z";
  expect(
    gitStateChanged(openGit({ updatedAt: at }), openGit({ updatedAt: "2026-11-24T10:05:00Z" })),
  ).toBe(true);
  expect(gitStateChanged(openGit({ updatedAt: at }), openGit({ updatedAt: at }))).toBe(false);
});

test("gitStateChanged: false when running-checks only reorders (set-equal)", () => {
  expect(
    gitStateChanged(openGit({ runningChecks: ["a", "b"] }), openGit({ runningChecks: ["b", "a"] })),
  ).toBe(false);
  expect(
    gitStateChanged(openGit({ runningChecks: undefined }), openGit({ runningChecks: undefined })),
  ).toBe(false);
});

test("gitStateChanged: true when a job's state or timing moves, false on a pure reorder", () => {
  const lint = { name: "CI / lint", state: "success" as const, startedAt: 1, completedAt: 2 };
  const queued = { name: "CI / gate", state: "pending" as const };
  const started = { ...queued, startedAt: 3 };
  expect(
    gitStateChanged(openGit({ jobs: [lint, queued] }), openGit({ jobs: [lint, started] })),
  ).toBe(true);
  expect(
    gitStateChanged(openGit({ jobs: [lint, queued] }), openGit({ jobs: [queued, lint] })),
  ).toBe(false);
  expect(gitStateChanged(openGit({ jobs: undefined }), openGit({ jobs: [] }))).toBe(false);
});

test("gitStateChanged: true when reviewerStates or reviewBlock changes", () => {
  const prev = openGit({
    checks: "success",
    latestReview: { state: "changes_requested", author: "scoop", submittedAt: 1 },
  });
  expect(
    gitStateChanged(prev, {
      ...prev,
      reviewerStates: { scoop: { state: "changes_requested", latestAt: 1 } },
    }),
  ).toBe(true);
  expect(
    gitStateChanged(
      {
        ...prev,
        reviewerStates: { scoop: { state: "changes_requested", latestAt: 1 } },
      },
      {
        ...prev,
        reviewerStates: { scoop: { state: "changes_requested", latestAt: 1 } },
        reviewBlock: { reviewer: "scoop", state: "changes_requested", latestAt: 1 },
      },
    ),
  ).toBe(true);
});

/** Backdate every session's last poll by one fast interval, as if 15 s passed — the fast sweep
 *  only re-reads a head once its cadence is due (#2867). */
function elapseFastInterval(poller: PrPoller): void {
  const last = (poller as unknown as { lastPolledAt: Map<string, number> }).lastPolledAt;
  for (const [id, at] of last) last.set(id, at - 15_000);
}

const baseSession = {
  name: "x",
  prompt: "x",
  repoPath: "/r",
  baseBranch: "main",
  branch: "shepherd/x",
  worktreePath: "/wt",
  isolated: true,
  herdrSession: "default",
  herdrAgentId: "term_a",
};

test("warm restart: stable sessions skip unchanged PR keys while transient sessions still poll", async () => {
  const store = new SessionStore(":memory:");
  const stable = store.create({ ...baseSession, branch: "stable" });
  const transient = store.create({ ...baseSession, herdrAgentId: "term_b", branch: "transient" });
  const stableGit = openGit({ checks: "success", mergeable: true, mergeStateStatus: "clean" });
  store.putSessionGitCache(stable.id, stableGit);
  store.putSessionGitCache(transient.id, openGit());
  const polls: string[] = [];
  const forge = forgeReturning(() => stableGit);
  forge.prStatus = async (branch) => {
    polls.push(branch);
    return branch === "stable" ? stableGit : openGit();
  };
  let key = "1|unchanged|";
  const cache = new GithubReadCache(store);
  cache.put("fingerprint", "o/r", null, {
    openIssues: 0,
    issuesUpdatedAt: "",
    openPrs: 1,
    prsUpdatedAt: "unchanged",
    ciState: "",
  });
  cache.put("session", "o/r", key, stable.branch!, stable.id);
  cache.put("session", "o/r", key, transient.branch!, transient.id);
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => key,
    cache,
  );
  await poller.tick();
  expect(polls).toEqual(["transient"]);
  key = "2|changed";
  await poller.tick();
  expect(polls).toEqual(["transient", "stable", "transient"]);
});

test("warm restart: cached none sessions do not trigger a boot confirmation wave", async () => {
  const store = new SessionStore(":memory:");
  const session = store.create(baseSession);
  const none: GitState = { kind: "github", state: "none", checks: "none", deployConfigured: false };
  store.putSessionGitCache(session.id, none);
  let polls = 0;
  const forge = forgeReturning(() => {
    polls++;
    return none;
  });
  const cache = new GithubReadCache(store);
  cache.put("fingerprint", "o/r", null, {
    openIssues: 0,
    issuesUpdatedAt: "",
    openPrs: 0,
    prsUpdatedAt: "same",
    ciState: "",
  });
  cache.put("session", "o/r", "0|same|", session.branch!, session.id);
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => "0|same|",
    cache,
  );
  for (let i = 0; i < 5; i++) await poller.tick();
  expect(polls).toBe(0);
  expect(poller.get(session.id)?.state).toBe("none");
});

test("warm restart: a fingerprint saved after the session read never certifies that older read", async () => {
  const store = new SessionStore(":memory:");
  const session = store.create(baseSession);
  store.putSessionGitCache(
    session.id,
    openGit({ checks: "success", mergeable: true, mergeStateStatus: "clean" }),
  );
  const cache = new GithubReadCache(store);
  cache.put("fingerprint", "o/r", null, {
    openIssues: 0,
    issuesUpdatedAt: "",
    openPrs: 0,
    prsUpdatedAt: "closed",
    ciState: "",
  });
  cache.put("session", "o/r", "1|open", session.branch!, session.id);
  let reads = 0;
  const forge = forgeReturning(() => {
    reads++;
    return { state: "closed", number: 1, checks: "none", deployConfigured: false };
  });
  const boot = () =>
    new PrPoller(
      store,
      () => forge,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => "0|closed",
      cache,
    );
  const poller = boot();
  await poller.tick();
  expect(reads).toBe(1);
  expect(poller.get(session.id)?.state).toBe("closed");
  await boot().tick();
  expect(reads).toBe(1);
});

test("warm restart: a saved session read belongs to the branch it actually polled", async () => {
  const store = new SessionStore(":memory:");
  const session = store.create(baseSession);
  const green = openGit({ checks: "success", mergeable: true, mergeStateStatus: "clean" });
  store.putSessionGitCache(session.id, green);
  const cache = new GithubReadCache(store);
  cache.put("fingerprint", "o/r", null, {
    openIssues: 0,
    issuesUpdatedAt: "",
    openPrs: 1,
    prsUpdatedAt: "same",
    ciState: "",
  });
  cache.put("session", "o/r", "1|same", session.branch!, session.id);
  store.update(session.id, { branch: "renamed" });
  const polls: string[] = [];
  const forge = forgeReturning(() => green);
  forge.prStatus = async (branch) => {
    polls.push(branch);
    return green;
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => "1|same",
    cache,
  );
  await poller.tick();
  expect(polls).toEqual(["renamed"]);
});

test("warm restart: a failed batch refresh cannot certify a snapshot from an older PR key", async () => {
  const store = new SessionStore(":memory:");
  const stable = store.create({ ...baseSession, branch: "stable" });
  const transient = store.create({ ...baseSession, herdrAgentId: "term_b", branch: "transient" });
  const green = openGit({ checks: "success", mergeable: true, mergeStateStatus: "clean" });
  store.putSessionGitCache(stable.id, green);
  store.putSessionGitCache(transient.id, openGit());
  const cache = new GithubReadCache(store);
  cache.put("fingerprint", "o/r", null, {
    openIssues: 0,
    issuesUpdatedAt: "",
    openPrs: 0,
    prsUpdatedAt: "closed",
    ciState: "",
  });
  cache.put("prs", "o/r", "1|open", {
    prs: [],
    statuses: new Map([
      ["stable", green],
      ["transient", green],
    ]),
    capped: false,
  });
  let reads = 0;
  const forge = forgeReturning(() => {
    reads++;
    return { state: "closed", number: 1, checks: "none", deployConfigured: false };
  });
  forge.countOpenPrs = async () => 0;
  forge.listOpenPrSnapshot = async () => {
    throw new Error("unavailable");
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    new OpenPrSnapshotService(undefined, undefined, cache),
    () => "0|closed",
    cache,
  );
  await poller.tick();
  expect(reads).toBe(2);
  expect(poller.get(stable.id)?.state).toBe("closed");
});

test("warm restart: old stable session reads wait for budget and then refresh after 24 hours", async () => {
  const store = new SessionStore(":memory:");
  const session = store.create(baseSession);
  const green = openGit({ checks: "success", mergeable: true, mergeStateStatus: "clean" });
  store.putSessionGitCache(session.id, green);
  let now = Date.now();
  let ready = false;
  const cache = new GithubReadCache(store, { now: () => now, canRefresh: () => ready });
  cache.put("fingerprint", "o/r", null, {
    openIssues: 0,
    issuesUpdatedAt: "",
    openPrs: 1,
    prsUpdatedAt: "same",
    ciState: "",
  });
  cache.put("session", "o/r", "1|same", session.branch!, session.id);
  let reads = 0;
  const forge = forgeReturning(() => {
    reads++;
    return green;
  });
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => "1|same",
    cache,
  );
  now += 86_400_000;
  await poller.tick();
  expect(reads).toBe(0);
  ready = true;
  await poller.tick();
  expect(reads).toBe(1);
});

test.each(["gitea", "local"] as const)(
  "warm restart: GitHub backoff does not stop %s polls",
  async (kind) => {
    const store = new SessionStore(":memory:");
    const session = store.create(baseSession);
    const cache = new GithubReadCache(store, { canRefresh: () => false });
    let reads = 0;
    const forge = {
      ...forgeReturning(() => {
        reads++;
        return NONE;
      }),
      kind,
    };
    const poller = new PrPoller(
      store,
      () => forge,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => null,
      cache,
    );
    await poller.tick();
    expect(reads).toBe(1);
    expect(poller.get(session.id)?.kind).toBe(kind);
  },
);

test.each(["fingerprint", "write"] as const)(
  "warm restart: a %s during viewer resolution supersedes the earlier batch",
  async (change) => {
    const store = new SessionStore(":memory:");
    const a = store.create({ ...baseSession, branch: "a" });
    const b = store.create({ ...baseSession, herdrAgentId: "term_b", branch: "b" });
    const green = openGit({ checks: "success", mergeable: true, mergeStateStatus: "clean" });
    store.putSessionGitCache(a.id, green);
    store.putSessionGitCache(b.id, green);
    const cache = new GithubReadCache(store);
    const fp = {
      openIssues: 0,
      issuesUpdatedAt: "",
      openPrs: 1,
      prsUpdatedAt: "open",
      ciState: "",
    };
    cache.put("fingerprint", "o/r", null, fp);
    cache.put("prs", "o/r", "1|open", {
      prs: [],
      statuses: new Map([
        ["a", green],
        ["b", green],
      ]),
      capped: false,
    });
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: (v: string | null) => void;
    const viewer = new Promise<string | null>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const forge = forgeReturning(() => {
      reads++;
      return { state: "closed", number: 1, checks: "none", deployConfigured: false };
    });
    forge.countOpenPrs = async () => 1;
    forge.listOpenPrSnapshot = async () => {
      throw new Error("cached snapshot should be reused");
    };
    forge.currentUser = () => {
      entered();
      return viewer;
    };
    const poller = new PrPoller(
      store,
      () => forge,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      new OpenPrSnapshotService(undefined, undefined, cache),
      () => `${cache.contentKey("prs", "o/r")}|${cache.revision("o/r")}`,
      cache,
    );
    const tick = poller.tick();
    await waiting;
    if (change === "fingerprint")
      cache.put("fingerprint", "o/r", null, { ...fp, openPrs: 0, prsUpdatedAt: "closed" });
    else cache.invalidate("o/r", ["prs", "session"]);
    release(null);
    await tick;
    expect(reads).toBe(2);
    expect(poller.get(a.id)?.state).toBe("closed");
    expect(poller.get(b.id)?.state).toBe("closed");
    expect(cache.get("session", "o/r", a.id)?.contentKey).toBe(cache.contentKey("prs", "o/r"));
  },
);

test("warm restart: an own-write invalidation during the git event cannot recreate its certificate", async () => {
  const store = new SessionStore(":memory:");
  const session = store.create(baseSession);
  const cache = new GithubReadCache(store);
  cache.put("fingerprint", "o/r", null, {
    openIssues: 0,
    issuesUpdatedAt: "",
    openPrs: 1,
    prsUpdatedAt: "same",
    ciState: "",
  });
  const forge = forgeReturning(() => openGit());
  const poller = new PrPoller(
    store,
    () => forge,
    () => cache.invalidate("o/r", ["session"]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => `${cache.contentKey("prs", "o/r")}|${cache.revision("o/r")}`,
    cache,
  );
  await poller.tick();
  expect(cache.get("session", "o/r", session.id)).toBeNull();
});

function forgeReturning(status: () => PrStatus): GitForge {
  return {
    kind: "github",
    slug: "o/r",
    mergeMethod: "squash",
    deployWorkflow: null,
    listIssues: async () => [],
    listPullRequests: async () => [],
    listBacklogCounts: async () => EMPTY_BACKLOG_COUNTS,
    prStatus: async () => status(),
    openPr: async () => status(),
    merge: async () => {},
    redeploy: async () => {},
    postReview: async () => ({}),
    defaultBranch: async () => "main",
  };
}

const NONE: PrStatus = { state: "none", checks: "none", deployConfigured: false };
const OPEN: PrStatus = { state: "open", number: 7, checks: "pending", deployConfigured: false };

test("stamps the linked issue's URL on polled state, and only with a web base and an issue", async () => {
  const store = new SessionStore(":memory:");
  const linked = store.create({ ...baseSession, issueNumber: 855 });
  const unlinked = store.create({ ...baseSession, herdrAgentId: "term_b", branch: "other" });
  const noBase = store.create({
    ...baseSession,
    herdrAgentId: "term_c",
    branch: "third",
    repoPath: "/local",
    issueNumber: 856,
  });
  const web = { ...forgeReturning(() => OPEN), webUrl: "https://github.com/acme/repo" };
  const local = { ...forgeReturning(() => OPEN), webUrl: null };
  const poller = new PrPoller(
    store,
    (repoPath) => (repoPath === "/local" ? local : web),
    () => {},
  );

  await poller.tick();
  expect(poller.get(linked.id)?.issueUrl).toBe("https://github.com/acme/repo/issues/855");
  expect(poller.get(unlinked.id)?.issueUrl).toBeUndefined();
  expect(poller.get(noBase.id)?.issueUrl).toBeUndefined();
});

test("a state cached before issueUrl was stamped counts as changed, so the next poll heals it", () => {
  const prev: GitState = { ...OPEN, kind: "github" };
  expect(gitStateChanged(prev, { ...prev, issueUrl: "https://x/issues/1" })).toBe(true);
  expect(
    gitStateChanged(
      { ...prev, issueUrl: "https://x/issues/1" },
      { ...prev, issueUrl: "https://x/issues/1" },
    ),
  ).toBe(false);
});

test("emits session git state on first poll and only again on change", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const emitted: {
    id: string;
    git: { state: string; number?: number; kind: string; noCi?: boolean };
  }[] = [];
  let cur = OPEN;
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => cur),
    (id, git) => emitted.push({ id, git }),
  );

  await poller.tick();
  // annotateHandoff stamps noCi (repoPath "/r" has no .github/workflows ⇒ GitHub no-CI repo).
  expect(emitted).toEqual([{ id: s.id, git: { ...OPEN, kind: "github", noCi: true } }]);

  await poller.tick(); // unchanged → no new emit
  expect(emitted.length).toBe(1);

  cur = { state: "merged", number: 7, checks: "success", deployConfigured: false };
  await poller.tick();
  expect(emitted.length).toBe(2);
  expect(emitted[1]!.git.state).toBe("merged");
});

test("records green job durations and stamps the typical duration on every job", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const emitted: GitState[] = [];
  let cur: PrStatus = {
    ...OPEN,
    headSha: "a",
    jobs: [{ name: "CI / gate", state: "success", startedAt: 1_000, completedAt: 61_000 }],
  };
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => cur),
    (_id, git) => emitted.push(git),
  );

  await poller.tick();
  expect(emitted[0]!.jobs).toEqual([
    {
      name: "CI / gate",
      state: "success",
      startedAt: 1_000,
      completedAt: 61_000,
      typicalMs: 60_000,
    },
  ]);

  cur = {
    ...OPEN,
    headSha: "b",
    jobs: [{ name: "CI / gate", state: "pending", startedAt: 90_000 }],
  };
  await poller.tick();
  expect(emitted[1]!.jobs).toEqual([
    { name: "CI / gate", state: "pending", startedAt: 90_000, typicalMs: 60_000 },
  ]);
});

test("skips sessions with no branch or no forge", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: null }); // no branch
  store.create({ ...baseSession, repoPath: "/no-forge" }); // forge resolves null
  const emitted: unknown[] = [];
  const poller = new PrPoller(
    store,
    (repo) => (repo === "/no-forge" ? null : forgeReturning(() => OPEN)),
    (id, git) => emitted.push({ id, git }),
  );

  await poller.tick();
  expect(emitted).toHaveLength(0);
  expect(poller.snapshot()).toEqual({});
});

test("keeps the last cached value when prStatus throws", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const emitted: unknown[] = [];
  let fail = false;
  const poller = new PrPoller(
    store,
    () =>
      forgeReturning(() => {
        if (fail) throw new Error("gh down");
        return OPEN;
      }),
    (id, git) => emitted.push({ id, git }),
  );

  await poller.tick();
  expect(emitted).toHaveLength(1);
  fail = true;
  await poller.tick(); // transient failure → no emit, snapshot intact
  expect(emitted).toHaveLength(1);
  expect(poller.snapshot()[s.id]?.state).toBe("open");
});

test("does not restore or emit git state when a session is archived during its poll", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  let markStarted!: () => void;
  let resolveStatus!: (status: PrStatus) => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const status = new Promise<PrStatus>((resolve) => (resolveStatus = resolve));
  const forge = forgeReturning(() => OPEN);
  forge.prStatus = async () => {
    markStarted();
    return status;
  };
  const emitted: GitState[] = [];
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, git) => emitted.push(git),
  );

  const tick = poller.tick();
  await started;
  store.archive(s.id);
  resolveStatus(OPEN);
  await tick;

  expect(store.listSessionGitCache()[s.id]).toBeUndefined();
  expect(poller.snapshot()[s.id]).toBeUndefined();
  expect(emitted).toEqual([]);
});

test("snapshot/set/drop manage the cache", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => OPEN),
    () => {},
  );

  poller.set(s.id, { ...NONE, kind: "github" });
  expect(poller.snapshot()[s.id]?.state).toBe("none");
  expect(store.listSessionGitCache()[s.id]?.state).toBe("none");
  poller.drop(s.id);
  expect(poller.snapshot()[s.id]).toBeUndefined();
  expect(store.listSessionGitCache()[s.id]).toBeUndefined();
});

test("restart hydrates prior PR identity and accepts its unreachable terminal transition", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  let cur: PrStatus = OPEN;
  const beforeRestart = new PrPoller(
    store,
    () => forgeReturning(() => cur),
    () => {},
  );
  await beforeRestart.tick();
  expect(store.listSessionGitCache()[s.id]?.state).toBe("open");

  cur = {
    state: "merged",
    number: 7,
    checks: "success",
    headSha: "remote-final-head",
    deployConfigured: false,
  };
  const afterRestart = new PrPoller(
    store,
    () => forgeReturning(() => cur),
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => false,
  );

  expect(afterRestart.snapshot()[s.id]?.state).toBe("open");
  await afterRestart.tick();
  expect(afterRestart.snapshot()[s.id]).toMatchObject({ state: "merged", number: 7 });
  expect(store.listSessionGitCache()[s.id]).toMatchObject({ state: "merged", number: 7 });
});

test("re-emits when checks or head SHA change on the same PR", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const emitted: { state: string; checks: string; headSha?: string }[] = [];
  let cur: PrStatus = {
    state: "open",
    number: 7,
    checks: "pending",
    headSha: "aaa",
    deployConfigured: false,
  };
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => cur),
    (_id, git) => emitted.push({ state: git.state, checks: git.checks, headSha: git.headSha }),
  );
  await poller.tick(); // first emit
  cur = { ...cur, checks: "success" };
  await poller.tick(); // checks changed → emit
  cur = { ...cur, headSha: "bbb" };
  await poller.tick(); // head changed → emit
  await poller.tick(); // unchanged → no emit
  expect(emitted.map((e) => e.checks)).toEqual(["pending", "success", "success"]);
  expect(emitted.map((e) => e.headSha)).toEqual(["aaa", "aaa", "bbb"]);
});

const tick = () => new Promise((r) => setTimeout(r, 0));

test("pollSession emits for one session without a full sweep", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const emitted: { id: string; state: string }[] = [];
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => OPEN),
    (id, git) => emitted.push({ id, state: git.state }),
    120_000,
    0, // no debounce delay in tests
  );

  poller.pollSession(s.id);
  await tick();
  expect(emitted).toEqual([{ id: s.id, state: "open" }]);

  poller.pollSession(s.id); // unchanged → no new emit
  await tick();
  expect(emitted).toHaveLength(1);
});

test("pollSession coalesces a burst into a single poll", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  let calls = 0;
  const poller = new PrPoller(
    store,
    () =>
      forgeReturning(() => {
        calls++;
        return OPEN;
      }),
    () => {},
    120_000,
    5,
  );

  poller.pollSession(s.id);
  poller.pollSession(s.id);
  poller.pollSession(s.id);
  await new Promise((r) => setTimeout(r, 20));
  expect(calls).toBe(1);
});

test("pollSession ignores archived/unknown sessions", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  store.archive(s.id);
  const emitted: unknown[] = [];
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => OPEN),
    (id, git) => emitted.push({ id, git }),
    120_000,
    0,
  );

  poller.pollSession(s.id);
  poller.pollSession("nope");
  await tick();
  expect(emitted).toHaveLength(0);
});

test("pollNow resolves only once the fresh PR state is cached", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const forge = forgeReturning(() => OPEN);
  forge.prStatus = async () => {
    await gate;
    return OPEN;
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    0,
  );

  let done = false;
  const p = poller.pollNow(s.id).then(() => (done = true));
  await tick();
  expect(done).toBe(false);
  release();
  await p;
  expect(poller.get(s.id)?.state).toBe("open");
});

test("pollNow cancels a pending debounced pollSession", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  let calls = 0;
  const poller = new PrPoller(
    store,
    () =>
      forgeReturning(() => {
        calls++;
        return OPEN;
      }),
    () => {},
    120_000,
    5,
  );

  poller.pollSession(s.id);
  await poller.pollNow(s.id);
  await new Promise((r) => setTimeout(r, 20));
  expect(calls).toBe(1);
});

test("pollNow re-polls even while an older poll for the session is in flight", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  let cur = NONE;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  const forge = forgeReturning(() => cur);
  forge.prStatus = async () => {
    const snap = cur; // the in-flight poll started before the PR existed
    if (first) {
      first = false;
      await gate;
    }
    return snap;
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    0,
  );

  poller.pollSession(s.id); // stale poll: reads NONE, then stalls
  await tick();
  cur = OPEN; // agent runs `gh pr create`
  const p = poller.pollNow(s.id);
  release();
  await p;
  expect(poller.get(s.id)?.state).toBe("open");
});

test("pollNow ignores archived/unknown sessions", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  store.archive(s.id);
  let calls = 0;
  const poller = new PrPoller(
    store,
    () =>
      forgeReturning(() => {
        calls++;
        return OPEN;
      }),
    () => {},
    120_000,
    0,
  );
  await poller.pollNow(s.id);
  await poller.pollNow("nope");
  expect(calls).toBe(0);
});

test("emits when only the latest review changes", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const emitted: { id: string; git: any }[] = [];
  let cur: PrStatus = { state: "open", number: 7, checks: "success", deployConfigured: false };
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => cur),
    (id, git) => emitted.push({ id, git }),
  );

  await poller.tick();
  expect(emitted.length).toBe(1);

  // same state/number/checks/headSha, but a new human review lands
  cur = { ...cur, latestReview: { state: "changes_requested", author: "bob", submittedAt: 1000 } };
  await poller.tick();
  expect(emitted.length).toBe(2);
  expect(emitted[1]!.git.latestReview.state).toBe("changes_requested");

  await poller.tick(); // unchanged → no new emit
  expect(emitted.length).toBe(2);
});

test("emits when only mergeStateStatus changes (blocked → unstable)", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const emitted: { id: string; git: any }[] = [];
  let cur: PrStatus = {
    state: "open",
    number: 7,
    checks: "failure",
    headSha: "abc",
    mergeStateStatus: "blocked",
    deployConfigured: false,
  };
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => cur),
    (id, git) => emitted.push({ id, git }),
  );

  await poller.tick();
  expect(emitted.length).toBe(1);

  // required check passes → merge now allowed, but checks rollup + headSha unchanged
  cur = { ...cur, mergeStateStatus: "unstable" };
  await poller.tick();
  expect(emitted.length).toBe(2);
  expect(emitted[1]!.git.mergeStateStatus).toBe("unstable");

  await poller.tick(); // unchanged → no new emit
  expect(emitted.length).toBe(2);
});

test("emits when only isDraft changes (true → false)", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const emitted: { id: string; git: any }[] = [];
  let cur: PrStatus = {
    state: "open",
    number: 7,
    checks: "success",
    headSha: "abc",
    isDraft: true,
    deployConfigured: false,
  };
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => cur),
    (id, git) => emitted.push({ id, git }),
  );

  await poller.tick();
  expect(emitted.length).toBe(1);

  // draft marked ready-for-review → Merge un-blocks, but no other field changes
  cur = { ...cur, isDraft: false };
  await poller.tick();
  expect(emitted.length).toBe(2);
  expect(emitted[1]!.git.isDraft).toBe(false);

  await poller.tick(); // unchanged → no new emit
  expect(emitted.length).toBe(2);
});

test("emits when only mergeable changes (false → true)", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const emitted: { id: string; git: any }[] = [];
  let cur: PrStatus = {
    state: "open",
    number: 7,
    checks: "success",
    headSha: "abc",
    mergeable: false,
    deployConfigured: false,
  };
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => cur),
    (id, git) => emitted.push({ id, git }),
  );

  await poller.tick();
  expect(emitted.length).toBe(1);

  // conflict resolved via a base-branch change — mergeable flips without a new head commit
  cur = { ...cur, mergeable: true };
  await poller.tick();
  expect(emitted.length).toBe(2);
  expect(emitted[1]!.git.mergeable).toBe(true);

  await poller.tick(); // unchanged → no new emit
  expect(emitted.length).toBe(2);
});

function forgeByBranch(byBranch: Record<string, PrStatus>): GitForge {
  return {
    kind: "github",
    slug: "o/r",
    mergeMethod: "squash",
    deployWorkflow: null,
    listIssues: async () => [],
    listPullRequests: async () => [],
    listBacklogCounts: async () => EMPTY_BACKLOG_COUNTS,
    prStatus: async (head: string) => byBranch[head] ?? NONE,
    openPr: async () => NONE,
    merge: async () => {},
    redeploy: async () => {},
    postReview: async () => ({}),
    defaultBranch: async () => "main",
  };
}

test("reconciles to the live worktree branch when the stored branch has no PR", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession); // stored branch shepherd/x has no PR
  const emitted: { id: string; state: string; number?: number }[] = [];
  let reconcileCalls = 0;
  const poller = new PrPoller(
    store,
    () => forgeByBranch({ "shepherd/renamed": OPEN }), // PR lives on the renamed branch
    (id, git) => emitted.push({ id, state: git.state, number: git.number }),
    120_000,
    1000,
    async (sess) => {
      reconcileCalls++;
      expect(sess.id).toBe(s.id);
      return "shepherd/renamed"; // agent renamed the worktree branch
    },
  );

  await poller.tick();
  expect(reconcileCalls).toBe(1);
  expect(emitted).toEqual([{ id: s.id, state: "open", number: 7 }]);
});

test("does not reconcile when the stored branch already has a PR", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  let reconcileCalls = 0;
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => OPEN),
    () => {},
    120_000,
    1000,
    async () => {
      reconcileCalls++;
      return "shepherd/renamed";
    },
  );

  await poller.tick();
  expect(reconcileCalls).toBe(0); // stored branch matched → no reconcile attempt
});

test("leaves state none when reconcile finds no other branch", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const emitted: { state: string }[] = [];
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => NONE),
    (_id, git) => emitted.push({ state: git.state }),
    120_000,
    1000,
    async () => null, // nothing to adopt
  );

  await poller.tick();
  expect(emitted).toEqual([{ state: "none" }]);
  expect(poller.snapshot()[s.id]?.state).toBe("none");
});

const OPEN_PENDING: PrStatus = {
  state: "open",
  number: 1,
  checks: "pending",
  deployConfigured: false,
};

// Worst-of rollup already "failure" (one check failed) but jobs still running.
// mergeable + mergeStateStatus are settled so the ONLY transient trigger is
// runningChecks — proving isTransientOpen keys on it.
const OPEN_FAILING_RUNNING: PrStatus = {
  state: "open",
  number: 1,
  checks: "failure",
  runningChecks: ["verify / test"],
  mergeable: true,
  mergeStateStatus: "clean",
  deployConfigured: false,
};

const MERGED: PrStatus = {
  state: "merged",
  number: 344,
  checks: "success",
  headSha: "deadbee",
  deployConfigured: false,
};

test("discards a merged PR whose head commit isn't on this session's branch (name collision)", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const emitted: { state: string; number?: number }[] = [];
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => MERGED), // a stale, name-matched merged PR
    (_id, git) => emitted.push({ state: git.state, number: git.number }),
    120_000,
    1000,
    async () => null, // no other branch to adopt
    15_000,
    () => false, // head commit does NOT belong to this session's branch
  );

  await poller.tick();
  // the false MERGED is dropped to none — the row stays in "active", not "merged"
  expect(emitted).toEqual([{ state: "none", number: undefined }]);
  expect(poller.snapshot()[s.id]?.state).toBe("none");
});

test("keeps a merged PR whose head commit is on this session's branch", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const emitted: { state: string; number?: number }[] = [];
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => MERGED),
    (_id, git) => emitted.push({ state: git.state, number: git.number }),
    120_000,
    1000,
    async () => null,
    15_000,
    () => true, // genuinely this session's own merged PR
  );

  await poller.tick();
  expect(emitted).toEqual([{ state: "merged", number: 344 }]);
});

test("keeps a merged PR when ownership is unknowable (null) rather than hiding it", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const emitted: { state: string }[] = [];
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => MERGED),
    (_id, git) => emitted.push({ state: git.state }),
    120_000,
    1000,
    async () => null,
    15_000,
    () => null, // bad worktree / git error → don't mask a real merge
  );

  await poller.tick();
  expect(emitted).toEqual([{ state: "merged" }]);
});

test("never runs the ownership check for an open PR (name match is current)", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  let ownsCalls = 0;
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => OPEN),
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => {
      ownsCalls++;
      return false;
    },
  );

  await poller.tick();
  expect(ownsCalls).toBe(0); // open PRs are inherently the live one — no guard needed
});

test("applies the ownership guard to an adopted live branch's terminal PR too", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession); // stored branch shepherd/x has no PR
  const emitted: { state: string; number?: number }[] = [];
  const poller = new PrPoller(
    store,
    // stored branch → none, forcing reconcile; adopted branch → a stale merged PR
    () => forgeByBranch({ "shepherd/renamed": MERGED }),
    (_id, git) => emitted.push({ state: git.state, number: git.number }),
    120_000,
    1000,
    async () => "shepherd/renamed", // agent renamed the worktree branch
    15_000,
    () => false, // the adopted branch's merged head isn't this session's commit
  );

  await poller.tick();
  // the reused-name merged hit on the adopted branch is rejected, not re-introduced
  expect(emitted).toEqual([{ state: "none", number: undefined }]);
  expect(poller.snapshot()[s.id]?.state).toBe("none");
});

test("fast tick re-polls only open PRs — accelerating in-flight CI", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" }); // open PR (CI running)
  store.create({ ...baseSession, branch: "shepherd/b" }); // merged → settled
  const polled: string[] = [];
  const byBranch: Record<string, PrStatus> = {
    "shepherd/a": OPEN_PENDING,
    "shepherd/b": { state: "merged", number: 2, checks: "success", deployConfigured: false },
  };
  const forge: GitForge = {
    ...forgeByBranch(byBranch),
    prStatus: async (head: string) => {
      polled.push(head);
      return byBranch[head] ?? NONE;
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );

  await poller.tick(); // warm the cache (both branches polled)
  polled.length = 0;
  elapseFastInterval(poller);
  await poller.fastTick(); // only the open PR is re-polled on the fast cadence
  expect(polled).toEqual(["shepherd/a"]);
});

test("fastTick reads transient heads in one prStatusMany, never the open-PR batch (a, #2799)", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  store.create({ ...baseSession, branch: "shepherd/b" });
  const { forge, stats } = forgeWithBatch({
    "shepherd/a": OPEN_PENDING,
    "shepherd/b": OPEN_PENDING,
  });
  const lookups: string[][] = [];
  forge.prStatusMany = async (heads) => {
    lookups.push(heads);
    return new Map(heads.map((h) => [h, OPEN_PENDING]));
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );

  await poller.tick(); // seed cache (both open+transient) + transientSince
  stats.list = 0;
  stats.count = 0;
  stats.prStatus = 0;
  lookups.length = 0;
  await Bun.sleep(2); // a prefetch stamped in the same ms as the last poll is discarded
  elapseFastInterval(poller);
  await poller.fastTick();
  expect(stats.count).toBe(0); // no count-gate probe on the fast path
  expect(stats.list).toBe(0); // no open-PR batch
  expect(stats.prStatus).toBe(0); // no per-PR fan-out
  expect(lookups).toEqual([["shepherd/a", "shepherd/b"]]);
});

test("fastTick falls back to per-session for a single eligible PR — count<2 (b)", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  const { forge, stats } = forgeWithBatch(
    { "shepherd/a": OPEN_PENDING },
    { prStatusByBranch: { "shepherd/a": OPEN_PENDING } },
  );
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );

  await poller.tick();
  stats.list = 0;
  stats.count = 0;
  stats.prStatus = 0;
  elapseFastInterval(poller);
  await poller.fastTick();
  expect(stats.count).toBe(0); // count<2 short-circuits before the probe
  expect(stats.list).toBe(0);
  expect(stats.prStatus).toBe(1); // lone eligible → per-session
});

test.each([
  [{ stewardWatching: false, approvals: "pending" }, 1],
  [{ stewardWatching: false, approvals: "failure" }, 1],
  [{ stewardWatching: false, codeReview: "pending" }, 1],
  [{ stewardWatching: true, approvals: "success" }, 0],
] as const)(
  "fastTick re-polls an idle session's green PR while a Claude check is in flight (#4145): %o",
  async (claudeShip, polls) => {
    const store = new SessionStore(":memory:");
    const s = store.create({ ...baseSession, branch: "shepherd/a" });
    store.update(s.id, { status: "idle" }); // a full-auto session waiting on the train
    const green: PrStatus = {
      state: "open",
      number: 1,
      checks: "success",
      mergeable: true,
      mergeStateStatus: "clean",
      deployConfigured: false,
      claudeShip,
    };
    const { forge, stats } = forgeWithBatch(
      { "shepherd/a": green },
      { prStatusByBranch: { "shepherd/a": green } },
    );
    const poller = new PrPoller(
      store,
      () => forge,
      () => {},
    );

    await poller.tick();
    stats.prStatus = 0;
    elapseFastInterval(poller);
    await poller.fastTick();
    expect(stats.prStatus).toBe(polls);
  },
);

test("fastTick keeps re-polling an open PR whose CI failed but still has running jobs", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  const { forge, stats } = forgeWithBatch(
    { "shepherd/a": OPEN_FAILING_RUNNING },
    { prStatusByBranch: { "shepherd/a": OPEN_FAILING_RUNNING } },
  );
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );

  await poller.tick();
  stats.prStatus = 0;
  elapseFastInterval(poller);
  await poller.fastTick();
  // Transient purely via runningChecks (merge state settled) → still fast-polled.
  expect(stats.prStatus).toBe(1);
});

test("fastTick fans out O(eligible) per-session across singleton repos, no cap (c)", async () => {
  const store = new SessionStore(":memory:");
  const REPOS = 10; // exceeds the old fastBatch=8 cap → proves no cap remains
  const forges: Record<string, GitForge> = {};
  let prStatusCalls = 0;
  let listCalls = 0;
  for (let i = 0; i < REPOS; i++) {
    const repoPath = `/r${i}`;
    store.create({ ...baseSession, repoPath, branch: `shepherd/${i}` });
    const { forge } = forgeWithBatch(
      { [`shepherd/${i}`]: OPEN_PENDING },
      { slug: `o/r${i}`, prStatusByBranch: { [`shepherd/${i}`]: OPEN_PENDING } },
    );
    forges[repoPath] = {
      ...forge,
      prStatus: async () => {
        prStatusCalls++;
        return OPEN_PENDING;
      },
      listOpenPrStatuses: async () => {
        listCalls++;
        return new Map();
      },
    };
  }
  const poller = new PrPoller(
    store,
    (rp) => forges[rp] ?? null,
    () => {},
  );

  await poller.tick();
  prStatusCalls = 0;
  listCalls = 0;
  elapseFastInterval(poller);
  await poller.fastTick();
  expect(prStatusCalls).toBe(REPOS); // every singleton repo polled per-session in one tick
  expect(listCalls).toBe(0); // count<2 each → never batched
});

test("fastTick covers all eligible PRs of one repo in a single tick — no rotation (d)", async () => {
  const store = new SessionStore(":memory:");
  const open: Record<string, PrStatus> = {};
  for (let i = 0; i < 10; i++) open[`shepherd/${i}`] = { ...OPEN_PENDING, number: i + 1 };
  for (let i = 0; i < 10; i++) store.create({ ...baseSession, branch: `shepherd/${i}` });
  const { forge, stats } = forgeWithBatch(open);
  let lookups = 0;
  forge.prStatusMany = async (heads) => {
    lookups++;
    return new Map(heads.map((h) => [h, open[h]!]));
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );

  await poller.tick();
  stats.list = 0;
  stats.prStatus = 0;
  lookups = 0;
  await Bun.sleep(2); // a prefetch stamped in the same ms as the last poll is discarded
  elapseFastInterval(poller);
  await poller.fastTick();
  expect(lookups).toBe(1); // one head lookup covers all 10 (old code rotated 8/tick)
  expect(stats.list).toBe(0);
  expect(stats.prStatus).toBe(0);
});

test("serializes a targeted poll behind a sweep — one gh at a time", async () => {
  const store = new SessionStore(":memory:");
  for (let i = 0; i < 3; i++) store.create({ ...baseSession, branch: `shepherd/${i}` });
  let active = 0;
  let maxActive = 0;
  const forge: GitForge = {
    ...forgeByBranch({}),
    prStatus: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return OPEN_PENDING;
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    0, // fire the targeted poll immediately so it races the sweep
  );

  const sweep = poller.tick();
  poller.pollSession(store.list({ activeOnly: true })[0]!.id); // races the in-flight sweep
  await sweep;
  await new Promise((r) => setTimeout(r, 30)); // let the debounced targeted poll drain
  expect(maxActive).toBe(1); // never two `gh` calls in flight at once
});

// ── warm() / rateLimited() cadence gating ─────────────────────────────────────

test("fastTick under rateLimited() skips — the full sweep keeps REST polling (#2660)", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  let calls = 0;
  let rl = false;
  const forge: GitForge = {
    ...forgeByBranch({}),
    prStatus: async () => {
      calls++;
      return OPEN_PENDING;
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true, // warm
    () => rl,
  );
  await poller.tick(); // cache one open PR (rl=false so tick runs)
  calls = 0;
  rl = true; // engage the rate-limit gate
  await poller.fastTick();
  expect(calls).toBe(0); // rateLimited → no fast re-poll; REST fallbacks cost a multiple of GraphQL
  expect(poller.snapshot()).toBeDefined(); // cache untouched
});

test("fastTick skips when warm() is false and runs when warm & not limited", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  let calls = 0;
  let warm = true;
  const forge: GitForge = {
    ...forgeByBranch({}),
    prStatus: async () => {
      calls++;
      return OPEN_PENDING;
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => warm,
    () => false,
  );
  await poller.tick(); // cache one open PR
  calls = 0;
  warm = false;
  await poller.fastTick();
  expect(calls).toBe(0); // not warm → skipped
  warm = true;
  elapseFastInterval(poller);
  await poller.fastTick();
  expect(calls).toBe(1); // warm & not limited → runs
});

test("tick runs every call when warm() is true", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  let calls = 0;
  const poller = new PrPoller(
    store,
    () =>
      forgeReturning(() => {
        calls++;
        return OPEN;
      }),
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true, // warm
    () => false,
  );
  await poller.tick();
  await poller.tick();
  expect(calls).toBe(2);
});

test("tick when not warm runs once then skips within idleIntervalMs", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  let calls = 0;
  const poller = new PrPoller(
    store,
    () =>
      forgeReturning(() => {
        calls++;
        return OPEN;
      }),
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => false, // not warm
    () => false,
    600_000, // large idleIntervalMs → second call is throttled out
  );
  await poller.tick();
  expect(calls).toBe(1); // first sweep proceeds and stamps lastFullSweepAt
  await poller.tick();
  expect(calls).toBe(1); // within idle window → skipped
});

test("tick when not warm runs again with idleIntervalMs 0", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  let calls = 0;
  const poller = new PrPoller(
    store,
    () =>
      forgeReturning(() => {
        calls++;
        return OPEN;
      }),
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => false, // not warm
    () => false,
    0, // no idle throttle → every call sweeps
  );
  await poller.tick();
  await poller.tick();
  expect(calls).toBe(2);
});

test("tick under rateLimited() skips GraphQL batches but still polls sessions", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  let calls = 0;
  let batchCalls = 0;
  const forge: GitForge = {
    ...forgeReturning(() => {
      calls++;
      return OPEN;
    }),
    countOpenPrs: async () => {
      batchCalls++;
      return 1;
    },
    listOpenPrSnapshot: async () => {
      batchCalls++;
      return { prs: [], statuses: new Map(), capped: false };
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true, // warm
    () => true, // but rate limited
  );
  await poller.tick();
  expect(calls).toBe(1);
  expect(batchCalls).toBe(0);
});

test("tick under rateLimited() leaves terminal and done-without-PR sessions alone (#2834)", async () => {
  const store = new SessionStore(":memory:");
  const merged = store.create({ ...baseSession, name: "m", branch: "shepherd/m" });
  const done = store.create({ ...baseSession, name: "d", branch: "shepherd/d" });
  const live = store.create({ ...baseSession, name: "l", branch: "shepherd/l" });
  store.update(done.id, { status: "done" });
  let limited = false;
  const polled: string[] = [];
  const forge: GitForge = {
    ...forgeReturning(() => OPEN),
    prStatus: async (branch: string) => {
      polled.push(branch);
      if (limited) return OPEN;
      return branch === "shepherd/m"
        ? { state: "merged", number: 3, checks: "none", deployConfigured: false }
        : branch === "shepherd/l"
          ? OPEN
          : { state: "none", checks: "none", deployConfigured: false };
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true,
    () => limited,
  );
  await poller.tick();
  expect(poller.snapshot()[merged.id]?.state).toBe("merged");
  polled.length = 0;
  limited = true;
  await poller.tick();
  expect(polled).toEqual(["shepherd/l"]); // merged + done/no-PR cause no fallback reads
  expect(poller.snapshot()[merged.id]?.state).toBe("merged");
  expect(poller.snapshot()[live.id]?.state).toBe("open");
});

test("prunes cache entries for sessions no longer active", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => OPEN),
    () => {},
  );

  await poller.tick();
  expect(poller.snapshot()[s.id]?.state).toBe("open");
  store.archive(s.id);
  await poller.tick(); // session no longer active → pruned
  expect(poller.snapshot()[s.id]).toBeUndefined();
});

// ── trustsTerminal unit tests ─────────────────────────────────────────────────

test("trustsTerminal: signal (a) cold cache + marked + same number → true", () => {
  expect(
    trustsTerminal(
      undefined,
      { kind: "github", state: "merged", number: 42, checks: "none", deployConfigured: false },
      true,
      42,
    ),
  ).toBe(true);
});

test("trustsTerminal: marked + different-number terminal → false (falls to prev-cache path)", () => {
  expect(
    trustsTerminal(
      undefined,
      { kind: "github", state: "merged", number: 99, checks: "success", deployConfigured: false },
      true,
      42,
    ),
  ).toBe(false);
});

test("trustsTerminal: marked + markedNumber null + terminal, no prev → false", () => {
  expect(
    trustsTerminal(
      undefined,
      { kind: "github", state: "merged", number: 7, checks: "success", deployConfigured: false },
      true,
      null,
    ),
  ).toBe(false);
});

test("trustsTerminal: marked but state none → false (terminal-state gate)", () => {
  const noneState = {
    kind: "github" as const,
    state: "none" as const,
    checks: "none" as const,
    deployConfigured: false,
  };
  expect(trustsTerminal(undefined, noneState, true, 42)).toBe(false);
});

test("trustsTerminal: marked but state open (non-terminal) → false (terminal-state gate)", () => {
  expect(
    trustsTerminal(
      undefined,
      { kind: "github", state: "open", number: 7, checks: "pending", deployConfigured: false },
      true,
      7,
    ),
  ).toBe(false);
});

test("trustsTerminal: signal (b) prev open #7, raw merged #7, unmarked → true", () => {
  expect(
    trustsTerminal(
      { kind: "github", state: "open", number: 7, checks: "pending", deployConfigured: false },
      { kind: "github", state: "merged", number: 7, checks: "success", deployConfigured: false },
      false,
      null,
    ),
  ).toBe(true);
});

test("trustsTerminal: no prev, raw merged #7, unmarked → false", () => {
  expect(
    trustsTerminal(
      undefined,
      { kind: "github", state: "merged", number: 7, checks: "success", deployConfigured: false },
      false,
      null,
    ),
  ).toBe(false);
});

test("trustsTerminal: prev none, raw merged #7, unmarked → false", () => {
  expect(
    trustsTerminal(
      { kind: "github", state: "none", checks: "none", deployConfigured: false },
      { kind: "github", state: "merged", number: 7, checks: "success", deployConfigured: false },
      false,
      null,
    ),
  ).toBe(false);
});

test("trustsTerminal: prev open #7, raw merged #8 (mismatched number), unmarked → false", () => {
  expect(
    trustsTerminal(
      { kind: "github", state: "open", number: 7, checks: "pending", deployConfigured: false },
      { kind: "github", state: "merged", number: 8, checks: "success", deployConfigured: false },
      false,
      null,
    ),
  ).toBe(false);
});

test("trustsTerminal: signal (c) no prev, terminal created at/after the session → true", () => {
  expect(
    trustsTerminal(
      undefined,
      {
        kind: "github",
        state: "merged",
        number: 7,
        checks: "success",
        createdAt: 2_000,
        deployConfigured: false,
      },
      false,
      null,
      2_000,
    ),
  ).toBe(true);
});

test("trustsTerminal: signal (c) no prev, terminal created BEFORE the session → false", () => {
  expect(
    trustsTerminal(
      undefined,
      {
        kind: "github",
        state: "merged",
        number: 7,
        checks: "success",
        createdAt: 1_999,
        deployConfigured: false,
      },
      false,
      null,
      2_000,
    ),
  ).toBe(false);
});

test("trustsTerminal: signal (c) needs a forge createdAt — absent → false (fail-closed)", () => {
  expect(
    trustsTerminal(
      undefined,
      { kind: "github", state: "merged", number: 7, checks: "success", deployConfigured: false },
      false,
      null,
      2_000,
    ),
  ).toBe(false);
});

test("trustsTerminal: a cached identity outranks the temporal proof (mismatched number → false)", () => {
  expect(
    trustsTerminal(
      { kind: "github", state: "open", number: 7, checks: "pending", deployConfigured: false },
      {
        kind: "github",
        state: "merged",
        number: 8,
        checks: "success",
        createdAt: 9_000,
        deployConfigured: false,
      },
      false,
      null,
      2_000,
    ),
  ).toBe(false);
});

test("trustsTerminal: prev with no identity (state none) still reaches the temporal proof", () => {
  expect(
    trustsTerminal(
      { kind: "github", state: "none", checks: "none", deployConfigured: false },
      {
        kind: "github",
        state: "merged",
        number: 7,
        checks: "success",
        createdAt: 9_000,
        deployConfigured: false,
      },
      false,
      null,
      2_000,
    ),
  ).toBe(true);
});

// ── refresh integration tests ─────────────────────────────────────────────────
test("refresh signal (c): cold cache + ownsPr=false, PR opened after the session → merged", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const emitted: { state: string; number?: number }[] = [];
  const poller = new PrPoller(
    store,
    () =>
      forgeReturning(() => ({
        state: "merged",
        number: 7,
        checks: "success",
        headSha: "remote-final-head",
        // The session was just created, so a PR opened "now" is at/after it.
        createdAt: store.get(s.id)!.createdAt,
        deployConfigured: false,
      })),
    (_id, git) => emitted.push({ state: git.state, number: git.number }),
    120_000,
    1000,
    async () => null,
    15_000,
    () => false, // ownsPr always false — the stale worktree can't reach the final head
  );

  await poller.tick();
  expect(emitted).toHaveLength(1);
  expect(emitted[0]!.state).toBe("merged"); // NOT "none"
  expect(poller.snapshot()[s.id]?.state).toBe("merged");
  expect(store.listSessionGitCache()[s.id]).toMatchObject({ state: "merged", number: 7 });
});

test("refresh signal (c): a terminal PR created BEFORE the session is still rejected to none", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const emitted: { state: string; number?: number }[] = [];
  const poller = new PrPoller(
    store,
    () =>
      forgeReturning(() => ({
        state: "merged",
        number: 7,
        checks: "success",
        headSha: "old-head",
        // A prior PR that merely reused this branch name.
        createdAt: store.get(s.id)!.createdAt - 1,
        deployConfigured: false,
      })),
    (_id, git) => emitted.push({ state: git.state, number: git.number }),
    120_000,
    1000,
    async () => null,
    15_000,
    () => false,
  );

  await poller.tick();
  expect(emitted).toHaveLength(1);
  expect(emitted[0]!.state).toBe("none");
  expect(poller.snapshot()[s.id]?.state).toBe("none");
});

test("refresh signal (b): prior-owned PR transitions to merged, bypasses guard when ownsPr=false", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession); // unmarked (mergingSince=null by default)
  const emitted: { state: string; number?: number }[] = [];
  let cur: PrStatus = OPEN; // number 7
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => cur),
    (_id, git) => emitted.push({ state: git.state, number: git.number }),
    120_000,
    1000,
    async () => null,
    15_000,
    () => false, // ownsPr always returns false
  );

  await poller.tick(); // first tick caches open #7 (emits #1)
  expect(emitted).toHaveLength(1);
  expect(emitted[0]!.state).toBe("open");

  // same PR number 7 now transitions to merged
  cur = {
    state: "merged",
    number: 7,
    checks: "success",
    headSha: "newsha",
    deployConfigured: false,
  };
  await poller.tick(); // prev cache owns #7, so trust the terminal result
  expect(emitted).toHaveLength(2);
  expect(emitted[1]!.state).toBe("merged"); // NOT "none"
  expect(emitted[1]!.number).toBe(7);
  expect(poller.snapshot()[s.id]?.state).toBe("merged");
});

test("refresh signal (a): cold cache + marked + markedNumber matches, ownsPr=false → merged passes through", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  // Mark the session as merge-train-flagged with the observed PR number BEFORE any poll
  store.update(s.id, { mergingSince: Date.now(), mergingTrainId: "t", mergingPrNumber: 344 });
  const emitted: { state: string; number?: number }[] = [];
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => MERGED), // number 344, headSha "deadbee"
    (_id, git) => emitted.push({ state: git.state, number: git.number }),
    120_000,
    1000,
    async () => null,
    15_000,
    () => false, // ownsPr always returns false
  );

  await poller.tick(); // cold cache, but marked → trust the terminal
  expect(emitted).toHaveLength(1);
  expect(emitted[0]!.state).toBe("merged"); // NOT "none"
  expect(emitted[0]!.number).toBe(344);
  expect(poller.snapshot()[s.id]?.state).toBe("merged");
});

// ── Task 3: activity-aware fast-sweep filter ───────────────────────────────────

/** Open PR that is stable-green: CI passed, mergeable, clean merge state — not transient. */
const OPEN_STABLE: PrStatus = {
  state: "open",
  number: 10,
  checks: "success",
  mergeable: true,
  mergeStateStatus: "clean",
  deployConfigured: false,
};

function clockedPoller(store: SessionStore, forge: GitForge, cache: GithubReadCache): PrPoller {
  return new PrPoller(
    store,
    () => forge,
    () => {},
    undefined,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => `${cache.contentKey("prs", forge.slug!)}|${cache.revision(forge.slug!)}`,
    cache,
  );
}

test("#2851: UNSTABLE without running checks is settled on the fast cadence", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  let polls = 0;
  const forge = forgeReturning(() => {
    polls++;
    return { ...OPEN_STABLE, checks: "failure", mergeStateStatus: "unstable" };
  });
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );
  await poller.tick();
  polls = 0;
  await poller.fastTick();
  expect(polls).toBe(0);
});

test("#2851: restart preserves an expired transient window even after unchanged slow reads", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  let now = 1_800_000_000_000;
  let polls = 0;
  const forge = forgeReturning(() => {
    polls++;
    return { ...OPEN_PENDING, headSha: "same-head" };
  });
  const cache = new GithubReadCache(store, { now: () => now });
  const before = clockedPoller(store, forge, cache);
  await before.tick();
  now += CI_FAST_MAX_MS;
  await before.tick(); // An unchanged read must not renew the first-observation stamp.
  const after = clockedPoller(store, forge, new GithubReadCache(store, { now: () => now }));
  polls = 0;
  await after.fastTick();
  expect(polls).toBe(0);
  await after.tick();
  polls = 0;
  await after.fastTick();
  expect(polls).toBe(0);
});

test("#2851: restart continues only the remainder of a transient window", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  let now = 1_800_000_000_000;
  let polls = 0;
  const forge = forgeReturning(() => {
    polls++;
    return { ...OPEN_PENDING, headSha: "same-head" };
  });
  const before = clockedPoller(store, forge, new GithubReadCache(store, { now: () => now }));
  await before.tick();
  now += 200_000;
  const after = clockedPoller(store, forge, new GithubReadCache(store, { now: () => now }));
  polls = 0;
  await after.fastTick();
  expect(polls).toBe(1);
  now += CI_FAST_MAX_MS - 200_000;
  await after.fastTick();
  expect(polls).toBe(1);
});

test.each(["session", "snapshot", "missing"] as const)(
  "#2851: a legacy warm cache seeds an expired window from %s provenance",
  async (provenance) => {
    const store = new SessionStore(":memory:");
    const s = store.create(baseSession);
    let now = 1_800_000_000_000;
    const cached = openGit({ headSha: "same-head" });
    store.putSessionGitCache(s.id, cached);
    const cache = new GithubReadCache(store, { now: () => now });
    if (provenance === "session") cache.put("session", "o/r", null, s.branch!, s.id);
    if (provenance === "snapshot")
      cache.put("prs", "o/r", null, {
        prs: [],
        statuses: new Map([[s.branch!, cached]]),
        capped: false,
      });
    now += CI_FAST_MAX_MS;
    let polls = 0;
    const forge = forgeReturning(() => {
      polls++;
      return cached;
    });
    const after = clockedPoller(store, forge, new GithubReadCache(store, { now: () => now }));
    await after.fastTick();
    expect(polls).toBe(0);
    await after.tick();
    polls = 0;
    await after.fastTick();
    expect(polls).toBe(0);
  },
);

test("#2851: dropping a session deletes its persisted transient stamp", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const forge = forgeReturning(() => OPEN_PENDING);
  const poller = clockedPoller(store, forge, new GithubReadCache(store));
  await poller.tick();
  expect(new GithubReadCache(store).get("transient", "o/r", s.id)).not.toBeNull();
  poller.drop(s.id);
  expect(new GithubReadCache(store).get("transient", "o/r", s.id)).toBeNull();
});

test.each(["done", "idle"] as const)(
  "#2851: %s sessions park unknown merge state but still follow running CI",
  async (sessionStatus) => {
    const store = new SessionStore(":memory:");
    const s = store.create(baseSession);
    store.update(s.id, { status: sessionStatus });
    let current: PrStatus = { ...OPEN_STABLE, mergeable: null, mergeStateStatus: "unknown" };
    let polls = 0;
    const forge = forgeReturning(() => {
      polls++;
      return current;
    });
    const poller = new PrPoller(
      store,
      () => forge,
      () => {},
    );
    await poller.tick();
    polls = 0;
    await poller.fastTick();
    expect(polls).toBe(0);
    current = { ...current, checks: "failure", runningChecks: ["ci"] };
    await poller.pollNow(s.id);
    polls = 0;
    elapseFastInterval(poller);
    await poller.fastTick();
    expect(polls).toBe(1);
  },
);

test("#2851: session-git updates reopen a transient window after a new push", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  let now = 1_800_000_000_000;
  let polls = 0;
  const forge = forgeReturning(() => {
    polls++;
    return { ...OPEN_PENDING, headSha: "new-head" };
  });
  const poller = clockedPoller(store, forge, new GithubReadCache(store, { now: () => now }));
  poller.set(s.id, openGit({ headSha: "old-head" }));
  now += CI_FAST_MAX_MS;
  await poller.fastTick();
  expect(polls).toBe(0);
  poller.set(s.id, openGit({ headSha: "new-head" }));
  await poller.fastTick();
  expect(polls).toBe(1);
});

test.each(["done", "idle"] as const)(
  "#2851: targeted %s poll observes an agent push despite a freshly settled snapshot",
  async (sessionStatus) => {
    const store = new SessionStore(":memory:");
    const s = store.create(baseSession);
    store.update(s.id, { status: sessionStatus });
    const settled = openGit({
      checks: "success",
      mergeable: true,
      mergeStateStatus: "clean",
      headSha: "old-head",
    });
    store.putSessionGitCache(s.id, settled);
    const cache = new GithubReadCache(store);
    cache.put("fingerprint", "o/r", null, {
      openIssues: 0,
      issuesUpdatedAt: "",
      openPrs: 1,
      prsUpdatedAt: "unchanged",
      ciState: "",
    });
    const key = cache.contentKey("prs", "o/r");
    cache.put("session", "o/r", key, s.branch!, s.id);
    cache.put("prs", "o/r", key, {
      prs: [],
      statuses: new Map([[s.branch!, settled]]),
      capped: false,
    });
    let completed = false;
    const heads: string[] = [];
    const forge = new GithubForge(
      "o/r",
      {},
      async (args) => {
        if (args[0] === "api" && args[1] === "user") return "alice";
        if (args[0] !== "pr" || !args.includes("--head"))
          throw new Error(`unexpected gh call: ${args}`);
        heads.push(args[args.indexOf("--head") + 1]!);
        return JSON.stringify([
          {
            number: 1,
            state: "OPEN",
            headRefOid: "new-head",
            baseRefName: "main",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            statusCheckRollup: [
              {
                name: "ci",
                status: completed ? "COMPLETED" : "IN_PROGRESS",
                conclusion: completed ? "SUCCESS" : null,
              },
            ],
          },
        ]);
      },
      undefined,
      undefined,
      cache,
    );
    const poller = clockedPoller(store, forge, cache);
    await poller.tick(); // Settled periodic polling still parks this unchanged PR.
    expect(heads).toHaveLength(0);
    poller.pollSession(s.id); // Agent finished its push; fingerprint and snapshot have not moved.
    await tick();
    expect(poller.get(s.id)).toMatchObject({ headSha: "new-head", checks: "pending" });
    completed = true;
    elapseFastInterval(poller);
    await poller.fastTick();
    expect(poller.get(s.id)).toMatchObject({ headSha: "new-head", checks: "success" });
    expect(heads).toEqual([s.branch!, s.branch!]);
  },
);

test("#2851: settled done sessions need at most one per-head read in ten minutes after restart", async () => {
  const store = new SessionStore(":memory:");
  const byBranch: Record<string, PrStatus> = {
    unstable: { ...OPEN_STABLE, checks: "failure", mergeStateStatus: "unstable" },
    unknown: { ...OPEN_STABLE, mergeable: null, mergeStateStatus: "unknown" },
    clean: OPEN_STABLE,
  };
  for (const branch of Object.keys(byBranch)) {
    const s = store.create({ ...baseSession, branch });
    store.update(s.id, { status: "done" });
  }
  let now = 1_800_000_000_000;
  const cache = new GithubReadCache(store, { now: () => now });
  cache.put("fingerprint", "o/r", null, {
    openIssues: 0,
    issuesUpdatedAt: "",
    openPrs: 3,
    prsUpdatedAt: "unchanged",
    ciState: "",
  });
  const polls: Record<string, number> = {};
  const forge = forgeByBranch(byBranch);
  forge.prStatus = async (head) => {
    polls[head] = (polls[head] ?? 0) + 1;
    return byBranch[head]!;
  };
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    await clockedPoller(store, forge, cache).tick();
    now += 600_000;
    const after = clockedPoller(store, forge, new GithubReadCache(store, { now: () => now }));
    for (const branch of Object.keys(byBranch)) polls[branch] = 0;
    await after.tick();
    for (let elapsed = 15_000; elapsed <= 600_000; elapsed += 15_000) {
      now += 15_000;
      await after.fastTick();
      if (elapsed % 120_000 === 0) await after.tick();
    }
    expect(polls).toEqual({ unstable: 0, unknown: 0, clean: 0 });
  } finally {
    clock.mockRestore();
  }
});

test("fastTick skips a stable-green open PR (not transient — parked)", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/stable" });
  let fastPolled = 0;
  const forge: GitForge = {
    ...forgeByBranch({}),
    prStatus: async () => {
      fastPolled++;
      return OPEN_STABLE;
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );

  await poller.tick(); // seed cache; also calls prStatus (fastPolled++)
  fastPolled = 0; // reset — only count fastTick polls
  await poller.fastTick(); // stable PR → not eligible → 0 polls
  expect(fastPolled).toBe(0);
});

test("fastTick polls a transient open PR (checks:pending)", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/pending-fast" });
  let fastPolled = 0;
  const forge: GitForge = {
    ...forgeByBranch({}),
    prStatus: async () => {
      fastPolled++;
      return OPEN_PENDING;
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );

  await poller.tick();
  fastPolled = 0;
  elapseFastInterval(poller);
  await poller.fastTick(); // pending → transient → eligible → polled
  expect(fastPolled).toBe(1);
});

test("fastTick parks a running-CI PR past CI_FAST_MAX_MS", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({ ...baseSession, branch: "shepherd/aged" });
  let fastPolled = 0;
  const forge: GitForge = {
    ...forgeByBranch({}),
    prStatus: async () => {
      fastPolled++;
      return OPEN_PENDING;
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true,
    () => false,
    300_000,
    300_000, // transientMaxMs
  );

  await poller.tick(); // seed cache + transientSince (since ≈ now)
  fastPolled = 0;

  // Age the transientSince entry past the running-CI cap
  const ts = (poller as any).transientSince as Map<string, { since: number; headSha?: string }>;
  ts.set(s.id, { since: Date.now() - CI_FAST_MAX_MS - 1, headSha: undefined });

  await poller.fastTick(); // aged out → parked → 0 polls
  expect(fastPolled).toBe(0);
});

test("headSha change restamps the transient window, making an aged-out PR eligible again", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({ ...baseSession, branch: "shepherd/pushed" });
  let cur: PrStatus = { ...OPEN_PENDING, headSha: "sha-aaa" };
  let fastPolled = 0;
  const forge: GitForge = {
    ...forgeByBranch({}),
    prStatus: async () => {
      fastPolled++;
      return cur;
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true,
    () => false,
    300_000,
    300_000, // transientMaxMs
  );

  await poller.tick(); // seed with sha-aaa

  // Age out the entry so fastTick would park it
  const ts = (poller as any).transientSince as Map<string, { since: number; headSha?: string }>;
  ts.set(s.id, { since: Date.now() - CI_FAST_MAX_MS - 1, headSha: "sha-aaa" });

  fastPolled = 0;
  await poller.fastTick(); // aged out → 0 polls
  expect(fastPolled).toBe(0);

  // New push: headSha changes → refresh() sees sha-bbb ≠ sha-aaa → restamps since
  cur = { ...OPEN_PENDING, headSha: "sha-bbb" };
  await poller.tick(); // tick re-stamps transientSince with since ≈ now
  fastPolled = 0;
  elapseFastInterval(poller);
  await poller.fastTick(); // fresh window → eligible → polled
  expect(fastPolled).toBe(1);
});

test("transientSince entry is deleted when a session is pruned in tick()", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({ ...baseSession, branch: "shepherd/prune-tick" });
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => OPEN_PENDING),
    () => {},
  );

  await poller.tick(); // seed cache + transientSince

  const ts = (poller as any).transientSince as Map<string, { since: number; headSha?: string }>;
  expect(ts.has(s.id)).toBe(true);

  store.archive(s.id);
  await poller.tick(); // session no longer active → pruned from cache + transientSince

  expect(ts.has(s.id)).toBe(false);
  expect(poller.snapshot()[s.id]).toBeUndefined();
});

test("transientSince entry is deleted on drop()", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({ ...baseSession, branch: "shepherd/prune-drop" });
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => OPEN_PENDING),
    () => {},
  );

  await poller.tick(); // seed transientSince

  const ts = (poller as any).transientSince as Map<string, { since: number; headSha?: string }>;
  expect(ts.has(s.id)).toBe(true);

  poller.drop(s.id);

  expect(ts.has(s.id)).toBe(false);
  expect(poller.snapshot()[s.id]).toBeUndefined();
});

// ── Task 2: per-repo batch full sweep (count-gate + bounds) ────────────────────

/** A forge double implementing the batch methods (`listOpenPrStatuses` /
 *  `countOpenPrs`). `openByBranch` / `prStatusByBranch` are read live on each call,
 *  so tests can mutate them between ticks. `stats` counts each path's calls. */
function forgeWithBatch(
  openByBranch: Record<string, PrStatus>,
  opts: {
    isFork?: boolean;
    count?: number;
    slug?: string;
    prStatusByBranch?: Record<string, PrStatus>;
  } = {},
): { forge: GitForge; stats: { list: number; count: number; prStatus: number } } {
  const stats = { list: 0, count: 0, prStatus: 0 };
  const forge: GitForge = {
    kind: "github",
    slug: opts.slug ?? "o/r",
    mergeMethod: "squash",
    deployWorkflow: null,
    isFork: opts.isFork,
    listIssues: async () => [],
    listPullRequests: async () => [],
    listBacklogCounts: async () => EMPTY_BACKLOG_COUNTS,
    prStatus: async (head: string) => {
      stats.prStatus++;
      return opts.prStatusByBranch?.[head] ?? NONE;
    },
    listOpenPrStatuses: async () => {
      stats.list++;
      return new Map(Object.entries(openByBranch));
    },
    countOpenPrs: async () => {
      stats.count++;
      return opts.count ?? Object.keys(openByBranch).length;
    },
    openPr: async () => NONE,
    merge: async () => {},
    redeploy: async () => {},
    postReview: async () => ({}),
    defaultBranch: async () => "main",
  };
  return { forge, stats };
}

test("batch hit: open PR served from batch, no per-session prStatus", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession); // branch shepherd/x
  store.create({ ...baseSession, branch: "shepherd/dummy" }); // second session — satisfies count≥2 floor
  const emitted: { id: string; state: string }[] = [];
  const { forge, stats } = forgeWithBatch({ "shepherd/x": OPEN, "shepherd/dummy": NONE });
  const poller = new PrPoller(
    store,
    () => forge,
    (id, git) => emitted.push({ id, state: git.state }),
  );

  await poller.tick();
  expect(emitted).toContainEqual({ id: s.id, state: "open" });
  expect(stats.prStatus).toBe(0);
  expect(stats.list).toBe(1);
});

test("O(repos): five sessions on one forge resolve via a single batch call", async () => {
  const store = new SessionStore(":memory:");
  for (let i = 0; i < 5; i++) store.create({ ...baseSession, branch: `shepherd/${i}` });
  const open: Record<string, PrStatus> = {};
  for (let i = 0; i < 5; i++) open[`shepherd/${i}`] = { ...OPEN, number: i + 1 };
  const emitted: string[] = [];
  const { forge, stats } = forgeWithBatch(open);
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, g) => emitted.push(g.state),
  );

  await poller.tick();
  expect(stats.list).toBe(1);
  expect(stats.prStatus).toBe(0);
  expect(emitted.filter((s) => s === "open").length).toBe(5);
});

test("fork mode never batches — falls back to per-session prStatus", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const { forge, stats } = forgeWithBatch(
    { "shepherd/x": OPEN },
    { isFork: true, prStatusByBranch: { "shepherd/x": OPEN } },
  );
  const emitted: string[] = [];
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, g) => emitted.push(g.state),
  );

  await poller.tick();
  expect(stats.list).toBe(0); // fork → never batched
  expect(stats.prStatus).toBe(1); // per-session fallback
  expect(emitted).toEqual(["open"]);
});

test("count-gate: over-ratio falls back to per-session, under-ratio batches", async () => {
  // over-ratio: 100 open PRs vs 2 sessions → 100 > 2×2=4 → per-session (ratio gate)
  {
    const store = new SessionStore(":memory:");
    store.create({ ...baseSession, branch: "shepherd/a" });
    store.create({ ...baseSession, branch: "shepherd/b" });
    const { forge, stats } = forgeWithBatch(
      {},
      { count: 100, prStatusByBranch: { "shepherd/a": OPEN, "shepherd/b": OPEN } },
    );
    const poller = new PrPoller(
      store,
      () => forge,
      () => {},
    );
    await poller.tick();
    expect(stats.count).toBe(1);
    expect(stats.list).toBe(0); // gate fails → no batch list
    expect(stats.prStatus).toBe(2); // per-session for both
  }
  // under-ratio: 1 open PR vs 2 sessions → 1 ≤ 2×2=4 → batch
  {
    const store = new SessionStore(":memory:");
    store.create({ ...baseSession, branch: "shepherd/a" });
    store.create({ ...baseSession, branch: "shepherd/b" });
    const { forge, stats } = forgeWithBatch(
      { "shepherd/a": OPEN, "shepherd/b": NONE },
      { count: 1 },
    );
    const poller = new PrPoller(
      store,
      () => forge,
      () => {},
    );
    await poller.tick();
    expect(stats.list).toBe(1);
    expect(stats.prStatus).toBe(0);
  }
});

test("merged transition: batch miss + prev-open → per-session confirm emits merged", async () => {
  const store = new SessionStore(":memory:");
  // dummy created FIRST so it is processed first in tick, shepherd/x last → emitted.at(-1) tracks shepherd/x
  store.create({ ...baseSession, branch: "shepherd/dummy" }); // second session — satisfies count≥2 floor
  store.create(baseSession); // shepherd/x
  const open: Record<string, PrStatus> = { "shepherd/x": OPEN, "shepherd/dummy": NONE }; // #7
  const prByBranch: Record<string, PrStatus> = {};
  const { forge, stats } = forgeWithBatch(open, { prStatusByBranch: prByBranch });
  const emitted: { state: string; number?: number }[] = [];
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, g) => emitted.push({ state: g.state, number: g.number }),
  );

  await poller.tick(); // batch hit open #7
  expect(emitted.at(-1)).toEqual({ state: "open", number: 7 });
  const before = stats.prStatus;

  // tick 2: batch miss + per-session reports merged #7 (prev open #7 → trustsTerminal)
  delete open["shepherd/x"];
  prByBranch["shepherd/x"] = {
    state: "merged",
    number: 7,
    checks: "success",
    headSha: "h7",
    deployConfigured: false,
  };
  await poller.tick();
  expect(stats.prStatus).toBe(before + 1); // exactly one confirm call
  expect(emitted.at(-1)?.state).toBe("merged");
});

test("stale-terminal guard under batch: reused-name merged dropped to none", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const open: Record<string, PrStatus> = { "shepherd/x": OPEN }; // #7
  const prByBranch: Record<string, PrStatus> = {};
  const { forge } = forgeWithBatch(open, { prStatusByBranch: prByBranch });
  const emitted: { state: string; number?: number }[] = [];
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, g) => emitted.push({ state: g.state, number: g.number }),
    120_000,
    1000,
    async () => null,
    15_000,
    () => false, // ownsPr false → reused-name terminal rejected
  );

  await poller.tick(); // open #7 cached
  delete open["shepherd/x"];
  prByBranch["shepherd/x"] = {
    state: "merged",
    number: 8,
    checks: "success",
    headSha: "x",
    deployConfigured: false,
  };
  await poller.tick(); // miss → confirm merged #8 (different number) → guard → none
  expect(emitted.at(-1)).toEqual({ state: "none", number: undefined });
  expect(poller.snapshot()[s.id]?.state).toBe("none");
});

test("rename present in batch adopted next sweep with no extra prStatus", async () => {
  const store = new SessionStore(":memory:");
  // dummy created FIRST (always in batch) so it never calls prStatus; shepherd/x SECOND
  store.create({ ...baseSession, branch: "shepherd/dummy" }); // satisfies count≥2 floor
  store.create(baseSession); // shepherd/x
  const open: Record<string, PrStatus> = { "shepherd/dummy": NONE }; // dummy always in batch; shepherd/x initially missing
  let live: string | null = null;
  const { forge, stats } = forgeWithBatch(open, { prStatusByBranch: {} });
  const emitted: { state: string; number?: number }[] = [];
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, g) => emitted.push({ state: g.state, number: g.number }),
    120_000,
    1000,
    async () => live,
  );

  await poller.tick(); // tick1: dummy batch hit (none); shepherd/x miss → one confirm (none) → reconcile null → none
  expect(stats.prStatus).toBe(1); // only shepherd/x called prStatus
  expect(emitted.at(-1)?.state).toBe("none"); // shepherd/x processed last

  // tick2 (within noneRecheckMs): rename visible + open PR present on renamed branch
  live = "shepherd/renamed";
  open["shepherd/renamed"] = OPEN;
  await poller.tick();
  expect(stats.prStatus).toBe(1); // adopted from batch — no extra GraphQL
  expect(emitted.at(-1)).toEqual({ state: "open", number: 7 });
});

test("rename via pollSession (per-session path) adopts the renamed branch", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const { forge } = forgeWithBatch({}, { prStatusByBranch: { "shepherd/renamed": OPEN } });
  const emitted: { state: string }[] = [];
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, g) => emitted.push({ state: g.state }),
    120_000,
    0, // no debounce
    async () => "shepherd/renamed",
  );

  poller.pollSession(s.id);
  await tick();
  expect(emitted.at(-1)).toEqual({ state: "open" });
});

test("cold-cache none: confirmed once then skipped within the recheck window", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession); // shepherd/x
  store.create({ ...baseSession, branch: "shepherd/dummy" }); // satisfies count≥2 floor; always hits batch → no prStatus
  const { forge, stats } = forgeWithBatch({ "shepherd/dummy": NONE }, { prStatusByBranch: {} });
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
  );

  await poller.tick(); // shepherd/x: prev null → confirm once → none cached; dummy: batch hit
  expect(stats.prStatus).toBe(1);
  await poller.tick(); // shepherd/x: within noneRecheckMs, prev none → no re-confirm; dummy: batch hit unchanged
  expect(stats.prStatus).toBe(1);
});

test("stuck-none heals after noneRecheckMs via a per-session re-confirm", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const prByBranch: Record<string, PrStatus> = {};
  const { forge } = forgeWithBatch({}, { prStatusByBranch: prByBranch });
  const emitted: { state: string }[] = [];
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, g) => emitted.push({ state: g.state }),
    120_000,
    1000,
    async () => null,
    15_000,
    () => true, // ownsPr true → keep the merge
    () => true,
    () => false,
    300_000,
    300_000,
    2, // batchOpenRatio
    0, // noneRecheckMs → every sweep re-confirms a cached none
  );

  await poller.tick(); // none cached
  expect(emitted.at(-1)?.state).toBe("none");

  // PR merged between sweeps — a --state open batch can't surface it
  prByBranch["shepherd/x"] = {
    state: "merged",
    number: 5,
    checks: "success",
    headSha: "h5",
    deployConfigured: false,
  };
  await poller.tick(); // recheckNone → confirm → merged
  expect(emitted.at(-1)?.state).toBe("merged");
});

test("multi-repo: one batch call per distinct slug", async () => {
  const store = new SessionStore(":memory:");
  // Two sessions per repo so each slug has count≥2 and passes the single-session floor
  store.create({ ...baseSession, repoPath: "/a", branch: "shepherd/a1" });
  store.create({ ...baseSession, repoPath: "/a", branch: "shepherd/a2" });
  store.create({ ...baseSession, repoPath: "/b", branch: "shepherd/b1" });
  store.create({ ...baseSession, repoPath: "/b", branch: "shepherd/b2" });
  const a = forgeWithBatch({ "shepherd/a1": OPEN, "shepherd/a2": NONE }, { slug: "o/a" });
  const b = forgeWithBatch({ "shepherd/b1": OPEN, "shepherd/b2": NONE }, { slug: "o/b" });
  const poller = new PrPoller(
    store,
    (repo) => (repo === "/a" ? a.forge : b.forge),
    () => {},
  );

  await poller.tick();
  expect(a.stats.list).toBe(1);
  expect(b.stats.list).toBe(1);
  expect(a.stats.prStatus).toBe(0);
  expect(b.stats.prStatus).toBe(0);
});

test("single-gh: batch (count/list) + per-session never overlap (maxActive 1)", async () => {
  const store = new SessionStore(":memory:");
  for (let i = 0; i < 3; i++) store.create({ ...baseSession, branch: `shepherd/${i}` });
  let active = 0;
  let maxActive = 0;
  const bump = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
  };
  const forge: GitForge = {
    kind: "github",
    slug: "o/r",
    mergeMethod: "squash",
    deployWorkflow: null,
    listIssues: async () => [],
    listPullRequests: async () => [],
    listBacklogCounts: async () => EMPTY_BACKLOG_COUNTS,
    prStatus: async () => {
      await bump();
      return NONE;
    },
    listOpenPrStatuses: async () => {
      await bump();
      return new Map();
    },
    countOpenPrs: async () => {
      await bump();
      return 0;
    },
    openPr: async () => NONE,
    merge: async () => {},
    redeploy: async () => {},
    postReview: async () => ({}),
    defaultBranch: async () => "main",
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    0, // fire the targeted poll immediately so it races the sweep
  );

  const sweep = poller.tick();
  poller.pollSession(store.list({ activeOnly: true })[0]!.id);
  await sweep;
  await new Promise((r) => setTimeout(r, 60));
  expect(maxActive).toBe(1);
});

// ── M1: single-session floor + M2: P≥200 cap-hit ─────────────────────────────

test("single-session floor: count<2 skips count probe and batch, serves via prStatus", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession); // one session → count=1 in buildBatches
  const { forge, stats } = forgeWithBatch(
    { "shepherd/x": OPEN },
    { prStatusByBranch: { "shepherd/x": OPEN } },
  );
  const emitted: { state: string }[] = [];
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, g) => emitted.push({ state: g.state }),
  );

  await poller.tick();
  // count<2 floor fires before count probe — neither countOpenPrs nor listOpenPrStatuses called
  expect(stats.count).toBe(0);
  expect(stats.list).toBe(0);
  expect(stats.prStatus).toBe(1); // per-session fallback
  expect(emitted).toEqual([{ state: "open" }]);
});

test("single-session floor boundary: 2 sessions for same repo still batch", async () => {
  // regression guard: count=2 is the break-even point — must not be floored
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  store.create({ ...baseSession, branch: "shepherd/b" });
  const { forge, stats } = forgeWithBatch({ "shepherd/a": OPEN, "shepherd/b": NONE }, { count: 1 });
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );

  await poller.tick();
  expect(stats.count).toBe(1); // count=2 passes floor → count probe runs
  expect(stats.list).toBe(1); // batch list called
  expect(stats.prStatus).toBe(0); // no per-session calls
});

test("cap-hit: countOpenPrs≥200 forces per-session regardless of ratio", async () => {
  // 3 sessions + batchOpenRatio=1000 → ratio gate (200 > 1000×3=3000) cannot trip;
  // only the explicit p≥200 cap-hit clause forces per-session here.
  const store = new SessionStore(":memory:");
  for (let i = 0; i < 3; i++) store.create({ ...baseSession, branch: `shepherd/${i}` });
  const { forge, stats } = forgeWithBatch(
    { "shepherd/0": OPEN, "shepherd/1": OPEN, "shepherd/2": OPEN },
    {
      count: 200,
      prStatusByBranch: { "shepherd/0": OPEN, "shepherd/1": OPEN, "shepherd/2": OPEN },
    },
  );
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true,
    () => false,
    300_000,
    300_000,
    1000, // very high batchOpenRatio — only p≥200 can force per-session here
  );

  await poller.tick();
  expect(stats.count).toBe(1); // count probe ran (count=3 passes floor)
  expect(stats.list).toBe(0); // cap-hit (p=200 ≥ 200) → no list
  expect(stats.prStatus).toBe(3); // per-session for all 3 sessions
});

// ── Task C: snapshot-backed batch ─────────────────────────────────────────────

/** Minimal fake OpenPrSnapshotService for snapshot-path tests. */
function fakeSnapshotSvc(
  statuses: Map<string, PrStatus>,
  current: { prs: unknown[]; capped: boolean } | null = null,
): {
  svc: {
    refresh: (forge: GitForge) => Promise<any>;
    get: (forge: GitForge) => Promise<any>;
    peek: (forge: GitForge) => any;
    peekCurrent: (forge: GitForge) => any;
    hasTransient: () => boolean;
    isStale: () => boolean;
    noteHeadRead: () => void;
    setPrCoverage: () => void;
  };
  calls: { refresh: number; get: number };
} {
  const calls = { refresh: 0, get: 0 };
  const svc = {
    refresh: async () => {
      calls.refresh++;
      return { prs: [], statuses, capped: false };
    },
    get: async () => {
      calls.get++;
      return null;
    },
    peek: () => null,
    peekCurrent: () => (current ? { at: 0, value: { ...current, statuses } } : null),
    hasTransient: () => false,
    isStale: () => false,
    noteHeadRead: () => {},
    setPrCoverage: () => {},
  };
  return { svc, calls };
}

/** Forge with listOpenPrSnapshot (not listOpenPrStatuses) + countOpenPrs. */
function forgeWithSnapshot(
  openByBranch: Record<string, PrStatus>,
  opts: { isFork?: boolean; count?: number; slug?: string } = {},
): { forge: GitForge; stats: { count: number; prStatus: number } } {
  const stats = { count: 0, prStatus: 0 };
  const statusMap = new Map(Object.entries(openByBranch));
  const forge: GitForge = {
    kind: "github",
    slug: opts.slug ?? "o/r",
    mergeMethod: "squash",
    deployWorkflow: null,
    isFork: opts.isFork,
    listIssues: async () => [],
    listPullRequests: async () => [],
    listBacklogCounts: async () => EMPTY_BACKLOG_COUNTS,
    prStatus: async (head: string) => {
      stats.prStatus++;
      return openByBranch[head] ?? NONE;
    },
    listOpenPrSnapshot: async () => ({ prs: [], statuses: statusMap, capped: false }),
    countOpenPrs: async () => {
      stats.count++;
      return opts.count ?? Object.keys(openByBranch).length;
    },
    openPr: async () => NONE,
    merge: async () => {},
    redeploy: async () => {},
    postReview: async () => ({}),
    defaultBranch: async () => "main",
  };
  return { forge, stats };
}

test("snapshot: poller calls refresh (not get) and results drive session git state", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession); // branch shepherd/x
  store.create({ ...baseSession, branch: "shepherd/dummy" }); // count≥2 floor
  const emitted: { id: string; state: string }[] = [];
  const statusMap = new Map<string, PrStatus>([
    ["shepherd/x", OPEN],
    ["shepherd/dummy", NONE],
  ]);
  const { svc, calls } = fakeSnapshotSvc(statusMap);
  const { forge } = forgeWithSnapshot({ "shepherd/x": OPEN, "shepherd/dummy": NONE });
  const poller = new PrPoller(
    store,
    () => forge,
    (id, git) => emitted.push({ id, state: git.state }),
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true,
    () => false,
    300_000,
    300_000,
    2,
    600_000,
    svc as any,
  );

  await poller.tick();
  expect(calls.refresh).toBe(1); // refresh called once (per slug, not per session)
  expect(calls.get).toBe(0); // get never called
  expect(emitted).toContainEqual({ id: s.id, state: "open" }); // state came from refresh's statuses
});

test("snapshot: count-gate trip prevents snapshot.refresh from being called", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  store.create({ ...baseSession, branch: "shepherd/b" }); // count=2, batchOpenRatio=2 (default)
  const { svc, calls } = fakeSnapshotSvc(new Map());
  // count=100 > 2 * 2 = 4 → ratio gate trips → per-session
  const { forge, stats } = forgeWithSnapshot(
    { "shepherd/a": OPEN, "shepherd/b": OPEN },
    { count: 100 },
  );
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true,
    () => false,
    300_000,
    300_000,
    2,
    600_000,
    svc as any,
  );

  await poller.tick();
  expect(calls.refresh).toBe(0); // count-gate → snapshot never touched
  expect(stats.prStatus).toBe(2); // per-session fallback for both sessions
});

function snapshotPoller(store: SessionStore, forge: GitForge, svc: unknown): PrPoller {
  return new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true,
    () => false,
    300_000,
    300_000,
    2,
    600_000,
    svc as any,
  );
}

test("snapshot: current snapshot supplies the count — no countOpenPrs call (#2659)", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  store.create({ ...baseSession, branch: "shepherd/b" });
  const statuses = new Map<string, PrStatus>([
    ["shepherd/a", OPEN],
    ["shepherd/b", OPEN],
  ]);
  const { svc, calls } = fakeSnapshotSvc(statuses, { prs: [{}, {}], capped: false });
  const { forge, stats } = forgeWithSnapshot({ "shepherd/a": OPEN, "shepherd/b": OPEN });

  await snapshotPoller(store, forge, svc).tick();
  expect(stats.count).toBe(0); // count read from the current snapshot
  expect(calls.refresh).toBe(1); // batch still built
  expect(stats.prStatus).toBe(0);
});

test("snapshot: capped current snapshot forces per-session without countOpenPrs (#2659)", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  store.create({ ...baseSession, branch: "shepherd/b" });
  const { svc, calls } = fakeSnapshotSvc(new Map(), { prs: [], capped: true });
  const { forge, stats } = forgeWithSnapshot({ "shepherd/a": OPEN, "shepherd/b": OPEN });

  await snapshotPoller(store, forge, svc).tick();
  expect(stats.count).toBe(0);
  expect(calls.refresh).toBe(0); // cap-hit → no batch
  expect(stats.prStatus).toBe(2);
});

test("snapshot: no current snapshot → countOpenPrs probe runs", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  store.create({ ...baseSession, branch: "shepherd/b" });
  const { svc, calls } = fakeSnapshotSvc(new Map());
  const { forge, stats } = forgeWithSnapshot({ "shepherd/a": OPEN, "shepherd/b": OPEN });

  await snapshotPoller(store, forge, svc).tick();
  expect(stats.count).toBe(1);
  expect(calls.refresh).toBe(1);
});

test("snapshot: fork mode never calls snapshot.refresh", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  store.create({ ...baseSession, branch: "shepherd/b" }); // count=2 so fork gate (not count gate) fires
  const { svc, calls } = fakeSnapshotSvc(new Map());
  const { forge, stats } = forgeWithSnapshot(
    { "shepherd/a": OPEN, "shepherd/b": OPEN },
    { isFork: true },
  );
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true,
    () => false,
    300_000,
    300_000,
    2,
    600_000,
    svc as any,
  );

  await poller.tick();
  expect(calls.refresh).toBe(0); // isFork → always per-session
  expect(stats.prStatus).toBe(2); // per-session for both sessions
});

test("snapshot: single-session repo (count<2) never calls snapshot.refresh", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession); // only one session → count=1 < 2 floor
  const { svc, calls } = fakeSnapshotSvc(new Map());
  const { forge, stats } = forgeWithSnapshot({ "shepherd/x": OPEN });
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    1000,
    async () => null,
    15_000,
    () => true,
    () => true,
    () => false,
    300_000,
    300_000,
    2,
    600_000,
    svc as any,
  );

  await poller.tick();
  expect(calls.refresh).toBe(0); // count<2 → per-session, no snapshot call
  expect(stats.prStatus).toBe(1); // per-session fallback
});

test("gitStateChanged: true when the stamped merge responsibility appears or changes", () => {
  // Not CI-gated like `handoff`, and the merge confirmation reads it — on a stable open PR
  // nothing else in this comparison moves, so without this term a freshly derived (or cleared)
  // responsibility would be recomputed every poll and discarded every poll.
  const none = openGit();
  const scoop = openGit({ mergeGate: { handoff: "merger", handoffWho: "scoop" } });
  const dana = openGit({ mergeGate: { handoff: "merger", handoffWho: "dana" } });

  expect(gitStateChanged(none, scoop)).toBe(true);
  expect(gitStateChanged(scoop, none)).toBe(true);
  expect(gitStateChanged(scoop, dana)).toBe(true);
  expect(
    gitStateChanged(scoop, openGit({ mergeGate: { handoff: "merger", handoffWho: "scoop" } })),
  ).toBe(false);
});

// ── merge queue: a queued PR is stamped so it leaves "Your turn" ──

const GREEN: PrStatus = {
  state: "open",
  number: 7,
  checks: "success",
  headSha: "h1",
  baseRefName: "main",
  deployConfigured: false,
};

function queueForge(
  status: () => PrStatus,
  queue: () => Promise<number[] | null>,
): GitForge & { queueReads: number } {
  const forge = {
    ...forgeReturning(status),
    queueReads: 0,
    mergeQueueEntries: async () => {
      forge.queueReads++;
      return queue();
    },
  };
  return forge;
}

test("stamps inMergeQueue on an open PR listed in its base's merge queue", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const emitted: GitState[] = [];
  const forge = queueForge(
    () => GREEN,
    async () => [7],
  );
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, git) => emitted.push(git),
  );
  await poller.tick();
  expect(emitted[0]!.inMergeQueue).toBe(true);
});

test("leaves inMergeQueue absent when the PR is unlisted or the base has no queue", async () => {
  for (const q of [[3], null]) {
    const store = new SessionStore(":memory:");
    store.create(baseSession);
    const emitted: GitState[] = [];
    const forge = queueForge(
      () => GREEN,
      async () => q,
    );
    const poller = new PrPoller(
      store,
      () => forge,
      (_id, git) => emitted.push(git),
    );
    await poller.tick();
    expect(emitted[0]!.inMergeQueue).toBeUndefined();
  }
});

test("a failed queue read keeps the previous stamp; a fresh read clears it and emits", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const emitted: GitState[] = [];
  let queue: () => Promise<number[] | null> = async () => [7];
  const forge = queueForge(
    () => GREEN,
    () => queue(),
  );
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const poller = new PrPoller(
      store,
      () => forge,
      (_id, git) => emitted.push(git),
    );
    await poller.tick();
    expect(emitted.at(-1)!.inMergeQueue).toBe(true);

    queue = async () => {
      throw new Error("boom");
    };
    now += 60_000;
    await poller.tick();
    expect(emitted.length).toBe(1); // unknown → stamp kept, nothing changed

    queue = async () => [];
    now += 60_000;
    await poller.tick();
    expect(emitted.length).toBe(2);
    expect(emitted[1]!.inMergeQueue).toBeUndefined();
  } finally {
    Date.now = realNow;
    warn.mockRestore();
  }
});

test("one merge-queue read per (repo, base) serves every session within the TTL", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  store.create({ ...baseSession, branch: "shepherd/other" });
  const forge = queueForge(
    () => GREEN,
    async () => [7],
  );
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );
  await poller.tick();
  await poller.tick();
  expect(forge.queueReads).toBe(1);
});

test("never reads the merge queue for a PR that is not open", async () => {
  const store = new SessionStore(":memory:");
  store.create(baseSession);
  const forge = queueForge(
    () => ({ ...GREEN, state: "merged" }),
    async () => [7],
  );
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );
  await poller.tick();
  expect(forge.queueReads).toBe(0);
});

const QUEUE_READY: PrStatus = { ...GREEN, mergeable: true, mergeStateStatus: "clean" };

test("noteEnqueued stamps a cached open PR as queued at once, without a forge read", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const emitted: GitState[] = [];
  const forge = queueForge(
    () => QUEUE_READY,
    async () => [],
  );
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, git) => emitted.push(git),
  );
  poller.set(s.id, { kind: "github", ...QUEUE_READY });
  poller.noteEnqueued(s.id, "h1");
  expect(forge.queueReads).toBe(0);
  expect(emitted.at(-1)!.inMergeQueue).toBe(true);
  expect(poller.get(s.id)!.inMergeQueue).toBe(true);
  // A different head than the cached one is not this PR's enqueue.
  const other = store.create({ ...baseSession, herdrAgentId: "term_b", branch: "b" });
  poller.set(other.id, { kind: "github", ...QUEUE_READY });
  poller.noteEnqueued(other.id, "h2");
  expect(poller.get(other.id)!.inMergeQueue).toBeUndefined();
});

test("an enqueue mark covers the queue read's lag, then a readable queue decides", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  let status: PrStatus = QUEUE_READY;
  const forge = queueForge(
    () => status,
    async () => [], // GitHub has not listed it yet
  );
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const poller = new PrPoller(
      store,
      () => forge,
      () => {},
    );
    poller.set(s.id, { kind: "github", ...QUEUE_READY });
    poller.noteEnqueued(s.id, "h1");
    now += 30_000;
    await poller.tick();
    expect(poller.get(s.id)!.inMergeQueue).toBe(true); // inside the grace
    now += 31_000;
    await poller.tick();
    expect(poller.get(s.id)!.inMergeQueue).toBeUndefined(); // past it, unlisted → not queued
    // A new head drops the mark even inside the grace.
    poller.noteEnqueued(s.id, "h1");
    status = { ...QUEUE_READY, headSha: "h2" };
    await poller.tick();
    expect(poller.get(s.id)!.inMergeQueue).toBeUndefined();
  } finally {
    Date.now = realNow;
  }
});

test("an enqueue noted while a poll's queue read is in flight survives that poll", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  let release!: (q: number[]) => void;
  const forge = queueForge(
    () => QUEUE_READY,
    () => new Promise<number[]>((r) => (release = r)),
  );
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );
  // Cached without mergeability: the in-flight poll's result differs, so it is written.
  poller.set(s.id, { kind: "github", ...GREEN });
  const tick = poller.tick();
  while (forge.queueReads === 0) await Bun.sleep(1);
  poller.noteEnqueued(s.id, "h1");
  release([]); // read taken before the enqueue
  await tick;
  expect(poller.get(s.id)!.mergeable).toBe(true);
  expect(poller.get(s.id)!.inMergeQueue).toBe(true);
});

/** A poller whose fingerprint never moves, over one settled session already read under it. */
function settledQueuePoller(queue: () => Promise<number[] | null>) {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const settled: GitState = { kind: "github", ...QUEUE_READY };
  store.putSessionGitCache(s.id, settled);
  let now = 1_000_000;
  const cache = new GithubReadCache(store, { now: () => now });
  cache.put("fingerprint", "o/r", null, {
    openIssues: 0,
    issuesUpdatedAt: "",
    openPrs: 1,
    prsUpdatedAt: "unchanged",
    ciState: "",
  });
  const key = "1|unchanged|";
  cache.put("session", "o/r", key, s.branch!, s.id);
  let polls = 0;
  const emitted: GitState[] = [];
  const forge = queueForge(() => {
    polls++;
    return QUEUE_READY;
  }, queue);
  const poller = new PrPoller(
    store,
    () => forge,
    (_id, git) => emitted.push(git),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => key,
    cache,
  );
  return {
    forge,
    emitted,
    polls: () => polls,
    tick: async (advanceMs: number) => {
      now += advanceMs;
      await poller.tick();
    },
  };
}

test("the full sweep re-polls a settled PR that entered or left the merge queue out of band", async () => {
  let queue: number[] = [];
  const p = settledQueuePoller(async () => queue);
  await p.tick(0);
  expect(p.polls()).toBe(0); // unchanged fingerprint, unqueued → skipped
  queue = [7]; // enqueued on github.com: no fingerprint move
  await p.tick(31_000);
  expect(p.polls()).toBe(1);
  expect(p.emitted.at(-1)!.inMergeQueue).toBe(true);
  queue = []; // ejected
  await p.tick(31_000);
  expect(p.emitted.at(-1)!.inMergeQueue).toBeUndefined();
});

test("the full sweep stops reading the queue of a base known to have none", async () => {
  const p = settledQueuePoller(async () => null);
  await p.tick(0);
  await p.tick(31_000);
  await p.tick(31_000);
  expect(p.forge.queueReads).toBe(1);
  expect(p.polls()).toBe(0);
});

test("fastTick keeps re-polling an idle session whose PR is merge-queued", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  store.update(s.id, { status: "idle" });
  let polls = 0;
  const forge = queueForge(
    () => {
      polls++;
      return { ...GREEN, mergeable: true, mergeStateStatus: "clean" };
    },
    async () => [7],
  );
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );
  poller.set(
    s.id,
    openGit({ number: 7, checks: "success", mergeable: true, mergeStateStatus: "clean" }),
  );
  await poller.fastTick();
  expect(polls).toBe(0); // settled + unqueued → parked
  poller.set(
    s.id,
    openGit({
      number: 7,
      checks: "success",
      mergeable: true,
      mergeStateStatus: "clean",
      inMergeQueue: true,
    }),
  );
  await poller.fastTick();
  expect(polls).toBe(1);
});

/** Poller over `forge` with a movable clock and a fingerprint key that moves every tick. */
function churnPoller(store: SessionStore, forge: GitForge) {
  let now = 1_000_000;
  let key = 0;
  const cache = new GithubReadCache(store, { now: () => now });
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => `k${key}`,
    cache,
  );
  return {
    poller,
    tick: async (advanceMs: number) => {
      now += advanceMs;
      key++;
      await poller.tick();
    },
  };
}

test("#2743: heads without a batch are read in one prStatusMany, not per session", async () => {
  const store = new SessionStore(":memory:");
  for (const [i, branch] of ["a", "b", "c"].entries())
    store.create({ ...baseSession, herdrAgentId: `term_${i}`, branch });
  let single = 0;
  const many: string[][] = [];
  const forge = forgeReturning(() => {
    single++;
    return OPEN;
  });
  forge.prStatusMany = async (heads) => {
    many.push(heads);
    return new Map(heads.map((h) => [h, OPEN]));
  };
  const { poller } = churnPoller(store, forge);
  await poller.tick();
  expect(many).toEqual([["a", "b", "c"]]);
  expect(single).toBe(0);
});

test("#2743: a head the batch couldn't answer falls back to prStatus", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, herdrAgentId: "term_1", branch: "a" });
  store.create({ ...baseSession, herdrAgentId: "term_2", branch: "b" });
  const single: string[] = [];
  const forge = forgeReturning(() => OPEN);
  forge.prStatus = async (branch) => {
    single.push(branch);
    return OPEN;
  };
  forge.prStatusMany = async () => new Map([["a", OPEN]]);
  const { poller } = churnPoller(store, forge);
  await poller.tick();
  expect(single).toEqual(["b"]);
});

test("#2743: terminal sessions are re-polled at most every 10 min despite fingerprint churn", async () => {
  const store = new SessionStore(":memory:");
  const doneNone = store.create({ ...baseSession, herdrAgentId: "term_1", branch: "done-none" });
  store.update(doneNone.id, { status: "done" });
  store.create({ ...baseSession, herdrAgentId: "term_2", branch: "merged" });
  store.create({ ...baseSession, herdrAgentId: "term_3", branch: "running" });
  const polls: string[] = [];
  const forge = forgeReturning(() => NONE);
  forge.prStatus = async (branch) => {
    polls.push(branch);
    return branch === "merged" ? { ...OPEN, state: "merged" } : NONE;
  };
  const { poller, tick } = churnPoller(store, forge);
  await tick(0);
  expect(polls.sort()).toEqual(["done-none", "merged", "running"]);
  polls.length = 0;
  await tick(5 * 60_000);
  expect(polls).toEqual(["running"]);
  polls.length = 0;
  await tick(5 * 60_000 + 1);
  expect(polls.sort()).toEqual(["done-none", "merged", "running"]);
  // A targeted poll (turn end) bypasses the cap.
  polls.length = 0;
  await poller.pollNow(doneNone.id);
  expect(polls).toEqual(["done-none"]);
});

// #2869 AC1: at the 120 s sweep cadence a `done` session without a PR costs one head lookup per
// 10 min — batched or per-session — while a running session is read every sweep.
test("#2869: a done session without a PR is looked up at most once per 10 min of sweeps", async () => {
  const store = new SessionStore(":memory:");
  const done = store.create({ ...baseSession, herdrAgentId: "term_1", branch: "done-none" });
  store.update(done.id, { status: "done" });
  store.create({ ...baseSession, herdrAgentId: "term_2", branch: "running" });
  const lookups: string[] = [];
  const forge = forgeReturning(() => NONE);
  forge.prStatus = async (branch) => {
    lookups.push(branch);
    return NONE;
  };
  forge.prStatusMany = async (heads) => {
    lookups.push(...heads);
    return new Map(heads.map((h) => [h, NONE]));
  };
  const { tick } = churnPoller(store, forge);
  await tick(0);
  for (let t = 120_000; t < 600_000; t += 120_000) await tick(120_000); // up to 480 s
  await tick(60_000); // 540 s
  expect(lookups.filter((b) => b === "done-none")).toHaveLength(1);
  expect(lookups.filter((b) => b === "running")).toHaveLength(6);
  await tick(60_000); // 600 s: the cap lapses
  expect(lookups.filter((b) => b === "done-none")).toHaveLength(2);
});

// #2869 AC2: a repo the count-gate sends to the per-session path still reads its heads in one
// aliased query, not one `gh pr list --head` each.
test("#2869: a count-gated repo's heads share one prStatusMany query", async () => {
  const store = new SessionStore(":memory:");
  for (const [i, branch] of ["a", "b", "c"].entries())
    store.create({ ...baseSession, herdrAgentId: `term_${i}`, branch });
  let single = 0;
  let listed = 0;
  const many: string[][] = [];
  const forge = forgeReturning(() => {
    single++;
    return NONE;
  });
  forge.countOpenPrs = async () => 50; // > batchOpenRatio (2) × 3 sessions → no repo batch
  forge.listOpenPrStatuses = async () => {
    listed++;
    return new Map();
  };
  forge.prStatusMany = async (heads) => {
    many.push(heads);
    return new Map(heads.map((h) => [h, NONE]));
  };
  const { tick } = churnPoller(store, forge);
  await tick(0);
  expect(listed).toBe(0);
  expect(many).toEqual([["a", "b", "c"]]);
  expect(single).toBe(0);
});

test("#2743: a merge-train session is never terminal-capped", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({ ...baseSession, herdrAgentId: "term_1", branch: "m" });
  const polls: string[] = [];
  const forge = forgeReturning(() => NONE);
  forge.prStatus = async (branch) => {
    polls.push(branch);
    return { ...OPEN, state: "merged" };
  };
  const { tick } = churnPoller(store, forge);
  await tick(0);
  store.update(s.id, { mergingSince: 1, mergingPrNumber: 7 });
  await tick(60_000);
  expect(polls).toEqual(["m", "m"]);
});

test("#2743: a targeted poll queued during the prefetch wins over the older prefetched status", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({ ...baseSession, herdrAgentId: "term_1", branch: "a" });
  store.update(s.id, { status: "done" });
  let live = 0;
  const forge = forgeReturning(() => OPEN);
  forge.prStatus = async () => {
    live++;
    return OPEN; // the agent's `gh pr create` already landed
  };
  let pending: Promise<void> | undefined;
  const { poller } = churnPoller(store, forge);
  forge.prStatusMany = async (heads) => {
    // A turn end lands mid-prefetch: its poll queues on withGh behind the prefetch.
    pending = poller.pollNow(s.id);
    return new Map(heads.map((h) => [h, NONE]));
  };
  await poller.tick();
  await pending;
  expect(poller.get(s.id)?.state).toBe("open");
  expect(live).toBe(2); // the targeted poll, then the tick's live re-read instead of the stale prefetch
});

test("issue PR linking runs early for manual sessions, retries failures, and skips epic children", async () => {
  const store = new SessionStore(":memory:");
  const normal = store.create({ ...baseSession, issueNumber: 133, auto: false });
  const epic = store.create({ ...baseSession, branch: "child", issueNumber: 134, epicParent: 40 });
  const legacy = store.create({
    ...baseSession,
    branch: "legacy",
    baseBranch: "epic/40-legacy",
    issueNumber: 135,
  });
  const forge = forgeReturning(() => OPEN);
  const calls: [number, number][] = [];
  let fail = true;
  forge.ensureIssueLink = async (pr, issue) => {
    calls.push([pr, issue]);
    if (fail) throw Error("offline");
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );
  await poller.pollNow(normal.id);
  fail = false;
  await poller.pollNow(normal.id);
  await poller.pollNow(normal.id);
  await poller.pollNow(epic.id);
  await poller.pollNow(legacy.id);
  expect(calls).toEqual([
    [7, 133],
    [7, 133],
  ]);
});

// ── #2799: open-PR snapshot on change, targeted transient poll, reserve gate ──

/** A fingerprint-covered repo with two sessions, a counted snapshot and a head-batch lookup.
 *  `github` holds GitHub's truth per branch; `fp` and the clock move only when a test says so. */
function onChangeSetup(github: Record<string, PrStatus>) {
  const store = new SessionStore(":memory:");
  const a = store.create({ ...baseSession, branch: "a" });
  const b = store.create({ ...baseSession, herdrAgentId: "term_b", branch: "b" });
  let now = 1_800_000_000_000;
  const cache = new GithubReadCache(store, { now: () => now });
  const fp = { openIssues: 0, issuesUpdatedAt: "", openPrs: 2, prsUpdatedAt: "t0", ciState: "" };
  const putFp = (o: Partial<typeof fp> & { defaultHeadOid?: string } = {}) =>
    cache.put("fingerprint", "o/r", null, { ...fp, ...o });
  putFp({ defaultHeadOid: "main-1" });
  const snapshots = new OpenPrSnapshotService(() => now, undefined, cache);
  const calls = { snapshot: 0, heads: [] as string[][], prStatus: 0 };
  let snapshotDown = false;
  const forge: GitForge = {
    ...forgeByBranch({}),
    prStatus: async (head) => {
      calls.prStatus++;
      return github[head] ?? NONE;
    },
    countOpenPrs: async () => 2,
    listOpenPrSnapshot: async () => {
      calls.snapshot++;
      if (snapshotDown) throw new Error("snapshot unavailable");
      return {
        prs: [],
        statuses: new Map(Object.entries(github).map(([h, st]) => [h, { ...st }])),
        capped: false,
        source: "graphql",
      };
    },
    prStatusMany: async (heads) => {
      calls.heads.push(heads);
      return new Map(heads.map((h) => [h, github[h] ?? NONE]));
    },
  };
  let budgetPaused = false;
  const emitted: Array<{ id: string; git: GitState }> = [];
  const freshness = { extra: "" };
  const poller = new PrPoller(
    store,
    () => forge,
    (id, git) => emitted.push({ id, git }),
    undefined,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    snapshots,
    () => `${cache.contentKey("prs", "o/r")}|${cache.revision("o/r")}${freshness.extra}`,
    cache,
    undefined,
    () => budgetPaused,
  );
  return {
    a,
    b,
    calls,
    emitted,
    poller,
    putFp,
    freshness,
    advance: (ms: number) => (now += ms),
    pause: (v: boolean) => (budgetPaused = v),
    failSnapshot: () => (snapshotDown = true),
  };
}

const SETTLED: PrStatus = { ...OPEN_STABLE, headSha: "h" };

test("#2799: no change and no transient PR — 10 min of sweeps fetch no snapshot", async () => {
  const t = onChangeSetup({ a: { ...SETTLED, number: 1 }, b: { ...SETTLED, number: 2 } });
  await t.poller.tick(); // warm: the one snapshot fetch
  expect(t.calls.snapshot).toBe(1);
  for (let i = 0; i < 40; i++) {
    t.advance(15_000);
    await t.poller.fastTick();
    if (i % 8 === 7) await t.poller.tick();
  }
  expect(t.calls.snapshot).toBe(1);
});

test("#2799: a default-branch push refetches the snapshot on the next full sweep", async () => {
  const t = onChangeSetup({ a: { ...SETTLED, number: 1 }, b: { ...SETTLED, number: 2 } });
  await t.poller.tick();
  t.putFp({ defaultHeadOid: "main-2" });
  t.advance(120_000);
  await t.poller.tick();
  expect(t.calls.snapshot).toBe(2);
});

test("#2799: finished CI reaches session:git in one fast tick, without a snapshot", async () => {
  const github: Record<string, PrStatus> = {
    a: { ...OPEN_PENDING, headSha: "h" },
    b: { ...SETTLED, number: 2 },
  };
  const t = onChangeSetup(github);
  await t.poller.tick();
  const before = t.calls.snapshot;
  github.a = { ...SETTLED, number: 1 };
  t.advance(15_000);
  t.emitted.length = 0;
  await t.poller.fastTick();
  expect(t.calls.snapshot).toBe(before);
  expect(t.calls.heads.at(-1)).toEqual(["a"]);
  expect(t.emitted.map((e) => [e.id, e.git.checks])).toEqual([[t.a.id, "success"]]);
});

test("#2799: a stale snapshot hit never rolls back a PR the fast tick already settled", async () => {
  const github: Record<string, PrStatus> = {
    a: { ...OPEN_PENDING, headSha: "h" },
    b: { ...SETTLED, number: 2 },
  };
  const t = onChangeSetup(github);
  await t.poller.tick(); // snapshot caches `a` pending
  t.failSnapshot(); // refetches fail: the stale cached snapshot stays in use
  github.a = { ...SETTLED, number: 1 };
  t.advance(15_000);
  await t.poller.fastTick(); // `a` settles via its head
  t.advance(600_000); // past the snapshot's transient window
  t.freshness.extra = "|moved"; // force both sessions to re-poll under the same snapshot
  t.emitted.length = 0;
  await t.poller.tick();
  expect(t.poller.get(t.a.id)?.checks).toBe("success");
  expect(t.emitted.filter((e) => e.id === t.a.id)).toEqual([]);
});

test("#2799: below the reserve, both sweeps leave GitHub sessions alone; pollNow still polls", async () => {
  const github: Record<string, PrStatus> = {
    a: { ...OPEN_PENDING, headSha: "h" },
    b: { ...SETTLED, number: 2 },
  };
  const t = onChangeSetup(github);
  await t.poller.tick();
  t.pause(true);
  const snapshot = t.calls.snapshot;
  const heads = t.calls.heads.length;
  const prStatus = t.calls.prStatus;
  t.freshness.extra = "|moved";
  t.advance(120_000);
  await t.poller.tick();
  await t.poller.fastTick();
  expect([t.calls.snapshot, t.calls.heads.length, t.calls.prStatus]).toEqual([
    snapshot,
    heads,
    prStatus,
  ]);
  expect(t.poller.get(t.a.id)).toBeDefined(); // paused, not pruned
  await t.poller.pollNow(t.a.id);
  expect(t.calls.prStatus).toBe(prStatus + 1);
});

test("#2799: a GraphQL backoff alone keeps the per-session REST full sweep running", async () => {
  const store = new SessionStore(":memory:");
  const open = store.create({ ...baseSession, branch: "open" });
  store.create({ ...baseSession, herdrAgentId: "term_b", branch: "merged" });
  store.putSessionGitCache(open.id, { kind: "github", ...OPEN_PENDING });
  store.putSessionGitCache(store.list().find((s) => s.branch === "merged")!.id, {
    kind: "github",
    state: "merged",
    number: 2,
    checks: "success",
    deployConfigured: false,
  });
  const polled: string[] = [];
  const forge: GitForge = {
    ...forgeByBranch({}),
    prStatus: async (head) => {
      polled.push(head);
      return head === "open" ? OPEN_PENDING : NONE;
    },
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    undefined,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    () => true, // GraphQL backoff
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => false, // above the reserve
  );
  await poller.tick();
  expect(polled).toEqual(["open"]); // terminal session skipped under backoff, open one polled
});

test("#2799: CI settling past the transient window refetches the snapshot once, then rests", async () => {
  const github: Record<string, PrStatus> = {
    a: { ...OPEN_PENDING, headSha: "h" },
    b: { ...SETTLED, number: 2 },
  };
  const t = onChangeSetup(github);
  await t.poller.tick(); // snapshot caches `a` pending
  t.advance(400_000); // CI runs past the 5-min window: still pending, no refetch
  await t.poller.tick();
  expect(t.calls.snapshot).toBe(1);
  github.a = { ...SETTLED, number: 1 };
  t.advance(120_000);
  await t.poller.tick(); // `a` settles via its head read → the snapshot disagrees
  expect(t.poller.get(t.a.id)?.checks).toBe("success");
  t.advance(120_000);
  await t.poller.tick();
  expect(t.calls.snapshot).toBe(2); // refetched once to catch the PRs tab up
  t.advance(120_000);
  await t.poller.tick();
  expect(t.calls.snapshot).toBe(2);
});

// ── #2867: CI backoff + per-repo phase ─────────────────────────────────────────

test("#2867: fastCadenceMs backs off 15 s → 30 s → 60 s and parks at the cap", () => {
  const cases: Array<[number, boolean, number | null]> = [
    [0, true, 15_000],
    [119_999, true, 15_000],
    [120_000, true, 30_000],
    [299_999, true, 30_000],
    [300_000, true, 60_000],
    [CI_FAST_MAX_MS - 1, true, 60_000],
    [CI_FAST_MAX_MS, true, null],
    [0, false, 15_000],
    [120_000, false, 30_000],
    [299_999, false, 30_000],
    [300_000, false, null], // no running CI: the 5-min transient cap still applies
  ];
  for (const [age, ci, want] of cases) expect(fastCadenceMs(age, ci, 300_000)).toBe(want);
});

/** One repo whose heads' statuses the test moves; counts each query by sweep phase. */
function simForge(byBranch: Record<string, PrStatus>) {
  const q = { fast: [] as string[][], full: [] as string[][], prStatus: 0 };
  let phase: "fast" | "full" = "full";
  const forge: GitForge = {
    ...forgeByBranch(byBranch),
    prStatus: async (head) => {
      q.prStatus++;
      return byBranch[head] ?? NONE;
    },
    prStatusMany: async (heads) => {
      q[phase].push([...heads].sort());
      return new Map(heads.map((h) => [h, byBranch[h] ?? NONE]));
    },
  };
  const setPhase = (p: "fast" | "full") => (phase = p);
  return { forge, q, setPhase };
}

/** Drive `poller` like start() does on a fake clock: a fast tick every 15 s, a full one every
 *  120 s, from `fromMs` to `toMs` (inclusive). `onStep` runs first at each step. */
async function runClock(
  poller: PrPoller,
  clock: { t0: number; now: number },
  setPhase: (p: "fast" | "full") => void,
  fromMs: number,
  toMs: number,
  onStep: (t: number) => Promise<void> | void = () => {},
): Promise<void> {
  for (let t = fromMs; t <= toMs; t += 15_000) {
    clock.now = clock.t0 + t;
    await onStep(t);
    setPhase("fast");
    await poller.fastTick();
    if (t % 120_000 === 0) {
      setPhase("full");
      await poller.tick();
    }
  }
}

function simPoller(store: SessionStore, forge: GitForge, clock: { now: number }) {
  const emitted: Array<{ id: string; git: GitState; at: number }> = [];
  const cache = new GithubReadCache(store, { now: () => clock.now });
  const poller = new PrPoller(
    store,
    () => forge,
    (id, git) => emitted.push({ id, git, at: clock.now }),
    undefined,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => `${cache.contentKey("prs", forge.slug!)}|${cache.revision(forge.slug!)}`,
    cache,
  );
  poller.start(); // arms the fast timer — only a scheduled fast sweep covers heads
  return { poller, emitted };
}

const CI_RUNNING = (headSha: string): PrStatus => ({
  ...OPEN_PENDING,
  headSha,
  mergeable: true,
  mergeStateStatus: "blocked",
});
const CI_GREEN = (headSha: string): PrStatus => ({
  ...OPEN_STABLE,
  number: 1,
  headSha,
});

test("#2867: a 30-min CI run costs ≤40 queries and its end is seen within 60 s", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({ ...baseSession, branch: "shepherd/a" });
  store.update(s.id, { status: "done" }); // finished agent, CI still running
  const byBranch: Record<string, PrStatus> = { "shepherd/a": CI_RUNNING("h1") };
  const { forge, q, setPhase } = simForge(byBranch);
  const clock = { t0: 1_800_000_000_000, now: 1_800_000_000_000 };
  const { poller, emitted } = simPoller(store, forge, clock);
  try {
    setPhase("full");
    await poller.tick(); // the push: first read
    await runClock(poller, clock, setPhase, 15_000, 1_785_000);
    const queries = q.fast.length + q.full.length + q.prStatus;
    expect(queries).toBeLessThanOrEqual(40);
    expect(q.full).toHaveLength(1); // the seed only — the full sweep leaves the covered head alone
    byBranch["shepherd/a"] = CI_GREEN("h1");
    await runClock(poller, clock, setPhase, 1_800_000, 1_860_000);
    const seen = emitted.find((e) => e.git.checks === "success");
    expect(seen).toBeDefined();
    expect(seen!.at - (clock.t0 + 1_800_000)).toBeLessThanOrEqual(60_000);
  } finally {
    poller.stop();
  }
});

test("#2867: CI ending in the first 2 min after a push is seen within 15 s", async () => {
  const store = new SessionStore(":memory:");
  store.create({ ...baseSession, branch: "shepherd/a" });
  const byBranch: Record<string, PrStatus> = { "shepherd/a": CI_RUNNING("h1") };
  const { forge, setPhase } = simForge(byBranch);
  const clock = { t0: 1_800_000_000_000, now: 1_800_000_000_000 };
  const { poller, emitted } = simPoller(store, forge, clock);
  try {
    await poller.tick();
    await runClock(poller, clock, setPhase, 15_000, 120_000, (t) => {
      if (t === 90_000) byBranch["shepherd/a"] = CI_GREEN("h1");
    });
    const seen = emitted.find((e) => e.git.checks === "success");
    expect(seen!.at - (clock.t0 + 90_000)).toBeLessThanOrEqual(15_000);
  } finally {
    poller.stop();
  }
});

test("#2867: a new head brings back the 15 s cadence", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({ ...baseSession, branch: "shepherd/a" });
  const byBranch: Record<string, PrStatus> = { "shepherd/a": CI_RUNNING("h1") };
  const { forge, q, setPhase } = simForge(byBranch);
  const clock = { t0: 1_800_000_000_000, now: 1_800_000_000_000 };
  const { poller } = simPoller(store, forge, clock);
  try {
    await poller.tick();
    await runClock(poller, clock, setPhase, 15_000, 600_000); // settled into 60 s reads
    const before = q.fast.length;
    await runClock(poller, clock, setPhase, 615_000, 660_000);
    expect(q.fast.length - before).toBe(1); // one read per minute
    byBranch["shepherd/a"] = CI_RUNNING("h2");
    await poller.pollNow(s.id); // the agent's turn ends after the push
    const pushed = q.fast.length;
    await runClock(poller, clock, setPhase, 675_000, 720_000);
    expect(q.fast.length - pushed).toBe(4); // back to every 15 s
  } finally {
    poller.stop();
  }
});

test("#2867: same-repo heads pushed at different times share one query per fast tick", async () => {
  const store = new SessionStore(":memory:");
  const ids: Record<string, string> = {};
  for (const b of ["a", "b", "c"]) {
    const s = store.create({ ...baseSession, branch: `shepherd/${b}` });
    store.update(s.id, { status: "done" });
    ids[b] = s.id;
  }
  const byBranch: Record<string, PrStatus> = {
    "shepherd/a": CI_RUNNING("a1"),
    "shepherd/b": CI_GREEN("b0"),
    "shepherd/c": CI_GREEN("c0"),
  };
  const { forge, q, setPhase } = simForge(byBranch);
  const clock = { t0: 1_800_000_000_000, now: 1_800_000_000_000 };
  const { poller, emitted } = simPoller(store, forge, clock);
  const pushes: Record<number, string> = { 465_000: "b", 900_000: "c" };
  try {
    await poller.tick();
    let fastTicks = 0;
    await runClock(poller, clock, setPhase, 15_000, 1_785_000, async (t) => {
      const b = pushes[t];
      if (b) {
        byBranch[`shepherd/${b}`] = CI_RUNNING(`${b}1`);
        clock.now -= 5_000; // the push and its turn end land between two ticks
        await poller.pollNow(ids[b]!);
        clock.now += 5_000;
      }
      fastTicks++;
    });
    // In phase: every fast query carries all of the repo's running heads at that moment.
    for (const heads of q.fast) expect(heads).toContain("shepherd/a");
    expect(q.fast.filter((h) => h.length === 3).length).toBeGreaterThan(0);
    expect(q.fast.length).toBeLessThanOrEqual(fastTicks); // ≤1 query per fast tick
    expect(q.prStatus).toBe(2); // only the two turn-end polls read a head alone
    // The union of the three schedules: a 15 s / 30 s burst after each push, 60 s between —
    // 54 fast queries, plus the seed and the two turn-end reads. Three heads on their own phases
    // would cost ~94 (39 + 31 + 24).
    expect(q.fast).toHaveLength(54);
    expect(q.fast.length + q.full.length + q.prStatus).toBe(57);
    for (const b of ["a", "b", "c"]) byBranch[`shepherd/${b}`] = CI_GREEN(`${b}1`);
    await runClock(poller, clock, setPhase, 1_800_000, 1_860_000);
    for (const b of ["a", "b", "c"]) {
      const seen = emitted.find(
        (e) => e.id === ids[b] && e.git.checks === "success" && e.at >= clock.t0 + 1_800_000,
      );
      expect(seen!.at - (clock.t0 + 1_800_000)).toBeLessThanOrEqual(60_000);
    }
  } finally {
    poller.stop();
  }
});

test("#2867: the full sweep still reads a running-CI head when cold or rate-limited", async () => {
  for (const mode of ["cold", "limited"] as const) {
    const store = new SessionStore(":memory:");
    store.create({ ...baseSession, branch: "shepherd/a" });
    let reads = 0;
    const forge = forgeReturning(() => {
      reads++;
      return CI_RUNNING("h1");
    });
    const poller = new PrPoller(
      store,
      () => forge,
      () => {},
      120_000,
      1000,
      async () => null,
      15_000,
      () => true,
      () => mode !== "cold",
      () => mode === "limited",
      0, // idleIntervalMs: let the cold full sweep run every call
    );
    poller.start();
    try {
      await poller.tick();
      reads = 0;
      await poller.tick();
      expect(reads).toBe(1);
    } finally {
      poller.stop();
    }
  }
});

test("#2867: the full sweep keeps reading a merge-train head the fast sweep covers", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({ ...baseSession, branch: "shepherd/a" });
  store.update(s.id, { mergingSince: Date.now() });
  let reads = 0;
  const forge = forgeReturning(() => {
    reads++;
    return CI_RUNNING("h1");
  });
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
  );
  poller.start();
  try {
    await poller.tick();
    reads = 0;
    await poller.tick();
    expect(reads).toBe(1);
  } finally {
    poller.stop();
  }
});

// ── #3764: the snapshot's pending-CI re-read skips poller-covered heads ─────────

/** Two sessions of one repo, a real snapshot service whose re-read timers run on the fake clock,
 *  and a started poller (only a scheduled fast sweep covers heads). */
function coverageSim(byBranch: Record<string, PrStatus>) {
  const store = new SessionStore(":memory:");
  const a = store.create({ ...baseSession, branch: "shepherd/a" });
  store.update(a.id, { status: "done" }); // finished agent, CI still running
  const b = store.create({ ...baseSession, herdrAgentId: "term_b", branch: "shepherd/b" });
  const clock = { t0: 1_800_000_000_000, now: 1_800_000_000_000 };
  const cache = new GithubReadCache(store, { now: () => clock.now });
  cache.put("fingerprint", "o/r", null, {
    openIssues: 0,
    issuesUpdatedAt: "",
    openPrs: 2,
    prsUpdatedAt: "t0",
    ciState: "",
    defaultHeadOid: "main-1",
  });
  const timers: Array<{ fn: () => void; due: number }> = [];
  const snapshots = new OpenPrSnapshotService(
    () => clock.now,
    undefined,
    cache,
    (fn, ms) => timers.push({ fn, due: clock.now + ms }),
  );
  const calls = { snapshot: 0 };
  const { forge, setPhase } = simForge(byBranch);
  forge.countOpenPrs = async () => 2;
  forge.listOpenPrSnapshot = async () => {
    calls.snapshot++;
    const rows = Object.entries(byBranch).map(([head, st]) => ({ ...st, head }));
    return {
      prs: rows.map((r) => ({
        number: r.number!,
        title: r.head,
        url: `https://github.com/o/r/pull/${r.number}`,
        author: "alice",
        kind: "regular" as const,
        createdAt: 0,
        isDraft: false,
        mergeable: true,
        checks: r.checks,
        jobs: [],
        headSha: r.headSha,
        headRefName: r.head,
      })),
      statuses: new Map(rows.map((r) => [r.head, { ...byBranch[r.head]! }])),
      capped: false,
      source: "graphql" as const,
    };
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    undefined,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    snapshots,
    () => `${cache.contentKey("prs", "o/r")}|${cache.revision("o/r")}`,
    cache,
  );
  /** Fire the snapshot re-reads due by now. */
  const fireDue = async () => {
    for (const t of timers.filter((t) => t.due <= clock.now)) {
      timers.splice(timers.indexOf(t), 1);
      t.fn();
    }
    await new Promise((r) => setTimeout(r, 0));
  };
  return { store, a, b, clock, snapshots, forge, poller, calls, setPhase, fireDue };
}

test("#3764: fastCoveredPrs lists only the PRs the live fast sweep reads", async () => {
  const byBranch: Record<string, PrStatus> = {
    "shepherd/a": CI_RUNNING("h1"),
    "shepherd/b": { ...OPEN_STABLE, number: 2, headSha: "h2" },
  };
  const t = coverageSim(byBranch);
  await t.poller.tick();
  expect([...t.poller.fastCoveredPrs("o/r")]).toEqual([]); // fast timer not scheduled
  t.poller.start();
  try {
    expect([...t.poller.fastCoveredPrs("o/r")]).toEqual([1]); // b is settled: not covered
    expect([...t.poller.fastCoveredPrs("other/repo")]).toEqual([]);
    t.clock.now += 3_600_000; // past CI_FAST_MAX_MS: parked
    expect([...t.poller.fastCoveredPrs("o/r")]).toEqual([]);
  } finally {
    t.poller.stop();
  }
});

test("#3764: a covered pending head drives no snapshot re-read; the PRs tab settles in one sweep", async () => {
  const byBranch: Record<string, PrStatus> = {
    "shepherd/a": CI_RUNNING("h1"),
    "shepherd/b": { ...OPEN_STABLE, number: 2, headSha: "h2" },
  };
  const t = coverageSim(byBranch);
  t.poller.start();
  try {
    t.setPhase("full");
    await t.poller.tick(); // seed: the one snapshot fetch
    expect(t.calls.snapshot).toBe(1);
    await runClock(t.poller, t.clock, t.setPhase, 15_000, 1_785_000, t.fireDue);
    expect(t.calls.snapshot).toBe(1); // 30 min of pending CI: no 120 s re-reads
    byBranch["shepherd/a"] = { ...CI_GREEN("h1") };
    let seenAt: number | null = null;
    let settledAt: number | null = null;
    await runClock(t.poller, t.clock, t.setPhase, 1_800_000, 2_100_000, async (now) => {
      await t.fireDue();
      if (seenAt == null && t.poller.get(t.a.id)?.checks === "success") seenAt = now;
      const row = t.snapshots.peek(t.forge)?.prs.find((p) => p.number === 1);
      if (settledAt == null && row?.checks === "success") settledAt = now;
    });
    expect(seenAt).not.toBeNull();
    expect(settledAt).not.toBeNull();
    expect(settledAt! - seenAt!).toBeLessThanOrEqual(120_000);
    expect(t.calls.snapshot).toBe(2); // the stale catch-up only
  } finally {
    t.poller.stop();
  }
});

test("#3764: without a scheduled fast sweep nothing is covered — the snapshot keeps its re-read", async () => {
  const byBranch: Record<string, PrStatus> = {
    "shepherd/a": CI_RUNNING("h1"),
    "shepherd/b": { ...OPEN_STABLE, number: 2, headSha: "h2" },
  };
  const t = coverageSim(byBranch);
  t.poller.start();
  try {
    await t.poller.tick();
    t.poller.stop(); // no fast timer: the head is uncovered
    t.clock.now += 120_000;
    await t.fireDue();
    t.clock.now += 120_000;
    await t.fireDue();
    expect(t.calls.snapshot).toBe(3);
  } finally {
    t.poller.stop();
  }
});

test("full sweep skips sessions in cold repos but keeps their cached state (#2837)", async () => {
  const store = new SessionStore(":memory:");
  const warmS = store.create({ ...baseSession, repoPath: "/warm", branch: "w" });
  const coldS = store.create({
    ...baseSession,
    repoPath: "/cold",
    herdrAgentId: "term_b",
    branch: "c",
  });
  const none: GitState = { kind: "github", state: "none", checks: "none", deployConfigured: false };
  store.putSessionGitCache(coldS.id, none);
  const polls: string[] = [];
  const forge = forgeReturning(() => none);
  forge.prStatus = async (branch) => {
    polls.push(branch);
    return { state: "none", checks: "none", deployConfigured: false } as PrStatus;
  };
  const poller = new PrPoller(
    store,
    () => forge,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (repoPath: string) => repoPath === "/warm",
  );
  for (let i = 0; i < 3; i++) await poller.tick();
  expect(polls.every((b) => b === "w")).toBe(true);
  expect(polls.length).toBeGreaterThan(0);
  expect(poller.get(coldS.id)?.state).toBe("none");
  expect(warmS.id).toBeDefined();
});

test("#3831: the start-failure overlay sees the noCi stamp and its result is what gets cached and emitted", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create(baseSession);
  const seen: GitState[] = [];
  const emitted: GitState[] = [];
  const ciStartup = {
    stamp: async (id: string, git: GitState) => {
      expect(id).toBe(s.id);
      seen.push(git);
      return { ...git, checks: "failure" as const };
    },
  };
  const raw: PrStatus = { ...OPEN, checks: "none", headSha: "abc1234" };
  const poller = new PrPoller(
    store,
    () => forgeReturning(() => raw),
    (_id, git) => emitted.push(git),
    undefined, // intervalMs
    undefined, // pollDelayMs
    undefined, // reconcileBranch
    undefined, // fastIntervalMs
    undefined, // ownsPr
    undefined, // warm
    undefined, // rateLimited
    undefined, // idleIntervalMs
    undefined, // transientMaxMs
    undefined, // batchOpenRatio
    undefined, // noneRecheckMs
    undefined, // snapshotSvc
    undefined, // repoFreshness
    undefined, // readCache
    undefined, // terminalPollMs
    undefined, // budgetPaused
    undefined, // isWarmRepo
    ciStartup,
  );

  await poller.tick();
  expect(seen).toHaveLength(1);
  expect(seen[0]!.checks).toBe("none");
  expect(seen[0]!.noCi).toBeDefined(); // annotateHandoff ran first
  expect(poller.get(s.id)?.checks).toBe("failure");
  expect(emitted.map((g) => g.checks)).toEqual(["failure"]);
});

function researchPoller(
  store: SessionStore,
  forge: GitForge,
  worktree: Pick<WorktreeMgr, "currentBranch" | "containsCommitAfter">,
  options: {
    cache?: GithubReadCache;
    reconcileBranch?: (session: { id: string }) => Promise<string | null>;
  } = {},
) {
  return new PrPoller(
    store,
    () => forge,
    () => {},
    120_000,
    undefined,
    options.reconcileBranch,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options.cache ? () => "unchanged" : undefined,
    options.cache,
    undefined,
    undefined,
    undefined,
    undefined,
    worktree,
  );
}

test.each(["sweep", "archive"])(
  "research report: %s retry retains the batch number outside the first page",
  async (trigger) => {
    let now = Date.now();
    const dir = mkdtempSync(join(tmpdir(), "shepherd-report-db-"));
    const dbPath = join(dir, "test.sqlite");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({
        ...baseSession,
        research: true,
        researchStartedAt: now - 60_000,
        researchStartHead: "a".repeat(40),
      });
      store.create({ ...baseSession, branch: "another", herdrAgentId: "another" });
      const reportSha = "b".repeat(40);
      const preferred = openGit({
        number: 31,
        checks: "success",
        mergeable: true,
        mergeStateStatus: "clean",
        headSha: reportSha,
      });
      const foreign = { ...preferred, number: 64, headSha: "c".repeat(40) };
      const candidates = [
        {
          url: "https://github.com/o/r/pull/64",
          headBranch: session.branch!,
          headSha: foreign.headSha!,
          createdAt: now,
          path: "docs/research/report.md",
        },
        {
          url: "https://github.com/o/r/pull/31",
          headBranch: session.branch!,
          headSha: reportSha,
          createdAt: now,
          path: "docs/research/report.md",
        },
      ];
      const requests: number[][] = [];
      const forge = forgeReturning(() => foreign);
      forge.countOpenPrs = async () => 1;
      forge.listOpenPrStatuses = async () => new Map([[session.branch!, preferred]]);
      forge.prResearchReportCandidates = async (_branch, knownNumbers) => {
        requests.push([...knownNumbers]);
        if (requests.length <= 2) throw new Error("metadata temporarily unavailable");
        return candidates.filter(
          (report) => report.headSha !== reportSha || knownNumbers.includes(31),
        );
      };
      const cache = new GithubReadCache(store, { now: () => now });
      const poller = researchPoller(
        store,
        forge,
        {
          currentBranch: () => session.branch,
          containsCommitAfter: async ({ headSha }) => headSha === reportSha,
        },
        { cache },
      );
      const results: (string | null | undefined)[] = [];
      poller.onResearchResult = (id) => results.push(store.getResearchResultState(id)?.url);

      await poller.tick();
      expect(poller.get(session.id)?.number).toBe(31);
      expect(store.getResearchResultState(session.id)?.url).toBeNull();
      now += 1_000;
      await poller.pollNow(session.id);
      expect(poller.get(session.id)?.number).toBe(64);
      expect(requests[0]).toContain(31);
      expect(requests[1]).toContain(31);
      expect(store.getResearchResultState(session.id)?.url).toBeNull();

      if (trigger === "archive") {
        const service = new SessionService({
          store,
          namer: async () => "research",
          worktree: {
            remove: () =>
              expect(store.getResearchResultState(session.id)?.url).toBe(candidates[1]!.url),
          } as never,
          herdr: { stop: async () => {} } as never,
          beforeArchive: (s) => poller.pollNow(s.id, { forceResearchReport: true }),
        });
        await service.archive(session.id);
      } else {
        now += 119_999;
        await poller.tick();
        expect(requests).toHaveLength(2);
        now++;
        await poller.tick();
        expect(store.getResearchResultState(session.id)?.url).toBe(candidates[1]!.url);
        store.archive(session.id);
      }
      expect(requests).toHaveLength(3);
      expect(results).toEqual([candidates[1]!.url]);
      await poller.pollNow(session.id, { forceResearchReport: true });
      expect(results).toEqual([candidates[1]!.url]);
      expect(requests[2]).toContain(31);
      expect(store.getSessionGitCache(session.id)).toBeNull();
      const reopened = new SessionStore(dbPath);
      expect(reopened.get(session.id)?.status).toBe("archived");
      expect(reopened.getResearchResultState(session.id)?.url).toBe(candidates[1]!.url);
      reopened.recordResearchResultUrl(
        session.id,
        session.repoPath,
        session.branch!,
        candidates[0]!.url,
      );
      expect(reopened.getResearchResultState(session.id)?.url).toBe(candidates[1]!.url);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.each([
  "early publication",
  "legacy",
  "older legacy PR",
  "ordinary session",
  "chat link only",
  "renamed branch",
])("research report requires a verified candidate: %s", async (kind) => {
  const store = new SessionStore(":memory:");
  const anchor = "a".repeat(40);
  const start = Date.now() - 60_000;
  const session = store.create({
    ...baseSession,
    prompt: "See https://github.com/o/r/pull/42",
    issueNumber: 7,
    baseCommit: anchor,
    research: kind !== "ordinary session",
    ...(kind === "early publication"
      ? { researchStartedAt: start, researchStartHead: anchor }
      : {}),
  });
  store.setHaltReason(session.id, "completed", session.createdAt);
  const url = "https://github.com/o/r/pull/42";
  const liveBranch = kind === "renamed branch" ? "renamed" : session.branch!;
  const qualifies = ["early publication", "legacy", "renamed branch"].includes(kind);
  const forge = forgeReturning(() => NONE);
  forge.prResearchReportCandidates = async () =>
    kind === "chat link only"
      ? []
      : [
          {
            url,
            headBranch: liveBranch,
            headSha: "b".repeat(40),
            path: "docs/research/report.md",
            createdAt:
              session.createdAt +
              (kind === "early publication" || kind === "older legacy PR" ? -5_000 : 5_000),
          },
        ];
  const checks: number[] = [];
  const poller = researchPoller(
    store,
    forge,
    {
      currentBranch: () => liveBranch,
      containsCommitAfter: async ({ startHead, since }) => {
        expect(startHead).toBe(anchor);
        checks.push(since);
        return true;
      },
    },
    {
      reconcileBranch: async ({ id }) => {
        if (store.get(id)?.branch === liveBranch) return null;
        store.update(id, { branch: liveBranch });
        return liveBranch;
      },
    },
  );
  await poller.pollNow(session.id);
  expect(store.getResearchResultState(session.id)?.url ?? null).toBe(qualifies ? url : null);
  expect(checks).toEqual(
    qualifies
      ? [
          kind !== "early publication"
            ? Math.floor(session.createdAt / 1000) * 1000 + 1000
            : Math.floor(start / 1000) * 1000,
        ]
      : [],
  );
});

test("research report does not write evidence from a lookup that outlives archive", async () => {
  const store = new SessionStore(":memory:");
  const session = store.create({
    ...baseSession,
    research: true,
    baseCommit: "a".repeat(40),
  });
  const called = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const forge = forgeReturning(() => NONE);
  forge.prResearchReportCandidates = async () => {
    called.resolve();
    await finish.promise;
    return [
      {
        url: "https://github.com/o/r/pull/42",
        headBranch: session.branch!,
        headSha: "b".repeat(40),
        createdAt: session.createdAt + 5_000,
        path: "docs/research/report.md",
      },
    ];
  };
  const poller = researchPoller(store, forge, {
    currentBranch: () => session.branch,
    containsCommitAfter: async () => true,
  });
  const pending = poller.pollNow(session.id);
  await called.promise;
  store.archive(session.id);
  finish.resolve();
  await pending;
  expect(store.getResearchResultState(session.id)?.url).toBeNull();
});

test("gitStateChanged: true when only the critic's standing block changes", () => {
  expect(gitStateChanged(openGit({ criticBlock: true }), openGit())).toBe(true);
  expect(gitStateChanged(openGit({ criticBlock: true }), openGit({ criticBlock: true }))).toBe(
    false,
  );
});
