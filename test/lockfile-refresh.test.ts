import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const SCRIPT = resolve("scripts/refresh-lockfiles.sh");
const WORKFLOW = ".github/workflows/lockfile-refresh.yml";
const BRANCH = "chore/lockfile-refresh";

let root: string;
let repo: string;
let env: Record<string, string>;

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function stub(name: string, body: string) {
  const path = join(root, "bin", name);
  write(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`);
  chmodSync(path, 0o755);
}

function run(cmd: string[], extra: Record<string, string> = {}) {
  const r = Bun.spawnSync(cmd, { cwd: repo, env: { ...env, ...extra } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

function git(...args: string[]) {
  const r = run(["git", ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.out}`);
  return r.out.trim();
}

const log = () =>
  existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8").trim().split("\n") : [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lockfile-refresh-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  // Built from scratch: an ambient GIT_DIR (git hooks) would point git at the real repo.
  env = {
    PATH: `${join(root, "bin")}:${process.env.PATH}`,
    HOME: root,
    TMPDIR: root,
    GIT_CONFIG_NOSYSTEM: "1",
    LOG: join(root, "log"),
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("refresh-lockfiles.sh", () => {
  const manifest = '{ "dependencies": { "a": "^1.0.0" } }\n';

  beforeEach(() => {
    for (const dir of ["", "ui/"]) {
      write(join(repo, `${dir}package.json`), manifest);
      write(join(repo, `${dir}bun.lock`), '"a": ["a@1.0.0"\n');
    }
    write(join(repo, "cli/Cargo.lock"), "old\n");
    git("add", ".");
    git("commit", "-qm", "init");
    // `update` raises the range like the real one; `install` records the range it sees.
    stub(
      "bun",
      `echo "bun $1 $(basename "$PWD")" >> "$LOG"
if [ "$1" = update ]; then
  echo '{ "dependencies": { "a": "^1.2.0" } }' > package.json
  [ "$(basename "$PWD")" != "\${FAIL_IN:-}" ] || exit 1
  echo '"a": ["a@1.2.0"' > bun.lock
else
  grep -o '\\^[0-9.]*' package.json >> bun.lock
fi`,
    );
    stub(
      "cargo",
      `if [ "$1" = --version ]; then echo "cargo \${CARGO_V:-1.100.1} (abc 2026-11-05)"; exit; fi
echo "cargo $1 $(basename "$PWD") age=$CARGO_REGISTRY_GLOBAL_MIN_PUBLISH_AGE" >> "$LOG"
echo new > Cargo.lock`,
    );
  });

  test("updates only the lockfiles, with the original ranges and the Cargo minimum age", () => {
    const r = run(["bash", SCRIPT]);
    expect(r.out).not.toContain("✗");
    expect(r.code).toBe(0);
    expect(git("diff", "--name-only").split("\n")).toEqual([
      "bun.lock",
      "cli/Cargo.lock",
      "ui/bun.lock",
    ]);
    expect(readFileSync(join(repo, "ui/bun.lock"), "utf8")).toBe('"a": ["a@1.2.0"\n^1.0.0\n');
    expect(log()).toEqual([
      "bun update repo",
      "bun install repo",
      "bun update ui",
      "bun install ui",
      "cargo update cli age=3 days",
    ]);
  });

  test("a failure in a later package fails the run and restores its manifest", () => {
    expect(run(["bash", SCRIPT], { FAIL_IN: "ui" }).code).not.toBe(0);
    expect(readFileSync(join(repo, "ui/package.json"), "utf8")).toBe(manifest);
    expect(log()).toEqual(["bun update repo", "bun install repo", "bun update ui"]);
  });

  test("a package that moved past its patch fails the run", () => {
    const patched = (v: string) =>
      write(
        join(repo, "ui/package.json"),
        JSON.stringify({ dependencies: { a: "^1.0.0" }, patchedDependencies: { [`a@${v}`]: "p" } }),
      );
    patched("1.2.0");
    expect(run(["bash", SCRIPT]).code).toBe(0);
    patched("1.0.0");
    const r = run(["bash", SCRIPT]);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("ui: a@1.0.0 is patched");
  });

  test("Cargo without minimum-publish-age support fails before anything changes", () => {
    const r = run(["bash", SCRIPT], { CARGO_V: "1.99.0" });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("1.100.0");
    expect(log()).toEqual([]);
  });
});

describe("lockfile-refresh.yml publish step", () => {
  type Step = { name?: string; run?: string; env?: Record<string, string> };
  const wf = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as {
    jobs: { refresh: { steps: Step[] } };
  };
  const step = wf.jobs.refresh.steps.find((s) => s.run?.includes("gh pr create"))!;

  const publish = (extra: Record<string, string> = {}) =>
    run(["bash", "-c", step.run!], {
      ...step.env,
      BOT: "app[bot]",
      GH_TOKEN: "x",
      PRS: "[]",
      ...extra,
    });
  const creates = () => log().filter((l) => l.startsWith("pr create"));
  const remoteHead = () => git("ls-remote", "origin", `refs/heads/${BRANCH}`).split("\t")[0]!;
  /** A fresh checkout of main with refreshed lockfiles, as each workflow run starts. */
  const refreshed = (content: string) => {
    git("switch", "-q", "main");
    write(join(repo, "bun.lock"), content);
  };

  beforeEach(() => {
    write(join(repo, "bun.lock"), "old\n");
    git("add", ".");
    git("commit", "-qm", "init");
    git("init", "-q", "--bare", join(root, "origin.git"));
    git("remote", "add", "origin", join(root, "origin.git"));
    git("push", "-q", "origin", "main");
    // Applies the step's own --jq filter to $PRS, so the fork filter is really exercised.
    stub(
      "gh",
      `echo "$1 $2 $(printf '%s ' "$@" | tr '\\n' ' ')" >> "$LOG"
[ "$1 $2" != "\${FAIL_ON:-}" ] || exit 1
case "$1 $2" in
  "api users/app[bot]") echo 42 ;;
  "pr list") while [ "$1" != --jq ]; do shift; done; jq -r "$2" <<<"$PRS" ;;
esac`,
    );
  });

  test("first run opens the PR as the App's bot user", () => {
    refreshed("new\n");
    const r = publish();
    expect(r.code).toBe(0);
    expect(creates()).toHaveLength(1);
    expect(remoteHead()).toBe(git("rev-parse", "HEAD"));
    expect(git("log", "-1", "--format=%ae %s")).toBe(
      "42+app[bot]@users.noreply.github.com chore(deps): refresh lockfiles",
    );
  });

  test("a later run moves the branch and opens no second PR", () => {
    refreshed("new\n");
    expect(publish().code).toBe(0);
    const first = remoteHead();
    refreshed("newer\n");
    const r = publish({ PRS: '[{"number":7,"isCrossRepository":false}]' });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Updated PR #7");
    expect(creates()).toHaveLength(1);
    expect(remoteHead()).not.toBe(first);
    expect(git("rev-list", "--count", `main..${BRANCH}`)).toBe("1");
  });

  test("a fork PR from a branch of the same name does not count as ours", () => {
    refreshed("new\n");
    expect(publish({ PRS: '[{"number":8,"isCrossRepository":true}]' }).code).toBe(0);
    expect(creates()).toHaveLength(1);
  });

  test("nothing to refresh: no push, no PR", () => {
    expect(publish().code).toBe(0);
    expect(log()).toEqual([]);
    expect(remoteHead()).toBe("");
  });

  test.each(["pr list", "pr create"])("a failing `gh %s` fails the step", (cmd) => {
    refreshed("new\n");
    expect(publish({ FAIL_ON: cmd }).code).not.toBe(0);
  });
});
