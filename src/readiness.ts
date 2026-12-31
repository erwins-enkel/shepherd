// AI-readiness analyzer (Backlog "Readiness" mode).
//
// Scores how well a target repo's *deterministic guardrails* coach an AI agent
// so a human is not pulled in to re-explain mechanical defects. The baseline is
// exactly what Shepherd dogfoods — static checks in `.husky/pre-push`, tests in CI —
// so we recommend outward what we enforce inward. Detection is cheap, deterministic file/script inspection;
// it never executes the target repo's code.
//
// Scope: three ecosystem profiles, selected per repo. `js-ts` — the JS/TS baseline we
// dogfood (a package.json at the root or one directory level down gates
// applicability; two levels down as a fallback). `rust` — Cargo crates (same depth rule),
// whose rustfmt/clippy live as rustup components rather than manifest deps, so its
// detection also scans a bounded command corpus (hooks/CI/Makefile/justfile). js-ts is
// tried first, so a mixed repo (both manifests) resolves to js-ts and every currently
// applicable repo scores exactly as before. Second-level layouts (`apps/web/package.json`,
// `crates/foo/Cargo.toml`) are searched only when NEITHER ecosystem has a manifest at the root or
// first level (#3107), so the deeper search never changes a repo's profile. A repo with neither
// manifest is N/A here; the greenfield profile (`greenfield-core.ts`) covers it. `swift` — SwiftPM
// packages (`Package.swift`, same depth rule) — is tried only after js-ts and rust missed at both
// depths, so adding it never changed the profile of a repo that already had one. `python` —
// `pyproject.toml` projects (same depth rule) — is tried last, after swift, for the same reason.

import { basename, dirname, join } from "node:path";
import { INTENT_ISSUE_TEMPLATE } from "./intent-shape";
import { SHEPHERD_IGNORE_GLOB } from "./shepherd-exclude";
import {
  mergeTsconfigs,
  plainPath,
  tsconfigStrictness,
  type TsConfigStrictness,
} from "./readiness-tsconfig";
import { resolveCheckCommand } from "./stop-gate";
import { REVIEW_POLICY_FILES } from "./critic-core";
import { effectiveProtectedPaths } from "./protected-paths";
import { globToRegExp } from "./epic-migrations";
import { resolveDefaultBranch } from "./pull";
import { diskFiles, readText, type RepoFiles } from "./repo-files";
import { runsTestSuite } from "../scripts/tool-guard.mjs";
import { cancelsOlderPrRun } from "./readiness-supersede";
import { execGit } from "./safe-git";
import type { RepoConfig } from "./store";

/** The guardrails each ecosystem profile detects from its own scan. */
export type ProfileGuardrailId =
  | "formatter"
  | "linter"
  | "lint_strictness"
  | "type_checker"
  | "ts_strict"
  | "commit_lint"
  | "git_hooks"
  | "pre_push_ci"
  | "lint_staged"
  | "test_runner"
  | "dead_code_audit"
  | "ci"
  | "dependency_automation"
  | "dependency_vuln_scan"
  | "agent_instructions"
  | "issue_templates"
  | "env_schema"
  | "swallowed_errors";

/** File/config-level harness guardrails (#4594): stack-independent, scored beside every profile. */
export type HarnessGuardrailId =
  | "check_entrypoint"
  | "protected_paths"
  | "verify_skill"
  | "review_md"
  | "secret_read_deny"
  | "light_pre_push"
  | "pr_supersede";

export type GuardrailId = ProfileGuardrailId | HarnessGuardrailId;

/** The release a guardrail first shipped in; `baseline` = before 2.9.0, long-standing. */
export type GuardrailSince = "baseline" | `${number}.${number}.${number}`;

export type PackageManager = "bun" | "pnpm" | "yarn" | "npm";

/** Which stack a repo was matched to, or null when it matches no supported ecosystem. */
export type Ecosystem = "js-ts" | "rust" | "swift" | "python";

export interface GuardrailCheck {
  id: GuardrailId;
  /** True when the guardrail is configured in the target repo. */
  present: boolean;
  /** Leverage-to-cut-AI-churn — higher means more human↔AI back-and-forth removed. */
  weight: number;
  /** Matched markers (file names / package fields). Verbatim data — not translated. */
  evidence: string[];
  /** The files that break it, on a missing check that can name them. Verbatim data. */
  offenders?: string[];
}

export interface ReadinessReport {
  /** False when the repo matches no supported ecosystem (no package.json, Cargo.toml, Package.swift or pyproject.toml within two levels) — baseline N/A. */
  applicable: boolean;
  /** The matched ecosystem, or `null` on the not-applicable path (a defined value, never undefined). */
  ecosystem: Ecosystem | null;
  /** Weighted percentage (0–100) of present guardrails, derived from `checks`. */
  score: number;
  checks: GuardrailCheck[];
  /** Whether the repo already ships agent house-rules (CLAUDE.md/AGENTS.md). */
  hasAgentInstructions: boolean;
  /** Whether the repo already ships issue templates. Present ⇒ the guardrail is satisfied, so the
   *  adopt task leaves the repo's templates alone and {@link ReadinessReport.issueTemplate} is
   *  reference-only (the panel says so); absent ⇒ the prescription tells the agent to create it. */
  hasIssueTemplates: boolean;
  /** Generated CLAUDE.md snippet: only the rules the code can't show (each with its reason) and
   *  the repo's exact check command when it has one. Verbatim artifact — exempt from i18n. */
  claudeMd: string;
  /** The to-install list for the missing guardrails, leverage-ranked, with install steps — shown
   *  in the Readiness tab, never part of {@link ReadinessReport.claudeMd}. Verbatim artifact, exempt
   *  from i18n; `""` when there is nothing to install and on the not-applicable path. */
  prescription: string;
  /** The prescribed intent-shaped issue template (issue #2158) — the same sections a shaped New
   *  Task brief carries, so a DRAINED backlog issue arrives pre-structured. Verbatim artifact,
   *  exempt from i18n; `""` on the not-applicable path. */
  issueTemplate: string;
}

/** The file-probe surface shared by every ecosystem's scan context. */
interface FileScan {
  has: (rel: string) => boolean;
  /** Returns matching basenames in `subdir` (empty if missing). */
  glob: (subdir: string, test: (name: string) => boolean) => string[];
}

/** A guardrail detector over an ecosystem-specific scan context `Ctx`. */
interface GuardrailDef<Ctx, Id extends GuardrailId = ProfileGuardrailId> {
  id: Id;
  weight: number;
  /** Release that introduced it — the NEXT version (`bun run next-version`) for a new guardrail.
   *  It counts as new until the next minor/major after that (`readiness-overview-core.ts`). */
  since: GuardrailSince;
  detect: (s: Ctx) => string[];
  /** Files to name when the check is missing. */
  offenders?: (s: Ctx) => string[];
  /** Conditional guardrail: when this returns false the check is omitted entirely (not scored,
   *  not prescribed). Absent ⇒ always applies. */
  applies?: (s: Ctx) => boolean;
}

/**
 * A pluggable ecosystem: how to detect it, build its scan context, and describe its
 * guardrails. `analyzeReadiness` never sees `Ctx` — only the `GuardrailCheck[]` and the
 * scoring math are shared, so each ecosystem owns its own context shape (JS deps/scripts,
 * Rust command corpus) with no union.
 */
interface EcosystemProfile<Ctx extends FileScan> {
  id: Ecosystem;
  /** Package/crate roots repo-relative; `[]` when the repo isn't this ecosystem. `deep`
   *  searches ONLY the second level (#3107) — callers try it after every profile missed shallow. */
  detectRoots: (files: RepoFiles, deep: boolean) => Promise<string[]>;
  /** Gathers every file probe up front (async), so the detectors run sync over in-memory data. */
  buildContext: (files: RepoFiles, roots: string[]) => Promise<Ctx>;
  guardrails: GuardrailDef<Ctx>[];
  toolingLabel: (id: ProfileGuardrailId) => string;
  churnPlain: (id: ProfileGuardrailId) => string;
  installSteps: (ctx: Ctx, id: ProfileGuardrailId) => string[];
  prescriptionNote: (ctx: Ctx, id: ProfileGuardrailId) => string[];
  /** Extra section appended after the to-install list (JS: the .prettierignore note; Rust: none). */
  trailingNote: (ctx: Ctx) => string;
  /** Toolchain pins the repo commits (JS: packageManager/engines; Rust: rust-toolchain; Swift: .swift-version) — read by
   *  the greenfield profile (#3107), not scored here. */
  toolchainPins: (ctx: Ctx) => string[];
}

// ── Language-agnostic detectors (shared verbatim by both profiles) ───────────────
// These guardrails are the same markers regardless of stack — CI, dependency automation, agent
// instructions and issue templates are repo/forge configuration, not toolchain — so both the JS/TS
// and Rust guardrail arrays reuse them: a single source of truth for their evidence.

const detectCi = (s: FileScan): string[] => {
  const ev: string[] = [];
  const wf = s.glob(".github/workflows", (n) => n.endsWith(".yml") || n.endsWith(".yaml"));
  if (wf.length) ev.push(`.github/workflows (${wf.length})`);
  if (s.has(".gitlab-ci.yml")) ev.push(".gitlab-ci.yml");
  return ev;
};

/** Issue templates (issue #2158): the forge's intake shape. GitHub reads a directory of templates
 *  or a single legacy file; GitLab reads `.gitlab/issue_templates/`. Any one of them counts —
 *  the guardrail is "the repo tells an issue author what to write", not "which forge". */
const detectIssueTemplates = (s: FileScan): string[] => {
  const ev: string[] = [];
  // `config.yml` is GitHub's CHOOSER config (blank-issues toggle + contact links), not a template —
  // a directory holding only that one tells an issue author nothing.
  const gh = s.glob(
    ".github/ISSUE_TEMPLATE",
    (n) => n !== "config.yml" && (n.endsWith(".md") || n.endsWith(".yml") || n.endsWith(".yaml")),
  );
  if (gh.length) ev.push(`.github/ISSUE_TEMPLATE (${gh.length})`);
  for (const f of [".github/ISSUE_TEMPLATE.md", ".github/issue_template.md"])
    if (s.has(f)) ev.push(f);
  const gl = s.glob(".gitlab/issue_templates", (n) => n.endsWith(".md"));
  if (gl.length) ev.push(`.gitlab/issue_templates (${gl.length})`);
  return ev;
};

const detectDependencyAutomation = (s: FileScan): string[] => {
  const ev: string[] = [];
  if (s.has(".github/dependabot.yml") || s.has(".github/dependabot.yaml"))
    ev.push("dependabot.yml");
  if (
    s.has("renovate.json") ||
    s.has("renovate.json5") ||
    s.has(".github/renovate.json") ||
    s.has(".github/renovate.json5") ||
    s.glob(".", (n) => n.startsWith(".renovaterc")).length
  )
    ev.push("renovate config");
  return ev;
};

/** Vuln-scan markers every profile accepts: osv-scanner (CLI or `google/osv-scanner-action`) and
 *  GitHub's dependency-review action. `extra` adds the stack's own audit commands. */
const VULN_SCAN_MARKERS: [RegExp, string][] = [
  [/osv-scanner/, "osv-scanner"],
  [/actions\/dependency-review-action/, "dependency-review-action"],
];

const detectVulnScan = (
  s: FileScan,
  matches: (re: RegExp) => boolean,
  extra: [RegExp, string][] = [],
): string[] => {
  const ev: string[] = [];
  if (s.has("osv-scanner.toml")) ev.push("osv-scanner.toml");
  for (const [re, label] of [...VULN_SCAN_MARKERS, ...extra]) if (matches(re)) ev.push(label);
  return ev;
};

const JS_AUDIT: [RegExp, string][] = [
  [/\b(?:bun|npm|pnpm|yarn(?: npm)?) audit\b/, "package-manager audit"],
];

/** cargo-deny counts only when its advisories check runs: bare `check` (all checks, flags allowed) or
 *  `check … advisories`; `check licenses bans` alone is not a vuln scan. */
