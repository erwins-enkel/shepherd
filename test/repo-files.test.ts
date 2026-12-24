import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diskFiles,
  readText,
  treeFiles,
  withCheckoutFallback,
  type RepoFiles,
  type TreeFiles,
} from "../src/repo-files";
import { commitAll, git, writeIn } from "./readiness-harness-fixture";

let dir: string;
let open: TreeFiles[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shepherd-repo-files-"));
  open = [];
});
afterEach(() => {
  for (const f of open) f.close();
  rmSync(dir, { recursive: true, force: true });
});

async function tree(timeoutMs?: number): Promise<TreeFiles> {
  const f = await treeFiles(dir, git(dir, "rev-parse", "HEAD"), "origin/main", timeoutMs);
  open.push(f);
  return f;
}

const names = async (f: RepoFiles, rel: string) =>
  (await f.list(rel))
    .filter((e) => e.name !== ".git")
    .map((e) => `${e.name}${e.isDir ? "/" : ""}`)
    .sort();

describe("disk and tree answer alike", () => {
  beforeEach(() => {
    writeIn(dir, "AGENTS.md", "agents ü");
    writeIn(dir, "skills/verify/SKILL.md", "skill");
    writeIn(dir, "a/b/c.txt", "deep");
    writeIn(dir, "with space ä.txt", "x");
    writeIn(dir, "empty", "");
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    writeIn(dir, ".claude/keep", "");
    symlinkSync("../skills", join(dir, ".claude/skills"));
    symlinkSync("nowhere", join(dir, "dangling"));
    symlinkSync("/etc/hostname", join(dir, "abs"));
    symlinkSync("loop", join(dir, "loop"));
    commitAll(dir);
  });

  for (const [label, get] of [
    ["disk", async () => diskFiles(dir)],
    ["tree", tree],
  ] as const) {
    test(label, async () => {
      const f = await get();
      expect(await names(f, ".")).toEqual(
        [
          ".claude/",
          "AGENTS.md",
          "CLAUDE.md",
          "a/",
          "abs",
          "dangling",
          "empty",
          "loop",
          "skills/",
          "with space ä.txt",
        ].sort(),
      );
      expect(await names(f, ".claude/skills")).toEqual(["verify/"]);
      expect(await names(f, "AGENTS.md")).toEqual([]);
      expect(await names(f, "missing")).toEqual([]);
      expect(await readText(f, "CLAUDE.md")).toBe("agents ü");
      expect(await readText(f, ".claude/skills/verify/SKILL.md")).toBe("skill");
      expect(await readText(f, "a/b/c.txt", 2)).toBe("de");
      expect(await readText(f, "empty")).toBe("");
      expect(await readText(f, "a")).toBeNull();
      expect(await readText(f, "a/b/c.txt/x")).toBeNull();
      expect(await f.kind("a/b")).toBe("dir");
      expect(await f.kind(".")).toBe("dir");
      expect(await f.kind("CLAUDE.md")).toBe("file");
      expect(await f.kind("dangling")).toBeNull();
      expect(await f.kind("loop")).toBeNull();
      expect(await f.locate(".claude/skills/verify")).toEqual({ path: "skills/verify" });
      expect(await f.locate("a/../AGENTS.md")).toEqual({ path: "AGENTS.md" });
      expect(await f.locate("nope")).toEqual({ problem: "missing" });
      expect(await f.locate("abs")).toEqual({ problem: "outside" });
      expect(await f.locate("..")).toEqual({ problem: "outside" });
    });
  }
});

test("the tree shows the commit, not the working files", async () => {
  writeIn(dir, "f", "committed");
  commitAll(dir);
  writeIn(dir, "f", "edited");
  writeIn(dir, "untracked", "u");
  const f = await tree();
  expect(await readText(f, "f")).toBe("committed");
  expect(await f.kind("untracked")).toBeNull();
});

test("many blobs, one of them large, arrive intact and in order", async () => {
  const big = "x".repeat(3_000_000);
  writeIn(dir, "big", big);
  for (let i = 0; i < 50; i++) writeIn(dir, `n/${i}`, `value ${i}\n`);
  commitAll(dir);
  const f = await tree();
  const got = await Promise.all([
    readText(f, "big"),
    ...Array.from({ length: 50 }, (_, i) => readText(f, `n/${i}`)),
  ]);
  expect(got[0] === big).toBe(true);
  expect(got.slice(1)).toEqual(Array.from({ length: 50 }, (_, i) => `value ${i}\n`));
});

test("a submodule is an empty directory", async () => {
  writeIn(dir, "f", "x");
  commitAll(dir);
  const sha = git(dir, "rev-parse", "HEAD");
  git(dir, "update-index", "--add", "--cacheinfo", `160000,${sha},vendor/lib`);
  git(dir, "commit", "-q", "-m", "sub");
  const f = await tree();
  expect(await f.kind("vendor/lib")).toBe("dir");
  expect(await names(f, "vendor/lib")).toEqual([]);
  expect(await f.kind("vendor/lib/x")).toBeNull();
});

test("git failures throw instead of reading as missing files", async () => {
  writeIn(dir, "f", "x");
  commitAll(dir);
  await expect(treeFiles(dir, "0".repeat(40), "origin/main")).rejects.toThrow();

  const f = await tree();
  const oid = git(dir, "rev-parse", "HEAD:f");
  rmSync(join(dir, ".git/objects", oid.slice(0, 2), oid.slice(2)));
  await expect(f.read("f")).rejects.toThrow("missing");
  await expect(f.read("f")).rejects.toThrow();
});

test("reads after close reject", async () => {
  writeIn(dir, "f", "x");
  commitAll(dir);
  const f = await tree();
  await f.read("f");
  f.close();
  await expect(f.read("f")).rejects.toThrow("closed");
});

test("the checkout fallback only fills in what the commit lacks", async () => {
  writeIn(dir, "f", "committed");
  commitAll(dir);
  writeFileSync(join(dir, "f"), "edited");
  writeIn(dir, "node_modules/p/x.json", "installed");
  const f = withCheckoutFallback(await tree());
  expect(await readText(f, "f")).toBe("committed");
  expect(await readText(f, "node_modules/p/x.json")).toBe("installed");
  expect(await f.locate("node_modules/p")).toEqual({ path: "node_modules/p" });
});

test("a capped read keeps only its share, and the next answer still lines up", async () => {
  writeIn(dir, "big", "y".repeat(9 * 1024 * 1024));
  writeIn(dir, "next", "after");
  commitAll(dir);
  const f = await tree();
  const [head, next, none] = await Promise.all([
    f.read("big", 10),
    readText(f, "next"),
    f.read("next", 0),
  ]);
  expect(head!.toString()).toBe("y".repeat(10));
  expect(head!.buffer.byteLength).toBeLessThan(100_000);
  expect(next).toBe("after");
  expect(none!.length).toBe(0);
  await expect(f.read("big")).rejects.toThrow("larger than 8 MiB");
});
