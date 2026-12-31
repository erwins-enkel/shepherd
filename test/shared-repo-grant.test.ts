/** Asking for, granting and revoking read access to another repo (src/shared-repo-grant.ts), and
 *  the routes and repo config behind it. */
import { describe, expect, test } from "bun:test";
import {
  GithubAppConfigError,
  IssueOutcomeUnknownError,
  type ReleaseScope,
} from "../src/agent-gh-app";
import { EventHub } from "../src/events";
import { GhPermissionRequestService } from "../src/gh-grant";
import { makeApp, type AppDeps } from "../src/server";
import {
  SHARED_REPO_GRANTS_EVENT,
  SHARED_REPO_REQUEST_EVENT,
  SharedRepoGrantService,
  SharedRepoRequestService,
  type RepoAccess,
  type SharedRepoGrantServiceDeps,
} from "../src/shared-repo-grant";
import { SessionStore } from "../src/store";
import { validateSharedRepos } from "../src/validate";

const REPO = "erwins-enkel/eefeedback";
const session = {
  desig: "TASK-1",
  name: "n",
  prompt: "p",
  repoPath: "/repo",
  baseBranch: "main",
  branch: null,
  worktreePath: "/repo",
  isolated: true,
  herdrSession: "h",
  herdrAgentId: "a",
  claudeSessionId: "c",
  status: "running" as const,
  sandboxApplied: "standard" as const,
};

const source: SharedRepoGrantServiceDeps["source"] = {
  sharedToken: async () => ({ token: "ghs_x", expiresAt: 1e15 }),
  checkIssueAccess: async () => true,
  createIssue: async () => ({ number: 7, url: `https://github.com/${REPO}/issues/7` }),
  releaseSession: async () => ({ ok: true, revoked: 1 }),
};

function setup(over: Partial<SharedRepoGrantServiceDeps> = {}) {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const emitted: [string, unknown][] = [];
  events.subscribe((event, data) => void emitted.push([event, data]));
  const steers: string[] = [];
  const steer = async (_id: string, text: string) => (steers.push(text), true);
  const requests = new SharedRepoRequestService({ events, steer, steerDelayMs: 5 });
  const s = store.create(session as unknown as Parameters<SessionStore["create"]>[0]);
  const refreshed: string[] = [];
  const grants = new SharedRepoGrantService({
    store,
    events,
    requests,
    source,
    sync: {
      isPrepared: () => true,
      status: ({ repoPath }) =>
        [
          ...(store.getRepoConfig(repoPath).sharedRepos ?? []).map((repo) => ({
            repo,
            source: "repo" as const,
          })),
          ...(store.get(s.id)?.sharedRepoGrants ?? []).map(({ repo }) => ({
            repo,
            source: "session" as const,
          })),
        ].map((e) => ({ ...e, status: "ready" as const })),
      forget: async () => {},
    },
    refresher: { isRunning: () => true, refreshNow: async (id) => void refreshed.push(id) },
    appModeConfigured: () => true,
    isClosing: () => false,
    addToProject: async (repoPath, repo) => (store.addSharedRepo(repoPath, repo), null),
    steer,
    now: () => 100,
    ...over,
  });
  const ask = (repo = REPO, access: RepoAccess = "read") => {
    const state = requests.request(s.id, repo, "read the API", access);
    if (state.status !== "open") throw new Error(state.status);
    return state.request;
  };
  return { store, events, emitted, steers, requests, s, refreshed, grants, ask };
}

describe("SharedRepoRequestService", () => {
  test("re-asking re-attaches; another repo is refused while one is open", () => {
    const h = setup();
    const request = h.ask();
    expect(h.requests.request(h.s.id, REPO.toUpperCase(), "again")).toEqual({
      status: "open",
      request,
    });
    expect(h.requests.request(h.s.id, "o/other", "x")).toEqual({ status: "busy", request });
    expect(h.requests.resolve(h.s.id, "stale", "granted")).toBe(false);
    expect(h.requests.get(h.s.id)).toEqual(request);
  });

  test("an answer no call waited for is steered", async () => {
    const h = setup();
    h.requests.resolve(h.s.id, h.ask().id, "denied");
    await Bun.sleep(20);
    expect(h.steers).toEqual([expect.stringContaining(`declined access to \`${REPO}\``)]);
  });
});

