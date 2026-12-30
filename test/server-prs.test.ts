import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeApp, type AppDeps } from "../src/server";
import type { SessionStore } from "../src/store";
import type { SessionService } from "../src/service";
import type { EventHub } from "../src/events";
import type {
  GitForge,
  MergeInput,
  OpenPrSnapshot,
  PrStatus,
  PullRequest,
} from "../src/forge/types";
import type { RepoRoles } from "../src/repo-roles";
import {
  CRITIC_REVIEW_MARKER,
  DEPENDABOT_REBASE_COMMAND,
  EMPTY_BACKLOG_COUNTS,
  MergeNotReadyError,
  StackUntestedError,
} from "../src/forge/types";
import { OpenPrSnapshotService } from "../src/open-pr-snapshot";
import { config } from "../src/config";
import { FakeEntire } from "./forge/fake-entire";

let tmpRoot: string;
let repoDir: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-prs-test-"));
  repoDir = join(tmpRoot, "repo");
  mkdirSync(repoDir);
});
afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PR: PullRequest = {
  number: 12,
  title: "feat: thing",
  url: "https://github.com/team/proj/pull/12",
  author: "alice",
  kind: "regular",
  createdAt: 1_700_000_000_000,
  isDraft: false,
  mergeable: true,
  checks: "success",
  jobs: [{ name: "CI / test", state: "success", url: "https://gh/job/1" }],
  latestReview: { state: "approved", author: "bob", submittedAt: 1_700_000_100_000 },
};

function fakeForge(over: Partial<GitForge> = {}): GitForge {
  return {
    kind: "github",
    slug: "team/proj",
    mergeMethod: "squash",
    deployWorkflow: null,
    listIssues: async () => [],
    listPullRequests: async () => [PR],
    listBacklogCounts: async () => EMPTY_BACKLOG_COUNTS,
    prStatus: async () => ({ state: "none", checks: "none", deployConfigured: false }),
    openPr: async () => ({ state: "none", checks: "none", deployConfigured: false }),
    merge: async () => {},
    redeploy: async () => {},
    postReview: async () => ({}),
    defaultBranch: async () => "main",
    ...over,
  };
}

function makeDeps(
  resolveForge: AppDeps["resolveForge"],
  storeOver: Partial<SessionStore> = {},
): AppDeps {
  return {
    store: {
      isEpicIntegratedChild: () => false,
      list: () => [],
      getEpicIntegrationBranch: () => null,
      ...storeOver,
    } as unknown as SessionStore,
    service: {} as SessionService,
    events: { emit: () => {} } as unknown as EventHub,
    usageLimits: { limits: () => ({}) } as never,
    resolveForge,
  };
}

function getReq(repo: string): Request {
  return new Request(`http://localhost/api/prs?repo=${encodeURIComponent(repo)}`);
}

function mergeReq(body: unknown): Request {
  return new Request("http://localhost/api/prs/merge", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function rebaseReq(body: unknown): Request {
  return new Request("http://localhost/api/prs/dependabot-rebase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("GET /api/prs resolves via the forge → {slug, prs}", async () => {
  const app = makeApp(makeDeps(() => fakeForge()));
  const res = await app.fetch(getReq(repoDir));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.slug).toBe("team/proj");
  expect(body.prs).toEqual([PR]);
});

test("GET /api/prs with no forge → {slug:null, prs:[]}", async () => {
  const app = makeApp(makeDeps(() => null));
  const res = await app.fetch(getReq(repoDir));
  expect(await res.json()).toEqual({ slug: null, webUrl: null, prs: [] });
});

test("GET /api/prs returns a genuine empty listing without an error", async () => {
  const app = makeApp(makeDeps(() => fakeForge({ listPullRequests: async () => [] })));
  const res = await app.fetch(getReq(repoDir));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ slug: "team/proj", webUrl: null, prs: [] });
});

test("GET /api/prs distinguishes a failed listing from an empty repo", async () => {
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        listPullRequests: async () => {
          throw new Error("gh not authed");
        },
      }),
    ),
  );
  const res = await app.fetch(getReq(repoDir));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    slug: "team/proj",
    webUrl: null,
    prs: [],
    error: "fetch_failed",
  });
});

