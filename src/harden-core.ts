/**
 * "Harden for unattended" (#4597) — pure core. Turns Readiness results into the have/missing/n.a.
 * table over the eight hardening points (+ deny rules), the top 3 risks, and the directive an
 * attended session runs. The facts come from the Readiness detectors (`harnessChecks`, the tier
 * resolution, `resolveCheckCommand`, `forgeReadiness`) — nothing here re-detects. I/O lives in
 * `harden.ts`. Agent-facing text → fixed English, no i18n (same precedent as the other directives).
 */
import { HARNESS_CHURN_PLAIN, type GuardrailCheck, type HarnessGuardrailId } from "./readiness";
import type { ForgeReadiness } from "./readiness-forge-core";
import type { SandboxProfile } from "./sandbox";

/** The table's rows, in risk order (riskiest first); deny rules always last. */
export const HARDEN_POINTS = [
  "tier",
  "egress",
  "forge_rules",
  "protected_paths",
  "check_entrypoint",
  "stop_gate",
  "verify_skill",
  "review_md",
  "deny_rules",
] as const;
export type HardenPointId = (typeof HARDEN_POINTS)[number];

export type HardenStatus = "have" | "missing" | "n.a.";

export interface HardenRow {
  id: HardenPointId;
  status: HardenStatus;
  evidence: string;
  /** Only the operator can change it (Shepherd or forge settings) — a PR manual step. */
  operatorOnly: boolean;
}

/** What the composer reads; each field comes from an existing Readiness detector. */
export interface HardenFacts {
  /** `harnessChecks` output. */
  harness: GuardrailCheck[];
  tier: SandboxProfile;
  egress: { extraHosts: number; includeStandard: string };
  /** `resolveCheckCommand` — the stop gate's own command, or null. */
  checkCommand: string | null;
  /** `forgeReadiness`, or `"error"` when the read failed. */
  forge: ForgeReadiness | "error";
}

const LABEL: Record<HardenPointId, string> = {
  tier: "Sandbox tier",
  egress: "Egress allowlist",
  forge_rules: "Forge branch rules",
  protected_paths: "Protected paths",
  check_entrypoint: "Check entrypoint",
  stop_gate: "Stop gate",
  verify_skill: "Verify skill",
  review_md: "REVIEW.md",
  deny_rules: "Deny rules",
};

const OPERATOR_ONLY: ReadonlySet<HardenPointId> = new Set<HardenPointId>([
  "tier",
  "egress",
  "forge_rules",
  "protected_paths",
]);

/** Readiness check backing each harness-derived row. */
const HARNESS_ROW: Partial<Record<HardenPointId, HarnessGuardrailId>> = {
  protected_paths: "protected_paths",
  check_entrypoint: "check_entrypoint",
  verify_skill: "verify_skill",
  review_md: "review_md",
  deny_rules: "secret_read_deny",
};

const RISK: Record<Exclude<HardenPointId, keyof typeof HARNESS_ROW>, string> = {
  tier: "sessions run on the trusted tier — no sandbox, an agent has your whole host.",
  egress:
    "the network is open — an agent (or a prompt injection) can send code or secrets anywhere.",
  forge_rules:
    "branch rules let a change land without the checks or review you expect, or a workflow exposes secrets to untrusted code.",
  stop_gate:
    "nothing runs before an unattended agent stops, so it hands over red lint, types or tests.",
};

/** The one-line risk a missing row carries. */
function riskOf(id: HardenPointId): string {
  const harness = HARNESS_ROW[id];
  return harness ? HARNESS_CHURN_PLAIN[harness] : RISK[id as keyof typeof RISK];
}

type Cell = Pick<HardenRow, "status" | "evidence">;

function tierCell(tier: SandboxProfile): Cell {
  return tier === "trusted"
    ? { status: "missing", evidence: "trusted (no membrane)" }
    : { status: "have", evidence: tier };
}

function egressCell(f: HardenFacts): Cell {
  if (f.tier !== "autonomous") return { status: "missing", evidence: `open network (${f.tier})` };
  return {
    status: "have",
    evidence: `allowlist enforced (+${f.egress.extraHosts} repo hosts, standard hosts ${f.egress.includeStandard})`,
  };
}

function stopGateCell(cmd: string | null): Cell {
  return cmd
    ? { status: "have", evidence: `runs \`${cmd}\` before an unattended Claude session stops` }
    : { status: "missing", evidence: "no check source" };
}

function forgeCell(forge: HardenFacts["forge"]): Cell {
  if (forge === "error") return { status: "missing", evidence: "unreadable — verify by hand" };
  if (!forge.supported) return { status: "n.a.", evidence: "no supported forge" };
  const bad = forge.checks
    .filter((c) => (c.group === "hardening" || c.id === "required_checks") && c.state !== "ok")
    .filter((c) => c.state !== "unknown")
    .map((c) => c.id);
  return bad.length
    ? { status: "missing", evidence: bad.join(", ") }
    : { status: "have", evidence: "branch rules + workflow hardening ok" };
}