describe("SharedRepoGrantService", () => {
  test("this session: stored, announced, refreshed, audited, then resolved", async () => {
    const h = setup();
    const request = h.ask();
    const waiting = h.requests.wait(h.s.id, request.id, 1000);
    expect(await h.grants.grant(h.s.id, request.id, false, "operator")).toEqual({ ok: true });
    expect(await waiting).toBe("granted");
    const grant = { repo: REPO, access: "read" as const, grantedAt: 100, grantedBy: "operator" };
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([grant]);
    expect(h.store.getRepoConfig("/repo").sharedRepos).toEqual([]);
    expect(h.emitted).toContainEqual([
      SHARED_REPO_GRANTS_EVENT,
      { id: h.s.id, sharedRepoGrants: [grant] },
    ]);
    expect(h.emitted.at(-1)).toEqual([SHARED_REPO_REQUEST_EVENT, { id: h.s.id, request: null }]);
    expect(h.refreshed).toEqual([h.s.id]);
  });

  test("always: joins the project's list, not the session", async () => {
    const h = setup();
    expect(await h.grants.grant(h.s.id, h.ask().id, true, "operator")).toEqual({ ok: true });
    expect(h.store.getRepoConfig("/repo").sharedRepos).toEqual([REPO]);
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);
  });

  test("a full project list refuses and keeps the request open", async () => {
    const h = setup({ addToProject: async () => "full" });
    const { id } = h.ask();
    expect(await h.grants.grant(h.s.id, id, true, "operator")).toMatchObject({
      ok: false,
      code: "list-refused",
    });
    expect(h.requests.get(h.s.id)?.id).toBe(id);
  });

  test("only the named request is granted", async () => {
    const h = setup();
    const { id } = h.ask();
    expect(await h.grants.grant(h.s.id, "other", false, "operator")).toMatchObject({
      status: 409,
      code: "stale-request",
    });
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);
    expect(h.requests.get(h.s.id)?.id).toBe(id);
  });

  test("denied while GitHub answers: nothing granted", async () => {
    const h: ReturnType<typeof setup> = setup({
      source: {
        ...source,
        sharedToken: async () => {
          h.requests.resolve(h.s.id, id, "denied");
          return { token: "ghs_x", expiresAt: 1e15 };
        },
      },
    });
    const { id } = h.ask();
    expect(await h.grants.grant(h.s.id, id, true, "operator")).toMatchObject({
      code: "stale-request",
    });
    expect(h.store.getRepoConfig("/repo").sharedRepos).toEqual([]);
  });

  test.each([
    ["resume-needed", { refresher: { isRunning: () => false, refreshNow: async () => {} } }],
    ["app-mode-off", { appModeConfigured: () => false }],
    [
      "repo-unreachable",
      {
        source: {
          ...source,
          sharedToken: async () => {
            throw new GithubAppConfigError("not installed");
          },
        },
      },
    ],
    [
      "mint-failed",
      {
        source: {
          ...source,
          sharedToken: async () => {
            throw new Error("GitHub 502");
          },
        },
      },
    ],
  ] as [string, Partial<SharedRepoGrantServiceDeps>][])(
    "%s: refused, nothing stored, request stays open",
    async (code, over) => {
      const h = setup(over);
      const { id } = h.ask();
      expect(await h.grants.grant(h.s.id, id, false, "operator")).toMatchObject({
        ok: false,
        code,
      });
      expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);
      expect(h.requests.get(h.s.id)?.id).toBe(id);
    },
  );

  test("revoke takes back one repo and tells the agent; archive ends the rest", async () => {
    const h = setup();
    await h.grants.grant(h.s.id, h.ask().id, false, "operator");
    await h.grants.grant(h.s.id, h.ask("o/lib").id, false, "operator");
    expect(await h.grants.revoke(h.s.id, REPO.toUpperCase(), "operator")).toEqual({ ok: true });
    expect(h.store.get(h.s.id)?.sharedRepoGrants?.map((g) => g.repo)).toEqual(["o/lib"]);
    expect(h.steers.some((t) => t.includes("revoked"))).toBe(true);
    expect(await h.grants.revoke(h.s.id, REPO, "operator")).toMatchObject({ code: "not-granted" });
    await h.grants.endForArchive(h.s.id);
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);
  });
});

test("revoking a repo the project also lists doesn't tell the agent it lost access", async () => {
  const h = setup();
  await h.grants.grant(h.s.id, h.ask().id, false, "operator");
  h.store.addSharedRepo("/repo", REPO);
  expect(await h.grants.revoke(h.s.id, REPO, "operator")).toEqual({ ok: true });
  expect(h.steers.some((t) => t.includes("revoked"))).toBe(false);
});

