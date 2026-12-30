/**
 * Readiness check `pr_supersede` — pure half: does a new push to a PR cancel the workflow run of the
 * older one? Judges one workflow file's `concurrency` as it evaluates on a `pull_request` event.
 * A missed case beats a false alarm: whatever can't be judged is `null`, never a failure.
 */
import { triggerNames } from "./readiness-forge-core";

/** `unknown`: an expression that can't be judged from the file alone. */
type Verdict = "yes" | "no" | "unknown";

// ── Expressions, as they evaluate on a pull_request event ──

/** A literal, or a non-empty string whose content isn't known. `perRun`: it differs between two
 *  pushes to one PR. `shape`: what the string looks like, when that is known. */
type Known =
  { lit: string | number | boolean | null } | { lit?: undefined; perRun: boolean; shape?: RegExp };
type Value = Known | "unknown";

const STABLE: Known = { perRun: false };
const PER_RUN: Known = { perRun: true };

/** Contexts with a known behavior on pull_request; any other is unknown. */
const CONTEXTS = new Map<string, Known>([
  ["true", { lit: true }],
  ["false", { lit: false }],
  ["null", { lit: null }],
  ["github.event_name", { lit: "pull_request" }],
  ["github.ref", { perRun: false, shape: /^refs\/pull\// }],
  ["github.ref_name", { perRun: false, shape: /^\d+\/merge$/ }],
  ["github.head_ref", STABLE],
  ["github.base_ref", STABLE],
  ["github.workflow", STABLE],
  ["github.workflow_ref", STABLE],
  ["github.repository", STABLE],
  ["github.event.number", STABLE],
  ["github.event.pull_request", STABLE],
  ["github.event.pull_request.number", STABLE],
  ["github.event.pull_request.id", STABLE],
  ["github.event.pull_request.head.ref", STABLE],
  ["github.event.pull_request.head.label", STABLE],
  ["github.event.pull_request.base.ref", STABLE],
  ["github.sha", PER_RUN],
  ["github.run_id", PER_RUN],
  ["github.run_number", PER_RUN],
  ["github.event.pull_request.head.sha", PER_RUN],
]);

const TOKEN = /\s*('(?:[^']|'')*'|\d+(?:\.\d+)?|[a-z_][\w-]*(?:\.[\w-]+)*|==|!=|&&|\|\||[!()])/iy;

/** Tokens of `expr`, or null when it holds anything this evaluator doesn't read. */
function tokenize(expr: string): string[] | null {
  const src = expr.trim();
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < src.length) {
    const m = TOKEN.exec(src);
    if (!m) return null;
    out.push(m[1]!);
  }
  return out;
}

function isTruthy(v: Known): boolean {
  return v.lit === undefined || !!v.lit;
}

function not(v: Value): Value {
  return v === "unknown" ? v : { lit: !isTruthy(v) };
}

/** An unknown string against a literal: unequal when the literal is empty or has another shape. */
function opaqueEquals(a: { shape?: RegExp }, lit: Known["lit"]): boolean | "unknown" {
  if (lit === "" || lit === null) return false;
  return typeof lit === "string" && a.shape && !a.shape.test(lit) ? false : "unknown";
}

function equals(a: Value, b: Value): boolean | "unknown" {
  if (a === "unknown" || b === "unknown") return "unknown";
  if (a.lit === undefined) return b.lit === undefined ? "unknown" : opaqueEquals(a, b.lit);
  if (b.lit === undefined) return opaqueEquals(b, a.lit);
  if (typeof a.lit !== typeof b.lit) return "unknown";
  // GitHub compares strings case-insensitively.
  return String(a.lit).toLowerCase() === String(b.lit).toLowerCase();
}

/** Evaluates one expression (without its `${{ }}`). Function calls and syntax it doesn't read make
 *  the whole expression unknown. */
function evaluate(expr: string): Value {
  const tokens = tokenize(expr);
  if (!tokens) return "unknown";
  let i = 0;
  const take = (t: string) => tokens[i] === t && ++i > 0;

  const primary = (): Value => {
    if (take("!")) return not(primary());
    if (take("(")) {
      const v = or();
      if (!take(")")) throw new SyntaxError("expected )");
      return v;
    }
    const t = tokens[i++];
    if (t === undefined || tokens[i] === "(") throw new SyntaxError("not an operand");
    if (t.startsWith("'")) return { lit: t.slice(1, -1).replaceAll("''", "'") };
    if (/^\d/.test(t)) return { lit: Number(t) };
    return CONTEXTS.get(t.toLowerCase()) ?? "unknown";
  };
  const comparison = (): Value => {
    let v = primary();
    while (tokens[i] === "==" || tokens[i] === "!=") {
      const negate = tokens[i++] === "!=";
      const eq = equals(v, primary());
      v = eq === "unknown" ? eq : { lit: eq !== negate };
    }
    return v;
  };
  /** `&&` / `||` return the operand that decided, not a boolean. */
  const chain = (op: "&&" | "||", next: () => Value) => (): Value => {
    let v = next();
    while (take(op)) {
      const right = next();
      if (v !== "unknown" && isTruthy(v) === (op === "&&")) v = right;
    }
    return v;
  };
  const and = chain("&&", comparison);
  const or = chain("||", and);

  try {
    const v = or();
    return i === tokens.length ? v : "unknown";
  } catch (e) {
    if (e instanceof SyntaxError) return "unknown";
    throw e;
  }
}

