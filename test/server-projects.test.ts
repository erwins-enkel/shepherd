/**
 * Tests for POST /api/projects route.
 * Mirror the POST /api/repos block in test/server.test.ts.
 *
 * NOTE: repoRoot uses /tmp dirs (not config.repoRoot) to avoid the Bun zombie-git
 * issue that can wedge the root suite in Shepherd worktrees (see memory note).
 */
import { test, expect, beforeEach, afterEach } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionStore } from "../src/store";
import { SessionService } from "../src/service";
import { EventHub } from "../src/events";
import { makeApp, type AppDeps } from "../src/server";
import { AccessTokenService } from "../src/access-tokens";

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "shepherd-srv-projects-test-"));
});

afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }));

function makeDeps(): AppDeps {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const service = new SessionService({
    store,
    namer: async () => "x",
    worktree: {
      create: () => ({ worktreePath: "/wt", branch: "shepherd/x", isolated: true }),
      remove: () => {},
    } as any,
    herdr: {
      start: async () => ({
        terminalId: "term_x",
        cwd: "/wt",
        agent: "claude",
        agentStatus: "working",
        paneId: "p",
        tabId: "t",
        workspaceId: "w",
      }),
      list: () => [],
      stop: async () => {},
      send: () => {},
    } as any,
    events,
  });
  const usageLimits = {
    limits: () => ({
      session5h: null,
      week: null,
      perModelWeek: [],
      credits: null,
      stale: true,
      calibratedAt: null,
      subscriptionOnly: false,
    }),
    projections: () => [],
  };
  return { store, service, events, usageLimits };
}

/** Build a makeApp instance with a custom repoRoot backed by tmpRoot. */
function makeTestApp() {
  // We need to override config.repoRoot for each test; instead we call makeApp with
  // the real deps but swap the repoRoot by patching the module-level config temporarily.
  // Since that's fragile, we use the route directly by posting to the app and relying
  // on validateNewProject + createProject reading from the real config.repoRoot.
  //
  // For tests that need an isolated repoRoot, we pass it by creating the dir under
  // tmpRoot and using SHEPHERD_REPO_ROOT env override — but config is already loaded.
  // Simplest: use the real makeApp and override via the env before import is loaded
  // (not possible post-load). Instead: test at the level of createProject directly
  // for isolation, and for the route tests use the real config.repoRoot from the env.
  //
  // Per the task spec: "use the existing harness()/makeApp/postRepos-style helper
  // (copy the local post helper pattern)". We expose the app and a post helper.
  return makeApp(makeDeps());
}

/**
 * post helper — mirrors postRepos from server.test.ts, but targets /api/projects.
 * Accepts optional repoRoot so tests that need an isolated dir can override the
 * SHEPHERD_REPO_ROOT; however since config is loaded at module parse time, we
 * can't change it per-test. Instead we inject the tmpRoot as repoRoot via the
 * environment before the module is first imported. For this test file, we rely
 * on the server's config.repoRoot being the system default (HOME or similar)
 * and use tmpRoot as the target dir by calling createProject directly where needed.
 *
 * For the route-level tests (415, 400, 409) we use the real app — these tests
 * don't actually create directories, so repoRoot doesn't matter.
 *
 * For the happy-path "dir + commit present" test we use createProject directly
 * (covered at the repos layer per Task 2) OR we set SHEPHERD_REPO_ROOT before
 * the process starts. Since we can't do that here, the happy-path route test
 * only checks the 201 + RepoEntry shape, letting repos.test.ts own the fs assertions.
 */
function postProjects(
  app: ReturnType<typeof makeApp>,
  body: unknown,
  headers?: HeadersInit,
): Promise<Response> {
  return app.fetch(
    new Request("http://x/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

// ── Content-Type guard ────────────────────────────────────────────────────────

test("POST /api/projects missing Content-Type → 415", async () => {
  const app = makeTestApp();
  const res = await app.fetch(
    new Request("http://x/api/projects", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ name: "my-app", idea: "hello", createRemote: false }),
    }),
  );
  expect(res.status).toBe(415);
});

// ── Slug validation → 400 ─────────────────────────────────────────────────────