test("GET /api/prs includes forge webUrl in response", async () => {
  const app = makeApp(makeDeps(() => fakeForge({ webUrl: "https://github.com/team/proj" })));
  const res = await app.fetch(getReq(repoDir));
  expect(res.status).toBe(200);
  expect((await res.json()).webUrl).toBe("https://github.com/team/proj");
});

test("GET /api/prs?repo outside root → 400", async () => {
  const app = makeApp(makeDeps(() => fakeForge()));
  const res = await app.fetch(getReq("/etc"));
  expect(res.status).toBe(400);
});

test("POST /api/prs/merge merges the PR by number, defaulting method + deleteBranch", async () => {
  let merged: { number: number; opts: MergeInput } | null = null;
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        merge: async (number, opts) => {
          merged = { number, opts };
        },
      }),
    ),
  );
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(merged!.number).toBe(12);
  // allowStacked: this endpoint is operator-initiated, so a stacked PR is landed, not refused (#2059).
  expect(merged!.opts).toEqual({ method: "squash", deleteBranch: true, allowStacked: true });
});

test("POST /api/prs/merge lands with the method the operator picked from Merge ▾", async () => {
  let opts: MergeInput | null = null;
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        merge: async (_number, o) => {
          opts = o;
        },
      }),
    ),
  );
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12, method: "rebase" }));
  expect(res.status).toBe(200);
  expect(opts!.method).toBe("rebase");
});

test("POST /api/prs/merge with an unknown method → 400, nothing merged", async () => {
  let merged = false;
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        merge: async () => {
          merged = true;
        },
      }),
    ),
  );
  // GitHub's merge maps an unknown method to squash — it must never get that far.
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12, method: "admin" }));
  expect(res.status).toBe(400);
  expect(merged).toBe(false);
});

test("POST /api/prs/merge into a landed epic child's branch → 409 base_already_merged (#3102)", async () => {
  let merged = false;
  const forge = fakeForge({
    listPullRequests: async () => [{ ...PR, headRefName: "shepherd/m0-6" }],
    prStatus: async () =>
      ({
        state: "open",
        number: 12,
        checks: "success",
        deployConfigured: false,
        baseRefName: "shepherd/m0-5",
      }) as PrStatus,
    merge: async () => {
      merged = true;
    },
  });
  // The base's session retired into the epic (archived `drain`, recorded integrated).
  const pred = {
    id: "p",
    repoPath: repoDir,
    branch: "shepherd/m0-5",
    baseBranch: "epic/54-m0",
    status: "archived",
    archiveReason: "drain",
    issueNumber: 3,
    epicParent: 54,
  };
  const app = makeApp(
    makeDeps(() => forge, {
      list: (() => [pred]) as never,
      isEpicIntegratedChild: (_r: string, n: number) => n === 3,
      getEpicIntegrationBranch: () => "epic/54-m0",
    }),
  );
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body).toMatchObject({
    code: "base_already_merged",
    base: "shepherd/m0-5",
    mergedInto: "epic/54-m0",
  });
  expect(merged).toBe(false);
});

test("POST /api/prs/merge refreshes the backlog for the repo so counters/headline drop the PR", async () => {
  const refreshed: string[] = [];
  const deps = makeDeps(() => fakeForge());
  deps.refreshBacklog = async (dir) => {
    refreshed.push(dir);
  };
  const app = makeApp(deps);
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(200);
  // Fired synchronously before the response resolves (detached refetch).
  expect(refreshed).toEqual([repoDir]);
});

test("POST /api/prs/merge still succeeds when a backlog refresh rejects", async () => {
  const deps = makeDeps(() => fakeForge());
  deps.refreshBacklog = async () => {
    throw new Error("gh graphql flaked");
  };
  const app = makeApp(deps);
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

test("POST /api/prs/merge without a number → 400", async () => {
  const app = makeApp(makeDeps(() => fakeForge()));
  const res = await app.fetch(mergeReq({ repo: repoDir }));
  expect(res.status).toBe(400);
});

test("POST /api/prs/merge surfaces forge failure → 502", async () => {
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        merge: async () => {
          throw new Error("not mergeable");
        },
      }),
    ),
  );
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(502);
  expect((await res.json()).error).toContain("not mergeable");
});

