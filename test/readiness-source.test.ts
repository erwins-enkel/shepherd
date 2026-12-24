// The Readiness scan source: the freshly fetched remote default branch, against real temporary repos
// with a local bare `origin`.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitForge } from "../src/forge/types";
import { analyzeReadiness } from "../src/readiness";
import {
  isStaleSource,
  resolveScanSource,
  resolveScanSources,
  withSourceFiles,
  type FetchDefault,
} from "../src/readiness-source";
import { readText } from "../src/repo-files";
import {
  cloneWithOrigin,
  commitAll,
  equipHarness,
  git,
  writeIn,
} from "./readiness-harness-fixture";

let root: string;
let warn: { mockRestore: () => void };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "shepherd-readiness-source-"));
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

const down: FetchDefault = async () => {
  throw new Error("offline");
};

test("scores a merge the checkout lacks, and leaves a dirty checkout alone", async () => {
  const { dir, merge } = cloneWithOrigin(root, "app", { "package.json": "{}" });
  git(dir, "checkout", "-q", "-b", "feature");
  writeIn(dir, "package.json", '{"dirty":true}');
  writeIn(dir, "untracked.txt", "u");
  const sha = merge({ "eslint.config.js": "export default [];" });
  const before = [git(dir, "status", "--porcelain"), git(dir, "rev-parse", "HEAD")];

  const source = await resolveScanSource(dir, null);
  expect(source).toEqual({ kind: "remote", branch: "main", sha, refreshed: true });
  const report = await withSourceFiles(dir, source, (f) => analyzeReadiness(dir, null, f));
  expect(report.checks.find((c) => c.id === "linter")?.present).toBe(true);
  expect((await analyzeReadiness(dir)).checks.find((c) => c.id === "linter")?.present).toBe(false);

  expect([git(dir, "status", "--porcelain"), git(dir, "rev-parse", "HEAD")]).toEqual(before);
  expect(git(dir, "branch", "--show-current")).toBe("feature");
});

test("a clone with a narrowed refspec still sees the merge", async () => {
  const { dir, merge } = cloneWithOrigin(root, "app", { f: "1" });
  git(dir, "config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other");
  const sha = merge({ f: "2" });
  expect(await resolveScanSource(dir, null)).toMatchObject({ sha, refreshed: true });
});

test("an unreachable remote falls back to the last fetched state, marked", async () => {
  const { dir, merge, origin } = cloneWithOrigin(root, "app", { f: "1" });
  const sha = git(dir, "rev-parse", "origin/main");
  merge({ f: "2" });
  rmSync(origin, { recursive: true });
  const source = await resolveScanSource(dir, null);
  expect(source).toEqual({ kind: "remote", branch: "main", sha, refreshed: false });
  expect(isStaleSource(source)).toBe(true);
});

describe("checkout fallback", () => {
  const noRemote = { kind: "checkout", reason: "no_remote" } as const;

  test("a plain directory, a repo without origin, a folder inside a repo", async () => {
    const plain = join(root, "plain");
    writeIn(plain, "f", "x");
    expect(await resolveScanSource(plain, null)).toEqual(noRemote);
    commitAll(plain);
    expect(await resolveScanSource(plain, null)).toEqual(noRemote);
    const { dir } = cloneWithOrigin(root, "app", { "sub/f": "1" });
    expect(await resolveScanSource(join(dir, "sub"), null)).toEqual(noRemote);
    expect(isStaleSource(noRemote)).toBe(false);
  });

  test("a lightweight repo", async () => {
    const { dir } = cloneWithOrigin(root, "app", { f: "1" });
    expect(await resolveScanSource(dir, { isLightweight: true } as GitForge)).toEqual(noRemote);
  });

  test("offline without a known default branch, or a remote that names none: unresolved", async () => {
    const { dir } = cloneWithOrigin(root, "app", { f: "1" });
    const unresolved = { kind: "checkout", reason: "unresolved" } as const;
    expect(
      await resolveScanSource(dir, null, { fetch: async () => ({ branch: null, current: false }) }),
    ).toEqual(unresolved);
    git(dir, "remote", "set-head", "origin", "--delete");
    expect(await resolveScanSource(dir, null, { online: false })).toEqual(unresolved);
    expect(isStaleSource(unresolved)).toBe(true);
    // Online, the remote itself names it.
    expect(await resolveScanSource(dir, null)).toMatchObject({ kind: "remote", branch: "main" });
  });

  test("a repo git can't read is unresolved, not one without a remote", async () => {
    const unresolved = { kind: "checkout", reason: "unresolved" } as const;
    const { dir } = cloneWithOrigin(root, "app", { f: "1" });
    writeFileSync(join(dir, ".git/config"), "[broken\n");
    expect(await resolveScanSource(dir, null)).toEqual(unresolved);
    const worktree = join(root, "wt");
    writeIn(worktree, ".git", "gitdir: /nowhere\n");
    expect(await resolveScanSource(worktree, null)).toEqual(unresolved);
  });
});

