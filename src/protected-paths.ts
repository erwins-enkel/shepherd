/**
 * Protected-path merge hold (#4587): which changed files of a PR are guardrails — CI workflows,
 * agent config, the stop-gate check, acceptance tests — that the merge train and the epic
 * landing-PR auto-land never merge without the operator. Pure; no I/O. The forge supplies the
 * changed paths; this module only decides which of them are protected.
 */
import type { RepoConfig } from "./store";
import { globToRegExp } from "./epic-migrations";

/** The list a repo gets until the operator edits it (plus the check command's script). */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  ".github/**",
  ".claude/**",
  "scripts/check.sh",
  "**/*accept*.test.*",
  "docs/acceptance/**",
  "scripts/eval-fingerprints.json",
];

/** #4587: the protected-path list's bounds. */
export const PROTECTED_PATHS_MAX = 100;
const PROTECTED_PATH_MAX_LEN = 200;

/** One protected-path glob, or why it's refused. Mirrored by the UI's `checkProtectedPath`. */
export function protectedPathError(p: string): string | null {
  if (p.length === 0 || p.length > PROTECTED_PATH_MAX_LEN)
    return `each protectedPaths entry must be 1–${PROTECTED_PATH_MAX_LEN} characters`;
  if (p.startsWith("/") || /[\0\n\r\\]/.test(p) || p.split("/").includes(".."))
    return "protectedPaths entries are repo-relative globs (no leading /, no .., no backslash)";
  return null;
}

/** At most this many paths a PR may list before detection counts as unknown (GitHub's REST cap
 *  for a PR's files): a longer list may be truncated, so the hold fails closed. */
export const CHANGED_PATHS_CAP = 3000;

/** The repo file the stop-gate `checkCommand` runs, when it names one: the first token that is a
 *  relative path (written `./x` or containing `/`), never absolute, `~`/`$`/`-`-led or climbing
 *  out with `..`. Syntactic only — a path that doesn't exist simply never matches. */
export function checkCommandScript(cmd: string | null | undefined): string | null {
  if (!cmd) return null;
  for (const raw of cmd.trim().split(/\s+/)) {
    const tok = raw.replace(/^["']+|["']+$/g, "");
    if (!tok || /^[-/~$]/.test(tok)) continue;
    const dotted = tok.startsWith("./");
    const rel = dotted ? tok.slice(2).replace(/^\/+/, "") : tok;
    if (!rel || (!dotted && !rel.includes("/"))) continue;
    if (rel.split("/").includes("..")) continue;
    return rel;
  }
  return null;
}

/** The default list for a repo: {@link DEFAULT_PROTECTED_PATHS} plus the check command's script. */
export function defaultProtectedPaths(checkCommand: string | null | undefined): string[] {
  const script = checkCommandScript(checkCommand);
  const out = [...DEFAULT_PROTECTED_PATHS];
  if (script && !out.includes(script)) out.push(script);
  return out;
}

/** The patterns in force: the operator's list, or the default when none is stored (null). */
export function effectiveProtectedPaths(
  cfg: Pick<RepoConfig, "protectedPaths" | "checkCommand">,
): string[] {
  return cfg.protectedPaths ?? defaultProtectedPaths(cfg.checkCommand);
}

/** The subset of `paths` matching any glob (`**` and `*` only; a wildcard-free entry is an exact
 *  path), deduped, order-preserving. */
export function matchProtectedPaths(paths: readonly string[], globs: readonly string[]): string[] {
  const res = globs.map(globToRegExp);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (seen.has(p) || !res.some((re) => re.test(p))) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/** What a PR's changed paths say about the hold: the matched files, or null when the list is
 *  unknown (unreadable or possibly truncated) — the caller holds either way. */
export function protectedMatches(
  paths: readonly string[] | null,
  globs: readonly string[],
): string[] | null {
  if (paths === null || paths.length >= CHANGED_PATHS_CAP) return null;
  return matchProtectedPaths(paths, globs);
}