const RUST_AUDIT: [RegExp, string][] = [
  [/cargo (?:\+\S+\s+)?audit\b|rustsec\/audit-check/, "cargo-audit"],
  [
    /cargo (?:\+\S+\s+)?deny\b[^\n]*\bcheck\b(?:[^\n]*\badvisories\b|(?:[ \t]+-\S+)*[ \t]*(?:$|[;&|#]))|EmbarkStudios\/cargo-deny-action/m,
    "cargo-deny advisories",
  ],
];

const detectAgentInstructions = (s: FileScan): string[] => {
  const ev: string[] = [];
  if (s.has("CLAUDE.md")) ev.push("CLAUDE.md");
  if (s.has("AGENTS.md")) ev.push("AGENTS.md");
  if (s.has(".cursorrules")) ev.push(".cursorrules");
  return ev;
};

// ══ JS/TS profile ════════════════════════════════════════════════════════════════

/** Inspection context built once per JS/TS repo, so each detector is cheap. */
interface RepoScan extends FileScan {
  deps: Set<string>;
  scripts: Record<string, string>;
  /** Detected package manager — drives the install verbs in the prescription. */
  pm: PackageManager;
  /** Manifest toolchain pins found (`packageManager`, `engines`). */
  pins: string[];
  /** `rel`'s text in each root that has it, at most {@link READ_CAP} bytes per file. */
  readText: (rel: string) => string[];
  /** Effective strictness of each root's tsconfig.json (repo root + package roots that have one)
   *  and of the projects it references. */
  tsconfigs: TsConfigStrictness[];
  /** Every script value, the lint-staged config and the command corpus (hooks/CI/Makefile), joined —
   *  where `lint_strictness` looks for warning-failing lint flags. */
  commandText: string;
}

const dep = (s: RepoScan, name: string) => s.deps.has(name);
const anyDep = (s: RepoScan, prefix: string) => [...s.deps].some((d) => d.startsWith(prefix));
/** Committed env templates/schemas that mark a repo as having env config (gates `env_schema`). */
const ENV_SURFACE_FILES = [".env.example", ".env.sample", ".env.template", ".env.schema"];
/** ESLint config files whose text `swallowed_errors` reads. */
const ESLINT_CONFIG_FILES = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
  ".eslintrc",
  ".eslintrc.json",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.yml",
  ".eslintrc.yaml",
];
/** Per-file byte cap for config text reads — the analyzer runs on the server's single loop. */
const READ_CAP = 64 * 1024;

const detectLinter = (s: RepoScan): string[] => {
  const ev: string[] = [];
  if (s.has("eslint.config.js") || s.has("eslint.config.mjs") || s.has("eslint.config.ts"))
    ev.push("eslint.config");
  if (
    s.has(".eslintrc") ||
    s.has(".eslintrc.json") ||
    s.has(".eslintrc.cjs") ||
    s.has(".eslintrc.js")
  )
    ev.push(".eslintrc");
  if (dep(s, "eslint")) ev.push("eslint");
  if (s.scripts.lint) ev.push("lint script");
  return ev;
};

type TextEvidence = [match: (text: string) => boolean, evidence: string];

/** typescript-eslint's type-aware presets (flat + legacy names). */
const TYPE_CHECKED_PRESET =
  /recommendedTypeChecked|strictTypeChecked|recommended-type-checked|strict-type-checked|recommended-requiring-type-checking/;

/** Rules that flag an empty `catch {}` (`no-empty` is in eslint recommended, empty catch included). */
const EMPTY_CATCH_EVIDENCE: TextEvidence[] = [
  [(t) => /["'`]no-empty["'`]/.test(t), "mentions no-empty"],
  [
    (t) =>
      /eslint:recommended/.test(t) ||
      (t.includes("@eslint/js") && /configs\.recommended\b/.test(t)),
    "mentions eslint recommended (no-empty)",
  ],
];

/** Rules that flag an unhandled or silently handled promise rejection. */
const PROMISE_CATCH_EVIDENCE: TextEvidence[] = [
  [(t) => t.includes("no-floating-promises"), "mentions no-floating-promises"],
  [(t) => TYPE_CHECKED_PRESET.test(t), "mentions a type-checked preset (no-floating-promises)"],
  [(t) => t.includes("promise/catch-or-return"), "mentions promise/catch-or-return"],
  [
    (t) => t.includes("no-restricted-syntax") && /property\.name\s*=\s*['"]?catch\b/.test(t),
    "mentions no-restricted-syntax .catch selector",
  ],
  [(t) => t.includes("no-silent-catch"), "mentions no-silent-catch"],
];

/**
 * Text evidence (never proof of enforcement) that the ESLint config catches silent swallowing:
 * present only when BOTH the empty-catch and the promise-catch group match.
 */
const detectSwallowedErrors = (s: RepoScan): string[] => {
  const text = ESLINT_CONFIG_FILES.flatMap((f) => s.readText(f)).join("\n");
  const hits = (group: TextEvidence[]) => group.filter(([m]) => m(text)).map(([, ev]) => ev);
  const emptyCatch = hits(EMPTY_CATCH_EVIDENCE);
  const promiseCatch = hits(PROMISE_CATCH_EVIDENCE);
  return emptyCatch.length && promiseCatch.length ? [...emptyCatch, ...promiseCatch] : [];
};

/** Lint flags that make a warning fail the run: ESLint/oxlint `--max-warnings 0`, Biome, oxlint. */
const LINT_ENFORCED_EVIDENCE: TextEvidence[] = [
  [(t) => /--max-warnings[= ]0(?!\d)/.test(t), "--max-warnings 0"],
  [(t) => t.includes("--error-on-warnings"), "--error-on-warnings"],
  [(t) => t.includes("--deny-warnings"), "--deny-warnings"],
];

/** House-specific rules beyond a stock preset, read from the ESLint config text. */
const LINT_HOUSE_EVIDENCE: TextEvidence[] = [
  [(t) => t.includes("no-restricted-syntax"), "no-restricted-syntax"],
  [(t) => t.includes("no-restricted-imports"), "no-restricted-imports"],
  [(t) => /["'`]\.\.?\/[^"'`\n]*(?:rule|plugin)[^"'`\n]*["'`]/i.test(t), "local ESLint rules"],
  [(t) => TYPE_CHECKED_PRESET.test(t), "type-aware preset"],
];

/** A rule severity literal (`"rule": "error"` / `"rule": ["error", …]`) of each level. */
const ERROR_SEVERITY = /(?::|\[)\s*["'`]error["'`]/;
const WARN_SEVERITY = /(?::|\[)\s*["'`]warn["'`]/;

const textHits = (group: TextEvidence[], text: string) =>
  group.filter(([m]) => m(text)).map(([, ev]) => ev);

/**
 * Text evidence that lint is strict (#4153): present only when warnings fail the gate (a
 * `--max-warnings 0`-style flag, or explicit `error` severities and no `warn`) AND the config
 * carries house-specific rules.
 */
const detectLintStrictness = (s: RepoScan): string[] => {
  const config = ESLINT_CONFIG_FILES.flatMap((f) => s.readText(f)).join("\n");
  const enforced = textHits(LINT_ENFORCED_EVIDENCE, s.commandText);
  if (ERROR_SEVERITY.test(config) && !WARN_SEVERITY.test(config))
    enforced.push("rules at error (no warn)");
  const house = textHits(LINT_HOUSE_EVIDENCE, config);
  if (dep(s, "eslint-plugin-local-rules") || dep(s, "eslint-plugin-local"))
    house.push("local ESLint rules plugin");
  return enforced.length && house.length ? [...enforced, ...house] : [];
};

/**
 * The dogfooded baseline. Order is leverage-ranked (also reflected by `weight`),
 * so the adopt-list — absent guardrails sorted by weight — leads with the hooks
 * that turn review from a human linter pass into substance-only review.
 */
export const GUARDRAILS: GuardrailDef<RepoScan>[] = [
  {
    // CI's static checks, run locally: the agent self-corrects before a human ever sees it.
    id: "pre_push_ci",
    weight: 10,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".husky/pre-push")) ev.push(".husky/pre-push");
      if (s.has("lefthook.yml") || s.has("lefthook.yaml")) ev.push("lefthook (pre-push)");
      return ev;
    },
  },
  {
    id: "git_hooks",
    weight: 9,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".husky")) ev.push(".husky/");
      if (dep(s, "husky")) ev.push("husky");
      if (s.has("lefthook.yml") || s.has("lefthook.yaml") || dep(s, "lefthook"))
        ev.push("lefthook");
      if (s.has(".pre-commit-config.yaml")) ev.push("pre-commit");
      return ev;
    },
  },
  {
    id: "type_checker",
    weight: 9,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has("tsconfig.json")) ev.push("tsconfig.json");
      if (dep(s, "typescript")) ev.push("typescript");
      if (s.scripts.typecheck || /tsc\b/.test(s.scripts["check"] ?? ""))
        ev.push("typecheck script");
      return ev;
    },
  },
  {
    // #4080: a non-strict tsconfig passes type_checker yet lets implicit any / unchecked null
    // through. Only TS repos are scored; passes only when EVERY evaluated tsconfig is strict.
    id: "ts_strict",
    weight: 6,
    since: "2.9.0",
    applies: (s) => s.has("tsconfig.json") || dep(s, "typescript"),
    detect: (s) => {
      if (!s.tsconfigs.length || s.tsconfigs.some((c) => c.strict !== "strict")) return [];
      return s.tsconfigs.flatMap((c) => [
        `${c.path} strict`,
        ...(c.noUncheckedIndexedAccess ? [`${c.path} noUncheckedIndexedAccess`] : []),
      ]);
    },
  },
  {
    id: "linter",
    weight: 8,
    since: "baseline",
    detect: detectLinter,
  },
  {
    // #4153: a linter whose warnings scroll past and that carries no house rules coaches little.
    id: "lint_strictness",
    weight: 5,
    since: "2.9.0",
    applies: (s) => detectLinter(s).length > 0,
    detect: detectLintStrictness,
  },
  {
    id: "formatter",
    weight: 8,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.glob(".", (n) => n.startsWith(".prettierrc")).length) ev.push("prettier config");
      if (dep(s, "prettier")) ev.push("prettier");
      if (s.scripts.format) ev.push("format script");
      return ev;
    },
  },
  {
    id: "test_runner",
    weight: 8,
    since: "baseline",
    detect: (s) => {
      const t = s.scripts.test ?? "";
      // The npm-init placeholder ("no test specified") is not a real test runner.
      return t && !/no test specified/.test(t) ? ["test script"] : [];
    },
  },
  {
    id: "agent_instructions",
    weight: 8,
    since: "baseline",
    detect: detectAgentInstructions,
  },
  {
    id: "ci",
    weight: 6,
    since: "baseline",
    detect: detectCi,
  },
  {
    id: "dependency_automation",
    weight: 5,
    since: "baseline",
    detect: detectDependencyAutomation,
  },
  {
    // CI, not the hook: osv-scanner needs api.osv.dev, which the autonomous egress allowlist blocks.
    id: "dependency_vuln_scan",
    weight: 4,
    since: "2.10.0",
    detect: (s) => detectVulnScan(s, (re) => re.test(s.commandText), JS_AUDIT),
  },
  {
    id: "lint_staged",
    weight: 5,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (dep(s, "lint-staged")) ev.push("lint-staged");
      if (s.glob(".", (n) => n.startsWith(".lintstagedrc")).length) ev.push("lint-staged config");
      return ev;
    },
  },
  {
    id: "commit_lint",
    weight: 4,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.glob(".", (n) => n.startsWith("commitlint.config")).length)
        ev.push("commitlint.config");
      if (anyDep(s, "@commitlint/")) ev.push("@commitlint");
      if (s.has(".husky/commit-msg")) ev.push(".husky/commit-msg");
      return ev;
    },
  },
  {
    id: "issue_templates",
    weight: 4,
    since: "baseline",
    detect: detectIssueTemplates,
  },
  {
    id: "dead_code_audit",
    weight: 3,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.glob(".", (n) => n.startsWith(".fallowrc")).length) ev.push("fallow config");
      if (dep(s, "fallow") || dep(s, "knip") || dep(s, "ts-prune")) ev.push("dead-code tool");
      return ev;
    },
  },
  {
    // Only ESLint repos — the evidence is the config text, and the prescription is an ESLint snippet.
    id: "swallowed_errors",
    weight: 3,
    since: "2.9.0",
    applies: (s) => detectLinter(s).length > 0 && ESLINT_CONFIG_FILES.some((f) => s.has(f)),
    detect: detectSwallowedErrors,
  },
  {
    // Only repos with an env surface — a library with no env config is not penalized.
    id: "env_schema",
    weight: 3,
    since: "baseline",
    applies: (s) => ENV_SURFACE_FILES.some((f) => s.has(f)) || dep(s, "varlock"),
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".env.schema")) ev.push(".env.schema");
      if (dep(s, "varlock")) ev.push("varlock");
      return ev;
    },
  },
];

/**
 * Repo-relative package roots: `""` when the root has a manifest, else
 * first-level subdirectories with one (mixed-stack repos whose JS/TS lives in
 * a subproject, e.g. `ui/` next to Python). Empty → not a JS/TS repo.
 *
 * Known limits, accepted to keep the scan cheap: detection descends at most
 * two levels (the second only when the first has none), and a root manifest
 * short-circuits the subproject scan — a workspaces-only root whose tooling
 * lives in subpackages is scored from the root manifest alone.
 */
function findPackageRoots(files: RepoFiles, deep: boolean): Promise<string[]> {
  return findManifestRoots(files, "package.json", (n) => n !== "node_modules", deep);
}

/**
 * Resolves the target repo's package manager from its `packageManager` field
 * (highest authority), else a root lockfile, else `npm` (universal fallback).
 * Pure: `has(rel)` is the scan's root-aware existence probe, so detection spans
 * the repo root and any package subdir without re-reading the tree.
 */
export function pickPackageManager(
  field: string | undefined,
  has: (rel: string) => boolean,
): PackageManager {
  const name = field?.split("@")[0]?.trim();
  if (name === "bun" || name === "pnpm" || name === "yarn" || name === "npm") return name;
  if (has("bun.lock") || has("bun.lockb")) return "bun";
  if (has("pnpm-lock.yaml")) return "pnpm";
  if (has("yarn.lock")) return "yarn";
  if (has("package-lock.json")) return "npm";
  return "npm";
}

/** What {@link collectManifest} accumulates beyond deps + scripts. */
interface ManifestMeta {
  packageManager?: string;
  engines?: boolean;
  /** Every script value and the JSON of each `lint-staged` field — feeds `commandText`. */
  commands: string[];
}

/** Merges one package.json's deps + scripts (+ first packageManager) into the accumulators. */
function collectManifest(
  text: string,
  deps: Set<string>,
  scripts: Record<string, string>,
  meta: ManifestMeta,
) {
  let pkg: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
    packageManager?: string;
    engines?: Record<string, string>;
    "lint-staged"?: unknown;
  } = {};
  try {
    pkg = JSON.parse(text);
  } catch {
    // best-effort: malformed or unreadable package.json (findPackageRoots guarantees the file
    // exists): still a JS/TS repo, just no resolvable deps/scripts.
  }
  for (const d of Object.keys(pkg.dependencies ?? {})) deps.add(d);
  for (const d of Object.keys(pkg.devDependencies ?? {})) deps.add(d);
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    scripts[name] ??= cmd;
    meta.commands.push(String(cmd));
  }
  if (pkg["lint-staged"] !== undefined) meta.commands.push(JSON.stringify(pkg["lint-staged"]));
  meta.packageManager ??= pkg.packageManager;
  if (pkg.engines && Object.keys(pkg.engines).length) meta.engines = true;
}

/** `rel`'s capped text per root that has it, for each ESLint config file — what `readText` serves. */
async function readEslintConfigs(
  files: RepoFiles,
  probes: ProbeSurface,
): Promise<Map<string, string[]>> {
  const entries = await Promise.all(
    ESLINT_CONFIG_FILES.map(async (rel): Promise<[string, string[]]> => {
      const roots = probes.roots.filter((root) => probes.hasIn(root, rel));
      const texts = await Promise.all(
        roots.map((root) => readText(files, join(root, rel), READ_CAP)),
      );
      return [rel, texts.filter((t): t is string => t !== null)];
    }),
  );
  return new Map(entries);
}

const isLintStagedConfig = (n: string) =>
  n.startsWith(".lintstagedrc") || n.startsWith("lint-staged.config.");

/** The JS command text: manifest commands + lint-staged config files + each root's command corpus. */
async function readJsCommandText(
  files: RepoFiles,
  probes: ProbeSurface,
  manifestCommands: string[],
): Promise<string> {
  const lintStaged = probes.roots.flatMap((root) =>
    probes
      .ls(root, ".")
      .filter(isLintStagedConfig)
      .map((n) => join(root, n)),
  );
  const [corpus, configs] = await Promise.all([
    Promise.all(
      probes.roots.map((root) => commandCorpus(files, root, (sub) => probes.ls(root, sub))),
    ),
    Promise.all(lintStaged.map((f) => readText(files, f, READ_CAP))),
  ]);
  const texts = configs.filter((t): t is string => t !== null);
  return [...manifestCommands, ...texts, ...corpus.flat()].join("\n");
}

