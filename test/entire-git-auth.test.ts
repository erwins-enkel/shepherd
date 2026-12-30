import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EntireGitAuth, entireGitDir } from "../src/entire-git-auth";
import { FAKE_SECRET } from "./forge/fake-entire";

const HOST = "test-region.entire.io";
let root: string;
let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "entire git's-")); // a path that needs shell quoting
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

const warnings = () => warn.mock.calls.map((c: unknown[]) => c.map(String).join(" ")).join("\n");

/** An auth over one host whose token source answers with `next()`. */
function auth(
  next: () => { token: string; expiresAt: number },
  now = () => 0,
  includes?: string[],
) {
  const dir = entireGitDir(join(root, "shepherd.db"));
  return new EntireGitAuth({
    dir,
    forges: { [HOST]: { type: "entire", token: FAKE_SECRET }, "github.com": { token: "ghp_x" } },
    sourceFor: () => ({ token: async () => next() }),
    readIncludes: async () => includes ?? [join(dir, "gitconfig")],
    now,
  });
}

/** Git with only the generated config as its global one, as after the operator's include. */
function git(a: EntireGitAuth, args: string[], input = ""): string {
  const global = join(root, "global");
  writeFileSync(global, `[include]\n\tpath = "${join(a.dir, "gitconfig")}"\n`);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: global,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  return execFileSync("git", args, { cwd: root, env, input, encoding: "utf8" });
}

test("git signs in with the token over https, for both URL forms", async () => {
  const a = auth(() => ({ token: "tok-1", expiresAt: 1000 }));
  await a.start();
  a.stop();
  const filled = git(a, ["credential", "fill"], `protocol=https\nhost=${HOST}\n\n`);
  expect(filled).toContain("password=tok-1");
  git(a, ["init", "-q"]);
  git(a, ["remote", "add", "origin", `entire://${HOST}/et/acme/web`]);
  expect(git(a, ["remote", "get-url", "origin"]).trim()).toBe(`https://${HOST}/et/acme/web`);
  expect(warnings()).toBe("");
});

test("files are owner-only and never hold the secret", async () => {
  const a = auth(() => ({ token: "tok-1", expiresAt: 1000 }));
  await a.start();
  a.stop();
  expect(statSync(a.dir).mode & 0o777).toBe(0o700);
  for (const name of ["gitconfig", `${HOST}/token`]) {
    expect(statSync(join(a.dir, name)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(a.dir, name), "utf8")).not.toContain("ent_svc_");
  }
});

test("a failed renewal keeps the token until it expires, then removes it and warns once", async () => {
  let now = 0;
  let next = () => ({ token: "tok-1", expiresAt: 1000 });
  const a = auth(
    () => next(),
    () => now,
  );
  await a.start();
  a.stop();
  const file = join(a.dir, HOST, "token");
  next = () => {
    throw new Error("login failed with HTTP 503");
  };
  now = 500;
  await a.refresh();
  expect(readFileSync(file, "utf8")).toBe("tok-1");
  now = 1500;
  await a.refresh();
  expect(existsSync(file)).toBe(false);
  expect(warnings().match(/no fresh git token/g)).toHaveLength(1);
  next = () => ({ token: "tok-2", expiresAt: 9000 });
  await a.refresh();
  expect(readFileSync(file, "utf8")).toBe("tok-2");
});

test("a missing include is reported with the command to run", async () => {
  const a = auth(() => ({ token: "tok-1", expiresAt: 1000 }), undefined, ["~/other"]);
  await a.start();
  a.stop();
  expect(warnings()).toContain("git config --global --add include.path");
  expect(warnings()).not.toContain("tok-1");
});

test("without a usable Entire entry nothing is written", async () => {
  const dir = entireGitDir(join(root, "shepherd.db"));
  const forges = {
    [HOST]: { type: "entire" as const, token: "nope" },
    "git.example.com": { type: "entire" as const, token: FAKE_SECRET },
    "other.entire.io": { token: FAKE_SECRET },
  };
  await new EntireGitAuth({ dir, forges }).start();
  expect(existsSync(dir)).toBe(false);
});

test("a sandbox gets the config and only its own host's token", async () => {
  const dir = entireGitDir(join(root, "shepherd.db"));
  const entry = { type: "entire" as const, token: FAKE_SECRET };
  const a = new EntireGitAuth({
    dir,
    forges: { [HOST]: entry, "other.entire.io": entry },
    sourceFor: () => ({ token: async () => ({ token: "tok", expiresAt: 1000 }) }),
    readIncludes: async () => [],
    now: () => 0,
  });
  expect(a.sandboxPaths(HOST)).toEqual([]); // nothing on disk yet: a bind would fail the spawn
  await a.start();
  a.stop();
  expect(a.sandboxPaths(HOST)).toEqual([join(dir, "gitconfig"), join(dir, HOST)]);
  expect(a.sandboxPaths("unknown.entire.io")).toEqual([]);
});

test("a forgotten host loses its token and config block; the others keep theirs", async () => {
  const dir = entireGitDir(join(root, "shepherd.db"));
  const entry = { type: "entire" as const, token: FAKE_SECRET };
  let release = () => {};
  let calls = 0;
  const a = new EntireGitAuth({
    dir,
    forges: { [HOST]: entry, "other.entire.io": entry },
    sourceFor: () => ({
      token: async () => {
        // The third call onwards is a renewal that hangs until released.
        if (++calls > 2) await new Promise<void>((r) => (release = chain(release, r)));
        return { token: `tok-${calls}`, expiresAt: 1000 };
      },
    }),
    readIncludes: async () => [join(dir, "gitconfig")],
    now: () => 0,
  });
  await a.start();
  a.stop();
  const renewal = a.refresh();
  await a.forget(HOST);
  release();
  await renewal;
  expect(existsSync(join(dir, HOST))).toBe(false);
  expect(existsSync(join(dir, "other.entire.io", "token"))).toBe(true);
  const config = readFileSync(join(dir, "gitconfig"), "utf8");
  expect(config).not.toContain(HOST);
  expect(config).toContain("other.entire.io");
  expect(a.sandboxPaths(HOST)).toEqual([]);
  await a.forget("other.entire.io");
  expect(existsSync(dir)).toBe(false);
});

const chain = (a: () => void, b: () => void) => () => {
  a();
  b();
};
