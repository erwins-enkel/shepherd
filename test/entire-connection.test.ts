import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  EntireConnection,
  type EntireConnectionDeps,
  type EntireDisconnected,
  type EntireError,
  type EntireStatus,
} from "../src/entire-connection";
import type { ForgeMap } from "../src/forge/types";
import { execGit } from "../src/safe-git";
import { FAKE_ACCOUNT, FAKE_SECRET, FAKE_SECRET_CREATED_AT, FakeEntire } from "./forge/fake-entire";

const DAY = 86_400_000;
const HOST = "test-region.entire.io";
const OTHERS: ForgeMap = {
  "github.com": { token: "ghp_keep" },
  "git.example.com": { type: "gitea", baseUrl: "https://git.example.com", token: "gitea_keep" },
};
let root: string;
let path: string;
let gitConfig: string;
let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "entire-connection-"));
  path = join(root, "forges.json");
  gitConfig = join(root, "gitconfig-global");
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  const logged = warn.mock.calls.map((c: unknown[]) => c.map(String).join(" ")).join("\n");
  warn.mockRestore();
  rmSync(root, { recursive: true, force: true });
  expect(logged).not.toContain("ent_svc_us");
});

/** Real git, but with the test's own global config instead of the operator's. */
const git = ((args: readonly string[]) =>
  execGit(args, {
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: gitConfig },
  })) as typeof execGit;

function connection(over: Partial<EntireConnectionDeps> = {}, fake = new FakeEntire()) {
  const forgotten: string[] = [];
  fake.now = FAKE_SECRET_CREATED_AT + DAY;
  const conn = new EntireConnection({
    forgesPath: path,
    running: {},
    gitDir: join(root, "entire-git"),
    forget: async (host) => void forgotten.push(host),
    fetchFn: fake.fetch,
    git,
    now: () => fake.now,
    ...over,
  });
  return { conn, fake, forgotten };
}

const put = (map: unknown) => writeFileSync(path, JSON.stringify(map));
const file = () => JSON.parse(readFileSync(path, "utf8"));
const ok = (r: EntireStatus | EntireError) => {
  if ("error" in r) throw new Error(`unexpected ${r.error}`);
  return r;
};
const save = { host: HOST, secret: FAKE_SECRET, validDays: 90 };

test("saving stores the secret with its expiry at 0600 and leaves the other hosts alone", async () => {
  put(OTHERS);
  chmodSync(path, 0o644);
  const { conn } = connection();
  const status = ok(await conn.save({ ...save, host: " Test-Region.entire.io ", validDays: 90 }));
  expect(file()).toEqual({
    ...OTHERS,
    [HOST]: {
      type: "entire",
      token: FAKE_SECRET,
      tokenExpiresAt: new Date(FAKE_SECRET_CREATED_AT + 90 * DAY).toISOString(),
    },
  });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(status).toEqual({
    hosts: [
      {
        host: HOST,
        secretValid: true,
        accountId: FAKE_ACCOUNT,
        secretCreatedAt: FAKE_SECRET_CREATED_AT,
        expiresAt: FAKE_SECRET_CREATED_AT + 90 * DAY,
        expiry: "ok",
        daysLeft: 89,
      },
    ],
    restartRequired: true,
    gitInclude: { path: join(root, "entire-git", "gitconfig"), present: false },
    forgesPath: path,
  });
});

test("replacing a secret keeps the entry's other fields and its host spelling", async () => {
  put({ [HOST]: { type: "entire", token: "old", mergeMethod: "merge" } });
  ok(await connection().conn.save(save));
  expect(file()[HOST]).toMatchObject({ token: FAKE_SECRET, mergeMethod: "merge" });
});

test("a symlinked file stays a symlink", async () => {
  const target = join(root, "dotfiles.json");
  writeFileSync(target, JSON.stringify(OTHERS));
  symlinkSync(target, path);
  ok(await connection().conn.save(save));
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(target, "utf8"))[HOST].token).toBe(FAKE_SECRET);
});