test("POST /api/prs/merge of a stack untested against its trunk → 409 stack_untested (#3192)", async () => {
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        merge: async () => {
          throw new StackUntestedError(12, "main");
        },
      }),
    ),
  );
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("stack_untested");
});

test("POST /api/prs/merge refused by the host's gates → 409 merge_not_ready (#4758)", async () => {
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        merge: async () => {
          throw new MergeNotReadyError(12, "merge_gates_failed");
        },
      }),
    ),
  );
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("merge_not_ready");
});

test("POST /api/prs/merge on Entire waits for the re-review after a push over a finding (#4762)", async () => {
  const fake = new FakeEntire();
  const change = fake.addChange();
  await fake.forge().postReview(1, { event: "REQUEST_CHANGES", body: CRITIC_REVIEW_MARKER });
  fake.push(change, "e".repeat(40));
  const res = await makeApp(makeDeps(() => fake.forge())).fetch(
    mergeReq({ repo: repoDir, number: 1 }),
  );
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("merge_not_ready");
  expect(change.status).toBe("open");
});

test("POST /api/prs/dependabot-rebase posts @dependabot rebase by number", async () => {
  let commented: { number: number; body: string } | null = null;
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        comment: async (number, body) => {
          commented = { number, body };
        },
      }),
    ),
  );
  const res = await app.fetch(rebaseReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(commented!.number).toBe(12);
  expect(commented!.body).toBe(DEPENDABOT_REBASE_COMMAND);
});

// Security invariant: the comment body is authored server-side. A client cannot
// smuggle arbitrary text (or another bot command) through the request body.
test("POST /api/prs/dependabot-rebase ignores a client-supplied body, posting the fixed command", async () => {
  let posted: string | null = null;
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        comment: async (_number, body) => {
          posted = body;
        },
      }),
    ),
  );
  const res = await app.fetch(
    rebaseReq({ repo: repoDir, number: 12, body: "@dependabot recreate" }),
  );
  expect(res.status).toBe(200);
  expect(posted!).toBe(DEPENDABOT_REBASE_COMMAND);
});

test("POST /api/prs/dependabot-rebase without a number → 400", async () => {
  const app = makeApp(makeDeps(() => fakeForge({ comment: async () => {} })));
  const res = await app.fetch(rebaseReq({ repo: repoDir }));
  expect(res.status).toBe(400);
});

test("POST /api/prs/dependabot-rebase on a forge without comment support → 400", async () => {
  const app = makeApp(makeDeps(() => fakeForge()));
  const res = await app.fetch(rebaseReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(400);
  expect((await res.json()).error).toContain("comment");
});

test("POST /api/prs/dependabot-rebase surfaces forge failure → 502", async () => {
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        comment: async () => {
          throw new Error("gh exploded");
        },
      }),
    ),
  );
  const res = await app.fetch(rebaseReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(502);
  expect((await res.json()).error).toContain("gh exploded");
});

// --- openPrSnapshot integration ---

const CACHED_PR: PullRequest = {
  number: 99,
  title: "feat: cached",
  url: "https://github.com/team/proj/pull/99",
  author: "carol",
  kind: "regular",
  createdAt: 1_700_001_000_000,
  isDraft: false,
  mergeable: true,
  checks: "success",
  jobs: [],
};

function fakeSnapshot(prs: PullRequest[]): OpenPrSnapshot {
  return { prs, statuses: new Map(), capped: false };
}

test("GET /api/prs uses snapshot prs when service returns a snapshot", async () => {
  let listCalled = false;
  const forge = fakeForge({
    listPullRequests: async () => {
      listCalled = true;
      return [PR];
    },
  });
  const deps = makeDeps(() => forge);
  deps.openPrSnapshot = {
    get: async () => fakeSnapshot([CACHED_PR]),
  };
  const app = makeApp(deps);
  const res = await app.fetch(getReq(repoDir));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.prs).toEqual([CACHED_PR]);
  expect(listCalled).toBe(false);
});

