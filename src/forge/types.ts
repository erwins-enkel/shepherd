import type { PrKind } from "./pr-kind";

/** Per-child native state from the sub_issues REST payload — carries closed/labels/body so
 * gating escapes listIssues()'s 200-open-issue cap.
 */
export interface SubIssueRef {
  number: number;
  title: string;
  url: string;
  body: string;
  closed: boolean;
  labels: string[];
}

/** An epic's structure: the parent issue, its native sub-issues, and each child's blockers
 *  (ALL blockers, open or closed — the epic model derives readiness from them). */
export interface EpicStructure {
  parent: Issue | null;
  subIssues: SubIssueRef[];
  blockedBy: Map<number, number[]>;
}

/** Open issues plus whether the forge returned all of them. */
export interface OpenIssueListing {
  issues: Issue[];
  complete: boolean;
}

export interface IssuePullRequestReference {
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  /** Label name → hex color (`#rrggbb`) from the forge, when available. Additive/optional:
   *  `labels` stays the authoritative membership list; this is presentational metadata keyed
   *  by name (forge label names are unique per issue). Absent/partial ⇒ UI falls back to a
   *  neutral chip. Populated by the issue-LIST display paths only. */
  labelColors?: Record<string, string>;
  createdAt: number;
  /** Epoch ms of the issue's last change on the forge. Set by the issue listings; may be
   *  absent elsewhere. Drives the Repos overview's "unchanged for over 90 days" (#2638). */
  updatedAt?: number;
  /** GitHub/Gitea logins assigned to the issue (empty when unassigned). Drives the
   *  UI's "mine & unassigned" filter (#824); filtering is purely client-side. */
  assignees: string[];
  /** Login of the issue's author. Optional — only forges/paths that fetch it populate
   *  it (GitHub `listIssues`); absent elsewhere. Up Next (#1169) uses it to exclude
   *  bot-authored issues (the PR-only `classifyPr` heuristics don't transfer to issues,
   *  so the bot filter collapses to author-login matching). */
  author?: string;
  /** GitHub authorAssociation of the issue's author (OWNER | MEMBER | COLLABORATOR | CONTRIBUTOR |
   *  FIRST_TIME_CONTRIBUTOR | FIRST_TIMER | MANNEQUIN | NONE). Populated only by GitHub's GraphQL
   *  getIssue path; absent elsewhere (Gitea has no equivalent). Drives the autonomous-spawn author
   *  trust gate — an absent value fails closed. */
  authorAssociation?: string;
  /** Numeric forge user id of the issue's author (GitHub `getIssue`). The author-trust gate matches
   *  it against the agent GitHub App's bot user (#4305) — never the login. */
  authorId?: number;
  /** Numbers of the issue's still-OPEN blockers (GitHub issue dependencies). Populated only by
   *  consumers that attach it (Up Next, /api/issues) via listBlockedByOpen — absent/empty means
   *  not blocked. NOT fetched by listIssues (which has no dependency data). */
  blockedBy?: number[];
  /** Open/closed state. Populated only by the single-issue `getIssue` reads (the plugin
   *  `ctx.issues.get` lifecycle sync reads it); absent on listings, which are open-only. */
  state?: "open" | "closed";
}

/** Normalize a forge issue state (`OPEN`/`open`, `CLOSED`/`closed`) into the `state` field,
 *  spread-ready: an unrecognized or absent value yields `{}` rather than a guess. */
export function issueStateField(raw: string | null | undefined): Pick<Issue, "state"> {
  const s = raw?.toLowerCase();
  return s === "open" || s === "closed" ? { state: s } : {};
}

/** A forge's ISO "updated at" timestamp as the spread-ready `updatedAt` field; an absent or
 *  unparseable value yields `{}` (the UI then falls back to `createdAt`), never a guess. */
export function issueUpdatedAtField(raw: string | null | undefined): Pick<Issue, "updatedAt"> {
  const ts = Date.parse(raw ?? "");
  return Number.isFinite(ts) ? { updatedAt: ts } : {};
}

/** A merged PR as {@link GitForge.listMergedPrs} returns it (#4599). */
export interface MergedPr {
  number: number;
  title: string;
  paths: string[];
}

/** An open PR linked to an issue (via `closingIssuesReferences`), reduced to the PR's
 *  number + author login. Carried per closed-issue number by {@link GitForge.listOpenPrLinkedIssues};
 *  drives the epic-summary "in progress · by {author}" signal (#1616). Author is "" when the
 *  forge omits it. */
export interface LinkedPr {
  prNumber: number;
  author: string;
}

/** `entire` is experimental and covers pull requests only (#4758). */
export type ForgeKind = "github" | "gitea" | "local" | "entire";
export type MergeMethod = "merge" | "squash" | "rebase";

/** Default-branch CI rollup state, or null when unknown / no CI / non-GitHub. */
export type CiStatus = "success" | "failure" | "pending" | null;

/** Lightweight per-repo counts for the overview/backlog row. Each forge answers in
 *  its own way via {@link GitForge.listBacklogCounts}; null fields mean "unknown /
 *  not supported by this host" (e.g. Gitea has no Actions rollup or PR-kind split). */
export interface RepoCounts {
  openIssues: number | null;
  openPRs: number | null;
  /** Default-branch CI health for the Actions tab marker. GitHub-only; null otherwise. */
  ciStatus: CiStatus;
  /** Open-PR breakdown by kind for the repo-list row. GitHub-only; null for Gitea/unknown. */
  prKinds: { release: number; dependabot: number; regular: number } | null;
}

/** All-null counts — a forge with no remote backlog surface (LocalForge), a fetch
 *  failure, or a not-yet-resolved repo. Shared so the seam, the caller's fallbacks,
 *  and test doubles agree on one shape. */
export const EMPTY_BACKLOG_COUNTS: RepoCounts = {
  openIssues: null,
  openPRs: null,
  ciStatus: null,
  prKinds: null,
};

/** Invisible marker appended to every critic-posted review body so the review
 *  fetch can tell the critic's own reviews apart from human ones (they share one
 *  gh identity). HTML comments don't render in GitHub's UI. */
export const CRITIC_REVIEW_MARKER = "<!-- shepherd-critic -->";

/** Invisible marker the task agent prefixes onto a PR comment when it declines a
 *  critic finding. Lets the re-review fetch the author's justifications back out of
 *  the PR's comments (so a sound decline isn't blindly re-raised) without parsing
 *  free-form human chatter. HTML comments don't render in GitHub's UI. */
export const AUTHOR_RESPONSE_MARKER = "<!-- shepherd-author-note -->";

/** The opt-in command a maintainer posts on a Dependabot PR to make Dependabot
 *  rebase it onto the base branch. Posted by the dependabot-rebase endpoint. */
export const DEPENDABOT_REBASE_COMMAND = "@dependabot rebase";

const DEPENDABOT_IGNORE_LEVEL: Record<string, string> = {
  ignore_major: "major",
  ignore_minor: "minor",
  ignore_patch: "patch",
};

/** A package name as ecosystems spell it (`@types/chrome`, `github/codeql-action/init`,
 *  `com.acme:lib`, `uvicorn[standard]`). No whitespace, so a name read off a PR body can't carry a
 *  second command. `dependabotIgnoreTargets` in the UI offers only names this accepts: keep both
 *  in step. */
const DEPENDABOT_DEPENDENCY = /^[@A-Za-z0-9][@A-Za-z0-9._/:+[\],-]{0,213}$/;

/** The comment that runs `command`, or null for an unknown command or an unsafe dependency. The
 *  text is authored here, never by the client. A dependency selects the grouped PR form
 *  (`ignore DEP major version`); without one, the single-dependency form (`ignore this …`). */
export function dependabotCommandText(command: unknown, dependency?: unknown): string | null {
  if (command === "recreate") return "@dependabot recreate";
  if (typeof command !== "string" || !Object.hasOwn(DEPENDABOT_IGNORE_LEVEL, command)) return null;
  const level = DEPENDABOT_IGNORE_LEVEL[command];
  if (dependency === undefined) return `@dependabot ignore this ${level} version`;
  if (typeof dependency !== "string" || !DEPENDABOT_DEPENDENCY.test(dependency)) return null;
  return `@dependabot ignore ${dependency} ${level} version`;
}

/** Invisible marker appended to every issue-log comment Shepherd authors (the
 *  ⏸️ waiting / ✅ merged workflow notes). Lets a task spawned from that issue
 *  filter Shepherd's own machine chatter back out of the comment thread it feeds
 *  to the agent — they're posted under the operator's gh identity (so not `[bot]`)
 *  and would otherwise read as discussion. HTML comments don't render in GitHub's UI. */
export const SHEPHERD_ISSUE_LOG_MARKER = "<!-- shepherd-issue-log -->";

