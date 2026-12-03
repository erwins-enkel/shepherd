// #4303: repo-config fetches never leave partial packs or processes behind, read the remote tip
// without downloading missing history, and back off per (ref, mode) after failures.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fetchRepoConfigDefault,
  fetchRepoConfigRef,
  invalidateRepoConfigFile,
  readRepoConfigFile,
  RepoConfigFetchBackoffError,
  repoConfigFetchFailure,
} from "../src/repo-config-file";
import { RepoLeitrechnerService } from "../src/repo-leitrechner";
import { configRepo, git } from "./helpers/repo-config-git";

const MAIN = "refs/heads/main";
const TRACKING = "refs/remotes/origin/main";
const PROPOSAL = "refs/heads/shepherd/repo-config";
const PROPOSAL_TRACKING = "refs/remotes/origin/shepherd/repo-config";
const L1 = "11111111-1111-4111-8111-111111111111";
const L2 = "22222222-2222-4222-8222-222222222222";

const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
const cleanups: (() => void)[] = [];
afterEach(() => {
  setSystemTime();
  if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
  for (const close of cleanups.splice(0)) close();
});

type Repo = ReturnType<typeof configRepo>;

/** `b` lags behind a large remote commit (with `config`, or without a rules file when null).
 *  origin's pack-objects hook counts transfers, records its process group and, while
 *  `<dir>/slow` exists, stalls after 200 kB. */
function laggingRepo(config: string | null = '{"criticAllPrs":true}', before?: (r: Repo) => void) {
  const r = configRepo();
  cleanups.push(() => r.close());
  before?.(r);
  for (let i = 0; i < 40; i++) writeFileSync(join(r.a, `blob${i}`), randomBytes(20_000));
  git(r.a, "add", ".");
  if (config === null) {
    git(r.a, "rm", "-q", "--ignore-unmatch", ".shepherd/config.json");
    git(r.a, "commit", "-m", "large");
    git(r.a, "push", "origin", "main");
  } else r.commit(config);
  const hook = join(r.dir, "pack-hook.sh");
  writeFileSync(
    hook,
    [
      "#!/bin/sh",
      `ps -o pgid= -p $$ | tr -d ' ' > "${r.dir}/hook.pgid"`,
      `echo x >> "${r.dir}/transfers"`,
      `if [ -e "${r.dir}/slow" ]; then "$@" | (head -c 200000; sleep 30; cat); else exec "$@"; fi`,
      "",
    ].join("\n"),
  );
  chmodSync(hook, 0o755);
  const global = join(r.dir, "gitconfig");
  writeFileSync(
    global,
    `[uploadpack]\n\tpackObjectsHook = ${hook}\n[transfer]\n\tunpackLimit = 1\n`,
  );
  process.env.GIT_CONFIG_GLOBAL = global;
  return r;
}

const slow = (r: Repo, on: boolean) =>
  on ? writeFileSync(join(r.dir, "slow"), "") : rmSync(join(r.dir, "slow"), { force: true });
const transfers = (r: Repo) =>
  existsSync(join(r.dir, "transfers"))
    ? readFileSync(join(r.dir, "transfers"), "utf8").split("\n").filter(Boolean).length
    : 0;
const leftovers = (repo: string) => ({
  packs: readdirSync(join(repo, ".git/objects/pack")).filter((n) => n.startsWith("tmp_")),
  quarantines: readdirSync(join(repo, ".git/objects")).filter((n) => n.startsWith("shepherd-")),
});
const objectCount = (repo: string) =>
  git(repo, "count-objects", "-v")
    .split("\n")
    .filter((line) => /^(count|in-pack):/.test(line));
const readRepos = () => readdirSync(tmpdir()).filter((n) => n.startsWith("shepherd-config-read-"));
const remoteTip = (r: Repo) => git(r.origin, "rev-parse", "main");

/** Whether origin's pack process group (part of our fetch's group) is gone; killed members may
 *  linger as zombies for a moment until reaped. */