function harnessCell(checks: GuardrailCheck[], id: HarnessGuardrailId): Cell {
  const c = checks.find((x) => x.id === id);
  return c?.present
    ? { status: "have", evidence: c.evidence.join(", ") }
    : { status: "missing", evidence: "absent" };
}

function cellFor(id: HardenPointId, f: HardenFacts): Cell {
  const harness = HARNESS_ROW[id];
  if (harness) return harnessCell(f.harness, harness);
  if (id === "tier") return tierCell(f.tier);
  if (id === "egress") return egressCell(f);
  if (id === "stop_gate") return stopGateCell(f.checkCommand);
  return forgeCell(f.forge);
}

/** Every row, in risk order. */
export function hardenRows(f: HardenFacts): HardenRow[] {
  return HARDEN_POINTS.map((id) => ({
    id,
    ...cellFor(id, f),
    operatorOnly: OPERATOR_ONLY.has(id),
  }));
}

/** The first three missing rows in risk order, each with its one-line risk. */
export function topRisks(rows: HardenRow[]): { id: HardenPointId; risk: string }[] {
  return rows
    .filter((r) => r.status === "missing")
    .slice(0, 3)
    .map((r) => ({ id: r.id, risk: riskOf(r.id) }));
}

const cellText = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\n/g, " ");

/** Markdown table over all rows. */
export function renderHardenTable(rows: HardenRow[]): string {
  const lines = ["| Point | Status | Evidence | Who fixes |", "|---|---|---|---|"];
  for (const r of rows) {
    const who = r.operatorOnly ? "operator" : "agent";
    lines.push(`| ${LABEL[r.id]} | ${r.status} | ${cellText(r.evidence)} | ${who} |`);
  }
  return lines.join("\n");
}

function risksSection(rows: HardenRow[]): string {
  const risks = topRisks(rows);
  if (!risks.length) return "Top 3 risks: none — every point is covered.";
  return ["Top 3 risks:", ...risks.map((r, i) => `${i + 1}. ${LABEL[r.id]}: ${r.risk}`)].join("\n");
}

/** Agent-fixable missing rows in fix order (risk order; deny rules last by construction). */
function fixOrder(rows: HardenRow[]): string {
  const agent = rows.filter((r) => !r.operatorOnly && r.status === "missing");
  if (!agent.length)
    return "   (nothing agent-fixable is missing — confirm with the operator, then go to step 4)";
  return agent.map((r, i) => `   ${i + 1}. ${LABEL[r.id]}`).join("\n");
}

function manualSteps(rows: HardenRow[]): string {
  const op = rows.filter((r) => r.operatorOnly && r.status === "missing");
  if (!op.length) return "   (none of the operator-only points is missing)";
  return op.map((r) => `   - ${LABEL[r.id]} (${cellText(r.evidence)})`).join("\n");
}

function proofCommand(check: string | null): string {
  const cmd = check ?? "bash scripts/check.sh";
  return `sh -c ${JSON.stringify(cmd)} && echo "stop gate exit 0" || { echo "stop gate exit 2"; exit 2; }`;
}

/** The full directive the attended hardening session runs. */
export function hardenDirective(args: {
  repoName: string;
  checkCommand: string | null;
  rows: HardenRow[];
}): string {
  const { repoName, checkCommand, rows } = args;
  return [
    "<harden-directive>",
    `You are running an attended "harden for unattended" session on ${repoName}: make this repo safe for Shepherd to run agents on it without a human watching. Shepherd's Readiness detectors already inspected it:`,
    "",
    renderHardenTable(rows),
    "",
    risksSection(rows),
    "",
    "Rules, in order:",
    "1. Inspect first. Your FIRST message is the table above and the top 3 risks, verbatim. Re-check a row against the files only if you doubt it, and correct it only with cited evidence. Then ask your first question and stop.",
    "2. Ask one question per turn — never two — and wait for the answer before the next.",
    "3. Fix riskiest-first, on your session branch, one point at a time, in this order (deny rules last — they can lock you out of files you still need mid-setup):",
    fixOrder(rows),
    checkCommand
      ? `   The stop gate runs \`${checkCommand}\`.`
      : "   There is no check source: create an executable `scripts/check.sh` (fast lint + type-check + affected tests, quiet, non-zero on failure) before anything else.",
    "4. Prove it in a fresh clone before the PR: `git clone` your branch into a new temp dir and, inside it, run the stop gate's command with the gate's exit contract:",
    `   ${proofCommand(checkCommand)}`,
    "   It must exit 0. Then break one test on purpose in that clone and run it again: it must exit 2. If it still exits 0, the check does not run tests — extend it so it does, and redo the proof. Never commit or push the broken test. Paste both runs (commands + exit codes) in the PR's testing section.",
    "5. Open one PR. Declare every step only the operator can do as a manual step (column-0 `Manual-Step:` lines, per your manual-steps instructions), at least these:",
    manualSteps(rows),
    "</harden-directive>",
  ].join("\n");
}
