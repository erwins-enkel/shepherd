import type { PendingRepoConfig } from "./api";
import { RULE_FIELDS, mergeRepoRuleView } from "./repo-config-fields";
import type {
  ReviewVerdict,
  PlanGate,
  ReviewerEnv,
  RepoConfig,
  SandboxProfile,
  RepoSandboxSetting,
  EgressIncludeStandard,
  RepoAgentProviderSetting,
  SpawnNotice,
  SpawnNoticeKind,
  AgentReport,
  ReviewFeedbackMode,
  PostgresMode,
} from "./types";
import type { AutomationFlags } from "./components/git-rail-automation";
import { handsOffPatch } from "./components/epic-handsoff";
import { mergeModePatch, type MergeMode } from "./merge-mode";
import { autonomyPatch, type AutonomyLevel } from "./autonomy";
import type { RepoConfigPatch, RepoConfigResponse, RepoLeitrechnerStatus } from "./api";
import { SAFE_ID, dropKey, setKey } from "./safe-keys";
import { REVIEW_FEEDBACK_PRESET_BOTS } from "./list-entries";
import {
  getReviews,
  getReviewingIds,
  getPlanGates,
  getPlanGatesInflight,
  getSpawnNotices,
  getAgentReports,
  getRepoConfig,
  putRepoConfig,
} from "./api";

/** Max lines kept in a review's rolling live-activity feed (the terminal preview shows these,
 *  newest at the bottom). Bounded so the ephemeral tail can't grow without limit. Also the
 *  banner's reserved preview-row count (--rb-pv-rows) — kept small (2) so the in-flight banner
 *  stays short and can't bury the terminal prompt in a short pane (see ReviewInFlightBanner). */
export const MAX_ACTIVITY_LINES = 2;

/** Append `summary` to a bounded rolling feed, deduping against the last line (the server
 *  re-emits the same summary every tick → no churn). Returns the SAME array reference when
 *  nothing changed so callers can skip a reactive write. */
function pushActivity(cur: string[] | undefined, summary: string): string[] {
  // `cur` comes from a bracket read of a `Record` (`this.activity[id]`), so a hostile id that names
  // an inherited `Object.prototype` member — `constructor`, `toString`, `valueOf`, … — resolves up
  // the chain to a non-array (a function / the prototype object) and the spread below would throw.
  // `SAFE_ID` on the caller rejects `__proto__` but NOT those letter-only names, so treat any
  // non-array as "no feed yet". Unreachable with real `randomUUID()` ids; defence in depth.
  const feed = Array.isArray(cur) ? cur : [];
  if (feed[feed.length - 1] === summary) return feed; // unchanged → signal no-op to caller
  return [...feed, summary].slice(-MAX_ACTIVITY_LINES);
}

type InflightRow = { id: string; held?: boolean } & ReviewerEnv;

/** The in-flight flags, held flags and reviewer envs an `…/inflight` bootstrap snapshot implies. */
function inflightState(inflight: InflightRow[]) {
  return {
    reviewing: Object.fromEntries(inflight.map(({ id }) => [id, true])) as Record<string, boolean>,
    held: Object.fromEntries(inflight.filter((r) => r.held).map(({ id }) => [id, true])) as Record<
      string,
      boolean
    >,
    reviewerEnv: Object.fromEntries(
      inflight.map(({ id, provider, model, effort, startedAt, timeoutMs }) => [
        id,
        {
          provider,
          model,
          effort,
          ...(startedAt != null ? { startedAt } : {}),
          ...(timeoutMs != null ? { timeoutMs } : {}),
        },
      ]),
    ) as Record<string, ReviewerEnv>,
  };
}

/** Per-session "the operator is holding this review" flags (review banner "Anhalten"). Driven by
 *  `session:review-held` + the inflight bootstrap, cleared on the run-end event (store.svelte.ts). */
class HeldFlags {
  map = $state<Record<string, boolean>>({});

  set(id: string, on: boolean) {
    // Reject a non-session-id key at the boundary (same guard as setActivity): `id` arrives over
    // the socket, and the delete below is a computed-key write.
    if (!SAFE_ID.test(id)) return;
    if (!!this.map[id] === on) return;
    if (on) this.map = setKey(this.map, id, true);
    else {
      const copy = { ...this.map };
      delete copy[id];
      this.map = copy;
    }
  }

  has(id: string): boolean {
    return !!this.map[id];
  }
}

/** Client cache of critic verdicts keyed by session id. Loaded once on app start;
 *  live updates arrive via the `session:review` WS event (see store.svelte.ts). */
class ReviewsStore {
  map = $state<Record<string, ReviewVerdict>>({});
  // session ids with a critic run currently in flight; driven by `session:reviewing`
  reviewing = $state<Record<string, boolean>>({});
  // Exact reviewer environment for the current critic run, keyed by task session id.
  reviewerEnv = $state<Record<string, ReviewerEnv>>({});
  // rolling live-activity feed (last MAX_ACTIVITY_LINES tool-use summaries) of the in-flight
  // critic, keyed by session id; driven by `session:critic-activity`. Surfaced in the badge
  // tooltip (latest line) and the review-in-flight banner preview (full feed). RESET on both
  // ends of a reviewing transition (start + end) and wiped on bootstrap — see the staleness
  // invariant: no line from a prior run or from before a reconnect may leak into a later preview.
  activity = $state<Record<string, string[]>>({});
  held = new HeldFlags();

  async load() {
    try {
      this.map = await getReviews();
    } catch {
      /* best-effort; live events still populate it */
    }
    try {
      // Bootstrap both the in-flight indicator and reviewer identity after a reload.
      const inflight = await getReviewingIds();
      ({
        reviewing: this.reviewing,
        held: this.held.map,
        reviewerEnv: this.reviewerEnv,
      } = inflightState(inflight));
      // Snapshot carries no historical activity → any pre-existing feed is stale after a resync.
      // Wipe it; the live feed rebuilds from `session:critic-activity` within ~1 tick.
      this.activity = {};
    } catch {
      /* best-effort; `session:reviewing` events still populate it */
    }
  }

  /** Held and still in flight (a stale flag from an ended run never reads as held). */
  isHeld(id: string): boolean {
    return this.held.has(id) && this.isReviewing(id);
  }

  apply(d: { id: string; review: ReviewVerdict | null }) {
    if (d.review) this.map = setKey(this.map, d.id, d.review);
    else {
      this.map = dropKey(this.map, d.id);
    }
    // a verdict (or its removal) means the run is no longer in flight
    this.setReviewing(d.id, false);
  }

  setReviewing(id: string, on: boolean, env?: ReviewerEnv) {
    if (on) {
      if (env) this.reviewerEnv = setKey(this.reviewerEnv, id, env);
    } else if (id in this.reviewerEnv) {
      const copy = { ...this.reviewerEnv };
      delete copy[id];
      this.reviewerEnv = copy;
    }
    if (!!this.reviewing[id] === on) return;
    // Any genuine transition resets the feed: on START a new run must begin empty (defensive
    // against a missed end-clear), on END the finished run's live tail is stale. Guarded by the
    // early return above so a repeated same-state call doesn't clear.
    this.clearActivity(id);
    if (on) this.reviewing = setKey(this.reviewing, id, true);
    else {
      this.reviewing = dropKey(this.reviewing, id);
    }
  }

  /** Append the in-flight critic's latest tool-use summary to its bounded rolling feed
   *  (last MAX_ACTIVITY_LINES). Dedups against the last line so the server re-emitting the
   *  same line every tick causes no reactive churn. No `reviewing` gate needed: the preview
   *  only renders in-flight and every run starts empty, so a straggler tick after the end can
   *  never surface (see staleness invariant). */
  setActivity(id: string, summary: string) {
    // Reject a non-session-id key at the boundary so no junk entry is created for it. This is NOT
    // what makes the subsequent read safe — a letter-only inherited name (`constructor`, `toString`)
    // passes SAFE_ID yet reads as a non-array; pushActivity is hardened against that. Write-safety
    // is setKey's job. Together: unreachable-hostile-id in, no crash and no pollution out.
    if (!SAFE_ID.test(id)) return;
    const next = pushActivity(this.activity[id], summary);
    if (next === this.activity[id]) return; // unchanged reference → no churn
    this.activity = setKey(this.activity, id, next);
  }

