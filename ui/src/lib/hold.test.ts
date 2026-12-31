import { describe, it, expect } from "vitest";
import { holdAwaitsOperator, holdIsOperatorRequest, holdLine } from "./hold";
import { m } from "#lib/paraglide/messages.js";
import type { HoldCode } from "./types";

// The INTENDED classification, declared independently of hold.ts's HOLD_AWAITS_OPERATOR
// map so a divergent edit there is caught. Typed as Record<HoldCode, boolean> so a newly
// added HoldCode fails to compile here until its expected value is stated — the test's
// exhaustiveness guard mirrors the map's.
const EXPECTED: Record<HoldCode, boolean> = {
  // The agent has stopped and awaits a DIRECT operator action → wash.
  "halted-error": true,
  "autopilot-paused": true,
  "blocked-menu": true,
  "blocked-yes-no": true,
  "blocked-awaiting-input": true,
  "blocked-generic": true,
  "plan-rework": true,
  "plan-question": true,
  "manual-steps": true,
  "automerge-held": true,
  "login-request": true,
  "gh-permission-request": true,
  "shared-repo-request": true,
  "misrouted-target": true,
  // Failure / advisory / autonomous / auto-resuming / handed-off / green-complete → no wash.
  "blocked-stall": false,
  "quota-rework": false,
  "quota-review": false,
  "quota-error": false,
  "quota-plan": false,
  "critic-rework": false,
  "ci-red": false,
  "pr-conflict": false,
  "awaiting-merge": false,
  "train-error": false,
  stalled: false,
  "recap-attention": false,
  merging: false,
  "merge-rebasing": false,
  "ready-merge": false,
  "epic-run-stopped": false,
  "halted-usage": false,
};

describe("holdAwaitsOperator", () => {
  for (const [code, expected] of Object.entries(EXPECTED) as [HoldCode, boolean][]) {
    it(`${code} → ${expected}`, () => {
      expect(holdAwaitsOperator({ code })).toBe(expected);
    });
  }

  it("washes exactly the fourteen agent-awaits-operator holds", () => {
    const wash = Object.entries(EXPECTED)
      .filter(([, v]) => v)
      .map(([k]) => k)
      .sort();
    expect(wash).toEqual(
      [
        "automerge-held",
        "autopilot-paused",
        "blocked-awaiting-input",
        "blocked-generic",
        "blocked-menu",
        "blocked-yes-no",
        "gh-permission-request",
        "halted-error",
        "login-request",
        "manual-steps",
        "misrouted-target",
        "plan-question",
        "plan-rework",
        "shared-repo-request",
      ].sort(),
    );
  });

  it("never washes a failure / non-agent state (no-failure-wash rule)", () => {
    for (const code of ["ci-red", "train-error", "halted-usage"] as HoldCode[]) {
      expect(holdAwaitsOperator({ code })).toBe(false);
    }
  });
});

describe("holdLine gh-permission-request (#4119)", () => {
  it("names the asked permission, defaulting to workflows", () => {
    const line = holdLine({ code: "gh-permission-request", params: { permission: "workflows" } });
    expect(line).toBe(m.hold_gh_permission_request({ permission: "workflows" }));
    expect(line).toContain("workflows");
    expect(holdLine({ code: "gh-permission-request" })).toBe(line);
  });
});

describe("holdLine shared-repo-request", () => {
  it("names the repo when known", () => {
    const code = "shared-repo-request" as const;
    expect(holdLine({ code, params: { repo: "o/lib" } })).toBe(
      m.hold_shared_repo_request({ repo: "o/lib" }),
    );
    expect(holdLine({ code })).toBe(m.hold_shared_repo_request_generic());
    expect(holdLine({ code, params: { repo: "o/lib", access: "create_issues" } })).toBe(
      m.hold_shared_repo_request_issues({ repo: "o/lib" }),
    );
  });
});

describe("holdLine automerge-held (#3832)", () => {
  it("names the train's wait reason with the strip's copy", () => {
    expect(holdLine({ code: "automerge-held", params: { waitCode: "checks_absent" } })).toBe(
      m.hold_automerge_held({ reason: m.automergebanner_checks_absent() }),
    );
  });

  it("falls back to the generic line without a known reason", () => {
    expect(holdLine({ code: "automerge-held" })).toBe(m.hold_automerge_held_generic());
    expect(holdLine({ code: "automerge-held", params: { waitCode: "checks_pending" } })).toBe(
      m.hold_automerge_held_generic(),
    );
  });
});

describe("holdIsOperatorRequest", () => {
  it("is true only for the in-tool-call operator requests", () => {
    expect(holdIsOperatorRequest({ code: "login-request" })).toBe(true);
    expect(holdIsOperatorRequest({ code: "gh-permission-request" })).toBe(true);
    expect(holdIsOperatorRequest({ code: "shared-repo-request" })).toBe(true);
    for (const code of ["blocked-menu", "ci-red", "plan-rework"] as const)
      expect(holdIsOperatorRequest({ code }), code).toBe(false);
  });
});