test("POST /api/projects bad slug (uppercase) → 400 newproject_failed_slug", async () => {
  const app = makeTestApp();
  const res = await postProjects(app, {
    name: "MyApp",
    idea: "some idea",
    createRemote: false,
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toBe("newproject_failed_slug");
});

test("POST /api/projects bad slug (spaces) → 400 newproject_failed_slug", async () => {
  const app = makeTestApp();
  const res = await postProjects(app, {
    name: "my app",
    idea: "",
    createRemote: false,
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toBe("newproject_failed_slug");
});

test("POST /api/projects bad slug (empty string) → 400 newproject_failed_slug", async () => {
  const app = makeTestApp();
  const res = await postProjects(app, {
    name: "",
    idea: "",
    createRemote: false,
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toBe("newproject_failed_slug");
});

test("POST /api/projects bad slug (leading dash) → 400 newproject_failed_slug", async () => {
  const app = makeTestApp();
  const res = await postProjects(app, {
    name: "-bad",
    idea: "",
    createRemote: false,
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toBe("newproject_failed_slug");
});

test("POST /api/projects bad slug (dotdot) → 400 newproject_failed_slug", async () => {
  const app = makeTestApp();
  const res = await postProjects(app, {
    name: "..",
    idea: "",
    createRemote: false,
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toBe("newproject_failed_slug");
});

test("POST /api/projects bad slug (trailing .git) → 400 newproject_failed_slug", async () => {
  const app = makeTestApp();
  const res = await postProjects(app, {
    name: "my-app.git",
    idea: "",
    createRemote: false,
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toBe("newproject_failed_slug");
});

// ── Idea validation → 400 ─────────────────────────────────────────────────────

test("POST /api/projects idea > 8000 chars → 400 newproject_failed_idea_too_long", async () => {
  const app = makeTestApp();
  const res = await postProjects(app, {
    name: "my-app",
    idea: "x".repeat(8001),
    createRemote: false,
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toBe("newproject_failed_idea_too_long");
});

// ── Target already exists → 409 ───────────────────────────────────────────────

test("POST /api/projects target already exists → 409 newproject_failed_exists", async () => {
  // We need the target dir to pre-exist inside config.repoRoot.
  // Import config to get the real repoRoot.
  const { config } = await import("../src/config");
  const targetName = "srv-proj-exists-test-" + Date.now();
  const targetDir = join(config.repoRoot, targetName);
  mkdirSync(targetDir, { recursive: true });
  try {
    const app = makeTestApp();
    const res = await postProjects(app, {
      name: targetName,
      idea: "should fail",
      createRemote: false,
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("newproject_failed_exists");
  } finally {
    rmSync(targetDir, { recursive: true, force: true });
  }
});

// ── Happy path: local-only create → 201 + RepoEntry shape ────────────────────
//
// We can't override config.repoRoot at runtime (it is module-level), so we use a
// sub-directory of the real repoRoot. The fs / git assertions (branch `main`, one
// commit, file content) live in test/repos.test.ts (Task 2).

test("POST /api/projects local-only happy path → 201 + RepoEntry shape", async () => {
  const { config } = await import("../src/config");
  const name = "srv-proj-happy-" + Date.now();
  const targetDir = join(config.repoRoot, name);
  try {
    const deps = makeDeps();
    const app = makeApp(deps);
    const res = await postProjects(app, {
      name,
      idea: "a simple todo app",
      createRemote: false,
    });
    // If git identity is not configured this will return 422 — skip gracefully.
    if (res.status === 422) {
      const body = await res.json();
      if (body.error === "newproject_failed_identity") {
        console.log("[skip] git identity not configured in test env");
        return;
      }
    }
    expect(res.status).toBe(201);
    const body = await res.json();
    // RepoEntry shape: name, path, display
    expect(typeof body.name).toBe("string");
    expect(body.name).toBe(name);
    expect(typeof body.path).toBe("string");
    expect(body.path).toContain(name);
    expect(typeof body.display).toBe("string");
    // No warning for local-only create
    expect(body.warning).toBeUndefined();
    // Dir must exist
    expect(existsSync(targetDir)).toBe(true);
    // #3105: a new project starts in project-bootstrap mode at P1.
    expect(deps.store.getRepoBootstrap(realpathSync(targetDir))).toEqual({
      state: "active",
      phase: 1,
      overrideAt: null,
      ciPendingAt: null,
    });
  } finally {
    if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
  }
});

// ── Partial-success: route surfaces 201 + warning field ──────────────────────
//
// The partial-success logic lives in createProject (repos.ts, Task 2).
// Here we verify the route correctly maps { ok: true, entry, warning } → 201 + warning.
//
// We inject a FAKE gh runner (deps.newProjectGhRunner) that throws ENOENT, simulating
// gh-not-installed → newproject_failed_gh_missing. This is mandatory: without it the
// route would invoke the REAL gh on a developer machine where gh is installed +
// authenticated, creating an actual private `srv-proj-partial-*` repo on every test
// run (the remote step is never cleaned up — only the local dir is). The local repo
// is kept on the partial failure, the response is 201 with the warning, and we remove
// the created dir afterwards.

test("POST /api/projects partial-success (gh missing) → 201 + warning", async () => {
  const { config } = await import("../src/config");
  const name = "srv-proj-partial-" + Date.now();
  const targetDir = join(config.repoRoot, name);
  // gh runner that fails as if gh were not installed — keeps the test fully offline.
  const ghMissing = () =>
    Promise.reject(Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }));
  try {
    const app = makeApp({ ...makeDeps(), newProjectGhRunner: ghMissing });
    const res = await postProjects(app, {
      name,
      idea: "test partial success",
      createRemote: true,
      visibility: "private",
    });
    // May 422 if git identity is not configured in the test env — skip gracefully.
    if (res.status === 422) {
      const body = await res.json();
      if (body.error === "newproject_failed_identity") {
        console.log("[skip] git identity not configured in test env");
        return;
      }
    }
    // The fake runner forces the gh-missing branch: local create succeeds, remote
    // step fails → 201 + warning. Deterministic, no network, no real repo.
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.name).toBe(name);
    expect(typeof body.path).toBe("string");
    expect(typeof body.display).toBe("string");
    expect(body.warning).toBe("newproject_failed_gh_missing");
  } finally {
    if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
  }
});

// ── GET /api/github/owners ────────────────────────────────────────────────────

function getOwners(app: ReturnType<typeof makeApp>): Promise<Response> {
  return app.fetch(new Request("http://x/api/github/owners", { method: "GET" }));
}

test("GET /api/github/owners → login + orgs from injected runner", async () => {
  const runner = async (args: string[]) => {
    if (args[1] === "user") return "octocat\n";
    if (args[1] === "user/orgs") return "acme-corp\nwidgets-inc\n";
    return "";
  };
  const app = makeApp({ ...makeDeps(), githubOwnersRunner: runner });
  const res = await getOwners(app);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.login).toBe("octocat");
  expect(body.orgs).toEqual(["acme-corp", "widgets-inc"]);
});

test("GET /api/github/owners gh failure → 200 with null login, empty orgs", async () => {
  const runner = () =>
    Promise.reject(Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }));
  const app = makeApp({ ...makeDeps(), githubOwnersRunner: runner });
  const res = await getOwners(app);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.login).toBeNull();
  expect(body.orgs).toEqual([]);
});

// ── GET /api/github/repos ───────────────────────────────────────────────────

function getRepos(app: ReturnType<typeof makeApp>): Promise<Response> {
  return app.fetch(new Request("http://x/api/github/repos", { method: "GET" }));
}

test("GET /api/github/repos → repos + login from injected runner, available true", async () => {
  // Use a name unlikely to exist under the real config.repoRoot so `cloned` stays false.
  const slug = "octocat/zz-clone-picker-fixture-xyz";
  const runner = async (args: string[]) => {
    if (args[1] === "user") return "octocat\n";
    return (
      JSON.stringify({
        nameWithOwner: slug,
        owner: "octocat",
        name: "zz-clone-picker-fixture-xyz",
        url: `https://github.com/${slug}.git`,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "2026-06-01T00:00:00Z",
      }) + "\n"
    );
  };
  const app = makeApp({ ...makeDeps(), githubReposRunner: runner });
  const res = await getRepos(app);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.available).toBe(true);
  expect(body.login).toBe("octocat");
  expect(body.repos).toHaveLength(1);
  expect(body.repos[0].nameWithOwner).toBe(slug);
  expect(body.repos[0].cloned).toBe(false);
});

test("GET /api/github/repos gh failure → 200 with empty list, available false", async () => {
  const runner = () =>
    Promise.reject(Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }));
  const app = makeApp({ ...makeDeps(), githubReposRunner: runner });
  const res = await getRepos(app);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.available).toBe(false);
  expect(body.repos).toEqual([]);
  expect(body.login).toBeNull();
});

test("GET /api/github/repos reports which credential helper git uses for github.com", async () => {
  const runner = async (args: string[]) => (args[1] === "user" ? "octocat\n" : "");
  const git = async () => "store\n";
  const app = makeApp({
    ...makeDeps(),
    githubReposRunner: runner,
    githubAccessRunners: { git },
  });
  const body = await (await getRepos(app)).json();
  expect(body.git).toEqual({ kind: "store", usesGh: false });
});

// ── GET /api/github/access ──────────────────────────────────────────────────

function getAccess(app: ReturnType<typeof makeApp>, url: string): Promise<Response> {
  return app.fetch(
    new Request(`http://x/api/github/access?url=${encodeURIComponent(url)}`, { method: "GET" }),
  );
}

test("GET /api/github/access → both sides of the clone for one repo", async () => {
  const gh = async (args: string[]) => {
    if (args[1] === "user") return "octocat\n";
    expect(args[1]).toBe("repos/acme/widget");
    return JSON.stringify({ pull: true, push: false });
  };
  const git = async () => "store\n";
  const app = makeApp({ ...makeDeps(), githubAccessRunners: { gh, git } });
  const res = await getAccess(app, "https://github.com/acme/widget.git");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    repo: "acme/widget",
    protocol: "https",
    git: { kind: "store", usesGh: false },
    gh: { state: "ok", login: "octocat", pull: true, push: false },
  });
});

test("GET /api/github/access reports an ssh clone URL as such", async () => {
  const gh = async (args: string[]) =>
    args[1] === "user" ? "octocat\n" : JSON.stringify({ pull: true, push: true });
  const app = makeApp({ ...makeDeps(), githubAccessRunners: { gh, git: async () => "" } });
  const body = await (await getAccess(app, "git@github.com:acme/widget.git")).json();
  expect(body.protocol).toBe("ssh");
  expect(body.repo).toBe("acme/widget");
});

test("GET /api/github/access for a non-GitHub URL → 400", async () => {
  const app = makeApp({
    ...makeDeps(),
    githubAccessRunners: { gh: async () => "", git: async () => "" },
  });
  const res = await getAccess(app, "https://gitlab.com/acme/widget.git");
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe("githubaccess_failed_url");
});

// ── POST /api/github/git-credentials ────────────────────────────────────────

function postGitCredentials(app: ReturnType<typeof makeApp>, headers?: HeadersInit) {
  return app.fetch(
    new Request("http://x/api/github/git-credentials", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: "{}",
    }),
  );
}

test("POST /api/github/git-credentials runs gh auth setup-git and returns the new helper", async () => {
  const ghCalls: string[][] = [];
  let configured = false;
  const gh = async (args: string[]) => {
    ghCalls.push(args);
    configured = true;
    return "";
  };
  const git = async () => (configured ? "!/usr/bin/gh auth git-credential\n" : "store\n");
  const app = makeApp({ ...makeDeps(), githubAccessRunners: { gh, git } });
  const res = await postGitCredentials(app);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, git: { kind: "gh", usesGh: true } });
  expect(ghCalls).toEqual([["auth", "setup-git"]]);
});

