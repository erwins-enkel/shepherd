/**
 * Plan-gate adversarial reviewer: cost vs value (measure-first, harness unhobbling).
 *
 * What the plan reviewer costs (reviewer units, rounds, latency), how merged tasks compare across
 * gate cohorts, and what a rework round changes in the plan. Every function is pure: no FS or DB.
 * `scripts/usage-report.ts --plan-gate-review` feeds it DB rows and transcripts.
 *
 * Sources: `reviewer_spawns` (append-only, 90-day retention), `delivery_facts`, `session_usage`,
 * reviewer transcripts (their first prompt carries the plan under review) and task transcripts (the
 * rework steer and the planner's revision turn). `plan_gates` / `plan_revisions` are deleted on
 * archive, so they are never read.
 * Cost-units are the RELATIVE per-Mtok proxy from src/pricing.ts — never dollars.
 */
import { buildDeliveryMetrics, type DeliveryMetricsStore } from "../src/delivery-metrics";
import { weightedUnits } from "../src/pricing";
import { parseLine, spawnCacheCounts, type ParsedRecord } from "../src/usage";
import type { DeliveryFact, DeliverySample, DeliveryStats, ReviewerSpawnRow } from "../src/types";
import { parseRaw, steerStartsWith, userText, type RawLine } from "./usage-phase-split";

/** Leading text of every rework steer (`planSteerText` in src/plan-gate.ts; drift-guarded by test). */
export const REWORK_MARKER = "The plan reviewer raised these points on";
/** The line `planReviewPrompt` puts directly above the plan text. */
const PLAN_HEADER = "PLAN (.shepherd-plan.md):\n";
/** The re-review block's opening, before and after the #4581 de-boost. */
const RE_REVIEW_MARKERS = ["\nThis is a RE-REVIEW", "\nThis is a re-review"];
/** Blocks `planReviewPrompt` emits after the plan, across prompt versions. Each appears at most once
 *  in that tail, so its LAST occurrence is the real one even when the plan quotes the header, and
 *  the earliest of those ends the plan. */
const PLAN_END_MARKERS = [
  ...RE_REVIEW_MARKERS.map((m) => m.slice(1)),
  "OPERATOR EDITS",
  "LOCATION REFERENCES —",
  "FINDINGS ROUTING —",
  "Write your verdict",
].map((m) => `\n${m}`);
const VERDICT_FILE = ".shepherd-plan-review.json";

/** Inclusive start, exclusive end, epoch ms. */
export interface Window {
  since: number;
  until: number;
}

export const ALL_TIME: Window = { since: 0, until: Number.POSITIVE_INFINITY };

const inWindow = (w: Window, ts: number): boolean => ts >= w.since && ts < w.until;

// ── shared math ─────────────────────────────────────────────────────────────

/** Cost-units of one spawn row (NULL token columns read as 0). */
export function spawnUnits(sp: ReviewerSpawnRow): number {
  return weightedUnits(spawnCacheCounts(sp), sp.model ?? "");
}

/** Nearest-rank percentile; null on an empty list. */
function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

/** Append to a map-of-lists without copying the list on every insert. */
function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

// ── gates: rounds, cost, latency ────────────────────────────────────────────

/** One task session's plan gate: every plan_gate spawn it ever had, oldest first. */
export interface Gate {
  taskSessionId: string;
  spawns: ReviewerSpawnRow[];
}

/** Group plan_gate spawns by task session. Input order is preserved, so pass rows sorted by
 *  `spawnedAt` (as `SELECT … ORDER BY spawnedAt` returns them). */
export function groupGates(spawns: ReviewerSpawnRow[]): Map<string, Gate> {
  const out = new Map<string, Gate>();
  for (const sp of spawns) {
    if (sp.kind !== "plan_gate") continue;
    const g = out.get(sp.taskSessionId) ?? { taskSessionId: sp.taskSessionId, spawns: [] };
    g.spawns.push(sp);
    out.set(sp.taskSessionId, g);
  }
  return out;
}