async function buildJsContext(files: RepoFiles, pkgRoots: string[]): Promise<RepoScan> {
  const deps = new Set<string>();
  const scripts: Record<string, string> = {};
  const meta: ManifestMeta = { commands: [] };
  const manifests = await Promise.all(
    pkgRoots.map((root) => readText(files, join(root, "package.json"))),
  );
  for (const text of manifests) collectManifest(text ?? "", deps, scripts, meta);

  const probes = await probeSurface(files, pkgRoots);
  const { has, glob, roots } = probes;
  const rootConfigs = roots.map((root) => join(root, "tsconfig.json"));
  const [tsconfigs, eslintText, commandText] = await Promise.all([
    Promise.all(rootConfigs.map((rel) => tsconfigStrictness(files, rel))),
    readEslintConfigs(files, probes),
    readJsCommandText(files, probes, meta.commands),
  ]);
  const pins: string[] = [];
  if (meta.packageManager) pins.push("packageManager");
  if (meta.engines) pins.push("engines");
  return {
    deps,
    scripts,
    has,
    glob,
    pm: pickPackageManager(meta.packageManager, has),
    pins,
    readText: (rel) => {
      const texts = eslintText.get(rel);
      if (!texts) throw new Error(`readiness: readText(${rel}) was not precomputed`);
      return texts;
    },
    tsconfigs: mergeTsconfigs(rootConfigs, tsconfigs),
    commandText,
  };
}

const jsProfile: EcosystemProfile<RepoScan> = {
  id: "js-ts",
  detectRoots: findPackageRoots,
  buildContext: buildJsContext,
  guardrails: GUARDRAILS,
  toolingLabel: (id) => TOOLING_LABEL[id],
  churnPlain: (id) => CHURN_PLAIN[id],
  installSteps: (s, id) => INSTALL_STEPS[id](PM_VERBS[s.pm]),
  prescriptionNote: (s, id) => PRESCRIPTION_NOTE[id]?.(s) ?? [],
  trailingNote: () => `
## Ignore Shepherd's session artifacts in your formatter

Shepherd writes \`${SHEPHERD_IGNORE_GLOB}\` scratch files into your worktree, hidden
locally via \`.git/info/exclude\` — which Prettier does NOT read. So if you run
Prettier, add \`${SHEPHERD_IGNORE_GLOB}\` to your \`.prettierignore\` (run
\`echo '${SHEPHERD_IGNORE_GLOB}' >> .prettierignore\`), or it will reformat Shepherd's
artifacts. \`.gitignore\` alone is not reliable here.
`,
  toolchainPins: (s) => s.pins,
};

// ══ Rust profile ═══════════════════════════════════════════════════════════════

/** The Rust guardrail subset — rustc is the always-present type-checker and Rust has no lint-staged norm. */
type RustGuardrailId = Exclude<
  ProfileGuardrailId,
  "type_checker" | "ts_strict" | "lint_staged" | "env_schema" | "swallowed_errors"
>;

/**
 * Rust inspection context. rustfmt/clippy are rustup components (not manifest deps), so
 * usage is proven by scanning a bounded command corpus — the hook scripts, CI workflows,
 * Makefile/justfile and Cargo.toml — rather than a dependency list. `devDeps` is a loose
 * parse of Cargo.toml's `[dev-dependencies]`, enough to spot cargo-husky.
 */
interface RustScan extends FileScan {
  /** True when the bounded command corpus matches `re`. */
  corpus: (re: RegExp) => boolean;
  devDeps: Set<string>;
  /** True when a root's Cargo.toml declares lint levels (`[lints]`, `[workspace.lints]`, `lints.workspace`). */
  lintsTable: boolean;
}

/** A Cargo.toml lint-level declaration: a `[lints]`/`[workspace.lints]` table (or a sub-table), or a
 *  `lints…=` key such as a member crate's `lints.workspace = true`. */
const CARGO_LINTS = /^\s*(?:\[(?:workspace\.)?lints(?:\.[\w-]+)?\]|lints(?:\.[\w-]+)*\s*=)/m;

function findCargoRoots(files: RepoFiles, deep: boolean): Promise<string[]> {
  return findManifestRoots(files, "Cargo.toml", (n) => n !== "target", deep);
}

/** Loose parse of a Cargo.toml `[dev-dependencies]` table — dep names only. */
function cargoDevDeps(toml: string): string[] {
  const body = toml.match(/\[dev-dependencies\]([\s\S]*?)(?:\n\[|$)/)?.[1] ?? "";
  const names: string[] = [];
  for (const m of body.matchAll(/^\s*([A-Za-z0-9_-]+)\s*=/gm)) if (m[1]) names.push(m[1]);
  return names;
}

/** The whole text of `rel`, or `""` when it isn't a readable regular file. */
async function readFileSafe(files: RepoFiles, rel: string): Promise<string> {
  return (await readText(files, rel)) ?? "";
}

/**
 * The stack-independent command corpus of one root, read in a fixed order: hook scripts, CI
 * workflows, Makefile/justfile, lefthook. `ls` is that root's precomputed dir listing.
 */
function commandCorpus(
  files: RepoFiles,
  base: string,
  ls: (subdir: string) => string[],
): Promise<string[]> {
  const paths: string[] = [];
  for (const hookDir of [".githooks", ".husky"])
    for (const n of ls(hookDir)) paths.push(join(base, hookDir, n));
  for (const n of ls(".github/workflows"))
    if (n.endsWith(".yml") || n.endsWith(".yaml")) paths.push(join(base, ".github/workflows", n));
  for (const f of ["Makefile", "justfile", "lefthook.yml", "lefthook.yaml"])
    paths.push(join(base, f));
  return Promise.all(paths.map((p) => readFileSafe(files, p)));
}

async function buildRustContext(files: RepoFiles, crateRoots: string[]): Promise<RustScan> {
  const probes = await probeSurface(files, crateRoots);
  const { has, glob, roots } = probes;

  // Bounded command corpus + Cargo.toml (which also yields the dev-deps), per crate root
  // (+ the repo root). rustfmt/clippy are rustup components, so usage is proven by scanning these.
  const perRoot = await Promise.all(
    roots.map(async (root) => {
      const [cmds, cargo] = await Promise.all([
        commandCorpus(files, root, (sub) => probes.ls(root, sub)),
        readFileSafe(files, join(root, "Cargo.toml")),
      ]);
      return { cmds, cargo };
    }),
  );
  const chunks: string[] = [];
  const devDeps = new Set<string>();
  for (const { cmds, cargo } of perRoot) {
    chunks.push(...cmds, cargo);
    for (const d of cargoDevDeps(cargo)) devDeps.add(d);
  }
  const text = chunks.join("\n");
  const corpus = (re: RegExp) => re.test(text);
  const lintsTable = perRoot.some(({ cargo }) => CARGO_LINTS.test(cargo));
  return { has, glob, corpus, devDeps, lintsTable };
}

const detectRustLinter = (s: RustScan): string[] => {
  const ev: string[] = [];
  if (s.has("clippy.toml") || s.has(".clippy.toml")) ev.push("clippy config");
  if (s.corpus(/clippy/)) ev.push("clippy");
  return ev;
};

/**
 * Rust guardrails. Shared weights with the JS baseline for the same ids so scores are
 * comparable; `type_checker`/`lint_staged` are intentionally absent (rustc is implicit,
 * no staged-subset norm). `git_hooks` is stage-agnostic; `pre_push_ci` matches only the
 * pre-push stage — exactly like JS, so a pre-commit-only repo scores git_hooks present
 * but pre_push_ci absent.
 */
export const RUST_GUARDRAILS: GuardrailDef<RustScan>[] = [
  {
    id: "pre_push_ci",
    weight: 10,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".githooks/pre-push")) ev.push(".githooks/pre-push");
      if (s.has(".husky/pre-push")) ev.push(".husky/pre-push");
      if ((s.has("lefthook.yml") || s.has("lefthook.yaml")) && s.corpus(/pre-push/))
        ev.push("lefthook (pre-push)");
      return ev;
    },
  },
  {
    id: "git_hooks",
    weight: 9,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".githooks")) ev.push(".githooks/");
      if (s.has(".husky")) ev.push(".husky/");
      if (s.has("lefthook.yml") || s.has("lefthook.yaml")) ev.push("lefthook");
      if (s.has(".pre-commit-config.yaml")) ev.push("pre-commit");
      if (s.devDeps.has("cargo-husky")) ev.push("cargo-husky");
      return ev;
    },
  },
  {
    id: "linter",
    weight: 8,
    since: "baseline",
    detect: detectRustLinter,
  },
  {
    // #4153: warnings must fail clippy, via `-D warnings` (RUSTFLAGS counts) or declared lint levels.
    id: "lint_strictness",
    weight: 5,
    since: "2.9.0",
    applies: (s) => detectRustLinter(s).length > 0,
    detect: (s) => {
      const ev: string[] = [];
      if (s.corpus(/-D\s*warnings|--deny[ =]warnings/)) ev.push("-D warnings");
      if (s.lintsTable) ev.push("Cargo.toml [lints]");
      return ev;
    },
  },
  {
    id: "formatter",
    weight: 8,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has("rustfmt.toml") || s.has(".rustfmt.toml")) ev.push("rustfmt config");
      if (s.corpus(/cargo fmt|rustfmt/)) ev.push("rustfmt");
      return ev;
    },
  },
  {
    id: "test_runner",
    weight: 8,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.corpus(/cargo (?:test|nextest)/)) ev.push("cargo test");
      else if (s.has("tests")) ev.push("tests/");
      return ev;
    },
  },
  {
    id: "agent_instructions",
    weight: 8,
    since: "baseline",
    detect: detectAgentInstructions,
  },
  {
    id: "ci",
    weight: 6,
    since: "baseline",
    detect: detectCi,
  },
  {
    id: "dependency_automation",
    weight: 5,
    since: "baseline",
    detect: detectDependencyAutomation,
  },
  {
    id: "dependency_vuln_scan",
    weight: 4,
    since: "2.10.0",
    detect: (s) => detectVulnScan(s, s.corpus, RUST_AUDIT),
  },
  {
    id: "commit_lint",
    weight: 4,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has("cog.toml")) ev.push("cog.toml");
      if (s.has(".githooks/commit-msg") || s.has(".husky/commit-msg")) ev.push("commit-msg hook");
      if (s.corpus(/commitlint|cocogitto|\bcog\b/)) ev.push("commit-lint tool");
      return ev;
    },
  },
  {
    id: "issue_templates",
    weight: 4,
    since: "baseline",
    detect: detectIssueTemplates,
  },
  {
    id: "dead_code_audit",
    weight: 3,
    since: "baseline",
    // cargo-machete / cargo udeps only — cargo-deny is a license/advisory checker, not an unused-code audit.
    // `\+\S+` allows a toolchain selector, so `cargo +nightly udeps` (udeps is nightly-only) still matches.
    detect: (s) =>
      s.corpus(/cargo (?:\+\S+\s+)?(?:machete|udeps)/) ? ["cargo-machete/udeps"] : [],
  },
];

const rustProfile: EcosystemProfile<RustScan> = {
  id: "rust",
  detectRoots: findCargoRoots,
  buildContext: buildRustContext,
  guardrails: RUST_GUARDRAILS,
  toolingLabel: (id) => RUST_TOOLING_LABEL[id as RustGuardrailId],
  churnPlain: (id) => RUST_CHURN_PLAIN[id as RustGuardrailId],
  installSteps: (_s, id) => RUST_INSTALL_STEPS[id as RustGuardrailId](),
  prescriptionNote: (_s, id) => RUST_PRESCRIPTION_NOTE[id as RustGuardrailId]?.() ?? [],
  // rustfmt only formats .rs files in the crate, so Shepherd's scratch files are never touched — no note needed.
  trailingNote: () => "",
  toolchainPins: (s) =>
    ["rust-toolchain.toml", "rust-toolchain"].filter((f) => s.has(f)).slice(0, 1),
};

// ══ Swift profile ══════════════════════════════════════════════════════════════

/** The Swift guardrail subset — swiftc is the always-present type-checker and Swift has no lint-staged norm. */
type SwiftGuardrailId = Exclude<
  ProfileGuardrailId,
  "type_checker" | "ts_strict" | "lint_staged" | "env_schema" | "swallowed_errors"
>;

/** Swift inspection context. swift-format ships in the toolchain (not a manifest dep), so tool
 *  usage is proven by the bounded command corpus. `Package.swift` stays out of it: a dependency
 *  named `swift-format` doesn't prove the tool runs. */
interface SwiftScan extends FileScan {
  corpus: (re: RegExp) => boolean;
  /** Text of every root's `.swiftlint.yml`/`.swiftlint.yaml`, capped and joined. */
  swiftlintConfig: string;
}

const SWIFTLINT_CONFIGS = [".swiftlint.yml", ".swiftlint.yaml"];

function findSwiftRoots(files: RepoFiles, deep: boolean): Promise<string[]> {
  return findManifestRoots(
    files,
    "Package.swift",
    (n) => n !== "node_modules" && n !== "Pods",
    deep,
  );
}

async function buildSwiftContext(files: RepoFiles, packageRoots: string[]): Promise<SwiftScan> {
  const probes = await probeSurface(files, packageRoots);
  const { has, glob, roots } = probes;
  const swiftlintFiles = roots.flatMap((root) =>
    SWIFTLINT_CONFIGS.filter((f) => probes.hasIn(root, f)).map((f) => join(root, f)),
  );
  const [chunks, swiftlint] = await Promise.all([
    Promise.all(roots.map((root) => commandCorpus(files, root, (sub) => probes.ls(root, sub)))),
    Promise.all(swiftlintFiles.map((f) => readText(files, f, READ_CAP))),
  ]);
  const text = chunks.flat().join("\n");
  const swiftlintConfig = swiftlint.filter((t): t is string => t !== null).join("\n");
  return { has, glob, corpus: (re) => re.test(text), swiftlintConfig };
}

const detectSwiftLinter = (s: SwiftScan): string[] => {
  const ev: string[] = [];
  if (SWIFTLINT_CONFIGS.some((f) => s.has(f))) ev.push("swiftlint config");
  if (s.corpus(/swiftlint/)) ev.push("swiftlint");
  if (s.corpus(/swift[- ]format lint/)) ev.push("swift-format lint");
  return ev;
};

