/**
 * Per-arm comparison for one prompt A/B experiment (src/prompt-experiments.ts). Pure: the CLI
 * (`scripts/experiment-report.ts`) reads the DB and transcripts and hands over one row per enrolled
 * session; this module aggregates and compares.
 *
 * Differences are treatment − control with a 95% interval: Welch on log cost (reported as a
 * ratio), Welch on counts, Wald on proportions. Normal approximations — read an interval that
 * spans zero (or a ratio of 1) as "no detectable difference at this sample size", not as "equal".
 * Cost-units are the RELATIVE per-Mtok proxy from src/pricing.ts, never dollars.
 */

export type Arm = "control" | "treatment";

export interface ExperimentSessionRow {
  sessionId: string;
  arm: Arm;
  path: string;
  /** Archive-time task cost-units (session_usage); null while the session is still live. */
  units: number | null;
  /** Post-Go execution-phase cost-units from the transcript; null without a Go or a transcript. */
  execUnits: number | null;
  /** Tokens spent by this session's critic and plan-review runs (reviewer_spawns). */
  reviewerTokens: number;
  /** Critic / plan-review runs that reached an outcome, and how many of those ended in `error` (no
   *  parseable verdict, among others). Runs without an outcome (superseded, capacity-interrupted,
   *  failed to spawn) say nothing about the prompt and count in neither. */
  criticRuns: number;
  criticErrors: number;
  planReviewRuns: number;
  planReviewErrors: number;
  /** Critic (PR review) runs, and how many requested changes. */
  reviews: number;
  changesRequested: number;
  firstVerdict: "clean" | "changes_requested" | null;
  planGateRounds: number;
  prOpened: boolean;
  minutesToPr: number | null;
  /** First CI conclusion on the PR ("success", "failure", …); null before CI reported. */
  firstCi: string | null;
  merged: boolean;
}

export interface ArmSummary {
  n: number;
  withPr: number;
  costN: number;
  unitsMean: number | null;
  unitsGeomean: number | null;
  unitsMedian: number | null;
  execN: number;
  execGeomean: number | null;
  reviewerTokensMean: number | null;
  criticErrors: Rate;
  planReviewErrors: Rate;
  criticRounds: number | null;
  firstVerdictChanges: Rate;
  changesShare: Rate;
  ciRed: Rate;
  planGateRounds: number | null;
  minutesToPrMedian: number | null;
  merged: Rate;
}

export interface Rate {
  hits: number;
  of: number;
}

export interface Interval {
  estimate: number;
  low: number;
  high: number;
}

const Z95 = 1.96;

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function variance(xs: number[]): number {
  const m = mean(xs) ?? 0;
  return xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1);
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const positive = (xs: (number | null)[]): number[] =>
  xs.filter((x): x is number => x !== null && x > 0);

function geomean(xs: number[]): number | null {
  const m = mean(xs.map(Math.log));
  return m === null ? null : Math.exp(m);
}

const rate = (hits: number, of: number): Rate => ({ hits, of });

const sum = (rows: ExperimentSessionRow[], f: (r: ExperimentSessionRow) => number): number =>
  rows.reduce((a, r) => a + f(r), 0);

export function summarizeArm(rows: ExperimentSessionRow[]): ArmSummary {
  const pr = rows.filter((r) => r.prOpened);
  const units = positive(rows.map((r) => r.units));
  const exec = positive(rows.map((r) => r.execUnits));
  const verdicts = pr.filter((r) => r.firstVerdict !== null);
  const ci = pr.filter((r) => r.firstCi !== null);
  const reviews = pr.reduce((a, r) => a + r.reviews, 0);
  return {
    n: rows.length,
    withPr: pr.length,
    costN: units.length,
    unitsMean: mean(units),
    unitsGeomean: geomean(units),
    unitsMedian: median(units),
    execN: exec.length,
    execGeomean: geomean(exec),
    reviewerTokensMean: mean(rows.map((r) => r.reviewerTokens)),
    criticErrors: rate(
      sum(rows, (r) => r.criticErrors),
      sum(rows, (r) => r.criticRuns),
    ),
    planReviewErrors: rate(
      sum(rows, (r) => r.planReviewErrors),
      sum(rows, (r) => r.planReviewRuns),
    ),
    criticRounds: mean(pr.map((r) => r.reviews)),
    firstVerdictChanges: rate(
      verdicts.filter((r) => r.firstVerdict === "changes_requested").length,
      verdicts.length,
    ),
    changesShare: rate(
      pr.reduce((a, r) => a + r.changesRequested, 0),
      reviews,
    ),
    ciRed: rate(ci.filter((r) => r.firstCi === "failure").length, ci.length),
    planGateRounds: mean(pr.filter((r) => r.planGateRounds > 0).map((r) => r.planGateRounds)),
    minutesToPrMedian: median(pr.flatMap((r) => (r.minutesToPr === null ? [] : [r.minutesToPr]))),
    merged: rate(pr.filter((r) => r.merged).length, pr.length),
  };
}

