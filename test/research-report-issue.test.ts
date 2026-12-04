import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessTokenService } from "../src/access-tokens";
import { ASSISTANT_INGRESS_HEADER } from "../src/assistant-ingress";
import { BrowserTokenSigner } from "../src/browser-token";
import { config } from "../src/config";
import { EventHub } from "../src/events";
import { makeProductionForgeResolver } from "../src/forge/resolve";
import { makeAgentIngressApp, makeApp, type AppDeps } from "../src/server";
import { SessionService } from "../src/service";
import { SessionStore } from "../src/store";

const REPORT = { title: "Synthetic report title", body: "PRIVATE_RESEARCH_REPORT_BODY" };
const SLUG = "org/repo";
const API_REPO = `https://api.github.com/repos/${SLUG}`;
const ISSUE_URL = `https://github.com/${SLUG}/issues/42`;
const ISSUE = { id: 713, number: 42, repository_url: API_REPO, html_url: ISSUE_URL, ...REPORT };
const SIGNER = new BrowserTokenSigner(Buffer.alloc(32, 19));
const ENV_KEYS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_CONFIG_DIR",
  "SHEPHERD_AGENT_GH_APP_ID",
  "SHEPHERD_AGENT_GH_APP_KEY_FILE",
  "SHEPHERD_AGENT_GH_TOKEN_FILE",
] as const;

let root: string;
let repoPath: string;
let dbPath: string;
let deps: AppDeps;
let requests: Request[];
let reply: (req: Request) => Response | Promise<Response>;
let restore: Pick<typeof config, "repoRoot" | "cookieSecret" | "token">;
let env: Map<string, string | undefined>;

function git(...args: string[]) {
  execFileSync("git", ["-C", repoPath, ...args], { stdio: "ignore" });
}

function appDeps(store: SessionStore): AppDeps {
  const events = new EventHub();
  const service = new SessionService({
    store,
    events,
    namer: async () => "research",
    worktree: {} as never,
    herdr: {} as never,
  });
  return {
    store,
    events,
    service,
    usageLimits: {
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
    },
    assistantIngress: SIGNER,
    accessTokens: new AccessTokenService(store),
    resolveForge: makeProductionForgeResolver(
      store,
      { "github.internal": { type: "github" } },
      {
        fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          requests.push(req);
          return reply(req);
        }) as typeof fetch,
      },
    ),
    researchIssueToken: async () => "fixture-token",
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "shepherd-research-issue-"));
  repoPath = join(root, "repo");
  dbPath = join(root, "sessions.sqlite");
  mkdirSync(repoPath);
  mkdirSync(join(root, "foreign"));
  git("init", "-q");
  git("remote", "add", "origin", `https://github.com/${SLUG}.git`);
  restore = { repoRoot: config.repoRoot, cookieSecret: config.cookieSecret, token: config.token };
  Object.assign(config, { repoRoot: root, cookieSecret: "research-fixture", token: null });
  env = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  requests = [];
  reply = (req) => Response.json(ISSUE, { status: req.method === "POST" ? 201 : 200 });
  deps = appDeps(new SessionStore(dbPath));
});

afterEach(() => {
  for (const [key, value] of env) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  Object.assign(config, restore);
  rmSync(root, { recursive: true, force: true });
});

function create(overrides: Partial<Parameters<SessionStore["create"]>[0]> = {}) {
  return deps.store.create({
    name: "Research session",
    prompt: "Investigate the fixture",
    repoPath,
    baseBranch: "main",
    branch: null,
    worktreePath: repoPath,
    isolated: false,
    herdrSession: "default",
    herdrAgentId: "research-agent",
    sandboxApplied: "trusted",
    research: true,
    issueNumber: 7,
    ...overrides,
  });
}

function publishRequest(id: string, data: unknown = REPORT, key: string | null = SIGNER.sign(id)) {
  return new Request(`http://localhost/api/sessions/${id}/research-report-issue`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key && { [ASSISTANT_INGRESS_HEADER]: key }),
    },
    body: JSON.stringify(data),
  });
}

function publish(id: string, data?: unknown) {
  return makeAgentIngressApp(deps).fetch(publishRequest(id, data));
}

async function snapshot(id: string, readDeps = deps, grantedRepo = repoPath) {
  const { token } = readDeps.accessTokens!.mint("fixture reader", null, "read", [grantedRepo]);
  const response = await makeApp(readDeps).fetch(
    new Request("http://localhost/api/attention", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionIds: [id] }),
    }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const value = await response.json();
  expect(JSON.stringify(value)).not.toContain(REPORT.body);
  expect(JSON.stringify(value)).not.toContain(REPORT.title);
  return value.sessions[0];
}