  private clearActivity(id: string) {
    if (!(id in this.activity)) return;
    const copy = { ...this.activity };
    delete copy[id];
    this.activity = copy;
  }

  /** Latest feed line (for the badge tooltip); null when the feed is empty/absent. */
  activityFor(id: string): string | null {
    const feed = this.activity[id];
    return feed && feed.length ? feed[feed.length - 1]! : null;
  }

  /** The full rolling feed (oldest→newest) for the banner preview; [] when absent. */
  activityFeed(id: string): string[] {
    return this.activity[id] ?? [];
  }

  reviewerEnvFor(id: string): ReviewerEnv | null {
    return this.reviewerEnv[id] ?? null;
  }

  isReviewing(id: string): boolean {
    return !!this.reviewing[id];
  }

  drop(id: string) {
    this.setReviewing(id, false);
    if (!(id in this.map)) return;
    const copy = { ...this.map };
    delete copy[id];
    this.map = copy;
  }
}
export const reviews = new ReviewsStore();

/** Client cache of pre-execution plan-gate verdicts keyed by session id. Bootstrapped
 *  once on app start; live updates arrive via the `session:plangate` WS event, and the
 *  in-flight indicator via `session:plangate-reviewing` (see store.svelte.ts). Mirrors
 *  ReviewsStore — a landing verdict clears the reviewing flag for that id. */
export class PlanGateStore {
  map = $state<Record<string, PlanGate>>({});
  // session ids whose plan reviewer is currently in flight; driven by `session:plangate-reviewing`
  reviewing = $state<Record<string, boolean>>({});
  // reviewer env (CLI + model + effort) of the in-flight plan reviewer, keyed by session id; carried
  // on the `session:plangate-reviewing` start signal (+ bootstrap). Surfaced on the in-flight
  // "Reviewing…" button so the operator sees which coding CLI/model is doing the review — even on
  // the FIRST review, before a gate (and thus its reviewer* fields) exists.
  reviewerEnv = $state<Record<string, ReviewerEnv>>({});
  // rolling live-activity feed (last MAX_ACTIVITY_LINES) of the in-flight plan reviewer; driven
  // by `session:plangate-activity`, surfaced in the review-in-flight banner preview. Same
  // staleness invariant as ReviewsStore: reset on both ends of a reviewing transition and wiped
  // on bootstrap so no line from a prior run or from before a reconnect leaks into a later preview.
  activity = $state<Record<string, string[]>>({});
  held = new HeldFlags();

  /** Bootstrap from a GET /api/plan-gates snapshot + GET /api/plan-gates/inflight,
   *  so a reload mid-review still shows verdicts, the in-flight indicator, AND which
   *  CLI/model is doing each review. */
  bootstrap(map: Record<string, PlanGate>, inflight: InflightRow[]) {
    this.map = map;
    ({
      reviewing: this.reviewing,
      held: this.held.map,
      reviewerEnv: this.reviewerEnv,
    } = inflightState(inflight));
    // Snapshot carries no historical activity → wipe any stale feed; it rebuilds from
    // `session:plangate-activity` within ~1 tick. Covers load() (which calls through here).
    this.activity = {};
  }

  /** Re-fetch the snapshot + in-flight ids from the server (best-effort). */
  async load() {
    let map: Record<string, PlanGate> = {};
    let inflight: InflightRow[] = [];
    try {
      map = await getPlanGates();
    } catch {
      /* best-effort; live events still populate it */
    }
    try {
      inflight = await getPlanGatesInflight();
    } catch {
      /* best-effort; `session:plangate-reviewing` events still populate it */
    }
    this.bootstrap(map, inflight);
  }

  isHeld(id: string): boolean {
    return this.held.has(id) && this.isReviewing(id); // see ReviewsStore.isHeld
  }

  apply(id: string, gate: PlanGate) {
    this.map = setKey(this.map, id, gate);
    // a landing verdict means the review is no longer in flight
    this.applyReviewing(id, false);
  }

  applyReviewing(id: string, on: boolean, env?: ReviewerEnv) {
    // Env cache write runs BEFORE the transition guard below: a redundant `true` (bootstrap-then-WS
    // interleave on reload, or a re-emitted signal) doesn't transition `reviewing`, but must still
    // refresh the identity. On end (`false`) drop it so a stale env can't linger past the run.
    if (on) {
      if (env) this.reviewerEnv = setKey(this.reviewerEnv, id, env);
    } else if (id in this.reviewerEnv) {
      const copy = { ...this.reviewerEnv };
      delete copy[id];
      this.reviewerEnv = copy;
    }
    if (!!this.reviewing[id] === on) return;
    // Reset the feed on both ends of a transition (start = fresh empty run, end = stale tail).
    this.clearActivity(id);
    if (on) this.reviewing = setKey(this.reviewing, id, true);
    else {
      this.reviewing = dropKey(this.reviewing, id);
    }
  }

  /** The in-flight reviewer's env (CLI + model + effort) for a session, or null when none is
   *  known (no review running, or a run whose env hasn't arrived yet). */
  reviewerEnvFor(id: string): ReviewerEnv | null {
    return this.reviewerEnv[id] ?? null;
  }

  /** Append the in-flight plan reviewer's latest tool-use summary to its bounded rolling feed
   *  (last MAX_ACTIVITY_LINES), deduping against the last line. Mirrors ReviewsStore.setActivity. */
  setActivity(id: string, summary: string) {
    // Reject a non-session-id key at the boundary so no junk entry is created for it. This is NOT
    // what makes the subsequent read safe — a letter-only inherited name (`constructor`, `toString`)
    // passes SAFE_ID yet reads as a non-array; pushActivity is hardened against that. Write-safety
    // is setKey's job. Together: unreachable-hostile-id in, no crash and no pollution out.
    if (!SAFE_ID.test(id)) return;
    const next = pushActivity(this.activity[id], summary);
    if (next === this.activity[id]) return; // unchanged reference → no churn
    this.activity = setKey(this.activity, id, next);
  }

  private clearActivity(id: string) {
    if (!(id in this.activity)) return;
    const copy = { ...this.activity };
    delete copy[id];
    this.activity = copy;
  }

  /** The full rolling feed (oldest→newest) for the banner preview; [] when absent. */
  activityFeed(id: string): string[] {
    return this.activity[id] ?? [];
  }

  isReviewing(id: string): boolean {
    return !!this.reviewing[id];
  }

  drop(id: string) {
    this.applyReviewing(id, false);
    if (!(id in this.map)) return;
    const copy = { ...this.map };
    delete copy[id];
    this.map = copy;
  }
}
export const planGates = new PlanGateStore();

/** #1944: client cache of spawn CLAMP/REFUSAL notices, keyed by session id then kind.
 *
 *  Deliberately a store of its own rather than a field on PlanGateStore/ReviewsStore: a notice is
 *  NOT a verdict. Folding it into either would invite exactly the confusion the server-side sidecar
 *  exists to avoid — a clamped or refused spawn must never look like a gating row. */
export class SpawnNoticeStore {
  map = $state<Record<string, SpawnNotice[]>>({});

  bootstrap(map: Record<string, SpawnNotice[]>) {
    this.map = map;
  }

  async load() {
    try {
      this.bootstrap(await getSpawnNotices());
    } catch {
      /* best-effort; `session:spawn-notices` events still populate it */
    }
  }

  /** Replace one session's notices wholesale — the WS event always carries the full list, so an
   *  empty array is a genuine "all clear" and must delete the key rather than merge. */
  apply(id: string, notices: SpawnNotice[]) {
    if (!notices.length) {
      if (!(id in this.map)) return;
      const copy = { ...this.map };
      delete copy[id];
      this.map = copy;
      return;
    }
    this.map = setKey(this.map, id, notices);
  }

  for(id: string, kind: SpawnNoticeKind): SpawnNotice | null {
    return this.map[id]?.find((n) => n.kind === kind) ?? null;
  }

  drop(id: string) {
    if (!(id in this.map)) return;
    const copy = { ...this.map };
    delete copy[id];
    this.map = copy;
  }
}
export const spawnNotices = new SpawnNoticeStore();