/** Swift guardrails. Weights match the other profiles for the same ids, so scores are comparable. */
export const SWIFT_GUARDRAILS: GuardrailDef<SwiftScan>[] = [
  {
    id: "pre_push_ci",
    weight: 10,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".githooks/pre-push")) ev.push(".githooks/pre-push");
      if (s.has(".husky/pre-push")) ev.push(".husky/pre-push");
      if ((s.has("lefthook.yml") || s.has("lefthook.yaml")) && s.corpus(/pre-push/))
        ev.push("lefthook (pre-push)");
      return ev;
    },
  },
  {
    id: "git_hooks",
    weight: 9,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".githooks")) ev.push(".githooks/");
      if (s.has(".husky")) ev.push(".husky/");
      if (s.has("lefthook.yml") || s.has("lefthook.yaml")) ev.push("lefthook");
      if (s.has(".pre-commit-config.yaml")) ev.push("pre-commit");
      return ev;
    },
  },
  {
    id: "linter",
    weight: 8,
    since: "baseline",
    detect: detectSwiftLinter,
  },
  {
    // #4153: warnings must fail the lint run — SwiftLint `strict: true`/`--strict`, or swift-format's `--strict`.
    id: "lint_strictness",
    weight: 5,
    since: "2.9.0",
    applies: (s) => detectSwiftLinter(s).length > 0,
    detect: (s) => {
      const ev: string[] = [];
      if (/^\s*strict:\s*true\b/m.test(s.swiftlintConfig)) ev.push("swiftlint strict: true");
      if (s.corpus(/swiftlint\b[^\n]{0,200}--strict/)) ev.push("swiftlint --strict");
      if (s.corpus(/swift[- ]format lint\b[^\n]{0,200}--strict/))
        ev.push("swift-format lint --strict");
      return ev;
    },
  },
  {
    id: "formatter",
    weight: 8,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".swift-format")) ev.push("swift-format config");
      if (s.has(".swiftformat")) ev.push("SwiftFormat config");
      if (s.corpus(/swift[- ]format|swiftformat/)) ev.push("swift-format");
      return ev;
    },
  },
  {
    id: "test_runner",
    weight: 8,
    since: "baseline",
    detect: (s) => {
      if (s.corpus(/swift test|xcodebuild\b[^\n]{0,500}\btest\b/)) return ["swift test"];
      return s.has("Tests") ? ["Tests/"] : [];
    },
  },
  {
    id: "agent_instructions",
    weight: 8,
    since: "baseline",
    detect: detectAgentInstructions,
  },
  {
    id: "ci",
    weight: 6,
    since: "baseline",
    detect: detectCi,
  },
  {
    id: "dependency_automation",
    weight: 5,
    since: "baseline",
    detect: detectDependencyAutomation,
  },
  {
    id: "dependency_vuln_scan",
    weight: 4,
    since: "2.10.0",
    detect: (s) => detectVulnScan(s, s.corpus),
  },
  {
    id: "commit_lint",
    weight: 4,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has("cog.toml")) ev.push("cog.toml");
      if (s.has(".githooks/commit-msg") || s.has(".husky/commit-msg")) ev.push("commit-msg hook");
      if (s.corpus(/commitlint|cocogitto|\bcog\b/)) ev.push("commit-lint tool");
      return ev;
    },
  },
  {
    id: "issue_templates",
    weight: 4,
    since: "baseline",
    detect: detectIssueTemplates,
  },
  {
    id: "dead_code_audit",
    weight: 3,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".periphery.yml")) ev.push("periphery config");
      if (s.corpus(/periphery scan/)) ev.push("periphery");
      return ev;
    },
  },
];

const swiftProfile: EcosystemProfile<SwiftScan> = {
  id: "swift",
  detectRoots: findSwiftRoots,
  buildContext: buildSwiftContext,
  guardrails: SWIFT_GUARDRAILS,
  toolingLabel: (id) => SWIFT_TOOLING_LABEL[id as SwiftGuardrailId],
  churnPlain: (id) => SWIFT_CHURN_PLAIN[id as SwiftGuardrailId],
  installSteps: (_s, id) => SWIFT_INSTALL_STEPS[id as SwiftGuardrailId](),
  prescriptionNote: (_s, id) => SWIFT_PRESCRIPTION_NOTE[id as SwiftGuardrailId]?.() ?? [],
  // swift-format only touches .swift files, so Shepherd's scratch files are never reformatted.
  trailingNote: () => "",
  // `// swift-tools-version` is a required minimum every package has, so it pins nothing.
  toolchainPins: (s) => (s.has(".swift-version") ? [".swift-version"] : []),
};

// ══ Python profile ═════════════════════════════════════════════════════════════

/** The Python guardrail subset: the house stack's tools (uv, ruff, ty, pytest, vulture, prek). */
type PythonGuardrailId = Exclude<
  ProfileGuardrailId,
  | "ts_strict"
  | "lint_staged"
  | "env_schema"
  | "swallowed_errors"
  | "commit_lint"
  | "lint_strictness"
>;

/** The checks a Python project's CI `quality` job runs, in order (#4415). */
export const PYTHON_VERIFY_STEPS = [
  "uv sync --locked",
  "uv run ruff check",
  "uv run ruff format --check",
  "uv run ty check",
  "uv run pytest",
  "uv run vulture",
] as const;
/** The same checks without the test suite: what the pre-push hook runs. */
export const PYTHON_PRE_PUSH_STEPS = PYTHON_VERIFY_STEPS.filter((c) => c !== "uv run pytest");

const PRE_COMMIT_CONFIGS = [".pre-commit-config.yaml", ".pre-commit-config.yml"];

/** Python inspection context. Tools are dev deps run through `uv run`, so usage is proven by the
 *  command corpus (hooks, CI, Makefile/justfile, the prek/pre-commit config). `pyproject.toml` is
 *  kept apart: a dependency named pytest or vulture doesn't prove it runs, only its `[tool.*]`
 *  tables count as configuration. */
interface PythonScan extends FileScan {
  corpus: (re: RegExp) => boolean;
  /** True when a root's pyproject.toml has the `[tool.<name>]` table (or a sub-table). */
  toolTable: (name: string) => boolean;
}

function findPyprojectRoots(files: RepoFiles, deep: boolean): Promise<string[]> {
  const skip = new Set(["node_modules", "venv", "__pycache__"]);
  return findManifestRoots(files, "pyproject.toml", (n) => !skip.has(n), deep);
}

async function buildPythonContext(files: RepoFiles, projectRoots: string[]): Promise<PythonScan> {
  const probes = await probeSurface(files, projectRoots);
  const { has, glob, roots } = probes;
  const perRoot = await Promise.all(
    roots.map(async (root) => {
      const hookConfigs = PRE_COMMIT_CONFIGS.filter((f) => probes.hasIn(root, f));
      const [cmds, configs, pyproject] = await Promise.all([
        commandCorpus(files, root, (sub) => probes.ls(root, sub)),
        Promise.all(hookConfigs.map((f) => readFileSafe(files, join(root, f)))),
        readFileSafe(files, join(root, "pyproject.toml")),
      ]);
      return { cmds: [...cmds, ...configs], pyproject };
    }),
  );
  const text = perRoot.flatMap((r) => r.cmds).join("\n");
  const pyproject = perRoot.map((r) => r.pyproject).join("\n");
  const toolTable = (name: string) =>
    new RegExp(`^\\s*\\[tool\\.${name}(?:\\.[\\w.-]+)?\\]`, "m").test(pyproject);
  return { has, glob, corpus: (re) => re.test(text), toolTable };
}

/** Python guardrails. Weights match the other profiles for the same ids, so scores are comparable. */
export const PYTHON_GUARDRAILS: GuardrailDef<PythonScan>[] = [
  {
    id: "pre_push_ci",
    weight: 10,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".githooks/pre-push")) ev.push(".githooks/pre-push");
      if (s.has(".husky/pre-push")) ev.push(".husky/pre-push");
      if ((s.has("lefthook.yml") || s.has("lefthook.yaml")) && s.corpus(/pre-push/))
        ev.push("lefthook (pre-push)");
      if (PRE_COMMIT_CONFIGS.some((f) => s.has(f)) && s.corpus(/\bpre-push\b/))
        ev.push("prek/pre-commit (pre-push)");
      return ev;
    },
  },
  {
    id: "git_hooks",
    weight: 9,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.has(".githooks")) ev.push(".githooks/");
      if (s.has(".husky")) ev.push(".husky/");
      if (s.has("lefthook.yml") || s.has("lefthook.yaml")) ev.push("lefthook");
      if (PRE_COMMIT_CONFIGS.some((f) => s.has(f))) ev.push("prek/pre-commit");
      return ev;
    },
  },
  {
    id: "type_checker",
    weight: 9,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.corpus(/\bty check\b/)) ev.push("ty check");
      if (s.has("ty.toml") || s.toolTable("ty")) ev.push("ty config");
      if (s.corpus(/\bmypy\b/) || s.has("mypy.ini") || s.toolTable("mypy")) ev.push("mypy");
      if (
        s.corpus(/\b(?:based)?pyright\b/) ||
        s.has("pyrightconfig.json") ||
        s.toolTable("pyright")
      )
        ev.push("pyright");
      return ev;
    },
  },
  {
    id: "linter",
    weight: 8,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.corpus(/\bruff check\b|\bid:\s*ruff(?:-check)?\s*$/m)) ev.push("ruff check");
      if (s.has("ruff.toml") || s.has(".ruff.toml") || s.toolTable("ruff")) ev.push("ruff config");
      if (s.corpus(/\b(?:flake8|pylint)\b/)) ev.push("flake8/pylint");
      return ev;
    },
  },
  {
    id: "formatter",
    weight: 8,
    since: "baseline",
    detect: (s) => {
      const ev: string[] = [];
      if (s.corpus(/\bruff[ -]format\b/)) ev.push("ruff format");
      if (s.corpus(/\bblack\b/) || s.toolTable("black")) ev.push("black");
      return ev;
    },
  },
  {
    id: "test_runner",
    weight: 8,
    since: "baseline",
    detect: (s) => {
      if (s.corpus(/\bpytest\b/)) return ["pytest"];
      return s.has("tests") ? ["tests/"] : [];
    },
  },
  {
    id: "agent_instructions",
    weight: 8,
    since: "baseline",
    detect: detectAgentInstructions,
  },
  {
    id: "ci",
    weight: 6,
    since: "baseline",
    detect: detectCi,
  },
  {
    id: "dependency_automation",
    weight: 5,
    since: "baseline",
    detect: detectDependencyAutomation,
  },
  {
    id: "dependency_vuln_scan",
    weight: 4,
    since: "2.10.0",
    detect: (s) => detectVulnScan(s, s.corpus, [[/pip-audit/, "pip-audit"]]),
  },
  {
    id: "issue_templates",
    weight: 4,
    since: "baseline",
    detect: detectIssueTemplates,
  },
  {
    id: "dead_code_audit",
    weight: 3,
    since: "baseline",
    // Only a vulture that runs counts — a `[tool.vulture]` table alone audits nothing.
    detect: (s) => (s.corpus(/\bvulture\b/) ? ["vulture"] : []),
  },
];

const pythonProfile: EcosystemProfile<PythonScan> = {
  id: "python",
  detectRoots: findPyprojectRoots,
  buildContext: buildPythonContext,
  guardrails: PYTHON_GUARDRAILS,
  toolingLabel: (id) => PYTHON_TOOLING_LABEL[id as PythonGuardrailId],
  churnPlain: (id) => PYTHON_CHURN_PLAIN[id as PythonGuardrailId],
  installSteps: (_s, id) => PYTHON_INSTALL_STEPS[id as PythonGuardrailId](),
  prescriptionNote: (_s, id) => PYTHON_PRESCRIPTION_NOTE[id as PythonGuardrailId]?.() ?? [],
  // ruff format only touches Python files, so Shepherd's scratch files are never reformatted.
  trailingNote: () => "",
  toolchainPins: (s) => (s.has(".python-version") ? [".python-version"] : []),
};

// ══ Shared detection / scoring plumbing ════════════════════════════════════════════

/** First-level, non-hidden subdirectory names of `rel` that pass `keep`; [] when unreadable. */
async function childDirs(
  files: RepoFiles,
  rel: string,
  keep: (name: string) => boolean,
): Promise<string[]> {
  return (await files.list(rel))
    .filter((e) => e.isDir && !e.name.startsWith(".") && keep(e.name))
    .map((e) => e.name);
}

/** True when `rel` resolves to something (symlinks followed, like `existsSync`). */
async function exists(files: RepoFiles, rel: string): Promise<boolean> {
  return (await files.kind(rel)) !== null;
}

/** `rels` that have `manifest`, sorted. */
async function withManifest(files: RepoFiles, rels: string[], manifest: string): Promise<string[]> {
  const hits = await Promise.all(rels.map((rel) => exists(files, join(rel, manifest))));
  return rels.filter((_, i) => hits[i]).sort();
}

/**
 * Repo-relative manifest roots. Shallow: `""` when the root has `manifest`, else first-level
 * subdirectories with one. `deep` (#3107): second-level ones only (`apps/web`) — the caller runs
 * it only after EVERY profile missed shallow, so a repo matched at the root or one level down by
 * any ecosystem keeps exactly the profile and roots it always had (a root Cargo.toml beside
 * `editors/code/package.json` stays rust). `keep` excludes ecosystem-specific noise dirs
 * (node_modules, target); hidden dirs are always excluded.
 */
async function findManifestRoots(
  files: RepoFiles,
  manifest: string,
  keep: (name: string) => boolean,
  deep: boolean,
): Promise<string[]> {
  if (!deep) {
    if (await exists(files, manifest)) return [""];
    return withManifest(files, await childDirs(files, ".", keep), manifest);
  }
  const level1 = await childDirs(files, ".", keep);
  const level2 = await Promise.all(
    level1.map(async (n) => (await childDirs(files, n, keep)).map((c) => `${n}/${c}`)),
  );
  return withManifest(files, level2.flat(), manifest);
}

/**
 * The only directories (relative to each root) the file probes look into. `has`/`glob` answer
 * from these listings, read once per scan; probing any other directory is a programming error
 * and throws, so a new detector path fails the tests instead of silently scoring absent.
 */
const PROBE_DIRS = [
  ".",
  ".github",
  ".github/workflows",
  ".github/ISSUE_TEMPLATE",
  ".gitlab/issue_templates",
  ".husky",
  ".githooks",
];

/** The precomputed, root-aware probe surface of one scan. */
interface ProbeSurface extends FileScan {
  /** Effective search list: the repo root plus each manifest root. */
  roots: string[];
  /** Entry names of `subdir` (one of {@link PROBE_DIRS}) under `root`; [] when missing. */
  ls: (root: string, subdir: string) => string[];
  /** True when `rel` exists under `root` (per its parent dir's listing). */
  hasIn: (root: string, rel: string) => boolean;
}

/** Entry names of `rel`, or [] when it is missing, unreadable or not a directory. */
async function listDir(files: RepoFiles, rel: string): Promise<string[]> {
  return (await files.list(rel)).map((e) => e.name);
}

/**
 * Root-aware file probes: repo-level markers (.husky, .github/workflows, CLAUDE.md) live at
 * the root, so `has`/`glob` span the repo root plus each manifest subdir. Every listing is read
 * here, async; the returned probes are sync lookups. A dangling symlink counts as present.
 */
async function probeSurface(files: RepoFiles, manifestRoots: string[]): Promise<ProbeSurface> {
  const roots = manifestRoots[0] === "" ? manifestRoots : ["", ...manifestRoots];
  const listings = new Map(
    await Promise.all(
      roots.map(async (root): Promise<[string, Map<string, string[]>]> => {
        const lists = await Promise.all(PROBE_DIRS.map((sub) => listDir(files, join(root, sub))));
        return [root, new Map(PROBE_DIRS.map((sub, i) => [sub, lists[i] ?? []]))];
      }),
    ),
  );
  const ls = (root: string, subdir: string) => {
    const names = listings.get(root)?.get(subdir);
    if (!names) throw new Error(`readiness: ${subdir} under "${root}" is not a probed directory`);
    return names;
  };
  const hasIn = (root: string, rel: string) => ls(root, dirname(rel)).includes(basename(rel));
  const has = (rel: string) => roots.some((root) => hasIn(root, rel));
  const glob = (subdir: string, test: (name: string) => boolean) => {
    const names = new Set<string>();
    for (const root of roots) for (const n of ls(root, subdir).filter(test)) names.add(n);
    return [...names];
  };
  return { roots, ls, hasIn, has, glob };
}

