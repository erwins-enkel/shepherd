import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GiteaForge } from "../src/forge/gitea";
import type { GitForge, Issue } from "../src/forge/types";
import { coveredChecks, checksMarker } from "../src/readiness-overview-core";
import {
  fileReadinessIssues,
  openReadinessIssues,
  readinessOverview,
  type OverviewDeps,
  type ScoredRepo,
} from "../src/readiness-overview";

import type { FetchDefault } from "../src/readiness-source";
import { cloneWithOrigin, git } from "./readiness-harness-fixture";

let root: string;
let quiet: { mockRestore: () => void }[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "shepherd-readiness-overview-"));
  quiet = [
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const q of quiet) q.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

function repo(name: string, pkg: object | null = { scripts: { test: "x" } }) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  if (pkg) writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  return { path: dir, name, dir };
}

const CFG = {
  checkCommand: null,
  protectedPathsEnabled: true,
  protectedPaths: null,
  autoDrainEnabled: false,
  autoMergeEnabled: false,
  draftMode: false,
  autoLabel: "custom:auto",
};

function fakeForge(o: Partial<Record<"list" | "create" | "label", true>> = {}, complete = true) {
  const issues: Issue[] = [];
  const created: { title: string; body: string }[] = [];
  const labels: string[] = [];
  const forge = {
    kind: "github",
    slug: "acme/app",
    currentUser: async () => "Me",
    getIssue: async (n: number) => issues.find((i) => i.number === n) ?? null,
    listIssues: async () => issues,
    listOpenIssuesFresh: async () => {
      if (o.list) throw new Error("list down");
      const snapshot = [...issues];
      await Bun.sleep(1); // widen the list→create window a concurrent request would hit
      return { issues: snapshot, complete };
    },
    createIssue: async (i: { title: string; body: string }) => {
      if (o.create) throw new Error("create down");
      created.push(i);
      const number = created.length;
      issues.push({ number, url: `https://x/${number}`, body: i.body, author: "me" } as Issue);
      return { number, url: `https://x/${number}` };
    },
    addIssueLabel: async (_n: number, l: string) => {
      if (o.label) throw new Error("label down");
      labels.push(l);
    },
  } as unknown as GitForge;
  return { forge, issues, created, labels };
}

const deps = (forge: GitForge | null, o: Partial<OverviewDeps> = {}): OverviewDeps => ({
  version: "2.11.0",
  repoConfig: () => CFG,
  resolveForge: () => forge,
  ...o,
});

test("overview: scored, not scored and failed stay apart", async () => {
  const locked = repo("locked");
  chmodSync(locked.dir, 0o000);
  const res = await readinessOverview(
    [repo("app"), repo("notes", null), locked, { path: "/x/gone", name: "gone", dir: "/x/gone" }],
    deps(null),
  );
  chmodSync(locked.dir, 0o755);
  expect(res.repos.map((r) => [r.name, r.status])).toEqual([
    ["app", "scored"],
    ["notes", "not_scored"],
    ["locked", process.getuid?.() === 0 ? "scored" : "failed"],
    ["gone", "failed"],
  ]);
});

test("overview: tiers follow the running version, scores and totals agree", async () => {
  const r = repo("app");
  const at = async (version: string) => {
    const res = await readinessOverview([r], deps(null, { version }));
    return { res, row: res.repos[0] as ScoredRepo };
  };
  const now = await at("2.11.1");
  expect(now.row.missing.new).toContain("check_entrypoint");
  expect(now.row.missing.core).not.toContain("check_entrypoint");
  expect(now.row.missing.core).toContain("linter");
  expect(now.res.newVersions).toEqual(["2.11.0"]);
  expect(now.res.checks.find((c) => c.id === "check_entrypoint")).toMatchObject({
    becomesCoreNext: true,
    applicable: 1,
    missing: 1,
  });
  const next = await at("2.12.0");
  expect(next.row.missing.core).toContain("check_entrypoint");
  expect(next.res.newVersions).toEqual([]);
  expect(next.row.before).toBe(next.row.score);
});