/** Undismissed agent problem reports per session (`report_problem` MCP tool). Like the spawn
 *  notices, the WS event always carries the FULL list, so an empty array clears the session. */
export class AgentReportStore {
  map = $state<Record<string, AgentReport[]>>({});

  bootstrap(map: Record<string, AgentReport[]>) {
    this.map = map;
  }

  async load() {
    try {
      this.bootstrap(await getAgentReports());
    } catch {
      /* best-effort; `session:agent-reports` events still populate it */
    }
  }

  apply(id: string, reports: AgentReport[]) {
    if (reports.length) this.map = setKey(this.map, id, reports);
    else this.drop(id);
  }

  for(id: string): AgentReport[] {
    return this.map[id] ?? [];
  }

  drop(id: string) {
    if (id in this.map) this.map = dropKey(this.map, id);
  }
}
export const agentReports = new AgentReportStore();

/** Which per-repo overlay map RepoConfigStore.write() updates optimistically for each patch field.
 *  A field without one (the preview script) is PUT + ingest only. */
const OVERLAY_MAPS = {
  criticEnabled: "enabled",
  criticAllPrs: "allPrs",
  criticSmellLensEnabled: "smellLens",
  claudeReviewSkipsCritic: "claudeReviewSkipsCritic",
  autoAddressEnabled: "autoAddress",
  autopilotEnabled: "autopilot",
  autoDrainEnabled: "autoDrain",
  autoMergeEnabled: "autoMerge",
  buildQueueEnabled: "buildQueue",
  manualStepsIssueEnabled: "manualStepsIssue",
  preWarmEpicLandingCi: "preWarmEpicLandingCi",
  epicClaimAutoRelease: "epicClaimAutoRelease",
  claudeShipStewardDefer: "claudeShipStewardDefer",
  mergeWithoutCi: "mergeWithoutCi",
  epicStacksEnabled: "epicStacks",
  labelDrainAlongsideEpics: "labelDrainAlongsideEpics",
  sharedBrowserEnabled: "sharedBrowser",
  browserAllowedHosts: "browserAllowedHosts",
  egressExtraHosts: "egressExtraHosts",
  sharedRepos: "sharedRepos",
  egressIncludeStandard: "egressIncludeStandard",
  claudeAiConnectorsEnabled: "claudeAiConnectors",
  androidSdkEnabled: "androidSdk",
  pluginAllowlist: "pluginAllowlist",
  skillAllowlist: "skillAllowlist",
  hidden: "hidden",
  pinned: "pinned",
  planGateEnabled: "planGate",
  draftMode: "draftMode",
  signoffAuthority: "signoffAuthority",
  repoMode: "repoMode",
  sandboxProfile: "sandboxProfile",
  agentProvider: "agentProvider",
  defaultModel: "defaultModel",
  defaultEffort: "defaultEffort",
  defaultExecutionEffort: "defaultExecutionEffort",
  previewOpenMode: "previewOpenMode",
  defaultTaskInstanceId: "defaultTaskInstanceId",
  checkCommand: "checkCommand",
  protectedPathsEnabled: "protectedPathsEnabled",
  protectedPaths: "protectedPaths",
  maxAuto: "maxAuto",
  autoLabel: "autoLabel",
  priorityLabels: "priorityLabels",
  reviewFeedbackMode: "reviewFeedbackMode",
  reviewFeedbackBots: "reviewFeedbackBots",
  reviewFeedbackResolve: "reviewFeedbackResolve",
  postgresMode: "postgresMode",
  postgresBypassRls: "postgresBypassRls",
  usageCeilingPct: "usageCeiling",
  automationConfirmed: "confirmed",
} as const satisfies Partial<Record<keyof RepoConfigPatch, keyof RepoConfigStore>>;
type OverlayMap = (typeof OVERLAY_MAPS)[keyof typeof OVERLAY_MAPS];

/** Per-repo critic + auto-address + autopilot + drain + automerge + build-queue +
 *  plan-gate + draft-mode (+ sign-off authority) config, cached lazily by repoPath. */
export class RepoConfigStore {
  responses = $state<Record<string, RepoConfigResponse>>({});
  pendingRules = $state<Record<string, PendingRepoConfig | null>>({});
  enabled = $state<Record<string, boolean>>({}); // critic on/off (default on)
  allPrs = $state<Record<string, boolean>>({}); // standalone repo-wide PR critic on/off (default off)
  smellLens = $state<Record<string, boolean>>({}); // Fowler code-smell lens on the session critic (default off, #1824)
  claudeReviewSkipsCritic = $state<Record<string, boolean>>({}); // Claude Code Review stands in for the critic (default off, #4147)
  autoAddress = $state<Record<string, boolean>>({}); // auto-address loop on/off (default off)
  autopilot = $state<Record<string, boolean>>({}); // autopilot mode (default off)
  autoDrain = $state<Record<string, boolean>>({}); // auto-drain queue (default off)
  autoMerge = $state<Record<string, boolean>>({}); // full-auto merge (default off)
  buildQueue = $state<Record<string, boolean>>({}); // agent-authored build queue (default off)
  manualStepsIssue = $state<Record<string, boolean>>({}); // GitHub tracking issue on merge (default off, #1061)
  preWarmEpicLandingCi = $state<Record<string, boolean>>({}); // pre-warm epic landing CI via early draft PR (default off, #1664)
  epicClaimAutoRelease = $state<Record<string, boolean>>({}); // drain releases an orphaned epic-child claim after 30 min (default off, #4025)
  claudeShipStewardDefer = $state<Record<string, boolean>>({}); // no rebase/CI-fix steer while PR Steward watches (default off, #4146)
  mergeWithoutCi = $state<Record<string, boolean>>({}); // autonomous merges in a no-CI repo (default off, #3104)
  noPrCi = $state<Record<string, boolean>>({}); // derived: no workflow runs on PRs (read-only, #3221)
  epicStacks = $state<Record<string, boolean>>({}); // stack epic children on their predecessor's PR branch (default off, #2069)
  labelDrainAlongsideEpics = $state<Record<string, boolean>>({}); // standalone labeled issues beside an epic (default off, #4103)
  sharedBrowser = $state<Record<string, boolean>>({}); // per-repo Shared Browser (default off; agents can read its logins)
  browserAllowedHosts = $state<Record<string, string[]>>({}); // autonomous Browser Attach origin allowlist
  sharedRepos = $state<Record<string, string[]>>({}); // other GitHub repos its sandboxed sessions may read
  egressExtraHosts = $state<Record<string, string[]>>({}); // extra hosts on the Autonomous egress allowlist (#3446)
  egressIncludeStandard = $state<Record<string, EgressIncludeStandard>>({}); // standard hosts on/off (default "inherit")
  egressStandard = $state<Record<string, { defaultOn: boolean; hosts: string[] }>>({}); // global standard hosts + default (server-derived)
  androidSdk = $state<Record<string, boolean>>({}); // Android SDK in this repo's sandboxed sessions (default off)
  claudeAiConnectors = $state<Record<string, boolean>>({}); // claude.ai account connectors for this repo's Claude sessions (default off)
  pluginAllowlist = $state<Record<string, string[] | null>>({}); // plugins this repo's spawns keep (null = no list, #3780)
  skillAllowlist = $state<Record<string, string[] | null>>({}); // personal skills this repo's spawns keep (null = all, #3780)
  hidden = $state<Record<string, boolean>>({}); // hidden from the Backlog repos panel (optimistic overlay over payload; default off)
  pinned = $state<Record<string, boolean>>({}); // pinned to the top of the Backlog repos panel (optimistic overlay over payload; default off)
  planGate = $state<Record<string, boolean>>({}); // pre-execution plan gate (default off)
  draftMode = $state<Record<string, boolean>>({}); // open PRs as drafts (default off; mutually exclusive with autoMerge)
  signoffAuthority = $state<Record<string, "human" | "critic" | "either">>({}); // who may promote draft PRs (default "human")
  repoMode = $state<Record<string, "forge" | "lightweight">>({}); // forge vs lightweight local mode (default "forge")
  sandboxProfile = $state<Record<string, RepoSandboxSetting>>({}); // per-repo sandbox confinement (default "inherit")
  sandboxDefault = $state<Record<string, SandboxProfile>>({}); // global default "inherit" resolves to (server-derived)
  agentProvider = $state<Record<string, RepoAgentProviderSetting>>({}); // per-repo coding CLI (default "inherit", #3441)
  defaultModel = $state<Record<string, string>>({}); // per-repo default-model override (default "inherit")
  defaultEffort = $state<Record<string, string>>({}); // per-repo default-effort override (default "inherit")
  defaultExecutionEffort = $state<Record<string, string>>({}); // per-repo plan-gated execution effort (default "inherit")
  defaultTaskInstanceId = $state<Record<string, string | null>>({});
  checkCommand = $state<Record<string, string | null>>({}); // stop-gate check (#4583; null = scripts/check.sh)
  protectedPathsEnabled = $state<Record<string, boolean>>({}); // protected-path merge hold (default on, #4587)
  protectedPaths = $state<Record<string, string[] | null>>({}); // protected-path globs (null = default list)
  protectedPathsDefault = $state<Record<string, string[]>>({}); // derived: the default list (read-only)
  previewOpenMode = $state<Record<string, RepoConfig["previewOpenMode"]>>({}); // Preview chip action (default ask)
  maxAuto = $state<Record<string, number>>({}); // max concurrent auto sessions (default 1)
  autoLabel = $state<Record<string, string>>({}); // label used to pick drain issues (default "shepherd:auto")
  priorityLabels = $state<Record<string, string[]>>({}); // labels drained first, besides shepherd:priority (#3446)
  reviewFeedbackMode = $state<Record<string, ReviewFeedbackMode>>({}); // PR review feedback → agent (default "autopilot", #4126)
  reviewFeedbackBots = $state<Record<string, string[]>>({}); // review bots whose feedback counts (default preset, #4126)
  postgresMode = $state<Record<string, PostgresMode>>({}); // on-demand Postgres per repo (default off, #4232)
  postgresBypassRls = $state<Record<string, boolean>>({}); // BYPASSRLS for the repo's session roles (default off)
  reviewFeedbackResolve = $state<Record<string, boolean>>({}); // reply + resolve addressed inline threads (default off, #4139)
  usageCeiling = $state<Record<string, number>>({}); // usage % ceiling before pausing drain (default 80)
  confirmed = $state<Record<string, boolean>>({}); // automation reviewed+confirmed for this repo (issue #1025)
  rowExists = $state<Record<string, boolean>>({}); // a repo_config row exists server-side
  // repoPaths whose ensure() fetch has resolved (success OR failure). Distinct from
  // "has a value": a failed fetch leaves the per-field maps unset yet must count as
  // settled so the UI stops showing a loading state and falls back to defaults.
  settled = $state<Record<string, boolean>>({});
  // repoPaths whose config has been successfully loaded from an authoritative
  // server response. Unlike settled, failed fetches never mark loaded.
  loaded = $state<Record<string, boolean>>({});
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Promise deduplication is internal bookkeeping, never rendered.
  private ensureInflight = new Map<string, Promise<boolean>>();