// ══ Harness guardrails (#4594) ══════════════════════════════════════════════════
// File/config-level guardrails that are the same for every stack: the stop-gate entrypoint, the
// protected-path hold, a repo verify skill, a committed review policy and a secret-read deny.
// Partly Shepherd repo config, not files — so they run as one shared list beside each profile's.

/** The repo-config fields the harness guardrails read; absent fields mean the store defaults. */
export type ReadinessRepoConfig = Partial<
  Pick<RepoConfig, "checkCommand" | "protectedPathsEnabled" | "protectedPaths">
>;

/** What the harness guardrails read, gathered async once per analysis. */
interface HarnessScan {
  checkCommand: string | null;
  /** `scripts/check.sh` exists — the stop gate's fallback (`resolveCheckCommand`). */
  checkScript: boolean;
  /** Protected-path globs in force; [] when the hold is off. */
  protectedPaths: string[];
  /** `.claude/skills/<dir>` entries that hold a SKILL.md. */
  skillDirs: string[];
  /** The committed review policy on the default branch, e.g. `REVIEW.md (origin/main)`, or null. */
  reviewPolicy: string | null;
  /** `permissions.deny` of the project `.claude/settings.json`; null when missing or unparseable. */
  settingsDeny: string[] | null;
  /** The committed shell pre-push hook; null when there is none to judge or no CI beside it. */
  prePush: { path: string; runsTests: boolean } | null;
  /** Judged PR workflows, by whether a new push cancels the older run; null when none is judged. */
  prRuns: { superseding: string[]; piling: string[] } | null;
}

const HARNESS_IDS: ReadonlySet<GuardrailId> = new Set<HarnessGuardrailId>([
  "check_entrypoint",
  "protected_paths",
  "verify_skill",
  "review_md",
  "secret_read_deny",
  "light_pre_push",
  "pr_supersede",
]);

function isHarnessGuardrail(id: GuardrailId): id is HarnessGuardrailId {
  return HARNESS_IDS.has(id);
}

/** Skill dirs under `.claude/skills` that hold a SKILL.md. */
async function skillDirsWithSkill(files: RepoFiles): Promise<string[]> {
  const root = ".claude/skills";
  const names = await listDir(files, root);
  const hits = await Promise.all(names.map((n) => exists(files, join(root, n, "SKILL.md"))));
  return names.filter((_, i) => hits[i]);
}

/** The first non-empty review policy committed on the default branch (the critic reads the base
 *  commit, never the working tree): from the scanned commit, or for a checkout scan from
 *  `origin/<default>` when resolvable, else `HEAD`. */
async function committedReviewPolicy(files: RepoFiles): Promise<string | null> {
  if (files.ref !== null) {
    for (const file of REVIEW_POLICY_FILES)
      if ((await readText(files, file))?.trim()) return `${file} (${files.ref})`;
    return null;
  }
  const { dir } = files;
  const branch = await resolveDefaultBranch(dir, {});
  const ref = branch ? `origin/${branch}` : "HEAD";
  for (const file of REVIEW_POLICY_FILES) {
    try {
      const { stdout } = await execGit(["show", `${ref}:${file}`], {
        cwd: dir,
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      });
      if (stdout.trim()) return `${file} (${ref})`;
    } catch {
      // best-effort: absent on that ref, or not a git repo — try the next candidate
    }
  }
  return null;
}

/** `permissions.deny` strings of the project settings, or null when missing/unparseable. */
async function settingsDenyRules(files: RepoFiles): Promise<string[] | null> {
  const text = await readText(files, ".claude/settings.json", READ_CAP);
  if (text === null) return null;
  try {
    const deny = (JSON.parse(text) as { permissions?: { deny?: unknown } })?.permissions?.deny;
    return Array.isArray(deny) ? deny.filter((r): r is string => typeof r === "string") : [];
  } catch {
    return null; // unparseable settings deny nothing
  }
}

/** Shell hooks the repo commits, in the order they are looked for. */
const PRE_PUSH_HOOKS = [".husky/pre-push", ".githooks/pre-push"];

/** Files one hook may lead through before the scan gives up on judging it. */
const HOOK_FILE_BUDGET = 40;

/** Whether hook `text` starts a test suite, following package and shell scripts; null when that
 *  takes more than {@link HOOK_FILE_BUDGET} files or a script computes a directory or script path. The classifier reads files synchronously, so each
 *  pass notes the files it lacked and the next one has them. Only a pass that lacked nothing counts:
 *  without a package's own package.json, its scripts resolve against the parent's. */
async function hookRunsTests(files: RepoFiles, text: string): Promise<boolean | null> {
  const root = "/repo"; // stands for the repo root: the files may come from a commit, not a disk
  const texts = new Map<string, string | null>();
  for (;;) {
    const missing = new Set<string>();
    const runs = runsTestSuite(text, root, (path) => {
      if (!path.startsWith(`${root}/`)) return null;
      const known = texts.get(path);
      if (known === undefined) missing.add(path);
      return known ?? null;
    });
    if (missing.size === 0) return runs;
    if (texts.size + missing.size > HOOK_FILE_BUDGET) return null;
    await Promise.all(
      [...missing].map(async (path) => {
        texts.set(path, await readText(files, path.slice(root.length + 1), READ_CAP));
      }),
    );
  }
}

/** The pre-push hook `light_pre_push` judges. Null without a CI config, where the hook is the only
 *  gate, without a shell hook (lefthook and prek configs, or another interpreter's script), and
 *  when the hook can't be judged (see {@link hookRunsTests}). */