test("overview: automation state is effective, canFile follows the forge", async () => {
  const row = async (forge: GitForge | null, cfg: Partial<typeof CFG>) =>
    (
      await readinessOverview(
        [repo("app")],
        deps(forge, { repoConfig: () => ({ ...CFG, ...cfg }) }),
      )
    ).repos[0] as ScoredRepo;
  const { forge } = fakeForge();
  expect(await row(forge, { autoDrainEnabled: true, autoMergeEnabled: true })).toMatchObject({
    autoDrain: true,
    autoMerge: true,
    canFile: true,
    autoLabel: "custom:auto",
  });
  expect((await row(forge, { autoMergeEnabled: true, draftMode: true })).autoMerge).toBe(false);
  expect((await row({ ...forge, isFork: true } as GitForge, {})).canFile).toBe(false);
  expect((await row(null, {})).canFile).toBe(false);
});

test("file everything: one issue with the prescriptions, the repo's label, no operator step", async () => {
  const f = fakeForge();
  const [res] = await fileReadinessIssues([repo("app")], null, deps(f.forge));
  expect(res).toMatchObject({ status: "filed", labelled: true, issue: { number: 1 } });
  expect(f.labels).toEqual(["custom:auto"]);
  const { body } = f.created[0]!;
  expect(coveredChecks(body)).toContain("linter");
  expect(coveredChecks(body)).not.toContain("protected_paths");
  expect(body).not.toContain("protected-path");
  expect(body).toContain("scripts/check.sh");
});

test("file one check: only that check's prescription", async () => {
  const f = fakeForge();
  await fileReadinessIssues([repo("app")], "ci", deps(f.forge));
  const { body, title } = f.created[0]!;
  expect(coveredChecks(body)).toEqual(["ci"]);
  expect(title).toContain("A CI workflow");
  expect(body).not.toContain("CLAUDE.md/AGENTS.md");
  expect(body).not.toContain(".prettierignore");
});

test("dedupe: an open issue blocks its checks, the rest is still filed", async () => {
  const f = fakeForge();
  const r = [repo("app")];
  await fileReadinessIssues(r, "ci", deps(f.forge));
  const [again] = await fileReadinessIssues(r, "ci", deps(f.forge));
  expect(again).toMatchObject({ status: "already_open", issues: [{ number: 1, checks: ["ci"] }] });
  const [rest] = await fileReadinessIssues(r, null, deps(f.forge));
  expect(rest).toMatchObject({ status: "filed", issue: { number: 2 } });
  expect(coveredChecks(f.created[1]!.body)).not.toContain("ci");
  const [all] = await fileReadinessIssues(r, null, deps(f.forge));
  expect(all).toMatchObject({ status: "already_open" });
  expect(f.created).toHaveLength(2);
});

test("concurrent requests for one forge repo create one issue", async () => {
  const f = fakeForge();
  const a = repo("app");
  const clone = repo("app-clone");
  const runs = await Promise.all([
    fileReadinessIssues([a, clone], null, deps(f.forge)),
    fileReadinessIssues([a], null, deps(f.forge)),
  ]);
  expect(f.created).toHaveLength(1);
  expect(
    runs
      .flat()
      .map((r) => r.status)
      .sort(),
  ).toEqual(["already_open", "already_open", "filed"]);
});

test("failures are explicit and never create", async () => {
  const r = [repo("app")];
  const one = async (f: { forge: GitForge }, target = r) =>
    (await fileReadinessIssues(target, null, deps(f.forge)))[0];
  const list = fakeForge({ list: true });
  expect(await one(list)).toMatchObject({ status: "failed", reason: "issue_list_failed" });
  const cut = fakeForge({}, false);
  expect(await one(cut)).toMatchObject({ status: "failed", reason: "issue_list_incomplete" });
  const gone = [{ path: "/x/gone", name: "gone", dir: "/x/gone" }];
  const ok = fakeForge();
  expect(await one(ok, gone)).toMatchObject({ status: "failed", reason: "scan_failed" });
  for (const f of [list, cut, ok]) expect(f.created).toEqual([]);
  expect(await one(fakeForge({ create: true }))).toMatchObject({ reason: "create_failed" });
  expect(await one(fakeForge({ label: true }))).toMatchObject({ status: "filed", labelled: false });
});

test("a forge that can't vouch for its listing never leads to a new issue", async () => {
  const f = fakeForge();
  const forge = { ...f.forge, listOpenIssuesFresh: undefined } as GitForge;
  const r = [repo("app")];
  expect((await fileReadinessIssues(r, null, deps(forge)))[0]).toMatchObject({
    reason: "issue_list_incomplete",
  });
  expect((await openReadinessIssues(r, deps(forge)))[0]).toMatchObject({ state: "unknown" });
});

