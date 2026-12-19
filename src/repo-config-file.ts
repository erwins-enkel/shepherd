import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { execGitGroup, execGitSync } from "./safe-git";
import type { RepoConfig } from "./store";
import { normalizeRepoDefaultModelSetting } from "./default-model";
import { normalizeRepoDefaultEffortSetting } from "./default-effort";
import {
  parseReviewFeedbackBots,
  parseReviewFeedbackMode,
  REVIEW_FEEDBACK_PRESET_BOTS,
} from "./review-feedback-core";

/** Only these settings may travel with a repository. All other settings stay local. */
export const REPO_RULE_FIELDS = [
  "leitrechner",
  "criticEnabled",
  "criticAllPrs",
  "criticSmellLensEnabled",
  "claudeReviewSkipsCritic",
  "autoAddressEnabled",
  "autopilotEnabled",
  "planGateEnabled",
  "autoDrainEnabled",
  "autoMergeEnabled",
  "buildQueueEnabled",
  "draftMode",
  "signoffAuthority",
  "manualStepsIssueEnabled",
  "preWarmEpicLandingCi",
  "epicStacksEnabled",
  "labelDrainAlongsideEpics",
  "claudeShipStewardDefer",
  "autoLabel",
  "defaultModel",
  "defaultEffort",
  "reviewFeedbackMode",
  "reviewFeedbackBots",
  "reviewFeedbackResolve",
] as const satisfies readonly (keyof RepoConfig)[];
export type RepoRuleKey = (typeof REPO_RULE_FIELDS)[number];
export type RepoRules = Pick<RepoConfig, RepoRuleKey>;
export type RepoConfigFile = {
  rules: Partial<RepoRules>;
  commit: string;
  leitrechner?: string | null;
};

export function isLeitrechner(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
  );
}
/** Defaults are shared by the DB fallback, partial-file reads and invariant validation. */
export const REPO_RULE_DEFAULTS: Readonly<RepoRules> = Object.freeze({
  leitrechner: null,
  criticEnabled: true,
  criticAllPrs: false,
  criticSmellLensEnabled: false,
  claudeReviewSkipsCritic: false,
  autoAddressEnabled: false,
  autopilotEnabled: false,
  planGateEnabled: false,
  autoDrainEnabled: false,
  autoMergeEnabled: false,
  buildQueueEnabled: false,
  draftMode: false,
  signoffAuthority: "human",
  manualStepsIssueEnabled: false,
  preWarmEpicLandingCi: false,
  epicStacksEnabled: false,
  labelDrainAlongsideEpics: false,
  claudeShipStewardDefer: false,
  autoLabel: "shepherd:auto",
  defaultModel: "inherit",
  defaultEffort: "inherit",
  reviewFeedbackMode: "autopilot",
  reviewFeedbackBots: Object.freeze([...REVIEW_FEEDBACK_PRESET_BOTS]) as string[],
  reviewFeedbackResolve: false,
});

/** Rule equality: `reviewFeedbackBots` is an array, so compare element-wise (ordered). */
export function sameRuleValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => v === b[i]);
  return a === b;
}

/** Same cross-field rules for committed files and explicit settings edits. */
export function repoRuleValidationError(config: RepoRules): string | null {
  if (config.draftMode && config.autoMergeEnabled)
    return "draftMode and autoMergeEnabled are mutually exclusive";
  // A critic-reliant signoff with critic disabled would leave drafts stuck forever.
  if (config.draftMode && !config.criticEnabled && config.signoffAuthority !== "human")
    return `signoffAuthority "${config.signoffAuthority}" requires criticEnabled — it would never sign off (use "human")`;
  // #4147: the same wedge — Claude Code Review replaces the critic on its heads, so a critic-only
  // sign-off never arrives there.
  if (codeReviewWedgesSignoff(config))
    return `signoffAuthority "critic" conflicts with claudeReviewSkipsCritic — the critic is skipped where Claude Code Review runs, so it would never sign off (use "human" or "either")`;
  return null;
}

function codeReviewWedgesSignoff(config: RepoRules): boolean {
  return (
    config.draftMode &&
    config.criticEnabled &&
    !!config.claudeReviewSkipsCritic &&
    config.signoffAuthority === "critic"
  );
}