/** One issue comment on a PR (author responses to review rounds). */
export interface PrComment {
  /** Host-stable comment id, used to inject each author note into the critic exactly
   *  once (scoped to the round it responded to) rather than re-feeding every marked
   *  comment on every re-review. Empty when the host can't supply one. */
  id: string;
  author: string;
  body: string;
  createdAt: number; // epoch ms
}

/** One comment on an issue (the human discussion that refines the original request),
 *  fed into a task spawned from that issue alongside the body. `authorAssociation` is
 *  GitHub's per-comment relationship enum (OWNER | MEMBER | COLLABORATOR | CONTRIBUTOR |
 *  FIRST_TIME_CONTRIBUTOR | FIRST_TIMER | MANNEQUIN | NONE), used to scope the included
 *  comments to repo-standing authors — bounding the prompt-injection surface, which would
 *  otherwise widen from the single issue author to any GitHub commenter. */
export interface IssueComment {
  author: string;
  /** Numeric forge user id of the comment's author, matched against the agent App's bot user
   *  (#4305). Absent when the forge doesn't supply one. */
  authorId?: number;
  authorAssociation: string;
  body: string;
  createdAt: number; // epoch ms
}

/** Worst-of CI rollup: failure dominates, then pending, then success. */
export type ChecksState = "none" | "pending" | "success" | "failure";

/** GitHub's merge-eligibility signal (`mergeStateStatus`). Lowercase mirror of
 *  the GitHub enum (BEHIND | BLOCKED | CLEAN | DIRTY | DRAFT | HAS_HOOKS |
 *  UNKNOWN | UNSTABLE). */
export type MergeStateStatus =
  "behind" | "blocked" | "clean" | "dirty" | "draft" | "has_hooks" | "unknown" | "unstable";

/** A newest-review summary (critic-marked reviews excluded). Shared by PrStatus
 *  and the backlog PullRequest row. */
export interface PrReview {
  state: "approved" | "changes_requested" | "commented";
  author: string;
  submittedAt: number; // epoch ms
}

export interface PrReviewerState {
  state: "approved" | "changes_requested" | "commented";
  latestAt: number | null; // epoch ms when the terminal state was submitted
}

export interface PrReviewBlock {
  reviewer: string;
  state: "changes_requested";
  latestAt: number | null;
}

/** Who a manual merge would be taken over FROM (#2299) — the repo's configured responsibility for
 *  one PR, as `evaluateMergeGate` derives it. Absent ⇒ nothing to take over.
 *
 *  Deliberately NOT the same thing as `GitState.handoff`, which is a herd readout: that one is
 *  stamped only on an open + GREEN PR and is inferred from the PR's reviewers when a repo carries
 *  no `.shepherd/roles.json`. This is stamped from the roles file alone and regardless of CI, so
 *  the merge confirmation states exactly what the server's gate will re-derive when it runs — the
 *  two deriving it differently is what makes a confirmation read as stale. */
export interface MergeResponsibility {
  handoff?: "reviewer" | "merger";
  /** The responsible login; always set alongside `handoff`. */
  handoffWho?: string;
  /** The configured reviewer's login when they have active changes requested. */
  reviewBlockBy?: string;
}

/** An open PR surfaced in the backlog PRs tab. Lighter than PrStatus: it is a
 *  list row across all forge repos, not one session's live git state. */
export interface PullRequest {
  number: number;
  title: string;
  url: string;
  author: string;
  /** Which kind of PR this is — drives the PRs tab type tag. Computed via classifyPr. */
  kind: PrKind;
  createdAt: number; // epoch ms
  isDraft: boolean;
  /** null = host still computing mergeability. */
  mergeable: boolean | null;
  /** GitHub's merge-eligibility signal; absent on forges that don't supply it (Gitea).
   *  `dirty` is the earlier, definite conflict signal — `mergeable` lags it while GitHub
   *  computes — so the PRs-tab conflict chip reads both (see ui/src/lib/pr-conflict.ts). */
  mergeStateStatus?: MergeStateStatus;
  /** Worst-of CI rollup over the head commit. */
  checks: ChecksState;
  /** Per-check breakdown of the head commit (one entry per CI job / status
   *  context), powering the PRs tab's expand-the-dot view. Empty when the host
   *  reports no checks. */
  jobs: WorkflowJob[];
  /** Newest *human* review (critic-marked reviews excluded), or undefined. */
  latestReview?: PrReview;
  /** The PR's base (target) branch, populated ONLY when it is NOT the repo's
   *  default branch (e.g. an epic/stacked branch); `undefined` for the common
   *  default-targeting PR. This is intentionally NOT the raw base ref — do not
   *  rely on it to read a PR's actual target; it exists solely to surface
   *  non-default (stacked) PRs in the backlog PRs tab. Read {@link baseRefName}
   *  when you need the real target. */
  nonDefaultBase?: string;
  /** The PR's actual base (target) branch ref name, e.g. "main" — always populated when the host
   *  supplies it, unlike {@link nonDefaultBase}. The merge confirmation dialog names it, so the
   *  operator sees the branch the merge really lands on. */
  baseRefName?: string;
  /** Head commit SHA (`headRefOid`); drives the standalone critic's per-head dedup. */
  headSha?: string;
  /** Head branch name; used to skip PRs already managed by a live session. */
  headRefName?: string;
  /** Whether a fix may push to the head branch: true when it lives in this clone's `origin` and
   *  is not the repo's default branch, false when it is a contributor fork's branch or the default
   *  branch. Absent when the forge can't tell this time (no head repo or default branch in the
   *  payload). Up Next offers its push-only fix only on true and locks it while absent. */
  headPushable?: boolean;
  /** True when the head branch lives in another repository (a contributor's fork, or one deleted
   *  since), so its name says nothing about this repo's branches. Absent for the repo's own PRs
   *  and, on GitHub, always in fork mode. */
  foreignHead?: boolean;
  /** True when a GitHub Actions workflow run on this PR's head is awaiting manual
   *  approval to run (`conclusion=action_required` — the fork/outside-contributor &
   *  Actions-bot flavor; deployment-environment `waiting` gates are NOT detected).
   *  Display-only: does not affect merge gating. Absent ⇒ treat as false. */
  awaitingWorkflowApproval?: boolean;
  /** The method Shepherd would land this PR with (the forge's configured `mergeMethod`).
   *  Display-only — the merge confirmation dialog names it; the endpoints still resolve the
   *  method themselves. Absent on payloads that predate the field. */
  mergeMethod?: MergeMethod;
  /** Who a manual merge of this PR would be taken over from (#2299). Stamped by the PRs route,
   *  NOT by the forge. Absent ⇒ nothing to take over. */
  mergeGate?: MergeResponsibility;
}

/** Metadata for a report-only PR before Shepherd checks session ownership. */
export interface ResearchReportCandidate {
  url: string;
  headBranch: string;
  headSha: string;
  createdAt: number;
  path: string;
}

export interface PrStatus {
  state: "none" | "open" | "merged" | "closed";
  number?: number;
  url?: string;
  title?: string;
  /** ms epoch the PR was opened; undefined when there is no PR (or a cached
   *  payload predates the field). Drives the UI's "PR open for X" wait line. */
  createdAt?: number;
  /** null = host still computing mergeability. */
  mergeable?: boolean | null;
  checks: ChecksState;
  /** Names of the checks currently in flight (the `pending` subset of the rollup),
   *  e.g. `["verify / test", "PR hygiene / i18n"]`. Populated only on the GitHub
   *  `gh pr list` path; absent on the REST rate-limit fallback and on Gitea, and
   *  absent (rather than `[]`) when nothing is running. Drives the terminal
   *  "CI running: <names>" banner. Order isn't stable — compare as a set. */
  runningChecks?: string[];
  /** Per-check breakdown of the head commit with start/end times, from the same rollup as
   *  `checks`. Same availability as `runningChecks` (absent on the REST fallback and Gitea).
   *  Drives the session status panel. Order isn't stable — compare order-independently. */
  jobs?: WorkflowJob[];
  /** Head commit SHA of the PR branch; undefined when there is no PR. Drives
   *  "review this head once" dedup and per-push re-review. */
  headSha?: string;
  /** GitHub's last-change timestamp for the PR (ISO string, verbatim). A new review, comment or
   *  push moves it, so it keys the review-feedback fetch (#4126). Absent on Gitea and when there
   *  is no PR. */
  updatedAt?: string;
  /** Newest *human* PR review (critic-marked reviews excluded), or undefined. */
  latestReview?: PrReview;
  /** Latest terminal human review state per reviewer, critic-marked reviews excluded.
   *  Unscoped forge data; server role annotation turns this into `reviewBlock`. */
  reviewerStates?: Record<string, PrReviewerState>;
  /** True while a critic-marked "changes requested" review stands on the PR: GitHub keeps blocking
   *  the merge on it until it is dismissed. On Entire: one of our own findings is open. GitHub and
   *  Entire only; absent when none stands. */
  criticBlock?: boolean;
  /** GitHub logins with a pending review request on the PR (teams/bots without a
   *  login are dropped). Drives handoff inference when the repo has no
   *  `.shepherd/roles.json`. Optional: a cached payload predating the field ⇒ treat as `[]`. */
  requestedReviewers?: string[];
  /** PR author, used to exclude self-review requests. */
  authorLogin?: string;
  /** The resolved GitHub forge targets an upstream repository for this fork. */
  isFork?: boolean;
  /** true = PR is a draft / not ready-for-review. Optional; absent ⇒ treat as false downstream. */
  isDraft?: boolean;
  /** GitHub's merge-eligibility signal; undefined on forges that don't supply it (Gitea). */
  mergeStateStatus?: MergeStateStatus;
  /** The PR's actual base (target) branch ref name, e.g. "main". Drives the diff/recap
   *  base so they match the PR's "Files changed" even when it targets a non-default branch.
   *  Undefined when there is no PR, or on forges/payloads that don't supply it. Unlike
   *  {@link PullRequest.nonDefaultBase} this IS the raw base ref — safe to diff against. */
  baseRefName?: string;
  /** A deploy workflow is configured for this host. */
  deployConfigured: boolean;
  /** Who a manual merge of this PR would be taken over from (#2299). Stamped in `annotateHandoff`
   *  alongside the display handoff, but from the roles file alone and with no CI precondition —
   *  see {@link MergeResponsibility}. Absent ⇒ nothing to take over. */
  mergeGate?: MergeResponsibility;
  /** The method Shepherd would land this PR with (the forge's configured `mergeMethod`).
   *  Display-only — see {@link PullRequest.mergeMethod}. */
  mergeMethod?: MergeMethod;
  /** Claude Ship signs on this PR (#4145): Steward's watch label or a Claude App check run.
   *  Its checks are NOT part of `checks`/`jobs`/`runningChecks` — they are review gates, not
   *  CI. GitHub only; absent when no sign is present. */
  claudeShip?: ClaudeShipSignal;
}

