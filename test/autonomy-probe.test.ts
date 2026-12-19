import { describe, expect, test } from "bun:test";
import {
  PROBE_DENY,
  parseProbeReport,
  probeDirective,
  probePrompt,
  probeView,
} from "../src/autonomy-probe";

const step = { command: "bun install", exitCode: 0, summary: "ok" };
const valid = {
  install: step,
  check: { command: "scripts/check.sh", exitCode: 1, summary: "2 tests failed" },
  missingEnv: [{ test: "api › auth", vars: ["STRIPE_KEY"], evidence: "STRIPE_KEY is not set" }],
};

describe("parseProbeReport", () => {
  test("accepts a valid report, null exit code included", () => {
    expect(parseProbeReport(valid)).toEqual(valid);
    const never = { ...valid, check: { ...valid.check, exitCode: null } };
    expect(parseProbeReport(never)?.check.exitCode).toBeNull();
  });

  test("rejects bad shapes, unknown keys and oversize fields", () => {
    expect(parseProbeReport(null)).toBeNull();
    expect(parseProbeReport({ ...valid, extra: 1 })).toBeNull();
    expect(parseProbeReport({ ...valid, install: { ...step, exitCode: 1.5 } })).toBeNull();
    expect(parseProbeReport({ ...valid, install: { ...step, exitCode: "0" } })).toBeNull();
    expect(parseProbeReport({ ...valid, install: { ...step, more: 1 } })).toBeNull();
    expect(
      parseProbeReport({ ...valid, check: { ...step, summary: "x".repeat(4001) } }),
    ).toBeNull();
    expect(parseProbeReport({ ...valid, missingEnv: "none" })).toBeNull();
    expect(
      parseProbeReport({ ...valid, missingEnv: [{ test: "t", vars: [""], evidence: "e" }] }),
    ).toBeNull();
    expect(
      parseProbeReport({ ...valid, missingEnv: Array(51).fill(valid.missingEnv[0]) }),
    ).toBeNull();
  });
});

describe("probe prompt + directive", () => {
  test("prompt names the resolved check, or falls back to the documented test command", () => {
    expect(probePrompt("bash scripts/check.sh")).toContain("`bash scripts/check.sh`");
    expect(probePrompt(null)).toContain("configures no check command");
  });

  test("directive forbids edits, commits, push and PRs and names the report endpoint", () => {
    const d = probeDirective();
    expect(d).toContain("no file edits");
    expect(d).toContain("Make no commits, push nothing, and open no pull request or issue");
    expect(d).toContain("/api/sessions/$SHEPHERD_SESSION_ID/probe-report");
    expect(d).toContain("$SHEPHERD_INGRESS_HEADER_FILE");
  });
});

/** Claude Code's `Bash(<glob>)` rule matching: `*` spans any run of characters, spaces included. */
function denyMatches(rule: string, cmd: string): boolean {
  const m = /^Bash\((.*)\)$/.exec(rule);
  if (!m) return false;
  const re = new RegExp(
    "^" +
      m[1]!
        .split("*")
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      "$",
  );
  return re.test(cmd);
}

describe("PROBE_DENY", () => {
  const denied = (cmd: string) => PROBE_DENY.some((r) => denyMatches(r, cmd));

  test.each([
    "git commit -m x",
    "git -C . commit -m x",
    "git -c user.name=x commit --amend",
    "git push",
    "git -c k=v push origin HEAD",
    "git -C /w push --force",
    "gh pr create --fill",
    "gh pr edit 1 --title x",
    "gh issue create -t x -b y",
    "gh api repos/o/r/pulls -f title=x",
    "gh api -X POST repos/o/r/issues",
    "gh api --method PATCH repos/o/r",
    "gh api graphql -f query=mutation{}",
    "gh api repos/o/r/git/refs --input body.json",
  ])("denies %s", (cmd) => {
    expect(denied(cmd)).toBe(true);
  });

  test.each(["gh api repos/o/r", "git status", "git log --oneline", "bun install"])(
    "allows %s",
    (cmd) => {
      expect(denied(cmd)).toBe(false);
    },
  );

  test("denies the file-edit tools", () => {
    expect(PROBE_DENY).toContain("Edit");
    expect(PROBE_DENY).toContain("Write");
    expect(PROBE_DENY).toContain("NotebookEdit");
  });
});

describe("probeView", () => {
  const row = { sessionId: "s1", startedAt: 1, reportedAt: null, reportJson: null };
  const live = { status: "running", sandboxApplied: "autonomous" as const, egressApplied: true };

  test("running, then abandoned once archived without a report", () => {
    expect(probeView(row, live, [], [], null).status).toBe("running");
    expect(probeView(row, { ...live, status: "archived" }, [], [], null).status).toBe("abandoned");
    expect(probeView(row, null, [], [], null).status).toBe("abandoned");
  });

  test("blocked hosts = snapshot ∪ live, invalid names dropped, flagged against the allowlist", () => {
    const stored = {
      report: valid,
      facts: { commitsAhead: 0, dirtyPaths: [] },
      published: { branchOnRemote: false, pr: null },
      blocked: ["registry.npmjs.org", "_srv._tcp.x.io"],
    };
    const v = probeView(
      { ...row, reportedAt: 2, reportJson: JSON.stringify(stored) },
      live,
      ["registry.npmjs.org", "api.stripe.com", "localhost"],
      ["registry.npmjs.org"],
      null,
    );
    expect(v.status).toBe("reported");
    expect(v.report).toEqual(valid);
    expect(v.blocked).toEqual([
      { host: "registry.npmjs.org", allowed: true },
      { host: "api.stripe.com", allowed: false },
    ]);
    expect(v.published).toEqual({ branchOnRemote: false, pr: null });
  });

  test("a fresh published reading overrides the stored one", () => {
    const fresh = { branchOnRemote: true, pr: { number: 7, url: "u" } };
    expect(probeView(row, live, [], [], fresh).published).toEqual(fresh);
  });
});