/** Welch interval for mean(b) − mean(a); null below two samples per arm. */
export function welchDiff(a: number[], b: number[]): Interval | null {
  if (a.length < 2 || b.length < 2) return null;
  const estimate = mean(b)! - mean(a)!;
  const se = Math.sqrt(variance(a) / a.length + variance(b) / b.length);
  return { estimate, low: estimate - Z95 * se, high: estimate + Z95 * se };
}

/** Geometric-mean ratio b/a with a 95% interval (Welch on logs). */
export function ratioOfGeomeans(a: number[], b: number[]): Interval | null {
  const d = welchDiff(a.map(Math.log), b.map(Math.log));
  return d && { estimate: Math.exp(d.estimate), low: Math.exp(d.low), high: Math.exp(d.high) };
}

/** Wald interval for p(b) − p(a); null when either arm is empty. */
export function proportionDiff(a: Rate, b: Rate): Interval | null {
  if (a.of === 0 || b.of === 0) return null;
  const pa = a.hits / a.of;
  const pb = b.hits / b.of;
  const se = Math.sqrt((pa * (1 - pa)) / a.of + (pb * (1 - pb)) / b.of);
  const estimate = pb - pa;
  return { estimate, low: estimate - Z95 * se, high: estimate + Z95 * se };
}

export interface MetricRow {
  metric: string;
  control: string;
  treatment: string;
  diff: string;
}

const fmt = (x: number | null, digits = 2): string => (x === null ? "–" : x.toFixed(digits));
const pct = (r: Rate): string =>
  r.of === 0 ? "–" : `${((100 * r.hits) / r.of).toFixed(1)}% (${r.hits}/${r.of})`;
const ratioCell = (i: Interval | null): string =>
  i ? `×${i.estimate.toFixed(2)} [${i.low.toFixed(2)}, ${i.high.toFixed(2)}]` : "–";
const diffCell = (i: Interval | null, digits = 2): string =>
  i
    ? `${i.estimate >= 0 ? "+" : ""}${i.estimate.toFixed(digits)} [${i.low.toFixed(digits)}, ${i.high.toFixed(digits)}]`
    : "–";
const ppCell = (i: Interval | null): string =>
  i
    ? `${i.estimate >= 0 ? "+" : ""}${(100 * i.estimate).toFixed(1)}pp [${(100 * i.low).toFixed(1)}, ${(100 * i.high).toFixed(1)}]`
    : "–";