async function groupGone(r: Repo): Promise<boolean> {
  const pgid = Number(readFileSync(join(r.dir, "hook.pgid"), "utf8"));
  for (let i = 0; i < 60; i++) {
    try {
      process.kill(-pgid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(50);
  }
  return false;
}

test("timed-out full fetches leave nothing behind and escalate per ref and mode", async () => {
  const r = laggingRepo();
  const tracking = git(r.b, "rev-parse", TRACKING);
  git(r.origin, "update-ref", PROPOSAL, tracking); // a proposal b already has
  for (const [failures, limit] of [
    [1, 500],
    [2, 1500],
    [3, 4500],
  ] as const) {
    slow(r, true);
    const err = (await fetchRepoConfigRef(r.b, MAIN, TRACKING, { timeoutMs: 500 }).catch(
      (e: unknown) => e,
    )) as { killed?: boolean; message: string };
    expect(err.killed).toBe(true);
    expect(err.message).toBe(`git fetch timed out after ${limit}ms`);
    expect(leftovers(r.b)).toEqual({ packs: [], quarantines: [] });
    expect(git(r.b, "rev-parse", TRACKING)).toBe(tracking);
    expect(await groupGone(r)).toBe(true);
    expect(repoConfigFetchFailure(r.b)?.failures ?? null).toBe(failures >= 3 ? 3 : null);
    slow(r, false);
    // Another ref and the read mode of the same ref succeed in between without resetting it.
    const background = { background: true, timeoutMs: 500 };
    expect(await fetchRepoConfigRef(r.b, PROPOSAL, PROPOSAL_TRACKING, background)).toBe(tracking);
    expect(await fetchRepoConfigDefault(r.b, background)).toMatchObject({ commit: remoteTip(r) });
  }
  expect(repoConfigFetchFailure(r.b)).toMatchObject({ failures: 3 });
  await expect(
    fetchRepoConfigRef(r.b, MAIN, TRACKING, { background: true }),
  ).rejects.toBeInstanceOf(RepoConfigFetchBackoffError);
  expect(await fetchRepoConfigDefault(r.b, { background: true })).toMatchObject({
    commit: remoteTip(r),
  });
}, 30_000);

test("a timed-out shallow read leaves the repo untouched", async () => {
  const r = laggingRepo();
  const objects = objectCount(r.b);
  const reads = readRepos();
  slow(r, true);
  const err = (await fetchRepoConfigDefault(r.b, { timeoutMs: 500 }).catch((e: unknown) => e)) as {
    killed?: boolean;
  };
  expect(err.killed).toBe(true);
  expect(existsSync(join(r.b, ".git/shallow"))).toBe(false);
  expect(readRepos()).toEqual(reads);
  expect(objectCount(r.b)).toEqual(objects);
  expect(leftovers(r.b)).toEqual({ packs: [], quarantines: [] });
  expect(await groupGone(r)).toBe(true);
}, 15_000);

test("a shallow read serves the remote tip without touching the repo, once per tip", async () => {
  const r = laggingRepo();
  const tracking = git(r.b, "rev-parse", TRACKING);
  const objects = objectCount(r.b);
  const tip = remoteTip(r);
  expect(await fetchRepoConfigDefault(r.b)).toEqual({ rules: { criticAllPrs: true }, commit: tip });
  expect(await fetchRepoConfigDefault(r.b)).toMatchObject({ commit: tip });
  expect(transfers(r)).toBe(1);
  expect(git(r.b, "rev-parse", TRACKING)).toBe(tracking);
  expect(existsSync(join(r.b, ".git/shallow"))).toBe(false);
  expect(objectCount(r.b)).toEqual(objects);
  setSystemTime(new Date(Date.now() + 61_000)); // past the read cache
  expect(readRepoConfigFile(r.b)?.commit).toBe(tip);
  // Once the tracking ref moves, the repo's own ref is authoritative again.
  mkdirSync(join(r.b, ".shepherd"), { recursive: true });
  writeFileSync(join(r.b, ".shepherd/config.json"), '{"planGateEnabled":true}');
  git(r.b, "add", ".shepherd/config.json");
  git(r.b, "commit", "-m", "local");
  git(r.b, "update-ref", TRACKING, git(r.b, "rev-parse", "HEAD"));
  invalidateRepoConfigFile(r.b);
  expect(readRepoConfigFile(r.b)?.rules).toEqual({ planGateEnabled: true });
}, 15_000);

test("a shallow read of a tip without a rules file is remembered too", async () => {
  const r = laggingRepo(null, (repo) => {
    repo.commit('{"criticAllPrs":true}');
    git(repo.b, "fetch", "origin");
  });
  expect(readRepoConfigFile(r.b)?.rules).toEqual({ criticAllPrs: true });
  expect(await fetchRepoConfigDefault(r.b)).toBeNull();
  expect(await fetchRepoConfigDefault(r.b)).toBeNull();
  expect(transfers(r)).toBe(1);
  invalidateRepoConfigFile(r.b);
  expect(readRepoConfigFile(r.b)).toBeNull();
}, 15_000);

test("a remote reset to the tracked commit ends a shallow read's authority", async () => {
  let a = "";
  const r = laggingRepo(JSON.stringify({ leitrechner: L2 }), (repo) => {
    a = repo.commit(JSON.stringify({ leitrechner: L1 }));
    git(repo.b, "fetch", "origin");
  });
  const leader = new RepoLeitrechnerService({
    config: (repo) => ({ leitrechner: readRepoConfigFile(repo)?.leitrechner, repoMode: "forge" }),
    self: () => ({ instanceId: L1, name: "self" }),
    remote: (id) => (id === L2 ? { name: "other", status: "connected" } : null),
  });
  expect(await leader.refresh(r.b)).toMatchObject({ instanceId: L2, role: "remote" });
  git(r.origin, "update-ref", "refs/heads/main", a);
  leader.invalidate(r.b);
  expect(await leader.refresh(r.b)).toMatchObject({ instanceId: L1, role: "local", allowed: true });
  expect(readRepoConfigFile(r.b)).toMatchObject({ commit: a, leitrechner: L1 });
}, 15_000);

test("a relative origin resolves against the checkout for a shallow read", async () => {
  const r = laggingRepo();
  git(r.b, "config", "remote.origin.url", "../origin.git");
  expect(await fetchRepoConfigDefault(r.b)).toMatchObject({ commit: remoteTip(r) });
}, 15_000);

test("a full fetch brings the tip into the repo and transfers nothing for an unchanged tip", async () => {
  const r = laggingRepo();
  const tip = remoteTip(r);
  expect(await fetchRepoConfigRef(r.b, MAIN, TRACKING)).toBe(tip);
  expect(git(r.b, "rev-parse", TRACKING)).toBe(tip);
  git(r.b, "fsck", "--connectivity-only");
  expect(leftovers(r.b)).toEqual({ packs: [], quarantines: [] });
  expect(transfers(r)).toBe(1);
  expect(await fetchRepoConfigRef(r.b, MAIN, TRACKING)).toBe(tip);
  expect(transfers(r)).toBe(1);
  expect(await fetchRepoConfigRef(r.b, MAIN, "refs/remotes/origin/created")).toBe(tip);
  expect(git(r.b, "rev-parse", "refs/remotes/origin/created")).toBe(tip);
}, 15_000);

/** origin's upload-pack wrapper that, on the first contact only, moves b's tracking ref. */
function moveTrackingOnFirstContact(r: Repo, to: string): void {
  const wrapper = join(r.dir, "upload-pack.sh");
  writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      `if [ ! -e "${r.dir}/moved" ]; then`,
      `  touch "${r.dir}/moved"`,
      `  git -C "${r.b}" update-ref ${TRACKING} ${to}`,
      "fi",
      'exec git upload-pack "$@"',
      "",
    ].join("\n"),
  );
  chmodSync(wrapper, 0o755);
  git(r.b, "config", "remote.origin.uploadpack", wrapper);
}