test("publishes a session's report and keeps only its stable result across archive and reconnect", async () => {
  const { id } = create();
  const notifications: unknown[] = [];
  const reads: Promise<unknown>[] = [];
  const unsubscribe = deps.events.subscribe((event, data) => {
    if (event !== "session:attention-changed") return;
    notifications.push(data);
    reads.push(snapshot(id));
  });
  expect((await snapshot(id)).result).toBeUndefined();
  expect((await publish(id, { url: ISSUE_URL })).status).toBe(400);
  expect(requests).toHaveLength(0);

  const published = await publish(id);
  expect(published.status).toBe(200);
  const result = await published.json();
  expect(result).toEqual({ resultRef: expect.stringMatching(/^[a-f0-9]{64}$/), url: ISSUE_URL });
  expect(requests.map(({ method, url }) => [method, url])).toEqual([
    ["POST", `${API_REPO}/issues`],
    ["GET", `${API_REPO}/issues/42`],
  ]);
  expect(await requests[0]!.json()).toEqual(REPORT);
  expect(deps.store.get(id)?.issueNumber).toBe(7);
  expect(deps.store.getResearchIssuePublication(id, repoPath)).toEqual({
    url: ISSUE_URL,
    publication: { host: "github.com", slug: SLUG, id: 713, number: 42 },
  });
  expect((await snapshot(id)).result).toEqual(result);
  expect(await (await publish(id)).json()).toEqual(result);
  expect(notifications).toEqual([{ id }]);
  expect(await Promise.all(reads)).toEqual([expect.objectContaining({ result })]);
  unsubscribe();
  deps.store.archive(id);
  const reopened = appDeps(new SessionStore(dbPath));
  reopened.resolveForge = () => {
    throw new Error("snapshot must not resolve the forge");
  };
  expect(await snapshot(id, reopened)).toMatchObject({ availability: "archived", result });
  expect(await snapshot(id, reopened, join(root, "foreign"))).toEqual({
    id,
    availability: "unavailable",
  });
  expect((await publish(id)).status).toBe(401);
  expect(requests).toHaveLength(2);
});

test("only the correct live Research ingress can publish", async () => {
  const { id } = create();
  const other = create({ research: false });
  const ingress = makeAgentIngressApp(deps);
  expect((await ingress.fetch(publishRequest(id, REPORT, null))).status).toBe(401);
  expect((await ingress.fetch(publishRequest(id, REPORT, SIGNER.sign(other.id)))).status).toBe(401);
  expect((await publish(other.id)).status).toBe(404);
  const mainRequest = publishRequest(id);
  mainRequest.headers.set(
    "authorization",
    `Bearer ${deps.accessTokens!.mint("operator", null).token}`,
  );
  expect((await makeApp(deps).fetch(mainRequest)).status).toBe(404);
  expect(requests).toHaveLength(0);
});

test.each([
  [
    "the existing start issue",
    201,
    { number: 7, html_url: `https://github.com/${SLUG}/issues/7` },
    0,
  ],
  ["failed create", 422, {}, 0],
  [
    "wrong repository on create",
    201,
    { repository_url: "https://api.github.com/repos/other/repo" },
    0,
  ],
  ["wrong issue ID on read", 200, { id: 999 }, 1],
  ["a pull request on read", 200, { pull_request: {} }, 1],
  ["a missing issue on read", 404, {}, 1],
] as const)("does not report %s", async (_label, status, changes, reads) => {
  const { id } = create();
  reply = (req) =>
    req.method === "POST" && reads
      ? Response.json(ISSUE, { status: 201 })
      : Response.json({ ...ISSUE, ...changes }, { status });
  expect((await publish(id)).status).toBe(502);
  expect((await snapshot(id)).result).toBeUndefined();
  expect(requests.filter(({ method }) => method === "GET")).toHaveLength(reads);
});

test.each(["origin", "upstream"])(
  "refuses a private %s even with the public tracker cached",
  async (remote) => {
    const { id } = create();
    if (remote === "upstream") {
      git("remote", "set-url", "origin", "https://github.com/contributor/repo.git");
      git("remote", "add", "upstream", `https://github.com/${SLUG}.git`);
    }
    const cached = deps.resolveForge!(repoPath);
    expect(cached?.slug).toBe(SLUG);
    git("remote", "set-url", remote, `https://github.internal/${SLUG}.git`);
    expect(deps.resolveForge!(repoPath)).toBe(cached);
    expect((await publish(id)).status).toBe(422);
    expect((await snapshot(id)).result).toBeUndefined();
    expect(requests).toHaveLength(0);
  },
);

test("rechecks the tracker after resolving a credential", async () => {
  const { id } = create();
  deps.researchIssueToken = async () => {
    git("remote", "set-url", "origin", `https://github.internal/${SLUG}.git`);
    return "fixture-token";
  };
  expect((await publish(id)).status).toBe(409);
  expect(requests).toHaveLength(0);
});