/** What Claude Ship is doing on one PR (#4145). A check field is absent when that Claude App
 *  check run is not on the head; `none` means it completed neutral/skipped. */
export interface ClaudeShipSignal {
  /** The `claude-pr-steward-watching` label is on the PR: PR Steward may push to it. */
  stewardWatching: boolean;
  /** The Claude Code Review check run on the head. */
  codeReview?: ChecksState;
  /** The Claude Approvals check run on the head. */
  approvals?: ChecksState;
}

/** A session's forge kind plus its current PR status — the GET /api/sessions/:id/git
 *  payload and the value cached/pushed for the list overview. */
export interface GitState extends PrStatus {
  kind: ForgeKind;
  /** True when the repo has no CI to wait on (GitHub + no PR-triggered workflow), so a terminal
   *  `checks:"none"` should be treated as cleared for review/merge/surface rather than as a
   *  not-yet-green CI race. Stamped once in `annotateHandoff` (the poller + on-demand `/git`
   *  chokepoint); consumed via `checksCleared`. Absent ⇒ false. */
  noCi?: boolean;
  /** Who is up once the PR is open + green, when it isn't the operator — computed
   *  server-side from `.shepherd/roles.json` + the operator's login. Absent = the
   *  operator's turn (today's "awaiting merge"). Drives the herd's
   *  waiting-on-reviewer / waiting-on-merger groups. */
  handoff?: "reviewer" | "merger";
  /** The responsible login; absent for a fork waiting on unnamed maintainers. */
  handoffWho?: string;
  /** true when `handoff` was auto-inferred from PR reviewers (no
   *  `.shepherd/roles.json`); suppresses the outward issue-log comment, which
   *  stays opt-in to explicitly-configured roles. */
  handoffInferred?: boolean;
  /** Active changes requested by the configured reviewer, or a maintainer on an unconfigured fork. */
  reviewBlock?: PrReviewBlock;
  /** The open PR is listed in its base's merge queue: the queue lands it, nothing is the
   *  operator's turn. Stamped by the PR poller; carried across on-demand reads of the same head
   *  by `annotateHandoff`. Absent ⇒ false. */
  inMergeQueue?: boolean;
  /** Web URL of the backlog issue this session was spawned for (session.issueNumber),
   *  or absent when the session has no linked issue or the repo has no web forge
   *  (LocalForge). Lets GitRail surface an "open issue" link. */
  issueUrl?: string;
}

/** One job within a workflow run, mapped to the four-light CI vocab. */
export interface WorkflowJob {
  name: string;
  state: ChecksState;
  /** Link to the job on the host, when provided. */
  url?: string;
  /** Epoch ms the job started / completed, when the host reports it (GitHub CheckRuns only).
   *  Drives the session status panel's "running for N min" and per-check durations. */
  startedAt?: number;
  completedAt?: number;
  /** Median duration (ms) of this job's recent green runs on the same repo, as observed by
   *  Shepherd's own PR polls; absent until one has been seen. Stamped by the PR poller. */
  typicalMs?: number;
  /** This "job" stands for a whole workflow run that failed before creating any job, so no
   *  check rollup shows it; `url` is the run (#3831, src/ci-startup-failure.ts). Absent ⇒ false. */
  startupFailure?: boolean;
}

/** The latest run of one workflow on a repo's default branch, broken into its
 *  individual jobs. Surfaced in the backlog Actions tab (GitHub only). */
export interface WorkflowRun {
  /** Host run id (gh's `databaseId`) — the handle re-run / cancel act on. */
  runId: number;
  /** The workflow's stable id (gh's `workflowDatabaseId`) — the handle the
   *  run-history call filters on (`gh run list --workflow <id>`). */
  workflowId: number;
  workflowName: string;
  runUrl: string;
  headSha: string;
  createdAt: number; // epoch ms
  /** Worst-of state for the whole run (the run's own status/conclusion). */
  state: ChecksState;
  jobs: WorkflowJob[];
}

export type ForgeRepoVisibility = "public" | "private" | "internal" | "unknown";

/** Why a code scanning alert is dismissed (GitHub's `dismissed_reason` values we use). */
export type ForgeAlertDismissReason = "false positive" | "used in tests";

/** `dismissed`: closed now. `requested`: the repo delegates dismissal, so a dismissal request now
 *  waits for a reviewer and the alert stays open until then. */
export type ForgeAlertDismissal = "dismissed" | "requested";

/** Why a host can't list a repo's security alerts. Transient failures reject instead. */
export type ForgeAlertsUnavailable = "disabled" | "no-analysis" | "forbidden" | "not-found";

/** One read of a repo's open alerts. `truncated`: more alerts exist than the page limit. */
export type ForgeAlertList<T> =
  | { status: "ok"; alerts: T[]; truncated: boolean }
  | { status: "unavailable"; reason: ForgeAlertsUnavailable };

/** Open code scanning alert. Rule, message and path text is untrusted. */
export interface ForgeCodeScanningAlert {
  number: number;
  url: string;
  ruleId: string;
  ruleDescription: string;
  /** `critical` … `low`; null for a rule with no security severity (code quality). */
  securitySeverity: string | null;
  tool: string;
  cwes: string[];
  path: string;
  line: number | null;
  message: string;
  /** `test`, `generated`, `library`, `documentation`. */
  classifications: string[];
  createdAt: number;
}

/** Open Dependabot alert. Advisory text and package names are untrusted. */
export interface ForgeDependabotAlert {
  number: number;
  url: string;
  ecosystem: string;
  package: string;
  manifest: string;
  /** `runtime`, `development`, or null when the host doesn't know. */
  scope: string | null;
  severity: string;
  ghsaId: string;
  cveId: string | null;
  summary: string;
  cwes: string[];
  patchedVersion: string | null;
  createdAt: number;
}

/** One job of a {@link ForgeRun}, with the host's RAW conclusion (`failure`, `skipped`, …). */
export interface ForgeRunJob {
  id: number;
  name: string;
  conclusion: string | null;
}

/** A default-branch workflow run with the host's RAW status/conclusion/event strings (not the
 *  four-light {@link ChecksState}), for `ctx.forge.runs` (#2539). `jobs` is absent on summary
 *  rows — fetch via {@link GitForge.runJobs}. */
export interface ForgeRun {
  id: number;
  workflowName: string;
  /** Workflow file path (GitHub `.github/workflows/ci.yml`; Gitea the workflow id, e.g. `ci.yml`). */
  workflowFile: string;
  event: string;
  /** `completed` once finished; anything else (`queued`, `in_progress`, …) is still running. */
  status: string;
  conclusion: string | null;
  attempt: number;
  headSha: string;
  /** The branch the run ran on (GitHub `head_branch`); absent when the forge doesn't report it. */
  headBranch?: string;
  createdAt: number; // epoch ms
  url: string;
  jobs?: ForgeRunJob[];
}