  /** Seed a scoped settings store from the authoritative maps, including optimistic local edits. */
  copyStateFrom(source: RepoConfigStore) {
    for (const map of Object.values(OVERLAY_MAPS)) this[map] = source[map] as never;
    this.noPrCi = source.noPrCi;
    this.protectedPathsDefault = source.protectedPathsDefault;
    this.sandboxDefault = source.sandboxDefault;
    this.pendingRules = source.pendingRules;
    this.rowExists = source.rowExists;
    this.loaded = source.loaded;
    this.settled = source.settled;
  }

  /** Spread a fetched RepoConfigResponse into every per-field $state map for `repoPath`. */
  ingest(repoPath: string, c: RepoConfigResponse) {
    this.responses = { ...this.responses, [repoPath]: c };
    this.pendingRules = { ...this.pendingRules, [repoPath]: c.pendingRepoConfig ?? null };
    this.enabled = { ...this.enabled, [repoPath]: c.criticEnabled };
    this.allPrs = { ...this.allPrs, [repoPath]: c.criticAllPrs };
    this.smellLens = { ...this.smellLens, [repoPath]: c.criticSmellLensEnabled };
    this.claudeReviewSkipsCritic = {
      ...this.claudeReviewSkipsCritic,
      [repoPath]: c.claudeReviewSkipsCritic ?? false,
    };
    this.autoAddress = { ...this.autoAddress, [repoPath]: c.autoAddressEnabled };
    this.autopilot = { ...this.autopilot, [repoPath]: c.autopilotEnabled };
    this.autoDrain = { ...this.autoDrain, [repoPath]: c.autoDrainEnabled };
    this.autoMerge = { ...this.autoMerge, [repoPath]: c.autoMergeEnabled };
    this.buildQueue = { ...this.buildQueue, [repoPath]: c.buildQueueEnabled };
    this.manualStepsIssue = { ...this.manualStepsIssue, [repoPath]: c.manualStepsIssueEnabled };
    this.preWarmEpicLandingCi = {
      ...this.preWarmEpicLandingCi,
      [repoPath]: c.preWarmEpicLandingCi,
    };
    this.epicClaimAutoRelease = {
      ...this.epicClaimAutoRelease,
      [repoPath]: c.epicClaimAutoRelease,
    };
    this.claudeShipStewardDefer = {
      ...this.claudeShipStewardDefer,
      [repoPath]: c.claudeShipStewardDefer,
    };
    this.mergeWithoutCi = { ...this.mergeWithoutCi, [repoPath]: c.mergeWithoutCi };
    this.noPrCi = { ...this.noPrCi, [repoPath]: c.noPrCi ?? false };
    this.epicStacks = { ...this.epicStacks, [repoPath]: c.epicStacksEnabled };
    this.labelDrainAlongsideEpics = {
      ...this.labelDrainAlongsideEpics,
      [repoPath]: c.labelDrainAlongsideEpics ?? false,
    };
    this.sharedBrowser = { ...this.sharedBrowser, [repoPath]: c.sharedBrowserEnabled };
    this.browserAllowedHosts = {
      ...this.browserAllowedHosts,
      [repoPath]: c.browserAllowedHosts ?? [],
    };
    this.egressExtraHosts = { ...this.egressExtraHosts, [repoPath]: c.egressExtraHosts ?? [] };
    this.ingestSharedRepos(repoPath, c.sharedRepos);
    this.egressIncludeStandard = {
      ...this.egressIncludeStandard,
      [repoPath]: c.egressIncludeStandard ?? "inherit",
    };
    this.ingestAndroidSdk(repoPath, c);
    this.claudeAiConnectors = {
      ...this.claudeAiConnectors,
      [repoPath]: c.claudeAiConnectorsEnabled,
    };
    this.pluginAllowlist = { ...this.pluginAllowlist, [repoPath]: c.pluginAllowlist ?? null };
    this.skillAllowlist = { ...this.skillAllowlist, [repoPath]: c.skillAllowlist ?? null };
    this.hidden = { ...this.hidden, [repoPath]: c.hidden };
    this.pinned = { ...this.pinned, [repoPath]: c.pinned };
    this.planGate = { ...this.planGate, [repoPath]: c.planGateEnabled };
    this.draftMode = { ...this.draftMode, [repoPath]: c.draftMode };
    this.signoffAuthority = { ...this.signoffAuthority, [repoPath]: c.signoffAuthority };
    this.repoMode = { ...this.repoMode, [repoPath]: c.repoMode };
    this.sandboxProfile = { ...this.sandboxProfile, [repoPath]: c.sandboxProfile };
    this.agentProvider = { ...this.agentProvider, [repoPath]: c.agentProvider ?? "inherit" };
    this.defaultModel = { ...this.defaultModel, [repoPath]: c.defaultModel };
    this.defaultEffort = { ...this.defaultEffort, [repoPath]: c.defaultEffort };
    this.previewOpenMode = { ...this.previewOpenMode, [repoPath]: c.previewOpenMode };
    this.maxAuto = { ...this.maxAuto, [repoPath]: c.maxAuto };
    this.autoLabel = { ...this.autoLabel, [repoPath]: c.autoLabel };
    this.priorityLabels = { ...this.priorityLabels, [repoPath]: c.priorityLabels ?? [] };
    this.reviewFeedbackMode = {
      ...this.reviewFeedbackMode,
      [repoPath]: c.reviewFeedbackMode ?? "autopilot",
    };
    this.reviewFeedbackBots = {
      ...this.reviewFeedbackBots,
      [repoPath]: c.reviewFeedbackBots ?? [...REVIEW_FEEDBACK_PRESET_BOTS],
    };
    this.reviewFeedbackResolve = {
      ...this.reviewFeedbackResolve,
      [repoPath]: c.reviewFeedbackResolve ?? false,
    };
    this.ingestPostgres(repoPath, c);
    this.usageCeiling = { ...this.usageCeiling, [repoPath]: c.usageCeilingPct };
    this.ingestOptional(repoPath, c);
    this.markSettled(repoPath);
    if (!this.loaded[repoPath]) this.loaded = { ...this.loaded, [repoPath]: true };
  }