test("a repo that becomes ready answers its open request, and no other", () => {
  const h = setup();
  h.ask();
  h.requests.settleReady(h.s.id, ["o/other"]);
  expect(h.requests.get(h.s.id)).not.toBeNull();
  h.requests.settleReady(h.s.id, [REPO.toUpperCase()]);
  expect(h.requests.get(h.s.id)).toBeNull();
  expect(h.requests.request(h.s.id, REPO, "again")).toEqual({ status: "granted" });
});

test("a grant no call received is void once the repo is removed; a denial is kept", async () => {
  const h = setup();
  h.requests.resolve(h.s.id, h.ask().id, "granted");
  h.requests.dropGranted(h.s.id, [REPO]);
  await Bun.sleep(20); // past the steer delay
  expect(h.steers).toEqual([]);
  expect(h.requests.request(h.s.id, REPO, "again").status).toBe("open");
  h.requests.resolve(h.s.id, h.requests.get(h.s.id)!.id, "denied");
  h.requests.dropGranted(h.s.id, [REPO]);
  expect(h.requests.request(h.s.id, REPO, "again")).toEqual({ status: "denied" });
});

describe("creating issues", () => {
  const ISSUE = { title: "Bug", body: "It breaks" };
  const granted = async (over: Partial<SharedRepoGrantServiceDeps> = {}) => {
    const h = setup(over);
    const { id } = h.ask(REPO, "create_issues");
    const r = await h.grants.grant(h.s.id, id, false, "operator", "create_issues");
    expect(r).toEqual({ ok: true });
    return h;
  };
  const log = (h: ReturnType<typeof setup>) =>
    h.store.ghGrantLog(h.s.id).map((r) => [r.permission, r.action, r.detail]);

  test("a grant needs no membrane, touches none, and allows issues but not reading", async () => {
    const h = await granted({
      refresher: {
        isRunning: () => false,
        refreshNow: async () => {
          throw new Error("must not refresh");
        },
      },
    });
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toMatchObject([
      { repo: REPO, access: "create_issues" },
    ]);
    expect(await h.grants.createIssue(h.s.id, REPO.toUpperCase(), ISSUE)).toMatchObject({
      ok: true,
      number: 7,
    });
    expect(log(h)).toContainEqual([
      `issues:${REPO}`,
      "issue-created",
      `https://github.com/${REPO}/issues/7`,
    ]);
  });

  test("a read grant, another repo, or no grant creates nothing", async () => {
    let calls = 0;
    const counting = { ...source, createIssue: async () => (calls++, null) };
    const h = setup({ source: counting });
    await h.grants.grant(h.s.id, h.ask().id, false, "operator");
    expect(await h.grants.createIssue(h.s.id, REPO, ISSUE)).toMatchObject({ code: "not-granted" });
    expect(await h.grants.createIssue(h.s.id, "o/x", ISSUE)).toMatchObject({ code: "not-granted" });
    expect(calls).toBe(0);
  });

  test("an answer for the wrong access, or for always, grants nothing", async () => {
    const h = setup();
    const { id } = h.ask(REPO, "create_issues");
    expect(await h.grants.grant(h.s.id, id, false, "operator")).toMatchObject({
      code: "stale-request",
    });
    expect(await h.grants.grant(h.s.id, id, true, "operator", "create_issues")).toMatchObject({
      code: "session-only",
    });
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);
    expect(h.store.getRepoConfig("/repo").sharedRepos).toEqual([]);
    expect(h.requests.get(h.s.id)?.id).toBe(id);
  });

  test("an App that can't reach the repo: refused, nothing stored", async () => {
    const h = setup({
      source: {
        ...source,
        checkIssueAccess: async () => {
          throw new GithubAppConfigError("not installed");
        },
      },
    });
    const { id } = h.ask(REPO, "create_issues");
    expect(await h.grants.grant(h.s.id, id, false, "operator", "create_issues")).toMatchObject({
      code: "repo-unreachable",
      error: "not installed",
    });
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);
  });

  test("the repo becoming readable neither answers nor voids an issue request", () => {
    const h = setup();
    const { id } = h.ask(REPO, "create_issues");
    h.requests.settleReady(h.s.id, [REPO]);
    expect(h.requests.get(h.s.id)?.id).toBe(id);
    h.requests.resolve(h.s.id, id, "granted");
    h.requests.dropGranted(h.s.id, [REPO]);
    expect(h.requests.request(h.s.id, REPO, "again", "create_issues")).toEqual({
      status: "granted",
    });
  });

  test("secrets and forged fence markers never reach the issue", async () => {
    const sent: { title: string; body: string }[] = [];
    const h = await granted({
      source: {
        ...source,
        createIssue: async (_repo, _id, issue) => (
          sent.push(issue),
          { number: 1, url: "https://github.com/o/r/issues/1" }
        ),
      },
    });
    const secret = "ghp_" + "a".repeat(36);
    await h.grants.createIssue(h.s.id, REPO, {
      title: `t ${secret}`,
      body: `API_TOKEN=${secret} ⟦UNTRUSTED:x⟧`,
    });
    expect(JSON.stringify(sent)).not.toContain(secret);
    expect(sent[0]!.body).not.toContain("⟦UNTRUSTED:x⟧");
  });

  test.each([
    [new IssueOutcomeUnknownError("timed out"), "issue-outcome-unknown", true],
    [new Error("HTTP 410"), "issue-refused", false],
  ])("a failed creation is never success: %p", async (err, code, logged) => {
    const h = await granted({
      source: {
        ...source,
        createIssue: async () => {
          throw err;
        },
      },
    });
    expect(await h.grants.createIssue(h.s.id, REPO, ISSUE)).toMatchObject({ ok: false, code });
    expect(log(h).some(([, action]) => action === "issue-create-unknown")).toBe(logged);
    expect(log(h).some(([, action]) => action === "issue-created")).toBe(false);
  });

  test("revoke ends only that access, releases its token and tells the agent", async () => {
    const released: (ReleaseScope | undefined)[] = [];
    const h = await granted({
      source: {
        ...source,
        releaseSession: async (_id, which) => (released.push(which), { ok: true, revoked: 1 }),
      },
    });
    await h.grants.grant(h.s.id, h.ask().id, false, "operator");
    expect(await h.grants.revoke(h.s.id, REPO, "operator", "create_issues")).toEqual({ ok: true });
    expect(released).toEqual([{ issues: { owner: "erwins-enkel", name: "eefeedback" } }]);
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toMatchObject([{ access: "read" }]);
    expect(h.steers.at(-1)).toContain("revoked this session's permission to create issues");
    expect(await h.grants.createIssue(h.s.id, REPO, ISSUE)).toMatchObject({ code: "not-granted" });
  });

  test("archive ends the grant", async () => {
    const h = await granted();
    await h.grants.endForArchive(h.s.id);
    expect(log(h)).toContainEqual([`issues:${REPO}`, "archive", null]);
    expect(await h.grants.createIssue(h.s.id, REPO, ISSUE)).toMatchObject({ code: "not-granted" });
  });

  test("an answer after endForArchive, before the session is archived, grants nothing", async () => {
    let closing = false;
    let mints = 0;
    const h = setup({
      isClosing: () => closing,
      source: { ...source, checkIssueAccess: async () => (mints++, true) },
    });
    const { id } = h.ask(REPO, "create_issues");
    closing = true;
    await h.grants.endForArchive(h.s.id);
    expect(await h.grants.grant(h.s.id, id, false, "operator", "create_issues")).toMatchObject({
      status: 409,
      code: "session-closing",
    });
    expect(mints).toBe(0);
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);
  });

  test("an archive that starts while GitHub answers: nothing granted", async () => {
    let closing = false;
    const h = setup({
      isClosing: () => closing,
      source: { ...source, checkIssueAccess: async () => (closing = true) },
    });
    const { id } = h.ask(REPO, "create_issues");
    expect(await h.grants.grant(h.s.id, id, false, "operator", "create_issues")).toMatchObject({
      code: "session-closing",
    });
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);
  });

  test("stored grants: no access means read, an unknown one is dropped", () => {
    const h = setup();
    const at = { grantedAt: 1, grantedBy: "operator" };
    const stored = [
      { repo: "o/old", ...at },
      { repo: "o/new", access: "admin", ...at },
    ];
    h.store.setSharedRepoGrants(h.s.id, stored as never);
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([
      { repo: "o/old", access: "read", ...at },
    ]);
  });
});

