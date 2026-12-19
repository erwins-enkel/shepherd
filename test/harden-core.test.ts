import { describe, expect, test } from "bun:test";
import {
  HARDEN_POINTS,
  hardenDirective,
  hardenRows,
  renderHardenTable,
  topRisks,
  type HardenFacts,
} from "../src/harden-core";
import type { GuardrailCheck } from "../src/readiness";
import type { ForgeCheck } from "../src/readiness-forge-core";

const check = (id: GuardrailCheck["id"], present: boolean, evidence: string[] = []) =>
  ({ id, present, weight: 1, evidence: present ? evidence : [] }) as GuardrailCheck;

const forgeCheck = (id: ForgeCheck["id"], group: ForgeCheck["group"], state: ForgeCheck["state"]) =>
  ({ id, group, state, current: null, target: true }) as ForgeCheck;

function facts(over: Partial<HardenFacts> = {}): HardenFacts {
  return {
    harness: [
      check("check_entrypoint", false),
      check("protected_paths", false),
      check("verify_skill", false),
      check("review_md", false),
      check("secret_read_deny", false),
    ],
    tier: "trusted",
    egress: { extraHosts: 0, includeStandard: "inherit" },
    checkCommand: null,
    forge: { supported: false },
    ...over,
  };
}

const row = (f: HardenFacts, id: string) => hardenRows(f).find((r) => r.id === id)!;

describe("hardenRows", () => {
  test("one row per point, risk order, deny rules last", () => {
    const rows = hardenRows(facts());
    expect(rows.map((r) => r.id)).toEqual([...HARDEN_POINTS]);
    expect(rows.at(-1)!.id).toBe("deny_rules");
    expect(rows).toHaveLength(9);
  });

  test("tier + egress", () => {
    expect(row(facts(), "tier")).toMatchObject({ status: "missing", operatorOnly: true });
    expect(row(facts({ tier: "standard" }), "tier").status).toBe("have");
    expect(row(facts({ tier: "standard" }), "egress").status).toBe("missing");
    const auto = row(
      facts({ tier: "autonomous", egress: { extraHosts: 2, includeStandard: "on" } }),
      "egress",
    );
    expect(auto.status).toBe("have");
    expect(auto.evidence).toContain("+2 repo hosts");
  });

  test("harness rows come from the readiness checks", () => {
    const f = facts({
      harness: [
        check("check_entrypoint", true, ["scripts/check.sh"]),
        check("protected_paths", true, ["hold on (4 paths)"]),
        check("verify_skill", false),
        check("review_md", true, ["REVIEW.md (origin/main)"]),
        check("secret_read_deny", true, ["Read(./.env)"]),
      ],
    });
    expect(row(f, "check_entrypoint")).toMatchObject({
      status: "have",
      evidence: "scripts/check.sh",
    });
    expect(row(f, "verify_skill")).toMatchObject({ status: "missing", operatorOnly: false });
    expect(row(f, "deny_rules")).toMatchObject({ status: "have", evidence: "Read(./.env)" });
    expect(row(f, "protected_paths").operatorOnly).toBe(true);
  });

  test("stop gate follows the check source", () => {
    expect(row(facts(), "stop_gate").status).toBe("missing");
    const r = row(facts({ checkCommand: "bash scripts/check.sh" }), "stop_gate");
    expect(r.status).toBe("have");
    expect(r.evidence).toContain("bash scripts/check.sh");
  });

  test("forge: n.a., unreadable, missing, have", () => {
    expect(row(facts(), "forge_rules").status).toBe("n.a.");
    expect(row(facts({ forge: "error" }), "forge_rules")).toMatchObject({
      status: "missing",
      evidence: "unreadable — verify by hand",
    });
    const forge = (checks: ForgeCheck[]) =>
      ({ supported: true, defaultBranch: "main", autoLabel: "x", checks }) as const;
    const bad = facts({
      forge: forge([
        forgeCheck("merge_methods", "settings", "fix"),
        forgeCheck("required_checks", "settings", "fix"),
        forgeCheck("bypass_empty", "hardening", "hint"),
        forgeCheck("dismiss_stale_reviews", "hardening", "unknown"),
      ]),
    });
    expect(row(bad, "forge_rules")).toMatchObject({
      status: "missing",
      evidence: "required_checks, bypass_empty",
    });
    const ok = facts({ forge: forge([forgeCheck("bypass_empty", "hardening", "ok")]) });
    expect(row(ok, "forge_rules").status).toBe("have");
  });
});

