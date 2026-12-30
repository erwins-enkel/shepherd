/**
 * Readiness "Forge settings" checks (#3106) — pure core. Compares a repo's host settings
 * (merge methods, auto-merge, branch cleanup, required checks, drain label) with what Shepherd
 * expects and says, per check, whether a one-click Apply can fix it. The `hardening` group
 * (#4595) reports branch-rule and workflow weaknesses as hints only. I/O lives in
 * `readiness-forge.ts`; this file only decides.
 */
import type { ForgeEnvironment, MergeMethod, RepoForgeSettings } from "./forge/types";
import { ACTIONS_APP_ID } from "./forge/github-branch-rules";

const FORGE_CHECK_IDS = [
  "merge_methods",
  "auto_merge",
  "delete_branch_on_merge",
  "required_checks",
  "auto_label",
  "required_check_jobs",
  "required_check_app",
  "required_check_unconditional",
  "bypass_empty",
  "dismiss_stale_reviews",
  "deploy_environment",
  "risky_triggers",
] as const;
export type ForgeCheckId = (typeof FORGE_CHECK_IDS)[number];

/** ok = matches; fix = Apply offered; hint = mismatch without Apply; unknown = host withheld it. */
export type ForgeCheckState = "ok" | "fix" | "hint" | "unknown";
/** Why a mismatch is only a hint. `plan`: the repo's plan lacks the feature (private repo on
 *  GitHub Free). `no_ci`: no workflow runs on PRs; `no_stable_job`: some do, but none has a job
 *  that is safe to require. */
export type ForgeCheckReason = "no_admin" | "no_push" | "no_ci" | "no_stable_job" | "plan";

/** `settings`: what the drain needs (Apply where possible); `hardening`: branch rules and
 *  workflow safety, hint-only. */
export type ForgeCheckGroup = "settings" | "hardening";

export interface ForgeCheck {
  id: ForgeCheckId;
  group: ForgeCheckGroup;
  state: ForgeCheckState;
  /** Current value: enabled merge methods, a boolean, or the required check contexts. */
  current: MergeMethod[] | boolean | string[] | null;
  /** Target value, same shape as `current`. */
  target: MergeMethod[] | boolean | string[];
  reason?: ForgeCheckReason;
}

type Check = Omit<ForgeCheck, "group">;

export type ForgeReadiness =
  | { supported: false }
  | { supported: true; defaultBranch: string; autoLabel: string; checks: ForgeCheck[] };

export function isForgeCheckId(v: unknown): v is ForgeCheckId {
  return typeof v === "string" && (FORGE_CHECK_IDS as readonly string[]).includes(v);
}

const PR_EVENTS = new Set(["pull_request", "pull_request_target"]);

/** Path filters make a PR workflow skip some PRs; a check it reports would then stay Pending
 *  forever on those PRs once required. */
const PATH_FILTERS = ["paths", "paths-ignore"];