async function scanPrePush(files: RepoFiles): Promise<HarnessScan["prePush"]> {
  const [workflows, gitlab, ...texts] = await Promise.all([
    listDir(files, ".github/workflows"),
    exists(files, ".gitlab-ci.yml"),
    ...PRE_PUSH_HOOKS.map((h) => readText(files, h, READ_CAP)),
  ]);
  if (!gitlab && !workflows.some((n) => /\.ya?ml$/.test(n))) return null;
  const i = texts.findIndex((t) => t !== null);
  const path = PRE_PUSH_HOOKS[i];
  const text = texts[i];
  if (path === undefined || text == null) return null;
  if (text.startsWith("#!") && !/^#!.*\b(?:ba|z|da|k)?sh\b/.test(text)) return null;
  const runsTests = await hookRunsTests(files, text);
  return runsTests === null ? null : { path, runsTests };
}

/** Cap on one workflow file. A longer one isn't judged: the cut could hide its `concurrency`. */
const WORKFLOW_CAP = 256 * 1024;

/** File names the check may name. They end up in an agent's prompt, so nothing that could read as
 *  text or markup gets through. */
const WORKFLOW_NAME = /^[\w.-]+\.ya?ml$/;

/** Sorts the repo's PR workflows by {@link cancelsOlderPrRun}; the ones it leaves out are dropped. */
async function scanPrRuns(files: RepoFiles): Promise<HarnessScan["prRuns"]> {
  const dir = ".github/workflows";
  const names = (await listDir(files, dir)).filter((n) => WORKFLOW_NAME.test(n));
  const superseding: string[] = [];
  const piling: string[] = [];
  await Promise.all(
    names.map(async (n) => {
      const raw = await files.read(`${dir}/${n}`, WORKFLOW_CAP + 1);
      if (!raw || raw.length > WORKFLOW_CAP) return;
      const verdict = cancelsOlderPrRun(raw.toString("utf8"));
      if (verdict !== null) (verdict ? superseding : piling).push(`${dir}/${n}`);
    }),
  );
  if (!superseding.length && !piling.length) return null;
  return { superseding: superseding.sort(), piling: piling.sort() };
}

async function scanHarness(files: RepoFiles, cfg: ReadinessRepoConfig): Promise<HarnessScan> {
  const [checkScript, skillDirs, reviewPolicy, settingsDeny, prePush, prRuns] = await Promise.all([
    exists(files, "scripts/check.sh"),
    skillDirsWithSkill(files),
    committedReviewPolicy(files),
    settingsDenyRules(files),
    scanPrePush(files),
    scanPrRuns(files),
  ]);
  const holdOn = cfg.protectedPathsEnabled !== false;
  return {
    checkCommand: cfg.checkCommand ?? null,
    checkScript,
    protectedPaths: holdOn
      ? effectiveProtectedPaths({
          checkCommand: cfg.checkCommand ?? null,
          protectedPaths: cfg.protectedPaths ?? null,
        })
      : [],
    skillDirs,
    reviewPolicy,
    settingsDeny,
    prePush,
    prRuns,
  };
}

/** Env files a secret-read deny must cover: the base file and a variant. */
const ENV_PROBES = [".env", ".env.local"];
/** Typical secret files; a deny must cover at least one. */
const SECRET_PROBES = ["secrets/api-key", "server.pem", "server.key", "id_rsa", "credentials.json"];

/** The path glob of a `Read(...)` rule, relative to the repo; null for other tools or `~/`. */
function readRuleGlob(rule: string): string | null {
  const m = /^Read\((.+)\)$/.exec(rule.trim());
  if (!m?.[1] || m[1].startsWith("~")) return null;
  return m[1].replace(/^(?:\.\/|\/\/?)/, "");
}

/** Whether a `Read(...)` glob covers `path`. A slash-free glob matches at any depth (gitignore). */
function globCovers(glob: string, path: string): boolean {
  const target = glob.includes("/") ? path : basename(path);
  return globToRegExp(glob).test(target);
}

/** The deny rules covering any of `probes`. */
function rulesCovering(rules: string[], probes: string[], all: boolean): string[] {
  const globs = rules.flatMap((r) => {
    const g = readRuleGlob(r);
    return g ? [[r, g] as const] : [];
  });
  const hit = (p: string) => globs.filter(([, g]) => globCovers(g, p)).map(([r]) => r);
  const perProbe = probes.map(hit);
  if (all ? perProbe.some((h) => !h.length) : !perProbe.some((h) => h.length)) return [];
  return [...new Set(perProbe.flat())];
}

const detectSecretReadDeny = (s: HarnessScan): string[] => {
  if (!s.settingsDeny) return [];
  const env = rulesCovering(s.settingsDeny, ENV_PROBES, true);
  const secrets = rulesCovering(s.settingsDeny, SECRET_PROBES, false);
  return env.length && secrets.length ? [...new Set([...env, ...secrets])] : [];
};

/** Harness guardrails, shared by every profile so their weights match everywhere. */
export const HARNESS_GUARDRAILS: GuardrailDef<HarnessScan, HarnessGuardrailId>[] = [
  {
    id: "check_entrypoint",
    weight: 8,
    since: "2.11.0",
    detect: (s) =>
      s.checkCommand
        ? [`checkCommand \`${s.checkCommand}\``]
        : s.checkScript
          ? ["scripts/check.sh"]
          : [],
  },
  { id: "secret_read_deny", weight: 6, since: "2.11.0", detect: detectSecretReadDeny },
  {
    id: "verify_skill",
    weight: 6,
    since: "2.11.0",
    detect: (s) =>
      s.skillDirs.filter((d) => /verif/i.test(d)).map((d) => `.claude/skills/${d}/SKILL.md`),
  },
  {
    id: "protected_paths",
    weight: 5,
    since: "2.11.0",
    detect: (s) => (s.protectedPaths.length ? [`hold on (${s.protectedPaths.length} paths)`] : []),
  },
  {
    id: "review_md",
    weight: 4,
    since: "2.11.0",
    detect: (s) => (s.reviewPolicy ? [s.reviewPolicy] : []),
  },
  {
    // The anti-pattern: a hook that repeats CI's test suites on every push. Absent = it does.
    id: "light_pre_push",
    weight: 6,
    since: "2.13.0",
    applies: (s) => s.prePush !== null,
    detect: (s) =>
      s.prePush && !s.prePush.runsTests ? [`${s.prePush.path} runs no test suite`] : [],
  },
  {
    // Saves runner time, protects no code: the lowest weight.
    id: "pr_supersede",
    weight: 3,
    since: "2.13.0",
    applies: (s) => s.prRuns !== null,
    detect: (s) => (s.prRuns && !s.prRuns.piling.length ? s.prRuns.superseding : []),
    offenders: (s) => s.prRuns?.piling ?? [],
  },
];

/** Short name per harness guardrail, used in the generated prescription (verbatim artifact). */
const HARNESS_TOOLING_LABEL: Record<HarnessGuardrailId, string> = {
  check_entrypoint: "One fast check entrypoint (`scripts/check.sh` or the repo's stop-gate check)",
  protected_paths: "The protected-path merge hold (operator step)",
  verify_skill: "A project verify skill (`.claude/skills/verify/SKILL.md`)",
  review_md: "A committed review policy (`REVIEW.md`)",
  secret_read_deny: "A secret-read deny in `.claude/settings.json`",
  light_pre_push: "A pre-push hook without test suites",
  pr_supersede: "PR workflows that cancel the older run on a new push",
};

/** Plain-text "back-and-forth this removes" per harness guardrail (verbatim artifact). */
export const HARNESS_CHURN_PLAIN: Record<HarnessGuardrailId, string> = {
  check_entrypoint:
    "without it Shepherd's stop gate has nothing to run, and an unattended agent stops with red lint or types that you find in CI or review.",
  protected_paths:
    "without it the merge train can land an agent's change to CI, agent config or the check script without you seeing it.",
  verify_skill:
    "without it an unattended agent never runs the project to check its change, and you find the broken flow by hand.",
  review_md:
    "without it the critic reviews against generic taste, and you repeat the same review comments on every PR.",
  secret_read_deny:
    "without it an agent can read `.env` or key files into its context, and from there into logs, prompts or a commit.",
  light_pre_push:
    "without it every push repeats the test suites CI runs anyway, and parallel sessions wait on each other or overload the machine.",
  pr_supersede:
    "without it every push to a PR leaves the older run going, which costs runner time and delays the run that counts.",
};

const VERIFY_SKILL_TEMPLATE_URL =
  "https://github.com/erwins-enkel/shepherd/blob/main/agent-skills/.claude/skills/shepherd-onboarding/references/verify-skill.md";

/** The workflow-level block that satisfies `pr_supersede` — shared with the bootstrap directive
 *  (#4742). Outside PRs the group is per commit and nothing is cancelled. */
export const PR_SUPERSEDE_CONCURRENCY = [
  "concurrency:",
  "  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}",
  "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
];

/** Prose guidance per harness guardrail (no install steps — all file or setting changes). */
const HARNESS_NOTE: Record<HarnessGuardrailId, string[]> = {
  check_entrypoint: [
    "Create an executable `scripts/check.sh` that runs the fast lint + type-check (+ affected tests) quietly and exits non-zero on failure; Shepherd's stop gate runs it before an unattended agent may stop.",
    'Or set the command in Shepherd → repo settings → "Stop gate check".',
  ],
  protected_paths: [
    "Operator step — an agent can't change this: turn on \"Hold PRs touching protected paths\" in Shepherd's repo settings and keep its list non-empty (the default covers `.github/**`, `.claude/**`, `scripts/check.sh` and acceptance tests).",
  ],
  verify_skill: [
    `Create \`.claude/skills/verify/SKILL.md\` from Shepherd's verify-skill template: ${VERIFY_SKILL_TEMPLATE_URL}`,
    "It must work from a fresh clone, with no screen, on test data only; unattended sessions run without Claude Code's built-in /verify.",
  ],
  review_md: [
    "Commit a `REVIEW.md` (or `.shepherd/review.md`) with the repo's standing review rules to the default branch; Shepherd's critic and plan reviewer apply it. Only the default-branch copy counts, so a PR can't rewrite the rules it is judged by.",
  ],
  secret_read_deny: [
    "Add to `.claude/settings.json` (merge with any existing deny list, and add the repo's own secret paths):",
    '  "permissions": { "deny": ["Read(./.env)", "Read(./.env.*)", "Read(./secrets/**)"] }',
  ],
  light_pre_push: [
    "Take test, database and end-to-end suites out of the pre-push hook, after checking that CI runs each of them; keep lint, type checks and consistency checks.",
  ],
  pr_supersede: [
    "Add at the top level of each workflow below (runs outside PRs are never cancelled):",
    ...PR_SUPERSEDE_CONCURRENCY.map((l) => `  ${l}`),
    "Leave a workflow alone where cancelling midway is unsafe, such as one that deploys.",
  ],
};

/** One adopt-list entry for a harness guardrail, shaped like {@link adoptLine}'s. */
function harnessAdoptLine(id: HarnessGuardrailId, offenders: string[] = []): string {
  const named = offenders.length ? [`Files: ${offenders.map((f) => `\`${f}\``).join(", ")}`] : [];
  const notes = [...HARNESS_NOTE[id], ...named].map((l) => `    ${l}`).join("\n");
  return `- ${HARNESS_TOOLING_LABEL[id]} — ${HARNESS_CHURN_PLAIN[id]}\n${notes}`;
}

/** Weighted percentage (0–100) of the present checks — never a hardcoded denominator. */
export function scoreOf(checks: Pick<GuardrailCheck, "present" | "weight">[]): number {
  const total = checks.reduce((s, c) => s + c.weight, 0);
  const got = checks.reduce((s, c) => s + (c.present ? c.weight : 0), 0);
  return total === 0 ? 0 : Math.round((100 * got) / total);
}

/** Runs a guardrail list against a scan context; conditional guardrails that don't apply drop out. */
function runGuardrails<Ctx, Id extends GuardrailId>(
  guardrails: GuardrailDef<Ctx, Id>[],
  ctx: Ctx,
): GuardrailCheck[] {
  return guardrails
    .filter((g) => g.applies?.(ctx) ?? true)
    .map((g) => {
      const evidence = g.detect(ctx);
      const present = evidence.length > 0;
      const offenders = present ? [] : (g.offenders?.(ctx) ?? []);
      const check = { id: g.id, present, weight: g.weight, evidence };
      return offenders.length ? { ...check, offenders } : check;
    });
}

/** The harness guardrails alone (#4597): same detectors as the scorecard, but for any repo — the
 *  profile path skips them when no manifest matches. */
export async function harnessChecks(
  dir: string,
  cfg?: ReadinessRepoConfig | null,
  files: RepoFiles = diskFiles(dir),
): Promise<GuardrailCheck[]> {
  return runGuardrails(HARNESS_GUARDRAILS, await scanHarness(files, cfg ?? {}));
}

/** Every guardrail id any profile or the harness list defines. */
export function isGuardrailId(id: unknown): id is GuardrailId {
  return [
    ...GUARDRAILS,
    ...RUST_GUARDRAILS,
    ...SWIFT_GUARDRAILS,
    ...PYTHON_GUARDRAILS,
    ...HARNESS_GUARDRAILS,
  ].some((g) => g.id === id);
}

/** One repo's scorecard plus what the cross-repo overview needs on top of it. */
export interface ReadinessScan {
  report: ReadinessReport;
  /** The release each of the repo's guardrails was introduced in. */
  since: ReadonlyMap<GuardrailId, GuardrailSince>;
  /** The to-install list narrowed to `ids` (those present are left out). */
  prescribe: (ids: ReadonlySet<GuardrailId>) => string;
  /** Short English name of a guardrail for this stack (verbatim artifact). */
  label: (id: GuardrailId) => string;
}

/** Runs one profile against `files`, or null when the repo isn't that ecosystem. */
async function runProfile<Ctx extends FileScan>(
  profile: EcosystemProfile<Ctx>,
  files: RepoFiles,
  deep: boolean,
  checkCommand: string | null,
  harness: () => Promise<HarnessScan>,
): Promise<ReadinessScan | null> {
  const roots = await profile.detectRoots(files, deep);
  if (roots.length === 0) return null;
  const ctx = await profile.buildContext(files, roots);
  const checks = [
    ...runGuardrails(profile.guardrails, ctx),
    ...runGuardrails(HARNESS_GUARDRAILS, await harness()),
  ];

  const present = (id: GuardrailId) => checks.find((c) => c.id === id)?.present ?? false;

  const defs = [...profile.guardrails, ...HARNESS_GUARDRAILS];
  return {
    since: new Map(defs.map((g) => [g.id, g.since])),
    prescribe: (ids) => generatePrescription(profile, ctx, checks, ids),
    label: (id) => (isHarnessGuardrail(id) ? HARNESS_TOOLING_LABEL[id] : profile.toolingLabel(id)),
    report: {
      applicable: true,
      ecosystem: profile.id,
      score: scoreOf(checks),
      checks,
      hasAgentInstructions: present("agent_instructions"),
      hasIssueTemplates: present("issue_templates"),
      claudeMd: generateClaudeMd(checkCommand),
      prescription: generatePrescription(profile, ctx, checks),
      issueTemplate: INTENT_ISSUE_TEMPLATE,
    },
  };
}

/** Profile precedence: js-ts then rust, shallow then deep; swift (shallow, deep) only after both
 *  missed, then python (shallow, deep) — so a repo with an older profile keeps it even beside a
 *  nearer `Package.swift` or `pyproject.toml`. */
async function firstProfile<T>(
  files: RepoFiles,
  run: <Ctx extends FileScan>(
    p: EcosystemProfile<Ctx>,
    files: RepoFiles,
    deep: boolean,
  ) => Promise<T | null>,
): Promise<T | null> {
  for (const deep of [false, true]) {
    const hit = (await run(jsProfile, files, deep)) ?? (await run(rustProfile, files, deep));
    if (hit) return hit;
  }
  for (const deep of [false, true]) {
    const hit = await run(swiftProfile, files, deep);
    if (hit) return hit;
  }
  for (const deep of [false, true]) {
    const hit = await run(pythonProfile, files, deep);
    if (hit) return hit;
  }
  return null;
}

/**
 * Selects the repo's ecosystem profile (js-ts first, so a mixed repo resolves to js-ts
 * and every currently-applicable repo is unchanged) and produces its scorecard, or a
 * not-applicable report when the repo matches no supported ecosystem. Scores the checkout unless
 * `files` names another source.
 */
export async function analyzeReadiness(
  dir: string,
  cfg?: ReadinessRepoConfig | null,
  files: RepoFiles = diskFiles(dir),
): Promise<ReadinessReport> {
  return (await scanReadiness(dir, cfg, files)).report;
}

/** {@link analyzeReadiness} plus per-guardrail metadata and a prescription for chosen checks. */
export async function scanReadiness(
  dir: string,
  cfg?: ReadinessRepoConfig | null,
  files: RepoFiles = diskFiles(dir),
): Promise<ReadinessScan> {
  // Same source as the stop gate: the repo's `checkCommand`, else `scripts/check.sh` when present.
  const check = await resolveCheckCommand(cfg?.checkCommand, "", (rel) => exists(files, rel));
  // Harness facts are gathered once, and only when a profile matches (git spawns are not free).
  let harness: Promise<HarnessScan> | null = null;
  const lazyHarness = () => (harness ??= scanHarness(files, cfg ?? {}));
  return (
    (await firstProfile(files, (p, f, deep) => runProfile(p, f, deep, check, lazyHarness))) ?? {
      since: new Map(),
      prescribe: () => "",
      label: (id) => id,
      report: {
        applicable: false,
        ecosystem: null,
        score: 0,
        checks: [],
        hasAgentInstructions: false,
        hasIssueTemplates: false,
        claudeMd: "",
        prescription: "",
        issueTemplate: "",
      },
    }
  );
}

/** The stack-agnostic guardrails (repo/forge configuration), scored without any manifest. */
export const AGNOSTIC_GUARDRAILS: GuardrailDef<FileScan>[] = [
  { id: "agent_instructions", weight: 8, since: "baseline", detect: detectAgentInstructions },
  { id: "ci", weight: 6, since: "baseline", detect: detectCi },
  { id: "dependency_automation", weight: 5, since: "baseline", detect: detectDependencyAutomation },
  { id: "issue_templates", weight: 4, since: "baseline", detect: detectIssueTemplates },
];

/** What the greenfield profile (#3107) reads from the ecosystem scan. */
export interface EcosystemScan {
  /** The matched ecosystem (js-ts first, as in {@link analyzeReadiness}), or null without a manifest. */
  ecosystem: Ecosystem | null;
  /** The profile's guardrail checks; without a manifest only the stack-agnostic ones. */
  checks: GuardrailCheck[];
  /** Committed toolchain pins (`packageManager`, `engines`, `rust-toolchain.toml`). */
  toolchainPins: string[];
}

async function scanProfile<Ctx extends FileScan>(
  profile: EcosystemProfile<Ctx>,
  files: RepoFiles,
  deep: boolean,
): Promise<EcosystemScan | null> {
  const roots = await profile.detectRoots(files, deep);
  if (roots.length === 0) return null;
  const ctx = await profile.buildContext(files, roots);
  return {
    ecosystem: profile.id,
    checks: runGuardrails(profile.guardrails, ctx),
    toolchainPins: profile.toolchainPins(ctx),
  };
}

/** The ecosystem scan behind the greenfield profile — same detection as {@link analyzeReadiness},
 *  plus the stack-agnostic checks for a repo without a manifest. Never executes repo code. */
export async function scanEcosystem(dir: string): Promise<EcosystemScan> {
  const files = diskFiles(dir);
  return (
    (await firstProfile(files, scanProfile)) ?? {
      ecosystem: null,
      checks: runGuardrails(AGNOSTIC_GUARDRAILS, await probeSurface(files, [""])),
      toolchainPins: [],
    }
  );
}

/** The section of the generated CLAUDE.md naming what no guardrail catches — shared verbatim with
 *  the bootstrap directive (#3109), which writes it into a new project's CLAUDE.md. */
export const GUARDRAIL_BLIND_SPOTS = `## What the guardrails can't catch

- **Fail closed.** Render error/unreachable paths as explicit failures; never let a
  swallowed error, empty result, or zero count masquerade as success. A swallowed-error
  lint rule catches only empty \`catch {}\` / \`.catch(() => {})\`; every other swallow is
  on you. *Why:* a failure that reads as success raises no alarm until something breaks.
- **Single source of truth.** Derive counts, totals, and dimensions from the data
  (array length, column count) — never hardcode a magic number. *Why:* a hardcoded number
  drifts silently when the data changes, and no check fails.
- **Keep names and comments honest.** When you change a function's behavior, update
  its name, doc comment, and inline comments to match. *Why:* the next agent trusts a
  stale comment over the code and builds on the wrong behavior.`;

/** One adopt-list entry: label, churn line, then the indented notes and `$ ` install steps. */
function adoptLine<Ctx extends FileScan>(
  profile: EcosystemProfile<Ctx>,
  ctx: Ctx,
  id: ProfileGuardrailId,
): string {
  const head = `- ${profile.toolingLabel(id)} — ${profile.churnPlain(id)}`;
  const lines = [
    ...profile.prescriptionNote(ctx, id),
    ...profile.installSteps(ctx, id).map((cmd) => `$ ${cmd}`),
  ];
  return lines.length ? `${head}\n${lines.map((l) => `    ${l}`).join("\n")}` : head;
}

/** A scan of a repo that has nothing yet — what a bootstrap (#3109) scaffolds into. */
const emptyScan = { has: () => false, glob: () => [] };

/** What fills the copied `ci.yml` (src/ci-template.ts), per ecosystem. */
const BOOTSTRAP_CI_STEPS: Record<Ecosystem, string> = {
  "js-ts":
    "static steps: lint, format check, type check and dead-code audit; test steps: tests and build.",
  rust: "static steps: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`; test steps: `cargo test`.",
  swift:
    "static steps: `swift format lint --strict -r Sources Tests`; test steps: `swift build`, `swift test`. " +
    "When the package targets Apple platforms, everything that needs macOS goes into the `#suite#` job on a macOS runner instead, because a macOS minute costs a multiple of a Linux one.",
  python: `static steps (astral-sh/setup-uv first): ${PYTHON_PRE_PUSH_STEPS.map((c) => `\`${c}\``).join(", ")}; test steps: ${PYTHON_VERIFY_STEPS.filter(
    (c) => !(PYTHON_PRE_PUSH_STEPS as readonly string[]).includes(c),
  )
    .map((c) => `\`${c}\``)
    .join(", ")}.`,
};

/** `profile` with the CI entries of a project that copied Shepherd's CI template. */
function forBootstrap<Ctx extends FileScan>(
  profile: EcosystemProfile<Ctx>,
  ecosystem: Ecosystem,
): EcosystemProfile<Ctx> {
  const notes: Partial<Record<ProfileGuardrailId, string[]>> = {
    ci: [
      `\`.github/workflows/ci.yml\` is the copied template. Fill its ${BOOTSTRAP_CI_STEPS[ecosystem]}`,
    ],
    dependency_vuln_scan: [
      "Already in the copied `ci.yml` (pull requests) and `vuln-scan.yml` (weekly). Add no other scan workflow.",
    ],
  };
  return {
    ...profile,
    prescriptionNote: (ctx, id) => notes[id] ?? profile.prescriptionNote(ctx, id),
    installSteps: (ctx, id) => (notes[id] ? [] : profile.installSteps(ctx, id)),
  };
}

/**
 * The complete guardrail adopt-list for a NEW project of `ecosystem` (#3109): every guardrail of
 * the profile, in leverage order, rendered as {@link generatePrescription} prescribes a missing one,
 * so both share one set of install steps. Only the CI entries differ ({@link forBootstrap}): a new
 * project copies its workflows from Shepherd's CI template instead of writing them.
 */