test("GET /api/prs falls back to listPullRequests when snapshot service returns null", async () => {
  let listCalled = false;
  const forge = fakeForge({
    listPullRequests: async () => {
      listCalled = true;
      return [PR];
    },
  });
  const deps = makeDeps(() => forge);
  deps.openPrSnapshot = {
    get: async () => null,
  };
  const app = makeApp(deps);
  const res = await app.fetch(getReq(repoDir));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.prs).toEqual([PR]);
  expect(listCalled).toBe(true);
});

test("GET /api/prs uses direct listPullRequests when no snapshot service wired", async () => {
  let listCalled = false;
  const forge = fakeForge({
    listPullRequests: async () => {
      listCalled = true;
      return [PR];
    },
  });
  const app = makeApp(makeDeps(() => forge));
  const res = await app.fetch(getReq(repoDir));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.prs).toEqual([PR]);
  expect(listCalled).toBe(true);
});

test("GET /api/prs marks snapshot service errors as a failed listing", async () => {
  const forge = fakeForge();
  const deps = makeDeps(() => forge);
  deps.openPrSnapshot = {
    get: async () => {
      throw new Error("snapshot fetch failed");
    },
  };
  const app = makeApp(deps);
  const res = await app.fetch(getReq(repoDir));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    slug: "team/proj",
    webUrl: null,
    prs: [],
    error: "fetch_failed",
  });
});

test("GET /api/prs reports failure when both snapshot and direct listing fail", async () => {
  const forge = fakeForge({
    listOpenPrSnapshot: async () => {
      throw new Error("snapshot fetch failed");
    },
    listPullRequests: async () => {
      throw new Error("PR listing failed");
    },
  });
  const deps = makeDeps(() => forge);
  deps.openPrSnapshot = new OpenPrSnapshotService();
  const res = await makeApp(deps).fetch(getReq(repoDir));
  expect(res.status).toBe(200);
  expect((await res.json()).error).toBe("fetch_failed");
});

// End-to-end against a REAL OpenPrSnapshotService (not a get-only stub) so the
// assertion can't pass vacuously: warm the cache, merge, then prove the next
// GET misses the still-TTL-fresh entry and returns the post-merge list.
test("POST /api/prs/merge invalidates the snapshot so the next GET /api/prs drops the merged PR", async () => {
  let merged = false;
  const forge = fakeForge({
    merge: async () => {
      merged = true;
    },
    // Open PR present before merge, gone after — what `gh pr list --state open` would report.
    listOpenPrSnapshot: async () => fakeSnapshot(merged ? [] : [PR]),
  });
  const deps = makeDeps(() => forge);
  deps.openPrSnapshot = new OpenPrSnapshotService(); // real cache + invalidate
  const app = makeApp(deps);

  // 1. Warm the snapshot cache — lists the open PR.
  const before = await (await app.fetch(getReq(repoDir))).json();
  expect(before.prs).toEqual([PR]);

  // 2. Merge it (handler invalidates the snapshot for this repo).
  const mergeRes = await app.fetch(mergeReq({ repo: repoDir, number: PR.number }));
  expect(mergeRes.status).toBe(200);

  // 3. Refetch — without invalidation the entry is still TTL-fresh and would re-list
  //    the merged PR; with it the GET misses and fetches the post-merge (empty) list.
  const after = await (await app.fetch(getReq(repoDir))).json();
  expect(after.prs).toEqual([]);
});

// ── manual-merge responsibility gate (#2299) ────────────────────────────────────────────────
//
// The gate reads `.shepherd/roles.json` via AppDeps.readRoles, so these drive it directly rather
// than committing a roles file to a throwaway repo's default branch.

const GATED_STATUS: PrStatus = {
  state: "open",
  number: 12,
  checks: "success",
  deployConfigured: false,
  headSha: "abc123",
  baseRefName: "main",
};