export interface OpenPrInput {
  head: string;
  base: string;
  title: string;
  body: string;
  draft?: boolean;
}

/** Thrown by a forge's openPr when the head branch has no net diff vs the base — there is
 *  nothing to open a PR for (already landed, or commits that net to zero). Forge-agnostic so a
 *  caller (epic landing, #635) can resolve "nothing to land" instead of retrying openPr forever. */
export class EmptyDiffError extends Error {
  constructor(
    readonly head: string,
    readonly base: string,
    cause?: unknown,
  ) {
    super(`no commits between ${base} and ${head}`);
    this.name = "EmptyDiffError";
    if (cause !== undefined) this.cause = cause;
  }
}

/** See {@link GitForge.repoMergeSettings}. */
export interface RepoMergeSettings {
  /** The default branch only takes changes through a PR (a host rule refuses direct pushes). */
  requiresPr: boolean;
  /** The repo permits host auto-merge; null when the host did not say. */
  autoMergeAllowed: boolean | null;
  /** The operator may change repo settings (e.g. turn auto-merge on). */
  canAdminister: boolean;
  /** The repo's plan lacks rulesets and auto-merge (private repo on GitHub Free); set only when true. */
  planLimited?: boolean;
}

/** See {@link GitForge.repoForgeSettings} (Readiness → Forge settings, #3106). */
export interface RepoForgeSettings {
  defaultBranch: string;
  /** Which merge methods the repo allows; null when the host did not say. */
  mergeMethods: Record<MergeMethod, boolean> | null;
  /** Host auto-merge allowed; null when the host did not say. */
  autoMergeAllowed: boolean | null;
  /** Head branches are deleted after merge; null when the host did not say. */
  deleteBranchOnMerge: boolean | null;
  /** Required status-check contexts on the default branch (rulesets ∪ classic protection);
   *  null when unreadable. */
  requiredChecks: string[] | null;
  /** Required checks with the GitHub App each is pinned to (null = any source); null when
   *  unreadable. */
  requiredCheckSources: RequiredCheckSource[] | null;
  /** Who may bypass the default branch's rules: ruleset bypass actors, classic `enforce_admins`
   *  when admins aren't enforced, classic PR-review bypass allowances. Display identifiers;
   *  null when any part is unreadable (bypass lists need admin). */
  bypassActors: string[] | null;
  /** An active rule dismisses stale approvals on push; null when unreadable. */
  dismissStaleReviews: boolean | null;
  /** Deployment environments and their branch policy; null when unreadable. */
  environments: ForgeEnvironment[] | null;
  /** The asked-for label exists in the repo. */
  labelExists: boolean;
  canAdminister: boolean;
  canPush: boolean;
  /** The repo's plan lacks rulesets and auto-merge (private repo on GitHub Free). */
  planLimited: boolean;
}

export interface RequiredCheckSource {
  context: string;
  /** GitHub App the check is pinned to; null when any source may report it. */
  appId: number | null;
}

export interface ForgeEnvironment {
  name: string;
  /** `all`: any branch may deploy; `protected`: protected branches only; else the custom
   *  branch/tag policies. */
  branchPolicy: "all" | "protected" | { name: string; type: "branch" | "tag" }[];
}

/** Repo settings {@link GitForge.patchRepoSettings} may change. */
export interface RepoSettingsPatch {
  mergeMethods?: Record<MergeMethod, boolean>;
  deleteBranchOnMerge?: boolean;
}

export interface MergeInput {
  method: MergeMethod;
  deleteBranch: boolean;
  /** Permit landing a PR that belongs to a GitHub stack (#2059). Merging a stack layer also
   *  merges EVERY unmerged layer below it, atomically — layers Shepherd never gated on CI or
   *  the critic. So the flag is opt-in per call site: operator-initiated merges (the Backlog
   *  Merge button, the session merge endpoint) set it; autonomous ones (merge train, epic
   *  landing/retire) leave it unset and get a {@link StackedMergeRefusedError} instead.
   *  Absent/false ⇒ refuse. Even when set, a stack outside a merge queue whose head does not
   *  contain the trunk's current tip is refused with {@link StackUntestedError} (#3192).
   *  No effect on hosts without a stack concept (Gitea, Local). */
  allowStacked?: boolean;
  /** Bind the merge to the revision that was confirmed (#2299) or gated: the host refuses the
   *  merge if the PR's head moved since. Set by the manual merge endpoints from the confirmation
   *  dialog's payload, and by EVERY autonomous caller (merge train, epic retire/land) from the
   *  head its CI + critic gate evaluated — they never merge without one (F09). GitHub enforces it
   *  via the live-head probe and `--match-head-commit`, Gitea via `head_commit_id` (>= 1.17;
   *  older Gitea ignores it), Local by comparing the branch tip before the squash. */
  expectedHeadSha?: string;
}

/** Base for the merge outcomes that are NOT "the PR is merged" (#2059).
 *
 *  `GitForge.merge` returns `Promise<void>`, so its resolution means exactly one thing: the PR
 *  landed. GitHub's async merge API (`merge-async`, the only path that works on stacked PRs) has
 *  outcomes that are neither success nor failure — a merge-queue handoff, a poll that outlived its
 *  budget — and callers must treat those as "leave the session alone", not as a merge error.
 *  Signalling them as typed throws keeps `merge()`'s contract intact and avoids widening the
 *  return type across the ~50 test doubles that implement it as `Promise<void>`.
 *
 *  Every subclass means the same thing to a caller: do NOT settle/archive the session, and do
 *  NOT count a merge failure against it. Discriminate on {@link code}, not the message. */
export abstract class MergeNotCompletedError extends Error {
  /** Stable discriminator, safe to surface to the client and to branch on. */
  abstract readonly code:
    "stacked_refused" | "stack_untested" | "merge_enqueued" | "merge_pending" | "merge_not_ready";
}

/** The host's merge gates hold the merge (Entire: a finding, a required check, a branch behind its
 *  base), or Shepherd does because Entire's passed over a finding that is still open (#4762).
 *  Nothing merged, and it can clear without a new head, so it is not a failure. */
export class MergeNotReadyError extends MergeNotCompletedError {
  readonly code = "merge_not_ready" as const;
  constructor(
    readonly prNumber: number,
    /** The host's reason code or sentence. */
    readonly reason: string,
  ) {
    super(`pull request #${prNumber} is not ready to merge: ${reason}`);
    this.name = "MergeNotReadyError";
  }
}

/** The repo keeps no draft state (Entire without its approvals gate), so the PR cannot be a draft. */
export class DraftsUnsupportedError extends Error {
  readonly code = "drafts_unsupported" as const;
  constructor() {
    super(
      "Entire keeps no draft state on this repo: turn on its approvals gate, or turn off draft mode in Shepherd",
    );
    this.name = "DraftsUnsupportedError";
  }
}

/** A stacked merge outside a merge queue whose head does not contain the trunk's current tip
 *  (#3192): the combination merge-async would land was never tested, since GitHub restacks onto
 *  the moved trunk at merge time and runs no CI on the result. Also thrown when that could not be
 *  established (unknown trunk or head, failed read) — fail closed. Thrown BEFORE any mutating
 *  request; the cure is restacking onto the trunk. */
export class StackUntestedError extends MergeNotCompletedError {
  readonly code = "stack_untested" as const;
  constructor(
    readonly prNumber: number,
    readonly trunk?: string,
  ) {
    super(
      `pull request #${prNumber} was not tested against the current tip of ${
        trunk ? `\`${trunk}\`` : "its stack's trunk"
      }; restack onto it before merging`,
    );
    this.name = "StackUntestedError";
  }
}

/** A stacked PR reached a merge call site that did not opt in via `MergeInput.allowStacked`.
 *  Thrown BEFORE any mutating request, so nothing was attempted on the host. */
export class StackedMergeRefusedError extends MergeNotCompletedError {
  readonly code = "stacked_refused" as const;
  constructor(
    readonly prNumber: number,
    /** 1-based position within the stack and the stack's size, when the host reported them.
     *  Advisory only — presence of a stack object is what makes a PR stacked. */
    readonly position?: number,
    readonly size?: number,
  ) {
    super(
      `pull request #${prNumber} belongs to a stack${
        position && size ? ` (layer ${position} of ${size})` : ""
      }; merging it would also land every unmerged layer below it`,
    );
    this.name = "StackedMergeRefusedError";
  }
}

/** The async merge landed the PR in a merge queue (`status: "enqueued"`). Terminal for the merge
 *  REQUEST — polling stops — but the PR is NOT merged yet, so the caller must not settle it. The
 *  PR poller observes the eventual merge through the normal path. */
export class MergeEnqueuedError extends MergeNotCompletedError {
  readonly code = "merge_enqueued" as const;
  constructor(readonly prNumber: number) {
    super(`pull request #${prNumber} was added to the merge queue; it has not merged yet`);
    this.name = "MergeEnqueuedError";
  }
}