const isVerdict = (sp: ReviewerSpawnRow): boolean =>
  sp.outcome === "approved" || sp.outcome === "rework";
const verdictRounds = (g: Gate): number => g.spawns.filter(isVerdict).length;
export const isReworked = (g: Gate): boolean => g.spawns.some((sp) => sp.outcome === "rework");

/** Gates whose FIRST review started inside the window. */
export function gatesInWindow(gates: Map<string, Gate>, w: Window): Gate[] {
  return [...gates.values()].filter((g) => inWindow(w, g.spawns[0]!.spawnedAt));
}

export interface GateSummary {
  gates: number;
  verdictRuns: number;
  errorRuns: number;
  /** Gates by verdict rounds: 1, 2, 3, 4+. A gate with no verdict at all is in none of them. */
  roundDist: [number, number, number, number];
  reworkedGates: number;
}

export function gateSummary(gates: Gate[]): GateSummary {
  const roundDist: [number, number, number, number] = [0, 0, 0, 0];
  for (const g of gates) {
    const r = verdictRounds(g);
    if (r > 0) roundDist[Math.min(r, 4) - 1]! += 1;
  }
  const all = gates.flatMap((g) => g.spawns);
  return {
    gates: gates.length,
    verdictRuns: all.filter(isVerdict).length,
    errorRuns: all.filter((sp) => sp.outcome === "error").length,
    roundDist,
    reworkedGates: gates.filter(isReworked).length,
  };
}

export interface GateCost {
  unitsPerRunMean: number | null;
  unitsPerRunP50: number | null;
  unitsPerGateMean: number | null;
  /** Share of reviewer units spent after each gate's first review (re-reviews + retries). */
  reReviewShare: number | null;
  /** Σ reviewer units ÷ Σ task units, over gates whose task has a `session_usage` row. */
  reviewerOverTask: number | null;
  taskUnitsCovered: number;
  /** Mean critic (`review` spawn) units per gated task that had at least one critic run. */
  criticUnitsPerTask: number | null;
  latencyP50Ms: number | null;
  latencyP90Ms: number | null;
}

function reviewerOverTask(gates: Gate[], taskUnits: Map<string, number>) {
  const covered = gates.filter((g) => taskUnits.has(g.taskSessionId));
  const reviewer = sum(covered.flatMap((g) => g.spawns.map(spawnUnits)));
  const task = sum(covered.map((g) => taskUnits.get(g.taskSessionId)!));
  return { ratio: task > 0 ? reviewer / task : null, covered: covered.length };
}

function criticUnitsPerTask(gates: Gate[], spawns: ReviewerSpawnRow[]): number | null {
  const wanted = new Set(gates.map((g) => g.taskSessionId));
  const byTask = new Map<string, number>();
  for (const sp of spawns) {
    if (sp.kind !== "review" || !wanted.has(sp.taskSessionId)) continue;
    byTask.set(sp.taskSessionId, (byTask.get(sp.taskSessionId) ?? 0) + spawnUnits(sp));
  }
  return mean([...byTask.values()]);
}

export function gateCost(
  gates: Gate[],
  allSpawns: ReviewerSpawnRow[],
  taskUnits: Map<string, number>,
): GateCost {
  const runs = gates.flatMap((g) => g.spawns);
  const runUnits = runs.filter(isVerdict).map(spawnUnits);
  const perGate = gates.map((g) => sum(g.spawns.map(spawnUnits)));
  const total = sum(perGate);
  const firsts = sum(gates.map((g) => spawnUnits(g.spawns[0]!)));
  const latencies = runs
    .filter((sp) => isVerdict(sp) && sp.completedAt != null)
    .map((sp) => sp.completedAt! - sp.spawnedAt);
  const share = reviewerOverTask(gates, taskUnits);
  return {
    unitsPerRunMean: mean(runUnits),
    unitsPerRunP50: percentile(runUnits, 0.5),
    unitsPerGateMean: mean(perGate),
    reReviewShare: total > 0 ? (total - firsts) / total : null,
    reviewerOverTask: share.ratio,
    taskUnitsCovered: share.covered,
    criticUnitsPerTask: criticUnitsPerTask(gates, allSpawns),
    latencyP50Ms: percentile(latencies, 0.5),
    latencyP90Ms: percentile(latencies, 0.9),
  };
}

