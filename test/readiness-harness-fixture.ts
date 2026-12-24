// Shared fixtures for the harness guardrails (#4594): real files and a real git commit, so the
// default-branch review-policy read runs against an actual repository.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReadinessRepoConfig } from "../src/readiness";

/** Hold off: a bare-repo test that expects every guardrail absent passes this config. */
export const NO_HOLD: ReadinessRepoConfig = { protectedPathsEnabled: false };

/** The deny list the `secret_read_deny` prescription tells a repo to add. */
export const PRESCRIBED_DENY = ["Read(./.env)", "Read(./.env.*)", "Read(./secrets/**)"];

export function writeIn(dir: string, rel: string, body = ""): void {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
}

/** Git with ambient GIT_* scrubbed, so a test never writes to the enclosing repository. */
export function git(dir: string, ...args: string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  ) as Record<string, string>;
  const r = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: dir, env, stdout: "pipe", stderr: "pipe" },
  );
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** `git init` (if needed) and commit everything in `dir`. */
export function commitAll(dir: string, message = "c"): void {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
}

/** Writes every harness guardrail's file (the hold is on by default) and commits the repo. */
export function equipHarness(dir: string): void {
  writeIn(dir, "scripts/check.sh", "#!/usr/bin/env bash\n");
  writeIn(dir, ".claude/skills/verify/SKILL.md", "---\nname: verify\n---\n");
  writeIn(dir, ".claude/settings.json", JSON.stringify({ permissions: { deny: PRESCRIBED_DENY } }));
  writeIn(dir, "REVIEW.md", "# Review rules\n");
  commitAll(dir);
}

/** A clone at `<root>/<name>` of a bare `origin` holding `files` on `main`. `merge` adds a commit to
 *  origin's main that the clone doesn't have yet, and returns its sha. */
export function cloneWithOrigin(root: string, name: string, files: Record<string, string>) {
  const seed = join(root, `${name}-seed`);
  const origin = join(root, `${name}-origin.git`);
  const dir = join(root, name);
  const write = (all: Record<string, string>) => {
    for (const [rel, body] of Object.entries(all)) writeIn(seed, rel, body);
    commitAll(seed);
  };
  write(files);
  git(root, "clone", "-q", "--bare", seed, origin);
  git(root, "clone", "-q", origin, dir);
  const merge = (more: Record<string, string>): string => {
    write(more);
    git(seed, "push", "-q", origin, "main");
    return git(seed, "rev-parse", "HEAD");
  };
  return { dir, origin, merge };
}