function gatedDeps(
  over: {
    roles?: RepoRoles;
    status?: PrStatus;
    merge?: GitForge["merge"];
    me?: string | null;
  } = {},
): AppDeps {
  const forge = fakeForge({
    currentUser: async () => (over.me === undefined ? "patrick" : over.me),
    merge: over.merge ?? (async () => {}),
  });
  const deps = makeDeps(() => forge);
  deps.readRoles = () => over.roles ?? { reviewer: null, merger: "scoop" };
  deps.openPrSnapshot = {
    get: async () => ({
      prs: [],
      statuses: new Map([["feat/x", over.status ?? GATED_STATUS]]),
      capped: false,
    }),
  };
  return deps;
}

const CONFIRM = {
  headSha: "abc123",
  baseRefName: "main",
  handoff: "merger",
  handoffWho: "scoop",
  reviewBlockBy: null,
};

test("POST /api/prs/merge refuses a foreign-responsibility merge and never calls forge.merge", async () => {
  let called = false;
  const app = makeApp(
    gatedDeps({
      merge: async () => {
        called = true;
      },
    }),
  );
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.code).toBe("merge_confirm_required");
  expect(body.gate).toEqual({
    handoff: "merger",
    handoffWho: "scoop",
    reviewBlockBy: null,
    requiresConfirm: true,
  });
  expect(called).toBe(false);
});

test("POST /api/prs/merge accepts a matching confirmation and binds the confirmed revision", async () => {
  let opts: MergeInput | null = null;
  const app = makeApp(
    gatedDeps({
      merge: async (_n, o) => {
        opts = o;
      },
    }),
  );
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12, confirm: CONFIRM }));
  expect(res.status).toBe(200);
  expect(opts!.expectedHeadSha).toBe("abc123");
});

test("POST /api/prs/merge refuses a confirmation whose head moved, without merging", async () => {
  let called = false;
  const app = makeApp(
    gatedDeps({
      status: { ...GATED_STATUS, headSha: "def456" },
      merge: async () => {
        called = true;
      },
    }),
  );
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12, confirm: CONFIRM }));
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("merge_confirm_stale");
  expect(called).toBe(false);
});