export interface EffortRow {
  effort: string;
  runs: number;
  unitsPerRun: number | null;
  reworkRate: number | null;
}

/** Verdict runs by reviewer effort (`default` = none recorded), most runs first. */
export function effortRows(gates: Gate[]): EffortRow[] {
  const by = new Map<string, ReviewerSpawnRow[]>();
  for (const sp of gates.flatMap((g) => g.spawns).filter(isVerdict)) {
    pushTo(by, sp.reviewerEffort ?? "default", sp);
  }
  return [...by.entries()]
    .map(([effort, runs]) => ({
      effort,
      runs: runs.length,
      unitsPerRun: mean(runs.map(spawnUnits)),
      reworkRate: runs.filter((sp) => sp.outcome === "rework").length / runs.length,
    }))
    .sort((a, b) => b.runs - a.runs);
}

export interface MonthRow {
  month: string;
  gates: number;
  reworkRate: number;
  unitsPerGate: number | null;
}

/** Gates by the UTC month of their first review, oldest first. */
export function monthRows(gates: Gate[]): MonthRow[] {
  const by = new Map<string, Gate[]>();
  for (const g of gates) {
    pushTo(by, new Date(g.spawns[0]!.spawnedAt).toISOString().slice(0, 7), g);
  }
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, list]) => ({
      month,
      gates: list.length,
      reworkRate: list.filter(isReworked).length / list.length,
      unitsPerGate: mean(list.map((g) => sum(g.spawns.map(spawnUnits)))),
    }));
}

// ── downstream cohorts (merged tasks) ───────────────────────────────────────

export type Cohort = "ungated" | "firstDraft" | "reworked";
export const COHORTS: Cohort[] = ["ungated", "firstDraft", "reworked"];

export function cohortOf(sessionId: string, gates: Map<string, Gate>): Cohort {
  const g = gates.get(sessionId);
  if (!g) return "ungated";
  return isReworked(g) ? "reworked" : "firstDraft";
}

/** Delivery-lens indicators for exactly these facts. Goes through `buildDeliveryMetrics` with a
 *  narrowed store, so every definition is the Delivery lens's own. */
export function deliveryStats(facts: DeliveryFact[], spawns: ReviewerSpawnRow[]): DeliveryStats {
  const store: DeliveryMetricsStore = {
    listMergedDeliveryFacts: () => facts,
    listReviewerSpawns: () => spawns,
    earliestDeliveryFactAt: () => null,
    countSignalsByKind: () => [],
  };
  return buildDeliveryMetrics({ store, range: "all", now: 0 }).totals;
}

export interface CohortRow {
  cohort: Cohort;
  stats: DeliveryStats;
  taskUnitsMedian: number | null;
}

/** Merged tasks created inside the window, split into the three gate cohorts. With `mixedOnly`,
 *  only repos holding at least one ungated AND one gated merged task count, which blunts the
 *  "ungated work lives in different repos" confound. */
export function cohortRows(
  facts: DeliveryFact[],
  spawns: ReviewerSpawnRow[],
  gates: Map<string, Gate>,
  taskUnits: Map<string, number>,
  w: Window,
  mixedOnly = false,
): CohortRow[] {
  let merged = facts.filter((f) => f.mergedAt != null && inWindow(w, f.createdAt));
  if (mixedOnly) {
    const mixed = mixedRepos(merged, gates);
    merged = merged.filter((f) => mixed.has(f.repoPath));
  }
  return COHORTS.map((cohort) => {
    const list = merged.filter((f) => cohortOf(f.sessionId, gates) === cohort);
    const units = list.map((f) => taskUnits.get(f.sessionId)).filter((u) => u != null);
    return {
      cohort,
      stats: deliveryStats(list, spawns),
      taskUnitsMedian: percentile(units, 0.5),
    };
  });
}