describe("topRisks", () => {
  test("first three missing rows in risk order", () => {
    const risks = topRisks(hardenRows(facts({ tier: "standard" })));
    expect(risks.map((r) => r.id)).toEqual(["egress", "protected_paths", "check_entrypoint"]);
    expect(risks.every((r) => r.risk.length > 10)).toBe(true);
  });
  test("none when everything is covered", () => {
    const all = hardenRows(facts()).map((r) => ({ ...r, status: "have" as const }));
    expect(topRisks(all)).toEqual([]);
  });
});

test("table lists every point with status and fixer", () => {
  const t = renderHardenTable(hardenRows(facts()));
  expect(t.split("\n")).toHaveLength(2 + 9);
  for (const label of [
    "Sandbox tier",
    "Egress allowlist",
    "Check entrypoint",
    "Stop gate",
    "Protected paths",
    "REVIEW.md",
    "Verify skill",
    "Forge branch rules",
    "Deny rules",
  ])
    expect(t).toContain(`| ${label} |`);
  expect(t).toContain("| n.a. |");
});

test("table escapes backslashes, pipes and newlines in evidence", () => {
  const rows = hardenRows(facts()).map((r, i) => (i === 0 ? { ...r, evidence: "a\\|b\nc" } : r));
  expect(renderHardenTable(rows)).toContain("| a\\\\\\|b c |");
});

describe("hardenDirective", () => {
  const rows = hardenRows(facts());
  const d = hardenDirective({ repoName: "acme/app", checkCommand: null, rows });

  test("first output is the table + top 3 risks", () => {
    expect(d).toContain(renderHardenTable(rows));
    expect(d).toContain("Top 3 risks:");
    expect(d).toMatch(/FIRST message is the table above and the top 3 risks/);
    expect(d.indexOf("| Point |")).toBeLessThan(d.indexOf("Rules, in order:"));
  });

  test("one question per turn", () => {
    expect(d).toMatch(/one question per turn/i);
  });

  test("fixes riskiest-first, deny rules last", () => {
    const fix = d.slice(d.indexOf("3. Fix riskiest-first"), d.indexOf("4. Prove"));
    const order = ["Check entrypoint", "Stop gate", "Verify skill", "REVIEW.md", "Deny rules"];
    const idx = order.map((l) => fix.indexOf(l));
    expect(idx.every((i) => i > 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    expect(fix).toContain("deny rules last");
    // Operator-only points are not in the agent's fix list.
    expect(fix).not.toContain("Sandbox tier");
  });

  test("fresh-clone proof: exit 0, then exit 2 on a broken test", () => {
    expect(d).toContain("fresh clone");
    expect(d).toContain("stop gate exit 0");
    expect(d).toContain("exit 2");
    expect(d).toMatch(/break one test on purpose/);
    expect(d).toContain("scripts/check.sh");
  });

  test("operator-only missing points become manual steps", () => {
    const steps = d.slice(d.indexOf("5. Open one PR"));
    expect(steps).toContain("Manual-Step:");
    expect(steps).toContain("Sandbox tier");
    expect(steps).toContain("Protected paths");
    expect(steps).not.toContain("Forge branch rules"); // n.a.
  });

  test("uses the repo's check command when it has one", () => {
    const withCheck = hardenDirective({ repoName: "r", checkCommand: "make check", rows });
    expect(withCheck).toContain('sh -c "make check"');
    expect(withCheck).not.toContain("There is no check source");
  });
});
