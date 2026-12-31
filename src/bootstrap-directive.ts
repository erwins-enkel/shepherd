/**
 * The `<bootstrap-directive>` (#3109, epic #3114): an attended BOOTSTRAP session (P1+P2) turns a
 * PRD + design export into a runnable scaffold with every guardrail, as ONE PR to the default
 * branch, before any epic branch exists.
 *
 * Every version in it comes from the House Stack resolution Shepherd made at spawn (#3108) — none
 * from model memory; without one it fails closed and tells the agent to stop. The guardrail
 * checklist is the Readiness analyzer's own prescription tables (`bootstrapGuardrailChecklist`), so
 * the two never drift. Agent-facing prompt text → fixed English, no i18n (same precedent as the
 * other spawn directives).
 */
import type { AgentProvider } from "./types";
import { ciTemplateCommands } from "./ci-template";
import { renderHouseStackRules, type ResolvedHouseStack } from "./house-stack";
import {
  POSTGRES_APP_CONTRACT,
  postgresStatusLine,
  type PostgresAvailability,
} from "./postgres-contract";
import {
  bootstrapGuardrailChecklist,
  GUARDRAIL_BLIND_SPOTS,
  PYTHON_PRE_PUSH_STEPS,
  PYTHON_VERIFY_STEPS,
  type PackageManager,
} from "./readiness";

const PACKAGE_MANAGERS: readonly PackageManager[] = ["bun", "pnpm", "npm", "yarn"];

/** The package manager the stack pins (its `packageManager` field), npm when it names none. */
function pinnedPackageManager(packageManager: string | undefined): PackageManager {
  const name = packageManager?.split("@")[0];
  return PACKAGE_MANAGERS.find((pm) => pm === name) ?? "npm";
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => (l ? `    ${l}` : l))
    .join("\n");
}

/** The pin section: the rendered rules plus where each artifact goes. */
function pinsSection(stack: ResolvedHouseStack): string {
  const rules = renderHouseStackRules(stack);
  const lines = [
    rules.directive,
    "",
    "Write this section VERBATIM into the project's CLAUDE.md:",
    indent(rules.claudeMd),
  ];
  if (rules.packageJson.packageManager) {
    lines.push(
      `Set \`"packageManager": "${rules.packageJson.packageManager}"\` and \`"engines": ${JSON.stringify(rules.packageJson.engines)}\` in the root package.json.`,
    );
  }
  if (rules.rustToolchainToml) {
    lines.push(
      "When the project has Rust, write `rust-toolchain.toml`:",
      indent(rules.rustToolchainToml),
    );
  }
  if (rules.swiftVersionFile) {
    lines.push(
      "When the project has Swift, write `.swift-version`:",
      indent(rules.swiftVersionFile),
    );
  }
  if (rules.pythonVersionFile) {
    lines.push(
      `When the project uses Python, set \`requires-python = "${rules.requiresPython}"\` in ` +
        "pyproject.toml's `[project]` table and write `.python-version`:",
      indent(rules.pythonVersionFile),
    );
  }
  lines.push(
    "Apply only the pins for the ecosystems the PRD needs. ANY package not listed above: query its " +
      "current stable version from the registry first (`npm view <pkg> version`, " +
      "`cargo search <crate> --limit 1`, `git ls-remote --tags --refs <repo-url>` for a Swift " +
      "package, `info.version` of `https://pypi.org/pypi/<pkg>/json` for a PyPI package) and use " +
      "that — never a version from memory, and never an " +
      "older major than the registry's current stable.",
  );
  return lines.join("\n");
}

/** The guardrail checklists for each ecosystem the stack covers. */
function checklistSection(stack: ResolvedHouseStack): string {
  const parts: string[] = [];
  if (stack.npm.length > 0) {
    const pm = pinnedPackageManager(renderHouseStackRules(stack).packageJson.packageManager);
    parts.push(`JS/TS (${pm}):\n${bootstrapGuardrailChecklist("js-ts", pm)}`);
  }
  if (stack.crates.length > 0 || stack.rustToolchain) {
    parts.push(`Rust:\n${bootstrapGuardrailChecklist("rust", "npm")}`);
  }
  if (stack.swift.length > 0 || stack.swiftToolchain) {
    parts.push(`Swift:\n${bootstrapGuardrailChecklist("swift", "npm")}`);
  }
  if (stack.pypi.length > 0 || stack.pythonToolchain) {
    parts.push(
      `Python (only when the project uses Python):\n${bootstrapGuardrailChecklist("python", "npm")}\n${PYTHON_VERIFY}`,
    );
  }
  return parts.join("\n\n");
}