test("POST /api/github/git-credentials with gh logged out → 422 gitcreds_failed_logged_out", async () => {
  const gh = () =>
    Promise.reject(Object.assign(new Error("exit 4"), { code: 4, stderr: "run: gh auth login" }));
  const app = makeApp({ ...makeDeps(), githubAccessRunners: { gh, git: async () => "store\n" } });
  const res = await postGitCredentials(app);
  expect(res.status).toBe(422);
  expect((await res.json()).error).toBe("gitcreds_failed_logged_out");
});

test("POST /api/github/git-credentials without a JSON body → 415, gh never runs", async () => {
  let ran = false;
  const gh = async () => {
    ran = true;
    return "";
  };
  const app = makeApp({ ...makeDeps(), githubAccessRunners: { gh, git: async () => "" } });
  const res = await app.fetch(
    new Request("http://x/api/github/git-credentials", { method: "POST", body: "" }),
  );
  expect(res.status).toBe(415);
  expect(ran).toBe(false);
});

// ── #3112: multipart create with the PRD + design import ─────────────────────

test("POST /api/projects multipart: a traversal path → 400 newproject_failed_docs", async () => {
  const app = makeTestApp();
  const fd = new FormData();
  fd.append("project", JSON.stringify({ name: "x-app", idea: "", createRemote: false }));
  fd.append("prd", new File(["x"], "p.md"), "../p.md");
  const res = await app.fetch(new Request("http://x/api/projects", { method: "POST", body: fd }));
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "newproject_failed_docs" });
});