test("publishes to the selected GitHub.com upstream of a fork", async () => {
  const { id } = create();
  git("remote", "set-url", "origin", "https://github.com/contributor/repo.git");
  git("remote", "add", "upstream", `https://github.com/${SLUG}.git`);
  expect((await publish(id)).status).toBe(200);
  expect(requests.map(({ url }) => url)).toEqual([`${API_REPO}/issues`, `${API_REPO}/issues/42`]);
});

test.each([307, 308])("never sends the report to an HTTP %i POST redirect", async (status) => {
  const { id } = create();
  const received: string[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      received.push(`${req.method} ${pathname}`);
      return pathname === "/create"
        ? new Response(null, { status, headers: { Location: "/redirect-target" } })
        : Response.json(ISSUE, { status: 201 });
    },
  });
  reply = (req) =>
    fetch(new URL("/create", server.url), {
      method: req.method,
      body: req.body,
      redirect: req.redirect,
    });
  expect((await publish(id)).status).toBe(502);
  expect(received).toEqual(["POST /create"]);
  expect(requests).toHaveLength(1);
  expect((await snapshot(id)).result).toBeUndefined();
});

test.each([
  ["GH_TOKEN", "env-gh-fixture", undefined],
  ["GITHUB_TOKEN", undefined, "env-github-fixture"],
  ["both", "env-gh-fixture", "env-github-fixture"],
] as const)(
  "trusted publication uses normal gh authentication with %s",
  async (_label, gh, github) => {
    const { id } = create();
    delete deps.researchIssueToken;
    process.env.GH_CONFIG_DIR = join(root, "empty-gh-config");
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    if (gh) process.env.GH_TOKEN = gh;
    if (github) process.env.GITHUB_TOKEN = github;
    expect((await publish(id)).status).toBe(200);
    expect(requests.map((req) => req.headers.get("authorization"))).toEqual([
      `Bearer ${gh ?? github}`,
      `Bearer ${gh ?? github}`,
    ]);
  },
);

test("restricted publication does not inherit server gh environment tokens", async () => {
  const { id } = create({ sandboxApplied: "standard" });
  delete deps.researchIssueToken;
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.GH_CONFIG_DIR = join(root, "empty-gh-config");
  process.env.GH_TOKEN = "env-gh-fixture";
  process.env.GITHUB_TOKEN = "env-github-fixture";
  expect((await publish(id)).status).toBe(503);
  expect(requests).toHaveLength(0);
});

test("serializes creation and retries only verification with the persisted receipt", async () => {
  const { id } = create();
  const started = Promise.withResolvers<void>();
  const written = Promise.withResolvers<Response>();
  reply = (req) => {
    if (req.method === "GET") return new Response(null, { status: 503 });
    started.resolve();
    return written.promise;
  };
  const first = publish(id);
  await started.promise;
  const duplicate = await publish(id);
  written.resolve(Response.json(ISSUE, { status: 201 }));
  expect(duplicate.status).toBe(409);
  expect((await first).status).toBe(502);
  expect((await snapshot(id)).result).toBeUndefined();
  deps = appDeps(new SessionStore(dbPath));
  deps.researchIssueToken = async () => null;
  expect((await publish(id)).status).toBe(409);
  git("remote", "set-url", "origin", `https://github.internal/${SLUG}.git`);
  expect((await publish(id)).status).toBe(409);
  git("remote", "set-url", "origin", `https://github.com/${SLUG}.git`);
  deps.researchIssueToken = async () => "fixture-token";
  reply = () => Response.json(ISSUE);
  expect((await publish(id)).status).toBe(200);
  expect(requests.map(({ method }) => method)).toEqual(["POST", "GET", "GET"]);
});

test("an ambiguous create stays unpublished and a retry does not create again", async () => {
  const { id } = create();
  reply = () => {
    throw new Error("connection lost");
  };
  expect((await publish(id)).status).toBe(502);
  expect((await publish(id)).status).toBe(409);
  expect(requests).toHaveLength(1);
  expect((await snapshot(id)).result).toBeUndefined();
});

test("a verified publication can finish while its session is being archived", async () => {
  const { id } = create();
  const checking = Promise.withResolvers<void>();
  const verified = Promise.withResolvers<Response>();
  reply = (req) => {
    if (req.method === "POST") return Response.json(ISSUE, { status: 201 });
    checking.resolve();
    return verified.promise;
  };
  const publishing = publish(id);
  await checking.promise;
  deps.store.archive(id);
  verified.resolve(Response.json(ISSUE));
  const result = await (await publishing).json();
  expect(result.url).toBe(ISSUE_URL);
  expect(await snapshot(id)).toMatchObject({ availability: "archived", result });
});

test("an already verified report PR remains the session's result", async () => {
  const { id } = create({ branch: "research-report" });
  const pr = "https://github.com/org/repo/pull/21";
  deps.store.recordResearchResultUrl(id, repoPath, "research-report", pr);
  expect((await (await publish(id)).json()).url).toBe(pr);
  expect(requests).toHaveLength(0);
});