describe("the remote's default branch moved", () => {
  for (const keepOld of [true, false])
    test(keepOld ? "switched, old branch kept" : "renamed", async () => {
      const { dir, origin } = cloneWithOrigin(root, "app", { f: "1" });
      const other = join(root, "other");
      git(root, "clone", "-q", origin, other);
      git(other, "checkout", "-q", "-b", "trunk");
      writeIn(other, "f", "2");
      git(other, "commit", "-qam", "on trunk");
      git(other, "push", "-q", "origin", "trunk");
      git(origin, "symbolic-ref", "HEAD", "refs/heads/trunk");
      if (!keepOld) git(origin, "branch", "-D", "main");
      expect(git(dir, "rev-parse", "--abbrev-ref", "origin/HEAD")).toBe("origin/main");
      expect(await resolveScanSource(dir, null)).toEqual({
        kind: "remote",
        branch: "trunk",
        sha: git(other, "rev-parse", "HEAD"),
        refreshed: true,
      });
    });
});

test("overlapping scans of one repo share a fetch; later ones fetch again", async () => {
  const { dir } = cloneWithOrigin(root, "app", { f: "1" });
  let fetches = 0;
  const fetch: FetchDefault = async () => {
    fetches++;
    await Bun.sleep(50);
    return { branch: "main", current: true };
  };
  await Promise.all([1, 2, 3].map(() => resolveScanSource(dir, null, { fetch })));
  expect(fetches).toBe(1);
  await resolveScanSource(dir, null, { fetch });
  expect(fetches).toBe(2);
});

test("with every remote hanging, all repos resolve and no fetch starts after the deadline", async () => {
  const repos = Array.from({ length: 20 }, (_, i) => ({
    dir: cloneWithOrigin(root, `r${i}`, { f: "1" }).dir,
    forge: null,
  }));
  let fetches = 0;
  const fetch: FetchDefault = async () => {
    fetches++;
    await Bun.sleep(150);
    throw new Error("timed out");
  };
  const sources = await resolveScanSources(repos, { fetch, deadlineMs: 100 });
  expect(fetches).toBe(6); // the first batch only
  expect(sources).toHaveLength(20);
  for (const s of sources) expect(s).toMatchObject({ kind: "remote", refreshed: false });
});

test("one repo that throws doesn't fail the batch", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  const { dir } = cloneWithOrigin(root, "app", { f: "1" });
  const bad = {
    get isLightweight(): boolean {
      throw new Error("boom");
    },
  } as unknown as GitForge;
  const sources = await resolveScanSources(
    [
      { dir, forge: bad },
      { dir, forge: null },
    ],
    { fetch: down },
  );
  expect(sources).toEqual([null, expect.objectContaining({ kind: "remote", refreshed: false })]);
  error.mockRestore();
});

test("files are closed after use, and a missing commit throws", async () => {
  const { dir } = cloneWithOrigin(root, "app", { f: "1" });
  const source = await resolveScanSource(dir, null);
  const leaked = await withSourceFiles(dir, source, async (f) => {
    expect(await readText(f, "f")).toBe("1");
    return f;
  });
  await expect(leaked.read("f")).rejects.toThrow("closed");
  const gone = { kind: "remote", branch: "main", sha: "0".repeat(40), refreshed: true } as const;
  await expect(withSourceFiles(dir, gone, async () => 1)).rejects.toThrow();
});

