// The Herd flow view (experimental): where every open session is on its way to shipping.
// Pure derivation only — no Svelte, no store reads. Columns come from the herd's own lifecycle
// classifier (`stageOf`), the operator's-turn rule from `herdStatusOf`, the status dot from
// `displayStatus` and the requested-changes tint from `deriveStage`, so this view can never
// disagree with the rail about where a session stands.
import type { Epic, GitState, ReviewVerdict, Session } from "#lib/types.js";
import { basename } from "#lib/basename.js";
import { displayStatus } from "#lib/display-status.js";
import { prReadinessBlock } from "#lib/pr-ready.js";
import { stageOf, type LifecycleStage } from "./herd-partition";
import { herdStatusOf, type HerdStatus, type HerdStatusCtx } from "./herd-status";
import { deriveStage } from "./stage";
import { inMergeQueue } from "./merge-train";
import { localEpicKeyOf } from "./epic-grouping";
import { groupByRepo } from "./herd-repo-groups";

/** The flow's stations, left → right. A session's index here is how far it has come. */
export const FLOW_STAGES = [
  "planning",
  "building",
  "ci",
  "review",
  "ready",
  "merging",
  "shipped",
] as const;
export type FlowStage = (typeof FLOW_STAGES)[number];
/** A board column: a station, or the Shelved column (out of play, never scored). */
export type FlowColumn = FlowStage | "shelved";

const LAST_INDEX = FLOW_STAGES.length - 1;

/** Shipped = merged within this rolling window (archived sessions; a live merged one always). */
export const SHIPPED_WINDOW_MS = 24 * 60 * 60_000;

/** Where each lifecycle stage sits on the flow. Planning is not a lifecycle stage: it is read
 *  off the plan gate first (see {@link flowColumnOf}). */
const COLUMN_BY_LIFECYCLE: Record<LifecycleStage, FlowColumn> = {
  shelved: "shelved",
  merged: "shipped",
  merging: "merging",
  ready: "ready",
  awaitingMerge: "ready",
  waitingOnMerger: "ready",
  draftAwaitingSignoff: "ready",
  reviewerRunning: "review",
  reworkRunning: "review",
  needsRework: "review",
  waitingOnReviewer: "review",
  branchProtectionBlocked: "review",
  ciRunning: "ci",
  ciFailed: "ci",
  active: "building",
};

function stageIndex(stage: FlowStage): number {
  return FLOW_STAGES.indexOf(stage);
}

/** The plan gate is still grilling/reviewing and no PR has opened yet. */
function isPlanning(s: Session, g: GitState | undefined): boolean {
  return s.planPhase === "planning" && g?.state !== "open" && g?.state !== "merged";
}

/** The column a live session sits in, given its lifecycle stage. */
function flowColumnOf(s: Session, g: GitState | undefined, life: LifecycleStage): FlowColumn {
  if (life === "shelved") return "shelved";
  if (isPlanning(s, g)) return "planning";
  return COLUMN_BY_LIFECYCLE[life];
}

export type FlowStatus = "running" | "idle" | "blocked";

/** Why a card sits where it does — at most one per card. */
export type FlowFlag =
  | { kind: "needsInput" }
  | { kind: "train"; pos: number; total: number }
  | { kind: "mergeQueue" }
  | { kind: "ciFailed" }
  | { kind: "ciRunning" }
  | { kind: "reviewing" }
  | { kind: "changesRequested" }
  | { kind: "draftSignoff" }
  | { kind: "behind"; base: string | null }
  | { kind: "conflict" }
  | { kind: "branchProtection" }
  | { kind: "shelved"; was: FlowStage };

/** Which real clock a card's age reads — there is no stage-entry timestamp, so each station uses
 *  the closest honest one: session start, CI job start/end, resting since (settledAt), the last
 *  critic verdict, the merge-train mark, or the archive time. */
export type FlowClock =
  "start" | "ciStart" | "ciFail" | "resting" | "verdict" | "train" | "archived";

export type FlowCard = {
  session: Session;
  column: FlowColumn;
  /** null for an archived (shipped) session — it has no live status. */
  status: FlowStatus | null;
  /** The operator's turn: blocked, merge-ready waiting on them, or a draft awaiting sign-off.
   *  Never true for a shelved session. */
  needsMe: boolean;
  flag: FlowFlag | null;
  since: { at: number; clock: FlowClock } | null;
  archived: boolean;
  repo: string;
  /** The parent issue of the session's epic, or null. */
  epic: number | null;
};

/** What classifying needs beyond the sessions: the herd-status context plus the critic verdicts
 *  and the loaded epics. */
export type FlowCtx = HerdStatusCtx & {
  verdicts: Record<string, ReviewVerdict>;
  epics: Record<string, Epic>;
};