/** The explicit Python verify steps (#4415): what the CI `quality` job and pre-push run, and why an
 *  empty test suite is red. Only a Python project gets them — no other stack has a pytest duty. */
const PYTHON_VERIFY = [
  "- When the project uses Python, a uv project (pyproject.toml + committed uv.lock) whose CI " +
    "`quality` job runs, in this order:",
  ...PYTHON_VERIFY_STEPS.map((c) => `    $ ${c}`),
  `  The prek pre-push stage runs the same without the tests: ${PYTHON_PRE_PUSH_STEPS.map((c) => `\`${c}\``).join(", ")}.`,
  "  Ship at least one real test: pytest exits 5 when it collects no tests, and exit 5 is red — " +
    "never green, never skipped.",
].join("\n");

/** No availability passed ⇒ the OFF wording, which tells the agent to ask (fail-safe). */
const POSTGRES_UNKNOWN: PostgresAvailability = { tool: false, globalEnabled: false, repoOn: false };

/** The P1+P2 `## Database` section (#4232 follow-up): the contract goes into CLAUDE.md verbatim. */
function databaseSection(postgres: PostgresAvailability): string {
  return [
    "## Database (only when the project needs Postgres)",
    "How the app reaches Postgres is decided — never ask the operator. Write this section " +
      "VERBATIM into the project's CLAUDE.md under `## Database`:",
    indent(POSTGRES_APP_CONTRACT),
    "The scaffold carries the migration command and a first migration, `.env.example` with " +
      "`DATABASE_URL`, `.env` in `.gitignore` and `DATABASE_URL` in the env schema. The CI " +
      "template's `#db#` lines export the service container's URL as `DATABASE_URL`.",
    postgresStatusLine(postgres) +
      (postgres.tool ? " Run the migrations against it once to prove the seam." : ""),
  ].join("\n");
}

/** The P2 CI item: copy the tested template (src/ci-template.ts), then fill in the stack's steps. */
function ciSection(branch: string | undefined): string[] {
  return [
    "- CI from Shepherd's tested template. Copy it with exactly these commands in the repository " +
      "root, after CLAUDE.md exists, and never rewrite a file from memory. If a file is missing, " +
      "stop and tell the operator. With a database:",
    indent(ciTemplateCommands({ db: true, branch }).join("\n")),
    "  Without a database, the same, but with this `sed` line:",
    indent(ciTemplateCommands({ db: false, branch }).find((c) => c.startsWith("sed "))!),
    "  Then, in `.github/workflows/ci.yml`: replace every step named TODO with the stack's real " +
      "steps (keep each `if`), set the Postgres major from P1, and leave the rest as it is. Tests " +
      "and database checks are steps of the one `quality` job; do not add a job unless the copied " +
      "`## CI cost rules` ask for it. Leave `scripts/ci-plan.sh` unchanged.",
    "  The actions in both workflow files are pinned by commit. Query each one's latest release " +
      "(`gh api repos/<owner>/<repo>/releases/latest`) and update the pin and its version comment.",
  ];
}

const NO_STACK =
  "Shepherd has NO resolved stack for this session, so you have no version you may use. Do NOT " +
  "pick versions yourself: tell the operator to relaunch the task so Shepherd re-resolves the " +
  "House Stack, then stop.";