/** The headline table: one row per metric, control vs treatment, with the difference. */
export function compareArms(rows: ExperimentSessionRow[]): MetricRow[] {
  const ctl = rows.filter((r) => r.arm === "control");
  const trt = rows.filter((r) => r.arm === "treatment");
  const c = summarizeArm(ctl);
  const t = summarizeArm(trt);
  const prCounts = (xs: ExperimentSessionRow[], f: (r: ExperimentSessionRow) => number) =>
    xs.filter((r) => r.prOpened).map(f);
  const units = (xs: ExperimentSessionRow[]) => positive(xs.map((r) => r.units));
  const exec = (xs: ExperimentSessionRow[]) => positive(xs.map((r) => r.execUnits));
  return [
    { metric: "sessions enrolled", control: `${c.n}`, treatment: `${t.n}`, diff: "" },
    {
      metric: "sessions with a PR",
      control: `${c.withPr}`,
      treatment: `${t.withPr}`,
      diff: ppCell(proportionDiff(rate(c.withPr, c.n), rate(t.withPr, t.n))),
    },
    {
      metric: `task cost-units, geomean (n ${c.costN}/${t.costN})`,
      control: fmt(c.unitsGeomean),
      treatment: fmt(t.unitsGeomean),
      diff: ratioCell(ratioOfGeomeans(units(ctl), units(trt))),
    },
    {
      metric: "task cost-units, mean / median",
      control: `${fmt(c.unitsMean)} / ${fmt(c.unitsMedian)}`,
      treatment: `${fmt(t.unitsMean)} / ${fmt(t.unitsMedian)}`,
      diff: "",
    },
    {
      metric: `exec-phase cost-units, geomean (n ${c.execN}/${t.execN})`,
      control: fmt(c.execGeomean),
      treatment: fmt(t.execGeomean),
      diff: ratioCell(ratioOfGeomeans(exec(ctl), exec(trt))),
    },
    {
      metric: "reviewer tokens per session (critic + plan review)",
      control: fmt(c.reviewerTokensMean, 0),
      treatment: fmt(t.reviewerTokensMean, 0),
      diff: diffCell(
        welchDiff(
          ctl.map((r) => r.reviewerTokens),
          trt.map((r) => r.reviewerTokens),
        ),
        0,
      ),
    },
    {
      metric: "critic runs ending in error",
      control: pct(c.criticErrors),
      treatment: pct(t.criticErrors),
      diff: ppCell(proportionDiff(c.criticErrors, t.criticErrors)),
    },
    {
      metric: "plan-review runs ending in error",
      control: pct(c.planReviewErrors),
      treatment: pct(t.planReviewErrors),
      diff: ppCell(proportionDiff(c.planReviewErrors, t.planReviewErrors)),
    },
    {
      metric: "critic rounds per PR",
      control: fmt(c.criticRounds),
      treatment: fmt(t.criticRounds),
      diff: diffCell(
        welchDiff(
          prCounts(ctl, (r) => r.reviews),
          prCounts(trt, (r) => r.reviews),
        ),
      ),
    },
    {
      metric: "first critic verdict = changes",
      control: pct(c.firstVerdictChanges),
      treatment: pct(t.firstVerdictChanges),
      diff: ppCell(proportionDiff(c.firstVerdictChanges, t.firstVerdictChanges)),
    },
    {
      metric: "critic runs requesting changes",
      control: pct(c.changesShare),
      treatment: pct(t.changesShare),
      diff: ppCell(proportionDiff(c.changesShare, t.changesShare)),
    },
    {
      metric: "first CI red",
      control: pct(c.ciRed),
      treatment: pct(t.ciRed),
      diff: ppCell(proportionDiff(c.ciRed, t.ciRed)),
    },
    {
      metric: "plan-gate rounds (plan-gated PRs)",
      control: fmt(c.planGateRounds),
      treatment: fmt(t.planGateRounds),
      diff: diffCell(
        welchDiff(
          prCounts(ctl, (r) => r.planGateRounds).filter((x) => x > 0),
          prCounts(trt, (r) => r.planGateRounds).filter((x) => x > 0),
        ),
      ),
    },
    {
      metric: "minutes to PR, median",
      control: fmt(c.minutesToPrMedian, 0),
      treatment: fmt(t.minutesToPrMedian, 0),
      diff: "",
    },
    {
      metric: "PRs merged",
      control: pct(c.merged),
      treatment: pct(t.merged),
      diff: ppCell(proportionDiff(c.merged, t.merged)),
    },
  ];
}

/** Sessions, PRs and the key metrics per enrollment path (plan-gate / autopilot / attended). */
export function pathBreakdown(rows: ExperimentSessionRow[]): string[][] {
  const paths = [...new Set(rows.map((r) => r.path))].sort();
  return paths.flatMap((path) =>
    (["control", "treatment"] as const).map((arm) => {
      const s = summarizeArm(rows.filter((r) => r.path === path && r.arm === arm));
      return [
        path,
        arm,
        `${s.n}`,
        `${s.withPr}`,
        fmt(s.unitsGeomean),
        pct(s.firstVerdictChanges),
        pct(s.ciRed),
      ];
    }),
  );
}

/** A plain-text or GitHub-flavoured markdown table. */
export function renderTable(header: string[], rows: string[][], md: boolean): string {
  if (md) {
    const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
    return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
  }
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}