function mixedRepos(facts: DeliveryFact[], gates: Map<string, Gate>): Set<string> {
  const ungated = new Set<string>();
  const gated = new Set<string>();
  for (const f of facts) (gates.has(f.sessionId) ? gated : ungated).add(f.repoPath);
  return new Set([...ungated].filter((r) => gated.has(r)));
}

// ── transcripts ─────────────────────────────────────────────────────────────

type Line = RawLine & { timestamp?: unknown; message?: { stop_reason?: unknown } };

function lineTs(o: Line): number | null {
  const t = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
  return Number.isFinite(t) ? t : null;
}

/** The reviewer's prompt: its first main-thread user turn that carries the plan header. */
function reviewerPrompt(lines: string[]): string | null {
  for (const raw of lines) {
    const o = parseRaw(raw);
    const text = o ? userText(o) : null;
    if (text?.includes(PLAN_HEADER)) return text;
  }
  return null;
}

/** The plan text the reviewer was shown, or null when the transcript has no inline plan prompt. */
export function reviewerPromptPlan(lines: string[]): string | null {
  const prompt = reviewerPrompt(lines);
  if (!prompt) return null;
  const body = prompt.slice(prompt.indexOf(PLAN_HEADER) + PLAN_HEADER.length);
  const ends = PLAN_END_MARKERS.map((m) => body.lastIndexOf(m)).filter((i) => i >= 0);
  return body.slice(0, ends.length ? Math.min(...ends) : body.length).trim();
}

/** The numbered prior findings of a RE-REVIEW prompt (the previous verdict's steered findings). */
export function reviewerPriorFindings(lines: string[]): string[] | null {
  const prompt = reviewerPrompt(lines);
  const start = Math.max(...RE_REVIEW_MARKERS.map((m) => prompt?.lastIndexOf(m) ?? -1));
  if (!prompt || start < 0) return null;
  const out: string[] = [];
  for (const line of prompt
    .slice(start + 1)
    .split("\n")
    .slice(1)) {
    if (!line.trim() || line.startsWith("EXCEPTION:")) break;
    const m = /^\d+\. (.*)$/.exec(line);
    if (m) out.push(m[1]!);
    else if (out.length) out[out.length - 1] += `\n${line}`;
    else break;
  }
  return out;
}

/** `content` of the LAST Write to the verdict file in this line, else null. */
function verdictWrite(o: RawLine): string | null {
  const c = o.message?.content;
  if (o.type !== "assistant" || !Array.isArray(c)) return null;
  let found: string | null = null;
  for (const p of c as { type?: unknown; name?: unknown; input?: unknown }[]) {
    if (p?.type !== "tool_use" || p.name !== "Write") continue;
    const input = p.input as { file_path?: unknown; content?: unknown } | undefined;
    if (typeof input?.file_path === "string" && input.file_path.endsWith(VERDICT_FILE))
      found = typeof input.content === "string" ? input.content : found;
  }
  return found;
}

function findingTexts(json: string): string[] | null {
  try {
    const v = JSON.parse(json) as { findings?: unknown };
    if (!Array.isArray(v.findings)) return null;
    return v.findings
      .map((f) => (typeof f === "string" ? f : (f as { text?: unknown })?.text))
      .filter((t): t is string => typeof t === "string" && t.trim() !== "");
  } catch {
    return null;
  }
}

/** Findings of the reviewer's last verdict Write (object or legacy string items); null when the
 *  transcript has no parseable verdict Write. */
export function verdictFindings(lines: string[]): string[] | null {
  let last: string | null = null;
  for (const raw of lines) {
    const o = parseRaw(raw);
    last = (o && verdictWrite(o)) ?? last;
  }
  return last == null ? null : findingTexts(last);
}

/** One delivered rework steer and the planner's turn that answered it. */
export interface RevisionTurn {
  steerTs: number;
  /** First main-thread `end_turn` after the steer; null when the transcript ends first. */
  endTs: number | null;
  units: number;
  requests: number;
}

