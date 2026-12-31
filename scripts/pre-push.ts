#!/usr/bin/env bun
/**
 * Local pre-push checks in bounded concurrent lanes (#1030, #3557).
 *
 * Lint, type/build and consistency checks run here; agents run affected test files
 * explicitly. Full root/UI/extension suites, browser installation and the full
 * CLI gate belong to `.github/workflows/ci.yml`, not this hook.
 *
 * Shared checks should stay aligned with CI, with deliberate local differences:
 * • prettier/eslint use the push delta vs origin/main; CI checks the whole repo.
 * • fallow@3.59.1 stays pinned like CI (checked by check-fallow-pin.mjs).
 * • docs-only deltas skip type/build lanes; CI's static job still type-checks.
 * • local Bun below package.json engines.bun aborts the push (#2916).
 *
 * `.husky/pre-push` scrubs git's local-env-vars before executing this script.
 *
 * `--check [--all]` is `scripts/check.sh` (#4582): the same lanes, scoped per package, quiet,
 * offline (no fallow, no `git fetch`; only the first workflow lint downloads arbitre). See
 * `checkMain` and docs/development.md.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { join } from "node:path";
import { checkCurrentBun } from "./check-bun-version";
import { changedPaths, classify, isDocs, isGlobal } from "./ci-changes.mjs";

// ── Pure helpers (unit-tested in test/pre-push.test.ts) ──────────────────────

/** Extensions eslint is configured to lint (incl. `.svelte` and `.svelte.ts`). */
export const ESLINT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".svelte"];

/** Root eslint (`bun run lint`) lints these roots; extension/src is the extension config's. */
const ROOT_ESLINT_ROOTS = ["src/", "test/", "ui/src/", "ci/onboarding-harness/", "deploy/"];
const ROOT_ESLINT_IGNORES = ["ui/.svelte-kit/", "ui/build/", "ui/dist/", "ui/src/lib/paraglide/"];
const EXT_ESLINT_ROOT = "extension/src/";
const EXT_ESLINT_IGNORES = ["extension/src/lib/paraglide/"];

export function isEslintFile(path: string): boolean {
  return ESLINT_EXTENSIONS.some((e) => path.endsWith(e));
}

/**
 * Route changed files to the correct eslint invocation. `ui/` has no own lint
 * script — `ui/src` is linted by the ROOT eslint; `extension/src` by the
 * EXTENSION eslint (run with cwd=extension, so paths are returned relative to it).
 */
export function routeEslintFiles(changed: string[]): { root: string[]; ext: string[] } {
  const root: string[] = [];
  const ext: string[] = [];
  for (const f of changed) {
    if (!isEslintFile(f)) continue;
    if (f.startsWith(EXT_ESLINT_ROOT)) {
      if (!EXT_ESLINT_IGNORES.some((i) => f.startsWith(i))) ext.push(f.slice("extension/".length));
      continue;
    }
    if (
      ROOT_ESLINT_ROOTS.some((r) => f.startsWith(r)) &&
      !ROOT_ESLINT_IGNORES.some((i) => f.startsWith(i))
    ) {
      root.push(f);
    }
  }
  return { root, ext };
}

/**
 * Guard against argv flag smuggling: a file whose name begins with `-` (e.g.
 * `--config`, `-rf`) would be parsed as an OPTION rather than a path if spread
 * into a linter's argv. We never lint such a path, so drop it at the source.
 */
export function isSafePath(f: string): boolean {
  return !f.startsWith("-");
}

/**
 * Assemble a tool argv with a `--` option terminator before a spread file list,
 * so a dash-leading filename can't smuggle a flag into prettier/eslint. Verified
 * empirically that bunx forwards the first `--` and both binaries honor a bare
 * `--` (prettier v3, eslint v10). See `changedFiles`/`isSafePath` for the
 * upstream defense-in-depth layer.
 */
export function withFileArgs(flags: string[], files: string[]): string[] {
  return [...flags, "--", ...files];
}

/**
 * Scale lane fan-out to cores and derive a per-lane worker budget. The current
 * local checks use only laneCap; maxWorkers does not constrain their internal
 * parallelism.
 */
export function computeConcurrency(
  cores: number,
  numLanes: number,
  override?: number,
): { laneCap: number; maxWorkers: number } {
  let laneCap: number;
  if (override && override > 0) {
    laneCap = Math.min(override, numLanes);
  } else {
    const byCores = cores <= 4 ? 2 : cores <= 8 ? 3 : cores <= 16 ? 5 : numLanes;
    laneCap = Math.max(2, Math.min(byCores, numLanes));
  }
  const maxWorkers = Math.max(1, Math.floor(cores / laneCap));
  return { laneCap, maxWorkers };
}