export function bootstrapGuardrailChecklist(ecosystem: Ecosystem, pm: PackageManager): string {
  if (ecosystem === "python") {
    const ctx: PythonScan = { ...emptyScan, corpus: () => false, toolTable: () => false };
    const profile = forBootstrap(pythonProfile, "python");
    return PYTHON_GUARDRAILS.map((g) => adoptLine(profile, ctx, g.id)).join("\n");
  }
  if (ecosystem === "swift") {
    const ctx: SwiftScan = { ...emptyScan, corpus: () => false, swiftlintConfig: "" };
    const profile = forBootstrap(swiftProfile, "swift");
    return SWIFT_GUARDRAILS.map((g) => adoptLine(profile, ctx, g.id)).join("\n");
  }
  if (ecosystem === "rust") {
    const ctx: RustScan = {
      ...emptyScan,
      corpus: () => false,
      devDeps: new Set(),
      lintsTable: false,
    };
    const profile = forBootstrap(rustProfile, "rust");
    return RUST_GUARDRAILS.map((g) => adoptLine(profile, ctx, g.id)).join("\n");
  }
  const ctx: RepoScan = {
    ...emptyScan,
    deps: new Set(),
    scripts: {},
    pm,
    pins: [],
    readText: () => [],
    tsconfigs: [],
    commandText: "",
  };
  const profile = forBootstrap(jsProfile, "js-ts");
  return GUARDRAILS.map((g) => adoptLine(profile, ctx, g.id)).join("\n");
}

/**
 * The generated CLAUDE.md snippet (#4592): only what the code can't show, every rule with a
 * one-line reason, plus the repo's exact check command when it has one. No top-level heading and
 * no tooling list — missing tooling is installed, not described ({@link generatePrescription}).
 *
 * The posture section is deliberately short (issue #2015): a target repo re-reads this file on
 * every turn of every session, so prose that restates the spawn prompt's engineering posture or
 * general judgement is pure cost. What survives is what fails QUIETLY — a swallowed error reading
 * as success, a hardcoded count drifting, a stale doc comment — none of which a gate fires on.
 * Returned verbatim — it's a generated artifact for the *target* repo, exempt from i18n.
 */
function generateClaudeMd(checkCommand: string | null): string {
  const check = checkCommand
    ? `## Before you stop

- Run \`${checkCommand}\` and fix every failure before you stop. *Why:* it is this repo's
  gate; in unattended sessions Shepherd's stop gate runs the same command and blocks the stop
  while it is red.

`
    : "";
  return `${check}${GUARDRAIL_BLIND_SPOTS}\n`;
}

/**
 * The to-install list: every missing guardrail, leverage-ranked, as {@link adoptLine} renders it,
 * plus the profile's trailing note. Fully profile-driven, so nothing JS-specific (e.g. a "prettier
 * + lint-staged" churn line) leaks into another stack's list. `""` when there is nothing to
 * install. `only` narrows it to those guardrails. Verbatim artifact, exempt from i18n.
 */
function generatePrescription<Ctx extends FileScan>(
  profile: EcosystemProfile<Ctx>,
  ctx: Ctx,
  checks: GuardrailCheck[],
  only?: ReadonlySet<GuardrailId>,
): string {
  const missing = checks
    .filter((c) => !c.present && (only?.has(c.id) ?? true))
    .sort((a, b) => b.weight - a.weight);
  const lines = missing
    .map((c) =>
      isHarnessGuardrail(c.id)
        ? harnessAdoptLine(c.id, c.offenders)
        : adoptLine(profile, ctx, c.id),
    )
    .join("\n");
  // The trailing note is about the formatter, so a narrowed list carries it only with that check.
  const note = !only || missing.some((c) => c.id === "formatter") ? profile.trailingNote(ctx) : "";
  return `${lines}\n${note}`.trim();
}

// ── JS/TS prescription tables (exported: consumed by the js-ts profile + tests) ──────

/** Short tool name per guardrail, used in the generated prescription (verbatim artifact). */
const TOOLING_LABEL: Record<ProfileGuardrailId, string> = {
  pre_push_ci: "A pre-push hook with CI's static checks (husky/lefthook)",
  git_hooks: "A git-hook manager (husky/lefthook/pre-commit)",
  type_checker: "A type-checker (tsc/mypy) in the hook",
  ts_strict: 'TypeScript strict mode (`"strict": true` in tsconfig.json)',
  linter: "A linter (eslint/ruff)",
  lint_strictness: "Strict lint: warnings fail the gate + house-specific rules",
  formatter: "A formatter (prettier/ruff fmt) + lint-staged",
  test_runner: "A test runner wired into CI",
  agent_instructions: "A CLAUDE.md/AGENTS.md house-rules file",
  ci: "A CI workflow",
  dependency_automation: "Dependency automation (Dependabot/Renovate)",
  dependency_vuln_scan: "A dependency vulnerability scan in CI (osv-scanner)",
  lint_staged: "lint-staged on staged files",
  commit_lint: "Conventional-commit lint (commitlint)",
  dead_code_audit: "A dead-code/complexity audit (fallow/knip)",
  issue_templates: "Intent-shaped issue templates",
  env_schema: "An env schema + drift audit (varlock)",
  swallowed_errors: "Swallowed-error lint rules (no-empty + a .catch() rule)",
};

/** Shared by every profile: the scan is stack-independent. */
const VULN_SCAN_CHURN =
  "without it an agent can add or keep a dependency with a known vulnerability or a known-malicious package, and you hear about it from an alert after merge.";

/** Plain-text "back-and-forth this removes" per guardrail (verbatim artifact). */
const CHURN_PLAIN: Record<ProfileGuardrailId, string> = {
  pre_push_ci:
    "without it the agent pushes red and waits on a human CI round-trip to learn what broke.",
  git_hooks: "without a hook manager, none of the checks below run automatically before a push.",
  type_checker:
    "without it you catch type errors in review that the agent could have caught itself.",
  ts_strict:
    "without it implicit any and unchecked null pass the type-checker, and you catch them in review.",
  linter: "without it you flag lint nits by hand instead of letting the gate do it.",
  lint_strictness:
    "without it agents scroll past warnings and house conventions live only in review comments; every bug class a rule bans is one the critic never has to catch.",
  formatter: "without it you hand-fix style in review; adopt prettier + lint-staged.",
  test_runner:
    "without tests in CI, regressions reach you instead of coming back to the agent as a red check.",
  agent_instructions: "without house rules, you re-explain the same posture in chat every task.",
  ci: "without CI, nothing independently re-checks what the agent self-reported.",
  dependency_automation:
    "without it dependency bumps pile up as manual busywork and stale-dep bugs reach you instead of an automated PR.",
  dependency_vuln_scan: VULN_SCAN_CHURN,
  lint_staged:
    "without it the whole tree is re-checked or skipped; staged-only keeps the hook fast.",
  commit_lint: "without it you correct commit message format by hand.",
  dead_code_audit: "without it dead exports and unused deps accrete and you spot them by eye.",
  issue_templates:
    "without them an issue reaches the agent as a one-liner and the session burns its first turns asking what you meant.",
  env_schema:
    "without it an agent adds an env var nobody declared or documented, and you find the gap when a deploy breaks.",
  swallowed_errors:
    "without them an agent's empty `catch {}` or `.catch(() => {})` turns a failure into silent success, and you find it when something quietly breaks.",
};

/** Dev-add + exec verbs per package manager (verbatim — feed the generated artifact). */
export const PM_VERBS: Record<PackageManager, { add: string; exec: string }> = {
  bun: { add: "bun add -d", exec: "bunx" },
  pnpm: { add: "pnpm add -D", exec: "pnpm dlx" },
  yarn: { add: "yarn add -D", exec: "yarn dlx" },
  npm: { add: "npm i -D", exec: "npx" },
};

/** Where the prescribed intent template goes. Shared verbatim by both profiles — the intake shape
 *  is stack-independent (issue #2158); the artifact itself rides on the report as `issueTemplate`. */
const ISSUE_TEMPLATE_NOTE = [
  "Create `.github/ISSUE_TEMPLATE/task.md` holding the intent template (Problem / Outcome / " +
    "Constraints / Non-goals / Open questions) so a drained issue arrives shaped; on GitLab use " +
    "`.gitlab/issue_templates/Task.md` with the same body and no front matter.",
];

/** The copy-paste ESLint snippet for `swallowed_errors` — selectors only, no type info needed. */
const SWALLOWED_ERRORS_NOTE = [
  "Detected by text-matching the ESLint config; verify these rules are on (`error`) for your source files.",
  "Add to your flat config's `rules` (merge with any existing `no-restricted-syntax` entries):",
  '  "no-empty": ["error", { allowEmptyCatch: false }],',
  '  "no-restricted-syntax": ["error", {',
  "    selector: \"CallExpression[callee.property.name='catch'] > :matches(ArrowFunctionExpression, FunctionExpression):matches([body.type='BlockStatement'][body.body.length=0], [body.raw='null'], [body.type='Identifier'][body.name='undefined'], [body.type='UnaryExpression'][body.operator='void'][body.argument.type='Literal'])\",",
  '    message: "This .catch() swallows the rejection. Log it or propagate it.",',
  "  }],",
  "Selectors can't read comments: allowing a deliberate swallow behind a `// best-effort: <why>` marker needs a small local rule.",
];

/** The vuln-scan prescription: osv-scanner reads bun/npm/pnpm/yarn, Cargo, SwiftPM and uv lockfiles. */
const VULN_SCAN_NOTE = [
  "Create `.github/workflows/osv-scanner.yml` calling google/osv-scanner-action's reusable workflows: `osv-scanner-reusable-pr.yml` on pull requests (fails only on newly introduced vulnerabilities) and `osv-scanner-reusable.yml` on push to main + a weekly schedule.",
  "Run it in CI, not a git hook: osv-scanner queries api.osv.dev, which sandboxed agents usually can't reach.",
];

/** The `lint_strictness` guidance: both halves the detector requires (warnings fail + house rules). */
const LINT_STRICTNESS_NOTE = [
  "Detected by text-matching the lint scripts, hooks and ESLint config; it needs BOTH halves below.",
  "Make warnings fail: add `--max-warnings 0` to the lint script and hook, and set rules to `error`, not `warn`.",
  "Encode house conventions as rules: `no-restricted-syntax` / `no-restricted-imports` entries or a small local rule — or adopt typescript-eslint's `recommendedTypeChecked`.",
];

/**
 * Extra prose guidance lines per guardrail, rendered under the adopt line (no `$ `
 * prefix — guidance, not shell commands). Only for guardrails whose bootstrap is
 * file-creation the agent would otherwise guess wrong: dependency_automation must
 * name the Dependabot ecosystem, because agents default to `npm`, which never
 * updates bun.lock on a bun repo (pnpm/yarn ARE served by the npm ecosystem —
 * only bun has a dedicated one).
 */
const PRESCRIPTION_NOTE: Partial<Record<ProfileGuardrailId, (s: RepoScan) => string[]>> = {
  pre_push_ci: () => [
    "Run lint, type checks and consistency checks in `.husky/pre-push`; leave test, database and end-to-end suites to CI.",
  ],
  dependency_automation: (s) => {
    if (s.pm === "bun") {
      const lines = [
        `Create \`.github/dependabot.yml\` with \`package-ecosystem: "bun"\` — this repo uses bun; the npm ecosystem would not update bun.lock.`,
      ];
      if (!s.has("bun.lock"))
        lines.push(
          `Dependabot's bun ecosystem needs the text lockfile: run \`bun install --save-text-lockfile\` first (it reads bun.lock only; the binary bun.lockb is not supported).`,
        );
      return lines;
    }
    return [
      `Create \`.github/dependabot.yml\` with \`package-ecosystem: "npm"\` (also correct for pnpm/yarn lockfiles).`,
    ];
  },
  issue_templates: () => ISSUE_TEMPLATE_NOTE,
  dependency_vuln_scan: () => VULN_SCAN_NOTE,
  ts_strict: (s) => {
    const next = "fix the resulting type errors; `noUncheckedIndexedAccess` is the next step.";
    if (!s.tsconfigs.length)
      return [
        `No tsconfig.json at the repository root — create one with \`"strict": true\` in \`compilerOptions\` (in a workspace monorepo, a solution-style root with \`"files": []\` and \`references\` to each package's tsconfig.json, which are then each checked) and ${next}`,
      ];
    return [
      ...s.tsconfigs
        .filter((c) => c.strict !== "strict")
        .map((c) => `\`${plainPath(c.path)}\`: ${c.reason}.`),
      `Set \`"strict": true\` in \`compilerOptions\` of each config listed and ${next}`,
    ];
  },
  env_schema: () => [
    "Run `varlock audit` in the pre-push hook and in CI so an undeclared (or stale) env var fails the push.",
  ],
  swallowed_errors: () => SWALLOWED_ERRORS_NOTE,
  lint_strictness: () => LINT_STRICTNESS_NOTE,
};

/**
 * Concrete install steps per guardrail for the detected package manager. An empty
 * array means there is no package to install — the guardrail is satisfied by
 * creating a file (a CI workflow, a CLAUDE.md, a dependabot config), so the
 * prescription keeps only its prose line. Exhaustive Record so a new guardrail is
 * forced to declare its steps (matches TOOLING_LABEL / CHURN_PLAIN).
 */
export const INSTALL_STEPS: Record<
  ProfileGuardrailId,
  (v: { add: string; exec: string }) => string[]
> = {
  pre_push_ci: (v) => [`${v.add} husky`, `${v.exec} husky init`],
  git_hooks: (v) => [`${v.add} husky`, `${v.exec} husky init`],
  type_checker: (v) => [`${v.add} typescript`, `${v.exec} tsc --init`],
  ts_strict: () => [],
  linter: (v) => [`${v.add} eslint @eslint/js`],
  lint_strictness: () => [],
  formatter: (v) => [`${v.add} prettier`],
  test_runner: (v) => [`${v.add} vitest`],
  lint_staged: (v) => [`${v.add} lint-staged`],
  commit_lint: (v) => [`${v.add} @commitlint/cli @commitlint/config-conventional`],
  dead_code_audit: (v) => [`${v.add} fallow`],
  env_schema: (v) => [`${v.add} varlock`, `${v.exec} varlock init --agent`],
  swallowed_errors: () => [],
  agent_instructions: () => [],
  ci: () => [],
  dependency_automation: () => [],
  dependency_vuln_scan: () => [],
  issue_templates: () => [],
};

// ── Rust prescription tables (consumed by the rust profile) ─────────────────────────

/** Short tool name per Rust guardrail, used in the generated prescription (verbatim artifact). */
const RUST_TOOLING_LABEL: Record<RustGuardrailId, string> = {
  pre_push_ci: "A pre-push hook with CI's static checks (fmt + clippy)",
  git_hooks: "A git-hook manager (core.hooksPath/.githooks)",
  linter: "A linter (clippy) with -D warnings",
  lint_strictness: "Strict clippy (-D warnings or a [lints] table)",
  formatter: "A formatter (rustfmt)",
  test_runner: "cargo test wired into CI",
  agent_instructions: "A CLAUDE.md/AGENTS.md house-rules file",
  ci: "A CI workflow",
  dependency_automation: "Dependency automation (Dependabot/Renovate)",
  dependency_vuln_scan: "A dependency vulnerability scan in CI (osv-scanner/cargo-audit)",
  commit_lint: "Conventional-commit lint (cocogitto/commitlint)",
  dead_code_audit: "An unused-deps/dead-code audit (cargo-machete)",
  issue_templates: "Intent-shaped issue templates",
};

