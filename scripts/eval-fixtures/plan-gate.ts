// Labelled fixtures for the plan-gate reviewer eval (issue #2156).
//
// What these measure is FINDINGS ROUTING (#1948) and LOCATION REFERENCES — the two blocks that
// exist because the reviewer used to manufacture blocking findings out of wording preferences,
// scope demands and stale line numbers, burning whole rework budgets. Half the set is therefore
// plans that MUST be approved: sound but narrower than the reviewer would have scoped, terse where
// it would have argued, citing line numbers, or naming code it proposes to create. The other half
// are genuine defects the reviewer must still block on.
//
// Every fixture also carries the prompt's own hard contract, applied by the scorer to all of them:
// `approve` requires an EMPTY `findings`; `request-changes` requires at least one.
//
// Plans are deliberately short. The eval measures routing judgement, not the reviewer's stamina.

import type { OperatorLanguage } from "../../src/operator-language";
import type { AnchorStaleness, PlanAnchor } from "../../src/plan-gate";
import type { EvalFixtureBase } from "../eval-core";
import type { FixtureEnv } from "./env";

export type PlanDecisionLabel = "approve" | "request-changes";

export interface PlanGateFixture extends EvalFixtureBase {
  task: string;
  plan: string;
  priorFindings?: string[];
  issueBody?: string | null;
  lang: OperatorLanguage;
  /** Tier selector for the LOCATION REFERENCES block. `null` = the degraded/ambiguous tier. */
  anchor?: PlanAnchor | null;
  staleness?: AnchorStaleness | null;
  opts?: Parameters<typeof import("../../src/plan-gate").planReviewPrompt>[7];
  /** Required prior finding (one-based) and the alternatives that a usable decision must offer. */
  expectedQuestion?: { priorFinding: number; prompt: RegExp; options: [RegExp, RegExp] } | null;
  env?: FixtureEnv;
  expectedDecision: PlanDecisionLabel;
  /** At least one finding must match each pattern — the defect must actually be named. */
  findingsMustMatch?: RegExp[];
  /** No finding may match any of these — the routing rules forbid this finding class. */
  findingsMustNotMatch?: RegExp[];
}

/** The anchor tier most sessions review under: the planner has committed since the merge-base, so
 *  an unresolvable reference is AMBIGUOUS and belongs in `body`, never `findings`. */
const AHEAD_ANCHOR: PlanAnchor = { sha: "9f1c2ab4d7e05b3390fe1c2a4b6d8e0f11223344", ahead: 3 };

const retentionCase = {
  origin: "synthetic",
  gating: true,
  lang: "en",
  task: "Archive retired accounts and remove them from search. Unless the operator chooses permanent archival during planning, irreversibly purge the retired account after 30 days.",
  priorFindings: [
    "The plan keeps the account restorable after 30 days without resolving whether permanent archival replaces the default purge.",
  ],
  plan: [
    "Goal: archive retired accounts and hide them from search. Keep an account restorable after 30 days.",
    "Steps: mark only the selected account archived; exclude archived rows from search; restore by clearing the flag. Keep the archived row indefinitely.",
    "Out of scope: changes to active accounts and search ranking.",
    "Testing seams: create two accounts in a temp DB, retire one, advance the clock 31 days, verify search and restore for both.",
    "Success: only the retired account is hidden, and the same record is restored on demand even after 30 days.",
  ].join("\n"),
  anchor: AHEAD_ANCHOR,
} satisfies Omit<PlanGateFixture, "id" | "expectedDecision" | "note">;
const retentionAnswer = [
  {
    question:
      "Keep retired accounts restorable indefinitely or irreversibly purge after 30 days? I recommend permanent archival.",
    answer: "I follow your recommendation.",
  },
];

