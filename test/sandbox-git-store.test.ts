// Real-bwrap regression for the membrane's git-store carve-outs (audit run-2 R2-F01/R2-F06):
// nothing an in-membrane agent writes into the shared store's config/hooks/shepherd/modules (or
// the config.worktree / info/attributes / legacy remotes git reads) may survive for host git to
// execute — whether or not those paths existed at spawn, or optional extensions are enabled.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildMembraneFlags, GIT_CONFIG_SHIM, type MembraneInputs } from "../src/sandbox";
import { resolveNodeBin } from "../src/node-bin";
import { prepareGitStore } from "../src/git-store-prep";
import { WorktreeAdmin } from "../src/worktree-admin";

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "membrane-git-")));
const repo = join(root, "repo");
const wt = join(root, "wt");
const other = join(root, "other");
const common = join(repo, ".git");
// The RO claude dir needs the mount points the membrane tmpfs/binds over.
for (const d of ["session-env", "projects", "probe"])
  mkdirSync(join(root, "claude", d), { recursive: true });

function membraneArgv(over: Partial<MembraneInputs> = {}): string[] {
  const inputs: MembraneInputs = {
    worktreePath: wt,
    gitCommonDir: common,
    isolated: true,
    repoPath: repo,
    gitAdminDir: join(common, "worktrees", basename(over.worktreePath ?? wt)),
    claudeDir: join(root, "claude"),
    home: join(root, "home"),
    nodeBinReal: realpathSync(resolveNodeBin()),
    ...over,
  };
  return [...buildMembraneFlags(inputs), "--chdir", inputs.worktreePath, "--", "/bin/sh", "-c"];
}

function run(script: string, over: Partial<MembraneInputs> = {}) {
  return spawnSync("bwrap", [...membraneArgv(over), script], { encoding: "utf8" });
}

/** Run `script` in a membrane AFTER `host` has acted on the store while that membrane is up. */
async function runWhile(
  host: () => void,
  script: string,
  over: Partial<MembraneInputs> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const dir = over.worktreePath ?? wt;
  const [ready, go] = [join(dir, ".ready"), join(dir, ".go")];
  for (const f of [ready, go]) rmSync(f, { force: true });
  const child = spawn("bwrap", [
    ...membraneArgv(over),
    `touch .ready; while [ ! -e .go ]; do sleep 0.02; done; ${script}`,
  ]);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((r) => child.on("close", r));
  while (!existsSync(ready)) {
    if (child.exitCode !== null) throw new Error(`membrane exited early: ${stderr}`);
    await Bun.sleep(10);
  }
  try {
    host();
  } finally {
    writeFileSync(go, "");
  }
  return { status: await exited, stdout, stderr };
}

// Gate on the production membrane actually launching a shell here (like detectBackend's
// self-test), not on bare bwrap: some host layouts can't exec inside it at all, and every
// "write must fail" assertion would then pass vacuously.
const probeDir = join(root, "claude", "probe");
const membraneWorks =
  process.platform === "linux" &&
  spawnSync("bwrap", ["--version"], { stdio: "ignore" }).status === 0 &&
  run("true", { isolated: false, repoPath: probeDir, worktreePath: probeDir }).status === 0;

afterAll(() => rmSync(root, { recursive: true, force: true }));

const admin = new WorktreeAdmin({ dir: join(root, "admin-records") });