// ── concurrency ──

/** Longest value judged. The text comes from the scanned repo, and both the scan for `${{ }}` and the
 *  evaluator get expensive on huge input. */
const MAX_VALUE = 1000;

const WHOLE_EXPR = /^\s*\$\{\{((?:(?!\}\}).)*)\}\}\s*$/s;

/** Whether `cancel-in-progress` is on for a PR run. */
function cancels(v: unknown): Verdict {
  if (v === undefined || v === null || v === false) return "no";
  if (v === true) return "yes";
  if (typeof v !== "string" || v.length > MAX_VALUE) return "unknown";
  const expr = WHOLE_EXPR.exec(v)?.[1];
  if (expr === undefined) return "unknown";
  const value = evaluate(expr);
  if (value === "unknown") return value;
  return isTruthy(value) ? "yes" : "no";
}

/** Whether two pushes to one PR land in the same group. One per-run part keeps them apart. */
function sharesGroup(group: unknown): Verdict {
  if (typeof group !== "string" || group.length > MAX_VALUE) return "unknown";
  const values = [...group.matchAll(/\$\{\{(.*?)\}\}/gs)].map((m) => evaluate(m[1]!));
  if (values.some((v) => v !== "unknown" && v.lit === undefined && v.perRun)) return "no";
  return values.includes("unknown") ? "unknown" : "yes";
}

/** Whether one `concurrency:` value (workflow or job level) cancels a PR's older run. */
function supersedes(concurrency: unknown): Verdict {
  // Absent, or the string shorthand: a new run then waits for the older one.
  if (concurrency === undefined || concurrency === null) return "no";
  if (typeof concurrency === "string") return "no";
  if (typeof concurrency !== "object") return "unknown";
  const c = concurrency as Record<string, unknown>;
  const parts = [cancels(c["cancel-in-progress"]), sharesGroup(c.group)];
  if (parts.includes("no")) return "no";
  return parts.includes("unknown") ? "unknown" : "yes";
}

// ── Which workflows are judged ──

type Job = Record<string, unknown>;

/** Whether a push to an open PR starts a new run. `pull_request_target` alone doesn't count: it is
 *  used to label and comment. */
function runsOnPush(on: unknown): boolean {
  if (!triggerNames(on).includes("pull_request")) return false;
  const cfg = typeof on === "object" ? (on as Record<string, unknown>).pull_request : undefined;
  const types = cfg && typeof cfg === "object" ? (cfg as { types?: unknown }).types : undefined;
  return types === undefined || [types].flat().includes("synchronize");
}

/** A run this short isn't worth cancelling. */
const SHORT_MINUTES = 10;

/** Needs the repo's code: a checkout, a local action or a reusable workflow. Title and label lints
 *  don't. */
function usesCode(job: Job): boolean {
  if (job.uses !== undefined) return true;
  const steps = Array.isArray(job.steps) ? job.steps : [];
  return steps.some((s) => {
    const uses: unknown = s?.uses;
    return typeof uses === "string" && /^(?:actions\/checkout@|\.\/)/i.test(uses);
  });
}

function isShort(jobs: Job[]): boolean {
  const capped = (j: Job) => {
    const t = j["timeout-minutes"];
    return typeof t === "number" && t <= SHORT_MINUTES;
  };
  return jobs.every(capped) || !jobs.some(usesCode);
}

/** Write scopes that publish or deploy, where cancelling midway can leave a half-done result. */
const PUBLISH_SCOPES = ["contents", "deployments", "packages", "pages", "id-token"];

function canPublish(permissions: unknown): boolean {
  if (permissions === "write-all") return true;
  if (!permissions || typeof permissions !== "object") return false;
  return PUBLISH_SCOPES.some((k) => (permissions as Record<string, unknown>)[k] === "write");
}

function hasSideEffects(permissions: unknown, jobs: Job[]): boolean {
  return (
    canPublish(permissions) ||
    jobs.some((j) => j.environment !== undefined || canPublish(j.permissions))
  );
}

/** Whether a new push cancels this workflow's older PR run. Null when the check leaves the workflow
 *  out: pushes don't start it, it is short, it may deploy or publish, or it can't be judged. */
export function cancelsOlderPrRun(text: string): boolean | null {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch {
    return null; // unparseable: not judged
  }
  if (!doc || typeof doc !== "object") return null;
  const wf = doc as Record<string, unknown>;
  const jobs = Object.values(wf.jobs ?? {}).filter((j): j is Job => !!j && typeof j === "object");
  if (!runsOnPush(wf.on) || isShort(jobs) || hasSideEffects(wf.permissions, jobs)) return null;
  // One superseding job clears the workflow: the author has thought about it.
  const verdicts = [wf, ...jobs].map((x) => supersedes(x.concurrency));
  if (verdicts.includes("yes")) return true;
  // A called workflow can bring its own `concurrency` or environment, and it isn't read here.
  const callsWorkflow = jobs.some((j) => j.uses !== undefined);
  return callsWorkflow || verdicts.includes("unknown") ? null : false;
}
