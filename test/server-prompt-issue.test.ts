import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { EventHub } from "../src/events";
import type { GitForge, Issue } from "../src/forge/types";
import { makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";
import type { Session, StandardCreateInput } from "../src/types";

// #4697: POST /api/sessions links (and claims) the issue a free-text prompt says to work on.

let tmpRoot: string;
let repoDir: string;
let warn: ReturnType<typeof spyOn<Console, "warn">>;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-prompt-issue-test-"));
  repoDir = join(tmpRoot, "repo");
  mkdirSync(repoDir);
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  rmSync(tmpRoot, { recursive: true, force: true });
});

const ISSUE: Issue = {
  number: 7,
  title: "Login fails",
  body: "It throws.",
  url: "https://github.com/acme/app/issues/7",
  labels: [],
  createdAt: 1,
  assignees: [],
  state: "open",
};

function harness(getIssue: () => Promise<Issue | null>, forge: Partial<GitForge> = {}) {
  const store = new SessionStore(":memory:");
  const creates: StandardCreateInput[] = [];
  const labeled: number[] = [];
  let reads = 0;
  const deps = {
    store,
    service: {
      create: async (input: StandardCreateInput) => {
        creates.push(input);
        return { id: "s1", desig: "TASK-1" } as Session;
      },
    },
    events: new EventHub(),
    usageLimits: { limits: () => ({}) },
    resolveForge: () => ({
      slug: "acme/app",
      getIssue: () => {
        reads++;
        return getIssue();
      },
      addIssueLabel: async (n: number) => void labeled.push(n),
      ...forge,
    }),
  } as unknown as AppDeps;
  const app = makeApp(deps);
  const post = async (prompt: string, extra: Record<string, unknown> = {}) => {
    const res = await app.fetch(
      new Request("http://x/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          repoPath: repoDir,
          baseBranch: "main",
          prompt,
          model: null,
          images: [],
          ...extra,
        }),
      }),
    );
    await new Promise((r) => setTimeout(r, 5)); // the claim is stamped after the response
    return res;
  };
  return { store, creates, labeled, post, reads: () => reads };
}

function seedSession(store: SessionStore, over: { prompt: string; issueNumber: number | null }) {
  return store.create({
    name: "live",
    repoPath: repoDir,
    baseBranch: "main",
    branch: "shepherd/live",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t",
    auto: false,
    ...over,
  });
}

const logged = () => warn.mock.calls.map((c) => String(c[0])).join("\n");

test("a prompt that says to work an open issue links and claims it", async () => {
  const h = harness(async () => ISSUE);
  const res = await h.post("work issue #7");
  expect(res.status).toBe(201);
  expect(h.creates).toHaveLength(1);
  expect(h.creates[0]!.issueRef).toEqual({
    number: 7,
    title: ISSUE.title,
    url: ISSUE.url,
    body: ISSUE.body,
  });
  expect(h.creates[0]!.prompt).toBe("work issue #7");
  expect(h.labeled).toEqual([7]);
});

test.each<[string, Issue | null, Partial<GitForge>, string]>([
  ["closed", { ...ISSUE, state: "closed" }, {}, "not open"],
  ["a PR", { ...ISSUE, url: "https://git.x/acme/app/pulls/7" }, {}, "pull request"],
  ["claimed", { ...ISSUE, labels: ["shepherd:active"] }, {}, "already claimed"],
  ["a markdown epic", { ...ISSUE, body: "- [ ] #8\n- [ ] #9" }, {}, "epic"],
  ["a native epic", ISSUE, { hasSubIssues: async () => true }, "epic"],
  [
    "possibly an epic",
    ISSUE,
    {
      hasSubIssues: async () => {
        throw new Error("sub-issues unreadable");
      },
    },
    "sub-issues unreadable",
  ],
  ["routed elsewhere", { ...ISSUE, body: "Target repo: acme/other" }, {}, "another repo"],
  ["unreadable", null, {}, "could not be read"],
])("an issue that is %s starts the task unlinked", async (_, issue, forge, reason) => {
  const h = harness(async () => issue, forge);
  const res = await h.post("work issue #7");
  expect(res.status).toBe(201);
  expect(h.creates).toHaveLength(1);
  expect(h.creates[0]!.issueRef).toBeUndefined();
  expect(h.labeled).toEqual([]);
  expect(logged()).toContain("[create] prompt names issue #7, not linked:");
  expect(logged()).toContain(reason);
});

test("a throwing forge read starts the task unlinked", async () => {
  const h = harness(async () => {
    throw new Error("gh exploded");
  });
  expect((await h.post("fix #7")).status).toBe(201);
  expect(h.creates[0]!.issueRef).toBeUndefined();
  expect(logged()).toContain("gh exploded");
});

test("an issue a live session already works stays with that session", async () => {
  const h = harness(async () => ISSUE);
  const live = seedSession(h.store, { prompt: "p", issueNumber: 7 });
  expect((await h.post("work issue #7")).status).toBe(201);
  expect(h.creates[0]!.issueRef).toBeUndefined();
  expect(h.labeled).toEqual([]);
  expect(logged()).toContain(`${live.desig} already works on it`);
});

test("several named issues are not linked", async () => {
  const h = harness(async () => ISSUE);
  await h.post("work #7 and #8");
  expect(h.creates[0]!.issueRef).toBeUndefined();
  expect(h.reads()).toBe(0);
});

test.each<[string, Record<string, unknown>]>([
  ["see #7 for context", {}],
  ['Fix pull request #7 ("chore: bump")', {}],
  ["work issue #7", { research: true }],
  ["work issue #7", { epicAuthoring: true }],
])("no lookup for %s %o", async (prompt, extra) => {
  const h = harness(async () => ISSUE);
  expect((await h.post(prompt, extra)).status).toBe(201);
  expect(h.reads()).toBe(0);
  expect(h.creates[0]!.issueRef).toBeUndefined();
});

test("an attached issue wins over the prompt", async () => {
  const h = harness(async () => ISSUE);
  const issueRef = { number: 3, title: "t", url: "https://github.com/acme/app/issues/3", body: "" };
  await h.post("work issue #7", { issueRef });
  expect(h.reads()).toBe(0);
  expect(h.creates[0]!.issueRef?.number).toBe(3);
  expect(h.labeled).toEqual([3]);
});