  /** An older server sends no `sharedRepos`. */
  private ingestSharedRepos(repoPath: string, list: string[] = []) {
    this.sharedRepos = { ...this.sharedRepos, [repoPath]: list };
  }

  /** An older server's absent `androidSdkEnabled` reads as off. */
  private ingestAndroidSdk(repoPath: string, c: RepoConfigResponse) {
    this.androidSdk = { ...this.androidSdk, [repoPath]: c.androidSdkEnabled ?? false };
  }

  /** #4232: an older server's absent `postgresMode` / `postgresBypassRls` reads as off. */
  private ingestPostgres(repoPath: string, c: RepoConfigResponse) {
    this.postgresMode = { ...this.postgresMode, [repoPath]: c.postgresMode ?? "off" };
    this.postgresBypassRls = {
      ...this.postgresBypassRls,
      [repoPath]: c.postgresBypassRls ?? false,
    };
  }

  /** The response fields a write may omit: absent leaves the stored value as-is. */

  private ingestOptional(repoPath: string, c: RepoConfigResponse) {
    if (c.egressStandardDefault !== undefined)
      this.egressStandard = {
        ...this.egressStandard,
        [repoPath]: { defaultOn: c.egressStandardDefault, hosts: c.egressStandardHosts ?? [] },
      };
    if (c.sandboxDefaultProfile !== undefined)
      this.sandboxDefault = { ...this.sandboxDefault, [repoPath]: c.sandboxDefaultProfile };
    if (c.checkCommand !== undefined)
      this.checkCommand = { ...this.checkCommand, [repoPath]: c.checkCommand };
    if (c.protectedPathsEnabled !== undefined)
      this.protectedPathsEnabled = {
        ...this.protectedPathsEnabled,
        [repoPath]: c.protectedPathsEnabled,
      };
    if (c.protectedPaths !== undefined)
      this.protectedPaths = { ...this.protectedPaths, [repoPath]: c.protectedPaths };
    if (c.protectedPathsDefault !== undefined)
      this.protectedPathsDefault = {
        ...this.protectedPathsDefault,
        [repoPath]: c.protectedPathsDefault,
      };
    if (c.defaultTaskInstanceId !== undefined)
      this.defaultTaskInstanceId = {
        ...this.defaultTaskInstanceId,
        [repoPath]: c.defaultTaskInstanceId,
      };
    if (c.defaultExecutionEffort !== undefined)
      this.defaultExecutionEffort = {
        ...this.defaultExecutionEffort,
        [repoPath]: c.defaultExecutionEffort,
      };
    if (c.automationConfirmed !== undefined)
      this.confirmed = { ...this.confirmed, [repoPath]: c.automationConfirmed };
    if (c.automationRowExists !== undefined)
      this.rowExists = { ...this.rowExists, [repoPath]: c.automationRowExists };
  }

  /** Idempotently mark a repo's config as settled; no-op (no reactive write) if it
   *  already is, so calling it from an effect can't self-trigger an update loop. */
  private markSettled(repoPath: string) {
    if (this.settled[repoPath]) return;
    this.settled = { ...this.settled, [repoPath]: true };
  }

  /** Returns whether the config is actually available (loaded now or already cached).
   *  False means the fetch FAILED and the per-repo maps are unset — callers that act on
   *  confirmed/rowExists (e.g. the first-task seed/confirm gate) must NOT treat that as a
   *  genuine "new repo", or a transient GET failure would mis-seed an existing repo. */
  async ensure(repoPath: string): Promise<boolean> {
    if (this.loaded[repoPath]) {
      this.markSettled(repoPath); // already-loaded ⇒ settled
      return true;
    }
    const existing = this.ensureInflight.get(repoPath);
    if (existing) return existing;
    const pending = this.load(repoPath);
    this.ensureInflight.set(repoPath, pending);
    try {
      return await pending;
    } finally {
      this.ensureInflight.delete(repoPath);
    }
  }

  /** Re-read a repo's config after the server changed it on its own (e.g. an epic auto-fix,
   *  #3454) — no repo-config event reports that. */
  reload(repoPath: string): Promise<boolean> {
    return this.load(repoPath);
  }

  private async load(repoPath: string): Promise<boolean> {
    try {
      this.ingest(repoPath, await getRepoConfig(repoPath));
      return true;
    } catch {
      /* leave unset; UI shows defaults optimistically */
      return false;
    } finally {
      // mark settled on every exit (success AND failure) so a failed fetch never
      // wedges the UI in a loading state — it falls back to defaults instead.
      this.markSettled(repoPath);
    }
  }

  /** Whether ensure() for this repo has resolved (success or failure). False until the
   *  fetch lands; the new-task composer reads this to avoid showing the plan-gate box
   *  as "off" while its repo default is still loading. */
  isConfigSettled(repoPath: string): boolean {
    return this.settled[repoPath] ?? false;
  }

  isConfigLoaded(repoPath: string): boolean {
    return this.loaded[repoPath] ?? false;
  }

  /** Apply an optimistic or editor-only patch; the caller owns persistence and rollback. */
  overlay(repoPath: string, patch: RepoConfigPatch) {
    const maps = this as unknown as Record<OverlayMap, Record<string, unknown>>;
    const prev: [OverlayMap, unknown][] = [];
    for (const [key, value] of Object.entries(patch)) {
      const map = OVERLAY_MAPS[key as keyof typeof OVERLAY_MAPS];
      if (!map) continue;
      prev.push([map, maps[map][repoPath]]);
      maps[map] = { ...maps[map], [repoPath]: value }; // optimistic
    }
    return prev;
  }

  /** Ownership events update metadata without resetting optimistic machine values. */
  setLeitrechnerStatus(repoPath: string, status: RepoLeitrechnerStatus) {
    const view = this.responses[repoPath];
    if (view)
      this.responses = { ...this.responses, [repoPath]: { ...view, leitrechnerStatus: status } };
  }

  /** A rule commit never replaces newer or still-pending machine values. */
  adoptRules(repoPath: string, saved: RepoConfigResponse) {
    const merged = mergeRepoRuleView(this.responses[repoPath] ?? saved, saved);
    this.responses = { ...this.responses, [repoPath]: merged };
    this.overlay(repoPath, Object.fromEntries(RULE_FIELDS.map((key) => [key, saved[key]])));
    return merged;
  }

  /** THE write path for repo config (#3443): every toggle and setter below, the repo-settings
   *  window, the Backlog tab and the first-task confirm all land here. Optimistically overlays each
   *  patched field, PUTs the patch, then reconciles from the server's answer — or, when the PUT
   *  fails, puts back exactly the fields it overlaid. `rethrow` surfaces the failure to callers that
   *  must not proceed on it (the hands-off apply, the first-task confirm); everyone else gets null.
   *  `optimistic: false` skips the overlay, for a caller that shows its pending value itself. */
  async write(
    repoPath: string,
    patch: RepoConfigPatch,
    opts: { rethrow?: boolean; machineOnly?: boolean; optimistic?: boolean } = {},
  ): Promise<RepoConfigResponse | null> {
    const maps = this as unknown as Record<OverlayMap, Record<string, unknown>>;
    const startingCommit = this.responses[repoPath]?.repoConfigCommit;
    const prev = opts.optimistic === false ? [] : this.overlay(repoPath, patch);
    try {
      const res = await putRepoConfig(repoPath, patch);
      const current = this.responses[repoPath];
      const reconciled =
        opts.machineOnly &&
        patch.repoMode === undefined &&
        current?.repoConfigCommit &&
        current.repoConfigCommit !== startingCommit
          ? mergeRepoRuleView(res, current)
          : res;
      this.ingest(repoPath, reconciled);
      return reconciled;
    } catch (e) {
      for (const [map, value] of prev.reverse()) maps[map] = { ...maps[map], [repoPath]: value };
      if (opts.rethrow) throw e;
      return null;
    }
  }