describe("routes", () => {
  function routes() {
    const h = setup();
    const checked: string[] = [];
    const resynced: string[] = [];
    const ghPermissionRequests = new GhPermissionRequestService({ events: h.events });
    const app = makeApp({
      store: h.store,
      events: h.events,
      service: {} as unknown,
      ghPermissionRequests,
      sharedRepoRequests: h.requests,
      sharedRepoGrants: h.grants,
      checkSharedRepo: async (repo: string) => {
        checked.push(repo);
        if (repo === "o/missing") throw new GithubAppConfigError("App not installed on o/missing");
      },
      resyncSharedRepos: async (dir: string) => void resynced.push(dir),
    } as unknown as AppDeps);
    const send = (method: string, path: string, body?: unknown) =>
      app.fetch(
        new Request(`http://x${path}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    return { ...h, send, checked, resynced };
  }

  test("only a full, current answer grants", async () => {
    const h = routes();
    const request = h.ask();
    const path = `/api/sessions/${h.s.id}/shared-repo-request`;
    expect(await (await h.send("GET", "/api/shared-repo-requests")).json()).toEqual({
      [h.s.id]: request,
    });
    // Clients that know only `workflows` requests never see this one, and can't answer it.
    expect(await (await h.send("GET", "/api/gh-permission-requests")).json()).toEqual({});
    const old = `/api/sessions/${h.s.id}/gh-permission-request`;
    expect((await h.send("POST", old, { outcome: "granted" })).ok).toBe(false);

    expect((await h.send("POST", path, { outcome: "granted" })).status).toBe(400);
    const stale = await h.send("POST", path, { requestId: "old", outcome: "granted" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "stale-request" });
    expect((await h.send("POST", path, { requestId: "old", outcome: "denied" })).status).toBe(409);
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);

    const ok = await h.send("POST", path, { requestId: request.id, outcome: "granted" });
    expect(ok.status).toBe(200);
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toHaveLength(1);

    const revoke = `/api/sessions/${h.s.id}/shared-repo-grants?repo=`;
    expect((await h.send("DELETE", revoke + "nope")).status).toBe(400);
    expect((await h.send("DELETE", revoke + encodeURIComponent(REPO))).status).toBe(200);
    expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);
  });
});

test("route: an issue request needs an answer that names issue creation", async () => {
  const h = setup();
  const app = makeApp({
    store: h.store,
    events: h.events,
    service: {} as unknown,
    sharedRepoRequests: h.requests,
    sharedRepoGrants: h.grants,
  } as unknown as AppDeps);
  const send = async (method: string, path: string, body?: unknown) => {
    const init = { method, headers: { "content-type": "application/json" } };
    const url = `http://x/api/sessions/${h.s.id}/${path}`;
    return (await app.fetch(new Request(url, { ...init, body: JSON.stringify(body) }))).status;
  };
  const answer = { requestId: h.ask(REPO, "create_issues").id, outcome: "granted" };
  const path = "shared-repo-request";
  expect(await send("POST", path, answer)).toBe(409);
  expect(await send("POST", path, { ...answer, access: "nope" })).toBe(400);
  expect(await send("POST", path, { ...answer, access: "create_issues", remember: true })).toBe(
    400,
  );
  expect(h.store.get(h.s.id)?.sharedRepoGrants).toEqual([]);
  expect(await send("POST", path, { ...answer, access: "create_issues" })).toBe(200);
  const revoke = `shared-repo-grants?repo=${encodeURIComponent(REPO)}`;
  expect(await send("DELETE", revoke)).toBe(404);
  expect(await send("DELETE", `${revoke}&access=nope`)).toBe(400);
  expect(await send("DELETE", `${revoke}&access=create_issues`)).toBe(200);
});

describe("config", () => {
  test("validateSharedRepos normalizes, dedupes and caps", () => {
    expect(
      validateSharedRepos(["o/a", "https://github.com/O/A.git", "git@github.com:o/b"]),
    ).toEqual({ ok: true, value: ["o/a", "o/b"] });
    expect(validateSharedRepos(["https://gitlab.com/o/a"]).ok).toBe(false);
    expect(validateSharedRepos("o/a").ok).toBe(false);
    expect(validateSharedRepos(Array.from({ length: 21 }, (_, i) => `o/r${i}`)).ok).toBe(false);
  });

  test("a config write that omits the list keeps it", () => {
    const { store } = setup();
    store.addSharedRepo("/repo", "o/a");
    store.setRepoConfig("/repo", { ...store.getRepoConfig("/repo"), sharedRepos: undefined });
    expect(store.getRepoConfig("/repo").sharedRepos).toEqual(["o/a"]);
  });
});