describe("checkout and commit score the same", () => {
  const WORKFLOW =
    "jobs:\n  a:\n    steps:\n      - run: cargo clippy && swiftlint && ruff check\n";
  const layouts: Record<string, Record<string, string>> = {
    "js-ts": {
      "package.json": JSON.stringify({
        packageManager: "bun@1.0.0",
        devDependencies: { eslint: "1", prettier: "1", typescript: "5", vitest: "1" },
        scripts: { lint: "eslint --max-warnings 0 .", test: "vitest" },
      }),
      "tsconfig.json": JSON.stringify({ extends: ["./base.json", "@acme/tsconfig"] }),
      "base.json": JSON.stringify({ compilerOptions: { noUncheckedIndexedAccess: true } }),
      "eslint.config.js": 'export default [{ rules: { "no-empty": "error" } }];',
      ".husky/pre-push": "bun run lint\n",
      ".github/dependabot.yml": "version: 2\n",
      ".github/ISSUE_TEMPLATE/task.md": "x",
    },
    rust: {
      "Cargo.toml": "[package]\nname='x'\n[lints]\nworkspace = true\n",
      Makefile: "cargo fmt",
    },
    swift: { "Package.swift": "// swift", ".swiftlint.yml": "strict: true\n" },
    python: {
      "pyproject.toml": "[project]\nname='x'\n[tool.ruff]\n[tool.pytest]\n",
      ".pre-commit-config.yaml": "repos: []\n",
    },
    subproject: {
      "ui/package.json": "{}",
      "ui/tsconfig.json": '{"compilerOptions":{"strict":true}}',
    },
  };

  for (const [name, files] of Object.entries(layouts))
    test(name, async () => {
      const seed = join(root, "seed");
      for (const [rel, body] of Object.entries(files)) writeIn(seed, rel, body);
      writeIn(seed, ".github/workflows/ci.yml", WORKFLOW);
      writeIn(seed, "AGENTS.md", "# Agents\n");
      symlinkSync("AGENTS.md", join(seed, "CLAUDE.md"));
      equipHarness(seed);
      // The skills dir as a symlink, as repos that share skills between agents have it.
      git(seed, "mv", ".claude/skills", "skills");
      symlinkSync("../skills", join(seed, ".claude/skills"));
      commitAll(seed);
      const dir = join(root, "clone");
      git(root, "clone", "-q", seed, dir);
      // Installed, never committed.
      writeIn(
        dir,
        "node_modules/@acme/tsconfig/tsconfig.json",
        JSON.stringify({ compilerOptions: { strict: true } }),
      );

      const disk = await analyzeReadiness(dir);
      const source = await resolveScanSource(dir, null);
      const tree = await withSourceFiles(dir, source, (f) => analyzeReadiness(dir, null, f));
      expect(source.kind).toBe("remote");
      expect(tree.score).toBeGreaterThan(20);
      expect(tree).toEqual(disk);
      const present = (id: string) => tree.checks.find((c) => c.id === id)?.present;
      expect(present("verify_skill")).toBe(true);
      expect(present("review_md")).toBe(true);
      expect(present("agent_instructions")).toBe(true);
      if (name === "js-ts") expect(present("ts_strict")).toBe(true);
    });

  test("a root tsconfig that exists only in the checkout doesn't count", async () => {
    const { dir } = cloneWithOrigin(root, "app", { "package.json": "{}" });
    writeFileSync(join(dir, "tsconfig.json"), '{"compilerOptions":{"strict":true}}');
    const strict = (r: Awaited<ReturnType<typeof analyzeReadiness>>) =>
      r.checks.find((c) => c.id === "ts_strict")?.present ?? false;
    const source = await resolveScanSource(dir, null);
    expect(strict(await analyzeReadiness(dir))).toBe(true);
    expect(strict(await withSourceFiles(dir, source, (f) => analyzeReadiness(dir, null, f)))).toBe(
      false,
    );
  });
});

test("a failed fetch logs no stderr, which can carry credentials", async () => {
  const { dir } = cloneWithOrigin(root, "app", { f: "1" });
  const logged = spyOn(console, "warn").mockImplementation(() => {});
  const fetch: FetchDefault = async () => {
    throw Object.assign(new Error("git fetch failed (128)"), { stderr: "https://u:s3cret@h/r" });
  };
  await resolveScanSource(dir, null, { fetch });
  const text = Bun.inspect(logged.mock.calls);
  logged.mockRestore();
  expect(text).toContain("git fetch failed (128)");
  expect(text).not.toContain("s3cret");
});

describe("the refresh fails and the local origin/HEAD is no help", () => {
  test("the remote named its branch, only the fetch failed: that branch is scored", async () => {
    const { dir, origin, merge } = cloneWithOrigin(root, "app", { f: "1" });
    const sha = git(dir, "rev-parse", "origin/main");
    merge({ f: "2" });
    writeFileSync(join(dir, ".git/refs/remotes/origin/main.lock"), ""); // the ref can't be updated
    const last = { kind: "remote", branch: "main", sha, refreshed: false } as const;
    git(dir, "remote", "set-head", "origin", "--delete");
    expect(await resolveScanSource(dir, null)).toEqual(last);
    // Same when origin/HEAD still names a former default.
    git(dir, "update-ref", "refs/remotes/origin/old", sha);
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/old");
    expect(await resolveScanSource(dir, null)).toEqual(last);
    expect(git(origin, "rev-parse", "main")).not.toBe(sha);
  });

  test("the remote didn't answer: the forge names the branch, unless offline", async () => {
    const { dir } = cloneWithOrigin(root, "app", { f: "1" });
    git(dir, "remote", "set-head", "origin", "--delete");
    const forge = { defaultBranch: async () => "main" } as unknown as GitForge;
    expect(await resolveScanSource(dir, forge, { fetch: down })).toMatchObject({
      kind: "remote",
      branch: "main",
      refreshed: false,
    });
    const unresolved = { kind: "checkout", reason: "unresolved" } as const;
    expect(await resolveScanSource(dir, null, { fetch: down })).toEqual(unresolved);
    expect(await resolveScanSource(dir, forge, { online: false })).toEqual(unresolved);
  });

  test("a forge that never answers doesn't hold up the scan", async () => {
    const { dir } = cloneWithOrigin(root, "app", { f: "1" });
    const forge = { defaultBranch: () => new Promise<string>(() => {}) } as unknown as GitForge;
    const opts = { fetch: down, forgeTimeoutMs: 20 };
    // The local origin/HEAD answers without the forge.
    expect(await resolveScanSource(dir, forge, opts)).toMatchObject({ kind: "remote" });
    git(dir, "remote", "set-head", "origin", "--delete");
    expect(await resolveScanSource(dir, forge, opts)).toEqual({
      kind: "checkout",
      reason: "unresolved",
    });
  });
});