  /** Flip the Critic. Turning it off while Draft mode waits on a Critic sign-off ("critic" /
   *  "either") also sets the sign-off to "human" in the same patch (#3444) — the server refuses
   *  that pair, and the draft could never be promoted. Resolves true when that fallback landed. */
  async toggle(repoPath: string): Promise<boolean> {
    const next = !this.isEnabled(repoPath);
    const fallback =
      !next && this.isDraftModeEnabled(repoPath) && this.signoffAuthorityFor(repoPath) !== "human";
    const res = await this.write(
      repoPath,
      fallback ? { criticEnabled: false, signoffAuthority: "human" } : { criticEnabled: next },
    );
    return fallback && res !== null;
  }

  async toggleAllPrs(repoPath: string) {
    await this.write(repoPath, { criticAllPrs: !this.isAllPrsEnabled(repoPath) });
  }

  async toggleSmellLens(repoPath: string) {
    await this.write(repoPath, { criticSmellLensEnabled: !this.smellLensOn(repoPath) });
  }

  async toggleClaudeReviewSkipsCritic(repoPath: string) {
    await this.write(repoPath, {
      claudeReviewSkipsCritic: !this.claudeReviewSkipsCriticOn(repoPath),
    });
  }

  async toggleAutoAddress(repoPath: string) {
    await this.write(repoPath, { autoAddressEnabled: !this.isAutoAddressEnabled(repoPath) });
  }

  /** Effective hidden state for a repo: the optimistic overlay if this client has
   *  toggled it, else the server-provided baseline (`fallback`, from the backlog payload). */
  isHidden(repoPath: string, fallback: boolean): boolean {
    return this.hidden[repoPath] ?? fallback;
  }

  /** Hide/unhide a repo from the Backlog panel. `current` is the effective state being
   *  flipped (overlay or payload baseline). Optimistic, reverts on a failed PUT. */
  async toggleHidden(repoPath: string, current: boolean) {
    await this.write(repoPath, { hidden: !current });
  }

  /** Effective pinned state for a repo: the optimistic overlay if this client has
   *  toggled it, else the server-provided baseline (`fallback`, from the backlog payload). */
  isPinned(repoPath: string, fallback: boolean): boolean {
    return this.pinned[repoPath] ?? fallback;
  }

  /** Pin/unpin a repo to the top of the Backlog panel. `current` is the effective state
   *  being flipped (overlay or payload baseline). Optimistic, reverts on a failed PUT. */
  async togglePinned(repoPath: string, current: boolean) {
    await this.write(repoPath, { pinned: !current });
  }

  async toggleAutopilot(repoPath: string) {
    await this.write(repoPath, { autopilotEnabled: !this.isAutopilotEnabled(repoPath) });
  }

  async toggleAutoDrain(repoPath: string) {
    await this.write(repoPath, { autoDrainEnabled: !this.isAutoDrainEnabled(repoPath) });
  }

  /** Pick how finished PRs land (#3444): draftMode and autoMergeEnabled in one patch, so the two
   *  are never on together. Draft with the Critic off also sets a Critic sign-off to "human" —
   *  the server refuses that pair otherwise. So does Draft with a Critic-only sign-off while
   *  Claude Code Review replaces the Critic (#4147). */
  async setMergeMode(repoPath: string, mode: MergeMode) {
    const patch: RepoConfigPatch = mergeModePatch(mode);
    if (mode === "draft" && this.draftSignoffWedged(repoPath)) patch.signoffAuthority = "human";
    await this.write(repoPath, patch);
  }

  /** The stored sign-off could never promote a draft: a Critic sign-off with the Critic off, or a
   *  Critic-only one while Claude Code Review replaces the Critic (#4147). */
  private draftSignoffWedged(repoPath: string): boolean {
    const authority = this.signoffAuthorityFor(repoPath);
    if (authority === "human") return false;
    if (!this.isEnabled(repoPath)) return true;
    return authority === "critic" && this.claudeReviewSkipsCriticOn(repoPath);
  }

  /** Set an autonomy level (#3445): exactly its five values — Critic, Auto-Address, Autopilot,
   *  Auto-Drain and the merge mode — in one patch; every other setting stays. Not optimistic: on a
   *  protected default branch the level only takes effect once its rules PR merges, so the caller
   *  shows the pick. Resolves null when the save failed. */
  setAutonomyLevel(repoPath: string, level: AutonomyLevel): Promise<RepoConfigResponse | null> {
    return this.write(repoPath, autonomyPatch(level), { optimistic: false });
  }

  /** Apply the recommended "hands-off epic" repo defaults in one atomic PUT: Autopilot on,
   *  Full-auto merge on (forces Draft off), Critic on, Auto-Address on. Deliberately does NOT
   *  touch planGateEnabled — Plan gate is recommended ON (the seeded default) and is hands-off-safe
   *  (see components/epic-handsoff.ts). Optimistic; on a failed PUT it reverts every field AND
   *  rethrows (unlike the fire-and-forget toggles) so the caller can surface the failure and NOT
   *  latch the intro as done — mirrors confirmAutomation(). */
  async applyHandsOffDefaults(repoPath: string) {
    await this.write(repoPath, handsOffPatch(), { rethrow: true });
  }

  async setSignoffAuthority(repoPath: string, value: "human" | "critic" | "either") {
    await this.write(repoPath, { signoffAuthority: value });
  }

  async setRepoMode(repoPath: string, mode: "forge" | "lightweight") {
    await this.write(repoPath, { repoMode: mode });
  }

  async setSandboxProfile(repoPath: string, profile: RepoSandboxSetting) {
    await this.write(repoPath, { sandboxProfile: profile });
  }

  /** Pick the repo's coding CLI (#3441). The response may also reset a default model / effort the
   *  new CLI cannot run to "inherit" — ingest() takes those from it. */
  async setAgentProvider(repoPath: string, value: RepoAgentProviderSetting) {
    await this.write(repoPath, { agentProvider: value });
  }

  async setDefaultModel(repoPath: string, value: string) {
    await this.write(repoPath, { defaultModel: value });
  }

  async setDefaultEffort(repoPath: string, value: string) {
    await this.write(repoPath, { defaultEffort: value });
  }

  async setDefaultExecutionEffort(repoPath: string, value: string) {
    await this.write(repoPath, { defaultExecutionEffort: value });
  }

  async setPreviewOpenMode(repoPath: string, value: RepoConfig["previewOpenMode"]) {
    await this.write(repoPath, { previewOpenMode: value });
  }

  async toggleBuildQueue(repoPath: string) {
    await this.write(repoPath, { buildQueueEnabled: !this.isBuildQueueEnabled(repoPath) });
  }

  async toggleManualStepsIssue(repoPath: string) {
    await this.write(repoPath, { manualStepsIssueEnabled: !this.manualStepsIssueOn(repoPath) });
  }

  async toggleClaudeShipStewardDefer(repoPath: string) {
    await this.write(repoPath, {
      claudeShipStewardDefer: !this.claudeShipStewardDeferOn(repoPath),
    });
  }

  async togglePreWarmEpicLandingCi(repoPath: string) {
    await this.write(repoPath, { preWarmEpicLandingCi: !this.preWarmEpicLandingCiOn(repoPath) });
  }

  async toggleEpicClaimAutoRelease(repoPath: string) {
    await this.write(repoPath, { epicClaimAutoRelease: !this.epicClaimAutoReleaseOn(repoPath) });
  }

