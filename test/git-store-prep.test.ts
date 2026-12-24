import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hostGitKnowsFsckId,
  PACKED_REFS_LINK,
  prepareGitStore,
  verifyGitStore,
} from "../src/git-store-prep";

const root = realpathSync(mkdtempSync(join(tmpdir(), "git-store-prep-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let n = 0;
function newRepo(...init: string[]): { repo: string; store: string } {
  const repo = join(root, `r${n++}`);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main", ...init);
  git(repo, "commit", "-q", "--allow-empty", "-m", "one");
  return { repo, store: join(repo, ".git") };
}

const expectLinked = (store: string) => {
  expect(readlinkSync(join(store, "packed-refs"))).toBe(PACKED_REFS_LINK);
  expect(() => verifyGitStore(store)).not.toThrow();
};

describe("prepareGitStore", () => {
  test("moves packed-refs, keeps every ref, and host git keeps the link", async () => {
    const { repo, store } = newRepo();
    git(repo, "branch", "a");
    git(repo, "pack-refs", "--all");
    const before = git(repo, "for-each-ref");
    expect(() => verifyGitStore(store)).toThrow("not prepared");
    await prepareGitStore(store);
    expectLinked(store);
    expect(git(repo, "for-each-ref")).toBe(before);
    git(repo, "branch", "b");
    git(repo, "pack-refs", "--all");
    git(repo, "branch", "-D", "a");
    git(repo, "gc", "-q");
    expectLinked(store);
    expect(git(repo, "for-each-ref", "--format=%(refname:short)").split("\n")).toEqual([
      "b",
      "main",
    ]);
    expect(readdirSync(store).filter((f) => f.includes(".lock") || f.includes(".tmp"))).toEqual([]);
  });

  test("no packed-refs yet: link only; a second and a parallel run change nothing", async () => {
    const { repo, store } = newRepo();
    await Promise.all([prepareGitStore(store), prepareGitStore(store)]);
    const config = readFileSync(join(store, "config"), "utf8");
    await prepareGitStore(store);
    expectLinked(store);
    expect(existsSync(join(store, PACKED_REFS_LINK))).toBe(false);
    expect(readFileSync(join(store, "config"), "utf8")).toBe(config);
    expect(git(repo, "rev-parse", "--verify", "main")).not.toBe("");
  });

  test("replaced link: a branch only the relocated file knows survives", async () => {
    const { repo, store } = newRepo();
    git(repo, "pack-refs", "--all");
    const top = readFileSync(join(store, "packed-refs"));
    await prepareGitStore(store);
    git(repo, "branch", "only-inside");
    git(repo, "pack-refs", "--all"); // drops the loose copy
    const oid = git(repo, "rev-parse", "only-inside");
    unlinkSync(join(store, "packed-refs"));
    writeFileSync(join(store, "packed-refs"), top);
    await prepareGitStore(store);
    expectLinked(store);
    expect(git(repo, "rev-parse", "only-inside")).toBe(oid);
    expect(readdirSync(join(store, "shepherd-refs")).some((f) => f.endsWith(".bak"))).toBe(true);
  });

  test("replaced link with conflicting values: throws, both files unchanged", async () => {
    const { repo, store } = newRepo();
    git(repo, "branch", "x");
    git(repo, "pack-refs", "--all");
    const top = readFileSync(join(store, "packed-refs"), "utf8");
    await prepareGitStore(store);
    git(repo, "commit", "-q", "--allow-empty", "-m", "two");
    git(repo, "branch", "-f", "x");
    git(repo, "pack-refs", "--all");
    const inside = readFileSync(join(store, PACKED_REFS_LINK), "utf8");
    unlinkSync(join(store, "packed-refs"));
    writeFileSync(join(store, "packed-refs"), top);
    await expect(prepareGitStore(store)).rejects.toThrow("refs/heads/x");
    expect(readFileSync(join(store, "packed-refs"), "utf8")).toBe(top);
    expect(readFileSync(join(store, PACKED_REFS_LINK), "utf8")).toBe(inside);
    expect(existsSync(join(store, "packed-refs.lock"))).toBe(false);
  });

  test("unexpected symlinks are refused", async () => {
    const a = newRepo().store;
    symlinkSync("../elsewhere", join(a, "packed-refs"));
    await expect(prepareGitStore(a)).rejects.toThrow("expected link");
    const b = newRepo().store;
    await prepareGitStore(b);
    symlinkSync("../../elsewhere", join(b, PACKED_REFS_LINK));
    await expect(prepareGitStore(b)).rejects.toThrow("not a regular file");
    expect(() => verifyGitStore(b)).toThrow("not prepared");
    const c = newRepo().store;
    symlinkSync(root, join(c, "shepherd-refs"));
    await expect(prepareGitStore(c)).rejects.toThrow("not a directory");
  });

  test.each(["objects", "logs", "lfs", "rr-cache", "reftable"])(
    "%s has to be a real directory",
    async (dir) => {
      const { store } = newRepo();
      const target = join(root, `target${n}`);
      mkdirSync(target);
      rmSync(join(store, dir), { recursive: true, force: true });
      symlinkSync(target, join(store, dir));
      await expect(prepareGitStore(store)).rejects.toThrow();
      expect(() => verifyGitStore(store)).toThrow(`${dir} is not a real directory`);
    },
  );

  test("held lock: waits without blocking the loop, then throws and leaves the lock", async () => {
    const { store } = newRepo();
    writeFileSync(join(store, "packed-refs.lock"), "");
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    await expect(prepareGitStore(store, { lockWaitMs: 200 })).rejects.toThrow("held by another");
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(5);
    expect(existsSync(join(store, "packed-refs.lock"))).toBe(true);
  });

  test("a redirected store commondir fails the check", async () => {
    const { store } = newRepo();
    await prepareGitStore(store);
    writeFileSync(join(store, "commondir"), root);
    expect(() => verifyGitStore(store)).toThrow("outside the store");
  });

  test("reftable store: nothing is moved", async () => {
    const { store } = newRepo("--ref-format=reftable");
    await prepareGitStore(store);
    expect(existsSync(join(store, "shepherd-refs"))).toBe(false);
    expect(() => verifyGitStore(store)).not.toThrow();
  });

  test("fsck key: written in place only when git knows the id", async () => {
    const known = newRepo();
    const inode = lstatSync(join(known.store, "config")).ino;
    await prepareGitStore(known.store, { knowsFsckId: async () => true });
    expect(git(known.repo, "config", "fsck.badRefFiletype")).toBe("ignore");
    expect(lstatSync(join(known.store, "config")).ino).toBe(inode);
    const unknown = newRepo();
    const before = readFileSync(join(unknown.store, "config"), "utf8");
    await prepareGitStore(unknown.store, { knowsFsckId: async () => false });
    expect(readFileSync(join(unknown.store, "config"), "utf8")).toBe(before);
    const real = newRepo();
    git(real.repo, "pack-refs", "--all");
    await prepareGitStore(real.store);
    if (await hostGitKnowsFsckId()) git(real.repo, "fsck");
  });
});