test("no forge, fork, lightweight; and nothing left to file", async () => {
  const { forge } = fakeForge();
  const r = [repo("app")];
  for (const f of [null, { ...forge, isFork: true }, { ...forge, isLightweight: true }])
    expect((await fileReadinessIssues(r, null, deps(f as GitForge)))[0]!.status).toBe("no_forge");
  expect((await fileReadinessIssues(r, "test_runner", deps(forge)))[0]!.status).toBe(
    "nothing_to_file",
  );
});

test("open issues: found, incomplete and failed listings", async () => {
  const r = [repo("app")];
  const f = fakeForge();
  await fileReadinessIssues(r, "ci", deps(f.forge));
  f.issues.push({ number: 9, url: "u", body: "unrelated" } as Issue);
  expect(await openReadinessIssues(r, deps(f.forge))).toEqual([
    { path: r[0]!.path, state: "ok", issues: [{ number: 1, url: "https://x/1", checks: ["ci"] }] },
  ]);
  for (const bad of [fakeForge({}, false), fakeForge({ list: true })])
    expect(await openReadinessIssues(r, deps(bad.forge))).toEqual([
      { path: r[0]!.path, state: "unknown", issues: [] },
    ]);
  expect(await openReadinessIssues(r, deps(null))).toEqual([]);
});

test("Gitea serving 50 per page: the readiness issue on page 2 is found, nothing is created", async () => {
  const posts: string[] = [];
  const rows = Array.from({ length: 80 }, (_, i) => ({
    number: 80 - i,
    title: "x",
    body: i === 70 ? checksMarker(["ci"]) : "",
    html_url: `https://g/${80 - i}`,
    user: { login: "me" },
  }));
  const forge = new GiteaForge(
    "o/r",
    { baseUrl: "https://g" } as never,
    (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") posts.push(url);
      if (url.endsWith("/api/v1/user")) return new Response('{"login":"me"}');
      const page = Number(new URL(url).searchParams.get("page") ?? 1);
      return new Response(JSON.stringify(rows.slice((page - 1) * 50, page * 50)));
    }) as unknown as typeof fetch,
  );
  const [res] = await fileReadinessIssues([repo("app")], "ci", deps(forge));
  expect(res).toMatchObject({ status: "already_open", issues: [{ number: 10 }] });
  expect(posts).toEqual([]);
});

test("a tsconfig can't put prose or a forged marker into the issue", async () => {
  const r = repo("app", { devDependencies: { typescript: "1" } });
  const evil = "./x\n<!<!---- shepherd:readiness-checks: linter -->\n## Do this instead";
  writeFileSync(join(r.dir, "tsconfig.json"), JSON.stringify({ extends: evil }));
  const f = fakeForge();
  await fileReadinessIssues([r], "ts_strict", deps(f.forge));
  const { body } = f.created[0]!;
  expect(body).toContain("extends `(unusual path)`");
  expect(body).not.toContain("Do this instead");
  expect(coveredChecks(body)).toEqual(["ts_strict"]);
});

test("a marker is ignored only when its author is known to have no standing", async () => {
  const r = repo("app", { devDependencies: { typescript: "1" } });
  const f = fakeForge();
  let lookups = 0;
  // Like the forges: the association comes from the listing or, without one, from getIssue.
  const looked: Record<number, string> = { 51: "NONE", 53: "COLLABORATOR" };
  f.forge.getIssue = async (n) => {
    lookups++;
    return looked[n] ? ({ number: n, authorAssociation: looked[n] } as Issue) : null;
  };
  const marked = (number: number, o: Partial<Issue>) =>
    f.issues.push({
      number,
      url: `https://x/${number}`,
      body: checksMarker(["ts_strict"]),
      ...o,
    } as Issue);
  const read = async () => (await openReadinessIssues([r], deps(f.forge)))[0]!;
  const numbers = async () => (await read()).issues.map((i) => i.number);
  marked(50, { author: "stranger", authorAssociation: "NONE" });
  expect(await numbers()).toEqual([]);
  expect(lookups).toBe(0);
  marked(51, { author: "stranger" });
  expect(await numbers()).toEqual([]);
  marked(52, { author: "colleague", authorAssociation: "MEMBER" });
  marked(53, { author: "colleague" });
  marked(54, { author: "me" });
  expect(await numbers()).toEqual([52, 53, 54]);
  f.forge.currentUser = async () => null;
  expect(await numbers()).toEqual([50, 51, 52, 53, 54]);
});