const CONFIG_PATH = ".shepherd/config.json";
const TTL_MS = 60_000;
const ruleKeys = new Set<string>(REPO_RULE_FIELDS);
export const isRepoRuleKey = (key: string): key is RepoRuleKey => ruleKeys.has(key);

export function repoRulesFromConfig(config: RepoConfig): RepoRules {
  return Object.fromEntries(REPO_RULE_FIELDS.map((key) => [key, config[key]])) as RepoRules;
}

const INVALID = Symbol("invalid");
const orInvalid = <T>(parsed: T | { error: string }) =>
  typeof parsed === "object" && parsed !== null && "error" in parsed ? INVALID : parsed;
/** One committed rule value, normalized (bot logins), or INVALID. */
function parseRuleValue(key: RepoRuleKey, v: unknown): unknown {
  switch (key) {
    case "leitrechner":
      return isLeitrechner(v) ? v : INVALID;
    case "signoffAuthority":
      return v === "human" || v === "critic" || v === "either" ? v : INVALID;
    case "autoLabel":
      return typeof v === "string" && v.trim().length > 0 ? v : INVALID;
    case "defaultModel":
      return normalizeRepoDefaultModelSetting(v) !== null ? v : INVALID;
    case "defaultEffort":
      return normalizeRepoDefaultEffortSetting(v) !== null ? v : INVALID;
    case "reviewFeedbackMode":
      return orInvalid(parseReviewFeedbackMode(v));
    case "reviewFeedbackBots":
      return orInvalid(parseReviewFeedbackBots(v));
    default:
      return typeof v === "boolean" ? v : INVALID;
  }
}

/** Invalid known values invalidate the file; unknown (including machine) fields never apply. */
export function parseRepoRules(raw: string): Partial<RepoRules> | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if ("leitrechner" in value && !isLeitrechner((value as Record<string, unknown>).leitrechner))
      return null;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (!isRepoRuleKey(key)) continue;
      const parsed = parseRuleValue(key, v);
      if (parsed === INVALID) return null;
      out[key] = parsed;
    }
    const rules = out as Partial<RepoRules>;
    return repoRuleValidationError({ ...REPO_RULE_DEFAULTS, ...rules }) ? null : rules;
  } catch {
    return null;
  }
}