test("POST /api/prs/merge fails closed when the PR cannot be located at all", async () => {
  // No snapshot entry and no row to read one from ⇒ no review data. The reviewer/merger still
  // read as foreign, so a confirmation is REQUIRED and an unconfirmed request never merges.
  let called = false;
  const deps = gatedDeps({
    merge: async () => {
      called = true;
    },
  });
  deps.openPrSnapshot = { get: async () => ({ prs: [], statuses: new Map(), capped: false }) };
  const res = await makeApp(deps).fetch(mergeReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("merge_confirm_required");
  expect(called).toBe(false);
});

test("POST /api/prs/merge reads the PR directly on a host with no open-PR snapshot", async () => {
  // Gitea implements no listOpenPrSnapshot, so the snapshot service can serve nothing. Without the
  // direct fallback the gate saw no head, and EVERY backlog merge on those repos was refused.
  let opts: MergeInput | null = null;
  const forge = fakeForge({
    currentUser: async () => "patrick",
    listPullRequests: async () => [{ ...PR, headRefName: "feat/x" }],
    prStatus: async (head) =>
      head === "feat/x" ? GATED_STATUS : { state: "none", checks: "none", deployConfigured: false },
    merge: async (_n, o) => {
      opts = o;
    },
  });
  const deps = makeDeps(() => forge);
  deps.readRoles = () => ({ reviewer: null, merger: "scoop" });
  deps.openPrSnapshot = { get: async () => null };

  const res = await makeApp(deps).fetch(mergeReq({ repo: repoDir, number: 12, confirm: CONFIRM }));
  expect(res.status).toBe(200);
  expect(opts!.expectedHeadSha).toBe("abc123");
});

test("POST /api/prs/merge reads a PR the head-keyed snapshot batch deduped away", async () => {
  // A fork head-branch collision drops a PR from `statuses` while its row still ships in `prs`.
  let merged = false;
  const forge = fakeForge({
    currentUser: async () => "patrick",
    prStatus: async () => GATED_STATUS,
    merge: async () => {
      merged = true;
    },
  });
  const deps = makeDeps(() => forge);
  deps.readRoles = () => ({ reviewer: null, merger: "scoop" });
  deps.openPrSnapshot = {
    get: async () => ({
      prs: [{ ...PR, headRefName: "feat/x" }],
      statuses: new Map(),
      capped: false,
    }),
  };

  const res = await makeApp(deps).fetch(mergeReq({ repo: repoDir, number: 12, confirm: CONFIRM }));
  expect(res.status).toBe(200);
  expect(merged).toBe(true);
});

test("POST /api/prs/merge merges a contributor's PR on its own review data", async () => {
  const snapshot = (foreign: PrStatus[]) => ({
    prs: [{ ...PR, headRefName: "feat/x", foreignHead: true }],
    statuses: new Map([["feat/x", { ...GATED_STATUS, number: 5, headSha: "own" }]]),
    foreign,
    capped: false,
  });
  const merge = async (foreign: PrStatus[], over: Partial<GitForge>, confirm?: object) => {
    const merged: number[] = [];
    const forge = fakeForge({
      currentUser: async () => "patrick",
      merge: async (n) => void merged.push(n),
      ...over,
    });
    const deps = makeDeps(() => forge);
    deps.readRoles = () => ({ reviewer: null, merger: "scoop" });
    deps.openPrSnapshot = { get: async () => snapshot(foreign) };
    const res = await makeApp(deps).fetch(mergeReq({ repo: repoDir, number: 12, confirm }));
    return { status: res.status, merged, headSha: (await res.json()).headSha };
  };
  const unread = async (): Promise<PrStatus> => {
    throw new Error("must not be read");
  };
  const ok = { status: 200, merged: [12], headSha: undefined };
  const byNumber = async (n: number) => ({ ...GATED_STATUS, number: n });
  expect(
    await merge([GATED_STATUS], { prStatus: unread, prStatusByNumber: unread }, CONFIRM),
  ).toEqual(ok);
  expect(await merge([], { prStatus: unread, prStatusByNumber: byNumber }, CONFIRM)).toEqual(ok);
  // Asked by branch, the host answers with the own PR of that name. Its data is not used: the
  // status is unknown, so the merge needs a confirmation.
  const other = async () => ({ ...GATED_STATUS, number: 5, headSha: "own" });
  expect(await merge([], { prStatus: other })).toEqual({ status: 409, merged: [], headSha: null });
});

test("GET /api/prs reports a contributor PR's review block from its own status", async () => {
  const forge = fakeForge({ currentUser: async () => "patrick" });
  const deps = makeDeps(() => forge);
  deps.readRoles = () => ({ reviewer: "scoop", merger: null });
  const reviewed = (number: number, state: "approved" | "changes_requested"): PrStatus => ({
    ...GATED_STATUS,
    number,
    reviewerStates: { scoop: { state, latestAt: 1 } },
  });
  deps.openPrSnapshot = {
    get: async () => ({
      prs: [{ ...PR, number: 12, headRefName: "feat/x", foreignHead: true }],
      statuses: new Map([["feat/x", reviewed(5, "approved")]]),
      foreign: [reviewed(12, "changes_requested")],
      capped: false,
    }),
  };
  const res = await makeApp(deps).fetch(
    new Request(`http://localhost/api/prs?repo=${encodeURIComponent(repoDir)}`),
  );
  expect((await res.json()).prs[0].mergeGate.reviewBlockBy).toBe("scoop");
});

test("POST /api/prs/merge leaves an unconfigured repo ungated", async () => {
  let called = false;
  const app = makeApp(
    gatedDeps({
      roles: { reviewer: null, merger: null },
      merge: async () => {
        called = true;
      },
    }),
  );
  expect((await app.fetch(mergeReq({ repo: repoDir, number: 12 }))).status).toBe(200);
  expect(called).toBe(true);
});

test("POST /api/prs/merge gates on the configured reviewer's active changes_requested", async () => {
  let called = false;
  const app = makeApp(
    gatedDeps({
      roles: { reviewer: "scoop", merger: null },
      status: {
        ...GATED_STATUS,
        latestReview: { state: "approved", author: "dana", submittedAt: 1 },
        reviewerStates: { scoop: { state: "changes_requested", latestAt: 1 } },
      },
      merge: async () => {
        called = true;
      },
    }),
  );
  const res = await app.fetch(mergeReq({ repo: repoDir, number: 12 }));
  expect(res.status).toBe(409);
  expect((await res.json()).gate.reviewBlockBy).toBe("scoop");
  expect(called).toBe(false);
});

test("POST /api/prs/merge fails closed when the operator's login cannot be resolved", async () => {
  let called = false;
  const app = makeApp(
    gatedDeps({
      me: null,
      roles: { reviewer: null, merger: "patrick" },
      merge: async () => {
        called = true;
      },
    }),
  );
  expect((await app.fetch(mergeReq({ repo: repoDir, number: 12 }))).status).toBe(409);
  expect(called).toBe(false);
});

function commandReq(body: unknown): Request {
  return new Request("http://localhost/api/prs/dependabot-command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function postCommand(body: Record<string, unknown>) {
  const posted: { number: number; body: string }[] = [];
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        comment: async (number, text) => {
          posted.push({ number, body: text });
        },
      }),
    ),
  );
  const res = await app.fetch(commandReq({ repo: repoDir, number: 12, ...body }));
  return { res, posted };
}

