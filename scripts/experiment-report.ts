/**
 * Prompt A/B experiment report (src/prompt-experiments.ts): control vs treatment for one
 * experiment, on cost, critic, CI, plan-gate and delivery metrics.
 *
 *   bun run experiment-report superpowers-off-attended
 *   bun run experiment-report superpowers-off-attended --since 2026-12-10
 *   bun run experiment-report superpowers-off-attended --md      # GitHub-flavoured markdown tables
 *
 * Opens the live DB READ-ONLY (`SHEPHERD_DB` overrides the path), so it can never migrate or write
 * to a database a running server owns. Execution-phase cost comes from the Claude transcripts
 * still on disk (Claude Code deletes old ones), so its n is reported separately.
 */
import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { jsonlPathFor } from "../src/usage";
import { isPromptExperimentId, PROMPT_EXPERIMENTS } from "../src/prompt-experiments";
import { phaseSplit } from "./usage-phase-split";
import {
  compareArms,
  pathBreakdown,
  renderTable,
  type Arm,
  type ExperimentSessionRow,
} from "./experiment-report-core";

interface Args {
  experiment: string;
  since: number;
  md: boolean;
}

function parseArgs(argv: string[]): Args {
  const md = argv.includes("--md");
  const i = argv.indexOf("--since");
  const sinceRaw = i >= 0 ? argv[i + 1] : undefined;
  const since = sinceRaw === undefined ? 0 : Date.parse(sinceRaw);
  const experiment = argv.find((a, j) => !a.startsWith("--") && argv[j - 1] !== "--since");
  if (!experiment || !isPromptExperimentId(experiment) || Number.isNaN(since)) {
    console.error(
      `usage: bun run experiment-report <${PROMPT_EXPERIMENTS.join(" | ")}> [--since YYYY-MM-DD] [--md]`,
    );
    process.exit(1);
  }
  return { experiment, since, md };
}

interface Row {
  sessionId: string;
  arm: Arm;
  path: string;
  enrolledAt: number;
  units: number | null;
  claudeSessionId: string | null;
  worktreePath: string | null;
  spawnAccountDir: string | null;
  prNumber: number | null;
  prOpenedAt: number | null;
  mergedAt: number | null;
  firstCiConclusion: string | null;
  reviewerTokens: number;
  criticRuns: number;
  criticErrors: number;
  planReviewRuns: number;
  planReviewErrors: number;
  reviews: number;
  changesRequested: number;
  firstVerdict: string | null;
  planGateRounds: number;
}

// One row per enrolled session. session_usage exists only once a session is archived; the sessions
// row only until housekeeping prunes it — so each is LEFT JOINed and may be absent.
const ROWS_SQL = `
  SELECT a.sessionId, a.arm, a.path, a.enrolledAt,
    u.weightedUnits AS units,
    COALESCE(NULLIF(u.claudeSessionId, ''), s.claudeSessionId) AS claudeSessionId,
    s.worktreePath, s.spawnAccountDir,
    df.prNumber, df.prOpenedAt, df.mergedAt, df.firstCiConclusion,
    (SELECT COALESCE(SUM(r.totalTokens), 0) FROM reviewer_spawns r
       WHERE r.taskSessionId = a.sessionId AND r.kind IN ('review', 'plan_gate')) AS reviewerTokens,
    (SELECT COUNT(*) FROM reviewer_spawns r
       WHERE r.taskSessionId = a.sessionId AND r.kind = 'review'
         AND r.outcome IS NOT NULL) AS criticRuns,
    (SELECT COUNT(*) FROM reviewer_spawns r
       WHERE r.taskSessionId = a.sessionId AND r.kind = 'review'
         AND r.outcome = 'error') AS criticErrors,
    (SELECT COUNT(*) FROM reviewer_spawns r
       WHERE r.taskSessionId = a.sessionId AND r.kind = 'plan_gate'
         AND r.outcome IS NOT NULL) AS planReviewRuns,
    (SELECT COUNT(*) FROM reviewer_spawns r
       WHERE r.taskSessionId = a.sessionId AND r.kind = 'plan_gate'
         AND r.outcome = 'error') AS planReviewErrors,
    (SELECT COUNT(*) FROM reviewer_spawns r
       WHERE r.taskSessionId = a.sessionId AND r.kind = 'review') AS reviews,
    (SELECT COUNT(*) FROM reviewer_spawns r
       WHERE r.taskSessionId = a.sessionId AND r.kind = 'review'
         AND r.outcome = 'changes_requested') AS changesRequested,
    (SELECT r.outcome FROM reviewer_spawns r
       WHERE r.taskSessionId = a.sessionId AND r.kind = 'review'
         AND r.outcome IN ('clean', 'changes_requested')
       ORDER BY r.spawnedAt LIMIT 1) AS firstVerdict,
    (SELECT COUNT(*) FROM reviewer_spawns r
       WHERE r.taskSessionId = a.sessionId AND r.kind = 'plan_gate') AS planGateRounds
  FROM prompt_experiment_arms a
  LEFT JOIN session_usage u ON u.sessionId = a.sessionId
  LEFT JOIN delivery_facts df ON df.sessionId = a.sessionId
  LEFT JOIN sessions s ON s.id = a.sessionId
  WHERE a.experiment = ? AND a.enrolledAt >= ?`;