test("CAS: a move between capture and ls-remote reruns once when the tip equals the capture", async () => {
  const r = laggingRepo();
  git(r.b, "fetch", "origin");
  const tip = remoteTip(r);
  moveTrackingOnFirstContact(r, git(r.b, "rev-parse", "HEAD"));
  expect(await fetchRepoConfigRef(r.b, MAIN, TRACKING)).toBe(tip);
  expect(git(r.b, "rev-parse", TRACKING)).toBe(tip);
  expect(existsSync(join(r.dir, "moved"))).toBe(true);
}, 15_000);

test("CAS: a move between capture and ls-remote reruns once when the tip differs", async () => {
  const r = laggingRepo();
  const tip = remoteTip(r);
  git(r.b, "commit", "--allow-empty", "-m", "elsewhere");
  moveTrackingOnFirstContact(r, git(r.b, "rev-parse", "HEAD"));
  expect(await fetchRepoConfigRef(r.b, MAIN, TRACKING)).toBe(tip);
  expect(git(r.b, "rev-parse", TRACKING)).toBe(tip);
  expect(existsSync(join(r.dir, "moved"))).toBe(true);
}, 15_000);

test("CAS: a failed ref write rejects and counts as a failure", async () => {
  const r = laggingRepo();
  const tracking = git(r.b, "rev-parse", TRACKING);
  mkdirSync(join(r.b, ".git/refs/remotes/origin"), { recursive: true });
  writeFileSync(join(r.b, ".git/refs/remotes/origin/main.lock"), "");
  await expect(fetchRepoConfigRef(r.b, MAIN, TRACKING)).rejects.toThrow();
  expect(git(r.b, "rev-parse", TRACKING)).toBe(tracking);
  await expect(
    fetchRepoConfigRef(r.b, MAIN, TRACKING, { background: true }),
  ).rejects.toBeInstanceOf(RepoConfigFetchBackoffError);
}, 15_000);