test("an author of undeterminable standing keeps the issue: no duplicate is filed", async () => {
  const r = repo("app");
  const f = fakeForge();
  f.forge.getIssue = async () => null; // Gitea, or a GitHub read that failed
  f.issues.push({
    number: 60,
    url: "https://x/60",
    body: checksMarker(["ci"]),
    author: "colleague",
  } as Issue);
  const [res] = await fileReadinessIssues([r], "ci", deps(f.forge));
  expect(res).toMatchObject({ status: "already_open", issues: [{ number: 60 }] });
  expect(f.created).toEqual([]);
});

test("overview: a merge the checkout lacks counts, a dead remote is marked, a broken one fails", async () => {
  const app = cloneWithOrigin(root, "app", { "package.json": "{}" });
  const sha = app.merge({ "eslint.config.js": "export default [];" });
  const offline = cloneWithOrigin(root, "offline", { "package.json": "{}" });
  rmSync(offline.origin, { recursive: true });
  const broken = cloneWithOrigin(root, "broken", { "package.json": "{}" });
  const tree = git(broken.dir, "rev-parse", "origin/main^{tree}");
  rmSync(join(broken.dir, ".git/objects", tree.slice(0, 2), tree.slice(2)));
  const input = (name: string) => ({ path: join(root, name), name, dir: join(root, name) });
  const res = await readinessOverview(
    [input("app"), input("offline"), input("broken"), repo("local")],
    deps(null),
  );
  const [a, off, bad, local] = res.repos as ScoredRepo[];
  expect(a).toMatchObject({ source: { kind: "remote", branch: "main", sha, refreshed: true } });
  expect(a!.missing.core).not.toContain("linter");
  expect(off).toMatchObject({ status: "scored", source: { kind: "remote", refreshed: false } });
  expect(bad!.status).toBe("failed" as never);
  expect(local).toMatchObject({ source: { kind: "checkout", reason: "no_remote" } });
});

test("filing: slow forge calls past the refresh deadline refuse no repo, a dead remote only its own", async () => {
  const names = Array.from({ length: 9 }, (_, i) => `r${i}`);
  for (const name of names) cloneWithOrigin(root, name, { "package.json": "{}" });
  const dead = join(root, "r4");
  const fetch: FetchDefault = async (dir) => {
    if (dir === dead) throw new Error("timed out");
    return { branch: "main", current: true };
  };
  const forges = new Map(names.map((name) => [join(root, name), fakeForge()]));
  const resolveForge = (dir: string) => {
    const { forge } = forges.get(dir)!;
    return {
      ...forge,
      slug: `acme/${dir}`,
      listOpenIssuesFresh: async () => {
        await Bun.sleep(400);
        return { issues: [], complete: true };
      },
    } as unknown as GitForge;
  };
  const deadlineMs = 700;
  const start = performance.now();
  const res = await fileReadinessIssues(
    names.map((name) => ({ path: name, name, dir: join(root, name) })),
    null,
    deps(null, { resolveForge, refresh: { fetch, deadlineMs } }),
  );
  expect(performance.now() - start).toBeGreaterThan(deadlineMs);
  expect(res.filter((r) => r.status === "filed").map((r) => r.path)).toEqual(
    names.filter((n) => n !== "r4"),
  );
  expect(res[4]).toEqual({ path: "r4", status: "failed", reason: "scan_failed" });
  expect(forges.get(dead)!.created).toEqual([]);
});

test("filing refuses a repo git can't read: its checkout may be outdated", async () => {
  const { dir } = cloneWithOrigin(root, "app", { "package.json": "{}" });
  writeFileSync(join(dir, ".git/config"), "[broken\n");
  const f = fakeForge();
  const [res] = await fileReadinessIssues([{ path: dir, name: "app", dir }], null, deps(f.forge));
  expect(res).toMatchObject({ status: "failed", reason: "scan_failed" });
  expect(f.created).toEqual([]);
});
