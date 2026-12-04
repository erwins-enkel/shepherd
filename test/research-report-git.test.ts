import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WorktreeMgr } from "../src/worktree";

const path = "docs/research/report.md";
const title = "Publish research";
const report = (a: string, b: string) =>
  [a, ...Array.from({ length: 15 }, (_, i) => `Unchanged section ${i}`), b, ""].join("\n");

test.each([
  "direct",
  "rename",
  "shared base commit",
  "partial replay",
  "foreign checkout",
  "foreign replay",
  "identical foreign replay",
  "foreign replay with ours",
])("research report worktree provenance: %s", async (scenario) => {
  // Linked worktrees live on the repository filesystem.
  const root = mkdtempSync(join(process.cwd(), ".shepherd-report-test-"));
  const repo = join(root, "repo");
  const worktreePath = join(root, "session");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const commit = (cwd: string, message: string) => {
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  const writeReport = (cwd: string, a: string, b: string) =>
    writeFileSync(join(cwd, path), report(a, b));
  try {
    mkdirSync(repo);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Report Author");
    git(repo, "config", "user.email", "report@example.invalid");
    mkdirSync(join(repo, "docs/research"), { recursive: true });
    writeReport(repo, "A: original", "B: original");
    commit(repo, "Add existing report");
    writeFileSync(join(repo, "README"), "Already on main");
    const startHead = commit(repo, title);
    const since = Math.floor(Date.now() / 1000) * 1000;
    git(repo, "worktree", "add", "-b", "session", worktreePath, startHead);

    if (scenario.startsWith("foreign")) {
      if (scenario === "foreign replay with ours") {
        writeReport(worktreePath, "A: original", "B: updated");
        commit(worktreePath, title);
        writeReport(worktreePath, "A: original", "B: original");
        commit(worktreePath, "Withdraw local report");
      }
      const tip = git(worktreePath, "rev-parse", "HEAD");
      git(repo, "switch", "-c", "foreign", tip);
      writeReport(repo, "A: foreign", "B: updated");
      commit(repo, title);
      git(repo, "switch", "main");
      git(worktreePath, "switch", "foreign");
    } else {
      writeReport(
        worktreePath,
        scenario === "partial replay" ? "A: upstream" : "A: original",
        "B: updated",
      );
      commit(worktreePath, title);
      if (scenario === "identical foreign replay") {
        writeReport(worktreePath, "A: original", "B: original");
        const tip = commit(worktreePath, "Withdraw local report");
        git(repo, "switch", "-c", "foreign", tip);
        writeReport(repo, "A: original", "B: updated");
        commit(repo, title);
        git(repo, "switch", "main");
        git(worktreePath, "switch", "foreign");
      }
    }

    if (scenario === "rename") git(worktreePath, "branch", "-m", "report");
    if (scenario !== "direct" && scenario !== "foreign checkout") {
      if (scenario === "partial replay" || scenario === "foreign replay with ours")
        writeReport(repo, "A: upstream", "B: original");
      else writeFileSync(join(repo, "base-change"), "A separate base change");
      commit(repo, "Move base");
      const args = scenario === "foreign replay with ours" ? ["-X", "ours"] : [];
      git(worktreePath, "rebase", ...args, "main");
      expect(git(worktreePath, "reflog", "-1", "--skip=1", "--format=%gs")).toMatch(
        /^rebase \(pick\):/,
      );
    }

    const headSha = git(worktreePath, "rev-parse", "HEAD");
    const worktree = new WorktreeMgr();
    expect(
      await worktree.containsCommitAfter({
        worktreePath,
        repoPath: repo,
        startHead,
        headSha,
        since,
        path,
      }),
    ).toBe(!scenario.includes("foreign"));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