  async toggleMergeWithoutCi(repoPath: string) {
    await this.write(repoPath, { mergeWithoutCi: !this.mergeWithoutCiOn(repoPath) });
  }

  async toggleEpicStacks(repoPath: string) {
    await this.write(repoPath, { epicStacksEnabled: !this.epicStacksOn(repoPath) });
  }

  async toggleLabelDrainAlongsideEpics(repoPath: string) {
    await this.write(repoPath, {
      labelDrainAlongsideEpics: !this.labelDrainAlongsideEpicsOn(repoPath),
    });
  }

  /** On/off switch: off → on-request; on-request or auto → off (#4238). */
  async togglePostgres(repoPath: string) {
    await this.write(repoPath, { postgresMode: this.postgresOn(repoPath) ? "off" : "on-request" });
  }

  /** "Database at every spawn" (#4238): on-request ↔ auto; optimistic, reverted on failure. */
  async setPostgresAuto(repoPath: string, on: boolean) {
    await this.write(repoPath, { postgresMode: on ? "auto" : "on-request" });
  }

  /** "RLS bypass": BYPASSRLS for the repo's session roles; optimistic, reverted on failure. */
  async setPostgresBypassRls(repoPath: string, on: boolean) {
    await this.write(repoPath, { postgresBypassRls: on });
  }

  async toggleAndroidSdk(repoPath: string) {
    await this.write(repoPath, { androidSdkEnabled: !this.androidSdkOn(repoPath) });
  }

  async toggleSharedBrowser(repoPath: string) {
    await this.write(repoPath, { sharedBrowserEnabled: !this.sharedBrowserOn(repoPath) });
  }

  /** Flip the repo's claude.ai-connector switch. Resolves to the server's restart counts when the
   *  flip landed (the caller's toast), or null when it was reverted. */
  async toggleClaudeAiConnectors(
    repoPath: string,
  ): Promise<RepoConfigResponse["connectorRestart"] | null> {
    const next = !this.claudeAiConnectorsOn(repoPath);
    const res = await this.write(repoPath, { claudeAiConnectorsEnabled: next });
    return res ? res.connectorRestart : null;
  }

  async setBrowserAllowedHosts(repoPath: string, hosts: string[]) {
    await this.write(repoPath, { browserAllowedHosts: hosts });
  }

  /** Resolves false when the write failed (and was reverted). */
  async setEgressExtraHosts(repoPath: string, hosts: string[]): Promise<boolean> {
    return (await this.write(repoPath, { egressExtraHosts: hosts })) !== null;
  }

  /** Set the repo's shared repositories. Throws when the server refuses the list (reverted), so the
   *  settings can show which repo the GitHub App can't reach. */
  async setSharedRepos(repoPath: string, list: string[]): Promise<void> {
    await this.write(repoPath, { sharedRepos: list }, { rethrow: true });
  }

  async setEgressIncludeStandard(repoPath: string, value: EgressIncludeStandard) {
    await this.write(repoPath, { egressIncludeStandard: value });
  }

  /** Set (or clear with `null`) the repo's plugin allowlist (#3780); optimistic, reverted on failure. */
  async setPluginAllowlist(repoPath: string, list: string[] | null) {
    await this.write(repoPath, { pluginAllowlist: list });
  }

  /** Set (or clear with `null`) the repo's personal-skill allowlist (#3780). */
  async setSkillAllowlist(repoPath: string, list: string[] | null) {
    await this.write(repoPath, { skillAllowlist: list });
  }

  async togglePlanGate(repoPath: string) {
    await this.write(repoPath, { planGateEnabled: !this.isPlanGateEnabled(repoPath) });
  }

  async setMaxAuto(repoPath: string, n: number) {
    await this.write(repoPath, { maxAuto: n });
  }

  /** Stop gate (#4583): empty clears it (the gate falls back to scripts/check.sh). */
  async setCheckCommand(repoPath: string, command: string) {
    const trimmed = command.trim();
    await this.write(repoPath, { checkCommand: trimmed ? trimmed : null });
  }

  checkCommandFor(repoPath: string): string {
    return this.checkCommand[repoPath] ?? "";
  }

  /** #4587: the protected-path hold is on unless the repo turned it off. */
  protectedPathsOn(repoPath: string): boolean {
    return this.protectedPathsEnabled[repoPath] ?? true;
  }

  async toggleProtectedPaths(repoPath: string) {
    await this.write(repoPath, { protectedPathsEnabled: !this.protectedPathsOn(repoPath) });
  }

  /** #4587: the list in force — the stored one, else the server's default list. */
  protectedPathsFor(repoPath: string): string[] {
    return this.protectedPaths[repoPath] ?? this.protectedPathsDefault[repoPath] ?? [];
  }

  /** #4587: whether the repo stores its own list (vs the default). */
  protectedPathsCustom(repoPath: string): boolean {
    return (this.protectedPaths[repoPath] ?? null) !== null;
  }

  /** #4587: store a list; null resets to the default. Resolves to the saved config, or null when
   *  the write failed (and was rolled back). */
  setProtectedPaths(repoPath: string, paths: string[] | null) {
    return this.write(repoPath, { protectedPaths: paths });
  }

  async setAutoLabel(repoPath: string, s: string) {
    await this.write(repoPath, { autoLabel: s });
  }

  async setPriorityLabels(repoPath: string, labels: string[]) {
    await this.write(repoPath, { priorityLabels: labels });
  }

  async setReviewFeedbackMode(repoPath: string, mode: ReviewFeedbackMode) {
    await this.write(repoPath, { reviewFeedbackMode: mode });
  }

  async setReviewFeedbackBots(repoPath: string, bots: string[]) {
    await this.write(repoPath, { reviewFeedbackBots: bots });
  }

  async setReviewFeedbackResolve(repoPath: string, on: boolean) {
    await this.write(repoPath, { reviewFeedbackResolve: on });
  }

  async setUsageCeiling(repoPath: string, n: number) {
    await this.write(repoPath, { usageCeilingPct: n });
  }

  isEnabled(repoPath: string): boolean {
    return this.enabled[repoPath] ?? true;
  }

  isAllPrsEnabled(repoPath: string): boolean {
    return this.allPrs[repoPath] ?? false;
  }

  smellLensOn(repoPath: string): boolean {
    return this.smellLens[repoPath] ?? false;
  }

  claudeReviewSkipsCriticOn(repoPath: string): boolean {
    return this.claudeReviewSkipsCritic[repoPath] ?? false;
  }

  isAutoAddressEnabled(repoPath: string): boolean {
    return this.autoAddress[repoPath] ?? false;
  }

  isAutopilotEnabled(repoPath: string): boolean {
    return this.autopilot[repoPath] ?? false;
  }

  isAutoDrainEnabled(repoPath: string): boolean {
    return this.autoDrain[repoPath] ?? false;
  }

  isAutoMergeEnabled(repoPath: string): boolean {
    return this.autoMerge[repoPath] ?? false;
  }

  isBuildQueueEnabled(repoPath: string): boolean {
    return this.buildQueue[repoPath] ?? false;
  }

  manualStepsIssueOn(repoPath: string): boolean {
    return this.manualStepsIssue[repoPath] ?? false;
  }

  claudeShipStewardDeferOn(repoPath: string): boolean {
    return this.claudeShipStewardDefer[repoPath] ?? false;
  }

  preWarmEpicLandingCiOn(repoPath: string): boolean {
    return this.preWarmEpicLandingCi[repoPath] ?? false;
  }

  epicClaimAutoReleaseOn(repoPath: string): boolean {
    return this.epicClaimAutoRelease[repoPath] ?? false;
  }

  mergeWithoutCiOn(repoPath: string): boolean {
    return this.mergeWithoutCi[repoPath] ?? false;
  }

  noPrCiOn(repoPath: string): boolean {
    return this.noPrCi[repoPath] ?? false;
  }

  /** #3305: auto-merge holds this repo's PRs for lack of PR CI. The loaded config wins, so an
   *  opt-in clears the flag at once; until it loads, the repos overview's server-side `payload`. */
  noPrCiHeld(repoPath: string, payload = false): boolean {
    if (!this.loaded[repoPath]) return payload;
    return (
      this.noPrCiOn(repoPath) &&
      !this.mergeWithoutCiOn(repoPath) &&
      this.repoModeFor(repoPath) !== "lightweight"
    );
  }

