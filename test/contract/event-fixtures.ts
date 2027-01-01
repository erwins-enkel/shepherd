import type { AutoMergeStatus } from "../../src/automerge";
import type { BlockReason } from "../../src/blocked";
import type { SteeringReport } from "../../src/steering-core";
import type { StuckReport } from "../../src/stuck-report-core";
import type { ReviewFeedbackRow } from "../../src/store";
import type { SubagentEntry } from "../../src/hooks-ingest";
import type { SessionArtifact } from "../../src/session-artifacts";
import type {
  EpicDraft,
  ExperimentRole,
  SessionPreviewEvent,
  SessionPreviewServeEvent,
  SessionStatus,
  SpawnNotice,
} from "../../src/types";
import type { UsageLimits, UsageProviderSnapshot } from "../../src/usage-limits";

/** Payloads for events the stubbed server cannot emit on its own. Each constant is annotated
 *  with the server's own type, so `bun run typecheck` fails if the server shape moves. The
 *  contract test emits them through deps.events and validates the frame the client sees.
 *
 *  session:status / session:renamed / session:ready / session:shelved are emitted from inline object literals in
 *  src/index.ts (the poller callbacks) and src/service.ts — there is no named payload type to
 *  import — so those four are annotated structurally, reusing the server's `SessionStatus`
 *  union for the one field that has a name. */

export const statusEvent: {
  id: string;
  status: SessionStatus;
  hasScratchpadFiles?: boolean;
} = {
  id: "sess_fixture",
  status: "blocked",
  hasScratchpadFiles: false,
};

export const renamedEvent: { id: string; name: string; branch: string | null } = {
  id: "sess_fixture",
  name: "renamed task",
  branch: "shepherd/renamed-task",
};

const block: BlockReason = {
  shape: "yes-no",
  options: [
    { label: "Yes", send: "y\n" },
    { label: "No", send: "n\n" },
  ],
  tail: ["Proceed? (y/n)"],
};
export const blockEvent: { id: string; block: BlockReason | null } = { id: "sess_fixture", block };
export const unblockEvent: { id: string; block: BlockReason | null } = {
  id: "sess_fixture",
  block: null,
};

export const readyEvent: { id: string; ready: boolean } = { id: "sess_fixture", ready: true };

export const shelvedEvent: { id: string; shelved: boolean } = { id: "sess_fixture", shelved: true };

export const automergeEvent: AutoMergeStatus = {
  repoPath: "/tmp/repo",
  enabled: true,
  state: "merging",
  detail: "PR #12",
  sessionId: "sess_fixture",
  waiting: [{ sessionId: "sess_fixture", code: "critic_pending" }],
};

export const usageEvent: UsageLimits = {
  observed: {
    session5h: { pct: 40, resetAt: 1_800_000_000_000, scrapedAt: 1_799_999_000_000 },
    week: { pct: 9, resetAt: 1_800_500_000_000, scrapedAt: 1_799_999_000_000 },
  },
  session5h: { pct: 42, resetAt: 1_800_000_000_000 },
  week: { pct: 10, resetAt: 1_800_500_000_000 },
  perModelWeek: [
    { model: "fable", pct: 5, resetAt: null, scrapedAt: 1_799_000_000_000, stale: false },
  ],
  credits: null,
  stale: false,
  calibratedAt: 1_799_000_000_000,
  subscriptionOnly: false,
};

/** No provider sample yet; both observed windows are explicitly null on the wire. */
export const unobservedUsageEvent: UsageLimits = {
  ...usageEvent,
  observed: { session5h: null, week: null },
};

const codexUsage: Extract<UsageProviderSnapshot, { provider: "codex" }> = {
  provider: "codex",
  kind: "tokens",
  totalTokens: 120_000,
  session5hTokens: 3_000,
  weekTokens: 24_000,
  updatedAt: 1_799_999_000_000,
  stale: false,
  session5h: { pct: 3, resetAt: 1_800_000_000_000 },
  week: { pct: 7, resetAt: 1_800_500_000_000 },
};

