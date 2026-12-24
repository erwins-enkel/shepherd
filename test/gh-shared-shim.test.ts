import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GH_SHARED_SHIM } from "../src/sandbox";

const root = mkdtempSync(join(tmpdir(), "gh-shim-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const bin = join(root, "bin");
mkdirSync(bin);
symlinkSync(GH_SHARED_SHIM, join(bin, "gh"));
writeFileSync(
  join(bin, ".gh-real"),
  `#!/bin/sh\nprintf '%s\\n' "\${GH_TOKEN:-own}"\nfor a in "$@"; do printf '<%s>' "$a"; done\nenv | grep '^_ghs_'\nexit 7\n`,
);
chmodSync(join(bin, ".gh-real"), 0o755);
const shared = join(root, "shared");
mkdirSync(join(shared, "tokens"), { recursive: true });
writeFileSync(join(shared, "tokens", "acme@lib.js"), "ghs_lib");

function gh(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync("gh", args, {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, SHEPHERD_SHARED_REPOS_DIR: shared, ...env },
  });
  const [token, argv] = r.stdout.split("\n");
  expect(argv).toBe(args.map((a) => `<${a}>`).join("")); // argv always passes through untouched
  expect(r.status).toBe(7);
  expect(r.stderr).toBe("");
  return token;
}

test("a call naming a shared repo gets its token", () => {
  for (const args of [
    ["pr", "list", "-R", "acme/lib.js"],
    ["pr", "list", "--repo=Acme/Lib.js"],
    ["issue", "view", "3", "-Rhttps://github.com/acme/lib.js"],
    ["repo", "view", "Acme/Lib.js", "--json", "name"],
    ["repo", "clone", "https://github.com/acme/lib.js.git", "dir with space"],
    ["api", "repos/acme/lib.js/contents?ref=main"],
    ["api", "-X", "GET", "/repos/acme/lib.js"],
    ["api", "https://api.github.com/repos/acme/lib.js/issues"],
    ["pr", "view", "https://github.com/acme/lib.js/pull/4", "--comments"],
  ])
    expect([args, gh(args)]).toEqual([args, "ghs_lib"]);
  expect(gh(["pr", "list"], { GH_REPO: "acme/lib.js" })).toBe("ghs_lib");
});

test("everything else keeps the session's own token", () => {
  for (const args of [
    [],
    ["pr", "list"],
    ["pr", "create", "--title", "x", "--body", "https://github.com/acme/lib.js"],
    ["issue", "comment", "1", "--body", "acme/lib.js"],
    ["repo", "view", "me/own"],
    ["api", "repos/acme/lib.jsx"],
    ["api", "repos/acme/../../etc"],
    // An explicit repo decides alone.
    ["pr", "view", "https://github.com/acme/lib.js/pull/4", "-R", "me/own"],
  ])
    expect([args, gh(args)]).toEqual([args, "own"]);
  expect(gh(["repo", "view", "acme/lib.js"], { GH_TOKEN: "mine" })).toBe("mine");
  expect(gh(["repo", "view", "acme/lib.js"], { SHEPHERD_SHARED_REPOS_DIR: "" })).toBe("own");
});