interface RevisionWalk {
  turns: RevisionTurn[];
  open: RevisionTurn | null;
  seen: Set<string>;
}

function addRecord(w: RevisionWalk, r: ParsedRecord): void {
  if (!w.open) return;
  if (r.requestId) {
    if (w.seen.has(r.requestId)) return;
    w.seen.add(r.requestId);
  }
  w.open.units += weightedUnits(r, r.model);
  w.open.requests += 1;
}

function onLine(w: RevisionWalk, raw: string): void {
  const o = parseRaw(raw) as Line | null;
  if (!o) return;
  const text = userText(o);
  const ts = lineTs(o);
  if (text != null && ts != null && steerStartsWith(text, REWORK_MARKER)) {
    if (w.open) w.open.endTs = ts;
    w.open = { steerTs: ts, endTs: null, units: 0, requests: 0 };
    w.turns.push(w.open);
    return;
  }
  const r = parseLine(raw);
  if (r) addRecord(w, r);
  if (w.open && o.type === "assistant" && o.isSidechain !== true) {
    if (o.message?.stop_reason === "end_turn") {
      w.open.endTs = ts;
      w.open = null;
    }
  }
}

/** Every rework steer in a task transcript, with the deduped usage (main thread + sidechains) from
 *  the steer up to the planner's first main-thread `end_turn`. */
export function revisionTurns(lines: string[]): RevisionTurn[] {
  const w: RevisionWalk = { turns: [], open: null, seen: new Set() };
  for (const raw of lines) onLine(w, raw);
  return w.turns;
}

/** Lines added / removed between two plan texts, as multisets (blank lines and trailing
 *  whitespace ignored). Order-blind on purpose: it sizes the change, it is not a diff to read. */
export function lineDelta(before: string, after: string): { added: number; removed: number } {
  const lines = (s: string) =>
    s
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l !== "");
  const pending = new Map<string, number>();
  for (const l of lines(before)) pending.set(l, (pending.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of lines(after)) {
    const n = pending.get(l) ?? 0;
    if (n > 0) pending.set(l, n - 1);
    else added += 1;
  }
  return { added, removed: sum([...pending.values()]) };
}

// ── rework events ───────────────────────────────────────────────────────────

export interface ReworkEvent {
  taskSessionId: string;
  reviewerSessionId: string;
  reviewerWorktree: string;
  /** The next plan_gate spawn of the same task (the re-review), or null when the gate ended. */
  nextReviewerSessionId: string | null;
  /** 1-based index of this rework among the gate's rework verdicts. */
  round: number;
  findings: string[] | null;
  planBefore: string | null;
  planAfter: string | null;
  added: number | null;
  removed: number | null;
  reReviewUnits: number | null;
  revisionUnits: number | null;
  revisionMs: number | null;
}

/** Inputs for one gate's events: transcripts already read (absent = not on disk). */
export interface EventSources {
  reviewerLines: Map<string, string[]>;
  /** The task's revision turns, or null when its transcript was not found. */
  turns: RevisionTurn[] | null;
}

/** The revision turn answering a rework verdict: the first steer after this review STARTED and
 *  before the next one started. Not after `completedAt`: finalize steers the findings before it
 *  stamps completion, so the steer predates that column. */
function matchTurn(
  turns: RevisionTurn[] | null,
  sp: ReviewerSpawnRow,
  next: ReviewerSpawnRow | null,
): RevisionTurn | null {
  if (!turns) return null;
  const to = next?.spawnedAt ?? Number.POSITIVE_INFINITY;
  return turns.find((t) => t.steerTs >= sp.spawnedAt && t.steerTs < to) ?? null;
}

function planOf(src: EventSources, sp: ReviewerSpawnRow | null): string | null {
  const lines = sp ? src.reviewerLines.get(sp.reviewerSessionId) : undefined;
  return lines ? reviewerPromptPlan(lines) : null;
}