// ── Lane scheduler (injectable for tests) ────────────────────────────────────

export interface StepResult {
  ok: boolean;
  logPath?: string;
  failedStep?: string;
}
export interface LaneHandle {
  done: Promise<StepResult>;
  kill: () => void;
  /** The lane's log path, known synchronously so a TIMEOUT (done never resolves) can still cite it. */
  logPath?: string;
}
export interface LaneSpec {
  name: string;
  timeoutMs: number;
  steps: { label: string; cmd: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }[];
}
export type LaneStatus = "PASS" | "FAIL" | "TIMEOUT";
export interface LaneOutcome {
  name: string;
  status: LaneStatus;
  durationMs: number;
  logPath?: string;
  failedStep?: string;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run lanes through a bounded pool. Each lane is raced against its wall-clock
 * timeout; on expiry the lane's `kill()` is invoked (the real implementation
 * kills the whole process group) so a hung child or pool deadlock can NEVER
 * block the push indefinitely — the worst case is one timeout, not a hang.
 *
 * `start` is injected so tests can drive the scheduling/timeout/aggregation
 * lifecycle with fakes instead of real processes.
 */
export async function runLanes(
  lanes: LaneSpec[],
  opts: {
    laneCap: number;
    start: (lane: LaneSpec) => LaneHandle;
    onSettle?: (o: LaneOutcome) => void;
    graceMs?: number;
    nowMs?: () => number;
  },
): Promise<{ outcomes: LaneOutcome[]; maxConcurrent: number }> {
  const { start, onSettle, laneCap } = opts;
  const graceMs = opts.graceMs ?? 8000;
  const now = opts.nowMs ?? (() => Date.now());
  const outcomes: LaneOutcome[] = new Array(lanes.length);
  let next = 0;
  let running = 0;
  let maxConcurrent = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= lanes.length) return;
      const lane = lanes[i]!;
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      const startedAt = now();
      const { done, kill, logPath } = start(lane);

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"__timeout__">((res) => {
        timer = setTimeout(() => res("__timeout__"), lane.timeoutMs);
      });
      const race = await Promise.race([
        done.then((r) => ({ kind: "done" as const, r })),
        timedOut.then(() => ({ kind: "timeout" as const })),
      ]);
      if (timer) clearTimeout(timer);

      let outcome: LaneOutcome;
      if (race.kind === "timeout") {
        kill();
        // Give the killed child a bounded grace to exit and be reaped.
        await Promise.race([done.catch(() => undefined), delay(graceMs)]);
        outcome = { name: lane.name, status: "TIMEOUT", durationMs: now() - startedAt, logPath };
      } else {
        outcome = {
          name: lane.name,
          status: race.r.ok ? "PASS" : "FAIL",
          durationMs: now() - startedAt,
          logPath: race.r.logPath,
          failedStep: race.r.failedStep,
        };
      }
      outcomes[i] = outcome;
      onSettle?.(outcome);
      running--;
    }
  }

  await Promise.all(Array.from({ length: Math.min(laneCap, lanes.length) }, () => worker()));
  return { outcomes, maxConcurrent };
}

// ── Real lane runner (process-group spawn + SIGTERM→SIGKILL kill) ─────────────

const SIGKILL_GRACE_MS = 5000;

/**
 * PIDs (= process-group leaders, since lanes spawn `detached`) of currently-live
 * lane children. A SIGINT/SIGTERM handler in main() walks this to reap every lane
 * group before exiting — without it, an external kill of the push (the agent-timeout
 * this PR targets) would orphan the detached groups and leave them running.
 */
const liveProcessGroups = new Set<number>();