/** The archived sessions that shipped within the window: archived as merged, recently. */
export function shippedWithin(
  archived: readonly Session[],
  now: number,
  windowMs: number = SHIPPED_WINDOW_MS,
): Session[] {
  return archived.filter(
    (s) => s.archiveReason === "merged" && s.archivedAt != null && s.archivedAt >= now - windowMs,
  );
}

/** A live merged session counts as shipped while it is recent: it is not quiet (the server clears
 *  `settledAt` for every status but idle/done — working, blocked on you, …), or went idle within
 *  the window. There is no merge timestamp on a live PR, and a manual session can sit
 *  merged for days before the operator (or the 7-day sweep) archives it — without this bound those
 *  would fill Shipped and inflate the score. */
function recentlyShipped(card: FlowCard, now: number, windowMs: number = SHIPPED_WINDOW_MS) {
  const settled = card.session.settledAt;
  return settled == null ? card.status !== "idle" : settled >= now - windowMs;
}

/** Sessions the flow leaves out: clean terminals and merge-train sessions without a PR of their
 *  own are tools, not work on its way to shipping; mirrored and assistant sessions are not this
 *  herd's rows. */
function inFlow(s: Session, g: GitState | undefined): boolean {
  const trainTool = s.mergeTrainPrs != null && g?.number == null;
  return !s.terminal && !trainTool && !s.host && !s.operatorAssistant;
}

function statusOf(s: Session, ctx: FlowCtx): FlowStatus | null {
  const d = displayStatus(s, ctx.workingBlocked, ctx.backgroundBusy, ctx.operatorRequests);
  if (d === "running" || d === "blocked") return d;
  return d === "idle" || d === "done" ? "idle" : null;
}

type FlagInput = {
  s: Session;
  g: GitState | undefined;
  life: LifecycleStage;
  herd: HerdStatus | null;
  verdict: ReviewVerdict | undefined;
  trains: ReadonlyMap<string, number[]>;
};

function trainFlag({ s, g, life, trains }: FlagInput): FlowFlag | null {
  if (life !== "merging" || !s.mergingTrainId || g?.number == null) return null;
  const prs = trains.get(s.mergingTrainId);
  const pos = prs ? prs.indexOf(g.number) : -1;
  return prs && pos >= 0 ? { kind: "train", pos: pos + 1, total: prs.length } : null;
}

function changesFlag({ s, g, life, verdict }: FlagInput): FlowFlag | null {
  if (life === "needsRework" || life === "reworkRunning") return { kind: "changesRequested" };
  const tint = deriveStage({
    git: g,
    verdict,
    reviewing: false,
    readyToMerge: s.readyToMerge,
    planPhase: s.planPhase,
  }).review;
  return tint === "changes" ? { kind: "changesRequested" } : null;
}

function readinessFlag({ g }: FlagInput): FlowFlag | null {
  const block = prReadinessBlock(g);
  if (block === "behind") return { kind: "behind", base: g?.baseRefName ?? null };
  return block === "conflict" ? { kind: "conflict" } : null;
}

/** The single flag, first match in this order. */
const FLAG_RULES: readonly ((x: FlagInput) => FlowFlag | null)[] = [
  (x) => (x.herd === "blocked" ? { kind: "needsInput" } : null),
  trainFlag,
  (x) => (inMergeQueue(x.g) ? { kind: "mergeQueue" } : null),
  (x) => (x.life === "ciFailed" ? { kind: "ciFailed" } : null),
  (x) => (x.life === "ciRunning" ? { kind: "ciRunning" } : null),
  (x) => (x.life === "reviewerRunning" ? { kind: "reviewing" } : null),
  changesFlag,
  (x) => (x.life === "draftAwaitingSignoff" ? { kind: "draftSignoff" } : null),
  readinessFlag,
  (x) => (x.life === "branchProtectionBlocked" ? { kind: "branchProtection" } : null),
];

function firstFlag(x: FlagInput): FlowFlag | null {
  for (const rule of FLAG_RULES) {
    const flag = rule(x);
    if (flag) return flag;
  }
  return null;
}

/** The earliest start of a running CI job, or the latest end of a failed one. */
function ciClock(g: GitState | undefined): FlowCard["since"] {
  const jobs = g?.jobs ?? [];
  if (g?.checks === "pending") {
    const starts = jobs.flatMap((j) => (j.state === "pending" && j.startedAt ? [j.startedAt] : []));
    return starts.length ? { at: Math.min(...starts), clock: "ciStart" } : null;
  }
  const ends = jobs.flatMap((j) => (j.state === "failure" && j.completedAt ? [j.completedAt] : []));
  return ends.length ? { at: Math.max(...ends), clock: "ciFail" } : null;
}