  epicStacksOn(repoPath: string): boolean {
    return this.epicStacks[repoPath] ?? false;
  }

  labelDrainAlongsideEpicsOn(repoPath: string): boolean {
    return this.labelDrainAlongsideEpics[repoPath] ?? false;
  }

  postgresOn(repoPath: string): boolean {
    return (this.postgresMode[repoPath] ?? "off") !== "off";
  }

  postgresAuto(repoPath: string): boolean {
    return this.postgresMode[repoPath] === "auto";
  }

  postgresBypassRlsOn(repoPath: string): boolean {
    return this.postgresBypassRls[repoPath] ?? false;
  }

  androidSdkOn(repoPath: string): boolean {
    return this.androidSdk[repoPath] ?? false;
  }

  sharedBrowserOn(repoPath: string): boolean {
    return this.sharedBrowser[repoPath] ?? false;
  }
  claudeAiConnectorsOn(repoPath: string): boolean {
    return this.claudeAiConnectors[repoPath] ?? false;
  }
  browserAllowedHostsFor(repoPath: string): string[] {
    return this.browserAllowedHosts[repoPath] ?? [];
  }

  sharedReposFor(repoPath: string): string[] {
    return this.sharedRepos[repoPath] ?? [];
  }

  egressExtraHostsFor(repoPath: string): string[] {
    return this.egressExtraHosts[repoPath] ?? [];
  }

  egressIncludeStandardFor(repoPath: string): EgressIncludeStandard {
    return this.egressIncludeStandard[repoPath] ?? "inherit";
  }

  /** A global standard-hosts change (`settings:egress`) reaches every loaded repo's view. */
  applyEgressStandard(defaultOn: boolean, hosts: string[]) {
    this.egressStandard = Object.fromEntries(
      Object.keys(this.egressStandard).map((repo) => [repo, { defaultOn, hosts }]),
    );
  }

  /** The global standard hosts and what "inherit" resolves to; null until the server said. */
  egressStandardFor(repoPath: string): { defaultOn: boolean; hosts: string[] } | null {
    return this.egressStandard[repoPath] ?? null;
  }
  pluginAllowlistFor(repoPath: string): string[] | null {
    return this.pluginAllowlist[repoPath] ?? null;
  }
  skillAllowlistFor(repoPath: string): string[] | null {
    return this.skillAllowlist[repoPath] ?? null;
  }

  isPlanGateEnabled(repoPath: string): boolean {
    return this.planGate[repoPath] ?? false;
  }

  isDraftModeEnabled(repoPath: string): boolean {
    return this.draftMode[repoPath] ?? false;
  }

  signoffAuthorityFor(repoPath: string): "human" | "critic" | "either" {
    return this.signoffAuthority[repoPath] ?? "human";
  }

  repoModeFor(repoPath: string): "forge" | "lightweight" {
    return this.repoMode[repoPath] ?? "forge";
  }

  sandboxProfileFor(repoPath: string): RepoSandboxSetting {
    return this.sandboxProfile[repoPath] ?? "inherit";
  }

  /** The global default an "inherit" setting resolves to; null until the server reported it. */
  sandboxDefaultFor(repoPath: string): SandboxProfile | null {
    return this.sandboxDefault[repoPath] ?? null;
  }

  /** The profile this repo's spawns actually run under; null while an inherited default is unknown. */
  effectiveSandboxProfileFor(repoPath: string): SandboxProfile | null {
    const setting = this.sandboxProfileFor(repoPath);
    return setting === "inherit" ? this.sandboxDefaultFor(repoPath) : setting;
  }

  /** The repo's coding-CLI SETTING ("inherit" | <provider>, #3441). */
  agentProviderFor(repoPath: string): RepoAgentProviderSetting {
    return this.agentProvider[repoPath] ?? "inherit";
  }

  /** The repo's default-model override SETTING ("inherit" | "auto" | "default" | <model>). */
  defaultModelFor(repoPath: string): string {
    return this.defaultModel[repoPath] ?? "inherit";
  }

  /** The repo's default-effort override SETTING ("inherit" | "default" | <tier>). */
  defaultEffortFor(repoPath: string): string {
    return this.defaultEffort[repoPath] ?? "inherit";
  }

  /** The repo's execution-effort override SETTING ("inherit" | "default" | <tier>). */
  defaultExecutionEffortFor(repoPath: string): string {
    return this.defaultExecutionEffort[repoPath] ?? "inherit";
  }

  previewOpenModeFor(repoPath: string): RepoConfig["previewOpenMode"] {
    return this.previewOpenMode[repoPath] ?? "ask";
  }

  previewOpenModeForLoaded(repoPath: string): RepoConfig["previewOpenMode"] | null {
    if (this.isConfigLoaded(repoPath)) return this.previewOpenModeFor(repoPath);
    return this.isConfigSettled(repoPath) ? "ask" : null;
  }

  /** All automation on/off flags for a repo, in one read — shared by the pill's
   *  count (GitRail) and the repo settings' switch rows. */
  flags(repoPath: string): AutomationFlags {
    return {
      critic: this.isEnabled(repoPath),
      criticAllPrs: this.isAllPrsEnabled(repoPath),
      smellLens: this.smellLensOn(repoPath),
      autoAddress: this.isAutoAddressEnabled(repoPath),
      autopilot: this.isAutopilotEnabled(repoPath),
      autoDrain: this.isAutoDrainEnabled(repoPath),
      autoMerge: this.isAutoMergeEnabled(repoPath),
      buildQueue: this.isBuildQueueEnabled(repoPath),
      planGate: this.isPlanGateEnabled(repoPath),
      draftMode: this.isDraftModeEnabled(repoPath),
    };
  }

  maxAutoFor(repoPath: string): number {
    return this.maxAuto[repoPath] ?? 1;
  }

  autoLabelFor(repoPath: string): string {
    return this.autoLabel[repoPath] ?? "shepherd:auto";
  }

  /** The repo's extra priority labels; shepherd:priority always applies on top. */
  priorityLabelsFor(repoPath: string): string[] {
    return this.priorityLabels[repoPath] ?? [];
  }

  /** Whether PR review feedback reaches the agent; "autopilot" (the default) until loaded. */
  reviewFeedbackModeFor(repoPath: string): ReviewFeedbackMode {
    return this.reviewFeedbackMode[repoPath] ?? "autopilot";
  }

  /** The review bots whose feedback counts; the preset until loaded. */
  reviewFeedbackBotsFor(repoPath: string): string[] {
    return this.reviewFeedbackBots[repoPath] ?? [...REVIEW_FEEDBACK_PRESET_BOTS];
  }

  /** Whether addressed inline review threads get a reply and are resolved; off until loaded. */
  reviewFeedbackResolveFor(repoPath: string): boolean {
    return this.reviewFeedbackResolve[repoPath] ?? false;
  }

  usageCeilingFor(repoPath: string): number {
    return this.usageCeiling[repoPath] ?? 80;
  }

  isAutomationConfirmed(repoPath: string): boolean {
    return this.confirmed[repoPath] ?? false;
  }

  automationRowExists(repoPath: string): boolean {
    return this.rowExists[repoPath] ?? false;
  }

  /** Seed a brand-new repo with the raised default posture: Plan gate, Auto-Address, Autopilot and
   *  Build queue ON (Critic is already ON by default). Only call when no repo_config
   *  row exists yet — guarded by automationRowExists() at the call site (Task 3) — so it never
   *  clobbers an existing repo's choices. */
  async seedNewRepoDefaults(repoPath: string) {
    await this.write(repoPath, {
      planGateEnabled: true,
      autoAddressEnabled: true,
      autopilotEnabled: true,
      buildQueueEnabled: true,
    });
  }

  /** Mark this repo's automation as reviewed+confirmed (issue #1025). PUT returns the wrapped
   *  response; ingest() updates the confirmed/rowExists maps from it. */
  async confirmAutomation(repoPath: string) {
    await this.write(repoPath, { automationConfirmed: true }, { rethrow: true });
  }
}
export const repoConfig = new RepoConfigStore();