test("nothing is saved when Entire refuses or can't answer; a refusal carries its reason", async () => {
  put(OTHERS);
  const before = readFileSync(path, "utf8");
  const { conn, fake } = connection();
  fake.override("POST", "/oauth/token", {
    status: 400,
    body: { error_description: "service account not found" },
  });
  expect(await conn.save(save)).toEqual({
    error: "login_refused",
    reason: "service account not found",
  });
  for (const status of [429, 503]) {
    fake.override("POST", "/oauth/token", { status });
    expect(await conn.save(save)).toEqual({ error: "unreachable" });
  }
  fake.override("GET", "/api/v1/repos", { status: 500 });
  expect(await conn.save(save)).toEqual({ error: "repos_failed" });
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("malformed input never reaches Entire", async () => {
  const { conn, fake } = connection();
  for (const host of [
    "",
    "github.com",
    "entire.io",
    "us.auth.entire.io",
    "https://test-region.entire.io",
    "../x.entire.io",
  ])
    expect(await conn.save({ ...save, host })).toEqual({ error: "host_invalid" });
  expect(await conn.save({ ...save, secret: "ent_svc_us_oops" })).toEqual({
    error: "secret_invalid",
  });
  for (const validDays of [0, 366, 1.5, NaN])
    expect(await conn.save({ ...save, validDays })).toEqual({ error: "validity_invalid" });
  expect(fake.calls).toEqual([]);
  expect(existsSync(path)).toBe(false);
});

test("a lifetime that puts the expiry in the past is refused", async () => {
  const { conn, fake } = connection();
  fake.now = FAKE_SECRET_CREATED_AT + 31 * DAY;
  expect(await conn.save({ ...save, validDays: 30 })).toEqual({ error: "validity_invalid" });
  expect(existsSync(path)).toBe(false);
});

test("a broken file is reported and never overwritten", async () => {
  for (const text of ["{ nope", "[]", "null"]) {
    writeFileSync(path, text);
    const { conn, forgotten } = connection();
    const refused = { error: "forges_unreadable" } as const;
    expect(await conn.status()).toEqual(refused);
    expect(await conn.save(save)).toEqual(refused);
    expect(await conn.disconnect(HOST)).toEqual(refused);
    await expect(conn.expiries()).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(forgotten).toEqual([]);
  }
});

test("a failed write is reported", async () => {
  const { conn } = connection({ forgesPath: join(root, "missing-dir", "forges.json") });
  expect(await conn.save(save)).toEqual({ error: "write_failed" });
});

test("expiry is judged from the stored date", async () => {
  const at = Date.parse("2027-01-01T00:00:00Z");
  const { conn, fake } = connection();
  const left = async (ms: number | string) => {
    fake.now = at;
    const tokenExpiresAt = typeof ms === "string" ? ms : new Date(at + ms).toISOString();
    put({ [HOST]: { type: "entire", token: FAKE_SECRET, tokenExpiresAt } });
    const [h] = ok(await conn.status()).hosts;
    return [h!.expiry, h!.daysLeft];
  };
  expect(await left(14 * DAY + 1)).toEqual(["ok", 15]);
  expect(await left(14 * DAY)).toEqual(["soon", 14]);
  expect(await left(1)).toEqual(["soon", 1]);
  expect(await left(0)).toEqual(["expired", 0]);
  expect(await left("someday")).toEqual(["unknown", null]);
});

test("a restart is needed exactly while the file and the running server differ", async () => {
  const entry = { type: "entire", token: FAKE_SECRET } as const;
  const { conn } = connection({ running: { ...OTHERS, [HOST]: entry } });
  const required = async () => ok(await conn.status()).restartRequired;
  put({ [HOST]: { ...entry, tokenExpiresAt: "2027-01-01T00:00:00Z" } });
  expect(await required()).toBe(false);
  put({ [HOST]: { ...entry, token: "replaced" } });
  expect(await required()).toBe(true);
  put(OTHERS);
  expect(await required()).toBe(true);
});

test("the include line is added once, even when asked twice at the same time", async () => {
  writeFileSync(gitConfig, "[user]\n\tname = Op\n[include]\n\tpath = ~/other\n");
  const { conn } = connection();
  const both = await Promise.all([conn.addGitInclude(), conn.addGitInclude()]);
  for (const r of both) expect(ok(r).gitInclude.present).toBe(true);
  const text = readFileSync(gitConfig, "utf8");
  expect(text.match(/entire-git/g)).toHaveLength(1);
  expect(text).toContain("path = ~/other");
  expect(text).toContain("name = Op");
});

test("a home-relative include counts as present and is removed as spelled", async () => {
  // Never written: only the path under the real home matters for the `~/` comparison.
  const gitDir = join(homedir(), "nowhere-4763", "entire-git");
  writeFileSync(
    gitConfig,
    "[include]\n\tpath = ~/other\n\tpath = ~/nowhere-4763/entire-git/gitconfig\n",
  );
  put({ [HOST]: { type: "entire", token: FAKE_SECRET } });
  const { conn } = connection({ gitDir });
  ok(await conn.addGitInclude());
  expect(readFileSync(gitConfig, "utf8").match(/entire-git/g)).toHaveLength(1);
  const gone = ok(await conn.disconnect(HOST)) as EntireDisconnected;
  expect(gone.cleanup).toEqual({ token: "done", gitInclude: "done" });
  expect(readFileSync(gitConfig, "utf8")).toBe("[include]\n\tpath = ~/other\n");
});

test("a git config that can't be changed is reported", async () => {
  writeFileSync(gitConfig, "[broken\n");
  const { conn } = connection();
  expect(ok(await conn.status()).gitInclude.present).toBeNull();
  expect(await conn.addGitInclude()).toEqual({ error: "git_config_failed" });
});

test("disconnecting removes the entry and token; the git line goes with the last host", async () => {
  const entry = { type: "entire" as const, token: FAKE_SECRET };
  put({ ...OTHERS, [HOST]: entry, "other.entire.io": entry });
  const { conn, forgotten } = connection();
  ok(await conn.addGitInclude());
  const first = ok(await conn.disconnect(HOST)) as EntireDisconnected;
  expect(first.cleanup).toEqual({ token: "done", gitInclude: "kept" });
  expect(first.gitInclude.present).toBe(true);
  expect(file()).toEqual({ ...OTHERS, "other.entire.io": entry });
  const last = ok(await conn.disconnect("other.entire.io")) as EntireDisconnected;
  expect(last.cleanup).toEqual({ token: "done", gitInclude: "done" });
  expect(last.gitInclude.present).toBe(false);
  expect(file()).toEqual(OTHERS);
  expect(forgotten).toEqual([HOST, "other.entire.io"]);
  expect(await conn.disconnect(HOST)).toEqual({ error: "not_found" });
  expect(await conn.disconnect("github.com")).toEqual({ error: "not_found" });
});

test("a cleanup that fails is reported, not hidden", async () => {
  put({ [HOST]: { type: "entire", token: FAKE_SECRET } });
  writeFileSync(gitConfig, "[broken\n");
  const { conn } = connection({
    forget: async () => {
      throw new Error("busy");
    },
  });
  const r = ok(await conn.disconnect(HOST)) as EntireDisconnected;
  expect(r.cleanup).toEqual({ token: "failed", gitInclude: "failed" });
  expect(r.hosts).toEqual([]);
});

test("no answer contains the secret", async () => {
  const { conn } = connection();
  const answers = [
    await conn.test(save),
    await conn.save(save),
    await conn.status(),
    await conn.expiries(),
    await conn.addGitInclude(),
    await conn.disconnect(HOST),
  ];
  expect(JSON.stringify(answers)).not.toContain("ent_svc_");
});

test("a disconnected host needs a restart again, even when saved with the same secret", async () => {
  const running: ForgeMap = { [HOST]: { type: "entire", token: FAKE_SECRET } };
  put(running);
  const { conn } = connection({ running });
  expect(ok(await conn.status()).restartRequired).toBe(false);
  expect(ok(await conn.disconnect(HOST)).restartRequired).toBe(true);
  expect(ok(await conn.save(save)).restartRequired).toBe(true);
  expect(ok(await conn.status()).restartRequired).toBe(true);
  // The restarted server.
  expect(ok(await connection({ running: file() }).conn.status()).restartRequired).toBe(false);
});