const at = (ts: number | null | undefined, clock: FlowClock): FlowCard["since"] =>
  ts ? { at: ts, clock } : null;

/** The age clock for a card in `column` (null when no honest clock exists). */
export function clockOf(
  column: FlowColumn,
  s: Session,
  g: GitState | undefined,
  verdict: ReviewVerdict | undefined,
): FlowCard["since"] {
  switch (column) {
    case "planning":
    case "building":
      return at(s.createdAt, "start");
    case "ci":
      return ciClock(g);
    case "review":
      return at(s.settledAt, "resting") ?? at(verdict?.updatedAt, "verdict");
    case "ready":
      return at(s.settledAt, "resting");
    case "merging":
      return at(s.mergingSince, "train");
    case "shipped":
      return at(s.archivedAt, "archived") ?? at(s.settledAt, "resting");
    default:
      return null;
  }
}

function epicOfFn(epics: Record<string, Epic>): (s: Session) => number | null {
  const keyOf = localEpicKeyOf(epics);
  return (s) => {
    const key = keyOf(s);
    return key ? (epics[key]?.parentIssueNumber ?? null) : null;
  };
}

/** The column a shelved session would sit in were it unshelved. */
function wasColumn(s: Session, g: GitState | undefined, ctx: FlowCtx): FlowStage {
  const open = { ...s, shelved: false };
  const column = flowColumnOf(
    open,
    g,
    stageOf(open, g, ctx.isReviewing, ctx.isReworkRunning, ctx.now),
  );
  return column === "shelved" ? "building" : column;
}

function cardFlag(column: FlowColumn, x: FlagInput, ctx: FlowCtx): FlowFlag | null {
  if (column === "shelved") return { kind: "shelved", was: wasColumn(x.s, x.g, ctx) };
  return column === "shipped" ? null : firstFlag(x);
}

function liveCard(
  s: Session,
  ctx: FlowCtx,
  trains: ReadonlyMap<string, number[]>,
  epicOf: (s: Session) => number | null,
): FlowCard {
  const g = ctx.git[s.id];
  const life = stageOf(s, g, ctx.isReviewing, ctx.isReworkRunning, ctx.now);
  const column = flowColumnOf(s, g, life);
  const herd = herdStatusOf(s, ctx);
  const verdict = ctx.verdicts[s.id];
  const needsMe =
    !s.shelved && (herd === "blocked" || herd === "merge" || life === "draftAwaitingSignoff");
  return {
    session: s,
    column,
    status: statusOf(s, ctx),
    needsMe,
    flag: cardFlag(column, { s, g, life, herd, verdict, trains }, ctx),
    since: clockOf(column, s, g, verdict),
    archived: false,
    repo: basename(s.repoPath),
    epic: epicOf(s),
  };
}

function shippedCard(s: Session, epicOf: (s: Session) => number | null): FlowCard {
  return {
    session: s,
    column: "shipped",
    status: null,
    needsMe: false,
    flag: null,
    since: clockOf("shipped", s, undefined, undefined),
    archived: true,
    repo: basename(s.repoPath),
    epic: epicOf(s),
  };
}

/** Every card the flow shows: the live sessions (minus terminals, PR-less train sessions,
 *  mirrored and assistant sessions, and merged ones gone quiet before the window) in input order,
 *  then the archived ones that shipped within the window. */
export function flowCards(
  live: readonly Session[],
  archived: readonly Session[],
  ctx: FlowCtx,
): FlowCard[] {
  const trains = new Map(
    live.flatMap((s) => (s.mergeTrainPrs ? [[s.id, s.mergeTrainPrs] as const] : [])),
  );
  const epicOf = epicOfFn(ctx.epics);
  const liveIds = new Set(live.map((s) => s.id));
  return [
    ...live
      .filter((s) => inFlow(s, ctx.git[s.id]))
      .map((s) => liveCard(s, ctx, trains, epicOf))
      .filter((c) => c.column !== "shipped" || recentlyShipped(c, ctx.now)),
    ...shippedWithin(archived, ctx.now)
      .filter((s) => !liveIds.has(s.id) && inFlow(s, undefined))
      .map((s) => shippedCard(s, epicOf)),
  ];
}

export type FlowSummary = {
  /** Scored (non-shelved) cards. */
  total: number;
  /** Mean station index / last index, as a whole percent; null with nothing to score. */
  pct: number | null;
  /** The median scored card's station (lower median), or null. */
  median: FlowStage | null;
  counts: Record<FlowStage, number>;
  needYou: number;
  blocked: number;
  shipped: number;
};

function emptyCounts(): Record<FlowStage, number> {
  return Object.fromEntries(FLOW_STAGES.map((s) => [s, 0])) as Record<FlowStage, number>;
}

