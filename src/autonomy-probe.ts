import { hostMatchesAllowlist, normalizeHost } from "./egress";
import type { SandboxProfile } from "./sandbox";

/**
 * Autonomous-tier dry run (#4598): before a repo switches to `autonomous`, a probe session runs in
 * that tier, installs deps and runs the repo's check unchanged, and reports what broke. Pure core:
 * the probe's prompt + directive, the agent report's validation, its permission denials and the
 * view the Settings report renders. Nothing here writes repo config — a blocked host only reaches
 * `egressExtraHosts` through the operator's click.
 */

/** One step the probe ran (install / check). `exitCode` null = the step never ran. */
export interface ProbeStep {
  command: string;
  exitCode: number | null;
  summary: string;
}

/** A test that failed for lack of a real secret / env var (the autonomous env is stripped). */
export interface ProbeMissingEnv {
  test: string;
  vars: string[];
  evidence: string;
}

/** The agent's report, as validated by {@link parseProbeReport}. */
export interface ProbeReport {
  install: ProbeStep;
  check: ProbeStep;
  missingEnv: ProbeMissingEnv[];
}

/** What the server observed, not what the agent claims. */
export interface ProbeFacts {
  /** Commits on the probe branch past its base commit; null = unknown. */
  commitsAhead: number | null;
  /** Changed/untracked worktree paths (capped); null = unknown (git could not be read). */
  dirtyPaths: string[] | null;
}

/** Whether anything left the machine: the probe's branch on the remote, a PR for the session. */
export interface ProbePublished {
  /** null = the remote could not be asked (never read as clean). */
  branchOnRemote: boolean | null;
  pr: { number: number; url: string } | null;
}

/** The stored `reportJson` payload. */
export interface StoredProbeReport {
  report: ProbeReport;
  facts: ProbeFacts;
  published: ProbePublished;
  /** Hosts the egress firewall blocked for the probe session at report time. */
  blocked: string[];
}

export interface ProbeBlockedHost {
  host: string;
  /** The repo's current egress allowlist already covers it (e.g. the operator just allowed it). */
  allowed: boolean;
}

export interface ProbeView {
  sessionId: string;
  startedAt: number;
  reportedAt: number | null;
  status: "running" | "reported" | "abandoned";
  sandboxApplied: SandboxProfile | null;
  egressApplied: boolean;
  report: ProbeReport | null;
  facts: ProbeFacts | null;
  published: ProbePublished | null;
  blocked: ProbeBlockedHost[];
}

const MAX_COMMAND = 500;
const MAX_SUMMARY = 4000;
const MAX_MISSING = 50;
const MAX_VARS = 20;
const MAX_VAR = 200;
const MAX_TEST = 300;
const MAX_EVIDENCE = 1000;
export const MAX_DIRTY_PATHS = 50;

/**
 * Permission denials for a probe spawn, appended to the overlay's `permissions.deny`. Same
 * glob semantics as AGENT_MERGE_DENY (`*` spans any run of characters, spaces included), so an
 * option between the binary and the subcommand (`git -C . commit`, `git -c k=v push`) still
 * matches. The gh-api rules refuse every write-shaped call: a probe never needs gh writes, and a
 * read-only call with `-f`/`-X` is an acceptable casualty. The file tools go too: the probe
 * reports, it never edits.
 */
export const PROBE_DENY = [
  "Bash(git commit*)",
  "Bash(git * commit*)",
  "Bash(git push*)",
  "Bash(git * push*)",
  "Bash(gh pr *)",
  "Bash(gh issue *)",
  "Bash(gh api *pulls*)",
  "Bash(gh api *issues*)",
  "Bash(gh api *graphql*)",
  "Bash(gh api *-X *)",
  "Bash(gh api *--method*)",
  "Bash(gh api *-f *)",
  "Bash(gh api *-F *)",
  "Bash(gh api *--field*)",
  "Bash(gh api *--raw-field*)",
  "Bash(gh api *--input*)",
  "Edit",
  "Write",
  "NotebookEdit",
] as const;

/** The probe's task text (stored as `sessions.prompt`). */
export function probePrompt(checkCommand: string | null): string {
  const check = checkCommand
    ? `Run the repo's check exactly as configured: \`${checkCommand}\`.`
    : "This repo configures no check command and has no `scripts/check.sh`: run the test command " +
      "the repo documents (README, CLAUDE.md/AGENTS.md, package scripts) and name it in the report.";
  return (
    "Autonomous-tier dry run. Find out what breaks when this repo's agents run in Shepherd's " +
    "Autonomous sandbox (egress firewall, stripped environment) — report it, do not fix it.\n\n" +
    "1. Install the dependencies the way the repo's lockfiles and docs specify, for every package " +
    "the check needs.\n" +
    `2. ${check}\n` +
    "3. For every failing test, decide whether it failed because an environment variable or secret " +
    "is missing (unset variable, missing credential, auth error against a real service). List those " +
    "with the variable names and one evidence line.\n" +
    "4. Send the report (see the probe directive) and stop."
  );
}