/** Both engines, including the Codex weekly window behind the composer's CX·WK 93% free. */
export const providerUsageEvent: UsageLimits = {
  ...usageEvent,
  providers: [
    { provider: "claude", kind: "limits", ...usageEvent },
    {
      ...codexUsage,
      rateLimitSource: "rollout",
      rateLimitCheckedAt: 1_799_999_100_000,
      rateLimitFilesScanned: 2,
      rateLimitLatestEventAt: 1_799_999_000_000,
    },
  ],
};

/** No measured windows yet; Codex still supplies its raw token fallback. */
export const missingProviderWindowsUsageEvent: UsageLimits = {
  ...unobservedUsageEvent,
  providers: [
    {
      provider: "claude",
      kind: "limits",
      ...unobservedUsageEvent,
      session5h: null,
      week: null,
      perModelWeek: [],
      calibratedAt: null,
      stale: true,
    },
    {
      ...codexUsage,
      session5h: null,
      week: null,
      updatedAt: null,
      stale: true,
      rateLimitSource: "missing",
      rateLimitCheckedAt: 1_799_999_100_000,
      rateLimitFilesScanned: 0,
      rateLimitLatestEventAt: null,
    },
  ],
};

/** Optional provider observations and Codex scrape metadata may be absent. */
export const minimalProviderUsageEvent: UsageLimits = {
  ...usageEvent,
  providers: [
    {
      provider: "claude",
      kind: "limits",
      session5h: null,
      week: null,
      perModelWeek: [],
      credits: {
        pct: 5,
        spent: 1,
        cap: 20,
        currency: "USD",
        resetAt: null,
        scrapedAt: 1_799_999_000_000,
        stale: false,
      },
      stale: false,
      calibratedAt: null,
      subscriptionOnly: true,
    },
    codexUsage,
  ],
};

/** Shared runtime cases for the read response and the bare usage:limits event. */
export const usageCases = [
  ["no providers (older server)", usageEvent],
  ["unobserved without providers", unobservedUsageEvent],
  ["both providers", providerUsageEvent],
  ["missing provider windows", missingProviderWindowsUsageEvent],
  ["optional provider fields absent", minimalProviderUsageEvent],
] as const;

/** CLI `events tail` (#2482): the session:* frames beyond the native set. The server's own type
 *  where one exists; structural where the emit is an inline literal (src/service.ts,
 *  src/egress-watch.ts, src/server.ts handleSessionVariant). */
const epicDraft: EpicDraft = {
  sessionId: "sess_fixture",
  revision: 3,
  status: "draft",
  parent: { title: "Epic", body: "why", acceptanceCriteria: ["done"], nonGoals: [] },
  children: [
    { key: "c1", title: "first", body: "b", acceptanceCriteria: ["a"], blockedBy: [] },
    { key: "c2", title: "second", body: "b", acceptanceCriteria: [], blockedBy: ["c1"] },
  ],
  materializedChildren: { c1: 101 },
  parentNumber: null,
  parentUrl: null,
};
const experiment: {
  id: string;
  experimentId: string | null;
  experimentRole: ExperimentRole | null;
} = { id: "sess_fixture", experimentId: "exp_1", experimentRole: "variant" };
const injection: { id: string; count: number; labels: string[] } = {
  id: "sess_fixture",
  count: 1,
  labels: ["ignore-previous"],
};
const preview: SessionPreviewEvent = { id: "sess_fixture", previewPort: 7400 };
const previewServe: SessionPreviewServeEvent = { id: "sess_fixture", serve: "ok" };
const notice: SpawnNotice = {
  sessionId: "sess_fixture",
  kind: "plan",
  severity: "failed",
  reason: "over-budget",
  detail: "plan exceeds argv budget",
  steers: 1,
  inputKey: "abc123",
  updatedAt: 1_799_999_000_000,
};
const subagents: SubagentEntry[] = [
  { agentId: "a1", agentType: "Explore", startedAt: 1_799_999_000_000 },
  {
    agentId: "a2",
    agentType: "general-purpose",
    startedAt: 1_799_999_000_000,
    endedAt: 1_799_999_100_000,
  },
];

