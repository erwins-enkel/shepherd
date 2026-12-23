/**
 * #3221: which workflow files actually check a PR head. The no-CI gate (checks-gate.ts) used to
 * count every file under `.github/workflows`, so a repo whose only workflow runs on `schedule` /
 * `workflow_dispatch` read as "has CI" and its PRs' permanent `checks:"none"` waited forever.
 *
 * Biased toward "checks PRs": an unreadable or unparseable file, or a `push` filter we can't rule
 * out, counts — a false "has CI" only keeps waiting (the stale-checks fallback surfaces it),
 * while a false "no CI" would treat an unchecked PR as cleared.
 */
import { readdirSync, readFileSync } from "node:fs";
import type { WorkflowFile } from "./forge/types";
import { join } from "node:path";

/** Events whose runs report checks on the PR head. */
const PR_EVENTS = new Set(["pull_request", "pull_request_target", "merge_group"]);

/** A `push` trigger fires on a PR's head branch unless it is tag-only or its `branches` list is
 *  nothing but literal names (e.g. `[main]`), which a feature branch can't match. */
function pushChecksPrs(cfg: unknown): boolean {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return true;
  const c = cfg as Record<string, unknown>;
  const branchKeyed = "branches" in c || "branches-ignore" in c;
  if (!branchKeyed) return !("tags" in c || "tags-ignore" in c);
  if (!("branches" in c)) return true;
  const list = Array.isArray(c.branches) ? c.branches : [c.branches];
  return list.some((p) => typeof p !== "string" || /[*?[!+]/.test(p));
}

function eventChecksPrs(event: unknown, cfg?: unknown): boolean {
  if (typeof event !== "string") return false;
  if (PR_EVENTS.has(event)) return true;
  return event === "push" && pushChecksPrs(cfg);
}

/** Whether any event of a workflow file's `on:` (string / list / map) satisfies `pred`. True when
 *  the file is unparseable or has no usable `on:` — callers count such a file. */
function someEvent(yamlText: string, pred: (event: unknown, cfg?: unknown) => boolean): boolean {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(yamlText);
  } catch {
    return true;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return true;
  const d = doc as Record<string, unknown>;
  // YAML 1.1 parsers read a bare `on` key as boolean true.
  const on = "on" in d ? d.on : d.true;
  if (on === undefined || on === null) return true;
  if (typeof on === "string") return pred(on);
  if (Array.isArray(on)) return on.some((e) => pred(e));
  if (typeof on === "object") return Object.entries(on).some(([e, cfg]) => pred(e, cfg));
  return true;
}

/** Whether a workflow file's `on:` (string / list / map) runs on a PR head. */
export function workflowChecksPrs(yamlText: string): boolean {
  return someEvent(yamlText, eventChecksPrs);
}

/** Number of workflow files under `.github/workflows` that run on a PR head (same file filter
 *  as `countDefinedWorkflows`). Missing dir → 0; an unreadable file counts. */
export function countPrCiWorkflows(repoDir: string): number {
  const dir = join(repoDir, ".github", "workflows");
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name))
      .map((e) => e.name);
  } catch {
    return 0;
  }
  return names.filter((n) => {
    try {
      return workflowChecksPrs(readFileSync(join(dir, n), "utf8"));
    } catch {
      return true;
    }
  }).length;
}

/**
 * #4653: whether any workflow could run for ONE PR, given its changed files and branches. A CI
 * repo whose workflows are `paths`/`branches`-filtered never reports a check for a PR they skip,
 * and the merge train would hold it as `checks_absent` forever. Same bias as above, stronger:
 * anything we can't evaluate counts as "may run", because a false "won't run" lets an unchecked
 * PR merge.
 */

/** GitHub only diffs this many files for a path filter; past it, which files count is unknown. */
export const PATH_FILTER_FILE_LIMIT = 300;

/** The PR a workflow's filters are checked against. */
export interface PrRunContext {
  /** The PR's base branch (`pull_request` / `pull_request_target` `branches` filters). */
  baseBranch: string;
  /** The PR's head branch (`push` `branches` filters). */
  headBranch: string;
  /** The PR's changed file paths. */
  paths: string[];
}

/** One GitHub filter pattern as an anchored regex: `**` = any chars, `*` = any chars but `/`.
 *  null when the pattern uses syntax outside that subset (`? + [ ] { } \`). */