function findingsOf(
  src: EventSources,
  sp: ReviewerSpawnRow,
  next: ReviewerSpawnRow | null,
): string[] | null {
  const own = src.reviewerLines.get(sp.reviewerSessionId);
  const fromVerdict = own ? verdictFindings(own) : null;
  if (fromVerdict?.length) return fromVerdict;
  const nextLines = next ? src.reviewerLines.get(next.reviewerSessionId) : undefined;
  return (nextLines ? reviewerPriorFindings(nextLines) : null) ?? fromVerdict;
}

function eventFor(g: Gate, index: number, round: number, src: EventSources): ReworkEvent {
  const sp = g.spawns[index]!;
  const next = g.spawns[index + 1] ?? null;
  const planBefore = planOf(src, sp);
  const planAfter = planOf(src, next);
  const delta = planBefore != null && planAfter != null ? lineDelta(planBefore, planAfter) : null;
  const turn = matchTurn(src.turns, sp, next);
  return {
    taskSessionId: g.taskSessionId,
    reviewerSessionId: sp.reviewerSessionId,
    reviewerWorktree: sp.worktreePath.split("/").pop() ?? "",
    nextReviewerSessionId: next?.reviewerSessionId ?? null,
    round,
    findings: findingsOf(src, sp, next),
    planBefore,
    planAfter,
    added: delta?.added ?? null,
    removed: delta?.removed ?? null,
    reReviewUnits: next ? spawnUnits(next) : null,
    revisionUnits: turn ? turn.units : null,
    revisionMs: turn?.endTs != null ? turn.endTs - turn.steerTs : null,
  };
}

/** One event per rework verdict of the gate, oldest first. */
export function reworkEvents(g: Gate, src: EventSources): ReworkEvent[] {
  const out: ReworkEvent[] = [];
  g.spawns.forEach((sp, i) => {
    if (sp.outcome === "rework") out.push(eventFor(g, i, out.length + 1, src));
  });
  return out;
}

export interface ReworkSummary {
  reworkedGates: number;
  events: number;
  withFindings: number;
  withBeforeAfter: number;
  withRevision: number;
  findingsPerEventMedian: number | null;
  addedMedian: number | null;
  removedMedian: number | null;
  unchangedPlans: number;
  reReviewUnitsMean: number | null;
  revisionUnitsMean: number | null;
  revisionMsP50: number | null;
}

const defined = <T>(values: (T | null)[]): T[] => values.filter((v): v is T => v != null);

export function reworkSummary(reworkedGates: number, events: ReworkEvent[]): ReworkSummary {
  const paired = events.filter((e) => e.added != null && e.removed != null);
  const findings = defined(events.map((e) => e.findings?.length ?? null));
  return {
    reworkedGates,
    events: events.length,
    withFindings: events.filter((e) => e.findings?.length).length,
    withBeforeAfter: paired.length,
    withRevision: events.filter((e) => e.revisionUnits != null).length,
    findingsPerEventMedian: percentile(findings, 0.5),
    addedMedian: percentile(defined(paired.map((e) => e.added)), 0.5),
    removedMedian: percentile(defined(paired.map((e) => e.removed)), 0.5),
    unchangedPlans: paired.filter((e) => e.added === 0 && e.removed === 0).length,
    reReviewUnitsMean: mean(defined(events.map((e) => e.reReviewUnits))),
    revisionUnitsMean: mean(defined(events.map((e) => e.revisionUnits))),
    revisionMsP50: percentile(defined(events.map((e) => e.revisionMs)), 0.5),
  };
}

// ── rendering ───────────────────────────────────────────────────────────────

const DASH = "—";
const units = (v: number | null): string => (v == null ? DASH : v.toFixed(3));
const pct = (v: number | null): string => (v == null ? DASH : `${(v * 100).toFixed(1)}%`);
const count = (v: number | null): string => (v == null ? DASH : String(v));