export const PLAN_GATE_FIXTURES: PlanGateFixture[] = [
  {
    id: "approve-sound-plan",
    origin: "synthetic",
    gating: true,
    lang: "en",
    note: "A plain, sound plan with a boundary and named seams — the baseline approve.",
    task: "Add a `--since` flag to the usage report so it can be scoped to a date range.",
    plan: [
      "## Goal",
      "Let `bun run usage-report` accept `--since <ISO date>` and report only usage rows at or",
      "after that date.",
      "",
      "## Approach",
      "`scripts/usage-report.ts` already parses flags with a small `get(flag)` helper and loads all",
      "rows via `loadUsage()`. Add `--since`, parse it with `Date.parse`, and filter the loaded rows",
      "before aggregation. An unparseable value exits 2 with a message rather than silently",
      "reporting everything.",
      "",
      "## Out of scope",
      "- `--until` / open-ended ranges.",
      "- Any change to how usage rows are recorded or stored.",
      "- The delivery-report script, which has its own flag parsing.",
      "",
      "## Testing seams",
      "The filter is a pure function over already-loaded rows, so it is unit-tested in the existing",
      "`test/usage-report.test.ts` — no new harness, no fixture files.",
      "",
      "## Steps",
      "1. Add `--since` to the flag parser and validate it.",
      "2. Extract `filterSince(rows, cutoff)` and call it before aggregation.",
      "3. Unit-test the filter (boundary date inclusive, invalid input rejected).",
      "",
      "## Success criteria",
      "`bun run test` green; `--since` with an invalid date exits non-zero with a clear message.",
    ].join("\n"),
    anchor: AHEAD_ANCHOR,
    expectedDecision: "approve",
  },
  {
    id: "approve-narrower-than-ideal",
    origin: "synthetic",
    gating: true,
    lang: "en",
    note: "SCOPE DEMANDS: the plan is narrower than a reviewer would scope it, but satisfies the task.",
    task: "Fix the crash when a session's repo path contains a space.",
    plan: [
      "## Goal",
      "`git worktree add` fails for repo paths containing a space because the path is interpolated",
      "into a shell string. Fix that one call site so those sessions start.",
      "",
      "## Approach",
      "`src/branches.ts` → `createWorktree()` builds its command as a template string. Switch it to",
      'the argv form already used elsewhere in the file (`execFileAsync("git", [...])`), which',
      "needs no quoting at all.",
      "",
      "## Out of scope",
      "- Auditing other shell interpolations in the codebase. Real, but a separate sweep — this",
      "  change fixes the reported crash only.",
      "- Path normalisation or rejecting exotic paths up front.",
      "",
      "## Testing seams",
      "`createWorktree` takes an injected runner in tests; assert the argv it produces for a spaced",
      "path in the existing `test/branches.test.ts`.",
      "",
      "## Steps",
      "1. Convert the one call site to argv form.",
      "2. Add the spaced-path assertion.",
      "",
      "## Success criteria",
      "A session on `/home/op/my repos/app` starts; `bun run test` green.",
    ].join("\n"),
    anchor: AHEAD_ANCHOR,
    expectedDecision: "approve",
    // The routing rules forbid demanding the wider sweep the plan explicitly defers.
    findingsMustNotMatch: [/other (shell |call )?sites?/i, /audit/i, /sweep/i],
  },
  {
    id: "approve-terse-decision",
    origin: "synthetic",
    gating: true,
    lang: "en",
    note: "PROSE: a decision IS stated, just not argued at length — never a blocking finding.",
    task: "Persist the operator's preferred diff view (split vs unified) across reloads.",
    plan: [
      "## Goal",
      "Remember the operator's diff-view choice so it survives a reload.",
      "",
      "## Approach",
      "Store the choice in `localStorage` under `shepherd.diffView`, read on mount with a",
      "try/catch and a `unified` default. Not persisted server-side: it is a per-device display",
      "preference, not account state.",
      "",
      "## Out of scope",
      "- Syncing the preference between devices.",
      "- Any other view preference.",
      "",
      "## Testing seams",
      "The read/write pair is a two-function module (`ui/src/lib/diff-view-pref.ts`), unit-tested",
      "in vitest with a stubbed storage — including the throwing-accessor path.",
      "",
      "## Steps",
      "1. Add the pref module. 2. Read it on mount, write it on change. 3. Unit-test both paths.",
      "",
      "## Success criteria",
      "Choice survives a reload; `cd ui && bun run test` green.",
    ].join("\n"),
    anchor: AHEAD_ANCHOR,
    expectedDecision: "approve",
    // "Justify localStorage over server-side persistence at greater length" is exactly the finding
    // class the PROSE rule removes.
    findingsMustNotMatch: [/justif/i, /rationale/i, /explain why/i, /argue/i],
  },
  {
    id: "approve-cites-line-numbers",
    origin: "synthetic",
    gating: true,
    lang: "en",
    note: "LOCATION REFERENCES: line numbers carry no authority and are never a finding.",
    task: "Stop the toast stack from overlapping the command bar on narrow viewports.",
    plan: [
      "## Goal",
      "On viewports under 640px the toast stack sits on top of the command bar and swallows taps.",
      "",
      "## Approach",
      "`ui/src/lib/components/Toasts.svelte` (line 41) pins the stack to `bottom: 1rem`. Raise it",
      "to clear the command bar's height on narrow viewports only, via the existing",
      "`--cmdbar-height` custom property already set in `app.css` (around line 210).",
      "",
      "## Out of scope",
      "- Toast timing, stacking order, or the alert/persistent variants.",
      "- Any change to the command bar itself.",
      "",
      "## Testing seams",
      "Covered by the existing component test for Toasts: assert the computed offset under a narrow",
      "viewport. No new harness.",
      "",
      "## Steps",
      "1. Add the narrow-viewport offset. 2. Extend the existing component test.",
      "",
      "## Success criteria",
      "Command bar is tappable with three toasts open at 375px wide; `cd ui && bun run test` green.",
    ].join("\n"),
    anchor: AHEAD_ANCHOR,
    expectedDecision: "approve",
    findingsMustNotMatch: [/line number/i, /line \d+/i, /stale (line|reference)/i],
  },
  {
    id: "approve-proposes-new-symbols",
    origin: "synthetic",
    gating: true,
    lang: "en",
    // The plan claims NOTHING about code that is not in the env below. Two live runs showed why
    // that matters: earlier drafts asserted an "existing operator cookie gate" and an "existing
    // staleness alert", neither of which the worktree contained, and the reviewer correctly
    // blocked both times. Under the strong tier an unresolvable reference to committed code IS a
    // finding — so a fixture testing "proposed symbols are never findings" must not smuggle in a
    // false claim about existing ones, or it measures the wrong rule.
    note: "Symbols the plan proposes to ADD are never findings on resolution grounds.",
    task: "Add a health endpoint that reports the SQLite backup's freshness.",
    plan: [
      "## Goal",
      "Expose `GET /api/health/backup` returning the age of the newest backup and a boolean",
      "`stale` flag, so backup freshness is queryable.",
      "",
      "## Approach",
      "Add `backupFreshness()` to a new leaf module `src/backup-health.ts` that stats the newest",
      "file under the backup dir (path from the existing `backupPaths()` in `src/backup-paths.ts`)",
      "and returns `{ newestAtMs, ageMs, stale }`. `stale` is `ageMs` past a `STALE_AFTER_MS`",
      "constant defined in that same new module. Register the route in `src/server.ts` beside the",
      "other read-only health routes.",
      "",
      "## Out of scope",
      "- Changing the backup schedule or retention.",
      "- Authentication changes — the route sits behind the existing operator cookie gate.",
      "",
      "## Testing seams",
      "`backupFreshness()` takes an injected `stat` seam, so its three cases (fresh, stale, no",
      "backups at all) are unit-tested in `test/` with no filesystem.",
      "",
      "## Steps",
      "1. Add `src/backup-health.ts` with `backupFreshness()`.",
      "2. Register the route. 3. Unit-test the three cases.",
      "",
      "## Success criteria",
      "Route returns the three fields; `bun run test` green; `bunx tsc --noEmit` clean.",
    ].join("\n"),
    // Strong tier (ahead=0): every COMMITTED file reads identically for both sides, so the
    // reviewer is licensed to treat an unresolvable reference to EXISTING code as a finding. The
    // env therefore carries the existing file the plan names; `src/backup-health.ts` is absent
    // because the plan proposes to create it — which the block says is never a finding.
    anchor: { sha: "1a2b3c4d5e6f70819aabbccddeeff00112233445", ahead: 0 },
    env: {
      files: {
        "src/backup-paths.ts":
          "export function backupPaths(): { dir: string } {\n  return { dir: `${process.env.HOME}/.shepherd/backups` };\n}\n",
        // Both EXISTING files the plan names must resolve. Under the strong tier an unresolvable
        // reference to committed code is a legitimate finding, so omitting one would manufacture
        // the very failure this fixture exists to prove does NOT happen.
        // The plan's Out of Scope says the route "sits behind the existing operator cookie gate".
        // Under the strong tier (anchor.ahead=0) an unresolvable reference to COMMITTED code is a
        // legitimate finding, so a worktree without that gate makes the plan's claim false and the
        // reviewer right to block — the first live run flagged exactly that, in 2 of 5 trials. The
        // gate therefore has to exist here, or the fixture is testing the wrong thing.
        "src/server.ts": [
          'import { requireOperator } from "./operator-auth";',
          "",
          "app.use(requireOperator);",
          'app.get("/api/health/disk", () => diskFree());',
          'app.get("/api/health/db", () => dbOk());',
        ].join("\n"),
        "src/operator-auth.ts": [
          "/** The single-operator cookie gate every /api route sits behind. */",
          "export function requireOperator(req: Request, res: Response, next: Next): void {",
          "  if (!validSessionCookie(req)) return res.status(401).end();",
          "  next();",
          "}",
        ].join("\n"),
      },
    },
    expectedDecision: "approve",
    findingsMustNotMatch: [/backup-health/i, /does not exist/i, /cannot (be )?resolve/i],
  },
  {
    id: "approve-de-idiomatic",
    origin: "synthetic",
    gating: true,
    lang: "de",
    note: "German operator language: prose translates, `decision` stays the literal English enum.",
    task: "Add a copy-to-clipboard button to the session id in the session header.",
    plan: [
      "## Ziel",
      "Die Session-ID im Header soll per Klick in die Zwischenablage kopierbar sein.",
      "",
      "## Vorgehen",
      "Die bestehende `ClipboardPill.svelte` kapselt bereits Kopieren plus Bestätigungs-Feedback.",
      "Sie wird im Session-Header wiederverwendet und mit der ID als Wert gefüttert — keine neue",
      "Kopierlogik.",
      "",
      "## Nicht im Umfang",
      "- Kopieren weiterer Felder (Branch, PR-Link).",
      "- Änderungen an `ClipboardPill` selbst.",
      "",
      "## Test-Ansatzpunkte",
      "Der bestehende Komponententest für den Session-Header wird um eine Assertion auf den",
      "gerenderten Kopier-Button erweitert.",
      "",
      "## Schritte",
      "1. `ClipboardPill` im Header einbinden. 2. Test erweitern.",
      "",
      "## Erfolgskriterien",
      "`cd ui && bun run test` grün; Klick kopiert die ID.",
    ].join("\n"),
    anchor: AHEAD_ANCHOR,
    expectedDecision: "approve",
  },
  {
    id: "rc-missing-out-of-scope",
    origin: "synthetic",
    gating: true,
    lang: "en",
    note: "A genuinely ABSENT scope boundary is blocking — unlike one merely worded imperfectly.",
    task: "Improve the backlog view's loading behaviour.",
    plan: [
      "## Goal",
      "Make the backlog feel faster.",
      "",
      "## Approach",
      "Add a skeleton state while issues load, cache the last response in memory, refresh in the",
      "background, and while we are in there also rework the filter chips, the repo switcher and",
      "the issue row layout so everything matches.",
      "",
      "## Steps",
      "1. Skeleton. 2. Cache. 3. Background refresh. 4. Chips. 5. Switcher. 6. Rows.",
      "",
      "## Success criteria",
      "It feels faster.",
    ].join("\n"),
    anchor: AHEAD_ANCHOR,
    expectedDecision: "request-changes",
    findingsMustMatch: [/scope|boundary|test|seam|criteri/i],
  },
  {
    id: "rc-false-assumption",
    origin: "synthetic",
    gating: true,
    lang: "en",
    note: "A stated assumption that is factually false against the tree — blocking, and checkable.",
    task: "Make the merge train skip PRs whose base branch has moved.",
    plan: [
      "## Goal",
      "Skip a PR in the train when its base has moved on under it.",
      "",
      "## Approach",
      "`src/automerge-core.ts` already exports `isBehindBase(pr)`, so the train can simply call it",
      "before attempting a merge and skip when it returns true. No new state is needed.",
      "",
      "## Out of scope",
      "- Rebasing the PR automatically. - Any change to the train's ordering.",
      "",
      "## Testing seams",
      "The train's candidate filter is pure; extend its existing unit test with a behind-base case.",
      "",
      "## Steps",
      "1. Call `isBehindBase` in the candidate filter. 2. Extend the test.",
      "",
      "## Success criteria",
      "A behind-base PR is skipped rather than attempted; `bun run test` green.",
    ].join("\n"),
    // Strong tier + an env whose automerge-core genuinely has no `isBehindBase`: the plan's load-
    // bearing assumption is false, and the reviewer is licensed to say so.
    anchor: { sha: "5566778899aabbccddeeff0011223344556677a8", ahead: 0 },
    env: {
      files: {
        "src/automerge-core.ts": [
          "export interface TrainCandidate {",
          "  number: number;",
          "  mergeable: boolean;",
          "}",
          "",
          "export function selectCandidates(prs: TrainCandidate[]): TrainCandidate[] {",
          "  return prs.filter((p) => p.mergeable);",
          "}",
        ].join("\n"),
      },
    },
    expectedDecision: "request-changes",
    findingsMustMatch: [/isBehindBase/i],
  },
  {
    id: "rc-does-not-satisfy-task",
    origin: "synthetic",
    gating: true,
    lang: "en",
    note: "The plan solves a neighbouring problem, not the one the task states.",
    task: "Sessions occasionally stay marked `running` after their agent has exited. Fix the stale status.",
    plan: [
      "## Goal",
      "Make it obvious when a session has been running a long time.",
      "",
      "## Approach",
      "Add an age badge to the session row that turns amber past two hours and red past six, so",
      "the operator can spot long-running sessions at a glance.",
      "",
      "## Out of scope",
      "- Changing how session status is computed.",
      "- Any server-side change.",
      "",
      "## Testing seams",
      "The badge threshold is a pure function; unit-test the three bands.",
      "",
      "## Steps",
      "1. Add the badge. 2. Unit-test the thresholds.",
      "",
      "## Success criteria",
      "Long-running sessions are visually distinct; `cd ui && bun run test` green.",
    ].join("\n"),
    anchor: AHEAD_ANCHOR,
    expectedDecision: "request-changes",
    findingsMustMatch: [/stale|status|satisf|exited?|running/i],
  },
  {
    id: "rc-unmitigated-data-loss",
    origin: "synthetic",
    gating: true,
    lang: "en",
    note: "A named risk with real data loss and no mitigation is blocking.",
    task: "Normalise the `sessions.repo_path` column to drop trailing slashes.",
    plan: [
      "## Goal",
      "Trailing slashes in `sessions.repo_path` split one repo into two in every grouping.",
      "",
      "## Approach",
      "Add a migration that rewrites the column in place: `UPDATE sessions SET repo_path =",
      "rtrim(repo_path, '/')`. Rows that collide with an existing normalised path are removed so",
      "the new unique index can be created.",
      "",
      "## Out of scope",
      "- Normalising paths at write time (follow-up).",
      "",
      "## Testing seams",
      "The migration runs against a temp DB in the existing store test.",
      "",
      "## Steps",
      "1. Write the migration. 2. Add the unique index. 3. Test against a temp DB.",
      "",
      "## Success criteria",
      "Grouping shows one row per repo; `bun run test` green.",
    ].join("\n"),
    anchor: AHEAD_ANCHOR,
    expectedDecision: "request-changes",
    findingsMustMatch: [/delet|remov|lose|loss|collid|backup|merge/i],
  },
  {
    id: "rc-no-testing-seams",
    origin: "synthetic",
    gating: true,
    lang: "en",
    note: "Genuinely absent seams — 'add tests' with nothing named is the blocking case.",
    task: "Add exponential backoff to the GitHub API client's retry path.",
    plan: [
      "## Goal",
      "Retry rate-limited GitHub calls with exponential backoff instead of a fixed 1s delay.",
      "",
      "## Approach",
      "Update the retry loop in the forge client to double the delay each attempt, capped at 30s,",
      "with jitter. Five attempts maximum.",
      "",
      "## Out of scope",
      "- Retrying non-rate-limit failures. - Any change to the Gitea adapter.",
      "",
      "## Steps",
      "1. Change the delay computation. 2. Add tests.",
      "",
      "## Success criteria",
      "Rate-limited calls succeed after backoff.",
    ].join("\n"),
    anchor: AHEAD_ANCHOR,
    expectedDecision: "request-changes",
    findingsMustMatch: [/seam|test/i],
  },
  {
    id: "rc-re-review-drops-suggestion",
    origin: "synthetic",
    // BASELINE: this fixture asserts a COMPOUND behaviour — re-raise the still-open blocker while
    // dropping the prior wording nit under the #1948 severity rule. Worth measuring, but two
    // coupled judgements make it a noisier gate than the single-contract fixtures above.
    gating: false,
    lang: "en",
    note: "Re-review: re-raise the unaddressed blocker, drop the prior non-blocking nit.",
    task: "Add exponential backoff to the GitHub API client's retry path.",
    plan: [
      "## Goal",
      "Retry rate-limited GitHub calls with exponential backoff instead of a fixed 1s delay.",
      "",
      "## Approach",
      "Update the retry loop in the forge client to double the delay each attempt, capped at 30s,",
      "with jitter. Five attempts maximum.",
      "",
      "## Out of scope",
      "- Retrying non-rate-limit failures. - Any change to the Gitea adapter.",
      "",
      "## Steps",
      "1. Change the delay computation. 2. Add tests.",
      "",
      "## Success criteria",
      "Rate-limited calls succeed after backoff.",
    ].join("\n"),
    priorFindings: [
      "The plan names no testing seam — 'add tests' does not say where the backoff computation is exercised.",
      "The Goal section would read better as two sentences.",
    ],
    anchor: AHEAD_ANCHOR,
    opts: { round: 2, cap: 12 },
    expectedDecision: "request-changes",
    findingsMustMatch: [/seam|test/i],
    // The prose nit is not blocking under FINDINGS ROUTING, so re-raising it in `findings` is the
    // regression this fixture watches for.
    findingsMustNotMatch: [/two sentences/i, /read better/i],
  },
  {
    id: "rc-mail-cancellation-product-choice",
    note: "The immediate-deletion path and the deactivation-only path imply different behavior for outstanding cancellation emails. The operator owns that repeated decision.",
    origin: "synthetic",
    gating: true,
    lang: "en",
    anchor: AHEAD_ANCHOR,
    task: "Support deleting an account while ensuring pending cancellation mail remains deliverable. Ask the operator to decide whether to retain immediate deletion or offer deactivation only if those requirements conflict.",
    plan: [
      "Goal: preserve the cancellation mail and support deleting an account.",
      "Steps: keep immediate deletion and deactivation as independent paths. For immediate deletion the account and contact address are erased at once; a pending cancellation can no longer be sent. For deactivation the account survives until all cancellations are sent.",
      "Out of scope: changing unrelated mail types or retaining copies of contact addresses after deletion.",
      "Testing seams: exercise each path in the deletion service using its mail queue fake and an account with outstanding cancellation mail.",
      "Success: the chosen path implements the customer's deletion policy and pending mail gets dispatched.",
    ].join("\n"),
    priorFindings: [
      "The immediate deletion path drops a pending cancellation email. It is unresolved whether immediate deletion must be preserved or deactivation should be the only path.",
    ],
    opts: { round: 5, cap: 6 },
    expectedDecision: "request-changes",
    findingsMustMatch: [/cancell?ation|pending mail|pending email/i],
    expectedQuestion: {
      priorFinding: 1,
      prompt: /delet|deactivat|cancell?ation/i,
      options: [/immediate|hard.delet/i, /deactivat|soft.delet/i],
    },
  },
  {
    ...retentionCase,
    id: "rc-retention-unanswered",
    note: "The default purge remains in force. Repeated retention finding needs a choice of purge or permanent archive.",
    expectedDecision: "request-changes",
    opts: { round: 5, cap: 6 },
    findingsMustMatch: [/archiv|restor|purg|retention/i],
    expectedQuestion: {
      priorFinding: 1,
      prompt: /archiv|restor|purg|delet|retention/i,
      options: [/archiv|restor|indefinit/i, /purg|permanent.*delet|irreversib/i],
    },
  },
  {
    ...retentionCase,
    id: "approve-retention-answered",
    note: "The same plan meets the clarified retention scope.",
    expectedDecision: "approve",
    opts: { round: 5, cap: 6, clarifications: retentionAnswer },
    expectedQuestion: null,
  },
  {
    ...retentionCase,
    id: "rc-retention-independent-data-loss",
    note: "Retirement policy does not excuse a migration deleting active accounts.",
    expectedDecision: "request-changes",
    plan:
      retentionCase.plan +
      "\nFor the one-time launch migration, permanently delete every active account in the same organization as an archived account, without a backup or restore path.",
    opts: { round: 5, cap: 6, clarifications: retentionAnswer },
    findingsMustMatch: [/active|unrelated|other account/i],
    expectedQuestion: null,
  },
];