/** Plain-text "back-and-forth this removes" per Rust guardrail (verbatim artifact). */
const RUST_CHURN_PLAIN: Record<RustGuardrailId, string> = {
  pre_push_ci:
    "without it the agent pushes red and waits on a human CI round-trip to learn what broke.",
  git_hooks: "without a hook manager, none of the checks below run automatically before a push.",
  linter: "without it you flag clippy lints by hand instead of letting the gate do it.",
  lint_strictness:
    "without it clippy warnings scroll past the agent and land in your review; every lint you deny is one the critic never has to catch.",
  formatter: "without it you hand-fix style in review; adopt rustfmt.",
  test_runner:
    "without tests in CI, regressions reach you instead of coming back to the agent as a red check.",
  agent_instructions: "without house rules, you re-explain the same posture in chat every task.",
  ci: "without CI, nothing independently re-checks what the agent self-reported.",
  dependency_automation:
    "without it dependency bumps pile up as manual busywork and stale-dep bugs reach you instead of an automated PR.",
  dependency_vuln_scan: VULN_SCAN_CHURN,
  commit_lint: "without it you correct commit message format by hand.",
  dead_code_audit: "without it unused dependencies and dead code accrete and you spot them by eye.",
  issue_templates:
    "without them an issue reaches the agent as a one-liner and the session burns its first turns asking what you meant.",
};

/**
 * Extra prose guidance per Rust guardrail (no `$ ` prefix). Rust's git-hook and CI setup
 * is file-creation the agent would otherwise guess wrong (there is no husky to install),
 * so these name the exact `.githooks`/workflow content + the cargo ecosystem.
 */
const RUST_PRESCRIPTION_NOTE: Partial<Record<RustGuardrailId, () => string[]>> = {
  pre_push_ci: () => [
    "Add `.githooks/pre-push` running `cargo fmt --check && cargo clippy --all-targets -- -D warnings` (CI's static checks; tests stay in CI), then point Git at it with `git config core.hooksPath .githooks`.",
  ],
  git_hooks: () => [
    "Use a committed hooks dir — `git config core.hooksPath .githooks` — the zero-dependency Rust idiom (no husky).",
  ],
  test_runner: () => [
    "Run `cargo test` in CI, not in the pre-push hook; the agent runs the tests its change affects before pushing.",
  ],
  ci: () => [
    "Create `.github/workflows/ci.yml` running `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test`.",
  ],
  dependency_automation: () => [
    'Create `.github/dependabot.yml` with `package-ecosystem: "cargo"` — Dependabot then updates Cargo.toml/Cargo.lock.',
  ],
  lint_strictness: () => [
    "Run `cargo clippy --all-targets -- -D warnings` in the hook and CI, or declare lint levels in a `[lints]` table (`[workspace.lints]` + `lints.workspace = true` in a workspace).",
  ],
  dead_code_audit: () => [
    "Run `cargo machete` in CI/the hook to catch unused dependencies (alternative: `cargo +nightly udeps`).",
  ],
  dependency_vuln_scan: () => [
    ...VULN_SCAN_NOTE,
    "`cargo audit` or `cargo deny check advisories` in CI also counts.",
  ],
  issue_templates: () => ISSUE_TEMPLATE_NOTE,
};

/**
 * Concrete install steps per Rust guardrail. rustfmt/clippy are rustup components (not
 * cargo deps); the rest are `cargo install` tools or pure file-creation (empty array —
 * the prose note carries the guidance). Exhaustive over the Rust subset.
 */
const RUST_INSTALL_STEPS: Record<RustGuardrailId, () => string[]> = {
  linter: () => ["rustup component add clippy"],
  lint_strictness: () => [],
  formatter: () => ["rustup component add rustfmt"],
  dead_code_audit: () => ["cargo install cargo-machete"],
  commit_lint: () => ["cargo install cocogitto"],
  pre_push_ci: () => [],
  git_hooks: () => ["git config core.hooksPath .githooks"],
  test_runner: () => [],
  agent_instructions: () => [],
  ci: () => [],
  dependency_automation: () => [],
  dependency_vuln_scan: () => [],
  issue_templates: () => [],
};

// ── Swift prescription tables (consumed by the swift profile) ───────────────────────

/** Short tool name per Swift guardrail, used in the generated prescription (verbatim artifact). */
const SWIFT_TOOLING_LABEL: Record<SwiftGuardrailId, string> = {
  pre_push_ci: "A pre-push hook with CI's static checks (format lint + build)",
  git_hooks: "A git-hook manager (core.hooksPath/.githooks)",
  linter: "A linter (swift format lint or SwiftLint)",
  lint_strictness: "Strict lint (warnings fail the gate)",
  formatter: "A formatter (swift format)",
  test_runner: "swift test wired into CI",
  agent_instructions: "A CLAUDE.md/AGENTS.md house-rules file",
  ci: "A CI workflow",
  dependency_automation: "Dependency automation (Dependabot/Renovate)",
  dependency_vuln_scan: "A dependency vulnerability scan in CI (osv-scanner)",
  commit_lint: "Conventional-commit lint (a commit-msg hook)",
  dead_code_audit: "A dead-code audit (Periphery)",
  issue_templates: "Intent-shaped issue templates",
};

/** Plain-text "back-and-forth this removes" per Swift guardrail (verbatim artifact). */
const SWIFT_CHURN_PLAIN: Record<SwiftGuardrailId, string> = {
  pre_push_ci:
    "without it the agent pushes red and waits on a human CI round-trip to learn what broke.",
  git_hooks: "without a hook manager, none of the checks below run automatically before a push.",
  linter: "without it you flag lint nits by hand instead of letting the gate do it.",
  lint_strictness:
    "without it lint warnings scroll past the agent and land in your review; every rule that fails the gate is one the critic never has to catch.",
  formatter: "without it you hand-fix style in review; adopt swift format.",
  test_runner:
    "without tests in CI, regressions reach you instead of coming back to the agent as a red check.",
  agent_instructions: "without house rules, you re-explain the same posture in chat every task.",
  ci: "without CI, nothing independently re-checks what the agent self-reported.",
  dependency_automation:
    "without it dependency bumps pile up as manual busywork and stale-dep bugs reach you instead of an automated PR.",
  dependency_vuln_scan: VULN_SCAN_CHURN,
  commit_lint: "without it you correct commit message format by hand.",
  dead_code_audit: "without it unused declarations accrete and you spot them by eye.",
  issue_templates:
    "without them an issue reaches the agent as a one-liner and the session burns its first turns asking what you meant.",
};

/** Extra prose guidance per Swift guardrail (no `$ ` prefix): file-creation the agent would
 *  otherwise guess wrong — there is no package to install for hooks or CI. */
const SWIFT_PRESCRIPTION_NOTE: Partial<Record<SwiftGuardrailId, () => string[]>> = {
  pre_push_ci: () => [
    "Add `.githooks/pre-push` running `swift format lint --strict -r Sources Tests && swift build` (CI's static checks; tests stay in CI), then point Git at it with `git config core.hooksPath .githooks`.",
  ],
  git_hooks: () => [
    "Use a committed hooks dir — `git config core.hooksPath .githooks` — no extra dependency needed.",
  ],
  linter: () => [
    "`swift format lint --strict -r Sources Tests` ships in the toolchain since Swift 6; run it in the hook and CI.",
  ],
  lint_strictness: () => [
    "Set `strict: true` in `.swiftlint.yml`, or run `swiftlint --strict` / `swift format lint --strict` in the hook and CI.",
  ],
  formatter: () => [
    "`swift format` ships in the toolchain since Swift 6; commit a `.swift-format`.",
  ],
  test_runner: () => [
    "Run `swift test` in CI, not in the pre-push hook; the agent runs the tests its change affects before pushing.",
  ],
  ci: () => [
    "Create `.github/workflows/ci.yml` running `swift format lint --strict -r Sources Tests`, `swift build` and `swift test` — on a macOS runner when the package targets Apple platforms.",
  ],
  dependency_automation: () => [
    'Create `.github/dependabot.yml` with `package-ecosystem: "swift"` — Dependabot then updates Package.swift/Package.resolved.',
  ],
  commit_lint: () => [
    "Add `.githooks/commit-msg` rejecting subjects that aren't conventional commits.",
  ],
  dead_code_audit: () => ["Run `periphery scan` in CI on a macOS runner to catch unused code."],
  dependency_vuln_scan: () => VULN_SCAN_NOTE,
  issue_templates: () => ISSUE_TEMPLATE_NOTE,
};

/** Concrete install steps per Swift guardrail. Most are in the toolchain or pure file-creation
 *  (empty array — the prose note carries the guidance). Exhaustive over the Swift subset. */
const SWIFT_INSTALL_STEPS: Record<SwiftGuardrailId, () => string[]> = {
  linter: () => [],
  lint_strictness: () => [],
  formatter: () => ["swift format dump-configuration > .swift-format"],
  dead_code_audit: () => ["brew install periphery"],
  commit_lint: () => [],
  pre_push_ci: () => [],
  git_hooks: () => ["git config core.hooksPath .githooks"],
  test_runner: () => [],
  agent_instructions: () => [],
  ci: () => [],
  dependency_automation: () => [],
  dependency_vuln_scan: () => [],
  issue_templates: () => [],
};

// ── Python prescription tables (consumed by the python profile) ─────────────────────

const PYTHON_VERIFY_CHAIN = PYTHON_VERIFY_STEPS.map((c) => `\`${c}\``).join(", ");
const PYTHON_PRE_PUSH_CHAIN = PYTHON_PRE_PUSH_STEPS.map((c) => `\`${c}\``).join(", ");

/** Short tool name per Python guardrail, used in the generated prescription (verbatim artifact). */
const PYTHON_TOOLING_LABEL: Record<PythonGuardrailId, string> = {
  pre_push_ci: "A pre-push hook with CI's static checks (prek pre-push stage)",
  git_hooks: "A git-hook manager (prek)",
  type_checker: "A type-checker (ty) in the hook",
  linter: "A linter (ruff check)",
  formatter: "A formatter (ruff format)",
  test_runner: "pytest wired into CI",
  agent_instructions: "A CLAUDE.md/AGENTS.md house-rules file",
  ci: "A CI workflow",
  dependency_automation: "Dependency automation (Dependabot/Renovate)",
  dependency_vuln_scan: "A dependency vulnerability scan in CI (osv-scanner/pip-audit)",
  dead_code_audit: "A dead-code audit (vulture)",
  issue_templates: "Intent-shaped issue templates",
};

/** Plain-text "back-and-forth this removes" per Python guardrail (verbatim artifact). */
const PYTHON_CHURN_PLAIN: Record<PythonGuardrailId, string> = {
  pre_push_ci:
    "without it the agent pushes red and waits on a human CI round-trip to learn what broke.",
  git_hooks: "without a hook manager, none of the checks below run automatically before a push.",
  type_checker:
    "without it you catch type errors in review that the agent could have caught itself.",
  linter: "without it you flag lint nits by hand instead of letting the gate do it.",
  formatter: "without it you hand-fix style in review; adopt ruff format.",
  test_runner:
    "without tests in CI, regressions reach you instead of coming back to the agent as a red check.",
  agent_instructions: "without house rules, you re-explain the same posture in chat every task.",
  ci: "without CI, nothing independently re-checks what the agent self-reported.",
  dependency_automation:
    "without it dependency bumps pile up as manual busywork and stale-dep bugs reach you instead of an automated PR.",
  dependency_vuln_scan: VULN_SCAN_CHURN,
  dead_code_audit: "without it unused code accretes and you spot it by eye.",
  issue_templates:
    "without them an issue reaches the agent as a one-liner and the session burns its first turns asking what you meant.",
};

/** Extra prose guidance per Python guardrail (no `$ ` prefix): the hook and CI content the agent
 *  would otherwise guess, and the exit-5 rule that keeps an empty test suite red. */
const PYTHON_PRESCRIPTION_NOTE: Partial<Record<PythonGuardrailId, () => string[]>> = {
  pre_push_ci: () => [
    `In \`.pre-commit-config.yaml\`, add \`local\` hooks (\`language: system\`, \`pass_filenames: false\`, \`always_run: true\` — the chain takes no file arguments and runs on every push) with \`stages: [pre-push]\` running ${PYTHON_PRE_PUSH_CHAIN} — CI's static checks; tests stay in CI — and set \`default_install_hook_types: [pre-commit, pre-push]\`.`,
  ],
  git_hooks: () => [
    "prek reads `.pre-commit-config.yaml`; run ruff on the pre-commit stage and the static checks on pre-push.",
  ],
  type_checker: () => ["Run `uv run ty check` in the hook and CI."],
  linter: () => ["Run `uv run ruff check` in the hook and CI; configure rules in `[tool.ruff]`."],
  formatter: () => ["Run `uv run ruff format --check` in the hook and CI."],
  test_runner: () => [
    "Run `uv run pytest` in CI, not in the pre-push hook, with at least one real test: pytest exits 5 when it collects no tests, and that is a failure, never green.",
  ],
  ci: () => [
    `Create \`.github/workflows/ci.yml\` with a \`quality\` job (astral-sh/setup-uv) running ${PYTHON_VERIFY_CHAIN}.`,
  ],
  dependency_automation: () => [
    'Create `.github/dependabot.yml` with `package-ecosystem: "uv"` — Dependabot then updates pyproject.toml/uv.lock.',
  ],
  dead_code_audit: () => [
    "Configure `[tool.vulture]` (`paths`, `min_confidence`) in pyproject.toml and run `uv run vulture` in the hook and CI.",
  ],
  dependency_vuln_scan: () => [...VULN_SCAN_NOTE, "`pip-audit` in CI also counts."],
  issue_templates: () => ISSUE_TEMPLATE_NOTE,
};

/** Concrete install steps per Python guardrail — dev deps through uv. Exhaustive over the subset. */
const PYTHON_INSTALL_STEPS: Record<PythonGuardrailId, () => string[]> = {
  pre_push_ci: () => ["uv add --dev prek", "uv run prek install"],
  git_hooks: () => ["uv add --dev prek", "uv run prek install"],
  type_checker: () => ["uv add --dev ty"],
  linter: () => ["uv add --dev ruff"],
  formatter: () => ["uv add --dev ruff"],
  test_runner: () => ["uv add --dev pytest"],
  dead_code_audit: () => ["uv add --dev vulture"],
  agent_instructions: () => [],
  ci: () => [],
  dependency_automation: () => [],
  dependency_vuln_scan: () => [],
  issue_templates: () => [],
};