export function bootstrapDirective(args: {
  stack: ResolvedHouseStack | null;
  agentProvider: AgentProvider;
  postgres?: PostgresAvailability;
  /** The branch the PR goes to; `main` when absent. */
  baseBranch?: string;
}): string {
  if (!args.stack) return `You are running as an attended BOOTSTRAP task.\n${NO_STACK}`;
  const ask =
    args.agentProvider === "codex"
      ? "use the interactive question instructions"
      : "use AskUserQuestion";
  return [
    "You are running as an attended BOOTSTRAP task (P1+P2): turn the PRD and the design export " +
      "into a runnable scaffold that carries every guardrail, delivered as exactly ONE pull " +
      "request to the default branch. No epic branch exists yet; do not create issues or epics " +
      "(the backlog is a later phase).",
    "",
    "## Inputs",
    "- PRD: `docs/prd/`, `docs/prd.md` or `PRD.md`. Design export: `docs/design/`. If either is " +
      `missing, ${ask} before scaffolding anything.`,
    "",
    "## Pinned stack",
    pinsSection(args.stack),
    "",
    "## P1 — decisions that shape the scaffold",
    `Before writing code, ${ask} — one focused question at a time, proposing a default from the ` +
      "PRD — about:",
    "- i18n: languages, message catalog, and the URL language strategy (prefix, domain, none).",
    "- App shell and the shared components every screen reuses.",
    "- CI database strategy: a service container on the SAME major version as production.",
    "- Preview environments (per PR or none).",
    "- Worktree-safe tests: ports and temp paths must never collide between parallel worktrees " +
      "(ephemeral/env-derived ports, per-run temp dirs — no fixed port like 4173).",
    "Do not ask how the app reaches its database: `## Database` below decides it.",
    "Record every answer in CLAUDE.md under `## Foundation decisions` and in " +
      "`docs/decisions/0001-foundation.md`.",
    "",
    databaseSection(args.postgres ?? POSTGRES_UNKNOWN),
    "",
    "## P2 — scaffold",
    "- The framework on the pinned versions; it must build and its checks must pass.",
    "- Design tokens (for a web UI, in `app.css`) taken from `docs/design` (not reinvented); the " +
      "app shell from P1.",
    "- When the PRD describes a web UI: a favicon set from the logo/mark in `docs/design` (like the " +
      `tokens — never invented; if the design has no mark, ${ask}): \`favicon.svg\`, a PNG ` +
      "fallback and `apple-touch-icon`, plus `theme-color` for light AND dark matching the tokens. " +
      "Replace the framework's default favicon (e.g. SvelteKit's) — it must not survive into the " +
      "scaffold.",
    "- When the PRD describes a web UI: the app-shell head — a title template, a meta description " +
      "and ONE default Open Graph/Twitter card (og:title, og:description, og:image). og:image must " +
      "be an absolute URL, so add a public-origin variable (e.g. `PUBLIC_ORIGIN`) to the env schema.",
    "- i18n catalog per P1 plus a drift gate (catalog key parity) in CI and the pre-push hook.",
    ...ciSection(args.baseBranch),
    "- A pre-push hook with the static checks only (lint, typecheck, consistency gates). Test, " +
      "database and end-to-end suites run in CI, never in the hook: every push would repeat them.",
    "- actionlint on `.github/workflows/` in the `quality` job AND the pre-push hook, on its " +
      "latest release (query it, never a version from memory). GitHub silently runs 0 jobs for " +
      "an invalid workflow (e.g. a `job` context in a job-level `env:`), so run actionlint on " +
      "every workflow file and fix every finding before you push.",
    "- An env schema; an intent-shaped issue template; dependency automation.",
    "- Every guardrail below — the install steps are Shepherd's Readiness prescriptions:",
    indent(checklistSection(args.stack)),
    "- CLAUDE.md: project orientation, the pinned stack section above, the foundation decisions, " +
      "the exact verify commands, and this design-conformance rule: every UI change ships a light " +
      "AND dark screenshot next to the matching reference screen from `docs/design`. Add this " +
      "section verbatim:",
    indent(GUARDRAIL_BLIND_SPOTS),
    "",
    "## Done",
    "- The PR is green in CI and leaves the Readiness greenfield must-haves satisfiable: pinned " +
      "stack, scaffold builds, CI on the default branch, git hooks + pre-push, dead-code audit. " +
      "Forge settings are applied by the operator from the Readiness tab — say so in the PR.",
    "- Green means the PR's workflow runs actually ran jobs and all passed. Check ONCE with " +
      "`gh run list --branch <branch>` and `gh run view <id> --json conclusion,jobs` when Shepherd " +
      "reports CI finished, OR when `self_status` shows no checks for your pushed head — a broken " +
      "workflow reports no checks, so no CI-finished steer will ever arrive. A run with 0 jobs, a " +
      '"workflow file issue" failure, or "no checks reported" is NOT green: fix the workflow ' +
      "(actionlint) and push again.",
    "- You are attended: ask on genuine product decisions; otherwise keep going until the PR is up.",
  ].join("\n");
}