test("backoff doubles from one minute to a 30-minute cap; the notice starts at three; success clears", async () => {
  const r = configRepo();
  cleanups.push(() => r.close());
  git(r.b, "remote", "set-url", "origin", join(r.dir, "missing.git"));
  setSystemTime(new Date(Date.now()));
  for (const [failures, minutes] of [
    [1, 1],
    [2, 2],
    [3, 4],
    [4, 8],
    [5, 16],
    [6, 30],
    [7, 30],
  ] as const) {
    const before = Date.now();
    const err = await fetchRepoConfigDefault(r.b, { background: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RepoConfigFetchBackoffError);
    const after = Date.now();
    await expect(fetchRepoConfigDefault(r.b, { background: true })).rejects.toBeInstanceOf(
      RepoConfigFetchBackoffError,
    );
    const notice = repoConfigFetchFailure(r.b);
    if (failures < 3) expect(notice).toBeNull();
    else {
      expect(notice?.failures).toBe(failures);
      expect(notice!.retryAt).toBeGreaterThanOrEqual(before + minutes * 60_000);
      expect(notice!.retryAt).toBeLessThanOrEqual(after + minutes * 60_000);
    }
    setSystemTime(new Date(after + minutes * 60_000 + 1));
  }
  git(r.b, "remote", "set-url", "origin", r.origin);
  await fetchRepoConfigDefault(r.b, { background: true });
  expect(repoConfigFetchFailure(r.b)).toBeNull();
});

test("an option-looking origin URL never becomes a fetch option in the shallow read", async () => {
  const r = laggingRepo();
  const marker = join(r.dir, "pwned");
  process.env.SHEPHERD_TEST_MARKER = marker;
  cleanups.push(() => delete process.env.SHEPHERD_TEST_MARKER);
  // The raw URL reads as `--upload-pack=…`; insteadOf maps it to the real origin for transports.
  const hostile = "--upload-pack=touch $SHEPHERD_TEST_MARKER;:x";
  git(r.b, "config", "remote.origin.url", hostile);
  git(r.b, "config", `url.${r.origin}.insteadOf`, hostile);
  expect(await fetchRepoConfigDefault(r.b)).toMatchObject({ commit: remoteTip(r) });
  expect(existsSync(marker)).toBe(false);
}, 15_000);

test("the notice drops a streak nothing retries and shows it again while a retry runs", async () => {
  const r = laggingRepo();
  git(r.b, "remote", "set-url", "origin", join(r.dir, "missing.git"));
  // Three failed saves: only another save retries this full-mode streak.
  for (let i = 0; i < 3; i++)
    await expect(fetchRepoConfigRef(r.b, MAIN, TRACKING)).rejects.toThrow();
  const notice = repoConfigFetchFailure(r.b);
  expect(notice?.failures).toBe(3);
  setSystemTime(new Date(notice!.retryAt + 2 * 60_000 + 1));
  expect(repoConfigFetchFailure(r.b)).toBeNull();
  git(r.b, "remote", "set-url", "origin", r.origin);
  slow(r, true);
  const retry = fetchRepoConfigRef(r.b, MAIN, TRACKING, { timeoutMs: 1000 }).catch(
    (e: unknown) => e,
  );
  expect(repoConfigFetchFailure(r.b)?.failures).toBe(3);
  expect(await retry).toMatchObject({ killed: true });
  expect(repoConfigFetchFailure(r.b)?.failures).toBe(4);
}, 15_000);