test("POST /api/projects multipart without a project field → 400", async () => {
  const app = makeTestApp();
  const fd = new FormData();
  fd.append("prd", new File(["x"], "p.md"));
  const res = await app.fetch(new Request("http://x/api/projects", { method: "POST", body: fd }));
  expect(res.status).toBe(400);
});

test("POST /api/projects multipart: a local fs failure → 422 generic with its detail", async () => {
  const { config } = await import("../src/config");
  const name = "srv-proj-fsfail-" + Date.now();
  const targetDir = join(config.repoRoot, name);
  try {
    const app = makeTestApp();
    const fd = new FormData();
    fd.append("project", JSON.stringify({ name, idea: "", createRemote: false }));
    // "a" lands as a file, so "a/b" needs a directory where that file sits.
    fd.append("design", new File(["x"], "a"), "a");
    fd.append("design", new File(["y"], "b"), "a/b");
    const res = await app.fetch(new Request("http://x/api/projects", { method: "POST", body: fd }));
    const body = await res.json();
    if (body.error === "newproject_failed_identity") {
      console.log("[skip] git identity not configured in test env");
      return;
    }
    expect(res.status).toBe(422);
    expect(body.error).toBe("newproject_failed_generic");
    expect(body.detail).toMatch(/ENOTDIR|EEXIST/);
    expect(existsSync(targetDir)).toBe(false);
  } finally {
    if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
  }
});