/** How far a set of cards has come. Shelved cards never count. */
export function flowSummary(cards: readonly FlowCard[]): FlowSummary {
  const scored = cards.flatMap((c) => (c.column === "shelved" ? [] : [{ c, stage: c.column }]));
  const counts = emptyCounts();
  for (const { stage } of scored) counts[stage]++;
  const indices = scored.map(({ stage }) => stageIndex(stage)).sort((a, b) => a - b);
  const sum = indices.reduce((a, b) => a + b, 0);
  return {
    total: scored.length,
    pct: indices.length ? Math.round((sum / indices.length / LAST_INDEX) * 100) : null,
    median: indices.length ? FLOW_STAGES[indices[(indices.length - 1) >> 1]] : null,
    counts,
    needYou: scored.filter(({ c }) => c.needsMe).length,
    blocked: scored.filter(({ c }) => c.status === "blocked").length,
    shipped: counts.shipped,
  };
}

export type FlowLaneMode = "repo" | "epic" | "none";

export type FlowLane = {
  key: string;
  kind: "all" | "repo" | "epic" | "noEpic";
  /** Repo name for a repo lane; the epic's parent title for an epic lane; "" otherwise. */
  name: string;
  /** The epic's parent issue number (epic lanes only). */
  epic: number | null;
  /** The epic's repo name (epic lanes only). */
  repo: string | null;
  cards: FlowCard[];
  /** Cards in a shown column: the lane header's session count. */
  shown: number;
  /** Every card in the lane, shown or not. */
  summary: FlowSummary;
};

function lane(
  key: string,
  kind: FlowLane["kind"],
  cards: FlowCard[],
  columns: readonly FlowColumn[],
  extra: Partial<Pick<FlowLane, "name" | "epic" | "repo">> = {},
): FlowLane {
  return {
    key,
    kind,
    name: extra.name ?? "",
    epic: extra.epic ?? null,
    repo: extra.repo ?? null,
    cards,
    shown: cards.filter((c) => columns.includes(c.column)).length,
    summary: flowSummary(cards),
  };
}

function repoLanes(cards: readonly FlowCard[], columns: readonly FlowColumn[]): FlowLane[] {
  const byId = new Map(cards.map((c) => [c.session.id, c]));
  return groupByRepo(
    cards.map((c) => c.session),
    (s) => s.repoPath,
  ).map((g) =>
    lane(
      g.key,
      "repo",
      g.sessions.map((s) => byId.get(s.id)!),
      columns,
      { name: g.name },
    ),
  );
}

function epicLanes(
  cards: readonly FlowCard[],
  epics: Record<string, Epic>,
  columns: readonly FlowColumn[],
): FlowLane[] {
  const keyOf = localEpicKeyOf(epics);
  const members = new Map<string, FlowCard[]>();
  const rest: FlowCard[] = [];
  for (const c of cards) {
    const key = keyOf(c.session);
    if (key === undefined) rest.push(c);
    else members.set(key, [...(members.get(key) ?? []), c]);
  }
  const lanes = [...members.entries()]
    .map(([key, list]) => ({ key, epic: epics[key], list }))
    .sort(
      (a, b) =>
        basename(a.epic.repoPath).localeCompare(basename(b.epic.repoPath)) ||
        a.epic.parentIssueNumber - b.epic.parentIssueNumber,
    )
    .map(({ key, epic, list }) =>
      lane(key, "epic", list, columns, {
        name: epic.parentTitle,
        epic: epic.parentIssueNumber,
        repo: basename(epic.repoPath),
      }),
    );
  return rest.length ? [...lanes, lane("no-epic", "noEpic", rest, columns)] : lanes;
}

/** The swimlanes: one per repo (alphabetical), one per epic (repo, then parent number) with a
 *  trailing "No epic" lane, or a single lane holding everything. `columns` are the shown columns,
 *  which each lane's `shown` count follows. */
export function flowLanes(
  cards: readonly FlowCard[],
  mode: FlowLaneMode,
  epics: Record<string, Epic>,
  columns: readonly FlowColumn[],
): FlowLane[] {
  if (mode === "repo") return repoLanes(cards, columns);
  if (mode === "epic") return epicLanes(cards, epics, columns);
  return [lane("all", "all", [...cards], columns)];
}

/** The oldest clock among a column's cards, or null when none has one. */
export function oldestSince(cards: readonly FlowCard[]): number | null {
  const times = cards.flatMap((c) => (c.since ? [c.since.at] : []));
  return times.length ? Math.min(...times) : null;
}

/** Past this, a card's age reads amber. */
export const STALE_AGE_MS = 24 * 60 * 60_000;
