import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GithubAppConfigError, type ReleaseScope } from "../src/agent-gh-app";
import type { GithubRepo } from "../src/forge/remote";
import {
  effectiveSharedRepos,
  normalizeSharedRepo,
  sharedReposDir,
  SharedRepoSync,
} from "../src/shared-repos";

let root: string;
let prevXdg: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "shared-repos-"));
  prevXdg = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = root;
});
afterEach(() => {
  if (prevXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = prevXdg;
  rmSync(root, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-24T12:00:00Z");
const HOUR = 3_600_000;
const target = { sessionId: "s1", repoPath: "/repos/own" };

function harness(initial: string[]) {
  const h = {
    repos: initial,
    now: NOW,
    /** Per lowercased slug: what the next mint does. */
    fail: {} as Record<string, Error | undefined>,
    released: [] as ReleaseScope[],
    own: "acme/own" as string | null,
    ownLookups: 0,
    ready: [] as string[][],
    removed: [] as string[][],
    sync: null as unknown as SharedRepoSync,
  };
  h.sync = new SharedRepoSync({
    now: () => h.now,
    entries: (_target, own) => effectiveSharedRepos(own, h.repos, []),
    ownRepo: async () => (h.ownLookups++, h.own),
    onReady: (_id, repos) => h.ready.push(repos),
    onRemoved: (_id, repos) => h.removed.push(repos),
    source: {
      sharedToken: async (r: GithubRepo, sessionId: string) => {
        const err = h.fail[`${r.owner}/${r.name}`.toLowerCase()];
        if (err) throw err;
        return { token: `ghs_${sessionId}-${r.name}`, expiresAt: NOW + HOUR };
      },
      releaseSession: async (_id, which = "all") => {
        h.released.push(which);
        return { ok: true, revoked: 1 };
      },
    },
  });
  return h;
}

const token = (name: string) => join(sharedReposDir("s1"), "tokens", name);

/** What git would log in with for `url`, with the host's own github.com helper configured. */
function credential(url: string): string {
  const home = join(root, "home.gitconfig");
  writeFileSync(
    home,
    '[credential "https://github.com"]\n\thelper =\n\thelper = "!f() { echo username=x; echo password=OWN; }; f"\n',
  );
  const dir = sharedReposDir("s1");
  const r = spawnSync("git", ["credential", "fill"], {
    input: `url=${url}\n\n`,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: home,
      GIT_TERMINAL_PROMPT: "0",
      SHEPHERD_SHARED_REPOS_DIR: dir,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "include.path",
      GIT_CONFIG_VALUE_0: join(dir, "gitconfig"),
    },
  });
  return /^password=(.*)$/m.exec(r.stdout)?.[1] ?? "";
}

test("normalizeSharedRepo: slug, https and ssh forms; github.com only", () => {
  for (const raw of [
    "Acme/lib",
    " Acme/lib.git ",
    "https://github.com/Acme/lib",
    "https://github.com/Acme/lib.git",
    "git@github.com:Acme/lib.git",
    "ssh://git@github.com/Acme/lib",
  ])
    expect(normalizeSharedRepo(raw)).toBe("Acme/lib");
  for (const raw of ["", "lib", "a/b/c", "https://gitlab.com/a/b", "a/..", 'a/b"c', "a/b\nc"])
    expect(normalizeSharedRepo(raw)).toBeNull();
});

test("effectiveSharedRepos: list before grants, no duplicates, never the own repo", () => {
  expect(effectiveSharedRepos("me/Own", ["a/b", "ME/own"], ["A/B", "c/d"])).toEqual([
    { repo: "a/b", source: "repo" },
    { repo: "c/d", source: "session" },
  ]);
});

describe("SharedRepoSync", () => {
  test("git uses the shared token for exactly the shared repos", async () => {
    const h = harness(["Acme/lib"]);
    const dir = await h.sync.prepare(target);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(token("acme@lib")).mode & 0o777).toBe(0o600);
    expect(credential("https://github.com/Acme/lib")).toBe("ghs_s1-lib");
    expect(credential("https://github.com/Acme/lib.git")).toBe("ghs_s1-lib");
    expect(credential("https://github.com/Acme/library.git")).toBe("OWN");
    expect(credential("https://github.com/me/own.git")).toBe("OWN");
    expect(readFileSync(join(dir, "gitconfig"), "utf8")).not.toContain("ghs_");
  });

  test("a repo shared later appears; one removed is gone and revoked at GitHub", async () => {
    const h = harness([]);
    await h.sync.prepare(target);
    expect(credential("https://github.com/Acme/lib.git")).toBe("OWN");
    h.repos = ["Acme/lib", "acme/two"];
    await h.sync.sync(target);
    expect(credential("https://github.com/Acme/lib.git")).toBe("ghs_s1-lib");
    h.repos = ["acme/two"];
    await h.sync.sync(target);
    expect(existsSync(token("acme@lib"))).toBe(false);
    expect(credential("https://github.com/Acme/lib.git")).toBe("OWN");
    expect(credential("https://github.com/acme/two")).toBe("ghs_s1-two");
    expect(h.released).toEqual([{ shared: { owner: "acme", name: "lib" } }]);
  });

  test("config failure drops only that repo; a transient one keeps a valid token", async () => {
    const h = harness(["a/one", "a/two"]);
    await h.sync.prepare(target);
    h.fail["a/one"] = new GithubAppConfigError("not installed on a/one");
    h.fail["a/two"] = new Error("timed out");
    await h.sync.sync(target);
    expect(existsSync(token("a@one"))).toBe(false);
    expect(existsSync(token("a@two"))).toBe(true);
    expect(h.sync.status(target)).toEqual([
      { repo: "a/one", source: "repo", status: "unavailable", reason: "not installed on a/one" },
      { repo: "a/two", source: "repo", status: "ready" },
    ]);
    h.now = NOW + HOUR - 60_000; // inside the safety margin
    await h.sync.sync(target);
    expect(existsSync(token("a@two"))).toBe(false);
  });

  test("no prepared dir (older spawn) -> no-op", async () => {
    const h = harness(["a/one"]);
    await h.sync.sync(target);
    expect(h.sync.isPrepared("s1")).toBe(false);
    expect(h.sync.status(target)[0]!.status).toBe("unavailable");
  });
});

test("each sync reports the repos that are ready", async () => {
  const h = harness(["acme/one", "acme/two"]);
  h.fail["acme/two"] = new Error("GitHub down");
  await h.sync.prepare(target);
  expect(h.ready).toEqual([["acme/one"]]);
  h.fail = {};
  await h.sync.sync(target);
  expect(h.ready.at(-1)).toEqual(["acme/one", "acme/two"]);
});

test("the own repo is looked up per sync only, and a failed lookup keeps the last one", async () => {
  const h = harness([]);
  await h.sync.prepare(target);
  expect(h.ownLookups).toBe(0);
  h.repos = ["Acme/Own", "acme/one"];
  await h.sync.sync(target);
  h.own = null;
  await h.sync.sync(target);
  expect(h.ownLookups).toBe(2);
  expect(h.sync.status(target).map((s) => s.repo)).toEqual(["acme/one"]);
  expect(h.ownLookups).toBe(2);
  expect(existsSync(token("acme@own"))).toBe(false);
});

test("a repo removed after a config failure dropped its file is still revoked at GitHub", async () => {
  const h = harness(["Acme/Lib"]);
  await h.sync.prepare(target);
  h.fail["acme/lib"] = new GithubAppConfigError("key unreadable");
  await h.sync.sync(target);
  expect(existsSync(token("acme@lib"))).toBe(false);
  expect(h.released).toEqual([]);
  h.repos = [];
  await h.sync.sync(target);
  expect(h.released).toEqual([{ shared: { owner: "acme", name: "lib" } }]);
  expect(h.removed).toEqual([["acme/lib"]]);
  await h.sync.sync(target);
  expect(h.released).toHaveLength(1);
});