test("POST /api/projects multipart: the project JSON is validated like the JSON body", async () => {
  const app = makeTestApp();
  const fd = new FormData();
  fd.append("project", JSON.stringify({ name: "Bad Name", idea: "", createRemote: false }));
  const res = await app.fetch(new Request("http://x/api/projects", { method: "POST", body: fd }));
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "newproject_failed_slug" });
});

// ── #4416: the CLI's golden fixture through the real handler, into a bootstrap spawn ──────────
//
// test/fixtures/cli-project-create is what `shepherd project create` sends (cli/tests/project.rs
// checks its multipart parts against the same files). Here the same parts go through the real
// route with an injected gh runner (no real GitHub repo), land in the initial commit, and the
// bootstrap start the CLI sends next spawns with the bootstrap directive.

const FIXTURE = join(import.meta.dir, "fixtures", "cli-project-create");
type Manifest = { parts: { field: string; filename: string; file: string }[] };

function fixtureForm(project: Record<string, unknown>): FormData {
  const manifest = JSON.parse(readFileSync(join(FIXTURE, "parts.json"), "utf8")) as Manifest;
  const fd = new FormData();
  fd.append("project", JSON.stringify(project));
  for (const p of manifest.parts)
    fd.append(p.field, new File([readFileSync(join(FIXTURE, p.file))], "x"), p.filename);
  return fd;
}

const fixtureProject = () =>
  JSON.parse(readFileSync(join(FIXTURE, "project.json"), "utf8")) as Record<string, unknown>;

/** Deps with a real SessionService whose herdr/worktree are fakes capturing the spawn argv. */
function bootstrapDeps(gh: string[][]) {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const captured: { argv?: string[] } = {};
  const service = new SessionService({
    store,
    events,
    namer: async () => "boot",
    houseStackResolver: {
      resolve: async () => ({
        ok: true,
        resolvedAt: "2026-12-01T00:00:00.000Z",
        npm: [],
        crates: [],
        rustToolchain: null,
        swift: [],
        swiftToolchain: null,
        pypi: [{ name: "pytest", version: "9.1.0" }],
        pythonToolchain: "3.14.1",
      }),
    },
    worktree: {
      ensureBaseRef: async () => {},
      branchExists: () => false,
      create: () => ({ worktreePath: "/wt/boot", branch: "shepherd/boot", isolated: true }),
      remove: () => {},
      gitCommonDir: () => "/wt/boot/.git",
    } as any,
    herdr: {
      start: async (_n: string, _c: string, argv: string[]) => {
        captured.argv = argv;
        return { terminalId: "t1" };
      },
      listAsync: async () => [],
      stop: async () => {},
      send: () => {},
    } as any,
    detectBackend: () => "bwrap" as const,
    detectEgressBackend: () => "slirp4netns" as const,
  } as any);
  const deps: AppDeps = {
    ...makeDeps(),
    store,
    events,
    service,
    newProjectGhRunner: async (args) => {
      gh.push(args);
    },
  };
  return { deps, store, captured };
}