/** GitHub branch-filter glob → RegExp: `**` any, `*` any but `/`, `?` one char. */
function globRe(pattern: string): RegExp {
  const re = pattern
    .split(/(\*\*|\*|\?)/)
    .map((t) =>
      t === "**"
        ? ".*"
        : t === "*"
          ? "[^/]*"
          : t === "?"
            ? "."
            : t.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${re}$`);
}

/** Whether a `branches` list (later `!pattern` entries negate) matches `branch`. */
function branchListMatches(list: unknown, branch: string): boolean {
  const items = Array.isArray(list) ? list : [list];
  let hit = false;
  for (const p of items) {
    if (typeof p !== "string") continue;
    const neg = p.startsWith("!");
    if (globRe(neg ? p.slice(1) : p).test(branch)) hit = !neg;
  }
  return hit;
}

/** True when a PR-event config (`pull_request:` value) runs on every PR into `branch`: no path
 *  filter, a branch filter that admits `branch`, and `types` (if set) covering both `opened`
 *  and `synchronize`. The ruleset only gates PRs into the default branch, so that's the base
 *  the filter is matched against. */
function runsOnEveryPr(cfg: unknown, branch: string): boolean {
  if (cfg === null || cfg === undefined) return true;
  if (typeof cfg !== "object" || Array.isArray(cfg)) return false;
  const c = cfg as Record<string, unknown>;
  if (PATH_FILTERS.some((k) => k in c)) return false;
  if ("branches" in c && !branchListMatches(c.branches, branch)) return false;
  if ("branches-ignore" in c && branchListMatches(c["branches-ignore"], branch)) return false;
  if (c.types === undefined) return true;
  const types = Array.isArray(c.types) ? c.types : [c.types];
  return types.includes("opened") && types.includes("synchronize");
}

/** True when a workflow's `on:` (string / list / map) runs on every pull request into `branch`. */
function triggersOnEveryPr(on: unknown, branch: string): boolean {
  if (typeof on === "string") return PR_EVENTS.has(on);
  if (Array.isArray(on)) return on.some((e) => typeof e === "string" && PR_EVENTS.has(e));
  if (on && typeof on === "object")
    return Object.entries(on).some(([e, cfg]) => PR_EVENTS.has(e) && runsOnEveryPr(cfg, branch));
  return false;
}

/** The status-check context a job reports, or null when it can't be predicted: matrix jobs
 *  (one context per cell), templated names, and reusable-workflow calls (`caller / callee`). */
function jobContext(id: string, job: unknown): string | null {
  if (!job || typeof job !== "object") return null;
  const j = job as { name?: unknown; strategy?: { matrix?: unknown }; uses?: unknown };
  if (j.strategy?.matrix !== undefined || j.uses !== undefined) return null;
  const name = j.name === undefined ? id : j.name;
  if (typeof name !== "string" || !name.trim() || name.includes("${{")) return null;
  return name;
}

/** Required-check contexts derived from the repo's workflow files: every predictable job of a
 *  workflow that runs on every pull request into `defaultBranch` (path-filtered, branch-excluded
 *  or type-restricted PR triggers are skipped), minus those `required_check_unconditional` would
 *  flag if exactly this set were required (see `unsafeContexts`). Deduped, sorted; unparseable
 *  files are skipped. */
export function deriveRequiredChecks(workflowTexts: string[], defaultBranch: string): string[] {
  const wfs = parseWorkflows(workflowTexts.map((text) => ({ file: "", text })));
  let contexts = new Set(
    wfs
      .filter((w) => triggersOnEveryPr(w.on, defaultBranch))
      .flatMap((w) => w.jobs.flatMap((j) => j.context ?? [])),
  );
  // Dropping a context can uncover the jobs that need it, so repeat until nothing drops.
  for (let before = -1; before !== contexts.size;) {
    before = contexts.size;
    contexts = contexts.difference(unsafeContexts(wfs, contexts));
  }
  return [...contexts].sort();
}

const METHODS: MergeMethod[] = ["merge", "squash", "rebase"];

function adminCheck(id: ForgeCheckId, current: boolean | null, canAdminister: boolean): Check {
  if (current === null) return { id, state: "unknown", current, target: true };
  if (current) return { id, state: "ok", current, target: true };
  return canAdminister
    ? { id, state: "fix", current, target: true }
    : { id, state: "hint", current, target: true, reason: "no_admin" };
}

/** GitHub Free keeps auto-merge off on private repos (a PATCH is accepted but ignored). */
function autoMergeCheck(s: RepoForgeSettings): Check {
  if (s.planLimited && s.autoMergeAllowed === false)
    return { id: "auto_merge", state: "hint", current: false, target: true, reason: "plan" };
  return adminCheck("auto_merge", s.autoMergeAllowed, s.canAdminister);
}

/** Ok when the configured method is allowed. Other methods may stay on beside it: the operator
 *  picks them per merge from the Merge ▾ menu, so the fix only turns the configured one on. */
function mergeMethodsCheck(s: RepoForgeSettings, mergeMethod: MergeMethod): Check {
  if (!s.mergeMethods)
    return { id: "merge_methods", state: "unknown", current: null, target: [mergeMethod] };
  const current = METHODS.filter((m) => s.mergeMethods![m]);
  const target = METHODS.filter((m) => m === mergeMethod || s.mergeMethods![m]);
  if (s.mergeMethods[mergeMethod]) return { id: "merge_methods", state: "ok", current, target };
  return s.canAdminister
    ? { id: "merge_methods", state: "fix", current, target }
    : { id: "merge_methods", state: "hint", current, target, reason: "no_admin" };
}

function requiredChecksCheck(
  s: RepoForgeSettings,
  derived: string[],
  wfs: ParsedWorkflow[],
): Check {
  if (s.planLimited)
    return { id: "required_checks", state: "hint", current: [], target: derived, reason: "plan" };
  const current = s.requiredChecks;
  if (current === null)
    return { id: "required_checks", state: "unknown", current, target: derived };
  if (current.length) return { id: "required_checks", state: "ok", current, target: current };
  if (!derived.length) {
    const onPrs = wfs.some((w) => w.triggers.some((t) => PR_EVENTS.has(t)));
    const reason = onPrs ? "no_stable_job" : "no_ci";
    return { id: "required_checks", state: "hint", current, target: derived, reason };
  }
  return s.canAdminister
    ? { id: "required_checks", state: "fix", current, target: derived }
    : { id: "required_checks", state: "hint", current, target: derived, reason: "no_admin" };
}

function labelCheck(s: RepoForgeSettings): Check {
  if (s.labelExists) return { id: "auto_label", state: "ok", current: true, target: true };
  return s.canPush
    ? { id: "auto_label", state: "fix", current: false, target: true }
    : { id: "auto_label", state: "hint", current: false, target: true, reason: "no_push" };
}

// ── Hardening (#4595): branch rules and workflow safety, hint-only ──

/** A workflow file: its name under `.github/workflows/` and raw text. */
export interface WorkflowFile {
  file: string;
  text: string;
}

interface ParsedJob {
  id: string;
  /** Job id plus its literal `name` — anything a required context could mean by this job. */
  names: string[];
  /** Predictable status-check context (see `jobContext`). */
  context: string | null;
  /** A skipped run reports success: an `if:` that may be false, or a skippable `needs`. */
  skippable: boolean;
  /** Runs even when a job it needs failed: `if:` is `always()` or `!cancelled()`. */
  runsAfterFailure: boolean;
  /** Ids of every job it needs, directly or transitively. */
  needs: string[];
  /** How this job's check names start when `context` can't be predicted; else empty. */
  checkPrefixes: string[];
  /** Secret references in the job body, `inherit` for `secrets: inherit`. */
  secrets: string[];
  /** `environment` name; null when templated, undefined when absent. */
  environment: string | null | undefined;
}

interface ParsedWorkflow {
  file: string;
  /** `name:`, else the file path (what GitHub shows). */
  name: string;
  /** Raw `on:` value. */
  on: unknown;
  triggers: string[];
  /** Secrets in the workflow-level `env:` — exposed to every job. */
  envSecrets: string[];
  /** Every secret reference in the whole workflow. */
  secrets: string[];
  jobs: ParsedJob[];
}

/** Secret references in a parsed value: `secrets.NAME` (upper-cased), `[]` for `secrets[…]`. */
function secretRefs(v: unknown): string[] {
  const text = JSON.stringify(v) ?? "";
  const out = [...text.matchAll(/\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)/gi)].map((m) =>
    m[1]!.toUpperCase(),
  );
  if (/\bsecrets\s*\[/i.test(text)) out.push("[]");
  return out;
}

/** An `if:` that also runs the job after a failed need. Any `if:` without a status function,
 *  `true` included, keeps GitHub's implicit `success()`. */
const RUNS_AFTER_FAILURE = new Set(["always()", "!cancelled()"]);

/** An `if:` value without its `${{ }}` wrapper and whitespace. */
function ifExpr(cond: unknown): string {
  return String(cond)
    .replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, "$1")
    .replace(/\s+/g, "");
}

/** An `if:` that is never false by itself. */
function isAlwaysRun(cond: unknown): boolean {
  const expr = ifExpr(cond);
  return expr === "true" || RUNS_AFTER_FAILURE.has(expr);
}

function asList(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

/** Whether job `id` can be skipped: its own `if:` may be false, or (without an `if:`) a job it
 *  needs can be skipped — a dependent of a skipped job is skipped too. */
function skippable(id: string, jobs: Record<string, unknown>, seen: Set<string>): boolean {
  if (seen.has(id)) return false;
  seen.add(id);
  const job = jobs[id];
  if (!job || typeof job !== "object") return false;
  const j = job as { if?: unknown; needs?: unknown };
  if (j.if !== undefined) return !isAlwaysRun(j.if);
  return asList(j.needs).some((n) => typeof n === "string" && skippable(n, jobs, seen));
}

/** Every job `id` needs, directly or transitively; ids the workflow doesn't define are left out. */
function transitiveNeeds(id: string, jobs: Record<string, unknown>): string[] {
  const seen = new Set<string>();
  const queue = [id];
  for (let cur = queue.pop(); cur !== undefined; cur = queue.pop()) {
    const job = jobs[cur] as { needs?: unknown } | null | undefined;
    for (const n of asList(job?.needs)) {
      if (typeof n !== "string" || seen.has(n) || !Object.hasOwn(jobs, n)) continue;
      seen.add(n);
      queue.push(n);
    }
  }
  return [...seen];
}

/** What the check names of a job without a predictable context start with: `name (cell)` for a
 *  matrix, `name / callee` for a reusable workflow, the literal part of a templated name. */
function checkPrefixes(id: string, name: unknown): string[] {
  const label = typeof name === "string" && name.trim() ? name : id;
  const template = label.indexOf("${{");
  return template >= 0 ? [label.slice(0, template)] : [`${label} (`, `${label} / `];
}

function environmentName(v: unknown): string | null | undefined {
  const name = v && typeof v === "object" ? (v as { name?: unknown }).name : v;
  if (typeof name !== "string" || !name.trim()) return undefined;
  return name.includes("${{") ? null : name;
}

function parseJob(id: string, job: unknown, jobs: Record<string, unknown>): ParsedJob {
  const j = (job && typeof job === "object" ? job : {}) as Record<string, unknown>;
  const secrets = secretRefs(j);
  if (j.secrets === "inherit") secrets.push("inherit");
  const context = jobContext(id, job);
  return {
    id,
    names: typeof j.name === "string" ? [id, j.name] : [id],
    context,
    skippable: skippable(id, jobs, new Set()),
    runsAfterFailure: RUNS_AFTER_FAILURE.has(ifExpr(j.if)),
    needs: transitiveNeeds(id, jobs),
    checkPrefixes: context === null ? checkPrefixes(id, j.name) : [],
    secrets,
    environment: environmentName(j.environment),
  };
}

export function triggerNames(on: unknown): string[] {
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.filter((e): e is string => typeof e === "string");
  return on && typeof on === "object" ? Object.keys(on) : [];
}

function parseWorkflow(w: WorkflowFile): ParsedWorkflow | null {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(w.text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object") return null;
  const d = doc as { name?: unknown; on?: unknown; env?: unknown; jobs?: unknown };
  const jobs = (d.jobs && typeof d.jobs === "object" ? d.jobs : {}) as Record<string, unknown>;
  const parsed = Object.entries(jobs).map(([id, job]) => parseJob(id, job, jobs));
  return {
    file: w.file,
    name: typeof d.name === "string" ? d.name : `.github/workflows/${w.file}`,
    on: d.on,
    triggers: triggerNames(d.on),
    envSecrets: secretRefs(d.env),
    secrets: [...secretRefs(doc), ...parsed.flatMap((j) => j.secrets)],
    jobs: parsed,
  };
}

/** Parse workflow files; unparseable ones are skipped. */
function parseWorkflows(files: WorkflowFile[]): ParsedWorkflow[] {
  return files.flatMap((f) => parseWorkflow(f) ?? []);
}

/** Contexts a skippable job reports in any of the workflows — also when another file has an
 *  always-running job of the same name, since the two can't be told apart by context. */
function skippableContexts(wfs: ParsedWorkflow[]): Set<string> {
  return new Set(wfs.flatMap((w) => w.jobs.flatMap((j) => (j.skippable && j.context) || [])));
}

/** Contexts of PR-workflow jobs that are skipped when a needed job fails, although nothing in
 *  `required` blocks the merge for that failure. */
function uncoveredContexts(wfs: ParsedWorkflow[], required: Set<string>): string[] {
  // Required names no predictable job reports: matrix cells, reusable callees, external checks.
  const known = new Set(wfs.flatMap((w) => w.jobs.flatMap((j) => j.context ?? [])));
  const others = [...required.difference(known)];
  // One matching name counts for the whole matrix or call: its full list isn't in the file.
  const covered = (j: ParsedJob) =>
    j.context === null
      ? others.some((c) => j.checkPrefixes.some((p) => c.startsWith(p)))
      : required.has(j.context);
  return wfs
    .filter((w) => w.triggers.some((t) => PR_EVENTS.has(t)))
    .flatMap((w) => {
      const uncovered = new Set(w.jobs.filter((j) => !covered(j)).map((j) => j.id));
      return w.jobs.flatMap((j) =>
        !j.runsAfterFailure && j.needs.some((n) => uncovered.has(n)) ? (j.context ?? []) : [],
      );
    });
}

/** Contexts that can pass without their job running, given the `required` ones: GitHub counts a
 *  skipped job as passed. The suggestion and `required_check_unconditional` share this rule. */
function unsafeContexts(wfs: ParsedWorkflow[], required: Set<string>): Set<string> {
  return skippableContexts(wfs).union(new Set(uncoveredContexts(wfs, required)));
}

/** A list check: ok with no offenders, else a hint naming them (sorted). */
function listCheck(id: ForgeCheckId, offenders: string[]): Check {
  const current = [...new Set(offenders)].sort();
  return { id, state: current.length ? "hint" : "ok", current, target: [] };
}

/** Plan-limited → hint `plan`; unreadable → unknown; else null (decide normally). */
function rulesGate(
  id: ForgeCheckId,
  s: RepoForgeSettings,
  value: unknown,
  target: boolean | string[],
): Check | null {
  if (s.planLimited) return { id, state: "hint", current: null, target, reason: "plan" };
  if (value === null) return { id, state: "unknown", current: null, target };
  return null;
}

function jobNameSet(wfs: ParsedWorkflow[]): Set<string> {
  return new Set(wfs.flatMap((w) => w.jobs.flatMap((j) => j.names)));
}

/** A required context named after a workflow never reports: checks are per job. */
function requiredCheckJobs(s: RepoForgeSettings, wfs: ParsedWorkflow[]): Check {
  const id = "required_check_jobs";
  const gate = rulesGate(id, s, s.requiredChecks, []);
  if (gate) return gate;
  const workflows = new Set(wfs.map((w) => w.name));
  const jobs = jobNameSet(wfs);
  return listCheck(
    id,
    s.requiredChecks!.filter((c) => workflows.has(c) && !jobs.has(c)),
  );
}

/** An unpinned required check passes on any commit status of that name. */
function requiredCheckApp(s: RepoForgeSettings, wfs: ParsedWorkflow[]): Check {
  const id = "required_check_app";
  const gate = rulesGate(id, s, s.requiredCheckSources, []);
  if (gate) return gate;
  const jobs = jobNameSet(wfs);
  const offenders = s.requiredCheckSources!.filter(
    (c) =>
      c.appId === null || c.appId === -1 || (c.appId !== ACTIONS_APP_ID && jobs.has(c.context)),
  );
  return listCheck(
    id,
    offenders.map((c) => c.context),
  );
}

/** A skipped required job reports success, so the check passes without running — by its own `if:`,
 *  or because a job it needs was skipped or failed without being required itself. */
function requiredCheckUnconditional(s: RepoForgeSettings, wfs: ParsedWorkflow[]): Check {
  const id = "required_check_unconditional";
  const gate = rulesGate(id, s, s.requiredChecks, []);
  if (gate) return gate;
  const unsafe = unsafeContexts(wfs, new Set(s.requiredChecks!));
  return listCheck(
    id,
    s.requiredChecks!.filter((c) => unsafe.has(c)),
  );
}

function bypassEmpty(s: RepoForgeSettings): Check {
  const id = "bypass_empty";
  return rulesGate(id, s, s.bypassActors, []) ?? listCheck(id, s.bypassActors!);
}

function dismissStaleReviews(s: RepoForgeSettings): Check {
  const id = "dismiss_stale_reviews";
  const gate = rulesGate(id, s, s.dismissStaleReviews, true);
  if (gate) return gate;
  const on = s.dismissStaleReviews!;
  return { id, state: on ? "ok" : "hint", current: on, target: true };
}

/** Deploys from the default branch only: protected branches, or custom policies naming just it. */
function restrictedToDefault(env: ForgeEnvironment, branch: string): boolean {
  const p = env.branchPolicy;
  if (p === "protected") return true;
  return (
    Array.isArray(p) && p.length > 0 && p.every((x) => x.type === "branch" && x.name === branch)
  );
}

/** PR-ish triggers run on non-default refs, where a default-branch environment would block. */
const NON_DEFAULT_REF_EVENTS = new Set(["pull_request", "merge_group"]);

/** Jobs of non-PR workflows that use a secret other than GITHUB_TOKEN (own or workflow env). */
function deployJobs(wfs: ParsedWorkflow[]): { w: ParsedWorkflow; j: ParsedJob }[] {
  return wfs
    .filter((w) => !w.triggers.some((t) => NON_DEFAULT_REF_EVENTS.has(t)))
    .flatMap((w) =>
      w.jobs
        .filter((j) => [...w.envSecrets, ...j.secrets].some((r) => r !== "GITHUB_TOKEN"))
        .map((j) => ({ w, j })),
    );
}

/** A repo-level secret is readable by any branch that edits the workflow; an environment limited
 *  to the default branch is not. */
function deployEnvironment(s: RepoForgeSettings, wfs: ParsedWorkflow[]): Check {
  const id = "deploy_environment";
  const offenders: string[] = [];
  let unresolved = false;
  for (const { w, j } of deployJobs(wfs)) {
    const label = `${w.file}: ${j.id}`;
    const env = j.environment;
    if (!env) offenders.push(label);
    else if (s.environments === null) unresolved = true;
    else {
      const e = s.environments.find((x) => x.name === env);
      if (!e || !restrictedToDefault(e, s.defaultBranch)) offenders.push(`${label} (${env})`);
    }
  }
  if (!offenders.length && unresolved) return { id, state: "unknown", current: null, target: [] };
  return listCheck(id, offenders);
}

/** Review-feedback mode makes agents answer comments, so a commenter can steer an agent toward
 *  these workflows. */
const RISKY_TRIGGERS = new Set(["issue_comment", "pull_request_target"]);

function riskyTriggers(wfs: ParsedWorkflow[]): Check {
  return listCheck(
    "risky_triggers",
    wfs.flatMap((w) =>
      w.secrets.length
        ? w.triggers.filter((t) => RISKY_TRIGGERS.has(t)).map((t) => `${w.file}: ${t}`)
        : [],
    ),
  );
}

/** Every Forge-settings check, in display order: `settings` first, then `hardening`. */
export function forgeChecks(
  s: RepoForgeSettings,
  o: { mergeMethod: MergeMethod; derivedChecks: string[]; workflows: WorkflowFile[] },
): ForgeCheck[] {
  const wfs = parseWorkflows(o.workflows);
  const settings: Check[] = [
    mergeMethodsCheck(s, o.mergeMethod),
    autoMergeCheck(s),
    adminCheck("delete_branch_on_merge", s.deleteBranchOnMerge, s.canAdminister),
    requiredChecksCheck(s, o.derivedChecks, wfs),
    labelCheck(s),
  ];
  const hardening: Check[] = [
    requiredCheckJobs(s, wfs),
    requiredCheckApp(s, wfs),
    requiredCheckUnconditional(s, wfs),
    bypassEmpty(s),
    dismissStaleReviews(s),
    deployEnvironment(s, wfs),
    riskyTriggers(wfs),
  ];
  return [
    ...settings.map((c): ForgeCheck => ({ ...c, group: "settings" })),
    ...hardening.map((c): ForgeCheck => ({ ...c, group: "hardening" })),
  ];
}