const git = (dir: string, args: string[]): string =>
  execGitSync(["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

type GitContext = { key: string; branch: string };
const contexts = new Map<string, { value: GitContext | null; at: number }>();
const files = new Map<string, { value: RepoConfigFile | null; at: number }>();
/** Shallow reads of a remote tip the main repo lacks, per (Git storage, default branch).
 *  `tracking` is the tracking ref when it was read, `tip` the remote commit that was read. */
const shallowReads = new Map<
  string,
  { tracking: string; tip: string; value: RepoConfigFile | null }
>();
const shallowKey = (context: GitContext) => `${context.key}\0${context.branch}`;

/** The default branch's tracking ref, or "" when it does not exist. */
function trackingRefSync(dir: string, branch: string): string {
  try {
    return git(dir, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`]);
  } catch {
    return ""; // best-effort: absent ref — same "" as the fetch's captured value
  }
}

/** Local, network-free origin/default lookup. Negative results expire too. */
export function repoConfigGitContext(dir: string): GitContext | null {
  const hit = contexts.get(dir);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value: GitContext | null = null;
  try {
    git(dir, ["remote", "get-url", "origin"]);
    let branch = "main";
    try {
      branch = git(dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(
        /^origin\//,
        "",
      );
    } catch {
      /* best-effort: unset symref — same fallback as repo roles */
    }
    value = { key: git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), branch };
  } catch {
    /* best-effort: local-only repository or non-git path → no context */
  }
  contexts.set(dir, { value, at: Date.now() });
  return value;
}

export function invalidateRepoConfigFile(dir: string): void {
  contexts.delete(dir);
  files.delete(dir);
}

export function readRepoConfigAtCommit(dir: string, commit: string): RepoConfigFile | null {
  try {
    const raw = git(dir, ["show", `${commit}:${CONFIG_PATH}`]);
    const rules = parseRepoRules(raw);
    const leitrechner = (JSON.parse(raw) as Record<string, unknown>).leitrechner;
    return rules === null
      ? null
      : {
          rules,
          commit,
          ...(leitrechner === undefined ? {} : { leitrechner: leitrechner as string | null }),
        };
  } catch {
    return null;
  }
}

/** The last repo file read for `dir`, stale or not, without touching Git; `undefined` when it was
 *  never read (or was invalidated). For callers on the server loop that only need a hint (#4586). */
export function peekRepoConfigFile(dir: string): RepoConfigFile | null | undefined {
  return files.get(dir)?.value;
}

/** Pin the selected ref first: a missing/bad remote file must not resurrect a stale local file. */
export function readRepoConfigFile(dir: string): RepoConfigFile | null {
  const hit = files.get(dir);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const context = repoConfigGitContext(dir);
  let value: RepoConfigFile | null = null;
  // A shallow read stays authoritative until the tracking ref moves away from where it was.
  const shallow = context ? shallowReads.get(shallowKey(context)) : undefined;
  if (context && shallow && shallow.tracking === trackingRefSync(dir, context.branch))
    value = shallow.value;
  else if (context) {
    if (shallow) shallowReads.delete(shallowKey(context));
    for (const ref of [`refs/remotes/origin/${context.branch}`, `refs/heads/${context.branch}`]) {
      let commit: string;
      try {
        commit = git(dir, ["rev-parse", "--verify", `${ref}^{commit}`]);
      } catch {
        continue;
      }
      value = readRepoConfigAtCommit(dir, commit);
      break;
    }
  }
  files.set(dir, { value, at: Date.now() });
  return value;
}

export function effectiveRepoConfig(
  local: RepoConfig,
  defaults: RepoConfig,
  file: RepoConfigFile | null,
): RepoConfig {
  return file ? { ...local, ...repoRulesFromConfig(defaults), ...file.rules } : local;
}

// Serializes every config patch sharing Git storage, including requests from linked worktrees.
const writes = new Map<string, Promise<unknown>>();
export async function withRepoConfigLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const key = repoConfigGitContext(dir)?.key ?? dir;
  const previous = writes.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(work); // best-effort: previous writer's caller owns its error; only serialize
  writes.set(key, current);
  try {
    return await current;
  } finally {
    if (writes.get(key) === current) writes.delete(key);
  }
}

export async function repoConfigGit(
  dir: string,
  args: string[],
  env: Record<string, string> = {},
  timeout = 10_000,
): Promise<string> {
  const { stdout } = await execGitGroup(["-C", dir, ...args], {
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...env },
  });
  return stdout.trim();
}

/** Build one commit on a freshly fetched tip, without the checkout's index or working tree.
 * Call under withRepoConfigLock; the callback merges/validates against this exact parent. */
export async function writeRepoConfigFile(
  dir: string,
  update: (file: RepoConfigFile | null) => RepoRules & { leitrechner?: string | null },
): Promise<RepoConfigFile> {
  const { tip: base, file } = await fetchRepoConfigBase(dir);
  const value = await buildRepoConfigCommit(dir, base, update(file));
  await pushRepoConfigDefault(dir, value, base);
  return value;
}

export async function buildRepoConfigCommit(
  dir: string,
  base: string,
  updated: RepoRules & { leitrechner?: string | null },
): Promise<RepoConfigFile> {
  const previous = readRepoConfigAtCommit(dir, base);
  const leitrechner =
    updated.leitrechner !== undefined ? updated.leitrechner : previous?.leitrechner;
  const rules = repoRulesFromConfig(updated as RepoConfig);
  const contentRules = { ...rules, ...(leitrechner === undefined ? {} : { leitrechner }) };
  const temp = mkdtempSync(join(tmpdir(), "shepherd-config-"));
  let commit: string;
  try {
    const content = join(temp, "config.json");
    writeFileSync(content, `${JSON.stringify(contentRules, null, 2)}\n`);
    const env = { GIT_INDEX_FILE: join(temp, "index") };
    const blob = await repoConfigGit(dir, ["hash-object", "-w", "--no-filters", content]);
    await repoConfigGit(dir, ["read-tree", base], env);
    await repoConfigGit(
      dir,
      ["update-index", "--add", "--cacheinfo", `100644,${blob},${CONFIG_PATH}`],
      env,
    );
    const tree = await repoConfigGit(dir, ["write-tree"], env);
    commit = await repoConfigGit(dir, [
      "commit-tree",
      tree,
      "-p",
      base,
      "-m",
      "chore(shepherd): set repo rules",
    ]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return { rules, commit, ...(leitrechner === undefined ? {} : { leitrechner }) };
}

export async function pushRepoConfigDefault(
  dir: string,
  value: RepoConfigFile,
  base: string,
): Promise<void> {
  const context = repoConfigGitContext(dir)!;
  const ref = `refs/remotes/origin/${context.branch}`;
  const { commit } = value;
  // Server-built config-only commit; the checkout's hooks have nothing to check.
  await repoConfigGit(
    dir,
    ["push", "--no-verify", "origin", `${commit}:refs/heads/${context.branch}`],
    {},
    30_000,
  );
  // Push normally updates this ref. With narrow refspecs, update only if still at our parent;
  // a concurrent fetch of a newer tip must never be rolled back by this bookkeeping.
  try {
    await repoConfigGit(dir, ["update-ref", ref, commit, base]);
  } catch {
    /* best-effort: already updated by push, or advanced by another fetch */
  }
  for (const [path, hit] of contexts) {
    if (hit.value?.key === context.key) files.delete(path);
  }
  files.set(dir, { value, at: Date.now() });
}

/** `background`: a periodic caller that must respect the backoff. `timeoutMs`: the first
 *  attempt's time limit; later attempts after timeouts scale it (tests pass a short one). */
export type RepoConfigFetchOptions = { background?: boolean; timeoutMs?: number };

/** Fetch only the default ref; never modifies the checkout or index. */
export async function refreshRepoConfigFile(
  dir: string,
  opts: RepoConfigFetchOptions = {},
): Promise<RepoConfigFile | null> {
  return withRepoConfigLock(dir, () => fetchRepoConfigDefault(dir, opts));
}

/** Caller holds the config lock. Reads the rules at the remote default tip without downloading
 *  history the repo lacks: a missing tip is read shallowly outside the repo (#4303). */
export async function fetchRepoConfigDefault(
  dir: string,
  opts: RepoConfigFetchOptions = {},
): Promise<RepoConfigFile | null> {
  const context = repoConfigGitContext(dir);
  if (!context) return null;
  const remoteRef = `refs/heads/${context.branch}`;
  await trackedFetch(dir, context.key, remoteRef, "read", opts, (timeout) =>
    syncDefaultForRead(dir, context, timeout),
  );
  forgetCachedFiles(dir, context.key);
  return readRepoConfigFile(dir);
}

/** Caller holds the config lock. The default tip with full history in the repo — for building
 *  commits on it or comparing against it. The tracking ref equals `tip` on return. */
export async function fetchRepoConfigBase(
  dir: string,
  opts: RepoConfigFetchOptions = {},
): Promise<{ tip: string; file: RepoConfigFile | null }> {
  const context = repoConfigGitContext(dir);
  if (!context) throw new Error("repository has no origin");
  const remoteRef = `refs/heads/${context.branch}`;
  const tip = await fetchRepoConfigRef(
    dir,
    remoteRef,
    `refs/remotes/origin/${context.branch}`,
    opts,
  );
  if (!tip) throw new Error(`origin has no ${remoteRef}`);
  forgetCachedFiles(dir, context.key);
  return { tip, file: readRepoConfigAtCommit(dir, tip) };
}

/** Caller holds the config lock. Brings `remoteRef`'s tip with full history into the repo and
 *  points `localRef` at it; partial downloads never reach the shared object store. Returns the
 *  tip, or null when origin has no such ref. */
export async function fetchRepoConfigRef(
  dir: string,
  remoteRef: string,
  localRef: string,
  opts: RepoConfigFetchOptions = {},
): Promise<string | null> {
  const context = repoConfigGitContext(dir);
  if (!context) throw new Error("repository has no origin");
  return trackedFetch(dir, context.key, remoteRef, "full", opts, async (timeout) => {
    for (let pass = 0; pass < 2; pass++) {
      const expected = await refValue(dir, localRef);
      const tip = await remoteTip(dir, remoteRef);
      if (!tip) return null;
      if (tip !== expected && !(await hasCommit(dir, tip)))
        await fetchQuarantined(dir, context.key, remoteRef, tip, timeout);
      if (await casRef(dir, localRef, tip, expected)) return tip;
    }
    throw new Error(`${localRef} moved concurrently`);
  });
}

function forgetCachedFiles(dir: string, key: string): void {
  for (const [path, hit] of contexts) {
    if (hit.value?.key === key) files.delete(path);
  }
  files.delete(dir);
}

// ── Failure tracking (#4303) ──────────────────────────────────────────────────────────────
// Per (Git storage, remote ref, mode): a shallow read succeeding must not reset the full fetch a
// proposal needs, and one ref's success must not hide another's failures.

type FetchMode = "read" | "full";
/** `attempting`: a retry of this streak is running right now. */
type FetchState = { failures: number; timeouts: number; retryAt: number; attempting?: boolean };
const fetchStates = new Map<string, FetchState>();
/** Attempt time limit = first limit × factor[consecutive timeouts]: 20 s → 60 s → 180 s → 600 s. */
const FETCH_TIMEOUT_MS = 20_000;
const TIMEOUT_FACTORS = [1, 3, 9, 30] as const;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 30 * 60_000;
/** Consecutive failures from which the operator sees a notice. */
const NOTICE_FAILURES = 3;
/** How long past `retryAt` a streak still shows without a retry starting: longer than the
 *  background callers' cadence (drain 30 s, proposal poller 60 s). A streak only an operator
 *  action retries (a failed save) would otherwise promise a "next attempt" that never comes. */
const NOTICE_GRACE_MS = 2 * 60_000;

export class RepoConfigFetchBackoffError extends Error {
  constructor(readonly retryAt: number) {
    super(`repository rules fetch is backing off until ${new Date(retryAt).toISOString()}`);
    this.name = "RepoConfigFetchBackoffError";
  }
}

/** The repo's worst fetch failure streak, once it is long enough to show the operator — and only
 *  while it is being retried or due for a retry. */
export function repoConfigFetchFailure(dir: string): { failures: number; retryAt: number } | null {
  const key = repoConfigGitContext(dir)?.key;
  if (!key) return null;
  let worst: FetchState | null = null;
  for (const [stateKey, state] of fetchStates) {
    const current = state.attempting || Date.now() <= state.retryAt + NOTICE_GRACE_MS;
    if (stateKey.startsWith(`${key}\0`) && current && state.failures > (worst?.failures ?? 0))
      worst = state;
  }
  return worst && worst.failures >= NOTICE_FAILURES
    ? { failures: worst.failures, retryAt: worst.retryAt }
    : null;
}

/** Gate (background callers only), escalate the time limit, record the outcome. */
async function trackedFetch<T>(
  dir: string,
  storage: string,
  remoteRef: string,
  mode: FetchMode,
  opts: RepoConfigFetchOptions,
  work: (timeout: number) => Promise<T>,
): Promise<T> {
  const key = `${storage}\0${remoteRef}\0${mode}`;
  const previous = fetchStates.get(key);
  if (opts.background && previous && Date.now() < previous.retryAt)
    throw new RepoConfigFetchBackoffError(previous.retryAt);
  const factor = TIMEOUT_FACTORS[Math.min(previous?.timeouts ?? 0, TIMEOUT_FACTORS.length - 1)]!;
  const timeout = (opts.timeoutMs ?? FETCH_TIMEOUT_MS) * factor;
  if (previous) previous.attempting = true;
  try {
    const result = await work(timeout);
    fetchStates.delete(key);
    return result;
  } catch (err) {
    const timedOut = (err as { killed?: unknown }).killed === true;
    const failures = (previous?.failures ?? 0) + 1;
    const backoff = Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_CAP_MS);
    const state = {
      failures,
      timeouts: (previous?.timeouts ?? 0) + (timedOut ? 1 : 0),
      retryAt: Date.now() + backoff,
    };
    fetchStates.set(key, state);
    // Never log git's output or the remote URL: either can carry credentials.
    console.warn(
      `[repo-config] ${mode} fetch of ${remoteRef} failed for ${dir} ` +
        `(${timedOut ? `timed out after ${timeout / 1000}s` : "git error"}); ` +
        `${failures} in a row, next background attempt after ${new Date(state.retryAt).toISOString()}`,
    );
    throw err;
  }
}

// ── Fetch steps ───────────────────────────────────────────────────────────────────────────

const LS_REMOTE_TIMEOUT_MS = 20_000;
/** No auto-gc or commit-graph writes against a quarantine, no tags or submodules (their refs
 *  would point at objects outside the shared store), no FETCH_HEAD and no opportunistic
 *  remote-tracking update (`--refmap=`). */
const ISOLATED_CONFIG = [
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "fetch.writeCommitGraph=false",
];
const ISOLATED_FLAGS = [
  "--no-tags",
  "--no-recurse-submodules",
  "--no-write-fetch-head",
  "--refmap=",
];
const QUARANTINE_PREFIX = "shepherd-fetch-";
const QUARANTINE_STALE_MS = 60 * 60_000;

/** A ref's value, or "" when it does not exist. */
async function refValue(dir: string, ref: string): Promise<string> {
  try {
    return await repoConfigGit(dir, ["rev-parse", "--verify", "-q", ref]);
  } catch {
    return ""; // best-effort: absent ref — "" is also update-ref's "must not exist" old value
  }
}

async function remoteTip(dir: string, remoteRef: string): Promise<string | null> {
  const out = await repoConfigGit(
    dir,
    ["ls-remote", "origin", remoteRef],
    {},
    LS_REMOTE_TIMEOUT_MS,
  );
  for (const line of out.split("\n")) {
    const [sha, name] = line.split("\t");
    if (name === remoteRef && sha) return sha;
  }
  return null;
}

async function hasCommit(dir: string, sha: string): Promise<boolean> {
  try {
    await repoConfigGit(dir, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false; // best-effort: missing object — the caller fetches it
  }
}

/** Compare-and-swap `ref` from `expected` ("" = must not exist) to `tip`. True when the ref now
 *  equals `tip`; false on a confirmed conflict (it moved elsewhere); throws on a write failure. */
async function casRef(dir: string, ref: string, tip: string, expected: string): Promise<boolean> {
  if (tip === expected) return (await refValue(dir, ref)) === expected;
  try {
    await repoConfigGit(dir, ["update-ref", ref, tip, expected]);
    return true;
  } catch (err) {
    const observed = await refValue(dir, ref);
    if (observed === tip) return true;
    if (observed === expected) throw err; // nothing moved it: the write itself failed
    return false;
  }
}

/** Full fetch into a private object directory; only complete packs reach the shared store. */
async function fetchQuarantined(
  dir: string,
  storage: string,
  remoteRef: string,
  tip: string,
  timeout: number,
): Promise<void> {
  const objects = join(storage, "objects");
  sweepStaleQuarantines(objects);
  const quarantine = mkdtempSync(join(objects, QUARANTINE_PREFIX));
  try {
    mkdirSync(join(quarantine, "info"));
    writeFileSync(join(quarantine, "info", "alternates"), `${objects}\n`);
    const env = { GIT_OBJECT_DIRECTORY: quarantine };
    await repoConfigGit(
      dir,
      [
        ...ISOLATED_CONFIG,
        "-c",
        "fetch.unpackLimit=1",
        "-c",
        "transfer.unpackLimit=1",
        "fetch",
        ...ISOLATED_FLAGS,
        "origin",
        remoteRef,
      ],
      env,
      timeout,
    );
    await repoConfigGit(dir, ["cat-file", "-e", `${tip}^{commit}`], env);
    migratePacks(join(quarantine, "pack"), join(objects, "pack"));
  } finally {
    rmSync(quarantine, { recursive: true, force: true });
  }
}

/** Packs first, indexes last: a reader never sees an index without its pack. */
function migratePacks(from: string, to: string): void {
  if (!existsSync(from)) return;
  const rank = (name: string) => (name.endsWith(".pack") ? 0 : name.endsWith(".idx") ? 2 : 1);
  const names = readdirSync(from)
    .filter((name) => name.startsWith("pack-") && !name.endsWith(".keep"))
    .sort((a, b) => rank(a) - rank(b));
  for (const name of names) {
    if (!existsSync(join(to, name))) renameSync(join(from, name), join(to, name));
  }
}

/** Quarantines a crashed server left behind; older than any attempt's time limit. */
function sweepStaleQuarantines(objects: string): void {
  for (const name of readdirSync(objects)) {
    if (!name.startsWith(QUARANTINE_PREFIX)) continue;
    const path = join(objects, name);
    try {
      if (Date.now() - statSync(path).mtimeMs > QUARANTINE_STALE_MS)
        rmSync(path, { recursive: true, force: true });
    } catch {
      // best-effort: another sweep removed it first
    }
  }
}

/** Read mode: tracking ref or local tip when possible; else the previous shallow read of the
 *  same tip; else a new shallow read. */
async function syncDefaultForRead(dir: string, context: GitContext, timeout: number) {
  const remoteRef = `refs/heads/${context.branch}`;
  const localRef = `refs/remotes/origin/${context.branch}`;
  const key = shallowKey(context);
  for (let pass = 0; pass < 2; pass++) {
    const expected = await refValue(dir, localRef);
    const tip = await remoteTip(dir, remoteRef);
    if (!tip) throw new Error(`origin has no ${remoteRef}`);
    if (tip === expected || (await hasCommit(dir, tip))) {
      if (!(await casRef(dir, localRef, tip, expected))) continue;
      shallowReads.delete(key);
      return;
    }
    const previous = shallowReads.get(key);
    if (previous?.tracking === expected && previous.tip === tip) return;
    shallowReads.set(key, { tracking: expected, ...(await shallowRead(dir, context, timeout)) });
    return;
  }
  throw new Error(`${localRef} moved concurrently`);
}

/** Depth-1 fetch into a throwaway bare repo that borrows the repo's objects and config: the
 *  repo itself never becomes shallow and gains no objects. */
async function shallowRead(
  dir: string,
  context: GitContext,
  timeout: number,
): Promise<{ tip: string; value: RepoConfigFile | null }> {
  const url = await originFetchUrl(dir);
  const format = await repoConfigGit(dir, ["rev-parse", "--show-object-format"]);
  const temp = mkdtempSync(join(tmpdir(), "shepherd-config-read-"));
  try {
    await repoConfigGit(temp, ["init", "--bare", "-q", `--object-format=${format}`]);
    writeFileSync(join(temp, "objects", "info", "alternates"), `${join(context.key, "objects")}\n`);
    // The repo's config first, so the throwaway repo's own core/extension settings win.
    const config = join(temp, "config");
    const quoted = join(context.key, "config").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    writeFileSync(config, `[include]\n\tpath = "${quoted}"\n${readFileSync(config, "utf8")}`);
    await repoConfigGit(
      temp,
      [
        ...ISOLATED_CONFIG,
        "fetch",
        ...ISOLATED_FLAGS,
        "--depth",
        "1",
        // The URL comes from the shared (agent-writable) config: never let it parse as an option.
        "--",
        url,
        `+refs/heads/${context.branch}:refs/shepherd/read`,
      ],
      {},
      timeout,
    );
    const tip = await repoConfigGit(temp, ["rev-parse", "--verify", "refs/shepherd/read^{commit}"]);
    return { tip, value: readRepoConfigAtCommit(temp, tip) };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** origin's fetch URL as the repo resolves it: a relative local path is relative to the
 *  checkout, not to the throwaway repo. */
async function originFetchUrl(dir: string): Promise<string> {
  const url = (await repoConfigGit(dir, ["config", "--get-all", "remote.origin.url"])).split(
    "\n",
  )[0]!;
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  const remote =
    /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || (colon > 0 && (slash < 0 || colon < slash));
  if (remote || isAbsolute(url)) return url;
  return resolve(await repoConfigGit(dir, ["rev-parse", "--show-toplevel"]), url);
}

/** Refresh at most four repositories at once, isolating each failure from the others. */
export async function refreshRepoConfigsAtStartup(
  dirs: readonly string[],
  failed: (dir: string) => void,
  refresh: (dir: string) => Promise<unknown> = refreshRepoConfigFile,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < dirs.length) {
      const dir = dirs[next++]!;
      try {
        await refresh(dir);
      } catch {
        failed(dir);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, dirs.length) }, worker));
}