const gitFiles = (dir: string) =>
  execFileSync("git", ["-C", dir, "ls-tree", "-r", "--name-only", "HEAD"], { encoding: "utf8" })
    .trim()
    .split("\n");

test("CLI fixture: org/public remote, docs in the initial commit, bootstrap spawn", async () => {
  const { config } = await import("../src/config");
  const project = fixtureProject();
  const name = `${project.name as string}-${Date.now()}`;
  const dir = join(config.repoRoot, name);
  const gh: string[][] = [];
  const { deps, store, captured } = bootstrapDeps(gh);
  const app = makeApp(deps);
  try {
    const res = await app.fetch(
      new Request("http://x/api/projects", {
        method: "POST",
        body: fixtureForm({ ...project, name }),
      }),
    );
    const created = (await res.json()) as { path: string; warning?: string };
    expect(res.status).toBe(201);
    expect(created.warning).toBeUndefined();
    expect(gh).toEqual([
      ["auth", "status"],
      ["repo", "create", `acme/${name}`, "--source", dir, "--public", "--push"],
    ]);
    expect(gitFiles(dir)).toEqual(
      expect.arrayContaining([
        "docs/prd/prd.md",
        "docs/prd/api/endpoints.md",
        "docs/design/tokens.json",
        "docs/design/screens/list.md",
      ]),
    );

    // The start `project create` sends next (cli/src/commands/project.rs → send_start()).
    const en = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "ui", "messages", "en.json"), "utf8"),
    );
    const seed = (en.newproject_bootstrap_seed as string).replace("{idea}", project.idea as string);
    const start = await app.fetch(
      new Request("http://x/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": "pb:fixture" },
        body: JSON.stringify({
          repoPath: created.path,
          baseBranch: "main",
          prompt: seed,
          bootstrap: true,
        }),
      }),
    );
    expect(start.status).toBe(201);
    const session = (await start.json()) as { id: string };
    expect(store.get(session.id)?.bootstrap).toBe(true);
    const argv = captured.argv!;
    expect(argv[argv.indexOf("--append-system-prompt") + 1]).toContain("<bootstrap-directive>");
    expect(argv.join("\n")).toContain(seed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI fixture: a remote without owner is personal and private", async () => {
  const { config } = await import("../src/config");
  const project = fixtureProject();
  delete project.owner;
  const name = `todo-personal-${Date.now()}`;
  const dir = join(config.repoRoot, name);
  const gh: string[][] = [];
  const app = makeApp(bootstrapDeps(gh).deps);
  try {
    const res = await app.fetch(
      new Request("http://x/api/projects", {
        method: "POST",
        body: fixtureForm({ ...project, name, visibility: "private" }),
      }),
    );
    expect(res.status).toBe(201);
    expect(gh[1]).toEqual(["repo", "create", name, "--source", dir, "--private", "--push"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/projects multipart: over 500 documents → 413 newproject_failed_docs_size", async () => {
  const fd = new FormData();
  fd.append("project", JSON.stringify({ name: "too-many", createRemote: false }));
  for (let i = 0; i <= 500; i++) fd.append("prd", new File(["x"], "x"), `f${i}.md`);
  const res = await makeTestApp().fetch(
    new Request("http://x/api/projects", { method: "POST", body: fd }),
  );
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({ error: "newproject_failed_docs_size" });
});

test("POST /api/projects needs an unrestricted full token", async () => {
  const { config } = await import("../src/config");
  const saved = { cookieSecret: config.cookieSecret, token: config.token, host: config.host };
  Object.assign(config, { cookieSecret: "projects-test-secret", token: null, host: "127.0.0.1" });
  try {
    const deps = makeDeps();
    const tokens = new AccessTokenService(deps.store);
    const app = makeApp({ ...deps, accessTokens: tokens });
    const post = (token: string) =>
      app.fetch(
        new Request("http://localhost/api/projects", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ name: "Bad Name" }),
        }),
      );
    const submit = tokens.mint("cli", null, "submit", null).token;
    const restricted = tokens.mint("cli", null, "full", [tmpRoot]).token;
    const full = tokens.mint("cli", null, "full", null).token;
    for (const t of [submit, restricted]) {
      const res = await post(t);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "insufficient_scope" });
    }
    // An unrestricted full token reaches the handler (which then refuses the slug).
    expect((await post(full)).status).toBe(400);
  } finally {
    Object.assign(config, saved);
  }
});