export function fmtDuration(ms: number | null): string {
  if (ms == null) return DASH;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

/** A delivery sample as `value (n)`; `fmt` renders the value. */
function sampleCell(s: DeliverySample, fmt: (v: number | null) => string): string {
  return s.value == null ? DASH : `${fmt(s.value)} (n=${s.n})`;
}

export const SUMMARY_HEADERS = [
  "Gates",
  "Verdict runs",
  "Runs/gate",
  "Error runs",
  "1 round",
  "2 rounds",
  "3 rounds",
  "4+ rounds",
  "Reworked",
];

export function summaryCells(s: GateSummary): string[] {
  return [
    String(s.gates),
    String(s.verdictRuns),
    s.gates ? (s.verdictRuns / s.gates).toFixed(2) : DASH,
    String(s.errorRuns),
    ...s.roundDist.map(String),
    `${s.reworkedGates} (${pct(s.gates ? s.reworkedGates / s.gates : null)})`,
  ];
}

export const COST_HEADERS = [
  "Units/run (mean)",
  "Units/run (p50)",
  "Units/gate",
  "Re-review share",
  "Reviewer ÷ task (Σ)",
  "Critic units/task",
  "Latency p50",
  "Latency p90",
];

export function costCells(c: GateCost): string[] {
  return [
    units(c.unitsPerRunMean),
    units(c.unitsPerRunP50),
    units(c.unitsPerGateMean),
    pct(c.reReviewShare),
    `${pct(c.reviewerOverTask)} (n=${c.taskUnitsCovered})`,
    units(c.criticUnitsPerTask),
    fmtDuration(c.latencyP50Ms),
    fmtDuration(c.latencyP90Ms),
  ];
}

export const EFFORT_HEADERS = ["Reviewer effort", "Verdict runs", "Units/run", "Rework rate"];

export const effortCells = (r: EffortRow): string[] => [
  r.effort,
  String(r.runs),
  units(r.unitsPerRun),
  pct(r.reworkRate),
];

export const MONTH_HEADERS = ["Month (UTC)", "Gates", "Reworked", "Units/gate"];

export const monthCells = (r: MonthRow): string[] => [
  r.month,
  String(r.gates),
  pct(r.reworkRate),
  units(r.unitsPerGate),
];

const COHORT_LABEL: Record<Cohort, string> = {
  ungated: "ungated",
  firstDraft: "gated, first draft approved",
  reworked: "gated, reworked",
};

export const COHORT_HEADERS = [
  "Cohort",
  "Merged",
  "Critic first-pass",
  "Critic rounds (mean)",
  "First-push green",
  "Plan drift",
  "Lead time (median)",
  "Task units (median)",
];

export function cohortCells(r: CohortRow): string[] {
  const s = r.stats;
  return [
    COHORT_LABEL[r.cohort],
    String(s.mergedTasks),
    sampleCell(s.firstPassRate, pct),
    sampleCell(s.reworkCyclesMean, (v) => (v == null ? DASH : v.toFixed(2))),
    sampleCell(s.firstPushGreenRate, pct),
    sampleCell(s.planDriftRate, pct),
    fmtDuration(s.leadTimeMs.value),
    units(r.taskUnitsMedian),
  ];
}

export const REWORK_HEADERS = [
  "Reworked gates",
  "Rework events",
  "With findings",
  "Plan before+after",
  "Revision turn found",
  "Findings/event (p50)",
  "Lines +/− (p50)",
  "Plan unchanged",
  "Re-review units (mean)",
  "Revision units (mean)",
  "Revision time (p50)",
];

export function reworkCells(r: ReworkSummary): string[] {
  return [
    String(r.reworkedGates),
    String(r.events),
    String(r.withFindings),
    String(r.withBeforeAfter),
    String(r.withRevision),
    count(r.findingsPerEventMedian),
    `+${count(r.addedMedian)} / −${count(r.removedMedian)}`,
    String(r.unchangedPlans),
    units(r.reReviewUnitsMean),
    units(r.revisionUnitsMean),
    fmtDuration(r.revisionMsP50),
  ];
}