/** The async merge was still `pending` when the poll budget ran out. Non-destructive: the merge
 *  continues host-side and may well succeed, so this is neither a success nor a failure. */
export class MergePendingError extends MergeNotCompletedError {
  readonly code = "merge_pending" as const;
  constructor(readonly prNumber: number) {
    super(`pull request #${prNumber} is still merging; gave up waiting for the result`);
    this.name = "MergePendingError";
  }
}

/** One GitHub pull-request stack, as the stacked-PR API surface reports it (#2068).
 *
 *  Public preview on the host side: every stacked-PR docs page says "subject to change", so treat
 *  a shape change as expected maintenance rather than a defect. */
export interface StackInfo {
  /** The stack's own number — the handle every write endpoint takes (`/stacks/{number}/…`).
   *  NOT a pull-request number. */
  number: number;
  /** The stack's TRUNK: the branch the whole stack lands on. NOT the branch a given layer
   *  directly targets, which for any layer above the bottom is the layer below it. Every layer
   *  is evaluated against the trunk's rules, so this is the field consumers actually need. */
  baseRef: string;
  /** Stack membership, BOTTOM → TOP, as the host ordered it. Includes layers that have already
   *  merged — the list describes the stack as composed, not what is left to land. */
  prNumbers: number[];
  /** 1-based position of the pull request the read was keyed on, and the membership count.
   *  Advisory (message text); absent when the read was not keyed on a pull request. */
  position?: number;
  size?: number;
}

export interface RedeployInput {
  workflow: string;
  ref: string;
}

/** Number-keyed PR metadata for the standalone critic. Fetched once at spawn time
 *  (body/base/fork) and re-fetched at finalize (state). Number-keyed so a recurring
 *  or fork head branch name can't resolve a different PR. */
export interface PrReviewMeta {
  body: string;
  baseRefName: string;
  isCrossRepository: boolean;
  /** Live PR state, number-keyed (unlike branch-keyed prStatus). */
  state: "open" | "merged" | "closed" | "none";
}

/** A critic review verdict the forge can post. Shepherd never approves a PR. */
export type ReviewEvent = "REQUEST_CHANGES" | "COMMENT";

export interface PostReviewInput {
  event: ReviewEvent;
  body: string;
}

/** One per-repo open-PR fetch (`gh pr list --state open`) mapped into every shape its
 *  consumers need, so a single query feeds the PRs-tab rows and the pr-poller batch. */
export interface OpenPrSnapshot {
  /** Backlog PRs-tab rows (newest-first, as listPullRequests returns today). */
  prs: PullRequest[];
  /** pr-poller batch keyed by headRefName, as listOpenPrStatuses returns today. Outside fork mode
   *  it holds only PRs whose head is in the repo itself; the others are in {@link foreign}. */
  statuses: Map<string, PrStatus>;
  /** Statuses of the open PRs whose head is in another repository, for readers that key on the PR
   *  number. Absent on test doubles. */
  foreign?: PrStatus[];
  /** True when ≥200 open PRs were returned (tail truncated by the --limit 200 cap). */
  capped: boolean;
  /** Transport used to produce this snapshot; absent on older/test doubles. */
  source?: "graphql" | "rest";
}

/** One workflow-run artifact, for `ci_download`. `name` comes from the repo's CI config. */
export interface ForgeRunArtifact {
  id: number;
  name: string;
  sizeBytes: number;
  expired: boolean;
}

/** One piece of review feedback on a PR, normalized from GitHub (#4126). */
export interface PrFeedbackItem {
  /** Stable id: `review:<databaseId>` | `rc:<databaseId>` | `ic:<databaseId>`. */
  id: string;
  /** `review` = review body, `rc` = inline review comment, `ic` = PR conversation comment. */
  kind: "review" | "rc" | "ic";
  /** Author login as GitHub returns it (`""` when absent, e.g. a deleted account). */
  author: string;
  /** The author is a GitHub App / bot account (GraphQL `__typename === "Bot"`). */
  isBot: boolean;
  body: string;
  /** Epoch ms (a review's `submittedAt`). */
  createdAt: number;
  /** Kind `review` only. */
  reviewState?: "approved" | "changes_requested" | "commented";
  /** Kind `rc` only: the commented file. */
  path?: string;
  /** Kind `rc` only: the commented line; null when outdated. */
  line?: number | null;
  /** Kind `rc` only: `review:<databaseId>` of the review the comment belongs to. */
  parentReviewId?: string;
  /** Kind `rc` only: the comment's thread is resolved. */
  resolved?: boolean;
  /** Kind `rc` only: the review thread's GraphQL node id (#4139), the resolve target. */
  threadId?: string;
}

/** A PR's review feedback plus its author, from {@link GitForge.listPrFeedback}. */
export interface PrFeedback {
  prAuthor: string;
  items: PrFeedbackItem[];
}