test.each([
  [{ command: "recreate" }, "@dependabot recreate"],
  [{ command: "ignore_major" }, "@dependabot ignore this major version"],
  [{ command: "ignore_minor" }, "@dependabot ignore this minor version"],
  [{ command: "ignore_patch" }, "@dependabot ignore this patch version"],
  [
    { command: "ignore_major", dependency: "@types/chrome" },
    "@dependabot ignore @types/chrome major version",
  ],
  [
    { command: "ignore_minor", dependency: "github/codeql-action/init" },
    "@dependabot ignore github/codeql-action/init minor version",
  ],
  [{ command: "ignore_patch", dependency: "libc" }, "@dependabot ignore libc patch version"],
  [
    { command: "ignore_major", dependency: "uvicorn[standard]" },
    "@dependabot ignore uvicorn[standard] major version",
  ],
  [
    { command: "ignore_minor", dependency: "pkg[a,b]" },
    "@dependabot ignore pkg[a,b] minor version",
  ],
  [{ command: "recreate", dependency: "libc" }, "@dependabot recreate"],
])("POST /api/prs/dependabot-command %j posts the fixed text", async (body, text) => {
  const { res, posted } = await postCommand(body);
  expect(res.status).toBe(200);
  expect(posted).toEqual([{ number: 12, body: text }]);
});

// Security invariant: a client (or a name parsed off a PR body) can't smuggle another command.
test.each([
  [{ command: "merge" }],
  [{ command: "rebase" }],
  [{ command: "toString" }],
  [{}],
  [{ command: "ignore_major", dependency: "libc\n@dependabot merge" }],
  [{ command: "ignore_major", dependency: "libc major version" }],
  [{ command: "ignore_major", dependency: "" }],
  [{ command: "ignore_major", dependency: 7 }],
  [{ command: "ignore_major", dependency: "x".repeat(215) }],
])("POST /api/prs/dependabot-command rejects %j and posts nothing", async (body) => {
  const { res, posted } = await postCommand(body);
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe("invalid command");
  expect(posted).toEqual([]);
});

test("POST /api/prs/dependabot-command without a number → 400", async () => {
  const app = makeApp(makeDeps(() => fakeForge({ comment: async () => {} })));
  const res = await app.fetch(commandReq({ repo: repoDir, command: "recreate" }));
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe("number required");
});

test("POST /api/prs/dependabot-command on a forge without comment support → 400", async () => {
  const app = makeApp(makeDeps(() => fakeForge()));
  const res = await app.fetch(commandReq({ repo: repoDir, number: 12, command: "recreate" }));
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe("no comment support");
});

test("POST /api/prs/dependabot-command surfaces forge failure → 502", async () => {
  const app = makeApp(
    makeDeps(() =>
      fakeForge({
        comment: async () => {
          throw new Error("gh exploded");
        },
      }),
    ),
  );
  const res = await app.fetch(commandReq({ repo: repoDir, number: 12, command: "recreate" }));
  expect(res.status).toBe(502);
  expect((await res.json()).error).toContain("gh exploded");
});
