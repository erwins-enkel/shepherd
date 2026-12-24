// scripts/git-config-shim.sh, the membrane's `git` wrapper: a `git config <key> <value>` that would
// change nothing succeeds without a write; every other call reaches the real git unchanged.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_CONFIG_SHIM } from "../src/sandbox";

const root = realpathSync(mkdtempSync(join(tmpdir(), "git-shim-")));
const shimBin = join(root, "shim");
const fakeBin = join(root, "fake");
const repo = join(root, "repo");
const log = join(root, "calls");
const realGit = Bun.which("git")!;

for (const d of [shimBin, fakeBin]) mkdirSync(d);
symlinkSync(GIT_CONFIG_SHIM, join(shimBin, "git"));
// Records each call as `<arg>|<arg>|`; exits 42 for `boom`, runs the shim's own reads for real.
writeFileSync(
  join(fakeBin, "git"),
  `#!/bin/sh
{ printf '%s|' "$@"; echo; } >> '${log}'
[ "$1" = boom ] && exit 42
[ "$2" = --local ] && exec '${realGit}' "$@"
exit 0
`,
);
chmodSync(join(fakeBin, "git"), 0o755);

// No ambient GIT_* (a git hook exports GIT_DIR): the calls must hit the scratch repo only.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
);

function realConfig(...args: string[]): void {
  const r = spawnSync(realGit, args, { cwd: repo, env: cleanEnv, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** Runs the shim; `calls` are the invocations the next git saw, minus the shim's own read. */
function shim(args: string[], path = `${shimBin}:${fakeBin}:/usr/bin:/bin`) {
  rmSync(log, { force: true });
  const r = spawnSync(join(shimBin, "git"), args, {
    cwd: repo,
    env: { ...cleanEnv, PATH: path },
    encoding: "utf8",
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];
  return {
    status: r.status,
    stderr: r.stderr,
    calls: calls.filter((c) => !c.startsWith("config|--local|--get-all|")),
  };
}

beforeEach(() => {
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo);
  realConfig("init", "-q");
  realConfig("config", "core.hooksPath", ".husky/_");
  realConfig("config", "--add", "x.multi", "a");
  realConfig("config", "--add", "x.multi", "b");
  realConfig("config", "--add", "x.cleared", "v");
  realConfig("config", "--add", "x.cleared", "");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a value the repo config already holds: exit 0, nothing forwarded", () => {
  expect(shim(["config", "core.hooksPath", ".husky/_"])).toEqual({
    status: 0,
    stderr: "",
    calls: [],
  });
});

test.each([
  ["different value", ["config", "core.hooksPath", ".other"]],
  ["unset key", ["config", "x.unset", "v"]],
  ["unset key, empty value", ["config", "x.unset", ""]],
  ["multi-valued key", ["config", "x.multi", "b"]],
  ["value then an empty value", ["config", "x.cleared", "v"]],
  ["--get", ["config", "--get", "core.hooksPath"]],
  ["get subcommand", ["config", "get", "core.hooksPath"]],
  ["one-arg read", ["config", "core.hooksPath"]],
  ["args with spaces", ["commit", "-m", "a  b *"]],
  ["no args beyond the command", ["status"]],
])("%s: forwarded unchanged", (_name, args) => {
  const r = shim(args);
  expect(r.status).toBe(0);
  expect(r.calls).toEqual([args.map((a) => `${a}|`).join("")]);
});

test("a value with a newline is forwarded, even when it spells out a key's values", () => {
  expect(shim(["config", "x.multi", "a\nb"]).calls).toEqual(["config|x.multi|a", "b|"]);
});

test("the real exit code is propagated", () => {
  expect(shim(["boom"]).status).toBe(42);
});

test("no other git on PATH: 127 with a message, no self-recursion", () => {
  const r = shim(["status"], shimBin);
  expect(r.status).toBe(127);
  expect(r.stderr).toContain("git");
});