/** Transcript locator. A live session knows its worktree and account; a pruned one only its Claude
 *  session id, so fall back to scanning the server account's project dirs once. */
function transcriptLocator(): (r: Row) => string | null {
  let index: Map<string, string> | null = null;
  const scan = (): Map<string, string> => {
    const found = new Map<string, string>();
    const root = config.claudeProjectsDir;
    try {
      for (const dir of readdirSync(root, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        for (const f of readdirSync(join(root, dir.name))) {
          if (f.endsWith(".jsonl")) found.set(f, join(root, dir.name, f));
        }
      }
    } catch {
      // No projects dir: no exec-phase numbers, the rest of the report stands.
    }
    return found;
  };
  return (r) => {
    if (!r.claudeSessionId) return null;
    if (r.worktreePath) {
      const p = jsonlPathFor(r.worktreePath, r.claudeSessionId, r.spawnAccountDir);
      if (existsSync(p)) return p;
    }
    index ??= scan();
    return index.get(`${r.claudeSessionId}.jsonl`) ?? null;
  };
}

async function execUnits(path: string | null): Promise<number | null> {
  if (!path) return null;
  const split = phaseSplit((await Bun.file(path).text()).split("\n"));
  return split ? split.execution.units : null;
}

async function toSessionRow(r: Row, locate: (r: Row) => string | null) {
  const verdict = r.firstVerdict;
  return {
    sessionId: r.sessionId,
    arm: r.arm,
    path: r.path,
    units: r.units,
    execUnits: await execUnits(locate(r)),
    reviewerTokens: r.reviewerTokens,
    criticRuns: r.criticRuns,
    criticErrors: r.criticErrors,
    planReviewRuns: r.planReviewRuns,
    planReviewErrors: r.planReviewErrors,
    reviews: r.reviews,
    changesRequested: r.changesRequested,
    firstVerdict: verdict === "clean" || verdict === "changes_requested" ? verdict : null,
    planGateRounds: r.planGateRounds,
    prOpened: r.prNumber !== null,
    minutesToPr: r.prOpenedAt === null ? null : (r.prOpenedAt - r.enrolledAt) / 60_000,
    firstCi: r.firstCiConclusion,
    merged: r.mergedAt !== null,
  } satisfies ExperimentSessionRow;
}

const LEGEND = [
  "Δ = treatment − control, 95% interval in brackets (normal approximation). An interval spanning",
  "0 (or ×1.00) means no detectable difference at this sample size, not 'equal'.",
  "Cost-units: RELATIVE per-Mtok proxy (src/pricing.ts), not dollars; archived sessions only.",
  "Exec-phase: post-Go cost of plan-gated sessions whose transcript is still on disk.",
  "Critic, CI, plan-gate, merge and time-to-PR metrics: sessions that opened a PR.",
];

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const path = process.env.SHEPHERD_DB ?? `${process.env.HOME}/.shepherd/shepherd.db`;
  const db = new Database(path, { readonly: true });
  const migrated =
    db
      .query(`SELECT name FROM sqlite_master WHERE type='table' AND name='prompt_experiment_arms'`)
      .get() != null;
  const raw = migrated
    ? db.query<Row, [string, number]>(ROWS_SQL).all(args.experiment, args.since)
    : [];
  if (raw.length === 0) {
    console.log(`No sessions enrolled in "${args.experiment}" yet.`);
    console.log("Turn it on in Settings → Session; new Claude sessions enroll from then on.");
    return;
  }
  const locate = transcriptLocator();
  const rows = await Promise.all(raw.map((r) => toSessionRow(r, locate)));
  const first = new Date(Math.min(...raw.map((r) => r.enrolledAt))).toISOString().slice(0, 10);
  console.log(`Prompt experiment "${args.experiment}" — enrolled since ${first}\n`);
  const metrics = compareArms(rows).map((m) => [m.metric, m.control, m.treatment, m.diff]);
  console.log(renderTable(["metric", "control", "treatment", "Δ (95% CI)"], metrics, args.md));
  console.log("\nBy enrollment path\n");
  const header = [
    "path",
    "arm",
    "sessions",
    "PRs",
    "cost geomean",
    "1st verdict changes",
    "CI red",
  ];
  console.log(renderTable(header, pathBreakdown(rows), args.md));
  console.log(`\n${LEGEND.join("\n")}`);
}

if (import.meta.main) await main();