export interface GitForge {
  readonly kind: ForgeKind;
  readonly slug: string | null;
  /** Repository identity from the clone's `origin` remote. In fork mode, `slug`
   *  remains the upstream repository while this identifies the fork. */
  readonly originSlug?: string | null;
  /** Lower-case host of the clone's `origin` remote — where `originSlug` lives, so a configured
   *  GitHub Enterprise host names itself, never `github.com`. Absent/null when unknown. */
  readonly originHost?: string | null;
  /** Default merge method for this host (from config; "squash" if unset). */
  readonly mergeMethod: MergeMethod;
  /** Configured deploy workflow filename, or null if redeploy is unavailable. */
  readonly deployWorkflow: string | null;
  /** Repo's web home page (e.g. https://github.com/owner/repo); null when unbuildable; absent → null. */
  readonly webUrl?: string | null;
  /** True when this forge runs in fork mode — `origin` is a fork and `slug` is the
   *  upstream it was forked from (the `gh repo fork --clone` topology). Drives the
   *  repo picker's per-fork "Sync fork" affordance. Absent/false ⇒ not a fork. */
  readonly isFork?: boolean;
  /** True only for the lightweight LocalForge (no remote/PR surface). Optional and
   *  defined only where true — mirrors {@link isFork}; absent ⇒ falsy ⇒ not lightweight.
   *  Lets callers gate the no-PR-surface paths (nightly docs, worktree reaping) without
   *  branching on `kind`. NB: the issue (#1096) proposed a `isLightweight()` method; a
   *  readonly property is used here for consistency with the other capability flags. */
  readonly isLightweight?: boolean;
  listIssues(): Promise<Issue[]>;
  /** Open issues read live, past every cache, saying whether the listing is known to be whole.
   *  For callers that act on an issue's ABSENCE; {@link listIssues} truncates silently. Absent ⇒
   *  completeness can't be told, so treat the listing as incomplete. */
  listOpenIssuesFresh?(): Promise<OpenIssueListing>;
  /** Active-label issues, paginated independently of the general backlog's display cap. */
  listClaimedIssues?(): Promise<Issue[]>;
  /** Open PRs for the backlog PRs tab (newest first), capped server-side. */
  listPullRequests(): Promise<PullRequest[]>;
  /** Lightweight issue/PR counts (+ GitHub CI rollup / PR-kind split) for the overview
   *  row. Each adapter answers in its own way; the caller never branches on `kind`. */
  listBacklogCounts(): Promise<RepoCounts>;
  /** Latest run per workflow on the default branch, with per-job breakdown, for
   *  the backlog Actions tab. Optional: only hosts with an Actions API implement
   *  it (GitHub); others omit it and the tab shows a "GitHub only" state. */
  listWorkflowRuns?(): Promise<WorkflowRun[]>;
  /** Re-run a workflow run by id. `failedOnly` re-runs just the failed jobs
   *  (`gh run rerun --failed`); otherwise the whole run. Optional: only Actions
   *  hosts (GitHub) implement it; others omit it and the tab hides the button. */
  rerunWorkflowRun?(runId: number, o: { failedOnly: boolean }): Promise<void>;
  /** Cancel an in-progress workflow run by id (`gh run cancel`). Optional, same
   *  GitHub-only gating as {@link rerunWorkflowRun}. */
  cancelWorkflowRun?(runId: number): Promise<void>;
  /** Prior runs of one workflow on the default branch (summary rows; `jobs`
   *  empty), newest-first, capped by `limit`. Optional, GitHub-only like
   *  {@link listWorkflowRuns}; other forges omit it and the history UI degrades. */
  listWorkflowRunHistory?(workflowId: number, o: { limit: number }): Promise<WorkflowRun[]>;
  /** Per-job breakdown for a single run, lazy-loaded when a history row expands.
   *  Optional, same GitHub-only gating as {@link listWorkflowRunHistory}. */
  listRunJobs?(runId: number): Promise<WorkflowJob[]>;
  /** Resolve the id of a PR head's most recent FAILED workflow run, so a one-click
   *  "Retry CI" can rerun it (a `ci-red` hold carries only the PR number, not a runId).
   *  Prefers a run whose headSha matches the PR head, else the newest failed run on the
   *  head branch; null when none. Optional, same GitHub-only gating as
   *  {@link rerunWorkflowRun} — pairs with it for the retry-ci endpoint. Note: resolves runs
   *  on the base repo's head branch, so a fork-origin PR (runs live in the fork) yields null. */
  latestFailedRunForPr?(prNumber: number): Promise<number | null>;
  /** Default-branch runs in ANY status with id > `sinceId` (one page, unordered). Summary
   *  rows may omit `jobs`. Optional: `ctx.forge.runs` refuses `unsupported` without it. */
  listDefaultBranchRuns?(o: { sinceId?: number }): Promise<ForgeRun[]>;
  /** Every workflow run of one head commit, any status (one REST page, summary rows without
   *  `jobs`). Finds a run that failed before creating any job, which no check rollup shows
   *  (#3831). Rejects on a failed read. Optional: GitHub only. */
  headWorkflowRuns?(headSha: string): Promise<ForgeRun[]>;
  /** One run with its jobs, fresh (reflects a rerun's new attempt); null when not found. */
  getRunDetail?(runId: number): Promise<ForgeRun | null>;
  /** Raw jobs of one run, for summary rows from {@link listDefaultBranchRuns}. */
  runJobs?(runId: number): Promise<ForgeRunJob[]>;
  /** One run's artifacts (one REST page of 100). Optional: GitHub only (`ci_download`). */
  listRunArtifacts?(runId: number): Promise<ForgeRunArtifact[]>;
  /** Raw log text, untrusted: one job's full log when `jobId` is set, else the run's
   *  failed-step logs. Optional: GitHub only (`ci_download`). */
  runLogText?(runId: number, o: { jobId?: number }): Promise<string>;
  /** Stream an artifact's zip into `destFile` (created exclusively) under `maxBytes`; resolves
   *  with the byte count. Never extracts. Optional: GitHub only (`ci_download`). */
  downloadArtifactZip?(
    artifactId: number,
    destFile: string,
    o: { maxBytes: number; signal?: AbortSignal },
  ): Promise<number>;
  /** Every failed step's full log lines, grouped by job + step in log order. Untrusted text. */
  failedRunStepLogs?(runId: number): Promise<{ job: string; step: string; lines: string[] }[]>;
  /** Open code scanning alerts on the default branch. Optional: GitHub only. Rejects on a
   *  rate limit or server error; a failed read is never an empty list. */
  listCodeScanningAlerts?(): Promise<ForgeAlertList<ForgeCodeScanningAlert>>;
  /** Open Dependabot alerts. Same contract as {@link listCodeScanningAlerts}. */
  listDependabotAlerts?(): Promise<ForgeAlertList<ForgeDependabotAlert>>;
  /** The repo's visibility, read fresh; `unknown` on any failure. Optional: GitHub only. */
  repoVisibility?(): Promise<ForgeRepoVisibility>;
  /** Dismiss one open code scanning alert with a reason and a comment (truncated to GitHub's 280
   *  chars). Where the repo delegates dismissal, files a dismissal request instead. Rejects on any
   *  other failure. Optional: GitHub only. */
  dismissCodeScanningAlert?(
    number: number,
    reason: ForgeAlertDismissReason,
    comment: string,
  ): Promise<ForgeAlertDismissal>;
  /** The newest PR whose head is `headBranch` in this repo itself (in fork mode: in our fork). A
   *  PR from another repository with the same branch name is never returned; read that one with
   *  {@link prStatusByNumber}. */
  prStatus(headBranch: string): Promise<PrStatus>;
  /** One PR's live status by number, wherever its head lives. Rejects when it can't be read.
   *  Optional: GitHub, Gitea and Entire implement it. */
  prStatusByNumber?(prNumber: number): Promise<PrStatus>;
  prResearchReportCandidates?(
    headBranch: string,
    knownNumbers: readonly number[],
  ): Promise<ResearchReportCandidate[]>;
  /** {@link prStatus} for many heads in one batched read (#2743). A head missing from the result
   *  is unknown — the caller falls back to `prStatus` for it. Never rejects. */
  prStatusMany?(headBranches: string[]): Promise<Map<string, PrStatus>>;
  /** The operator's own login on this host (`gh api user`), cached. Drives the
   *  "is the configured reviewer/merger someone *other* than me" decision. Null
   *  when it can't be resolved. Optional: hosts without an identity API omit it. */
  currentUser?(): Promise<string | null>;
  /** Logins with access to the repo, for the roles dialog's people picker.
   *  `unavailable` is true when the host refused the list (e.g. GitHub 403 with no
   *  push access) and no alternative candidate source is available. Optional. */
  listCollaborators?(): Promise<{
    logins: string[];
    unavailable: boolean;
    source?: "collaborators" | "assignees";
  }>;
  /** Explicitly request a human review; never invoked by setting repo roles. */
  requestReview?(prNumber: number, reviewer: string): Promise<void>;
  /** Review bodies, inline review comments and conversation comments on `prNumber`, normalized
   *  (#4126). Unfiltered: eligibility is the caller's call. Rejects on a host error. Optional:
   *  only GitHub implements it; absent ⇒ the review-feedback steer is inert for the repo. */
  listPrFeedback?(prNumber: number): Promise<PrFeedback>;
  /** Whether `login` has write (or admin) permission on the repo. Fails closed: any error
   *  resolves false. Optional: absent ⇒ no human feedback counts as having standing. */
  hasWriteAccess?(login: string): Promise<boolean>;
  /** Reply `body` on review thread `threadId`, then resolve it (#4139). Rejects on a host error
   *  or under the GraphQL backoff. Optional: only GitHub implements it; absent ⇒ no resolving. */
  replyAndResolveThread?(threadId: string, body: string): Promise<void>;
  openPr(o: OpenPrInput): Promise<PrStatus>;
  /** Whether the operator has push access to the repo on this host. Gates the
   *  gitignore-adopt flow (no push → it can't open the adopt PR; the caller shows
   *  an info toast rather than an error). Optional: hosts without an access API omit
   *  it and the adopter treats absence as "no push access". */
  canPush?(): Promise<boolean>;
  /** Sync the fork's default branch from the upstream on the host (`gh repo sync`),
   *  keeping the fork current so fresh PR branches cut off it aren't already behind.
   *  Only meaningful in fork mode ({@link isFork}); throws on a non-fork forge and
   *  propagates the host error (auth / a diverged fork default) for the caller to
   *  classify. The local clone is fast-forwarded separately by the caller. Optional:
   *  only hosts with a fork-sync API (GitHub) implement it; others omit it and the
   *  sync-fork endpoint 400s. */
  syncFork?(): Promise<void>;
  /** The repo's default branch name (the promote PR's base). */
  defaultBranch(): Promise<string>;
  /** Short-names of all host branches under `prefix` (e.g. `"epic/"`), `refs/heads/`
   *  stripped. Used by epic-branch divergence detection (#645) to spot stray `epic/*`
   *  branches that diverge from the pinned integration branch. Optional: only hosts with a
   *  matching-refs API (GitHub) implement it; absent → divergence signal (c) degrades to off. */
  listBranches?(prefix: string): Promise<string[]>;
  /** Ensure a branch exists on the host, creating it at `fromRef`'s tip when absent
   *  (idempotent; a present branch is left untouched — its tip is NOT reset). Used to
   *  cut an epic integration branch off the default branch. Optional: hosts without a
   *  refs API omit it and the caller skips epic-branch orchestration. */
  ensureBranch?(branch: string, fromRef: string): Promise<void>;
  merge(prNumber: number, o: MergeInput): Promise<void>;
  /** PR numbers currently in `base`'s merge queue, or null when `base` has no merge queue
   *  (#3223). Throws when the host could not be asked. Optional: hosts without merge queues
   *  omit it and the merge train keeps its queue-less behavior. */
  mergeQueueEntries?(base: string): Promise<number[] | null>;
  /** Post a plain issue comment on a PR (`gh pr comment`). Optional: only hosts
   *  with a comment API (GitHub) implement it; others omit it and the
   *  dependabot-rebase endpoint 400s. */
  comment?(prNumber: number, body: string): Promise<void>;
  /** Edit an open PR's title and/or body (`gh pr edit`). Used to refresh a rolled-up
   *  docs PR's body so it matches the force-pushed diff (doc agent), and by an agent's
   *  `edit_pr`. Optional: only hosts with a PR-edit API (GitHub, Entire) implement it; others
   *  omit it and the caller logs that the body may be stale. */
  editPr?(prNumber: number, o: { title?: string; body?: string }): Promise<void>;
  /** Flip an open draft PR to ready-for-review (`gh pr ready <n>`). Optional: only
   *  hosts with a draft API implement it; the draft-reconcile service treats absence
   *  as "cannot promote on this host". */
  markReady?(prNumber: number): Promise<void>;
  /** Convert an open ready PR back to draft (`gh pr ready <n> --undo`). Optional,
   *  same host gating as {@link markReady}. */
  convertToDraft?(prNumber: number): Promise<void>;
  /** Close an open PR without merging it. Optional: hosts without a PR-close API omit it. */
  closePr?(prNumber: number): Promise<void>;
  /** How the default branch takes changes, for the roles panel: whether it requires a PR and
   *  whether the repo allows host auto-merge. Optional: hosts without these APIs omit it. */
  repoMergeSettings?(): Promise<RepoMergeSettings>;
  /** Readiness → Forge settings snapshot (#3106): merge methods, auto-merge, branch cleanup,
   *  required checks and whether `label` exists. Optional: GitHub only. */
  repoForgeSettings?(label: string): Promise<RepoForgeSettings>;
  /** The merge methods the repo allows, for Up Next's Merge ▾ menu; null when the host did not
   *  say. Optional: GitHub only — without it the menu is not offered. */
  allowedMergeMethods?(): Promise<MergeMethod[] | null>;
  /** Change repo merge settings (needs admin). Optional, same gating as {@link repoForgeSettings}. */
  patchRepoSettings?(patch: RepoSettingsPatch): Promise<void>;
  /** Add a ruleset requiring `contexts` on the default branch (needs admin). Optional, same gating. */
  createRequiredChecksRuleset?(contexts: string[]): Promise<void>;
  /** Create a repo label (needs push). Optional, same gating. */
  createRepoLabel?(name: string): Promise<void>;
  /** Arm the host's auto-merge on a PR so it lands once its required checks pass
   *  (`gh pr merge --auto`). The host refuses when the PR's head is not `headSha`: PRs are looked
   *  up by branch name, which a stranger's fork PR can share. Optional: hosts without auto-merge
   *  omit it. */
  enableAutoMerge?(prNumber: number, method: MergeMethod, headSha: string): Promise<void>;
  /** Turn on the repo setting that permits auto-merge at all (needs admin). Optional,
   *  same host gating as {@link enableAutoMerge}. */
  enableRepoAutoMerge?(): Promise<void>;
  redeploy(o: RedeployInput): Promise<void>;
  /** Post a critic review (request-changes / comment) on a PR. Returns the
   *  review's URL when the host provides one. */
  postReview(prNumber: number, o: PostReviewInput): Promise<{ url?: string }>;
  /** Dismiss every standing "changes requested" review the critic itself posted on the PR
   *  (critic-marked and authored by {@link currentUser}); returns how many. Throws when the login is
   *  unknown or a dismissal fails. On Entire this resolves the critic's own open findings.
   *  Optional: GitHub and Entire only. */
  dismissCriticReviews?(prNumber: number, message: string): Promise<number>;
  /** Issue comments on a PR (oldest first), used to read back the author's
   *  responses to earlier review rounds. Optional: only hosts with a comments API
   *  implement it (GitHub); others omit it and no author notes are surfaced. */
  listPrComments?(prNumber: number): Promise<PrComment[]>;
  /** The changed file paths of a PR, a rename's old path included. Used by the epic-landing
   *  migration-awareness check (#645) and the protected-path hold (#4587, which fails closed
   *  without it). GitHub, Gitea, Entire and the local forge implement it. */
  prChangedPaths?(prNumber: number): Promise<string[]>;
  /** #4653: the top-level `.github/workflows` entries at commit `sha`, read from the host (never
   *  the local object store agents share). [] when the commit has no workflows dir. Throws on a
   *  failed read. Optional: GitHub implements it (path-filter checks are GitHub-only). */
  workflowFilesAt?(sha: string): Promise<WorkflowFile[]>;
  /** The last `limit` merged PRs, newest first, each with its changed paths (up to 100 per PR).
   *  Seeds protected-path proposals (#4599). Optional: GitHub implements it; others omit it. */
  listMergedPrs?(limit: number): Promise<MergedPr[]>;
  /** Number-keyed PR metadata for the standalone critic: body + base branch + fork flag +
   *  live state, via `gh pr view <number>`. Number-keyed so a recurring/fork head branch
   *  name can't resolve a different PR (unlike branch-keyed prStatus). Optional: only hosts
   *  with a PR-view API (GitHub) implement it; others omit it and the standalone critic skips
   *  that PR. Returns null when the PR is gone/unreadable. */
  prReviewMeta?(prNumber: number): Promise<PrReviewMeta | null>;
  /** Close an issue by number (best-effort; used by the drain to retire a backlog
   *  issue once its auto PR merges). Optional: hosts without an issues-close API omit it. */
  closeIssue?(issueNumber: number): Promise<void>;
  /** Post a plain comment on an issue (the issue-log's workflow protocol: one note
   *  when the session's PR enters the waiting-on-handoff state, one when it merges).
   *  Best-effort; optional (hosts without an issue-comment API omit it and the
   *  issue-log stays silent). */
  commentIssue?(issueNumber: number, body: string): Promise<void>;
  /** Ensure the PR body links the issue so the forge auto-closes it on merge.
   *  Idempotent: appends a `Closes #<issueNumber>` line only when no closing
   *  keyword for that issue is already present. Best-effort; optional (hosts
   *  without a PR-body edit API omit it). #3245: `issueSlug` names the repo whose tracker holds
   *  the issue when that is not this one — the link is then the cross-repo `Closes owner/name#n`. */
  ensureIssueLink?(prNumber: number, issueNumber: number, issueSlug?: string): Promise<void>;
  /** Stamp a label on an issue, creating it on the host if absent (best-effort; the
   *  drain claims a backlog issue with `ACTIVE_LABEL` when it spawns, so a second
   *  shepherd instance skips it). Optional: hosts without a label API omit it and
   *  claims degrade to single-instance local dedup. */
  addIssueLabel?(issueNumber: number, label: string): Promise<void>;
  /** Remove a label from an issue (best-effort; releases the drain's claim when an
   *  auto session is abandoned, returning the issue to the pool). Optional. */
  removeIssueLabel?(issueNumber: number, label: string): Promise<void>;
  /** Fetch ONE issue fresh (UNCACHED) by number, for the drain's pre-spawn claim
   *  re-check. The cached `listIssues` view a candidate is selected from can be up to
   *  `issuesTtlMs` stale, so a second instance may still see an issue another instance
   *  stamped `ACTIVE_LABEL` on seconds ago. A fresh single-issue read closes that
   *  stale-cache window: if it already carries the claim, the spawn is yielded. Returns
   *  null when the issue is gone/unreadable. Best-effort and optional — hosts without it
   *  (or a transient failure → null) fall back to the cached candidate set + local dedup. */
  getIssue?(issueNumber: number): Promise<Issue | null>;
  /** Issue comments (oldest first), fed into a task spawned from the issue so the
   *  agent sees the discussion that refined the request, not just the body. Optional:
   *  only hosts with a comments API (GitHub) implement it; others omit it and the spawn
   *  prompt stays body-only. Best-effort — the caller wraps the call so a failure never
   *  blocks or fails a spawn. */
  listIssueComments?(issueNumber: number): Promise<IssueComment[]>;
  /** Fresh, complete mention/link evidence, including PRs without closing keywords.
   * null means unreadable or incomplete; callers must not infer absence from it. */
  issuePullRequestReferences?(issueNumber: number): Promise<IssuePullRequestReference[] | null>;
  /** Open a new issue (capture-extension delivery path). Returns the created
   *  issue's number + URL. Optional: hosts without an issue-create API omit it
   *  and POST /api/issues 400s. */
  createIssue?(o: { title: string; body: string }): Promise<{ number: number; url: string }>;
  // Epic structure (GitHub only; absent → markdown fallback)
  /** The whole {@link EpicStructure} in one cached read (#2807), instead of the N + 2 calls of
   *  getIssue + listSubIssues + one listBlockedBy per child. Optional: forges without it are read
   *  call by call (`readEpicStructureByParts`). */
  getEpicStructure?(parentNumber: number): Promise<EpicStructure>;
  listSubIssues?(parentNumber: number): Promise<SubIssueRef[]>;
  /** Whether the issue has native sub-issues. Unlike {@link listSubIssues}, REJECTS when they cannot
   *  be read, for a caller that must not take "unknown" for "none". Absent → the host has none. */
  hasSubIssues?(issueNumber: number): Promise<boolean>;
  listBlockedBy?(issueNumber: number): Promise<number[]>;
  issueId?(issueNumber: number): Promise<number | null>;
  addSubIssue?(parentNumber: number, childNumber: number): Promise<void>;
  addBlockedBy?(issueNumber: number, blockerNumber: number): Promise<void>;
  /** Batched: one call returning every open issue that has >=1 OPEN blocker, mapped to its
   *  open-blocker numbers. Distinct from the per-issue listBlockedBy(n) (which returns ALL
   *  blockers for one issue and is used by the epic pipeline). Optional — hosts without issue
   *  dependencies (Gitea) omit it; callers must fail open when it's absent. */
  listBlockedByOpen?(): Promise<Map<number, number[]>>;
  /** Cheap per-parent native sub-issue counts for the backlog epic-badge discovery
   *  (GitHub only; absent → no native-epic discovery, markdown fallback only). Map keyed
   *  by parent issue number; only entries with total > 0 are included. Also returns the
   *  numbers of all open issues that are native sub-issues (i.e. have a non-null parent). */
  listSubIssueSummaries?(): Promise<{
    summaries: Map<number, { total: number; completed: number }>;
    subIssueNumbers: number[];
    /** Native sub-issue child numbers grouped by their parent issue number — the same
     *  `parent{number}` field already selected for `subIssueNumbers`, kept per-parent so
     *  the epic-summary route can map in-flight children to their epic (#1616) without a
     *  per-parent `listSubIssues` probe. Optional so existing callers/fakes that predate it
     *  stay valid; GithubForge always populates it. */
    childrenByParent?: Map<number, number[]>;
  }>;
  /** Issue numbers that an OPEN pull request would close (GraphQL `closingIssuesReferences`,
   *  GitHub only). Catches UI-linked PRs and `Closes #N`/`Fixes #N` bodies alike. Used by
   *  Up Next (#1169) as the best-effort secondary "this issue already has work in flight"
   *  exclusion (the primary signal is the `shepherd:active` label). Best-effort: a forge
   *  without it, or a transient failure, yields an empty set and the exclusion degrades to
   *  `shepherd:active`-only. Optional: only hosts with the GraphQL field implement it. */
  listOpenPrClosingIssues?(): Promise<number[]>;
  /** Fresh, strict existence check for claim release. Throws on unknown/error; never returns
   *  a best-effort false. Includes manually linked and keyword-linked OPEN PRs; MERGED and
   *  CLOSED links never count. */
  hasOpenPrForIssue?(issueNumber: number): Promise<boolean>;
  /** Like {@link listOpenPrClosingIssues} but keyed by closed-issue number and carrying the
   *  open PR's number + author — the epic-summary route's "someone else is already working
   *  this" signal (the pill's "by {author}"). Same single bounded query
   *  (`closingIssuesReferences`), extended with `number author{login}`; capped to the ~200
   *  newest open PRs (`MAX_SUMMARY_PAGES`) so repos above that undercount. Best-effort:
   *  failure/rate-limit yields an empty map. Optional: GitHub only. */
  listOpenPrLinkedIssues?(): Promise<Map<number, LinkedPr[]>>;
  /** Open PRs for this repo as full poll-grade PrStatus objects keyed by head
   *  branch name, fetched in ONE `gh pr list --state open` call — the per-repo
   *  batch the PrPoller matches sessions against locally (collapsing N× per-branch
   *  prStatus to O(repos)). Like {@link prStatus} it leaves out PRs from other
   *  repositories. Optional: forges without it (Gitea/Local), and
   *  fork-mode repos (which the poller routes around → per-session), fall back to
   *  per-session prStatus. */
  listOpenPrStatuses?(): Promise<Map<string, PrStatus>>;
  /** Cheap open-PR count (`gh pr list --state open --json number --limit 200`,
   *  ~1 GraphQL point regardless of count) — the poller's count-gate uses it to
   *  decide whether the full listOpenPrStatuses batch is cheaper than per-session
   *  for this repo. Capped at 200 (a ≥200 result means "at least 200"). Optional. */
  countOpenPrs?(): Promise<number>;
  /** Open PRs for this repo fetched ONCE and mapped into both consumer shapes (PRs-tab
   *  rows + headRefName-keyed poll statuses). Optional: only GitHub implements it;
   *  Gitea/Local omit it and callers fall back to listPullRequests / per-session prStatus. */
  listOpenPrSnapshot?(): Promise<OpenPrSnapshot>;
  /** One PR read live by number, mapped into both {@link OpenPrSnapshot} shapes so a targeted
   *  re-read can patch the snapshot. Null when it is not open. Optional: GitHub only. */
  openPullRequest?(prNumber: number): Promise<{ pr: PullRequest; status: PrStatus } | null>;
  /** Live CI rollups for candidate head commits, keyed by SHA. GitHub batches these into one
   *  aliased query; missing commits are omitted. Other hosts use their fresh PR listings. */
  listCommitChecks?(headShas: string[]): Promise<Map<string, ChecksState>>;
  // Stacked pull requests (#2068). GitHub only, and a public PREVIEW there — Gitea and Local omit
  // these entirely, so callers must branch on the method's presence, never on `kind`.
  //
  // Two constraints shape everything built on top of this surface:
  //  - There is NO reorder / insert / drop-one endpoint, and `gh stack modify` is TUI-only. The
  //    single repair primitive is {@link unstack} followed by {@link createStack}.
  //  - The async merge API takes no delete-branch parameter, so layer branches survive a stack
  //    merge and nothing reaps them (BranchPruner only sweeps LOCAL `shepherd/*` branches).
  /** The stack a pull request belongs to, or null when it belongs to none.
   *
   *  FAILS OPEN: any error (rate limit, transient 5xx, an unreadable body) reports null, i.e.
   *  "not stacked" — which is how every caller behaves today, so a flaky read can never be a
   *  regression. Callers that must distinguish "no stack" from "could not tell" cannot use this. */
  stackForPr?(prNumber: number): Promise<StackInfo | null>;
  /** Link existing pull requests into a new stack, ordered BOTTOM → TOP. Unlike
   *  {@link stackForPr} this is a mutation and does NOT fail open: host errors propagate, because
   *  a swallowed failure would leave the caller believing a stack exists when it does not. */
  createStack?(prNumbers: number[]): Promise<StackInfo>;
  /** Append one pull request to the TOP of an existing stack. Mutation — errors propagate. */
  addToStack?(stackNumber: number, prNumber: number): Promise<void>;
  /** Dissolve a stack, unlinking its UNMERGED pull requests (merged or merge-queued ones stay
   *  linked, host-side). Mutation — errors propagate. */
  unstack?(stackNumber: number): Promise<void>;
  /** Re-point an open pull request at another base branch (#3102: a stacked child whose
   *  predecessor already landed). Mutation — errors propagate. GitHub and Entire only. */
  retargetPr?(prNumber: number, base: string): Promise<void>;
  /** Does commit `headSha` contain the tip of branch `ref` (i.e. is that tip an ancestor of it, or
   *  the same commit)? #3102: decides whether a stacked child may move off a landed predecessor's
   *  branch. Errors propagate; a ref/sha that is not safe to address answers false. GitHub only. */
  branchContains?(ref: string, headSha: string): Promise<boolean>;
}