/** The fixed P3 checklist (#3110): product decisions a PRD tends to leave open. */
const P3_CHECKLIST = [
  "Auth: sign-up/sign-in methods, roles and what each role may see and do.",
  "Data: who owns each record, deletion and retention, export.",
  "States per screen: empty, loading, error, no-permission.",
  "Forms: validation rules and messages; date/time pickers, timezones, number and currency formats.",
  "Notifications: which events notify whom, through which channel (in-app, email, push).",
  "Lists: search, filters, sort order, pagination or infinite scroll.",
  "Layout: responsive breakpoints, dark mode, the accessibility level to meet.",
  "First run: onboarding, sample data, the empty-account experience.",
  "Analytics/telemetry: what is measured, consent.",
  "Sharing/SEO: which pages are public, link previews (per-page or generated og images), " +
    "robots/indexing, sitemap.",
  "Copy: tone, who owns translated content.",
];

/**
 * The P3 directive (#3110): an attended Foundation grill + PRD↔design gap sweep on the scaffold P2
 * landed. Ships ONE docs-only PR; every finding ends decided or as an M0/P4 candidate, so no
 * orphan issue appears mid-drain. Needs no pins — they are already in the project's CLAUDE.md.
 */
export function bootstrapP3Directive(args: {
  agentProvider: AgentProvider;
  postgres?: PostgresAvailability;
}): string {
  const ask =
    args.agentProvider === "codex"
      ? "use the interactive question instructions"
      : "use AskUserQuestion";
  return [
    "You are running as an attended BOOTSTRAP task, phase P3: sweep the PRD against the design " +
      "export, settle the open product decisions with the operator, and deliver the result as " +
      "exactly ONE documentation-only pull request to the default branch. Do not write app code " +
      "and do not create issues or epics (the backlog is phase P4).",
    "",
    "## Inputs",
    "- PRD: `docs/prd/`, `docs/prd.md` or `PRD.md`. If none exists, " +
      `${ask} where it is; without one, stop.`,
    "- Design export: `docs/design/` (canvas, screens, tokens). If it is missing, do NOT abort: " +
      'sweep the PRD alone and state "no design input" in the decision record and the PR body.',
    "- Already decided: CLAUDE.md `## Foundation decisions` and `docs/decisions/0001-foundation.md` " +
      "(P1). Read them first and never ask one of those again.",
    "- Database access: decided by Shepherd's contract (`## Database` below) — never ask how the " +
      "app reaches its database.",
    "- The scaffold that exists (routes, app shell, shared components) — the gaps are measured " +
      "against it, not against an imagined app.",
    "",
    "## Sweep",
    "Fixed checklist — skip what is already decided:",
    ...P3_CHECKLIST.map((c) => `- ${c}`),
    "Then a free gap sweep between PRD and design:",
    "- Screens without a story, stories without a screen.",
    "- Missing states and components (date picker, empty, error, loading, confirmation dialogs).",
    "- Contradictions between PRD text and screens.",
    "",
    "## Database (only when the project uses Postgres)",
    "If CLAUDE.md has no `## Database` section, add this one VERBATIM:",
    indent(POSTGRES_APP_CONTRACT),
    postgresStatusLine(args.postgres ?? POSTGRES_UNKNOWN),
    "",
    args.agentProvider === "codex"
      ? "## Grill — one decision at a time"
      : "## Grill — one numbered round",
    args.agentProvider === "codex"
      ? "Use the interactive question instructions for each open decision. Give your proposed default and the PRD section or screen it comes from."
      : "Post ALL open decisions as ONE numbered list in chat. Each item: the question, your proposed " +
        "default, and the PRD section or screen it comes from. Do not use AskUserQuestion for this " +
        "list (it caps at four questions). The operator answers by number or accepts the defaults; " +
        "ask follow-ups only for answers that open new questions.",
    "",
    "## Deliverable (one PR)",
    "- `docs/decisions/0002-product-decisions.md`: the numbered decisions (question, answer, " +
      "source); a gap table (finding → decision number, or M0/P4 candidate); and a section " +
      "`## M0 candidates` listing the foundation stories for the backlog (app shell, shared " +
      "components, cross-cutting states) — intent only, never a version number.",
    "- The PRD supplemented in place with the decisions and the resolved gaps.",
    "- CLAUDE.md `## Product decisions`: the short rules every implementing agent must follow.",
    "- CLAUDE.md `## Database`, when you added it above.",
    "- No orphans: every finding is either decided or listed as an M0/P4 candidate — none is left " +
      "only in chat.",
    "- PR body: the decision list and the M0 candidates.",
    "",
    "## Done",
    "- The PR is up and its CI is green. You are attended: keep going until it is.",
  ].join("\n");
}