/** #4126: one item of each kind, optional fields both present and absent. */
export const reviewFeedbackItems: ReviewFeedbackRow[] = [
  {
    id: "review:1",
    kind: "review",
    author: "alice",
    isBot: false,
    body: "Please split this.",
    createdAt: 1_799_999_000_000,
    reviewState: "changes_requested",
    status: "pending",
    sentAt: null,
    sentBy: null,
  },
  {
    id: "rc:2",
    kind: "rc",
    author: "coderabbitai",
    isBot: true,
    body: "Off by one.",
    createdAt: 1_799_999_000_001,
    path: "src/a.ts",
    line: null,
    parentReviewId: "review:1",
    threadId: "PRRT_fixture2",
    status: "pending",
    sentAt: null,
    sentBy: null,
  },
  {
    id: "ic:3",
    kind: "ic",
    author: "bob",
    isBot: false,
    body: "LGTM otherwise",
    createdAt: 1_799_999_000_002,
    status: "pending",
    sentAt: null,
    sentBy: null,
  },
];

const artifacts: SessionArtifact[] = [
  {
    url: "https://claude.ai/artifact/GEQx5QVP82WzdTBfcxx313",
    title: "Design canvas",
    versions: 3,
    firstSeenAt: 1_799_999_000_000,
    updatedAt: 1_799_999_100_000,
    toolUseId: "toolu_fixture",
  },
  {
    url: "https://claude.ai/code/artifact/RnxBooW4VPJnZnc24ErjFo",
    title: "claude.ai/code/artifact/RnxB…jFo",
    versions: 1,
    firstSeenAt: 1_799_999_200_000,
    updatedAt: 1_799_999_200_000,
    toolUseId: null,
  },
];

/** [event, payload] pairs, null branches included. */
export const cliSessionEvents: [string, unknown][] = [
  ["session:attention-changed", { id: "00000000-0000-4000-8000-000000000001" }],
  ["session:epic-draft", epicDraft],
  [
    "session:epic-draft",
    {
      ...epicDraft,
      status: "approved",
      parentNumber: 100,
      parentUrl: "https://example.test/i/100",
    } satisfies EpicDraft,
  ],
  ["session:experiment", experiment],
  ["session:experiment", { ...experiment, experimentId: null, experimentRole: null }],
  ["session:injection-detected", injection],
  ["session:preview", preview],
  ["session:preview", { id: "sess_fixture", previewPort: null } satisfies SessionPreviewEvent],
  ["session:preview-serve", previewServe],
  ["session:preview-serve", { id: "sess_fixture", serve: null } satisfies SessionPreviewServeEvent],
  [
    "session:spawn-notices",
    {
      id: "sess_fixture",
      notices: [
        notice,
        { ...notice, kind: "review", severity: "clamped", reason: null, inputKey: null },
      ] satisfies SpawnNotice[],
    },
  ],
  ["session:spawn-notices", { id: "sess_fixture", notices: [] }],
  [
    "session:agent-reports",
    {
      id: "sess_fixture",
      reports: [
        { id: "sig_1", category: "credential", message: "gh auth 401", detail: null, ts: 1 },
      ],
    },
  ],
  ["session:agent-reports", { id: "sess_fixture", reports: [] }],
  ["session:subagents", { id: "sess_fixture", subagents }],
  ["session:artifacts", { id: "sess_fixture", artifacts }],
  ["session:artifacts", { id: "sess_fixture", artifacts: [] }],
  ["session:goal", { id: "sess_fixture", goalCondition: "X", goalState: "held" }],
  ["session:goal", { id: "sess_fixture", goalCondition: null, goalState: null }],
  [
    "session:uploads-dropped",
    { id: "sess_fixture", count: 2 } satisfies { id: string; count: number },
  ],
  [
    "session:egress-drop",
    { id: "sess_fixture", host: "evil.example" } satisfies { id: string; host: string },
  ],
  ["session:ci-restart-failed", { id: "sess_fixture", reason: "cancel" }],
  ["session:ci-restart-failed", { id: "sess_fixture", reason: "rerun" }],
  [
    "session:review-feedback",
    { id: "sess_fixture", pending: reviewFeedbackItems, autoPaused: true },
  ],
  ["session:review-feedback", { id: "sess_fixture", pending: [], autoPaused: false }],
];