/** SIGKILL every live lane process group (used by both per-lane kill paths and the signal trap). */
function killAllProcessGroups(): void {
  for (const pid of liveProcessGroups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

function makeStarter(
  logDir: string,
  stamp: string,
  prefix = "prepush",
): (lane: LaneSpec) => LaneHandle {
  return (lane) => {
    const logPath = join(logDir, `${prefix}-${lane.name}-${stamp}.log`);
    const log = createWriteStream(logPath);
    // Resolve only once the log is flushed, so a caller reading its tail sees all of it.
    const closeLog = () => new Promise<void>((resolve) => log.end(resolve));
    let killed = false;
    let current: ReturnType<typeof spawn> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const done: Promise<StepResult> = (async () => {
      for (const step of lane.steps) {
        if (killed) {
          await closeLog();
          return { ok: false, logPath };
        }
        log.write(`\n▶ ${lane.name}: ${step.label}\n   $ ${step.cmd} ${step.args.join(" ")}\n`);
        const code = await new Promise<number>((resolve) => {
          // detached → own process group, so kill(-pid) reaps the whole subtree
          // (including svelte-kit build children), not just the bun parent.
          const child = spawn(step.cmd, step.args, {
            cwd: step.cwd,
            env: step.env ?? process.env,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
          current = child;
          if (child.pid) liveProcessGroups.add(child.pid);
          const forget = () => {
            if (child.pid) liveProcessGroups.delete(child.pid);
          };
          child.stdout?.pipe(log, { end: false });
          child.stderr?.pipe(log, { end: false });
          child.on("error", (e) => {
            forget();
            log.write(`\n✗ spawn error: ${String(e)}\n`);
            resolve(1);
          });
          child.on("close", (c) => {
            forget();
            resolve(c ?? 1);
          });
        });
        current = null;
        if (code !== 0) {
          await closeLog();
          return { ok: false, logPath, failedStep: step.label };
        }
      }
      await closeLog();
      return { ok: true, logPath };
    })();

    const kill = () => {
      killed = true;
      const child = current;
      if (child?.pid) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          /* already gone */
        }
        killTimer = setTimeout(() => {
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            /* already gone */
          }
        }, SIGKILL_GRACE_MS);
      }
    };
    void done.finally(() => {
      if (killTimer) clearTimeout(killTimer);
    });
    return { done, kill, logPath };
  };
}

// ── Git delta ────────────────────────────────────────────────────────────────

function git(args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { encoding: "utf8" });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

function hasOriginMain(): boolean {
  return git(["rev-parse", "--verify", "--quiet", "origin/main"]).ok;
}

/** Files changed (added/copied/modified/renamed) vs the origin/main merge-base that still exist. */
function changedFiles(repoRoot: string): string[] {
  const base = git(["merge-base", "origin/main", "HEAD"]);
  if (!base.ok || !base.out) return [];
  const diff = git(["diff", "--name-only", "--diff-filter=ACMR", base.out, "HEAD"]);
  if (!diff.ok) return [];
  return diff.out
    .split("\n")
    .map((f) => f.trim())
    .filter(Boolean)
    .filter((f) => isSafePath(f) && existsSync(join(repoRoot, f)));
}

/** Every path the push changes, deletions included; null when the diff fails. */
function allChangedPaths(): string[] | null {
  try {
    return changedPaths("origin/main");
  } catch {
    return null;
  }
}

/**
 * Whether the push needs the tsc/ui/ext lanes, by CI's own path rules (#2915):
 * `classify` from scripts/ci-changes.mjs over the same diff the `changes` job reads, so there
 * is no second list. Only a docs-only delta (docs/**, top-level *.md) answers false. The one
 * check among them that reads docs/*.md, docs-manifest freshness, runs in the gates lane; the
 * rest would only re-check the merge base (and CI's `static` job still type-checks the PR,
 * should a .ts file ever turn up under docs/). Event `pull_request` because main takes changes
 * only through PRs. Fails open: without origin/main, or when the diff fails, every lane runs.
 */
function needsCodeChecks(allChanged: string[] | null): boolean {
  return !allChanged || classify(allChanged, { event: "pull_request" }).test;
}

// ── Check mode: affected packages + failure report (pure) ────────────────────

/** Which code lanes (tsc/ui/ext) a check run includes. */
export interface CodeLanes {
  tsc: boolean;
  ui: boolean;
  ext: boolean;
}

function allCodeLanes(on: boolean): CodeLanes {
  return { tsc: on, ui: on, ext: on };
}

/** Paths root `tsc --noEmit` checks (root tsconfig excludes only ui/extension/site/docs-site). */
const ROOT_TSC_PREFIXES = ["src/", "test/", "deploy/", "ci/", "examples/", "native/"];
/** Areas with no lane here: no root-tsc TypeScript, and their own CI checks. */
const NO_LANE_PREFIXES = ["cli/", "site/", "docs-site/", "android/"];

const underAny = (f: string, prefixes: string[]) => prefixes.some((p) => f.startsWith(p));

/** A code path this lane map doesn't know: fail open and run every code lane. */
function isUnmappedCode(f: string): boolean {
  if (isDocs(f) || f.startsWith("ui/") || f.startsWith("extension/")) return false;
  return !underAny(f, ROOT_TSC_PREFIXES) && !underAny(f, NO_LANE_PREFIXES);
}

/**
 * The code lanes `scripts/check.sh` runs for a change set (#4582). Docs-only (by CI's own
 * `classify`) → none. An empty list, a global file (lockfile, tsconfig, scripts/, …) or a path
 * outside the known areas → all (fail open). Otherwise each package maps to its own lane.
 * Residual: a root `src/` change that breaks a `ui/` import of root code needs CI to catch it.
 */
export function affectedCodeLanes(files: string[]): CodeLanes {
  if (!classify(files, { event: "pull_request" }).test) return allCodeLanes(false);
  if (files.length === 0 || files.some((f) => isGlobal(f) || isUnmappedCode(f))) {
    return allCodeLanes(true);
  }
  return {
    tsc: files.some((f) => underAny(f, ROOT_TSC_PREFIXES)),
    ui: files.some((f) => f.startsWith("ui/")),
    ext: files.some((f) => f.startsWith("extension/")),
  };
}

/** The last `n` lines of `text` (a trailing newline doesn't count as an empty line). */
export function tailLines(text: string, n: number): string {
  const lines = text.replace(/\n+$/, "").split("\n");
  return lines.slice(-n).join("\n");
}

/** Lines of lane-log output `scripts/check.sh` puts on stderr for a failed lane. */
const FAILURE_TAIL_LINES = 60;

/**
 * The stderr block for one failed or timed-out lane: the failing step's name, then the
 * tail of its log. A lane stops at its first failing step, so the tail is that step's output.
 */
export function formatFailure(o: LaneOutcome, tail: string): string {
  const head =
    o.status === "TIMEOUT"
      ? `✗ check timed out: ${o.name} after ${(o.durationMs / 1000).toFixed(1)}s`
      : `✗ check failed: ${o.name} › ${o.failedStep ?? "(unknown step)"}`;
  return `${head}\n--- last ${FAILURE_TAIL_LINES} lines ---\n${tail}\n`;
}

// ── Lane assembly + main ──────────────────────────────────────────────────────

/**
 * Number of lanes `buildLanes` will produce, computed WITHOUT side effects so
 * concurrency can be sized before building the lane list. MUST mirror
 * `buildLanes`' lane-inclusion logic: gates always runs; tsc/ui/ext unless
 * `needsCodeChecks` says docs-only; prettier/eslint are conditional under delta scoping.
 */
export function plannedLaneCount(delta: boolean, changed: string[], codeChecks: boolean): number {
  let n = codeChecks ? 4 : 1; // gates (+ tsc, ui, ext)
  if (delta) {
    if (changed.length) n++; // prettier (delta)
    const routed = routeEslintFiles(changed);
    if (routed.root.length || routed.ext.length) n++; // eslint (delta)
  } else {
    n += 2; // prettier + eslint (whole-repo fallback)
  }
  return n;
}

/** Whether the delta (deletions included) can change what `scripts/check-workflows.ts` reports. */
function touchesWorkflows(paths: string[]): boolean {
  return paths.some(
    (f) =>
      f.startsWith(".github/") ||
      f.startsWith("agent-skills/ci-template/") ||
      f === "src/ci-template.ts" ||
      f === "scripts/check-workflows.ts",
  );
}

export function buildLanes(
  repoRoot: string,
  opts: {
    delta: boolean;
    /** Changed files that still exist: what the linters are given. */
    changed: string[];
    /** Every changed path, deletions included; null when unknown (then workflows are linted). */
    allChanged: string[] | null;
    codeChecks: boolean;
    /** Per-lane selection (check mode); when set it replaces `codeChecks` for tsc/ui/ext. */
    codeLanes?: CodeLanes;
    laneTimeoutOverride?: number;
  },
): LaneSpec[] {
  const ui = join(repoRoot, "ui");
  const ext = join(repoRoot, "extension");
  const t = (def: number) => opts.laneTimeoutOverride ?? def;
  const code = opts.codeLanes ?? allCodeLanes(opts.codeChecks);

  const lanes: LaneSpec[] = [];

  lanes.push({
    name: "gates",
    timeoutMs: t(120_000),
    steps: [
      {
        label: "branch hygiene",
        cmd: "bash",
        args: ["scripts/check-branch-hygiene.sh"],
        cwd: repoRoot,
      },
      {
        label: "feature catalog",
        cmd: "bash",
        args: ["scripts/check-feature-catalog.sh"],
        cwd: repoRoot,
      },
      {
        label: "generated docs",
        cmd: "bash",
        args: ["scripts/check-generated-docs.sh"],
        cwd: repoRoot,
      },
      { label: "glossary", cmd: "node", args: ["scripts/check-glossary.mjs"], cwd: repoRoot },
      {
        label: "announcement versions",
        cmd: "node",
        args: ["scripts/check-announcement-versions.mjs"],
        cwd: repoRoot,
      },
      {
        label: "model mirror",
        cmd: "node",
        args: ["scripts/check-model-mirror.mjs"],
        cwd: repoRoot,
      },
      {
        label: "fallow pin",
        cmd: "node",
        args: ["scripts/check-fallow-pin.mjs"],
        cwd: repoRoot,
      },
      { label: "herdr types", cmd: "bun", args: ["run", "check:herdr-types"], cwd: repoRoot },
      { label: "env schema", cmd: "bun", args: ["run", "check:env-schema"], cwd: repoRoot },
      { label: "mac strings", cmd: "bun", args: ["run", "check:strings"], cwd: repoRoot },
      {
        label: "env schema docs",
        cmd: "node",
        args: ["scripts/check-env-schema-docs.mjs"],
        cwd: repoRoot,
      },
      // Downloads the pinned arbitre once per checkout, hence only for deltas it can judge.
      ...(!opts.delta || !opts.allChanged || touchesWorkflows(opts.allChanged)
        ? [{ label: "workflows", cmd: "bun", args: ["run", "check:workflows"], cwd: repoRoot }]
        : []),
      // Reads docs/*.md headings, so it must also run on a docs-only push — hence here, not
      // in the ui lane that `needsCodeChecks` drops.
      {
        label: "docs manifest freshness",
        cmd: "bun",
        args: ["run", "check:docs-manifest"],
        cwd: ui,
      },
    ],
  });

  // prettier — delta-scoped (honors .prettierignore; --ignore-unknown skips non-code).
  if (opts.delta) {
    if (opts.changed.length) {
      lanes.push({
        name: "prettier",
        timeoutMs: t(120_000),
        steps: [
          {
            label: "prettier --check (delta)",
            cmd: "bunx",
            // `--` terminator: dash-leading paths are already dropped upstream by
            // `isSafePath` in `changedFiles`; this is the second layer guarding the spread.
            // --cache flags mirror ci.yml (#1192); content strategy + .cache/ location.
            args: withFileArgs(
              [
                "prettier",
                "--check",
                "--ignore-unknown",
                "--cache",
                "--cache-strategy",
                "content",
                "--cache-location",
                ".cache/prettier",
              ],
              opts.changed,
            ),
            cwd: repoRoot,
          },
        ],
      });
    }
  } else {
    lanes.push({
      name: "prettier",
      timeoutMs: t(120_000),
      steps: [
        {
          label: "prettier --check (whole repo)",
          cmd: "bunx",
          // --cache flags mirror ci.yml (#1192); content strategy + .cache/ location.
          args: [
            "prettier",
            "--check",
            "--cache",
            "--cache-strategy",
            "content",
            "--cache-location",
            ".cache/prettier",
            ".",
          ],
          cwd: repoRoot,
        },
      ],
    });
  }

  // eslint — delta-scoped + routed to the correct config (root vs extension).
  if (opts.delta) {
    const routed = routeEslintFiles(opts.changed);
    const steps: LaneSpec["steps"] = [];
    if (routed.root.length)
      steps.push({
        label: "eslint root (delta)",
        cmd: "bunx",
        // `--` terminator: defense-in-depth — `routeEslintFiles` only admits
        // `src/`/`test/`/`ui/src/`-prefixed paths, so these can't be dash-leading.
        // --cache flags mirror the root `lint` npm script + ci.yml (#1192).
        args: withFileArgs(
          [
            "eslint",
            "--cache",
            "--cache-strategy",
            "content",
            "--cache-location",
            ".cache/eslint",
            "--no-error-on-unmatched-pattern",
          ],
          routed.root,
        ),
        cwd: repoRoot,
      });
    if (routed.ext.length)
      steps.push({
        label: "eslint extension (delta)",
        cmd: "bunx",
        // `--` terminator: defense-in-depth — routed paths are `extension/src/`-prefixed.
        // --cache flags mirror the extension `lint` npm script + ci.yml (#1192);
        // cwd=extension → .cache/eslint resolves to extension/.cache/eslint.
        args: withFileArgs(
          [
            "eslint",
            "--cache",
            "--cache-strategy",
            "content",
            "--cache-location",
            ".cache/eslint",
            "--no-error-on-unmatched-pattern",
          ],
          routed.ext,
        ),
        cwd: ext,
      });
    if (steps.length) lanes.push({ name: "eslint", timeoutMs: t(120_000), steps });
  } else {
    lanes.push({
      name: "eslint",
      timeoutMs: t(120_000),
      steps: [
        { label: "eslint root (whole)", cmd: "bun", args: ["run", "lint"], cwd: repoRoot },
        { label: "eslint extension (whole)", cmd: "bun", args: ["run", "lint"], cwd: ext },
      ],
    });
  }

  // Code checks are dropped on a docs-only delta (`needsCodeChecks`), or per lane in check mode.
  if (code.tsc) {
    lanes.push({
      name: "tsc",
      timeoutMs: t(300_000),
      steps: [{ label: "root typecheck", cmd: "bun", args: ["run", "typecheck"], cwd: repoRoot }],
    });
  }

  if (code.ui) {
    // ui — serial WITHIN the lane: check/build each run paraglide+svelte-kit
    // codegen, which races on .svelte-kit/ + src/lib/paraglide/ if run concurrently.
    lanes.push({
      name: "ui",
      timeoutMs: t(600_000),
      steps: [
        { label: "svelte-check", cmd: "bun", args: ["run", "check"], cwd: ui },
        { label: "i18n parity", cmd: "bun", args: ["run", "check:i18n"], cwd: ui },
        // Same script CI's "Build (ui)" step runs: builds, then fails on Rollup's
        // INEFFECTIVE_DYNAMIC_IMPORT —
        // a static import that defeats a dynamic one, for any module. Rollup does not warn for
        // every static importer (a plain ui/src/lib/*.ts helper produces none), so the
        // eslint no-restricted-imports rule covers those files for the named libraries.
        // The two are complementary; see the header in check-ui-build.sh.
        { label: "build", cmd: join(repoRoot, "scripts/check-ui-build.sh"), args: [], cwd: ui },
      ],
    });
  }

  if (code.ext) {
    lanes.push({
      name: "ext",
      timeoutMs: t(300_000),
      steps: [
        { label: "svelte-check", cmd: "bun", args: ["run", "check"], cwd: ext },
        { label: "i18n parity", cmd: "bun", args: ["run", "check:i18n"], cwd: ext },
        { label: "build", cmd: "bun", args: ["run", "build"], cwd: ext },
      ],
    });
  }

  return lanes;
}

function pruneLogs(logDir: string, keep = 20): void {
  try {
    const logs = readdirSync(logDir)
      .filter((f) => f.endsWith(".log"))
      .map((f) => ({ f, m: statSync(join(logDir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    for (const { f } of logs.slice(keep)) rmSync(join(logDir, f), { force: true });
  } catch {
    /* best effort */
  }
}

/**
 * When the run is killed externally (an agent timeout, the stop gate's hook timeout), reap
 * the detached lane process groups so they don't orphan and keep running. 130 = "killed
 * by signal" exit convention; git aborts the push on any non-zero hook exit.
 */
function installSignalTrap(label: string): void {
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      console.error(
        `\n✗ ${label}: received ${sig} — killing ${liveProcessGroups.size} live lane group(s)`,
      );
      killAllProcessGroups();
      process.exit(130);
    });
  }
}

async function main(): Promise<void> {
  installSignalTrap("pre-push");

  const repoRoot = process.cwd();

  // Enforce the supported Bun floor for local checks (#2916).
  const bunCheck = checkCurrentBun(repoRoot);
  if (!bunCheck.ok) {
    if (!["1", "true"].includes(process.env.SHEPHERD_SKIP_BUN_VERSION_CHECK ?? "")) {
      console.error(
        `✗ pre-push: ${bunCheck.message}\n  (override: SHEPHERD_SKIP_BUN_VERSION_CHECK=true)`,
      );
      process.exit(1);
    }
    console.error(`⚠ pre-push: ${bunCheck.message} — continuing (SHEPHERD_SKIP_BUN_VERSION_CHECK)`);
  }

  const cores = (availableParallelism?.() ?? cpus().length) || 4;
  const delta = hasOriginMain();
  const changed = delta ? changedFiles(repoRoot) : [];
  const allChanged = delta ? allChangedPaths() : null;
  const codeChecks = needsCodeChecks(allChanged);

  const laneOverride = Number(process.env.SHEPHERD_PREPUSH_LANES) || undefined;
  const laneTimeoutOverride = Number(process.env.SHEPHERD_PREPUSH_LANE_TIMEOUT_MS) || undefined;

  const logDir = join(repoRoot, ".test-logs");
  mkdirSync(logDir, { recursive: true });
  pruneLogs(logDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  // Size concurrency from the lane count before assembling the local checks.
  const numLanes = plannedLaneCount(delta, changed, codeChecks);
  const { laneCap } = computeConcurrency(cores, numLanes, laneOverride);
  const lanes = buildLanes(repoRoot, {
    delta,
    changed,
    allChanged,
    codeChecks,
    laneTimeoutOverride,
  });

  console.log(
    `▶ pre-push: ${lanes.length} lanes · laneCap ${laneCap} · ${cores} cores` +
      (delta
        ? ` · delta-scoped lint (${changed.length} changed files)`
        : " · whole-repo lint (no origin/main)") +
      (codeChecks ? "" : " · docs-only delta: tsc, ui and ext skipped"),
  );

  console.log("  Tests: run affected files explicitly; full suites and CLI checks run in CI.");

  const start = makeStarter(logDir, stamp);
  const t0 = Date.now();
  const { outcomes, maxConcurrent } = await runLanes(lanes, {
    laneCap,
    start,
    onSettle: (o) => {
      const secs = (o.durationMs / 1000).toFixed(1);
      if (o.status === "PASS") console.log(`  ✓ ${o.name} (${secs}s)`);
      else if (o.status === "TIMEOUT")
        console.log(
          `  ✗ ${o.name} TIMEOUT after ${secs}s — killed (hung child or pool deadlock); see ${o.logPath ?? "(no log)"}`,
        );
      else console.log(`  ✗ ${o.name} FAILED at "${o.failedStep}" (${secs}s) — see ${o.logPath}`);
    },
  });

  const failed = outcomes.filter((o) => o.status !== "PASS");
  if (failed.length) {
    console.error(
      `\n✗ pre-push failed: ${failed.map((f) => `${f.name}(${f.status})`).join(", ")} [peak ${maxConcurrent} lanes]`,
    );
    process.exit(1);
  }

  // fallow runs after every lane passes; BASE_REF selects the PR base (including epic branches). Skipped when
  // origin/main is unavailable (offline) so a push isn't wedged. Pinned fallow@3.59.1,
  // gated against every other pin site by scripts/check-fallow-pin.mjs.
  if (delta) {
    const auditBase = process.env.BASE_REF || "origin/main";
    console.log(`  → fallow audit (delta vs ${auditBase})`);
    // Bounded so a cold `bunx fallow@…` download that hangs can't wedge the push —
    // honors the "no child wedges the push" guarantee for this post-lanes step too.
    const fallowTimeoutMs = Number(process.env.SHEPHERD_PREPUSH_LANE_TIMEOUT_MS) || 300_000;
    const r = spawnSync(
      "bunx",
      ["fallow@3.59.1", "audit", "--base", auditBase, "--fail-on-issues"],
      { cwd: repoRoot, stdio: "inherit", timeout: fallowTimeoutMs, killSignal: "SIGKILL" },
    );
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      console.error(
        `✗ pre-push failed: fallow audit timed out after ${fallowTimeoutMs}ms (cold download hang?)`,
      );
      process.exit(1);
    }
    if (r.status !== 0) {
      console.error("✗ pre-push failed: fallow audit");
      process.exit(1);
    }
  }

  console.log(
    `✓ pre-push passed in ${((Date.now() - t0) / 1000).toFixed(1)}s [peak ${maxConcurrent} lanes]`,
  );
}

// ── Check mode (`scripts/check.sh` → `pre-push.ts --check`, #4582) ─────────────

/** NUL-separated git path output as a list; null when git fails. */
function gitPaths(args: string[]): string[] | null {
  const r = git([...args, "-z"]);
  return r.ok ? r.out.split("\0").filter(Boolean) : null;
}

/**
 * The check delta: everything the WORKING TREE changes vs the origin/main merge base,
 * committed or not, plus untracked files (the stop gate runs before the agent commits).
 * `all` (deletes included, no renames) feeds `affectedCodeLanes`; `lint` keeps paths that
 * still exist. null → no base or a git failure: the caller falls back to full-repo mode.
 */
function checkDelta(repoRoot: string): { lint: string[]; all: string[] } | null {
  if (!hasOriginMain()) return null;
  const base = git(["merge-base", "origin/main", "HEAD"]);
  if (!base.ok || !base.out) return null;
  const untracked = gitPaths(["ls-files", "--others", "--exclude-standard"]);
  const all = gitPaths(["diff", "--name-only", "--no-renames", base.out]);
  const kept = gitPaths(["diff", "--name-only", "--no-renames", "--diff-filter=ACM", base.out]);
  if (!untracked || !all || !kept) return null;
  const lint = [...new Set([...kept, ...untracked])].filter(
    (f) => isSafePath(f) && existsSync(join(repoRoot, f)),
  );
  return { lint, all: [...new Set([...all, ...untracked])] };
}

/** Lanes for a check run plus a short scope label for the success line. */
function checkLanes(repoRoot: string, full: boolean): { lanes: LaneSpec[]; scope: string } {
  const laneTimeoutOverride = Number(process.env.SHEPHERD_PREPUSH_LANE_TIMEOUT_MS) || undefined;
  const delta = full ? null : checkDelta(repoRoot);
  if (!delta) {
    const lanes = buildLanes(repoRoot, {
      delta: false,
      changed: [],
      allChanged: null,
      codeChecks: true,
      laneTimeoutOverride,
    });
    return { lanes, scope: full ? "full repo" : "full repo (no origin/main)" };
  }
  const lanes = buildLanes(repoRoot, {
    delta: true,
    changed: delta.lint,
    allChanged: delta.all,
    codeChecks: true,
    codeLanes: affectedCodeLanes(delta.all),
    laneTimeoutOverride,
  });
  return { lanes, scope: `${delta.all.length} changed files` };
}

function readTail(logPath: string | undefined): string {
  if (!logPath) return "(no log)";
  try {
    return tailLines(readFileSync(logPath, "utf8"), FAILURE_TAIL_LINES);
  } catch {
    return `(log unreadable: ${logPath})`;
  }
}

/**
 * `scripts/check.sh [--all]`: the same lanes as the hook, quiet. Success → one stdout line.
 * Failure → per failed lane, the step name and its log tail on stderr; exit 1. No fallow
 * (a `bunx` download) and no `git fetch`, so it runs offline inside the membrane. Exception:
 * the first run that lints `.github/` downloads arbitre (scripts/check-workflows.ts).
 */
async function checkMain(args: string[]): Promise<void> {
  const unknown = args.filter((a) => a !== "--all");
  if (unknown.length) {
    console.error(`usage: scripts/check.sh [--all]  (unknown argument: ${unknown.join(" ")})`);
    process.exit(2);
  }
  installSignalTrap("check");
  const repoRoot = process.cwd();
  const bunCheck = checkCurrentBun(repoRoot);
  if (!bunCheck.ok && !["1", "true"].includes(process.env.SHEPHERD_SKIP_BUN_VERSION_CHECK ?? "")) {
    const o: LaneOutcome = {
      name: "setup",
      status: "FAIL",
      durationMs: 0,
      failedStep: "bun version",
    };
    process.stderr.write(formatFailure(o, bunCheck.message));
    process.exit(1);
  }
  // Read by the gate scripts that would otherwise `git fetch` (network + git-store writes).
  process.env.SHEPHERD_CHECK_NO_FETCH = "1";

  const { lanes, scope } = checkLanes(repoRoot, args.includes("--all"));
  const logDir = join(repoRoot, ".test-logs");
  mkdirSync(logDir, { recursive: true });
  pruneLogs(logDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const cores = (availableParallelism?.() ?? cpus().length) || 4;
  const laneOverride = Number(process.env.SHEPHERD_PREPUSH_LANES) || undefined;
  const { laneCap } = computeConcurrency(cores, lanes.length, laneOverride);

  const t0 = Date.now();
  const { outcomes } = await runLanes(lanes, {
    laneCap,
    start: makeStarter(logDir, stamp, "check"),
  });
  const failed = outcomes.filter((o) => o.status !== "PASS");
  if (failed.length) {
    for (const o of failed) process.stderr.write(formatFailure(o, readTail(o.logPath)));
    process.exit(1);
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`✓ check passed: ${lanes.map((l) => l.name).join(", ")} · ${scope} · ${secs}s`);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const check = argv[0] === "--check";
  (check ? checkMain(argv.slice(1)) : main()).catch((e) => {
    console.error(`✗ ${check ? "check" : "pre-push"} orchestrator crashed:`, e);
    process.exit(1);
  });
}