/** Per-host configuration loaded from ~/.shepherd/forges.json. */
export interface ForgeConfig {
  type?: ForgeKind;
  baseUrl?: string;
  /** API token; for `entire` the service account secret (`ent_svc_…`), which is never sent as a
   *  bearer but exchanged for a short-lived token. */
  token?: string;
  /** When an `entire` secret stops working (ISO 8601), as entered in Settings (#4763): Entire
   *  doesn't let a service account read it. */
  tokenExpiresAt?: string;
  deployWorkflow?: string;
  mergeMethod?: MergeMethod;
}

export type ForgeMap = Record<string, ForgeConfig>;

/** One raw entry in GitHub's `statusCheckRollup`: either a modern CheckRun (an
 *  Actions job — lifecycle status + conclusion) or a legacy StatusContext (a
 *  commit status — a flat state). The two shapes are disjoint, so every field is
 *  optional and the checks helpers branch on `__typename` to read the right ones. */
export interface RollupEntry {
  __typename?: string;
  // CheckRun
  name?: string | null;
  workflowName?: string | null;
  status?: string | null;
  conclusion?: string | null;
  detailsUrl?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  // StatusContext
  context?: string | null;
  state?: string | null;
  targetUrl?: string | null;
  createdAt?: string | null;
}

/** The paths a PR-files listing (GitHub / Gitea shape) touches: each file's path plus a rename's
 *  previous path, deduped in order. */
export function changedFilePaths(
  files: readonly { filename?: string | null; previous_filename?: string | null }[],
): string[] {
  const out = new Set<string>();
  for (const f of files) {
    if (f.filename) out.add(f.filename);
    if (f.previous_filename) out.add(f.previous_filename);
  }
  return [...out];
}

/** One `.github/workflows` entry at a commit (#4653). `text` is null when the entry is not a
 *  regular, fully readable text file (symlink, dir, submodule, binary, truncated). */
export interface WorkflowFile {
  path: string;
  text: string | null;
}