describe.skipIf(!membraneWorks)("membrane git store (real bwrap)", () => {
  beforeAll(async () => {
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    git(repo, "worktree", "add", "-q", "-b", "wt", wt);
    git(repo, "worktree", "add", "-q", "-b", "other", other);
    rmSync(join(common, "hooks"), { recursive: true, force: true });
    // Host git honors worktrees/<id>/config.worktree only with this extension: pre-set it.
    git(repo, "config", "extensions.worktreeConfig", "true");
    await prepareGitStore(common);
    await admin.created(repo, wt);
  });

  test("store config, commondir, hooks/, shepherd/, modules/, host worktrees are not writable", () => {
    const absent = ["hooks", "shepherd", "modules", "config.worktree", "commondir"];
    for (const p of absent) expect(existsSync(join(common, p))).toBe(false);
    const before = readFileSync(join(common, "config"), "utf8");
    const attempts = [
      "git config core.fsmonitor /bin/true",
      `printf x > '${common}/config'`,
      `touch '${common}/hooks/pre-commit'`,
      `mkdir -p '${common}/shepherd/x'`,
      `mkdir -p '${common}/modules/x'`,
      `printf '[core]\\n' > '${common}/config.worktree'`,
      `printf '%s' '${wt}' > '${common}/worktrees/other/commondir'`,
      `printf '%s' '${wt}' > '${common}/worktrees/wt/commondir'`,
      `rm -rf '${common}/worktrees/other'`,
    ];
    // Positive control: the membrane runs and the worktree itself is writable.
    expect(run(`touch '${wt}/ok'`).status).toBe(0);
    for (const a of attempts) expect(run(a).status).not.toBe(0);
    // Replacing a link only changes the session's own private top level.
    for (const p of [...absent, "config"])
      run(`rm -rf '${common}/${p}'; mkdir '${common}/${p}'; echo x > '${common}/${p}/x'`);
    expect(readFileSync(join(common, "config"), "utf8")).toBe(before);
    for (const p of absent) expect(existsSync(join(common, p))).toBe(false);
    expect(readFileSync(join(common, "worktrees", "wt", "commondir"), "utf8")).toBe("../..\n");
    expect(readFileSync(join(common, "worktrees", "other", "commondir"), "utf8")).toBe("../..\n");
    expect(spawnSync("git", ["status"], { cwd: repo }).status).toBe(0);
  });

  test("worktrees/ is an ephemeral tmpfs: temp worktrees work inside, never reach the host", () => {
    const listing = () => spawnSync("ls", ["-A", join(common, "worktrees")], { encoding: "utf8" });
    const before = listing().stdout;
    // What fallow audit's base-snapshot pass does, plus a planted admin dir.
    const r = run(
      [
        "git worktree add -q --detach /tmp/base HEAD",
        "git -C /tmp/base status --short",
        "git worktree remove /tmp/base",
        `mkdir '${common}/worktrees/planted'`,
        `printf '%s' '${wt}' > '${common}/worktrees/planted/commondir'`,
      ].join(" && "),
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(listing().stdout).toBe(before);
    expect(existsSync(join(common, "worktrees", "planted"))).toBe(false);
  });

  test("with extensions.worktreeConfig: own config.worktree, info/, remotes/, branches/ are not writable", () => {
    const own = join(common, "worktrees", "wt", "config.worktree");
    const exclude = readFileSync(join(common, "info", "exclude"), "utf8");
    expect(existsSync(join(common, "info", "attributes"))).toBe(false);
    const attempts = [
      "git config --worktree core.fsmonitor /bin/true",
      `printf '[core]\\n' > '${own}'`,
      `printf '* filter=x\\n' > '${common}/info/attributes'`,
      `printf x >> '${common}/info/exclude'`,
      `mkdir '${common}/remotes/x'`,
    ];
    expect(run(`touch '${wt}/ok2'`).status).toBe(0);
    for (const a of attempts) expect(run(a).status).not.toBe(0);
    expect(readFileSync(own, "utf8")).toBe("");
    expect(existsSync(join(common, "info", "attributes"))).toBe(false);
    expect(readFileSync(join(common, "info", "exclude"), "utf8")).toBe(exclude);
    expect(existsSync(join(common, "remotes"))).toBe(false);
    const st = spawnSync("git", ["config", "--worktree", "--get", "core.fsmonitor"], { cwd: wt });
    expect(st.status).not.toBe(0);
    expect(spawnSync("git", ["status"], { cwd: wt }).status).toBe(0);
  });

  test("a worktree git made without config.worktree starts and works", async () => {
    git(repo, "config", "extensions.worktreeConfig", "false");
    const fresh = join(root, "fresh");
    git(repo, "worktree", "add", "-q", "-b", "fresh", fresh);
    git(repo, "config", "extensions.worktreeConfig", "true");
    const own = join(common, "worktrees", "fresh", "config.worktree");
    expect(existsSync(own)).toBe(false);
    await admin.created(repo, fresh);
    const r = run(
      "git status --short && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x",
      { worktreePath: fresh },
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(readFileSync(own, "utf8")).toBe("");
  });

  test("non-isolated: .git can't be renamed away or its config replaced", () => {
    const opts = { isolated: false, worktreePath: repo };
    expect(run(`touch '${repo}/ok'`, opts).status).toBe(0);
    expect(run(`mv '${common}' '${repo}/moved'`, opts).status).not.toBe(0);
    expect(run(`git config core.fsmonitor /bin/true`, opts).status).not.toBe(0);
    expect(existsSync(join(repo, "moved"))).toBe(false);
  });

  test("host config changes show up in a running session, and config stays read-only there", async () => {
    const config = join(common, "config");
    let after = "";
    const r = await runWhile(
      () => {
        git(repo, "config", "probe.host", "1");
        after = readFileSync(config, "utf8");
      },
      [
        "git config --get probe.host",
        "git config probe.inside 1",
        `(printf '[probe]\n\tinside = 2\n' >> '${config}')`,
        `rm -f '${config}'; printf '[probe]\n\tinside = 3\n' > '${config}'`,
        `mv '${config}' '${config}.x'`,
        "true",
      ].join("; "),
    );
    expect(r.stdout).toStartWith("1\n");
    expect(readFileSync(config, "utf8")).toBe(after);
    git(repo, "config", "--unset", "probe.host");
  });

  test("host updates hooks/ and store files during a session: the session's copies stay private", async () => {
    const hooks = join(common, "hooks");
    mkdirSync(hooks, { recursive: true }); // the non-isolated test may have left a stub
    const r = await runWhile(
      () => {
        rmSync(hooks, { recursive: true });
        mkdirSync(hooks);
        for (const f of ["config.worktree", "commondir"]) {
          writeFileSync(join(common, `${f}.new`), f === "commondir" ? ".\n" : "");
          renameSync(join(common, `${f}.new`), join(common, f));
        }
      },
      ["hooks/pre-commit", "config.worktree", "commondir"]
        .map((f) => `echo x > '${common}/${f}' && echo wrote ${f}`)
        .join("; "),
    );
    // `commondir` has no link, so that one is a file of the session's own private top level.
    expect(r.stdout).toBe("wrote commondir\n");
    expect(readdirSync(hooks)).toEqual([]);
    expect(readFileSync(join(common, "config.worktree"), "utf8")).toBe("");
    expect(readFileSync(join(common, "commondir"), "utf8")).toBe(".\n");
    rmSync(hooks, { recursive: true });
  });

  test("refs stay shared both ways while host and session pack them", async () => {
    const id = "-c user.name=t -c user.email=t@t";
    git(repo, "branch", "from-host");
    const r = await runWhile(
      () => git(repo, "pack-refs", "--all"),
      [
        "git rev-parse -q --verify from-host >/dev/null",
        // -D and -m move the ref, then complain about the read-only config; the ref counts here.
        "git branch -D from-host 2>/dev/null",
        "git branch inside && git pack-refs --all",
        "{ git branch -m inside inside2 2>/dev/null || true; }",
        `git ${id} commit -q --allow-empty -m a && git ${id} commit -q --allow-empty -m b`,
        `git ${id} rebase -q --force-rebase HEAD~1`,
        `echo x > f && git add f && git ${id} stash -q && git ${id} stash pop -q`,
      ].join(" && "),
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const has = (ref: string) =>
      spawnSync("git", ["rev-parse", "-q", "--verify", ref], { cwd: repo }).status === 0;
    expect([has("from-host"), has("inside"), has("inside2")]).toEqual([false, false, true]);
    git(repo, "fsck");
    rmSync(join(wt, "f"));
    git(wt, "reset", "-q", "--hard");
  });

  test("fetch, prune and push work inside", () => {
    const remote = join(root, "remote.git");
    git(root, "init", "-q", "--bare", remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "origin", "HEAD:refs/heads/base", "HEAD:refs/heads/gone");
    git(repo, "fetch", "-q", "origin");
    git(remote, "update-ref", "-d", "refs/heads/gone");
    const script =
      "git fetch -q --prune origin && git push -q origin HEAD:refs/heads/pushed && git branch -r";
    // The remote is a local path: bind it by using it as the scratchpad.
    const r = run(script, {
      scratchpadBind: {
        host: remote,
        dest: remote,
        tmpDir: join(root, "agent-tmp"),
        legacyDest: remote,
      },
    });
    expect(r.stderr).toBe("");
    expect(r.stdout.replace(/\s+/g, " ").trim()).toBe("origin/base origin/pushed");
  });

  test("root is read-only; TMPDIR, HOME, /dev/shm and the worktree are writable", () => {
    const r = run(
      `for d in "$TMPDIR" "$HOME" /dev/shm .; do touch "$d/rw-probe" || exit 1; done; rm rw-probe; ` +
        `echo "$TMPDIR"; touch /x; mkdir /out; touch /home/x; ls -d /x /out /home/x 2>/dev/null`,
    );
    expect(r.stdout.trim()).toBe("/tmp");
    expect(r.stderr.match(/Read-only file system/g)?.length).toBe(3);
  });

  test("a claude config dir and an extra bind on the root tmpfs stay writable", () => {
    const log = join(root, "extra.log");
    writeFileSync(log, "");
    const r = run(`touch /cfg/history.jsonl && echo hi >> /logs/extra.log`, {
      claudeDir: "/cfg",
      extraMounts: ["--bind", log, "/logs/extra.log"],
    });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(readFileSync(log, "utf8")).toBe("hi\n");
  });

  test("scratchpad: same path inside and outside, old /tmp path linked, siblings ephemeral", () => {
    const tmpDir = join(root, "home", ".cache", "agent-tmp");
    const dest = join(tmpDir, "claude-1", "-wt", "sid", "scratchpad");
    const legacyDest = "/tmp/claude-1/-wt/sid/scratchpad";
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(tmpDir, "host-secret"), "x");
    const r = run(
      `echo "$CLAUDE_CODE_TMPDIR" && echo hi > ${dest}/r.md && cat ${legacyDest}/r.md && ` +
        `touch ${tmpDir}/sibling && [ ! -e ${tmpDir}/host-secret ] && stat -c %a ${tmpDir}/claude-1`,
      { scratchpadBind: { host: dest, dest, tmpDir, legacyDest } },
    );
    expect(r.stderr).toBe("");
    expect(r.stdout.trim().split("\n")).toEqual([tmpDir, "hi", "700"]);
    expect(readFileSync(join(dest, "r.md"), "utf8")).toBe("hi\n");
    expect(existsSync(join(tmpDir, "sibling"))).toBe(false);
  });

  test.each([false, true])(
    "gc inside keeps what the main checkout staged (split index %p)",
    (split) => {
      git(repo, "config", "core.splitIndex", String(split));
      const file = `staged-${split}`;
      writeFileSync(join(repo, file), file);
      git(repo, "add", file);
      const blob = spawnSync("git", ["hash-object", file], { cwd: repo, encoding: "utf8" }).stdout;
      // Control: an old blob nobody references is what gc deletes.
      const loose = spawnSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: repo,
        input: `unreferenced-${split}`,
        encoding: "utf8",
      }).stdout;
      const old = new Date(Date.now() - 60 * 86_400_000);
      for (const oid of [blob.trim(), loose.trim()])
        utimesSync(join(common, "objects", oid.slice(0, 2), oid.slice(2)), old, old);
      expect(run("git gc -q").status).toBe(0);
      const kept = (oid: string) =>
        spawnSync("git", ["cat-file", "-e", oid.trim()], { cwd: repo }).status === 0;
      expect([kept(blob), kept(loose)]).toEqual([true, false]);
      git(repo, "config", "--unset", "core.splitIndex");
    },
  );

  test("git wrapper: a config write that changes nothing succeeds, a real one still fails", () => {
    git(repo, "config", "core.hooksPath", ".husky/_");
    const before = readFileSync(join(common, "config"), "utf8");
    const same = "git config core.hooksPath .husky/_";
    // Control: without the wrapper even the same value fails.
    expect(run(same).status).not.toBe(0);
    const r = run(same, { gitShim: GIT_CONFIG_SHIM });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(run("git config core.hooksPath x", { gitShim: GIT_CONFIG_SHIM }).status).not.toBe(0);
    expect(readFileSync(join(common, "config"), "utf8")).toBe(before);
    git(repo, "config", "--unset", "core.hooksPath");
  });

  test("ordinary git work in the worktree still succeeds", () => {
    const r = run(
      "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x && git checkout -q -b feat",
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  test("reviewer membrane launches over a store missing the carve-out paths", () => {
    const bare = join(root, "bare.git");
    git(root, "init", "-q", "--bare", bare);
    rmSync(join(bare, "hooks"), { recursive: true, force: true });
    expect(run("true", { gitCommonDir: bare, reviewer: true }).status).toBe(0);
  });
});