function filterRegex(pattern: string): RegExp | null {
  if (/[?+[\]{}\\]/.test(pattern)) return null;
  const lit = (part: string) =>
    part
      .split("*")
      .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) // full set; most are rejected above
      .join("[^/]*");
  const parts = pattern.split("**");
  let body = lit(parts[0]!);
  for (let i = 1; i < parts.length; i++) {
    const prev = parts[i - 1]!;
    const cur = parts[i]!;
    // `**/` at the start or after a `/` also matches zero directories (`**/README.md` ⊇ root).
    const dirs = cur.startsWith("/") && (prev === "" ? i === 1 : prev.endsWith("/"));
    body += dirs ? `(?:.*/)?${lit(cur.slice(1))}` : `.*${lit(cur)}`;
  }
  return new RegExp(`^${body}$`, "s");
}

/** Whether `value` matches a GitHub filter list (patterns in order, a leading `!` negates, the
 *  last match wins). null = unknown: a non-string or unsupported pattern, or no positive one. */
export function githubFilterMatch(patterns: unknown, value: string): boolean | null {
  const list = Array.isArray(patterns) ? patterns : [patterns];
  let matched = false;
  let positive = false;
  for (const p of list) {
    if (typeof p !== "string") return null;
    const negate = p.startsWith("!");
    const re = filterRegex(negate ? p.slice(1) : p);
    if (!re) return null;
    positive ||= !negate;
    if (re.test(value)) matched = !negate;
  }
  return positive ? matched : null;
}

/** Whether a `key` / `key-ignore` filter pair lets the event run for any of `values`. Unknown
 *  matches and setting both keys count as "runs". */
function filterAllows(c: Record<string, unknown>, key: string, values: string[]): boolean {
  const inc = c[key];
  const exc = c[`${key}-ignore`];
  if (inc !== undefined && exc !== undefined) return true;
  if (inc !== undefined) return values.some((v) => githubFilterMatch(inc, v) !== false);
  if (exc !== undefined) return values.some((v) => githubFilterMatch(exc, v) !== true);
  return true;
}

/** A `push` config that only names tags: it never fires for a branch push. */
function tagPushOnly(c: Record<string, unknown>): boolean {
  const branchKeyed = "branches" in c || "branches-ignore" in c;
  return !branchKeyed && ("tags" in c || "tags-ignore" in c);
}

/** Whether one `on:` event could run on this PR's head. `types` is ignored: it only narrows. */
function eventMayRunForPr(event: unknown, cfg: unknown, ctx: PrRunContext): boolean {
  if (typeof event !== "string") return true;
  const pr = event === "pull_request" || event === "pull_request_target";
  if (!pr && event !== "push") return PR_EVENTS.has(event); // merge_group: may run
  // No config = no filters; a non-map config is unknown. Both run.
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return true;
  const c = cfg as Record<string, unknown>;
  if (!pr && tagPushOnly(c)) return false;
  const ref = pr ? ctx.baseBranch : ctx.headBranch;
  return filterAllows(c, "branches", [ref]) && filterAllows(c, "paths", ctx.paths);
}

/** Whether a workflow file could run on this PR's head, judged by its `on:` filters. */
export function workflowMayRunForPr(yamlText: string, ctx: PrRunContext): boolean {
  return someEvent(yamlText, (e, cfg) => eventMayRunForPr(e, cfg, ctx));
}

/** Whether any workflow returned by `readWorkflows` (the PR head's `.github/workflows`, read
 *  from the forge) could run on this PR. Also true — without a read — when the paths are empty or
 *  past {@link PATH_FILTER_FILE_LIMIT}, or when the PR edits a workflow (its own CI is then what
 *  runs); and true when the head has no workflow file (the repo has PR CI, so that is
 *  unexplained) or an entry is not a readable regular file. A read failure propagates. */
export async function prCiMayRun(
  readWorkflows: () => Promise<WorkflowFile[]>,
  ctx: PrRunContext,
): Promise<boolean> {
  const { paths } = ctx;
  if (paths.length === 0 || paths.length >= PATH_FILTER_FILE_LIMIT) return true;
  if (paths.some((p) => p.startsWith(".github/workflows/"))) return true;
  const files = (await readWorkflows()).filter((f) => /\.ya?ml$/i.test(f.path));
  if (files.length === 0) return true;
  return files.some((f) => f.text === null || workflowMayRunForPr(f.text, ctx));
}