/** A finished steering report (#4175) with every nullable field populated, and a failed one with
 *  every nullable field null: together they hit both arms of each `oneOf [.., null]`. */
export const steeringReport: SteeringReport = {
  id: "steer_fixture",
  createdAt: 1_800_000_000_000,
  windowStart: 1_799_395_200_000,
  windowEnd: 1_800_000_000_000,
  trigger: "manual",
  status: "ok",
  error: null,
  model: "sonnet",
  sample: {
    windowStart: 1_799_395_200_000,
    windowEnd: 1_800_000_000_000,
    considered: 1,
    capped: false,
    skipped: { unarchived: 2, terminal: 0, relaunch: 1, noop: 0, outOfWindow: 3 },
  },
  sessions: [
    {
      desig: "TASK-1",
      repo: "shepherd",
      origin: "typed",
      outcome: "merged",
      durationMin: 42,
      operatorSteerCount: 1,
      shepherdSteers: { review: 2, merged: 1 },
    },
  ],
  labels: {
    prompts: [{ desig: "TASK-1", type: "bugfix", style: "prescribing" }],
    steers: [{ desig: "TASK-1", index: 0, intent: "correction" }],
    findings: [{ text: "Fix named before the problem.", desigs: ["TASK-1"] }],
    examples: [
      { desig: "TASK-1", quote: "change foo()", evidence: "2 critic rounds", rewrite: "X fails" },
    ],
  },
  tables: {
    byType: [
      {
        key: "bugfix",
        n: 1,
        thin: true,
        mergedShare: 1,
        medianOperatorSteers: 1,
        medianReview: 2,
        medianCi: 0,
        medianPlanReview: 0,
        medianDurationMin: 42,
      },
    ],
    byStyle: [
      {
        key: "prescribing",
        n: 1,
        thin: true,
        mergedShare: 1,
        medianOperatorSteers: 1,
        medianReview: 2,
        medianCi: 0,
        medianPlanReview: 0,
        medianDurationMin: null,
      },
    ],
    intents: [{ intent: "correction", start: 0, mid: 1, end: 0 }],
  },
};

export const steeringFailedReport: SteeringReport = {
  ...steeringReport,
  id: "steer_failed",
  status: "failed",
  error: "timeout",
  model: null,
  sample: null,
  sessions: [],
  labels: null,
  tables: null,
};

/** A finished stuck report (#4600) with every nullable field populated, and a failed one. */
export const stuckReport: StuckReport = {
  id: "stuck_1",
  createdAt: 1_700_000_000_000,
  windowStart: 1_699_395_200_000,
  windowEnd: 1_700_000_000_000,
  trigger: "weekly",
  status: "ok",
  error: null,
  steerError: "timeout",
  model: "sonnet",
  body: {
    categories: [
      {
        key: "permission",
        source: "block",
        label: null,
        automation: null,
        count: 5,
        sessions: 3,
        waitMeasured: 2,
        waitTotalMs: 360_000,
        waitMedianMs: 180_000,
        examples: [
          { sessionId: "s1", desig: "TASK-1" },
          { sessionId: "gone", desig: null },
        ],
      },
      {
        key: "steer:0",
        source: "steer",
        label: "Nudges to continue",
        automation: "Turn on autopilot for this repo",
        count: 4,
        sessions: 2,
        waitMeasured: 0,
        waitTotalMs: null,
        waitMedianMs: null,
        examples: [{ sessionId: "s2", desig: "TASK-2" }],
      },
    ],
    byWait: ["permission"],
    totals: { touches: 9, waitTotalMs: 360_000 },
    steers: { total: 4, categorized: true, capped: false },
    rowsCapped: false,
  },
};

export const stuckFailedReport: StuckReport = {
  ...stuckReport,
  id: "stuck_failed",
  trigger: "manual",
  status: "failed",
  error: "disk I/O error",
  steerError: null,
  model: null,
  body: null,
};