/** The `<probe-directive>` block: the rules and the report endpoint. */
export function probeDirective(): string {
  return (
    "You are running as an autonomous-tier dry-run probe. Your only deliverable is a report.\n" +
    "- Do not change, mock, skip or stub anything: no file edits, no env vars you set yourself, no " +
    "flags that skip tests, no workarounds. One plain retry of a step that looks flaky is fine.\n" +
    "- Make no commits, push nothing, and open no pull request or issue.\n" +
    "- When a network request is blocked, keep going; Shepherd records blocked hosts itself.\n" +
    "- Report via `POST $SHEPHERD_AGENT_API_URL/api/sessions/$SHEPHERD_SESSION_ID/probe-report` with " +
    "JSON `{install:{command,exitCode,summary}, check:{command,exitCode,summary}, " +
    "missingEnv:[{test,vars,evidence}]}` — `exitCode` an integer, or null for a step that never " +
    "ran; `summary` a few lines naming what failed. With curl, use " +
    "`-H @\"$SHEPHERD_INGRESS_HEADER_FILE\" -H 'Content-Type: application/json' --data-binary @-` " +
    "and pass the JSON on stdin. On 400 fix the request and retry. After a 200 you are done."
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function exactKeys(o: Record<string, unknown>, keys: string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
}

function str(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length <= max ? v : null;
}

function parseStep(v: unknown): ProbeStep | null {
  if (!isRecord(v) || !exactKeys(v, ["command", "exitCode", "summary"])) return null;
  const command = str(v.command, MAX_COMMAND);
  const summary = str(v.summary, MAX_SUMMARY);
  const exitCode = v.exitCode;
  const codeOk = exitCode === null || (typeof exitCode === "number" && Number.isInteger(exitCode));
  if (command === null || summary === null || !codeOk) return null;
  return { command, exitCode: exitCode as number | null, summary };
}

function parseMissing(v: unknown): ProbeMissingEnv | null {
  if (!isRecord(v) || !exactKeys(v, ["test", "vars", "evidence"])) return null;
  const test = str(v.test, MAX_TEST);
  const evidence = str(v.evidence, MAX_EVIDENCE);
  if (test === null || evidence === null) return null;
  if (!Array.isArray(v.vars) || v.vars.length > MAX_VARS) return null;
  const vars = v.vars.map((x) => str(x, MAX_VAR));
  if (vars.some((x) => x === null || !x.trim())) return null;
  return { test, vars: vars as string[], evidence };
}

/** Validate the agent's report; null on any shape violation (unknown keys included). */
export function parseProbeReport(v: unknown): ProbeReport | null {
  if (!isRecord(v) || !exactKeys(v, ["install", "check", "missingEnv"])) return null;
  const install = parseStep(v.install);
  const check = parseStep(v.check);
  if (!install || !check) return null;
  if (!Array.isArray(v.missingEnv) || v.missingEnv.length > MAX_MISSING) return null;
  const missingEnv = v.missingEnv.map(parseMissing);
  if (missingEnv.some((m) => m === null)) return null;
  return { install, check, missingEnv: missingEnv as ProbeMissingEnv[] };
}

/** Parse a stored `reportJson`; null when absent or unreadable. */
function parseStoredProbeReport(json: string | null): StoredProbeReport | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as StoredProbeReport;
    return isRecord(v) && isRecord(v.report) ? v : null;
  } catch {
    return null;
  }
}

/** The view the Settings report renders. Blocked hosts = the report-time snapshot ∪ the live
 *  `egress_drop` signals for the session, invalid names dropped, each flagged against the repo's
 *  current allowlist. */
export function probeView(
  row: {
    sessionId: string;
    startedAt: number;
    reportedAt: number | null;
    reportJson: string | null;
  },
  session: {
    status: string;
    sandboxApplied?: SandboxProfile | null;
    egressApplied?: boolean;
  } | null,
  liveBlocked: string[],
  allowlist: string[],
  published: ProbePublished | null,
): ProbeView {
  const stored = parseStoredProbeReport(row.reportJson);
  const hosts = new Set<string>();
  for (const h of [...(stored?.blocked ?? []), ...liveBlocked]) {
    const n = normalizeHost(h);
    if (n) hosts.add(n);
  }
  const live = session !== null && session.status !== "archived";
  const status = stored ? "reported" : live ? "running" : "abandoned";
  return {
    sessionId: row.sessionId,
    startedAt: row.startedAt,
    reportedAt: row.reportedAt,
    status,
    sandboxApplied: session?.sandboxApplied ?? null,
    egressApplied: session?.egressApplied ?? false,
    report: stored?.report ?? null,
    facts: stored?.facts ?? null,
    published: published ?? stored?.published ?? null,
    blocked: [...hosts].map((host) => ({ host, allowed: hostMatchesAllowlist(host, allowlist) })),
  };
}
